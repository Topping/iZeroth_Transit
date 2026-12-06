'use strict';
// tools/test/e2e/tier1-features.test.js - Tier 1 Feature Coverage (60 tests across F1-F11)

const { describe, test, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { createSession, FIXTURES, luaVal, luaStr } = require('./e2e-harness');

const A = FIXTURES.ALLIANCE;
const H = FIXTURES.HORDE;
const S = FIXTURES.SETS;

function approx(actual, expected, tol = 2.0, label = 'value') {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= tol,
    `${label}: expected ~${expected} (±${tol}), got ${actual}`
  );
}

describe('Tier 1 — F1: Single-Stop Backward Compatibility', () => {
  let s;
  before(() => {
    s = createSession({ faction: 'Horde', pos: { map: 1, x: 300, y: -4700 }, knownTaxi: [23, 25, 40] });
  });
  beforeEach(() => {
    s.reset({ faction: 'Horde', pos: { map: 1, x: 300, y: -4700 }, knownTaxi: [23, 25, 40] });
  });

  test('T1-F1-01: Single-stop Nav.Plan & Nav.Follow backward compatibility', () => {
    s.exec(`
      SlashCmdList.TRANSIT("")
      for i = 1, 3 do __tick(0.05) end
      local eb = Transit.Palette.Edit()
      eb:SetText("gadg"); __script(eb, "OnTextChanged", true)
      __script(eb, "OnEnterPressed")
    `);
    const sheet = s.waitForSheet();
    assert.ok(sheet.shown && !sheet.err, 'RouteSheet shown without error');
    assert.ok(!sheet.multi, 'single-stop sheet has no multi flag');
    assert.ok(!sheet.mode, 'single-stop sheet has no multi-stop mode control active');

    s.exec('__script(Transit.RouteSheet.FollowButton(), "OnClick")');
    s.advance(1.5);
    const trip = s.json(`(function()
      local t = Transit.Nav.Trip()
      return t and { hasStops = t.stops ~= nil, stopIdx = t.stopIdx, paused = t.pausedAtStop, dest = t.dest.name }
    end)()`);
    assert.ok(trip && !trip.hasStops, 'single-stop Nav.Trip() has stops == nil');
    assert.equal(trip.dest, 'Gadgetzan');

    const pill = s.json('Transit.Pill.State()');
    assert.ok(pill.shown, 'Pill shown en route');
    assert.ok(!pill.stopCount && !/\b1\/\d+\b/.test(pill.line1 || ''), 'no 1/N indicator in single-stop Pill');
    assert.ok(!pill.pausedAtStop, 'not paused');

    const dest = s.json('Transit.Nav.Trip().dest');
    s.arriveAtStop(dest);
    const arrived = s.json('Transit.Pill.State()');
    assert.equal(arrived.line1, 'You have arrived');
    s.advance(5.0);
    const after = s.json('Transit.Pill.State()');
    assert.ok(!after.shown, 'Pill fades after 4s');
    s.assertNoLuaErrors();
  });

  test('T1-F1-02: RouteSheet.PlanTo resets multi-stop view into single-stop mode', () => {
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.exec(`
      Transit.RouteSheet.PlanTo(${luaVal(H.XR)})
    `);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.GZ)})`);
    s.waitForSheet();
    const multiState = s.json('Transit.RouteSheet.State()');
    assert.equal(multiState.multi, true);
    assert.equal(multiState.stopCount, 2);

    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    const singleState = s.waitForSheet();
    assert.ok(!singleState.multi, 'PlanTo resets multi to false');
    assert.ok((singleState.stopCount || 1) <= 1, 'stopCount <= 1');
    assert.equal(singleState.subtitle, 'to Crossroads');
    s.assertNoLuaErrors();
  });

  test('T1-F1-03: Adding 2nd stop upgrades RouteSheet to multi-stop mode', () => {
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.GZ)})`);
    const st = s.waitForSheet();
    assert.equal(st.multi, true, 'upgraded to multi-stop');
    assert.equal(st.stopCount, 2);
    s.assertExists('Transit.RouteSheet.ModeButton()', 'Mode toggle button appears');
    s.assertExists('Transit.RouteSheet.PinButton()', 'Pin toggle button appears');
    s.assertNoLuaErrors();
  });

  test('T1-F1-04: Removing 2nd stop restores single-stop behavior cleanly', () => {
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.assertExists('Transit.RouteSheet.RemoveStopButton', 'M3 RouteSheet.RemoveStopButton required');
    s.exec(`
      Transit.RouteSheet.PlanTo(${luaVal(H.XR)})
    `);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.GZ)})`);
    s.waitForSheet();
    s.exec('__script(Transit.RouteSheet.RemoveStopButton(2), "OnClick")');
    const st = s.waitForSheet();
    assert.ok((st.stopCount || 1) === 1, 'only 1 stop remains');
    assert.ok(!st.multi, 'returns to single-stop presentation');
    assert.equal(st.subtitle, 'to Crossroads');
    s.assertNoLuaErrors();
  });

  test('T1-F1-05: Single-stop MapLayer & PhoneMap remain unchanged', () => {
    const ps = createSession({
      mode: 'hosted',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      worldMap: { shown: true, mapID: 1414 },
    });
    ps.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.GZ)})`);
    ps.waitForSheet();
    ps.exec('__script(Transit.RouteSheet.FollowButton(), "OnClick")');
    ps.drainJobs();
    ps.advance(0.5);
    ps.exec('Transit.MapLayer.Redraw()');
    const mlStats = ps.json('Transit.MapLayer.stats');
    assert.ok(mlStats.lines > 0, 'MapLayer draws single-stop lines');
    const pins = ps.inspectPins('maplayer');
    const numbered = pins.fontStrings.filter(fs => /^\d+$/.test((fs.text || '').trim()));
    assert.equal(numbered.length, 0, 'single-stop MapLayer has no numbered 1..N pins');

    ps.exec('__script(iZeroth.AppButton("map"), "OnClick")');
    ps.advance(0.5);
    const pm = ps.json('Transit.PhoneMap.State()');
    assert.ok(pm.dest && pm.lines > 0, 'PhoneMap draws single-stop route and destination pin');
    const pmPins = ps.inspectPins('phonemap');
    const pmNumbered = pmPins.fontStrings.filter(fs => /^\d+$/.test((fs.text || '').trim()));
    assert.equal(pmNumbered.length, 0, 'single-stop PhoneMap has no numbered 1..N pins');
    ps.assertNoLuaErrors();
  });

  test('T1-F1-06: Single-stop Nav.Plan & Nav.Estimate work on Alliance Tram/Flight', () => {
    s.reset({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' });
    s.exec(`
      __res_f1 = nil
      Transit.Nav.Plan(${luaVal(A.IF)}, function(res) __res_f1 = res and { sec = res.best.seconds, legs = #res.best.legs } or false end)
    `);
    s.drainJobs();
    const res = s.json('__res_f1');
    assert.ok(res && res.legs >= 1, 'Alliance SW -> IF plans cleanly');
    approx(res.sec, 239.6, 5.0, 'SW -> IF tram+walk time');
    s.assertNoLuaErrors();
  });
});

describe('Tier 1 — F2: Chained Time-Dependent Planner (MultiRoute.Chain)', () => {
  let s;
  before(() => {
    s = createSession({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' });
  });
  beforeEach(() => {
    s.reset({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' });
  });

  test('T1-F2-01: Chain propagates arrival time across 3 stops (FIX-A3-PIN)', () => {
    s.assertExists('Transit.MultiRoute', 'M1 Core/MultiRoute.lua required');
    s.assertExists('Transit.MultiRoute.Chain', 'M1 MultiRoute.Chain required');
    const res = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(A.IF)})
      local out = Transit.MultiRoute.Chain(TransitGraph, ctx, ${luaVal([A.IF, A.MH, A.TH])})
      return {
        complete = out.complete,
        totalSeconds = out.totalSeconds,
        nLegs = #out.legs,
        l1 = { depart = out.legs[1].depart, arrive = out.legs[1].arrive },
        l2 = { depart = out.legs[2].depart, arrive = out.legs[2].arrive },
        l3 = { depart = out.legs[3].depart, arrive = out.legs[3].arrive },
      }
    end)()`);
    assert.equal(res.complete, true);
    assert.equal(res.nLegs, 3);
    approx(res.l2.depart, res.l1.arrive, 1e-6, 'leg 2 depart == leg 1 arrive');
    approx(res.l3.depart, res.l2.arrive, 1e-6, 'leg 3 depart == leg 2 arrive');
    approx(res.totalSeconds, S.A3_PIN.freeSeconds, 2.0, 'FIX-A3-PIN chain totalSeconds');
    s.assertNoLuaErrors();
  });

  test('T1-F2-02: Chain propagates calibrated transport schedules across legs', () => {
    s.assertExists('Transit.MultiRoute.Chain', 'M1 MultiRoute.Chain required');
    const t0 = s.now();
    // Calibrate SW_AU & MH_TH to deterministic epochs
    s.setEpochs({
      SW_AU: { e: t0 - 60.0, acc: 0.3 },
      MH_TH: { e: t0 - 50.0, acc: 0.3 },
    });
    const out = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(A.AU)})
      local r = Transit.MultiRoute.Chain(TransitGraph, ctx, ${luaVal([A.AU, A.TH])})
      return {
        complete = r.complete,
        l1Depart = r.legs[1].depart,
        l1Arrive = r.legs[1].arrive,
        l2Depart = r.legs[2].depart,
        l2Arrive = r.legs[2].arrive,
        total = r.totalSeconds,
      }
    end)()`);
    assert.equal(out.complete, true);
    approx(out.l2Depart, out.l1Arrive, 1e-6, 'leg 2 depart propagates leg 1 arrive');
    assert.ok(out.l2Arrive > out.l2Depart, 'leg 2 advances time');
    approx(out.total, out.l2Arrive - out.l1Depart, 1e-6, 'totalSeconds matches span');
    s.assertNoLuaErrors();
  });

  test('T1-F2-03: Chain consumes Hearthstone cooldown (6948) on Leg 1 without mutating baseCtx', () => {
    s.assertExists('Transit.MultiRoute.Chain', 'M1 MultiRoute.Chain required');
    s.reset({
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      bindLocation: 'Undercity',
      hearthCooldown: { remaining: 0 },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    const out = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(H.UC)})
      local origReady = ctx.hearth and ctx.hearth.readyAt
      local r = Transit.MultiRoute.Chain(TransitGraph, ctx, ${luaVal([H.UC, H.BB])})
      local leg1Modes = {}
      for _, l in ipairs(r.legs[1].it.legs) do leg1Modes[#leg1Modes + 1] = l.mode end
      local leg2Modes = {}
      for _, l in ipairs(r.legs[2].it.legs) do leg2Modes[#leg2Modes + 1] = l.mode end
      return {
        complete = r.complete,
        origReadyBefore = origReady,
        origReadyAfter = ctx.hearth and ctx.hearth.readyAt,
        leg1Modes = leg1Modes,
        leg2Modes = leg2Modes,
        leg1Depart = r.legs[1].depart,
        leg1Arrive = r.legs[1].arrive,
        leg2HearthReady = r.legs[2].ctx and r.legs[2].ctx.hearth and r.legs[2].ctx.hearth.readyAt,
      }
    end)()`);
    assert.equal(out.complete, true);
    assert.equal(out.origReadyAfter, out.origReadyBefore, 'baseCtx.hearth.readyAt unmutated');
    assert.ok(out.leg1Modes.includes('hearth'), 'Leg 1 uses hearth to Undercity');
    assert.ok(!out.leg2Modes.includes('hearth'), 'Leg 2 cannot reuse hearth');
    assert.ok(out.leg2HearthReady >= out.leg1Depart + 3600, 'Leg 2 hearth readyAt bumped by >= 3600s from depart');
    assert.ok(out.leg2HearthReady >= out.leg1Arrive + 3500, 'Leg 2 hearth on ~1h CD at Leg 2 start');
    s.assertNoLuaErrors();
  });

  test('T1-F2-04: Chain tracks Shaman Astral Recall (556) independently of Hearthstone (6948)', () => {
    s.assertExists('Transit.MultiRoute.Chain', 'M1 MultiRoute.Chain required');
    s.reset({
      faction: 'Horde',
      class: 'SHAMAN',
      pos: { map: 1, x: H.GZ.x, y: H.GZ.y },
      bindLocation: 'Undercity',
      knownSpells: [556],
      hearthCooldown: { remaining: 0 },
      spellCooldowns: { 556: { remaining: 0 } },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    const out = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(H.UC)})
      local origTpReady = ctx.teleports[1] and ctx.teleports[1].readyAt
      local r = Transit.MultiRoute.Chain(TransitGraph, ctx, ${luaVal([H.UC, H.GZ, H.UC, H.BB])})
      local modes = {}
      for i, leg in ipairs(r.legs) do
        local m = {}
        for _, l in ipairs(leg.it.legs) do m[#m + 1] = l.mode end
        modes[i] = m
      end
      return {
        complete = r.complete,
        origTpBefore = origTpReady,
        origTpAfter = ctx.teleports[1] and ctx.teleports[1].readyAt,
        modes = modes,
      }
    end)()`);
    assert.equal(out.complete, true);
    assert.equal(out.origTpAfter, out.origTpBefore, 'baseCtx.teleports unmutated');
    const leg1UsedRecall = out.modes[0].includes('hearth') || out.modes[0].includes('teleport');
    const leg3UsedRecall = out.modes[2].includes('hearth') || out.modes[2].includes('teleport');
    assert.ok(leg1UsedRecall, 'Leg 1 uses Hearthstone or Astral Recall');
    assert.ok(leg3UsedRecall, 'Leg 3 uses the other recall independently');
    assert.ok(!out.modes[3].includes('hearth') && !out.modes[3].includes('teleport'), 'Leg 4 sees both recalls on CD');
    s.assertNoLuaErrors();
  });

  test('T1-F2-05: Chain stops cleanly on unreachable leg (failedAt)', () => {
    s.assertExists('Transit.MultiRoute.Chain', 'M1 MultiRoute.Chain required');
    s.reset({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    const out = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(H.XR)})
      local r = Transit.MultiRoute.Chain(TransitGraph, ctx, ${luaVal([H.XR, A.DN_PT, H.GZ])})
      return { complete = r.complete, failedAt = r.failedAt, nLegs = #r.legs, leg1Ok = r.legs[1] ~= nil }
    end)()`);
    assert.equal(out.complete, false);
    assert.equal(out.failedAt, 2);
    assert.equal(out.leg1Ok, true);
    s.assertNoLuaErrors();
  });

  test('T1-F2-06: Chain on 1-stop array matches single-stop Router.Plan', () => {
    s.assertExists('Transit.MultiRoute.Chain', 'M1 MultiRoute.Chain required');
    const out = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(A.IF)})
      local single = Transit.Router.Plan(TransitGraph, ctx)
      local chained = Transit.MultiRoute.Chain(TransitGraph, ctx, ${luaVal([A.IF])})
      return {
        complete = chained.complete,
        nLegs = #chained.legs,
        chainSec = chained.totalSeconds,
        singleSec = single.best.seconds,
      }
    end)()`);
    assert.equal(out.complete, true);
    assert.equal(out.nLegs, 1);
    approx(out.chainSec, out.singleSec, 1e-6);
    s.assertNoLuaErrors();
  });
});

describe('Tier 1 — F3: Pairwise Travel-Time Matrix (MultiRoute.BuildMatrix)', () => {
  let s;
  before(() => {
    s = createSession({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' });
  });
  beforeEach(() => {
    s.reset({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' });
  });

  test('T1-F3-01: BuildMatrix search count <= 42 for N=6 with noAlternatives=true', () => {
    s.assertExists('Transit.MultiRoute.BuildMatrix', 'M1 MultiRoute.BuildMatrix required');
    const res = s.json(`(function()
      local calls, allNoAlt = 0, true
      local origPlan = Transit.Router.Plan
      Transit.Router.Plan = function(g, ctx)
        calls = calls + 1
        if not ctx.noAlternatives then allNoAlt = false end
        return origPlan(g, ctx)
      end
      local ctx = Transit.State.BuildCtx(${luaVal(A.IF)})
      local mat = Transit.MultiRoute.BuildMatrix(TransitGraph, ctx, ${luaVal(S.A6.stops)})
      Transit.Router.Plan = origPlan
      return { calls = calls, allNoAlt = allNoAlt, hasOrigin = mat ~= nil }
    end)()`);
    assert.ok(res.calls > 0 && res.calls <= 42, `expected <= 42 searches, got ${res.calls}`);
    assert.equal(res.allNoAlt, true, 'all matrix searches set noAlternatives = true');
    s.assertNoLuaErrors();
  });

  test('T1-F3-02: BuildMatrix yields inside Jobs.Foreground coroutine without calling Terrain.Costs', () => {
    s.assertExists('Transit.MultiRoute.BuildMatrix', 'M1 MultiRoute.BuildMatrix required');
    s.exec(`
      Transit.Jobs.sliceMs = 2
      Transit.Jobs.askedMs = 2
      __f3_terrainCalls = 0
      local origCosts = Transit.Terrain and Transit.Terrain.Costs
      if Transit.Terrain then
        Transit.Terrain.Costs = function(...) __f3_terrainCalls = __f3_terrainCalls + 1; return origCosts(...) end
      end
      __f3_done = nil
      local job = Transit.Jobs.Foreground("plan", function()
        local ctx = Transit.State.BuildCtx(${luaVal(A.IF)})
        local mat = Transit.MultiRoute.BuildMatrix(TransitGraph, ctx, ${luaVal(S.A6.stops)})
        __f3_done = { ok = mat ~= nil }
      end)
      __f3_job = job
    `);
    s.drainJobs();
    const out = s.json('{ done = __f3_done, frames = __f3_job.frames, terrainCalls = __f3_terrainCalls }');
    assert.ok(out.done && out.done.ok, 'BuildMatrix completed in foreground job');
    assert.ok(out.frames >= 1, 'ran across coroutine frames');
    assert.equal(out.terrainCalls, 0, 'BuildMatrix never calls Terrain.Costs');
    s.assertNoLuaErrors();
  });

  test('T1-F3-03: BuildMatrix tracks non-hearth and hearth-enabled edge costs (FIX-HEARTH-FLIP)', () => {
    s.assertExists('Transit.MultiRoute.BuildMatrix', 'M1 MultiRoute.BuildMatrix required');
    s.reset({
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      bindLocation: 'Undercity',
      hearthCooldown: { remaining: 0 },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    const out = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(H.UC)})
      local mat = Transit.MultiRoute.BuildMatrix(TransitGraph, ctx, ${luaVal(S.HEARTH_FLIP.stops)})
      -- SolveOrder with hearth ready vs CD proves matrix encodes both edge types
      local solvedReady = Transit.MultiRoute.SolveOrder(mat, ${luaVal(S.HEARTH_FLIP.stops)}, { fixedEnd = false })
      return { order = solvedReady.order, est = solvedReady.estSeconds }
    end)()`);
    approx(out.est, S.HEARTH_FLIP.readySeconds, 3.0, 'matrix captures hearth shortcut time');
    s.assertNoLuaErrors();
  });

  test('T1-F3-04: BuildMatrix respects Nav.SettingBans (useHearth=false)', () => {
    s.assertExists('Transit.MultiRoute.BuildMatrix', 'M1 MultiRoute.BuildMatrix required');
    s.reset({
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      bindLocation: 'Undercity',
      hearthCooldown: { remaining: 0 },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    const out = s.json(`(function()
      Transit.Nav.Settings().useHearth = false
      local ctx = Transit.State.BuildCtx(${luaVal(H.UC)})
      ctx.bans = Transit.Nav.SettingBans()
      local mat = Transit.MultiRoute.BuildMatrix(TransitGraph, ctx, ${luaVal(S.HEARTH_FLIP.stops)})
      local solved = Transit.MultiRoute.SolveOrder(mat, ${luaVal(S.HEARTH_FLIP.stops)}, { fixedEnd = false })
      local keys = {}
      for i, s in ipairs(solved.orderedStops) do keys[i] = s.key end
      return { keys = keys, est = solved.estSeconds }
    end)()`);
    assert.deepEqual(out.keys, S.HEARTH_FLIP.cdOrderKeys, 'banning hearth yields non-hearth order');
    approx(out.est, S.HEARTH_FLIP.cdSeconds, 3.0);
    s.assertNoLuaErrors();
  });

  test('T1-F3-05: BuildMatrix handles unreachable stop pairs cleanly without crashing', () => {
    s.assertExists('Transit.MultiRoute.BuildMatrix', 'M1 MultiRoute.BuildMatrix required');
    s.reset({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    const out = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(H.XR)})
      local mat = Transit.MultiRoute.BuildMatrix(TransitGraph, ctx, ${luaVal([H.XR, A.DN_PT])})
      local c01 = mat and mat.noHearth and mat.noHearth[0] and mat.noHearth[0][1]
      local c02 = mat and mat.noHearth and mat.noHearth[0] and mat.noHearth[0][2]
      local c12 = mat and mat.noHearth and mat.noHearth[1] and mat.noHearth[1][2]
      return {
        ok = mat ~= nil,
        validFinite = type(c01) == "number" and c01 >= 0 and c01 < math.huge,
        origToDnUnreach = (c02 == nil or c02 == math.huge),
        xrToDnUnreach = (c12 == nil or c12 == math.huge),
      }
    end)()`);
    assert.equal(out.ok, true);
    assert.equal(out.validFinite, true, 'valid Horde stop entry in matrix is finite');
    assert.equal(out.origToDnUnreach, true, 'origin -> Alliance Darnassus portal is unreachable');
    assert.equal(out.xrToDnUnreach, true, 'Crossroads -> Alliance Darnassus portal is unreachable');
    s.assertNoLuaErrors();
  });
});

describe('Tier 1 — F4: Held-Karp DP Optimal Order Solver', () => {
  let s;
  before(() => {
    s = createSession({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' });
  });
  beforeEach(() => {
    s.reset({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' });
  });

  test('T1-F4-01: SolveOrder finds optimal order on FIX-A4 (fixedEnd=false)', () => {
    s.assertExists('Transit.MultiRoute.SolveOrder', 'M1 MultiRoute.SolveOrder required');
    const out = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(A.IF)})
      local mat = Transit.MultiRoute.BuildMatrix(TransitGraph, ctx, ${luaVal(S.A4.stops)})
      local sol = Transit.MultiRoute.SolveOrder(mat, ${luaVal(S.A4.stops)}, { fixedEnd = false })
      local keys = {}
      for i, st in ipairs(sol.orderedStops) do keys[i] = st.key end
      return { keys = keys, est = sol.estSeconds }
    end)()`);
    assert.deepEqual(out.keys, S.A4.optimalOrderKeys);
    approx(out.est, S.A4.optimalSeconds, 3.0);
    s.assertNoLuaErrors();
  });

  test('T1-F4-02: SolveOrder pins last stop when fixedEnd=true (FIX-A3-PIN)', () => {
    s.assertExists('Transit.MultiRoute.SolveOrder', 'M1 MultiRoute.SolveOrder required');
    const out = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(A.IF)})
      local mat = Transit.MultiRoute.BuildMatrix(TransitGraph, ctx, ${luaVal(S.A3_PIN.stops)})
      local sol = Transit.MultiRoute.SolveOrder(mat, ${luaVal(S.A3_PIN.stops)}, { fixedEnd = true })
      local keys = {}
      for i, st in ipairs(sol.orderedStops) do keys[i] = st.key end
      return { keys = keys, est = sol.estSeconds }
    end)()`);
    assert.equal(out.keys[2], 'fp6', 'Ironforge (fp6) pinned last');
    assert.ok(
      JSON.stringify(out.keys) === JSON.stringify(['fp32', 'fp7', 'fp6']) ||
      JSON.stringify(out.keys) === JSON.stringify(['fp7', 'fp32', 'fp6']),
      `expected tied optimal pinned order ending at fp6, got ${JSON.stringify(out.keys)}`
    );
    approx(out.est, S.A3_PIN.pinnedSeconds, 3.0);
    s.assertNoLuaErrors();
  });

  test('T1-F4-03: SolveOrder accounts for Hearthstone state bit in DP (FIX-HEARTH-FLIP)', () => {
    s.assertExists('Transit.MultiRoute.SolveOrder', 'M1 MultiRoute.SolveOrder required');
    s.reset({
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      bindLocation: 'Undercity',
      hearthCooldown: { remaining: 0 },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    const readyOut = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(H.UC)})
      local mat = Transit.MultiRoute.BuildMatrix(TransitGraph, ctx, ${luaVal(S.HEARTH_FLIP.stops)})
      local sol = Transit.MultiRoute.SolveOrder(mat, ${luaVal(S.HEARTH_FLIP.stops)}, { fixedEnd = false })
      local keys = {}
      for i, st in ipairs(sol.orderedStops) do keys[i] = st.key end
      return { keys = keys, est = sol.estSeconds }
    end)()`);
    assert.deepEqual(readyOut.keys, S.HEARTH_FLIP.readyOrderKeys);
    approx(readyOut.est, S.HEARTH_FLIP.readySeconds, 3.0);

    s.setCooldowns({ hearth: { remaining: 3600 } });
    const cdOut = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(H.UC)})
      local mat = Transit.MultiRoute.BuildMatrix(TransitGraph, ctx, ${luaVal(S.HEARTH_FLIP.stops)})
      local sol = Transit.MultiRoute.SolveOrder(mat, ${luaVal(S.HEARTH_FLIP.stops)}, { fixedEnd = false })
      local keys = {}
      for i, st in ipairs(sol.orderedStops) do keys[i] = st.key end
      return { keys = keys, est = sol.estSeconds }
    end)()`);
    assert.deepEqual(cdOut.keys, S.HEARTH_FLIP.cdOrderKeys);
    approx(cdOut.est, S.HEARTH_FLIP.cdSeconds, 3.0);
    s.assertNoLuaErrors();
  });

  test('T1-F4-04: SolveAndChain runs one exact Chain on winning order (FIX-H4)', () => {
    s.assertExists('Transit.MultiRoute.SolveAndChain', 'M1 MultiRoute.SolveAndChain required');
    s.reset({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    const out = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(H.XR)})
      local plan = Transit.MultiRoute.SolveAndChain(TransitGraph, ctx, ${luaVal(S.H4.stops)}, { mode = "fastest", fixedEnd = false })
      local keys = {}
      for i, st in ipairs(plan.stops) do keys[i] = st.key end
      return { complete = plan.complete, keys = keys, totalSeconds = plan.totalSeconds, nLegs = #plan.legs }
    end)()`);
    assert.equal(out.complete, true);
    assert.equal(out.nLegs, 4);
    assert.deepEqual(out.keys, S.H4.optimalOrderKeys);
    approx(out.totalSeconds, S.H4.optimalSeconds, 3.0);
    s.assertNoLuaErrors();
  });

  test('T1-F4-05: SolveAndChain computes savedSeconds when compareWithCurrent=true', () => {
    s.assertExists('Transit.MultiRoute.SolveAndChain', 'M1 MultiRoute.SolveAndChain required');
    const out = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(A.IF)})
      local plan = Transit.MultiRoute.SolveAndChain(TransitGraph, ctx, ${luaVal(S.A4.stops)}, { mode = "ordered", fixedEnd = false, compareWithCurrent = true })
      return {
        savedSeconds = plan.savedSeconds or (plan.suggest and plan.suggest.savedSeconds),
        currentSeconds = plan.currentSeconds or plan.totalSeconds,
        bestSeconds = plan.bestSeconds or (plan.suggest and plan.suggest.totalSeconds) or plan.totalSeconds,
      }
    end)()`);
    approx(out.savedSeconds, S.A4.savedSeconds, 4.0, 'savedSeconds on FIX-A4');
    assert.ok(out.savedSeconds > 1000, 'substantial time savings detected');
    s.assertNoLuaErrors();
  });

  test('T1-F4-06: SolveOrder with fixedEnd=true on FIX-H4 pins Crossroads last', () => {
    s.assertExists('Transit.MultiRoute.SolveOrder', 'M1 MultiRoute.SolveOrder required');
    s.reset({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    const out = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(H.XR)})
      local mat = Transit.MultiRoute.BuildMatrix(TransitGraph, ctx, ${luaVal(S.H4.stops)})
      local sol = Transit.MultiRoute.SolveOrder(mat, ${luaVal(S.H4.stops)}, { fixedEnd = true })
      local keys = {}
      for i, st in ipairs(sol.orderedStops) do keys[i] = st.key end
      return { keys = keys, est = sol.estSeconds }
    end)()`);
    assert.deepEqual(out.keys, S.H4.pinnedOrderKeys);
    approx(out.est, S.H4.pinnedSeconds, 3.0);
    s.assertNoLuaErrors();
  });
});

describe('Tier 1 — F5: Nav Multi-Stop State & Active-Leg Replan', () => {
  let s;
  before(() => {
    s = createSession({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
  });
  beforeEach(() => {
    s.reset({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
  });

  function startMultiHorde(stops, opts = { mode: 'ordered', fixedEnd: false }) {
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.exec(`
      __mplan = nil
      Transit.MultiRoute.PlanAsync(${luaVal(stops)}, ${luaVal(opts)}, function(p) __mplan = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__mplan)');
    s.drainJobs();
  }

  test('T1-F5-01: Nav.Follow / Nav.FollowMulti initializes multi-stop Trip() fields', () => {
    startMultiHorde([H.XR, H.GZ, H.BB], { mode: 'ordered', fixedEnd: true });
    const trip = s.json(`(function()
      local t = Transit.Nav.Trip()
      return t and {
        nStops = t.stops and #t.stops,
        stopIdx = t.stopIdx,
        mode = t.mode,
        fixedEnd = t.fixedEnd,
        pausedAtStop = t.pausedAtStop,
        nLegs = t.multi and t.multi.legs and #t.multi.legs,
        destKey = t.dest and t.dest.key,
        stop1Key = t.stops and t.stops[1] and t.stops[1].key,
      }
    end)()`);
    assert.equal(trip.nStops, 3);
    assert.equal(trip.stopIdx, 1);
    assert.equal(trip.mode, 'ordered');
    assert.equal(trip.fixedEnd, true);
    assert.equal(trip.pausedAtStop, false);
    assert.equal(trip.nLegs, 3);
    assert.equal(trip.destKey, trip.stop1Key);
    s.assertNoLuaErrors();
  });

  test('T1-F5-02: replan() only replans active leg Player -> stops[stopIdx]', () => {
    startMultiHorde([H.XR, H.GZ, H.BB], { mode: 'ordered', fixedEnd: false });
    const before = s.json(`(function()
      local t = Transit.Nav.Trip()
      return {
        leg1 = t.multi.legs[1].seconds,
        leg2 = t.multi.legs[2].seconds,
        leg3 = t.multi.legs[3].seconds,
      }
    end)()`);
    // Move player closer to Crossroads (still > 15 yd away, off-path from original OG start) and advance REPLAN_EVERY
    s.setPos(1, -200, -2596.1);
    s.advance(31);
    s.drainJobs();
    const after = s.json(`(function()
      local t = Transit.Nav.Trip()
      return {
        leg1 = t.multi.legs[1].seconds,
        leg2 = t.multi.legs[2].seconds,
        leg3 = t.multi.legs[3].seconds,
        resSec = t.res.best.seconds,
      }
    end)()`);
    assert.notEqual(after.leg1, before.leg1, 'active leg 1 updated from new player position');
    approx(after.resSec, after.leg1, 1e-3, 'trip.res.best matches updated active leg');
    assert.equal(after.leg2, before.leg2, 'leg 2 preserved intact');
    assert.equal(after.leg3, before.leg3, 'leg 3 preserved intact');
    s.assertNoLuaErrors();
  });

  test('T1-F5-03: polysByStop stores polylines for all legs and emits "polys" event', () => {
    s.exec('__polysFired = 0; Transit.Nav.On(function(ev) if ev == "polys" then __polysFired = __polysFired + 1 end end)');
    startMultiHorde([H.XR, H.GZ, H.BB], { mode: 'ordered', fixedEnd: false });
    const out = s.json(`(function()
      local t = Transit.Nav.Trip()
      return {
        hasByStop = type(t.polysByStop) == "table",
        p1 = t.polysByStop and t.polysByStop[1] ~= nil,
        p2 = t.polysByStop and t.polysByStop[2] ~= nil,
        p3 = t.polysByStop and t.polysByStop[3] ~= nil,
        fired = __polysFired,
      }
    end)()`);
    assert.equal(out.hasByStop, true);
    assert.ok(out.p1 && out.p2 && out.p3, 'polysByStop populated for all 3 stops');
    assert.ok(out.fired >= 1, '"polys" event emitted');
    s.assertNoLuaErrors();
  });

  test('T1-F5-04: Nav.UpdateMultiStops updates stops/mode/fixedEnd on live trip', () => {
    s.assertExists('Transit.Nav.UpdateMultiStops', 'M2 Nav.UpdateMultiStops required');
    startMultiHorde([H.XR, H.GZ, H.BB], { mode: 'ordered', fixedEnd: false });
    s.exec(`
      __upd = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.GZ, H.BB, H.XR])}, { mode = "fastest", fixedEnd = true }, function(p) __upd = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.UpdateMultiStops(__upd.stops, "fastest", true, __upd)');
    const trip = s.json(`(function()
      local t = Transit.Nav.Trip()
      local keys = {}
      for i, st in ipairs(t.stops) do keys[i] = st.key end
      return { keys = keys, mode = t.mode, fixedEnd = t.fixedEnd, destKey = t.dest.key }
    end)()`);
    assert.equal(trip.mode, 'fastest');
    assert.equal(trip.fixedEnd, true);
    assert.equal(trip.destKey, trip.keys[0]);
    s.assertNoLuaErrors();
  });

  test('T1-F5-05: Nav.Stop() clears multi-stop trip, stops spirit, and hides Pill', () => {
    startMultiHorde([H.XR, H.GZ, H.BB]);
    s.exec('__stopEv = false; Transit.Nav.On(function(ev) if ev == "stop" then __stopEv = true end end)');
    s.exec('Transit.Nav.Stop()');
    s.advance(0.3);
    const res = s.json(`{
      tripIsNil = (Transit.Nav.Trip() == nil),
      spirit = Transit.Spirit.IsActive(),
      stopEv = __stopEv,
      pillShown = Transit.Pill.IsShown(),
    }`);
    assert.equal(res.tripIsNil, true);
    assert.equal(s.json('Transit.Nav.Trip()'), null);
    assert.equal(res.spirit, false);
    assert.equal(res.stopEv, true);
    assert.equal(res.pillShown, false);
    s.assertNoLuaErrors();
  });

  test('T1-F5-06: Nav.Follow with opts.multi initializes multi-stop trip equivalently', () => {
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav multi-stop required');
    s.exec(`
      __mplan6 = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ])}, { mode = "ordered", fixedEnd = false }, function(p) __mplan6 = p end)
    `);
    s.drainJobs();
    s.exec(`
      local leg1 = __mplan6.legs[1]
      Transit.Nav.Follow(__mplan6.stops[1], { best = leg1.it, alternatives = {} }, 1, leg1.ctx, {
        multi = __mplan6, stops = __mplan6.stops, mode = "ordered", fixedEnd = false
      })
    `);
    s.drainJobs();
    const t = s.json('Transit.Nav.Trip() and { n = #Transit.Nav.Trip().stops, idx = Transit.Nav.Trip().stopIdx }');
    assert.equal(t.n, 2);
    assert.equal(t.idx, 1);
    s.assertNoLuaErrors();
  });
});

describe('Tier 1 — F6: Intermediate Arrival Pause & Next -> Pill', () => {
  let s;
  before(() => {
    s = createSession({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
  });
  beforeEach(() => {
    s.reset({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
  });

  function start3Stop() {
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.exec(`
      __events = {}
      if not __t1f6Hooked then
        __t1f6Hooked = true
        Transit.Nav.On(function(ev) __events[#__events + 1] = ev end)
      end
      __mp = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ, H.BB])}, { mode = "ordered", fixedEnd = false }, function(p) __mp = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__mp)');
    s.advance(0.3);
  }

  test('T1-F6-01: En-route Pill shows 1/N indicator', () => {
    start3Stop();
    const pill = s.json('Transit.Pill.State()');
    assert.equal(pill.shown, true);
    assert.equal(pill.stopIdx, 1);
    assert.equal(pill.stopCount, 3);
    assert.equal(pill.pausedAtStop, false);
    assert.match(JSON.stringify(pill), /1\/3/, 'Pill displays 1/3 progress indicator');
    s.assertNoLuaErrors();
  });

  test('T1-F6-02: Arriving at intermediate stop (stopIdx < N) pauses spirit and emits "pause"', () => {
    start3Stop();
    s.exec('__events = {}');
    s.arriveAtStop(H.XR);
    const out = s.json(`{
      paused = Transit.Nav.Trip() and Transit.Nav.Trip().pausedAtStop,
      spirit = Transit.Spirit.IsActive(),
      events = __events,
      pill = Transit.Pill.State(),
    }`);
    assert.equal(out.paused, true);
    assert.equal(out.spirit, false);
    assert.ok(out.events.includes('pause'), 'emits "pause" event');
    assert.ok(!out.events.includes('arrived'), 'does NOT emit "arrived" at intermediate stop');
    assert.equal(out.pill.pausedAtStop, true);
    s.assertNoLuaErrors();
  });

  test('T1-F6-03: Paused Pill displays Next -> button and next-leg preview + ETA', () => {
    s.assertExists('Transit.Pill.NextButton', 'M2 Pill.NextButton accessor required');
    start3Stop();
    s.arriveAtStop(H.XR);
    const out = s.json(`{
      nextShown = Transit.Pill.NextButton() and Transit.Pill.NextButton():IsShown(),
      pill = Transit.Pill.State(),
    }`);
    assert.equal(out.nextShown, true);
    assert.ok(out.pill.nextText && /Gadgetzan/i.test(out.pill.nextText + ' ' + (out.pill.line1 || '') + ' ' + (out.pill.line2 || '')),
      'Paused Pill previews next stop Gadgetzan');
    s.assertNoLuaErrors();
  });

  test('T1-F6-04: Clicking Pill.NextButton() advances stopIdx and resumes navigation', () => {
    s.assertExists('Transit.Pill.NextButton', 'M2 Pill.NextButton accessor required');
    start3Stop();
    s.arriveAtStop(H.XR);
    s.exec('__events = {}');
    s.exec('__script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")');
    s.drainJobs();
    s.advance(0.3);
    const out = s.json(`{
      paused = Transit.Nav.Trip() and Transit.Nav.Trip().pausedAtStop,
      stopIdx = Transit.Nav.Trip() and Transit.Nav.Trip().stopIdx,
      events = __events,
      pill = Transit.Pill.State(),
      nextShown = Transit.Pill.NextButton():IsShown(),
    }`);
    assert.equal(out.paused, false);
    assert.equal(out.stopIdx, 2);
    assert.ok(out.events.includes('step'), 'emits "step" event');
    assert.equal(out.nextShown, false);
    assert.equal(out.pill.stopIdx, 2);
    assert.match(JSON.stringify(out.pill), /2\/3/, 'Pill displays 2/3');
    s.assertNoLuaErrors();
  });

  test('T1-F6-05: Arriving at final stop (stopIdx == N) completes trip and fades Pill', () => {
    s.assertExists('Transit.Pill.NextButton', 'M2 Pill.NextButton accessor required');
    start3Stop();
    s.arriveAtStop(H.XR);
    s.exec('__script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")');
    s.drainJobs();
    s.arriveAtStop(H.GZ);
    s.exec('__script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")');
    s.drainJobs();
    s.exec('__events = {}');
    s.arriveAtStop(H.BB);
    const out = s.json(`{
      events = __events,
      tripIsNil = (Transit.Nav.Trip() == nil),
      pill = Transit.Pill.State(),
    }`);
    assert.ok(out.events.includes('arrived'), 'emits "arrived" at final stop');
    assert.equal(out.tripIsNil, true);
    assert.equal(s.json('Transit.Nav.Trip()'), null);
    assert.equal(out.pill.line1, 'You have arrived');
    s.advance(4.5);
    assert.equal(s.json('Transit.Pill.IsShown()'), false, 'Pill fades after 4s');
    s.assertNoLuaErrors();
  });
});

describe('Tier 1 — F7: Quiet Auto-Refresh While Paused', () => {
  let s;
  before(() => {
    s = createSession({ faction: 'Alliance', pos: { map: 0, x: A.IF.x, y: A.IF.y }, knownTaxi: 'all', epochs: 'clear' });
  });
  beforeEach(() => {
    s.reset({ faction: 'Alliance', pos: { map: 0, x: A.IF.x, y: A.IF.y }, knownTaxi: 'all', epochs: 'clear' });
  });

  test('T1-F7-01: Trigger (a) State.Now() >= nextDep - 5 refreshes missed boat leg quietly', () => {
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    // Calibrate MH_TH Dock 1 (depart=114.307) to depart in 10s from now
    const t0 = s.now();
    s.setEpochs({ MH_TH: { e: t0 - 104.307, acc: 5.5 } });
    s.exec(`
      __f7p = nil
      Transit.MultiRoute.PlanAsync(${luaVal([A.MH_DOCK, A.TH])}, { mode = "ordered", fixedEnd = false }, function(p) __f7p = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__f7p)');
    s.arriveAtStop(A.MH_DOCK);
    // Re-calibrate relative to pause moment so nextDep = T_pause + 10s (acc=5.5 misses at +5.2s)
    const tPause = s.now();
    s.setEpochs({ MH_TH: { e: tPause - 104.307, acc: 5.5 } });
    s.exec(`
      local t = Transit.Nav.Trip()
      if t and t.multi and t.multi.legs[2] then
        for _, l in ipairs(t.multi.legs[2].it.legs) do
          if l.mode == "boat" then l.depart = ${tPause}; l.wait = 10; l.estimatedWait = nil end
        end
      end
    `);
    // Trigger initial refresh or inspect lastRefresh before crossing nextDep - 5
    const before = s.json(`(function()
      local t = Transit.Nav.Trip()
      return { lastRefresh = t.lastRefresh, paused = t.pausedAtStop }
    end)()`);
    assert.equal(before.paused, true);

    s.advance(5.2);
    s.drainJobs();
    const after = s.json(`(function()
      local t = Transit.Nav.Trip()
      return {
        lastRefresh = t.lastRefresh,
        paused = t.pausedAtStop,
        stopIdx = t.stopIdx,
        spirit = Transit.Spirit.IsActive(),
        leg2Arrive = t.multi.legs[2].arrive,
      }
    end)()`);
    assert.ok(after.lastRefresh > (before.lastRefresh || 0), 'lastRefresh updated on nextDep - 5');
    assert.equal(after.paused, true, 'remains paused');
    assert.equal(after.stopIdx, 1);
    assert.equal(after.spirit, false);
    assert.ok(after.leg2Arrive > tPause + 300, 'next-leg arrival shifted to next boat cycle (+329.3s)');
    s.assertNoLuaErrors();
  });

  test('T1-F7-02: Trigger (b) 30s elapsed since lastRefresh triggers quiet refresh', () => {
    s.reset({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.exec(`
      __f7b = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ])}, { mode = "ordered", fixedEnd = false }, function(p) __f7b = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__f7b)');
    s.arriveAtStop(H.XR);
    const t0 = s.json('Transit.Nav.Trip().lastRefresh');
    s.advance(30.2);
    s.drainJobs();
    const t1 = s.json('Transit.Nav.Trip().lastRefresh');
    assert.ok(t1 >= t0 + 29.5, `expected lastRefresh >= ${t0 + 29.5}, got ${t1}`);
    s.assertNoLuaErrors();
  });

  test('T1-F7-03: Trigger (c) player moved > 60 yd while paused triggers quiet refresh', () => {
    s.reset({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.exec(`
      __f7c = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ])}, { mode = "ordered", fixedEnd = false }, function(p) __f7c = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__f7c)');
    s.arriveAtStop(H.XR);
    const before = s.json('Transit.Nav.Trip().lastRefresh');
    s.setPos(1, H.XR.x + 75, H.XR.y);
    s.advance(0.4);
    s.drainJobs();
    const after = s.json(`{
      lastRefresh = Transit.Nav.Trip().lastRefresh,
      pausePos = Transit.Nav.Trip().pausePos,
      paused = Transit.Nav.Trip().pausedAtStop,
    }`);
    assert.ok(after.lastRefresh > before, 'moved > 60 yd triggered quiet refresh');
    approx(after.pausePos.x, H.XR.x + 75, 0.5, 'pausePos updated');
    assert.equal(after.paused, true);
    s.assertNoLuaErrors();
  });

  test('T1-F7-04: Mode 2 ("fastest") pause refresh re-evaluates remaining unvisited stops', () => {
    s.reset({
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      bindLocation: 'Undercity',
      hearthCooldown: { remaining: 0 },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    // Start in fastest with [XR, UC, BB, GZ]
    s.exec(`
      __f7m2 = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.UC, H.BB, H.GZ])}, { mode = "fastest", fixedEnd = false }, function(p) __f7m2 = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__f7m2)');
    // Arrive at stop 1
    const stop1 = s.json('Transit.Nav.Trip().stops[1]');
    s.arriveAtStop(stop1);
    const keysBefore = s.json('(function() local k={} for i,v in ipairs(Transit.Nav.Trip().stops) do k[i]=v.key end return k end)()');
    // Now put Hearthstone on 1h CD and advance 30.2s -> Mode 2 refresh should re-optimize remaining unvisited stops
    s.setCooldowns({ hearth: { remaining: 3600 } });
    s.advance(30.2);
    s.drainJobs();
    const keysAfter = s.json('(function() local k={} for i,v in ipairs(Transit.Nav.Trip().stops) do k[i]=v.key end return k end)()');
    assert.equal(keysAfter[0], keysBefore[0], 'visited stop 1 remains at index 1');
    assert.notDeepEqual(keysAfter.slice(1), keysBefore.slice(1), 'remaining unvisited stops re-ordered on Mode 2 pause refresh');
    s.assertNoLuaErrors();
  });

  test('T1-F7-05: Quiet auto-refresh never emits disruptive "start" or clears pause state', () => {
    s.reset({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.exec(`
      __f7q = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ])}, { mode = "ordered", fixedEnd = false }, function(p) __f7q = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__f7q)');
    s.arriveAtStop(H.XR);
    s.exec('__qEvents = {}; Transit.Nav.On(function(ev) __qEvents[#__qEvents + 1] = ev end)');
    s.advance(30.2);
    s.drainJobs();
    const out = s.json(`{
      events = __qEvents,
      paused = Transit.Nav.Trip().pausedAtStop,
      stopIdx = Transit.Nav.Trip().stopIdx,
      spirit = Transit.Spirit.IsActive(),
    }`);
    assert.ok(!out.events.includes('start') && !out.events.includes('stop') && !out.events.includes('arrived'),
      'no disruptive start/stop/arrived events during quiet refresh');
    assert.equal(out.paused, true);
    assert.equal(out.stopIdx, 1);
    assert.equal(out.spirit, false);
    s.assertNoLuaErrors();
  });
});

describe('Tier 1 — F8: RouteSheet Multi-Stop UI (W=360 Floating & W=280 Phone)', () => {
  test('T1-F8-01: Floating RouteSheet (W=360) renders multi-stop controls & stitched timeline', () => {
    const s = createSession({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(S.A4.stops[0])})`);
    s.waitForSheet();
    for (let i = 1; i < S.A4.stops.length; i++) {
      s.exec(`Transit.RouteSheet.AddStop(${luaVal(S.A4.stops[i])})`);
      s.waitForSheet();
    }
    const st = s.json('Transit.RouteSheet.State()');
    assert.equal(st.multi, true);
    assert.equal(st.stopCount, 4);
    assert.equal(st.stops.length >= 4, true);
    approx(st.seconds, S.A4.orderedSeconds, 5.0);
    s.assertExists('Transit.RouteSheet.ModeButton()', 'Mode toggle button');
    s.assertExists('Transit.RouteSheet.PinButton()', 'Pin toggle button');
    s.assertExists('Transit.RouteSheet.AddStopButton()', '+ Add stop button');
    s.assertExists('Transit.RouteSheet.SuggestButton()', 'Suggest order button');
    s.assertNoLuaErrors();
  });

  test('T1-F8-02: Hosted Phone RouteSheet (W=280) renders multi-stop UI cleanly', () => {
    const s = createSession({ mode: 'hosted', faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.exec('__script(iZeroth.AppButton("transit"), "OnClick")');
    s.advance(0.3);
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.GZ)})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.UC)})`);
    const st = s.waitForSheet();
    const hosted = s.json('Transit.RouteSheet.Hosted()');
    const contentH = s.json('Transit.RouteSheet.ContentHeight()');
    assert.equal(hosted, true);
    assert.equal(st.multi, true);
    assert.equal(st.stopCount, 3);
    assert.ok(contentH > 0, 'ContentHeight() positive for Z.Scroller');
    s.assertNoLuaErrors();
  });

  test('T1-F8-03: Up / Down reorder buttons swap stops in Mode 1 ("ordered")', () => {
    const s = createSession({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.assertExists('Transit.RouteSheet.MoveDownButton', 'M3 MoveDownButton required');
    s.assertExists('Transit.RouteSheet.MoveUpButton', 'M3 MoveUpButton required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.UC)})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.GZ)})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.GG)})`);
    s.waitForSheet();
    s.exec('__script(Transit.RouteSheet.MoveDownButton(1), "OnClick")');
    let st = s.waitForSheet();
    assert.deepEqual(st.stopKeys || st.stops.map(x => x.key), ['fp40', 'fp11', 'fp20']);
    s.exec('__script(Transit.RouteSheet.MoveUpButton(3), "OnClick")');
    st = s.waitForSheet();
    assert.deepEqual(st.stopKeys || st.stops.map(x => x.key), ['fp40', 'fp20', 'fp11']);
    s.assertNoLuaErrors();
  });

  test('T1-F8-04: Remove stop button deletes stop i and recalculates timeline', () => {
    const s = createSession({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.assertExists('Transit.RouteSheet.RemoveStopButton', 'M3 RemoveStopButton required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.UC)})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.GZ)})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.GG)})`);
    const before = s.waitForSheet();
    s.exec('__script(Transit.RouteSheet.RemoveStopButton(2), "OnClick")');
    const after = s.waitForSheet();
    assert.equal(after.stopCount, 2);
    assert.notEqual(after.seconds, before.seconds);
    s.assertNoLuaErrors();
  });

  test('T1-F8-05: Floating RouteSheet caps height / scrolls for long 6-stop timeline (FIX-A6)', () => {
    const s = createSession({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(S.A6.stops[0])})`);
    s.waitForSheet();
    for (let i = 1; i < S.A6.stops.length; i++) {
      s.exec(`Transit.RouteSheet.AddStop(${luaVal(S.A6.stops[i])})`);
      s.waitForSheet();
    }
    const info = s.json(`{
      h = TransitRouteSheet and TransitRouteSheet:GetHeight(),
      uiH = UIParent:GetHeight(),
      st = Transit.RouteSheet.State(),
    }`);
    assert.equal(info.st.stopCount, 6);
    assert.ok(info.h <= info.uiH * 0.85, `floating sheet height ${info.h} capped within screen (${info.uiH})`);
    s.assertNoLuaErrors();
  });

  test('T1-F8-06: Toggle Pin last (fixedEnd) updates toggle & replans (FIX-A3-PIN)', () => {
    const s = createSession({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.assertExists('Transit.RouteSheet.ModeButton', 'M3 ModeButton required');
    s.assertExists('Transit.RouteSheet.PinButton', 'M3 PinButton required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(S.A3_PIN.stops[0])})`);
    s.waitForSheet();
    for (let i = 1; i < S.A3_PIN.stops.length; i++) {
      s.exec(`Transit.RouteSheet.AddStop(${luaVal(S.A3_PIN.stops[i])})`);
      s.waitForSheet();
    }
    // Switch to fastest so fixedEnd flips total time
    s.exec('__script(Transit.RouteSheet.ModeButton(), "OnClick")');
    const freeSt = s.waitForSheet();
    approx(freeSt.seconds, S.A3_PIN.freeSeconds, 4.0);

    s.exec('__script(Transit.RouteSheet.PinButton(), "OnClick")');
    const pinSt = s.waitForSheet();
    assert.equal(pinSt.fixedEnd, true);
    approx(pinSt.seconds, S.A3_PIN.pinnedSeconds, 4.0);
    s.assertNoLuaErrors();
  });
});

describe('Tier 1 — F9: Mode 1 Suggest Order & Mode 2 Auto-Order', () => {
  let s;
  before(() => {
    s = createSession({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' });
  });
  beforeEach(() => {
    s.reset({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' });
  });

  function loadA4() {
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(S.A4.stops[0])})`);
    s.waitForSheet();
    for (let i = 1; i < S.A4.stops.length; i++) {
      s.exec(`Transit.RouteSheet.AddStop(${luaVal(S.A4.stops[i])})`);
      s.waitForSheet();
    }
  }

  test('T1-F9-01: Mode 1 Suggest order computes & displays savedSeconds > 0', () => {
    s.assertExists('Transit.RouteSheet.SuggestButton', 'M3 SuggestButton required');
    loadA4();
    s.exec('__script(Transit.RouteSheet.SuggestButton(), "OnClick")');
    const st = s.waitForSheet();
    assert.ok(st.suggest && st.suggest.savedSeconds > 1000, 'Suggest order shows substantial savings');
    approx(st.suggest.savedSeconds, S.A4.savedSeconds, 5.0);
    s.assertExists('Transit.RouteSheet.ApplySuggestButton()', 'Apply button available');
    s.assertExists('Transit.RouteSheet.RevertSuggestButton()', 'Revert button available');
    s.assertNoLuaErrors();
  });

  test('T1-F9-02: Mode 1 Apply sets optimal order; Revert restores user order', () => {
    s.assertExists('Transit.RouteSheet.SuggestButton', 'M3 SuggestButton required');
    loadA4();
    s.exec('__script(Transit.RouteSheet.SuggestButton(), "OnClick")');
    s.waitForSheet();
    s.exec('__script(Transit.RouteSheet.ApplySuggestButton(), "OnClick")');
    const applied = s.waitForSheet();
    approx(applied.seconds, S.A4.optimalSeconds, 5.0);
    s.exec('__script(Transit.RouteSheet.RevertSuggestButton(), "OnClick")');
    const reverted = s.waitForSheet();
    approx(reverted.seconds, S.A4.orderedSeconds, 5.0);
    s.assertNoLuaErrors();
  });

  test('T1-F9-03: Mode 1 Suggest order when already optimal shows no savings', () => {
    s.assertExists('Transit.RouteSheet.SuggestButton', 'M3 SuggestButton required');
    const optStops = [A.IF, A.MH, A.TH, A.GZ];
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(optStops[0])})`);
    s.waitForSheet();
    for (let i = 1; i < optStops.length; i++) {
      s.exec(`Transit.RouteSheet.AddStop(${luaVal(optStops[i])})`);
      s.waitForSheet();
    }
    s.exec('__script(Transit.RouteSheet.SuggestButton(), "OnClick")');
    const st = s.waitForSheet();
    assert.ok(!st.suggest || (st.suggest.savedSeconds || 0) <= 1, 'no savings when already optimal');
    approx(st.seconds, S.A4.optimalSeconds, 5.0);
    s.assertNoLuaErrors();
  });

  test('T1-F9-04: Mode 2 ("fastest") auto-optimizes whenever a stop is added', () => {
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.assertExists('Transit.RouteSheet.ModeButton', 'M3 ModeButton required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(S.A4.stops[0])})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(S.A4.stops[1])})`);
    s.waitForSheet();
    s.exec('__script(Transit.RouteSheet.ModeButton(), "OnClick")'); // switch to fastest
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(S.A4.stops[2])})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(S.A4.stops[3])})`);
    const st = s.waitForSheet();
    assert.equal(st.mode, 'fastest');
    approx(st.seconds, S.A4.optimalSeconds, 5.0);
    s.assertNoLuaErrors();
  });

  test('T1-F9-05: Mode 2 ("fastest") auto-reoptimizes on Hearth setting change (FIX-HEARTH-FLIP)', () => {
    s.reset({
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      bindLocation: 'Undercity',
      hearthCooldown: { remaining: 0 },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.assertExists('Transit.RouteSheet.ModeButton', 'M3 ModeButton required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(S.HEARTH_FLIP.stops[0])})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(S.HEARTH_FLIP.stops[1])})`);
    s.waitForSheet();
    s.exec('__script(Transit.RouteSheet.ModeButton(), "OnClick")');
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(S.HEARTH_FLIP.stops[2])})`);
    const readySt = s.waitForSheet();
    approx(readySt.seconds, S.HEARTH_FLIP.readySeconds, 5.0);

    s.exec('Transit.Nav.Settings().useHearth = false; Transit.Nav.SettingsChanged(); Transit.RouteSheet.Replan()');
    const cdSt = s.waitForSheet();
    approx(cdSt.seconds, S.HEARTH_FLIP.cdSeconds, 5.0);
    s.assertNoLuaErrors();
  });
});

describe('Tier 1 — F10: Palette Pick-Stop Mode & PhoneApps Integration', () => {
  test('T1-F10-01: "+ Add stop" opens Palette in pick-stop mode and appends without PlanTo', () => {
    const s = createSession({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.RouteSheet.AddStopButton', 'M3 RouteSheet.AddStopButton required');
    s.assertExists('Transit.Palette.OpenPick', 'M3 Palette.OpenPick required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    s.waitForSheet();
    s.exec('__script(Transit.RouteSheet.AddStopButton(), "OnClick")');
    s.advance(0.2);
    const pal = s.json('Transit.Palette.State()');
    assert.equal(pal.shown, true);
    const eb = 'Transit.Palette.Edit()';
    s.exec(`local eb = ${eb}; eb:SetText("gadg"); __script(eb, "OnTextChanged", true); __script(eb, "OnEnterPressed")`);
    const st = s.waitForSheet();
    assert.equal(st.multi, true);
    assert.equal(st.stopCount, 2);
    s.assertNoLuaErrors();
  });

  test('T1-F10-02: Floating Palette pick-stop Esc invokes onCancel and restores RouteSheet', () => {
    const s = createSession({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.RouteSheet.AddStopButton', 'M3 RouteSheet.AddStopButton required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    s.waitForSheet();
    s.exec('__script(Transit.RouteSheet.AddStopButton(), "OnClick")');
    s.advance(0.2);
    s.exec('__script(Transit.Palette.Edit(), "OnEscapePressed")');
    s.advance(0.3);
    const out = s.json('{ pal = Transit.Palette.IsShown(), sheet = Transit.RouteSheet.State() }');
    assert.equal(out.pal, false);
    assert.equal(out.sheet.shown, true);
    assert.equal(out.sheet.subtitle, 'to Crossroads');
    s.assertNoLuaErrors();
  });

  test('T1-F10-03: Phone PhoneApps CanBack/OnBack in pick-stop mode returns to hosted RouteSheet', () => {
    const s = createSession({ mode: 'hosted', faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.RouteSheet.AddStopButton', 'M3 RouteSheet.AddStopButton required');
    s.exec('__script(iZeroth.AppButton("transit"), "OnClick")');
    s.advance(0.3);
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    s.waitForSheet();
    s.exec('__script(Transit.RouteSheet.AddStopButton(), "OnClick")');
    s.advance(0.3);
    const canBack = s.json('iZeroth.GetApp("transit").CanBack()');
    assert.equal(canBack, true, 'CanBack() == true during pick-stop');
    s.exec('iZeroth.Escape()');
    s.advance(0.3);
    const out = s.json('{ app = iZeroth.App(), pal = Transit.Palette.IsShown(), sheet = Transit.RouteSheet.IsShown() }');
    assert.equal(out.app, 'transit', 'stays inside transit app (not home)');
    assert.equal(out.pal, false);
    assert.equal(out.sheet, true, 'restores hosted RouteSheet');
    s.assertNoLuaErrors();
  });

  test('T1-F10-04: Phone Widget() reflects active multi-stop stopIdx/N and paused Next -> state', () => {
    const s = createSession({ mode: 'hosted', faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.exec(`
      __wmp = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ, H.BB])}, { mode = "ordered", fixedEnd = false }, function(p) __wmp = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__wmp)');
    s.advance(0.2);
    const w1 = s.json('iZeroth.GetApp("transit").Widget()');
    assert.ok(w1 && /1\/3/.test(JSON.stringify(w1)), 'Widget includes 1/3 progress en route');

    s.arriveAtStop(H.XR);
    const w2 = s.json('iZeroth.GetApp("transit").Widget()');
    assert.ok(w2 && /wait|next|pause|1\/3|Gadgetzan/i.test(JSON.stringify(w2)), 'Widget reflects paused/next state');
    s.assertNoLuaErrors();
  });

  test('T1-F10-05: Phone Z.Notify emits multi-stop banners cleanly on start, pause, step, arrived', () => {
    const s = createSession({ mode: 'hosted', faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.assertExists('Transit.Pill.NextButton', 'M2 Pill.NextButton required');
    s.exec(`
      __notifs = {}
      local origNotify = iZeroth.Notify
      iZeroth.Notify = function(id, title, text, glyph, payload)
        __notifs[#__notifs + 1] = { id = id, title = title, text = text }
        return origNotify(id, title, text, glyph, payload)
      end
      __nmp = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ, H.BB])}, { mode = "ordered", fixedEnd = false }, function(p) __nmp = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__nmp)');
    s.advance(0.2);
    s.arriveAtStop(H.XR);
    s.exec('__script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")');
    s.drainJobs();
    s.arriveAtStop(H.GZ);
    s.exec('__script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")');
    s.drainJobs();
    s.arriveAtStop(H.BB);
    const notifs = s.json('__notifs');
    assert.ok(notifs.length >= 3, 'notifications fired across multi-stop lifecycle');
    assert.ok(notifs.some(n => /arrived/i.test(n.title || '')), 'final arrival notification fired');
    s.assertNoLuaErrors();
  });
});

describe('Tier 1 — F11: MapLayer & PhoneMap Multi-Stop Visuals', () => {
  test('T1-F11-01: MapLayer renders all legs and numbered pins 1..N for multi-stop trip', () => {
    const s = createSession({
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
      worldMap: { shown: true, mapID: 1414 },
    });
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.exec(`
      __m11 = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ, H.RA])}, { mode = "ordered", fixedEnd = false }, function(p) __m11 = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__m11)');
    s.drainJobs();
    s.exec('Transit.MapLayer.Redraw()');
    const lines = s.inspectMapLines().filter(l => l.shown);
    const pins = s.inspectPins('maplayer');
    const nums = pins.fontStrings.filter(f => /^[123]$/.test((f.text || '').trim())).map(f => f.text.trim());
    assert.ok(lines.length > 0, 'MapLayer draws multi-stop route lines');
    assert.ok(nums.includes('1') && nums.includes('2') && nums.includes('3'), `expected pins 1,2,3; got ${JSON.stringify(nums)}`);
    s.assertNoLuaErrors();
  });

  test('T1-F11-02: MapLayer highlights active leg and dims completed stops/legs', () => {
    const s = createSession({
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
      worldMap: { shown: true, mapID: 1414 },
    });
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.assertExists('Transit.Nav.NextStop', 'M2 Nav.NextStop required');
    s.exec(`
      __m11b = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ, H.RA])}, { mode = "ordered", fixedEnd = false }, function(p) __m11b = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__m11b)');
    s.drainJobs();
    s.arriveAtStop(H.XR);
    s.exec('Transit.Nav.NextStop()');
    s.drainJobs();
    s.exec('Transit.MapLayer.Redraw()');

    const lines = s.inspectMapLines().filter(l => l.shown);
    const pins = s.inspectPins('maplayer');
    const pin1 = pins.fontStrings.find(f => (f.text || '').trim() === '1');
    const pin2 = pins.fontStrings.find(f => (f.text || '').trim() === '2');
    const pin3 = pins.fontStrings.find(f => (f.text || '').trim() === '3');
    assert.ok(pin1 && pin2 && pin3, 'numbered pins 1, 2, 3 rendered');
    assert.ok(pin1.effectiveAlpha <= 0.45, `completed pin 1 dimmed (${pin1.effectiveAlpha})`);
    assert.ok(pin2.effectiveAlpha >= 0.85, `active pin 2 highlighted (${pin2.effectiveAlpha})`);
    assert.ok(lines.some(l => l.effectiveAlpha <= 0.45), 'completed leg dimmed');
    assert.ok(lines.some(l => l.effectiveAlpha >= 0.85), 'active leg highlighted');
    s.assertNoLuaErrors();
  });

  test('T1-F11-03: PhoneMap renders full multi-stop path, numbered pins, active highlight, completed dimming', () => {
    const s = createSession({
      mode: 'hosted',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.assertExists('Transit.Nav.NextStop', 'M2 Nav.NextStop required');
    s.exec(`
      __pm11 = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ, H.RA])}, { mode = "ordered", fixedEnd = false }, function(p) __pm11 = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__pm11)');
    s.drainJobs();
    s.arriveAtStop(H.XR);
    s.exec('Transit.Nav.NextStop()');
    s.drainJobs();
    s.exec('__script(iZeroth.AppButton("map"), "OnClick")');
    s.advance(0.3);
    s.exec('Transit.PhoneMap.Load("continent")');
    s.advance(0.2);

    const lines = s.inspectPhoneMapLines().filter(l => l.shown);
    const pins = s.inspectPins('phonemap');
    const nums = pins.fontStrings.filter(f => /^[123]$/.test((f.text || '').trim()));
    const pin1 = nums.find(f => f.text.trim() === '1');
    const pin2 = nums.find(f => f.text.trim() === '2');
    assert.ok(lines.length > 0, 'PhoneMap draws multi-stop path');
    assert.ok(pin1 && pin2, 'PhoneMap renders numbered pins');
    assert.ok(pin1.effectiveAlpha <= 0.45, `PhoneMap pin 1 dimmed (${pin1.effectiveAlpha})`);
    assert.ok(pin2.effectiveAlpha >= 0.85, `PhoneMap pin 2 highlighted (${pin2.effectiveAlpha})`);
    s.assertNoLuaErrors();
  });

  test('T1-F11-04: MapLayer Shift+Alt+Click appends stop instead of resetting single-stop', () => {
    const s = createSession({
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
      worldMap: { shown: true, mapID: 1414 },
    });
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    s.waitForSheet();
    s.mapClick({ worldX: H.GZ.x, worldY: H.GZ.y, shift: true, alt: true });
    const st = s.waitForSheet();
    assert.equal(st.multi, true, 'Shift+Alt+Click upgrades to multi-stop');
    assert.equal(st.stopCount, 2, 'appends stop 2');
    s.assertNoLuaErrors();
  });

  test('T1-F11-05: MapLayer plain Alt+Click (without Shift) still calls PlanTo', () => {
    const s = createSession({
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
      worldMap: { shown: true, mapID: 1414 },
    });
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.GZ)})`);
    s.waitForSheet();
    s.mapClick({ worldX: H.RA.x, worldY: H.RA.y, shift: false, alt: true });
    const st = s.waitForSheet();
    assert.ok(!st.multi, 'plain Alt+Click resets to single-stop PlanTo');
    assert.equal(st.subtitle, 'to Map point');
    s.assertNoLuaErrors();
  });
});
