'use strict';
// luasv.js - parser for WoW SavedVariables / Lua data files.
// Copied unchanged from Reroute/tools/lib/luasv.js (the project owner's own code).
//
// Supported: top-level `Name = value` assignments (also `a.b["c"][1] = value` paths, `local x = ...`,
// `return value`), tables with ["key"]=v, [123]=v, name=v, positional entries, nesting, trailing
// commas and `;` separators, strings (short and long bracket forms, escapes incl. \ddd, \xhh, \z),
// numbers (negative, float, exponent, hex, inf/nan spellings), booleans, nil, `--` and `--[[ ]]`
// comments.
//
// Output mapping: a table whose keys are exactly 1..n (n >= 0, no other keys) becomes a JS array,
// anything else becomes a plain object (numeric keys become strings). `nil` values are dropped.
//
// Anything that is not data (function calls, function bodies, operators other than unary minus)
// raises a LuaParseError carrying the line number, unless `lenient` is set, in which case the
// offending top-level statement is skipped.

const fs = require('fs');

class LuaParseError extends Error {
  constructor(msg, line) {
    super(`${msg} (line ${line})`);
    this.line = line;
  }
}

function isIdStart(c) { return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95; }
function isIdChar(c) { return isIdStart(c) || (c >= 48 && c <= 57); }
function isDigit(c) { return c >= 48 && c <= 57; }

const ESC = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '\\': 92, '"': 34, "'": 39, '\n': 10 };

class Parser {
  constructor(text) {
    this.s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    this.p = 0;
    this.n = this.s.length;
  }
  line() {
    let l = 1;
    for (let i = 0; i < this.p && i < this.n; i++) if (this.s.charCodeAt(i) === 10) l++;
    return l;
  }
  err(msg) { return new LuaParseError(msg, this.line()); }

  // Skip whitespace and comments.
  ws() {
    const s = this.s;
    for (;;) {
      const c = s.charCodeAt(this.p);
      if (c === 32 || c === 10 || c === 13 || c === 9 || c === 12 || c === 11) { this.p++; continue; }
      if (c === 45 && s.charCodeAt(this.p + 1) === 45) { // --
        this.p += 2;
        if (s.charCodeAt(this.p) === 91) { // [
          const lvl = this.longBracketLevel();
          if (lvl >= 0) { this.readLong(lvl); continue; }
        }
        const e = s.indexOf('\n', this.p);
        this.p = e < 0 ? this.n : e + 1;
        continue;
      }
      break;
    }
  }
  // At '[' : return level if this opens a long bracket ([[ or [=[), else -1. Does not advance.
  longBracketLevel() {
    const s = this.s;
    let q = this.p + 1, lvl = 0;
    while (s.charCodeAt(q) === 61) { lvl++; q++; }
    return s.charCodeAt(q) === 91 ? lvl : -1;
  }
  readLong(lvl) {
    const s = this.s;
    this.p += lvl + 2;
    if (s.charCodeAt(this.p) === 13) this.p++;
    if (s.charCodeAt(this.p) === 10) this.p++;
    const close = ']' + '='.repeat(lvl) + ']';
    const e = s.indexOf(close, this.p);
    if (e < 0) throw this.err('unterminated long string/comment');
    const v = s.slice(this.p, e);
    this.p = e + close.length;
    return v;
  }
  readString(q) {
    const s = this.s;
    this.p++; // opening quote
    let start = this.p;
    // fast path
    for (;;) {
      const c = s.charCodeAt(this.p);
      if (c === q) { const v = s.slice(start, this.p); this.p++; return v; }
      if (c === 92) break;
      if (c === 10 || Number.isNaN(c)) throw this.err('unterminated string');
      this.p++;
    }
    // slow path with escapes: collect bytes so \ddd > 127 round-trips as UTF-8
    const chunks = [];
    chunks.push(Buffer.from(s.slice(start, this.p), 'utf8'));
    for (;;) {
      const c = s.charCodeAt(this.p);
      if (c === q) { this.p++; break; }
      if (Number.isNaN(c) || c === 10) throw this.err('unterminated string');
      if (c !== 92) {
        let e = this.p;
        while (e < this.n) { const d = s.charCodeAt(e); if (d === q || d === 92 || d === 10) break; e++; }
        chunks.push(Buffer.from(s.slice(this.p, e), 'utf8'));
        this.p = e;
        continue;
      }
      this.p++;
      const ch = s[this.p];
      if (ch === undefined) throw this.err('unterminated string');
      const code = s.charCodeAt(this.p);
      if (isDigit(code)) {
        let v = 0, k = 0;
        while (k < 3 && isDigit(s.charCodeAt(this.p))) { v = v * 10 + (s.charCodeAt(this.p) - 48); this.p++; k++; }
        if (v > 255) throw this.err('decimal escape too large');
        chunks.push(Buffer.from([v]));
        continue;
      }
      if (ch === 'x') {
        const h = s.substr(this.p + 1, 2);
        if (!/^[0-9a-fA-F]{2}$/.test(h)) throw this.err('bad \\x escape');
        chunks.push(Buffer.from([parseInt(h, 16)]));
        this.p += 3;
        continue;
      }
      if (ch === 'z') {
        this.p++;
        while (/\s/.test(s[this.p] || '')) this.p++;
        continue;
      }
      if (ch === '\r') { // \<CR><LF>
        this.p++;
        if (s[this.p] === '\n') this.p++;
        chunks.push(Buffer.from([10]));
        continue;
      }
      if (ESC[ch] !== undefined) { chunks.push(Buffer.from([ESC[ch]])); this.p++; continue; }
      // unknown escape: keep the char (Lua 5.1 behaviour)
      chunks.push(Buffer.from(ch, 'utf8'));
      this.p++;
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  readNumber() {
    const s = this.s;
    const m = /^(?:0[xX][0-9a-fA-F]+(?:\.[0-9a-fA-F]*)?(?:[pP][+-]?\d+)?|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(s.slice(this.p, this.p + 64));
    if (!m) throw this.err('bad number');
    this.p += m[0].length;
    const t = m[0];
    if (/^0[xX]/.test(t)) {
      if (/[.pP]/.test(t)) return Number(t); // hex float: best effort
      return Number(BigInt(t));
    }
    return Number(t);
  }
  readName() {
    const s = this.s;
    const st = this.p;
    while (this.p < this.n && isIdChar(s.charCodeAt(this.p))) this.p++;
    return s.slice(st, this.p);
  }

  // Returns { v, skip } - skip true for nil values (dropped from tables).
  value() {
    this.ws();
    const s = this.s;
    const c = s.charCodeAt(this.p);
    if (c === 123) return this.table();
    if (c === 34 || c === 39) return this.readString(c);
    if (c === 91 && this.longBracketLevel() >= 0) return this.readLong(this.longBracketLevel());
    if (c === 45 || c === 43) { // unary minus / plus
      this.p++;
      this.ws();
      const save = this.p;
      const rest = s.slice(this.p, this.p + 12);
      if (/^(1\.#INF|inf)/i.test(rest)) {
        this.p += /^1\.#INF/i.test(rest) ? 7 : 3;
        return c === 45 ? -Infinity : Infinity;
      }
      if (/^(1\.#IND|1\.#QNAN|nan)/i.test(rest)) {
        this.p += /^nan/i.test(rest) ? 3 : 7;
        return NaN;
      }
      this.p = save;
      const n = this.readNumber();
      return c === 45 ? -n : n;
    }
    if (isDigit(c) || (c === 46 && isDigit(s.charCodeAt(this.p + 1)))) {
      // handle 1.#INF style
      const rest = s.slice(this.p, this.p + 8);
      if (/^1\.#INF/i.test(rest)) { this.p += 7; return Infinity; }
      if (/^1\.#(IND|QNAN)/i.test(rest)) { this.p += 7; return NaN; }
      return this.readNumber();
    }
    if (isIdStart(c)) {
      const st = this.p;
      const name = this.readName();
      if (name === 'true') return true;
      if (name === 'false') return false;
      if (name === 'nil') return NIL;
      if (name === 'inf' || name === 'math') { // inf / math.huge
        if (name === 'inf') return Infinity;
      }
      if (name === 'nan') return NaN;
      this.p = st;
      throw this.err(`unsupported expression starting with '${name}'`);
    }
    throw this.err(`unexpected character '${s[this.p] || 'EOF'}'`);
  }

  table() {
    const s = this.s;
    this.p++; // {
    const obj = new Map(); // key -> value (keys: number or string)
    let pos = 0;
    let onlyArray = true;
    let maxPos = 0;
    for (;;) {
      this.ws();
      const c = s.charCodeAt(this.p);
      if (c === 125) { this.p++; break; }
      if (Number.isNaN(c)) throw this.err('unterminated table');
      let key = null, val;
      if (c === 91 && this.longBracketLevel() < 0) {
        this.p++;
        let k = this.value();
        this.ws();
        if (s.charCodeAt(this.p) !== 93) throw this.err("expected ']'");
        this.p++;
        this.ws();
        if (s.charCodeAt(this.p) !== 61) throw this.err("expected '='");
        this.p++;
        val = this.value();
        key = k;
      } else if (isIdStart(c)) {
        // name = value, or a bare-name expression (unsupported)
        const save = this.p;
        const name = this.readName();
        this.ws();
        if (s.charCodeAt(this.p) === 61 && s.charCodeAt(this.p + 1) !== 61) {
          this.p++;
          val = this.value();
          key = name;
        } else {
          this.p = save;
          val = this.value(); // true/false/nil or throws
          key = undefined;
        }
      } else {
        val = this.value();
        key = undefined;
      }
      if (key === undefined) {
        pos++;
        if (val !== NIL) { obj.set(pos, val); }
      } else if (val !== NIL) {
        if (typeof key === 'number' && Number.isInteger(key) && key >= 1) {
          obj.set(key, val);
        } else {
          obj.set(typeof key === 'string' ? key : String(key), val);
          onlyArray = false;
        }
      }
      this.ws();
      const d = s.charCodeAt(this.p);
      if (d === 44 || d === 59) this.p++;
      else if (d !== 125) throw this.err("expected ',' or '}'");
    }
    // Finalise: array if keys are exactly 1..n
    let isArr = onlyArray;
    if (isArr) {
      let n = 0;
      for (const k of obj.keys()) { if (typeof k !== 'number') { isArr = false; break; } n++; if (k > maxPos) maxPos = k; }
      if (isArr && maxPos !== n) isArr = false;
    }
    if (isArr) {
      const arr = new Array(obj.size);
      for (const [k, v] of obj) arr[k - 1] = v;
      return arr;
    }
    const o = {};
    for (const [k, v] of obj) o[typeof k === 'number' ? String(k) : k] = v;
    return o;
  }

  // ----- statements -----
  // lvalue: Name { '.' Name | '[' value ']' }
  lvalue() {
    this.ws();
    const s = this.s;
    if (!isIdStart(s.charCodeAt(this.p))) throw this.err(`expected a name, got '${s[this.p] || 'EOF'}'`);
    const path = [this.readName()];
    for (;;) {
      const c = s.charCodeAt(this.p);
      if (c === 46 && isIdStart(s.charCodeAt(this.p + 1))) { this.p++; path.push(this.readName()); continue; }
      if (c === 91 && this.longBracketLevel() < 0) {
        this.p++;
        const k = this.value();
        this.ws();
        if (s.charCodeAt(this.p) !== 93) throw this.err("expected ']'");
        this.p++;
        path.push(typeof k === 'number' ? k : String(k));
        continue;
      }
      break;
    }
    return path;
  }

  skipStatement() {
    // Skip to the end of the line (best effort for lenient mode).
    const e = this.s.indexOf('\n', this.p);
    this.p = e < 0 ? this.n : e + 1;
  }

  parseChunk(lenient) {
    const out = {};
    const ret = [];
    for (;;) {
      this.ws();
      if (this.p >= this.n) break;
      const stmtStart = this.p;
      try {
        const s = this.s;
        if (s.charCodeAt(this.p) === 59) { this.p++; continue; }
        const save = this.p;
        if (isIdStart(s.charCodeAt(this.p))) {
          const kw = this.readName();
          if (kw === 'local') { /* fallthrough: parse as assignment */ }
          else if (kw === 'return') {
            ret.push(this.valueClean());
            continue;
          } else this.p = save;
        }
        const path = this.lvalue();
        this.ws();
        if (this.s.charCodeAt(this.p) !== 61) throw this.err("expected '='");
        this.p++;
        const v = this.valueClean();
        assign(out, path, v);
      } catch (e) {
        if (!lenient || !(e instanceof LuaParseError)) throw e;
        this.p = stmtStart;
        this.skipStatement();
      }
    }
    return { globals: out, returns: ret };
  }
  valueClean() {
    const v = this.value();
    return v === NIL ? undefined : v;
  }
}

const NIL = Symbol('nil');

function assign(root, path, v) {
  let cur = root;
  for (let i = 0; i < path.length - 1; i++) {
    const k = path[i];
    let nx = cur[k];
    if (nx === undefined || nx === null || typeof nx !== 'object') {
      nx = {};
      cur[k] = nx;
    } else if (Array.isArray(nx)) {
      const rebuilt = {};
      nx.forEach((x, ix) => { rebuilt[String(ix + 1)] = x; });
      nx = rebuilt;
      cur[k] = nx;
    }
    cur = nx;
  }
  const last = path[path.length - 1];
  if (v === undefined) delete cur[last];
  else cur[last] = v;
}
/**
 * Parse a SavedVariables text. Returns { globalName: value }.
 * Statements that are not `Name = value` data raise LuaParseError unless opts.lenient is true.
 */
function parseSavedVariables(text, opts) {
  const p = new Parser(text);
  return p.parseChunk(!!(opts && opts.lenient)).globals;
}

/** Parse a Lua data chunk, returning { globals, returns } (supports `return {...}` and a.b[c] = v). */
function parseLuaChunk(text, opts) {
  const p = new Parser(text);
  return p.parseChunk(!!(opts && opts.lenient));
}

/** Parse a single Lua expression (table literal, string, number...). */
function parseLuaValue(text) {
  const p = new Parser(text);
  const v = p.value();
  return v === NIL ? undefined : v;
}

function parseSavedVariablesFile(file, opts) {
  return parseSavedVariables(fs.readFileSync(file, 'utf8'), opts);
}

module.exports = { parseSavedVariables, parseSavedVariablesFile, parseLuaChunk, parseLuaValue, LuaParseError };
