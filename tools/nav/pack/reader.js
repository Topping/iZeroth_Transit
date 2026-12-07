'use strict';
// reader.js - read emitted nav packs (pack.js output) back as plain JS: the one pack reader for the offline
// tools (hub-matrix.js) and tests. The Lua text is evaluated in a bare fengari state (no standard libraries,
// so no io/os/load: data only), never parsed with regexes, so any layout change in pack.js stays readable.
//
//   readPackLua(text | Buffer, mapId?)      -> pack            one Map<id>.lua (or a whole emitLua() string)
//   readPackDir(dir, mapId)                 -> pack            a sub-addon dir: Map<id>.lua then its Regions_*.lua
//                                                              in TOC order (else name order)
//   inflateB64(str)                         -> Buffer          zlib payload of a b64zlib field
//   decodeCoarse(pack)                      -> { portals: { cx, cy, i, j, l }, edges: { from, to, c, y, host, fl } }
//                                              portals v1 (9 bytes) and edges v2 (28 bytes), as Core/NavEngine.lua
//   decodeRegion(str)                       -> { s, n, base } | null    fine region header (v1); s = inflated bytes
//
// pack: the TransitNavPacks[map] table - { schema, build, map, encoding, clusterSize, cellSize, originX, originY,
//   waterCost, climbCost, maxStepDown?, roadDiscount?, refMountSpeed?, clusterN: {"cx:cy": N}, offmesh: [row],
//   coarse: { portals, edges }, regions: {"cx:cy": b64} }. Strings are latin1 (byte-exact).

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { lua, lauxlib, to_luastring } = require('fengari');

function luaError(L, what) {
  const msg = lua.lua_tolstring(L, -1);
  return new Error(what + ': ' + (msg ? Buffer.from(msg).toString('latin1') : 'error'));
}

// value at stack index idx -> JS. Tables: arrays when every key is a positive integer (holes stay undefined),
// else objects; an empty table is {}.
function toJS(L, idx) {
  switch (lua.lua_type(L, idx)) {
    case lua.LUA_TNIL: return undefined;
    case lua.LUA_TBOOLEAN: return lua.lua_toboolean(L, idx);
    case lua.LUA_TNUMBER: return lua.lua_tonumber(L, idx);
    case lua.LUA_TSTRING: return Buffer.from(lua.lua_tolstring(L, idx)).toString('latin1');
    case lua.LUA_TTABLE: {
      idx = lua.lua_absindex(L, idx);
      const keys = [], vals = [];
      let allInt = true;
      lua.lua_pushnil(L);
      while (lua.lua_next(L, idx) !== 0) {
        let k;
        if (lua.lua_type(L, -2) === lua.LUA_TNUMBER) {
          k = lua.lua_tonumber(L, -2);
          if (!(Number.isInteger(k) && k >= 1)) allInt = false;
        } else {
          k = Buffer.from(lua.lua_tolstring(L, -2)).toString('latin1'); // a string key: no in-place conversion
          allInt = false;
        }
        keys.push(k); vals.push(toJS(L, -1));
        lua.lua_pop(L, 1);
      }
      if (allInt && keys.length) {
        const out = new Array(Math.max(...keys));
        keys.forEach((k, n) => { out[k - 1] = vals[n]; });
        return out;
      }
      const out = {};
      keys.forEach((k, n) => { out[k] = vals[n]; });
      return out;
    }
    default: throw new Error('reader.js: unexpected Lua value type ' + lua.lua_typename(L, lua.lua_type(L, idx)));
  }
}

// run chunks (Buffers/strings) in one bare state -> TransitNavPacks as JS
function evalChunks(chunks) {
  const L = lauxlib.luaL_newstate();
  try {
    for (const { name, data } of chunks) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'latin1');
      const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.length);
      if (lauxlib.luaL_loadbuffer(L, u8, u8.length, to_luastring('@' + name)) !== lua.LUA_OK) throw luaError(L, 'reader.js: cannot parse ' + name);
      if (lua.lua_pcall(L, 0, 0, 0) !== lua.LUA_OK) throw luaError(L, 'reader.js: cannot run ' + name);
    }
    lua.lua_getglobal(L, to_luastring('TransitNavPacks'));
    const packs = toJS(L, -1);
    if (!packs || typeof packs !== 'object') throw new Error('reader.js: the chunks define no TransitNavPacks table');
    return packs;
  } finally {
    // fengari states are plain JS objects: dropping L frees them
  }
}

function pick(packs, mapId) {
  const pk = Array.isArray(packs) ? null : packs;
  let p;
  if (mapId !== undefined) p = Array.isArray(packs) ? packs[mapId - 1] : pk[mapId];
  else {
    const vals = Array.isArray(packs) ? packs.filter(Boolean) : Object.values(pk);
    if (vals.length !== 1) throw new Error('reader.js: ' + vals.length + ' packs defined; pass the map id');
    p = vals[0];
  }
  if (!p) throw new Error('reader.js: no TransitNavPacks[' + mapId + ']');
  return normalize(p);
}

// stable shapes regardless of how empty tables came back
function normalize(p) {
  const asObj = v => (v && !Array.isArray(v) ? v : {});
  p.clusterN = asObj(p.clusterN);
  p.regions = asObj(p.regions);
  p.offmesh = Array.isArray(p.offmesh) ? p.offmesh : Object.values(p.offmesh || {});
  if (!p.coarse || typeof p.coarse.portals !== 'string' || typeof p.coarse.edges !== 'string') throw new Error('reader.js: pack ' + p.map + ' has no coarse layer');
  return p;
}

function readPackLua(text, mapId) {
  return pick(evalChunks([{ name: 'Map' + (mapId === undefined ? '' : mapId) + '.lua', data: text }]), mapId);
}

function tocFiles(dir) {
  const toc = fs.readdirSync(dir).find(f => /\.toc$/i.test(f));
  if (!toc) return null;
  return fs.readFileSync(path.join(dir, toc), 'utf8').split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#'))
    .map(s => s.replace(/\\/g, '/'));
}

function readPackDir(dir, mapId) {
  const head = `Map${mapId}.lua`;
  let files = tocFiles(dir);
  if (!files || !files.includes(head)) {
    files = [head].concat(fs.readdirSync(dir).filter(f => /^Regions_\d+\.lua$/.test(f)).sort());
  }
  return pick(evalChunks(files.map(f => ({ name: f, data: fs.readFileSync(path.join(dir, f)) }))), mapId);
}

const inflateB64 = (s) => zlib.inflateSync(Buffer.from(s, 'base64'));

// coarse layer: portals v1 = u8 version, u24 count, count x { i16 cx, i16 cy, u16 i, u16 j, u8 layer };
// edges v2 = u8 version, u24 count, count x { u24 from, u24 to, u24 cost[3] (x4), u24 yards[3] (x4), u24 host (x4), u8 flags }
// cost / yards columns: [0] foot, [1] reference mount, [2] water walking.
function decodeCoarse(pack) {
  const ps = inflateB64(pack.coarse.portals), es = inflateB64(pack.coarse.edges);
  if (ps[0] !== 1) throw new Error('reader.js: coarse portals version ' + ps[0] + ' (need 1)');
  if (es[0] !== 2) throw new Error('reader.js: coarse edges version ' + es[0] + ' (need 2)');
  const np = ps.readUIntLE(1, 3), ne = es.readUIntLE(1, 3);
  const portals = { cx: new Int32Array(np), cy: new Int32Array(np), i: new Int32Array(np), j: new Int32Array(np), l: new Uint8Array(np) };
  for (let k = 0; k < np; k++) {
    const o = 4 + k * 9;
    portals.cx[k] = ps.readInt16LE(o); portals.cy[k] = ps.readInt16LE(o + 2);
    portals.i[k] = ps.readUInt16LE(o + 4); portals.j[k] = ps.readUInt16LE(o + 6); portals.l[k] = ps[o + 8];
  }
  const edges = { from: new Int32Array(ne), to: new Int32Array(ne), c: [new Float64Array(ne), new Float64Array(ne), new Float64Array(ne)],
    y: [new Float64Array(ne), new Float64Array(ne), new Float64Array(ne)], host: new Float64Array(ne), fl: new Uint8Array(ne) };
  for (let e = 0; e < ne; e++) {
    const o = 4 + e * 28;
    edges.from[e] = es.readUIntLE(o, 3); edges.to[e] = es.readUIntLE(o + 3, 3);
    for (let q = 0; q < 3; q++) { edges.c[q][e] = es.readUIntLE(o + 6 + q * 3, 3) / 4; edges.y[q][e] = es.readUIntLE(o + 15 + q * 3, 3) / 4; }
    edges.host[e] = es.readUIntLE(o + 24, 3) / 4; edges.fl[e] = es[o + 27];
  }
  return { portals, edges };
}

// fine region v1: u8 version, u16 N, ..., cell table at 8 (N*N x 4 bytes), spans after (8 bytes each)
function decodeRegion(str) {
  if (!str) return null;
  const s = inflateB64(str);
  if (s.length < 8 || s[0] !== 1) return null;
  const n = s.readUInt16LE(1);
  return n >= 1 ? { s, n, base: 8 + n * n * 4 } : null;
}

module.exports = { readPackLua, readPackDir, inflateB64, decodeCoarse, decodeRegion, toJS };
