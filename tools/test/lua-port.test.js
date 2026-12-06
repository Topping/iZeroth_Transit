'use strict';
// Static checks on the addon's Lua (a cheap syntax smoke test that needs no Lua VM):
//   * a tokenizer that understands Lua strings, long strings and comments;
//   * balanced function/if/do/for/while/repeat ... end/until blocks and balanced brackets;
//   * Lua 5.1 only: no goto, no //, no bitwise operators, no table.unpack / utf8;
//   * globals written are only the allowed ones; every Transit* global read is defined by one of our files;
//   * every field read from a module (WS.State.X, State.X, ...) is defined in the module's file.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const TOC = fs.readFileSync(path.join(ROOT, 'iZeroth_Transit.toc'), 'utf8').split(/\r?\n/).filter(l => l && !l.startsWith('#')).map(l => l.trim());
const CORE = TOC.filter(f => f.startsWith('Core'));
const ALLOWED_GLOBALS = new Set(['Transit', 'TransitDB', 'TransitGraph', 'TransitZones', 'TransitSelfTest', 'TransitRoutes', 'SLASH_TRANSIT1', 'SlashCmdList', 'BINDING_HEADER_TRANSIT', 'BINDING_NAME_TRANSIT_OPEN']);
const KEYWORDS = new Set(['and', 'break', 'do', 'else', 'elseif', 'end', 'false', 'for', 'function', 'if', 'in', 'local', 'nil', 'not', 'or', 'repeat', 'return', 'then', 'true', 'until', 'while', 'goto']);

function tokenize(src, file) {
  const toks = [];
  let i = 0, line = 1;
  const n = src.length;
  const err = m => { throw new Error(`${file}:${line}: ${m}`); };
  const longOpen = at => { const m = /^\[(=*)\[/.exec(src.slice(at, at + 64)); return m ? m[1].length : -1; };
  const skipLong = (at, level) => {
    const close = ']' + '='.repeat(level) + ']';
    const e = src.indexOf(close, at);
    if (e < 0) err('unterminated long string/comment');
    for (let k = at; k < e; k++) if (src[k] === '\n') line++;
    return e + close.length;
  };
  while (i < n) {
    const c = src[i];
    if (c === '\n') { line++; i++; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (src.startsWith('--', i)) {
      const lv = longOpen(i + 2);
      if (lv >= 0) { i = skipLong(i + 2 + lv + 2, lv); continue; }
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (c === '[') { const lv = longOpen(i); if (lv >= 0) { const s = i; i = skipLong(i + lv + 2, lv); toks.push({ t: 'str', v: src.slice(s, i), line }); continue; } }
    if (c === '"' || c === "'") {
      let k = i + 1;
      for (;;) {
        if (k >= n) err('unterminated string');
        const d = src[k];
        if (d === '\\') { if (src[k + 1] === '\n') line++; k += 2; continue; }
        if (d === '\n') err('newline in string');
        if (d === c) break;
        k++;
      }
      toks.push({ t: 'str', v: src.slice(i, k + 1), line }); i = k + 1; continue;
    }
    const num = /^(0[xX][0-9a-fA-F]+|\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)/.exec(src.slice(i, i + 40));
    if (num && !/[A-Za-z_]/.test(c)) { toks.push({ t: 'num', v: num[0], line }); i += num[0].length; continue; }
    const nm = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i, i + 80));
    if (nm) { toks.push({ t: KEYWORDS.has(nm[0]) ? 'kw' : 'name', v: nm[0], line }); i += nm[0].length; continue; }
    const op = /^(\.\.\.|\.\.|==|~=|<=|>=|\/\/|<<|>>|::|[-+*/%^#<>=(){}\[\];:,.~&|])/.exec(src.slice(i, i + 3));
    if (!op) err('unexpected character ' + JSON.stringify(c));
    toks.push({ t: 'op', v: op[0], line }); i += op[0].length;
  }
  return toks;
}

function checkBlocks(toks, file) {
  const stack = [];
  const br = [];
  const pairs = { ')': '(', ']': '[', '}': '{' };
  for (const k of toks) {
    if (k.t === 'kw') {
      const v = k.v;
      if (v === 'goto') throw new Error(`${file}:${k.line}: goto is not Lua 5.1`);
      if (v === 'function' || v === 'if' || v === 'repeat') stack.push({ v, line: k.line });
      else if (v === 'for' || v === 'while') stack.push({ v, line: k.line, wantDo: true });
      else if (v === 'do') {
        const top = stack[stack.length - 1];
        if (top && top.wantDo) top.wantDo = false; else stack.push({ v: 'do', line: k.line });
      } else if (v === 'end') {
        const top = stack.pop();
        if (!top || top.v === 'repeat') throw new Error(`${file}:${k.line}: 'end' without an open block`);
        if (top.wantDo) throw new Error(`${file}:${k.line}: '${top.v}' (line ${top.line}) closed before its 'do'`);
      } else if (v === 'until') {
        const top = stack.pop();
        if (!top || top.v !== 'repeat') throw new Error(`${file}:${k.line}: 'until' without 'repeat'`);
      } else if ((v === 'then' || v === 'elseif' || v === 'else') && !stack.some(s => s.v === 'if')) {
        throw new Error(`${file}:${k.line}: '${v}' outside an if`);
      }
    } else if (k.t === 'op') {
      if (['//', '<<', '>>', '&', '|', '::'].includes(k.v) || (k.v === '~')) throw new Error(`${file}:${k.line}: '${k.v}' is not Lua 5.1`);
      if ('([{'.includes(k.v)) br.push(k);
      else if (')]}'.includes(k.v)) {
        const o = br.pop();
        if (!o || o.v !== pairs[k.v]) throw new Error(`${file}:${k.line}: unbalanced '${k.v}'`);
      }
    }
  }
  if (stack.length) throw new Error(`${file}: unclosed '${stack[stack.length - 1].v}' from line ${stack[stack.length - 1].line}`);
  if (br.length) throw new Error(`${file}: unclosed '${br[br.length - 1].v}' from line ${br[br.length - 1].line}`);
}

// file-wide locals (imprecise on purpose: any name declared local, as a parameter or loop variable anywhere)
function localsOf(toks) {
  const L = new Set();
  for (let i = 0; i < toks.length; i++) {
    const k = toks[i];
    if (k.t === 'kw' && k.v === 'local') {
      let j = i + 1;
      if (toks[j] && toks[j].v === 'function') { L.add(toks[j + 1].v); continue; }
      while (toks[j] && toks[j].t === 'name') { L.add(toks[j].v); if (toks[j + 1] && toks[j + 1].v === ',') j += 2; else break; }
    } else if (k.t === 'kw' && k.v === 'function') {
      let j = i + 1;
      while (toks[j] && toks[j].v !== '(') j++;
      j++;
      while (toks[j] && toks[j].v !== ')') { if (toks[j].t === 'name') L.add(toks[j].v); j++; }
    } else if (k.t === 'kw' && k.v === 'for') {
      let j = i + 1;
      while (toks[j] && toks[j].t === 'name') { L.add(toks[j].v); if (toks[j + 1] && toks[j + 1].v === ',') j += 2; else break; }
    }
  }
  return L;
}

// global reads and writes; braces depth tells table keys from assignments
function globalsOf(toks) {
  const L = localsOf(toks);
  const reads = new Map(), writes = new Map();
  let depth = 0;
  for (let i = 0; i < toks.length; i++) {
    const k = toks[i];
    if (k.t === 'op' && k.v === '{') depth++;
    if (k.t === 'op' && k.v === '}') depth--;
    if (k.t !== 'name' || L.has(k.v)) continue;
    const p = toks[i - 1], nx = toks[i + 1];
    if (p && (p.v === '.' || p.v === ':')) continue;
    if (p && p.v === 'goto') continue;
    if (nx && nx.v === '=' && depth > 0) continue;           // table key
    const isWrite = (nx && nx.v === '=') || (p && p.v === 'function' && nx && nx.v === '(');
    (isWrite ? writes : reads).set(k.v, k.line);
  }
  return { reads, writes };
}

// iZeroth_Transit.toc is locked until WP-1/2-INT: skip files it still lists but WP-1B deleted, and scan Data\Zones.lua
// (not in the TOC yet) too.
const { RETIRED_FILES } = require('./lua-harness');
const SCAN = TOC.filter(f => !RETIRED_FILES.has(f));
if (!SCAN.includes('Data\\Zones.lua')) SCAN.unshift('Data\\Zones.lua');
const FILES = SCAN.map(f => ({ f, src: fs.readFileSync(path.join(ROOT, f), 'utf8') }));

test('every Lua file tokenizes and has balanced blocks and brackets (Lua 5.1 subset)', () => {
  for (const { f, src } of FILES) {
    const toks = tokenize(src, f);
    checkBlocks(toks, f);
    if (f.startsWith('Core')) {
      assert.ok(!/\btable\.unpack\b|\butf8\./.test(src), f + ': table.unpack/utf8 are not Lua 5.1');
      assert.ok(src.charCodeAt(0) !== 0xfeff, f + ': starts with a byte order mark');
    }
  }
});

test('the tokenizer catches broken code (self-check)', () => {
  assert.throws(() => checkBlocks(tokenize('if a then x() ', 't'), 't'));
  assert.throws(() => checkBlocks(tokenize('for i=1,2 do end end', 't'), 't'));
  assert.throws(() => checkBlocks(tokenize('local s = "abc', 't'), 't'));
  assert.throws(() => checkBlocks(tokenize('x = a // 2', 't'), 't'));
  assert.doesNotThrow(() => checkBlocks(tokenize('local s = [==[ end ]] ]==] --[[ if ]] while x do repeat y() until z end', 't'), 't'));
});

test('globals: only the allowed ones are written; every Transit* global read is defined', () => {
  const written = new Set();
  const report = new Map();
  for (const { f, src } of FILES) {
    const { reads, writes } = globalsOf(tokenize(src, f));
    for (const [g, line] of writes) {
      assert.ok(ALLOWED_GLOBALS.has(g), `${f}:${line} writes global ${g}`);
      written.add(g);
    }
    for (const [g, line] of reads) if (!writes.has(g)) report.set(g, (report.get(g) || []).concat(f + ':' + line));
  }
  for (const [g, where] of report) if (/^Transit|^SLASH_TRANSIT/.test(g)) assert.ok(written.has(g), `global ${g} read at ${where[0]} is never defined`);
  // the other globals read are the game's API and Lua's library (listed for the record)
  const others = Array.from(report.keys()).filter(g => !/^Transit/.test(g)).sort();
  assert.ok(others.length > 0);
  console.log('# globals read from the game / Lua: ' + others.join(' '));
});

test('every module field read (WS.X, State.X, ...) is defined in some Core file', () => {
  const defined = new Map(); // module -> Set(field)
  const reads = [];
  const def = (m, k) => { if (!defined.has(m)) defined.set(m, new Set()); defined.get(m).add(k); };
  for (const { f, src } of FILES.filter(x => x.f.startsWith('Core'))) {
    const toks = tokenize(src, f);
    const alias = new Map([['WS', 'WS'], ['Transit', 'WS']]);
    // local X = {} ; WS.Name = X     and     local A, B = WS.Name1, WS.Name2
    for (let i = 0; i + 4 < toks.length; i++) {
      if (toks[i].v === 'WS' && toks[i + 1].v === '.' && toks[i + 3].v === '=' && toks[i + 4].t === 'name' && toks[i + 5] && toks[i + 5].v !== '.') alias.set(toks[i + 4].v, toks[i + 2].v);
    }
    for (let i = 0; i < toks.length; i++) {
      if (toks[i].v !== 'local') continue;
      const names = []; let j = i + 1;
      while (toks[j] && toks[j].t === 'name') { names.push(toks[j].v); if (toks[j + 1].v === ',') j += 2; else { j++; break; } }
      if (!toks[j] || toks[j].v !== '=') continue;
      j++;
      for (const nm of names) {
        if (toks[j] && toks[j].v === 'WS' && toks[j + 1].v === '.' && toks[j + 2].t === 'name' && (!toks[j + 3] || toks[j + 3].v !== '.')) { alias.set(nm, toks[j + 2].v); j += 3; }
        else break;
        if (toks[j] && toks[j].v === ',') j++; else break;
      }
    }
    for (let i = 0; i + 2 < toks.length; i++) {
      const a = toks[i], dot = toks[i + 1], fld = toks[i + 2];
      if (a.t !== 'name' || dot.v !== '.' || fld.t !== 'name' || !alias.has(a.v)) continue;
      if (toks[i - 1] && toks[i - 1].v === '.') continue;
      const mod = alias.get(a.v);
      const key = mod === 'WS' ? 'WS' : mod;
      // writes: X.f = ..., function X.f(, or X.f, X.g = ...
      const after = toks[i + 3];
      const isWrite = (after && (after.v === '=' || (after.v === ',' && toks.slice(i, i + 12).some(t => t.v === '=')))) || (toks[i - 1] && toks[i - 1].v === 'function');
      if (isWrite && !(after && after.v === '==')) def(key, fld.v);
      else reads.push({ key, fld: fld.v, where: f + ':' + a.line });
    }
  }
  const missing = reads.filter(r => !(defined.get(r.key) && defined.get(r.key).has(r.fld)) && !(r.key === 'WS' && defined.has(r.fld)));
  assert.deepEqual(missing.map(r => `${r.key}.${r.fld} at ${r.where}`), []);
});

module.exports = { tokenize, checkBlocks };
