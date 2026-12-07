'use strict';
// refsearch.js - reference Dijkstra over a packed grid (raster.js output, mixed N) with Core/NavEngine.lua's
// step-cost model (cost.js). Ground truth for tests and benchmarks (not used by the packer itself).

const { linkH } = require('./encode');
const { Heap } = require('../../lib/heap');
const { makeProfile, stepCost } = require('./cost');
const G = require('./grid');

// span nearest to world (x, y, z) in its own column (z omitted -> layer 0); -1 when the column is empty
function spanAt(g, x, y, z) {
  const c = G.cellAt(g, x, y);
  if (c < 0) return -1;
  let best = -1, bd = Infinity;
  for (let s = g.colStart[c]; s < g.colStart[c + 1]; s++) {
    if (z === undefined) return s;
    const d = Math.abs(g.zq[s] / 4 - z);
    if (d < bd) { bd = d; best = s; }
  }
  return best;
}

// Core/NavEngine.lua's snap: rings of the query cluster's own grid, nearest by (cells^2 + (dz / cell)^2)
function snap(g, x, y, z, cells = 6) {
  const cx = Math.floor((x - g.ox) / g.clusterSize), cy = Math.floor((y - g.oy) / g.clusterSize);
  const ciq = G.clusterIndex(g, cx, cy);
  const n = ciq >= 0 ? g.cN[ciq] : g.defN, cs = g.clusterSize / n;
  const gi0 = Math.floor((x - g.ox) / cs), gj0 = Math.floor((y - g.oy) / cs);
  let best = -1, bestD = Infinity;
  for (let rad = 0; rad <= cells; rad++) {
    for (let di = -rad; di <= rad; di++) {
      for (let dj = -rad; dj <= rad; dj++) {
        if (Math.abs(di) !== rad && Math.abs(dj) !== rad) continue;
        const gi = gi0 + di, gj = gj0 + dj;
        const ccx = Math.floor(gi / n), ccy = Math.floor(gj / n);
        const ci = G.clusterIndex(g, ccx, ccy);
        if (ci < 0) continue;
        const rn = g.cN[ci];
        let i = gi - ccx * n, j = gj - ccy * n;
        if (rn !== n) { i = G.crossAxis(i, n, rn); j = G.crossAxis(j, n, rn); }
        const c = g.cBase[ci] + j * rn + i;
        if (g.colStart[c] === g.colStart[c + 1]) continue;
        let s = g.colStart[c];
        if (z !== undefined) {
          for (let t = s + 1; t < g.colStart[c + 1]; t++) if (Math.abs(g.zq[t] / 4 - z) < Math.abs(g.zq[s] / 4 - z)) s = t;
        }
        let d = di * di + dj * dj;
        if (z !== undefined) { const dz = (g.zq[s] / 4 - z) / cs; d += dz * dz; }
        if (d < bestD) { bestD = d; best = s; }
      }
    }
    if (best >= 0 && bestD <= (rad + 1) * (rad + 1)) return best;
  }
  return best;
}

// pk: pack header ({ schema, waterCost, climbCost, roadDiscount, maxStepDown }; default schema 1, waterCost 4)
// opts: engine Find opts (cost.js makeProfile) + { goal, offmesh: [{ sa, sb, cost, yards, bidir, kind }] };
// legacy { waterMul, dryOnly } still accepted -> { dist, yards, prev } (Float64Array / Int32Array)
function dijkstra(g, src, opts = {}, pk = null) {
  const head = Object.assign({ schema: 1, waterCost: 4, climbCost: 1, roadDiscount: 0.9, maxStepDown: 6 }, pk || {});
  if (opts.waterMul !== undefined) head.waterCost = opts.waterMul;
  if (opts.climbCost !== undefined) head.climbCost = opts.climbCost;
  const pf = makeProfile(head, opts);
  const arcs = new Map();
  for (const L of opts.offmesh || []) {
    if (L.sa < 0 || L.sb < 0) continue;
    const add = (f, t) => { if (!arcs.has(f)) arcs.set(f, []); arcs.get(f).push(L.kind === 2 ? Object.assign({ to: t }, L) : { to: t, cost: L.cost, yards: L.yards, kind: L.kind }); };
    add(L.sa, L.sb);
    if (L.bidir) add(L.sb, L.sa);
  }
  const S = g.zq.length;
  const dist = new Float64Array(S).fill(Infinity), yards = new Float64Array(S), prev = new Int32Array(S).fill(-1);
  const done = new Uint8Array(S);
  const h = new Heap();
  const tmp = { len: 0 };
  dist[src] = 0; h.push(0, src);
  while (h.size) {
    const s = h.popNode();
    if (done[s]) continue;
    done[s] = 1;
    if (s === opts.goal) break;
    for (let d = 0; d < 8; d++) {
      const t = g.link[s * 8 + d];
      if (t < 0 || done[t] || (opts.dryOnly && g.surf[t] === 2)) continue;
      const c = stepCost(pf, g, s, t, g.sci[s] === g.sci[t] ? (d & 1 ? g.clusterSize / g.cN[g.sci[s]] * Math.SQRT2 : g.clusterSize / g.cN[g.sci[s]]) : linkH(g, s, t, d), tmp);
      if (c === Infinity) continue;
      if (dist[s] + c < dist[t]) { dist[t] = dist[s] + c; yards[t] = yards[s] + tmp.len; prev[t] = s; h.push(dist[t], t); }
    }
    for (const A of arcs.get(s) || []) {
      if (done[A.to] || (A.kind === 2 && pf.noDrops)) continue;
      if (dist[s] + A.cost < dist[A.to]) { dist[A.to] = dist[s] + A.cost; yards[A.to] = yards[s] + A.yards; prev[A.to] = s; h.push(dist[A.to], A.to); }
    }
  }
  return { dist, yards, prev };
}

module.exports = { spanAt, snap, dijkstra };
