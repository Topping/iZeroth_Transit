'use strict';
// WP-3C: offline nav packer (tools/nav/pack) -> Core/NavEngine.lua, end to end in fengari.
//
// 1. Synthetic .mmtile round trip (always runs): parser coordinate frame, multi-floor raster,
//    water flags, pack decoded and routed by the engine.
// 2. Real TrinityCore MMAP v16 spike tiles (skipped when absent): packs map 0 (Elwynn + Stormwind) and
//    map 2991 (Zephras Isle) into tools/out/ (gitignored), checks Lua 5.1 syntax, size budgets, decode
//    time, path quality against the raw navmesh and a reference Dijkstra on the packed grid, FindMany
//    forward / reverse, frame budget and LRU, then writes a benchmark report next to the tiles.
//    Tiles: TRANSIT_MMAPS (default /home/nikolai/dev/trinity-extract-out/mmaps).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const { newState, ROOT } = require('./lua-harness');
const { installEncodingShim } = require('./encoding-shim');
const { parseTile, listTiles, loadMap, buildAdjacency } = require('../nav/pack/mmtile');
const { rasterize } = require('../nav/pack/raster');
const { packMap, CONTINENT_TILES } = require('../nav/pack/pack');
const { snap, dijkstra } = require('../nav/pack/refsearch');
const { MeshIndex } = require('../nav/pack/meshindex');

const MMAPS = process.env.TRANSIT_MMAPS || '/home/nikolai/dev/trinity-extract-out/mmaps';
const OUT = path.join(ROOT, 'tools', 'out');
const REPORT = process.env.TRANSIT_NAV_REPORT || path.join(path.dirname(MMAPS), 'wp3c-bench-report.txt');
const HAVE = (() => { try { return listTiles(MMAPS, 0).length > 0 && listTiles(MMAPS, 2991).length > 0; } catch (e) { return false; } })();
const real = HAVE ? test : test.skip;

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

// ---------------------------------------------------------------------------
//  fengari engine
// ---------------------------------------------------------------------------
function engine() {
  const h = installEncodingShim(newState());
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

function polyLen(pts) { let s = 0; for (let k = 1; k < pts.length; k++) s += Math.hypot(pts[k].x - pts[k - 1].x, pts[k].y - pts[k - 1].y); return s; }
function samples(pts, step) {
  const out = [];
  for (let k = 1; k < pts.length; k++) {
    const p = pts[k - 1], q = pts[k];
    const n = Math.max(1, Math.ceil(Math.hypot(q.x - p.x, q.y - p.y) / step));
    for (let t = 0; t <= n; t++) out.push({ x: p.x + (q.x - p.x) * t / n, y: p.y + (q.y - p.y) * t / n, zlo: Math.min(p.z, q.z), zhi: Math.max(p.z, q.z) });
  }
  return out;
}
function minDist(pts, x, y) { return Math.min(...samples(pts, 2).map(s => Math.hypot(s.x - x, s.y - y))); }
// column spans of the packed grid at world (x, y): [{ z, surf }]
function column(g, x, y) {
  const i = Math.floor((x - g.ox) / g.cs) - g.gi0, j = Math.floor((y - g.oy) / g.cs) - g.gj0;
  if (i < 0 || j < 0 || i >= g.W || j >= g.H) return [];
  const c = j * g.W + i, out = [];
  for (let s = g.colStart[c]; s < g.colStart[c + 1]; s++) out.push({ z: g.zq[s] / 4, surf: g.surf[s] });
  return out;
}
const ref = (g, a, b, opts = {}) => {
  const sa = snap(g, a.x, a.y, a.z), sb = snap(g, b.x, b.y, b.z);
  const r = dijkstra(g, sa, Object.assign({ goal: sb }, opts));
  return { c: r.dist[sb], y: r.yards[sb] };
};

// ---------------------------------------------------------------------------
//  Synthetic
// ---------------------------------------------------------------------------
test('mmtile parser: Detour (y, z, x) frame -> world (x, y, z), polys, areas, size check', () => {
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
});

test('raster + pack: water flags, separate deck layer, engine routes the synthetic pack', () => {
  const tiles = [parseTile(syntheticTile(), 'synthetic')];
  const opts = { clusterSize: 32, cellSize: 2, originX: 0, originY: 0, minComponent: 4, minPortalComponent: 0, maxRun: 4, spanner: 1 };
  const g = rasterize(tiles, buildAdjacency(tiles), opts);
  const col = (x, y) => column(g, x, y);
  assert.deepEqual(col(5, 5), [{ z: 0, surf: 1 }]);
  assert.deepEqual(col(30, 5), [{ z: 0, surf: 2 }], 'channel is water');
  const under = col(30, 31);
  assert.equal(under.length, 2, 'deck over the channel keeps two floors');
  assert.deepEqual(under.map(s => s.surf).sort(), [1, 2]);
  assert.equal(under[0].surf, 2, 'layer 0 = the large component (channel), deck second');
  // deck spans never link to the floor under them
  for (let s = 0; s < g.zq.length; s++) {
    for (let d = 0; d < 8; d++) {
      const t = g.link[s * 8 + d];
      if (t >= 0) assert.ok(Math.abs(g.zq[t] - g.zq[s]) < 8, 'no link between deck and ground');
    }
  }
  // full pack into the engine (writes the synthetic tile to tools/out)
  const dir = path.join(OUT, 'synthetic-mmaps');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '0777_00_00.mmtile'), syntheticTile());
  const { lua, stats } = packMap(Object.assign({ mmaps: dir, map: 777 }, opts));
  assert.equal(stats.clusters, 4);
  assert.ok(stats.coarse.portals > 0 && stats.coarse.edges > 0, JSON.stringify(stats.coarse));
  const h = engine();
  h.exec(lua);
  const a = { x: 3, y: 5 }, b = { x: 57, y: 5 };
  const dry = find(h, 777, a, b), ww = find(h, 777, a, b, '{ waterWalking = true }');
  assert.ok(dry.pts && ww.pts, `${dry.c} / ${ww.c}`);
  const rd = ref(g, a, b), rw = ref(g, a, b, { waterMul: 1 });
  assert.ok(Math.abs(dry.c - rd.c) <= rd.c * 0.03 + 0.5, `dry ${dry.c} vs ${rd.c}`);
  assert.ok(Math.abs(ww.c - rw.c) <= rw.c * 0.03 + 0.5, `ww ${ww.c} vs ${rw.c}`);
  assert.ok(dry.c > ww.c * 1.5, 'swimming the channel costs extra without water walking');
  const deck = find(h, 777, { x: 20, y: 32, z: 8 }, { x: 40, y: 32, z: 8 });
  assert.ok(deck.pts && deck.pts.every(p => p.z === 8), 'deck route stays on the deck');
  const off = find(h, 777, { x: 20, y: 32, z: 8 }, { x: 57, y: 5 });
  assert.equal(off.pts, null, 'deck is not connected to the ground');
});

// ---------------------------------------------------------------------------
//  Real spike maps
// ---------------------------------------------------------------------------
const R = { maps: {}, paths: [], many: [], notes: [] };
// Map 0 mmaps now holds all continent tiles; spike = Elwynn+Stormwind x 47..50, y 30..32
const SPIKE0 = n => { const m = /^0000_(\d+)_(\d+)\.mmtile$/.exec(n); return !!m && +m[1] >= 47 && +m[1] <= 50 && +m[2] >= 30 && +m[2] <= 32; };
let ctx = null;
function context() {
  if (ctx) return ctx;
  fs.mkdirSync(OUT, { recursive: true });
  ctx = { maps: {} };
  for (const map of [0, 2991]) {
    const t0 = Date.now();
    const r = packMap({ mmaps: MMAPS, map, tileFilter: map === 0 ? SPIKE0 : undefined });
    const file = path.join(OUT, `Map${map}.spike.lua`);
    fs.writeFileSync(file, r.lua);
    fs.writeFileSync(path.join(OUT, `Map${map}.spike.stats.json`), JSON.stringify(r.stats, null, 2) + '\n');
    ctx.maps[map] = { grid: r.grid, pack: r.pack, stats: r.stats, file, packMs: Date.now() - t0 };
    R.maps[map] = { stats: r.stats, packMs: Date.now() - t0 };
  }
  const h = engine();
  const t1 = Date.now();
  h.file('tools/out/Map0.spike.lua');
  h.file('tools/out/Map2991.spike.lua');
  R.loadMs = Date.now() - t1;
  ctx.h = h;
  return ctx;
}
let mesh0 = null;
function meshIndex0() {
  if (!mesh0) mesh0 = new MeshIndex(loadMap(MMAPS, 0));
  return mesh0;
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

real('packs map 0 and map 2991 into tools/out as Lua 5.1 TransitNavPacks', () => {
  const c = context();
  for (const map of [0, 2991]) {
    const m = c.maps[map];
    const src = fs.readFileSync(m.file, 'utf8');
    assert.match(src, new RegExp(`^TransitNavPacks\\[${map}\\] = \\{`, 'm'));
    assert.equal(m.pack.schema, 1);
    assert.equal(m.pack.encoding, 'b64zlib');
    assert.equal(Object.keys(m.pack.regions).length, m.stats.tiles, 'one region per tile');
    const lc = luacCheck(m.file);
    R.maps[map].luac = lc.skipped ? 'skipped (' + lc.skipped + ')' : lc.status === 0 ? 'ok' : 'FAIL ' + lc.err;
    if (!lc.skipped) assert.equal(lc.status, 0, lc.err);
    const st = c.h.json(`(function() local p = TransitNavPacks[${map}]; local n = 0; for _ in pairs(p.regions) do n = n + 1 end; return { n = n, schema = p.schema, avail = Transit.NavEngine.Available(${map}) } end)()`);
    assert.deepEqual(st, { n: m.stats.tiles, schema: 1, avail: true });
  }
});

real('budget: coarse < 500 KB and fine on track for 15-25 MB per EK + Kalimdor + Zephras; decode time', () => {
  const c = context();
  const s0 = c.maps[0].stats, s1 = c.maps[2991].stats;
  const per = (s, k) => s.bytes[k] / 1024 / s.tiles;
  const blend = (k) => (per(s0, k) + per(s1, k)) / 2;
  const B = { perTile: {}, continents: {} };
  for (const [name, n] of Object.entries(CONTINENT_TILES)) {
    const dense = name === 'Zephras' ? s1 : s0;
    B.continents[name] = {
      tiles: n,
      coarseB64KB: name === 'Zephras' ? per(s1, 'coarseB64') * n : blend('coarseB64') * n,
      coarseB64KBdense: per(dense, 'coarseB64') * n,
      coarseZKBdense: per(dense, 'coarseZ') * n,
      fineZMB: (name === 'Zephras' ? per(s1, 'fineZ') : blend('fineZ')) * n / 1024,
      fineZMBdense: per(dense, 'fineZ') * n / 1024,
    };
  }
  const tot = (k) => Object.values(B.continents).reduce((a, v) => a + v[k], 0);
  B.fineZMB = tot('fineZMB'); B.fineZMBdense = tot('fineZMBdense');
  R.budget = B;
  for (const [name, v] of Object.entries(B.continents)) {
    assert.ok(v.coarseB64KB < 500, `${name} coarse ${v.coarseB64KB.toFixed(0)} KB (blended)`);
    assert.ok(v.coarseZKBdense < 500, `${name} coarse ${v.coarseZKBdense.toFixed(0)} KB deflated at Stormwind density`);
  }
  assert.ok(B.fineZMB < 25, `fine ${B.fineZMB.toFixed(1)} MB (blended)`);
  assert.ok(B.fineZMBdense < 30, `fine ${B.fineZMBdense.toFixed(1)} MB at Stormwind density everywhere`);
  // decode: every region through C_EncodingUtil in fengari, and plain zlib in node
  const dec = {};
  for (const map of [0, 2991]) {
    const d = c.h.json(`(function()
      local p, C, M = TransitNavPacks[${map}], C_EncodingUtil, Enum.CompressionMethod.Zlib
      local n, tot, mx, bytes, t0 = 0, 0, 0, 0, os.clock()
      for k, s in pairs(p.regions) do
        local a = os.clock()
        local raw = C.DecompressString(C.DecodeBase64(s), M)
        local ms = (os.clock() - a) * 1000
        n = n + 1; tot = tot + ms; bytes = bytes + #raw
        if ms > mx then mx = ms end
      end
      return { n = n, avg = tot / n, max = mx, bytes = bytes }
    end)()`);
    const regs = Object.values(c.maps[map].pack.regions).map(s => Buffer.from(s, 'base64'));
    const t0 = process.hrtime.bigint();
    for (let k = 0; k < 5; k++) for (const b of regs) zlib.inflateSync(b);
    d.nodeAvg = Number(process.hrtime.bigint() - t0) / 1e6 / (5 * regs.length);
    d.rawKB = d.bytes / 1024 / d.n;
    dec[map] = d;
    assert.ok(d.avg < 250, `fengari decode ${d.avg} ms/region`);
  }
  R.decode = dec;
});

real('map 0: Goldshire -> Trade District over the moat bridge and through the gate, on walkable mesh', () => {
  const c = context(), g = c.maps[0].grid, h = c.h, mesh = meshIndex0();
  const A = { x: -9464, y: 62, z: 57 }, B = { x: -8868, y: 673, z: 98 };
  const r = find(h, 0, A, B);
  assert.ok(r.pts, 'path: ' + r.c);
  const straight = Math.hypot(B.x - A.x, B.y - A.y);
  const rf = ref(g, A, B);
  R.paths.push({ name: 'Goldshire -> Trade District', map: 0, c: r.c, yards: r.yards, n: r.pts.length, cells: r.cells, straight, ref: rf, ms: r.ms, frames: r.frames });
  assert.ok(r.yards >= straight && r.yards <= 1500, `yards ${r.yards} (straight ${straight.toFixed(0)})`);
  assert.ok(r.c <= rf.c * 1.1 + 1, `cost ${r.c} vs grid optimum ${rf.c}`);
  assert.ok(Math.abs(r.pts[r.pts.length - 1].z - 98) < 3, 'ends on the Trade District street, not the roofs or the terrain under the city');
  // through the gate, across the moat on the bridge (ground over water), never swimming it
  assert.ok(minDist(r.pts, -8913, 554) < 30, 'passes the front gate');
  let onBridge = 0, swim = 0;
  for (const s of samples(r.pts, 2)) {
    if (s.x < -9060 || s.x > -8960 || s.y < 440 || s.y > 520) continue;
    const col = column(g, s.x, s.y);
    if (col.length && col[0].surf === 1 && col.some(t => t.surf === 2 && t.z < col[0].z)) onBridge++;
    if (col.length && col.every(t => t.surf === 2)) swim++;
  }
  assert.ok(onBridge >= 3, `bridge samples ${onBridge}`);
  assert.equal(swim, 0, 'does not swim the moat');
  // every sample within a cell of real walkable navmesh at a plausible height (no wall clipping)
  const bad = samples(r.pts, 2).filter(s => !mesh.near(s.x, s.y, g.cs, s.zlo - 8, s.zhi + 8, { dry: true }));
  R.paths[R.paths.length - 1].offMesh = bad.length;
  assert.equal(bad.length, 0, 'off-mesh samples: ' + bad.slice(0, 5).map(s => `${s.x.toFixed(0)},${s.y.toFixed(0)}`).join(' '));
});

real('map 0: Stormwind canals are water; dry routes take the bridge, waterWalking goes straight across', () => {
  const c = context(), g = c.maps[0].grid, h = c.h;
  let water = 0;
  for (let s = 0; s < g.zq.length; s++) {
    if (g.surf[s] !== 2) continue;
    const cc = g.cell[s];
    const x = g.ox + (g.gi0 + cc % g.W + 0.5) * g.cs, y = g.oy + (g.gj0 + Math.floor(cc / g.W) + 0.5) * g.cs;
    if (x > -9100 && x < -8300 && y > 300 && y < 900 && g.zq[s] > 85 * 4) water++;
  }
  R.canalWaterSpans = water;
  assert.ok(water > 500, `canal water spans ${water}`);
  for (const [A, B] of [[{ x: -8661, y: 551, z: 97 }, { x: -8732, y: 587, z: 98.5 }], [{ x: -8748, y: 535, z: 97 }, { x: -8696, y: 537, z: 98 }]]) {
    const dryOnly = ref(g, A, B, { dryOnly: true }), best = ref(g, A, B), bestWW = ref(g, A, B, { waterMul: 1 });
    assert.ok(dryOnly.c <= best.c + 0.5, 'test pair: the bridge route is the dry optimum');
    const dry = find(h, 0, A, B), ww = find(h, 0, A, B, '{ waterWalking = true }');
    assert.ok(dry.pts && ww.pts, `${dry.c} / ${ww.c}`);
    R.paths.push({ name: `canal dry (${A.x},${A.y})->(${B.x},${B.y})`, map: 0, c: dry.c, yards: dry.yards, n: dry.pts.length, ref: best, straight: Math.hypot(B.x - A.x, B.y - A.y), ms: dry.ms });
    R.paths.push({ name: `canal waterWalking (${A.x},${A.y})->(${B.x},${B.y})`, map: 0, c: ww.c, yards: ww.yards, n: ww.pts.length, ref: bestWW, straight: Math.hypot(B.x - A.x, B.y - A.y), ms: ww.ms });
    assert.ok(dry.c <= dryOnly.c * 1.15 + 1, `dry ${dry.c} vs best water-free ${dryOnly.c}: swimming the canal would cost 3x its width extra`);
    assert.ok(ww.yards < dry.yards * 0.85, `water walking ${ww.yards} yd vs dry ${dry.yards} yd`);
    assert.ok(ww.c < dry.c, 'water walking is cheaper');
    // HPA* through portals: the second pair hugs a cluster border (y 533.3), where portal spacing shows
    assert.ok(ww.c <= bestWW.c * 1.3 + 1, `ww ${ww.c} vs optimum ${bestWW.c}`);
  }
});

real('map 0: FindMany forward and reverse from Goldshire to Stormwind targets', () => {
  const c = context(), g = c.maps[0].grid, h = c.h;
  const P = { x: -9464, y: 62, z: 57 };
  const T = [{ x: -8868, y: 673, z: 98, name: 'Trade District' }, { x: -8913, y: 554, z: 94.6, name: 'Front Gate' },
    { x: -8346.5, y: 514.0, name: 'Dwarven District tram' }];
  const fw = findMany(h, 0, P, T, false), rv = findMany(h, 0, P, T, true);
  T.forEach((t, i) => {
    const straight = Math.hypot(t.x - P.x, t.y - P.y);
    const rf = ref(g, P, t), rr = ref(g, t, P);
    R.many.push({ target: t.name, straight, fw: fw.costs[i], fwYards: fw.yards[i], rv: rv.costs[i], rvYards: rv.yards[i], ref: rf.c, refRev: rr.c });
    assert.ok(fw.costs[i] && rv.costs[i], `${t.name}: ${fw.costs[i]} / ${rv.costs[i]}`);
    assert.ok(fw.yards[i] >= straight * 0.98 && fw.yards[i] <= straight * 2, `${t.name} fwd yards ${fw.yards[i]} vs ${straight}`);
    assert.ok(rv.yards[i] >= straight * 0.98 && rv.yards[i] <= straight * 2, `${t.name} rev yards ${rv.yards[i]}`);
    assert.ok(fw.costs[i] <= rf.c * 1.15 + 1 && fw.costs[i] >= rf.c - 1, `${t.name} fwd ${fw.costs[i]} vs optimum ${rf.c}`);
    assert.ok(rv.costs[i] <= rr.c * 1.15 + 1 && rv.costs[i] >= rr.c - 1, `${t.name} rev ${rv.costs[i]} vs optimum ${rr.c}`);
  });
  R.manyMs = { fw: fw.ms, rv: rv.ms };
  // downhill (Goldshire 57 -> city ~95) climbs: forward pays the climb, reverse does not
  assert.ok(fw.costs[0] > rv.costs[0], `climb cost asymmetry ${fw.costs[0]} vs ${rv.costs[0]}`);
  const one = find(h, 0, P, T[1]);
  assert.ok(Math.abs(one.c - fw.costs[1]) <= fw.costs[1] * 0.05 + 1, `Find ${one.c} ~ FindMany ${fw.costs[1]}`);
});

real('map 0: frame budget respected and the region LRU stays bounded', () => {
  const c = context(), h = c.h;
  h.exec(`__fake = 0
    debugprofilestop = function() __fake = __fake + 0.01; return __fake end
    Transit.NavEngine.Reset()
    Transit.NavEngine.Configure({ maxCachedRegions = 3, sliceMs = 1 })`);
  h.exec(`__r = nil
    __job = Transit.NavEngine.Find(0, {x=-9464,y=62,z=57}, {x=-8346.5,y=514}, function(p, c, job) __r = { n = p and #p, c = c } end)
    __frames = 0
    while Transit.NavEngine.Step() do __frames = __frames + 1 end`);
  const r = h.json('{ r = __r, frames = __job.frames, max = __job.maxSliceMs, st = Transit.NavEngine.Stats() }');
  h.exec('debugprofilestop = __dps; Transit.NavEngine.Configure({ maxCachedRegions = 24 }); Transit.NavEngine.config.sliceMs = nil');
  R.frame = r;
  assert.ok(r.r && r.r.n > 1, 'found under the frame budget: ' + JSON.stringify(r.r));
  assert.ok(r.frames > 1, `spread over ${r.frames} frames`);
  assert.ok(r.max <= 1.1, `slice ${r.max} ms (budget 1 ms)`);
  assert.ok(r.st.cachedRegions <= 3 && r.st.peakCachedRegions <= 3, JSON.stringify(r.st));
  assert.ok(r.st.evictions > 0, 'LRU evicted regions');
});

real('map 2991: Zephras Isle Find + FindMany around the TaxiNode and across the island', () => {
  const c = context(), g = c.maps[2991].grid, h = c.h, h2 = h;
  const taxi = { x: 3014, y: 135, z: 1161 }, ledge = { x: 2998, y: 102, z: 1184.5 };
  const west = { x: 2599, y: 391, z: 648 }, east = { x: 3825, y: 1468, z: 964.5 };
  const a = find(h, 2991, taxi, ledge);
  assert.ok(a.pts, 'TaxiNode -> ledge: ' + a.c);
  const ra = ref(g, taxi, ledge);
  R.paths.push({ name: 'Zephras TaxiNode -> upper ledge', map: 2991, c: a.c, yards: a.yards, n: a.pts.length, ref: ra, straight: Math.hypot(ledge.x - taxi.x, ledge.y - taxi.y), ms: a.ms });
  assert.ok(a.c <= ra.c * 1.1 + 1, `${a.c} vs ${ra.c}`);
  assert.ok(Math.abs(a.pts[0].z - 1161) < 3 && Math.abs(a.pts[a.pts.length - 1].z - 1184.5) < 3, 'endpoints on the right floors');
  const b = find(h, 2991, west, east);
  assert.ok(b.pts, 'across the island: ' + b.c);
  const rb = ref(g, west, east);
  R.paths.push({ name: 'Zephras west -> east', map: 2991, c: b.c, yards: b.yards, n: b.pts.length, ref: rb, straight: Math.hypot(east.x - west.x, east.y - west.y), ms: b.ms, cells: b.cells });
  assert.ok(b.c <= rb.c * 1.15 + 1, `${b.c} vs ${rb.c}`);
  assert.ok(b.yards >= Math.hypot(east.x - west.x, east.y - west.y), 'not shorter than the straight line');
  const m = findMany(h2, 2991, taxi, [ledge, west, { x: 3013, y: 137, z: 1161 }], false);
  assert.ok(m.costs[0] && Math.abs(m.costs[0] - a.c) <= a.c * 0.05 + 1, `FindMany ${m.costs[0]} ~ Find ${a.c}`);
  assert.equal(m.costs[1], false, 'the TaxiNode platform is not connected to the west shore');
  assert.ok(m.costs[2] !== false && m.costs[2] < 20, 'own cell');
  const mr = findMany(h2, 2991, taxi, [ledge], true);
  assert.ok(mr.costs[0], 'reverse');
  R.zephMany = { fw: m.costs, rv: mr.costs, ms: m.ms };
});

// ---------------------------------------------------------------------------
//  Report
// ---------------------------------------------------------------------------
test.after(() => {
  if (!HAVE || !ctx) return;
  // cell-size sweep (pack only) for the record
  const sweep = [];
  for (const cellSize of [4.0, 4.5]) {
    for (const map of [0, 2991]) {
      const s = packMap({ mmaps: MMAPS, map, cellSize, tileFilter: map === 0 ? SPIKE0 : undefined }).stats;
      sweep.push({ cellSize, map, fineZKB: s.perTileKB.fineZKB, coarseB64KB: s.perTileKB.coarseB64KB, portals: s.coarse.portals, edges: s.coarse.edges });
    }
  }
  const f = (v, d = 1) => (typeof v === 'number' && isFinite(v) ? v.toFixed(d) : String(v));
  const L = [];
  L.push('WP-3C nav packer benchmark (tools/nav/pack -> Core/NavEngine.lua in fengari)');
  L.push(`generated ${new Date().toISOString()}  tiles: ${MMAPS}`);
  L.push('');
  L.push('== Packs ==');
  for (const map of [0, 2991]) {
    const s = R.maps[map].stats;
    L.push(`map ${map}: ${s.tiles} tiles, ${s.polys} polys, cell ${s.cellSize} yd (N=${s.N}, eff ${s.effectiveCell} yd), luac5.1 -p: ${R.maps[map].luac}`);
    L.push(`  spans ${s.grid.spans} (water ${s.grid.waterSpans}, max layers ${s.grid.maxLayers}, dropped small comps ${s.grid.droppedSpans}, sliver polys ${s.grid.sliverPolys}, one-way links ${s.grid.oneWayLinks})`);
    L.push(`  coarse: ${s.coarse.portals} portals, ${s.coarse.edges} edges (${s.coarse.interEdges} inter, ${s.coarse.intraEdges} intra of ${s.coarse.intraEdgesRaw} pairs), ${s.coarse.entrances} entrances (${s.coarse.smallEntrancesSkipped} on small islands skipped)`);
    L.push(`  bytes: fine raw ${f(s.bytes.fineRaw / 1024)} KB, deflate ${f(s.bytes.fineZ / 1024)} KB, b64 ${f(s.bytes.fineB64 / 1024)} KB; coarse raw ${f(s.bytes.coarseRaw / 1024)} KB, deflate ${f(s.bytes.coarseZ / 1024)} KB, b64 ${f(s.bytes.coarseB64 / 1024)} KB; Lua ${f(s.bytes.lua / 1024)} KB (mmtiles ${f(s.bytes.mmtiles / 1048576)} MB)`);
    L.push(`  per tile: fine ${s.perTileKB.fineZKB} KB deflate / ${s.perTileKB.fineB64KB} KB b64, coarse ${s.perTileKB.coarseB64KB} KB b64, Lua ${s.perTileKB.luaKB} KB`);
    L.push(`  pack time ${R.maps[map].packMs} ms (parse ${s.ms.parse}, raster ${s.ms.raster}, coarse ${s.ms.coarse}, encode ${s.ms.encode})`);
  }
  L.push(`fengari load of both Lua packs: ${R.loadMs} ms`);
  L.push('');
  if (R.budget) {
    L.push('== Extrapolated budget (blended = mean of the two spike maps per tile; dense = Elwynn/Stormwind density everywhere) ==');
    for (const [name, v] of Object.entries(R.budget.continents)) {
      L.push(`  ${name.padEnd(9)} ${String(v.tiles).padStart(3)} tiles: coarse ${f(v.coarseB64KB, 0)} KB b64 (dense ${f(v.coarseB64KBdense, 0)} KB b64 / ${f(v.coarseZKBdense, 0)} KB deflate), fine ${f(v.fineZMB, 2)} MB (dense ${f(v.fineZMBdense, 2)} MB)`);
    }
    L.push(`  total fine (zip-equivalent deflate): ${f(R.budget.fineZMB, 2)} MB blended, ${f(R.budget.fineZMBdense, 2)} MB dense   [target 15-25 MB]`);
  }
  if (R.decode) {
    for (const map of [0, 2991]) {
      const d = R.decode[map];
      L.push(`  decode map ${map}: ${d.n} regions, fengari ${f(d.avg, 2)} ms avg / ${f(d.max, 2)} ms max per region, node zlib ${f(d.nodeAvg, 3)} ms; decoded ${f(d.rawKB, 0)} KB/region (LRU 24 -> ~${f(d.rawKB * 24 / 1024, 1)} MB)`);
    }
  }
  L.push('');
  L.push('== Paths (Find; cost / yards; ref = Dijkstra optimum on the packed grid) ==');
  for (const p of R.paths) {
    L.push(`  ${p.name.padEnd(52)} cost ${f(p.c)} (ref ${f(p.ref && p.ref.c)}, x${f(p.c / (p.ref && p.ref.c), 3)}), ${f(p.yards)} yd vs ${f(p.straight)} straight (x${f(p.yards / p.straight, 2)}), ${p.n} waypoints${p.cells ? ', ' + p.cells + ' cells' : ''}${p.offMesh !== undefined ? ', off-mesh samples ' + p.offMesh : ''}, ${p.ms} ms`);
  }
  if (R.canalWaterSpans !== undefined) L.push(`  Stormwind canal water spans (z > 85): ${R.canalWaterSpans}`);
  L.push('');
  L.push('== FindMany from Goldshire (forward = to target, reverse = target to Goldshire) ==');
  for (const m of R.many) L.push(`  ${m.target.padEnd(22)} straight ${f(m.straight)}: fwd cost ${f(m.fw)} (ref ${f(m.ref)}) ${f(m.fwYards)} yd | rev cost ${f(m.rv)} (ref ${f(m.refRev)}) ${f(m.rvYards)} yd`);
  if (R.manyMs) L.push(`  fengari ms: forward ${R.manyMs.fw}, reverse ${R.manyMs.rv}`);
  if (R.zephMany) L.push(`  Zephras FindMany from TaxiNode: fwd ${JSON.stringify(R.zephMany.fw)} rev ${JSON.stringify(R.zephMany.rv)}`);
  if (R.frame) L.push(`  frame budget (fake 1 ms slices): ${R.frame.frames} frames, max slice ${f(R.frame.max, 2)} ms; LRU cap 3: ${JSON.stringify(R.frame.st)}`);
  L.push('');
  L.push('== Cell-size sweep (pack only; default cell 5.0) ==');
  for (const s of sweep) L.push(`  cell ${s.cellSize} map ${s.map}: fine ${s.fineZKB} KB/tile deflate, coarse ${s.coarseB64KB} KB/tile b64, ${s.portals} portals / ${s.edges} edges`);
  L.push('');
  L.push('Notes: dtLink is 16 bytes in these tiles (TrinityCore DT_POLYREF64); the WP-3A probe.py assumed 12, so its detail-mesh heights were misaligned.');
  L.push('The map 0 mesh keeps ADT terrain ~36 yd under Stormwind (z ~59.5) and covers several city streets only with narrow poly strips;');
  L.push('layer 0 prefers the top surface of large components so z-less queries land on streets, not that under-city terrain.');
  try { fs.writeFileSync(REPORT, L.join('\n') + '\n'); } catch (e) { /* report dir not writable: still in tools/out */ }
  fs.writeFileSync(path.join(OUT, 'wp3c-bench-report.txt'), L.join('\n') + '\n');
});

real('--addon-dir emits a LoadOnDemand sub-addon (toc + Map + Regions_nn) that the engine loads and queries', () => {
  const dir = path.join(OUT, 'test-addon-2991');
  fs.rmSync(dir, { recursive: true, force: true });
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'nav', 'pack', 'pack.js'), '--mmaps', MMAPS, '--map', '2991',
    '--addon-dir', dir, '--addon-name', 'iZeroth_Transit_Nav_Zephras', '--title', 'iZeroth: Transit Nav (Zephras)', '--chunk-kb', '64'],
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
  for (const f of files) {
    assert.ok(!/polestar/i.test(fs.readFileSync(path.join(dir, f), 'utf8')), f);
    if (f.endsWith('.lua')) {
      const lc = luacCheck(path.join(dir, f));
      if (!lc.skipped) assert.equal(lc.status, 0, f + ' ' + lc.err);
    }
  }
  const h = engine();
  for (const f of ['Map2991.lua', ...regs]) h.file('tools/out/test-addon-2991/' + f);
  const n = h.json('(function() local n = 0; for _ in pairs(TransitNavPacks[2991].regions) do n = n + 1 end; return { n = n, avail = Transit.NavEngine.Available(2991) } end)()');
  assert.equal(n.n, packMap({ mmaps: MMAPS, map: 2991 }).stats.clusters);
  assert.equal(n.avail, true);
  const q = find(h, 2991, { x: 3014, y: 135 }, { x: 3030, y: 135 });
  assert.ok(q.pts && q.pts.length >= 1, 'engine queries the emitted addon: ' + JSON.stringify(q.r || q));
});
