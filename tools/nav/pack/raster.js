'use strict';
// raster.js - samples Detour polygon surfaces into a multi-floor cell grid (Core/NavEngine.lua's fine layer).
//
// 1. Every walkable (ground / steep ground) or water polygon's detail triangles are point-sampled at
//    five points per cell (centre + four quarter points), in UnitPosition world coordinates.
// 2. The samples of a column are sorted by z and grouped into layers: neighbouring samples merge when
//    they are within `layerGap` yards, or within a slope allowance and on the same / adjacent polygons.
//    Each layer becomes one span: z (centre samples preferred), surface (ground unless water samples
//    dominate) and the set of source polygons. Ground lying under a water surface is marked water.
// 3. Spans link to neighbouring columns only when their source polygons are the same, adjacent, or
//    share an adjacent polygon (Detour polygons are convex, so that is a real walkable connection) and
//    the height step fits the slope allowance; bridges never link to the water under them. Diagonals
//    need both orthogonal side links (corner clear), or a shared / edge-adjacent polygon. Polygons too thin for any sample point get one sample at their centroid.
// 4. Components smaller than `minComponent` spans are dropped (rock tops, roof slivers), columns are
//    ordered so layer 0 is the top surface among spans of large components (>= `bigComponent` spans;
//    else the larger component first): the main outdoor surface - streets over terrain left under a
//    city, a canal's water surface over its bed, a bridge deck over the road below. Capped at 15.
//    Heights are snapped to a `zQuant` yard grid (smaller packs; the engine stores quarter yards).

const { forEachTri, AREA } = require('./mmtile');

const DX = [1, 1, 0, -1, -1, -1, 0, 1];
const DY = [0, 1, 1, 1, 0, -1, -1, -1];
const SUB = [[0.5, 0.5], [0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]];
const MAX_LAYERS = 15;

class Growable {
  constructor(Type, cap = 1 << 16) { this.Type = Type; this.a = new Type(cap); this.n = 0; }
  push(v) {
    if (this.n === this.a.length) { const b = new this.Type(this.a.length * 2); b.set(this.a); this.a = b; }
    this.a[this.n++] = v;
  }
  view() { return this.a.subarray(0, this.n); }
}

function sortedNeighbourhoods(adj) {
  const out = new Array(adj.adj.length);
  for (let g = 0; g < out.length; g++) {
    const s = new Int32Array(adj.adj[g].length + 1);
    s[0] = g; s.set(adj.adj[g], 1);
    s.sort();
    out[g] = s;
  }
  return out;
}

function intersects(a, b) {
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) return true;
    if (a[i] < b[j]) i++; else j++;
  }
  return false;
}

// tiles: parsed .mmtile list; adj: buildAdjacency(tiles); opts: { clusterSize, cellSize, originX, originY, ... }
function rasterize(tiles, adj, opts) {
  const clusterSize = opts.clusterSize;
  const N = Math.max(1, Math.round(clusterSize / opts.cellSize));
  const cs = clusterSize / N;
  const ox = opts.originX, oy = opts.originY;
  const layerGap = opts.layerGap ?? 2.0;
  const climb = opts.stepClimb ?? 1.6;
  const slope = opts.slopeTan ?? 1.25;
  const minComponent = opts.minComponent ?? 12;
  const bigComponent = opts.bigComponent ?? 2000;
  const N1 = sortedNeighbourhoods(adj);

  // grid bounds from tile bounds, aligned to whole clusters
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const t of tiles) {
    minX = Math.min(minX, t.bmin.x); minY = Math.min(minY, t.bmin.y);
    maxX = Math.max(maxX, t.bmax.x); maxY = Math.max(maxY, t.bmax.y);
  }
  const gi0 = Math.floor(Math.floor((minX - ox) / cs) / N) * N;
  const gj0 = Math.floor(Math.floor((minY - oy) / cs) / N) * N;
  const W = (Math.floor(Math.floor((maxX - ox) / cs) / N) + 1) * N - gi0;
  const H = (Math.floor(Math.floor((maxY - oy) / cs) / N) + 1) * N - gj0;

  // ---- 1. samples
  const sCell = new Growable(Int32Array), sZ = new Growable(Float32Array), sPoly = new Growable(Int32Array);
  const sMeta = new Growable(Uint8Array);   // bit0 centre sample, bit1 water
  let slivers = 0;
  tiles.forEach((t, ti) => {
    const base = adj.base[ti];
    t.polys.forEach((P, pi) => {
      if (!P.flags || P.type !== 0) return;
      if (P.area !== AREA.GROUND && P.area !== AREA.GROUND_STEEP && P.area !== AREA.WATER) return;
      const water = P.area === AREA.WATER ? 2 : 0;
      const g = base + pi;
      const before = sCell.n;
      forEachTri(t, pi, (ax, ay, az, bx, by, bz, cx, cy, cz) => {
        const d = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
        if (Math.abs(d) < 1e-9) return;
        const i0 = Math.max(gi0, Math.floor((Math.min(ax, bx, cx) - ox) / cs));
        const i1 = Math.min(gi0 + W - 1, Math.floor((Math.max(ax, bx, cx) - ox) / cs));
        const j0 = Math.max(gj0, Math.floor((Math.min(ay, by, cy) - oy) / cs));
        const j1 = Math.min(gj0 + H - 1, Math.floor((Math.max(ay, by, cy) - oy) / cs));
        for (let gj = j0; gj <= j1; gj++) {
          for (let gi = i0; gi <= i1; gi++) {
            for (let k = 0; k < SUB.length; k++) {
              const px = ox + (gi + SUB[k][0]) * cs, py = oy + (gj + SUB[k][1]) * cs;
              const l1 = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / d;
              if (l1 < -1e-6) continue;
              const l2 = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / d;
              if (l2 < -1e-6) continue;
              const l3 = 1 - l1 - l2;
              if (l3 < -1e-6) continue;
              sCell.push((gj - gj0) * W + (gi - gi0));
              sZ.push(l1 * az + l2 * bz + l3 * cz);
              sPoly.push(g);
              sMeta.push((k === 0 ? 1 : 0) | water);
            }
          }
        }
      });
      if (sCell.n === before) {
        // sliver polygon that no sample point hit: keep it (narrow necks) with one sample at its centroid
        let x = 0, y = 0, z = 0;
        for (const v of P.verts) { x += t.verts[v * 3]; y += t.verts[v * 3 + 1]; z += t.verts[v * 3 + 2]; }
        x /= P.verts.length; y /= P.verts.length; z /= P.verts.length;
        forEachTri(t, pi, (ax, ay, az, bx, by, bz, cx, cy, cz) => {
          const d = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
          if (Math.abs(d) < 1e-9) return;
          const l1 = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / d, l2 = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / d;
          if (l1 >= -1e-6 && l2 >= -1e-6 && 1 - l1 - l2 >= -1e-6) z = l1 * az + l2 * bz + (1 - l1 - l2) * cz;
        });
        const gi = Math.floor((x - ox) / cs), gj = Math.floor((y - oy) / cs);
        if (gi >= gi0 && gj >= gj0 && gi < gi0 + W && gj < gj0 + H) {
          sCell.push((gj - gj0) * W + (gi - gi0)); sZ.push(z); sPoly.push(g); sMeta.push(1 | water);
          slivers++;
        }
      }
    });
  });
  const nS = sCell.n;
  const cellOf = sCell.view(), zOf = sZ.view(), polyOf = sPoly.view(), metaOf = sMeta.view();
  // counting sort by cell
  const cells = W * H;
  const cStart = new Int32Array(cells + 1);
  for (let k = 0; k < nS; k++) cStart[cellOf[k] + 1]++;
  for (let c = 0; c < cells; c++) cStart[c + 1] += cStart[c];
  const order = new Int32Array(nS);
  const fill = cStart.slice(0, cells);
  for (let k = 0; k < nS; k++) order[fill[cellOf[k]]++] = k;

  // ---- 2. layers -> raw spans
  const rCell = new Growable(Int32Array), rZ = new Growable(Float32Array), rSurf = new Growable(Uint8Array);
  const rPolys = [];
  const near = (a, b) => a === b || N1[a].includes(b);
  for (let c = 0; c < cells; c++) {
    const a = cStart[c], b = cStart[c + 1];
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
      let zc = 0, nc = 0, za = 0, wet = 0;
      const ps = new Set();
      for (const k of gr) {
        za += zOf[k];
        if (metaOf[k] & 1) { zc += zOf[k]; nc++; }
        if (metaOf[k] & 2) wet++;
        ps.add(polyOf[k]);
      }
      spans.push({ z: nc ? zc / nc : za / gr.length, surf: wet * 2 > gr.length ? 2 : 1, polys: Int32Array.from(ps).sort() });
    }
    // ground under a water surface (river / canal beds) is swum, not walked
    for (const s of spans) {
      if (s.surf !== 1) continue;
      if (spans.some(w => w.surf === 2 && w.z - 0.5 > s.z && w.z - s.z < 30)) s.surf = 2;
    }
    for (const s of spans) {
      rCell.push(c); rZ.push(s.z); rSurf.push(s.surf); rPolys.push(s.polys);
    }
  }
  const S = rCell.n;
  const spCell = rCell.view(), spSurf = rSurf.view();
  const zStep = Math.max(1, Math.round((opts.zQuant ?? 0.5) * 4));   // z grid in quarter yards
  const spZq = new Int16Array(S);
  for (let s = 0; s < S; s++) spZq[s] = Math.max(-32768, Math.min(32767, Math.round(rZ.a[s] * 4 / zStep) * zStep));
  const colStart = new Int32Array(cells + 1);
  for (let s = 0; s < S; s++) colStart[spCell[s] + 1]++;
  for (let c = 0; c < cells; c++) colStart[c + 1] += colStart[c];

  // ---- 3. links (raw span ids)
  const link = new Int32Array(S * 8).fill(-1);
  const shares = (pa, pb) => {     // same polygon or polygons sharing an edge
    for (let x = 0; x < pa.length; x++) {
      for (let y = 0; y < pb.length; y++) if (pa[x] === pb[y] || N1[pa[x]].includes(pb[y])) return true;
    }
    return false;
  };
  const linkable = (pa, pb) => {
    for (let x = 0; x < pa.length; x++) {
      const na = N1[pa[x]];
      for (let y = 0; y < pb.length; y++) if (pa[x] === pb[y] || intersects(na, N1[pb[y]])) return true;
    }
    return false;
  };
  const pass = (diag) => {
    for (let s = 0; s < S; s++) {
      const c = spCell[s];
      const i = c % W, j = (c - i) / W;
      for (let d = diag ? 1 : 0; d < 8; d += 2) {
        // diagonals: corner clear on both sides, or the two spans on one convex polygon or on polygons
        // sharing an edge (a real walkable connection within a cell) - keeps narrow diagonal necks
        const sides = diag ? (link[s * 8 + d - 1] >= 0 ? 1 : 0) + (link[s * 8 + ((d + 1) & 7)] >= 0 ? 1 : 0) : 2;
        const ni = i + DX[d], nj = j + DY[d];
        if (ni < 0 || nj < 0 || ni >= W || nj >= H) continue;
        const nc = nj * W + ni;
        const h = diag ? cs * Math.SQRT2 : cs;
        const lim = (climb + h * slope) * 4;
        let best = -1, bd = Infinity;
        for (let t = colStart[nc]; t < colStart[nc + 1]; t++) {
          const dz = Math.abs(spZq[t] - spZq[s]);
          if (dz > lim || dz >= bd) continue;
          if (!linkable(rPolys[s], rPolys[t])) continue;
          if (sides < 2 && !shares(rPolys[s], rPolys[t])) continue;
          best = t; bd = dz;
        }
        link[s * 8 + d] = best;
      }
    }
  };
  pass(false);
  pass(true);
  // the mesh is undirected: give every link its way back when that slot is free (per-span choices -
  // nearest layer, diagonal corner test - can differ between the two ends)
  let oneWay = 0;
  for (let s = 0; s < S; s++) {
    for (let d = 0; d < 8; d++) {
      const t = link[s * 8 + d];
      if (t < 0) continue;
      const r = t * 8 + ((d + 4) & 7);
      if (link[r] < 0) link[r] = s;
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
  const outOrder = [];
  for (let c = 0; c < cells; c++) {
    const list = [];
    for (let s = colStart[c]; s < colStart[c + 1]; s++) {
      if (compSize[find(s)] >= minComponent) list.push(s); else dropped++;
    }
    list.sort((p, q) => (Math.min(compSize[find(q)], bigComponent) - Math.min(compSize[find(p)], bigComponent)) || (spZq[q] - spZq[p]));
    if (list.length > MAX_LAYERS) { capped += list.length - MAX_LAYERS; list.length = MAX_LAYERS; }
    if (list.length > maxLayers) maxLayers = list.length;
    outColStart[c] = outOrder.length;
    for (const s of list) { keep[s] = 1; newOf[s] = outOrder.length; outOrder.push(s); }
  }
  outColStart[cells] = outOrder.length;
  const S2 = outOrder.length;
  const zq = new Int16Array(S2), surf = new Uint8Array(S2), cellOfSpan = new Int32Array(S2), lnk = new Int32Array(S2 * 8);
  let water = 0;
  for (let k = 0; k < S2; k++) {
    const s = outOrder[k];
    zq[k] = spZq[s]; surf[k] = spSurf[s]; cellOfSpan[k] = spCell[s];
    if (surf[k] === 2) water++;
    for (let d = 0; d < 8; d++) {
      const t = link[s * 8 + d];
      lnk[k * 8 + d] = t >= 0 && keep[t] ? newOf[t] : -1;
    }
  }
  return {
    N, cs, ox, oy, gi0, gj0, W, H, clusterSize,
    colStart: outColStart, zq, surf, cell: cellOfSpan, link: lnk, polys: outOrder.map(s => rPolys[s]),
    stats: { samples: nS, sliverPolys: slivers, oneWayLinks: oneWay, rawSpans: S, spans: S2, waterSpans: water, components: comps, droppedSpans: dropped, cappedSpans: capped, maxLayers },
  };
}

module.exports = { rasterize, DX, DY, MAX_LAYERS };
