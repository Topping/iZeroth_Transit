'use strict';
// Known flight path tracking & filtering tests (Core/State.lua + Core/Main.lua + Core/Router.lua).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { newState, readToc, ROOT } = require('./lua-harness');

const TOC = readToc('iZeroth_Transit.toc');

function boot(setupLua = '') {
  const h = newState();
  h.file('tools/test/wow-mock.lua');
  if (setupLua) h.exec(setupLua);
  for (const f of TOC) h.file(f);
  return h;
}

test('with no flight paths discovered, KnownTaxi is empty (never "all") and routing does not suggest flights', () => {
  // Real WoW MapTaxiNodeInfo has no isUndiscovered field and may list all map nodes
  const h = boot(`
    C_TaxiMap.GetTaxiNodesForMap = function(m)
      if m == 1414 then return { { nodeID = 23, name = "Orgrimmar" }, { nodeID = 25, name = "Crossroads" }, { nodeID = 40, name = "Gadgetzan" } } end
      return {}
    end
  `);
  h.exec(`
    __fire("ADDON_LOADED", "iZeroth_Transit")
    __fire("PLAYER_LOGIN")
    for i = 1, 80 do __tick(0.05) end
    local known, count, note = Transit.State.KnownTaxi()
    local ctx = Transit.State.BuildCtx({ name = "Crossroads", map = 1, x = -441.8, y = -2596.1 })
    ctx.noAlternatives = true
    local res = Transit.Router.Plan(TransitGraph, ctx)
    local nearest = Transit.Catalog.NearestFlightMasters(3)
    __out = {
      isAll = known == "all",
      count = count,
      note = note,
      modes = res.best and Transit.Router.ModeSeq(res.best.legs) or "none",
      nearestCount = #nearest,
    }
  `);
  const o = h.json('__out');
  assert.equal(o.isAll, false, 'KnownTaxi must not fall back to "all"');
  assert.equal(o.count, 0);
  assert.ok(!o.modes.includes('fly'), 'must not suggest fly legs when no flight paths are known, got: ' + o.modes);
  assert.ok(o.nearestCount > 0, 'NearestFlightMasters quick button still finds nearby flight masters to walk to');
});

test('TAXIMAP_OPENED only records Current/Reachable/DISTANT nodes on the open taxi map, never Unreachable/NONE', () => {
  const h = boot(`
    C_TaxiMap.GetTaxiNodesForMap = function() return {} end
    Enum = { FlightPathState = { Current = 0, Reachable = 1, Unreachable = 2 } }
    GetTaxiMapID = function() return 1414 end
    local slotTypes = { [1] = "CURRENT", [2] = "REACHABLE", [3] = "NONE", [4] = "DISTANT" }
    TaxiNodeGetType = function(slot) return slotTypes[slot] end
    C_TaxiMap.GetAllTaxiNodes = function(m)
      if m == 1414 then
        return {
          { nodeID = 23, state = 0, slotIndex = 1 }, -- Orgrimmar: CURRENT -> known
          { nodeID = 25, state = 1, slotIndex = 2 }, -- Crossroads: REACHABLE -> known
          { nodeID = 40, state = 2, slotIndex = 3 }, -- Gadgetzan: NONE -> NOT known
          { nodeID = 42, state = 2, slotIndex = 4 }, -- Camp Mojache: DISTANT -> known
          { nodeID = 53, state = 2 },                -- Everlook: Unreachable, no slot -> NOT known
        }
      elseif m == 1415 then
        return { { nodeID = 11, state = 1 } }        -- Undercity on other continent -> must not be queried
      end
      return {}
    end
  `);
  h.exec(`
    __fire("ADDON_LOADED", "iZeroth_Transit")
    __fire("PLAYER_LOGIN")
    __fire("TAXIMAP_OPENED")
    local known, count = Transit.State.KnownTaxi()
    -- Plan Orgrimmar FP -> Crossroads FP (both known: should fly)
    __mock.px, __mock.py, __mock.inst = 1677.6, -4315.7, 1
    local ctxKnown = Transit.State.BuildCtx({ name = "Crossroads", map = 1, x = -441.8, y = -2596.1 })
    ctxKnown.noAlternatives = true
    local resKnown = Transit.Router.Plan(TransitGraph, ctxKnown)
    -- Plan Orgrimmar FP -> Gadgetzan FP (Gadgetzan NOT known: must not land at Gadgetzan via fly)
    local ctxUnknown = Transit.State.BuildCtx({ name = "Gadgetzan", map = 1, x = -7048.9, y = -3780.4 })
    ctxUnknown.noAlternatives = true
    local resUnknown = Transit.Router.Plan(TransitGraph, ctxUnknown)
    local unknownEnds = {}
    for _, l in ipairs(resUnknown.best.legs) do
      if l.mode == "fly" then unknownEnds[#unknownEnds + 1] = l.to.hub end
    end
    __out = {
      count = count,
      has23 = known[23] == true,
      has25 = known[25] == true,
      has40 = known[40] == true,
      has42 = known[42] == true,
      has53 = known[53] == true,
      has11 = known[11] == true,
      modesKnown = Transit.Router.ModeSeq(resKnown.best.legs),
      unknownFlyTargets = unknownEnds,
    }
  `);
  const o = h.json('__out');
  assert.equal(o.count, 3);
  assert.equal(o.has23, true, 'Current node recorded');
  assert.equal(o.has25, true, 'Reachable node recorded');
  assert.equal(o.has42, true, 'DISTANT node recorded');
  assert.equal(o.has40, false, 'NONE node must not be recorded');
  assert.equal(o.has53, false, 'Unreachable node without DISTANT must not be recorded');
  assert.equal(o.has11, false, 'Other continent must not be queried on TAXIMAP_OPENED');
  assert.equal(o.modesKnown, 'fly', 'should fly between two known flight masters');
  assert.ok(!o.unknownFlyTargets.includes('fp40'), 'must not fly to undiscovered Gadgetzan: ' + JSON.stringify(o.unknownFlyTargets));
});

test('legacy NumTaxiNodes/TaxiNodeGetType fallback and UI_INFO_MESSAGE discovery work', () => {
  const h = boot(`
    C_TaxiMap.GetTaxiNodesForMap = function() return {} end
    C_TaxiMap.GetAllTaxiNodes = function() return {} end
    NumTaxiNodes = function() return 3 end
    local types = { "CURRENT", "REACHABLE", "NONE" }
    local names = { "Orgrimmar, Durotar", "Crossroads, The Barrens", "Gadgetzan, Tanaris" }
    TaxiNodeGetType = function(i) return types[i] end
    TaxiNodeName = function(i) return names[i] end
    ERR_NEWTAXIPATH = "New flight path discovered!"
  `);
  h.exec(`
    __fire("ADDON_LOADED", "iZeroth_Transit")
    __fire("PLAYER_LOGIN")
    __fire("TAXIMAP_OPENED")
    local k1, n1 = Transit.State.KnownTaxi()
    local before40 = k1[40] == true
    -- Walk up to Gadgetzan Horde FP and discover it
    __mock.px, __mock.py, __mock.inst = -7048.9, -3780.4, 1
    __fire("UI_INFO_MESSAGE", 1, "New flight path discovered!")
    local k2, n2 = Transit.State.KnownTaxi()
    __out = {
      n1 = n1,
      has23 = k1[23] == true,
      has25 = k1[25] == true,
      before40 = before40,
      n2 = n2,
      after40 = k2[40] == true,
    }
  `);
  const o = h.json('__out');
  assert.equal(o.n1, 2);
  assert.equal(o.has23, true);
  assert.equal(o.has25, true);
  assert.equal(o.before40, false);
  assert.equal(o.n2, 3);
  assert.equal(o.after40, true, 'UI_INFO_MESSAGE near Gadgetzan FP records node 40');
});

test('stale v1 SavedVariables taxi cache is cleared on migration', () => {
  const h = boot(`
    C_TaxiMap.GetTaxiNodesForMap = function() return {} end
    TransitDB = { chars = { ["Tester-Testrealm"] = { taxi = { [23] = true, [40] = true, [53] = true }, taxiFromFlightMaster = true } } }
  `);
  h.exec(`
    __fire("ADDON_LOADED", "iZeroth_Transit")
    local known, count = Transit.State.KnownTaxi()
    __out = { count = count, ver = TransitDB.chars["Tester-Testrealm"].taxiVersion, has40 = known[40] == true }
  `);
  const o = h.json('__out');
  assert.equal(o.count, 0, 'polluted v1 taxi table must be cleared');
  assert.equal(o.ver, 3);
  assert.equal(o.has40, false);
});

// =====================================================================================================
//  WP-2C: clean-room flight compiler, Blizzard TaxiPathGraph routing, split tickets, live flight tracker
// =====================================================================================================
const os = require('os');
const { compileFlights, formatFlightPathsLua } = require('../lib/flights');
const jsRouter = require('../lib/router');

const DB2 = path.join(ROOT, 'tools', 'data', 'db2');
const OVERRIDES = path.join(ROOT, 'tools', 'data', 'flight-times.json');
// Only the flights.js compiler tests need the gitignored DB2 CSVs. The JS router and every Lua runtime test below
// run against the committed Data/Graph.lua + Data/FlightPaths.lua (what the addon ships), so they run in CI too.
const loader = require('./graph-loader');
const HAVE_DB2 = loader.haveDb2(['TaxiNodes', 'TaxiPath', 'TaxiPathNode']);
const DB2_SKIP = HAVE_DB2 ? false : 'needs tools/data/db2 (TaxiNodes, TaxiPath, TaxiPathNode CSVs)';
const committedFp = () => loader.loadLuaGlobal('Data/FlightPaths.lua', 'TransitFlightPaths');
const BUILD = '1.60.1.71309';
let compiledCache;
const compiled = () => compiledCache || (compiledCache = compileFlights({ db2Dir: DB2, overridesPath: OVERRIDES, db2Build: BUILD }));

function decodePath(p) {
  const ints = s => s.split(',').map(Number);
  const dx = ints(p.dx), dy = ints(p.dy), ds = ints(p.ds);
  let x = 0, y = 0, s = 0;
  return dx.map((_, i) => { x += dx[i]; y += dy[i]; s += ds[i]; return { x: x / 10, y: y / 10, f: s / 1000 }; });
}

test('flights.js: every direct hop has DB2 yards, delay, straightYards, cost and baseline seconds = yards / 30 + delay', { skip: DB2_SKIP }, () => {
  const { flights, fp, stats } = compiled();
  assert.ok(flights.length > 250, 'hops: ' + flights.length);
  assert.equal(stats.measured, 0, 'no own measurements yet');
  for (const f of flights) {
    assert.ok(f.pathId > 0 && f.yards > 0 && f.straightYards > 0 && f.cost >= 0 && f.delay >= 0, JSON.stringify(f));
    assert.ok([1, 2, 3].includes(f.faction));
    assert.equal(f.src, 'db2');
    assert.ok(Math.abs(f.seconds - (f.yards / 30 + f.delay)) < 0.51, `${f.from}>${f.to} ${f.seconds} vs ${f.yards}/30+${f.delay}`);
  }
  const ev = flights.find(f => f.from === 'fp53' && f.to === 'fp23');
  assert.equal(ev.pathId, 398);
  assert.ok(Math.abs(ev.seconds - 303.8) < 0.2, 'Everlook -> Orgrimmar direct: ' + ev.seconds);
  assert.ok(Math.abs(ev.yards - 9115) <= 1);
  assert.equal(fp.schema, 1);
  assert.equal(fp.db2Build, BUILD);
  // every hop has a polyline; ds sums to 1000; the polyline starts/ends at the flight masters
  for (const f of flights) {
    const p = fp.paths[f.pathId];
    assert.ok(p, 'no polyline for path ' + f.pathId);
    assert.equal(p.yards, f.yards);
    const ds = p.ds.split(',').map(Number);
    assert.equal(ds.reduce((a, b) => a + b, 0), 1000, 'ds sums to 1000 for ' + f.pathId);
    assert.equal(ds[0], 0);
    assert.ok(ds.every(v => v >= 0));
    assert.equal(p.dx.split(',').length, ds.length);
    assert.equal(p.dy.split(',').length, ds.length);
  }
  // a crooked path: Everlook -> Orgrimmar keeps several vertices
  assert.ok(fp.paths[398].ds.split(',').length >= 4);
});

test('flights.js: Douglas-Peucker polyline stays near the real path, and Data/FlightPaths.lua text is valid Lua 5.1 data', { skip: DB2_SKIP }, () => {
  const { fp } = compiled();
  const text = formatFlightPathsLua(fp);
  assert.ok(text.length < 60000, 'compact: ' + text.length + ' bytes');
  assert.ok(!/\bgoto\b|\/\/|<<|>>/.test(text.replace(/--.*$/gm, '').replace(/"[^"]*"/g, '""')));
  const h = newState();
  h.exec(text, '@Data/FlightPaths.lua');
  const o = h.json('{ schema = TransitFlightPaths.schema, build = TransitFlightPaths.db2Build, yards = TransitFlightPaths.paths[398].yards, map = TransitFlightPaths.paths[398].map, dx = TransitFlightPaths.paths[398].dx }');
  assert.deepEqual([o.schema, o.build, o.yards, o.map], [1, BUILD, 9115, 1]);
  assert.equal(o.dx, fp.paths[398].dx);
  // deviation of every real path node from the simplified polyline <= tolerance (+ rounding)
  const { readTable } = require('../lib/db2');
  const nodes = readTable(DB2, 'TaxiPathNode').filter(r => r.PathID === '398').sort((a, b) => a.NodeIndex - b.NodeIndex);
  const poly = decodePath(fp.paths[398]);
  let worst = 0;
  for (const n of nodes) {
    const x = Number(n.Loc_0), y = Number(n.Loc_1);
    let best = Infinity;
    for (let i = 0; i < poly.length - 1; i++) {
      const a = poly[i], b = poly[i + 1], dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
      const t = l2 ? Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / l2)) : 0;
      best = Math.min(best, Math.hypot(x - (a.x + t * dx), y - (a.y + t * dy)));
    }
    worst = Math.max(worst, best);
  }
  assert.ok(worst <= 300, 'worst deviation ' + worst);
  assert.ok(Math.abs(poly[0].x - Number(nodes[0].Loc_0)) < 0.2 && Math.abs(poly[0].y - Number(nodes[0].Loc_1)) < 0.2, 'starts at the first node');
  const last = nodes[nodes.length - 1];
  assert.ok(Math.abs(poly[poly.length - 1].x - Number(last.Loc_0)) < 0.2, 'ends at the last node');
});

test('flights.js: flight-times.json overrides a hop (src = measured); the shipped file starts empty', { skip: DB2_SKIP }, () => {
  const shipped = JSON.parse(fs.readFileSync(OVERRIDES, 'utf8'));
  assert.equal(shipped.db2Build, BUILD);
  assert.deepEqual(shipped.overrides, {});
  const tmp = path.join(os.tmpdir(), 'izt-flight-times-' + process.pid + '.json');
  fs.writeFileSync(tmp, JSON.stringify({ db2Build: BUILD, overrides: { 'fp53>fp23': 300.5, 'fp23>fp53': { seconds: 310 } } }));
  try {
    const r = compileFlights({ db2Dir: DB2, overridesPath: tmp, db2Build: BUILD });
    const a = r.flights.find(f => f.from === 'fp53' && f.to === 'fp23'), b = r.flights.find(f => f.from === 'fp23' && f.to === 'fp53');
    assert.deepEqual([a.seconds, a.src, b.seconds, b.src], [300.5, 'measured', 310, 'measured']);
    assert.equal(r.stats.measured, 2);
    assert.equal(r.flights.find(f => f.from === 'fp53' && f.to === 'fp44').src, 'db2');
  } finally { fs.unlinkSync(tmp); }
});

test('flights.js: committed Data/FlightPaths.lua and Data/Graph.lua flights match a fresh DB2 compile', { skip: DB2_SKIP }, () => {
  const { flights, fp } = compiled();
  assert.equal(formatFlightPathsLua(fp), fs.readFileSync(path.join(ROOT, 'Data', 'FlightPaths.lua'), 'utf8'), 'Data/FlightPaths.lua is stale: npm run build:data');
  const graph = loader.graph;
  const ids = new Set(graph.hubs.map(h => h.id));
  const strip = f => { const o = Object.assign({}, f); delete o.class; return o; }; // build-data tags class-only (druid) hops
  assert.deepStrictEqual(graph.flights.map(strip), flights.filter(f => ids.has(f.from) && ids.has(f.to)).map(strip), 'Data/Graph.lua flights are stale: npm run build:data');
});

// ---- JS reference router -----------------------------------------------------------------------------
// committed graph (tools/out/graph.json when built, else Data/Graph.lua); a fresh copy per test
function jsGraph() {
  return { graph: structuredClone(loader.graph), walknet: loader.walknet };
}
const place = (g, id) => { const h = g.hubs.find(x => x.id === id); return { name: h.name, map: h.map, x: h.x, y: h.y }; };
const baseCtx = o => Object.assign({ faction: 'Horde', now: 0, speeds: { run: 7, mounted: 11.2, form: null }, knownTaxi: 'all', hearth: null, teleports: [], epochs: {} }, o);
const flyLegs = it => it.legs.filter(l => l.mode === 'fly');

test('router.js: Everlook -> Orgrimmar one click is Blizzard\'s direct path 398 (~304 s), not a chain through Valormok', () => {
  const { graph, walknet } = jsGraph();
  const res = jsRouter.plan(graph, walknet, baseCtx({ allowSplitFlights: false, origin: place(graph, 'fp53'), dest: place(graph, 'fp23') }));
  const fly = flyLegs(res.best);
  assert.equal(fly.length, 1, 'one fly leg');
  assert.deepEqual(fly[0].hops, [398]);
  assert.deepEqual(fly[0].via, []);
  assert.ok(Math.abs(fly[0].arrive - fly[0].depart - (8 + 303.8)) < 0.3, 'fmInteract + 303.8: ' + (fly[0].arrive - fly[0].depart));
  assert.ok(!fly[0].splitFlight);
  assert.equal(res.alternatives.filter(a => a.splitAlternative).length, 0);
});

test('router.js: split ticket Everlook -> Valormok -> Orgrimmar is tagged, paired with its direct alternative, and suppressible', () => {
  const { graph, walknet } = jsGraph();
  const c = baseCtx({ origin: place(graph, 'fp53'), dest: place(graph, 'fp23') });
  const res = jsRouter.plan(graph, walknet, c);
  const fly = flyLegs(res.best);
  assert.equal(fly.length, 2, 'two separate fly legs (never merged)');
  assert.ok(Math.abs(fly[1].depart - fly[0].arrive) < 1e-6, 'the rebook starts when the first flight lands');
  assert.deepEqual(fly.map(l => l.hops.length), [1, 1]);
  assert.ok(fly.every(l => l.splitFlight === true));
  assert.match(fly[0].splitRebookAt, /^Valormok/);
  assert.ok(Math.abs(fly[0].directSeconds - 303.8) < 0.3);
  assert.ok(fly[0].savedSeconds >= 20 && fly[0].savedSeconds < 60, 'saves ' + fly[0].savedSeconds);
  assert.ok(Math.abs(fly[0].directSeconds - fly[0].savedSeconds - (fly[1].arrive - fly[0].depart - 8)) < 0.2, 'saved = direct - (split incl. the re-book interact)');
  assert.equal(res.best.splitAlternative, 'split');
  const direct = res.alternatives[0];
  assert.equal(direct.splitAlternative, 'direct');
  assert.deepEqual(flyLegs(direct).map(l => l.hops), [[398]]);
  assert.ok(direct.arrive > res.best.arrive);
  assert.ok(direct.banned.includes('nosplit'));
  // suppression: only 1-click Blizzard flights
  const off = jsRouter.plan(graph, walknet, Object.assign({}, c, { allowSplitFlights: false }));
  assert.deepEqual(flyLegs(off.best).map(l => l.hops), [[398]]);
  assert.ok(!off.best.legs.some(l => l.splitFlight));
  // a split must beat the click by flightSplitMinSave, otherwise the click is offered
  const strict = jsRouter.plan(graph, walknet, Object.assign({}, c, { params: { flightSplitMinSave: 60 } }));
  assert.deepEqual(flyLegs(strict.best).map(l => l.hops), [[398]]);
  assert.ok(!strict.best.splitAlternative);
});

test('router.js: ctx.flightTimes overrides a chain or a single hop', () => {
  const { graph, walknet } = jsGraph();
  const c = baseCtx({ allowSplitFlights: false, origin: place(graph, 'fp53'), dest: place(graph, 'fp23') });
  const learned = jsRouter.plan(graph, walknet, Object.assign({}, c, { flightTimes: { 'fp53>fp23': 250 } }));
  assert.ok(Math.abs(learned.best.seconds - 258) < 1e-6, 'learned chain time + fmInteract: ' + learned.best.seconds);
  // learned times can turn a split into the better plan: direct is now faster than the split
  const split = jsRouter.plan(graph, walknet, Object.assign({}, c, { allowSplitFlights: true, flightTimes: { 'fp53>fp23': 250 } }));
  assert.deepEqual(flyLegs(split.best).map(l => l.hops), [[398]]);
  const slow = jsRouter.plan(graph, walknet, Object.assign({}, c, { allowSplitFlights: true, flightTimes: { 'fp53>fp44': 400 } }));
  assert.deepEqual(flyLegs(slow.best).map(l => l.hops), [[398]], 'a slow hop kills the split');
});

test('router.js: knownTaxi multi-hop parity - one click follows Dijkstra over known direct hops weighted by straightYards', () => {
  const { graph, walknet } = jsGraph();
  const fps = graph.hubs.filter(h => h.kind === 'fp' && h.faction === 2 && h.map === 1 && !h.class);
  let seed = 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  let checked = 0, multi = 0;
  for (let n = 0; n < 40 && checked < 12; n++) {
    const sub = fps.filter(() => rnd() < 0.45);
    if (sub.length < 4) continue;
    const known = new Set(sub.map(h => h.taxiNode));
    const a = sub[0], b = sub[sub.length - 1];
    const res = jsRouter.plan(graph, walknet, baseCtx({
      knownTaxi: known, allowSplitFlights: false, origin: place(graph, a.id), dest: place(graph, b.id), params: { attachHubs: 1 },
    }));
    const legs = res.best && res.best.legs;
    if (!legs || legs.length !== 1 || legs[0].mode !== 'fly') continue;
    // reference: Bellman-Ford on straightYards (tie: cost)
    const edges = graph.flights.filter(f => (f.faction & 2) && known.has(Number(f.from.slice(2))) && known.has(Number(f.to.slice(2))));
    const best = new Map([[a.id, { w: 0, c: 0, prev: null }]]);
    for (let it = 0; it < sub.length + 2; it++) for (const e of edges) {
      const u = best.get(e.from); if (!u) continue;
      const w = u.w + e.straightYards, c = u.c + e.cost, cur = best.get(e.to);
      if (!cur || w < cur.w - 1e-9 || (Math.abs(w - cur.w) < 1e-9 && c < cur.c)) best.set(e.to, { w, c, prev: e });
    }
    const ref = [];
    for (let x = best.get(b.id); x && x.prev; x = best.get(x.prev.from)) ref.unshift(x.prev.pathId);
    assert.deepEqual(legs[0].hops, ref, `${a.name} -> ${b.name}`);
    assert.equal(legs[0].via.length, ref.length - 1);
    checked++; if (ref.length > 1) multi++;
  }
  assert.ok(checked >= 5, 'enough comparable trips: ' + checked);
  assert.ok(multi >= 1, 'at least one genuine multi-hop click: ' + multi);
});

// ---- Lua: router parity, tracker, pill -----------------------------------------------------------------
// Lua runtime: the TOC loads the committed Data/Graph.lua + Data/FlightPaths.lua (no DB2 recompile injected).

const TAXI_API = `
  Enum = { FlightPathState = { Current = 0, Reachable = 1, Unreachable = 2 } }
  GetTaxiMapID = function() return 1414 end
  C_TaxiMap.GetTaxiNodesForMap = function() return {} end
  C_TaxiMap.GetAllTaxiNodes = function(m)
    if m ~= 1414 then return {} end
    return {
      { nodeID = 53, state = 0, slotIndex = 1 },  -- Everlook (current)
      { nodeID = 23, state = 1, slotIndex = 2 },  -- Orgrimmar
      { nodeID = 44, state = 1, slotIndex = 3 },  -- Valormok
    }
  end
  __routes = { [2] = { { 1, 2 } }, [3] = { { 1, 3 } } }          -- slot -> list of { startSlot, endSlot }
  TakeTaxiNode = function(slot) __taken = (__taken or 0) + 1 end
  GetNumRoutes = function(slot) return #(__routes[slot] or {}) end
  TaxiGetNodeSlot = function(slot, i, isStart) local r = __routes[slot][i]; return isStart and r[1] or r[2] end
  TaxiRequestEarlyLanding = function() end
  local mockHook = hooksecurefunc
  hooksecurefunc = function(a, b, c)
    if type(a) == "string" then
      local old = _G[a]
      _G[a] = function(...) local r = old(...); b(...); return r end
    else return mockHook(a, b, c) end
  end
  function __flyAt(pathId, F)
    local p = TransitFlightPaths.paths[pathId]
    local function ints(s) local t = {} for v in string.gmatch(s, "-?%d+") do t[#t + 1] = tonumber(v) end return t end
    local dx, dy, ds = ints(p.dx), ints(p.dy), ints(p.ds)
    local xs, ys, fs, x, y, s = {}, {}, {}, 0, 0, 0
    for i = 1, #dx do x, y, s = x + dx[i], y + dy[i], s + ds[i]; xs[i], ys[i], fs[i] = x / 10, y / 10, s / 1000 end
    F = math.min(F, 1)
    for i = 1, #xs - 1 do
      if F <= fs[i + 1] then
        local t = (fs[i + 1] > fs[i]) and (F - fs[i]) / (fs[i + 1] - fs[i]) or 0
        __mock.px, __mock.py, __mock.inst = xs[i] + t * (xs[i + 1] - xs[i]), ys[i] + t * (ys[i + 1] - ys[i]), p.map
        return
      end
    end
    __mock.px, __mock.py, __mock.inst = xs[#xs], ys[#ys], p.map
  end
`;

function bootFlight(extra = '') {
  const h = boot(TAXI_API + extra);
  h.exec(`
    __mock.px, __mock.py, __mock.inst, __mock.taxi = 6813.1, -4611.1, 1, false
    __fire("ADDON_LOADED", "iZeroth_Transit")
    __fire("PLAYER_LOGIN")
    for i = 1, 80 do __tick(0.05) end
    __events = {}
    Transit.Flight.On(function(ev, st) __events[#__events + 1] = ev end)
  `);
  return h;
}
// open the taxi map at Everlook and click `slot` (2 = Orgrimmar, 3 = Valormok), then lift off
const CLICK = slot => `
  __fire("TAXIMAP_OPENED")
  TakeTaxiNode(${slot})
  __tick(1)
  __mock.taxi = true
  __tick(0.3)
`;

test('Router.lua: same split-ticket plan as the JS reference (one click, tags, hops, via, direct alternative)', () => {
  const h = bootFlight();
  const run = `
    local function hub(id) for _, x in ipairs(TransitGraph.hubs) do if x.id == id then return { name = x.name, map = x.map, x = x.x, y = x.y } end end end
    local function legs(it) local o = {} for _, l in ipairs(it.legs) do if l.mode == "fly" then
      o[#o + 1] = { hops = l.hops, via = l.via, split = l.splitFlight, at = l.splitRebookAt, direct = l.directSeconds, saved = l.savedSeconds, dur = l.arrive - l.depart } end end return o end
    local c = { faction = "Horde", now = 0, speeds = { run = 7, mounted = 11.2 }, knownTaxi = "all", teleports = {}, epochs = {}, origin = hub("fp53"), dest = hub("fp23") }
    local r = Transit.Router.Plan(TransitGraph, c)
    c.allowSplitFlights = false
    local off = Transit.Router.Plan(TransitGraph, c)
    c.allowSplitFlights = true
    c.flightTimes = { ["fp53>fp23"] = 250 }
    local learned = Transit.Router.Plan(TransitGraph, c)
    __out = { best = legs(r.best), seconds = r.best.seconds, tag = r.best.splitAlternative, alt = r.alternatives[1] and { tag = r.alternatives[1].splitAlternative, seconds = r.alternatives[1].seconds, legs = legs(r.alternatives[1]), banned = r.alternatives[1].banned },
      off = legs(off.best), offSeconds = off.best.seconds, learned = legs(learned.best), learnedSeconds = learned.best.seconds }
  `;
  h.exec(run);
  const o = h.json('__out');
  const { graph, walknet } = jsGraph();
  const js = jsRouter.plan(graph, walknet, baseCtx({ origin: place(graph, 'fp53'), dest: place(graph, 'fp23') }));
  assert.equal(o.best.length, 2);
  assert.ok(Math.abs(o.seconds - js.best.seconds) < 0.05, `lua ${o.seconds} vs js ${js.best.seconds}`);
  assert.deepEqual(o.best.map(l => l.hops), flyLegs(js.best).map(l => l.hops));
  assert.ok(o.best.every(l => l.split === true));
  assert.match(o.best[0].at, /^Valormok/);
  assert.ok(Math.abs(o.best[0].saved - flyLegs(js.best)[0].savedSeconds) < 0.11);
  assert.equal(o.tag, 'split');
  assert.equal(o.alt.tag, 'direct');
  assert.deepEqual(o.alt.legs.map(l => l.hops), [[398]]);
  assert.ok(Math.abs(o.alt.seconds - js.alternatives[0].seconds) < 0.05);
  assert.ok(o.alt.banned.includes('nosplit'));
  assert.deepEqual(o.off.map(l => l.hops), [[398]]);
  assert.ok(Math.abs(o.offSeconds - 311.8) < 0.3, 'direct = 8 + 303.8: ' + o.offSeconds);
  assert.deepEqual(o.learned.map(l => l.hops), [[398]]);
  assert.ok(Math.abs(o.learnedSeconds - 258) < 1e-6);
});

test('Router.lua: Auberdine -> Theramore split is paired with a direct flight alternative (boats banned)', () => {
  const h = bootFlight(`__mock.faction = "Alliance"`);
  h.exec(`
    local function hub(id) for _, x in ipairs(TransitGraph.hubs) do if x.id == id then return { name = x.name, map = x.map, x = x.x, y = x.y } end end end
    local c = { faction = "Alliance", now = 0, speeds = { run = 7, mounted = 11.2 }, knownTaxi = "all", teleports = {}, epochs = {},
      origin = hub("fp26"), dest = hub("fp32"), bans = Transit.Router.MergeBans(nil, { "boat", "zeppelin", "tram" }, nil) }
    local r = Transit.Router.Plan(TransitGraph, c)
    local n, tagged = 0, 0
    for _, l in ipairs(r.best.legs) do if l.mode == "fly" then n = n + 1; if l.splitFlight then tagged = tagged + 1 end end end
    local alt = r.alternatives[1]
    local ad = 0
    for _, l in ipairs(alt and alt.legs or {}) do if l.mode == "fly" then ad = ad + 1 end end
    c.allowSplitFlights = false
    local off = Transit.Router.Plan(TransitGraph, c)
    local offFly = 0
    for _, l in ipairs(off.best.legs) do if l.mode == "fly" then offFly = offFly + 1 end end
    __out = { n = n, tagged = tagged, saved = r.best.legs[1].savedSeconds, at = r.best.legs[1].splitRebookAt, tag = alt and alt.splitAlternative, altFly = ad,
      altSeconds = alt and alt.seconds, seconds = r.best.seconds, offFly = offFly, offSeconds = off.best.seconds }
  `);
  const o = h.json('__out');
  assert.ok(o.n >= 2 && o.tagged === o.n, JSON.stringify(o));
  assert.ok(o.saved >= 20, 'split saves ' + o.saved);
  assert.equal(o.tag, 'direct');
  assert.equal(o.altFly, 1, 'the direct alternative is one click');
  assert.ok(o.altSeconds > o.seconds);
  assert.equal(o.offFly, 1);
  assert.ok(Math.abs(o.offSeconds - o.altSeconds) < 1e-6, 'suppressed plan = the direct alternative');
});

test('State.BuildCtx passes learned flightTimes and allowSplitFlights; settings default on', () => {
  const h = bootFlight();
  h.exec(`
    TransitDB.flightTimes = { ["fp53>fp23"] = { sec = 250, n = 3, at = 1 }, junk = "x" }
    local ctx1 = Transit.State.BuildCtx({ name = "Orgrimmar", map = 1, x = 1677.6, y = -4315.7 })
    TransitDB.ui.allowSplitFlights = false
    local ctx2 = Transit.State.BuildCtx({ name = "Orgrimmar", map = 1, x = 1677.6, y = -4315.7 })
    __out = { ft = ctx1.flightTimes, split1 = ctx1.allowSplitFlights, split2 = ctx2.allowSplitFlights,
      defSplit = true, adhoc = TransitDB.ui.adHocFlightPill }
  `);
  const o = h.json('__out');
  assert.deepEqual(o.ft, { 'fp53>fp23': 250 });
  assert.equal(o.split1, true);
  assert.equal(o.split2, false);
  assert.equal(o.adhoc, true);
});

test('Flight: TakeTaxiNode captures the real route, a 49 yd/s flight self-corrects after 6 s, and the landing is learned', () => {
  const h = bootFlight();
  h.exec(CLICK(2));
  h.exec(`
    local a = Transit.Flight.Active()
    __out = { taken = __taken, origin = a.originNode, dest = a.destNode, oName = a.originName, dName = a.destName, hops = a.hops, planned = a.plannedSeconds,
      cal = a.calibrated, remaining = a.remaining, events = __events }
  `);
  let o = h.json('__out');
  assert.equal(o.taken, 1);
  assert.deepEqual([o.origin, o.dest], [53, 23]);
  assert.match(o.oName, /^Everlook/);
  assert.match(o.dName, /^Orgrimmar/);
  assert.deepEqual(o.hops, [398]);
  assert.ok(Math.abs(o.planned - 303.8) < 0.3);
  assert.equal(o.cal, false);
  assert.deepEqual(o.events, ['takeoff']);
  // fly 9115 yd at 49 yd/s (a custom-speed Forever flight): ~186 s instead of the 304 s baseline
  h.exec(`
    __samples = {}
    local t0 = __mock.t
    while true do
      local nxt = math.floor((__mock.t + 1) - t0 + 0.5)
      __flyAt(398, 49 * nxt / 9115)
      __tick(1)
      local a = Transit.Flight.Active()
      if a and (nxt == 3 or nxt == 10 or nxt == 100) then
        __samples[#__samples + 1] = { at = nxt, cal = a.calibrated, speed = a.liveSpeed, remaining = a.remaining, progress = a.progress, total = a.totalSeconds }
      end
      if 49 * nxt >= 9115 then break end
    end
    __mock.taxi = false
    __tick(0.5)
    __out = { samples = __samples, learned = Transit.Flight.LearnedTimes(), db = TransitDB.flightTimes["fp53>fp23"], events = __events, active = Transit.Flight.Active() == nil }
  `);
  o = h.json('__out');
  const early = o.samples.find(s => s.at >= 3 && s.at < 4), mid = o.samples.find(s => s.at >= 10 && s.at < 11), late = o.samples.find(s => s.at >= 100 && s.at < 101);
  assert.ok(early && !early.cal && early.speed === undefined, 'not calibrated before 6 s: ' + JSON.stringify(early));
  assert.ok(Math.abs(early.remaining - (303.8 - early.at - 1)) < 4, 'before calibration the plan counts down');
  assert.ok(mid.cal && Math.abs(mid.speed - 49) < 2.5, 'live speed ~49 yd/s: ' + JSON.stringify(mid));
  assert.ok(Math.abs(mid.total - 186) < 8, 'total corrected to ~186 s: ' + mid.total);
  assert.ok(Math.abs(late.remaining - (186 - late.at)) < 6, 'remaining follows the real speed: ' + JSON.stringify(late));
  assert.ok(late.progress > 0.5 && late.progress < 0.6, 'progress ' + late.progress);
  assert.equal(o.active, true);
  assert.ok(o.events[0] === 'takeoff' && o.events.includes('update') && o.events[o.events.length - 1] === 'land', o.events.join());
  assert.equal(o.db.n, 1);
  assert.ok(Math.abs(o.db.sec - 186) < 5, 'learned ' + o.db.sec);
  assert.ok(Math.abs(o.learned['fp53>fp23'] - o.db.sec) < 1e-9);
  // the learned time reaches the router: direct now 8 + ~186
  h.exec(`
    local ctx = Transit.State.BuildCtx({ name = "Orgrimmar", map = 1, x = 1677.6, y = -4315.7 })
    __mock.px, __mock.py, __mock.inst = 6813.1, -4611.1, 1
    ctx = Transit.State.BuildCtx({ name = "Orgrimmar", map = 1, x = 1677.6, y = -4315.7 })
    local r = Transit.Router.Plan(TransitGraph, ctx)
    __out = { seconds = r.best.seconds, fly = #r.best.legs, ft = ctx.flightTimes["fp53>fp23"], hops = r.best.legs[1].hops }
  `);
  o = h.json('__out');
  assert.ok(Math.abs(o.ft - h.json('TransitDB.flightTimes["fp53>fp23"].sec')) < 1e-9);
  assert.ok(o.seconds < 8 + 190 + 25, 'router uses the learned time: ' + o.seconds);
  assert.deepEqual(o.hops, [398]);
});

test('Flight: split suggested but the player clicks direct - TakeTaxiNode drives the true direct ETA', () => {
  const h = bootFlight();
  // the router suggested Everlook -> Valormok (re-book) -> Orgrimmar; the player clicks Orgrimmar
  h.exec(`
    __fire("TAXIMAP_OPENED")
    local ctx = Transit.State.BuildCtx({ name = "Orgrimmar", map = 1, x = 1677.6, y = -4315.7 })
    local r = Transit.Router.Plan(TransitGraph, ctx)
    __suggested = r.best.legs[1].splitFlight and r.best.legs[1].to.name or "none"
  `);
  h.exec(CLICK(2));
  h.exec(`
    local a = Transit.Flight.Active()
    __out = { suggested = __suggested, dest = a.destName, hops = a.hops, planned = a.plannedSeconds, remaining = a.remaining }
  `);
  const o = h.json('__out');
  assert.match(o.suggested, /^Valormok/);
  assert.match(o.dest, /^Orgrimmar/);
  assert.deepEqual(o.hops, [398]);
  assert.ok(Math.abs(o.planned - 303.8) < 0.3 && o.remaining > 290);
});

test('Flight: multi-hop chain from GetNumRoutes/TaxiGetNodeSlot is learned under its exact chain key; Polyline concatenates the hops', () => {
  const h = bootFlight(`__routes[2] = { { 1, 3 }, { 3, 2 } }`);
  h.exec(CLICK(2));
  h.exec(`
    local a = Transit.Flight.Active()
    __out = { chain = a.chain, hops = a.hops, planned = a.plannedSeconds }
    for i = 1, 100 do __tick(1) end
    __mock.taxi = false
    __tick(1)
    local poly = Transit.Flight.Polyline({ 499, 242 })
    local p1, p2 = Transit.Flight.Polyline({ 499 }), Transit.Flight.Polyline({ 242 })
    __out.learned = Transit.Flight.LearnedTimes()
    __out.n1, __out.n2, __out.n = #p1, #p2, #poly
    __out.first, __out.last = poly[1], poly[#poly]
    __out.f1, __out.l2 = p1[1], p2[#p2]
    __out.none = Transit.Flight.Polyline({ 499, 99999 }) == nil
    __out.empty = Transit.Flight.Polyline({}) == nil
  `);
  const o = h.json('__out');
  assert.deepEqual(o.chain, [53, 44, 23]);
  assert.deepEqual(o.hops, [499, 242]);
  const f = loader.graph.flights;
  const sum = f.find(x => x.pathId === 499).seconds + f.find(x => x.pathId === 242).seconds;
  assert.ok(Math.abs(o.planned - sum) < 0.01, `planned ${o.planned} vs ${sum}`);
  assert.deepEqual(Object.keys(o.learned), ['fp53>fp44>fp23']);
  assert.ok(Math.abs(o.learned['fp53>fp44>fp23'] - 100) < 2);
  assert.ok(o.n >= o.n1 + o.n2 - 1 && o.n <= o.n1 + o.n2);
  assert.deepEqual(o.first, o.f1);
  assert.deepEqual(o.last, o.l2);
  assert.ok(o.none && o.empty);
  const p499 = decodePath(committedFp().paths[499]);
  assert.ok(Math.abs(o.first.x - p499[0].x) < 1e-6 && Math.abs(o.first.y - p499[0].y) < 1e-6);
});

test('Flight: aborted flights (TaxiRequestEarlyLanding), reloads and disconnects are never learned', () => {
  // early landing
  let h = bootFlight();
  h.exec(CLICK(2));
  h.exec(`
    for i = 1, 40 do __tick(1) end
    TaxiRequestEarlyLanding()
    for i = 1, 5 do __tick(1) end
    __mock.taxi = false
    __tick(1)
    __out = { db = TransitDB.flightTimes == nil or next(TransitDB.flightTimes) == nil, events = __events }
  `);
  let o = h.json('__out');
  assert.equal(o.db, true, 'aborted flight not stored');
  assert.equal(o.events[o.events.length - 1], 'land');
  // loading screen mid-flight
  h = bootFlight();
  h.exec(CLICK(2));
  h.exec(`
    for i = 1, 40 do __tick(1) end
    __fire("PLAYER_ENTERING_WORLD")
    for i = 1, 40 do __tick(1) end
    __mock.taxi = false
    __tick(1)
    __out = { db = TransitDB.flightTimes == nil or next(TransitDB.flightTimes) == nil }
  `);
  assert.equal(h.json('__out').db, true, 'reload not stored');
  // the client froze for a minute (disconnect)
  h = bootFlight();
  h.exec(CLICK(2));
  h.exec(`
    for i = 1, 10 do __tick(1) end
    __tick(60)
    for i = 1, 10 do __tick(1) end
    __mock.taxi = false
    __tick(1)
    __out = { db = TransitDB.flightTimes == nil or next(TransitDB.flightTimes) == nil }
  `);
  assert.equal(h.json('__out').db, true, 'disconnect gap not stored');
  // logged in mid-flight: no takeoff seen, so the duration is unknown
  h = boot(TAXI_API);
  h.exec(`
    __mock.px, __mock.py, __mock.inst, __mock.taxi = 6813.1, -4611.1, 1, true
    __fire("ADDON_LOADED", "iZeroth_Transit")
    __fire("PLAYER_LOGIN")
    __events = {}
    Transit.Flight.On(function(ev) __events[#__events + 1] = ev end)
    for i = 1, 20 do __tick(1) end
    local a = Transit.Flight.Active()
    __out = { active = a ~= nil, dest = a and a.destNode }
    __mock.taxi = false
    __tick(1)
    __out.db = TransitDB.flightTimes == nil or next(TransitDB.flightTimes) == nil
    __out.events = __events
  `);
  o = h.json('__out');
  assert.equal(o.active, true);
  assert.equal(o.dest, undefined);
  assert.equal(o.db, true);
  assert.equal(o.events[0], 'takeoff');
  // a normal flight right after is learned (control)
  h = bootFlight();
  h.exec(CLICK(2));
  h.exec(`
    for i = 1, 100 do __tick(1) end
    __mock.taxi = false
    __tick(1)
    __out = { n = TransitDB.flightTimes["fp53>fp23"] and TransitDB.flightTimes["fp53>fp23"].n }
  `);
  assert.equal(h.json('__out').n, 1);
});

test('Flight: repeated flights average into TransitDB.flightTimes (n counts, sec is a mean)', () => {
  const h = bootFlight();
  for (const secs of [100, 120]) {
    h.exec(CLICK(2));
    h.exec(`
      for i = 1, ${secs} do __tick(1) end
      __mock.taxi = false
      __tick(1)
      __tick(1)
    `);
  }
  const e = h.json('TransitDB.flightTimes["fp53>fp23"]');
  assert.equal(e.n, 2);
  assert.ok(Math.abs(e.sec - 110.7) < 3, 'mean of ~100.3 and ~120.3: ' + e.sec);
  assert.ok(e.at > 1.7e9);
});

test('Pill: an unplanned flight pops an ad-hoc pill with the live countdown, and it hides on landing', () => {
  const h = bootFlight();
  h.exec(CLICK(2));
  h.exec(`
    local P = Transit.Pill
    __takeoff = P.State()
    for i = 1, 5 do __tick(1) end
    __mid = P.State()
    __mock.taxi = false
    __tick(1)
    __landed = P.State()
    __out = { takeoff = __takeoff, mid = __mid, landed = __landed, events = __events }
  `);
  const o = h.json('__out');
  assert.equal(o.takeoff.shown, true);
  assert.match(o.takeoff.line1, /^Fly to Orgrimmar/);
  assert.match(o.mid.line2, /^In flight · \d+:\d\d left$/);
  assert.ok(o.mid.ringLeft > 280 && o.mid.ringLeft < 304, 'ring ' + o.mid.ringLeft);
  assert.equal(o.mid.adHocFlight, true);
  assert.equal(o.landed.shown, false);
  assert.deepEqual([o.events[0], o.events[o.events.length - 1]], ['takeoff', 'land']);
  // the setting switches it off
  const h2 = bootFlight();
  h2.exec(`TransitDB.ui.adHocFlightPill = false`);
  h2.exec(CLICK(2));
  h2.exec(`__out = { shown = Transit.Pill.IsShown() }`);
  assert.equal(h2.json('__out').shown, false);
});

test('Pill / RouteSheet: split-ticket prompt, "Land & re-book" badge and Direct / Split chips', () => {
  const h = bootFlight();
  h.exec(`
    __fire("TAXIMAP_OPENED")
    local ctx = Transit.State.BuildCtx({ name = "Orgrimmar", map = 1, x = 1677.6, y = -4315.7 })
    local r = Transit.Router.Plan(TransitGraph, ctx)
    local its = { r.best, r.alternatives[1] }
    local RS = Transit.RouteSheet
    local t = r.best.legs[1].depart
    local b1, b2 = RS.Badge(r.best.legs[1], t), RS.Badge(r.best.legs[2], t)
    local l1, l2, left, total, col, arriveIn = Transit.Pill.Describe(r.best, t, { dest = { name = "Orgrimmar" } })
    local d1, d2 = Transit.Pill.Describe(r.alternatives[1], t, { dest = { name = "Orgrimmar" } })
    -- the first leg has landed: the second flight is the re-book
    local s1, s2 = Transit.Pill.Describe(r.best, r.best.legs[2].depart + 1, { dest = { name = "Orgrimmar" } })
    __out = { chips = RS.ChipLabels(its), b1 = b1, b2 = b2, l1 = l1, l2 = l2, d1 = d1, d2 = d2, s1 = s1, s2 = s2 }
  `);
  const o = h.json('__out');
  assert.match(o.chips[0], /^Split via Valormok · \d+:\d\d$/);
  assert.match(o.chips[1], /^Direct · \d+:\d\d$/);
  assert.match(o.b1, /^Land & re-book · saves \d+s$/);
  assert.equal(o.b2, undefined, 'the badge sits on the landing leg only');
  assert.match(o.l1, /^Fly to Valormok/);
  assert.match(o.l2, /^Click Valormok · land & re-book$/);
  assert.match(o.d1, /^Fly to Orgrimmar/);
  assert.equal(o.d2, 'Talk to the flight master');
  assert.match(o.s1, /^Fly to Orgrimmar/);
  assert.equal(o.s2, 'Talk to the flight master');
});

test('Main: computePolys draws fly legs along the DB2 flight path (crooked curve instead of a straight line)', () => {
  const h = bootFlight();
  h.exec(`
    __fire("TAXIMAP_OPENED")
    for i = 1, 80 do __tick(0.05) end
    local dest = { name = "Orgrimmar", map = 1, x = 1677.6, y = -4315.7 }
    Transit.Nav.Plan(dest, function(res, ctx) __res, __ctx = res, ctx end)
    for i = 1, 400 do __tick(0.05) end
    if __res then Transit.Nav.Follow(dest, __res, 1, __ctx) end
    for i = 1, 400 do __tick(0.05) end
    local trip = Transit.Nav.Trip()
    local legs = trip and trip.res and trip.res.best and trip.res.best.legs or {}
    local out = {}
    for i, l in ipairs(legs) do
      local poly = trip.polys and trip.polys[i]
      out[#out + 1] = { mode = l.mode, hops = l.hops, n = poly and #poly or 0 }
    end
    __out = { legs = out, started = trip ~= nil }
  `);
  const o = h.json('__out');
  assert.equal(o.started, true);
  const fly = o.legs.filter(l => l.mode === 'fly');
  assert.ok(fly.length >= 1, JSON.stringify(o.legs));
  for (const l of fly) assert.ok(l.n >= 3, `fly leg ${JSON.stringify(l)} has a crooked polyline`);
});

test('State.Speeds & KnownTaxi(true): standing-mounted speed detection and walk-by discovery on unvisited continent', () => {
  const h = boot(`
    local mounted = true
    local maxRun = 14
    IsMounted = function() return mounted end
    GetUnitSpeed = function() return 0, mounted and maxRun or 7, 4.5, 4.7 end
    __setMount = function(on, spd) mounted = on; if spd then maxRun = spd end end
    GetTaxiMapID = function() return 1414 end
    TaxiNodeGetType = function() return "CURRENT" end
    C_TaxiMap.GetAllTaxiNodes = function(m)
      if m == 1414 then return { { nodeID = 23, state = 0, slotIndex = 1 } } end
      return {}
    end
    ERR_NEWTAXIPATH = "New flight path discovered!"
  `);
  const o = h.json(`(function()
    __fire("ADDON_LOADED", "iZeroth_Transit")
    __fire("PLAYER_LOGIN")
    -- Standing still on an epic mount right after install: Speeds() immediately sees 14 yd/s and remembers it
    local sp1 = Transit.State.Speeds()
    __setMount(false)
    local sp2 = Transit.State.Speeds()
    -- Scan Kalimdor (1414), then take zeppelin to EK (map 0, unscanned) and walk past Undercity FP (node 11)
    __mock.px, __mock.py, __mock.inst = 1677.6, -4315.7, 1
    __fire("TAXIMAP_OPENED")
    __mock.px, __mock.py, __mock.inst = 1568.6, 268.0, 0
    __fire("UI_INFO_MESSAGE", 1, "New flight path discovered!")
    local kt, count, note = Transit.State.KnownTaxi(true)
    return { m1 = sp1.mounted, m2 = sp2.mounted, count = count, has11 = kt[11] == true, has75 = kt[75] == true, note = note }
  end)()`);
  assert.equal(o.m1, 14, 'standing still mounted detects 14 yd/s from GetUnitSpeed run return');
  assert.equal(o.m2, 14, 'mount speed remains remembered after dismounting');
  assert.equal(o.count, 2, 'Orgrimmar + walk-by Undercity recorded');
  assert.equal(o.has11, true);
  assert.equal(o.has75, true, 'unscanned EK flight masters remain optimistically included until TAXIMAP_OPENED on EK');
});

test('RouteSheet & Main: unscanned-taxi notice auto-replans on TAXIMAP_OPENED, and pureground clears on flight landing', () => {
  const h = boot(`
    IsMounted = function() return true end
    GetUnitSpeed = function() return 0, 14, 4.5, 4.7 end
    GetTaxiMapID = function() return 1415 end
    local knownSlots = { [1] = "CURRENT", [2] = "REACHABLE", [3] = "REACHABLE" }
    TaxiNodeGetType = function(i) return knownSlots[i] end
    C_TaxiMap.GetAllTaxiNodes = function(m)
      if m == 1415 then
        return {
          { nodeID = 11, state = 0, slotIndex = 1 },
          { nodeID = 21, state = 1, slotIndex = 2 },
          { nodeID = 75, state = 1, slotIndex = 3 },
        }
      end
      return {}
    end
  `);
  const o = h.json(`(function()
    __fire("ADDON_LOADED", "iZeroth_Transit")
    __fire("PLAYER_LOGIN")
    -- Chillwind Camp -> Thorium Point before any Flight Master has been opened (taxiCount == 0)
    __mock.px, __mock.py, __mock.inst = 931.3, -1430.1, 0
    local thorium = { key = "fp:fp75", name = "Thorium Point", map = 0, x = -6554.9, y = -1100.0 }
    Transit.RouteSheet.PlanTo(thorium)
    for i = 1, 400 do __tick(0.05); local s = Transit.RouteSheet.State(); if s.shown and not s.loading then break end end
    local before = Transit.RouteSheet.State()
    -- Player opens Flight Master while RouteSheet is shown -> auto-replans to Flight and hides notice
    __fire("TAXIMAP_OPENED")
    for i = 1, 400 do __tick(0.05); local s = Transit.RouteSheet.State(); if not s.loading and s.legs and #s.legs >= 2 then break end end
    local after = Transit.RouteSheet.State()

    -- Now test following a pureground Flight alternative (Alliance Goldshire -> near Sentinel Hill at 14 yd/s)
    Transit.RouteSheet.Close()
    __mock.faction = "Alliance"
    local c = Transit.State.CharDB()
    c.taxi = { [2] = true, [4] = true }
    c.taxiConts = { [0] = true }
    c.taxiFromFlightMaster = true
    __mock.px, __mock.py, __mock.inst = -9465, 62, 0
    local sentinel = { key = "pt:sentinel", name = "Westfall Farm", map = 0, x = -10750, y = 1120 }
    Transit.RouteSheet.PlanTo(sentinel)
    for i = 1, 400 do __tick(0.05); local s = Transit.RouteSheet.State(); if s.shown and not s.loading then break end end
    local alts = Transit.RouteSheet.State().chips
    -- Select Option 2 (Flight alternative, banned = {"pureground"}) and Start
    Transit.RouteSheet.Select(2)
    Transit.RouteSheet.Follow()
    for i = 1, 80 do __tick(0.05) end
    local trip = Transit.Nav.Trip()
    local hadPureBefore = trip and trip.bans and trip.bans.keys and trip.bans.keys.pureground == true
    -- Simulate flying and landing at Sentinel Hill FP (-10628.9, 1036.7 -> ~147 yd from Westfall Farm)
    __mock.taxi = true
    __tick(1)
    __mock.px, __mock.py, __mock.inst, __mock.taxi = -10628.9, 1036.7, 0, false
    __tick(1)
    for i = 1, 200 do __tick(0.05) end
    local hadPureAfter = trip and trip.bans and trip.bans.keys and trip.bans.keys.pureground == true
    local postLandModes = trip and trip.res and trip.res.best and Transit.Router.ModeSeq(trip.res.best.legs) or "none"
    return {
      beforeNotice = before.taxiNotice,
      beforeModes = before.legs and before.legs[1] and before.legs[1].mode,
      afterNotice = after.taxiNotice,
      afterLegModes = after.legs and { after.legs[1].mode, after.legs[2] and after.legs[2].mode },
      chips = alts,
      hadPureBefore = hadPureBefore,
      hadPureAfter = hadPureAfter,
      postLandModes = postLandModes,
    }
  end)()`);
  assert.match(o.beforeNotice || '', /No flight paths recorded/);
  assert.equal(o.beforeModes, 'ride');
  assert.equal(o.afterNotice, undefined, 'taxiNotice disappears once flight paths are recorded');
  assert.deepEqual(o.afterLegModes, ['ride', 'fly'], 'auto-replans to Ride -> Undercity + Fly -> Thorium Point');
  assert.ok(o.chips.length >= 2 && /Flight/.test(o.chips[1].label), 'Flight alternative chip offered when Ride is best: ' + JSON.stringify(o.chips));
  assert.equal(o.hadPureBefore, true, 'pureground ban active before taking flight');
  assert.equal(o.hadPureAfter, false, 'pureground ban cleared on landing so final walk to destination succeeds');
  assert.equal(o.postLandModes, 'walk', 'post-landing replan walks the final 150 yd directly without flying away');
});
