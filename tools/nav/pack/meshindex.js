'use strict';
// meshindex.js - spatial index over the raw Detour surface triangles (walkable ground + water), in world
// coordinates. Ground truth for tests/benchmarks: "is there navmesh within r yards of (x, y) at about z?"

const { forEachTri, AREA } = require('./mmtile');

class MeshIndex {
  constructor(tiles, bucket = 16) {
    this.b = bucket;
    this.cells = new Map();
    this.tris = [];
    tiles.forEach((t) => {
      t.polys.forEach((P, pi) => {
        if (!P.flags || (P.area !== AREA.GROUND && P.area !== AREA.GROUND_STEEP && P.area !== AREA.WATER)) return;
        const water = P.area === AREA.WATER;
        forEachTri(t, pi, (ax, ay, az, bx, by, bz, cx, cy, cz) => {
          const k = this.tris.length;
          this.tris.push({ ax, ay, az, bx, by, bz, cx, cy, cz, water, zmin: Math.min(az, bz, cz), zmax: Math.max(az, bz, cz) });
          const i0 = Math.floor(Math.min(ax, bx, cx) / bucket), i1 = Math.floor(Math.max(ax, bx, cx) / bucket);
          const j0 = Math.floor(Math.min(ay, by, cy) / bucket), j1 = Math.floor(Math.max(ay, by, cy) / bucket);
          for (let i = i0; i <= i1; i++) {
            for (let j = j0; j <= j1; j++) {
              const key = i * 100003 + j;
              let l = this.cells.get(key);
              if (!l) { l = []; this.cells.set(key, l); }
              l.push(k);
            }
          }
        });
      });
    });
  }

  // triangles within r yards (2D) of (x, y) whose z range overlaps [zlo, zhi]; -> first match or null
  near(x, y, r, zlo = -Infinity, zhi = Infinity, opts = {}) {
    const b = this.b;
    const seen = new Set();
    for (let i = Math.floor((x - r) / b); i <= Math.floor((x + r) / b); i++) {
      for (let j = Math.floor((y - r) / b); j <= Math.floor((y + r) / b); j++) {
        const l = this.cells.get(i * 100003 + j);
        if (!l) continue;
        for (const k of l) {
          if (seen.has(k)) continue;
          seen.add(k);
          const t = this.tris[k];
          if (opts.dry && t.water) continue;
          if (t.zmax < zlo || t.zmin > zhi) continue;
          if (dist2(t, x, y) <= r * r) return t;
        }
      }
    }
    return null;
  }
}

function segDist2(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const L = dx * dx + dy * dy;
  let f = L > 0 ? ((px - ax) * dx + (py - ay) * dy) / L : 0;
  f = Math.max(0, Math.min(1, f));
  const ex = ax + f * dx - px, ey = ay + f * dy - py;
  return ex * ex + ey * ey;
}

function dist2(t, x, y) {
  const d = (t.by - t.cy) * (t.ax - t.cx) + (t.cx - t.bx) * (t.ay - t.cy);
  if (Math.abs(d) > 1e-12) {
    const l1 = ((t.by - t.cy) * (x - t.cx) + (t.cx - t.bx) * (y - t.cy)) / d;
    const l2 = ((t.cy - t.ay) * (x - t.cx) + (t.ax - t.cx) * (y - t.cy)) / d;
    if (l1 >= 0 && l2 >= 0 && l1 + l2 <= 1) return 0;
  }
  return Math.min(segDist2(x, y, t.ax, t.ay, t.bx, t.by), segDist2(x, y, t.bx, t.by, t.cx, t.cy), segDist2(x, y, t.cx, t.cy, t.ax, t.ay));
}

module.exports = { MeshIndex };
