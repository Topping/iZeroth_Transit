'use strict';
// tools/test/e2e/tier2-boundaries.test.js - Tier 2 Boundary & Corner Cases (57 tests across F1-F11)

const { describe, test, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { createSession, FIXTURES, luaVal } = require('./e2e-harness');

const A = FIXTURES.ALLIANCE;
const H = FIXTURES.HORDE;
const S = FIXTURES.SETS;

function approx(actual, expected, tol = 2.0, label = 'value') {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= tol,
    `${label}: expected ~${expected} (±${tol}), got ${actual}`
  );
}

describe('Tier 2 — F1: Single-Stop Boundaries', () => {
  test('T2-F1-01: N = 1 via AddStop when RouteSheet is empty calls PlanTo and stays single-stop', () => {
    const s = createSession({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.XR)})`);
    const st = s.waitForSheet();
    assert.equal(st.shown, true);
    assert.ok(!st.multi, 'single stop remains single-stop mode');
    assert.ok((st.stopCount || 1) === 1);
    assert.equal(st.subtitle, 'to Crossroads');
    s.assertNoLuaErrors();
  });

  test('T2-F1-02: N = 1 -> N = 2 upgrade boundary via AddStop', () => {
    const s = createSession({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    const st1 = s.waitForSheet();
    assert.ok(!st1.multi);
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.GZ)})`);
    const st2 = s.waitForSheet();
    assert.equal(st2.multi, true);
    assert.equal(st2.stopCount, 2);
    s.assertNoLuaErrors();
  });

  test('T2-F1-03: Single-stop /transit <place> slash command untouched', () => {
    const s = createSession({ faction: 'Horde', pos: { map: 1, x: 300, y: -4700 }, knownTaxi: 'all', epochs: 'clear' });
    s.exec('SlashCmdList.TRANSIT("crossroads")');
    s.drainJobs();
    s.advance(0.3);
    const t = s.json('Transit.Nav.Trip() and { dest = Transit.Nav.Trip().dest.name, stops = Transit.Nav.Trip().stops ~= nil }');
    assert.match(t.dest, /Crossroads/);
    assert.equal(t.stops, false);
    s.assertNoLuaErrors();
  });

  test('T2-F1-04: Co-located single stop (< 1 yd) plans 0s and arrives immediately', () => {
    const s = createSession({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.OG)})`);
    const st = s.waitForSheet();
    assert.equal(st.seconds, 0);
    assert.equal(st.legs.length, 0);
    s.exec('__script(Transit.RouteSheet.FollowButton(), "OnClick")');
    s.advance(0.4);
    const pill = s.json('Transit.Pill.State()');
    assert.equal(pill.line1, 'You have arrived');
    s.assertNoLuaErrors();
  });

  test('T2-F1-05: Empty query in Palette shows Recent / Quick chips safely', () => {
    const s = createSession({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all' });
    s.exec(`
      Transit.Catalog.PushRecent(${luaVal(H.XR)})
      Transit.Palette.Open("")
    `);
    s.advance(0.2);
    const pal = s.json('Transit.Palette.State()');
    assert.equal(pal.shown, true);
    assert.ok(pal.items.length >= 1 && pal.items.length <= 6);
    assert.ok(pal.chips.length >= 1);
    s.assertNoLuaErrors();
  });
});

describe('Tier 2 — F2: MultiRoute.Chain Boundaries', () => {
  let s;
  before(() => {
    s = createSession({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' });
  });
  beforeEach(() => {
    s.reset({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' });
  });

  test('T2-F2-01: N = 6 maximum chain length (FIX-A6)', () => {
    s.assertExists('Transit.MultiRoute.Chain', 'M1 MultiRoute.Chain required');
    const out = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(A.IF)})
      local r = Transit.MultiRoute.Chain(TransitGraph, ctx, ${luaVal(S.A6.stops)})
      return { complete = r.complete, nLegs = #r.legs, total = r.totalSeconds }
    end)()`);
    assert.equal(out.complete, true);
    assert.equal(out.nLegs, 6);
    approx(out.total, S.A6.orderedSeconds, 4.0);
    s.assertNoLuaErrors();
  });

  test('T2-F2-02: Co-located intermediate stop (0.36 yd < 1 yd) produces 0s leg and preserves depart', () => {
    s.assertExists('Transit.MultiRoute.Chain', 'M1 MultiRoute.Chain required');
    s.reset({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    const coStop = { key: 'pt:co', name: 'Co-located', map: 1, x: S.EDGE.colocated036.x, y: S.EDGE.colocated036.y };
    const out = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(H.XR)})
      local r = Transit.MultiRoute.Chain(TransitGraph, ctx, ${luaVal([coStop, H.XR])})
      return {
        complete = r.complete,
        l1Sec = r.legs[1].seconds,
        l1SubLegs = #r.legs[1].it.legs,
        l2Depart = r.legs[2].depart,
        now = ctx.now,
        l2Sec = r.legs[2].seconds,
      }
    end)()`);
    assert.equal(out.complete, true);
    assert.equal(out.l1Sec, 0);
    assert.equal(out.l1SubLegs, 0);
    approx(out.l2Depart, out.now, 1e-6);
    approx(out.l2Sec, 118.0, 4.0);
    s.assertNoLuaErrors();
  });

  test('T2-F2-03: 0.99 yd vs 1.01 yd co-location boundary in chained leg', () => {
    s.assertExists('Transit.MultiRoute.Chain', 'M1 MultiRoute.Chain required');
    s.reset({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    const stop099 = { key: 'pt:099', name: 'Near099', map: 1, x: H.OG.x + 0.99, y: H.OG.y };
    const stop101 = { key: 'pt:101', name: 'Near101', map: 1, x: H.OG.x + 1.01, y: H.OG.y };
    const out = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(H.XR)})
      local r0 = Transit.MultiRoute.Chain(TransitGraph, ctx, ${luaVal([stop099])})
      local r1 = Transit.MultiRoute.Chain(TransitGraph, ctx, ${luaVal([stop101])})
      return {
        s0 = r0.legs[1].seconds, n0 = #r0.legs[1].it.legs,
        s1 = r1.legs[1].seconds, n1 = #r1.legs[1].it.legs,
      }
    end)()`);
    assert.equal(out.s0, 0);
    assert.equal(out.n0, 0);
    assert.ok(out.s1 > 0 && out.n1 >= 1, '1.01 yd generates a ground leg');
    s.assertNoLuaErrors();
  });

  test('T2-F2-04: Hearthstone readyAt exact boundary (arrive == readyAt vs arrive == readyAt - 1)', () => {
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
      local ctx = Transit.State.BuildCtx(${luaVal(H.XR)})
      local leg1 = Transit.Router.Plan(TransitGraph, ctx)
      local arrive1 = leg1.best.arrive
      ctx.hearth.readyAt = arrive1
      local rExact = Transit.MultiRoute.Chain(TransitGraph, ctx, ${luaVal([H.XR, H.UC])})
      ctx.hearth.readyAt = arrive1 + 1
      local rWait1 = Transit.MultiRoute.Chain(TransitGraph, ctx, ${luaVal([H.XR, H.UC])})
      local wExact, wWait1 = 0, 0
      for _, l in ipairs(rExact.legs[2].it.legs) do if l.mode == "hearth" then wExact = l.wait or 0 end end
      for _, l in ipairs(rWait1.legs[2].it.legs) do if l.mode == "hearth" then wWait1 = l.wait or 0 end end
      return { wExact = wExact, wWait1 = wWait1 }
    end)()`);
    approx(out.wExact, 0, 1e-3, 'wait == 0 when arrive == readyAt');
    approx(out.wWait1, 1, 1e-3, 'wait == 1 when arrive == readyAt - 1');
    s.assertNoLuaErrors();
  });

  test('T2-F2-05: Tight transport connection across leg boundary (margin < acc)', () => {
    s.assertExists('Transit.MultiRoute.Chain', 'M1 MultiRoute.Chain required');
    s.reset({ faction: 'Horde', pos: { map: 1, x: 1350, y: -4650 }, knownTaxi: 'all', epochs: 'clear' });
    const dockOG = { key: 'dk:OG_UC:1', name: 'OG Dock', map: 1, x: 1319.9, y: -4647.2 };
    // First compute exact arrival at dockOG, then calibrate OG_UC so dep0 = arrive1 + 2 with acc = 5
    const t0 = s.now();
    const out = s.json(`(function()
      local ctx0 = Transit.State.BuildCtx(${luaVal(dockOG)})
      local pre = Transit.Router.Plan(TransitGraph, ctx0)
      local arr1 = pre.best.arrive
      -- OG_UC Dock 1 depart = 60; Leg 2 walks ~2.03s from (1319.9,-4647.2) to dock hub before boarding.
      -- Set dep0 = arr1 + 4.5 so arrival at dock is ~2.47s before dep0 (< acc = 5.0).
      Transit.Clock.Calibrate("OG_UC", arr1 + 4.5 - 60, 5.0, "ride", nil, ${t0})
      local ctx = Transit.State.BuildCtx(${luaVal(dockOG)})
      local r = Transit.MultiRoute.Chain(TransitGraph, ctx, ${luaVal([dockOG, H.UC])})
      local tight, wait = false, 0
      for _, l in ipairs(r.legs[2].it.legs) do
        if l.mode == "zeppelin" then tight = l.tight == true; wait = l.wait or 0 end
      end
      return { tight = tight, wait = wait }
    end)()`);
    assert.equal(out.tight, true, 'tight flag set when margin < acc');
    assert.ok(out.wait > 300, `waits for next zeppelin (~358s), got ${out.wait}`);
    s.assertNoLuaErrors();
  });

  test('T2-F2-06: Cross-continent Hearthstone pays +8s loading screen', () => {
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
      local ctx = Transit.State.BuildCtx(${luaVal(H.GZ)})
      local r = Transit.MultiRoute.Chain(TransitGraph, ctx, ${luaVal([H.GZ, H.UC])})
      for _, l in ipairs(r.legs[2].it.legs) do
        if l.mode == "hearth" then return { dur = l.arrive - l.depart, wait = l.wait or 0 } end
      end
      return nil
    end)()`);
    assert.ok(out, 'hearth leg present');
    approx(out.dur - out.wait, 18.0, 0.5, '10s cast + 8s cross-continent loading');
    s.assertNoLuaErrors();
  });
});

describe('Tier 2 — F3: BuildMatrix Boundaries', () => {
  let s;
  before(() => {
    s = createSession({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' });
  });
  beforeEach(() => {
    s.reset({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' });
  });

  test('T2-F3-01: Exact N = 6 matrix budget (6 + 6*5 = 42 searches)', () => {
    s.assertExists('Transit.MultiRoute.BuildMatrix', 'M1 MultiRoute.BuildMatrix required');
    const calls = s.json(`(function()
      local c = 0
      local orig = Transit.Router.Plan
      Transit.Router.Plan = function(g, ctx) c = c + 1; return orig(g, ctx) end
      local ctx = Transit.State.BuildCtx(${luaVal(A.IF)})
      Transit.MultiRoute.BuildMatrix(TransitGraph, ctx, ${luaVal(S.A6.stops)})
      Transit.Router.Plan = orig
      return c
    end)()`);
    assert.equal(calls, 42);
    s.assertNoLuaErrors();
  });

  test('T2-F3-02: Exact N = 2 matrix budget (4 non-hearth searches, <= 6 with hearth)', () => {
    s.assertExists('Transit.MultiRoute.BuildMatrix', 'M1 MultiRoute.BuildMatrix required');
    s.reset({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    const out = s.json(`(function()
      local cWith, cNo, allNoAlt = 0, 0, true
      local orig = Transit.Router.Plan
      local phase = "with"
      Transit.Router.Plan = function(g, ctx)
        if phase == "with" then cWith = cWith + 1 else cNo = cNo + 1 end
        if not ctx.noAlternatives then allNoAlt = false end
        return orig(g, ctx)
      end
      local ctx = Transit.State.BuildCtx(${luaVal(H.XR)})
      Transit.MultiRoute.BuildMatrix(TransitGraph, ctx, ${luaVal([H.XR, H.GZ])})
      phase = "no"
      ctx.hearth = nil
      Transit.MultiRoute.BuildMatrix(TransitGraph, ctx, ${luaVal([H.XR, H.GZ])})
      Transit.Router.Plan = orig
      return { cWith = cWith, cNo = cNo, allNoAlt = allNoAlt }
    end)()`);
    assert.equal(out.cNo, 4, 'non-hearth N=2 matrix runs 2 + 2*1 = 4 searches');
    assert.ok(out.cWith >= 4 && out.cWith <= 6, `hearth-enabled N=2 matrix runs <= 6 searches (${out.cWith})`);
    assert.equal(out.allNoAlt, true);
    s.assertNoLuaErrors();
  });

  test('T2-F3-03: Duplicate / co-located stops in matrix yield 0 cost without loop', () => {
    s.assertExists('Transit.MultiRoute.SolveAndChain', 'M1 MultiRoute.SolveAndChain required');
    s.reset({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    const out = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(H.XR)})
      local plan = Transit.MultiRoute.SolveAndChain(TransitGraph, ctx, ${luaVal([H.XR, H.XR])}, { mode = "fastest", fixedEnd = false })
      return { complete = plan.complete, leg2Sec = plan.legs[2].seconds }
    end)()`);
    assert.equal(out.complete, true);
    assert.equal(out.leg2Sec, 0);
    s.assertNoLuaErrors();
  });

  test('T2-F3-04: Matrix with knownTaxi = {} falls back to Tram & Boat without fly', () => {
    s.assertExists('Transit.MultiRoute.SolveAndChain', 'M1 MultiRoute.SolveAndChain required');
    s.reset({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: [], epochs: 'clear' });
    const out = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(A.IF)})
      local plan = Transit.MultiRoute.SolveAndChain(TransitGraph, ctx, ${luaVal(S.A3_PIN.stops)}, { mode = "fastest", fixedEnd = false })
      local modes = {}
      for _, leg in ipairs(plan.legs) do
        for _, l in ipairs(leg.it.legs) do modes[#modes + 1] = l.mode end
      end
      return { complete = plan.complete, modes = modes }
    end)()`);
    assert.equal(out.complete, true);
    assert.ok(!out.modes.includes('fly'), 'no fly edges when knownTaxi is empty');
    assert.ok(out.modes.includes('tram') && out.modes.includes('boat'), 'falls back to tram and boat');
    s.assertNoLuaErrors();
  });

  test('T2-F3-05: Foreground coroutine cancellation mid-matrix aborts cleanly without invoking callback', () => {
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.exec(`
      Transit.Jobs.sliceMs = 0.2
      Transit.Jobs.askedMs = 0.2
      __cancelCbCalled = false
      Transit.MultiRoute.PlanAsync(${luaVal(S.A6.stops)}, { mode = "fastest", fixedEnd = false }, function()
        __cancelCbCalled = true
      end)
      __tick(0.05)
      Transit.Jobs.CancelForeground()
      for i = 1, 20 do __tick(0.05) end
    `);
    const out = s.json('{ cb = __cancelCbCalled, busy = Transit.Jobs.ForegroundBusy() }');
    assert.equal(out.cb, false, 'stale cancelled job callback not invoked');
    assert.equal(out.busy, false);
    s.assertNoLuaErrors();
  });
});

describe('Tier 2 — F4: Held-Karp DP Boundaries', () => {
  let s;
  before(() => {
    s = createSession({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' });
  });
  beforeEach(() => {
    s.reset({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' });
  });

  test('T2-F4-01: N = 2 with fixedEnd = true preserves forced order [A, B]', () => {
    s.assertExists('Transit.MultiRoute.SolveAndChain', 'M1 MultiRoute.SolveAndChain required');
    // Origin SW -> [GZ (far), IF (near)]: fixedEnd forces [GZ, IF] even though [IF, GZ] is faster
    const out = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(A.IF)})
      local plan = Transit.MultiRoute.SolveAndChain(TransitGraph, ctx, ${luaVal([A.GZ, A.IF])}, { mode = "fastest", fixedEnd = true })
      local keys = {}
      for i, st in ipairs(plan.stops) do keys[i] = st.key end
      return keys
    end)()`);
    assert.deepEqual(out, ['fp39', 'fp6']);
    s.assertNoLuaErrors();
  });

  test('T2-F4-02: N = 6 with fixedEnd = true keeps 6th stop pinned and optimizes 1..5', () => {
    s.assertExists('Transit.MultiRoute.SolveAndChain', 'M1 MultiRoute.SolveAndChain required');
    const out = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(A.IF)})
      local plan = Transit.MultiRoute.SolveAndChain(TransitGraph, ctx, ${luaVal(S.A6.stops)}, { mode = "fastest", fixedEnd = true })
      local keys = {}
      for i, st in ipairs(plan.stops) do keys[i] = st.key end
      return { complete = plan.complete, keys = keys }
    end)()`);
    assert.equal(out.complete, true);
    assert.equal(out.keys[5], S.A6.stops[5].key, '6th stop remains pinned last');
    s.assertNoLuaErrors();
  });

  test('T2-F4-03: N > 6 rejected or clamped cleanly at MAX_STOPS = 6', () => {
    s.assertExists('Transit.MultiRoute.MAX_STOPS', 'M1 MultiRoute.MAX_STOPS required');
    s.assertExists('Transit.MultiRoute.SolveAndChain', 'M1 MultiRoute.SolveAndChain required');
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    const seven = [...S.A6.stops, S.A6.extraStop];
    s.exec(`
      __async7Plan, __async7Err = nil, nil
      Transit.MultiRoute.PlanAsync(${luaVal(seven)}, { mode = "fastest" }, function(p, e) __async7Plan, __async7Err = p, e end)
    `);
    s.drainJobs();
    const out = s.json(`(function()
      local maxS = Transit.MultiRoute.MAX_STOPS
      local ctx = Transit.State.BuildCtx(${luaVal(A.IF)})
      local ok, planOrErr = pcall(Transit.MultiRoute.SolveAndChain, TransitGraph, ctx, ${luaVal(seven)}, { mode = "fastest" })
      return {
        maxS = maxS,
        ok = ok,
        msg = not ok and tostring(planOrErr) or nil,
        n = ok and planOrErr and planOrErr.stops and #planOrErr.stops or nil,
        asyncPlan = __async7Plan ~= nil,
        asyncErr = __async7Err,
      }
    end)()`);
    assert.equal(out.maxS, 6);
    assert.ok((!out.ok && /6/.test(out.msg || '')) || (out.n && out.n <= 6), 'SolveAndChain rejects > 6 stops cleanly');
    assert.equal(out.asyncPlan, false, 'PlanAsync returns nil plan for 7 stops');
    assert.match(out.asyncErr || '', /6/, 'PlanAsync passes max-stops error to callback');
    s.assertNoLuaErrors();
  });

  test('T2-F4-04: All stops unreachable returns graceful failure without Lua error', () => {
    s.assertExists('Transit.MultiRoute.SolveAndChain', 'M1 MultiRoute.SolveAndChain required');
    s.reset({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    const out = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(A.DN_PT)})
      local plan, err = Transit.MultiRoute.SolveAndChain(TransitGraph, ctx, ${luaVal([A.DN_PT, S.EDGE.nowhere])}, { mode = "fastest" })
      return { plan = plan ~= nil, complete = plan and plan.complete, err = err }
    end)()`);
    assert.ok(!out.plan || out.complete === false, 'gracefully indicates unreachable');
    s.assertNoLuaErrors();
  });

  test('T2-F4-05: SolveOrder fixedEnd=false vs true flips first/last on FIX-A3-PIN', () => {
    s.assertExists('Transit.MultiRoute.SolveOrder', 'M1 MultiRoute.SolveOrder required');
    const out = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(A.IF)})
      local mat = Transit.MultiRoute.BuildMatrix(TransitGraph, ctx, ${luaVal(S.A3_PIN.stops)})
      local free = Transit.MultiRoute.SolveOrder(mat, ${luaVal(S.A3_PIN.stops)}, { fixedEnd = false })
      local pin = Transit.MultiRoute.SolveOrder(mat, ${luaVal(S.A3_PIN.stops)}, { fixedEnd = true })
      local fk, pk = {}, {}
      for i, st in ipairs(free.orderedStops) do fk[i] = st.key end
      for i, st in ipairs(pin.orderedStops) do pk[i] = st.key end
      return { fk = fk, pk = pk, freeEst = free.estSeconds, pinEst = pin.estSeconds }
    end)()`);
    assert.deepEqual(out.fk, S.A3_PIN.freeOrderKeys);
    assert.equal(out.pk[2], 'fp6', 'fixedEnd=true pins fp6 last');
    assert.ok(
      JSON.stringify(out.pk) === JSON.stringify(['fp32', 'fp7', 'fp6']) ||
      JSON.stringify(out.pk) === JSON.stringify(['fp7', 'fp32', 'fp6']),
      `expected tied optimal pinned order, got ${JSON.stringify(out.pk)}`
    );
    assert.ok(out.pinEst > out.freeEst + 300, 'pinned order strictly slower than free order ' + out.pinEst + ' vs ' + out.freeEst);
    s.assertNoLuaErrors();
  });
});

describe('Tier 2 — F5: Nav Multi-Stop Execution Boundaries', () => {
  let s;
  before(() => {
    s = createSession({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
  });
  beforeEach(() => {
    s.reset({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
  });

  function start3() {
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.exec(`
      __t2f5 = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ, H.BB])}, { mode = "ordered", fixedEnd = false }, function(p) __t2f5 = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__t2f5)');
    s.drainJobs();
  }

  test('T2-F5-01: Arrival distance boundary 15.1 yd (en route) vs 15.0 yd (paused)', () => {
    start3();
    s.arriveAtStop(H.XR, { dist: 15.1, ticks: 6 });
    assert.equal(s.json('Transit.Nav.Trip().pausedAtStop'), false, '15.1 yd stays en route');
    s.arriveAtStop(H.XR, { dist: 15.0, ticks: 6 });
    assert.equal(s.json('Transit.Nav.Trip().pausedAtStop'), true, '15.0 yd triggers pause');
    s.assertNoLuaErrors();
  });

  test('T2-F5-02: En-route replan() suppressed while pausedAtStop == true', () => {
    start3();
    s.arriveAtStop(H.XR);
    s.exec(`
      __replanEv = false
      if not __t2f5ReplanHooked then
        __t2f5ReplanHooked = true
        Transit.Nav.On(function(ev) if ev == "replan" then __replanEv = true end end)
      end
    `);
    s.advance(31);
    s.drainJobs();
    const out = s.json('{ spirit = Transit.Spirit.IsActive(), paused = Transit.Nav.Trip().pausedAtStop, replanEv = __replanEv }');
    assert.equal(out.spirit, false, 'Spirit does not resume while paused');
    assert.equal(out.paused, true);
    assert.equal(out.replanEv, false, 'no en-route replan event fired while pausedAtStop == true');
    s.assertNoLuaErrors();
  });

  test('T2-F5-03: replan() at stopIdx=2 only updates multi.legs[2]', () => {
    s.assertExists('Transit.Nav.NextStop', 'M2 Nav.NextStop required');
    start3();
    s.arriveAtStop(H.XR);
    s.exec('Transit.Nav.NextStop()');
    s.drainJobs();
    const before = s.json(`{
      l1 = Transit.Nav.Trip().multi.legs[1].seconds,
      l2 = Transit.Nav.Trip().multi.legs[2].seconds,
      l3 = Transit.Nav.Trip().multi.legs[3].seconds,
    }`);
    s.setPos(1, H.GZ.x + 200, H.GZ.y);
    s.advance(31);
    s.drainJobs();
    const after = s.json(`{
      l1 = Transit.Nav.Trip().multi.legs[1].seconds,
      l2 = Transit.Nav.Trip().multi.legs[2].seconds,
      l3 = Transit.Nav.Trip().multi.legs[3].seconds,
    }`);
    assert.equal(after.l1, before.l1);
    assert.notEqual(after.l2, before.l2);
    assert.equal(after.l3, before.l3);
    s.assertNoLuaErrors();
  });

  test('T2-F5-04: Instance entry (UnitPosition == nil) mid-leg preserves multi-stop trip', () => {
    start3();
    s.setPos(null, 0, 0);
    s.advance(2.0);
    assert.ok(s.json('Transit.Nav.Trip() ~= nil'), 'trip preserved inside instance');
    s.setPos(1, H.OG.x, H.OG.y);
    s.advance(1.0);
    assert.ok(s.json('Transit.Nav.Trip().stopIdx == 1'));
    s.assertNoLuaErrors();
  });

  test('T2-F5-05: Aboard transport suppresses active replan mid-channel', () => {
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    const t0 = s.now();
    s.setEpochs({ OG_UC: { e: t0 - 110, acc: 0.3 } });
    s.setPos(1, 1320, -4647);
    s.exec(`
      __t2boat = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.UC, H.BB])}, { mode = "ordered", fixedEnd = false }, function(p) __t2boat = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__t2boat)');
    s.drainJobs();
    // Position player aboard OG_UC zeppelin mid-flight (cycle = 160s > depart 60, < arrive 190.919)
    s.exec('__replanBoat = 0; Transit.Nav.On(function(ev) if ev == "replan" then __replanBoat = __replanBoat + 1 end end)');
    s.boardVessel('OG_UC', 160);
    s.exec(`
      local t = Transit.Nav.Trip()
      if t and t.res and t.res.best then
        for _, l in ipairs(t.res.best.legs) do
          if l.mode == "zeppelin" then
            l.depart = ${s.now()} - 60
            l.wait = 10
            l.arrive = ${s.now()} + 80
          end
        end
      end
    `);
    s.advance(31);
    assert.equal(s.json('__replanBoat'), 0, 'active replan suppressed while aboard vessel');
    s.assertNoLuaErrors();
  });
});

describe('Tier 2 — F6: Pill & Next -> Boundaries', () => {
  let s;
  before(() => {
    s = createSession({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' });
  });
  beforeEach(() => {
    s.reset({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' });
  });

  test('T2-F6-01: NextStop() when NOT paused is a safe no-op', () => {
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.assertExists('Transit.Nav.NextStop', 'M2 Nav.NextStop required');
    s.exec(`
      __t2f6 = nil
      Transit.MultiRoute.PlanAsync(${luaVal([A.IF, A.MH])}, { mode = "ordered" }, function(p) __t2f6 = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__t2f6)');
    s.exec('Transit.Nav.NextStop()');
    assert.equal(s.json('Transit.Nav.Trip().stopIdx'), 1, 'stopIdx remains 1 when not paused');
    s.assertNoLuaErrors();
  });

  test('T2-F6-02: Pill enforces single-line truncation on long 45-char stop name', () => {
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    const longStop = { key: 'pt:long', name: 'Menethil Harbor to Theramore Isle Dockside Pier', map: 0, x: A.MH.x, y: A.MH.y };
    s.exec(`
      __t2long = nil
      Transit.MultiRoute.PlanAsync(${luaVal([A.IF, longStop])}, { mode = "ordered" }, function(p) __t2long = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__t2long)');
    s.arriveAtStop(A.IF);
    const pillInfo = s.json(`(function()
      local st = Transit.Pill.State()
      local line1Ok, line2Ok = false, false
      local line1Max, line2Max = nil, nil
      local line1Wrap, line2Wrap = nil, nil
      local anyMax = false
      for _, fs in ipairs(__mock.fontStrings) do
        if fs.__parent == TransitPill then
          if fs.__maxLines == 1 then anyMax = true end
          if fs.__text == st.line1 then
            line1Ok = true
            line1Max = fs.__maxLines
            line1Wrap = fs.__wordWrap
          elseif fs.__text == st.line2 then
            line2Ok = true
            line2Max = fs.__maxLines
            line2Wrap = fs.__wordWrap
          end
        end
      end
      return {
        anyMax = anyMax,
        line1Text = st.line1,
        line2Text = st.line2,
        line1Ok = line1Ok,
        line2Ok = line2Ok,
        line1Max = line1Max,
        line2Max = line2Max,
        line1Wrap = line1Wrap,
        line2Wrap = line2Wrap,
      }
    end)()`);
    assert.equal(pillInfo.anyMax, true, 'Pill FontStrings enforce SetMaxLines(1)');
    assert.ok(String(pillInfo.line1Text || '').includes(longStop.name), 'line1 contains long stop name');
    assert.equal(pillInfo.line1Ok, true, 'located line1 FontString on TransitPill');
    assert.equal(pillInfo.line2Ok, true, 'located line2 FontString on TransitPill');
    assert.equal(pillInfo.line1Max, 1, 'line1 FontString enforces SetMaxLines(1)');
    assert.equal(pillInfo.line2Max, 1, 'line2 FontString enforces SetMaxLines(1)');
    assert.equal(pillInfo.line1Wrap, false, 'line1 FontString disables word wrap');
    assert.equal(pillInfo.line2Wrap, false, 'line2 FontString disables word wrap');
    s.assertNoLuaErrors();
  });

  test('T2-F6-03: Pill 6/6 formatting on final leg and arrival', () => {
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.assertExists('Transit.Pill.NextButton', 'M2 Pill.NextButton required');
    s.exec(`
      __t2six = nil
      Transit.MultiRoute.PlanAsync(${luaVal(S.A6.stops)}, { mode = "ordered" }, function(p) __t2six = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__t2six)');
    s.advance(0.2);
    for (let i = 0; i < 5; i++) {
      s.arriveAtStop(S.A6.stops[i]);
      s.exec('__script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")');
      s.drainJobs();
      s.advance(0.2);
    }
    const pill6 = s.json('Transit.Pill.State()');
    assert.equal(pill6.stopIdx, 6);
    assert.equal(pill6.stopCount, 6);
    assert.match(JSON.stringify(pill6), /6\/6/);
    s.arriveAtStop(S.A6.stops[5]);
    const arrived = s.json('Transit.Pill.State()');
    assert.equal(arrived.line1, 'You have arrived');
    assert.equal(s.json('Transit.Pill.NextButton():IsShown()'), false);
    s.assertNoLuaErrors();
  });

  test('T2-F6-04: Pill close (X) button while paused stops entire multi-stop trip', () => {
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.exec(`
      __t2x = nil
      Transit.MultiRoute.PlanAsync(${luaVal([A.IF, A.MH])}, { mode = "ordered" }, function(p) __t2x = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__t2x)');
    s.arriveAtStop(A.IF);
    // Close button on TransitPill is the small 20x20 Button child
    s.exec(`
      for _, f in ipairs(__mock.frames) do
        if f.__parent == TransitPill and f.__kind == "Button" and f.__width == 20 then
          __script(f, "OnClick")
          break
        end
      end
    `);
    s.advance(0.3);
    assert.equal(s.json('Transit.Nav.Trip()'), null);
    assert.equal(s.json('Transit.Pill.IsShown()'), false);
    s.assertNoLuaErrors();
  });

  test('T2-F6-05: Pill chevron button while paused reopens RouteSheet on current trip', () => {
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.exec(`
      __t2ch = nil
      Transit.MultiRoute.PlanAsync(${luaVal([A.IF, A.MH])}, { mode = "ordered" }, function(p) __t2ch = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__t2ch)');
    s.arriveAtStop(A.IF);
    // Chevron button on TransitPill is the 28-wide Button child
    s.exec(`
      for _, f in ipairs(__mock.frames) do
        if f.__parent == TransitPill and f.__kind == "Button" and f.__width == 28 then
          __script(f, "OnClick")
          break
        end
      end
    `);
    s.advance(0.3);
    const rs = s.json('Transit.RouteSheet.State()');
    assert.equal(rs.shown, true);
    assert.equal(rs.multi, true);
    s.assertNoLuaErrors();
  });
});

describe('Tier 2 — F7: Pause Auto-Refresh Threshold Boundaries', () => {
  let s;
  before(() => {
    s = createSession({ faction: 'Alliance', pos: { map: 0, x: A.IF.x, y: A.IF.y }, knownTaxi: 'all', epochs: 'clear' });
  });
  beforeEach(() => {
    s.reset({ faction: 'Alliance', pos: { map: 0, x: A.IF.x, y: A.IF.y }, knownTaxi: 'all', epochs: 'clear' });
  });

  test('T2-F7-01: Boundary now == nextDep - 5.1 (no refresh) vs now == nextDep - 5.0 (fires)', () => {
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    const t0 = s.now();
    s.setEpochs({ MH_TH: { e: t0 - 50, acc: 5.5 } });
    s.exec(`
      __b7a = nil
      Transit.MultiRoute.PlanAsync(${luaVal([A.MH_DOCK, A.TH])}, { mode = "ordered" }, function(p) __b7a = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__b7a)');
    s.arriveAtStop(A.MH_DOCK);
    const tPause = s.now();
    s.setEpochs({ MH_TH: { e: tPause - 50, acc: 5.5 } });
    s.exec(`
      local t = Transit.Nav.Trip()
      if t and t.multi and t.multi.legs[2] then
        for _, l in ipairs(t.multi.legs[2].it.legs) do
          if l.mode == "boat" then l.depart = ${tPause}; l.wait = 10; l.estimatedWait = nil end
        end
      end
    `);
    const lr0 = s.json('Transit.Nav.Trip().lastRefresh');
    s.advance(4.9); // nextDep - 5.1
    assert.equal(s.json('Transit.Nav.Trip().lastRefresh'), lr0, 'no refresh at nextDep - 5.1');
    s.advance(0.2); // >= nextDep - 5.0
    s.drainJobs();
    assert.ok(s.json('Transit.Nav.Trip().lastRefresh') > lr0, 'refresh fires at nextDep - 5.0');
    s.assertNoLuaErrors();
  });

  test('T2-F7-02: Boundary elapsed == 29.8s (no refresh) vs >= 30.0s (fires)', () => {
    s.reset({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.exec(`
      __b7b = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ])}, { mode = "ordered" }, function(p) __b7b = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__b7b)');
    s.arriveAtStop(H.XR);
    const lr0 = s.json('Transit.Nav.Trip().lastRefresh');
    s.advance(29.7);
    assert.equal(s.json('Transit.Nav.Trip().lastRefresh'), lr0, 'no refresh before 30s');
    s.advance(0.5);
    s.drainJobs();
    assert.ok(s.json('Transit.Nav.Trip().lastRefresh') >= lr0 + 30.0, 'refresh fires at 30.0s');
    s.assertNoLuaErrors();
  });

  test('T2-F7-03: Boundary moved == 60.0 yd (no refresh) vs 60.1 yd (fires)', () => {
    s.reset({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.exec(`
      __b7c = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ])}, { mode = "ordered" }, function(p) __b7c = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__b7c)');
    s.arriveAtStop(H.XR, { dist: 0 });
    const lr0 = s.json('Transit.Nav.Trip().lastRefresh');
    const p0 = s.json('Transit.Nav.Trip().pausePos');
    s.setPos(1, p0.x + 60.0, p0.y);
    s.advance(0.3);
    assert.equal(s.json('Transit.Nav.Trip().lastRefresh'), lr0, 'no refresh at exact 60.0 yd');
    s.setPos(1, p0.x + 60.1, p0.y);
    s.advance(0.3);
    s.drainJobs();
    assert.ok(s.json('Transit.Nav.Trip().lastRefresh') > lr0, 'refresh fires at 60.1 yd');
    s.assertNoLuaErrors();
  });

  test('T2-F7-04: No refresh spam on repeated ticks after nextDep - 5 triggers once', () => {
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    const t0 = s.now();
    s.setEpochs({ MH_TH: { e: t0 - 50, acc: 5.5 } });
    s.exec(`
      __b7d = nil
      Transit.MultiRoute.PlanAsync(${luaVal([A.MH_DOCK, A.TH])}, { mode = "ordered" }, function(p) __b7d = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__b7d)');
    s.arriveAtStop(A.MH_DOCK);
    const tPause = s.now();
    s.setEpochs({ MH_TH: { e: tPause - 50, acc: 5.5 } });
    s.exec(`
      local t = Transit.Nav.Trip()
      if t and t.multi and t.multi.legs[2] then
        for _, l in ipairs(t.multi.legs[2].it.legs) do
          if l.mode == "boat" then l.depart = ${tPause}; l.wait = 10; l.estimatedWait = nil end
        end
      end
    `);
    s.advance(5.2);
    s.drainJobs();
    const lr1 = s.json('Transit.Nav.Trip().lastRefresh');
    s.advance(5.0);
    const lr2 = s.json('Transit.Nav.Trip().lastRefresh');
    assert.equal(lr2, lr1, 'does not spam refresh after shifting to next departure');
    s.assertNoLuaErrors();
  });

  test('T2-F7-05: Mode 2 pause refresh with fixedEnd=true keeps last stop pinned', () => {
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
    s.exec(`
      __b7e = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.UC, H.BB, H.GZ])}, { mode = "fastest", fixedEnd = true }, function(p) __b7e = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__b7e)');
    const stop1 = s.json('Transit.Nav.Trip().stops[1]');
    s.arriveAtStop(stop1);
    s.setCooldowns({ hearth: { remaining: 3600 } });
    s.advance(30.2);
    s.drainJobs();
    const keys = s.json('(function() local k={} for i,v in ipairs(Transit.Nav.Trip().stops) do k[i]=v.key end return k end)()');
    assert.equal(keys[keys.length - 1], 'fp40', 'final stop remains pinned after Mode 2 pause refresh');
    s.assertNoLuaErrors();
  });
});

describe('Tier 2 — F8: RouteSheet UI Boundaries', () => {
  test('T2-F8-01: Reject adding 7th stop (MAX_STOPS = 6)', () => {
    const s = createSession({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(S.A6.stops[0])})`);
    s.waitForSheet();
    for (let i = 1; i < 6; i++) {
      s.exec(`Transit.RouteSheet.AddStop(${luaVal(S.A6.stops[i])})`);
      s.waitForSheet();
    }
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(A.FARLEY)})`);
    const st = s.waitForSheet();
    assert.equal(st.stopCount, 6, '7th stop rejected');
    s.assertNoLuaErrors();
  });

  test('T2-F8-02: Boundary MoveUpButton(1) & MoveDownButton(N) disabled or safe no-op', () => {
    const s = createSession({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.assertExists('Transit.RouteSheet.MoveUpButton', 'M3 MoveUpButton required');
    s.assertExists('Transit.RouteSheet.MoveDownButton', 'M3 MoveDownButton required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.GZ)})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.BB)})`);
    s.waitForSheet();
    s.exec('__script(Transit.RouteSheet.MoveUpButton(1), "OnClick")');
    s.exec('__script(Transit.RouteSheet.MoveDownButton(3), "OnClick")');
    const st = s.waitForSheet();
    assert.deepEqual(st.stopKeys || st.stops.map(x => x.key), ['fp25', 'fp40', 'fp18']);
    s.assertNoLuaErrors();
  });

  test('T2-F8-03: Duplicate co-located stop added via AddStop handled cleanly', () => {
    const s = createSession({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.XR)})`);
    const st = s.waitForSheet();
    assert.ok(st.shown && !st.err, 'duplicate co-located stop handled without error');
    s.assertNoLuaErrors();
  });

  test('T2-F8-04: Phone W=280 layout bounds & ContentHeight', () => {
    const s = createSession({ mode: 'hosted', faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.exec('__script(iZeroth.AppButton("transit"), "OnClick")');
    s.advance(0.3);
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.GZ)})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.BB)})`);
    s.waitForSheet();
    const out = s.json('{ hosted = Transit.RouteSheet.Hosted(), h = Transit.RouteSheet.ContentHeight() }');
    assert.equal(out.hosted, true);
    assert.ok(out.h > 100);
    s.assertNoLuaErrors();
  });

  test('T2-F8-05: Unreachable stop displays error & disables Start; removing recovers', () => {
    const s = createSession({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.assertExists('Transit.RouteSheet.RemoveStopButton', 'M3 RemoveStopButton required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(A.DN_PT)})`);
    const errSt = s.waitForSheet();
    assert.ok(errSt.err, 'error message displayed for unreachable stop');
    const fbAlpha = s.json('Transit.RouteSheet.FollowButton():GetAlpha()');
    assert.ok(fbAlpha < 1, 'FollowButton disabled on unreachable stop');

    s.exec('__script(Transit.RouteSheet.RemoveStopButton(2), "OnClick")');
    const okSt = s.waitForSheet();
    assert.ok(!okSt.err, 'removing unreachable stop recovers valid route');
    assert.equal(s.json('Transit.RouteSheet.FollowButton():GetAlpha()'), 1);
    s.assertNoLuaErrors();
  });
});

describe('Tier 2 — F9: Suggest Order & Mode Switching Boundaries', () => {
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

  test('T2-F9-01: Suggest order hidden/disabled in Mode 2 ("fastest")', () => {
    s.assertExists('Transit.RouteSheet.ModeButton', 'M3 ModeButton required');
    s.assertExists('Transit.RouteSheet.SuggestButton', 'M3 SuggestButton required');
    loadA4();
    s.exec('__script(Transit.RouteSheet.ModeButton(), "OnClick")');
    s.waitForSheet();
    const shown = s.json('Transit.RouteSheet.SuggestButton():IsShown()');
    const enabled = s.json('Transit.RouteSheet.SuggestButton():IsEnabled()');
    assert.ok(!shown || !enabled, 'Suggest button hidden or disabled in Mode 2');
    s.assertNoLuaErrors();
  });

  test('T2-F9-02: Editing stops after Suggest preview clears stale suggestion', () => {
    s.assertExists('Transit.RouteSheet.SuggestButton', 'M3 SuggestButton required');
    s.assertExists('Transit.RouteSheet.RemoveStopButton', 'M3 RemoveStopButton required');
    loadA4();
    s.exec('__script(Transit.RouteSheet.SuggestButton(), "OnClick")');
    s.waitForSheet();
    s.exec('__script(Transit.RouteSheet.RemoveStopButton(1), "OnClick")');
    const st = s.waitForSheet();
    assert.ok(!st.suggest, 'stale suggestion cleared when stops edited');
    assert.equal(st.stopCount, 3);
    s.assertNoLuaErrors();
  });

  test('T2-F9-03: Toggling fixedEnd while Suggest preview open updates/clears suggestion', () => {
    s.assertExists('Transit.RouteSheet.SuggestButton', 'M3 SuggestButton required');
    s.assertExists('Transit.RouteSheet.PinButton', 'M3 PinButton required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(S.A3_PIN.stops[0])})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(S.A3_PIN.stops[1])})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(S.A3_PIN.stops[2])})`);
    s.waitForSheet();
    s.exec('__script(Transit.RouteSheet.SuggestButton(), "OnClick")');
    const before = s.waitForSheet();
    s.exec('__script(Transit.RouteSheet.PinButton(), "OnClick")');
    const after = s.waitForSheet();
    assert.ok(!after.suggest || after.suggest.savedSeconds !== before.suggest.savedSeconds,
      'toggling fixedEnd clears or updates Suggest preview');
    s.assertNoLuaErrors();
  });

  test('T2-F9-04: Mode switch ordered -> fastest immediately optimizes existing stops', () => {
    s.assertExists('Transit.RouteSheet.ModeButton', 'M3 ModeButton required');
    loadA4();
    const ord = s.json('Transit.RouteSheet.State()');
    approx(ord.seconds, S.A4.orderedSeconds, 5.0);
    s.exec('__script(Transit.RouteSheet.ModeButton(), "OnClick")');
    const fast = s.waitForSheet();
    assert.equal(fast.mode, 'fastest');
    approx(fast.seconds, S.A4.optimalSeconds, 5.0);
    s.assertNoLuaErrors();
  });

  test('T2-F9-05: Mode switch fastest -> ordered preserves current order without reshuffling', () => {
    s.assertExists('Transit.RouteSheet.ModeButton', 'M3 ModeButton required');
    loadA4();
    s.exec('__script(Transit.RouteSheet.ModeButton(), "OnClick")');
    const fast = s.waitForSheet();
    s.exec('__script(Transit.RouteSheet.ModeButton(), "OnClick")');
    const ord = s.waitForSheet();
    assert.equal(ord.mode, 'ordered');
    approx(ord.seconds, fast.seconds, 1.0, 'order preserved on fastest -> ordered switch');
    s.assertNoLuaErrors();
  });
});

describe('Tier 2 — F10: Palette Pick-Stop Boundaries', () => {
  test('T2-F10-01: Palette.OpenPick Quick chip (Home) triggers onPick and appends stop', () => {
    const s = createSession({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, bindLocation: 'Undercity', knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.RouteSheet.AddStopButton', 'M3 RouteSheet.AddStopButton required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    s.waitForSheet();
    s.exec('__script(Transit.RouteSheet.AddStopButton(), "OnClick")');
    s.advance(0.2);
    s.exec(`
      for _, f in ipairs(__mock.frames) do
        if f.__parent == TransitPaletteFrame and f.__kind == "Button" and f.text and string.find(f.text:GetText() or "", "^Home") then
          __script(f, "OnClick")
          break
        end
      end
    `);
    const st = s.waitForSheet();
    assert.equal(st.multi, true);
    assert.equal(st.stopCount, 2);
    s.assertNoLuaErrors();
  });

  test('T2-F10-02: Palette.OpenPick cancelled via floating esc button invokes onCancel', () => {
    const s = createSession({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.RouteSheet.AddStopButton', 'M3 RouteSheet.AddStopButton required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    s.waitForSheet();
    s.exec('__script(Transit.RouteSheet.AddStopButton(), "OnClick")');
    s.advance(0.2);
    s.exec(`
      for _, f in ipairs(__mock.frames) do
        if f.__parent == TransitPaletteFrame and f.__kind == "Button" and f.__width == 32 then
          __script(f, "OnClick")
          break
        end
      end
    `);
    s.advance(0.3);
    assert.equal(s.json('Transit.Palette.IsShown()'), false);
    assert.equal(s.json('Transit.RouteSheet.IsShown()'), true);
    s.assertNoLuaErrors();
  });

  test('T2-F10-03: Normal Palette.Open() after cancelled OpenPick restores PlanTo', () => {
    const s = createSession({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.RouteSheet.AddStopButton', 'M3 RouteSheet.AddStopButton required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    s.waitForSheet();
    s.exec('__script(Transit.RouteSheet.AddStopButton(), "OnClick")');
    s.advance(0.2);
    s.exec('__script(Transit.Palette.Edit(), "OnEscapePressed")');
    s.advance(0.2);
    s.exec(`
      SlashCmdList.TRANSIT("")
      for i = 1, 3 do __tick(0.05) end
      local eb = Transit.Palette.Edit()
      eb:SetText("gadg"); __script(eb, "OnTextChanged", true)
      __script(eb, "OnEnterPressed")
    `);
    const st = s.waitForSheet();
    assert.ok(!st.multi, 'normal search calls PlanTo, not AddStop');
    assert.equal(st.subtitle, 'to Gadgetzan');
    s.assertNoLuaErrors();
  });

  test('T2-F10-04: Phone W=280 pick-stop mode clears focus & sets CanBack() == true', () => {
    const s = createSession({ mode: 'hosted', faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.RouteSheet.AddStopButton', 'M3 RouteSheet.AddStopButton required');
    s.exec('__script(iZeroth.AppButton("transit"), "OnClick")');
    s.advance(0.3);
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    s.waitForSheet();
    s.exec('__script(Transit.RouteSheet.AddStopButton(), "OnClick")');
    s.advance(0.2);
    const out = s.json(`{
      hosted = Transit.Palette.Hosted(),
      focus = Transit.Palette.State().focus,
      picking = Transit.Palette.State().picking,
      canBack = iZeroth.GetApp("transit").CanBack(),
    }`);
    assert.equal(out.hosted, true);
    assert.equal(out.picking, true);
    assert.equal(out.focus, false, 'hosted pick-stop clears keyboard focus explicitly (false, not nil)');
    assert.equal(out.canBack, true);
    s.assertNoLuaErrors();
  });

  test('T2-F10-05: Combat lockdown (PLAYER_REGEN_DISABLED) closes floating pick-stop safely', () => {
    const s = createSession({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.RouteSheet.AddStopButton', 'M3 RouteSheet.AddStopButton required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    s.waitForSheet();
    s.exec('__script(Transit.RouteSheet.AddStopButton(), "OnClick")');
    s.advance(0.2);
    s.exec('__fire("PLAYER_REGEN_DISABLED")');
    s.advance(0.3);
    assert.equal(s.json('Transit.Palette.IsShown()'), false);
    s.assertNoLuaErrors();
  });
});

describe('Tier 2 — F11: MapLayer & PhoneMap Boundaries', () => {
  test('T2-F11-01: MapLayer continent filtering draws only current continent legs & pins (FIX-A4)', () => {
    const s = createSession({
      faction: 'Alliance',
      pos: { map: 0, x: A.SW.x, y: A.SW.y },
      knownTaxi: 'all',
      epochs: 'clear',
      worldMap: { shown: true, mapID: 1415 },
    });
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.exec(`
      __m11f = nil
      Transit.MultiRoute.PlanAsync(${luaVal([A.IF, A.MH, A.TH, A.GZ])}, { mode = "ordered" }, function(p) __m11f = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__m11f)');
    s.drainJobs();

    s.exec('Transit.MapLayer.Redraw()');
    const ekNums = s.inspectPins('maplayer').fontStrings
      .filter(f => /^[1-4]$/.test((f.text || '').trim()))
      .map(f => f.text.trim());
    assert.ok(ekNums.includes('1') && ekNums.includes('2') && !ekNums.includes('3') && !ekNums.includes('4'),
      `EK 1415 shows pins 1,2 only; got ${JSON.stringify(ekNums)}`);

    s.setWorldMap({ mapID: 1414 });
    s.exec('Transit.MapLayer.Redraw()');
    const kalNums = s.inspectPins('maplayer').fontStrings
      .filter(f => /^[1-4]$/.test((f.text || '').trim()))
      .map(f => f.text.trim());
    assert.ok(!kalNums.includes('1') && !kalNums.includes('2') && kalNums.includes('3') && kalNums.includes('4'),
      `Kalimdor 1414 shows pins 3,4 only; got ${JSON.stringify(kalNums)}`);
    s.assertNoLuaErrors();
  });

  test('T2-F11-02: MapLayer MAX_LINES (600) & MAX_DOTS (40) cap respected on 6-stop route', () => {
    const s = createSession({
      faction: 'Alliance',
      pos: { map: 0, x: A.SW.x, y: A.SW.y },
      knownTaxi: 'all',
      epochs: 'clear',
      worldMap: { shown: true, mapID: 1415 },
    });
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.exec(`
      __m6c = nil
      Transit.MultiRoute.PlanAsync(${luaVal(S.A6.stops)}, { mode = "ordered" }, function(p) __m6c = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__m6c)');
    s.drainJobs();
    s.exec('Transit.MapLayer.Redraw()');
    const st = s.json('Transit.MapLayer.stats');
    assert.ok(st.lines > 0 && st.lines <= 600, `lines ${st.lines} in (0, 600]`);
    assert.ok(st.pins === 3 && st.dots > 0 && st.dots <= 40, `pins ${st.pins} == 3 and dots ${st.dots} in (0, 40]`);
    s.assertNoLuaErrors();
  });

  test('T2-F11-03: Shift+Alt+Click at 6-stop cap (N=6) does not exceed 6 stops', () => {
    const s = createSession({
      faction: 'Alliance',
      pos: { map: 0, x: A.SW.x, y: A.SW.y },
      knownTaxi: 'all',
      epochs: 'clear',
      worldMap: { shown: true, mapID: 1415 },
    });
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(S.A6.stops[0])})`);
    s.waitForSheet();
    for (let i = 1; i < 6; i++) {
      s.exec(`Transit.RouteSheet.AddStop(${luaVal(S.A6.stops[i])})`);
      s.waitForSheet();
    }
    s.mapClick({ worldX: A.SH.x, worldY: A.SH.y, shift: true, alt: true });
    const st = s.waitForSheet();
    assert.equal(st.stopCount, 6);
    s.assertNoLuaErrors();
  });

  test('T2-F11-04: PhoneMap MAX_LINES (320) cap & No map art placeholder fallback', () => {
    const s = createSession({
      mode: 'hosted',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
      mapArt: false,
    });
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.exec(`
      __pmcap = nil
      Transit.MultiRoute.PlanAsync(${luaVal(S.H6.stops)}, { mode = "ordered" }, function(p) __pmcap = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__pmcap)');
    s.drainJobs();
    s.exec('__script(iZeroth.AppButton("map"), "OnClick")');
    s.advance(0.3);
    const pm = s.json('Transit.PhoneMap.State()');
    assert.equal(pm.placeholder, true);
    assert.equal(pm.lines, 0);
    s.setMapArt(true);
    s.exec('Transit.PhoneMap.Load("continent")');
    s.advance(0.2);
    const pm2 = s.json('Transit.PhoneMap.State()');
    assert.ok(pm2.lines > 0 && pm2.lines <= 320);
    s.assertNoLuaErrors();
  });

  test('T2-F11-05: MapLayer & PhoneMap redraw immediately on "pause" and "step" Nav events', () => {
    const s = createSession({
      mode: 'hosted',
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
      __evmap = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ, H.RA])}, { mode = "ordered" }, function(p) __evmap = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__evmap)');
    s.drainJobs();
    s.exec('__script(iZeroth.AppButton("map"), "OnClick"); Transit.PhoneMap.Load("continent")');
    s.advance(0.3);
    s.arriveAtStop(H.XR);
    const pauseTrip = s.json('Transit.Nav.Trip()');
    assert.equal(pauseTrip.pausedAtStop, true, 'pausedAtStop true after arriving at stop 1');
    assert.equal(pauseTrip.stopIdx, 1, 'stopIdx remains 1 while paused');
    const mlPause1 = s.inspectPins('maplayer').fontStrings.find(f => (f.text || '').trim() === '1');
    const mlPause2 = s.inspectPins('maplayer').fontStrings.find(f => (f.text || '').trim() === '2');
    const pmPause1 = s.inspectPins('phonemap').fontStrings.find(f => (f.text || '').trim() === '1');
    const pmPause2 = s.inspectPins('phonemap').fontStrings.find(f => (f.text || '').trim() === '2');
    assert.ok(mlPause1 && mlPause1.effectiveAlpha >= 0.95, 'MapLayer keeps pin 1 active while paused');
    assert.ok(mlPause2 && mlPause2.effectiveAlpha >= 0.7 && mlPause2.effectiveAlpha <= 0.85, 'MapLayer styles pin 2 upcoming while paused');
    assert.ok(pmPause1 && pmPause1.effectiveAlpha >= 0.95, 'PhoneMap keeps pin 1 active while paused');
    assert.ok(pmPause2 && pmPause2.effectiveAlpha >= 0.7 && pmPause2.effectiveAlpha <= 0.85, 'PhoneMap styles pin 2 upcoming while paused');

    s.exec('Transit.Nav.NextStop()');
    const mlStep1 = s.inspectPins('maplayer').fontStrings.find(f => (f.text || '').trim() === '1');
    const mlStep2 = s.inspectPins('maplayer').fontStrings.find(f => (f.text || '').trim() === '2');
    const mlStep3 = s.inspectPins('maplayer').fontStrings.find(f => (f.text || '').trim() === '3');
    const pmStep1 = s.inspectPins('phonemap').fontStrings.find(f => (f.text || '').trim() === '1');
    const pmStep2 = s.inspectPins('phonemap').fontStrings.find(f => (f.text || '').trim() === '2');
    const pmStep3 = s.inspectPins('phonemap').fontStrings.find(f => (f.text || '').trim() === '3');
    assert.ok(mlStep1 && mlStep1.effectiveAlpha <= 0.45, 'MapLayer dimmed pin 1 immediately on "step" before polling');
    assert.ok(mlStep2 && mlStep2.effectiveAlpha >= 0.95, 'MapLayer highlighted pin 2 immediately on "step" before polling');
    assert.ok(mlStep3 && mlStep3.effectiveAlpha >= 0.7 && mlStep3.effectiveAlpha <= 0.85, 'MapLayer keeps pin 3 upcoming on "step"');
    assert.ok(pmStep1 && pmStep1.effectiveAlpha <= 0.45, 'PhoneMap dimmed pin 1 immediately on "step" before polling');
    assert.ok(pmStep2 && pmStep2.effectiveAlpha >= 0.95, 'PhoneMap highlighted pin 2 immediately on "step" before polling');
    assert.ok(pmStep3 && pmStep3.effectiveAlpha >= 0.7 && pmStep3.effectiveAlpha <= 0.85, 'PhoneMap keeps pin 3 upcoming on "step"');

    s.drainJobs();
    s.advance(0.3);
    const mlPin1 = s.inspectPins('maplayer').fontStrings.find(f => (f.text || '').trim() === '1');
    const pmPin1 = s.inspectPins('phonemap').fontStrings.find(f => (f.text || '').trim() === '1');
    assert.ok(mlPin1 && mlPin1.effectiveAlpha <= 0.45, 'MapLayer dimmed pin 1 after step event');
    assert.ok(pmPin1 && pmPin1.effectiveAlpha <= 0.45, 'PhoneMap dimmed pin 1 after step event');
    s.assertNoLuaErrors();
  });

  test('T2-F11-06: Hearth/Teleport jump legs omitted from map polylines while numbered pins still appear', () => {
    // 1) Same-continent Hearthstone (Kalimdor 1414): XR -> [OG_INN, OG_INN] (pure jump leg)
    const s = createSession({
      mode: 'hosted',
      faction: 'Horde',
      pos: { map: 1, x: H.XR.x, y: H.XR.y },
      bindLocation: 'Orgrimmar',
      hearthCooldown: { remaining: 0 },
      knownTaxi: 'all',
      epochs: 'clear',
      worldMap: { shown: true, mapID: 1414 },
    });
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.exec(`
      __jumpH = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.OG_INN, H.OG_INN])}, { mode = "ordered" }, function(p) __jumpH = p end)
    `);
    s.drainJobs();
    const hearthLeg1 = s.json('__jumpH.legs[1].it.legs');
    assert.equal(hearthLeg1.length, 1, 'same-continent hearth leg is a single sub-leg');
    assert.equal(hearthLeg1[0].mode, 'hearth', 'leg 1 chose hearth mode');
    assert.equal(hearthLeg1[0].from.map, 1, 'hearth originates on Kalimdor (map 1)');
    assert.equal(hearthLeg1[0].to.map, 1, 'hearth lands on Kalimdor (map 1)');

    s.exec('Transit.Nav.FollowMulti(__jumpH)');
    s.drainJobs();
    s.exec('__script(iZeroth.AppButton("map"), "OnClick"); Transit.PhoneMap.Load("continent"); Transit.MapLayer.Redraw()');
    assert.equal(s.json('Transit.MapLayer.stats').lines, 0, 'MapLayer stats.lines == 0 for jump-only route');
    assert.equal(s.inspectMapLines().filter(l => l.visible).length, 0, 'MapLayer omits same-continent hearth polyline');
    assert.equal(s.json('Transit.PhoneMap.State()').lines, 0, 'PhoneMap State().lines == 0 for jump-only route');
    assert.equal(s.inspectPhoneMapLines().filter(l => l.visible).length, 0, 'PhoneMap omits same-continent hearth polyline');

    const mlJumpPins = s.inspectPins('maplayer').fontStrings.filter(f => /^[12]$/.test((f.text || '').trim())).map(f => f.text.trim());
    const pmJumpPins = s.inspectPins('phonemap').fontStrings.filter(f => /^[12]$/.test((f.text || '').trim())).map(f => f.text.trim());
    assert.ok(mlJumpPins.includes('1') && mlJumpPins.includes('2'), `MapLayer pins 1,2 shown on jump-only route; got ${JSON.stringify(mlJumpPins)}`);
    assert.ok(pmJumpPins.includes('1') && pmJumpPins.includes('2'), `PhoneMap pins 1,2 shown on jump-only route; got ${JSON.stringify(pmJumpPins)}`);

    // 2) Same-continent Hearth + non-jump leg (Kalimdor 1414): XR -> [OG_INN, RA]
    s.reset({
      faction: 'Horde',
      pos: { map: 1, x: H.XR.x, y: H.XR.y },
      bindLocation: 'Orgrimmar',
      hearthCooldown: { remaining: 0 },
      knownTaxi: 'all',
      epochs: 'clear',
      worldMap: { shown: true, mapID: 1414 },
    });
    s.exec(`
      __jumpMix = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.OG_INN, H.RA])}, { mode = "ordered" }, function(p) __jumpMix = p end)
    `);
    s.drainJobs();
    const mixLeg1 = s.json('__jumpMix.legs[1].it.legs');
    assert.ok(mixLeg1.some(l => l.mode === 'hearth' && l.from.map === 1 && l.to.map === 1), 'mixed leg 1 uses same-continent hearth');
    s.exec('Transit.Nav.FollowMulti(__jumpMix)');
    s.drainJobs();
    s.exec('Transit.PhoneMap.Load("continent"); Transit.MapLayer.Redraw()');
    const xrScreen = s.json(`(function()
      local c = Transit.Catalog.MapCorners(1414)
      return { x = (${H.XR.y} - c.y0) / (c.y1 - c.y0) * 1002, y = (${H.XR.x} - c.x0) / (c.x1 - c.x0) * 668 }
    end)()`);
    const mixVisLines = s.inspectMapLines().filter(l => l.visible);
    assert.ok(mixVisLines.length > 0, 'non-jump leg 2 (OG_INN -> RA) draws MapLayer lines');
    // Leg 2 may legitimately fly through Crossroads now (DB2 flight-path polylines), so a line touching XR is fine;
    // what must never be drawn is the hearth jump itself: a single line from XR to the Orgrimmar inn.
    const ogScreen = s.json(`(function()
      local c = Transit.Catalog.MapCorners(1414)
      return { x = (${H.OG_INN.y} - c.y0) / (c.y1 - c.y0) * 1002, y = (${H.OG_INN.x} - c.x0) / (c.x1 - c.x0) * 668 }
    end)()`);
    const near = (pt, t) => Math.hypot(pt.x - t.x, -pt.y - t.y) <= 1.5; // the hearth jump would be a chord between the exact two points
    for (const l of mixVisLines) {
      const jump = (near(l.start, xrScreen) && near(l.end, ogScreen)) || (near(l.start, ogScreen) && near(l.end, xrScreen));
      assert.ok(!jump, `MapLayer must not draw the XR (${xrScreen.x}, ${xrScreen.y}) -> OG inn hearth jump line (${l.start.x}, ${-l.start.y}) -> (${l.end.x}, ${-l.end.y})`);
    }
    const mlMixPins = s.inspectPins('maplayer').fontStrings.filter(f => /^[12]$/.test((f.text || '').trim())).map(f => f.text.trim());
    const pmMixPins = s.inspectPins('phonemap').fontStrings.filter(f => /^[12]$/.test((f.text || '').trim())).map(f => f.text.trim());
    assert.ok(mlMixPins.includes('1') && mlMixPins.includes('2'), `MapLayer pins 1,2 shown; got ${JSON.stringify(mlMixPins)}`);
    assert.ok(pmMixPins.includes('1') && pmMixPins.includes('2'), `PhoneMap pins 1,2 shown; got ${JSON.stringify(pmMixPins)}`);

    // 3) Same-continent Mage Teleport (Eastern Kingdoms 1415): SW -> [IF, MH]
    s.reset({
      faction: 'Alliance',
      class: 'MAGE',
      knownSpells: [3562],
      pos: { map: 0, x: A.SW.x, y: A.SW.y },
      knownTaxi: 'all',
      epochs: 'clear',
      worldMap: { shown: true, mapID: 1415 },
    });
    s.exec(`
      __jumpTp = nil
      Transit.MultiRoute.PlanAsync(${luaVal([A.IF, A.MH])}, { mode = "ordered" }, function(p) __jumpTp = p end)
    `);
    s.drainJobs();
    const tpLeg1 = s.json('__jumpTp.legs[1].it.legs');
    assert.ok(tpLeg1.some(l => l.mode === 'teleport' && l.from.map === 0 && l.to.map === 0), 'Alliance Mage leg 1 uses same-continent EK teleport');
    s.exec('Transit.Nav.FollowMulti(__jumpTp)');
    s.drainJobs();
    s.exec('Transit.MapLayer.Redraw()');
    const swScreen = s.json(`(function()
      local c = Transit.Catalog.MapCorners(1415)
      return { x = (${A.SW.y} - c.y0) / (c.y1 - c.y0) * 1002, y = (${A.SW.x} - c.x0) / (c.x1 - c.x0) * 668 }
    end)()`);
    const tpVisLines = s.inspectMapLines().filter(l => l.visible);
    assert.ok(tpVisLines.length > 0, 'non-jump ride sub-legs draw MapLayer lines on EK');
    for (const l of tpVisLines) {
      for (const pt of [l.start, l.end]) {
        const d = Math.hypot(pt.x - swScreen.x, -pt.y - swScreen.y);
        assert.ok(d > 80, `MapLayer line endpoint (${pt.x}, ${-pt.y}) must not originate at SW teleport jump (${swScreen.x}, ${swScreen.y})`);
      }
    }
    const ekPins = s.inspectPins('maplayer').fontStrings.filter(f => /^[12]$/.test((f.text || '').trim())).map(f => f.text.trim());
    assert.ok(ekPins.includes('1') && ekPins.includes('2'), `EK numbered pins 1,2 shown; got ${JSON.stringify(ekPins)}`);
    s.assertNoLuaErrors();
  });
});
