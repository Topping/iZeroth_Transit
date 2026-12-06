'use strict';
// adaptive.js - per-cluster resolution (schema 2 `clusterN`).
// Each cluster gets one of three cell sizes from cheap Recast statistics of the polygons whose centroid
// lies in it (scaled to a 533.33 yd tile equivalent):
//   dense    (cellDense, 3.5 yd): overlaps a capital footprint (features.HUBS), or >= denseIndoor indoor (WMO)
//            polygons, or >= densePolys polygons per tile
//   sparse   (cellSparse, 7.5 yd): < sparsePolys polygons per tile (open sea, empty tiles), or flat open
//            ground: < sparseSteep of the walkable area tilted beyond tan 0.8 and < sparseIndoor indoor
//            (WMO) polygons per tile (plains, savannah, farmland - tree holes do not need small cells)
//   standard (cellSize, 5 yd) otherwise.
// Large cells only go where the terrain is flat: a 7.5 yd cell on a 45 degree slope would turn plain
// downhill steps into maxStepDown (6 yd) drops.

const { forEachTri, isNavArea, AREA } = require('./mmtile');
const { HUBS, ADT } = require('./features');

const ADAPTIVE = {
  cellDense: 3.5, cellSparse: 7.5,
  densePolys: 7000, denseIndoor: 900,
  sparsePolys: 1500, sparseSteep: 0.18, sparseIndoor: 100,
};

// -> Map(key "cx:cy" -> { polys, indoor, water, area, steepArea, hub })
function clusterStats(tiles, o) {
  const size = o.clusterSize, ox = o.originX, oy = o.originY;
  const st = new Map();
  const get = (cx, cy) => {
    const k = cx + ':' + cy;
    let s = st.get(k);
    if (!s) { s = { cx, cy, polys: 0, indoor: 0, water: 0, area: 0, steepArea: 0, hub: null }; st.set(k, s); }
    return s;
  };
  for (const t of tiles) {
    t.polys.forEach((P, pi) => {
      if (!P.flags || P.type !== 0 || !isNavArea(P.area)) return;
      let x = 0, y = 0;
      for (const v of P.verts) { x += t.verts[v * 3]; y += t.verts[v * 3 + 1]; }
      const nv = P.verts.length;
      x /= nv; y /= nv;
      const s = get(Math.floor((x - ox) / size), Math.floor((y - oy) / size));
      s.polys++;
      if (P.area === AREA.GROUND_INDOORS) s.indoor++;
      if (P.area === AREA.WATER) { s.water++; return; }
      forEachTri(t, pi, (ax, ay, az, bx, by, bz, cx, cy, cz) => {
        const ux = bx - ax, uy = by - ay, uz = bz - az, vx = cx - ax, vy = cy - ay, vz = cz - az;
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        const a = Math.abs(nz) / 2;
        s.area += a;
        if (Math.hypot(nx, ny) > 0.8 * Math.abs(nz)) s.steepArea += a;
      });
    });
  }
  const hubs = HUBS[o.map] || [];
  for (const s of st.values()) {
    const x0 = ox + s.cx * size, y0 = oy + s.cy * size;
    for (const h of hubs) {
      const dx = Math.max(x0 - h.x, 0, h.x - (x0 + size)), dy = Math.max(y0 - h.y, 0, h.y - (y0 + size));
      if (dx * dx + dy * dy < h.r * h.r) { s.hub = h.name; break; }
    }
  }
  return st;
}

// -> { nOf(cx, cy) -> N, classes: Map(key -> 'dense' | 'standard' | 'sparse'), counts }
function chooseClusterN(tiles, o) {
  const A = Object.assign({}, ADAPTIVE, o.adaptiveOpts || {});
  const size = o.clusterSize;
  const scale = (ADT * ADT) / (size * size);   // -> per 533.33 yd tile equivalent
  const nFor = (cell) => Math.max(1, Math.round(size / cell));
  const stats = clusterStats(tiles, o);
  const classes = new Map(), nMap = new Map();
  const counts = { dense: 0, standard: 0, sparse: 0 };
  for (const [k, s] of stats) {
    const polys = s.polys * scale * (1 + 1e-6), indoor = s.indoor * scale * (1 + 1e-6);
    const steep = s.area > 0 ? s.steepArea / s.area : 0;
    let c = 'standard';
    if (s.hub || indoor >= A.denseIndoor || polys >= A.densePolys) c = 'dense';
    else if (polys < A.sparsePolys || (steep < A.sparseSteep && indoor < A.sparseIndoor)) c = 'sparse';
    classes.set(k, c); counts[c]++;
    nMap.set(k, nFor(c === 'dense' ? A.cellDense : c === 'sparse' ? A.cellSparse : o.cellSize));
  }
  const def = nFor(o.cellSize);
  return { nOf: (cx, cy) => nMap.get(cx + ':' + cy) || def, classes, counts, stats };
}

module.exports = { ADAPTIVE, clusterStats, chooseClusterN };
