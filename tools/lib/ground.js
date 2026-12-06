'use strict';
// ground.js - walking/riding distance between two points on one map, shared by build-data.js (hub matrix)
// and router.js (origin/destination/hearth/teleport attachments), so both use the same rules.
//
//   makeGround(unused, regions, params) -> { region(side, p), regionOf(side, p), yards(side, a, b), path(side, a, b) }
//
// regions: graph.regions: [{id, map, x0, x1, y0, y1, faction?}] - places the ground cannot leave
//          (Teldrassil top, Rut'theran Village, Sardor Isle for the Alliance), from tools/data/world-facts.json.
// params:  { detour = 1.3, terrain?(a, b) -> yards | null }
// Points: {map, x, y} in the UnitPosition frame.
//
// yards() rules, in order:
//   different map or different region -> null (no ground way)
//   params.terrain(a, b) gives yards  -> those yards                  (how: 'terrain')
//   otherwise                         -> straight line x detour       (how: 'nonet')
// path() is the polyline {a, b}.

function makeGround(_unused, regions, params) {
  const detour = (params && params.detour) || 1.3;
  const terrain = params && params.terrain;
  function regionOf(side, p) {
    for (const r of regions || []) {
      if (r.map !== p.map) continue;
      if (r.faction && !(r.faction & side)) continue;
      if (p.x >= r.x0 && p.x <= r.x1 && p.y >= r.y0 && p.y <= r.y1) return r;
    }
    return null;
  }
  function regionKey(side, p) { const r = regionOf(side, p); return r ? 'r' + r.id : 'm' + p.map; }
  function yards(side, a, b) {
    if (a.map !== b.map) return null;
    const ra = regionOf(side, a), rb = regionOf(side, b);
    if ((ra ? ra.id : null) !== (rb ? rb.id : null)) return null;
    const straight = Math.hypot(a.x - b.x, a.y - b.y);
    if (terrain) {
      const ty = terrain(a, b);
      if (ty) return { yards: ty, how: 'terrain', straight };
    }
    return { yards: straight * detour, how: 'nonet', straight };
  }
  function path(side, a, b) { return [{ x: a.x, y: a.y }, { x: b.x, y: b.y }]; }
  // no net, so no hub that is "off the net": every ground link is kept (router.js still calls this)
  function hubLinkOk() { return true; }
  return { region: regionKey, regionOf, yards, path, hubLinkOk };
}

module.exports = { makeGround };
