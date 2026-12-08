'use strict';
// Core/NavEngine.lua (WS.NavEngine, clean-room HPA*) on synthetic packs in fengari.
// The NavWorld helper below is a tiny reference packer for the binary layout documented at the
// top of Core/NavEngine.lua (fine regions, coarse portals / v2 edges, b64zlib) for flag-free
// schema 2 terrain, plus a global Dijkstra used as the ground truth for costs and yards.

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');
const { newState, installEncoding } = require('./lua-harness');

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
  // wm: swim cost per yard; m: outdoor pace (ground and climbing at 1 / m, swimming unscaled)
  stepCost(a, b, d, wm, m = 1) {
    const h = d % 2 ? this.cs * SQRT2 : this.cs;
    const dz = b.z - a.z;
    const len = Math.sqrt(h * h + dz * dz);
    let c = b.surf === 2 ? len * wm : len / m;
    if (dz > 0) c += dz * this.climbCost / m;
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
  dijkstra(seeds, { reverse = false, wm = this.waterCost, m = 1, clusterOf = null } = {}) {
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
        const { c, len } = this.stepCost(e.a, e.b, e.d, wm, m);
        const ng = g + c;
        if (!dist.has(e.to) || ng < dist.get(e.to)) { dist.set(e.to, ng); yards.set(e.to, yards.get(k) + len); push(ng, e.to); }
      }
    }
    return { dist, yards };
  }
  key(gi, gj, l = 0) { return (gj * this.W + gi) * 16 + l; }

  // schema 2, span flags 0, v2 coarse edges (FOOT / MOUNTED at refMountSpeed / WATERWALK columns).
  // The pack's waterCost is this.waterCost * 0.67 so the engine's swim multiplier (waterCost / 0.67
  // with no swimSpeed) equals this world's wm = waterCost.
  encode(map, { encoding = 'b64zlib', extra = {} } = {}) {
    const { W, H, N } = this;
    const R = 2;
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
        const dry = this.stepCost(e.a, e.b, e.d, this.waterCost), mt = this.stepCost(e.a, e.b, e.d, this.waterCost, R);
        const ww = this.stepCost(e.a, e.b, e.d, 1);
        edges.push([portalIdx.get(p.k), portalIdx.get(e.to), dry.c, mt.c, ww.c, dry.len, mt.len, ww.len, 0, 1]);
      }
      // intra
      const home = clusterOf(p.gi, p.gj);
      const dry = this.dijkstra([p.k], { wm: this.waterCost, clusterOf: home });
      const mt = this.dijkstra([p.k], { wm: this.waterCost, m: R, clusterOf: home });
      const ww = this.dijkstra([p.k], { wm: 1, clusterOf: home });
      for (const q of portals) {
        if (q === p || clusterOf(q.gi, q.gj) !== home || !dry.dist.has(q.k)) continue;
        edges.push([portalIdx.get(p.k), portalIdx.get(q.k), dry.dist.get(q.k), mt.dist.get(q.k), ww.dist.get(q.k),
          dry.yards.get(q.k), mt.yards.get(q.k), ww.yards.get(q.k), 0, 0]);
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
    const eb = Buffer.alloc(4 + edges.length * 28);
    eb.writeUInt8(2, 0); eb.writeUIntLE(edges.length, 1, 3);
    const q = (v) => Math.round(v * 4);
    edges.forEach((e, k) => {
      const o = 4 + k * 28;
      eb.writeUIntLE(e[0], o, 3); eb.writeUIntLE(e[1], o + 3, 3);
      for (let t = 0; t < 7; t++) eb.writeUIntLE(q(e[2 + t]), o + 6 + t * 3, 3);
      eb.writeUInt8(e[9], o + 27);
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
    return Object.assign({ schema: 2, build: 'synthetic', map, encoding, clusterSize: N * this.cs, cellSize: this.cs,
      originX: this.ox, originY: this.oy, waterCost: this.waterCost * 0.67, climbCost: this.climbCost, refMountSpeed: R,
      coarse, regions }, extra);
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
  const h = installEncoding(newState());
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

test('multi-cluster HPA* + string pulling + yards; LRU stays under its ceiling', () => {
  const w = openWorld();
  const h = engine({ 500: w.encode(500) });
  h.exec('Transit.NavEngine.Configure({ maxCachedRegions = 3 })');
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

// ===========================================================================
//  Schema 2: span flags, travel-time profiles, off-mesh links, per-cluster N
// ===========================================================================
// World2 is a multi-resolution reference packer for the schema-2 layout documented at the top of
// Core/NavEngine.lua: each cluster has its own N, terrain is a function of world (x, y) sampled at
// cell centres, border links follow the CrossCell rule, coarse edges are version 2 (reference
// FOOT / MOUNTED / WATERWALK columns, flags, variant edges), and off-mesh links ride in `offmesh`.
const F2 = { ROAD: 1, INDOORS: 2, HOSTILE_A: 4, HOSTILE_H: 8, OFFMESH: 16, DROP_LAND: 32 };
const EF2 = { INTER: 1, HA: 2, HH: 4, IN: 8, ROAD: 16, ELEV: 32, DROP: 64 };

function crossAxis(c, n, nb) {
  if (c < 0) return nb - 1;
  if (c >= n) return 0;
  if (n === nb) return c;
  return Math.min(nb - 1, Math.max(0, Math.floor((c + 0.5) * nb / n)));
}

// travel-time profile, mirrors profileOf() in Core/NavEngine.lua for schema 2
function prof2(w, opts = {}) {
  const m = opts.mountSpeed > 0 ? opts.mountSpeed : 1, f = opts.footSpeed > 0 ? opts.footSpeed : 1;
  const ww = !!opts.waterWalking, roads = opts.preferRoads !== false, drops = opts.allowDrops !== false;
  const hostBit = opts.ghost ? 0 : opts.profile === 'Alliance' ? F2.HOSTILE_A : opts.profile === 'Horde' ? F2.HOSTILE_H : 0;
  const hp = opts.hostilePenalty > 0 ? opts.hostilePenalty : 6;
  const dp = m > f ? (opts.dismountPenalty ?? 10.5) : 0;
  const swimMul = opts.swimSpeed > 0 ? w.waterCost / opts.swimSpeed : w.waterCost / 0.67;
  const indoor = (s) => s.surf !== 2 && (s.fl & F2.INDOORS) !== 0;
  const mul = (s) => {
    let b;
    if (s.surf === 2) b = ww ? 1 / m : swimMul;
    else { b = indoor(s) ? 1 / f : 1 / m; if (roads && !indoor(s) && (s.fl & F2.ROAD)) b *= 0.9; }
    if (hostBit && (s.fl & hostBit)) b *= hp;
    return b;
  };
  const cmul = (s) => w.climbCost * (indoor(s) ? 1 / f : 1 / m);
  return { drops, dp, indoor, mul, cmul };
}
function isDrop(w, B, dz) { return dz < -w.maxStepDown || ((B.fl & F2.DROP_LAND) !== 0 && dz < -1.1); }
function step2(w, pf, A, B, hz) {
  if (!B || B.surf === 0) return null;
  const dz = B.z - A.z;
  const drop = isDrop(w, B, dz);
  if (!pf.drops && drop) return null;
  const len = Math.sqrt(hz * hz + dz * dz);
  let c = len * pf.mul(B);
  if (dz > 0) c += dz * pf.cmul(B);
  if (pf.dp > 0 && pf.indoor(B) && !pf.indoor(A)) c += pf.dp;
  return { c, len, drop };
}

class World2 {
  constructor({ CX, CY, size = 32, N = 8, terrain = () => [{ z: 0 }], ox = 0, oy = 0, maxStep = 2,
                waterCost = 1, climbCost = 1, maxStepDown = 6, refMountSpeed = 2 }) {
    Object.assign(this, { CX, CY, size, ox, oy, maxStep, waterCost, climbCost, maxStepDown, refMountSpeed });
    const Nf = typeof N === 'function' ? N : () => N;
    this.cl = [];
    for (let cy = 0; cy < CY; cy++) for (let cx = 0; cx < CX; cx++) {
      const n = Nf(cx, cy), cs = size / n, cols = [];
      for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
        const x = ox + (cx * n + i + 0.5) * cs, y = oy + (cy * n + j + 0.5) * cs;
        cols.push(terrain(x, y).map(s => ({ z: Math.round(s.z * 4) / 4, surf: s.surf ?? 1, fl: s.fl ?? 0, links: new Array(8).fill(-1) })));
      }
      this.cl[cy * CX + cx] = { cx, cy, n, cs, cols };
    }
    this.links = [];
    this.arcs = [];
  }
  enc(c, i, j, l) { return ((c * 65536) + (j * this.cl[c].n + i)) * 16 + l; }
  dec(k) { const l = k % 16, r = (k - l) / 16, c = Math.floor(r / 65536), cell = r % 65536, n = this.cl[c].n; return { c, i: cell % n, j: Math.floor(cell / n), l }; }
  span(k) { const { c, i, j, l } = this.dec(k); const C = this.cl[c]; return C.cols[j * C.n + i][l]; }
  cidx(cx, cy) { return (cx < 0 || cy < 0 || cx >= this.CX || cy >= this.CY) ? -1 : cy * this.CX + cx; }
  neighbor(c, i, j, d) {
    const C = this.cl[c], n = C.n;
    const ui = i + DX[d], uj = j + DY[d];
    if (ui >= 0 && uj >= 0 && ui < n && uj < n) return { c, i: ui, j: uj };
    const c2 = this.cidx(C.cx + (ui < 0 ? -1 : ui >= n ? 1 : 0), C.cy + (uj < 0 ? -1 : uj >= n ? 1 : 0));
    if (c2 < 0) return null;
    const n2 = this.cl[c2].n;
    return { c: c2, i: crossAxis(ui, n, n2), j: crossAxis(uj, n, n2) };
  }
  hz(c, i, j, nb, d) {
    const A = this.cl[c], B = this.cl[nb.c];
    if (A.n === B.n) return d % 2 ? A.cs * SQRT2 : A.cs;
    const dx = ((B.cx * B.n + nb.i) + 0.5) * B.cs - ((A.cx * A.n + i) + 0.5) * A.cs;
    const dy = ((B.cy * B.n + nb.j) + 0.5) * B.cs - ((A.cy * A.n + j) + 0.5) * A.cs;
    return Math.sqrt(dx * dx + dy * dy);
  }
  cand(sp, nb) {
    if (!nb) return -1;
    const C = this.cl[nb.c];
    let best = -1, bd = Infinity;
    C.cols[nb.j * C.n + nb.i].forEach((t, l) => { const d = Math.abs(t.z - sp.z); if (t.surf !== 0 && d <= this.maxStep && d < bd) { bd = d; best = l; } });
    return best;
  }
  autoLink() {
    this.cl.forEach((C, c) => {
      for (let j = 0; j < C.n; j++) for (let i = 0; i < C.n; i++) for (const sp of C.cols[j * C.n + i]) {
        sp.links.fill(-1);
        if (sp.surf === 0) continue;
        for (let d = 0; d < 8; d++) {
          const t = this.cand(sp, this.neighbor(c, i, j, d));
          if (t < 0) continue;
          if (d % 2 === 1 && (this.cand(sp, this.neighbor(c, i, j, (d + 7) % 8)) < 0 || this.cand(sp, this.neighbor(c, i, j, (d + 1) % 8)) < 0)) continue;
          sp.links[d] = t;
        }
      }
    });
    return this;
  }
  // world point -> { c, i, j } of the cell containing it
  cellAt(x, y) {
    const cx = Math.floor((x - this.ox) / this.size), cy = Math.floor((y - this.oy) / this.size);
    const c = this.cidx(cx, cy), C = this.cl[c];
    return { c, i: Math.floor((x - this.ox - cx * this.size) / C.cs), j: Math.floor((y - this.oy - cy * this.size) / C.cs) };
  }
  keyAt(x, y, l = 0) { const p = this.cellAt(x, y); return this.enc(p.c, p.i, p.j, l); }
  centre(k) { const { c, i, j } = this.dec(k); const C = this.cl[c]; return { x: this.ox + (C.cx * C.n + i + 0.5) * C.cs, y: this.oy + (C.cy * C.n + j + 0.5) * C.cs }; }
  // uniform-grid helpers (cs = 4, N = 8 worlds)
  g(gi, gj) { const C0 = this.cl[0]; return { x: this.ox + (gi + 0.5) * C0.cs, y: this.oy + (gj + 0.5) * C0.cs }; }
  at(gi, gj, z) { const p = this.g(gi, gj); if (z !== undefined) p.z = z; return p; }
  key(gi, gj, l = 0) { const p = this.g(gi, gj); return this.keyAt(p.x, p.y, l); }
  linkStep(k, d, tl) { const { c, i, j, l } = this.dec(k); const C = this.cl[c]; C.cols[j * C.n + i][l].links[d] = tl; return this; }
  offmesh(ka, kb, { cost, yards, bidir = true, kind = 1, label }) {
    const pa = Object.assign(this.centre(ka), { z: this.span(ka).z }), pb = Object.assign(this.centre(kb), { z: this.span(kb).z });
    this.links.push({ ka, kb, pa, pb, cost, yards, bidir, kind, label });
    this.arcs.push({ from: ka, to: kb, cost, yards, kind });
    if (bidir) this.arcs.push({ from: kb, to: ka, cost, yards, kind });
    return this;
  }
  edgesOut(k, pf) {
    const { c, i, j, l } = this.dec(k);
    const C = this.cl[c], A = C.cols[j * C.n + i][l];
    const out = [];
    if (!A || A.surf === 0) return out;
    for (let d = 0; d < 8; d++) {
      const tl = A.links[d];
      if (tl < 0) continue;
      const nb = this.neighbor(c, i, j, d);
      if (!nb) continue;
      const C2 = this.cl[nb.c], B = C2.cols[nb.j * C2.n + nb.i][tl];
      const st = step2(this, pf, A, B, this.hz(c, i, j, nb, d));
      if (!st) continue;
      out.push({ to: this.enc(nb.c, nb.i, nb.j, tl), c: st.c, len: st.len, B, drop: st.drop, cl2: nb.c, link: true });
    }
    for (const a of this.arcs) {
      if (a.from !== k || (a.kind === 2 && !pf.drops)) continue;
      out.push({ to: a.to, c: a.cost, len: a.yards, cl2: this.dec(a.to).c, drop: a.kind === 2, elev: a.kind === 1 });
    }
    return out;
  }
  nodes() { const out = []; this.cl.forEach((C, c) => { for (let j = 0; j < C.n; j++) for (let i = 0; i < C.n; i++) C.cols[j * C.n + i].forEach((sp, l) => { if (sp.surf) out.push(this.enc(c, i, j, l)); }); }); return out; }
  // Dijkstra over spans with a profile; reverse follows edges backwards; cluster restricts; avoid(e) skips edges
  dijkstra(seeds, opts = {}, { reverse = false, cluster = -1, avoid = null } = {}) {
    const pf = prof2(this, opts);
    let adj = (k) => this.edgesOut(k, pf);
    if (reverse) {
      const inE = new Map();
      for (const k of this.nodes()) for (const e of this.edgesOut(k, pf)) {
        if (!inE.has(e.to)) inE.set(e.to, []);
        inE.get(e.to).push(Object.assign({}, e, { to: k, cl2: this.dec(k).c }));
      }
      adj = (k) => inE.get(k) || [];
    }
    const dist = new Map(), yards = new Map(), par = new Map();
    const heap = [];
    const push = (c, k) => { heap.push([c, k]); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
    const pop = () => { const top = heap[0]; const last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
    const done = new Set();
    for (const k of seeds) { dist.set(k, 0); yards.set(k, 0); push(0, k); }
    while (heap.length) {
      const [g, k] = pop();
      if (done.has(k)) continue;
      done.add(k);
      for (const e of adj(k)) {
        if (cluster >= 0 && e.cl2 !== cluster) continue;
        if (avoid && avoid(e)) continue;
        const ng = g + e.c;
        if (!dist.has(e.to) || ng < dist.get(e.to)) { dist.set(e.to, ng); yards.set(e.to, yards.get(k) + e.len); par.set(e.to, { from: k, e }); push(ng, e.to); }
      }
    }
    return { dist, yards, par };
  }
  pathFlags(R, p, q) {
    let fl = 0, road = 0, tot = 0, host = 0;
    for (let k = q; k !== p;) {
      const { from, e } = R.par.get(k);
      if (e.B) {
        if (e.B.fl & F2.HOSTILE_A) fl |= EF2.HA;
        if (e.B.fl & F2.HOSTILE_H) fl |= EF2.HH;
        if (e.B.fl & (F2.HOSTILE_A | F2.HOSTILE_H)) host += e.c;
        if (e.B.surf !== 2 && (e.B.fl & F2.INDOORS)) fl |= EF2.IN;
        if (e.B.surf !== 2 && !(e.B.fl & F2.INDOORS) && (e.B.fl & F2.ROAD)) road += e.len;
      }
      if (e.elev) fl |= EF2.ELEV;
      if (e.drop) fl |= EF2.DROP;
      tot += e.len;
      k = from;
    }
    if (tot > 0 && road * 2 >= tot) fl |= EF2.ROAD;
    return { fl, host };
  }
  encode2(map, { hint = true, defaultN = 8, encoding = 'b64zlib', edgesVersion = 2 } = {}) {
    const enc = (buf) => encoding === 'raw' ? buf : zlib.deflateSync(buf).toString('base64');
    const REF = [{}, { mountSpeed: this.refMountSpeed }, { waterWalking: true }];
    const pfs = REF.map(o => prof2(this, o));
    const cl = (k) => this.dec(k).c;
    const portalIdx = new Map(), portals = [];
    const addP = (k) => { if (!portalIdx.has(k)) { portalIdx.set(k, portals.length); portals.push(k); } };
    for (const k of this.nodes()) for (const e of this.edgesOut(k, pfs[0])) if (e.link && e.cl2 !== cl(k)) { addP(k); addP(e.to); }
    for (const a of this.arcs) { addP(a.from); addP(a.to); }
    const edges = [];
    for (const p of portals) {
      // inter: one link step across a border
      const outs = pfs.map(pf => this.edgesOut(p, pf).filter(e => e.link && e.cl2 !== cl(p)));
      outs[0].forEach((e, x) => {
        let fl = EF2.INTER;
        if (e.B.fl & F2.HOSTILE_A) fl |= EF2.HA;
        if (e.B.fl & F2.HOSTILE_H) fl |= EF2.HH;
        if (e.B.surf !== 2 && (e.B.fl & F2.INDOORS)) fl |= EF2.IN;
        if (e.B.surf !== 2 && !(e.B.fl & F2.INDOORS) && (e.B.fl & F2.ROAD)) fl |= EF2.ROAD;
        if (e.drop) fl |= EF2.DROP;
        edges.push([portalIdx.get(p), portalIdx.get(e.to), outs[0][x].c, outs[1][x].c, outs[2][x].c, e.len, e.len, e.len,
          (e.B.fl & (F2.HOSTILE_A | F2.HOSTILE_H)) ? outs[0][x].c : 0, fl]);
      });
      // intra: cheapest in-cluster paths per reference profile, plus hostile / drop avoiding variants
      const home = cl(p);
      const variants = [[0, null], [EF2.HA, (e) => e.B && (e.B.fl & F2.HOSTILE_A)], [EF2.HH, (e) => e.B && (e.B.fl & F2.HOSTILE_H)], [EF2.DROP, (e) => e.drop]];
      let baseFl = null;
      for (const [bit, avoid] of variants) {
        const R = REF.map(o => this.dijkstra([p], o, { cluster: home, avoid }));
        const flOf = new Map();
        for (const q of portals) {
          if (q === p || cl(q) !== home || !R[0].dist.has(q)) continue;
          const fl = R.reduce((acc, r) => acc | this.pathFlags(r, p, q).fl, 0);
          const host = this.pathFlags(R[0], p, q).host;
          flOf.set(q, fl);
          if (bit && !((baseFl.get(q) || 0) & bit)) continue;
          if (bit && (fl & bit)) continue;
          edges.push([portalIdx.get(p), portalIdx.get(q), R[0].dist.get(q), R[1].dist.get(q), R[2].dist.get(q),
            R[0].yards.get(q), R[1].yards.get(q), R[2].yards.get(q), host, fl]);
        }
        if (!bit) baseFl = flOf;
      }
    }
    const q4 = (v) => Math.round(v * 4);
    const pb = Buffer.alloc(4 + portals.length * 9);
    pb.writeUInt8(1, 0); pb.writeUIntLE(portals.length, 1, 3);
    portals.forEach((k, x) => {
      const { c, i, j, l } = this.dec(k), C = this.cl[c], o = 4 + x * 9;
      pb.writeInt16LE(C.cx, o); pb.writeInt16LE(C.cy, o + 2); pb.writeUInt16LE(i, o + 4); pb.writeUInt16LE(j, o + 6); pb.writeUInt8(l, o + 8);
    });
    let eb;
    if (edgesVersion === 2) {
      eb = Buffer.alloc(4 + edges.length * 28);
      eb.writeUInt8(2, 0); eb.writeUIntLE(edges.length, 1, 3);
      edges.forEach((e, x) => {
        const o = 4 + x * 28;
        eb.writeUIntLE(e[0], o, 3); eb.writeUIntLE(e[1], o + 3, 3);
        for (let t = 0; t < 7; t++) eb.writeUIntLE(q4(e[2 + t]), o + 6 + t * 3, 3);
        eb.writeUInt8(e[9], o + 27);
      });
    } else {
      eb = Buffer.alloc(4 + edges.length * 19);
      eb.writeUInt8(1, 0); eb.writeUIntLE(edges.length, 1, 3);
      edges.forEach((e, x) => {
        const o = 4 + x * 19;
        eb.writeUIntLE(e[0], o, 3); eb.writeUIntLE(e[1], o + 3, 3);
        eb.writeUIntLE(q4(e[2]), o + 6, 3); eb.writeUIntLE(q4(e[4]), o + 9, 3);
        eb.writeUIntLE(q4(e[5]), o + 12, 3); eb.writeUIntLE(q4(e[7]), o + 15, 3);
        eb.writeUInt8(e[9] & 1, o + 18);
      });
    }
    const omEnds = new Set();
    for (const a of this.arcs) { omEnds.add(a.from); omEnds.add(a.to); }
    const regions = {}, clusterN = {};
    this.cl.forEach((C, c) => {
      const N = C.n;
      clusterN[C.cx + ':' + C.cy] = N;
      const spans = [], colTab = Buffer.alloc(N * N * 4);
      let maxL = 0;
      for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
        const list = C.cols[j * N + i];
        colTab.writeUIntLE(spans.length, (j * N + i) * 4, 3);
        colTab.writeUInt8(list.length, (j * N + i) * 4 + 3);
        maxL = Math.max(maxL, list.length);
        list.forEach((sp, l) => spans.push({ sp, om: omEnds.has(this.enc(c, i, j, l)) }));
      }
      if (!spans.length) return;
      const hdr = Buffer.alloc(8);
      hdr.writeUInt8(1, 0); hdr.writeUInt16LE(N, 1); hdr.writeUInt8(maxL, 3); hdr.writeUIntLE(spans.length, 4, 3);
      const sb = Buffer.alloc(spans.length * 8);
      spans.forEach(({ sp, om }, k) => {
        const o = k * 8;
        sb.writeInt16LE(Math.round(sp.z * 4), o); sb.writeUInt8(sp.surf, o + 2); sb.writeUInt8(sp.fl | (om ? F2.OFFMESH : 0), o + 3);
        for (let d = 0; d < 8; d++) {
          const nib = sp.links[d] + 1, bo = o + 4 + (d >> 1);
          sb[bo] = d % 2 ? (sb[bo] | (nib << 4)) : (sb[bo] | nib);
        }
      });
      regions[C.cx + ':' + C.cy] = enc(Buffer.concat([hdr, colTab, sb]));
    });
    const offmesh = this.links.map(L => {
      const a = this.dec(L.ka), b = this.dec(L.kb), A = this.cl[a.c], B = this.cl[b.c];
      return [A.cx, A.cy, a.i, a.j, a.l, L.pa.x, L.pa.y, L.pa.z, B.cx, B.cy, b.i, b.j, b.l, L.pb.x, L.pb.y, L.pb.z,
        L.cost, L.yards, L.bidir, L.kind, L.label];
    });
    const pack = { schema: 2, build: 'synthetic', map, encoding, clusterSize: this.size, cellSize: this.size / defaultN,
      originX: this.ox, originY: this.oy, waterCost: this.waterCost, climbCost: this.climbCost, maxStepDown: this.maxStepDown,
      refMountSpeed: this.refMountSpeed, coarse: { portals: enc(pb), edges: enc(eb) }, regions };
    if (hint) pack.clusterN = clusterN;
    if (offmesh.length) pack.offmesh = offmesh;
    return pack;
  }
}

const ref2 = (w, a, b, opts = {}, reverse = false) => {
  const r = w.dijkstra([a], opts, { reverse });
  return { c: r.dist.get(b), y: r.yards.get(b) };
};
const inRect = (s, x0, x1, y0, y1) => s.x > x0 && s.x < x1 && s.y > y0 && s.y < y1;

// --- worlds (cs = 4 yd, N = 8 unless stated; gi / gj are 4-yd cell indices) ---
function roadWorld() {
  return new World2({ CX: 8, CY: 2, terrain: (x, y) => {
    const gi = Math.floor(x / 4), gj = Math.floor(y / 4);
    if ((gi <= 2 || gi >= 61) && gj >= 6 && gj <= 10) return [{ z: 0 }];       // start / goal pads
    if (gj === 6 && gi >= 3 && gi <= 60) return [{ z: 0 }];                     // grass lane (shorter)
    if (gj === 10 && gi >= 3 && gi <= 60) return [{ z: 0, fl: F2.ROAD }];       // road lane (longer)
    return [];
  } }).autoLink();
}
function indoorWorld() {
  return new World2({ CX: 4, CY: 2, terrain: (x, y) => {
    const gi = Math.floor(x / 4), gj = Math.floor(y / 4);
    if (gi >= 13 && gi <= 18 && gj >= 6 && gj <= 9) return [{ z: 0, fl: F2.INDOORS }];   // building through the wall
    if ((gi === 15 || gi === 16) && gj <= 13) return [];                                    // wall, outdoor gap at gj 14..15
    return [{ z: 0 }];
  } }).autoLink();
}
function hostileWorld() {
  return new World2({ CX: 5, CY: 3, terrain: (x, y) => {
    const gi = Math.floor(x / 4), gj = Math.floor(y / 4);
    return [{ z: 0, fl: (gi >= 14 && gi <= 25 && gj >= 6 && gj <= 17) ? F2.HOSTILE_A : 0 }];
  } }).autoLink();
}
function liftWorld(same) {
  const w = new World2({ CX: 4, CY: 2, terrain: (x) => (Math.floor(x / 4) >= 16 ? [{ z: 0 }, { z: 80 }] : [{ z: 0 }]) }).autoLink();
  if (same) w.offmesh(w.key(20, 8, 0), w.key(20, 8, 1), { cost: 30, yards: 80, bidir: true, kind: 1, label: 'Lift' });
  else w.offmesh(w.key(15, 8, 0), w.key(16, 8, 1), { cost: 30, yards: 80, bidir: true, kind: 1, label: 'Lift' });
  return w;
}
function dropWorld(kind) {
  const w = new World2({ CX: 4, CY: 2, terrain: (x, y) => {
    const gi = Math.floor(x / 4), gj = Math.floor(y / 4);
    if (gi >= 8 && gi <= 23 && gj >= 4 && gj <= 11) return [{ z: 12 }];                    // plateau
    if (gi >= 3 && gi <= 7 && (gj === 7 || gj === 8)) return [{ z: 2 * (gi - 2) }];        // west ramp
    if (kind === 'link' && gi === 24 && gj === 7) return [{ z: 0, fl: F2.DROP_LAND }];
    return [{ z: 0 }];
  } }).autoLink();
  if (kind === 'link') w.linkStep(w.key(23, 7), 0, 0);                                      // one-way drop east, across a border
  else w.offmesh(w.key(23, 7), w.key(25, 7), { cost: 6, yards: 13, bidir: false, kind: 2, label: 'Ledge' });
  return w;
}
function mixedWorld() {
  // clusters alternate N = 16 (2 yd cells) and N = 8 (4 yd cells); a wall at x 40..44, y < 40
  return new World2({ CX: 3, CY: 2, N: (cx, cy) => ((cx + cy) % 2 === 0 ? 16 : 8),
    terrain: (x, y) => (x >= 40 && x < 44 && y < 40 ? [] : [{ z: 0 }]) }).autoLink();
}

test('schema 2 road preference: takes the road lane, switches to the shorter grass lane without preferRoads', () => {
  const w = roadWorld();
  const h = engine({ 600: w.encode2(600) });
  const a = w.at(1, 7), b = w.at(62, 7);
  const onLane = (pts, gj) => samples(pts).filter(s => s.x > 4 * 4 && s.x < 60 * 4).every(s => Math.abs(s.y - (gj + 0.5) * 4) < 2.1);
  const road = find(h, 600, a, b, {});
  const expR = ref2(w, w.key(1, 7), w.key(62, 7), {});
  assert.ok(road.pts, String(road.c));
  near(road.c, expR.c, 1 + expR.c * 0.01, 'road cost = global optimum');
  assert.ok(onLane(road.pts, 10), 'rides the road lane');
  assert.ok(road.yards >= expR.y * 0.98 && road.yards <= expR.y + 0.5, `road yards ${road.yards} vs grid ${expR.y}`);
  assert.ok(road.c < road.yards * 0.98, `road discount lowers cost below yards (${road.c} vs ${road.yards})`);
  const grass = find(h, 600, a, b, { preferRoads: false });
  const expG = ref2(w, w.key(1, 7), w.key(62, 7), { preferRoads: false });
  near(grass.c, expG.c, 1 + expG.c * 0.01, 'grass cost = global optimum');
  assert.ok(onLane(grass.pts, 6), 'takes the shorter grass lane');
  assert.ok(grass.yards < road.yards - 10, `${grass.yards} vs ${road.yards}`);
  const fm = findMany(h, 600, a, [b], {}, false);
  near(fm.costs[0], expR.c, 1 + expR.c * 0.01, 'FindMany road cost');
  const fm2 = findMany(h, 600, a, [b], { preferRoads: false }, true);
  near(fm2.costs[0], ref2(w, w.key(1, 7), w.key(62, 7), { preferRoads: false }, true).c, 1 + expG.c * 0.01, 'FindMany reverse grass cost');
});

test('schema 2 mounted vs indoors: on foot cuts through the building, mounted rides round outdoors', () => {
  const w = indoorWorld();
  const h = engine({ 610: w.encode2(610) });
  const a = w.at(4, 7), b = w.at(27, 7);
  const throughHouse = (pts) => samples(pts).some(s => inRect(s, 15 * 4, 17 * 4, 6 * 4, 10 * 4));
  const foot = find(h, 610, a, b, { mountSpeed: 1 });
  const expF = ref2(w, w.key(4, 7), w.key(27, 7), {});
  near(foot.c, expF.c, 1 + expF.c * 0.01, 'foot cost');
  assert.ok(throughHouse(foot.pts), 'foot path goes through the building');
  near(foot.yards, 92, 1, 'straight through: 23 cells');
  const ride = find(h, 610, a, b, { mountSpeed: 2 });
  const expM = ref2(w, w.key(4, 7), w.key(27, 7), { mountSpeed: 2 });
  near(ride.c, expM.c, 1 + expM.c * 0.01, 'mounted cost');
  assert.ok(!throughHouse(ride.pts), 'mounted path avoids the building');
  assert.ok(ride.pts.some(p => p.y >= 14 * 4), 'rides round through the outdoor gap');
  assert.ok(ride.yards > foot.yards + 15, `mounted walks farther (${ride.yards}) but faster`);
  assert.ok(ride.c < foot.c * 0.7, `travel-time cost: ${ride.c} vs ${foot.c}`);
  // without the remount penalty and with a slow mount the building wins again
  const slow = find(h, 610, a, b, { mountSpeed: 1.1, dismountPenalty: 0 });
  assert.ok(throughHouse(slow.pts), 'slow mount, no dismount penalty: through the building');
});

test('schema 2 faction-safe routing: Alliance skirts a hostile town, Horde and an Alliance ghost walk through', () => {
  const w = hostileWorld();
  const h = engine({ 620: w.encode2(620) });
  const a = w.at(4, 12), b = w.at(35, 12);
  const inTown = (pts) => samples(pts).some(s => inRect(s, 14 * 4 + 0.5, 26 * 4 - 0.5, 6 * 4 + 0.5, 18 * 4 - 0.5));
  const ally = find(h, 620, a, b, { profile: 'Alliance' });
  const expA = ref2(w, w.key(4, 12), w.key(35, 12), { profile: 'Alliance' });
  assert.ok(ally.pts, String(ally.c));
  near(ally.c, expA.c, 1 + expA.c * 0.02, 'Alliance cost');
  assert.ok(!inTown(ally.pts), 'Alliance never enters the hostile town');
  const horde = find(h, 620, a, b, { profile: 'Horde' });
  assert.equal(horde.pts.length, 2, 'Horde walks straight through');
  near(horde.c, 124, 0.5, 'Horde cost = straight yards');
  const ghost = find(h, 620, a, b, { profile: 'Alliance', ghost: true });
  assert.equal(ghost.pts.length, 2, 'ghost corpse run ignores hostility');
  near(ghost.yards, 124, 0.01, 'ghost yards');
  assert.ok(ally.yards > ghost.yards + 8, `skirts round: ${ally.yards} vs ${ghost.yards}`);
  // starting inside the town still routes out
  const out = find(h, 620, w.at(20, 12), b, { profile: 'Alliance' });
  const expO = ref2(w, w.key(20, 12), w.key(35, 12), { profile: 'Alliance' });
  assert.ok(out.pts, String(out.c));
  assert.ok(out.c >= expO.c - 0.5 && out.c <= expO.c * 1.05 + 1, `routes out: ${out.c} vs ${expO.c}`);
  // FindMany: hostile penalty applies forward and reverse
  const fm = findMany(h, 620, a, [b, w.at(20, 12)], { profile: 'Alliance' }, false);
  near(fm.costs[0], expA.c, 1 + expA.c * 0.02, 'FindMany Alliance');
  const fh = findMany(h, 620, a, [b], { profile: 'Horde' }, true);
  near(fh.costs[0], 124, 0.5, 'FindMany reverse Horde');
  // the profile-aware search keeps the <= 2 ms slicing
  h.exec(`__fakeMs = 0
    function debugprofilestop() __fakeMs = __fakeMs + 0.01; return __fakeMs end
    Transit.NavEngine.Configure({ sliceMs = 0.1 })`);
  const sliced = find(h, 620, a, b, { profile: 'Alliance', mountSpeed: 1.6 });
  assert.ok(sliced.pts && sliced.frames > 1 && sliced.maxSliceMs <= 0.2, `frames ${sliced.frames}, slice ${sliced.maxSliceMs}`);
});

for (const same of [false, true]) {
  test(`schema 2 off-mesh elevator (${same ? 'inside one cluster' : 'across clusters'}): up and down, Find and FindMany`, () => {
    const w = liftWorld(same);
    const h = engine({ 630: w.encode2(630) });
    const lo = w.at(2, 2, 0), hi = w.at(29, 13, 80);
    const bot = same ? w.at(20, 8) : w.at(15, 8), top = same ? w.at(20, 8) : w.at(16, 8);
    const kLo = w.key(2, 2, 0), kHi = w.key(29, 13, 1);
    for (const [from, to, kf, kt, dir] of [[lo, hi, kLo, kHi, 'up'], [hi, lo, kHi, kLo, 'down']]) {
      const r = find(h, 630, from, to, {});
      assert.ok(r.pts, `${dir}: ${r.c}`);
      const exp = ref2(w, kf, kt, {});
      near(r.c, exp.c, 1 + exp.c * 0.01, `${dir} cost`);
      const k = r.pts.findIndex(p => p.kind === 'elevator' && !p.arrive);
      assert.ok(k >= 0 && r.pts[k + 1] && r.pts[k + 1].arrive && r.pts[k + 1].kind === 'elevator', `${dir}: elevator waypoints ${JSON.stringify(r.pts)}`);
      assert.equal(r.pts[k].label, 'Lift');
      const [b0, b1] = dir === 'up' ? [bot, top] : [top, bot];
      assert.deepEqual([r.pts[k].x, r.pts[k].y, r.pts[k].z], [b0.x, b0.y, dir === 'up' ? 0 : 80], `${dir}: boards at the lift`);
      assert.deepEqual([r.pts[k + 1].x, r.pts[k + 1].y, r.pts[k + 1].z], [b1.x, b1.y, dir === 'up' ? 80 : 0], `${dir}: arrives at the lift`);
      for (let q = 1; q < r.pts.length; q++) if (!r.pts[q].arrive) noTeleport([r.pts[q - 1], r.pts[q]], 0.5, dir);
      assert.ok(r.yards >= exp.y * 0.93 && r.yards <= exp.y + 0.5 && r.yards > 80 + Math.hypot(to.x - from.x, to.y - from.y) * 0.9, `${dir} yards ${r.yards} vs grid ${exp.y} (incl. the 80-yd ride)`);
    }
    const T = [hi, w.at(29, 13, 0), w.at(18, 3, 80)];
    const keys = [kHi, w.key(29, 13, 0), w.key(18, 3, 1)];
    for (const rev of [false, true]) {
      const fm = findMany(h, 630, lo, T, {}, rev);
      const r = w.dijkstra([kLo], {}, { reverse: rev });
      keys.forEach((k, i) => {
        near(fm.costs[i], r.dist.get(k), 1 + r.dist.get(k) * 0.01, `FindMany ${rev ? 'rev' : 'fwd'} cost ${i}`);
        near(fm.yards[i], r.yards.get(k), 1 + r.yards.get(k) * 0.01, `FindMany ${rev ? 'rev' : 'fwd'} yards ${i}`);
      });
    }
  });
}

for (const kind of ['link', 'offmesh']) {
  test(`schema 2 one-way safe drop (${kind}): forward hops down, reverse and allowDrops = false take the ramp`, () => {
    const w = dropWorld(kind);
    const h = engine({ 640: w.encode2(640) });
    const P = w.at(14, 7, 12), T = w.at(28, 7, 0);
    const kP = w.key(14, 7), kT = w.key(28, 7);
    const fwd = find(h, 640, P, T, {});
    const expF = ref2(w, kP, kT, {});
    near(fwd.c, expF.c, 1 + expF.c * 0.01, 'forward cost');
    assert.ok(fwd.yards < 75, `hops down the drop (${fwd.yards} yd)`);
    if (kind === 'offmesh') assert.ok(fwd.pts.some(p => p.kind === 'drop' && p.label === 'Ledge'), 'drop waypoint tagged');
    const back = find(h, 640, T, P, {});
    const expB = ref2(w, kT, kP, {});
    near(back.c, expB.c, 1 + expB.c * 0.01, 'reverse cost');
    assert.ok(back.yards > 100, `walks back round by the ramp (${back.yards} yd)`);
    noTeleport(back.pts, 0.6, 'back');
    const safe = find(h, 640, P, T, { allowDrops: false });
    const expS = ref2(w, kP, kT, { allowDrops: false });
    near(safe.c, expS.c, 1 + expS.c * 0.01, 'no-drop cost');
    assert.ok(safe.yards > 100, `allowDrops = false takes the ramp (${safe.yards} yd)`);
    assert.ok(!safe.pts.some(p => p.kind === 'drop'), 'no drop waypoint');
    noTeleport(safe.pts, 0.6, 'safe');
    const fm = findMany(h, 640, P, [T], {}, false);
    const rm = findMany(h, 640, P, [T], {}, true);
    const nm = findMany(h, 640, P, [T], { allowDrops: false }, false);
    near(fm.costs[0], expF.c, 1 + expF.c * 0.01, 'FindMany forward');
    near(rm.costs[0], ref2(w, kP, kT, {}, true).c, 1 + expB.c * 0.01, 'FindMany reverse');
    near(nm.costs[0], expS.c, 1 + expS.c * 0.01, 'FindMany without drops');
    assert.ok(rm.costs[0] > fm.costs[0] + 20 && nm.costs[0] > fm.costs[0] + 20, JSON.stringify([fm, rm, nm]));
  });
}

for (const hint of [true, false]) {
  test(`schema 2 adaptive per-cluster N (16 / 8 mixed${hint ? ', clusterN hint' : ', self-healed without hint'}): Find and FindMany cross mismatched borders`, () => {
    const w = mixedWorld();
    assert.deepEqual(h0CrossCell(), [[0, 2], [15, 7], [7, 7], [0, 0]], 'CrossCell mapping');
    const h = engine({ 650: w.encode2(650, { hint, defaultN: 8 }) });
    const A = { x: 6, y: 10 }, B = { x: 90, y: 20 };
    const kA = w.keyAt(A.x, A.y), kB = w.keyAt(B.x, B.y);
    for (const [p, q, kp, kq, dir] of [[A, B, kA, kB, 'east'], [B, A, kB, kA, 'west']]) {
      const r = find(h, 650, p, q, {});
      assert.ok(r.pts, `${dir}: ${r.c}`);
      const exp = ref2(w, kp, kq, {});
      near(r.c, exp.c, 1 + exp.c * 0.01, `${dir} cost`);
      assert.ok(r.yards >= exp.y * 0.9 && r.yards <= exp.y + 1, `${dir} yards ${r.yards} vs grid ${exp.y}`);
      near(r.yards, pathLen(r.pts), 0.5, `${dir} yards = polyline length`);
      assert.ok(r.pts.some(pt => pt.y >= 40 - 1), `${dir}: goes round the wall`);
      for (const s of samples(r.pts)) if (s.y < 39.5) assert.ok(s.x <= 40.5 || s.x >= 43.5, `${dir}: crosses the wall at ${s.x},${s.y}`);
    }
    // open ground across three mismatched borders: nearly straight
    const C = { x: 5, y: 50 }, D = { x: 90, y: 58 };
    const open = find(h, 650, C, D, {});
    const straight = Math.hypot(D.x - C.x, D.y - C.y);
    assert.ok(open.yards >= straight - 0.01 && open.yards <= straight * 1.03, `open yards ${open.yards} vs ${straight}`);
    assert.ok(open.pts.length <= 6, `smoothed across the borders (${open.pts.length} points)`);
    const T = [B, { x: 50, y: 50 }, { x: 20, y: 60 }, { x: 60, y: 10 }];
    const keys = T.map(t => w.keyAt(t.x, t.y));
    for (const rev of [false, true]) {
      const fm = findMany(h, 650, A, T, {}, rev);
      const r = w.dijkstra([kA], {}, { reverse: rev });
      keys.forEach((k, i) => {
        near(fm.costs[i], r.dist.get(k), 1 + r.dist.get(k) * 0.01, `FindMany ${rev ? 'rev' : 'fwd'} cost ${i}`);
        near(fm.yards[i], r.yards.get(k), 1 + r.yards.get(k) * 0.01, `FindMany ${rev ? 'rev' : 'fwd'} yards ${i}`);
      });
    }
  });
}
function h0CrossCell() {
  const h = engine({});
  return h.json('{ { Transit.NavEngine.CrossCell(16, 8, 16, 5) }, { Transit.NavEngine.CrossCell(8, 16, -1, 3) }, { Transit.NavEngine.CrossCell(16, 8, 15, -1) }, { Transit.NavEngine.CrossCell(8, 8, 8, 0) } }');
}

test('flag-free schema 2: unused opts are inert, speeds scale, matches World2; schema 1 and v1 edges refused', () => {
  const w = wallsWorld();
  const h = engine({ 100: w.encode(100) });
  const a = w.at(3, 3), b = w.at(28, 3);
  const base = find(h, 100, a, b);
  const inert = find(h, 100, a, b, { profile: 'Alliance', ghost: false, preferRoads: true, allowDrops: true, footSpeed: 1, hostilePenalty: 6, dismountPenalty: 10.5 });
  assert.deepEqual(inert.pts, base.pts, 'same points');
  assert.equal(inert.c, base.c, 'same cost');
  assert.equal(inert.yards, base.yards, 'same yards');
  const fast = find(h, 100, a, b, { mountSpeed: 2 });
  near(fast.c, base.c / 2, 0.01, 'mountSpeed 2 halves the dry travel cost');
  near(fast.yards, base.yards, 1, 'yards stay physical (an equal-cost twin path may win the tie)');
  const both = find(h, 100, a, b, { mountSpeed: 1.5, footSpeed: 1.5 });
  near(both.c, base.c / 1.5, 0.01, 'footSpeed = mountSpeed (ghost / indoor-capable pace): foot column scaled, no dismount');
  const T = [w.at(28, 3), w.at(2, 22), w.at(26, 10)];
  assert.deepEqual(findMany(h, 100, a, T, { profile: 'Horde', preferRoads: false }, false), findMany(h, 100, a, T, {}, false));
  // the same terrain packed by World2 (multi-resolution packer, hint on) gives the same answers
  const w2 = new World2({ CX: 4, CY: 3, terrain: (x, y) => {
    const gi = Math.floor(x / 4), gj = Math.floor(y / 4);
    if (gi === 15 && gj <= 19) return [];
    if (gi >= 24 && gi <= 28 && gj >= 8 && gj <= 12 && (gi === 24 || gi === 28 || gj === 8 || gj === 12)) return [];
    return [{ z: 0 }];
  } }).autoLink();
  const h2 = engine({ 101: w2.encode2(101), 102: w2.encode2(102, { edgesVersion: 1, hint: false }),
    103: Object.assign(w.encode(103), { schema: 1 }) });
  const r = find(h2, 101, a, b);
  near(r.c, base.c, 0.5, 'World2 pack: cost');
  near(r.yards, base.yards, 0.5, 'World2 pack: yards');
  assert.equal(find(h2, 101, a, w.at(26, 10)).pts, null, 'sealed box still unreachable');
  // retired formats: schema 1 is not registered at all; a v1 coarse layer does not build
  assert.deepEqual(h2.json('{ Transit.NavEngine.Available(103), Transit.NavEngine.Status(103) }'), [false, 'no pack']);
  const v1 = find(h2, 103, a, b);
  assert.equal(v1.pts, null);
  assert.match(String(v1.c), /no nav pack/);
  const ev1 = find(h2, 102, a, b);
  assert.equal(ev1.pts, null);
  assert.match(String(ev1.c), /coarse layer version/);
});

// ---------------------------------------------------------------------------
//  WP-C2.3: generation-stamped fine-search scratch (no per-search tables)
// ---------------------------------------------------------------------------
test('scratch reuse: an off-mesh via[] pointer never leaks into a later search in a link-free cluster', () => {
  // lift inside cluster (2, 1); cluster (1, 1) has no off-mesh links (omT == nil) and the same local ids
  const w = liftWorld(true);
  const pack = w.encode2(640);
  const h = engine({ 640: pack });
  // 1: top floor -> ground in one cluster, down the lift: the arrival (20, 8, layer 0) is reached by the arc
  const down = find(h, 640, w.at(17, 9, 80), w.at(22, 9, 0));
  assert.ok(down.pts && down.pts.some(p => p.kind === 'elevator' && p.arrive), 'search 1 rides the lift');
  // 2: plain walk in cluster (1, 1) through (12, 8, layer 0) = the same local id as the lift arrival
  const walk = find(h, 640, w.at(9, 8, 0), w.at(15, 8, 0));
  assert.ok(walk.pts, walk.c);
  assert.ok(walk.pts.every(p => p.kind === undefined && p.label === undefined), 'no stale elevator tag: ' + JSON.stringify(walk.pts));
  assert.ok(walk.pts.every(p => p.z === 0), 'stays on the ground');
  near(walk.yards, 24, 0.01, 'straight 6-cell walk');
  // identical to a fresh engine, and the scratch sets were reused (one lane, many searches)
  const fresh = find(engine({ 640: pack }), 640, w.at(9, 8, 0), w.at(15, 8, 0));
  assert.deepEqual(walk.pts, fresh.pts);
  assert.equal(walk.c, fresh.c);
  const st = h.json('Transit.NavEngine.Stats()');
  assert.equal(st.scratchLanes, 1, 'one bundle for the foreground lane');
  assert.ok(st.scratchSearches >= 3, JSON.stringify(st));
});

test('scratch reuse: back-to-back searches see no open / closed / dist bleed (sealed box, reverse, FindMany)', () => {
  const w = wallsWorld();
  const pack = w.encode(100);
  const h = engine({ 100: pack });
  // cluster (3, 1) = gi 24..31, gj 8..15 holds the sealed box (24..28 x 8..12) and open ground east of it
  const out1 = w.at(30, 14), out2 = w.at(30, 9), box = w.at(26, 10);
  const seq = [
    () => find(h, 100, out1, out2),                  // fills the cluster's stamps from outside the box
    () => find(h, 100, box, out2),                   // same cluster, start sealed in: must stay unreachable
    () => find(h, 100, out2, box),                   // and the other way round
    () => findMany(h, 100, box, [out1, out2, w.at(3, 3)], {}, false),
    () => findMany(h, 100, out2, [box, out1, w.at(3, 3)], {}, true),
    () => find(h, 100, w.at(3, 3), out2),
    () => find(h, 100, out1, out2),
  ];
  const got = seq.map(f => f());
  assert.ok(got[0].pts, 'outside path found');
  assert.equal(got[1].pts, null, 'box -> outside: no stale cost read as reached');
  assert.equal(got[2].pts, null, 'outside -> box');
  assert.deepEqual(got[3].costs, [false, false, false], 'FindMany from the box: nothing reachable');
  assert.equal(got[4].costs[0], false, 'reverse FindMany: the box stays unreachable');
  assert.ok(got[4].costs[1] !== false && got[4].costs[2] !== false);
  const core = (r) => ({ pts: r.pts, c: r.c, yards: r.yards, cells: r.cells });
  assert.deepEqual(core(got[6]), core(got[0]), 'the first search repeated after the others: identical');
  // every result equals a fresh engine's (no state carried between searches)
  const freshSeq = [
    (e) => find(e, 100, out1, out2), (e) => find(e, 100, box, out2), (e) => find(e, 100, out2, box),
    (e) => findMany(e, 100, box, [out1, out2, w.at(3, 3)], {}, false),
    (e) => findMany(e, 100, out2, [box, out1, w.at(3, 3)], {}, true),
    (e) => find(e, 100, w.at(3, 3), out2), (e) => find(e, 100, out1, out2),
  ];
  freshSeq.forEach((f, k) => {
    const r = f(engine({ 100: pack }));
    if (r.costs) assert.deepEqual(got[k].costs, r.costs, `FindMany ${k}`);
    else { assert.deepEqual(got[k].pts, r.pts, `Find ${k} points`); assert.equal(got[k].c, r.c, `Find ${k} cost`); }
  });
  // Trim(0) with nothing queued frees the scratch; the next search rebuilds it and agrees
  h.exec('Transit.NavEngine.Trim(0)');
  assert.equal(h.json('Transit.NavEngine.Stats()').scratchLanes, 0);
  assert.deepEqual(find(h, 100, out1, out2).pts, got[0].pts);
});

// ---------------------------------------------------------------------------
//  WP-C0.4: Terrain batch eviction, PathAsync tracking, two-lane queue,
//  ProfileKey, time-equivalent costs + unreachable sentinel
// ---------------------------------------------------------------------------
// Terrain + Ground over a scripted engine: every search stays in flight until the test settles it.
const MOCK_ENGINE = `
Transit = {}; WS = Transit
__jobs, __cancels = {}, 0
local real
Transit.NavEngine = {
  Available = function() return true end,
  ProfileKey = function(o) return tostring(o.profile) .. "," .. tostring(o.mountSpeed) end,
  Find = function(map, a, b, cb, opts) local j = { kind = "find", cb = cb, opts = opts, status = "queued" }; __jobs[#__jobs + 1] = j; return j end,
  FindMany = function(map, p, t, cb, opts, rev) local j = { kind = "many", cb = cb, opts = opts, targets = t, rev = rev, status = "queued" }; __jobs[#__jobs + 1] = j; return j end,
  Cancel = function(j) if j.status ~= "queued" then return false end j.status = "cancelled"; __cancels = __cancels + 1; return true end,
}
function __settle(j, a, yards) if j.status ~= "queued" then return end j.status = "done"; j.yards = yards; j.cb(a, a and nil or "no path", j) end
function __open() local n = 0 for _, j in ipairs(__jobs) do if j.status == "queued" then n = n + 1 end end return n end
`;
function terrainMock() {
  const h = newState();
  h.exec(MOCK_ENGINE);
  h.file('Core/Terrain.lua');
  h.file('Core/Ground.lua');
  return h;
}

test('Terrain evictBatch: dropped / LRU-evicted batches cancel their jobs and leave no duplicate batchOrder keys', () => {
  const h = terrainMock();
  const r = h.json(`(function()
    local T, out = Transit.Terrain, {}
    local g = { hubs = { { map = 0, x = 500, y = 500 } } }
    local function plan(ox, dx) return T.Costs(g, { origin = { map = 0, x = ox, y = 0 }, dest = { map = 0, x = dx, y = 600 } }) end
    plan(0, 0)                                  -- from A (open) + to D
    local firstA = __jobs[1]
    plan(1000, 0)                               -- the player moved on: A's open batch is evicted
    out.aCancelled = firstA.status == "cancelled"
    plan(0, 0)                                  -- back at A: a fresh batch, not a second key
    out.afterReturn = T.Stats()
    -- 20 more destinations: the LRU keeps 16, and evicting cancels the evicted batches' searches
    for i = 1, 20 do plan(0, 2000 + i * 100) end
    out.afterLru = T.Stats()
    out.open = __open()
    T.Forget()
    out.afterForget = T.Stats()
    out.openAfterForget = __open()
    return out
  end)()`);
  assert.equal(r.aCancelled, true, 'DropSearches cancelled the stale origin batch job');
  assert.equal(r.afterReturn.batchDups, 0, 'no duplicate batchOrder keys after re-creating a dropped batch');
  assert.equal(r.afterReturn.batches, r.afterReturn.batchOrder, 'every index agrees');
  assert.equal(r.afterLru.batchOrder, 16);
  assert.equal(r.afterLru.batches, 16);
  assert.equal(r.afterLru.batchDups, 0);
  assert.equal(r.open, r.afterLru.batchJobs, 'no leaked in-flight jobs: every queued search belongs to a live batch');
  assert.equal(r.openAfterForget, 0, 'Forget cancels every open planner search');
  assert.equal(r.afterForget.openFrom, 0);
  assert.equal(r.afterForget.batchJobs, 0);
});

test('Terrain PathAsync: background lane, failure never wedges the cache, Forget cancels in-flight searches', () => {
  const h = terrainMock();
  const r = h.json(`(function()
    local T, out = Transit.Terrain, {}
    local got = 0
    local function ask() return T.PathAsync(0, 0, 0, 100, 100, function() got = got + 1 end) end
    ask()
    out.lane = __jobs[1].opts.lane
    __settle(__jobs[1], nil)                    -- no path (and no clock): the entry goes
    out.afterFail = T.Stats()
    ask()
    out.retried = #__jobs == 2
    __settle(__jobs[2], { { x = 0, y = 0 }, { x = 100, y = 100 } })
    out.got = got
    ask()                                       -- served from cache, no new search
    out.cached = #__jobs == 2 and got == 2
    -- with a clock: a short negative entry, then a retry once it lapses
    __t = 100
    GetTime = function() return __t end
    T.PathAsync(0, 0, 0, 300, 300, function() end)
    __settle(__jobs[3], nil)
    T.PathAsync(0, 0, 0, 300, 300, function() end)
    out.negHeld = #__jobs == 3
    __t = 200
    T.PathAsync(0, 0, 0, 300, 300, function() end)
    out.negLapsed = #__jobs == 4
    -- Forget cancels the polyline still searching, and its key is free for a later ask
    T.PathAsync(0, 0, 0, 500, 500, function() end)
    local inflight = __jobs[5]
    T.Forget()
    out.forgetCancelled = inflight.status == "cancelled" and __jobs[4].status == "cancelled"
    out.afterForget = T.Stats()
    T.PathAsync(0, 0, 0, 500, 500, function() end)
    out.restarted = #__jobs == 6
    -- the 40-entry cap cancels what it evicts
    for i = 1, 45 do T.PathAsync(0, 0, 0, 1000 + i * 10, 0, function() end) end
    out.capped = T.Stats()
    out.evictedCancelled = __jobs[6].status == "cancelled"
    return out
  end)()`);
  assert.equal(r.lane, 'background');
  assert.equal(r.afterFail.paths, 0);
  assert.equal(r.afterFail.pathOrder, 0);
  assert.equal(r.retried, true, 'a failed search is retried');
  assert.equal(r.got, 1);
  assert.equal(r.cached, true);
  assert.equal(r.negHeld, true, 'negative entry holds for its TTL');
  assert.equal(r.negLapsed, true, 'negative entry lapses and the pair is searched again');
  assert.equal(r.forgetCancelled, true, 'Forget cancels in-flight PathAsync jobs');
  assert.equal(r.afterForget.pathSearching, 0);
  assert.equal(r.restarted, true);
  assert.equal(r.capped.pathOrder, 40);
  assert.equal(r.capped.paths, 40);
  assert.equal(r.capped.pathDups, 0);
  assert.equal(r.evictedCancelled, true, 'cache eviction cancels the evicted search');
});

test('two-lane queue: a foreground search runs ahead of queued and suspended background work', () => {
  const w = openWorld();
  const h = engine({ 500: w.encode(500) });
  h.exec(RUN);
  h.exec(`__fakeMs = 0
    function debugprofilestop() __fakeMs = __fakeMs + 0.02; return __fakeMs end
    Transit.NavEngine.Configure({ sliceMs = 0.5 })
    local NE = Transit.NavEngine
    __order = {}
    local function done(tag) return function(pts) __order[#__order + 1] = tag .. (pts and "" or "-nil") end end
    __bg1 = NE.Find(500, ${toLua(w.at(1, 1))}, ${toLua(w.at(38, 37))}, done("bg1"), { lane = "background" })
    __bg2 = NE.Find(500, ${toLua(w.at(38, 1))}, ${toLua(w.at(1, 37))}, done("bg2"), { priority = "low" })
    NE.Step()
    __bgStatus = __bg1.status
    __fg = NE.Find(500, ${toLua(w.at(2, 2))}, ${toLua(w.at(30, 30))}, done("fg"))
    __fgLane = __fg.lane
    __mid = NE.Stats()
    __run()`);
  const r = h.json('{ order = __order, bgStatus = __bgStatus, fgLane = __fgLane, bgLane = __bg1.lane, mid = __mid, fin = Transit.NavEngine.Stats() }');
  assert.equal(r.bgStatus, 'running', 'background search was suspended mid-way');
  assert.equal(r.fgLane, 'foreground', 'callers without a lane stay foreground');
  assert.equal(r.bgLane, 'background');
  assert.equal(r.mid.foreground, 1);
  assert.equal(r.mid.background, 2);
  assert.equal(r.mid.queued, 3);
  assert.deepEqual(r.order, ['fg', 'bg1', 'bg2'], 'foreground finished first; the parked background search resumed intact');
  assert.equal(r.fin.queued, 0);
});

test('three-lane priority: lead pre-empts in-flight foreground FindMany without scratch bleed; Promote and Demote preserve results', () => {
  const w = wallsWorld();
  const pack = w.encode(501);
  const h = engine({ 501: pack });
  const fresh = engine({ 501: pack });
  const targets = [w.at(28, 3), w.at(30, 14), w.at(30, 9), w.at(26, 10), w.at(3, 14)];
  const refMany = findMany(fresh, 501, w.at(3, 3), targets, {}, false);
  const refLead = find(fresh, 501, w.at(3, 3), w.at(30, 14));

  h.exec(RUN);
  h.exec(`__fakeMs = 0
    function debugprofilestop() __fakeMs = __fakeMs + 0.05; return __fakeMs end
    Transit.NavEngine.Configure({ sliceMs = 0.25 })
    local NE = Transit.NavEngine
    __order = {}
    __bgPromoted = NE.Find(501, ${toLua(w.at(30, 9))}, ${toLua(w.at(3, 14))}, function(pts) __order[#__order + 1] = "promoted" .. (pts and "" or "-nil") end, { lane = "background" })
    NE.Step()
    __bgWasRunning = (__bgPromoted.status == "running" and __bgPromoted.lane == "background")
    __fg1 = NE.FindMany(501, ${toLua(w.at(3, 3))}, ${toLua(targets)}, function(c)
      __fg1Costs = {}
      for i = 1, ${targets.length} do __fg1Costs[i] = c[i] or false end
      __order[#__order + 1] = "fg1"
    end)
    __fg2 = NE.Find(501, ${toLua(w.at(28, 3))}, ${toLua(w.at(3, 3))}, function(pts) __order[#__order + 1] = "fg2" .. (pts and "" or "-nil") end)
    NE.Step()
    __fg1Status = __fg1.status
    -- active Spirit lead arrives while fg1 is mid-coroutine holding foreground scratch
    __lead = NE.Find(501, ${toLua(w.at(3, 3))}, ${toLua(w.at(30, 14))}, function(pts, c) __leadPts, __leadC = pts, c; __order[#__order + 1] = "lead" end, { lane = "lead" })
    __midStats = NE.Stats()
    -- demote unstarted fg2 to background, and promote bgPromoted up to foreground
    __demotedFg2 = NE.Demote(__fg2)
    __promotedBg = NE.Promote(__bgPromoted, "foreground")
    __run()`);
  const r = h.json(`{
    order = __order, bgWasRunning = __bgWasRunning, fg1Status = __fg1Status,
    leadLane = __lead.lane, fg2Lane = __fg2.lane, promLane = __bgPromoted.lane,
    demotedFg2 = __demotedFg2, promotedBg = __promotedBg,
    mid = __midStats, fin = Transit.NavEngine.Stats(),
    fg1Costs = __fg1Costs, leadPts = __leadPts, leadC = __leadC
  }`);
  assert.equal(r.bgWasRunning, true);
  assert.equal(r.fg1Status, 'running', 'fg1 FindMany was suspended mid-search');
  assert.equal(r.leadLane, 'lead');
  assert.equal(r.mid.lead, 1);
  assert.equal(r.demotedFg2, true);
  assert.equal(r.fg2Lane, 'background', 'unstarted foreground job demoted directly to background');
  assert.equal(r.promotedBg, true);
  assert.equal(r.promLane, 'foreground', 'parked background job promoted cleanly to foreground');
  assert.equal(r.order[0], 'lead', `lead finished ahead of all foreground/background searches: ${JSON.stringify(r.order)}`);
  assert.deepEqual(r.order, ['lead', 'fg1', 'promoted', 'fg2']);
  assert.deepEqual(r.leadPts, refLead.pts, 'lead path matches fresh engine');
  assert.equal(r.leadC, refLead.c, 'lead cost matches fresh engine');
  assert.deepEqual(r.fg1Costs, refMany.costs, 'resumed foreground FindMany had zero scratch bleed from lead');
  assert.equal(r.fin.queued, 0);
});

test('Terrain.Costs originOnly + Promote + YieldSearches + Lead lane', () => {
  const h = newState();
  h.exec(`
    Transit = {}; WS = Transit
    __jobs, __promoted, __demoted = {}, 0, 0
    Transit.NavEngine = {
      Available = function() return true end,
      ProfileKey = function(o) return tostring(o.profile) .. "," .. tostring(o.mountSpeed) end,
      Find = function(map, a, b, cb, opts) local j = { kind = "find", map = map, cb = cb, opts = opts, lane = opts and opts.lane or "foreground", status = "queued" }; __jobs[#__jobs + 1] = j; return j end,
      FindMany = function(map, p, t, cb, opts, rev) local j = { kind = "many", map = map, cb = cb, opts = opts, lane = opts and opts.lane or "foreground", rev = rev, status = "queued" }; __jobs[#__jobs + 1] = j; return j end,
      Promote = function(j, lane) j.lane = lane or "foreground"; __promoted = __promoted + 1; return true end,
      Demote = function(j) if j.lane == "foreground" then j.lane = "background"; __demoted = __demoted + 1; return true end return false end,
      Cancel = function(j) j.status = "cancelled"; return true end,
    }
  `);
  h.file('Core/Terrain.lua');
  const r = h.json(`(function()
    local T, out = Transit.Terrain, {}
    local g = { hubs = { { map = 1, x = 100, y = 100 }, { map = 0, x = 200, y = 200 } } }
    -- 1. Palette background estimate (terrainWhich = "origin"): only queues origin map=1 batch, NOT dest map=0 or hearth landings
    T.Costs(g, {
      origin = { map = 1, x = 10, y = 10 },
      dest = { map = 0, x = 250, y = 250 },
      hearth = { map = 1, x = 900, y = 900, readyAt = 0 },
      lane = "background",
      terrainWhich = "origin",
    })
    out.afterEstimateJobs = #__jobs
    out.estLane = __jobs[1].lane
    -- 2. Full foreground plan at same origin promotes the in-flight origin batch and adds dest + hearth batches
    T.Costs(g, {
      origin = { map = 1, x = 10, y = 10 },
      dest = { map = 0, x = 250, y = 250 },
      hearth = { map = 1, x = 900, y = 900, readyAt = 0 },
    })
    out.afterPlanJobs = #__jobs
    out.promoted = __promoted
    out.originLaneAfterPlan = __jobs[1].lane
    -- 3. YieldSearches demotes open foreground planner jobs once the planner wait finishes
    T.YieldSearches()
    out.demoted = __demoted
    -- 4. Terrain.Lead uses the dedicated top-priority "lead" lane
    T.Lead(1, 10, 10, 100, 100, function() end)
    out.leadLane = __jobs[#__jobs].lane
    return out
  end)()`);
  assert.equal(r.afterEstimateJobs, 1, 'origin-only background estimate never queues foreign-continent dest or landing batches');
  assert.equal(r.estLane, 'background');
  assert.equal(r.afterPlanJobs, 3, 'full plan reuses origin batch and adds dest + hearth batches');
  assert.equal(r.promoted, 1, 'foreground plan promotes in-flight background origin batch');
  assert.equal(r.originLaneAfterPlan, 'foreground');
  assert.equal(r.demoted, 3, 'YieldSearches demotes open foreground planner batches');
  assert.equal(r.leadLane, 'lead', 'Terrain.Lead dispatches on top-priority lead lane');
});

test('E.ProfileKey: every schema-2 option, defaults folded, 0.05 speed buckets, 0.67 swim kept apart', () => {
  const h = engine({});
  const k = h.json(`(function()
    local K = Transit.NavEngine.ProfileKey
    local base = { profile = "Alliance", ghost = false, mountSpeed = 1, footSpeed = 1, swimSpeed = 0.67, waterWalking = false,
                   preferRoads = true, allowDrops = true, hostilePenalty = 6, dismountPenalty = 10.5 }
    local function with(k, v) local t = {} for a, b in pairs(base) do t[a] = b end t[k] = v return K(t) end
    return {
      base = K(base),
      empty = K({}), nilArg = K(nil), defaults = K({ mountSpeed = 1, footSpeed = 1, preferRoads = true, allowDrops = true, hostilePenalty = 6, dismountPenalty = 10.5 }),
      profile = with("profile", "Horde"), ghost = with("ghost", true), mount = with("mountSpeed", 2), foot = with("footSpeed", 0.5),
      swim65 = with("swimSpeed", 0.65), swim70 = with("swimSpeed", 0.70), swimNil = with("swimSpeed", nil),
      ww = with("waterWalking", true), roads = with("preferRoads", false), drops = with("allowDrops", false),
      hp = with("hostilePenalty", 3), dp = with("dismountPenalty", 0),
      m101 = with("mountSpeed", 1.01), m102 = with("mountSpeed", 1.02), m110 = with("mountSpeed", 1.10),
      f099 = with("footSpeed", 0.99), hpZero = with("hostilePenalty", 0),
    }
  end)()`);
  for (const f of ['profile', 'ghost', 'mount', 'foot', 'swim65', 'swim70', 'swimNil', 'ww', 'roads', 'drops', 'hp', 'dp']) {
    assert.notEqual(k[f], k.base, `${f} changes the key`);
  }
  assert.equal(k.empty, k.defaults, 'unset options fold onto the engine defaults');
  assert.equal(k.nilArg, k.empty);
  assert.equal(k.m101, k.base, 'mount 1.01 buckets to 1.00');
  assert.equal(k.m102, k.base, 'mount 1.02 buckets to 1.00');
  assert.notEqual(k.m110, k.base, 'mount 1.10 is its own bucket');
  assert.equal(k.f099, k.base, 'foot 0.99 buckets to 1.00');
  assert.equal(k.hpZero, k.base, 'hostilePenalty <= 0 means the default 6');
  assert.notEqual(k.swim65, k.swim70);
  assert.notEqual(k.swimNil, k.base, 'unset swim is not the explicit 0.67');
});

test('Terrain costs: time-equivalent yards + physical yards, UNREACHABLE = false, Ground never falls back to straight x 1.3 for it', () => {
  // scripted engine: costs != yards (road / hostile weighting), one target settles unreached
  const hm = terrainMock();
  const m = hm.json(`(function()
    Transit.State = { NavOpts = function() return { mountSpeed = 2, profile = "Alliance" } end }
    local T, out = Transit.Terrain, {}
    local O, D, H1, H2 = { map = 0, x = 0, y = 0 }, { map = 0, x = 300, y = 0 }, { map = 0, x = 100, y = 0 }, { map = 0, x = 0, y = 100 }
    local lookup = T.Costs({ hubs = { H1, H2 } }, { origin = O, dest = D })
    out.unknown = { lookup(O, H1) }
    local from = __jobs[1]
    __settle(from, { 40, nil, 120 }, { 70, nil, 230 })   -- H1, H2 (unreached), D
    out.h1 = { lookup(O, H1) }
    out.h2 = lookup(O, H2)
    out.d = { lookup(O, D) }
    local G = Transit.Ground.Make({ regions = {} }, { terrain = lookup })
    out.gH1 = G.yards(1, O, H1)
    out.gH2 = G.yards(1, O, H2)
    out.gOther = G.yards(1, H1, H2)                     -- never searched: optimistic estimate
    -- a batch whose search failed outright leaves its pairs unknown (not unreachable)
    local lk2 = T.Costs({ hubs = { H1 } }, { origin = { map = 0, x = 5000, y = 0 }, dest = { map = 0, x = 5300, y = 0 } })
    for _, j in ipairs(__jobs) do if j.status == "queued" and not j.rev then __settle(j, nil) end end
    out.failed = lk2({ map = 0, x = 5000, y = 0 }, H1) == nil
    return out
  end)()`);
  assert.equal(m.unknown.length, 0, 'unsettled pair -> nil');
  assert.deepEqual(m.h1, [80, 70], 'cost x pace (2) = time-equivalent yards; physical yards alongside');
  assert.equal(m.h2, false, 'settled but unreached -> false');
  assert.deepEqual(m.d, [240, 230]);
  assert.equal(m.gH1.yards, 80);
  assert.equal(m.gH1.physical, 70);
  assert.equal(m.gH1.how, 'terrain');
  assert.ok(m.gH2 == null, 'Ground: unreachable pair has no ground link, not straight x 1.3');
  assert.equal(m.gOther.how, 'nonet');
  assert.ok(Math.abs(m.gOther.yards - Math.hypot(100, 100) * 1.3) < 1e-6);
  assert.equal(m.failed, true, 'failed batch: pairs stay unknown');

  // the real engine on the walls world: the sealed box is unreachable, the open hub is not
  const w = wallsWorld();
  const h = engine({ 100: w.encode(100) });
  h.exec(RUN);
  h.file('Core/Terrain.lua');
  h.file('Core/Ground.lua');
  const toP = (p) => `{ map = 100, x = ${p.x}, y = ${p.y}, z = ${p.z} }`;
  const r = h.json(`(function()
    Transit.State = { NavOpts = function() return { mountSpeed = 2 } end }
    local O, HUB, BOX = ${toP(w.at(3, 3))}, ${toP(w.at(28, 3))}, ${toP(w.at(26, 10))}
    local lookup, pending = Transit.Terrain.Costs({ hubs = { HUB } }, { origin = O, dest = BOX })
    local before = pending()
    __run()
    local G = Transit.Ground.Make({ regions = {} }, { terrain = lookup })
    local c, y = lookup(O, HUB)
    return { before = before, after = pending(), c = c, y = y, box = lookup(O, BOX), hubBox = lookup(HUB, BOX),
             gBox = G.yards(1, O, BOX), gHub = G.yards(1, O, HUB) }
  end)()`);
  const ref1 = ref(w, w.key(3, 3), w.key(28, 3));
  assert.equal(r.before, true);
  assert.equal(r.after, false);
  near(r.y, ref1.y, 1 + ref1.y * 0.01, 'physical yards');
  near(r.c, ref1.c, 1 + ref1.c * 0.01, 'mount 2 cost x pace 2 = the plain walking cost');
  assert.equal(r.box, false, 'forward: sealed box unreachable');
  assert.equal(r.hubBox, false, 'reverse: sealed box unreachable from the hub');
  assert.ok(r.gBox == null, 'Ground drops the unreachable link');
  assert.equal(r.gHub.how, 'terrain');
});

// ---------------------------------------------------------------------------
//  WP-C2.3: State.NavOpts paces (GetUnitSpeed's 4 returns, per-form buckets,
//  foot = mount when no dismount happens, Water Walking) and the Spirit lift handoff
// ---------------------------------------------------------------------------
function stateHarness() {
  const h = newState();
  h.exec(`Transit = {}; WS = Transit
    __sp = { 0, 7, 4.5, 4.7 }
    GetUnitSpeed = function() return __sp[1], __sp[2], __sp[3], __sp[4] end
    UnitFactionGroup = function() return "Alliance" end
    UnitPosition = function() return 100, 200, 0, 1 end
    IsOutdoors = function() return true end
    __form = 0
    GetShapeshiftForm = function() return __form end
    __formSpell = {}
    GetShapeshiftFormInfo = function(i) return "icon", true, true, __formSpell[i] end`);
  h.file('Core/State.lua');
  return h;
}

test('State.NavOpts: mount vs foot pace, ghost / indoor-capable forms / run buffs keep footSpeed = mountSpeed, swim from GetUnitSpeed', () => {
  const h = stateHarness();
  const o = h.json(`(function()
    local S, out = Transit.State, {}
    local function opts() local o = S.NavOpts(); return { m = o.mountSpeed, f = o.footSpeed, s = o.swimSpeed, ww = o.waterWalking } end
    out.idle = opts()
    IsMounted = function() return true end
    __sp = { 0, 14, 0, 4.7 }                         -- mounted, standing still: run return = the mount's pace
    out.mountedStill = opts()
    IsMounted = nil
    UnitIsGhost = function() return true end
    __sp = { 0, 7, 0, 4.7 }
    out.ghost = opts()
    UnitIsGhost = nil
    __form, __formSpell[1] = 1, 2645                 -- Ghost Wolf: indoors too
    __sp = { 0, 9.1, 0, 4.7 }
    out.ghostWolf = opts()
    __form, __formSpell[2] = 2, 783                  -- Travel Form: outdoors only
    __sp = { 9.8, 9.8, 0, 4.7 }
    out.travel = opts()
    IsIndoors = function() return true end
    out.travelIndoors = opts()
    IsIndoors = nil
    __form, __formSpell[3] = 3, 1066                 -- Aquatic Form: a swim pace, not a ground one
    __sp = { 0, 7, 0, 7.08 }
    out.aquatic = opts()
    __form = 0
    __sp = { 0, 10.5, 0, 4.7 }                       -- Sprint / Cheetah: on foot
    out.sprint = opts()
    __sp = { 0, 7, 0, 4.7 }
    out.plainSwim = opts()
    GetUnitSpeed = function() return 7 end           -- one-value client / mock shape
    out.oneValue = opts()
    GetUnitSpeed = function() error("boom") end
    out.broken = opts()
    return out
  end)()`);
  const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg}: ${a} vs ${b}`);
  assert.deepEqual(o.idle, { m: 1, f: 1, s: 0.67, ww: false });
  close(o.mountedStill.m, 2, 'mounted standing still reads the run return'); close(o.mountedStill.f, 1, 'mounted: dismount indoors');
  assert.ok(o.ghost.m > 1, 'ghost pace above a run'); close(o.ghost.f, o.ghost.m, 'ghost: foot = mount');
  close(o.ghostWolf.m, 1.3, 'Ghost Wolf pace'); close(o.ghostWolf.f, 1.3, 'Ghost Wolf runs indoors');
  close(o.travel.m, 1.4, 'Travel Form pace'); close(o.travel.f, 1, 'Travel Form: shifts out indoors');
  close(o.travelIndoors.f, o.travelIndoors.m, 'a form that still holds indoors keeps its pace');
  close(o.aquatic.m, 1, 'Aquatic Form leaves the ground pace alone'); close(o.aquatic.s, 7.08 / 7, 'Aquatic swim pace');
  close(o.sprint.m, 1.5, 'run buff pace'); close(o.sprint.f, 1.5, 'run buff: no dismount penalty');
  assert.equal(o.plainSwim.s, 0.67, 'the unbuffed swim return keeps the 0.67 default');
  assert.deepEqual(o.oneValue, { m: 1, f: 1, s: 0.67, ww: false });
  assert.deepEqual(o.broken, { m: 1, f: 1, s: 0.67, ww: false });
});

test('State.WaterWalking: aura by spell id, by name through UnitBuff, quiet on API errors; feeds NavOpts', () => {
  const h = stateHarness();
  const o = h.json(`(function()
    local S, out = Transit.State, {}
    out.none = S.WaterWalking()
    C_UnitAuras = { GetPlayerAuraBySpellID = function(id) if id == 546 then return { spellId = 546 } end end }
    out.bySpell = S.NavOpts().waterWalking
    C_UnitAuras = { GetAuraDataByIndex = function(u, i) if i == 1 then return { name = "Arcane Intellect", spellId = 1459 } elseif i == 2 then return { name = "Levitate", spellId = 1706 } end end }
    out.byIndex = S.WaterWalking()
    C_UnitAuras = nil
    UnitBuff = function(u, i) if i == 1 then return "Water Walking", nil, 0, nil, 0, 0, "player", false, false, 999999 end end
    out.byName = S.WaterWalking()
    UnitBuff = function(u, i) if i == 1 then return "Mark of the Wild", nil, 0, nil, 0, 0, "player", false, false, 1126 end end
    out.other = S.WaterWalking()
    UnitBuff = function() error("secret") end
    out.err = S.WaterWalking()
    out.override = S.NavOpts({ waterWalking = true }).waterWalking
    return out
  end)()`);
  assert.deepEqual(o, { none: false, bySpell: true, byIndex: true, byName: true, other: false, err: false, override: true });
});

test('State speeds: per-form buckets, a legacy flat speeds.form list migrates in place', () => {
  const h = stateHarness();
  const o = h.json(`(function()
    local S, out = Transit.State, {}
    local c = S.CharDB()
    c.speeds.form = { 7.5, 9.8, 9.8 }                -- pre-bucket save: every form pooled
    __form = 2
    for _, v in ipairs({ 9.8, 9.8, 9.9 }) do __sp = { v, v, 0, 4.7 }; S.SampleSpeed() end
    __form = 3
    for _, v in ipairs({ 7.0, 7.1, 7.0 }) do __sp = { v, v, 0, 4.7 }; S.SampleSpeed() end
    local keys = {}
    for k, v in pairs(c.speeds.form) do keys[#keys + 1] = type(k) .. ":" .. tostring(k) .. "=" .. type(v) end
    table.sort(keys)
    out.keys = keys
    __form = 2; out.travel = S.Speeds().form
    __form = 3; out.cat = S.Speeds().form
    __form = 1; out.unseen = S.Speeds().form == nil
    return out
  end)()`);
  assert.deepEqual(o.keys, ['number:2=table', 'number:3=table'], 'legacy numbers dropped, one list per form index');
  assert.equal(o.travel, 9.8);
  assert.equal(o.cat, 7.0);
  assert.equal(o.unseen, true, 'a form with no samples of its own borrows nothing');
});

test('Spirit: lift arrival waypoint never re-prompts, Start clears the hint, projection stays near the current segment', () => {
  const h = newState();
  h.exec(`Transit = {}; WS = Transit
    __pos = { 0, 0 }
    Transit.State = { PlayerPos = function() return 1, __pos[1], __pos[2] end }`);
  h.file('Core/Spirit.lua');
  const o = h.json(`(function()
    local SP, out, t = Transit.Spirit, {}, 0
    local function at(x, y) __pos = { x, y }; t = t + 1; SP.OnUpdate(t) end
    -- a lift whose two ends differ in 2D (board at (10, 0), arrive at (10, 20)), then 40 yd on
    SP.Start({ { x = 0, y = 0 }, { x = 10, y = 0, kind = "elevator", label = "Lift" },
               { x = 10, y = 20, kind = "elevator", label = "Lift", arrive = true }, { x = 10, y = 60 } }, 1)
    at(5, 0);   out.before = SP.hint
    at(10, 25); out.after = SP.hint or false; out.afterAlong = SP.along
    -- Start on a new path drops the old hint at once (no OnUpdate in between)
    at(8, 0);   out.again = SP.hint
    SP.Start({ { x = 0, y = 0 }, { x = 50, y = 0 } }, 1)
    out.cleared = SP.hint == nil
    -- self-crossing path: leg 1 east along y = 0, back down x = 20 as segment 6
    SP.Start({ { x = 0, y = 0 }, { x = 40, y = 0 }, { x = 40, y = 10 }, { x = 40, y = 20 },
               { x = 30, y = 20 }, { x = 20, y = 20 }, { x = 20, y = -20 } }, 1)
    at(10, 0)
    at(20, 1)   -- 1 yd off leg 1, on top of segment 6
    out.seg, out.along = SP.segment, SP.along
    at(20, -15) -- over 12 yd from the legs round segment 1: the whole path is searched again
    out.lateSeg = SP.segment
    return out
  end)()`);
  assert.equal(o.before, 'Take Lift', 'boarding point ahead: prompt');
  assert.equal(o.after, false, 'past the boarding point and at the arrival: no prompt');
  assert.ok(Math.abs(o.afterAlong - 35) < 1e-9, `along ${o.afterAlong}`);
  assert.equal(o.again, 'Take Lift');
  assert.equal(o.cleared, true);
  assert.equal(o.seg, 1, 'stays on leg 1 at the crossing');
  assert.ok(Math.abs(o.along - 20) < 1e-9, `along ${o.along}`);
  assert.equal(o.lateSeg, 6);
});
