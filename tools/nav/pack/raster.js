'use strict';
// raster.js - samples Detour polygon surfaces into Core/NavEngine.lua's fine layer: a multi-floor cell grid
// whose clusters may each use their own N (schema 2 `clusterN`; schema 1 = one N everywhere).
//
// 1. Clusters are processed one row at a time (bounded memory on whole continents). Every walkable
//    (ground, steep ground, WMO indoor ground = area 12) or water polygon's detail triangles are
//    point-sampled at five points per cell (centre + four quarter points) of the cluster's own grid.
// 2. The samples of a column are sorted by z and grouped into layers: neighbouring samples merge when
//    they are within `layerGap` yards, or within a slope allowance and on the same / adjacent polygons.
//    Each layer becomes one span: z (centre samples preferred), surface (ground unless water samples
//    dominate), indoor (most samples from area-12 polygons) and the set of source polygons (CSR).
//    Ground lying under a water surface is marked water.
// 3. Spans link to neighbouring columns only when their source polygons are the same, adjacent, or
//    share an adjacent polygon (Detour polygons are convex, so that is a real walkable connection) and
//    the height step fits the slope allowance; bridges never link to the water under them. Diagonals
//    need both orthogonal side links (corner clear), or a shared / edge-adjacent polygon. Border cells
//    link into the neighbouring cluster's column given by the engine's CrossCell rule (mixed N).
//    Polygons too thin for any sample point get one sample at their centroid.
// 4. Components smaller than `minComponent` spans are dropped (rock tops, roof slivers), columns are
//    ordered so layer 0 is the top surface among spans of large components (>= `bigComponent` spans;
//    else the larger component first). Capped at 15. Heights snap to a `zQuant` yard grid.
// 5. (schema 2) addDrops: one-way safe drop links off ledges, stampFlags: F_INDOORS / F_ROAD / F_HOSTILE_*
//    / F_DROP_LAND span flags, snapPoint: off-mesh link endpoints -> spans.

const { forEachTri, AREA, isNavArea } = require('./mmtile');
const G = require('./grid');
const { F } = require('./cost');

const { DX, DY } = G;
const SUB = [[0.5, 0.5], [0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]];
const MAX_LAYERS = 15;

class Growable {
  constructor(Type, cap = 1 << 16) { this.Type = Type; this.a = new Type(cap); this.n = 0; }
  push(v) {
    if (this.n === this.a.length) { const b = new this.Type(this.a.length * 2); b.set(this.a); this.a = b; }
    this.a[this.n++] = v;
  }
  view() { return this.a.subarray(0, this.n); }
  trim() { return this.a.slice(0, this.n); }
}

// closed polygon neighbourhoods as CSR (buildAdjacency(tiles, { csr: true }) or the legacy adj arrays)
function neighbourhoods(adj) {
  if (adj.nbStart) return { nbS: adj.nbStart, nbL: adj.nbList };
  const nbS = new Int32Array(adj.count + 1);
  for (let g = 0; g < adj.count; g++) nbS[g + 1] = nbS[g] + new Set([g, ...adj.adj[g]]).size;
  const nbL = new Int32Array(nbS[adj.count]);
  for (let g = 0; g < adj.count; g++) nbL.set(Int32Array.from(new Set([g, ...adj.adj[g]])).sort(), nbS[g]);
  return { nbS, nbL };
}

// tiles: parsed .mmtile list; adj: buildAdjacency(tiles[, { csr: true }])
// opts: { clusterSize, cellSize, originX, originY, nOf(cx, cy) -> N (default round(clusterSize / cellSize)), ... }
function rasterize(tiles, adj, opts) {
  const size = opts.clusterSize;
  const ox = opts.originX, oy = opts.originY;
  const defN = Math.max(1, Math.round(size / opts.cellSize));
  const nOf = opts.nOf || (() => defN);
  const layerGap = opts.layerGap ?? 2.0;
  const climb = opts.stepClimb ?? 1.6;
  const slope = opts.slopeTan ?? 1.25;
  const minComponent = opts.minComponent ?? 12;
  const bigComponent = opts.bigComponent ?? 2000;
  const { nbS, nbL } = neighbourhoods(adj);
  const hasNb = (a, b) => {
    let lo = nbS[a], hi = nbS[a + 1] - 1;
    while (lo <= hi) { const m = (lo + hi) >> 1, v = nbL[m]; if (v === b) return true; if (v < b) lo = m + 1; else hi = m - 1; }
    return false;
  };
  const meet = (a, b) => {
    let i = nbS[a], j = nbS[b];
    const ie = nbS[a + 1], je = nbS[b + 1];
    while (i < ie && j < je) {
      const x = nbL[i], y = nbL[j];
      if (x === y) return true;
      if (x < y) i++; else j++;
    }
    return false;
  };

  // ---- 0. clusters (only those a tile overlaps get cells)
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const t of tiles) {
    minX = Math.min(minX, t.bmin.x); minY = Math.min(minY, t.bmin.y);
    maxX = Math.max(maxX, t.bmax.x); maxY = Math.max(maxY, t.bmax.y);
  }
  const cx0 = Math.floor((minX - ox) / size), cy0 = Math.floor((minY - oy) / size);
  const CW = Math.floor((maxX - ox) / size) - cx0 + 1, CH = Math.floor((maxY - oy) / size) - cy0 + 1;
  const cN = new Int32Array(CW * CH), cBase = new Int32Array(CW * CH + 1);
  const eps = 0.01;
  for (const t of tiles) {
    for (let cy = Math.floor((t.bmin.y - oy) / size); cy <= Math.floor((t.bmax.y - oy) / size); cy++) {
      for (let cx = Math.floor((t.bmin.x - ox) / size); cx <= Math.floor((t.bmax.x - ox) / size); cx++) {
        const x0 = ox + cx * size, y0 = oy + cy * size;
        if (t.bmax.x <= x0 + eps || t.bmin.x >= x0 + size - eps || t.bmax.y <= y0 + eps || t.bmin.y >= y0 + size - eps) continue;
        const ci = (cy - cy0) * CW + (cx - cx0);
        if (!cN[ci]) cN[ci] = Math.max(1, Math.min(4096, Math.round(nOf(cx, cy))));
      }
    }
  }
  for (let ci = 0; ci < CW * CH; ci++) cBase[ci + 1] = cBase[ci] + cN[ci] * cN[ci];
  const cells = cBase[CW * CH];
  const g = { clusterSize: size, ox, oy, cx0, cy0, CW, CH, cN, cBase, defN };

  // ---- 1 + 2. samples and layers, one cluster row at a time
  const sCell = new Growable(Int32Array), sZ = new Growable(Float32Array), sPoly = new Growable(Int32Array);
  const sMeta = new Growable(Uint8Array);   // bit0 centre sample, bit1 water, bit2 indoor (area 12)
  const rCell = new Growable(Int32Array), rZ = new Growable(Float32Array), rSurf = new Growable(Uint8Array);
  const rInd = new Growable(Uint8Array), rSci = new Growable(Int32Array);
  const pStart = new Growable(Int32Array), pList = new Growable(Int32Array);
  pStart.push(0);
  let slivers = 0, nSamples = 0, nRawSpans = 0;
  let order = new Int32Array(0);
  for (let cy = cy0; cy < cy0 + CH; cy++) {
    const ciRow = (cy - cy0) * CW;
    const rowBase = cBase[ciRow], rowCells = cBase[ciRow + CW] - rowBase;
    if (!rowCells) continue;
    const Y0 = oy + cy * size, Y1 = Y0 + size;
    sCell.n = sZ.n = sPoly.n = sMeta.n = 0;
    const push = (c, z, poly, meta) => { sCell.push(c - rowBase); sZ.push(z); sPoly.push(poly); sMeta.push(meta); };
    tiles.forEach((t, ti) => {
      if (t.bmax.y <= Y0 || t.bmin.y >= Y1) return;
      const base = adj.base[ti];
      t.polys.forEach((P, pi) => {
        if (!P.flags || P.type !== 0 || !isNavArea(P.area)) return;
        const meta = (P.area === AREA.WATER ? 2 : 0) | (P.area === AREA.GROUND_INDOORS ? 4 : 0);
        const gp = base + pi;
        const before = sCell.n;
        let pyMin = Infinity, pyMax = -Infinity;
        forEachTri(t, pi, (ax, ay, az, bx, by, bz, qx, qy, qz) => {
          const tyMin = Math.min(ay, by, qy), tyMax = Math.max(ay, by, qy);
          if (tyMin < pyMin) pyMin = tyMin;
          if (tyMax > pyMax) pyMax = tyMax;
          if (tyMax < Y0 || tyMin >= Y1) return;
          const d = (by - qy) * (ax - qx) + (qx - bx) * (ay - qy);
          if (Math.abs(d) < 1e-9) return;
          const txMin = Math.min(ax, bx, qx), txMax = Math.max(ax, bx, qx);
          const ca = Math.max(cx0, Math.floor((txMin - ox) / size)), cb = Math.min(cx0 + CW - 1, Math.floor((txMax - ox) / size));
          for (let cx = ca; cx <= cb; cx++) {
            const ci = ciRow + cx - cx0, n = cN[ci];
            if (!n) continue;
            const cs = size / n, X0 = ox + cx * size, cb0 = cBase[ci];
            const i0 = Math.max(0, Math.floor((txMin - X0) / cs)), i1 = Math.min(n - 1, Math.floor((txMax - X0) / cs));
            const j0 = Math.max(0, Math.floor((tyMin - Y0) / cs)), j1 = Math.min(n - 1, Math.floor((tyMax - Y0) / cs));
            for (let j = j0; j <= j1; j++) {
              for (let i = i0; i <= i1; i++) {
                for (let k = 0; k < SUB.length; k++) {
                  const px = X0 + (i + SUB[k][0]) * cs, py = Y0 + (j + SUB[k][1]) * cs;
                  const l1 = ((by - qy) * (px - qx) + (qx - bx) * (py - qy)) / d;
                  if (l1 < -1e-6) continue;
                  const l2 = ((qy - ay) * (px - qx) + (ax - qx) * (py - qy)) / d;
                  if (l2 < -1e-6) continue;
                  const l3 = 1 - l1 - l2;
                  if (l3 < -1e-6) continue;
                  push(cb0 + j * n + i, l1 * az + l2 * bz + l3 * qz, gp, (k === 0 ? 1 : 0) | meta);
                }
              }
            }
          }
        });
        // sliver polygon inside this row that no sample point hit: one sample at its centroid
        if (sCell.n === before && pyMin >= Y0 && pyMax < Y1) {
          let x = 0, y = 0, z = 0;
          for (const v of P.verts) { x += t.verts[v * 3]; y += t.verts[v * 3 + 1]; z += t.verts[v * 3 + 2]; }
          x /= P.verts.length; y /= P.verts.length; z /= P.verts.length;
          forEachTri(t, pi, (ax, ay, az, bx, by, bz, qx, qy, qz) => {
            const d = (by - qy) * (ax - qx) + (qx - bx) * (ay - qy);
            if (Math.abs(d) < 1e-9) return;
            const l1 = ((by - qy) * (x - qx) + (qx - bx) * (y - qy)) / d, l2 = ((qy - ay) * (x - qx) + (ax - qx) * (y - qy)) / d;
            if (l1 >= -1e-6 && l2 >= -1e-6 && 1 - l1 - l2 >= -1e-6) z = l1 * az + l2 * bz + (1 - l1 - l2) * qz;
          });
          const c = G.cellAt(g, x, y);
          if (c >= rowBase && c < rowBase + rowCells) { push(c, z, gp, 1 | meta); slivers++; }
        }
      });
    });
    const nS = sCell.n;
    nSamples += nS;
    const cellOf = sCell.view(), zOf = sZ.view(), polyOf = sPoly.view(), metaOf = sMeta.view();
    const cStart = new Int32Array(rowCells + 1);
    for (let k = 0; k < nS; k++) cStart[cellOf[k] + 1]++;
    for (let c = 0; c < rowCells; c++) cStart[c + 1] += cStart[c];
    if (order.length < nS) order = new Int32Array(Math.max(nS, order.length * 2));
    const fill = cStart.slice(0, rowCells);
    for (let k = 0; k < nS; k++) order[fill[cellOf[k]]++] = k;
    const near = (a, b) => a === b || hasNb(a, b);
    for (let ciX = 0; ciX < CW; ciX++) {
      const ci = ciRow + ciX, n = cN[ci];
      if (!n) continue;
      const cs = size / n;
      for (let lc = cBase[ci] - rowBase; lc < cBase[ci + 1] - rowBase; lc++) {
        const a = cStart[lc], b = cStart[lc + 1];
        if (a === b) continue;
        const idx = Array.from(order.subarray(a, b)).sort((p, q) => zOf[p] - zOf[q]);
        const groups = [];
        let cur = [idx[0]];
        for (let k = 1; k < idx.length; k++) {
          const p = idx[k - 1], q = idx[k];
          const dz = zOf[q] - zOf[p];
          if (dz <= layerGap || (dz <= cs * slope && near(polyOf[p], polyOf[q]))) cur.push(q);
          else { groups.push(cur); cur = [q]; }
        }
        groups.push(cur);
        const spans = [];
        for (const gr of groups) {
          let zc = 0, nc = 0, za = 0, wet = 0, inside = 0;
          const ps = new Set();
          for (const k of gr) {
            za += zOf[k];
            if (metaOf[k] & 1) { zc += zOf[k]; nc++; }
            if (metaOf[k] & 2) wet++;
            if (metaOf[k] & 4) inside++;
            ps.add(polyOf[k]);
          }
          spans.push({ z: nc ? zc / nc : za / gr.length, surf: wet * 2 > gr.length ? 2 : 1, ind: inside * 2 > gr.length ? 1 : 0, polys: Int32Array.from(ps).sort() });
        }
        // ground under a water surface (river / canal beds) is swum, not walked
        for (const s of spans) {
          if (s.surf !== 1) continue;
          if (spans.some(w => w.surf === 2 && w.z - 0.5 > s.z && w.z - s.z < 30)) s.surf = 2;
        }
        for (const s of spans) {
          rCell.push(rowBase + lc); rZ.push(s.z); rSurf.push(s.surf); rInd.push(s.surf === 2 ? 0 : s.ind); rSci.push(ci);
          for (const p of s.polys) pList.push(p);
          pStart.push(pList.n);
        }
      }
    }
  }
  const S = rCell.n;
  nRawSpans = S;
  const spCell = rCell.trim(), spSurf = rSurf.trim(), spInd = rInd.trim(), spSci = rSci.trim();
  const pS = pStart.trim(), pL = pList.trim();
  const zStep = Math.max(1, Math.round((opts.zQuant ?? 0.5) * 4));   // z grid in quarter yards
  const spZq = new Int16Array(S);
  for (let s = 0; s < S; s++) spZq[s] = Math.max(-32768, Math.min(32767, Math.round(rZ.a[s] * 4 / zStep) * zStep));
  rZ.a = null;
  const colStart = new Int32Array(cells + 1);
  for (let s = 0; s < S; s++) colStart[spCell[s] + 1]++;
  for (let c = 0; c < cells; c++) colStart[c + 1] += colStart[c];

  // ---- 3. links (raw span ids)
  const link = new Int32Array(S * 8).fill(-1);
  const shares = (s, t) => {     // same polygon or polygons sharing an edge
    for (let x = pS[s]; x < pS[s + 1]; x++) {
      for (let y = pS[t]; y < pS[t + 1]; y++) if (pL[x] === pL[y] || hasNb(pL[x], pL[y])) return true;
    }
    return false;
  };
  const linkable = (s, t) => {
    for (let x = pS[s]; x < pS[s + 1]; x++) {
      for (let y = pS[t]; y < pS[t + 1]; y++) if (pL[x] === pL[y] || meet(pL[x], pL[y])) return true;
    }
    return false;
  };
  // neighbour cell of span s's cell in direction d -> cell id (-1 none); nbH = horizontal step length
  let nbH = 0;
  const nbCell = (s, d) => {
    const ci = spSci[s], n = cN[ci], cs = size / n;
    const local = spCell[s] - cBase[ci];
    const i = local % n, j = (local - i) / n;
    const ui = i + DX[d], uj = j + DY[d];
    if (ui >= 0 && uj >= 0 && ui < n && uj < n) { nbH = d & 1 ? cs * Math.SQRT2 : cs; return spCell[s] + DX[d] + DY[d] * n; }
    const nb = G.neighbour(g, ci, i, j, d);
    if (!nb) return -1;
    nbH = G.stepH(g, ci, i, j, nb[0], nb[1], nb[2], d);
    return cBase[nb[0]] + nb[2] * cN[nb[0]] + nb[1];
  };
  const pass = (diag) => {
    for (let s = 0; s < S; s++) {
      for (let d = diag ? 1 : 0; d < 8; d += 2) {
        // diagonals: corner clear on both sides, or the two spans on one convex polygon or on polygons
        // sharing an edge (a real walkable connection within a cell) - keeps narrow diagonal necks
        const sides = diag ? (link[s * 8 + d - 1] >= 0 ? 1 : 0) + (link[s * 8 + ((d + 1) & 7)] >= 0 ? 1 : 0) : 2;
        const nc = nbCell(s, d);
        if (nc < 0) continue;
        const lim = (climb + nbH * slope) * 4;
        let best = -1, bd = Infinity;
        for (let t = colStart[nc]; t < colStart[nc + 1]; t++) {
          const dz = Math.abs(spZq[t] - spZq[s]);
          if (dz > lim || dz >= bd) continue;
          if (!linkable(s, t)) continue;
          if (sides < 2 && !shares(s, t)) continue;
          best = t; bd = dz;
        }
        link[s * 8 + d] = best;
      }
    }
  };
  pass(false);
  pass(true);
  // the mesh is undirected: give every link its way back when that slot is free and the reverse step
  // lands on the source cell (with mixed N across a border it may not)
  let oneWay = 0;
  for (let s = 0; s < S; s++) {
    for (let d = 0; d < 8; d++) {
      const t = link[s * 8 + d];
      if (t < 0) continue;
      const r = t * 8 + ((d + 4) & 7);
      if (link[r] < 0) { if (spSci[t] === spSci[s] || nbCell(t, (d + 4) & 7) === spCell[s]) link[r] = s; else oneWay++; }
      else if (link[r] !== s) oneWay++;
    }
  }

  // ---- 4. components, pruning, layer order
  const parent = new Int32Array(S);
  for (let s = 0; s < S; s++) parent[s] = s;
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  for (let s = 0; s < S; s++) {
    for (let d = 0; d < 8; d++) {
      const t = link[s * 8 + d];
      if (t >= 0) { const a = find(s), b = find(t); if (a !== b) parent[a] = b; }
    }
  }
  const compSize = new Int32Array(S);
  for (let s = 0; s < S; s++) compSize[find(s)]++;
  let comps = 0, dropped = 0, capped = 0, maxLayers = 0;
  for (let s = 0; s < S; s++) if (parent[s] === s) comps++;
  const keep = new Uint8Array(S);
  const newOf = new Int32Array(S).fill(-1);
  const outColStart = new Int32Array(cells + 1);
  const outOrder = new Growable(Int32Array);
  for (let c = 0; c < cells; c++) {
    outColStart[c] = outOrder.n;
    if (colStart[c] === colStart[c + 1]) continue;
    const list = [];
    for (let s = colStart[c]; s < colStart[c + 1]; s++) {
      if (compSize[find(s)] >= minComponent) list.push(s); else dropped++;
    }
    list.sort((p, q) => (Math.min(compSize[find(q)], bigComponent) - Math.min(compSize[find(p)], bigComponent)) || (spZq[q] - spZq[p]));
    if (list.length > MAX_LAYERS) { capped += list.length - MAX_LAYERS; list.length = MAX_LAYERS; }
    if (list.length > maxLayers) maxLayers = list.length;
    for (const s of list) { keep[s] = 1; newOf[s] = outOrder.n; outOrder.push(s); }
  }
  outColStart[cells] = outOrder.n;
  const S2 = outOrder.n, oo = outOrder.view();
  const zq = new Int16Array(S2), surf = new Uint8Array(S2), cellOfSpan = new Int32Array(S2), lnk = new Int32Array(S2 * 8);
  const ind = new Uint8Array(S2), sci = new Int32Array(S2);
  let water = 0, indoor = 0;
  for (let k = 0; k < S2; k++) {
    const s = oo[k];
    zq[k] = spZq[s]; surf[k] = spSurf[s]; cellOfSpan[k] = spCell[s]; ind[k] = spInd[s]; sci[k] = spSci[s];
    if (surf[k] === 2) water++;
    if (ind[k]) indoor++;
    for (let d = 0; d < 8; d++) {
      const t = link[s * 8 + d];
      lnk[k * 8 + d] = t >= 0 && keep[t] ? newOf[t] : -1;
    }
  }
  const nByClass = {};
  for (let ci = 0; ci < CW * CH; ci++) if (cN[ci]) nByClass[cN[ci]] = (nByClass[cN[ci]] || 0) + 1;
  return Object.assign(g, {
    N: defN, cs: size / defN,
    colStart: outColStart, zq, surf, cell: cellOfSpan, link: lnk, sci, ind,
    flags: new Uint8Array(S2), dropDir: new Uint8Array(S2),
    stats: { samples: nSamples, sliverPolys: slivers, oneWayLinks: oneWay, rawSpans: nRawSpans, spans: S2, waterSpans: water, indoorSpans: indoor, components: comps, droppedSpans: dropped, cappedSpans: capped, maxLayers, clustersByN: nByClass },
  });
}

// union-find component roots + sizes over the (undirected closure of the) links
function componentGraph(g) {
  const S = g.zq.length;
  const par = new Int32Array(S);
  for (let s = 0; s < S; s++) par[s] = s;
  const root = (x) => { while (par[x] !== x) { par[x] = par[par[x]]; x = par[x]; } return x; };
  for (let s = 0; s < S; s++) {
    for (let d = 0; d < 8; d++) {
      const t = g.link[s * 8 + d];
      if (t >= 0) { const a = root(s), b = root(t); if (a !== b) par[a] = b; }
    }
  }
  const size = new Int32Array(S);
  const roots = new Int32Array(S);
  for (let s = 0; s < S; s++) { const r = root(s); roots[s] = r; size[r]++; }
  const out = new Int32Array(S);
  for (let s = 0; s < S; s++) out[s] = size[roots[s]];
  return { size: out, root: roots };
}

function componentSizes(g) {
  return componentGraph(g).size;
}

// span s -> its cluster-local (i, j) and the neighbour cell in direction d (-1 none); h -> out.h
function spanNeighbour(g, s, d, out) {
  const ci = g.sci[s], n = g.cN[ci], local = g.cell[s] - g.cBase[ci];
  const i = local % n, j = (local - i) / n;
  const nb = G.neighbour(g, ci, i, j, d);
  if (!nb) return -1;
  if (out) out.h = G.stepH(g, ci, i, j, nb[0], nb[1], nb[2], d);
  return g.cBase[nb[0]] + nb[2] * g.cN[nb[0]] + nb[1];
}

// One-way safe drops: an outdoor dry span a with no link in orthogonal direction d gets a directed link
// a -> b onto the highest span b of that neighbour column lying dropMin < za - zb <= dropMax below a,
// when nothing else in that column sits between b and head height above a (a wall, a parapet), b is
// outdoor, both ends belong to the same walkable component of >= dropMinComponent spans, and the local
// walkable detour between a and b satisfies dropDetour < steps <= dropMaxDetour (skipping trivial <=12-step
// ledges while refusing isolated mid-cliff shelves or multi-zone mountain-wall jumps).
// No link b -> a is added.
// Landing spans of drops no deeper than maxStepDown get F_DROP_LAND (the engine's maxStepDown rule
// already catches deeper ones), so opts.allowDrops = false blocks every drop step.
function addDrops(g, opts = {}) {
  const dropMin = opts.dropMin ?? 1.1, dropMax = opts.dropMax ?? 12, maxStepDown = opts.maxStepDown ?? 6;
  const head = opts.dropHeadroom ?? 2.5;
  const minComp = opts.dropMinComponent ?? 200;
  const detour = opts.dropDetour ?? 12;
  const maxDetour = opts.dropMaxDetour ?? 96;
  const { size: comp, root: compRoot } = componentGraph(g);
  const S = g.zq.length;
  let links = 0, landings = 0, deep = 0, walkable = 0, crossComp = 0, unbounded = 0;
  const added = [];
  const bfsLimit = maxDetour > 0 ? Math.max(detour, maxDetour) : detour;
  // bidirectional bounded BFS over the mesh links: shortest link distance in [0, maxSteps], or -1
  const stampA = new Int32Array(S), distA = new Uint16Array(S);
  const stampB = new Int32Array(S), distB = new Uint16Array(S);
  let gen = 0;
  let fA = new Int32Array(1024), nA = new Int32Array(1024);
  let fB = new Int32Array(1024), nB = new Int32Array(1024);
  const stepsBetween = (from, to, maxSteps) => {
    if (from === to) return 0;
    if (maxSteps <= 0) return -1;
    gen++;
    stampA[from] = gen; distA[from] = 0; fA[0] = from;
    stampB[to] = gen; distB[to] = 0; fB[0] = to;
    let lenA = 1, lenB = 1, dA = 0, dB = 0, bestDist = maxSteps + 1;
    while (lenA > 0 && lenB > 0 && dA + dB < Math.min(maxSteps, bestDist - 1)) {
      if (lenA <= lenB) {
        dA++;
        let nn = 0;
        for (let k = 0; k < lenA; k++) {
          const s = fA[k];
          for (let d = 0; d < 8; d++) {
            const t = g.link[s * 8 + d];
            if (t < 0 || stampA[t] === gen) continue;
            stampA[t] = gen; distA[t] = dA;
            if (stampB[t] === gen && dA + distB[t] < bestDist) bestDist = dA + distB[t];
            if (nn === nA.length) { const b = new Int32Array(nn * 2); b.set(nA); nA = b; }
            nA[nn++] = t;
          }
        }
        const tmp = fA; fA = nA; nA = tmp; lenA = nn;
        if (fA.length < nA.length) { const b = new Int32Array(nA.length); b.set(fA.subarray(0, lenA)); fA = b; }
      } else {
        dB++;
        let nn = 0;
        for (let k = 0; k < lenB; k++) {
          const s = fB[k];
          for (let d = 0; d < 8; d++) {
            const t = g.link[s * 8 + d];
            if (t < 0 || stampB[t] === gen) continue;
            stampB[t] = gen; distB[t] = dB;
            if (stampA[t] === gen && distA[t] + dB < bestDist) bestDist = distA[t] + dB;
            if (nn === nB.length) { const b = new Int32Array(nn * 2); b.set(nB); nB = b; }
            nB[nn++] = t;
          }
        }
        const tmp = fB; fB = nB; nB = tmp; lenB = nn;
        if (fB.length < nB.length) { const b = new Int32Array(nB.length); b.set(fB.subarray(0, lenB)); fB = b; }
      }
    }
    return bestDist <= maxSteps ? bestDist : -1;
  };
  for (let a = 0; a < S; a++) {
    if (g.surf[a] !== 1 || g.ind[a] || comp[a] < minComp) continue;
    const za = g.zq[a] / 4;
    for (let d = 0; d < 8; d += 2) {
      if (g.link[a * 8 + d] >= 0) continue;
      const nc = spanNeighbour(g, a, d);
      if (nc < 0) continue;
      let best = -1, blocked = false;
      for (let t = g.colStart[nc]; t < g.colStart[nc + 1]; t++) {
        const zt = g.zq[t] / 4;
        if (zt > za - dropMin && zt <= za + head) { blocked = true; break; }
        if (zt <= za - dropMin && za - zt <= dropMax && (best < 0 || zt > g.zq[best] / 4)) best = t;
      }
      if (blocked || best < 0) continue;
      // nothing between the landing and the ledge (best is the highest span below dropMin)
      if (g.ind[best] || comp[best] < minComp) continue;
      if (compRoot[a] !== compRoot[best]) { crossComp++; continue; }
      if (bfsLimit > 0) {
        const steps = stepsBetween(a, best, bfsLimit);
        if (steps >= 0 && detour > 0 && steps <= detour) { walkable++; continue; }
        if (maxDetour > 0 && steps < 0) { unbounded++; continue; }
      }
      added.push(a, d, best);
    }
  }
  for (let k = 0; k < added.length; k += 3) {
    const a = added[k], d = added[k + 1], b = added[k + 2];
    g.link[a * 8 + d] = b;
    g.dropDir[a] |= 1 << d;
    links++;
    const dz = (g.zq[a] - g.zq[b]) / 4;
    if (dz <= maxStepDown) { if (!(g.flags[b] & F.DROP_LAND)) landings++; g.flags[b] |= F.DROP_LAND; } else deep++;
  }
  g.stats.dropLinks = links; g.stats.dropLandings = landings; g.stats.deepDrops = deep;
  g.stats.dropsWalkable = walkable; g.stats.dropsCrossComp = crossComp; g.stats.dropsUnbounded = unbounded;
  return links;
}

// span flags: F_INDOORS (area-12 floors), F_ROAD (outdoor dry spans on a road texture sample: the cell
// centre, or >= 2 of a 3 x 3 pattern within the cell), F_HOSTILE_A / F_HOSTILE_H (cell centre inside a
// hostile zone circle). F_DROP_LAND comes from addDrops, F_OFFMESH from the off-mesh endpoints.
function stampFlags(g, { roads = null, hostile = [] } = {}) {
  const S = g.zq.length;
  let road = 0, hostA = 0, hostH = 0, indoor = 0;
  const circles = hostile.map(h => ({ x: h.x, y: h.y, r2: h.r * h.r, bit: h.to === 'Alliance' ? F.HOSTILE_A : F.HOSTILE_H }));
  for (let s = 0; s < S; s++) {
    const ci = g.sci[s], n = g.cN[ci], cs = g.clusterSize / n, local = g.cell[s] - g.cBase[ci];
    const i = local % n, j = (local - i) / n;
    const [x, y] = G.cellCentre(g, ci, i, j);
    let fl = g.flags[s];
    if (g.ind[s] && g.surf[s] !== 2) { fl |= F.INDOORS; indoor++; }
    if (roads && g.surf[s] === 1 && !(fl & F.INDOORS)) {
      let hit = roads.isRoad(x, y);
      if (!hit) {
        let k = 0;
        const o = cs * 0.3;
        for (let a = -1; a <= 1 && k < 2; a++) for (let b = -1; b <= 1 && k < 2; b++) if ((a || b) && roads.isRoad(x + a * o, y + b * o)) k++;
        hit = k >= 2;
      }
      if (hit) { fl |= F.ROAD; road++; }
    }
    for (const c of circles) {
      const dx = x - c.x, dy = y - c.y;
      if (dx * dx + dy * dy <= c.r2) fl |= c.bit;
    }
    if (fl & F.HOSTILE_A) hostA++;
    if (fl & F.HOSTILE_H) hostH++;
    g.flags[s] = fl;
  }
  Object.assign(g.stats, { roadSpans: road, hostileASpans: hostA, hostileHSpans: hostH, indoorFlagged: indoor });
}

// world point -> nearest span (3D, within `cells` cells horizontally and maxDz vertically), -1 none
function snapPoint(g, x, y, z, { cells = 3, maxDz = 4 } = {}) {
  const c0 = G.cellAt(g, x, y);
  if (c0 < 0) return -1;
  const ci0 = G.clusterOfCell(g, c0), cs = g.clusterSize / g.cN[ci0];
  let best = -1, bd = Infinity;
  for (let di = -cells; di <= cells; di++) {
    for (let dj = -cells; dj <= cells; dj++) {
      const c = G.cellAt(g, x + di * cs, y + dj * cs);
      if (c < 0) continue;
      const info = G.cellInfo(g, c);
      const [px, py] = G.cellCentre(g, info.ci, info.i, info.j);
      const h2 = (di === 0 && dj === 0) ? 0 : (px - x) ** 2 + (py - y) ** 2;
      for (let t = g.colStart[c]; t < g.colStart[c + 1]; t++) {
        const dz = Math.abs(g.zq[t] / 4 - z);
        if (dz > maxDz || !g.surf[t]) continue;
        const dd = h2 + dz * dz;
        if (dd < bd) { bd = dd; best = t; }
      }
    }
  }
  return best;
}

module.exports = { rasterize, addDrops, stampFlags, snapPoint, componentSizes, spanNeighbour, DX, DY, MAX_LAYERS };
