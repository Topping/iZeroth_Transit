'use strict';
// encode.js - fine regions and the coarse HPA* portal graph in Core/NavEngine.lua's binary schema
// (see the header comment of Core/NavEngine.lua: FINE REGION, COARSE PORTALS, COARSE EDGES).

const zlib = require('zlib');
const { DX, DY } = require('./raster');

const SQRT2 = Math.SQRT2;

function clusterRange(g) {
  return { cx0: g.gi0 / g.N, cy0: g.gj0 / g.N, cx1: (g.gi0 + g.W) / g.N - 1, cy1: (g.gj0 + g.H) / g.N - 1 };
}

function colIndex(g, gi, gj) {
  const i = gi - g.gi0, j = gj - g.gj0;
  if (i < 0 || j < 0 || i >= g.W || j >= g.H) return -1;
  return j * g.W + i;
}

function layerOf(g, s) { return s - g.colStart[g.cell[s]]; }

// engine step cost (quantised z, effective cell size)
function stepCost(g, s, t, d, wm, climbCost) {
  const h = d & 1 ? g.cs * SQRT2 : g.cs;
  const dz = g.zq[t] / 4 - g.zq[s] / 4;
  const len = Math.sqrt(h * h + dz * dz);
  let c = g.surf[t] === 2 ? len * wm : len;
  if (dz > 0) c += dz * climbCost;
  return { c, len };
}

// ---------------------------------------------------------------------------
//  Fine regions
// ---------------------------------------------------------------------------
// Columns whose span blocks are byte-identical share one block in the span table (the engine only
// reaches spans through the column table, and its node ids are cell * 16 + layer, never span indices),
// which turns the otherwise incompressible running "first span" counter into repeated entries.
function encodeRegion(g, cx, cy, opts = {}) {
  const N = g.N;
  const dedup = opts.dedup !== false;
  const col = Buffer.alloc(N * N * 4);
  const blocks = [];
  const dict = new Map();
  let S = 0, maxL = 0, used = 0;
  const rec = Buffer.alloc(8 * 15);
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const c = colIndex(g, cx * N + i, cy * N + j);
      const a = c < 0 ? 0 : g.colStart[c], b = c < 0 ? 0 : g.colStart[c + 1];
      const n = b - a;
      const o = (j * N + i) * 4;
      col.writeUInt8(n, o + 3);
      if (!n) continue;
      used += n;
      if (n > maxL) maxL = n;
      rec.fill(0, 0, n * 8);
      for (let s = a; s < b; s++) {
        const ro = (s - a) * 8;
        rec.writeInt16LE(g.zq[s], ro);
        rec.writeUInt8(g.surf[s], ro + 2);
        for (let d = 0; d < 8; d++) {
          const t = g.link[s * 8 + d];
          if (t < 0) continue;
          const nib = layerOf(g, t) + 1;
          const bo = ro + 4 + (d >> 1);
          rec[bo] |= d & 1 ? nib << 4 : nib;
        }
      }
      const blk = rec.subarray(0, n * 8);
      const key = dedup ? blk.toString('latin1') : null;
      let first = dedup ? dict.get(key) : undefined;
      if (first === undefined) {
        first = S;
        blocks.push(Buffer.from(blk));
        S += n;
        if (dedup) dict.set(key, first);
      }
      col.writeUIntLE(first, o, 3);
    }
  }
  if (!used) return null;
  const hdr = Buffer.alloc(8);
  hdr.writeUInt8(1, 0); hdr.writeUInt16LE(N, 1); hdr.writeUInt8(maxL, 3); hdr.writeUIntLE(S, 4, 3);
  return { raw: Buffer.concat([hdr, col, ...blocks]), spans: used, stored: S, maxLayers: maxL };
}

// ---------------------------------------------------------------------------
//  Coarse graph
// ---------------------------------------------------------------------------
class MinHeap {
  constructor() { this.c = []; this.n = []; }
  get size() { return this.c.length; }
  push(cost, node) {
    const c = this.c, n = this.n;
    let i = c.length;
    c.push(cost); n.push(node);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (c[p] <= cost) break;
      c[i] = c[p]; n[i] = n[p]; i = p;
    }
    c[i] = cost; n[i] = node;
  }
  pop() {
    const c = this.c, n = this.n;
    const rn = n[0];
    const lc = c.pop(), ln = n.pop();
    const size = c.length;
    if (size > 0) {
      let i = 0;
      for (;;) {
        let ch = 2 * i + 1;
        if (ch >= size) break;
        if (ch + 1 < size && c[ch + 1] < c[ch]) ch++;
        if (c[ch] >= lc) break;
        c[i] = c[ch]; n[i] = n[ch]; i = ch;
      }
      c[i] = lc; n[i] = ln;
    }
    return rn;
  }
}

// Entrances between cluster A and its east (axis 0) or north (axis 1) neighbour.
// A crossing is a border span a of A with a link straight across to b in B. Crossings at border
// positions k, k' (|k - k'| <= gap + 1) join the same entrance when a, a' are within `reach` link steps
// of each other inside A and b, b' likewise inside B (gaps of a cell or two, layer jitter on slopes).
// -> [[{ k, a, b }, ...] sorted by k, ...]
function entrances(g, cx, cy, axis, opts = {}) {
  const N = g.N;
  const gap = opts.gap ?? 2, reach = opts.reach ?? 4;
  const cross = axis === 0 ? 0 : 2;
  const list = [];
  for (let k = 0; k < N; k++) {
    const giA = axis === 0 ? (cx + 1) * N - 1 : cx * N + k;
    const gjA = axis === 0 ? cy * N + k : (cy + 1) * N - 1;
    const c = colIndex(g, giA, gjA);
    if (c < 0 || colIndex(g, giA + DX[cross], gjA + DY[cross]) < 0) continue;
    for (let a = g.colStart[c]; a < g.colStart[c + 1]; a++) {
      const b = g.link[a * 8 + cross];
      if (b >= 0) list.push({ k, a, b });
    }
  }
  const inA = clusterTest(g, cx, cy), inB = clusterTest(g, cx + (axis === 0 ? 1 : 0), cy + (axis === 1 ? 1 : 0));
  const near = (from, to, inside) => {
    let front = [from];
    const seen = new Set(front);
    for (let step = 0; step < reach; step++) {
      const next = [];
      for (const s of front) {
        for (let d = 0; d < 8; d++) {
          const t = g.link[s * 8 + d];
          if (t < 0 || seen.has(t) || !inside(t)) continue;
          if (t === to) return true;
          seen.add(t); next.push(t);
        }
      }
      front = next;
    }
    return false;
  };
  const parent = list.map((_, i) => i);
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  for (let x = 0; x < list.length; x++) {
    for (let y = x + 1; y < list.length && list[y].k - list[x].k <= gap + 1; y++) {
      if (list[y].k === list[x].k || find(x) === find(y)) continue;
      if (near(list[x].a, list[y].a, inA) && near(list[x].b, list[y].b, inB)) parent[find(x)] = find(y);
    }
  }
  const groups = new Map();
  list.forEach((e, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(e); });
  return [...groups.values()];
}

function clusterTest(g, cx, cy) {
  const N = g.N, lo = cx * N - g.gi0, lo2 = cy * N - g.gj0;
  return (s) => {
    const c = g.cell[s];
    const i = c % g.W - lo, j = (c - c % g.W) / g.W - lo2;
    return i >= 0 && j >= 0 && i < N && j < N;
  };
}

function buildCoarse(g, opts) {
  const N = g.N;
  const waterCost = opts.waterCost, climbCost = opts.climbCost;
  const maxRun = opts.maxRun ?? 40;
  const stretch = opts.spanner ?? 1.04;
  const { cx0, cy0, cx1, cy1 } = clusterRange(g);
  const portalOf = new Map();
  const portals = [];   // { s, cx, cy, i, j, l }
  const addPortal = (s) => {
    if (portalOf.has(s)) return portalOf.get(s);
    const c = g.cell[s];
    const gi = g.gi0 + c % g.W, gj = g.gj0 + Math.floor(c / g.W);
    const cx = Math.floor(gi / N), cy = Math.floor(gj / N);
    const id = portals.length;
    portals.push({ s, cx, cy, i: gi - cx * N, j: gj - cy * N, l: layerOf(g, s), key: cx + ':' + cy });
    portalOf.set(s, id);
    return id;
  };
  const edges = [];     // [from, to, cost, costW, yards, yardsW, inter]
  let runCount = 0, skippedSmall = 0;
  // component sizes (undirected link closure): entrances on small islands of walkable ground
  // (rooftops, ledges, slivers under a city) get no portal - they cannot carry a useful route
  const minPC = opts.minPortalComponent ?? 0;
  const S0 = g.zq.length;
  const par = new Int32Array(S0);
  for (let s = 0; s < S0; s++) par[s] = s;
  const root = (x) => { while (par[x] !== x) { par[x] = par[par[x]]; x = par[x]; } return x; };
  for (let s = 0; s < S0; s++) {
    for (let d = 0; d < 8; d++) {
      const t = g.link[s * 8 + d];
      if (t >= 0) { const a = root(s), b = root(t); if (a !== b) par[a] = b; }
    }
  }
  const compSize = new Int32Array(S0);
  for (let s = 0; s < S0; s++) compSize[root(s)]++;
  for (let cy = cy0; cy <= cy1; cy++) {
    for (let cx = cx0; cx <= cx1; cx++) {
      for (const axis of [0, 1]) {
        if (axis === 0 && cx === cx1) continue;
        if (axis === 1 && cy === cy1) continue;
        const cross = axis === 0 ? 0 : 2, back = axis === 0 ? 4 : 6;
        for (const ent of entrances(g, cx, cy, axis, opts)) {
          runCount++;
          if (compSize[root(ent[0].a)] < minPC) { skippedSmall++; continue; }
          // one portal per maxRun cells of border extent, at the crossing nearest each chunk's middle
          const k0 = ent[0].k, k1 = ent[ent.length - 1].k;
          const chunks = Math.max(1, Math.ceil((k1 - k0 + 1) / maxRun));
          for (let q = 0; q < chunks; q++) {
            const lo = k0 + Math.floor(q * (k1 - k0 + 1) / chunks), hi = k0 + Math.floor((q + 1) * (k1 - k0 + 1) / chunks) - 1;
            const mid = (lo + hi) / 2;
            let pick = null;
            for (const e of ent) {
              if (e.k < lo || e.k > hi) continue;
              if (!pick || Math.abs(e.k - mid) < Math.abs(pick.k - mid)) pick = e;
            }
            if (!pick) continue;
            const { a, b } = pick;
            const pa = addPortal(a), pb = addPortal(b);
            const f = stepCost(g, a, b, cross, waterCost, climbCost), w = stepCost(g, a, b, cross, 1, climbCost);
            edges.push([pa, pb, f.c, w.c, f.len, w.len, 1]);
            if (g.link[b * 8 + back] === a) {
              const f2 = stepCost(g, b, a, back, waterCost, climbCost), w2 = stepCost(g, b, a, back, 1, climbCost);
              edges.push([pb, pa, f2.c, w2.c, f2.len, w2.len, 1]);
            }
          }
        }
      }
    }
  }
  const interCount = edges.length;

  // intra-cluster portal-to-portal costs (dry and water walking), then drop dominated edges
  const byCluster = new Map();
  portals.forEach((p, id) => { if (!byCluster.has(p.key)) byCluster.set(p.key, []); byCluster.get(p.key).push(id); });
  const S = g.zq.length;
  const dist = new Float64Array(S).fill(Infinity), yd = new Float64Array(S), done = new Uint8Array(S);
  let intraRaw = 0, intraKept = 0, expanded = 0;
  for (const [key, ids] of byCluster) {
    if (ids.length < 2) continue;
    const [cx, cy] = key.split(':').map(Number);
    const inCluster = clusterTest(g, cx, cy);
    const P = ids.length;
    const res = [new Float64Array(P * P).fill(Infinity), new Float64Array(P * P).fill(Infinity)];
    const yds = [new Float64Array(P * P), new Float64Array(P * P)];
    const slot = new Map(ids.map((id, k) => [portals[id].s, k]));
    for (let mode = 0; mode < 2; mode++) {
      const wm = mode === 0 ? waterCost : 1;
      for (let k = 0; k < P; k++) {
        const touched = [];
        const h = new MinHeap();
        const src = portals[ids[k]].s;
        dist[src] = 0; yd[src] = 0; touched.push(src); h.push(0, src);
        let left = P;
        while (h.size) {
          const s = h.pop();
          if (done[s]) continue;
          done[s] = 1; expanded++;
          const sl = slot.get(s);
          if (sl !== undefined) {
            res[mode][k * P + sl] = dist[s]; yds[mode][k * P + sl] = yd[s];
            if (--left === 0) break;
          }
          for (let d = 0; d < 8; d++) {
            const t = g.link[s * 8 + d];
            if (t < 0 || done[t] || !inCluster(t)) continue;
            const { c, len } = stepCost(g, s, t, d, wm, climbCost);
            const ng = dist[s] + c;
            if (ng < dist[t]) {
              if (dist[t] === Infinity) touched.push(t);
              dist[t] = ng; yd[t] = yd[s] + len; h.push(ng, t);
            }
          }
        }
        for (const s of touched) { dist[s] = Infinity; done[s] = 0; }
      }
    }
    // greedy t-spanner over the portal pairs (both cost modes): keep a pair's edge only when the
    // edges kept so far cannot already do it within `stretch` x its true cost (+0.5 yd)
    const pairs = [];
    for (let a = 0; a < P; a++) for (let b = 0; b < P; b++) if (a !== b && res[0][a * P + b] < Infinity) pairs.push([a, b]);
    intraRaw += pairs.length;
    pairs.sort((x, y) => res[0][x[0] * P + x[1]] - res[0][y[0] * P + y[1]]);
    const out = [[], []];
    for (let a = 0; a < P; a++) { out[0].push([]); out[1].push([]); }
    const spDist = (m, a, b, limit) => {
      const d = new Float64Array(P).fill(Infinity), dn = new Uint8Array(P);
      d[a] = 0;
      for (;;) {
        let u = -1;
        for (let v = 0; v < P; v++) if (!dn[v] && d[v] < Infinity && (u < 0 || d[v] < d[u])) u = v;
        if (u < 0 || d[u] > limit) return Infinity;
        if (u === b) return d[u];
        dn[u] = 1;
        for (const [v, c] of out[m][u]) if (d[u] + c < d[v]) d[v] = d[u] + c;
      }
    };
    for (const [a, b] of pairs) {
      let need = opts.pruneEdges === false;
      for (let m = 0; m < 2 && !need; m++) {
        const c = res[m][a * P + b];
        const lim = c * stretch + 0.5;
        if (spDist(m, a, b, lim) > lim) need = true;
      }
      if (!need) continue;
      intraKept++;
      out[0][a].push([b, res[0][a * P + b]]); out[1][a].push([b, res[1][a * P + b]]);
      edges.push([ids[a], ids[b], res[0][a * P + b], res[1][a * P + b], yds[0][a * P + b], yds[1][a * P + b], 0]);
    }
  }

  // renumber portals cluster by cluster (row-major cells inside) and sort edges by (from, to):
  // ids and costs of neighbouring records then repeat or step, which deflate packs far better
  const order = portals.map((p, k) => k).sort((a, b) => {
    const p = portals[a], q = portals[b];
    return (p.cy - q.cy) || (p.cx - q.cx) || (p.j - q.j) || (p.i - q.i) || (p.l - q.l);
  });
  const newId = new Int32Array(portals.length);
  order.forEach((k, n) => { newId[k] = n; });
  portals.splice(0, portals.length, ...order.map(k => portals[k]));
  for (const e of edges) { e[0] = newId[e[0]]; e[1] = newId[e[1]]; }
  edges.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));

  const pb = Buffer.alloc(4 + portals.length * 9);
  pb.writeUInt8(1, 0); pb.writeUIntLE(portals.length, 1, 3);
  portals.forEach((p, k) => {
    const o = 4 + k * 9;
    pb.writeInt16LE(p.cx, o); pb.writeInt16LE(p.cy, o + 2);
    pb.writeUInt16LE(p.i, o + 4); pb.writeUInt16LE(p.j, o + 6); pb.writeUInt8(p.l, o + 8);
  });
  const eb = Buffer.alloc(4 + edges.length * 19);
  eb.writeUInt8(1, 0); eb.writeUIntLE(edges.length, 1, 3);
  const q = (v) => Math.min(0xffffff, Math.round(v * 4));
  edges.forEach((e, k) => {
    const o = 4 + k * 19;
    eb.writeUIntLE(e[0], o, 3); eb.writeUIntLE(e[1], o + 3, 3);
    eb.writeUIntLE(q(e[2]), o + 6, 3); eb.writeUIntLE(q(e[3]), o + 9, 3);
    eb.writeUIntLE(q(e[4]), o + 12, 3); eb.writeUIntLE(q(e[5]), o + 15, 3);
    eb.writeUInt8(e[6], o + 18);
  });
  return {
    portals: pb, edges: eb,
    stats: { portals: portals.length, edges: edges.length, interEdges: interCount, intraEdgesRaw: intraRaw, intraEdges: intraKept, entrances: runCount, smallEntrancesSkipped: skippedSmall, intraExpanded: expanded },
  };
}

function compress(buf, encoding) {
  if (encoding === 'raw') return { str: buf.toString('latin1'), zbytes: buf.length };
  const z = encoding === 'b64deflate' ? zlib.deflateRawSync(buf, { level: 9 }) : zlib.deflateSync(buf, { level: 9 });
  return { str: z.toString('base64'), zbytes: z.length };
}

module.exports = { encodeRegion, buildCoarse, entrances, clusterTest, compress, clusterRange, stepCost, colIndex, layerOf, MinHeap };
