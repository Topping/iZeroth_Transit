'use strict';
// ground.js - walking/riding distance between two points on one map, shared by build-data.js (hub matrix)
// and router.js (origin/destination/hearth/teleport attachments), so both use the same rules.
//
//   makeGround(walknetData, regions, params) -> { region(side, p), yards(side, a, b), joinDist(side, p), hasNet(map) }
//
// walknetData: tools/out/walknet.json: { nets: {map: {nodes, edges, avoid, meshFrom?}}, zones: [zone rects] }
// regions:     graph.regions: [{id, map, x0, x1, y0, y1, faction?, noNet?}] - places the ground cannot leave
//              (Teldrassil top, Rut'theran Village, Sardor Isle for the Alliance), after ForeverDungeonJournal Way.
// Points: {map, x, y} in the UnitPosition frame.
//
// yards() rules, in order:
//   different map or different region           -> null (no ground way)
//   map without a walk net, or a noNet region   -> straight line x detour           (how: 'nonet')
//   the net's route() (FDJ Aim rules)           -> its yards (net way or a straight line it judged walkable),
//                                                  except 'netsane', where the net way is kept (how: 'net-long')
//   route() found no net way at all             -> straight line x detour           (how: 'offnet')
//   an end > OFFNET_JOIN yd from the net, straight line <= both join distances + OFFNET_SHORT_SLACK and
//   straight x detour shorter than the net way  -> straight line x detour           (how: 'offnet-short')

const { createWalkNet } = require('./walknet');
const OFFNET_JOIN = 150, OFFNET_SHORT_SLACK = 600, OFFNET_HUB_JOIN = 200;
const { makeZoneLocator } = require('./db2');

const nets = new WeakMap();

function netsFor(walknetData) {
  let n = nets.get(walknetData);
  if (!n) {
    const loc = makeZoneLocator(walknetData.zones || []);
    n = { byMap: new Map(), loc };
    for (const k of Object.keys(walknetData.nets || {})) {
      const map = Number(k);
      n.byMap.set(map, { data: walknetData.nets[k], net: null, map });
    }
    nets.set(walknetData, n);
  }
  return n;
}

function makeGround(walknetData, regions, params) {
  const detour = (params && params.detour) || 1.3;
  const N = netsFor(walknetData);
  function netOf(map) {
    const e = N.byMap.get(map);
    if (!e) return null;
    if (!e.net) e.net = createWalkNet(e.data, { zoneAt: (x, y) => N.loc.zoneAt(map, x, y) });
    return e.net;
  }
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
    const net = netOf(a.map);
    if (!net || (ra && ra.noNet)) return { yards: straight * detour, how: 'nonet', straight };
    const r = net.route(side, a.x, a.y, b.x, b.y);
    if (r.reason === 'no-net-way') return { yards: straight * detour, how: 'offnet', straight };
    // FDJ's 'netsane' (net way > 6 x straight + 600 -> point straight) suits an arrow, not a travel time:
    // it fires across real barriers (Menethil -> Ironforge, Hyjal -> Azshara). Here the net way is kept.
    const useNet = r.useNet || r.reason === 'netsane';
    const netYards = r.useNet ? r.yards : r.netYards;
    // An end far off the net (e.g. Stormwind's Dwarven District, which the net does not enter) makes the net
    // way go round whatever the net does cover; there the straight line x detour is the saner bound.
    // Only when the straight line is not much longer than getting onto the net anyway (a pier 176 yd off the
    // net must not get a straight line over the mountains to Ironforge).
    if (useNet && straight * detour < netYards) {
      const ja = joinDist(side, a), jb = joinDist(side, b);
      if (Math.max(ja, jb) > OFFNET_JOIN && straight <= ja + jb + OFFNET_SHORT_SLACK) {
        return { yards: straight * detour, how: 'offnet-short', straight, netYards };
      }
    }
    if (useNet) return { yards: netYards, how: r.useNet ? 'net' : 'net-long', straight };
    return { yards: r.yards, how: r.reason, straight };
  }
  const joinMemo = new Map();
  function joinDist(side, p) {
    const k = side + '|' + p.map + '|' + p.x + '|' + p.y;
    let d = joinMemo.get(k);
    if (d === undefined) { const net = netOf(p.map); d = net ? net.joinDist(side, p.x, p.y) : Infinity; joinMemo.set(k, d); }
    return d;
  }
  // A hub far off the net (Stormwind's tram entrance, Powderfuse Port's pier) joins it by a straight line that
  // can cross a wall or water, so it keeps only local ground links: false when the link a->b (result g of
  // yards()) should be dropped. hubEnds: which of a, b are fixed hubs (start/destination points are exempt).
  function hubLinkOk(side, a, b, g, aHub, bHub) {
    if (!g || g.how === 'nonet') return true;
    const ja = joinDist(side, a), jb = joinDist(side, b);
    const off = (aHub && ja > OFFNET_HUB_JOIN) || (bHub && jb > OFFNET_HUB_JOIN);
    return !off || g.straight <= ja + jb + OFFNET_SHORT_SLACK;
  }
  return { region: regionKey, regionOf, yards, joinDist, hubLinkOk, hasNet: m => N.byMap.has(m), netOf };
}

module.exports = { makeGround };
