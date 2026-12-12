'use strict';
// WP-3C / WP-5.5: offline nav packer (tools/nav/pack) -> Core/NavEngine.lua, end to end in fengari.
//
// 1. Synthetic .mmtile round trips (always run): parser coordinate frame, a flag-free schema 2
//    multi-floor raster + water (the engine refuses the packer's legacy --schema 1), and a schema 2 world with mixed per-cluster N, a cliff (one-way drop links), a ramp,
//    WMO indoor floor (area 12), a road mask tile, a hostile zone and an off-mesh lift.
// 2. Real TrinityCore MMAP v16 tiles (skipped when absent), schema 2 with roads + nav-zones.json:
//    map 0 indoor spike (Elwynn + Stormwind + Ironforge, area 12), map 1 spikes (Thunder Bluff lift,
//    Crossroads / Gold Road), map 2991 (Zephras Isle), the refused --schema 1 format and the
//    --addon-dir emitter. Outputs go to a private os.tmpdir() dir (removed after the run); a report goes next to the tiles.
//    Tiles (tools/nav/bake.sh layout under TRANSIT_EXTRACT_OUT; no default - unset = these tests skip):
//      TRANSIT_MMAPS (default $TRANSIT_EXTRACT_OUT/mmaps), TRANSIT_MMAPS_INDOORS (default
//      $TRANSIT_EXTRACT_OUT/spike-indoors/mmaps when present, else the full mmaps), roads: TRANSIT_ROADS (default .../roads).
// 3. Shared tools: pack/reader.js round trips, the --roads guard, and cost.js makeProfile == NavEngine profileOf.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const { newState, ROOT, installEncoding } = require('./lua-harness');
const { parseTile, listTiles, buildAdjacency, AREA } = require('../nav/pack/mmtile');
const { rasterize } = require('../nav/pack/raster');
const { packMap, emitAddon, CONTINENT_TILES } = require('../nav/pack/pack');
const { readPackLua, readPackDir, decodeCoarse } = require('../nav/pack/reader');
const os = require('os');
const { snap, dijkstra } = require('../nav/pack/refsearch');
const { MeshIndex } = require('../nav/pack/meshindex');
const { chooseClusterN } = require('../nav/pack/adaptive');
const { F, makeProfile } = require('../nav/pack/cost');
const G = require('../nav/pack/grid');

const EXTRACT = process.env.TRANSIT_EXTRACT_OUT || null;
const under = (...p) => (EXTRACT ? path.join(EXTRACT, ...p) : null);
const MMAPS = process.env.TRANSIT_MMAPS || under('mmaps');
const MMAPS_IN = process.env.TRANSIT_MMAPS_INDOORS || (under('spike-indoors', 'mmaps') && fs.existsSync(under('spike-indoors', 'mmaps')) ? under('spike-indoors', 'mmaps') : MMAPS);
const ROADS = process.env.TRANSIT_ROADS || under('roads');
const ZONES = path.join(ROOT, 'tools', 'data', 'nav-zones.json');
// test-time outputs live in one private temp dir (created on first use, removed in test.after) - never tools/out
let OUT_DIR = null;
const out = (...p) => { if (!OUT_DIR) OUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'transit-nav-pack-')); return path.join(OUT_DIR, ...p); };
// read-only: full-continent measurements written by tools/nav/pack/bench.js (gitignored tools/out)
const BENCH = path.join(ROOT, 'tools', 'out');
const REPORT = process.env.TRANSIT_NAV_REPORT || under('wp55-pack-v2-report.txt');
const has = (dir, map) => { if (!dir) return false; try { return listTiles(dir, map).length > 0; } catch (e) { return false; } };
const HAVE = has(MMAPS, 1) && has(MMAPS, 2991) && has(MMAPS_IN, 0) && !!ROADS && fs.existsSync(ROADS) && fs.existsSync(ZONES);
const real = HAVE ? test : test.skip;
const ADT = 533.33333;

// ---------------------------------------------------------------------------
//  Synthetic tiles (world coords in, Detour frame on disk)
// ---------------------------------------------------------------------------
function makeTile({ tx = 0, ty = 0, polys }) {
  const verts = [], vkey = new Map();
  const vid = (p) => {
    const k = p.join(',');
    if (!vkey.has(k)) { vkey.set(k, verts.length); verts.push(p); }
    return vkey.get(k);
  };
  const P = polys.map(p => ({ vs: p.v.map(vid), area: p.area, flags: p.area === 9 ? 4 : 1 }));
  const edgeOwner = new Map();
  P.forEach((p, pi) => p.vs.forEach((v, k) => edgeOwner.set(v + ':' + p.vs[(k + 1) % p.vs.length], pi)));
  const nVert = verts.length, nPoly = P.length;
  const size = 100 + nVert * 12 + nPoly * 32 + nPoly * 12;
  const buf = Buffer.alloc(20 + size);
  buf.writeUInt32LE(0x4d4d4150, 0); buf.writeUInt32LE(7, 4); buf.writeUInt32LE(16, 8); buf.writeUInt32LE(size, 12); buf.writeUInt8(1, 16);
  let o = 20;
  const DNAV = ('D'.charCodeAt(0) << 24) | ('N'.charCodeAt(0) << 16) | ('A'.charCodeAt(0) << 8) | 'V'.charCodeAt(0);
  [DNAV, 7, tx, ty, 0, 0, nPoly, nVert, 0, nPoly, 0, 0, 0, 0, 0].forEach((v, k) => buf.writeInt32LE(v | 0, o + 4 * k));
  const xs = verts.map(v => v[0]), ys = verts.map(v => v[1]), zs = verts.map(v => v[2]);
  [2, 0.6, 1.6, Math.min(...ys), Math.min(...zs), Math.min(...xs), Math.max(...ys), Math.max(...zs), Math.max(...xs), 1]
    .forEach((v, k) => buf.writeFloatLE(v, o + 60 + 4 * k));
  o += 100;
  for (const [x, y, z] of verts) { buf.writeFloatLE(y, o); buf.writeFloatLE(z, o + 4); buf.writeFloatLE(x, o + 8); o += 12; }
  P.forEach((p) => {
    p.vs.forEach((v, k) => {
      buf.writeUInt16LE(v, o + 4 + 2 * k);
      const other = edgeOwner.get(p.vs[(k + 1) % p.vs.length] + ':' + v);
      buf.writeUInt16LE(other === undefined ? 0 : other + 1, o + 16 + 2 * k);
    });
    buf.writeUInt16LE(p.flags, o + 28); buf.writeUInt8(p.vs.length, o + 30); buf.writeUInt8(p.area, o + 31);
    o += 32;
  });
  return buf;      // detail meshes all zero: triangle fans over the polygons
}

// ground | water channel | ground, all z 0, plus a free-standing deck at z 8 over the channel
function syntheticTile() {
  return makeTile({ polys: [
    { v: [[0, 0, 0], [24, 0, 0], [24, 40, 0], [0, 40, 0]], area: 11 },
    { v: [[24, 0, 0], [36, 0, 0], [36, 40, 0], [24, 40, 0]], area: 9 },
    { v: [[36, 0, 0], [60, 0, 0], [60, 40, 0], [36, 40, 0]], area: 11 },
    { v: [[18, 28, 8], [42, 28, 8], [42, 36, 8], [18, 36, 8]], area: 11 },
  ] });
}

// schema 2 world (x east, y north): plateau A (z 10) with a 10 yd cliff east onto lowland B1 (z 0), a
// ramp north of A down to B2 / B1, and an indoor hall (area 12) east of B1.
//   A  [0,24] x [0,24] z 10      ramp [0,24] x [24,40] z 10 -> 0      B2 [0,24] x [40,48] z 0
//   B1 [24,64] x [0,48] z 0      hall [64,80] x [0,48] z 0 (indoors)
function worldTile() {
  return makeTile({ polys: [
    { v: [[0, 0, 10], [24, 0, 10], [24, 24, 10], [0, 24, 10]], area: 11 },
    { v: [[0, 24, 10], [24, 24, 10], [24, 40, 0], [0, 40, 0]], area: 11 },
    { v: [[0, 40, 0], [24, 40, 0], [24, 48, 0], [0, 48, 0]], area: 11 },
    { v: [[24, 0, 0], [64, 0, 0], [64, 48, 0], [24, 48, 0], [24, 40, 0]], area: 11 },
    { v: [[64, 0, 0], [80, 0, 0], [80, 48, 0], [64, 48, 0]], area: 12 },
  ] });
}
// road mask tile covering the synthetic world: road for world y in [4, 8] (README lookup formula)
function worldRoad(map) {
  const b = Buffer.alloc(24 + 8192);
  b.write('ROAD', 0, 'latin1'); b.writeUInt16LE(1, 4); b.writeUInt16LE(256, 6); b.writeInt16LE(31, 8); b.writeInt16LE(31, 10);
  b.writeUInt32LE(map, 12);
  let n = 0;
  for (let r = 0; r < 256; r++) {
    for (let c = 0; c < 256; c++) {
      const y = (32 - 31) * 533.3333 - (c + 0.5) * 533.3333 / 256;
      if (y < 4 || y > 8) continue;
      const i = r * 256 + c;
      b[24 + (i >> 3)] |= 1 << (i & 7); n++;
    }
  }
  b.writeUInt32LE(n, 16);
  return b;
}
const WORLD_ZONES = (map) => ({
  hostileZones: { [map]: [{ name: 'Hall', x: 72, y: 40, radius: 5, hostileTo: 'Alliance' }] },
  offmesh: { [map]: [{ id: 'lift', label: 'Test Lift', kind: 'elevator', bidir: true, costSec: 6, yards: 12, from: { x: 59, y: 43, z: 0 }, to: { x: 3, y: 3, z: 10 } }] },
});

// ---------------------------------------------------------------------------
//  fengari engine
// ---------------------------------------------------------------------------
function engine() {
  const h = installEncoding(newState());
  h.exec('Transit = {}; WS = Transit');
  h.file('Core/Heap.lua');
  h.file('Core/NavEngine.lua');
  h.exec('TransitNavPacks = TransitNavPacks or {}; __dps = debugprofilestop');
  return h;
}
const luaPt = (p) => `{x=${p.x},y=${p.y}${typeof p.z === 'number' ? ',z=' + p.z : ''}}`;
function find(h, map, a, b, opts = '{}') {
  const t0 = Date.now();
  h.exec(`__r = nil
    __job = Transit.NavEngine.Find(${map}, ${luaPt(a)}, ${luaPt(b)}, function(pts, c, job)
      __r = { pts = pts, c = c, yards = job.yards, cells = job.cells, stats = job.stats } end, ${opts})
    for i = 1, 1000000 do if not Transit.NavEngine.Step(50) then break end end`);
  const r = h.json('{ r = __r, frames = __job.frames, maxSliceMs = __job.maxSliceMs }');
  return Object.assign({ pts: null }, r.r || {}, { frames: r.frames, maxSliceMs: r.maxSliceMs, ms: Date.now() - t0 });
}
function findMany(h, map, p, targets, reverse, opts = '{}') {
  const t0 = Date.now();
  h.exec(`__r = nil
    Transit.NavEngine.FindMany(${map}, ${luaPt(p)}, {${targets.map(luaPt).join(',')}}, function(costs, reason, job)
      local c, y = {}, {}
      for i = 1, ${targets.length} do c[i] = costs and costs[i] or false; y[i] = job.yards and job.yards[i] or false end
      __r = { costs = c, yards = y, reason = reason } end, ${opts}, ${reverse ? 'true' : 'false'})
    for i = 1, 1000000 do if not Transit.NavEngine.Step(50) then break end end`);
  return Object.assign(h.json('__r'), { ms: Date.now() - t0 });
}
const tags = (pts) => (pts || []).filter(p => p.kind).map(p => p.kind + ':' + p.label + (p.arrive ? '>' : ''));

function samples(pts, step) {
  const out = [];
  for (let k = 1; k < pts.length; k++) {
    const p = pts[k - 1], q = pts[k];
    const n = Math.max(1, Math.ceil(Math.hypot(q.x - p.x, q.y - p.y) / step));
    for (let t = 0; t <= n; t++) out.push({ x: p.x + (q.x - p.x) * t / n, y: p.y + (q.y - p.y) * t / n, z: p.z + (q.z - p.z) * t / n, zlo: Math.min(p.z, q.z), zhi: Math.max(p.z, q.z) });
  }
  return out;
}
function minDist(pts, x, y) { return Math.min(...samples(pts, 2).map(s => Math.hypot(s.x - x, s.y - y))); }
// column spans of the packed grid at world (x, y): [{ s, z, surf, flags }]
function column(g, x, y) {
  const c = G.cellAt(g, x, y);
  if (c < 0) return [];
  const out = [];
  for (let s = g.colStart[c]; s < g.colStart[c + 1]; s++) out.push({ s, z: g.zq[s] / 4, surf: g.surf[s], flags: g.flags[s] });
  return out;
}
// span of the column at (x, y) nearest z
function spanNear(g, x, y, z, tol = 3) {
  let best = null;
  for (const t of column(g, x, y)) if (Math.abs(t.z - z) <= tol && (!best || Math.abs(t.z - z) < Math.abs(best.z - z))) best = t;
  return best;
}
const PK2 = (pack) => ({ schema: 2, waterCost: pack.waterCost, climbCost: pack.climbCost, roadDiscount: pack.roadDiscount, maxStepDown: pack.maxStepDown });
const ref = (g, a, b, opts = {}, pk = null) => {
  const sa = snap(g, a.x, a.y, a.z), sb = snap(g, b.x, b.y, b.z);
  const r = dijkstra(g, sa, Object.assign({ goal: sb }, opts), pk);
  return { c: r.dist[sb], y: r.yards[sb] };
};
// count spans with all `flags` bits inside a world rectangle
function countFlag(g, bits, x0, x1, y0, y1) {
  let n = 0;
  for (let s = 0; s < g.zq.length; s++) {
    if ((g.flags[s] & bits) !== bits) continue;
    const p = G.spanInfo(g, s);
    if (p.x >= x0 && p.x <= x1 && p.y >= y0 && p.y <= y1) n++;
  }
  return n;
}

function luacCheck(file) {
  if (process.platform === 'win32') {
    // WSL checkout run by Windows node: hand the file to the distro's luac5.1
    const m = /^\\\\wsl(?:\.localhost|\$)\\[^\\]+(\\.*)$/i.exec(file);
    if (!m) return { skipped: 'not a WSL path' };
    const r = spawnSync('wsl.exe', ['-e', '/usr/bin/luac5.1', '-p', m[1].replace(/\\/g, '/')], { encoding: 'utf8' });
    if (r.error || r.status === null) return { skipped: 'wsl.exe unavailable' };
    return { status: r.status, err: (r.stderr || '') + (r.stdout || '') };
  }
  if (!fs.existsSync('/usr/bin/luac5.1')) return { skipped: 'no /usr/bin/luac5.1' };
  const r = spawnSync('/usr/bin/luac5.1', ['-p', file], { encoding: 'utf8' });
  return { status: r.status, err: r.stderr };
}

// ---------------------------------------------------------------------------
//  Synthetic
// ---------------------------------------------------------------------------
test('mmtile parser: Detour (y, z, x) frame -> world (x, y, z), polys, areas (incl. 12 indoors), size check', () => {
  const t = parseTile(syntheticTile(), 'synthetic');
  assert.equal(t.mmapVersion, 16);
  assert.equal(t.polys.length, 4);
  assert.deepEqual(Array.from(t.verts.subarray(0, 3)), [0, 0, 0]);
  const deck = t.polys[3].verts.map(v => [t.verts[v * 3], t.verts[v * 3 + 1], t.verts[v * 3 + 2]]);
  assert.deepEqual(deck[1], [42, 28, 8], 'world x, y, z restored');
  assert.deepEqual([t.bmin.x, t.bmin.y, t.bmin.z, t.bmax.x, t.bmax.y, t.bmax.z], [0, 0, 0, 60, 40, 8]);
  assert.deepEqual(t.polys.map(p => p.area), [11, 9, 11, 11]);
  assert.deepEqual(t.polys[1].neis.filter(n => n).sort(), [1, 3], 'water shares edges with both banks');
  assert.deepEqual(t.polys[3].neis.filter(n => n), [], 'deck is free-standing');
  const bad = syntheticTile();
  bad.writeUInt32LE(bad.readUInt32LE(12) + 4, 12);
  assert.throws(() => parseTile(bad, 'bad'), /header size/);
  assert.equal(AREA.GROUND_INDOORS, 12);
  assert.deepEqual(parseTile(worldTile(), 'world').polys.map(p => p.area), [11, 11, 11, 11, 12]);
  const csr = buildAdjacency([parseTile(worldTile(), 'world')], { csr: true });
  assert.deepEqual(Array.from(csr.nbList.subarray(csr.nbStart[0], csr.nbStart[1])), [0, 1], 'plateau: itself + ramp, not the lowland below the cliff');
});

test('schema 2 raster + pack (no roads / zones): water, separate deck layer, engine routes it; schema 1 refused', () => {
  const tiles = [parseTile(syntheticTile(), 'synthetic')];
  const opts = { clusterSize: 32, cellSize: 2, originX: 0, originY: 0, minComponent: 4, minPortalComponent: 0, maxRun: 4, spanner: 1 };
  const g = rasterize(tiles, buildAdjacency(tiles), opts);
  const col = (x, y) => column(g, x, y).map(({ z, surf }) => ({ z, surf }));
  assert.deepEqual(col(5, 5), [{ z: 0, surf: 1 }]);
  assert.deepEqual(col(30, 5), [{ z: 0, surf: 2 }], 'channel is water');
  const under = col(30, 31);
  assert.equal(under.length, 2, 'deck over the channel keeps two floors');
  assert.deepEqual(under.map(s => s.surf).sort(), [1, 2]);
  assert.equal(under[0].surf, 2, 'layer 0 = the large component (channel), deck second');
  for (let s = 0; s < g.zq.length; s++) {
    for (let d = 0; d < 8; d++) {
      const t = g.link[s * 8 + d];
      if (t >= 0) assert.ok(Math.abs(g.zq[t] - g.zq[s]) < 8, 'no link between deck and ground');
    }
  }
  const dir = out('synthetic-mmaps');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '0777_00_00.mmtile'), syntheticTile());
  // waterCost 4: swimming at 4 / 0.67 per yard, so the channel stays clearly dearer than water walking
  const { lua, stats, pack, grid: pg } = packMap(Object.assign({ mmaps: dir, map: 777, schema: 2, adaptive: 'off', waterCost: 4 }, opts));
  assert.equal(pack.schema, 2);
  assert.equal(stats.clusters, 4);
  assert.equal(stats.coarse.edgeVersion, 2);
  assert.ok(stats.coarse.portals > 0 && stats.coarse.edges > 0, JSON.stringify(stats.coarse));
  assert.equal((pack.offmesh || []).length, 0, 'no off-mesh links without zones');
  assert.match(lua, /schema = 2, build/);
  for (let s = 0; s < pg.zq.length; s++) assert.equal(pg.flags[s] & (F.ROAD | F.INDOORS | F.HOSTILE_A | F.HOSTILE_H), 0, 'no road / indoor / hostile flags');
  const h = engine();
  h.exec(lua);
  const a = { x: 3, y: 5 }, b = { x: 57, y: 5 };
  const dry = find(h, 777, a, b), ww = find(h, 777, a, b, '{ waterWalking = true }');
  assert.ok(dry.pts && ww.pts, `${dry.c} / ${ww.c}`);
  const rd = ref(pg, a, b, {}, PK2(pack)), rw = ref(pg, a, b, { waterWalking: true }, PK2(pack));
  assert.ok(Math.abs(dry.c - rd.c) <= rd.c * 0.03 + 0.5, `dry ${dry.c} vs ${rd.c}`);
  assert.ok(Math.abs(ww.c - rw.c) <= rw.c * 0.03 + 0.5, `ww ${ww.c} vs ${rw.c}`);
  assert.ok(dry.c > ww.c * 1.5, 'swimming the channel costs extra without water walking');
  const deck = find(h, 777, { x: 20, y: 32, z: 8 }, { x: 40, y: 32, z: 8 });
  assert.ok(deck.pts && deck.pts.every(p => p.z === 8), 'deck route stays on the deck');
  const off = find(h, 777, { x: 20, y: 32, z: 8 }, { x: 57, y: 5 });
  assert.equal(off.pts, null, 'deck is not connected to the ground');
  // the packer can still write the v0.4 schema 1 format; the engine no longer registers it
  const v1 = packMap(Object.assign({ mmaps: dir, map: 777, schema: 1 }, opts));
  assert.equal(v1.pack.schema, 1);
  const h1 = engine();
  h1.exec(v1.lua);
  assert.equal(h1.json('Transit.NavEngine.Available(777)'), false);
  const r1 = find(h1, 777, a, b);
  assert.equal(r1.pts, null);
  assert.match(String(r1.c), /no nav pack/);
});

let W = null;
function world() {
  if (W) return W;
  const map = 778;
  const dir = out('synthetic-world'), roads = path.join(dir, 'roads');
  fs.mkdirSync(roads, { recursive: true });
  fs.writeFileSync(path.join(dir, '0778_00_00.mmtile'), worldTile());
  fs.writeFileSync(path.join(roads, '0778_31_31.road'), worldRoad(map));
  const r = packMap({ mmaps: dir, map, clusterSize: 32, cellSize: 4, originX: 0, originY: 0, minComponent: 4, minPortalComponent: 0,
    dropMinComponent: 10, dropDetour: 0, maxRun: 2, spanner: 1, adaptive: 'off', nOf: (cx, cy) => ((cx + cy) % 2 ? 8 : 16),
    roads, zones: WORLD_ZONES(map) });
  const h = engine();
  h.exec(r.lua);
  return (W = Object.assign(r, { h, map }));
}

test('schema 2 synthetic: mixed per-cluster N, span flags (indoors / road / hostile / off-mesh / drop landing)', () => {
  const { pack, grid: g, stats, lua } = world();
  assert.equal(pack.schema, 2);
  assert.deepEqual(pack.clusterN, { '0:0': 16, '2:0': 16, '1:1': 16 }, 'clusterN lists clusters whose N differs from the default N = 8');
  assert.equal(stats.coarse.edgeVersion, 2);
  assert.match(lua, /schema = 2, build/);
  assert.match(lua, /maxStepDown = 6, roadDiscount = 0\.9, refMountSpeed = 2,/);
  assert.match(lua, /clusterN = \{\n {4}\["0:0"\] = 16,\n {4}\["2:0"\] = 16,\n {4}\["1:1"\] = 16,\n {2}\},/);
  assert.match(lua, /offmesh = \{\n {4}\{ 1, 1, 13, 5, 0, 59, 43, 0, 0, 0, 1, 1, 0, 3, 3, 10, 42, 12, true, 1, "Test Lift" \},/);
  const wf = out('Map778.synthetic.lua');
  fs.writeFileSync(wf, lua);
  const lc = luacCheck(wf);
  if (!lc.skipped) assert.equal(lc.status, 0, lc.err);
  // per-cluster resolution (cells 2 yd at N 16, 4 yd at N 8)
  assert.equal(g.cN[G.clusterIndex(g, 0, 0)], 16);
  assert.equal(g.cN[G.clusterIndex(g, 1, 0)], 8);
  // flags
  const at = (x, y, z) => spanNear(g, x, y, z);
  assert.ok(at(72, 20, 0).flags & F.INDOORS, 'hall (area 12) is indoors');
  assert.ok(!(at(50, 20, 0).flags & F.INDOORS), 'lowland is outdoors');
  assert.ok(at(50, 5, 0).flags & F.ROAD, 'road lane y 4..8 on the lowland');
  assert.ok(!(at(50, 20, 0).flags & F.ROAD), 'no road off the lane');
  assert.ok(!(at(72, 5, 0).flags & F.ROAD), 'indoor floors never carry F_ROAD');
  assert.ok(at(72, 40, 0).flags & F.HOSTILE_A, 'hostile zone circle');
  assert.ok(!(at(72, 20, 0).flags & F.HOSTILE_A), 'outside the circle');
  assert.ok(at(59, 43, 0).flags & F.OFFMESH && at(3, 3, 10).flags & F.OFFMESH, 'lift endpoints');
  assert.ok(stats.offmesh[0].ok && stats.offmesh[0].portals.every(p => p >= 0), 'lift endpoints registered as coarse portals');
  // one-way drops off the cliff (10 yd > maxStepDown: no landing flag needed) and off the ramp's open side
  const top = at(23, 12, 10), below = at(25, 12, 0);
  assert.ok(top && below);
  assert.equal(g.link[top.s * 8 + 0], below.s, 'cliff edge -> lowland: directed drop link');
  assert.notEqual(g.link[below.s * 8 + 4], top.s, 'no link back up the cliff');
  assert.ok(g.dropDir[top.s] & 1);
  assert.ok(stats.grid.dropLinks > 0 && stats.grid.dropLandings > 0, JSON.stringify(stats.grid));
  let landing = 0;
  for (let s = 0; s < g.zq.length; s++) if (g.flags[s] & F.DROP_LAND) { landing++; assert.ok(G.spanInfo(g, s).x > 24 && g.zq[s] / 4 < 6.5, 'landings lie beside the ramp'); }
  assert.ok(landing > 0);
  // default dropDetour (12 steps): ramp-side ledges one can walk around get no link, the cliff keeps its drops
  const d = packMap({ mmaps: out('synthetic-world'), map: 778, clusterSize: 32, cellSize: 4, originX: 0, originY: 0, minComponent: 4,
    minPortalComponent: 0, dropMinComponent: 10, adaptive: 'off', nOf: (cx, cy) => ((cx + cy) % 2 ? 8 : 16), roads: 'none', zones: 'none' });
  assert.ok(d.stats.grid.dropsWalkable > 0 && d.stats.grid.dropLinks < stats.grid.dropLinks, JSON.stringify(d.stats.grid));
  const t2 = spanNear(d.grid, 23, 12, 10), b2 = spanNear(d.grid, 25, 12, 0);
  assert.equal(d.grid.link[t2.s * 8 + 0], b2.s, 'cliff drop kept');
  assert.equal(d.pack.offmesh.length, 0, 'zones none: no off-mesh links');
  // mountain-barrier / cliff-chaining guards: tight dropMaxDetour rejects long detours, cross-component shelves never link
  const dTight = packMap({ mmaps: out('synthetic-world'), map: 778, clusterSize: 32, cellSize: 4, originX: 0, originY: 0, minComponent: 4,
    minPortalComponent: 0, dropMinComponent: 10, dropDetour: 2, dropMaxDetour: 6, adaptive: 'off', nOf: (cx, cy) => ((cx + cy) % 2 ? 8 : 16), roads: 'none', zones: 'none' });
  assert.ok(dTight.stats.grid.dropsUnbounded > 0, 'detours beyond dropMaxDetour rejected: ' + JSON.stringify(dTight.stats.grid));
  const t3 = spanNear(dTight.grid, 23, 12, 10), b3 = spanNear(dTight.grid, 25, 12, 0);
  assert.notEqual(dTight.grid.link[t3.s * 8 + 0], b3.s, 'long-detour cliff blocked when > dropMaxDetour');
  const dIso = packMap({ mmaps: out('synthetic-mmaps'), map: 777, clusterSize: 64, cellSize: 2, originX: 0, originY: 0, minComponent: 1,
    minPortalComponent: 0, dropMinComponent: 1, dropDetour: 0, roads: 'none', zones: 'none' });
  assert.ok(dIso.stats.grid.dropsCrossComp > 0 && dIso.stats.grid.dropLinks === 0, 'isolated deck never drops onto separate component: ' + JSON.stringify(dIso.stats.grid));
});

test('schema 2 synthetic engine: drops, allowDrops = false, lift, roads, faction, indoors, mixed-N borders vs reference', () => {
  const { h, map, grid: g, pack, offmesh } = world();
  const pk = PK2(pack);
  const A = { x: 10, y: 12, z: 10 }, E = { x: 60, y: 12, z: 0 };
  const drop = find(h, map, A, E), safe = find(h, map, A, E, '{ allowDrops = false }');
  assert.ok(drop.pts && safe.pts, `${drop.c} / ${safe.c}`);
  assert.ok(drop.yards < 60, `drops off the cliff: ${drop.yards} yd`);
  assert.ok(safe.yards > drop.yards + 15, `allowDrops = false takes the ramp: ${safe.yards} vs ${drop.yards}`);
  assert.ok(safe.pts.some(p => p.y > 24) && !drop.pts.some(p => p.y > 24), 'safe route goes round over the ramp');
  const rD = ref(g, A, E, { offmesh }, pk), rS = ref(g, A, E, { offmesh, allowDrops: false }, pk);
  assert.ok(drop.c <= rD.c * 1.1 + 1 && drop.c >= rD.c - 1, `drop ${drop.c} vs ref ${rD.c}`);
  assert.ok(safe.c <= rS.c * 1.1 + 1 && safe.c >= rS.c - 1, `safe ${safe.c} vs ref ${rS.c}`);
  const up = find(h, map, E, A);
  assert.ok(up.pts && up.yards > 45, 'back up: ramp or lift, never up the cliff');
  // the lift: B1 north-east corner <-> plateau corner
  const L1 = { x: 58, y: 44, z: 0 }, L2 = { x: 4, y: 4, z: 10 };
  const lift = find(h, map, L1, L2);
  assert.ok(lift.pts && tags(lift.pts).includes('elevator:Test Lift'), JSON.stringify(tags(lift.pts)));
  const rl = ref(g, L1, L2, { offmesh }, pk);
  assert.ok(Math.abs(lift.c - rl.c) <= rl.c * 0.1 + 1, `lift ${lift.c} vs ref ${rl.c}`);
  // road lane (y 4..8) vs grass: preferRoads keeps to the lane, both stay near optimum
  const R1 = { x: 30, y: 6, z: 0 }, R2 = { x: 62, y: 6, z: 0 };
  const road = find(h, map, R1, R2), grass = find(h, map, R1, R2, '{ preferRoads = false }');
  assert.ok(road.pts && grass.pts);
  assert.ok(road.c < grass.c, `road discount applies: ${road.c} < ${grass.c}`);
  const rr = ref(g, R1, R2, {}, pk);
  assert.ok(Math.abs(road.c - rr.c) <= rr.c * 0.05 + 0.5, `road ${road.c} vs ref ${rr.c}`);
  // faction: Alliance avoids the hostile circle in the hall, Horde / ghost walk through
  const H1 = { x: 66, y: 42, z: 0 }, H2 = { x: 78, y: 42, z: 0 };   // both outside the r 5 circle, the line between crosses it
  const al = find(h, map, H1, H2, '{ profile = "Alliance" }'), ho = find(h, map, H1, H2, '{ profile = "Horde" }');
  const gh = find(h, map, H1, H2, '{ profile = "Alliance", ghost = true }');
  assert.ok(al.pts && ho.pts && gh.pts);
  assert.ok(minDist(al.pts, 72, 40) > minDist(ho.pts, 72, 40) + 2, 'Alliance skirts the circle');
  assert.ok(Math.abs(ho.c - gh.c) < 0.01 && al.c > ho.c, `${al.c} > ${ho.c} = ghost ${gh.c}`);
  const ra = ref(g, H1, H2, { profile: 'Alliance' }, pk);
  assert.ok(Math.abs(al.c - ra.c) <= ra.c * 0.1 + 1, `Alliance ${al.c} vs ref ${ra.c}`);
  // indoors: mounted pays the dismount penalty to enter the hall
  const I1 = { x: 40, y: 20, z: 0 }, I2 = { x: 76, y: 20, z: 0 };
  const foot = find(h, map, I1, I2), mount = find(h, map, I1, I2, '{ mountSpeed = 2 }');
  const rm = ref(g, I1, I2, { mountSpeed: 2 }, pk);
  assert.ok(mount.c < foot.c && Math.abs(mount.c - rm.c) <= rm.c * 0.1 + 1, `mounted ${mount.c} vs ref ${rm.c}, foot ${foot.c}`);
  // FindMany forward / reverse over mixed-N borders against the reference
  const T = [E, L2, H2, { x: 10, y: 44, z: 0 }];
  const fw = findMany(h, map, A, T, false), rv = findMany(h, map, A, T, true);
  T.forEach((t, i) => {
    const f = ref(g, A, t, { offmesh }, pk), r = ref(g, t, A, { offmesh }, pk);
    assert.ok(fw.costs[i] && Math.abs(fw.costs[i] - f.c) <= f.c * 0.1 + 1, `fwd ${i}: ${fw.costs[i]} vs ${f.c}`);
    assert.ok(rv.costs[i] && Math.abs(rv.costs[i] - r.c) <= r.c * 0.1 + 1, `rev ${i}: ${rv.costs[i]} vs ${r.c}`);
  });
});

test('adaptive classifier: hubs and indoor-heavy clusters dense, flat open clusters sparse', () => {
  const tiles = [parseTile(worldTile(), 'world')];
  const o = { map: 0, clusterSize: ADT, cellSize: 5, originX: 0, originY: 0 };
  const c = chooseClusterN(tiles, o);
  assert.equal(c.classes.get('0:0'), 'sparse', 'five flat polygons');
  assert.equal(c.nOf(0, 0), Math.round(ADT / 7.5));
  const d = chooseClusterN(tiles, Object.assign({}, o, { adaptiveOpts: { denseIndoor: 1 } }));
  assert.equal(d.classes.get('0:0'), 'dense');
  assert.equal(d.nOf(0, 0), Math.round(ADT / 3.5));
  assert.equal(d.nOf(5, 5), Math.round(ADT / 5), 'unknown clusters keep the default');
});

// ---------------------------------------------------------------------------
//  Shared tools: pack/reader.js, the --roads guard, makeProfile == NavEngine profileOf
// ---------------------------------------------------------------------------
test('pack/reader.js reads emitLua() and --addon-dir output back to the packed table (fengari, no regexes)', () => {
  const W0 = world();
  const p = W0.pack;
  const one = readPackLua(W0.lua, 778);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'transit-reader-'));
  try {
    emitAddon(p, { addonDir: tmp, addonName: 'Test_Nav', chunkKb: 1 });
    fs.writeFileSync(path.join(tmp, 'Regions_99.lua'), '-- stale chunk from an earlier bake\n');
    emitAddon(p, { addonDir: tmp, addonName: 'Test_Nav', chunkKb: 1 });
    assert.ok(!fs.existsSync(path.join(tmp, 'Regions_99.lua')), 'a re-emit removes stale Regions_*.lua');
    const toc = fs.readFileSync(path.join(tmp, 'Test_Nav.toc'), 'utf8');
    assert.match(toc, /^## Version: @project-version@$/m, 'nav TOCs carry the packager version token');
    const dir = readPackDir(tmp, 778);
    for (const got of [one, dir]) {
      for (const k of ['schema', 'build', 'map', 'encoding', 'clusterSize', 'cellSize', 'originX', 'originY', 'waterCost', 'climbCost', 'maxStepDown', 'roadDiscount', 'refMountSpeed']) {
        assert.equal(got[k], p[k], k);
      }
      assert.deepEqual(got.clusterN, p.clusterN || {});
      assert.deepEqual(got.coarse, p.coarse);
      assert.deepEqual(got.regions, p.regions);
      assert.equal(got.offmesh.length, (p.offmesh || []).length);
      got.offmesh.forEach((row, i) => p.offmesh[i].forEach((v, k) => assert.equal(row[k], v === null ? undefined : v, `offmesh ${i}[${k}]`)));
    }
    const c = decodeCoarse(dir);
    assert.equal(c.portals.cx.length, W0.stats.coarse.portals);
    assert.equal(c.edges.from.length, W0.stats.coarse.edges);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('--roads: an unopenable road directory fails loudly; an existing empty one (map 2991) and "none" pack fine', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transit-roads-'));
  const saved = { r: process.env.TRANSIT_ROADS, e: process.env.TRANSIT_EXTRACT_OUT };
  try {
    fs.writeFileSync(path.join(dir, '0777_00_00.mmtile'), syntheticTile());
    const roads = path.join(dir, 'roads');
    fs.mkdirSync(roads);
    const base = { mmaps: dir, map: 777, schema: 2, adaptive: 'off' };
    assert.throws(() => packMap(Object.assign({ roads: path.join(dir, 'missing') }, base)), /cannot open the road tile directory/);
    assert.throws(() => packMap(Object.assign({ roads: path.join(dir, '0777_00_00.mmtile') }, base)), /cannot open the road tile directory/);
    const empty = packMap(Object.assign({ roads }, base));
    assert.deepEqual(empty.stats.roads, { dir: roads, tilesLoaded: 0, samples: 0 }, 'zero .road tiles in an existing directory is fine');
    assert.equal(packMap(Object.assign({ roads: 'none' }, base)).stats.roads, null);
    delete process.env.TRANSIT_ROADS; delete process.env.TRANSIT_EXTRACT_OUT;
    assert.throws(() => packMap(Object.assign({ requireRoads: true }, base)), /schema 2 needs road tiles/);   // pack.js CLI, --schema 2
    assert.equal(packMap(Object.assign({ requireRoads: true, roads: 'none' }, base)).stats.roads, null);
    process.env.TRANSIT_EXTRACT_OUT = dir;   // bake.sh layout: $TRANSIT_EXTRACT_OUT/roads
    assert.equal(packMap(Object.assign({ requireRoads: true }, base)).stats.roads.dir, roads);
    const cli = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'nav', 'pack', 'pack.js'), '--mmaps', dir, '--map', '777', '--out', path.join(dir, 'x.lua'),
      '--roads', path.join(dir, 'missing')], { encoding: 'utf8' });
    assert.equal(cli.status, 1, cli.stdout);
    assert.match(cli.stderr, /cannot open the road tile directory/);
  } finally {
    for (const [k, v] of [['TRANSIT_ROADS', saved.r], ['TRANSIT_EXTRACT_OUT', saved.e]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cost.js makeProfile (packer / reference search) matches Core/NavEngine.lua profileOf for every class', () => {
  const h = engine();
  // profileOf is local to NavEngine.lua: find it through the upvalues of the exported functions (debug library)
  h.exec(`
    local function findUp(fn, name, seen)
      if seen[fn] then return nil end
      seen[fn] = true
      local i = 1
      while true do
        local n, v = debug.getupvalue(fn, i)
        if not n then return nil end
        if n == name and type(v) == "function" then return v end
        if type(v) == "function" then local r = findUp(v, name, seen); if r then return r end end
        i = i + 1
      end
    end
    local seen = {}
    for _, f in pairs(Transit.NavEngine) do
      if type(f) == "function" then __profileOf = findUp(f, "profileOf", seen); if __profileOf then break end end
    end
    function __dumpProfile(pk, opts)
      local P = { waterCost = pk.waterCost, climbCost = pk.climbCost, roadDiscount = pk.roadDiscount, omRatio = math.huge,
                  refMount = 2, eCost = {}, eCostM = {}, eCostW = {}, eYd = {}, eYdM = {}, eYdW = {}, prof = {}, nprof = 0 }
      local pf = __profileOf(P, opts)
      local out = {}
      for cls = 256, 1023 do
        out[#out + 1] = string.format("%.17g %.17g %d %d", pf.mul[cls], pf.cmul[cls], pf.ind[cls] and 1 or 0, pf.dl[cls] and 1 or 0)
      end
      return table.concat(out, ";") .. "|" .. string.format("%.17g %s %.17g", pf.dp, tostring(pf.noDrops), pf.hmul)
    end`);
  assert.equal(h.json('type(__profileOf)'), 'function', 'NavEngine profileOf reachable');
  const packs = [{ schema: 2, waterCost: 1, climbCost: 1, roadDiscount: 0.9, maxStepDown: 6 }, { schema: 2, waterCost: 4, climbCost: 1.5, roadDiscount: 0.75, maxStepDown: 6 }];
  const optsList = [{}];
  for (const profile of [undefined, 'Alliance', 'Horde']) {
    for (const mountSpeed of [1, 1.6, 2]) {
      optsList.push({ profile, mountSpeed });
      optsList.push({ profile, mountSpeed, ghost: true });
    }
    optsList.push({ profile, mountSpeed: 2, footSpeed: 1.3, waterWalking: true });
    optsList.push({ profile, preferRoads: false, allowDrops: false });
    optsList.push({ profile, swimSpeed: 1.0, hostilePenalty: 4 });
    optsList.push({ profile, swimSpeed: 0.67, mountSpeed: 1.6, dismountPenalty: 0 });
    optsList.push({ profile, mountSpeed: 1.6, dismountPenalty: 12, footSpeed: 1 });
  }
  const lv = (v) => (v === undefined ? 'nil' : typeof v === 'string' ? JSON.stringify(v) : String(v));
  const luaTable = (o) => '{' + Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => `${k} = ${lv(v)}`).join(', ') + '}';
  let n = 0;
  for (const pk of packs) {
    for (const opts of optsList) {
      const [cells, tail] = h.json(`__dumpProfile(${luaTable(pk)}, ${luaTable(opts)})`).split('|');
      const js = makeProfile(pk, opts);
      const rows = cells.split(';');
      assert.equal(rows.length, 768);
      for (let k = 0; k < 768; k++) {
        const cls = 256 + k, [mul, cmul, ind, dl] = rows[k].split(' ');
        const ctx = `${JSON.stringify(pk)} ${JSON.stringify(opts)} class ${cls}`;
        assert.equal(js.mul[cls], Number(mul), 'mul ' + ctx);
        assert.equal(js.cmul[cls], Number(cmul), 'cmul ' + ctx);
        assert.equal(js.ind[cls], Number(ind), 'ind ' + ctx);
        assert.equal(js.dl[cls], Number(dl), 'dl ' + ctx);
      }
      const [dp, noDrops, hmul] = tail.split(' ');
      assert.equal(js.dp, Number(dp), 'dp ' + JSON.stringify(opts));
      assert.equal(String(js.noDrops), noDrops, 'noDrops ' + JSON.stringify(opts));
      assert.equal(js.hmul, Number(hmul), 'hmul ' + JSON.stringify(opts));
      n++;
    }
  }
  assert.ok(n >= 40, n + ' option sets compared');
});

// ---------------------------------------------------------------------------
//  Real spike maps
// ---------------------------------------------------------------------------
const R = { maps: {}, paths: [], many: [], notes: [], checks: [] };
const tileRange = (map, x0, x1, y0, y1) => (n) => {
  const m = new RegExp('^' + String(map).padStart(4, '0') + '_(\\d+)_(\\d+)\\.mmtile$').exec(n);
  return !!m && +m[1] >= x0 && +m[1] <= x1 && +m[2] >= y0 && +m[2] <= y1;
};
// map 0 indoor spike tiles (the whole spike-indoors extract, or this block of a full bake.sh extract)
const EK_SPIKE = (n) => tileRange(0, 47, 50, 30, 32)(n) || tileRange(0, 41, 42, 33, 34)(n);
// name -> { mmaps, map, filter }
const SPIKES = {
  ek: { mmaps: MMAPS_IN, map: 0, filter: EK_SPIKE, title: 'map 0 indoor spike (Elwynn / Stormwind 47..50 x 30..32, Ironforge 41..42 x 33..34)' },
  tb: { mmaps: MMAPS, map: 1, filter: tileRange(1, 34, 36, 31, 32), title: 'map 1 Thunder Bluff / Bloodhoof (34..36 x 31..32)' },
  xr: { mmaps: MMAPS, map: 1, filter: tileRange(1, 31, 33, 35, 37), title: 'map 1 Crossroads / Gold Road (31..33 x 35..37)' },
  zep: { mmaps: MMAPS, map: 2991, filter: undefined, title: 'map 2991 Zephras Isle' },
};
const packs = {};
function spike(name) {
  if (packs[name]) return packs[name];
  const S = SPIKES[name];
  const t0 = Date.now();
  const r = packMap({ mmaps: S.mmaps, map: S.map, tileFilter: S.filter, roads: ROADS, zones: ZONES });
  const file = out(`Map${S.map}.${name}.v2.lua`);
  fs.writeFileSync(file, r.lua);
  fs.writeFileSync(out(`Map${S.map}.${name}.v2.stats.json`), JSON.stringify(r.stats, null, 2) + '\n');
  const h = engine();
  const t1 = Date.now();
  h.file(file);
  const lc = luacCheck(file);
  R.maps[name] = { title: S.title, stats: r.stats, packMs: t1 - t0, loadMs: Date.now() - t1, luac: lc.skipped ? 'skipped (' + lc.skipped + ')' : lc.status === 0 ? 'ok' : 'FAIL ' + lc.err };
  return (packs[name] = Object.assign(r, { h, file, map: S.map, luac: lc, pk: PK2(r.pack) }));
}
let mesh0 = null;
function meshIndex0() {
  if (!mesh0) mesh0 = new MeshIndex(listTiles(MMAPS_IN, 0).filter(f => EK_SPIKE(path.basename(f))).map(f => parseTile(fs.readFileSync(f), path.basename(f))));
  return mesh0;
}
const check = (name, ok, detail) => { R.checks.push({ name, ok, detail }); assert.ok(ok, name + ': ' + detail); };

real('schema 2 packs (map 0 indoors, map 1 spikes, map 2991): luac5.1 -p, header fields, regions, clusterN', () => {
  for (const name of Object.keys(SPIKES)) {
    const p = spike(name);
    if (!p.luac.skipped) assert.equal(p.luac.status, 0, p.luac.err);
    const src = fs.readFileSync(p.file, 'utf8');
    assert.match(src, new RegExp(`^TransitNavPacks\\[${p.map}\\] = \\{`, 'm'));
    assert.match(src, /^ {2}schema = 2, build = "1\.60\.1\.\d+"/m);
    assert.match(src, /^ {2}maxStepDown = 6, roadDiscount = 0\.9, refMountSpeed = 2,$/m);
    assert.equal(p.pack.encoding, 'b64zlib');
    const st = p.h.json(`(function() local p = TransitNavPacks[${p.map}]; local n, cn = 0, 0
      for _ in pairs(p.regions) do n = n + 1 end; for _ in pairs(p.clusterN) do cn = cn + 1 end
      return { n = n, cn = cn, schema = p.schema, om = #p.offmesh, avail = Transit.NavEngine.Available(${p.map}) } end)()`);
    assert.equal(st.n, p.stats.clusters);
    assert.equal(st.cn, Object.keys(p.pack.clusterN).length);
    assert.equal(st.schema, 2);
    assert.equal(st.avail, true);
    assert.equal(st.om, p.pack.offmesh.length);
    assert.equal(Buffer.from(p.pack.coarse.edges, 'base64').length > 0, true);
    assert.equal(zlib.inflateSync(Buffer.from(p.pack.coarse.edges, 'base64'))[0], 2, 'coarse edges version 2');
  }
});

real('map 0: F_ROAD along the Goldshire <-> Stormwind gates road, F_INDOORS in the Lion\'s Pride Inn, Stormwind Keep and Ironforge', () => {
  const { grid: g, stats } = spike('ek');
  const road = countFlag(g, F.ROAD, -9480, -9040, 40, 460);
  check('Elwynn road spans (Goldshire -> gates box)', road >= 150, `${road} spans`);
  // road samples near the line Goldshire -> gates
  let near = 0, n = 0;
  for (let t = 0; t <= 1; t += 0.02) {
    const x = -9464 + (-9060 + 9464) * t, y = 62 + (440 - 62) * t;
    n++;
    let hit = false;
    for (let dx = -20; dx <= 20 && !hit; dx += 5) for (let dy = -20; dy <= 20 && !hit; dy += 5) hit = column(g, x + dx, y + dy).some(s => s.flags & F.ROAD);
    if (hit) near++;
  }
  check('Goldshire -> gates line within 20 yd of F_ROAD', near >= n * 0.4, `${near}/${n}`);
  R.roadEk = { boxSpans: road, linePct: Math.round(near * 100 / n), total: stats.grid.roadSpans };
  const inn = spanNear(g, -9459, 42, 57.1), keep = spanNear(g, -8445, 335, 122.5), ifc = spanNear(g, -4841, -860, 510.3, 4) || spanNear(g, -4841, -860, 502.5, 4);
  check('Lion\'s Pride Inn floor is F_INDOORS', !!inn && !!(inn.flags & F.INDOORS), JSON.stringify(column(g, -9459, 42)));
  check('Stormwind Keep floor is F_INDOORS', !!keep && !!(keep.flags & F.INDOORS), JSON.stringify(column(g, -8445, 335)));
  check('Ironforge Commons floor is F_INDOORS', !!ifc && !!(ifc.flags & F.INDOORS), JSON.stringify(column(g, -4841, -860)));
  const out = spanNear(g, -9464, 62, 56.3);
  check('Goldshire street is outdoors', !!out && !(out.flags & F.INDOORS), JSON.stringify(column(g, -9464, 62)));
  assert.ok(stats.grid.indoorSpans > 5000, `indoor spans ${stats.grid.indoorSpans}`);
});

real('map 0: adaptive clusterN - Stormwind / Ironforge finer than the sparse Elwynn border cluster', () => {
  const { pack, grid: g, stats } = spike('ek');
  const cn = (x, y) => g.cN[G.clusterIndex(g, Math.floor((x + 32 * ADT) / ADT), Math.floor((y + 32 * ADT) / ADT))];
  const sw = cn(-8868, 673), ifo = cn(-4841, -860), elw = cn(-9900, -200), gold = cn(-9464, 62);
  R.clusterNEk = { stormwind: sw, ironforge: ifo, elwynnSouth: elw, goldshire: gold, counts: stats.adaptive.counts, clusterN: pack.clusterN };
  check('Stormwind cluster N > Elwynn border N', sw > elw, `${sw} vs ${elw}`);
  check('Ironforge cluster N > Elwynn border N', ifo > elw, `${ifo} vs ${elw}`);
  check('three resolutions in one pack', new Set(Object.values(pack.clusterN)).size >= 2 && stats.adaptive.counts.dense > 0 && stats.adaptive.counts.sparse > 0, JSON.stringify(stats.adaptive.counts));
  assert.equal(pack.clusterN[`${Math.floor((-8868 + 32 * ADT) / ADT)}:${Math.floor((673 + 32 * ADT) / ADT)}`], sw);
});

real('map 0: Goldshire -> Trade District through the gate and over the moat bridge, across mixed-N borders, prefers the road', () => {
  const c = spike('ek'), g = c.grid, h = c.h, mesh = meshIndex0();
  const A = { x: -9464, y: 62, z: 57 }, B = { x: -8868, y: 673, z: 98 };
  const r = find(h, 0, A, B);
  assert.ok(r.pts, 'path: ' + r.c);
  const straight = Math.hypot(B.x - A.x, B.y - A.y);
  const rf = ref(g, A, B, {}, c.pk);
  R.paths.push({ name: 'Goldshire -> Trade District', c: r.c, yards: r.yards, n: r.pts.length, straight, ref: rf, ms: r.ms });
  assert.ok(r.yards >= straight && r.yards <= 1500, `yards ${r.yards} (straight ${straight.toFixed(0)})`);
  assert.ok(r.c <= rf.c * 1.1 + 1, `cost ${r.c} vs grid optimum ${rf.c}`);
  assert.ok(Math.abs(r.pts[r.pts.length - 1].z - 98) < 3, 'ends on the Trade District street');
  check('passes the Stormwind front gate', minDist(r.pts, -8913, 554) < 30, minDist(r.pts, -8913, 554).toFixed(1) + ' yd');
  let onBridge = 0, swim = 0;
  for (const s of samples(r.pts, 2)) {
    if (s.x < -9060 || s.x > -8960 || s.y < 440 || s.y > 520) continue;
    const col = column(g, s.x, s.y);
    if (col.length && col[0].surf === 1 && col.some(t => t.surf === 2 && t.z < col[0].z)) onBridge++;
    if (col.length && col.every(t => t.surf === 2)) swim++;
  }
  check('crosses the moat on the bridge', onBridge >= 3 && swim === 0, `bridge samples ${onBridge}, swim ${swim}`);
  // crosses clusters of different N
  const ns = new Set(samples(r.pts, 4).map(s => g.cN[G.clusterIndex(g, Math.floor((s.x + 32 * ADT) / ADT), Math.floor((s.y + 32 * ADT) / ADT))]));
  check('route crosses mixed-resolution cluster borders', ns.size >= 2, [...ns].join(','));
  const bad = samples(r.pts, 2).filter(s => !mesh.near(s.x, s.y, 7.5, s.zlo - 8, s.zhi + 8, { dry: true }));
  R.paths[R.paths.length - 1].offMesh = bad.length;
  assert.ok(bad.length <= 2, 'off-mesh samples: ' + bad.slice(0, 5).map(s => `${s.x.toFixed(0)},${s.y.toFixed(0)}`).join(' '));
  // road preference: the default (preferRoads) path keeps at least as much of its length on F_ROAD
  const roadShare = (pts) => {
    const ss = samples(pts, 2).filter(s => s.x < -9060);   // Elwynn part, outside the city
    return ss.filter(s => { const sp = spanNear(g, s.x, s.y, s.z, 4); return sp && (sp.flags & F.ROAD); }).length / Math.max(1, ss.length);
  };
  const nr = find(h, 0, A, B, '{ preferRoads = false }');
  assert.ok(nr.pts);
  const sr = roadShare(r.pts), sn = roadShare(nr.pts);
  R.roadPref = { preferRoads: sr, noRoads: sn, cost: r.c, costNoRoads: nr.c };
  check('preferRoads keeps to the cobblestone road', sr >= sn && sr > 0.25 && r.c <= nr.c, `road share ${(sr * 100).toFixed(0)}% vs ${(sn * 100).toFixed(0)}% without preferRoads`);
  const mt = find(h, 0, A, B, '{ mountSpeed = 2 }');
  const rm = ref(g, A, B, { mountSpeed: 2 }, c.pk);
  assert.ok(mt.pts && mt.c < r.c && mt.c <= rm.c * 1.1 + 1, `mounted ${mt.c} vs ref ${rm.c}`);
  R.paths.push({ name: 'Goldshire -> Trade District (mounted 2.0)', c: mt.c, yards: mt.yards, n: mt.pts.length, straight, ref: rm, ms: mt.ms });
  const hd = find(h, 0, A, B, '{ profile = "Horde" }');
  assert.ok(hd.pts && hd.c > r.c * 1.5, `Horde pays the hostile penalty inside Stormwind: ${hd.c} vs ${r.c}`);
});

real('map 0: FindMany forward and reverse from Goldshire, allowDrops = false stays connected', () => {
  const c = spike('ek'), g = c.grid, h = c.h;
  const P = { x: -9464, y: 62, z: 57 };
  const T = [{ x: -8868, y: 673, z: 98, name: 'Trade District' }, { x: -8913, y: 554, z: 94.6, name: 'Front Gate' },
    { x: -8346.5, y: 514.0, name: 'Dwarven District tram' }];
  const fw = findMany(h, 0, P, T, false), rv = findMany(h, 0, P, T, true);
  const nd = findMany(h, 0, P, T, false, '{ allowDrops = false }');
  T.forEach((t, i) => {
    const straight = Math.hypot(t.x - P.x, t.y - P.y);
    const rf = ref(g, P, t, {}, c.pk), rr = ref(g, t, P, {}, c.pk);
    R.many.push({ target: t.name, straight, fw: fw.costs[i], fwYards: fw.yards[i], rv: rv.costs[i], rvYards: rv.yards[i], ref: rf.c, refRev: rr.c, noDrops: nd.costs[i] });
    assert.ok(fw.costs[i] && rv.costs[i], `${t.name}: ${fw.costs[i]} / ${rv.costs[i]}`);
    assert.ok(fw.yards[i] >= straight * 0.98 && fw.yards[i] <= straight * 2, `${t.name} fwd yards ${fw.yards[i]} vs ${straight}`);
    assert.ok(fw.costs[i] <= rf.c * 1.15 + 1 && fw.costs[i] >= rf.c - 1, `${t.name} fwd ${fw.costs[i]} vs optimum ${rf.c}`);
    assert.ok(rv.costs[i] <= rr.c * 1.15 + 1 && rv.costs[i] >= rr.c - 1, `${t.name} rev ${rv.costs[i]} vs optimum ${rr.c}`);
    assert.ok(nd.costs[i] && nd.costs[i] >= fw.costs[i] - 1, `${t.name} without drops ${nd.costs[i]}`);
  });
  R.manyMs = { fw: fw.ms, rv: rv.ms };
});

real('map 1: Thunder Bluff mesa <-> Bloodhoof Village connected through the Thunder Bluff lift', () => {
  const c = spike('tb'), g = c.grid, h = c.h;
  const tb = { x: -1295, y: 40 }, bh = { x: -2340, y: -350 };
  const okLifts = c.stats.offmesh.filter(L => L.ok).map(L => L.label);
  check('Thunder Bluff lifts snapped onto spans', okLifts.length >= 2, JSON.stringify(c.stats.offmesh));
  const down = find(h, 1, tb, bh), upw = find(h, 1, bh, tb);
  assert.ok(down.pts && upw.pts, `${down.c} / ${upw.c}`);
  const td = tags(down.pts), tu = tags(upw.pts);
  check('mesa -> Bloodhoof rides a Thunder Bluff lift', td.some(t => /^elevator:Thunder Bluff/.test(t)) && td.some(t => t.endsWith('>')), td.join(' | '));
  check('Bloodhoof -> mesa rides a Thunder Bluff lift', tu.some(t => /^elevator:Thunder Bluff/.test(t)), tu.join(' | '));
  const rf = ref(g, snapPt(g, tb), snapPt(g, bh), { offmesh: c.offmesh }, c.pk);
  R.paths.push({ name: 'Thunder Bluff mesa -> Bloodhoof (lift)', c: down.c, yards: down.yards, n: down.pts.length, straight: Math.hypot(bh.x - tb.x, bh.y - tb.y), ref: rf, ms: down.ms });
  assert.ok(down.c <= rf.c * 1.15 + 1 && down.c >= rf.c - 1, `${down.c} vs ref ${rf.c}`);
  const nd = find(h, 1, tb, bh, '{ allowDrops = false }');
  assert.ok(nd.pts && tags(nd.pts).some(t => /^elevator:/.test(t)), 'elevators stay usable without drops');
  const fm = findMany(h, 1, tb, [bh, { x: -1180, y: 40 }], false), rm = findMany(h, 1, bh, [tb], true);
  assert.ok(fm.costs[0] && Math.abs(fm.costs[0] - down.c) <= down.c * 0.05 + 1, `FindMany ${fm.costs[0]} ~ Find ${down.c}`);
  assert.ok(fm.costs[1] && fm.costs[1] < 300, 'mesa rim');
  assert.ok(rm.costs[0], 'reverse FindMany to the mesa');
  R.tb = { down: { c: down.c, yards: down.yards, tags: td }, up: { c: upw.c, yards: upw.yards, tags: tu }, lifts: c.stats.offmesh };
});
function snapPt(g, p) { const s = snap(g, p.x, p.y, p.z); const i = G.spanInfo(g, s); return { x: p.x, y: p.y, z: i.z }; }

real('map 1: faction-safe Crossroads - Alliance skirts it, Horde and an Alliance ghost go straight through; Gold Road F_ROAD', () => {
  const c = spike('xr'), g = c.grid, h = c.h;
  const X = { x: -441.8, y: -2596.1 };
  const N = { x: -250, y: -2620 }, S = { x: -650, y: -2580 };
  const al = find(h, 1, N, S, '{ profile = "Alliance" }'), ho = find(h, 1, N, S, '{ profile = "Horde" }');
  const gh = find(h, 1, N, S, '{ profile = "Alliance", ghost = true }'), am = find(h, 1, N, S, '{ profile = "Alliance", mountSpeed = 2 }');
  assert.ok(al.pts && ho.pts && gh.pts && am.pts);
  const dA = minDist(al.pts, X.x, X.y), dH = minDist(ho.pts, X.x, X.y), dG = minDist(gh.pts, X.x, X.y), dM = minDist(am.pts, X.x, X.y);
  R.crossroads = { alliance: { c: al.c, yards: al.yards, minDist: dA }, horde: { c: ho.c, yards: ho.yards, minDist: dH }, ghost: { c: gh.c, minDist: dG }, allianceMounted: { c: am.c, minDist: dM } };
  check('Alliance skirts the hostile Crossroads (r 90)', dA >= 85 && dM >= 85, `${dA.toFixed(1)} / mounted ${dM.toFixed(1)} yd from the centre`);
  check('Horde goes straight through', dH < 60, `${dH.toFixed(1)} yd`);
  check('Alliance ghost goes straight through', dG < 60 && Math.abs(gh.c - ho.c) < 1, `${dG.toFixed(1)} yd, cost ${gh.c} vs Horde ${ho.c}`);
  const ra = ref(g, N, S, { profile: 'Alliance' }, c.pk), rh = ref(g, N, S, { profile: 'Horde' }, c.pk);
  assert.ok(al.c <= ra.c * 1.15 + 1 && al.c >= ra.c - 1, `Alliance ${al.c} vs ref ${ra.c}`);
  assert.ok(ho.c <= rh.c * 1.15 + 1 && ho.c >= rh.c - 1, `Horde ${ho.c} vs ref ${rh.c}`);
  R.paths.push({ name: 'Crossroads N -> S (Alliance)', c: al.c, yards: al.yards, n: al.pts.length, straight: Math.hypot(S.x - N.x, S.y - N.y), ref: ra, ms: al.ms });
  R.paths.push({ name: 'Crossroads N -> S (Horde)', c: ho.c, yards: ho.yards, n: ho.pts.length, straight: Math.hypot(S.x - N.x, S.y - N.y), ref: rh, ms: ho.ms });
  const host = countFlag(g, F.HOSTILE_A, X.x - 95, X.x + 95, X.y - 95, X.y + 95);
  check('Crossroads spans carry F_HOSTILE_A', host > 500 && countFlag(g, F.HOSTILE_H, X.x - 95, X.x + 95, X.y - 95, X.y + 95) === 0, `${host} spans`);
  const north = countFlag(g, F.ROAD, X.x + 100, X.x + 400, X.y - 150, X.y + 150), south = countFlag(g, F.ROAD, X.x - 400, X.x - 100, X.y - 150, X.y + 150);
  R.goldRoad = { north, south, total: c.stats.grid.roadSpans };
  check('Gold Road F_ROAD spans north and south of the Crossroads', north >= 20 && south >= 20, `north ${north}, south ${south}`);
});

real('map 2991: Zephras Isle schema 2 Find + FindMany around the TaxiNode and across the island', () => {
  const c = spike('zep'), g = c.grid, h = c.h;
  const taxi = { x: 3014, y: 135, z: 1161 }, ledge = { x: 2998, y: 102, z: 1184.5 };
  const west = { x: 2599, y: 391, z: 648 }, east = { x: 3825, y: 1468, z: 964.5 };
  const a = find(h, 2991, taxi, ledge);
  assert.ok(a.pts, 'TaxiNode -> ledge: ' + a.c);
  const ra = ref(g, taxi, ledge, {}, c.pk);
  R.paths.push({ name: 'Zephras TaxiNode -> upper ledge', c: a.c, yards: a.yards, n: a.pts.length, ref: ra, straight: Math.hypot(ledge.x - taxi.x, ledge.y - taxi.y), ms: a.ms });
  assert.ok(a.c <= ra.c * 1.1 + 1, `${a.c} vs ${ra.c}`);
  assert.ok(Math.abs(a.pts[0].z - 1161) < 3 && Math.abs(a.pts[a.pts.length - 1].z - 1184.5) < 3, 'endpoints on the right floors');
  const b = find(h, 2991, west, east);
  assert.ok(b.pts, 'across the island: ' + b.c);
  const rb = ref(g, west, east, {}, c.pk);
  R.paths.push({ name: 'Zephras west -> east', c: b.c, yards: b.yards, n: b.pts.length, ref: rb, straight: Math.hypot(east.x - west.x, east.y - west.y), ms: b.ms });
  assert.ok(b.c <= rb.c * 1.15 + 1, `${b.c} vs ${rb.c}`);
  assert.ok(b.yards >= Math.hypot(east.x - west.x, east.y - west.y), 'not shorter than the straight line');
  const m = findMany(h, 2991, taxi, [ledge, west, { x: 3013, y: 137, z: 1161 }], false);
  assert.ok(m.costs[0] && Math.abs(m.costs[0] - a.c) <= a.c * 0.05 + 1, `FindMany ${m.costs[0]} ~ Find ${a.c}`);
  assert.equal(m.costs[1], false, 'the TaxiNode platform is not connected to the west shore');
  assert.ok(m.costs[2] !== false && m.costs[2] < 20, 'own cell');
  const mr = findMany(h, 2991, taxi, [ledge], true);
  assert.ok(mr.costs[0], 'reverse');
  const nd = find(h, 2991, west, east, '{ allowDrops = false }');
  assert.ok(nd.pts && nd.c >= b.c - 1, 'allowDrops = false still crosses the island');
  R.zephMany = { fw: m.costs, rv: mr.costs, ms: m.ms };
});

real('map 0 frame budget respected and the region LRU stays bounded (schema 2)', () => {
  const c = spike('ek'), h = c.h;
  h.exec(`__fake = 0
    debugprofilestop = function() __fake = __fake + 0.01; return __fake end
    Transit.NavEngine.Reset()
    Transit.NavEngine.Configure({ maxCachedRegions = 3, sliceMs = 1 })`);
  h.exec(`__r = nil
    __job = Transit.NavEngine.Find(0, {x=-9464,y=62,z=57}, {x=-8346.5,y=514}, function(p, c, job) __r = { n = p and #p, c = c } end)
    while Transit.NavEngine.Step() do end`);
  const r = h.json('{ r = __r, frames = __job.frames, max = __job.maxSliceMs, st = Transit.NavEngine.Stats() }');
  h.exec('debugprofilestop = __dps; Transit.NavEngine.Configure({ maxCachedRegions = 24 }); Transit.NavEngine.config.sliceMs = nil');
  R.frame = r;
  assert.ok(r.r && r.r.n > 1, 'found under the frame budget: ' + JSON.stringify(r.r));
  assert.ok(r.frames > 1 && r.max <= 1.1, `${r.frames} frames, slice ${r.max} ms`);
  assert.ok(r.st.cachedRegions <= 3 && r.st.peakCachedRegions <= 3 && r.st.evictions > 0, JSON.stringify(r.st));
});

real('--schema 1 still packs the v0.4 format (2991); the schema-2-only engine refuses it', () => {
  const r = packMap({ mmaps: MMAPS, map: 2991, schema: 1 });
  assert.equal(r.pack.schema, 1);
  assert.equal(r.stats.coarse.edgeVersion, 1);
  assert.equal(r.pack.clusterN, undefined);
  const file = out('Map2991.v1.lua');
  fs.writeFileSync(file, r.lua);
  const lc = luacCheck(file);
  if (!lc.skipped) assert.equal(lc.status, 0, lc.err);
  const h = engine();
  h.exec(r.lua);
  assert.equal(h.json('Transit.NavEngine.Available(2991)'), false, 'no LoadOnDemand pack either: nothing to route');
  const a = find(h, 2991, { x: 3014, y: 135, z: 1161 }, { x: 2998, y: 102, z: 1184.5 });
  assert.equal(a.pts, null);
  assert.match(String(a.c), /no nav pack/);
  R.v1 = { lua: r.stats.bytes.lua, coarseB64: r.stats.bytes.coarseB64, fineZ: r.stats.bytes.fineZ };
});

real('--addon-dir emits a schema 2 LoadOnDemand sub-addon (toc + Map + Regions_nn) that the engine loads and queries', () => {
  const dir = out('test-addon-2991');
  fs.rmSync(dir, { recursive: true, force: true });
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'nav', 'pack', 'pack.js'), '--mmaps', MMAPS, '--map', '2991',
    '--addon-dir', dir, '--addon-name', 'iZeroth_Transit_Nav_Zephras', '--title', 'iZeroth: Transit Nav (Zephras)', '--chunk-kb', '64',
    '--roads', ROADS, '--zones', ZONES],
  { encoding: 'utf8', maxBuffer: 1 << 28 });
  assert.equal(r.status, 0, r.stderr);
  const files = fs.readdirSync(dir).sort();
  const regs = files.filter((f) => /^Regions_\d+\.lua$/.test(f));
  assert.ok(regs.length >= 2, 'multiple chunks at 64 KB: ' + files.join(','));
  const toc = fs.readFileSync(path.join(dir, 'iZeroth_Transit_Nav_Zephras.toc'), 'utf8');
  assert.match(toc, /^## Interface: .+$/m);
  assert.match(toc, /^## Dependencies: iZeroth_Transit$/m);
  assert.match(toc, /^## LoadOnDemand: 1$/m);
  assert.deepEqual(toc.split('\n').filter((l) => /\.lua$/.test(l)), ['Map2991.lua', ...regs]);
  const head = fs.readFileSync(path.join(dir, 'Map2991.lua'), 'utf8');
  assert.match(head, /schema = 2, build/);
  assert.match(head, /maxStepDown = 6, roadDiscount = 0\.9, refMountSpeed = 2,/);
  assert.match(head, /clusterN = \{/);
  assert.match(head, /offmesh = \{ \},/);
  assert.match(head, /regions = \{\},/);
  for (const f of files) {
    assert.ok(!/polestar/i.test(fs.readFileSync(path.join(dir, f), 'utf8')), f);
    if (f.endsWith('.lua')) {
      const lc = luacCheck(path.join(dir, f));
      if (!lc.skipped) assert.equal(lc.status, 0, f + ' ' + lc.err);
    }
  }
  const h = engine();
  for (const f of ['Map2991.lua', ...regs]) h.file(path.join(dir, f));
  const n = h.json('(function() local n = 0; for _ in pairs(TransitNavPacks[2991].regions) do n = n + 1 end; return { n = n, schema = TransitNavPacks[2991].schema, avail = Transit.NavEngine.Available(2991) } end)()');
  assert.equal(n.n, spike('zep').stats.clusters);
  assert.equal(n.schema, 2);
  assert.equal(n.avail, true);
  const q = find(h, 2991, { x: 3014, y: 135 }, { x: 3030, y: 135 });
  assert.ok(q.pts && q.pts.length >= 1, 'engine queries the emitted addon');
});

// ---------------------------------------------------------------------------
//  Report: per-spike stats, paths, and the projected EK + Kalimdor + Zephras size
// ---------------------------------------------------------------------------
// Projection: every cluster of the three continents is classified with the same adaptive rules
// (cheap: polygon statistics only) and priced at the measured spike bytes per cluster of its class;
// full-continent measurements (tools/nav/pack/bench.js -> BENCH = tools/out/wp55-full-<map>.json, read only) are used
// instead when present.
function projection() {
  const per = {};    // class -> [fineZ bytes per cluster]
  for (const name of ['ek', 'tb', 'xr']) {
    const m = R.maps[name];
    if (!m || !m.stats.adaptive) continue;
    for (const [cls, b] of Object.entries(m.stats.adaptive.byClass)) (per[cls] = per[cls] || []).push(b.fineZ / b.clusters);
  }
  const avg = (cls) => { const a = per[cls] || per.standard || [0]; return a.reduce((x, y) => x + y, 0) / a.length; };
  const coarsePerTile = ['ek', 'tb', 'xr'].filter(n => R.maps[n]).map(n => R.maps[n].stats.bytes.coarseB64 / R.maps[n].stats.tiles);
  const coarseAvg = coarsePerTile.reduce((a, b) => a + b, 0) / Math.max(1, coarsePerTile.length);
  const out = {};
  for (const [name, map, mmaps] of [['EK', 0, MMAPS], ['Kalimdor', 1, MMAPS], ['Zephras', 2991, MMAPS]]) {
    const full = path.join(BENCH, `wp55-full-${map}.json`);
    if (fs.existsSync(full)) { const j = JSON.parse(fs.readFileSync(full, 'utf8')); out[name] = Object.assign({ source: 'measured (bench.js)' }, j); continue; }
    if (map === 2991 && R.maps.zep) {
      const s = R.maps.zep.stats;
      out[name] = { source: 'measured (spike = whole map)', tiles: s.tiles, counts: s.adaptive.counts, fineZMB: s.bytes.fineZ / 1048576, coarseB64KB: s.bytes.coarseB64 / 1024, zipMB: (s.bytes.fineZ + s.bytes.coarseZ) / 1048576 };
      continue;
    }
    let counts = null;
    try {
      const files = listTiles(mmaps, map);
      const tiles = files.map(f => parseTile(fs.readFileSync(f), path.basename(f)));
      counts = chooseClusterN(tiles, { map, clusterSize: ADT, cellSize: 5, originX: -32 * ADT, originY: -32 * ADT }).counts;
    } catch (e) { counts = null; }
    if (!counts) continue;
    const fineZ = counts.dense * avg('dense') + counts.standard * avg('standard') + counts.sparse * avg('sparse');
    out[name] = { source: 'projected (class counts x spike bytes per cluster)', tiles: CONTINENT_TILES[name], counts, fineZMB: fineZ / 1048576, coarseB64KB: coarsePerTile.length ? coarseAvg * CONTINENT_TILES[name] / 1024 : null, zipMB: fineZ / 1048576 * 1.02 };
  }
  return out;
}

test.after(() => {
  try { writeReport(); } finally { if (OUT_DIR) fs.rmSync(OUT_DIR, { recursive: true, force: true }); }
});
function writeReport() {
  if (!HAVE || !REPORT || !Object.keys(R.maps).length) return;
  const f = (v, d = 1) => (typeof v === 'number' && isFinite(v) ? v.toFixed(d) : String(v));
  const L = [];
  L.push('WP-5.5 nav packer v2 report (tools/nav/pack schema 2 -> Core/NavEngine.lua in fengari)');
  L.push(`generated ${new Date().toISOString()}  tiles: ${MMAPS} + ${MMAPS_IN}  roads: ${ROADS}  zones: tools/data/nav-zones.json`);
  L.push('');
  L.push('== Packs (schema 2, adaptive clusterN, b64zlib) ==');
  for (const [name, m] of Object.entries(R.maps)) {
    const s = m.stats;
    L.push(`${m.title}: ${s.tiles} tiles, ${s.polys} polys, luac5.1 -p: ${m.luac}`);
    if (s.adaptive) L.push(`  clusters ${s.clusters}: dense ${s.adaptive.counts.dense} / standard ${s.adaptive.counts.standard} / sparse ${s.adaptive.counts.sparse}; N by cluster ${JSON.stringify(s.grid.clustersByN)}`);
    L.push(`  spans ${s.grid.spans} (water ${s.grid.waterSpans}, indoors ${s.grid.indoorSpans}, road ${s.grid.roadSpans}, hostile A ${s.grid.hostileASpans} / H ${s.grid.hostileHSpans}); drop links ${s.grid.dropLinks} (landings ${s.grid.dropLandings}, deeper than maxStepDown ${s.grid.deepDrops})`);
    L.push(`  coarse v2: ${s.coarse.portals} portals, ${s.coarse.edges} edges (${s.coarse.interEdges} inter, ${s.coarse.intraEdges} intra of ${s.coarse.intraEdgesRaw} candidates, ${s.coarse.variantEdges} hostile/drop-avoiding variants), flags ${JSON.stringify(s.coarse.edgeFlags)}`);
    L.push(`  off-mesh: ${s.offmesh.map(o => `${o.label} ${o.ok ? 'ok' : 'NOT SNAPPED'}`).join('; ') || 'none'}`);
    L.push(`  bytes: fine deflate ${f(s.bytes.fineZ / 1024)} KB, b64 ${f(s.bytes.fineB64 / 1024)} KB; coarse deflate ${f(s.bytes.coarseZ / 1024)} KB, b64 ${f(s.bytes.coarseB64 / 1024)} KB; Lua ${f(s.bytes.lua / 1024)} KB`);
    L.push(`  pack ${m.packMs} ms (parse ${s.ms.parse}, raster ${s.ms.raster}, coarse ${s.ms.coarse}, encode ${s.ms.encode}), fengari load ${m.loadMs} ms`);
  }
  if (R.v1) L.push(`schema 1 pack (2991, refused by the engine): Lua ${f(R.v1.lua / 1024)} KB, coarse b64 ${f(R.v1.coarseB64 / 1024)} KB`);
  L.push('');
  L.push('== Checks ==');
  for (const c of R.checks) L.push(`  ${c.ok ? 'PASS' : 'FAIL'} ${c.name}: ${c.detail}`);
  if (R.clusterNEk) L.push(`  clusterN map 0: Stormwind ${R.clusterNEk.stormwind}, Ironforge ${R.clusterNEk.ironforge}, Goldshire ${R.clusterNEk.goldshire}, Elwynn border ${R.clusterNEk.elwynnSouth} (default ${Math.round(ADT / 5)})`);
  if (R.roadPref) L.push(`  road share of the Elwynn leg: ${f(R.roadPref.preferRoads * 100, 0)}% (preferRoads) vs ${f(R.roadPref.noRoads * 100, 0)}% (preferRoads = false); cost ${f(R.roadPref.cost)} vs ${f(R.roadPref.costNoRoads)}`);
  if (R.crossroads) L.push(`  Crossroads min distance to centre: Alliance ${f(R.crossroads.alliance.minDist)} yd (cost ${f(R.crossroads.alliance.c)}), Horde ${f(R.crossroads.horde.minDist)} yd (cost ${f(R.crossroads.horde.c)}), Alliance ghost ${f(R.crossroads.ghost.minDist)} yd`);
  if (R.tb) L.push(`  Thunder Bluff -> Bloodhoof: cost ${f(R.tb.down.c)}, ${f(R.tb.down.yards)} yd, waypoints tagged ${R.tb.down.tags.join(' | ')}`);
  L.push('');
  L.push('== Paths (Find; ref = Dijkstra optimum on the packed grid with the same cost model) ==');
  for (const p of R.paths) L.push(`  ${p.name.padEnd(44)} cost ${f(p.c)} (ref ${f(p.ref && p.ref.c)}, x${f(p.c / (p.ref && p.ref.c), 3)}), ${f(p.yards)} yd vs ${f(p.straight)} straight, ${p.n} waypoints${p.offMesh !== undefined ? ', off-mesh samples ' + p.offMesh : ''}, ${p.ms} ms`);
  L.push('');
  L.push('== FindMany from Goldshire ==');
  for (const m of R.many) L.push(`  ${m.target.padEnd(22)} straight ${f(m.straight)}: fwd ${f(m.fw)} (ref ${f(m.ref)}) | rev ${f(m.rv)} (ref ${f(m.refRev)}) | allowDrops=false ${f(m.noDrops)}`);
  if (R.zephMany) L.push(`  Zephras FindMany from TaxiNode: fwd ${JSON.stringify(R.zephMany.fw)} rev ${JSON.stringify(R.zephMany.rv)}`);
  if (R.frame) L.push(`  frame budget (fake 1 ms slices): ${R.frame.frames} frames, max slice ${f(R.frame.max, 2)} ms; LRU cap 3: ${JSON.stringify(R.frame.st)}`);
  L.push('');
  L.push('== Size: EK + Kalimdor + Zephras (zip ~ deflate bytes: b64 text re-deflates to ~1.0x its deflated payload) ==');
  let tot = 0, totOk = true;
  for (const [name, v] of Object.entries(projection())) {
    const zip = v.zipMB ?? v.zippedMB;
    if (typeof zip === 'number') tot += zip; else totOk = false;
    L.push(`  ${name.padEnd(9)} ${v.source}: tiles ${v.tiles}, classes ${JSON.stringify(v.counts || v.adaptive)}, fine ${f(v.fineZMB, 2)} MB deflate, coarse ${f(v.coarseB64KB, 0)} KB b64${v.clusterSize ? ', clusterSize ' + v.clusterSize : ''}, zip ~${f(zip, 2)} MB${v.peakRssMB ? `, peak RSS ${v.peakRssMB} MB, ${f(v.wallMs / 1000, 0)} s` : ''}`);
  }
  L.push(`  total zip ~${f(tot, 2)} MB${totOk ? '' : ' (incomplete)'}   [target < 20 MB, coarse < 500 KB per continent]`);
  try { fs.writeFileSync(REPORT, L.join('\n') + '\n'); } catch (e) { /* report dir not writable */ }
}
