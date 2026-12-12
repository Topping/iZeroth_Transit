'use strict';
// WP-5.6: live smart-nav options (State.NavOpts), their forwarding by Terrain into WS.NavEngine,
// the Spirit elevator hint and the two RouteSheet settings toggles. Fengari + wow-mock.lua.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { newState, readToc, ROOT } = require('./lua-harness');

const TOC = readToc('iZeroth_Transit.toc');

// The host addon is a sibling checkout (../iZeroth) or IZEROTH_DIR. Standalone CI and isolated worktrees
// do not have it, so only the hosted-UI test skips; every standalone assertion still runs.
const IZEROTH_DIR = path.resolve(ROOT, process.env.IZEROTH_DIR || path.join('..', 'iZeroth'));
const IZEROTH_FILES = ['Base.lua', 'Kit.lua', 'Phone.lua', 'Apps.lua'];
const HAVE_IZEROTH = IZEROTH_FILES.every(f => fs.existsSync(path.join(IZEROTH_DIR, f)));
const NO_IZEROTH = HAVE_IZEROTH ? false
  : `iZeroth host addon not found at ${IZEROTH_DIR} (set IZEROTH_DIR or check out ../iZeroth)`;

function boot() {
  const h = newState();
  h.file('tools/test/wow-mock.lua');
  for (const f of TOC) h.file(f);
  h.exec(`
    __fire("ADDON_LOADED", "iZeroth_Transit")
    __fire("PLAYER_LOGIN")
    __fire("PLAYER_ENTERING_WORLD")
    for i = 1, 40 do __tick(0.05) end
  `);
  return h;
}

test('State.NavOpts: faction, ghost, pace, swim and settings', () => {
  const h = boot();
  const o = h.json(`(function()
    local S, out = Transit.State, {}
    __mock.speed = 0
    __mock.faction = "Alliance"
    out.ally = S.NavOpts()
    __mock.faction = "Horde"
    out.horde = S.NavOpts()
    IsMounted = function() return true end
    __mock.speed = 14
    out.mounted = S.NavOpts()
    IsMounted = function() return false end
    __mock.speed = 7
    out.foot = S.NavOpts()
    UnitIsGhost = function() return true end
    out.ghost = S.NavOpts()
    UnitIsGhost = nil
    TransitDB.ui.preferRoads = false
    TransitDB.ui.allowDropShortcuts = false
    out.off = S.NavOpts()
    out.over = S.NavOpts({ waterWalking = true, ghost = true })
    return out
  end)()`);
  assert.equal(o.ally.profile, 'Alliance');
  assert.equal(o.horde.profile, 'Horde');
  assert.equal(o.ally.ghost, false);
  assert.equal(o.ally.mountSpeed, 1);
  assert.equal(o.ally.footSpeed, 1);
  assert.equal(o.ally.swimSpeed, 0.67);
  assert.equal(o.ally.preferRoads, true);
  assert.equal(o.ally.allowDrops, true);
  assert.equal(o.ally.waterWalking, false);
  assert.ok(Math.abs(o.mounted.mountSpeed - 2) < 1e-9, 'mounted at 14 yd/s = 2.0');
  assert.equal(o.foot.mountSpeed, 1);
  assert.equal(o.ghost.ghost, true);
  assert.ok(o.ghost.mountSpeed >= 1);
  assert.equal(o.off.preferRoads, false);
  assert.equal(o.off.allowDrops, false);
  assert.equal(o.over.waterWalking, true);
  assert.equal(o.over.ghost, true);
});

test('Terrain forwards live opts to NavEngine.Find / FindMany; a changed setting is not served from cache', () => {
  const h = boot();
  const o = h.json(`(function()
    local out = { find = {}, many = {} }
    local ne = Transit.NavEngine
    ne.Available = function() return true end
    ne.Find = function(map, a, b, cb, opts) out.find[#out.find + 1] = opts; return {} end
    ne.FindMany = function(map, p, t, cb, opts, rev) out.many[#out.many + 1] = opts; return {} end
    ne.Cancel = function() end
    local T = Transit.Terrain
    __mock.faction = "Alliance"
    T.Lead(0, 1, 1, 50, 50, function() end)
    T.Lead(0, 1, 1, 50, 50, function() end, { ghost = true })
    T.PathAsync(0, 1, 1, 90, 90, function() end)
    TransitDB.ui.preferRoads = false
    T.PathAsync(0, 1, 1, 90, 90, function() end)
    T.Costs({ hubs = { { map = 0, x = 10, y = 10 } } }, { origin = { map = 0, x = 1, y = 1 }, dest = { map = 0, x = 80, y = 80 } })
    return out
  end)()`);
  assert.equal(o.find[0].profile, 'Alliance');
  assert.equal(o.find[0].ghost, false);
  assert.equal(o.find[0].allowDrops, true);
  assert.equal(o.find[1].ghost, true, 'corpse run override');
  assert.equal(o.find[2].preferRoads, true);
  assert.equal(o.find.length, 4, 'PathAsync re-searches after preferRoads changed');
  assert.equal(o.find[3].preferRoads, false);
  assert.ok(o.many.length >= 1);
  assert.equal(o.many[0].preferRoads, false);
  assert.equal(o.many[0].profile, 'Alliance');
});

test('Spirit surfaces "Take <label>" near an elevator waypoint', () => {
  const h = boot();
  const o = h.json(`(function()
    local SP = Transit.Spirit
    __mock.inst, __mock.px, __mock.py = 1, 0, 0
    SP.Start({ { x = 0, y = 0 }, { x = 10, y = 0 }, { x = 10, y = 0, kind = "elevator", label = "Thunder Bluff Lift" }, { x = 10, y = 30 } }, 1)
    local out = { start = SP.Hint() }
    SP.OnUpdate(100)
    out.hint = SP.hint
    SP.Start({ { x = 0, y = 0 }, { x = 200, y = 0 }, { x = 200, y = 0, kind = "elevator", label = "Far Lift" }, { x = 200, y = 30 } }, 1)
    SP.OnUpdate(200)
    out.far = SP.hint
    SP.Stop()
    out.stopped = SP.hint
    return out
  end)()`);
  assert.equal(o.hint, 'Take Thunder Bluff Lift');
  assert.ok(o.far == null);
  assert.ok(o.stopped == null);
});

test('RouteSheet toggles persist preferRoads / allowDropShortcuts', () => {
  const h = boot();
  const o = h.json(`(function()
    local out = { defaults = { Transit.Nav.Settings().preferRoads, Transit.Nav.Settings().allowDropShortcuts } }
    Transit.RouteSheet.ToggleSettings()
    local pop = Transit.RouteSheet.Popover()
    out.found = pop ~= nil
    local labels = {}
    for _, t in ipairs(pop.toggles) do
      local txt = t.text:GetText()
      labels[#labels + 1] = txt
      if txt == "Prefer roads" or txt == "Safe ledge shortcuts" then __script(t, "OnClick") end
    end
    out.labels = labels
    out.after = { TransitDB.ui.preferRoads, TransitDB.ui.allowDropShortcuts }
    return out
  end)()`);
  assert.deepEqual(o.defaults, [true, true]);
  assert.ok(o.labels.includes('Prefer roads') && o.labels.includes('Safe ledge shortcuts'));
  assert.deepEqual(o.after, [false, false]);
});

// ---------------------------------------------------------------------------
//  v0.4.2 hotfix: flight points, phone settings, RouteSheet chips, pack status
// ---------------------------------------------------------------------------
test('State.RefreshTaxi never trusts isUndiscovered == false (Forever marks every node that way)', () => {
  const h = newState();
  h.file('tools/test/wow-mock.lua');
  h.exec(`C_TaxiMap.GetTaxiNodesForMap = function(m)
    if m == 1414 then return { { nodeID = 23, name = "Orgrimmar", isUndiscovered = false }, { nodeID = 25, name = "Crossroads", isUndiscovered = false } } end
    return {}
  end`);
  for (const f of TOC) h.file(f);
  h.exec(`
    __fire("ADDON_LOADED", "iZeroth_Transit")
    __fire("PLAYER_LOGIN")
    for i = 1, 40 do __tick(0.05) end
    local n = Transit.State.RefreshTaxi()
    local _, count = Transit.State.KnownTaxi()
    __out = { n = n, count = count, api = Transit.State.CharDB().taxiFromMapApi }
  `);
  const o = h.json('__out');
  assert.equal(o.n, 0);
  assert.equal(o.count, 0);
  assert.ok(o.api == null);
});

test('TAXI_VERSION 3 wipes a polluted taxiVersion 2 cache on load', () => {
  const h = boot();
  const o = h.json(`(function()
    local c = Transit.State.CharDB()
    c.taxi = { [23] = true, [25] = true }; c.taxiFromMapApi = true; c.taxiVersion = 2
    local c2 = Transit.State.CharDB()
    local n = 0
    for _ in pairs(c2.taxi) do n = n + 1 end
    return { n = n, api = c2.taxiFromMapApi, v = c2.taxiVersion }
  end)()`);
  assert.equal(o.n, 0);
  assert.ok(o.api == null);
  assert.equal(o.v, 3);
});

test('iZeroth Phone settings list registers every Smart Nav switch', () => {
  // PhoneApps builds its list from Nav.SETTINGS (Core/Main.lua); parity is checked at runtime in ui-flow.test.js
  const phone = fs.readFileSync(path.join(ROOT, 'UI', 'PhoneApps.lua'), 'utf8');
  assert.ok(phone.includes('Nav.SETTINGS'), 'PhoneApps settings come from Nav.SETTINGS');
  const main = fs.readFileSync(path.join(ROOT, 'Core', 'Main.lua'), 'utf8');
  const settings = main.slice(main.indexOf('Nav.SETTINGS = {'));
  for (const [label, key] of [['Prefer roads', 'preferRoads'], ['Safe ledge shortcuts', 'allowDropShortcuts'],
    ['Suggest land & re-book flights', 'allowSplitFlights'], ['Flight pill outside a trip', 'adHocFlightPill']]) {
    assert.ok(new RegExp(`key = "${key}",\\s*label = "${label.replace(/[&]/g, '\\$&')}"`).test(settings), label);
  }
});

test('hosted RouteSheet shows Roads / Safe drops chips; clicking toggles, forgets terrain and replans', { skip: NO_IZEROTH }, () => {
  const h = newState();
  h.file('tools/test/wow-mock.lua');
  h.exec('__mock.knowGadgetzan = true');
  for (const f of IZEROTH_FILES) h.file(path.join(IZEROTH_DIR, f));
  for (const f of TOC) h.file(f);
  h.exec(`
    local function ticks(n) for i = 1, n do __tick(0.05) end end
    __fire("ADDON_LOADED", "iZeroth_Transit")
    __fire("PLAYER_LOGIN")
    __fire("PLAYER_ENTERING_WORLD")
    ticks(80)
    Transit.Jobs.sliceMs = 250
    iZeroth.SetMode(false); iZeroth.SetMode(true); ticks(10)
    __script(iZeroth.AppButton("transit"), "OnClick"); ticks(6)
    local eb = Transit.Palette.Edit()
    eb:SetText("gadg"); __script(eb, "OnTextChanged", true)
    __script(eb, "OnEnterPressed")
    for i = 1, 6000 do __tick(0.05); local s = Transit.RouteSheet.State(); if s.shown and not s.loading then break end end
    local forgets = 0
    local orig = Transit.Terrain.Forget
    Transit.Terrain.Forget = function(...) forgets = forgets + 1; return orig(...) end
    local chips = Transit.RouteSheet.NavOptChips()
    local out = { hosted = Transit.RouteSheet.Hosted(), n = chips and #chips or 0, labels = {}, shown = {} }
    for i, c in ipairs(chips or {}) do out.labels[i] = c.text:GetText(); out.shown[i] = c:IsShown() end
    out.before = { Transit.Nav.Settings().preferRoads, Transit.Nav.Settings().allowDropShortcuts }
    for _, c in ipairs(chips) do __script(c, "OnClick") end
    out.after = { Transit.Nav.Settings().preferRoads, Transit.Nav.Settings().allowDropShortcuts }
    out.forgets = forgets
    __out = out
  `);
  const o = h.json('__out');
  assert.equal(o.hosted, true);
  assert.deepEqual(o.labels, ['Roads', 'Safe drops']);
  assert.deepEqual(o.shown, [true, true]);
  assert.deepEqual(o.before, [true, true]);
  assert.deepEqual(o.after, [false, false]);
  assert.equal(o.forgets, 2);
});

test('NavEngine.Status / Terrain.Status report pack and decoder state', () => {
  const h = boot();
  const o = h.json(`(function()
    local E, T = Transit.NavEngine, Transit.Terrain
    local out = {}
    local saved = C_EncodingUtil
    C_EncodingUtil = nil
    out.noDecoder = E.Status(0)
    out.unknown = E.Status(12345)
    C_EncodingUtil = { DecodeBase64 = function() end, DecompressString = function() end }
    C_AddOns = C_AddOns or {}
    local savedL = C_AddOns.IsAddOnLoadable
    C_AddOns.IsAddOnLoadable = function() return true end
    out.ready = E.Status(0)
    C_AddOns.IsAddOnLoadable = savedL
    C_EncodingUtil = saved
    out.terrain = T.Status(0)
    return out
  end)()`);
  assert.equal(o.noDecoder, 'C_EncodingUtil unavailable');
  assert.equal(o.unknown, 'no pack');
  assert.equal(o.ready, 'EK ready (LoadOnDemand)');
  assert.match(o.terrain, /terrain router \[/);
});

// ---------------------------------------------------------------------------
//  WP-C3.3: real end-to-end Main -> Terrain -> NavEngine on the committed Zephras Isle pack (map 2991, schema 2,
//  b64zlib): Nav.Plan / Nav.Follow / Nav.SettingsChanged with nothing stubbed. Standalone: no ../iZeroth.
//  (Would have caught S4-G-01 / S4-G-02: the planner falling back to straight x 1.3 when terrain said "unreachable".)
// ---------------------------------------------------------------------------
const { createSession, luaVal, assertClean } = require('./session');

const ZEP = 2991;
const DOCK_DA = { key: 'dk:ZI_DA:2', name: 'Zephras dock (Dalaran)', map: ZEP, x: 1848.3, y: 569.1 };
const DOCK_MU = { key: 'dk:ZI_MU:2', name: 'Zephras dock (Mulgore)', map: ZEP, x: 1952.1, y: 1017.1 };
const TAXI = { x: 3014, y: 135 };                      // an isolated platform: not walkable from the docks (nav-bake.test.js)
const straight = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

function bootZephras({ at = DOCK_DA, faction = 'Alliance' } = {}) {
  const s = createSession({ faction, pos: { map: ZEP, x: at.x, y: at.y }, sliceMs: 250, askedMs: false, bootTicks: 20 });
  s.h.installEncoding();
  for (const f of readToc(path.join(ROOT, 'iZeroth_Transit_Nav_Zephras'), 'iZeroth_Transit_Nav_Zephras.toc').filter(f => f.endsWith('.lua'))) {
    s.h.file('iZeroth_Transit_Nav_Zephras/' + f);
  }
  s.exec(`
    -- Nav.Plan with the walking router stepped generously each frame (the search is real; only the per-frame budget is lifted)
    function __planReal(dest)
      __plan = nil
      Transit.Nav.Plan(dest, function(res, ctx, info) __plan = { res = res, ctx = ctx, info = info, reason = (res == nil) and ctx or nil } end)
      for i = 1, 4000 do
        Transit.NavEngine.Step(200)
        __tick(0.05)
        if __plan then return i end
      end
    end
    function __pump(n) for i = 1, n do Transit.NavEngine.Step(200); __tick(0.05) end end
    -- spies: every FindMany / Find the router is asked, and every Terrain.Forget
    __calls = { many = {}, find = {}, forgets = 0 }
    local ne, T = Transit.NavEngine, Transit.Terrain
    local fm, fd, fg = ne.FindMany, ne.Find, T.Forget
    ne.FindMany = function(map, p, t, cb, opts, rev) __calls.many[#__calls.many + 1] = { map = map, n = #t, preferRoads = opts and opts.preferRoads, allowDrops = opts and opts.allowDrops, reverse = rev and true or false }; return fm(map, p, t, cb, opts, rev) end
    ne.Find = function(map, a, b, cb, opts) __calls.find[#__calls.find + 1] = { map = map, preferRoads = opts and opts.preferRoads, allowDrops = opts and opts.allowDrops }; return fd(map, a, b, cb, opts) end
    T.Forget = function(...) __calls.forgets = __calls.forgets + 1; return fg(...) end
  `);
  return s;
}

test('Smart Nav e2e: Nav.Plan prices the walk through Terrain -> NavEngine (time-equivalent cost, physical yards), not straight x 1.3', () => {
  const s = bootZephras();
  assert.deepEqual(s.json('{ avail = Transit.Terrain.Available(2991), status = Transit.NavEngine.Status(2991) }'), { avail: true, status: 'Zephras v2 loaded' });
  s.exec(`__planReal(${luaVal(DOCK_MU)})`);
  const o = s.json(`(function()
    local b = __plan.res and __plan.res.best
    if not b then return { reason = tostring(__plan.reason) } end
    local leg = b.legs[1]
    -- the same search made directly on the engine, with the live options Main hands over
    local direct
    Transit.NavEngine.Find(${ZEP}, { x = ${DOCK_DA.x}, y = ${DOCK_DA.y} }, { x = ${DOCK_MU.x}, y = ${DOCK_MU.y} }, function(p, c, j) direct = { n = p and #p, cost = c, yards = j.yards } end, Transit.State.NavOpts())
    for i = 1, 100000 do if not Transit.NavEngine.Step(1000) then break end end
    return { n = #b.legs, mode = leg.mode, yards = leg.yards, seconds = leg.arrive - leg.depart, run = __plan.ctx.speeds.run, direct = direct,
      many = __calls.many, hubsAsked = #__calls.many }
  end)()`);
  assert.ok(!o.reason, 'a route is found: ' + o.reason);
  assert.equal(o.n, 1); assert.equal(o.mode, 'walk');
  const d = straight(DOCK_DA, DOCK_MU);
  assert.ok(o.many.length >= 1 && o.many.every(c => c.map === ZEP), 'Terrain asked the engine (FindMany) for the walking costs on map 2991');
  // time-equivalent cost / run speed = travel time; physical yards are the display number
  assert.ok(Math.abs(o.seconds - o.direct.cost / o.run) / o.seconds < 0.02, `seconds ${o.seconds} ~ engine cost ${o.direct.cost} / ${o.run}`);
  assert.ok(Math.abs(o.yards - o.direct.yards) / o.direct.yards < 0.05, `leg yards ${o.yards} ~ engine physical yards ${o.direct.yards}`);
  assert.ok(o.yards >= d - 1, `terrain yards ${o.yards} are not shorter than the straight line ${d}`);
  assert.ok(Math.abs(o.yards - d * 1.3) > 10, `not the straight x 1.3 estimate (${d * 1.3}): ${o.yards}`);
  assert.ok(Math.abs(o.seconds - d * 1.3 / o.run) > 2, 'travel time is the terrain time, not the straight estimate');
  assert.ok(o.direct.n >= 3, 'the walk is a curved polyline, not a straight segment');
  assertClean(s);
});

test('Smart Nav e2e: Nav.Follow leads along the curved terrain path (Spirit + Terrain.LedPath) and Terrain.Status reports it', () => {
  const s = bootZephras();
  s.exec(`__planReal(${luaVal(DOCK_MU)}); Transit.Nav.Follow(${luaVal(DOCK_MU)}, __plan.res, 1, __plan.ctx); __pump(80)`);
  const o = s.json(`(function()
    local poly = Transit.Spirit.Path()
    local led = Transit.Terrain.LedPath(${ZEP}, ${DOCK_MU.x}, ${DOCK_MU.y})
    local len = 0
    for i = 2, #(led or {}) do len = len + math.sqrt((led[i].x - led[i-1].x) ^ 2 + (led[i].y - led[i-1].y) ^ 2) end
    local yards = Transit.Terrain.lastYards
    -- Terrain.Status formats lastYards with %d: WoW's Lua 5.1 truncates a fractional count, fengari (5.3) refuses it
    Transit.Terrain.lastYards = math.floor(yards)
    return { active = Transit.Spirit.IsActive(), polyN = poly and #poly or 0, ledN = led and #led or 0, len = len,
      first = led and led[1], last = led and led[#led], lastYards = yards, status = Transit.Terrain.Status(${ZEP}),
      polys = Transit.Nav.Trip() and Transit.Nav.Trip().polys and Transit.Nav.Trip().polys[1] and #Transit.Nav.Trip().polys[1] or 0 }
  end)()`);
  assert.equal(o.active, true, 'the spirit leads');
  assert.ok(o.ledN >= 3 && o.polyN >= 3, `terrain path is curved (${o.ledN} points)`);
  assert.ok(o.len >= straight(DOCK_DA, DOCK_MU) - 1, 'longer than the straight line');
  assert.ok(Math.abs(o.len - o.lastYards) / o.lastYards < 0.1, `polyline length ${o.len} ~ engine yards ${o.lastYards}`);
  assert.ok(Math.hypot(o.last.x - DOCK_MU.x, o.last.y - DOCK_MU.y) < 10, 'ends at the dock');
  assert.ok(o.polys >= 3, 'the trip polyline for the map is the terrain path');
  assert.match(o.status, /^terrain router \[Zephras v2 loaded\], last path \d+ yd$/);
  assertClean(s);
});

test('Smart Nav e2e: preferRoads / allowDropShortcuts -> Nav.SettingsChanged() -> Terrain.Forget() -> a fresh search with the new options', () => {
  const s = bootZephras();
  s.exec(`__planReal(${luaVal(DOCK_MU)}); Transit.Nav.Follow(${luaVal(DOCK_MU)}, __plan.res, 1, __plan.ctx); __pump(60)`);
  const before = s.json('{ many = #__calls.many, find = #__calls.find, forgets = __calls.forgets, batches = Transit.Terrain.Stats().batches, roads = __calls.many[1].preferRoads, drops = __calls.many[1].allowDrops }');
  assert.equal(before.roads, true); assert.equal(before.drops, true);
  assert.equal(before.forgets, 0);
  // the RouteSheet popover toggles are the user-facing switches; both are replan switches
  const flip = (label) => s.json(`(function()
    Transit.RouteSheet.ToggleSettings()
    local pop = Transit.RouteSheet.Popover()
    local f0 = __calls.forgets
    for _, t in ipairs(pop.toggles) do if t.text:GetText() == ${luaVal(label)} then __script(t, "OnClick") end end
    __pump(120)
    return { forgets = __calls.forgets - f0, roads = Transit.Nav.Settings().preferRoads, drops = Transit.Nav.Settings().allowDropShortcuts,
      many = #__calls.many, last = __calls.many[#__calls.many], find = #__calls.find, lastFind = __calls.find[#__calls.find], batches = Transit.Terrain.Stats().batches }
  end)()`);
  const a = flip('Prefer roads');
  assert.equal(a.forgets, 1, 'Nav.SettingsChanged -> Terrain.Forget exactly once');
  assert.equal(a.roads, false);
  assert.ok(a.many > before.many, 'a fresh FindMany batch ran (the old cache is not reused for a changed profile)');
  assert.equal(a.last.preferRoads, false, 'the new batch carries preferRoads = false');
  assert.ok(a.batches > before.batches, 'a new batch key, not the stale one');
  const b = flip('Safe ledge shortcuts');
  assert.equal(b.forgets, 1);
  assert.equal(b.drops, false);
  assert.ok(b.many > a.many, 'allowDropShortcuts also searches again');
  assert.equal(b.last.allowDrops, false, 'the new batch carries allowDrops = false');
  assert.equal(b.last.preferRoads, false, 'and keeps the earlier switch');
  // the followed trip re-plans on the next update after SettingsChanged (cur.lastPlan reset)
  assert.ok(s.json('Transit.Nav.Trip() ~= nil'), 'the trip is still followed after the replans');
  assertClean(s);
});

test('Smart Nav e2e: an unreachable target settles to the Terrain `false` sentinel and Ground never falls back to straight x 1.3', () => {
  const s = bootZephras({ at: TAXI });
  const o = s.json(`(function()
    local ctx = Transit.Nav.PlanCtx(${luaVal(DOCK_DA)}, {})
    local lookup, pending = Transit.Terrain.Costs(TransitGraph, ctx)
    local first = lookup(ctx.origin, ctx.dest)               -- not settled yet: nil, the caller keeps its own estimate
    for i = 1, 100000 do if not Transit.NavEngine.Step(1000) then break end end
    local settled = lookup(ctx.origin, ctx.dest)
    return { first = first == nil and "nil" or tostring(first), settled = settled, settledType = type(settled), stillPending = pending("dest") }
  end)()`);
  assert.equal(o.first, 'nil', 'before the search settles the lookup is nil (unknown)');
  assert.equal(o.settled, false, 'settled: unreachable is the false sentinel, not nil / a number');
  assert.equal(o.settledType, 'boolean');
  assert.equal(o.stillPending, false);
  // Pure ground unreachability on map 2991: disable Hearthstone so off-island EK airship routing is excluded
  s.exec(`Transit.State.UI().useHearth = false; __planReal(${luaVal(DOCK_DA)})`);
  const plan = s.json('{ reason = __plan.reason, has = __plan.res ~= nil }');
  const d = straight(TAXI, DOCK_DA);
  assert.equal(plan.has, false, `no ground link over unreachable terrain (a straight x 1.3 walk of ${Math.round(d * 1.3)} yd would be the S4-G regression)`);
  assert.equal(plan.reason, 'no way found');
  // Re-enabling Hearthstone finds the multi-modal Hearth -> EK -> Dalaran pier -> ZI_DA airship route (0 walk across map 2991)
  s.exec(`Transit.State.UI().useHearth = true; __planReal(${luaVal(DOCK_DA)})`);
  const viaHearth = s.json(`(function()
    local b = __plan.res and __plan.res.best
    if not b then return { has = false, reason = __plan.reason } end
    local modes, hasAirship, zepWalk = {}, false, false
    for _, l in ipairs(b.legs) do
      modes[#modes + 1] = l.mode
      if l.route == "ZI_DA" then hasAirship = true end
      if (l.mode == "walk" or l.mode == "ride") and (l.from.map == ${ZEP} or l.to.map == ${ZEP}) then zepWalk = true end
    end
    return { has = true, modes = modes, hasAirship = hasAirship, zepWalk = zepWalk }
  end)()`);
  assert.equal(viaHearth.has, true, 'Hearthstone + walkable dk:ZI_DA:1 pier reaches DOCK_DA via Eastern Kingdoms');
  assert.equal(viaHearth.modes[0], 'hearth');
  assert.equal(viaHearth.hasAirship, true, 'boards ZI_DA airship from Dalaran to DOCK_DA');
  assert.equal(viaHearth.zepWalk, false, 'never walks across the unreachable TAXI -> DOCK_DA Zephras terrain');
  // ... while the reachable dock pair still plans over the same session's pack
  s.setPos(ZEP, DOCK_DA.x, DOCK_DA.y);
  s.exec(`__planReal(${luaVal(DOCK_MU)})`);
  assert.equal(s.json('__plan.res ~= nil'), true);
  assertClean(s);
});

test('Smart Nav e2e: NavEngine.Status / Terrain.Status report the loaded pack and the decoder state', () => {
  const s = bootZephras();
  s.exec('function GetInstanceInfo() return "Zephras", nil, nil, nil, nil, nil, nil, 2991 end');
  const o = s.json(`(function()
    local E, T, out = Transit.NavEngine, Transit.Terrain, {}
    out.loaded = E.Status(${ZEP})
    out.terrain = T.Status(${ZEP})
    out.terrainNoArg = T.Status()
    out.unknown = E.Status(12345)
    out.available = { zep = E.Available(${ZEP}), ek = E.Available(0) }
    local saved = C_EncodingUtil
    C_EncodingUtil = nil
    out.noDecoder = E.Status(${ZEP})
    out.availNoDecoder = E.Available(${ZEP})
    C_EncodingUtil = saved
    out.pack = { schema = TransitNavPacks[${ZEP}].schema, map = TransitNavPacks[${ZEP}].map, enc = TransitNavPacks[${ZEP}].encoding }
    return out
  end)()`);
  assert.equal(o.loaded, 'Zephras v2 loaded');
  assert.equal(o.terrain, 'terrain router [Zephras v2 loaded]');
  assert.equal(o.terrainNoArg, o.terrain, 'Terrain.Status() without a map uses the instance map id');
  assert.equal(o.unknown, 'no pack');
  assert.equal(o.available.zep, true);
  assert.equal(o.available.ek, false, 'only the Zephras pack is loaded');
  assert.equal(o.noDecoder, 'Zephras pack present, C_EncodingUtil unavailable');
  assert.equal(o.availNoDecoder, false, 'without a decoder the pack is not available (the planner keeps its estimates)');
  assert.deepEqual(o.pack, { schema: 2, map: ZEP, enc: 'b64zlib' });
  assertClean(s);
});

test('Smart Nav e2e: Follow upgrades straight-line chord to curved terrain path ahead of open FindMany batches and right after combat ends', () => {
  const s = bootZephras();
  // Plan once to get a valid itinerary object, then clear caches so Follow runs cold against busy FindMany batches
  s.exec(`
    __planReal(${luaVal(DOCK_MU)})
    __savedRes, __savedCtx = __plan.res, __plan.ctx
    Transit.Terrain.Forget()
    Transit.NavEngine.Reset()
  `);
  const pre = s.json(`(function()
    local NE = Transit.NavEngine
    local savedClock = debugprofilestop
    local fakeMs = 0
    debugprofilestop = function()
      fakeMs = fakeMs + 0.2
      return fakeMs
    end
    __doneOrder = {}
    local targets = {}
    for i = 1, #TransitGraph.hubs do
      local h = TransitGraph.hubs[i]
      if h.map == ${ZEP} then targets[#targets + 1] = { x = h.x, y = h.y } end
    end
    -- Queue 3 foreground FindMany batches and step a tiny budget so batch 1 is running mid-coroutine
    for k = 1, 3 do
      NE.FindMany(${ZEP}, { x = ${DOCK_DA.x} + k * 5, y = ${DOCK_DA.y} }, targets, function()
        __doneOrder[#__doneOrder + 1] = "many" .. k
      end, { profile = "Alliance" }, k == 2)
    end
    NE.Step(0.2)
    local st0 = NE.Stats()
    -- Start following: frame 1 starts the 2-point straight chord and enqueues Terrain.Lead on the "lead" lane
    Transit.Nav.Follow(${luaVal(DOCK_MU)}, __savedRes, 1, __savedCtx)
    __tick(0.05)
    local chordN = Transit.Spirit.Path() and #Transit.Spirit.Path() or 0
    local framesToCurved = 0
    for f = 1, 60 do
      NE.Step(4)
      __tick(0.02)
      local p = Transit.Spirit.Path()
      if p and #p >= 3 then
        framesToCurved = f
        break
      end
    end
    local manyDoneWhenCurved = #__doneOrder
    for _ = 1, 500 do if not NE.Step(50) then break end end
    debugprofilestop = savedClock
    return {
      fgBefore = st0.foreground,
      chordN = chordN,
      framesToCurved = framesToCurved,
      curvedN = Transit.Spirit.Path() and #Transit.Spirit.Path() or 0,
      manyDoneWhenCurved = manyDoneWhenCurved,
      totalManyDone = #__doneOrder,
    }
  end)()`);
  assert.equal(pre.fgBefore, 3);
  assert.equal(pre.chordN, 2, 'starts immediately on the 2-point chord while Lead is queued');
  assert.ok(pre.framesToCurved > 0 && pre.framesToCurved <= 25, `Terrain.Lead resolved in ${pre.framesToCurved} frames instead of waiting 30s+`);
  assert.ok(pre.curvedN >= 3, `Spirit upgraded to curved terrain polyline (${pre.curvedN} points)`);
  assert.equal(pre.manyDoneWhenCurved, 0, 'Terrain.Lead pre-empted all 3 open foreground FindMany batches');
  assert.equal(pre.totalManyDone, 3, 'parked FindMany batches resumed and finished cleanly afterwards');

  // Combat deferral recovery: Follow started in combat (before LoadOnDemand pack is loaded) upgrades as soon as PLAYER_REGEN_ENABLED fires
  const combat = s.json(`(function()
    Transit.Nav.Stop()
    Transit.Terrain.Forget()
    Transit.NavEngine.Reset()
    local savedPack = TransitNavPacks[${ZEP}]
    TransitNavPacks[${ZEP}] = nil
    local inCombat = true
    local loaded = false
    InCombatLockdown = function() return inCombat end
    C_AddOns = {
      IsAddOnLoaded = function(n) return n == "iZeroth_Transit_Nav_Zephras" and loaded or false end,
      IsAddOnLoadable = function(n) return n == "iZeroth_Transit_Nav_Zephras" end,
      GetAddOnInfo = function(n) return n, n, "", true, true, "DEMAND_LOADED" end,
      LoadAddOn = function(n)
        if n == "iZeroth_Transit_Nav_Zephras" then
          TransitNavPacks[${ZEP}] = savedPack
          loaded = true
          return true
        end
        return false, "MISSING"
      end,
    }
    Transit.Nav.Follow(${luaVal(DOCK_MU)}, __savedRes, 1, __savedCtx)
    __tick(0.05)
    local inCombatN = Transit.Spirit.Path() and #Transit.Spirit.Path() or 0
    local availInCombat = Transit.Terrain.Available(${ZEP})
    -- Leave combat: PLAYER_REGEN_ENABLED triggers immediate replan (< 1.5s, well before 30s REPLAN_EVERY)
    inCombat = false
    __fire("PLAYER_REGEN_ENABLED")
    for _ = 1, 30 do
      __tick(0.05)
      Transit.NavEngine.Step(50)
    end
    local afterCombatN = Transit.Spirit.Path() and #Transit.Spirit.Path() or 0
    InCombatLockdown = function() return false end
    return { inCombatN = inCombatN, availInCombat = availInCombat, afterCombatN = afterCombatN, loaded = loaded }
  end)()`);
  assert.equal(combat.availInCombat, false, 'unloaded demand pack is deferred during combat');
  assert.equal(combat.inCombatN, 2, 'starts on 2-point chord during combat');
  assert.equal(combat.loaded, true, 'pack loaded immediately upon leaving combat');
  assert.ok(combat.afterCombatN >= 3, `curved terrain path recovered immediately on PLAYER_REGEN_ENABLED (${combat.afterCombatN} pts)`);
  assertClean(s);
});

test('Nav.Plan waits for Terrain.Costs beyond 2s without falling back to nonet, and hubsNear skips opposite-faction / unknown hubs', () => {
  const s = bootZephras();
  const r = s.json(`(function()
    Transit.Terrain.Forget()
    Transit.NavEngine.Reset()
    -- 1. Verify Terrain.Costs filters opposite-faction and undiscovered flight-point hubs within REACH
    local captured = {}
    local origFM = Transit.NavEngine.FindMany
    Transit.NavEngine.FindMany = function(map, p, t, cb, opts, rev)
      captured[#captured + 1] = { rev = rev and true or false, n = #t, targets = t }
      return origFM(map, p, t, cb, opts, rev)
    end
    local mockGraph = {
      hubs = {
        { id = "h_ok", kind = "fp", map = ${ZEP}, x = 1900, y = 600, faction = 2, taxiNode = 77 },
        { id = "h_unk", kind = "fp", map = ${ZEP}, x = 1910, y = 610, faction = 2, taxiNode = 99 },
        { id = "a_fp", kind = "fp", map = ${ZEP}, x = 1920, y = 620, faction = 1, taxiNode = 32 },
        { id = "a_dk", kind = "dock", map = ${ZEP}, x = 1930, y = 630, faction = 1, route = "ALLY_BOAT" },
      },
      transports = { { key = "ALLY_BOAT", kind = "boat", faction = 1 } },
      portals = {},
    }
    Transit.Terrain.Costs(mockGraph, {
      faction = "Horde",
      origin = { map = ${ZEP}, x = ${DOCK_DA.x}, y = ${DOCK_DA.y} },
      dest = { map = ${ZEP}, x = ${DOCK_MU.x}, y = ${DOCK_MU.y} },
      knownTaxi = { [77] = true },
    })
    local originTargets = captured[1] and captured[1].n or -1
    local destTargets = captured[2] and captured[2].n or -1
    Transit.NavEngine.FindMany = origFM
    Transit.Terrain.Forget()
    Transit.NavEngine.Reset()

    -- 2. Hold FindMany unsettled while mock GetTime() advances 8.0s (> old 2.0s timeout), then settle NavEngine
    local savedClock = debugprofilestop
    local fakeMs = 0
    debugprofilestop = function() fakeMs = fakeMs + 0.5; return fakeMs end
    __plan = nil
    Transit.Nav.Plan(${luaVal(DOCK_MU)}, function(res, ctx) __plan = { res = res, ctx = ctx } end)
    -- Step Jobs frames for 8.0s of simulated GetTime while starving NavEngine of budget
    for _ = 1, 16 do
      __mock.time = (__mock.time or 1000) + 0.5
      Transit.Jobs.Step(0)
    end
    local premature = __plan ~= nil
    -- Now let NavEngine finish and tick Jobs once more
    for _ = 1, 2000 do if not Transit.NavEngine.Step(50) then break end end
    __tick(0.05)
    debugprofilestop = savedClock
    local leg = __plan and __plan.res and __plan.res.best and __plan.res.best.legs[1]
    return {
      originTargets = originTargets,
      destTargets = destTargets,
      premature = premature,
      settled = __plan ~= nil,
      how = leg and leg.how or nil,
    }
  end)()`);
  assert.equal(r.originTargets, 2, 'Horde origin batch includes only known Horde FP + dest (skips Alliance FP/dock and unknown Horde FP)');
  assert.equal(r.destTargets, 1, 'Horde destination batch includes only known Horde FP');
  assert.equal(r.premature, false, 'Nav.Plan did not give up early after 8s while Terrain.Costs was still running');
  assert.equal(r.settled, true, 'Nav.Plan completed as soon as Terrain.Costs settled');
  assert.equal(r.how, 'terrain', 'completed plan uses settled terrain cost, never premature nonet');
  assertClean(s);
});
