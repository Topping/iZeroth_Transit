'use strict';
// Core/NavEngine.lua (WS.NavEngine, clean-room HPA*) on synthetic packs in fengari.
// The NavWorld helper below is a tiny reference packer for the binary layout documented at the
// top of Core/NavEngine.lua (fine regions, coarse portals/edges, b64zlib), plus a global
// Dijkstra used as the ground truth for costs and yards.

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');
const { newState } = require('./lua-harness');
const { installEncodingShim } = require('./encoding-shim');

const DX = [1, 1, 0, -1, -1, -1, 0, 1];
const DY = [0, 1, 1, 1, 0, -1, -1, -1];
const SQRT2 = Math.SQRT2;

// ---------------------------------------------------------------------------
//  Synthetic world + packer
// ---------------------------------------------------------------------------
class NavWorld {
  constructor({ W, H, N = 8, cs = 4, ox = 0, oy = 0, waterCost = 4, climbCost = 1, maxStep = 2 }) {
    Object.assign(this, { W, H, N, cs, ox, oy, waterCost, climbCost, maxStep });
    this.cols = [];
    for (let k = 0; k < W * H; k++) this.cols.push([{ z: 0, surf: 1, links: new Array(8).fill(-1) }]);
  }
  inside(gi, gj) { return gi >= 0 && gj >= 0 && gi < this.W && gj < this.H; }
  col(gi, gj) { return this.cols[gj * this.W + gi]; }
  set(gi, gj, spans) {
    this.cols[gj * this.W + gi] = spans.map(s => ({ z: Math.round(s.z * 4) / 4, surf: s.surf, links: new Array(8).fill(-1) }));
  }
  block(gi, gj) { this.set(gi, gj, []); }
  fill(i0, i1, j0, j1, fn) { for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) fn(i, j); }
  cand(sp, ni, nj) {
    if (!this.inside(ni, nj)) return -1;
    let best = -1, bd = Infinity;
    this.col(ni, nj).forEach((t, l) => {
      const d = Math.abs(t.z - sp.z);
      if (t.surf !== 0 && d <= this.maxStep && d < bd) { bd = d; best = l; }
    });
    return best;
  }
  autoLink() {
    for (let gj = 0; gj < this.H; gj++) for (let gi = 0; gi < this.W; gi++) {
      for (const sp of this.col(gi, gj)) {
        sp.links.fill(-1);
        if (sp.surf === 0) continue;
        for (let d = 0; d < 8; d++) {
          const t = this.cand(sp, gi + DX[d], gj + DY[d]);
          if (t < 0) continue;
          if (d % 2 === 1) {
            const a = (d + 7) % 8, b = (d + 1) % 8;
            if (this.cand(sp, gi + DX[a], gj + DY[a]) < 0 || this.cand(sp, gi + DX[b], gj + DY[b]) < 0) continue;
          }
          sp.links[d] = t;
        }
      }
    }
    return this;
  }
  link(gi, gj, l, d, tl) { this.col(gi, gj)[l].links[d] = tl; return this; }
  stepCost(a, b, d, wm) {
    const h = d % 2 ? this.cs * SQRT2 : this.cs;
    const dz = b.z - a.z;
    const len = Math.sqrt(h * h + dz * dz);
    let c = b.surf === 2 ? len * wm : len;
    if (dz > 0) c += dz * this.climbCost;
    return { c, len };
  }
  // all spans as nodes: key = (gj * W + gi) * 16 + l
  edgesOut(key) {
    const l = key % 16, c = (key - l) / 16, gi = c % this.W, gj = (c - gi) / this.W;
    const sp = this.col(gi, gj)[l];
    const out = [];
    for (let d = 0; d < 8; d++) {
      const tl = sp.links[d];
      if (tl < 0) continue;
      const ni = gi + DX[d], nj = gj + DY[d];
      const t = this.col(ni, nj)[tl];
      if (!t || t.surf === 0) continue;
      out.push({ to: (nj * this.W + ni) * 16 + tl, d, a: sp, b: t, ni, nj });
    }
    return out;
  }
  // Dijkstra from seeds (forward or over reversed links), optional cluster restriction
  dijkstra(seeds, { reverse = false, wm = this.waterCost, clusterOf = null } = {}) {
    let inEdges = null;
    if (reverse) {
      inEdges = new Map();
      for (let gj = 0; gj < this.H; gj++) for (let gi = 0; gi < this.W; gi++) {
        this.col(gi, gj).forEach((sp, l) => {
          if (sp.surf === 0) return;
          const key = (gj * this.W + gi) * 16 + l;
          for (const e of this.edgesOut(key)) {
            if (!inEdges.has(e.to)) inEdges.set(e.to, []);
            inEdges.get(e.to).push({ from: key, d: e.d, a: e.a, b: e.b, gi, gj });
          }
        });
      }
    }
    const dist = new Map(), yards = new Map();
    const heap = [];
    const push = (c, k) => { heap.push([c, k]); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
    const pop = () => { const top = heap[0]; const last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
    const done = new Set();
    for (const k of seeds) { dist.set(k, 0); yards.set(k, 0); push(0, k); }
    const ckey = (k) => { const l = k % 16, c = (k - l) / 16, gi = c % this.W, gj = (c - gi) / this.W; return Math.floor(gi / this.N) + ':' + Math.floor(gj / this.N); };
    const home = clusterOf;
    while (heap.length) {
      const [g, k] = pop();
      if (done.has(k)) continue;
      done.add(k);
      const list = reverse ? (inEdges.get(k) || []).map(e => ({ to: e.from, a: e.a, b: e.b, d: e.d })) : this.edgesOut(k);
      for (const e of list) {
        if (home && ckey(e.to) !== home) continue;
        const { c, len } = this.stepCost(e.a, e.b, e.d, wm);
        const ng = g + c;
        if (!dist.has(e.to) || ng < dist.get(e.to)) { dist.set(e.to, ng); yards.set(e.to, yards.get(k) + len); push(ng, e.to); }
      }
    }
    return { dist, yards };
  }
  key(gi, gj, l = 0) { return (gj * this.W + gi) * 16 + l; }

  encode(map, { encoding = 'b64zlib', extra = {} } = {}) {
    const { W, H, N } = this;
    const enc = (buf) => encoding === 'raw' ? buf : zlib.deflateSync(buf).toString('base64');
    const CX = Math.ceil(W / N), CY = Math.ceil(H / N);
    const clusterOf = (gi, gj) => Math.floor(gi / N) + ':' + Math.floor(gj / N);
    // portals: spans that are source or target of a cross-cluster link
    const portalIdx = new Map();
    const portals = [];
    const addPortal = (gi, gj, l) => { const k = this.key(gi, gj, l); if (!portalIdx.has(k)) { portalIdx.set(k, portals.length); portals.push({ gi, gj, l, k }); } };
    for (let gj = 0; gj < H; gj++) for (let gi = 0; gi < W; gi++) {
      this.col(gi, gj).forEach((sp, l) => {
        if (sp.surf === 0) return;
        for (const e of this.edgesOut(this.key(gi, gj, l))) {
          if (clusterOf(gi, gj) !== clusterOf(e.ni, e.nj)) { addPortal(gi, gj, l); addPortal(e.ni, e.nj, e.to % 16); }
        }
      });
    }
    const edges = [];
    for (const p of portals) {
      // inter
      for (const e of this.edgesOut(p.k)) {
        if (clusterOf(p.gi, p.gj) === clusterOf(e.ni, e.nj)) continue;
        const dry = this.stepCost(e.a, e.b, e.d, this.waterCost), ww = this.stepCost(e.a, e.b, e.d, 1);
        edges.push([portalIdx.get(p.k), portalIdx.get(e.to), dry.c, ww.c, dry.len, ww.len, 1]);
      }
      // intra
      const home = clusterOf(p.gi, p.gj);
      const dry = this.dijkstra([p.k], { wm: this.waterCost, clusterOf: home });
      const ww = this.dijkstra([p.k], { wm: 1, clusterOf: home });
      for (const q of portals) {
        if (q === p || clusterOf(q.gi, q.gj) !== home || !dry.dist.has(q.k)) continue;
        edges.push([portalIdx.get(p.k), portalIdx.get(q.k), dry.dist.get(q.k), ww.dist.get(q.k), dry.yards.get(q.k), ww.yards.get(q.k), 0]);
      }
    }
    const pb = Buffer.alloc(4 + portals.length * 9);
    pb.writeUInt8(1, 0); pb.writeUIntLE(portals.length, 1, 3);
    portals.forEach((p, k) => {
      const o = 4 + k * 9;
      const cx = Math.floor(p.gi / N), cy = Math.floor(p.gj / N);
      pb.writeInt16LE(cx, o); pb.writeInt16LE(cy, o + 2);
      pb.writeUInt16LE(p.gi - cx * N, o + 4); pb.writeUInt16LE(p.gj - cy * N, o + 6); pb.writeUInt8(p.l, o + 8);
    });
    const eb = Buffer.alloc(4 + edges.length * 19);
    eb.writeUInt8(1, 0); eb.writeUIntLE(edges.length, 1, 3);
    const q = (v) => Math.round(v * 4);
    edges.forEach((e, k) => {
      const o = 4 + k * 19;
      eb.writeUIntLE(e[0], o, 3); eb.writeUIntLE(e[1], o + 3, 3);
      eb.writeUIntLE(q(e[2]), o + 6, 3); eb.writeUIntLE(q(e[3]), o + 9, 3);
      eb.writeUIntLE(q(e[4]), o + 12, 3); eb.writeUIntLE(q(e[5]), o + 15, 3);
      eb.writeUInt8(e[6], o + 18);
    });
    const regions = {};
    for (let cy = 0; cy < CY; cy++) for (let cx = 0; cx < CX; cx++) {
      const spans = [];
      const colTab = Buffer.alloc(N * N * 4);
      let maxL = 0;
      for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
        const gi = cx * N + i, gj = cy * N + j;
        const list = this.inside(gi, gj) ? this.col(gi, gj) : [];
        colTab.writeUIntLE(spans.length, (j * N + i) * 4, 3);
        colTab.writeUInt8(list.length, (j * N + i) * 4 + 3);
        maxL = Math.max(maxL, list.length);
        for (const sp of list) spans.push(sp);
      }
      if (!spans.length) continue;
      const hdr = Buffer.alloc(8);
      hdr.writeUInt8(1, 0); hdr.writeUInt16LE(N, 1); hdr.writeUInt8(maxL, 3); hdr.writeUIntLE(spans.length, 4, 3);
      const sb = Buffer.alloc(spans.length * 8);
      spans.forEach((sp, k) => {
        const o = k * 8;
        sb.writeInt16LE(Math.round(sp.z * 4), o); sb.writeUInt8(sp.surf, o + 2);
        for (let d = 0; d < 8; d++) {
          const nib = sp.links[d] + 1;
          const bo = o + 4 + (d >> 1);
          sb[bo] = d % 2 ? (sb[bo] | (nib << 4)) : (sb[bo] | nib);
        }
      });
      regions[cx + ':' + cy] = enc(Buffer.concat([hdr, colTab, sb]));
    }
    const coarse = { portals: enc(pb), edges: enc(eb) };
    return Object.assign({ schema: 1, build: 'synthetic', map, encoding, clusterSize: N * this.cs, cellSize: this.cs,
      originX: this.ox, originY: this.oy, waterCost: this.waterCost, climbCost: this.climbCost, coarse, regions }, extra);
  }
  at(gi, gj, z) { const p = { x: this.ox + (gi + 0.5) * this.cs, y: this.oy + (gj + 0.5) * this.cs }; if (z !== undefined) p.z = z; return p; }
  surfAt(x, y) {
    const gi = Math.floor((x - this.ox) / this.cs), gj = Math.floor((y - this.oy) / this.cs);
    if (!this.inside(gi, gj)) return 0;
    const c = this.col(gi, gj);
    return c.length ? c[0].surf : 0;
  }
}

function toLua(v) {
  if (v === null || v === undefined) return 'nil';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'string') {
    if (/^[A-Za-z0-9+/=:._ -]*$/.test(v)) return '"' + v + '"';
    let s = '"';
    for (const b of Buffer.from(v, 'latin1')) s += '\\' + b;
    return s + '"';
  }
  if (Buffer.isBuffer(v)) { let s = '"'; for (const b of v) s += '\\' + b; return s + '"'; }
  if (Array.isArray(v)) return '{' + v.map(toLua).join(',') + '}';
  return '{' + Object.entries(v).map(([k, x]) => '[' + (/^-?\d+$/.test(k) ? k : JSON.stringify(k)) + ']=' + toLua(x)).join(',') + '}';
}

// ---------------------------------------------------------------------------
//  Worlds
// ---------------------------------------------------------------------------
function wallsWorld() {
  const w = new NavWorld({ W: 32, H: 24 });
  for (let j = 0; j <= 19; j++) w.block(15, j);                       // wall with a gap at gj 20..23
  w.fill(24, 28, 8, 12, (i, j) => { if (i === 24 || i === 28 || j === 8 || j === 12) w.block(i, j); });  // sealed box
  return w.autoLink();
}
function waterWorld() {
  const w = new NavWorld({ W: 32, H: 16 });
  w.fill(0, 31, 6, 9, (i, j) => w.set(i, j, [{ z: 0, surf: 2 }]));    // river
  w.fill(20, 21, 6, 9, (i, j) => w.set(i, j, [{ z: 0, surf: 1 }]));   // ford
  w.fill(5, 6, 7, 8, (i, j) => w.set(i, j, [{ z: 0, surf: 1 }]));     // island
  return w.autoLink();
}
function overpassWorld() {
  const w = new NavWorld({ W: 24, H: 24 });
  for (const j of [11, 12]) {
    [[3, 2], [4, 4], [5, 6], [18, 6], [19, 4], [20, 2]].forEach(([i, z]) => w.set(i, j, [{ z, surf: 1 }]));
    for (let i = 6; i <= 17; i++) w.set(i, j, [{ z: 0, surf: 1 }, { z: 8, surf: 1 }]);
  }
  return w.autoLink();
}
function asymWorld() {
  const w = new NavWorld({ W: 24, H: 16 });
  w.fill(6, 13, 4, 11, (i, j) => w.set(i, j, [{ z: 10, surf: 1 }]));          // plateau (cliffs all round)
  [[2, 2], [3, 4], [4, 6], [5, 8]].forEach(([i, z]) => { w.set(i, 7, [{ z, surf: 1 }]); w.set(i, 8, [{ z, surf: 1 }]); });  // west ramp
  w.fill(18, 22, 1, 5, (i, j) => { if (i === 18 || i === 22 || j === 1 || j === 5) w.block(i, j); });   // sealed pit
  w.autoLink();
  w.link(13, 7, 0, 0, 0);                                                         // one-way drop east
  return w;
}
function openWorld() { return new NavWorld({ W: 40, H: 40 }).autoLink(); }

// ---------------------------------------------------------------------------
//  Engine in fengari
// ---------------------------------------------------------------------------
function engine(packs) {
  const h = installEncodingShim(newState());
  h.exec('Transit = {}; WS = Transit');
  h.file('Core/Heap.lua');
  h.file('Core/Jobs.lua');
  h.file('Core/NavEngine.lua');
  h.exec('TransitNavPacks = {}');
  for (const [map, pack] of Object.entries(packs || {})) h.exec(`TransitNavPacks[${map}] = ${toLua(pack)}`);
  return h;
}
const RUN = `
local function run(maxFrames)
  local NE = Transit.NavEngine
  for i = 1, maxFrames or 100000 do if not NE.Step() then return i end end
  return -1
end
__run = run`;

function find(h, map, from, to, opts) {
  h.exec(RUN);
  h.exec(`__r = nil
    __job = Transit.NavEngine.Find(${map}, ${toLua(from)}, ${toLua(to)}, function(pts, c, job)
      __r = { pts = pts, c = c, yards = job.yards, calls = (__r and __r.calls or 0) + 1 } end, ${toLua(opts || {})})
    __steps = __run()`);
  const r = h.json('{ r = __r, frames = __job.frames, maxSliceMs = __job.maxSliceMs, status = __job.status, cells = __job.cells }');
  return Object.assign({ pts: null, c: null, yards: null }, r.r || {}, { frames: r.frames, maxSliceMs: r.maxSliceMs, status: r.status, cells: r.cells });
}
function findMany(h, map, point, targets, opts, reverse) {
  h.exec(RUN);
  h.exec(`__r = nil
    __job = Transit.NavEngine.FindMany(${map}, ${toLua(point)}, ${toLua(targets)}, function(costs, reason, job)
      local c, y = {}, {}
      for i = 1, ${targets.length} do c[i] = costs and costs[i] or false; y[i] = job.yards and job.yards[i] or false end
      __r = { costs = c, yards = y, reason = reason } end, ${toLua(opts || {})}, ${reverse ? 'true' : 'false'})
    __run()`);
  return h.json('__r');
}

const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b} (tol ${tol})`);
const ref = (w, a, b, opts = {}) => {
  const r = w.dijkstra([a], opts);
  return { c: r.dist.get(b), y: r.yards.get(b) };
};
function samples(pts, step = 0.5) {
  const out = [];
  for (let k = 1; k < pts.length; k++) {
    const p = pts[k - 1], q = pts[k];
    const len = Math.hypot(q.x - p.x, q.y - p.y);
    const n = Math.max(1, Math.ceil(len / step));
    for (let t = 0; t <= n; t++) out.push({ x: p.x + (q.x - p.x) * t / n, y: p.y + (q.y - p.y) * t / n, z: p.z + (q.z - p.z) * t / n });
  }
  return out;
}
function noTeleport(pts, maxSlope, msg) {
  for (let k = 1; k < pts.length; k++) {
    const p = pts[k - 1], q = pts[k];
    const hz = Math.hypot(q.x - p.x, q.y - p.y);
    assert.ok(Math.abs(q.z - p.z) <= maxSlope * hz + 0.01, `${msg}: vertical jump ${p.z} -> ${q.z} over ${hz.toFixed(2)} yd`);
  }
}
function pathLen(pts) { let s = 0; for (let k = 1; k < pts.length; k++) s += Math.hypot(pts[k].x - pts[k - 1].x, pts[k].y - pts[k - 1].y); return s; }

// ---------------------------------------------------------------------------
//  Tests
// ---------------------------------------------------------------------------
test('Available: loaded pack, LoadOnDemand pack, missing pack, missing C_EncodingUtil', () => {
  const w = wallsWorld();
  const h = engine({ 100: w.encode(100) });
  h.exec(`__ekPack = ${toLua(w.encode(0))}
    __loaded = {}
    C_AddOns = {
      GetAddOnInfo = function(name)
        if name == "iZeroth_Transit_Nav_EK" then return name, "EK", "", true, "DEMAND_LOADED" end
        return name, nil, nil, false, "MISSING"
      end,
      IsAddOnLoaded = function(name) return __loaded[name] or false end,
      LoadAddOn = function(name) if name == "iZeroth_Transit_Nav_EK" then __loaded[name] = true; TransitNavPacks[0] = __ekPack; return true end return false, "MISSING" end,
    }`);
  const av = () => h.json('{ Transit.NavEngine.Available(100), Transit.NavEngine.Available(0), Transit.NavEngine.Available(1), Transit.NavEngine.Available(2991) }');
  assert.deepEqual(av(), [true, true, false, false], 'registered, loadable LoD, missing, missing');
  assert.equal(h.json('TransitNavPacks[0] == nil'), true, 'Available does not load the pack');
  const r = find(h, 0, w.at(2, 22), w.at(28, 22));
  assert.ok(r.pts && r.pts.length >= 2, 'LoD pack loads on first Find and routes');
  assert.equal(h.json('__loaded["iZeroth_Transit_Nav_EK"]'), true);
  assert.deepEqual(av(), [true, true, false, false]);
  h.exec('C_EncodingUtil = nil');
  assert.deepEqual(av(), [false, false, false, false], 'no decoder, no engine');
  h.exec('Transit.NavEngine.Reset()');
  const f = find(h, 100, w.at(2, 2), w.at(3, 3));
  assert.equal(f.pts, null);
  assert.match(String(f.c), /C_EncodingUtil/);
});

test('walls: detours through the gap; sealed goal returns nil + reason', () => {
  const w = wallsWorld();
  const h = engine({ 100: w.encode(100) });
  const a = w.at(3, 3), b = w.at(28, 3);
  const r = find(h, 100, a, b);
  assert.ok(r.pts, 'path found: ' + r.c);
  const exp = ref(w, w.key(3, 3), w.key(28, 3));
  near(r.c, exp.c, 1 + exp.c * 0.01, 'cost = global optimum');
  assert.ok(r.pts.some(p => p.y >= 20 * 4 - 2), 'goes round through the gap');
  for (const s of samples(r.pts)) {
    if (s.x > 15 * 4 + 0.5 && s.x < 16 * 4 - 0.5) assert.ok(s.y >= 20 * 4 - 1, `crosses the wall at y=${s.y}`);
  }
  near(r.yards, pathLen(r.pts), 0.5, 'yards = polyline length on flat ground');
  assert.ok(r.yards >= exp.y * 0.9 && r.yards <= exp.y + 0.5, `yards ${r.yards} vs grid ${exp.y}`);
  assert.deepEqual(r.pts[0], { x: a.x, y: a.y, z: 0 });
  assert.deepEqual(r.pts[r.pts.length - 1], { x: b.x, y: b.y, z: 0 });

  const sealed = find(h, 100, w.at(3, 3), w.at(26, 10));
  assert.equal(sealed.pts, null);
  assert.equal(typeof sealed.c, 'string');
  assert.equal(sealed.calls, 1);
});

test('water: dry detour when cheaper, swims when forced, crosses straight with waterWalking', () => {
  const w = waterWorld();
  const h = engine({ 200: w.encode(200) });
  const inBand = (y) => y > 6 * 4 + 1 && y < 10 * 4 - 1;
  // near the ford: the dry way round is cheaper than 4 cells of swimming
  const dry = find(h, 200, w.at(18, 2), w.at(18, 13));
  const expDry = ref(w, w.key(18, 2), w.key(18, 13));
  near(dry.c, expDry.c, 1 + expDry.c * 0.01, 'dry cost');
  for (const s of samples(dry.pts)) if (inBand(s.y)) assert.ok(s.x >= 20 * 4 - 1 && s.x <= 22 * 4 + 1, `in the water at x=${s.x}`);
  // water walking: straight over the river
  const ww = find(h, 200, w.at(18, 2), w.at(18, 13), { waterWalking: true });
  const expWW = ref(w, w.key(18, 2), w.key(18, 13), { wm: 1 });
  near(ww.c, expWW.c, 1, 'water-walking cost');
  assert.equal(ww.pts.length, 2, 'one straight segment');
  near(ww.yards, 44, 0.01, 'water-walking yards');
  assert.ok(ww.yards < dry.yards, `${ww.yards} vs ${dry.yards}`);
  assert.ok(dry.pts.some(p => p.x > 20 * 4 && p.x < 22 * 4), 'dry route turns at the ford');
  // the island: only reachable by swimming
  const isl = find(h, 200, w.at(5, 2), w.at(5, 8));
  const expIsl = ref(w, w.key(5, 2), w.key(5, 8));
  assert.ok(isl.pts, 'island reached');
  near(isl.c, expIsl.c, 1 + expIsl.c * 0.01, 'swim cost');
  assert.ok(samples(isl.pts).some(s => w.surfAt(s.x, s.y) === 2), 'swims');
  // far from the ford: swimming beats the long walk round
  const far = find(h, 200, w.at(2, 2), w.at(2, 13));
  const expFar = ref(w, w.key(2, 2), w.key(2, 13));
  near(far.c, expFar.c, 1 + expFar.c * 0.01, 'far cost');
  assert.ok(far.yards < 60, 'swims straight across rather than walking to the ford');
});

test('multi-floor overpass: stays on its layer, ramps between floors, no vertical teleport', () => {
  const w = overpassWorld();
  const h = engine({ 300: w.encode(300) });
  // under the deck, no z given: layer 0 (ground) all the way
  const under = find(h, 300, w.at(11, 1), w.at(11, 22));
  assert.ok(under.pts.every(p => p.z === 0), 'ground road under the deck stays at z 0');
  assert.equal(under.pts.length, 2, 'straight under the bridge');
  near(under.yards, 84, 0.01, 'under yards');
  // west ground -> middle of the deck (z = 8): up the ramp
  const up = find(h, 300, w.at(1, 11, 0), w.at(14, 12, 8));
  assert.ok(up.pts, up.c);
  assert.equal(up.pts[up.pts.length - 1].z, 8);
  noTeleport(up.pts, 0.5, 'up');
  const expUp = ref(w, w.key(1, 11, 0), w.key(14, 12, 1));
  near(up.c, expUp.c, 1 + expUp.c * 0.01, 'up cost');
  // same spot but ground level: never climbs
  const low = find(h, 300, w.at(1, 11, 0), w.at(14, 12, 0));
  assert.ok(low.pts.every(p => p.z === 0), 'ground route stays on the ground');
  near(low.c, ref(w, w.key(1, 11, 0), w.key(14, 12, 0)).c, 1, 'ground cost');
  // deck -> the ground straight below: down a ramp and back
  const down = find(h, 300, w.at(8, 11, 8), w.at(8, 11, 0));
  assert.ok(down.pts, down.c);
  assert.equal(down.pts[0].z, 8);
  assert.equal(down.pts[down.pts.length - 1].z, 0);
  noTeleport(down.pts, 0.5, 'down');
  assert.ok(down.yards > 30, `goes round by a ramp (${down.yards} yd)`);
  near(down.c, ref(w, w.key(8, 11, 1), w.key(8, 11, 0)).c, 1, 'down cost');
});

test('multi-cluster HPA* + string pulling + yards; LRU stays under its ceiling; progressive points', () => {
  const w = openWorld();
  const h = engine({ 500: w.encode(500) });
  h.exec('Transit.NavEngine.Configure({ maxCachedRegions = 3 }); __prog = {}');
  const a = w.at(1, 1), b = w.at(38, 37);
  const r = find(h, 500, a, b, {});
  const straight = Math.hypot(b.x - a.x, b.y - a.y);
  assert.ok(r.pts.length <= 4, `smoothed to ${r.pts.length} points`);
  near(r.yards, straight, straight * 0.01, 'yards ~ straight line');
  const exp = ref(w, w.key(1, 1), w.key(38, 37));
  near(r.c, exp.c, 1 + exp.c * 0.01, 'cost');
  assert.ok(r.cells > 30, 'refined across clusters');
  const st = h.json('Transit.NavEngine.Stats()');
  assert.ok(st.cachedRegions <= 3 && st.peakCachedRegions <= 3, JSON.stringify(st));
  assert.ok(st.evictions > 0 && st.decodes > 3, JSON.stringify(st));

  // progressive refinement: onProgress hands out the first stretch before the callback
  h.exec(RUN);
  h.exec(`__prog, __done = {}, nil
    Transit.NavEngine.Find(500, ${toLua(a)}, ${toLua(w.at(38, 2))}, function(p) __done = #__prog end,
      { onProgress = function(pts) __prog[#__prog + 1] = #pts end })
    __run()`);
  const prog = h.json('{ n = #__prog, before = __done }');
  assert.ok(prog.n >= 1 && prog.before >= 1, JSON.stringify(prog));
});

test('FindMany forward and reverse: asymmetric costs, unreachable targets nil', () => {
  const w = asymWorld();
  const h = engine({ 400: w.encode(400) });
  const P = w.at(10, 7, 10);
  const T = [w.at(17, 7), w.at(20, 12), w.at(20, 3), w.at(8, 9, 10)];
  const keys = [w.key(17, 7), w.key(20, 12), w.key(20, 3), w.key(8, 9)];
  const fw = findMany(h, 400, P, T, {}, false);
  const rv = findMany(h, 400, P, T, {}, true);
  const rf = w.dijkstra([w.key(10, 7)]);
  const rr = w.dijkstra([w.key(10, 7)], { reverse: true });
  keys.forEach((k, i) => {
    if (rf.dist.has(k)) { near(fw.costs[i], rf.dist.get(k), 1 + rf.dist.get(k) * 0.01, `fwd cost ${i}`); near(fw.yards[i], rf.yards.get(k), 1 + rf.yards.get(k) * 0.01, `fwd yards ${i}`); }
    else assert.equal(fw.costs[i], false, `fwd ${i} unreachable`);
    if (rr.dist.has(k)) { near(rv.costs[i], rr.dist.get(k), 1 + rr.dist.get(k) * 0.01, `rev cost ${i}`); near(rv.yards[i], rr.yards.get(k), 1 + rr.yards.get(k) * 0.01, `rev yards ${i}`); }
    else assert.equal(rv.costs[i], false, `rev ${i} unreachable`);
  });
  assert.equal(fw.costs[2], false, 'sealed pit: nil forward');
  assert.equal(rv.costs[2], false, 'sealed pit: nil reverse');
  assert.equal(fw.yards[2], false);
  assert.ok(rv.costs[0] > fw.costs[0] + 20, `drop down is one-way: back up goes round by the ramp (${fw.costs[0]} vs ${rv.costs[0]})`);
  // Find agrees with FindMany on the same pair
  const one = find(h, 400, P, T[0]);
  near(one.c, fw.costs[0], 0.5, 'Find = FindMany');
  const back = find(h, 400, T[0], P);
  near(back.c, rv.costs[0], 0.5, 'reverse Find = reverse FindMany');
});

test('Cancel mid-search: callback never runs, queue drains', () => {
  const w = openWorld();
  const h = engine({ 500: w.encode(500) });
  h.exec(`__fakeMs = 0
    function debugprofilestop() __fakeMs = __fakeMs + 0.02; return __fakeMs end
    Transit.NavEngine.Configure({ sliceMs = 0.5 })
    __called = 0
    __job = Transit.NavEngine.Find(500, ${toLua(w.at(1, 1))}, ${toLua(w.at(38, 37))}, function() __called = __called + 1 end)
    __more = Transit.NavEngine.Step()
    __status1 = __job.status
    __cancelled = Transit.NavEngine.Cancel(__job)
    for i = 1, 1000 do if not Transit.NavEngine.Step() then break end end`);
  const r = h.json('{ more = __more, s1 = __status1, cancelled = __cancelled, called = __called, status = __job.status, queued = Transit.NavEngine.Stats().queued, again = Transit.NavEngine.Cancel(__job) }');
  assert.deepEqual(r, { more: true, s1: 'running', cancelled: true, called: 0, status: 'cancelled', queued: 0, again: false });
});

test('frame budget: searches yield across frames under a fake debugprofilestop', () => {
  const w = openWorld();
  const h = engine({ 500: w.encode(500) });
  h.exec(`__fakeMs = 0
    function debugprofilestop() __fakeMs = __fakeMs + 0.01; return __fakeMs end
    Transit.NavEngine.Configure({ sliceMs = 1 })`);
  const r = find(h, 500, w.at(1, 1), w.at(38, 37));
  assert.ok(r.pts, 'found');
  assert.ok(r.frames > 1, `ran over ${r.frames} frames`);
  assert.ok(r.maxSliceMs <= 1 + 0.1, `slice ${r.maxSliceMs} ms`);
  h.exec('Transit.NavEngine.Reset(); Transit.NavEngine.Configure({ sliceMs = 0.5 })');
  h.exec(`__fm = Transit.NavEngine.FindMany(500, ${toLua(w.at(20, 20))}, ${toLua([w.at(1, 1), w.at(38, 38), w.at(2, 37)])}, function() end, {}, false)
    __run()`);
  const m = h.json('{ frames = __fm.frames, max = __fm.maxSliceMs, status = __fm.status }');
  assert.equal(m.status, 'done');
  assert.ok(m.frames > 1 && m.max <= 0.6, JSON.stringify(m));
  // the budget is capped at 2 ms even when asked for more
  h.exec('Transit.NavEngine.Configure({ sliceMs = 6 })');
  const big = find(h, 500, w.at(38, 1), w.at(1, 38));
  assert.ok(big.maxSliceMs <= 2.1, `capped slice ${big.maxSliceMs}`);
});

test('Lua 5.1 syntax: NavEngine parses and uses no 5.2+ operators', () => {
  const fs = require('fs');
  const path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'Core', 'NavEngine.lua'), 'utf8');
  const code = src.split('\n').map(l => l.replace(/--.*$/, '').replace(/"(?:[^"\\]|\\.)*"/g, '""')).join('\n');
  assert.ok(!/\bgoto\b/.test(code), 'goto');
  assert.ok(!/::\w+::/.test(code), 'labels');
  assert.ok(!/\/\//.test(code), 'integer division');
  assert.ok(!/[&|]|<<|>>|~(?!=)/.test(code), 'bitwise operators');
  const { lauxlib, lua, to_luastring } = require('fengari');
  const L = lauxlib.luaL_newstate();
  assert.equal(lauxlib.luaL_loadstring(L, to_luastring(src)), lua.LUA_OK, 'loads');
});
