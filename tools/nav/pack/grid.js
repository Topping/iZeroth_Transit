'use strict';
// grid.js - geometry of the packed multi-resolution grid (raster.js output), mirroring Core/NavEngine.lua:
// clusters of clusterSize yards, cluster (cx, cy) holds its own N x N cells (N may differ per cluster),
// a cell is identified by a global cell id = cBase[ci] + j * N + i, ci = (cy - cy0) * CW + (cx - cx0).
// Border steps into a cluster of another N land on E.CrossCell (crossAxis below).

const DX = [1, 1, 0, -1, -1, -1, 0, 1];
const DY = [0, 1, 1, 1, 0, -1, -1, -1];
const SQRT2 = Math.SQRT2;

// one axis of a border crossing from a grid of n cells into one of nb cells (NavEngine crossAxis)
function crossAxis(c, n, nb) {
  if (c < 0) return nb - 1;
  if (c >= n) return 0;
  if (n === nb) return c;
  const v = Math.floor((c + 0.5) * nb / n);
  return v < 0 ? 0 : v > nb - 1 ? nb - 1 : v;
}

function clusterIndex(g, cx, cy) {
  const x = cx - g.cx0, y = cy - g.cy0;
  if (x < 0 || y < 0 || x >= g.CW || y >= g.CH) return -1;
  const ci = y * g.CW + x;
  return g.cN[ci] ? ci : -1;
}
const clusterXY = (g, ci) => [g.cx0 + ci % g.CW, g.cy0 + Math.floor(ci / g.CW)];

// cluster index of a global cell id (binary search over cBase)
function clusterOfCell(g, c) {
  let lo = 0, hi = g.CW * g.CH - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (g.cBase[mid] <= c) lo = mid; else hi = mid - 1;
  }
  while (lo > 0 && !g.cN[lo]) lo--;
  return lo;
}

// -> { ci, cx, cy, n, cs, i, j }
function cellInfo(g, c, ci = clusterOfCell(g, c)) {
  const n = g.cN[ci], local = c - g.cBase[ci];
  const i = local % n, j = (local - i) / n;
  const [cx, cy] = clusterXY(g, ci);
  return { ci, cx, cy, n, cs: g.clusterSize / n, i, j };
}

function cellCentre(g, ci, i, j) {
  const [cx, cy] = clusterXY(g, ci);
  const cs = g.clusterSize / g.cN[ci];
  return [g.ox + cx * g.clusterSize + (i + 0.5) * cs, g.oy + cy * g.clusterSize + (j + 0.5) * cs];
}

// neighbour cell of (ci, i, j) in direction d -> [ci2, i2, j2] or null
function neighbour(g, ci, i, j, d) {
  const n = g.cN[ci];
  const ui = i + DX[d], uj = j + DY[d];
  if (ui >= 0 && uj >= 0 && ui < n && uj < n) return [ci, ui, uj];
  const [cx, cy] = clusterXY(g, ci);
  const ci2 = clusterIndex(g, cx + (ui < 0 ? -1 : ui >= n ? 1 : 0), cy + (uj < 0 ? -1 : uj >= n ? 1 : 0));
  if (ci2 < 0) return null;
  const n2 = g.cN[ci2];
  return [ci2, crossAxis(ui, n, n2), crossAxis(uj, n, n2)];
}

// horizontal length of a link step (engine rule: cell or cell * sqrt2 in one grid, else centre distance)
function stepH(g, ciA, iA, jA, ciB, iB, jB, d) {
  const nA = g.cN[ciA], nB = g.cN[ciB];
  if (nA === nB) return d & 1 ? g.clusterSize / nA * SQRT2 : g.clusterSize / nA;
  const [ax, ay] = cellCentre(g, ciA, iA, jA), [bx, by] = cellCentre(g, ciB, iB, jB);
  return Math.hypot(bx - ax, by - ay);
}

// global cell id at world (x, y), -1 outside the grid
function cellAt(g, x, y) {
  const cx = Math.floor((x - g.ox) / g.clusterSize), cy = Math.floor((y - g.oy) / g.clusterSize);
  const ci = clusterIndex(g, cx, cy);
  if (ci < 0) return -1;
  const n = g.cN[ci], cs = g.clusterSize / n;
  const i = Math.min(n - 1, Math.floor((x - g.ox - cx * g.clusterSize) / cs));
  const j = Math.min(n - 1, Math.floor((y - g.oy - cy * g.clusterSize) / cs));
  return g.cBase[ci] + j * n + i;
}

const layerOf = (g, s) => s - g.colStart[g.cell[s]];

// world centre + span info of span s
function spanInfo(g, s) {
  const ci = g.sci[s], info = cellInfo(g, g.cell[s], ci);
  const [x, y] = cellCentre(g, ci, info.i, info.j);
  return Object.assign(info, { x, y, z: g.zq[s] / 4, l: layerOf(g, s), surf: g.surf[s], flags: g.flags[s] });
}

module.exports = { DX, DY, crossAxis, clusterIndex, clusterXY, clusterOfCell, cellInfo, cellCentre, neighbour, stepH, cellAt, layerOf, spanInfo };
