'use strict';
// refsearch.js - reference Dijkstra over a packed grid (raster.js output) with Core/NavEngine.lua's
// step-cost model. Ground truth for tests and benchmarks (not used by the packer itself).

const { MinHeap, stepCost } = require('./encode');

// span nearest to world (x, y, z) in its own column (z omitted -> layer 0); -1 when the column is empty
function spanAt(g, x, y, z) {
  const gi = Math.floor((x - g.ox) / g.cs), gj = Math.floor((y - g.oy) / g.cs);
  const i = gi - g.gi0, j = gj - g.gj0;
  if (i < 0 || j < 0 || i >= g.W || j >= g.H) return -1;
  const c = j * g.W + i;
  let best = -1, bd = Infinity;
  for (let s = g.colStart[c]; s < g.colStart[c + 1]; s++) {
    if (z === undefined) return s;
    const d = Math.abs(g.zq[s] / 4 - z);
    if (d < bd) { bd = d; best = s; }
  }
  return best;
}

// Core/NavEngine.lua's snap: nearest walkable span by (cells^2 + (dz / cell)^2), rings out to `cells`
function snap(g, x, y, z, cells = 6) {
  const gi0 = Math.floor((x - g.ox) / g.cs), gj0 = Math.floor((y - g.oy) / g.cs);
  let best = -1, bestD = Infinity;
  for (let rad = 0; rad <= cells; rad++) {
    for (let di = -rad; di <= rad; di++) {
      for (let dj = -rad; dj <= rad; dj++) {
        if (Math.abs(di) !== rad && Math.abs(dj) !== rad) continue;
        const i = gi0 + di - g.gi0, j = gj0 + dj - g.gj0;
        if (i < 0 || j < 0 || i >= g.W || j >= g.H) continue;
        const c = j * g.W + i;
        if (g.colStart[c] === g.colStart[c + 1]) continue;
        let s = g.colStart[c];
        if (z !== undefined) {
          for (let t = s + 1; t < g.colStart[c + 1]; t++) if (Math.abs(g.zq[t] / 4 - z) < Math.abs(g.zq[s] / 4 - z)) s = t;
        }
        let d = di * di + dj * dj;
        if (z !== undefined) { const dz = (g.zq[s] / 4 - z) / g.cs; d += dz * dz; }
        if (d < bestD) { bestD = d; best = s; }
      }
    }
    if (best >= 0 && bestD <= (rad + 1) * (rad + 1)) return best;
  }
  return best;
}

// opts: { waterMul = 4, climbCost = 1, dryOnly = false, goal } -> { dist, yards, prev } (Float64Array / Int32Array)
function dijkstra(g, src, opts = {}) {
  const wm = opts.waterMul ?? 4, climb = opts.climbCost ?? 1;
  const S = g.zq.length;
  const dist = new Float64Array(S).fill(Infinity), yards = new Float64Array(S), prev = new Int32Array(S).fill(-1);
  const done = new Uint8Array(S);
  const h = new MinHeap();
  dist[src] = 0; h.push(0, src);
  while (h.size) {
    const s = h.pop();
    if (done[s]) continue;
    done[s] = 1;
    if (s === opts.goal) break;
    for (let d = 0; d < 8; d++) {
      const t = g.link[s * 8 + d];
      if (t < 0 || done[t] || (opts.dryOnly && g.surf[t] === 2)) continue;
      const { c, len } = stepCost(g, s, t, d, wm, climb);
      if (dist[s] + c < dist[t]) { dist[t] = dist[s] + c; yards[t] = yards[s] + len; prev[t] = s; h.push(dist[t], t); }
    }
  }
  return { dist, yards, prev };
}

module.exports = { spanAt, snap, dijkstra };
