#!/usr/bin/env node
'use strict';
// build-data.js - Transit offline data compiler.
//
//   node tools\build-data.js            writes tools\out\graph.json, tools\out\walknet.json,
//                                       tools\out\build-report.json, Data\Graph.lua, Data\WalkNet.lua
//                                       and Data\SelfTest.lua (JS planner answers for /ws selftest)
//
// Reads only local files (see CONFIG and SOURCES.md). Deterministic: same inputs, same bytes out.
// Frame everywhere: UnitPosition - x = north, y = west, yards; map = continent/instance id.

const fs = require('fs');
const path = require('path');

// ------------------------------------------------------------------------------------------------ config
const SIBLING_AO = path.resolve(__dirname, '..', '..'); // tools -> iZeroth_Transit -> parent
const AO = process.env.WOW_ADDONS_DIR
  || (fs.existsSync(path.join(SIBLING_AO, 'Reroute'))
    ? SIBLING_AO
    : 'F:\\blizzard\\World of Warcraft\\_forever_\\Interface\\AddOns');
const CONFIG = {
  db2Dir: process.env.WOW_DB2_DIR || path.join(__dirname, 'data', 'db2'), // wago.tools CSV export, build 1.60.1.71139
  db2Build: '1.60.1.71139',
  tripviewDir: path.join(AO, 'AzerothTripview'),                       // GPL-3.0
  fdjWalkNet: path.join(AO, 'ForeverDungeonJournal', 'Data', 'WalkNet.lua'),
  fdjMapMarkers: path.join(AO, 'ForeverDungeonJournal', 'Systems', 'MapMarkers.lua'),
  rxpFlightData: path.join(AO, 'RXPGuides', 'DB', 'forever', 'flightData.lua'), // CC BY-NC-SA 4.0
  whatsTrainingDir: path.join(AO, 'WhatsTraining', 'Classes'),         // MIT
  questieDbDir: path.join(AO, 'QuestieDB'),                            // GPL-3.0 (baked Forever CBOR TOC)
  outDir: path.join(__dirname, 'out'),
  luaOut: path.join(__dirname, '..', 'Data', 'Graph.lua'),
  walkNetLuaOut: path.join(__dirname, '..', 'Data', 'WalkNet.lua'),
  selfTestLuaOut: path.join(__dirname, '..', 'Data', 'SelfTest.lua'),
  routesLuaOut: path.join(__dirname, '..', 'Data', 'Routes.lua'),
  luaChunkChars: 60000,   // longest string literal in Data/WalkNet.lua
  walkMaxYards: 6000,
  detour: 1.3,
};

const luasv = require('./lib/luasv');
const { buildTaxi, buildUiMap, zoneRects, uiToWorld, round } = require('./lib/db2');
const { parseWalknetLua } = require('./lib/walknet');
const { makeGround } = require('./lib/ground');
const { emitFile, emit } = require('./lib/lua-emit');
const { DEFAULT_PARAMS } = require('./lib/router');
const { extractRestAndMailboxes } = require('./lib/questiedb');
const selftest = require('./lib/selftest-cases');

const FACTION_BIT = { Alliance: 1, Horde: 2, Neutral: 3 };
const FAC_NAME = { 1: 'Alliance', 2: 'Horde' };
const r1 = v => round(v, 1);

// Flight-master filter (see SOURCES.md / report): TaxiNodes rows a player can use as a flight master.
const EPL_TOWERS = new Set([84, 85, 86, 87]);   // EPL tower nodes: only 0-copper one-way paths 84->85/86/87 (TBC world-PvP style), no way in
const DRUID_NODES = new Set([62, 63]);          // Nighthaven: druid-only flight masters (paths 62->27, 63->22, cost 0)
const NODE_MAPS = new Set([0, 1]);              // 30 = Alterac Valley (battleground) nodes are left out

// Known landing points of the class teleports (spell_target_position of the Classic server cores, from
// general knowledge - not read from any input; approximate). Dalaran: no landing point known, the
// Dalaran zeppelin dock (AzerothTripview) is used.
const TELEPORT_LANDINGS = {
  3561: { name: 'Stormwind City (Mage Quarter)', map: 0, x: -9003.5, y: 870.0 },
  3562: { name: 'Ironforge (Hall of Mysteries)', map: 0, x: -4613.6, y: -915.4 },
  3563: { name: 'Undercity (Magic Quarter)', map: 0, x: 1773.5, y: 61.1 },
  3565: { name: 'Darnassus', map: 1, x: 9660.8, y: 2513.6 },
  3566: { name: 'Thunder Bluff', map: 1, x: -965.0, y: 283.4 },
  3567: { name: 'Orgrimmar', map: 1, x: 1469.9, y: -4221.5 },
  18960: { name: 'Moonglade', map: 1, x: 7991.9, y: -2679.8 },
};
// Deeprun Tram entrances: the Stormwind one is RestedXP's "Enter the Deeprun Tram" waypoint
// (RXPGuides/Guides/forever/Alliance-1-13_Human.lua: .goto 1453/0,522.000,-8352.101 = world y, x);
// the other three are approximate, from general knowledge. Tunnel side is map 369's own frame.
const TRAM_PORTALS = [
  { id: 'pt:tram-sw', name: 'Deeprun Tram entrance, Stormwind (Dwarven District)', map: 0, x: -8352.1, y: 522.0 },
  { id: 'pt:tram-sw-in', name: 'Deeprun Tram, Stormwind end', map: 369, x: 68.0, y: 2491.0 },
  { id: 'pt:tram-if', name: 'Deeprun Tram entrance, Ironforge (Tinker Town)', map: 0, x: -4839.1, y: -1318.7 },
  { id: 'pt:tram-if-in', name: 'Deeprun Tram, Ironforge end', map: 369, x: -21.0, y: 31.0 },
];

function read(file) { return fs.readFileSync(file, 'utf8'); }
function luaChunk(file) { return luasv.parseLuaChunk(read(file), { lenient: true }).globals; }
function tableAfter(text, marker, file) {
  const i = text.indexOf(marker);
  if (i < 0) throw new Error(`${file}: marker '${marker}' not found`);
  return luasv.parseLuaValue(text.slice(i + marker.length));
}
function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

// Numbers as "n n n " records in string chunks of at most maxChars characters (whole records per chunk).
function chunkRecords(records, maxChars) {
  const out = [];
  let cur = '';
  for (const rec of records) {
    const s = rec.join(' ') + ' ';
    if (cur.length + s.length > maxChars) { out.push(cur); cur = ''; }
    cur += s;
  }
  if (cur) out.push(cur);
  return out;
}

// Data/WalkNet.lua: the walk net in compact form for Core/WalkNet.lua (parsed on first use, then released).
//   TransitWalkNet[map] = { nodeCount, edgeCount, nodes = {"x y x y ", ...}, edges = {"a b yards cost flags ", ...},
//                             avoid = {{side, r, points = {"x y ", ...}}, ...} }   node indices 1-based
//   TransitWalkNet.zones = {{uiMapID, instance, minX, maxX, minY, maxY}, ...}   (zone/city rectangles, file order)
function walkNetLua(walknetOut, maxChars) {
  const L = [];
  L.push('-- Transit walk net. GENERATED by Transit/tools/build-data.js - do not edit by hand.');
  L.push('-- From ForeverDungeonJournal Data/WalkNet.lua (FDJ.WALKNET, FDJ.WALKNET_AVOID; no licence stated, see');
  L.push('-- tools/SOURCES.md) and UiMap zone rectangles. Same content as tools/out/walknet.json, but node indices');
  L.push('-- are 1-based. nodes: "x y " (UnitPosition frame, yards); edges: "a b yards cost flags " (flags 1 Alliance,');
  L.push('-- 2 Horde, 4 a->b walkable, 8 b->a walkable, 16 corridor). Core/WalkNet.lua parses a map on first use.');
  L.push('TransitWalkNet = {');
  L.push('format=1,');
  L.push('zones={' + walknetOut.zones.map(z => emit([z.id, z.instance, z.minX, z.maxX, z.minY, z.maxY])).join(',\n') + '},');
  for (const k of Object.keys(walknetOut.nets).sort((a, b) => a - b)) {
    const n = walknetOut.nets[k];
    const nodes = chunkRecords(n.nodes, maxChars);
    const edges = chunkRecords(n.edges.map(e => [e[0] + 1, e[1] + 1, e[2], e[3], e[4]]), maxChars);
    const avoid = n.avoid.map(a => '{side=' + a.side + ',r=' + (a.r || 90) + ',points={' + chunkRecords(a.points, maxChars).map(s => '"' + s + '"').join(',\n') + '}}');
    L.push('[' + Number(k) + ']={nodeCount=' + n.nodes.length + ',edgeCount=' + n.edges.length + ',');
    L.push('nodes={\n' + nodes.map(s => '"' + s + '"').join(',\n') + '\n},');
    L.push('edges={\n' + edges.map(s => '"' + s + '"').join(',\n') + '\n},');
    L.push('avoid={' + avoid.join(',\n') + '}},');
  }
  L.push('}');
  return L.join('\n') + '\n';
}

// Data/SelfTest.lua: fixed planner cases with the JS planner's answers (tools/lib/selftest-cases.js).
function selfTestLua(graphJson, walknetJson) {
  const graph = JSON.parse(graphJson), walknet = JSON.parse(walknetJson); // exactly what Graph.lua carries
  const cases = selftest.caseList(graph).map(c => {
    const exp = selftest.expected(graph, walknet, c.ctx);
    if (!exp.found) throw new Error('selftest case ' + c.id + ': the JS planner finds no way');
    return { id: c.id, note: c.note, ctx: c.ctx, expect: exp };
  });
  const body = cases.map(c => emit(c)).join(',\n');
  return { lua: '-- Transit planner self-test cases. GENERATED by Transit/tools/build-data.js from the JS planner\n' +
    '-- (tools/lib/router.js) - do not edit by hand. /ws selftest runs Core/Router.lua on each ctx and compares.\n' +
    'TransitSelfTest = {\n' + body + '\n}\n', cases };
}

function build() {
  const t0 = Date.now();
  const report = { notes: [] };

  // ---------------------------------------------------------------- inputs
  const taxi = buildTaxi(CONFIG.db2Dir);
  const uimap = buildUiMap(CONFIG.db2Dir);
  const zones = zoneRects(uimap);
  const tv = luaChunk(path.join(CONFIG.tripviewDir, 'AzerothTripviewData.lua')).ns;
  const piers = luaChunk(path.join(CONFIG.tripviewDir, 'AzerothTripviewPiers.lua')).ns.piers;
  const tvFlights = luaChunk(path.join(CONFIG.tripviewDir, 'AzerothTripviewFlights.lua')).ns.flights;
  const measured = luaChunk(path.join(CONFIG.tripviewDir, 'AzerothTripviewFlightTimes.lua')).ns.flightTimes;
  const fpdb = luaChunk(CONFIG.rxpFlightData).addon.FPDB;
  const walk = parseWalknetLua(read(CONFIG.fdjWalkNet));
  const mmText = read(CONFIG.fdjMapMarkers);
  const Way = tableAfter(mmText, 'local Way = ', 'MapMarkers.lua');
  const RIDES = tableAfter(mmText, 'local RIDES = ', 'MapMarkers.lua');

  const walknetOut = { note: 'ForeverDungeonJournal Data/WalkNet.lua (FDJ.WALKNET, FDJ.WALKNET_AVOID) as JSON, 0-based node indices; zones = UiMap zone rectangles for the router\'s same-zone rules. Generated by Transit tools/build-data.js.', nets: walk.net, zones };
  report.walknet = walk.stats;

  // ---------------------------------------------------------------- regions (FDJ Way: ISLANDS, SHORE, BOXES)
  const rectOf = id => uimap.assignments.find(a => a.uiMapId === id && a.uiMin[0] === 0 && a.uiMax[0] === 1);
  const regions = [];
  {
    // Way.ISLANDS = {[1457]=1001,[1438]=1001}; Way.SHORE = {[1438]={0.84,1002}}: on the Teldrassil map,
    // map y >= 0.84 (south) is Rut'theran Village (1002), the rest of Teldrassil and Darnassus is 1001.
    const shore = Way.SHORE['1438'];
    const t = rectOf(1438);
    const xCut = t.maxX - shore[0] * (t.maxX - t.minX);
    regions.push({ id: shore[1], name: "Rut'theran Village (foot of Teldrassil)", map: t.instance, x0: r1(t.minX), x1: r1(xCut), y0: r1(t.minY), y1: r1(t.maxY) });
    regions.push({ id: Way.ISLANDS['1438'], name: 'Teldrassil and Darnassus (top of the tree)', map: t.instance, x0: r1(xCut), x1: r1(t.maxX), y0: r1(t.minY), y1: r1(t.maxY) });
    const d = rectOf(1457);
    if (!(d.minX >= xCut && d.maxX <= t.maxX && d.minY >= t.minY && d.maxY <= t.maxY)) report.notes.push('Darnassus rectangle is not inside the Teldrassil top region');
    // Way.BOXES = { [1] = { {...} } }: keys exactly 1..n make luasv return a JS array (index 0 = Lua key 1)
    const boxConts = Array.isArray(Way.BOXES) ? Way.BOXES.map((l, i) => [i + 1, l]) : Object.entries(Way.BOXES);
    for (const [cont, list] of boxConts) for (const b of list) {
      // { x from, x to, y from, y to, region, faction = ... }: the faction key makes luasv return an object
      const v = k => (Array.isArray(b) ? b[k - 1] : b[String(k)]);
      const fac = b.faction ? FACTION_BIT[b.faction] : undefined;
      const reg = { id: v(5), name: 'Sardor Isle (Feathermoon Stronghold)', map: Number(cont), x0: v(1), x1: v(2), y0: v(3), y1: v(4) };
      if (![reg.id, reg.x0, reg.x1, reg.y0, reg.y1].every(Number.isFinite) || reg.x0 > reg.x1 || reg.y0 > reg.y1) throw new Error('bad FDJ Way.BOXES row');
      if (fac) reg.faction = fac;
      regions.push(reg);
    }
    for (const reg of regions) {
      const net = walk.net[reg.map];
      let n = 0;
      if (net) for (const p of net.nodes) if (p[0] >= reg.x0 && p[0] <= reg.x1 && p[1] >= reg.y0 && p[1] <= reg.y1) n++;
      reg.netNodes = n;
      if (!n) reg.noNet = true;
    }
  }

  // ---------------------------------------------------------------- hubs: flight masters
  const hubs = [];
  const hubById = new Map();
  const addHub = h => { if (hubById.has(h.id)) throw new Error('duplicate hub ' + h.id); hubs.push(h); hubById.set(h.id, h); return h; };

  const candidate = n => n.f !== 0 && !n.obsolete && NODE_MAPS.has(n.instance) && !EPL_TOWERS.has(n.id);
  const cand = new Set(taxi.nodes.filter(candidate).map(n => n.id));
  const linked = new Set();
  for (const e of taxi.edges) if (cand.has(e.from) && cand.has(e.to) && e.yards > 0) { linked.add(e.from); linked.add(e.to); }
  const dropped = taxi.nodes.filter(n => !linked.has(n.id)).map(n => {
    let why = n.f === 0 ? 'Flags has no faction bit (not a flight master)' : n.obsolete ? 'zz name (obsolete)' : !NODE_MAPS.has(n.instance) ? 'map ' + n.instance + ' (battleground)' : EPL_TOWERS.has(n.id) ? 'EPL tower: only 0-cost one-way paths out, no paths in' : 'no flight path to another usable node';
    return { id: n.id, name: n.name, why };
  });
  report.taxiNodesDropped = dropped;
  for (const n of taxi.nodes) {
    if (!linked.has(n.id)) continue;
    const h = { id: 'fp' + n.id, kind: 'fp', name: n.name, map: n.instance, x: r1(n.x), y: r1(n.y), faction: n.f, taxiNode: n.id };
    if (DRUID_NODES.has(n.id)) h.class = 'DRUID';
    addHub(h);
  }

  // ---------------------------------------------------------------- hubs: docks
  const transports = [];
  const pierFor = (key, i) => { const p = piers[key]; if (!p) return null; return Array.isArray(p) ? p[i] : p[String(i + 1)]; };
  for (const r of tv.routes) {
    const fac = FACTION_BIT[r.faction];
    if (!fac) throw new Error('unknown faction ' + r.faction + ' on ' + r.key);
    const tr = { key: r.key, kind: r.kind, faction: fac, vessel: r.vessel, period: r.period, docks: [] };
    if (r.twin) tr.twin = r.twin;
    r.docks.forEach((d, i) => {
      const others = r.docks.filter((_, j) => j !== i).map(o => o.place);
      const p = pierFor(r.key, i);
      const id = 'dk:' + r.key + ':' + (i + 1);
      addHub({ id, kind: 'dock', name: `${d.place} (${r.kind} to ${others.join(', ')})`, map: d.map, x: r1(p ? p[0] : d.x), y: r1(p ? p[1] : d.y), faction: fac, route: r.key, dock: i + 1 });
      tr.docks.push({ hub: id, arrive: d.arrive, depart: d.depart });
    });
    transports.push(tr);
  }

  // ---------------------------------------------------------------- hubs: portals
  const portals = [];
  {
    const tp = RIDES.filter(r => r.kind === 'portal');
    if (tp.length !== 2) report.notes.push('expected 2 Teldrassil portal rides in FDJ RIDES, found ' + tp.length);
    const ids = [];
    for (const r of tp) {
      const w = uiToWorld(uimap, r.from[0], r.from[1], r.from[2]);
      const nm = r.from[0] === 1457 ? 'Darnassus portal (to Rut\'theran Village)' : 'Rut\'theran Village portal (to Darnassus)';
      const id = r.from[0] === 1457 ? 'pt:darnassus' : 'pt:ruttheran';
      addHub({ id, kind: 'portal', name: nm, map: w.map, x: r1(w.x), y: r1(w.y), faction: r.faction ? FACTION_BIT[r.faction] : 3 });
      ids.push({ id, to: r.to[0] === 1457 ? 'pt:darnassus' : 'pt:ruttheran', faction: r.faction ? FACTION_BIT[r.faction] : 3 });
    }
    for (const p of ids) portals.push({ from: p.id, to: p.to, seconds: 2, faction: p.faction });
    for (const p of TRAM_PORTALS) addHub({ id: p.id, kind: 'portal', name: p.name, map: p.map, x: p.x, y: p.y, faction: 1, approx: true });
    portals.push({ from: 'pt:tram-sw', to: 'pt:tram-sw-in', seconds: 0, faction: 1, approx: true });
    portals.push({ from: 'pt:tram-sw-in', to: 'pt:tram-sw', seconds: 0, faction: 1, approx: true });
    portals.push({ from: 'pt:tram-if', to: 'pt:tram-if-in', seconds: 0, faction: 1, approx: true });
    portals.push({ from: 'pt:tram-if-in', to: 'pt:tram-if', seconds: 0, faction: 1, approx: true });
  }

  // FDJ RIDES (boats/zeppelins, where the dock NPCs stand) vs AzerothTripview docks: distance check only.
  report.ridesVsDocks = [];
  for (const r of RIDES.filter(x => x.kind !== 'portal')) {
    for (const end of [r.from, r.to]) {
      const w = uiToWorld(uimap, end[0], end[1], end[2]);
      if (!w) { report.ridesVsDocks.push({ uiMap: end[0], note: 'uiMap not in UiMapAssignment' }); continue; }
      let best = null;
      for (const h of hubs) if (h.kind === 'dock' && h.map === w.map) { const d = Math.hypot(h.x - w.x, h.y - w.y); if (!best || d < best.d) best = { hub: h.id, d }; }
      report.ridesVsDocks.push({ kind: r.kind, uiMap: end[0], world: [r1(w.x), r1(w.y)], nearestDock: best && best.hub, yards: best && r1(best.d) });
    }
  }

  // ---------------------------------------------------------------- inns (FDJ Way.INNS) for hearth presets
  const inns = Way.INNS.map(r => { const w = uiToWorld(uimap, r[0], r[1], r[2]); return { name: r.length > 4 ? `${r[4]} (${r[3]})` : r[3], map: w.map, x: r1(w.x), y: r1(w.y), uiMap: r[0] }; });

  // ---------------------------------------------------------------- rest areas & mailboxes (QuestieDB Forever)
  const poi = extractRestAndMailboxes({ questieDbDir: CONFIG.questieDbDir, db2Dir: CONFIG.db2Dir, uimap, hubs, walknet: walknetOut });
  const { restAreas, mailboxes } = poi;
  report.poi = poi.report;

  // ---------------------------------------------------------------- flights (direct hops)
  // speed fit for hops with no time: least squares t = yards / v over direct hops that have a measured time
  let sxy = 0, sxx = 0, nfit = 0;
  for (const e of taxi.edges) {
    if (!linked.has(e.from) || !linked.has(e.to) || e.yards <= 0) continue;
    for (const fac of ['Alliance', 'Horde']) {
      const t = measured[fac] && measured[fac][e.from + '>' + e.to];
      const a = taxi.byId.get(e.from), b = taxi.byId.get(e.to);
      if (t !== undefined && (a.f & FACTION_BIT[fac]) && (b.f & FACTION_BIT[fac])) { sxy += t * e.yards; sxx += e.yards * e.yards; nfit++; }
    }
  }
  const secPerYard = sxy / sxx;
  report.flightSpeedFit = { yardsPerSecond: round(1 / secPerYard, 3), n: nfit };
  const rxpTime = (fac, a, b) => { const row = fpdb[fac] && fpdb[fac][String(a)]; const v = row && row[String(b)]; return typeof v === 'number' ? v : undefined; };
  const flights = [];
  const seenHop = new Set();
  const dupHops = [];
  const srcCount = { measured: 0, rxp: 0, estimated: 0 };
  const estimatedHops = [];
  const yardsCheck = [];
  for (const e of taxi.edges) {
    if (!linked.has(e.from) || !linked.has(e.to) || e.yards <= 0) continue;
    const key = e.from + '>' + e.to;
    if (seenHop.has(key)) { dupHops.push({ key, pathId: e.pathId }); continue; }
    seenHop.add(key);
    const a = taxi.byId.get(e.from), b = taxi.byId.get(e.to);
    const tvf = tvFlights[e.from + ':' + e.to];
    if (tvf) yardsCheck.push(Math.abs(tvf[0] - e.yards) / e.yards);
    const per = [];
    for (const s of [1, 2]) {
      if (!(a.f & s) || !(b.f & s)) continue;
      const fac = FAC_NAME[s];
      let sec, src;
      if (measured[fac] && measured[fac][key] !== undefined) { sec = measured[fac][key]; src = 'measured'; }
      else if (rxpTime(fac, e.from, e.to) !== undefined) { sec = rxpTime(fac, e.from, e.to); src = 'rxp'; }
      else { sec = r1(e.yards * secPerYard); src = 'estimated'; }
      per.push({ s, sec, src });
    }
    const out = (faction, sec, src) => {
      const f = { from: 'fp' + e.from, to: 'fp' + e.to, seconds: sec, faction, src, yards: Math.round(e.yards) };
      if (DRUID_NODES.has(e.from) || DRUID_NODES.has(e.to)) f.class = 'DRUID';
      flights.push(f); srcCount[src]++;
      if (src === 'estimated') estimatedHops.push(`${a.name} -> ${b.name} (${FAC_NAME[faction] || 'both'}, ${sec} s)`);
    };
    if (per.length === 2 && per[0].sec === per[1].sec && per[0].src === per[1].src) out(3, per[0].sec, per[0].src);
    else for (const p of per) out(p.s, p.sec, p.src);
  }
  yardsCheck.sort((x, y) => x - y);
  report.flights = { hops: flights.length, bySource: srcCount, duplicateTaxiPathRows: dupHops, estimatedHops, yardsVsTripviewFlights: { n: yardsCheck.length, medianRelDiff: round(quantile(yardsCheck, 0.5), 5), maxRelDiff: round(yardsCheck[yardsCheck.length - 1] || 0, 5) } };

  // multi-hop check: measured whole trips vs the router's model (sum of direct hops + stop time per stop)
  {
    const STOP = DEFAULT_PARAMS.flightStop;
    const res = [];
    for (const fac of ['Alliance', 'Horde']) {
      const s = FACTION_BIT[fac];
      const adj = new Map();
      for (const f of flights) if (f.faction & s) { if (!adj.has(f.from)) adj.set(f.from, []); adj.get(f.from).push(f); }
      const direct = new Set(flights.filter(f => f.faction & s).map(f => f.from + '>' + f.to));
      for (const key of Object.keys(measured[fac] || {})) {
        const [a, b] = key.split('>').map(Number);
        const A = 'fp' + a, B = 'fp' + b;
        if (direct.has(A + '>' + B) || !hubById.has(A) || !hubById.has(B)) continue;
        // Dijkstra on time (hop seconds + stop for every hop after the first)
        const dist = new Map([[A, 0]]), hops = new Map([[A, 0]]), done = new Set();
        for (;;) {
          let u = null, bd = Infinity;
          for (const [k, d] of dist) if (!done.has(k) && d < bd) { bd = d; u = k; }
          if (u === null || u === B) break;
          done.add(u);
          for (const f of adj.get(u) || []) {
            const nd = bd + f.seconds + (u === A ? 0 : STOP);
            if (!dist.has(f.to) || nd < dist.get(f.to)) { dist.set(f.to, nd); hops.set(f.to, hops.get(u) + 1); }
          }
        }
        if (dist.has(B)) res.push({ fac, key, measured: measured[fac][key], model: dist.get(B), hops: hops.get(B) });
      }
    }
    const err = res.map(r => r.measured - r.model).sort((x, y) => x - y);
    const abs = err.map(Math.abs).sort((x, y) => x - y);
    report.multiHopCheck = { n: res.length, stopSecondsAssumed: STOP, medianSignedErr_measuredMinusModel: round(quantile(err, 0.5), 1), p10: round(quantile(err, 0.1), 1), p90: round(quantile(err, 0.9), 1), medianAbsErr: round(quantile(abs, 0.5), 1), p90AbsErr: round(quantile(abs, 0.9), 1), note: 'measured trips may follow another chain than the fastest one modelled' };
  }

  // ---------------------------------------------------------------- teleports
  const teleports = [];
  {
    const files = { MAGE: 'Mage.lua', DRUID: 'Druid.lua', SHAMAN: 'Shaman.lua' };
    for (const cls of Object.keys(files)) {
      const text = read(path.join(CONFIG.whatsTrainingDir, files[cls]));
      for (const line of text.split(/\r?\n/)) {
        if (!/n = "(Teleport: [^"]+|Astral Recall)"/.test(line)) continue;
        const m = /\{.*\}/.exec(line);
        const row = luasv.parseLuaValue(m[0]);
        const t = { spell: row.id, name: row.n, class: cls, faction: row.faction ? FACTION_BIT[row.faction] : 3, level: row.level, cast: 10 };
        if (row.n === 'Astral Recall') { t.hearth = true; teleports.push(t); continue; }
        let to = TELEPORT_LANDINGS[row.id];
        if (!to && /Dalaran/.test(row.n)) {
          const h = hubById.get('dk:ZI_DA:1');
          to = { name: 'Dalaran (zeppelin dock; real landing point unknown)', map: h.map, x: h.x, y: h.y };
        }
        if (!to) { report.notes.push('no landing point for ' + row.n + ' (' + row.id + '), left out'); continue; }
        t.to = Object.assign({}, to, { approx: true });
        if (row.est) t.estimated = true; // WhatsTraining marks the level/cost as estimated
        teleports.push(t);
      }
    }
  }

  // ---------------------------------------------------------------- walk matrix
  const ground = makeGround(walknetOut, regions, { detour: CONFIG.detour });
  const walkOut = {};
  const howCount = {};
  const hubJoin = [];
  for (const h of hubs) {
    if (!ground.hasNet(h.map)) continue;
    const reg = ground.regionOf(h.faction & 1 ? 1 : 2, h);
    const jd = Math.min(...[1, 2].filter(s => h.faction & s).map(s => ground.joinDist(s, h)));
    hubJoin.push({ hub: h.id, name: h.name, joinYards: Number.isFinite(jd) ? r1(jd) : null, region: reg ? reg.id : null });
  }
  for (const mapKey of Object.keys(walknetOut.nets)) {
    const map = Number(mapKey);
    const list = hubs.filter(h => h.map === map);
    const ent = new Map(); // "a|b" -> [a, b, yA, yH]
    for (const b of list) for (const s of [1, 2]) {
      if (!(b.faction & s)) continue;
      for (const a of list) {
        if (a === b || !(a.faction & s)) continue;
        if (Math.hypot(a.x - b.x, a.y - b.y) > CONFIG.walkMaxYards) continue;
        const g = ground.yards(s, a, b);
        if (!g || g.yards > CONFIG.walkMaxYards) continue;
        // A hub far off the net keeps only local links (ground.hubLinkOk); far places via an on-net neighbour.
        if (!ground.hubLinkOk(s, a, b, g, true, true)) { howCount['dropped-offnet'] = (howCount['dropped-offnet'] || 0) + 1; continue; }
        howCount[g.how] = (howCount[g.how] || 0) + 1;
        const k = a.id + '|' + b.id;
        let row = ent.get(k);
        if (!row) { row = [a.id, b.id, -1, -1]; ent.set(k, row); }
        row[1 + s] = Math.round(g.yards);
      }
    }
    walkOut[mapKey] = Array.from(ent.values()).sort((p, q) => (p[0] < q[0] ? -1 : p[0] > q[0] ? 1 : p[1] < q[1] ? -1 : p[1] > q[1] ? 1 : 0));
  }
  // hubs without walk links (for a side they serve)
  const noWalk = [];
  for (const h of hubs) {
    if (!ground.hasNet(h.map)) continue;
    for (const s of [1, 2]) {
      if (!(h.faction & s)) continue;
      const rows = walkOut[h.map].filter(r => (r[0] === h.id || r[1] === h.id) && r[1 + s] >= 0);
      if (!rows.length) noWalk.push({ hub: h.id, name: h.name, side: FAC_NAME[s] });
    }
  }
  report.walk = { pairs: Object.fromEntries(Object.entries(walkOut).map(([k, v]) => [k, v.length])), how: howCount, hubsWithoutWalkLinks: noWalk, hubJoinDistances: hubJoin.filter(j => j.joinYards === null || j.joinYards > 100) };

  // ---------------------------------------------------------------- assemble
  const graph = {
    format: 1,
    meta: {
      frame: 'UnitPosition: x = north, y = west, yards; map = continent/instance id (0 Eastern Kingdoms, 1 Kalimdor, 369 Deeprun Tram own frame, 2991 Zephras Isle)',
      factions: '1 Alliance, 2 Horde, 3 both',
      walk: 'walk[map] = {from, to, yardsAlliance, yardsHorde}; -1 = no way for that faction or longer than walkMaxYards. Maps with no walk net (369, 2991) are not listed: straight line x detour at run time.',
      transports: 'docks in loop order; arrive/depart = seconds into the loop; depart < arrive: the stay wraps over the loop end. Cycle position = (now - epoch) mod period. hub.dock is the 1-based index into docks.',
      sources: 'see Transit/tools/SOURCES.md',
      db2Build: CONFIG.db2Build, tripviewBuild: tv.build, walkMaxYards: CONFIG.walkMaxYards, walkDetour: CONFIG.detour,
      flightYardsPerSecond: round(1 / secPerYard, 3),
    },
    hubs, walk: walkOut, flights, transports, portals, teleports, regions, inns, restAreas, mailboxes,
  };

  // integrity
  for (const f of flights) if (!hubById.has(f.from) || !hubById.has(f.to)) throw new Error('flight to unknown hub ' + f.from + ' ' + f.to);
  for (const p of portals) if (!hubById.has(p.from) || !hubById.has(p.to)) throw new Error('portal to unknown hub');
  for (const t of transports) for (const d of t.docks) if (!hubById.has(d.hub)) throw new Error('dock to unknown hub');

  fs.mkdirSync(CONFIG.outDir, { recursive: true });
  const json = JSON.stringify(graph);
  fs.writeFileSync(path.join(CONFIG.outDir, 'graph.json'), json + '\n');
  const walknetJson = JSON.stringify(walknetOut);
  fs.writeFileSync(path.join(CONFIG.outDir, 'walknet.json'), walknetJson + '\n');
  const wnLua = walkNetLua(walknetOut, CONFIG.luaChunkChars);
  fs.mkdirSync(path.dirname(CONFIG.walkNetLuaOut), { recursive: true });
  fs.writeFileSync(CONFIG.walkNetLuaOut, wnLua);
  const st = selfTestLua(json, walknetJson);
  fs.writeFileSync(CONFIG.selfTestLuaOut, st.lua);
  report.selfTest = st.cases.map(c => ({ id: c.id, seconds: c.expect.seconds, modes: c.expect.modes }));
  const routesLua = writeRoutesLua(tv);
  const lua = emitFile('TransitGraph', graph, [
    'Transit travel graph. GENERATED by Transit/tools/build-data.js - do not edit by hand.',
    'Inputs and licences: Transit/tools/SOURCES.md (includes GPL-3.0 AzerothTripview data and',
    'CC BY-NC-SA 4.0 RestedXP flight times). Same content as tools/out/graph.json.',
  ]);
  fs.mkdirSync(path.dirname(CONFIG.luaOut), { recursive: true });
  fs.writeFileSync(CONFIG.luaOut, lua);
  report.counts = { hubs: hubs.length, fp: hubs.filter(h => h.kind === 'fp').length, docks: hubs.filter(h => h.kind === 'dock').length, portalsHubs: hubs.filter(h => h.kind === 'portal').length, flights: flights.length, transports: transports.length, portals: portals.length, teleports: teleports.length, regions: regions.length, inns: inns.length, restAreas: restAreas.length, mailboxes: mailboxes.length };
  report.sizes = { graphJson: Buffer.byteLength(json), graphLua: Buffer.byteLength(lua), routesLua: Buffer.byteLength(routesLua),walkNetLua: Buffer.byteLength(wnLua), selfTestLua: Buffer.byteLength(st.lua) };
  report.ms = Date.now() - t0;
  fs.writeFileSync(path.join(CONFIG.outDir, 'build-report.json'), JSON.stringify(report, null, 1) + '\n');
  return report;
}

// ------------------------------------------------------------------------------------------------ Data/Routes.lua
// What Core/Clock.lua needs beyond TransitGraph.transports, from AzerothTripviewData.lua (GPL-3.0):
// per route the ship's position every `step` (1) seconds, kept at full rate (the ride fit works on
// 0.25-s samples against these), as tenths of a yard, delta-encoded in a comma string; `maps` runs
// {first sample (0-based), continent}; `jumps` = 0-based samples after which the ship teleports;
// a bounding box per map (so a route is only decoded when you are near it); dock places and the
// raw dock spots (Tripview's "at the dock" test uses them, not the piers). `clock` = Tripview's
// server-counter constants (AzerothTripview.lua, CLOCK).
function routesData(tv) {
  const routes = {};
  for (const r of tv.routes) {
    const enc = list => {
      let prev = 0;
      return list.map(v => { const t = Math.round(v * 10); const d = t - prev; prev = t; return d; }).join(',');
    };
    const n = r.x.length;
    if (r.y.length !== n) throw new Error('x/y length differ on ' + r.key);
    const runs = r.maps;
    const m = new Array(n);
    for (let i = 0; i < runs.length; i += 2) { const last = (i + 2 < runs.length ? runs[i + 2] : n) - 1; for (let s = runs[i]; s <= last; s++) m[s] = runs[i + 1]; }
    const box = {};
    for (let s = 0; s < n; s++) {
      const x = Math.round(r.x[s] * 10) / 10, y = Math.round(r.y[s] * 10) / 10;
      const b = box[m[s]];
      if (!b) box[m[s]] = [x, x, y, y];
      else { b[0] = Math.min(b[0], x); b[1] = Math.max(b[1], x); b[2] = Math.min(b[2], y); b[3] = Math.max(b[3], y); }
    }
    const jumps = Object.keys(r.jumps || {}).map(Number).sort((a, b) => a - b);
    const out = { clockq: r.clockq || 2, step: r.step || 1, n, maps: runs, box, x: enc(r.x), y: enc(r.y),
      places: r.docks.map(d => d.place), spots: r.docks.map(d => [d.map, r1(d.x), r1(d.y)]) };
    if (jumps.length) out.jumps = jumps;
    routes[r.key] = out;
  }
  return { format: 1, build: tv.build, clock: { wrap: 4294967.296, lag: 1, tol: 2.5 }, routes };
}

function writeRoutesLua(tv) {
  const lua = emitFile('TransitRoutes', routesData(tv), [
    'Transit transport traces for Core/Clock.lua. GENERATED by Transit/tools/build-data.js - do not edit by hand.',
    'From AzerothTripviewData.lua (GPL-3.0, see Transit/tools/SOURCES.md). x/y: tenths of a yard, delta-encoded.',
  ]);
  fs.mkdirSync(path.dirname(CONFIG.routesLuaOut), { recursive: true });
  fs.writeFileSync(CONFIG.routesLuaOut, lua);
  return lua;
}

if (require.main === module && process.argv.includes('--routes')) {
  const lua = writeRoutesLua(luaChunk(path.join(CONFIG.tripviewDir, 'AzerothTripviewData.lua')).ns);
  console.log('Data/Routes.lua: ' + Buffer.byteLength(lua) + ' bytes');
} else if (require.main === module) {
  const rep = build();
  console.log(JSON.stringify({ counts: rep.counts, sizes: rep.sizes, flights: { bySource: rep.flights.bySource, yards: rep.flights.yardsVsTripviewFlights }, multiHop: rep.multiHopCheck, walk: { pairs: rep.walk.pairs, how: rep.walk.how, noWalk: rep.walk.hubsWithoutWalkLinks.length }, notes: rep.notes, ms: rep.ms }, null, 1));
}

module.exports = { build, CONFIG };
