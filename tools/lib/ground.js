'use strict';
// ground.js - walking/riding distance between two points on one map, shared by build-data.js (hub matrix),
// hub-matrix.js and router.js (origin/destination/hearth/teleport attachments). Core/Ground.lua mirrors it.
//
//   makeGround(regions, params) -> { region(side, p), regionOf(side, p), yards(side, a, b), yardsFast(side, a, b) }
//
// regions: graph.regions: [{id, map, x0, x1, y0, y1, faction?}] - places the ground cannot leave
//          (Teldrassil top, Rut'theran Village, Sardor Isle for the Alliance), from tools/data/world-facts.json.
// params:  { detour = 1.3, terrain?(a, b) -> yards | [yards, physical] | false | null }
// Points: {map, x, y} in the UnitPosition frame.
//
// yards() rules, in order:
//   different map or different region   -> null (no ground way)
//   params.terrain(a, b) === false       -> null (the terrain search proved b unreachable on foot)
//   params.terrain(a, b) gives yards     -> those yards (+ physical yards when given)   (how: 'terrain')
//   otherwise                            -> straight line x detour                       (how: 'nonet')
// `yards` weighs the search (time-equivalent over terrain); `physical` is what legs show (defaults to yards).

function makeGround(regions, params) {
  const detour = (params && params.detour) || 1.3;
  const longStart = (params && params.longDetourStart) || 2500;
  const longExtra = (params && params.longDetourExtra) || 0;
  const terrain = params && params.terrain;
  function nonetYards(straight) {
    return straight * detour + (longExtra > 0 && straight > longStart ? (straight - longStart) * longExtra : 0);
  }
  function regionOf(side, p) {
    for (const r of regions || []) {
      if (r.map !== p.map) continue;
      if (r.faction && !(r.faction & side)) continue;
      if (p.x >= r.x0 && p.x <= r.x1 && p.y >= r.y0 && p.y <= r.y1) return r;
    }
    return null;
  }
  // region id as a number: a baked region's id, else -1 - map ("the rest of the map"); only compared for equality
  function regionKey(side, p) { const r = regionOf(side, p); return r ? r.id : -1 - p.map; }
  function yards(side, a, b) {
    if (a.map !== b.map) return null;
    const ra = regionOf(side, a), rb = regionOf(side, b);
    if ((ra ? ra.id : null) !== (rb ? rb.id : null)) return null;
    const straight = Math.hypot(a.x - b.x, a.y - b.y);
    if (terrain) {
      let ty = terrain(a, b), phys;
      if (Array.isArray(ty)) [ty, phys] = ty;
      if (ty === false) return null;
      if (typeof ty === 'number') return { yards: ty, physical: typeof phys === 'number' ? phys : ty, how: 'terrain', straight };
    }
    return { yards: nonetYards(straight), how: 'nonet', straight };
  }
  // Same rules as yards(), as [yards, physical, how] (null when there is no ground way): mirrors Core/Ground.lua
  // yardsFast, which returns the scalars without a table (physical = yards where no terrain cost is known).
  function yardsFast(side, a, b) {
    const g = yards(side, a, b);
    return g ? [g.yards, g.physical !== undefined ? g.physical : g.yards, g.how] : null;
  }
  return { region: regionKey, regionOf, yards, yardsFast };
}

module.exports = { makeGround };
