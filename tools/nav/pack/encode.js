'use strict';
// encode.js - fine regions and the coarse HPA* portal graph in Core/NavEngine.lua's binary schema
// (see the header comment of Core/NavEngine.lua: FINE REGION, SPAN FLAGS, COARSE PORTALS, COARSE EDGES v1 / v2).

const zlib = require('zlib');
const G = require('./grid');
const { F, EF, makeProfile, stepCost, stepFlags, isRoadSpan } = require('./cost');

const { DX, DY } = G;
const RISK = EF.HOSTILE_A | EF.HOSTILE_H | EF.DROP;
const HOST = F.HOSTILE_A | F.HOSTILE_H;

// cluster indices that have cells, row-major
function clusterList(g) {
  const out = [];
  for (let ci = 0; ci < g.CW * g.CH; ci++) if (g.cN[ci]) out.push(ci);
  return out;
}
const clusterKey = (g, ci) => { const [cx, cy] = G.clusterXY(g, ci); return cx + ':' + cy; };
const layerOf = G.layerOf;

// ---------------------------------------------------------------------------
//  Fine regions
// ---------------------------------------------------------------------------
// Columns whose span blocks are byte-identical share one block in the span table (the engine only
// reaches spans through the column table, and its node ids are cell * 16 + layer, never span indices),
// which turns the otherwise incompressible running "first span" counter into repeated entries.
// opts.schema 2 writes the span flags byte (+3); schema 1 keeps it 0.
function encodeRegion(g, ci, opts = {}) {
  const N = g.cN[ci];
  if (!N) return null;
  const dedup = opts.dedup !== false;
  const flagsOn = opts.schema === 2;
  const col = Buffer.alloc(N * N * 4);
  const blocks = [];
  const dict = new Map();
  let S = 0, maxL = 0, used = 0;
  const rec = Buffer.alloc(8 * 15);
  const base = g.cBase[ci];
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const c = base + j * N + i;
      const a = g.colStart[c], b = g.colStart[c + 1];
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
        if (flagsOn) rec.writeUInt8(g.flags[s], ro + 3);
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

// horizontal length of the link step s -> t in direction d
function linkH(g, s, t, d) {
  const ia = G.cellInfo(g, g.cell[s], g.sci[s]), ib = G.cellInfo(g, g.cell[t], g.sci[t]);
  return G.stepH(g, ia.ci, ia.i, ia.j, ib.ci, ib.i, ib.j, d);
}

// Crossings between cluster A and its east (axis 0) or north (axis 1) neighbour B, both ways:
// dir 0 = a link from a border span a of A straight across into b in B, dir 1 = a link from a border
// span b of B straight back into a in A (with mixed N the two directions land on different cells).
// pos = position along the border in yards; drop = the link is a one-way drop; hs = hostile flag bits of
// its two spans.
function crossings(g, ciA, ciB, axis) {
  const nA = g.cN[ciA], nB = g.cN[ciB], csA = g.clusterSize / nA, csB = g.clusterSize / nB;
  const cross = axis === 0 ? 0 : 2, back = cross + 4;
  const list = [];
  for (let k = 0; k < nA; k++) {
    const i = axis === 0 ? nA - 1 : k, j = axis === 0 ? k : nA - 1;
    const c = g.cBase[ciA] + j * nA + i;
    for (let a = g.colStart[c]; a < g.colStart[c + 1]; a++) {
      const b = g.link[a * 8 + cross];
      if (b >= 0 && g.sci[b] === ciB) list.push({ pos: (k + 0.5) * csA, a, b, dir: 0, drop: (g.dropDir[a] >> cross) & 1, hs: (g.flags[a] | g.flags[b]) & HOST });
    }
  }
  for (let k = 0; k < nB; k++) {
    const i = axis === 0 ? 0 : k, j = axis === 0 ? k : 0;
    const c = g.cBase[ciB] + j * nB + i;
    for (let b = g.colStart[c]; b < g.colStart[c + 1]; b++) {
      const a = g.link[b * 8 + back];
      if (a >= 0 && g.sci[a] === ciA) list.push({ pos: (k + 0.5) * csB, a, b, dir: 1, drop: (g.dropDir[b] >> back) & 1, hs: (g.flags[a] | g.flags[b]) & HOST });
    }
  }
  list.sort((x, y) => x.pos - y.pos || x.dir - y.dir);
  return list;
}

// Entrances: crossings within (gap + 1) cells of each other whose A ends are within `reach` link steps
// inside A and whose B ends likewise inside B (gaps of a cell or two, layer jitter on slopes); drop
// crossings group only with drop crossings, and hostile-zone crossings only with crossings of the same
// hostility (so a zone on a border never swallows the safe crossings beside it).
// -> [[crossing, ...] sorted by pos, ...]
function entrances(g, ciA, ciB, axis, opts = {}) {
  const gap = opts.gap ?? 2, reach = opts.reach ?? 4;
  const list = crossings(g, ciA, ciB, axis);
  const win = (gap + 1) * g.clusterSize / Math.min(g.cN[ciA], g.cN[ciB]) + 1e-6;
  const near = (from, to, ci) => {
    if (from === to) return true;
    let front = [from];
    const seen = new Set(front);
    for (let step = 0; step < reach; step++) {
      const next = [];
      for (const s of front) {
        for (let d = 0; d < 8; d++) {
          const t = g.link[s * 8 + d];
          if (t < 0 || seen.has(t) || g.sci[t] !== ci) continue;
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
    const X = list[x];
    for (let y = x + 1; y < list.length && list[y].pos - X.pos <= win; y++) {
      const Y = list[y];
      if (X.drop !== Y.drop || X.hs !== Y.hs || find(x) === find(y)) continue;
      if (Y.pos === X.pos && Y.dir === X.dir) continue;
      if ((near(X.a, Y.a, ciA) || near(Y.a, X.a, ciA)) && (near(X.b, Y.b, ciB) || near(Y.b, X.b, ciB))) parent[find(x)] = find(y);
    }
  }
  const groups = new Map();
  list.forEach((e, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(e); });
  return [...groups.values()];
}

// o: { schema, waterCost, climbCost, roadDiscount, maxStepDown, refMountSpeed, maxRun, cellSize, spanner,
//      gap, reach, minPortalComponent, pruneEdges, offmesh: [{ sa, sb, cost, yards, bidir, kind }] }
function buildCoarse(g, o) {
  const schema = o.schema === 2 ? 2 : 1;
  const pk = { schema, waterCost: o.waterCost, climbCost: o.climbCost, roadDiscount: o.roadDiscount ?? 0.9, maxStepDown: o.maxStepDown ?? 6 };
  const profiles = schema === 2
    ? [makeProfile(pk, {}), makeProfile(pk, { mountSpeed: o.refMountSpeed ?? 2 }), makeProfile(pk, { waterWalking: true })]
    : [makeProfile(pk, {}), makeProfile(pk, { waterWalking: true })];
  const M = profiles.length;
  const maxRunYd = (o.maxRun ?? 40) * (o.cellSize ?? g.cs);
  const stretch = o.spanner ?? 1.04;
  const portalOf = new Map();
  const portals = [];   // { s, ci, cx, cy, i, j, l, key }
  const addPortal = (s) => {
    if (portalOf.has(s)) return portalOf.get(s);
    const info = G.cellInfo(g, g.cell[s], g.sci[s]);
    const id = portals.length;
    portals.push({ s, ci: info.ci, cx: info.cx, cy: info.cy, i: info.i, j: info.j, l: layerOf(g, s) });
    portalOf.set(s, id);
    return id;
  };
  // edges: [from, to, c[0..M-1], y[0..M-1], host, flags]
  const edges = [];
  const tmp = { len: 0 };
  const interEdge = (s, t, h) => {
    const c = [], y = [];
    let fl = EF.INTER | stepFlags(pk, g, s, t);
    for (const pf of profiles) { c.push(stepCost(pf, g, s, t, h, tmp)); y.push(tmp.len); }
    if (isRoadSpan(g, t)) fl |= EF.ROAD;
    const host = (g.flags[t] & (F.HOSTILE_A | F.HOSTILE_H)) ? c[0] : 0;
    edges.push([addPortal(s), addPortal(t), c, y, host, schema === 2 ? fl : EF.INTER]);
  };
  let runCount = 0, skippedSmall = 0, dropEntrances = 0;
  // component sizes: entrances on small islands of walkable ground (rooftops, ledges, slivers under a
  // city) get no portal - they cannot carry a useful route
  const minPC = o.minPortalComponent ?? 0;
  const compSize = minPC > 0 ? require('./raster').componentSizes(g) : null;
  const clusters = clusterList(g);
  for (const ci of clusters) {
    const [cx, cy] = G.clusterXY(g, ci);
    for (const axis of [0, 1]) {
      const ciB = G.clusterIndex(g, cx + (axis === 0 ? 1 : 0), cy + (axis === 1 ? 1 : 0));
      if (ciB < 0) continue;
      const cross = axis === 0 ? 0 : 2, back = cross + 4;
      for (const ent of entrances(g, ci, ciB, axis, o)) {
        runCount++;
        if (compSize && compSize[ent[0].a] < minPC && compSize[ent[0].b] < minPC) { skippedSmall++; continue; }
        if (ent[0].drop) dropEntrances++;
        // one portal pair per maxRun cells (in yards of the default cell) of border extent, at the crossing
        // nearest each chunk's middle, for each direction present
        const p0 = ent[0].pos, p1 = ent[ent.length - 1].pos;
        const chunks = Math.max(1, Math.ceil((p1 - p0 + 1e-6) / maxRunYd));
        for (let q = 0; q < chunks; q++) {
          const lo = p0 + q * (p1 - p0) / chunks, hi = p0 + (q + 1) * (p1 - p0) / chunks;
          const mid = (lo + hi) / 2;
          const inChunk = (e) => (e.pos >= lo - 1e-6 && (e.pos < hi - 1e-6 || q === chunks - 1));
          let fwd = null, rev = null;
          for (const e of ent) {
            if (!inChunk(e)) continue;
            if (e.dir === 0) { if (!fwd || Math.abs(e.pos - mid) < Math.abs(fwd.pos - mid)) fwd = e; }
            else if (!rev || Math.abs(e.pos - mid) < Math.abs(rev.pos - mid)) rev = e;
          }
          if (fwd) {
            interEdge(fwd.a, fwd.b, linkH(g, fwd.a, fwd.b, cross));
            // prefer the exact reverse of the forward crossing (no extra portals), else a reverse crossing
            // sharing one of its spans (one extra portal; mixed N lands the way back on another cell)
            if (g.link[fwd.b * 8 + back] === fwd.a) rev = { a: fwd.a, b: fwd.b };
            else {
              let share = null;
              for (const e of ent) {
                if (e.dir !== 1 || (e.a !== fwd.a && e.b !== fwd.b)) continue;
                if (!share || Math.abs(e.pos - mid) < Math.abs(share.pos - mid)) share = e;
              }
              if (share) rev = share;
            }
          }
          if (rev) interEdge(rev.b, rev.a, linkH(g, rev.b, rev.a, back));
        }
      }
    }
  }
  const interCount = edges.length;

  // off-mesh endpoints are portals; links inside one cluster are followed by the intra searches
  const arcsFrom = new Map();
  let offmeshPortals = 0;
  for (const L of o.offmesh || []) {
    if (L.sa < 0 || L.sb < 0) continue;
    addPortal(L.sa); addPortal(L.sb); offmeshPortals += 2;
    if (g.sci[L.sa] !== g.sci[L.sb]) continue;
    const add = (f, t) => { if (!arcsFrom.has(f)) arcsFrom.set(f, []); arcsFrom.get(f).push({ to: t, cost: L.cost, yards: L.yards, kind: L.kind }); };
    add(L.sa, L.sb);
    if (L.bidir) add(L.sb, L.sa);
  }

  // intra-cluster portal-to-portal paths per reference profile (+ hostile / drop avoiding variants)
  const byCluster = new Map();
  portals.forEach((p, id) => { if (!byCluster.has(p.ci)) byCluster.set(p.ci, []); byCluster.get(p.ci).push(id); });
  const S = g.zq.length;
  const dist = new Float64Array(S).fill(Infinity), yd = new Float64Array(S), done = new Uint8Array(S);
  const efl = new Uint8Array(S), road = new Float64Array(S), host = new Float64Array(S);
  let intraRaw = 0, intraKept = 0, expanded = 0, variantEdges = 0;
  // Dijkstra inside cluster ci from span src with profile pf, skipping steps that touch `avoid` bits;
  // fills out[k] for portal slots: { c, y, fl, road, host }
  const search = (ci, src, pf, avoid, slot, P, out) => {
    const touched = [src];
    const h = new MinHeap();
    const cs = g.clusterSize / g.cN[ci], csD = cs * Math.SQRT2;
    dist[src] = 0; yd[src] = 0; efl[src] = 0; road[src] = 0; host[src] = 0; h.push(0, src);
    let left = P;
    while (h.size) {
      const s = h.pop();
      if (done[s]) continue;
      done[s] = 1; expanded++;
      const sl = slot.get(s);
      if (sl !== undefined) {
        out[sl] = { c: dist[s], y: yd[s], fl: efl[s], road: road[s], host: host[s] };
        if (--left === 0) break;
      }
      for (let d = 0; d < 8; d++) {
        const t = g.link[s * 8 + d];
        if (t < 0 || done[t] || g.sci[t] !== ci) continue;
        const sf = stepFlags(pk, g, s, t);
        if (sf & avoid) continue;
        const c = stepCost(pf, g, s, t, d & 1 ? csD : cs, tmp);
        if (c === Infinity) continue;
        const ng = dist[s] + c;
        if (ng < dist[t]) {
          if (dist[t] === Infinity) touched.push(t);
          dist[t] = ng; yd[t] = yd[s] + tmp.len; efl[t] = efl[s] | sf;
          road[t] = road[s] + (isRoadSpan(g, t) ? tmp.len : 0);
          host[t] = host[s] + ((g.flags[t] & (F.HOSTILE_A | F.HOSTILE_H)) ? c : 0);
          h.push(ng, t);
        }
      }
      const arcs = arcsFrom.get(s);
      if (arcs) {
        for (const A of arcs) {
          const t = A.to;
          if (done[t]) continue;
          const sf = A.kind === 2 ? EF.DROP : EF.ELEVATOR;
          if (sf & avoid) continue;
          if (A.kind === 2 && pf.noDrops) continue;
          const ng = dist[s] + A.cost;
          if (ng < dist[t]) {
            if (dist[t] === Infinity) touched.push(t);
            dist[t] = ng; yd[t] = yd[s] + A.yards; efl[t] = efl[s] | sf; road[t] = road[s]; host[t] = host[s];
            h.push(ng, t);
          }
        }
      }
    }
    for (const s of touched) { dist[s] = Infinity; done[s] = 0; }
  };
  const flagsOf = (outs, q) => {
    let fl = 0;
    for (const r of outs) {
      const x = r[q];
      if (!x) continue;
      fl |= x.fl;
      if (x.y > 0 && x.road * 2 >= x.y) fl |= EF.ROAD;
    }
    return fl;
  };
  for (const [ci, ids] of byCluster) {
    if (ids.length < 2) continue;
    const P = ids.length;
    const slot = new Map(ids.map((id, k) => [portals[id].s, k]));
    const cand = [];   // [a, b, c[], y[], host, fl]
    for (let k = 0; k < P; k++) {
      const src = portals[ids[k]].s;
      const base = profiles.map((pf) => { const out = new Array(P); search(ci, src, pf, 0, slot, P, out); return out; });
      const baseFl = new Uint8Array(P);
      for (let q = 0; q < P; q++) {
        if (q === k || !base[0][q] || base.some(r => !r[q])) continue;
        baseFl[q] = flagsOf(base, q);
        cand.push([k, q, base.map(r => r[q].c), base.map(r => r[q].y), base[0][q].host, baseFl[q]]);
      }
      if (schema !== 2) continue;
      for (const bit of [EF.HOSTILE_A, EF.HOSTILE_H, EF.DROP]) {
        let need = false;
        for (let q = 0; q < P; q++) if (baseFl[q] & bit) { need = true; break; }
        if (!need) continue;
        const vr = profiles.map((pf) => { const out = new Array(P); search(ci, src, pf, bit, slot, P, out); return out; });
        for (let q = 0; q < P; q++) {
          if (q === k || !(baseFl[q] & bit) || vr.some(r => !r[q])) continue;
          const fl = flagsOf(vr, q);
          if (fl & bit) continue;
          cand.push([k, q, vr.map(r => r[q].c), vr.map(r => r[q].y), vr[0][q].host, fl]);
          variantEdges++;
        }
      }
    }
    intraRaw += cand.length;
    // greedy t-spanner: keep an edge only when the kept edges with no more risk (hostile / drop bits)
    // cannot already do it within `stretch` x its cost (+0.5 yd) in every reference profile
    cand.sort((x, y) => x[2][0] - y[2][0]);
    const out = [];
    for (let a = 0; a < P; a++) out.push([]);
    const spDist = (m, a, b, limit, risk) => {
      const d = new Float64Array(P).fill(Infinity), dn = new Uint8Array(P);
      d[a] = 0;
      for (;;) {
        let u = -1;
        for (let v = 0; v < P; v++) if (!dn[v] && d[v] < Infinity && (u < 0 || d[v] < d[u])) u = v;
        if (u < 0 || d[u] > limit) return Infinity;
        if (u === b) return d[u];
        dn[u] = 1;
        for (const e of out[u]) if (!(e[2] & ~risk) && d[u] + e[1][m] < d[e[0]]) d[e[0]] = d[u] + e[1][m];
      }
    };
    for (const e of cand) {
      const [a, b, c] = e;
      const risk = e[5] & RISK;
      let need = o.pruneEdges === false;
      for (let m = 0; m < M && !need; m++) {
        const lim = c[m] * stretch + 0.5;
        if (spDist(m, a, b, lim, risk) > lim) need = true;
      }
      if (!need) continue;
      intraKept++;
      out[a].push([b, c, risk]);
      edges.push([ids[a], ids[b], c, e[3], e[4], schema === 2 ? e[5] & ~EF.INTER : 0]);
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
  const sorted = order.map(k => portals[k]);
  for (const e of edges) { e[0] = newId[e[0]]; e[1] = newId[e[1]]; }
  edges.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2][0] - b[2][0]));

  const pb = Buffer.alloc(4 + sorted.length * 9);
  pb.writeUInt8(1, 0); pb.writeUIntLE(sorted.length, 1, 3);
  sorted.forEach((p, k) => {
    const off = 4 + k * 9;
    pb.writeInt16LE(p.cx, off); pb.writeInt16LE(p.cy, off + 2);
    pb.writeUInt16LE(p.i, off + 4); pb.writeUInt16LE(p.j, off + 6); pb.writeUInt8(p.l, off + 8);
  });
  const q4 = (v) => Math.min(0xffffff, Math.max(0, Math.round(v * 4)));
  let eb;
  const flagCount = {};
  if (schema === 2) {
    eb = Buffer.alloc(4 + edges.length * 28);
    eb.writeUInt8(2, 0); eb.writeUIntLE(edges.length, 1, 3);
    edges.forEach((e, k) => {
      const off = 4 + k * 28;
      eb.writeUIntLE(e[0], off, 3); eb.writeUIntLE(e[1], off + 3, 3);
      eb.writeUIntLE(q4(e[2][0]), off + 6, 3); eb.writeUIntLE(q4(e[2][1]), off + 9, 3); eb.writeUIntLE(q4(e[2][2]), off + 12, 3);
      eb.writeUIntLE(q4(e[3][0]), off + 15, 3); eb.writeUIntLE(q4(e[3][1]), off + 18, 3); eb.writeUIntLE(q4(e[3][2]), off + 21, 3);
      eb.writeUIntLE(q4(e[4]), off + 24, 3);
      eb.writeUInt8(e[5], off + 27);
      for (const [name, bit] of Object.entries(EF)) if (e[5] & bit) flagCount[name] = (flagCount[name] || 0) + 1;
    });
  } else {
    eb = Buffer.alloc(4 + edges.length * 19);
    eb.writeUInt8(1, 0); eb.writeUIntLE(edges.length, 1, 3);
    edges.forEach((e, k) => {
      const off = 4 + k * 19;
      eb.writeUIntLE(e[0], off, 3); eb.writeUIntLE(e[1], off + 3, 3);
      eb.writeUIntLE(q4(e[2][0]), off + 6, 3); eb.writeUIntLE(q4(e[2][1]), off + 9, 3);
      eb.writeUIntLE(q4(e[3][0]), off + 12, 3); eb.writeUIntLE(q4(e[3][1]), off + 15, 3);
      eb.writeUInt8(e[5] & 1, off + 18);
    });
  }
  return {
    portals: pb, edges: eb, portalList: sorted, portalOf: (s) => (portalOf.has(s) ? newId[portalOf.get(s)] : -1),
    stats: { portals: sorted.length, edges: edges.length, interEdges: interCount, intraEdgesRaw: intraRaw, intraEdges: intraKept, variantEdges, entrances: runCount, dropEntrances, smallEntrancesSkipped: skippedSmall, offmeshPortals, intraExpanded: expanded, edgeVersion: schema === 2 ? 2 : 1, edgeFlags: flagCount },
  };
}

function compress(buf, encoding) {
  if (encoding === 'raw') return { str: buf.toString('latin1'), zbytes: buf.length };
  const z = encoding === 'b64deflate' ? zlib.deflateRawSync(buf, { level: 9 }) : zlib.deflateSync(buf, { level: 9 });
  return { str: z.toString('base64'), zbytes: z.length };
}

module.exports = { encodeRegion, buildCoarse, entrances, crossings, compress, clusterList, clusterKey, layerOf, MinHeap, linkH };
