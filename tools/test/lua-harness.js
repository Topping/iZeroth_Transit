'use strict';
// lua-harness.js - run the addon's Lua in fengari (a Lua 5.3 VM in JS) for tests.
// WoW runs Lua 5.1: the shims below give 5.3 the 5.1 names the addon uses (the addon itself stays 5.1).
// Values come back through a small JSON encoder written in Lua (__json).

const fs = require('fs');
const path = require('path');
const { lua, lauxlib, lualib, to_luastring, to_jsstring } = require('fengari');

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
      const p = path.join(ROOT, rel);
      return h.exec(fs.readFileSync(p, 'utf8'), '@' + rel.replace(/\\/g, '/'));
    },
    json(expr) { const s = h.exec('return __json(' + expr + ')'); return JSON.parse(s); },
  };
  h.exec(PRELUDE, '=prelude');
  if (extraPrelude) h.exec(extraPrelude, '=extra');
  return h;
}

// Data + planner files, in TOC order.
const PLANNER_FILES = ['Data\\Graph.lua', 'Data\\WalkNet.lua', 'Data\\SelfTest.lua', 'Core\\Heap.lua', 'Core\\WalkNet.lua', 'Core\\Ground.lua', 'Core\\Router.lua'];

module.exports = { newState, PLANNER_FILES, ROOT };
