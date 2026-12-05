'use strict';
// lua-subset.js - a strict parser for exactly the Lua that lib/lua-emit.js writes, used to check that
// Data/Graph.lua carries the same data as out/graph.json. Independent of lib/luasv.js on purpose.
//
// Accepted: comments "--..." to end of line (top of file only in practice), one statement `Name = <value>`,
// values: table constructors, "strings" with \\ \" \n \r \ddd escapes, decimal numbers, true/false.
// Table fields: positional, name=value, [integer]=value, ["string"]=value; separator ','.
// Output: arrays for purely positional tables, objects otherwise (integer keys as strings, like JSON).

function parseGraphLua(text) {
  let p = 0;
  const n = text.length;
  const err = m => { throw new Error(`lua-subset: ${m} at offset ${p}: ${JSON.stringify(text.slice(p, p + 30))}`); };
  function ws() {
    for (;;) {
      while (p < n && /\s/.test(text[p])) p++;
      if (text.startsWith('--', p)) { const e = text.indexOf('\n', p); p = e < 0 ? n : e + 1; continue; }
      return;
    }
  }
  function name() {
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(p, p + 64));
    if (!m) err('expected a name');
    p += m[0].length;
    return m[0];
  }
  function str() {
    p++; // "
    const bytes = [];
    for (;;) {
      if (p >= n) err('unterminated string');
      const c = text[p];
      if (c === '"') { p++; break; }
      if (c === '\n') err('newline in string');
      if (c === '\\') {
        const d = text[p + 1];
        if (d === '\\' || d === '"') { bytes.push(Buffer.from(d)); p += 2; }
        else if (d === 'n') { bytes.push(Buffer.from('\n')); p += 2; }
        else if (d === 'r') { bytes.push(Buffer.from('\r')); p += 2; }
        else if (/[0-9]/.test(d)) { const m = /^[0-9]{3}/.exec(text.slice(p + 1, p + 4)); if (!m) err('bad \\ddd'); bytes.push(Buffer.from([Number(m[0])])); p += 4; }
        else err('unsupported escape');
        continue;
      }
      let e = p;
      while (e < n && text[e] !== '"' && text[e] !== '\\' && text[e] !== '\n') e++;
      bytes.push(Buffer.from(text.slice(p, e), 'utf8'));
      p = e;
    }
    return Buffer.concat(bytes).toString('utf8');
  }
  function number() {
    const m = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?/.exec(text.slice(p, p + 40));
    if (!m) err('bad number');
    p += m[0].length;
    return Number(m[0]);
  }
  function value() {
    ws();
    const c = text[p];
    if (c === '{') return table();
    if (c === '"') return str();
    if (c === '-' || /[0-9]/.test(c)) return number();
    if (text.startsWith('true', p)) { p += 4; return true; }
    if (text.startsWith('false', p)) { p += 5; return false; }
    err('unexpected value');
  }
  function table() {
    p++; // {
    const pos = [], keyed = [];
    ws();
    if (text[p] === '}') { p++; return []; }
    for (;;) {
      ws();
      let key;
      if (text[p] === '[') {
        p++; ws();
        key = text[p] === '"' ? str() : String(number());
        ws(); if (text[p] !== ']') err("expected ']'"); p++;
        ws(); if (text[p] !== '=') err("expected '='"); p++;
        keyed.push([key, value()]);
      } else if (/[A-Za-z_]/.test(text[p]) && !text.startsWith('true', p) && !text.startsWith('false', p)) {
        key = name(); ws(); if (text[p] !== '=') err("expected '='"); p++;
        keyed.push([key, value()]);
      } else pos.push(value());
      ws();
      if (text[p] === ',') { p++; continue; }
      if (text[p] === '}') { p++; break; }
      err("expected ',' or '}'");
    }
    if (pos.length && keyed.length) err('mixed positional and keyed fields (not emitted by lua-emit)');
    if (!keyed.length) return pos;
    const o = {};
    for (const [k, v] of keyed) { if (Object.prototype.hasOwnProperty.call(o, k)) err('duplicate key ' + k); o[k] = v; }
    return o;
  }
  ws();
  const global = name();
  ws(); if (text[p] !== '=') err("expected '='"); p++;
  const v = value();
  ws();
  if (p !== n) err('trailing content');
  return { name: global, value: v };
}

module.exports = { parseGraphLua };
