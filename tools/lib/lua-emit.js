'use strict';
// lua-emit.js - JSON-shaped value -> compact Lua 5.1 table constructor.
//
// Subset emitted (and nothing else), so test/lua-subset.js can parse it back exactly:
//   tables  {v,v,...} for arrays; {name=v,...} or {["str"]=v,...} or {[int]=v,...} for objects
//           (object keys that are decimal integer strings become [int] keys, so walk[0] is numeric in Lua)
//   strings "..." with \\ \" \n \r and \ddd escapes for other control bytes; UTF-8 passes through
//   numbers decimal, no exponent (integers as is, others via toFixed-trimmed); booleans true/false
// Not allowed: null/undefined (a hole would break Lua arrays), NaN/Infinity, empty objects (JSON {} vs [] ambiguity).

const LUA_KEYWORDS = new Set(['and', 'break', 'do', 'else', 'elseif', 'end', 'false', 'for', 'function', 'if', 'in', 'local', 'nil', 'not', 'or', 'repeat', 'return', 'then', 'true', 'until', 'while']);

function luaString(s) {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (c < 32 || c === 127) out += '\\' + String(c).padStart(3, '0');
    else out += ch;
  }
  return out + '"';
}

function luaNumber(v, where) {
  if (!Number.isFinite(v)) throw new Error(`lua-emit: non-finite number at ${where}`);
  if (Object.is(v, -0)) v = 0;
  if (Number.isInteger(v)) {
    if (Math.abs(v) > 2 ** 53) throw new Error(`lua-emit: integer too large at ${where}`);
    return String(v);
  }
  let s = String(v);
  if (/e/i.test(s)) s = v.toFixed(10).replace(/0+$/, '').replace(/\.$/, '');
  return s;
}

function emit(v, where) {
  where = where || '$';
  if (v === null || v === undefined) throw new Error(`lua-emit: null/undefined at ${where}`);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return luaNumber(v, where);
  if (typeof v === 'string') return luaString(v);
  if (Array.isArray(v)) return '{' + v.map((x, i) => emit(x, where + '[' + i + ']')).join(',') + '}';
  if (typeof v === 'object') {
    const keys = Object.keys(v);
    if (!keys.length) throw new Error(`lua-emit: empty object at ${where} (use an array or drop it)`);
    const parts = [];
    for (const k of keys) {
      if (v[k] === undefined) continue;
      let lk;
      if (/^(0|-?[1-9][0-9]*)$/.test(k)) lk = '[' + k + ']';
      else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !LUA_KEYWORDS.has(k)) lk = k;
      else lk = '[' + luaString(k) + ']';
      parts.push(lk + '=' + emit(v[k], where + '.' + k));
    }
    return '{' + parts.join(',') + '}';
  }
  throw new Error(`lua-emit: unsupported ${typeof v} at ${where}`);
}

// Whole file: a header comment and one global assignment. Top-level members go on their own lines
// (still one table constructor) so diffs of the generated file stay readable.
function emitFile(globalName, obj, headerLines) {
  const head = (headerLines || []).map(l => '-- ' + l).join('\n');
  const body = Object.keys(obj).map(k => {
    const lk = /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !LUA_KEYWORDS.has(k) ? k : '[' + luaString(k) + ']';
    const v = obj[k];
    if (Array.isArray(v) && v.length > 1) return lk + '={\n' + v.map((x, i) => emit(x, k + '[' + i + ']')).join(',\n') + '\n}';
    return lk + '=' + emit(v, k);
  }).join(',\n');
  return (head ? head + '\n' : '') + globalName + ' = {\n' + body + '\n}\n';
}

module.exports = { emit, emitFile, luaString };
