'use strict';
// lua-harness.js - run the addon's Lua in fengari (a Lua 5.3 VM in JS) for tests.
// WoW runs Lua 5.1: the shims below give 5.3 the 5.1 names the addon uses (the addon itself stays 5.1).
// Values come back through a small JSON encoder written in Lua (__json).

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { lua, lauxlib, lualib, to_luastring } = require('fengari');

const ROOT = path.join(__dirname, '..', '..');

const PRELUDE = `
unpack = unpack or table.unpack
loadstring = loadstring or load
math.pow = math.pow or function(a, b) return a ^ b end
math.atan2 = math.atan2 or function(y, x) return math.atan(y, x) end
math.fmod = math.fmod
table.getn = table.getn or function(t) return #t end
local clock0 = os.clock()
__fakeMs = nil
function debugprofilestop() if __fakeMs then return __fakeMs end return (os.clock() - clock0) * 1000 end
function wipe(t) for k in pairs(t) do t[k] = nil end return t end
tinsert, tremove = table.insert, table.remove
format = string.format
strlower, strupper, strfind, strsub, strmatch, gsub = string.lower, string.upper, string.find, string.sub, string.match, string.gsub
function strtrim(s) return (string.gsub(s or "", "^%s*(.-)%s*$", "%1")) end
function issecretvalue(v) return false end
bit = bit or { band = function(a, b) return a & b end, bor = function(a, b) return a | b end }
local function enc(v, out)
  local t = type(v)
  if v == nil then out[#out + 1] = "null"
  elseif t == "boolean" then out[#out + 1] = tostring(v)
  elseif t == "number" then
    if v ~= v or v == math.huge or v == -math.huge then out[#out + 1] = "null" else out[#out + 1] = string.format("%.17g", v) end
  elseif t == "string" then out[#out + 1] = '"' .. v:gsub('[%c"\\\\]', function(c) return string.format("\\\\u%04x", c:byte()) end) .. '"'
  elseif t == "table" then
    local n = #v
    local isArr = n > 0 or next(v) == nil
    if isArr then for k in pairs(v) do if type(k) ~= "number" or k < 1 or k > n or k % 1 ~= 0 then isArr = false break end end end
    if isArr then
      out[#out + 1] = "["
      for i = 1, n do if i > 1 then out[#out + 1] = "," end enc(v[i], out) end
      out[#out + 1] = "]"
    else
      out[#out + 1] = "{"
      local first = true
      local keys = {}
      for k in pairs(v) do if type(k) == "string" or type(k) == "number" then keys[#keys + 1] = k end end
      table.sort(keys, function(a, b) return tostring(a) < tostring(b) end)
      for _, k in ipairs(keys) do
        local val = v[k]
        if type(val) ~= "function" and type(val) ~= "userdata" and type(val) ~= "thread" then
          if not first then out[#out + 1] = "," end
          first = false
          out[#out + 1] = string.format("%q", tostring(k)); out[#out + 1] = ":"; enc(val, out)
        end
      end
      out[#out + 1] = "}"
    end
  else out[#out + 1] = "null" end
end
function __json(v) local out = {} enc(v, out) return table.concat(out) end
`;

// WoW/TOC paths use backslashes; Linux treats them as literal filename characters.
function toPosix(rel) { return String(rel).replace(/\\/g, '/'); }

// File entries of a TOC (comments/blank lines dropped), forward-slash normalized and relative to `dir`.
// readToc('iZeroth_Transit.toc') reads from ROOT; readToc(dir, tocName) reads from `dir` (absolute or ROOT-relative).
function readToc(dir, tocName) {
  if (tocName === undefined) { tocName = dir; dir = ROOT; }
  const base = path.resolve(ROOT, toPosix(dir || '.'));
  const tocPath = path.isAbsolute(tocName) ? tocName : path.join(base, toPosix(tocName));
  return fs.readFileSync(tocPath, 'utf8').split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'))
    .map(toPosix);
}

const LUA_KEYWORDS = new Set(['and', 'break', 'do', 'else', 'elseif', 'end', 'false', 'for', 'function', 'goto', 'if', 'in', 'local', 'nil', 'not', 'or', 'repeat', 'return', 'then', 'true', 'until', 'while']);
// Serialize a JS value as a Lua literal (nil for undefined/null/non-finite numbers/functions/symbols).
function luaStr(s) {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (c < 32 || c === 127) out += '\\' + String(c).padStart(3, '0');
    else if (c > 127) out += Array.from(Buffer.from(ch, 'utf8'), b => '\\' + String(b).padStart(3, '0')).join('');
    else out += ch;
  }
  return out + '"';
}
function luaVal(v, seen = new Set()) {
  if (v === null || v === undefined) return 'nil';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return Number.isFinite(v) ? (Object.is(v, -0) ? '0' : String(v)) : 'nil';
  if (typeof v === 'bigint') return String(v);
  if (typeof v === 'string') return luaStr(v);
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return '"' + Array.from(v, b => '\\' + String(b).padStart(3, '0')).join('') + '"';
  if (typeof v !== 'object') return 'nil';
  if (seen.has(v)) throw new Error('luaVal: cyclic value');
  seen.add(v);
  let out;
  if (Array.isArray(v)) out = '{ ' + v.map(x => luaVal(x, seen)).join(', ') + ' }';
  else {
    const parts = [];
    for (const [k, val] of Object.entries(v)) {
      if (val === undefined || typeof val === 'function' || typeof val === 'symbol') continue;
      const keyExpr = /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !LUA_KEYWORDS.has(k) ? k
        : /^-?(0|[1-9]\d*)$/.test(k) ? '[' + k + ']' : '[' + luaStr(k) + ']';
      parts.push(`${keyExpr} = ${luaVal(val, seen)}`);
    }
    out = '{ ' + parts.join(', ') + ' }';
  }
  seen.delete(v);
  return out;
}

function newState(extraPrelude) {
  const L = lauxlib.luaL_newstate();
  lualib.luaL_openlibs(L);
  const h = {
    L,
    exec(code, chunkName) {
      const st = lauxlib.luaL_loadbuffer(L, to_luastring(code), null, to_luastring(chunkName || '=exec'));
      if (st !== lua.LUA_OK) { const m = lua.lua_tojsstring(L, -1); lua.lua_pop(L, 1); throw new Error('Lua load: ' + m); }
      const r = lua.lua_pcall(L, 0, 1, 0);
      if (r !== lua.LUA_OK) { const m = lua.lua_tojsstring(L, -1); lua.lua_pop(L, 1); throw new Error('Lua error: ' + m); }
      let out;
      if (lua.lua_type(L, -1) === lua.LUA_TSTRING) out = lua.lua_tojsstring(L, -1);
      lua.lua_pop(L, 1);
      return out;
    },
    file(rel) {
      const norm = toPosix(rel);
      const abs = path.isAbsolute(norm) ? norm : path.join(ROOT, norm);
      return h.exec(fs.readFileSync(abs, 'utf8'), '@' + norm);
    },
    json(expr) { const s = h.exec('return __json(' + expr + ')'); return JSON.parse(s); },
    installEncoding() { return installEncoding(h); },
  };
  h.exec(PRELUDE, '=prelude');
  if (extraPrelude) h.exec(extraPrelude, '=extra');
  return h;
}

// C_EncodingUtil (DecodeBase64, DecompressString) and Enum.CompressionMethod on Node's zlib/Buffer, so
// Core/NavEngine.lua decodes nav packs in tests as it does in game. installEncoding(h) or h.installEncoding().
const COMPRESSION = { Deflate: 0, Zlib: 1, Gzip: 2 };
function installEncoding(h) {
  const L = h.L;
  const argBytes = (L2, i) => (lua.lua_type(L2, i) === lua.LUA_TSTRING ? Buffer.from(lua.lua_tolstring(L2, i)) : null);
  const pushBytes = (L2, buf) => { if (buf) lua.lua_pushstring(L2, new Uint8Array(buf)); else lua.lua_pushnil(L2); return 1; };
  lua.lua_newtable(L);
  lua.lua_pushjsfunction(L, (L2) => {
    const b = argBytes(L2, 1);
    return pushBytes(L2, b && Buffer.from(b.toString('latin1'), 'base64'));
  });
  lua.lua_setfield(L, -2, to_luastring('DecodeBase64'));
  lua.lua_pushjsfunction(L, (L2) => {
    const b = argBytes(L2, 1);
    const m = lua.lua_tointeger(L2, 2);
    if (!b) return pushBytes(L2, null);
    try {
      return pushBytes(L2, m === COMPRESSION.Deflate ? zlib.inflateRawSync(b) : m === COMPRESSION.Gzip ? zlib.gunzipSync(b) : zlib.inflateSync(b));
    } catch (e) {
      return pushBytes(L2, null);
    }
  });
  lua.lua_setfield(L, -2, to_luastring('DecompressString'));
  lua.lua_setglobal(L, to_luastring('C_EncodingUtil'));
  h.exec(`Enum = Enum or {}; Enum.CompressionMethod = { Deflate = ${COMPRESSION.Deflate}, Zlib = ${COMPRESSION.Zlib}, Gzip = ${COMPRESSION.Gzip} }`);
  return h;
}

// Data + planner files, in TOC order.
const PLANNER_FILES = ['Data/Zones.lua', 'Data/Graph.lua', 'Data/SelfTest.lua', 'Core/Heap.lua', 'Core/Ground.lua', 'Core/Router.lua'];

module.exports = { newState, PLANNER_FILES, ROOT, readToc, luaVal, luaStr, toPosix, installEncoding, COMPRESSION };
