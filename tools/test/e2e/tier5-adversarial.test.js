'use strict';
// tools/test/e2e/tier5-adversarial.test.js - Tier 5 White-Box Adversarial Regression & Coverage Tests (17 tests; setup boilerplate on the
// session.js helpers, every private-state race assertion unchanged)

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
// E2E world sessions (tools/test/session.js); hosted (phone) tests skip when no iZeroth checkout is found
const { createE2ESession: createSession, FIXTURES, luaVal, NO_IZEROTH } = require('../session');

const A = FIXTURES.ALLIANCE;
const H = FIXTURES.HORDE;
const S = FIXTURES.SETS;

// Horde at the Orgrimmar flight master, every flight node known, epochs cleared (the common tier-5 start); `extra` overrides / adds
// session options (mode: 'hosted', bindLocation, hearthCooldown, worldMap ...). Sheet / trip setup: session.js planSheet / followSheet /
// planMulti / followMulti / startMulti / openApp.
const hordeOG = (extra = {}) => createSession(Object.assign({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' }, extra));

describe('Tier 5 — White-Box Adversarial Regression & Coverage', () => {
  test('T5-01 (Note b): Nav.NextStop() swaps trip.polys to polysByStop[idx] synchronously on "step"', { skip: NO_IZEROTH }, () => {
    const s = createSession({
      mode: 'hosted',
      faction: 'Horde',
      pos: { map: 1, x: H.OG_INN.x, y: H.OG_INN.y },
      knownTaxi: 'all',
      epochs: 'clear',
      worldMap: { shown: true, mapID: 1414 },
    });
    s.startMulti('__t501', [H.XR, H.RA]);
    s.exec('__script(iZeroth.AppButton("map"), "OnClick"); Transit.PhoneMap.Load("continent"); Transit.MapLayer.Redraw()');
    s.arriveAtStop(H.XR);
    s.exec(`
      __t501Step = nil
      Transit.Nav.On(function(ev, trip)
        if ev == "step" then
          local mlActive = {}
          for _, l in ipairs(__e2e_inspectMapLines()) do
            if l.visible and l.effectiveAlpha >= 0.85 and l.start then
              mlActive[#mlActive + 1] = l.start.x
            end
          end
          __t501Step = {
            isLeg1 = (trip.polys == trip.polysByStop[1]),
            isLeg2 = (trip.polys == trip.polysByStop[2]),
            firstActiveSX = mlActive[1],
          }
        end
      end)
      Transit.Nav.NextStop()
    `);
    const step = s.json('__t501Step');
    assert.equal(step.isLeg1, false, 'trip.polys must not remain leg 1 on "step"');
    assert.equal(step.isLeg2, true, 'trip.polys seeded from polysByStop[2] before "step"');
    assert.ok(step.firstActiveSX < 760, `MapLayer active leg 2 starts near Crossroads (<760), got ${step.firstActiveSX}`);
    s.drainJobs();
    s.assertNoLuaErrors();
  });

  test('T5-02 (Note c): Paused RouteSheet clears open & in-flight Suggest on pauseRefresh / SettingsChanged', { skip: NO_IZEROTH }, () => {
    const s = hordeOG({ mode: 'hosted', bindLocation: 'Undercity', hearthCooldown: { remaining: 0 } });
    s.exec(`__script(iZeroth.AppButton("transit"), "OnClick"); Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    s.waitForSheet();
    for (const stp of [H.UC, H.BB, H.GZ]) {
      s.exec(`Transit.RouteSheet.AddStop(${luaVal(stp)})`);
      s.waitForSheet();
    }
    s.followSheet();
    s.arriveAtStop(H.XR);
    s.exec('Transit.RouteSheet.ShowTrip(); __script(Transit.RouteSheet.SuggestButton(), "OnClick")');
    const sugBefore = s.waitForSheet();
    assert.ok(sugBefore.suggest && sugBefore.suggest.savedSeconds > 100);

    s.exec('Transit.Nav.Settings().useHearth = false; Transit.Nav.SettingsChanged()');
    s.advance(0.4);
    s.drainJobs();
    const afterRefresh = s.json('Transit.RouteSheet.State()');
    assert.equal(afterRefresh.suggest, undefined, 'stale Suggest bar cleared after pauseRefresh');
    assert.equal(afterRefresh.legs.some(l => l.mode === 'hearth'), false);
    s.exec('__script(Transit.RouteSheet.ApplySuggestButton(), "OnClick")');
    s.drainJobs();
    const afterApply = s.json(`(function()
      local t = Transit.Nav.Trip()
      for _, leg in ipairs(t.multi.legs) do
        for _, l in ipairs((leg.it and leg.it.legs) or {}) do
          if l.mode == "hearth" then return true end
        end
      end
      return false
    end)()`);
    assert.equal(afterApply, false, 'clicking disabled Apply does not inject banned hearth leg');

    // In-flight Suggest started just before SettingsChanged() is also invalidated
    s.exec(`
      Transit.Nav.Settings().useHearth = true
      Transit.Nav.SettingsChanged()
    `);
    s.advance(0.4);
    s.drainJobs();
    s.exec(`
      Transit.Jobs.sliceMs = 0.2
      Transit.Jobs.askedMs = 0.2
      __script(Transit.RouteSheet.SuggestButton(), "OnClick")
      __tick(0.05)
      Transit.Nav.Settings().useHearth = false
      Transit.Nav.SettingsChanged()
      Transit.Jobs.sliceMs = 250
      Transit.Jobs.askedMs = 250
    `);
    s.advance(0.4);
    s.drainJobs();
    const afterInFlight = s.json('Transit.RouteSheet.State()');
    assert.equal(afterInFlight.suggest, undefined, 'in-flight Suggest must not populate after SettingsChanged + pauseRefresh');
    s.assertNoLuaErrors();
  });

  test('T5-03: RemoveStop(1) en-route to Stop 1 of 2 transitions cleanly to Stop 2 without showing Stop 1 legs', () => {
    const s = createSession({
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
      worldMap: { shown: true, mapID: 1414 },
    });
    s.planSheet([H.XR, H.GZ]);
    s.followSheet();
    s.exec('Transit.RouteSheet.ShowTrip(); Transit.MapLayer.Redraw()');
    s.exec('__script(Transit.RouteSheet.RemoveStopButton(1), "OnClick")');
    const imm = s.json('Transit.RouteSheet.State()');
    assert.equal(imm.subtitle, 'to Gadgetzan');
    assert.ok(imm.loading === true || (imm.legs && imm.legs.some(l => /Gadgetzan/.test(l.to))),
      'must show loading or Gadgetzan legs, never Crossroads legs under Gadgetzan title');
    s.exec('Transit.MapLayer.Redraw()');
    s.advance(0.3);
    const finalSt = s.waitForSheet();
    assert.equal(finalSt.multi, false);
    assert.equal(finalSt.loading, false);
    assert.equal(finalSt.subtitle, 'to Gadgetzan');
    assert.ok(finalSt.legs.some(l => /Gadgetzan/.test(l.to)));
    s.assertNoLuaErrors();
  });

  test('T5-04: RouteSheet failedAt error reports absolute stop index when prefixEnd > 0', () => {
    const s = hordeOG();
    s.planSheet([H.XR, H.GZ]);
    s.followSheet();
    s.arriveAtStop(H.XR);
    s.exec('Transit.RouteSheet.ShowTrip()');
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(A.DN_PT)})`);
    const errSt = s.waitForSheet();
    assert.equal(errSt.stopCount, 3);
    assert.match(errSt.err || '', /Stop 3 unreachable/);
    s.assertNoLuaErrors();
  });

  test('T5-05: MultiRoute Hearthstone CD expiry mid-chain & PlanAsync coroutine supercession', () => {
    const s = createSession({
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      bindLocation: 'Undercity',
      hearthCooldown: { remaining: 100 },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    const out = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(H.GZ)})
      local plan = Transit.MultiRoute.SolveAndChain(TransitGraph, ctx, ${luaVal([H.GZ, H.UC])}, { mode = "fastest", fixedEnd = false })
      return { order = plan.order, l1H = plan.legs[1].usedHearth, l2H = plan.legs[2].usedHearth, complete = plan.complete }
    end)()`);
    assert.equal(out.complete, true);
    assert.deepEqual(out.order, [1, 2]);
    assert.equal(out.l1H, false);
    assert.equal(out.l2H, true, '100s hearth CD expires during leg 1 (~380s) and is used on leg 2');

    s.exec(`
      Transit.Jobs.sliceMs = 0.2
      Transit.Jobs.askedMs = 0.2
      __t5Sup1 = false
      __t5Sup2 = nil
      Transit.MultiRoute.PlanAsync(${luaVal(S.H6.stops)}, { mode = "fastest" }, function() __t5Sup1 = true end)
      __tick(0.05)
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ])}, { mode = "fastest" }, function(p) __t5Sup2 = p and p.complete end)
      Transit.Jobs.sliceMs = 250
      Transit.Jobs.askedMs = 250
    `);
    s.drainJobs();
    const sup = s.json('{ sup1 = __t5Sup1, sup2 = __t5Sup2 }');
    assert.equal(sup.sup1, false, 'superseded PlanAsync callback not invoked');
    assert.equal(sup.sup2, true, 'superseding PlanAsync completes');
    s.assertNoLuaErrors();
  });

  test('T5-06: Corpse non-ghost PLAYER_ALIVE while paused + Palette.OpenPick empty Nearby/search + NextStop at N', () => {
    const s = hordeOG();
    s.startMulti('__t5c', [H.XR, H.GZ]);
    s.arriveAtStop(H.XR);
    s.setGhost(true, { map: 1, x: H.XR.x + 80, y: H.XR.y });
    s.exec('__fire("PLAYER_ALIVE")');
    s.advance(1.6);
    s.drainJobs();
    assert.equal(s.json('Transit.Nav.Trip().dest.corpse'), true);
    s.setPos(1, H.XR.x + 80, H.XR.y);
    s.setGhost(false);
    s.exec('__fire("PLAYER_ALIVE")');
    s.advance(2.0);
    s.drainJobs();
    const res = s.json('{ idx = Transit.Nav.Trip().stopIdx, paused = Transit.Nav.Trip().pausedAtStop, n = #Transit.Nav.Trip().stops }');
    assert.deepEqual(res, { idx: 1, paused: true, n: 2 });

    // NextStop at final stop returns false safely
    s.exec('Transit.Nav.NextStop()');
    s.drainJobs();
    assert.equal(s.json('Transit.Nav.NextStop()'), false);
    s.exec('Transit.Nav.Stop()');

    // Palette.OpenPick unmatched search Enter + empty Nearby tile restores RouteSheet via onCancel
    s.planSheet([H.XR]);
    s.exec('__script(Transit.RouteSheet.AddStopButton(), "OnClick")');
    s.advance(0.2);
    s.exec('local eb = Transit.Palette.Edit(); eb:SetText("zzzzzzzz"); __script(eb, "OnTextChanged", true); __script(eb, "OnEnterPressed")');
    s.advance(0.2);
    assert.equal(s.json('Transit.Palette.IsPickMode()'), true);
    s.exec(`
      Transit.Catalog.NearestFlightMasters = function() return {} end
      local eb = Transit.Palette.Edit()
      eb:SetText(""); __script(eb, "OnTextChanged", true)
      __script(Transit.Palette.NearbyTile(1), "OnClick")
    `);
    s.drainJobs();
    s.advance(0.2);
    assert.equal(s.json('Transit.Palette.IsShown()'), false);
    assert.equal(s.json('Transit.RouteSheet.IsShown()'), true);
    s.assertNoLuaErrors();
  });

  test('T5-07: UpdateMultiStops not-destSame polys swap + MapLayer/PhoneMap nil-res guard + n=0/n=1 Mode 2 fixedEnd + hosted W=280 6-stop ContentHeight', { skip: NO_IZEROTH }, () => {
    // 1) UpdateMultiStops not-destSame polys swap & #raw == 1 MapLayer/PhoneMap nil-res guard
    const sMap = createSession({
      mode: 'hosted',
      faction: 'Horde',
      pos: { map: 1, x: H.OG_INN.x, y: H.OG_INN.y },
      knownTaxi: 'all',
      epochs: 'clear',
      worldMap: { shown: true, mapID: 1414 },
    });
    sMap.exec(`
      __t507 = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ])}, { mode = "ordered" }, function(p) __t507 = p end)
    `);
    sMap.drainJobs();
    sMap.exec('Transit.Nav.FollowMulti(__t507)');
    sMap.drainJobs();
    sMap.exec('__script(iZeroth.AppButton("map"), "OnClick"); Transit.PhoneMap.Load("continent"); Transit.MapLayer.Redraw()');

    // Reorder [XR, GZ] -> [GZ, XR] via MoveDownButton(1) (calls UpdateMultiStops with multiPlan)
    sMap.exec(`
      __oldPolys = Transit.Nav.Trip().polys
      local origUpdate = Transit.Nav.UpdateMultiStops
      __midMulti = nil
      Transit.Nav.UpdateMultiStops = function(...)
        local r = origUpdate(...)
        __midMulti = {
          destKey = r and r.dest and r.dest.key,
          polysIsOld = (r and r.polys == __oldPolys),
          polysNil = (r and r.polys == nil),
        }
        Transit.MapLayer.Redraw()
        Transit.PhoneMap.Redraw()
        Transit.Nav.UpdateMultiStops = origUpdate
        return r
      end
      Transit.RouteSheet.ShowTrip()
      __script(Transit.RouteSheet.MoveDownButton(1), "OnClick")
    `);
    sMap.waitForSheet();
    const midMulti = sMap.json('__midMulti');
    assert.equal(midMulti.destKey, H.GZ.key);
    assert.equal(midMulti.polysIsOld, false, 'trip.polys must not retain old stop polylines on #raw>=2 UpdateMultiStops');
    assert.equal(midMulti.polysNil, true, 'trip.polys cleared until computePolys completes for new leg');
    assert.equal(sMap.json('Transit.Nav.Trip().polys ~= __oldPolys'), true);

    // Downgrade #raw == 1 with not destSame: trip.polys and trip.res nil during async replan, MapLayer/PhoneMap/onUpdate safe
    sMap.exec(`
      Transit.Nav.UpdateMultiStops(${luaVal([H.XR])}, nil, nil, nil)
      __midSingle = {
        destKey = Transit.Nav.Trip().dest.key,
        polysNil = (Transit.Nav.Trip().polys == nil),
        resNil = (Transit.Nav.Trip().res == nil),
      }
      Transit.MapLayer.Redraw()
      Transit.PhoneMap.Redraw()
      __mlBeforeDrain = Transit.MapLayer.State().lines
      __pmBeforeDrain = Transit.PhoneMap.State().lines
    `);
    const midSingle = sMap.json('{ s = __midSingle, ml = __mlBeforeDrain, pm = __pmBeforeDrain }');
    assert.equal(midSingle.s.destKey, H.XR.key);
    assert.equal(midSingle.s.polysNil, true);
    assert.equal(midSingle.s.resNil, true);
    assert.equal(midSingle.ml, 0);
    assert.equal(midSingle.pm, 0);
    sMap.advance(0.3);
    sMap.drainJobs();
    sMap.exec('Transit.MapLayer.Redraw(); Transit.PhoneMap.Redraw()');
    assert.ok(sMap.json('Transit.Nav.Trip().res and Transit.Nav.Trip().res.best') !== null);
    assert.ok(sMap.json('Transit.MapLayer.State().lines') > 0);
    assert.ok(sMap.json('Transit.PhoneMap.State().lines') > 0);
    sMap.assertNoLuaErrors();

    // 2) n=0 and n=1 Mode 2 fixedEnd=true
    const edge = sMap.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(H.XR)})
      local p0 = Transit.MultiRoute.SolveAndChain(TransitGraph, ctx, {}, { mode = "fastest", fixedEnd = true })
      local p1 = Transit.MultiRoute.SolveAndChain(TransitGraph, ctx, ${luaVal([H.XR])}, { mode = "fastest", fixedEnd = true })
      return {
        c0 = p0.complete, t0 = p0.totalSeconds, n0 = #p0.stops, l0 = #p0.legs,
        c1 = p1.complete, t1 = p1.totalSeconds, n1 = #p1.stops, l1 = #p1.legs, k1 = p1.stops[1] and p1.stops[1].key,
      }
    end)()`);
    assert.equal(edge.c0, true);
    assert.equal(edge.t0, 0);
    assert.equal(edge.n0, 0);
    assert.equal(edge.l0, 0);
    assert.equal(edge.c1, true);
    assert.ok(edge.t1 > 0);
    assert.equal(edge.n1, 1);
    assert.equal(edge.l1, 1);
    assert.equal(edge.k1, H.XR.key);

    // 3) Hosted W=280 6-stop ContentHeight
    sMap.exec('Transit.Nav.Stop()');
    sMap.exec(`__script(iZeroth.AppButton("transit"), "OnClick"); Transit.RouteSheet.PlanTo(${luaVal(S.H6.stops[0])})`);
    sMap.waitForSheet();
    for (const stp of S.H6.stops.slice(1)) {
      sMap.exec(`Transit.RouteSheet.AddStop(${luaVal(stp)})`);
      sMap.waitForSheet();
    }
    const h6 = sMap.json('{ hosted = Transit.RouteSheet.Hosted(), ch = Transit.RouteSheet.ContentHeight(), st = Transit.RouteSheet.State() }');
    assert.equal(h6.hosted, true);
    assert.equal(h6.st.stopCount, 6);
    assert.ok(h6.ch > 1000, `hosted W=280 6-stop ContentHeight must exceed 1000px for scroller, got ${h6.ch}`);
    assert.ok(h6.st.stops.length >= 12, `6-stop stitched timeline must show >= 12 rows, got ${h6.st.stops.length}`);
    sMap.assertNoLuaErrors();
  });

  test('T5-08: Hosted Phone Settings Use hearthstone toggle re-plans pre-Follow (single & Mode 2) and re-optimizes active en-route Mode 2 (with & without RouteSheet)', { skip: NO_IZEROTH }, () => {
    // 1) Pre-Follow (Nav.Trip() == nil) Mode 2 "fastest" on [H.UC, H.BB, H.GZ] + single-stop pre-Follow
    const sPre = hordeOG({ mode: 'hosted', bindLocation: 'Undercity', hearthCooldown: { remaining: 0 } });
    sPre.exec(`__script(iZeroth.AppButton("transit"), "OnClick"); Transit.RouteSheet.PlanTo(${luaVal(H.UC)})`);
    const singleBefore = sPre.waitForSheet();
    assert.equal(singleBefore.legs.some(l => l.mode === 'hearth'), true, 'single-stop pre-Follow uses hearthstone');
    sPre.exec(`
      local st = iZeroth.GetApp("transit").settings[1]
      assert(st[1] == "Use hearthstone")
      st[3](false)
    `);
    const singleAfter = sPre.waitForSheet();
    assert.equal(sPre.json('Transit.Nav.Settings().useHearth'), false);
    assert.equal(singleAfter.legs.some(l => l.mode === 'hearth'), false, 'single-stop pre-Follow drops hearthstone on Phone settings toggle');

    // Toggle back ON, upgrade to Mode 2 "fastest" on [H.UC, H.BB, H.GZ]
    sPre.exec('iZeroth.GetApp("transit").settings[1][3](true)');
    sPre.waitForSheet();
    sPre.exec(`Transit.RouteSheet.AddStop(${luaVal(H.BB)})`);
    sPre.waitForSheet();
    sPre.exec(`Transit.RouteSheet.AddStop(${luaVal(H.GZ)})`);
    sPre.waitForSheet();
    sPre.exec('__script(Transit.RouteSheet.ModeButton(), "OnClick")');
    const preFastBefore = sPre.waitForSheet();
    assert.equal(sPre.json('Transit.Nav.Trip()'), null);
    assert.equal(preFastBefore.mode, 'fastest');
    assert.deepEqual(preFastBefore.stopKeys, S.HEARTH_FLIP.readyOrderKeys);
    assert.equal(preFastBefore.legs.some(l => l.mode === 'hearth'), true);

    sPre.exec('iZeroth.GetApp("transit").settings[1][3](false)');
    const preFastAfter = sPre.waitForSheet();
    assert.deepEqual(preFastAfter.stopKeys, S.HEARTH_FLIP.cdOrderKeys);
    assert.equal(preFastAfter.legs.some(l => l.mode === 'hearth'), false);
    assert.ok(preFastAfter.seconds > preFastBefore.seconds);
    sPre.assertNoLuaErrors();

    // 2) Active en-route (pausedAtStop == false) Mode 2 "fastest" on [H.XR, H.UC, H.BB, H.GZ] WITH RouteSheet view
    const sLive = hordeOG({ mode: 'hosted', bindLocation: 'Undercity', hearthCooldown: { remaining: 0 } });
    sLive.exec(`__script(iZeroth.AppButton("transit"), "OnClick"); Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    sLive.waitForSheet();
    for (const stp of [H.UC, H.BB, H.GZ]) {
      sLive.exec(`Transit.RouteSheet.AddStop(${luaVal(stp)})`);
      sLive.waitForSheet();
    }
    sLive.exec('__script(Transit.RouteSheet.ModeButton(), "OnClick")');
    sLive.waitForSheet();
    sLive.exec('__script(Transit.RouteSheet.FollowButton(), "OnClick")');
    sLive.drainJobs();
    const liveBefore = sLive.json(`(function()
      local t = Transit.Nav.Trip()
      local hasH = false
      for _, leg in ipairs(t.multi.legs) do
        for _, l in ipairs((leg.it and leg.it.legs) or {}) do
          if l.mode == "hearth" then hasH = true end
        end
      end
      local keys = {}
      for i, stp in ipairs(t.stops) do keys[i] = stp.key end
      return { paused = t.pausedAtStop, hasH = hasH, keys = keys }
    end)()`);
    assert.equal(liveBefore.paused, false);
    assert.equal(liveBefore.hasH, true);

    sLive.exec('iZeroth.GetApp("transit").settings[1][3](false)');
    sLive.advance(0.6);
    sLive.drainJobs();
    const liveAfter = sLive.json(`(function()
      local t = Transit.Nav.Trip()
      local hasH = false
      for _, leg in ipairs(t.multi.legs) do
        for _, l in ipairs((leg.it and leg.it.legs) or {}) do
          if l.mode == "hearth" then hasH = true end
        end
      end
      local keys = {}
      for i, stp in ipairs(t.stops) do keys[i] = stp.key end
      return {
        hasH = hasH,
        keys = keys,
        sheet = Transit.RouteSheet.State(),
      }
    end)()`);
    assert.equal(liveAfter.hasH, false, 'Nav.Trip().multi.legs must drop hearthstone');
    assert.equal(liveAfter.sheet.legs.some(l => l.mode === 'hearth'), false, 'RouteSheet legs must drop hearthstone');
    assert.notDeepEqual(liveAfter.keys, liveBefore.keys, 'Mode 2 re-optimizes remaining stops order');
    assert.deepEqual(liveAfter.sheet.stopKeys, liveAfter.keys);
    sLive.assertNoLuaErrors();

    // 3) Active en-route Mode 2 "fastest" WITHOUT RouteSheet view (Core/Main.lua Nav.SettingsChanged fallback)
    sLive.exec(`
      Transit.Nav.Stop()
      Transit.RouteSheet.Clear()
      Transit.Nav.Settings().useHearth = true
      __t508NoSheet = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.UC, H.BB, H.GZ])}, { mode = "fastest" }, function(p) __t508NoSheet = p end)
    `);
    sLive.drainJobs();
    sLive.exec('Transit.Nav.FollowMulti(__t508NoSheet)');
    sLive.drainJobs();
    const noSheetBefore = sLive.json(`(function()
      local t = Transit.Nav.Trip()
      local keys = {}
      for i, stp in ipairs(t.stops) do keys[i] = stp.key end
      return { hasView = Transit.RouteSheet.HasView(), keys = keys }
    end)()`);
    assert.equal(noSheetBefore.hasView, false);

    sLive.exec('iZeroth.GetApp("transit").settings[1][3](false)');
    sLive.advance(0.6);
    sLive.drainJobs();
    const noSheetAfter = sLive.json(`(function()
      local t = Transit.Nav.Trip()
      local hasH = false
      for _, leg in ipairs(t.multi.legs) do
        for _, l in ipairs((leg.it and leg.it.legs) or {}) do
          if l.mode == "hearth" then hasH = true end
        end
      end
      local keys = {}
      for i, stp in ipairs(t.stops) do keys[i] = stp.key end
      return { hasH = hasH, keys = keys }
    end)()`);
    assert.equal(noSheetAfter.hasH, false, 'Nav.SettingsChanged re-optimizes Mode 2 even without RouteSheet view');
    assert.notDeepEqual(noSheetAfter.keys, noSheetBefore.keys);
    sLive.assertNoLuaErrors();
  });

  test('T5-09: Active single-stop RouteSheet AddStop(unreachable) and in-flight AddStop survive single-stop replan without clobbering view.multi', () => {
    const s = hordeOG();
    s.planSheet([H.XR]);
    s.followSheet();
    s.exec('Transit.RouteSheet.ShowTrip()');

    // 1) AddStop(unreachable) survives natural 30s single-stop replan()
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(A.DN_PT)})`);
    const errSt = s.waitForSheet();
    assert.equal(errSt.multi, true);
    assert.equal(errSt.stopCount, 2);
    assert.equal(errSt.err, 'Stop 2 unreachable');

    s.advance(30.5);
    s.drainJobs();
    const afterReplan = s.json('Transit.RouteSheet.State()');
    assert.equal(afterReplan.multi, true, 'natural 30s single-stop replan must not clobber view.multi');
    assert.equal(afterReplan.stopCount, 2);
    assert.equal(afterReplan.err, 'Stop 2 unreachable');

    // 2) In-flight AddStop(H.GZ) survives "replan" event without reverting to single-stop
    s.exec(`
      Transit.RouteSheet.ShowTrip()
      Transit.Jobs.sliceMs = 0.2
      Transit.Jobs.askedMs = 0.2
      Transit.RouteSheet.AddStop(${luaVal(H.GZ)})
      __tick(0.05)
      __inFlight = Transit.RouteSheet.State()
      Transit.Nav.Notify("replan", Transit.Nav.Trip())
      __afterEv = Transit.RouteSheet.State()
      Transit.Jobs.sliceMs = 250
      Transit.Jobs.askedMs = 250
    `);
    const mid = s.json('{ inFlight = __inFlight, afterEv = __afterEv }');
    assert.equal(mid.inFlight.multi, true);
    assert.equal(mid.inFlight.loading, true);
    assert.equal(mid.afterEv.multi, true, 'in-flight AddStop must remain multi=true across single-stop "replan"');
    assert.equal(mid.afterEv.loading, true);

    const done = s.waitForSheet();
    assert.equal(done.multi, true);
    assert.equal(done.loading, false);
    assert.equal(done.stopCount, 2);
    assert.equal(done.stopKeys[1], H.GZ.key);
    assert.equal(s.json('Transit.Nav.Trip().stops[1].name'), H.XR.name);
    s.assertNoLuaErrors();
  });

  test('T5-10: _needsReplan bounded retry vs unreachable spam + paused Floating settingsChanged emits single refresh', () => {
    const s = hordeOG({ bindLocation: 'Undercity', hearthCooldown: { remaining: 0 } });

    // 1) Unreachable #raw == 1 downgrade must NOT spin Router.Plan 4Hz
    s.startMulti('__mp10', [H.XR, H.GZ]);
    s.exec(`
      __planCalls = 0
      __origPlan10 = Transit.Router.Plan
      Transit.Router.Plan = function(...)
        __planCalls = __planCalls + 1
        return __origPlan10(...)
      end
      Transit.Nav.UpdateMultiStops(${luaVal([A.DN_PT])}, nil, nil, nil)
    `);
    s.drainJobs();
    s.advance(2.0);
    s.drainJobs();
    s.exec(`
      __needsFlag = Transit.Nav.Trip()._needsReplan
      Transit.Router.Plan = __origPlan10
    `);
    const unreach = s.json('{ calls = __planCalls, needs = __needsFlag }');
    assert.ok(unreach.calls <= 2, `expected bounded replan (<=2 calls over 2.0s), got ${unreach.calls}`);
    assert.equal(unreach.needs, undefined, '_needsReplan cleared once Router.Plan ran');

    // 2) Superseded replan() keeps _needsReplan=true and self-heals on next onUpdate
    s.exec(`
      Transit.Nav.FollowMulti(__mp10)
    `);
    s.drainJobs();
    s.exec(`
      Transit.Nav.UpdateMultiStops(${luaVal([H.RA])}, nil, nil, nil)
      -- Immediately supersede replan()'s foreground job before Router.Plan runs
      Transit.Jobs.Foreground("plan", function() end)
      __needsBeforeHeal = Transit.Nav.Trip()._needsReplan
      __resBeforeHeal = Transit.Nav.Trip().res ~= nil
    `);
    assert.equal(s.json('__needsBeforeHeal'), true);
    assert.equal(s.json('__resBeforeHeal'), false);
    s.advance(0.3);
    s.drainJobs();
    const healed = s.json('{ needs = Transit.Nav.Trip()._needsReplan, hasRes = (Transit.Nav.Trip().res and Transit.Nav.Trip().res.best ~= nil), destKey = Transit.Nav.Trip().dest.key }');
    assert.equal(healed.needs, undefined);
    assert.equal(healed.hasRes, true);
    assert.equal(healed.destKey, H.RA.key);
    s.exec('Transit.Nav.Stop()');

    // 3) Floating settingsChanged() while pausedAtStop == true emits only 1 "refresh" event (no duplicate pauseRefresh)
    s.planSheet([H.XR]);
    for (const stp of [H.UC, H.BB, H.GZ]) {
      s.exec(`Transit.RouteSheet.AddStop(${luaVal(stp)})`);
      s.waitForSheet();
    }
    s.followSheet();
    s.arriveAtStop(H.XR);
    s.exec(`
      Transit.RouteSheet.ShowTrip()
      __refreshCount = 0
      Transit.Nav.On(function(ev)
        if ev == "refresh" then __refreshCount = __refreshCount + 1 end
      end)
      __script(Transit.RouteSheet.StopButton(), "OnClick")
    `);
    s.advance(0.2);
    s.exec(`
      local t = Transit.RouteSheet.SettingToggle("useHearth")
      assert(t and t.text and t.text:GetText() == "Use hearthstone", "SettingToggle(useHearth) is the Use hearthstone switch")
      __script(t, "OnClick")
    `);
    s.advance(1.0);
    s.drainJobs();
    const flt = s.json(`(function()
      local t = Transit.Nav.Trip()
      local hasH = false
      for _, leg in ipairs(t.multi.legs) do
        for _, l in ipairs((leg.it and leg.it.legs) or {}) do
          if l.mode == "hearth" then hasH = true end
        end
      end
      return { refreshes = __refreshCount, hasH = hasH, lr = t.lastRefresh, now = Transit.State.Now() }
    end)()`);
    assert.equal(flt.refreshes, 1, `Floating settingsChanged while paused must emit exactly 1 refresh, got ${flt.refreshes}`);
    assert.equal(flt.hasH, false);
    assert.ok(flt.now - flt.lr < 5, 'lastRefresh must be updated to State.Now()');
    s.assertNoLuaErrors();
  });

  test('T5-11: Non-owned RouteSheet preview survives Mode 2 SettingsChanged without Jobs.Foreground collision + RemoveStop(1) 2->1 onto unreachable clears awaitingSingleReplan', { skip: NO_IZEROTH }, () => {
    // 1) Active en-route Mode 2 "fastest" trip + non-owned RouteSheet preview PlanTo(H.UC) (and non-owned multi-stop preview)
    const s = hordeOG({ mode: 'hosted', bindLocation: 'Undercity', hearthCooldown: { remaining: 0 } });
    s.startMulti('__t511', [H.XR, H.UC, H.BB, H.GZ], 'fastest');

    // Open a non-owned single-stop preview (view.trip == nil)
    s.exec(`__script(iZeroth.AppButton("transit"), "OnClick"); Transit.RouteSheet.PlanTo(${luaVal(H.UC)})`);
    const prevBefore = s.waitForSheet();
    assert.equal(prevBefore.loading, false);
    assert.equal(prevBefore.multi, false);
    assert.equal(prevBefore.subtitle, 'to Undercity');
    assert.equal(prevBefore.legs.some(l => l.mode === 'hearth'), true);

    const tripBefore = s.json(`(function()
      local t = Transit.Nav.Trip()
      local keys = {}
      for i, stp in ipairs(t.stops) do keys[i] = stp.key end
      return { keys = keys, dest = t.dest.key }
    end)()`);

    // Toggle Phone Settings "Use hearthstone" OFF
    s.exec('iZeroth.GetApp("transit").settings[1][3](false)');
    s.advance(0.6);
    s.drainJobs();

    const afterSinglePreview = s.json(`(function()
      local t = Transit.Nav.Trip()
      local hasH = false
      for _, leg in ipairs(t.multi.legs) do
        for _, l in ipairs((leg.it and leg.it.legs) or {}) do
          if l.mode == "hearth" then hasH = true end
        end
      end
      local keys = {}
      for i, stp in ipairs(t.stops) do keys[i] = stp.key end
      return {
        fgBusy = Transit.Jobs.ForegroundBusy(),
        tripH = hasH,
        keys = keys,
        dest = t.dest.key,
        hasPolys = t.polys ~= nil,
        sheet = Transit.RouteSheet.State(),
      }
    end)()`);
    assert.equal(afterSinglePreview.fgBusy, false);
    assert.equal(afterSinglePreview.sheet.loading, false, 'non-owned single-stop preview must not wedge at loading=true');
    assert.equal(afterSinglePreview.sheet.subtitle, 'to Undercity');
    assert.ok(afterSinglePreview.sheet.legs.length > 0);
    assert.equal(afterSinglePreview.sheet.legs.some(l => l.mode === 'hearth'), false, 'RouteSheet preview drops hearth leg');
    assert.equal(afterSinglePreview.tripH, false, 'Nav.Trip().multi.legs drops hearth leg');
    assert.notDeepEqual(afterSinglePreview.keys, tripBefore.keys, 'Mode 2 re-orders active trip');
    assert.equal(afterSinglePreview.dest, afterSinglePreview.keys[0]);
    assert.equal(afterSinglePreview.hasPolys, true, 'active leg polylines rebuilt without being overwritten');
    s.assertNoLuaErrors();

    // Non-owned multi-stop preview (view.trip == nil, view.multi == true) when Use hearthstone flips OFF
    s.exec(`
      Transit.Nav.Stop()
      Transit.Nav.Settings().useHearth = true
      Transit.RouteSheet.PlanTo(${luaVal(H.UC)})
    `);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.BB)})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.GZ)})`);
    s.waitForSheet();
    s.startMulti('__t511b', [H.XR, H.UC, H.BB, H.GZ], 'fastest');
    assert.equal(s.json('Transit.UI.SheetOwnsTrip(Transit.Nav.Trip())'), false);
    s.exec('iZeroth.GetApp("transit").settings[1][3](false)');
    s.advance(0.6);
    s.drainJobs();
    const afterMultiPreview = s.json(`(function()
      local t = Transit.Nav.Trip()
      local hasH = false
      for _, leg in ipairs(t.multi.legs) do
        for _, l in ipairs((leg.it and leg.it.legs) or {}) do
          if l.mode == "hearth" then hasH = true end
        end
      end
      return { tripH = hasH, sheet = Transit.RouteSheet.State(), fgBusy = Transit.Jobs.ForegroundBusy() }
    end)()`);
    assert.equal(afterMultiPreview.fgBusy, false);
    assert.equal(afterMultiPreview.sheet.loading, false, 'non-owned multi-stop preview must finish cleanly');
    assert.equal(afterMultiPreview.sheet.multi, true);
    assert.equal(afterMultiPreview.sheet.legs.some(l => l.mode === 'hearth'), false);
    assert.equal(afterMultiPreview.tripH, false);
    s.assertNoLuaErrors();

    // 2) Active single-stop H.XR + RouteSheet.ShowTrip() + AddStop(A.DN_PT) -> RemoveStopButton(1) (2->1 onto unreachable A.DN_PT)
    s.reset({
      mode: 'floating',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.planSheet([H.XR]);
    s.followSheet();
    s.exec('Transit.RouteSheet.ShowTrip()');
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(A.DN_PT)})`);
    const addErr = s.waitForSheet();
    assert.equal(addErr.stopCount, 2);
    assert.equal(addErr.err, 'Stop 2 unreachable');

    s.exec('__script(Transit.RouteSheet.RemoveStopButton(1), "OnClick")');
    s.drainJobs();
    s.advance(0.3);
    s.drainJobs();
    const afterDowngrade = s.json(`{
      fgBusy = Transit.Jobs.ForegroundBusy(),
      sheet = Transit.RouteSheet.State(),
      trip = Transit.Nav.Trip() and { dest = Transit.Nav.Trip().dest.key, hasRes = (Transit.Nav.Trip().res ~= nil), needs = Transit.Nav.Trip()._needsReplan },
    }`);
    assert.equal(afterDowngrade.fgBusy, false);
    assert.equal(afterDowngrade.sheet.loading, false, 'RemoveStop 2->1 onto unreachable must clear loading/awaitingSingleReplan');
    assert.equal(afterDowngrade.sheet.multi, false);
    assert.equal(afterDowngrade.sheet.subtitle, 'to Darnassus portal');
    assert.equal(afterDowngrade.sheet.err, 'No way found');
    assert.equal(afterDowngrade.sheet.headline, 'No route');
    assert.equal(afterDowngrade.trip.dest, A.DN_PT.key);
    assert.equal(afterDowngrade.trip.hasRes, false);
    assert.equal(afterDowngrade.trip.needs, undefined);
    s.assertNoLuaErrors();
  });

  test('T5-12: Pin/Mode guard on unreachable views, single-stop replan_failed recovery, and arrived() preserving pending settings refresh', { skip: NO_IZEROTH }, () => {
    // 1) PinButton & ModeButton must not push failed/incomplete views into Nav.Trip() or wipe view.err
    const s = hordeOG();

    // 1a) Single-stop active H.XR + AddStop(A.DN_PT) -> PinButton() leaves Nav.Trip() single-stop
    s.planSheet([H.XR]);
    s.followSheet();
    s.exec('Transit.RouteSheet.ShowTrip()');
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(A.DN_PT)})`);
    const err1 = s.waitForSheet();
    assert.equal(err1.err, 'Stop 2 unreachable');

    s.exec('__script(Transit.RouteSheet.PinButton(), "OnClick")');
    const pin1 = s.json(`{
      sheet = Transit.RouteSheet.State(),
      followAlpha = Transit.RouteSheet.FollowButton():GetAlpha(),
      trip = Transit.Nav.Trip() and {
        destName = Transit.Nav.Trip().dest and Transit.Nav.Trip().dest.name,
        hasStops = (Transit.Nav.Trip().stops ~= nil),
        hasMulti = (Transit.Nav.Trip().multi ~= nil),
      },
    }`);
    assert.equal(pin1.sheet.err, 'Stop 2 unreachable');
    assert.ok(pin1.followAlpha < 1, 'FollowButton stays disabled on error');
    assert.equal(pin1.trip.destName, H.XR.name);
    assert.equal(pin1.trip.hasStops, false);
    assert.equal(pin1.trip.hasMulti, false);
    s.exec('Transit.Nav.Stop()');

    // 1b) Active 2-stop [H.XR, H.GZ] + AddStop(A.DN_PT) -> PinButton() & ModeButton() ("fastest"->"ordered") keep trip at 2 stops
    s.planSheet([H.XR, H.GZ]);
    s.followSheet();
    s.exec('Transit.RouteSheet.ShowTrip()');
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(A.DN_PT)})`);
    const err2 = s.waitForSheet();
    assert.equal(err2.err, 'Stop 3 unreachable');

    s.exec('__script(Transit.RouteSheet.PinButton(), "OnClick")');
    const afterPin2 = s.json(`(function()
      local t = Transit.Nav.Trip()
      local keys, legDests = {}, {}
      for i, stp in ipairs(t.stops or {}) do keys[i] = stp.key end
      for i, leg in ipairs((t.multi and t.multi.legs) or {}) do legDests[i] = leg.dest and leg.dest.key end
      return {
        sheet = Transit.RouteSheet.State(),
        followAlpha = Transit.RouteSheet.FollowButton():GetAlpha(),
        keys = keys,
        legDests = legDests,
      }
    end)()`);
    assert.equal(afterPin2.sheet.err, 'Stop 3 unreachable');
    assert.ok(afterPin2.followAlpha < 1);
    assert.deepEqual(afterPin2.keys, [H.XR.key, H.GZ.key]);
    assert.deepEqual(afterPin2.legDests, [H.XR.key, H.GZ.key]);

    // Switch Ordered -> Fastest (still unreachable) -> Ordered
    s.exec('__script(Transit.RouteSheet.ModeButton(), "OnClick")');
    const fastErr = s.waitForSheet();
    assert.equal(fastErr.mode, 'fastest');
    assert.equal(fastErr.err, 'Stop 3 unreachable');

    s.exec('__script(Transit.RouteSheet.ModeButton(), "OnClick")');
    const afterMode2 = s.json(`(function()
      local t = Transit.Nav.Trip()
      local keys, legDests = {}, {}
      for i, stp in ipairs(t.stops or {}) do keys[i] = stp.key end
      for i, leg in ipairs((t.multi and t.multi.legs) or {}) do legDests[i] = leg.dest and leg.dest.key end
      return {
        sheet = Transit.RouteSheet.State(),
        followAlpha = Transit.RouteSheet.FollowButton():GetAlpha(),
        keys = keys,
        legDests = legDests,
        mode = t.mode,
      }
    end)()`);
    assert.equal(afterMode2.sheet.mode, 'ordered');
    assert.equal(afterMode2.sheet.err, 'Stop 3 unreachable');
    assert.ok(afterMode2.followAlpha < 1);
    assert.deepEqual(afterMode2.keys, [H.XR.key, H.GZ.key]);
    assert.deepEqual(afterMode2.legDests, [H.XR.key, H.GZ.key]);
    assert.equal(afterMode2.mode, 'ordered');
    s.assertNoLuaErrors();

    // 2) Single-stop view.err = "No way found" after "replan_failed" clears when subsequent "replan" succeeds
    s.reset({
      mode: 'floating',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.planSheet([H.XR, H.GZ]);
    s.followSheet();
    s.exec('Transit.RouteSheet.ShowTrip(); __mock.inst = nil');
    s.exec('__script(Transit.RouteSheet.RemoveStopButton(1), "OnClick")');
    s.drainJobs();
    s.advance(0.3);
    s.drainJobs();
    const afterFail = s.json('Transit.RouteSheet.State()');
    assert.equal(afterFail.multi, false);
    assert.equal(afterFail.loading, false);
    assert.equal(afterFail.err, 'No way found');
    assert.equal(afterFail.headline, 'No route');

    s.exec('__mock.inst = 1');
    s.advance(31);
    s.drainJobs();
    const afterRecover = s.json('{ sheet = Transit.RouteSheet.State(), pill = Transit.Pill.State() }');
    assert.equal(afterRecover.sheet.err, undefined, 'view.err must clear after subsequent replan succeeds');
    assert.equal(afterRecover.sheet.loading, false);
    assert.equal(afterRecover.sheet.subtitle, 'to Gadgetzan');
    assert.notEqual(afterRecover.sheet.headline, 'No route');
    assert.ok(afterRecover.sheet.legs && afterRecover.sheet.legs.some(l => /Gadgetzan/.test(l.to)));
    assert.equal(afterRecover.pill.shown, true);
    s.assertNoLuaErrors();

    // 3) arrived() cancelling in-flight Nav.SettingsChanged() MR.PlanAsync preserves pending pauseRefresh
    s.reset({
      mode: 'hosted',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      bindLocation: 'Undercity',
      hearthCooldown: { remaining: 0 },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.startMulti('__t512', [H.XR, H.UC, H.BB, H.GZ], 'fastest');
    const beforeArr = s.json(`(function()
      local t = Transit.Nav.Trip()
      local hasH = false
      for _, leg in ipairs(t.multi.legs) do
        for _, l in ipairs((leg.it and leg.it.legs) or {}) do
          if l.mode == "hearth" then hasH = true end
        end
      end
      return { hasH = hasH, sheetOwns = Transit.UI.SheetOwnsTrip(t) }
    end)()`);
    assert.equal(beforeArr.hasH, true);
    assert.equal(beforeArr.sheetOwns, false);

    s.exec(`
      Transit.Jobs.sliceMs = 0.2
      Transit.Jobs.askedMs = 0.2
      Transit.Nav.Settings().useHearth = false
      Transit.Nav.SettingsChanged()
      __tick(0.05)
      __fgBusyDuringSettings = Transit.Jobs.ForegroundBusy()
      Transit.Jobs.sliceMs = 250
      Transit.Jobs.askedMs = 250
    `);
    assert.equal(s.json('__fgBusyDuringSettings'), true, 'MR.PlanAsync should be mid-flight before arriveAtStop');
    s.arriveAtStop(H.XR);
    s.advance(0.5);
    s.drainJobs();

    const afterPaused = s.json(`(function()
      local t = Transit.Nav.Trip()
      local hasH, keys = false, {}
      for i, stp in ipairs(t.stops) do keys[i] = stp.key end
      for _, leg in ipairs(t.multi.legs) do
        for _, l in ipairs((leg.it and leg.it.legs) or {}) do
          if l.mode == "hearth" then hasH = true end
        end
      end
      return {
        paused = t.pausedAtStop,
        hasH = hasH,
        keys = keys,
        lr = t.lastRefresh,
        now = Transit.State.Now(),
        pill = Transit.Pill.State(),
      }
    end)()`);
    assert.equal(afterPaused.paused, true);
    assert.equal(afterPaused.hasH, false, 'paused Mode 2 trip must drop banned hearth leg immediately without waiting 30s');
    assert.ok(afterPaused.now - afterPaused.lr < 5, 'pauseRefresh must have executed within 0.5s');
    assert.equal(afterPaused.keys[0], H.XR.key);
    assert.equal(afterPaused.pill.pausedAtStop, true);
    s.assertNoLuaErrors();
  });

  test('T5-13: Preempted RouteSheet jobs (P1A-P1D), en-route stopIdx>=2 error removal (P2), non-owned AddStop (P4C), and UpdateMultiStops en-route n-idx guard (P4D)', { skip: NO_IZEROTH }, () => {
    // 1) P1A: Hosted active 4-stop + ShowTrip() + SettingsChanged replanMulti() mid-flight -> arriveAtStop(H.XR) -> pauseRefresh
    const s = hordeOG({ mode: 'hosted', bindLocation: 'Undercity', hearthCooldown: { remaining: 0 } });
    s.exec(`__script(iZeroth.AppButton("transit"), "OnClick"); Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    s.waitForSheet();
    for (const stp of [H.UC, H.BB, H.GZ]) {
      s.exec(`Transit.RouteSheet.AddStop(${luaVal(stp)})`);
      s.waitForSheet();
    }
    s.followSheet();
    s.exec(`
      Transit.RouteSheet.ShowTrip()
      Transit.Jobs.sliceMs = 0.2
      Transit.Jobs.askedMs = 0.2
      iZeroth.GetApp("transit").settings[1][3](false)
      __tick(0.05)
      __p1aMid = { fgBusy = Transit.Jobs.ForegroundBusy(), loading = Transit.RouteSheet.State().loading }
      Transit.Jobs.sliceMs = 250
      Transit.Jobs.askedMs = 250
    `);
    const p1aMid = s.json('__p1aMid');
    assert.equal(p1aMid.fgBusy, true, 'P1A replanMulti must be mid-flight before arrival');
    assert.equal(p1aMid.loading, true);

    s.arriveAtStop(H.XR);
    s.advance(0.6);
    s.drainJobs();
    const p1aEnd = s.json('{ fgBusy = Transit.Jobs.ForegroundBusy(), followEn = Transit.RouteSheet.FollowButton():IsEnabled(), paused = Transit.Nav.Trip().pausedAtStop, sheet = Transit.RouteSheet.State() }');
    assert.equal(p1aEnd.fgBusy, false);
    assert.equal(p1aEnd.paused, true);
    assert.equal(p1aEnd.sheet.loading, false, 'P1A: RouteSheet must not remain wedged at loading=true');
    assert.equal(p1aEnd.sheet.follow, 'Navigating');
    assert.equal(p1aEnd.followEn, true);
    assert.equal(p1aEnd.sheet.legs.some(l => l.mode === 'hearth'), false);
    s.assertNoLuaErrors();

    // 2) P1B: Floating active single-stop H.XR + ShowTrip() + AddStop(H.GZ) mid-flight -> Nav.Stop()
    s.reset({
      mode: 'floating',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.planSheet([H.XR]);
    s.followSheet();
    s.exec(`
      Transit.RouteSheet.ShowTrip()
      Transit.Jobs.sliceMs = 0.2
      Transit.Jobs.askedMs = 0.2
      Transit.RouteSheet.AddStop(${luaVal(H.GZ)})
      __tick(0.05)
      __p1bMid = { fgBusy = Transit.Jobs.ForegroundBusy(), loading = Transit.RouteSheet.State().loading }
      Transit.Jobs.sliceMs = 250
      Transit.Jobs.askedMs = 250
      Transit.Nav.Stop()
    `);
    const p1bMid = s.json('__p1bMid');
    assert.equal(p1bMid.fgBusy, true, 'P1B AddStop must be mid-flight before Nav.Stop()');
    assert.equal(p1bMid.loading, true);
    s.drainJobs();
    const p1bEnd = s.json('{ fgBusy = Transit.Jobs.ForegroundBusy(), followEn = Transit.RouteSheet.FollowButton():IsEnabled(), hasTrip = (Transit.Nav.Trip() ~= nil), sheet = Transit.RouteSheet.State() }');
    assert.equal(p1bEnd.fgBusy, false);
    assert.equal(p1bEnd.hasTrip, false);
    assert.equal(p1bEnd.sheet.loading, false, 'P1B: RouteSheet must recover from Nav.Stop() cancellation');
    assert.equal(p1bEnd.sheet.multi, true);
    assert.equal(p1bEnd.sheet.stopCount, 2);
    assert.equal(p1bEnd.sheet.follow, 'Start');
    assert.equal(p1bEnd.followEn, true);
    assert.ok(p1bEnd.sheet.legs.some(l => /Gadgetzan/.test(l.to)));
    s.assertNoLuaErrors();

    // 3) P1C: Floating active H.XR in background + non-owned PlanTo(H.UC) mid-flight -> arriveAtStop(H.XR)
    s.planSheet([H.XR]);
    s.followSheet();
    s.exec(`
      -- A single-destination search has no slice checks (no walk net) and finishes inside one resume, so make the
      -- plan job yield once, like a long search would, to keep it mid-flight.
      __p1cOrigPlan = Transit.Router.Plan
      Transit.Router.Plan = function(...)
        Transit.Router.Plan = __p1cOrigPlan
        if coroutine.running() then coroutine.yield() end
        return __p1cOrigPlan(...)
      end
      Transit.RouteSheet.PlanTo(${luaVal(H.UC)})
      __tick(0.05)
      __p1cMid = { fgBusy = Transit.Jobs.ForegroundBusy(), loading = Transit.RouteSheet.State().loading }
      Transit.Jobs.sliceMs = 250
      Transit.Jobs.askedMs = 250
    `);
    const p1cMid = s.json('__p1cMid');
    assert.equal(p1cMid.fgBusy, true, 'P1C PlanTo must be mid-flight before background arrival ' + JSON.stringify(p1cMid));
    assert.equal(p1cMid.loading, true);
    s.arriveAtStop(H.XR);
    s.drainJobs();
    const p1cEnd = s.json('{ fgBusy = Transit.Jobs.ForegroundBusy(), followEn = Transit.RouteSheet.FollowButton():IsEnabled(), hasTrip = (Transit.Nav.Trip() ~= nil), sheet = Transit.RouteSheet.State() }');
    assert.equal(p1cEnd.fgBusy, false);
    assert.equal(p1cEnd.hasTrip, false);
    assert.equal(p1cEnd.sheet.loading, false, 'P1C: non-owned PlanTo must recover from background arrived() cancellation');
    assert.equal(p1cEnd.sheet.multi, false);
    assert.equal(p1cEnd.sheet.subtitle, 'to Undercity');
    assert.equal(p1cEnd.sheet.follow, 'Start');
    assert.equal(p1cEnd.followEn, true);
    assert.ok(p1cEnd.sheet.legs && p1cEnd.sheet.legs.length > 0);
    s.assertNoLuaErrors();

    // 4) P1D: Floating paused 2-stop [H.XR, H.GZ] + ShowTrip() + AddStop(H.BB) mid-flight -> Pill.NextButton()
    s.setPos(1, H.OG.x, H.OG.y);
    s.planSheet([H.XR, H.GZ]);
    s.followSheet();
    s.arriveAtStop(H.XR);
    s.exec(`
      Transit.RouteSheet.ShowTrip()
      Transit.Jobs.sliceMs = 0.2
      Transit.Jobs.askedMs = 0.2
      Transit.RouteSheet.AddStop(${luaVal(H.BB)})
      __tick(0.05)
      __p1dMid = { fgBusy = Transit.Jobs.ForegroundBusy(), loading = Transit.RouteSheet.State().loading }
      Transit.Jobs.sliceMs = 250
      Transit.Jobs.askedMs = 250
      __script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")
      __p1dImm = {
        loading = Transit.RouteSheet.State().loading,
        followEn = Transit.RouteSheet.FollowButton():IsEnabled(),
        follow = Transit.RouteSheet.State().follow,
      }
    `);
    const p1dMid = s.json('__p1dMid');
    assert.equal(p1dMid.fgBusy, true, 'P1D AddStop must be mid-flight before NextStop');
    assert.equal(p1dMid.loading, true);
    const p1dImm = s.json('__p1dImm');
    assert.equal(p1dImm.loading, false, 'P1D: RouteSheet must clear loading synchronously on "step" before OnUpdate');
    assert.equal(p1dImm.followEn, true);
    assert.equal(p1dImm.follow, 'Navigating');
    s.drainJobs();
    const p1dEnd = s.json('{ fgBusy = Transit.Jobs.ForegroundBusy(), followEn = Transit.RouteSheet.FollowButton():IsEnabled(), tripIdx = Transit.Nav.Trip().stopIdx, paused = Transit.Nav.Trip().pausedAtStop, sheet = Transit.RouteSheet.State() }');
    assert.equal(p1dEnd.fgBusy, false);
    assert.equal(p1dEnd.tripIdx, 2);
    assert.equal(p1dEnd.paused, false);
    assert.equal(p1dEnd.sheet.loading, false, 'P1D: RouteSheet must not remain wedged after NextStop() preempts AddStop');
    assert.equal(p1dEnd.sheet.stopCount, 2);
    assert.equal(p1dEnd.sheet.stopIdx, 2);
    assert.equal(p1dEnd.sheet.follow, 'Navigating');
    assert.equal(p1dEnd.followEn, true);
    s.assertNoLuaErrors();

    // 5) P2: En-route stopIdx == 2, pausedAtStop == false: [H.XR, H.GZ] + AddStop(A.DN_PT) -> RemoveStop(2) -> RemoveStop(2) recovers cleanly
    // (Trip is already en-route to Stop 2 H.GZ of [H.XR, H.GZ]!)
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(A.DN_PT)})`);
    const p2Err3 = s.waitForSheet();
    assert.equal(p2Err3.stopCount, 3);
    assert.equal(p2Err3.err, 'Stop 3 unreachable');

    s.exec('__script(Transit.RouteSheet.RemoveStopButton(2), "OnClick")');
    const p2Err2 = s.waitForSheet();
    assert.equal(p2Err2.stopCount, 2);
    assert.equal(p2Err2.err, 'Stop 2 unreachable');
    assert.deepEqual(p2Err2.stopKeys, [H.XR.key, A.DN_PT.key]);

    const p2Btns = s.json('{ rem1 = Transit.RouteSheet.RemoveStopButton(1):IsEnabled(), rem2 = Transit.RouteSheet.RemoveStopButton(2):IsEnabled() }');
    assert.equal(p2Btns.rem1, false, 'completed Stop 1 stays locked');
    assert.equal(p2Btns.rem2, true, 'unreachable Stop 2 must be removable when view.err is active');

    s.exec('__p2Ret = Transit.RouteSheet.RemoveStopButton(2):GetScript("OnClick")(Transit.RouteSheet.RemoveStopButton(2))');
    s.drainJobs();
    const p2Rec = s.json(`(function()
      local t = Transit.Nav.Trip()
      local keys = {}
      for i, stp in ipairs(t.stops or {}) do keys[i] = stp.key end
      return {
        followEn = Transit.RouteSheet.FollowButton():IsEnabled(),
        sheet = Transit.RouteSheet.State(),
        tripIdx = t.stopIdx,
        tripPaused = t.pausedAtStop,
        tripKeys = keys,
      }
    end)()`);
    assert.equal(p2Rec.sheet.err, undefined, 'P2: removing unreachable Stop 2 restores active trip view');
    assert.equal(p2Rec.sheet.multi, true);
    assert.equal(p2Rec.sheet.stopCount, 2);
    assert.equal(p2Rec.sheet.stopIdx, 2);
    assert.deepEqual(p2Rec.sheet.stopKeys, [H.XR.key, H.GZ.key]);
    assert.equal(p2Rec.followEn, true);
    assert.equal(p2Rec.tripIdx, 2);
    assert.equal(p2Rec.tripPaused, false);
    assert.deepEqual(p2Rec.tripKeys, [H.XR.key, H.GZ.key]);
    s.assertNoLuaErrors();

    // 6) P4C: Shown non-owned PlanTo(H.UC) while H.XR runs in background -> AddStop(H.BB) appends to H.UC, not H.XR
    s.exec('Transit.Nav.Stop()');
    s.setPos(1, H.OG.x, H.OG.y);
    s.planSheet([H.XR]);
    s.followSheet();
    s.planSheet([H.UC]);
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.BB)})`);
    const p4c = s.waitForSheet();
    assert.deepEqual(p4c.stopKeys, [H.UC.key, H.BB.key]);
    assert.equal(s.json('Transit.Nav.Trip().dest.name'), H.XR.name);
    assert.equal(s.json('Transit.Nav.Trip().stops'), null);
    s.assertNoLuaErrors();

    // 7) P4D: Direct Nav.UpdateMultiStops en-route (wasPaused == false) with #multiPlan.legs == n - idx must not shift legs[1..2] into legs[2..3]
    s.exec('Transit.Nav.Stop()');
    s.planMulti('__p4dPlan', [H.XR, H.GZ]);
    s.exec(`
      Transit.Nav.FollowMulti(__p4dPlan)
    `);
    s.drainJobs();
    const p4d = s.json(`(function()
      Transit.Nav.UpdateMultiStops(${luaVal([H.XR, H.GZ, A.DN_PT])}, "ordered", false, __p4dPlan)
      local t = Transit.Nav.Trip()
      local legDests = {}
      for i, l in ipairs((t.multi and t.multi.legs) or {}) do
        legDests[i] = l.dest and l.dest.key
      end
      return { legDests = legDests, stopsN = #t.stops, idx = t.stopIdx, paused = t.pausedAtStop }
    end)()`);
    assert.equal(p4d.stopsN, 3);
    assert.equal(p4d.idx, 1);
    assert.equal(p4d.paused, false);
    assert.deepEqual(p4d.legDests, [H.XR.key, H.GZ.key]);
    s.assertNoLuaErrors();
  });

  test('T5-14: Aborted awaitingSingleReplan (P6_AWAIT_STOP), preempted Suggest on step (P6_SUG_STEP), en-route UpdateMultiStops shrink (P6_SHRINK_ENROUTE), and keepView/closed hydrate (P6_KEEPVIEW_PICK / P6_CLOSED_SHIFTMAP)', { skip: NO_IZEROTH }, () => {
    // 1) P6_AWAIT_STOP: RemoveStop(1) 2->1 (awaitingSingleReplan=true, fgJob=nil) + Nav.Stop() recovers via S.Replan()
    const s = hordeOG();
    s.planSheet([H.XR, H.GZ]);
    s.followSheet();
    s.exec(`
      Transit.RouteSheet.ShowTrip()
      __script(Transit.RouteSheet.RemoveStopButton(1), "OnClick")
      __p6AwaitMid = { fgBusy = Transit.Jobs.ForegroundBusy(), loading = Transit.RouteSheet.State().loading }
      Transit.Nav.Stop()
    `);
    const awaitMid = s.json('__p6AwaitMid');
    assert.equal(awaitMid.fgBusy, true, 'P6_AWAIT_STOP replan must be mid-flight before Nav.Stop()');
    assert.equal(awaitMid.loading, true);
    s.drainJobs();
    s.advance(0.5);
    s.drainJobs();
    const awaitEnd = s.json('{ fgBusy = Transit.Jobs.ForegroundBusy(), hasTrip = (Transit.Nav.Trip() ~= nil), followEn = Transit.RouteSheet.FollowButton():IsEnabled(), sheet = Transit.RouteSheet.State() }');
    assert.equal(awaitEnd.fgBusy, false);
    assert.equal(awaitEnd.hasTrip, false);
    assert.equal(awaitEnd.sheet.loading, false, 'P6_AWAIT_STOP: aborted RemoveStop 2->1 must not wedge RouteSheet at loading=true');
    assert.equal(awaitEnd.sheet.multi, false);
    assert.equal(awaitEnd.sheet.subtitle, 'to Gadgetzan');
    assert.equal(awaitEnd.sheet.follow, 'Start');
    assert.equal(awaitEnd.followEn, true);
    assert.ok(awaitEnd.sheet.legs.some(l => /Gadgetzan/.test(l.to)));
    s.assertNoLuaErrors();

    // 2) P6_SUG_STEP: Preempted Suggest clears suggestLoading synchronously on "step" (both shown and closed with OnUpdate gated on IsShown())
    const sHosted = hordeOG({ mode: 'hosted', bindLocation: 'Undercity', hearthCooldown: { remaining: 0 } });
    sHosted.exec(`__script(iZeroth.AppButton("transit"), "OnClick"); Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    sHosted.waitForSheet();
    for (const stp of [H.UC, H.BB, H.GZ]) {
      sHosted.exec(`Transit.RouteSheet.AddStop(${luaVal(stp)})`);
      sHosted.waitForSheet();
    }
    sHosted.exec('__script(Transit.RouteSheet.FollowButton(), "OnClick")');
    sHosted.drainJobs();
    sHosted.arriveAtStop(H.XR);
    // 2a) Owned & shown (hosted): Suggest in flight -> Pill.NextButton() -> immediate check before OnUpdate
    sHosted.exec(`
      Transit.RouteSheet.ShowTrip()
      Transit.Jobs.sliceMs = 0.2
      Transit.Jobs.askedMs = 0.2
      __script(Transit.RouteSheet.SuggestButton(), "OnClick")
      __tick(0.05)
      __sugMid = { loading = Transit.RouteSheet.State().loading, sugText = Transit.RouteSheet.SuggestButton().text:GetText() }
      Transit.Jobs.sliceMs = 250
      Transit.Jobs.askedMs = 250
      __script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")
      __sugImm = {
        loading = Transit.RouteSheet.State().loading,
        followEn = Transit.RouteSheet.FollowButton():IsEnabled(),
        sugText = Transit.RouteSheet.SuggestButton().text:GetText(),
      }
    `);
    const sugMid = sHosted.json('__sugMid');
    assert.equal(sugMid.loading, true);
    assert.equal(sugMid.sugText, 'Checking…');
    const sugImm = sHosted.json('__sugImm');
    assert.equal(sugImm.loading, false, 'P6_SUG_STEP: suggestLoading must clear synchronously on "step"');
    assert.equal(sugImm.followEn, true);
    assert.equal(sugImm.sugText, 'Suggest order');
    sHosted.drainJobs();
    assert.equal(sHosted.json('Transit.RouteSheet.State().loading'), false);
    assert.equal(sHosted.json('Transit.Nav.Trip().stopIdx'), 2);
    sHosted.assertNoLuaErrors();

    // 2b) Owned & closed (and non-owned & closed) with OnUpdate gated on IsShown() (real WoW frame semantics)
    s.reset({
      mode: 'floating',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      bindLocation: 'Undercity',
      hearthCooldown: { remaining: 0 },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.exec(`
      Transit.RouteSheet.PlanTo(${luaVal(H.XR)})
    `);
    s.waitForSheet();
    for (const stp of [H.UC, H.BB, H.GZ]) {
      s.exec(`Transit.RouteSheet.AddStop(${luaVal(stp)})`);
      s.waitForSheet();
    }
    s.followSheet();
    s.arriveAtStop(H.XR);
    s.exec(`
      Transit.RouteSheet.ShowTrip()
      local origOnUpdate = TransitRouteSheet:GetScript("OnUpdate")
      TransitRouteSheet:SetScript("OnUpdate", function(self, dt)
        if not self:IsShown() then return end
        return origOnUpdate(self, dt)
      end)
      Transit.Jobs.sliceMs = 0.2
      Transit.Jobs.askedMs = 0.2
      __script(Transit.RouteSheet.SuggestButton(), "OnClick")
      __tick(0.05)
      Transit.Jobs.sliceMs = 250
      Transit.Jobs.askedMs = 250
      Transit.RouteSheet.Close()
      for i = 1, 6 do __tick(0.05) end
      __script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")
      __sugClosedImm = { shown = Transit.RouteSheet.IsShown(), loading = Transit.RouteSheet.State().loading, sugText = Transit.RouteSheet.SuggestButton().text:GetText() }
    `);
    s.drainJobs();
    const sugClosed = s.json('{ imm = __sugClosedImm, endSt = Transit.RouteSheet.State(), fgBusy = Transit.Jobs.ForegroundBusy() }');
    assert.equal(sugClosed.imm.shown, false);
    assert.equal(sugClosed.imm.loading, false, 'P6_SUG_STEP closed owned: cleared synchronously on "step"');
    assert.equal(sugClosed.imm.sugText, 'Suggest order');
    assert.equal(sugClosed.fgBusy, false);
    assert.equal(sugClosed.endSt.loading, false, 'P6_SUG_STEP closed owned: remains non-loading without OnUpdate');

    // Non-owned closed multi-stop preview with Suggest in flight -> Pill.NextButton() -> stays non-loading without OnUpdate
    s.exec(`
      Transit.Nav.Stop()
      Transit.RouteSheet.PlanTo(${luaVal(H.XR)})
    `);
    s.waitForSheet();
    for (const stp of [H.UC, H.BB, H.GZ]) {
      s.exec(`Transit.RouteSheet.AddStop(${luaVal(stp)})`);
      s.waitForSheet();
    }
    s.startMulti('__t514Plan', [H.XR, H.RA, H.GZ]);
    s.arriveAtStop(H.XR);
    s.exec(`
      assert(not Transit.UI.SheetOwnsTrip(Transit.Nav.Trip()))
      Transit.Jobs.sliceMs = 0.2
      Transit.Jobs.askedMs = 0.2
      __script(Transit.RouteSheet.SuggestButton(), "OnClick")
      __tick(0.05)
      Transit.Jobs.sliceMs = 250
      Transit.Jobs.askedMs = 250
      Transit.RouteSheet.Close()
      for i = 1, 6 do __tick(0.05) end
      __script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")
      __sugNonOwnedImm = { shown = Transit.RouteSheet.IsShown(), loading = Transit.RouteSheet.State().loading, sugText = Transit.RouteSheet.SuggestButton().text:GetText() }
    `);
    s.drainJobs();
    const sugNonOwned = s.json('{ imm = __sugNonOwnedImm, endSt = Transit.RouteSheet.State(), fgBusy = Transit.Jobs.ForegroundBusy() }');
    assert.equal(sugNonOwned.imm.shown, false);
    assert.equal(sugNonOwned.imm.loading, false, 'P6_SUG_STEP closed non-owned: cleared synchronously on "step"');
    assert.equal(sugNonOwned.imm.sugText, 'Suggest order');
    assert.equal(sugNonOwned.fgBusy, false);
    assert.equal(sugNonOwned.endSt.loading, false);
    s.assertNoLuaErrors();

    // 3) P6_SHRINK_ENROUTE: Nav.UpdateMultiStops({H.XR, H.GZ}) while en-route to Stop 3 keeps res pointing to Gadgetzan (not Ratchet)
    s.exec(`
      Transit.Nav.Stop()
      Transit.RouteSheet.Clear()
      __t514Shrink = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.RA, H.GZ])}, { mode = "ordered" }, function(p) __t514Shrink = p end)
    `);
    s.drainJobs();
    s.followMulti('__t514Shrink');
    s.arriveAtStop(H.XR);
    s.exec('Transit.Nav.NextStop()');
    s.drainJobs();
    s.arriveAtStop(H.RA);
    s.exec('Transit.Nav.NextStop()');
    s.drainJobs();
    const shrinkOut = s.json(`(function()
      local pre = Transit.Nav.Trip()
      local preTo = pre.res and pre.res.best and pre.res.best.legs and pre.res.best.legs[#pre.res.best.legs].to.name
      local preIdx = pre.stopIdx
      Transit.Nav.UpdateMultiStops(${luaVal([H.XR, H.GZ])}, "ordered", false, nil)
      local post = Transit.Nav.Trip()
      local postTo = post.res and post.res.best and post.res.best.legs and post.res.best.legs[#post.res.best.legs].to.name
      return {
        preIdx = preIdx,
        preTo = preTo,
        postIdx = post.stopIdx,
        postDest = post.dest and post.dest.key,
        postTo = postTo,
        nStops = #post.stops,
        nLegs = post.multi and post.multi.legs and #post.multi.legs or 0,
        leg2Dest = post.multi and post.multi.legs and post.multi.legs[2] and post.multi.legs[2].dest and post.multi.legs[2].dest.key,
      }
    end)()`);
    assert.equal(shrinkOut.preIdx, 3);
    assert.match(shrinkOut.preTo || '', /Gadgetzan/);
    assert.equal(shrinkOut.postIdx, 2);
    assert.equal(shrinkOut.postDest, H.GZ.key);
    assert.equal(shrinkOut.nStops, 2);
    assert.equal(shrinkOut.nLegs, 2);
    assert.equal(shrinkOut.leg2Dest, H.GZ.key);
    assert.match(shrinkOut.postTo || '', /Gadgetzan/, 'P6_SHRINK_ENROUTE: trip.res must keep Gadgetzan, never Ratchet');
    s.drainJobs();
    assert.match(s.json('Transit.Nav.Trip().res.best.legs[#Transit.Nav.Trip().res.best.legs].to.name') || '', /Gadgetzan/);
    s.assertNoLuaErrors();

    // 4a) P6_KEEPVIEW_PICK: AddStopButton() -> Palette.OpenPick -> pick H.BB preserves non-owned H.UC while H.XR runs in background
    s.reset({
      mode: 'floating',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
      worldMap: { shown: true, mapID: 1414 },
    });
    s.planSheet([H.XR]);
    s.followSheet();
    s.planSheet([H.UC]);
    s.exec('__script(Transit.RouteSheet.AddStopButton(), "OnClick")');
    s.advance(0.2);
    assert.equal(s.json('Transit.Palette.IsPickMode()'), true);
    assert.equal(s.json('Transit.RouteSheet.IsShown()'), false);
    s.exec('local eb = Transit.Palette.Edit(); eb:SetText("Booty Bay"); __script(eb, "OnTextChanged", true); __script(eb, "OnEnterPressed")');
    const keepPick = s.waitForSheet();
    assert.equal(keepPick.multi, true);
    assert.deepEqual(keepPick.stopKeys, [H.UC.key, H.BB.key], 'P6_KEEPVIEW_PICK: picking via Palette keeps non-owned H.UC view');
    assert.equal(s.json('Transit.Nav.Trip().dest.name'), H.XR.name);
    assert.equal(s.json('Transit.Nav.Trip().stops'), null);
    s.assertNoLuaErrors();

    // 4b) P6_CLOSED_SHIFTMAP: Closed non-owned RouteSheet + Shift+Alt+Click attaches to background H.XR trip
    s.exec('Transit.RouteSheet.Close()');
    s.advance(0.3);
    assert.equal(s.json('Transit.RouteSheet.IsShown()'), false);
    s.mapClick({ worldX: H.RA.x, worldY: H.RA.y, shift: true, alt: true });
    const shiftAttach = s.waitForSheet();
    assert.equal(shiftAttach.shown, true);
    assert.equal(shiftAttach.multi, true);
    assert.equal(shiftAttach.stopCount, 2);
    const attachedTrip = s.json(`(function()
      local t = Transit.Nav.Trip()
      local names = {}
      for i, stp in ipairs(t.stops or {}) do names[i] = stp.name end
      return { n = #(t.stops or {}), names = names }
    end)()`);
    assert.equal(attachedTrip.n, 2, 'P6_CLOSED_SHIFTMAP: closed non-owned Sheet + Shift+Alt+Click attaches to active H.XR trip');
    assert.equal(attachedTrip.names[0], H.XR.name);
    s.assertNoLuaErrors();
  });

  test('T5-15: Taxi-gated RemoveStop selftest preemption (P7_AWAIT_SELFTEST_TAXI), closed RouteSheet external downgrade resync (P7_CLOSED_DOWNGRADE_RESYNC), and NextStop empty cachedLeg (P7_NEXTSTOP_EMPTY_CACHED_LEG)', () => {
    // 1) P7_AWAIT_SELFTEST_TAXI: RemoveStop(1) 2->1 while UnitOnTaxi("player")==true + SlashCmdList.TRANSIT("selftest") recovers via recoverDroppedJob()
    const s = hordeOG();
    s.planSheet([H.XR, H.GZ]);
    s.followSheet();
    s.exec(`
      Transit.RouteSheet.ShowTrip()
      __mock.taxi = true
      __script(Transit.RouteSheet.RemoveStopButton(1), "OnClick")
      __p7Mid = {
        fgBusy = Transit.Jobs.ForegroundBusy(),
        loading = Transit.RouteSheet.State().loading,
        needsReplan = Transit.Nav.Trip() and Transit.Nav.Trip()._needsReplan,
      }
      SlashCmdList.TRANSIT("selftest")
    `);
    const p7Mid = s.json('__p7Mid');
    assert.equal(p7Mid.fgBusy, true);
    assert.equal(p7Mid.loading, true);
    assert.equal(p7Mid.needsReplan, true);
    s.drainJobs();
    s.advance(0.5);
    s.drainJobs();
    const p7End = s.json('{ fgBusy = Transit.Jobs.ForegroundBusy(), hasTrip = (Transit.Nav.Trip() ~= nil), followEn = Transit.RouteSheet.FollowButton():IsEnabled(), sheet = Transit.RouteSheet.State() }');
    assert.equal(p7End.fgBusy, false);
    assert.equal(p7End.hasTrip, true);
    assert.equal(p7End.sheet.loading, false, 'P7_AWAIT_SELFTEST_TAXI: RouteSheet must not stay wedged at loading=true when UnitOnTaxi gates onUpdate');
    assert.equal(p7End.sheet.multi, false);
    assert.equal(p7End.sheet.subtitle, 'to Gadgetzan');
    assert.equal(p7End.followEn, true);
    assert.ok(p7End.sheet.legs && p7End.sheet.legs.some(l => /Gadgetzan/.test(l.to)), 'P7_AWAIT_SELFTEST_TAXI: Gadgetzan legs populated');
    s.assertNoLuaErrors();

    // 2a) P7_CLOSED_DOWNGRADE_RESYNC (Nav.On path, destSame=true): closed multi-stop [H.XR, H.GZ] -> external Nav.UpdateMultiStops({H.XR}) -> Shift+Alt+Click H.RA -> 2 stops (not 3)
    s.reset({
      mode: 'floating',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
      worldMap: { shown: true, mapID: 1414 },
    });
    s.planSheet([H.XR, H.GZ]);
    s.followSheet();
    assert.equal(s.json('Transit.RouteSheet.IsShown()'), false);
    s.exec(`Transit.Nav.UpdateMultiStops(${luaVal([H.XR])}, nil, nil, nil)`);
    s.drainJobs();
    const afterExtDowngrade = s.json('Transit.RouteSheet.State()');
    assert.equal(afterExtDowngrade.multi, false, 'P7_CLOSED_DOWNGRADE_RESYNC (2a): Nav.On must downgrade closed owned view.multi to false');
    assert.equal(afterExtDowngrade.stopCount, 1);
    assert.equal(afterExtDowngrade.subtitle, 'to Crossroads');
    assert.ok(afterExtDowngrade.legs && afterExtDowngrade.legs.some(l => /Crossroads/.test(l.to)));
    s.mapClick({ worldX: H.RA.x, worldY: H.RA.y, shift: true, alt: true });
    const resync2a = s.waitForSheet();
    const trip2a = s.json('(function() local t = Transit.Nav.Trip(); local k = {}; for i, v in ipairs(t.stops or {}) do k[i] = v.key end; return { n = #(t.stops or {}), keys = k } end)()');
    assert.equal(resync2a.shown, true);
    assert.equal(resync2a.multi, true);
    assert.equal(resync2a.stopCount, 2, 'P7_CLOSED_DOWNGRADE_RESYNC (2a): must have 2 stops, not resurrect deleted Gadgetzan');
    assert.equal(resync2a.stopKeys[0], H.XR.key);
    assert.notEqual(resync2a.stopKeys[1], H.GZ.key);
    assert.equal(trip2a.n, 2);
    assert.deepEqual(trip2a.keys, resync2a.stopKeys);
    s.assertNoLuaErrors();

    // 2b) P7_CLOSED_DOWNGRADE_RESYNC (S.AddStop hydration path, destSame=false before replan finishes):
    // closed multi-stop [H.XR, H.GZ] -> external Nav.UpdateMultiStops({H.GZ}) -> immediate Shift+Alt+Click H.RA -> [H.GZ, pt:RA] (2 stops)
    s.reset({
      mode: 'floating',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
      worldMap: { shown: true, mapID: 1414 },
    });
    s.planSheet([H.XR, H.GZ]);
    s.followSheet();
    assert.equal(s.json('Transit.RouteSheet.IsShown()'), false);
    s.exec(`Transit.Nav.UpdateMultiStops(${luaVal([H.GZ])}, nil, nil, nil)`);
    s.mapClick({ worldX: H.RA.x, worldY: H.RA.y, shift: true, alt: true });
    const resync2b = s.waitForSheet();
    const trip2b = s.json('(function() local t = Transit.Nav.Trip(); local k = {}; for i, v in ipairs(t.stops or {}) do k[i] = v.key end; return { n = #(t.stops or {}), keys = k } end)()');
    assert.equal(resync2b.shown, true);
    assert.equal(resync2b.multi, true);
    assert.equal(resync2b.stopCount, 2, 'P7_CLOSED_DOWNGRADE_RESYNC (2b): must hydrate from downgraded curTrip before replan completes');
    assert.equal(resync2b.stopKeys[0], H.GZ.key);
    assert.equal(trip2b.n, 2);
    assert.deepEqual(trip2b.keys, resync2b.stopKeys);
    s.assertNoLuaErrors();

    // 3) P7_NEXTSTOP_EMPTY_CACHED_LEG: UpdateMultiStops({H.XR, H.TB, H.GZ}) while paused -> NextStop() with empty cachedLeg & BuildCtx failing
    s.reset({
      mode: 'floating',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.startMulti('__p7Plan', [H.XR, H.RA, H.GZ]);
    s.arriveAtStop(H.XR);
    s.exec(`
      Transit.Nav.UpdateMultiStops(${luaVal([H.XR, H.TB, H.GZ])}, "ordered", false, nil)
      __p7ReplanFailed = false
      Transit.Nav.On(function(ev)
        if ev == "replan_failed" then __p7ReplanFailed = true end
      end)
      __mock.inst = nil
      Transit.Nav.NextStop()
      local t = Transit.Nav.Trip()
      __p7NextImm = {
        dest = t and t.dest and t.dest.key,
        hasRes = (t and t.res ~= nil),
        hasPlan = (t and t.plan ~= nil),
      }
    `);
    const nextImm = s.json('__p7NextImm');
    assert.equal(nextImm.dest, H.TB.key);
    assert.equal(nextImm.hasRes, false, 'P7_NEXTSTOP_EMPTY_CACHED_LEG: NextStop must clear stale Stop 1 trip.res when cachedLeg has no route');
    assert.equal(nextImm.hasPlan, false, 'P7_NEXTSTOP_EMPTY_CACHED_LEG: NextStop must clear stale Stop 1 trip.plan when cachedLeg has no route');

    s.drainJobs();
    const nextEnd = s.json(`(function()
      local t = Transit.Nav.Trip()
      return {
        dest = t and t.dest and t.dest.key,
        hasRes = (t and t.res ~= nil),
        hasPlan = (t and t.plan ~= nil),
        replanFailed = __p7ReplanFailed,
        spirit = Transit.Spirit.IsActive(),
      }
    end)()`);
    assert.equal(nextEnd.dest, H.TB.key);
    assert.equal(nextEnd.hasRes, false, 'P7_NEXTSTOP_EMPTY_CACHED_LEG: failed NextStop replan must not retain Stop 1 route');
    assert.equal(nextEnd.hasPlan, false);
    assert.equal(nextEnd.replanFailed, true, 'P7_NEXTSTOP_EMPTY_CACHED_LEG: must emit replan_failed when NextStop replan fails with no cached route');
    assert.equal(nextEnd.spirit, false, 'P7_NEXTSTOP_EMPTY_CACHED_LEG: must not start Spirit with stale Stop 1 route');

    // 3b) Mismatched cachedLeg (cachedLeg.dest ~= trip.dest) must also clear trip.res/plan and emit replan_failed
    s.reset({
      mode: 'floating',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.startMulti('__p7PlanB', [H.XR, H.RA, H.GZ]);
    s.arriveAtStop(H.XR);
    s.exec(`
      local t = Transit.Nav.Trip()
      t.stops[2] = ${luaVal(H.TB)}
      __p7ReplanFailedB = false
      Transit.Nav.On(function(ev)
        if ev == "replan_failed" then __p7ReplanFailedB = true end
      end)
      __mock.inst = nil
      Transit.Nav.NextStop()
      local t2 = Transit.Nav.Trip()
      __p7MismatchImm = {
        dest = t2 and t2.dest and t2.dest.key,
        hasRes = (t2 and t2.res ~= nil),
        hasPlan = (t2 and t2.plan ~= nil),
      }
    `);
    const mismatchImm = s.json('__p7MismatchImm');
    assert.equal(mismatchImm.dest, H.TB.key);
    assert.equal(mismatchImm.hasRes, false, 'P7_NEXTSTOP_MISMATCH_CACHED_LEG: mismatched cachedLeg.dest must clear trip.res');
    assert.equal(mismatchImm.hasPlan, false, 'P7_NEXTSTOP_MISMATCH_CACHED_LEG: mismatched cachedLeg.dest must clear trip.plan');
    s.drainJobs();
    assert.equal(s.json('__p7ReplanFailedB'), true);
    assert.equal(s.json('Transit.Spirit.IsActive()'), false);
    s.assertNoLuaErrors();
  });

  test('T5-16: Open/hosted RouteSheet downgrade sync on AddStop & taxi selftest preemption (P8_1A-1C), Pill NextStop res==nil & replan_failed update (P8_NEXTSTOP_FAIL_UI), and paused UpdateMultiStops immediate pauseRefresh (P8_PAUSED_REPLACE)', { skip: NO_IZEROTH }, () => {
    // 1) P8_1A: Hosted open RouteSheet owning [H.XR, H.GZ] -> external UpdateMultiStops({H.GZ}) -> immediate AddStop(H.RA) yields [H.GZ, H.RA]
    const s = hordeOG({ mode: 'hosted' });
    s.exec(`__script(iZeroth.AppButton("transit"), "OnClick"); Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.GZ)})`);
    s.waitForSheet();
    s.followSheet();
    assert.equal(s.json('Transit.RouteSheet.IsShown()'), true);

    s.exec(`
      Transit.Nav.UpdateMultiStops(${luaVal([H.GZ])}, nil, nil, nil)
      Transit.RouteSheet.AddStop(${luaVal(H.RA)})
    `);
    const p81aSheet = s.waitForSheet();
    const p81aTrip = s.json('(function() local t = Transit.Nav.Trip(); local k = {}; for i, v in ipairs(t.stops or {}) do k[i] = v.key end; return { n = #(t.stops or {}), keys = k } end)()');
    assert.equal(p81aSheet.shown, true);
    assert.equal(p81aSheet.multi, true);
    assert.equal(p81aSheet.stopCount, 2, 'P8_1A: hosted open RouteSheet must sync downgrade before AddStop (no resurrection of H.XR)');
    assert.deepEqual(p81aSheet.stopKeys, [H.GZ.key, H.RA.key]);
    assert.equal(p81aTrip.n, 2);
    assert.deepEqual(p81aTrip.keys, [H.GZ.key, H.RA.key]);
    s.assertNoLuaErrors();

    // 2) P8_1C: Floating open RouteSheet (ShowTrip) owning [H.XR, H.GZ] -> external UpdateMultiStops({H.GZ}) -> immediate AddStop(H.RA) yields [H.GZ, H.RA]
    s.reset({
      mode: 'floating',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.planSheet([H.XR, H.GZ]);
    s.followSheet();
    s.exec('Transit.RouteSheet.ShowTrip()');
    assert.equal(s.json('Transit.RouteSheet.IsShown()'), true);

    s.exec(`
      Transit.Nav.UpdateMultiStops(${luaVal([H.GZ])}, nil, nil, nil)
      Transit.RouteSheet.AddStop(${luaVal(H.RA)})
    `);
    const p81cSheet = s.waitForSheet();
    const p81cTrip = s.json('(function() local t = Transit.Nav.Trip(); local k = {}; for i, v in ipairs(t.stops or {}) do k[i] = v.key end; return { n = #(t.stops or {}), keys = k } end)()');
    assert.equal(p81cSheet.multi, true);
    assert.equal(p81cSheet.stopCount, 2, 'P8_1C: floating open RouteSheet must sync downgrade before AddStop (no resurrection of H.XR)');
    assert.deepEqual(p81cSheet.stopKeys, [H.GZ.key, H.RA.key]);
    assert.equal(p81cTrip.n, 2);
    assert.deepEqual(p81cTrip.keys, [H.GZ.key, H.RA.key]);
    s.assertNoLuaErrors();

    // 3) P8_1B: Hosted open RouteSheet + UnitOnTaxi == true + external UpdateMultiStops({H.GZ}) + /transit selftest preemption
    s.reset({
      mode: 'hosted',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.exec(`__script(iZeroth.AppButton("transit"), "OnClick"); Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.GZ)})`);
    s.waitForSheet();
    s.followSheet();
    assert.equal(s.json('Transit.RouteSheet.IsShown()'), true);

    s.exec(`
      __mock.taxi = true
      Transit.Nav.UpdateMultiStops(${luaVal([H.GZ])}, nil, nil, nil)
      SlashCmdList.TRANSIT("selftest")
    `);
    s.drainJobs();
    s.advance(0.4);
    s.drainJobs();
    const p81b = s.json(`{
      fgBusy = Transit.Jobs.ForegroundBusy(),
      sheet = Transit.RouteSheet.State(),
      trip = Transit.Nav.Trip() and { dest = Transit.Nav.Trip().dest and Transit.Nav.Trip().dest.key, hasStops = (Transit.Nav.Trip().stops ~= nil), seq = Transit.Nav.Trip()._downgradeSeq },
    }`);
    assert.equal(p81b.fgBusy, false);
    assert.equal(p81b.trip.dest, H.GZ.key);
    assert.equal(p81b.trip.hasStops, false);
    assert.equal(p81b.trip.seq, 1);
    assert.equal(p81b.sheet.multi, false, 'P8_1B: open hosted RouteSheet must sync downgrade even when UnitOnTaxi + selftest preempts replan');
    assert.equal(p81b.sheet.stopCount, 1);
    assert.equal(p81b.sheet.subtitle, 'to Gadgetzan');
    assert.equal(p81b.sheet.follow, 'Navigating');
    s.assertNoLuaErrors();

    // 4) P8_NEXTSTOP_FAIL_UI: NextStop() with empty cachedLeg + failed replan updates Pill UI & Pill.State()
    s.reset({
      mode: 'floating',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.startMulti('__p8NsPlan', [H.XR, H.RA, H.GZ]);
    s.arriveAtStop(H.XR);
    const pillPaused = s.json('{ pill = Transit.Pill.State(), nbShown = Transit.Pill.NextButton():IsShown() }');
    assert.equal(pillPaused.pill.pausedAtStop, true);
    assert.equal(pillPaused.pill.stopIdx, 1);
    assert.equal(pillPaused.nbShown, true);

    s.exec(`
      Transit.Nav.UpdateMultiStops(${luaVal([H.XR, H.TB, H.GZ])}, "ordered", false, nil)
      __mock.inst = nil
      __p8PillOnFail = nil
      Transit.Nav.On(function(ev)
        if ev == "replan_failed" then __p8PillOnFail = Transit.Pill.State() end
      end)
      Transit.Nav.NextStop()
      __p8PillImm = { pill = Transit.Pill.State(), nbShown = Transit.Pill.NextButton():IsShown() }
    `);
    const pillImm = s.json('__p8PillImm');
    assert.equal(pillImm.pill.stopIdx, 2, 'P8_NEXTSTOP_FAIL_UI: Pill must immediately advance stopIdx to 2 on "step"');
    assert.equal(pillImm.pill.stopCount, 3);
    assert.equal(pillImm.pill.pausedAtStop, false, 'P8_NEXTSTOP_FAIL_UI: Pill must clear pausedAtStop on "step"');
    assert.equal(pillImm.pill.line1, '2/3 · Thunder Bluff');
    assert.equal(pillImm.pill.line2, 'Planning route…');
    assert.equal(pillImm.nbShown, false);

    s.drainJobs();
    const pillOnFail = s.json('__p8PillOnFail');
    assert.ok(pillOnFail !== null, 'P8_NEXTSTOP_FAIL_UI: replan_failed event must fire');
    assert.equal(pillOnFail.line2, 'No route', 'P8_NEXTSTOP_FAIL_UI: Pill must synchronously paint No route on replan_failed');
    const pillEnd = s.json('{ pill = Transit.Pill.State(), nbShown = Transit.Pill.NextButton():IsShown() }');
    assert.equal(pillEnd.pill.stopIdx, 2);
    assert.equal(pillEnd.pill.stopCount, 3);
    assert.equal(pillEnd.pill.pausedAtStop, false);
    assert.equal(pillEnd.pill.line1, '2/3 · Thunder Bluff');
    assert.equal(pillEnd.pill.line2, 'No route', 'P8_NEXTSTOP_FAIL_UI: Pill must listen to replan_failed and display No route');
    assert.equal(pillEnd.nbShown, false);
    assert.doesNotMatch(pillEnd.pill.line2 || '', /Right here/);
    s.assertNoLuaErrors();

    // 5) P8_PAUSED_REPLACE: UpdateMultiStops({H.XR, H.TB}, "ordered", false, nil) while paused clears stale total and triggers immediate pauseRefresh
    s.reset({
      mode: 'floating',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.startMulti('__p8PrPlan', [H.XR, H.RA, H.GZ]);
    s.arriveAtStop(H.XR);
    s.exec(`
      Transit.RouteSheet.ShowTrip()
      local pre = Transit.Nav.Trip()
      __p8Pre = { tot = pre.multi and pre.multi.totalSeconds, head = Transit.RouteSheet.State().headline }
      Transit.Nav.UpdateMultiStops(${luaVal([H.XR, H.TB])}, "ordered", false, nil)
      local imm = Transit.Nav.Trip()
      __p8Imm = {
        tot = imm.multi and imm.multi.totalSeconds,
        arrive = imm.multi and imm.multi.arrive,
        complete = imm.multi and imm.multi.complete,
        lr = imm.lastRefresh,
        needsPr = imm._needsPauseRefresh,
      }
    `);
    const prPre = s.json('__p8Pre');
    const prImm = s.json('__p8Imm');
    assert.ok(prPre.tot > 300);
    assert.equal(prImm.tot, undefined, 'P8_PAUSED_REPLACE: stale 3-stop totalSeconds must be cleared immediately');
    assert.equal(prImm.arrive, undefined);
    assert.equal(prImm.complete, false);
    assert.ok(prImm.lr < 0 || prImm.needsPr === true, 'P8_PAUSED_REPLACE: must arm immediate pauseRefresh');

    s.advance(0.4);
    s.drainJobs();
    const prEnd = s.json(`(function()
      local t = Transit.Nav.Trip()
      local l2 = t.multi and t.multi.legs and t.multi.legs[2]
      return {
        paused = t.pausedAtStop,
        tot = t.multi and t.multi.totalSeconds,
        complete = t.multi and t.multi.complete,
        leg2HasIt = (l2 and l2.it ~= nil) and true or false,
        leg2Dest = l2 and l2.dest and l2.dest.key,
        pill = Transit.Pill.State(),
        sheet = Transit.RouteSheet.State(),
      }
    end)()`);
    assert.equal(prEnd.paused, true);
    assert.equal(prEnd.leg2HasIt, true, 'P8_PAUSED_REPLACE: leg 2 route must be populated via immediate pauseRefresh');
    assert.equal(prEnd.leg2Dest, H.TB.key);
    assert.equal(prEnd.complete, true);
    assert.ok(typeof prEnd.tot === 'number' && prEnd.tot < prPre.tot, `totalSeconds must reflect shorter [XR, TB] route (<${prPre.tot}), got ${prEnd.tot}`);
    assert.equal(prEnd.pill.pausedAtStop, true);
    assert.equal(prEnd.pill.line1, '1/2 · Next: Thunder Bluff');
    assert.doesNotMatch(prEnd.pill.line2 || '', /Right here/, 'P8_PAUSED_REPLACE: Pill preview must show real leg instead of Right here');
    assert.equal(prEnd.sheet.stopCount, 2);
    assert.notEqual(prEnd.sheet.headline, prPre.head);
    assert.ok(prEnd.sheet.legs && prEnd.sheet.legs.some(l => /Thunder Bluff/.test(l.to)));
    s.assertNoLuaErrors();
  });

  test('T5-17: Unpaused UpdateMultiStops #raw==1 nil-res guard (P9_SINGLE_DOWNGRADE_NIL_RES), unpaused stale multi/pauseRefresh (P9_UNPAUSED_REPLACE_STALE_AND_PAUSE_REFRESH), open single->multi upgrade (P9_OPEN_SINGLE_TO_MULTI_UPGRADE), and MapLayer/PhoneMap legIt sameDest (P9_MAP_LEGIT_SAMEDEST)', { skip: NO_IZEROTH }, () => {
    // 1) P9_SINGLE_DOWNGRADE_NIL_RES: NextStop() with empty cachedLeg + __mock.inst = nil -> restore __mock.inst = 1 -> UpdateMultiStops({H.TB})
    const s = hordeOG();
    s.startMulti('__p9PlanA', [H.XR, H.RA]);
    s.arriveAtStop(H.XR);
    s.exec(`
      Transit.Nav.UpdateMultiStops(${luaVal([H.XR, H.TB])}, "ordered", false, nil)
      __mock.inst = nil
      Transit.Nav.NextStop()
    `);
    s.drainJobs();
    const a1Before = s.json('(function() local t = Transit.Nav.Trip(); return { dest = t.dest and t.dest.key, hasRes = (t.res ~= nil), paused = t.pausedAtStop } end)()');
    assert.equal(a1Before.dest, H.TB.key);
    assert.equal(a1Before.hasRes, false);
    assert.equal(a1Before.paused, false);

    s.exec(`
      __mock.inst = 1
      Transit.Nav.UpdateMultiStops(${luaVal([H.TB])}, nil, nil, nil)
    `);
    s.advance(0.1);
    s.drainJobs();
    const a1After = s.json(`(function()
      local t = Transit.Nav.Trip()
      local best = t and t.res and t.res.best
      local last = best and best.legs and best.legs[#best.legs]
      return {
        hasStops = (t and t.stops ~= nil),
        dest = t and t.dest and t.dest.key,
        hasRes = (best ~= nil),
        lastTo = last and last.to and last.to.name,
      }
    end)()`);
    assert.equal(a1After.hasStops, false, 'P9_SINGLE_DOWNGRADE_NIL_RES: downgraded to single-stop');
    assert.equal(a1After.dest, H.TB.key);
    assert.equal(a1After.hasRes, true, 'P9_SINGLE_DOWNGRADE_NIL_RES: replan() must populate trip.res for H.TB');
    assert.match(a1After.lastTo || '', /Thunder Bluff/);
    s.assertNoLuaErrors();

    // 1b) Unpaused #raw >= 2 UpdateMultiStops with destSame == true and trip.res == nil (line 851 guard)
    s.reset({
      mode: 'floating',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.startMulti('__p9PlanA2', [H.XR, H.RA]);
    s.arriveAtStop(H.XR);
    s.exec(`
      Transit.Nav.UpdateMultiStops(${luaVal([H.XR, H.TB])}, "ordered", false, nil)
      __mock.inst = nil
      Transit.Nav.NextStop()
    `);
    s.drainJobs();
    assert.equal(s.json('Transit.Nav.Trip().res == nil'), true);
    s.exec(`
      __mock.inst = 1
      Transit.Nav.UpdateMultiStops(${luaVal([H.XR, H.TB, H.RA])}, "ordered", false, nil)
    `);
    s.advance(0.1);
    s.drainJobs();
    const a2After = s.json('(function() local t = Transit.Nav.Trip(); local b = t and t.res and t.res.best; return { hasRes = (b ~= nil), dest = t and t.dest and t.dest.key, n = t and t.stops and #t.stops or 0 } end)()');
    assert.equal(a2After.n, 3);
    assert.equal(a2After.dest, H.TB.key);
    assert.equal(a2After.hasRes, true, 'P9_MULTI_UNPAUSED_NIL_RES: #raw>=2 UpdateMultiStops must replan when trip.res == nil');
    s.assertNoLuaErrors();

    // 2a) P9_UNPAUSED_REPLACE_STALE_AND_PAUSE_REFRESH (B1): En-route [H.XR, H.RA, H.GZ] -> UpdateMultiStops({H.TB, H.RA, H.GZ}, nil)
    s.reset({
      mode: 'floating',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.startMulti('__p9PlanB1', [H.XR, H.RA, H.GZ]);
    s.exec(`
      local t = Transit.Nav.Trip()
      __b1PreTot = t.multi and t.multi.totalSeconds
      Transit.Nav.UpdateMultiStops(${luaVal([H.TB, H.RA, H.GZ])}, "ordered", false, nil)
      local t2 = Transit.Nav.Trip()
      __b1Imm = {
        complete = t2.multi and t2.multi.complete,
        tot = t2.multi and t2.multi.totalSeconds,
        arrive = t2.multi and t2.multi.arrive,
        leg1It = (t2.multi and t2.multi.legs and t2.multi.legs[1] and t2.multi.legs[1].it ~= nil) or false,
        leg2It = (t2.multi and t2.multi.legs and t2.multi.legs[2] and t2.multi.legs[2].it ~= nil) or false,
        leg3It = (t2.multi and t2.multi.legs and t2.multi.legs[3] and t2.multi.legs[3].it ~= nil) or false,
        needsPr = t2._needsPauseRefresh,
      }
    `);
    const b1Imm = s.json('__b1Imm');
    assert.ok(s.json('__b1PreTot') > 0);
    assert.equal(b1Imm.complete, false, 'B1: unpaused replace of active stop must mark multi.complete = false');
    assert.equal(b1Imm.tot, undefined, 'B1: unpaused replace of active stop must clear stale totalSeconds');
    assert.equal(b1Imm.arrive, undefined);
    assert.equal(b1Imm.leg1It, false);
    assert.equal(b1Imm.leg2It, false, 'B1: stale Crossroads -> Ratchet leg must be cleared');
    assert.equal(b1Imm.leg3It, false, 'B1: stale Ratchet -> Gadgetzan leg must be cleared');
    assert.equal(b1Imm.needsPr, true, 'B1: must arm _needsPauseRefresh for arrival');

    s.drainJobs();
    s.exec('Transit.RouteSheet.ShowTrip()');
    const b1AfterReplan = s.json(`(function()
      local t = Transit.Nav.Trip()
      return {
        complete = t.multi and t.multi.complete,
        tot = t.multi and t.multi.totalSeconds,
        leg1Dest = t.multi and t.multi.legs and t.multi.legs[1] and t.multi.legs[1].dest and t.multi.legs[1].dest.key,
        leg1It = (t.multi and t.multi.legs and t.multi.legs[1] and t.multi.legs[1].it ~= nil) or false,
        leg2It = (t.multi and t.multi.legs and t.multi.legs[2] and t.multi.legs[2].it ~= nil) or false,
        sheetHead = Transit.RouteSheet.State().headline,
        needsPr = t._needsPauseRefresh,
      }
    end)()`);
    assert.equal(b1AfterReplan.leg1Dest, H.TB.key);
    assert.equal(b1AfterReplan.leg1It, true);
    assert.equal(b1AfterReplan.leg2It, false, 'B1: leg 2 must remain unrouted after active-leg replan');
    assert.equal(b1AfterReplan.complete, false);
    assert.equal(b1AfterReplan.tot, undefined);
    assert.equal(b1AfterReplan.sheetHead, 'No route');
    assert.equal(b1AfterReplan.needsPr, true);

    s.arriveAtStop(H.TB);
    s.advance(0.4);
    s.drainJobs();
    const b1End = s.json(`(function()
      local t = Transit.Nav.Trip()
      local l2 = t.multi and t.multi.legs and t.multi.legs[2]
      local l3 = t.multi and t.multi.legs and t.multi.legs[3]
      return {
        paused = t.pausedAtStop,
        complete = t.multi and t.multi.complete,
        tot = t.multi and t.multi.totalSeconds,
        leg2It = (l2 and l2.it ~= nil) or false,
        leg2Dest = l2 and l2.dest and l2.dest.key,
        leg3It = (l3 and l3.it ~= nil) or false,
        leg3Dest = l3 and l3.dest and l3.dest.key,
        pill = Transit.Pill.State(),
        sheet = Transit.RouteSheet.State(),
      }
    end)()`);
    assert.equal(b1End.paused, true);
    assert.equal(b1End.complete, true, 'B1: immediate pauseRefresh on arrival at TB must complete TB -> RA -> GZ');
    assert.ok(typeof b1End.tot === 'number' && b1End.tot > 0);
    assert.equal(b1End.leg2It, true);
    assert.equal(b1End.leg2Dest, H.RA.key);
    assert.equal(b1End.leg3It, true);
    assert.equal(b1End.leg3Dest, H.GZ.key);
    assert.equal(b1End.pill.line1, '1/3 · Next: Ratchet');
    assert.doesNotMatch(b1End.pill.line2 || '', /Right here/);
    assert.notEqual(b1End.sheet.headline, 'No route');
    s.assertNoLuaErrors();

    // 2b) P9_UNPAUSED_REPLACE_STALE_AND_PAUSE_REFRESH (B2): En-route [H.XR, H.RA, H.GZ] -> UpdateMultiStops({H.XR, H.TB, H.GZ}, nil) -> arriveAtStop(H.XR)
    s.reset({
      mode: 'floating',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.startMulti('__p9PlanB2', [H.XR, H.RA, H.GZ]);
    s.exec(`
      Transit.Nav.UpdateMultiStops(${luaVal([H.XR, H.TB, H.GZ])}, "ordered", false, nil)
      local t = Transit.Nav.Trip()
      __b2Imm = {
        complete = t.multi and t.multi.complete,
        tot = t.multi and t.multi.totalSeconds,
        leg2It = (t.multi and t.multi.legs and t.multi.legs[2] and t.multi.legs[2].it ~= nil) or false,
        leg3It = (t.multi and t.multi.legs and t.multi.legs[3] and t.multi.legs[3].it ~= nil) or false,
        needsPr = t._needsPauseRefresh,
      }
    `);
    const b2Imm = s.json('__b2Imm');
    assert.equal(b2Imm.complete, false);
    assert.equal(b2Imm.tot, undefined);
    assert.equal(b2Imm.leg2It, false);
    assert.equal(b2Imm.leg3It, false, 'B2: stale Ratchet -> Gadgetzan leg must be cleared when stop 2 changes');
    assert.equal(b2Imm.needsPr, true, 'B2: unpaused upcoming stop replacement must set _needsPauseRefresh');
    s.drainJobs();
    s.arriveAtStop(H.XR);
    s.advance(0.4);
    s.drainJobs();
    const b2End = s.json(`(function()
      local t = Transit.Nav.Trip()
      local l2 = t.multi and t.multi.legs and t.multi.legs[2]
      local l3 = t.multi and t.multi.legs and t.multi.legs[3]
      return {
        paused = t.pausedAtStop,
        complete = t.multi and t.multi.complete,
        leg2It = (l2 and l2.it ~= nil) or false,
        leg2Dest = l2 and l2.dest and l2.dest.key,
        leg3It = (l3 and l3.it ~= nil) or false,
        leg3Dest = l3 and l3.dest and l3.dest.key,
        pill = Transit.Pill.State(),
      }
    end)()`);
    assert.equal(b2End.paused, true);
    assert.equal(b2End.complete, true, 'B2: immediate pauseRefresh on arrival at XR must populate legs 2..3');
    assert.equal(b2End.leg2It, true);
    assert.equal(b2End.leg2Dest, H.TB.key);
    assert.equal(b2End.leg3It, true);
    assert.equal(b2End.leg3Dest, H.GZ.key);
    assert.equal(b2End.pill.pausedAtStop, true);
    assert.equal(b2End.pill.line1, '1/3 · Next: Thunder Bluff');
    assert.doesNotMatch(b2End.pill.line2 || '', /Right here/, 'B2: Pill must display real leg instead of Right here');
    s.assertNoLuaErrors();

    // 2c) PROBE_DELETE_STOP2: En-route [H.XR, H.RA, H.GZ] -> Nav.UpdateMultiStops({H.XR, H.GZ}, "ordered", false, nil)
    s.reset({
      mode: 'floating',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.startMulti('__p10DelPlan', [H.XR, H.RA, H.GZ]);
    s.exec(`
      Transit.Nav.UpdateMultiStops(${luaVal([H.XR, H.GZ])}, "ordered", false, nil)
      local t = Transit.Nav.Trip()
      local l2 = t.multi and t.multi.legs and t.multi.legs[2]
      __p10DelImm = {
        n = t.stops and #t.stops or 0,
        complete = t.multi and t.multi.complete,
        tot = t.multi and t.multi.totalSeconds,
        leg2It = (l2 and l2.it ~= nil) or false,
        leg2Res = (l2 and l2.res ~= nil) or false,
        leg2Dest = l2 and l2.dest and l2.dest.key,
        needsPr = t._needsPauseRefresh,
      }
    `);
    const delImm = s.json('__p10DelImm');
    assert.equal(delImm.n, 2);
    assert.equal(delImm.leg2It, false, 'PROBE_DELETE_STOP2: shifted newLegs[2].it must be nil');
    assert.equal(delImm.leg2Res, false, 'PROBE_DELETE_STOP2: shifted newLegs[2].res must be nil');
    assert.equal(delImm.leg2Dest, H.GZ.key);
    assert.equal(delImm.complete, false, 'PROBE_DELETE_STOP2: multi.complete must be false');
    assert.equal(delImm.tot, undefined, 'PROBE_DELETE_STOP2: multi.totalSeconds must be nil');
    assert.equal(delImm.needsPr, true, 'PROBE_DELETE_STOP2: _needsPauseRefresh must be armed');
    s.drainJobs();
    s.arriveAtStop(H.XR);
    s.advance(0.4);
    s.drainJobs();
    const delEnd = s.json(`(function()
      local t = Transit.Nav.Trip()
      local l2 = t.multi and t.multi.legs and t.multi.legs[2]
      local lastLeg = l2 and l2.it and l2.it.legs and l2.it.legs[#l2.it.legs]
      local flyFrom = nil
      local steps = {}
      for _, lg in ipairs((l2 and l2.it and l2.it.legs) or {}) do
        if lg.mode == "fly" and lg.from then flyFrom = lg.from.name end
        steps[#steps + 1] = (lg.from and lg.from.name or "?") .. " -> " .. (lg.to and lg.to.name or "?")
      end
      return {
        paused = t.pausedAtStop,
        complete = t.multi and t.multi.complete,
        tot = t.multi and t.multi.totalSeconds,
        leg2It = (l2 and l2.it ~= nil) or false,
        leg2Dest = l2 and l2.dest and l2.dest.key,
        leg2FlyFrom = flyFrom,
        leg2Steps = table.concat(steps, " | "),
        leg2To = lastLeg and lastLeg.to and lastLeg.to.name,
        pill = Transit.Pill.State(),
      }
    end)()`);
    assert.equal(delEnd.paused, true);
    assert.equal(delEnd.complete, true, 'PROBE_DELETE_STOP2: arrival at H.XR must trigger pauseRefresh');
    assert.ok(typeof delEnd.tot === 'number' && delEnd.tot > 0);
    assert.equal(delEnd.leg2It, true);
    assert.equal(delEnd.leg2Dest, H.GZ.key);
    assert.match(delEnd.leg2FlyFrom || '', /Crossroads/, 'PROBE_DELETE_STOP2: leg 2 must fly from Crossroads, not deleted Ratchet');
    assert.doesNotMatch(delEnd.leg2Steps || '', /Ratchet/, 'PROBE_DELETE_STOP2: leg 2 must not route via deleted Ratchet');
    assert.match(delEnd.leg2To || '', /Gadgetzan/);
    assert.equal(delEnd.pill.pausedAtStop, true);
    assert.equal(delEnd.pill.line1, '1/2 · Next: Gadgetzan');
    assert.doesNotMatch(delEnd.pill.line2 || '', /Right here/);
    s.assertNoLuaErrors();

    // 2d) PROBE_PAUSED_DELETE_STOP2: Paused at H.XR on [H.XR, H.RA, H.GZ] -> Nav.UpdateMultiStops({H.XR, H.GZ}, "ordered", false, nil)
    s.reset({
      mode: 'floating',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.startMulti('__p10PDelPlan', [H.XR, H.RA, H.GZ]);
    s.arriveAtStop(H.XR);
    s.exec(`
      Transit.Nav.UpdateMultiStops(${luaVal([H.XR, H.GZ])}, "ordered", false, nil)
      local t = Transit.Nav.Trip()
      local l2 = t.multi and t.multi.legs and t.multi.legs[2]
      __p10PDelImm = {
        complete = t.multi and t.multi.complete,
        tot = t.multi and t.multi.totalSeconds,
        leg2It = (l2 and l2.it ~= nil) or false,
        needsPr = t._needsPauseRefresh,
        lr = t.lastRefresh,
      }
    `);
    const pdelImm = s.json('__p10PDelImm');
    assert.equal(pdelImm.leg2It, false, 'PROBE_PAUSED_DELETE_STOP2: shifted newLegs[2].it must be nil');
    assert.equal(pdelImm.complete, false);
    assert.equal(pdelImm.tot, undefined);
    assert.equal(pdelImm.needsPr, true);
    assert.ok(pdelImm.lr < 0);
    s.advance(0.4);
    s.drainJobs();
    const pdelEnd = s.json(`(function()
      local t = Transit.Nav.Trip()
      local l2 = t.multi and t.multi.legs and t.multi.legs[2]
      local lastLeg = l2 and l2.it and l2.it.legs and l2.it.legs[#l2.it.legs]
      local flyFrom = nil
      local steps = {}
      for _, lg in ipairs((l2 and l2.it and l2.it.legs) or {}) do
        if lg.mode == "fly" and lg.from then flyFrom = lg.from.name end
        steps[#steps + 1] = (lg.from and lg.from.name or "?") .. " -> " .. (lg.to and lg.to.name or "?")
      end
      return {
        paused = t.pausedAtStop,
        complete = t.multi and t.multi.complete,
        tot = t.multi and t.multi.totalSeconds,
        leg2It = (l2 and l2.it ~= nil) or false,
        leg2Dest = l2 and l2.dest and l2.dest.key,
        leg2FlyFrom = flyFrom,
        leg2Steps = table.concat(steps, " | "),
        leg2To = lastLeg and lastLeg.to and lastLeg.to.name,
        pill = Transit.Pill.State(),
      }
    end)()`);
    assert.equal(pdelEnd.paused, true);
    assert.equal(pdelEnd.complete, true, 'PROBE_PAUSED_DELETE_STOP2: immediate pauseRefresh must complete');
    assert.ok(typeof pdelEnd.tot === 'number' && pdelEnd.tot > 0);
    assert.equal(pdelEnd.leg2It, true);
    assert.equal(pdelEnd.leg2Dest, H.GZ.key);
    assert.match(pdelEnd.leg2FlyFrom || '', /Crossroads/, 'PROBE_PAUSED_DELETE_STOP2: leg 2 must fly from Crossroads, not deleted Ratchet');
    assert.doesNotMatch(pdelEnd.leg2Steps || '', /Ratchet/, 'PROBE_PAUSED_DELETE_STOP2: leg 2 must not route via deleted Ratchet');
    assert.match(pdelEnd.leg2To || '', /Gadgetzan/);
    assert.equal(pdelEnd.pill.line1, '1/2 · Next: Gadgetzan');
    assert.doesNotMatch(pdelEnd.pill.line2 || '', /Right here/);
    s.assertNoLuaErrors();

    // 2e) PROBE_SWAP_2_3: En-route [H.XR, H.RA, H.GZ] -> Nav.UpdateMultiStops({H.XR, H.GZ, H.RA}, "ordered", false, nil)
    s.reset({
      mode: 'floating',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.startMulti('__p10SwapPlan', [H.XR, H.RA, H.GZ]);
    s.exec(`
      Transit.Nav.UpdateMultiStops(${luaVal([H.XR, H.GZ, H.RA])}, "ordered", false, nil)
      local t = Transit.Nav.Trip()
      local l2 = t.multi and t.multi.legs and t.multi.legs[2]
      local l3 = t.multi and t.multi.legs and t.multi.legs[3]
      __p10SwapImm = {
        complete = t.multi and t.multi.complete,
        tot = t.multi and t.multi.totalSeconds,
        leg2It = (l2 and l2.it ~= nil) or false,
        leg3It = (l3 and l3.it ~= nil) or false,
        leg2Dest = l2 and l2.dest and l2.dest.key,
        leg3Dest = l3 and l3.dest and l3.dest.key,
        needsPr = t._needsPauseRefresh,
      }
    `);
    const swapImm = s.json('__p10SwapImm');
    assert.equal(swapImm.leg2It, false, 'PROBE_SWAP_2_3: swapped newLegs[2].it must be nil');
    assert.equal(swapImm.leg3It, false, 'PROBE_SWAP_2_3: swapped newLegs[3].it must be nil');
    assert.equal(swapImm.leg2Dest, H.GZ.key);
    assert.equal(swapImm.leg3Dest, H.RA.key);
    assert.equal(swapImm.complete, false, 'PROBE_SWAP_2_3: multi.complete must be false');
    assert.equal(swapImm.tot, undefined, 'PROBE_SWAP_2_3: multi.totalSeconds must be nil');
    assert.equal(swapImm.needsPr, true, 'PROBE_SWAP_2_3: _needsPauseRefresh must be true');
    s.assertNoLuaErrors();

    // 3) P9_OPEN_SINGLE_TO_MULTI_UPGRADE: Open owned single-stop RouteSheet syncs external single->multi UpdateMultiStops
    s.reset({
      mode: 'floating',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.planSheet([H.XR]);
    s.followSheet();
    s.exec('Transit.RouteSheet.ShowTrip()');
    assert.equal(s.json('Transit.RouteSheet.IsShown()'), true);
    assert.equal(s.json('Transit.RouteSheet.State().multi'), false);

    s.planMulti('__p9UpPlan', [H.XR, H.RA]);
    s.exec(`
      Transit.Nav.UpdateMultiStops(${luaVal([H.XR, H.RA])}, "ordered", false, __p9UpPlan)
      __p9UpSheetImm = Transit.RouteSheet.State()
    `);
    const upSheetImm = s.json('__p9UpSheetImm');
    assert.equal(upSheetImm.multi, true, 'P9_OPEN_SINGLE_TO_MULTI_UPGRADE: Nav.On must synchronously upgrade open owned RouteSheet');
    assert.equal(upSheetImm.stopCount, 2);
    assert.deepEqual(upSheetImm.stopKeys, [H.XR.key, H.RA.key]);
    s.drainJobs();
    const upSheet = s.json('Transit.RouteSheet.State()');
    assert.equal(upSheet.multi, true);
    assert.equal(upSheet.stopCount, 2);
    assert.deepEqual(upSheet.stopKeys, [H.XR.key, H.RA.key]);

    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.GZ)})`);
    const upAdd = s.waitForSheet();
    assert.equal(upAdd.multi, true);
    assert.equal(upAdd.stopCount, 3, 'P9_OPEN_SINGLE_TO_MULTI_UPGRADE: AddStop(H.GZ) must preserve H.RA');
    assert.deepEqual(upAdd.stopKeys, [H.XR.key, H.RA.key, H.GZ.key]);
    s.assertNoLuaErrors();

    // 3b) Hosted open single->multi immediate AddStop (before async replan finishes) + OnUpdate taxi/selftest preemption fallback
    const sHosted = hordeOG({ mode: 'hosted' });
    sHosted.exec(`__script(iZeroth.AppButton("transit"), "OnClick"); Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    sHosted.waitForSheet();
    sHosted.exec('__script(Transit.RouteSheet.FollowButton(), "OnClick")');
    sHosted.drainJobs();
    assert.equal(sHosted.json('Transit.RouteSheet.IsShown()'), true);
    assert.equal(sHosted.json('Transit.RouteSheet.State().multi'), false);
    sHosted.exec(`
      Transit.Nav.UpdateMultiStops(${luaVal([H.TB, H.RA])}, "ordered", false, nil)
      Transit.RouteSheet.AddStop(${luaVal(H.GZ)})
    `);
    const upHostedAdd = sHosted.waitForSheet();
    assert.equal(upHostedAdd.multi, true);
    assert.deepEqual(upHostedAdd.stopKeys, [H.TB.key, H.RA.key, H.GZ.key], 'P9_OPEN_SINGLE_TO_MULTI_UPGRADE (hosted immediate AddStop)');

    // OnUpdate fallback when UnitOnTaxi + selftest preempts replan on single->multi upgrade
    sHosted.reset({
      mode: 'hosted',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    sHosted.exec(`__script(iZeroth.AppButton("transit"), "OnClick"); Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    sHosted.waitForSheet();
    sHosted.exec('__script(Transit.RouteSheet.FollowButton(), "OnClick")');
    sHosted.drainJobs();
    sHosted.exec(`
      __mock.taxi = true
      Transit.Nav.UpdateMultiStops(${luaVal([H.TB, H.RA])}, "ordered", false, nil)
      SlashCmdList.TRANSIT("selftest")
    `);
    sHosted.drainJobs();
    sHosted.advance(0.4);
    sHosted.drainJobs();
    const upTaxi = sHosted.json('Transit.RouteSheet.State()');
    assert.equal(upTaxi.multi, true, 'P9_OPEN_SINGLE_TO_MULTI_UPGRADE: OnUpdate must sync upgrade even when taxi+selftest preempts replan');
    assert.deepEqual(upTaxi.stopKeys, [H.TB.key, H.RA.key]);
    sHosted.assertNoLuaErrors();

    // 4) P9_MAP_LEGIT_SAMEDEST: Direct t.stops[2] = H.TB + NextStop() with __mock.inst = nil -> MapLayer/PhoneMap legIt(2) must check sameDest
    sHosted.reset({
      mode: 'hosted',
      faction: 'Horde',
      pos: { map: 1, x: H.OG_INN.x, y: H.OG_INN.y },
      knownTaxi: 'all',
      epochs: 'clear',
      worldMap: { shown: true, mapID: 1414 },
    });
    sHosted.exec(`
      __p9MapPlan = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.RA])}, { mode = "ordered" }, function(p) __p9MapPlan = p end)
    `);
    sHosted.drainJobs();
    sHosted.exec('Transit.Nav.FollowMulti(__p9MapPlan)');
    sHosted.drainJobs();
    sHosted.exec('__script(iZeroth.AppButton("map"), "OnClick"); Transit.PhoneMap.Load("continent"); Transit.MapLayer.Redraw()');
    sHosted.arriveAtStop(H.XR);
    sHosted.exec(`
      local t = Transit.Nav.Trip()
      t.stops[2] = ${luaVal(H.TB)}
      __mock.inst = nil
      Transit.Nav.NextStop()
    `);
    sHosted.drainJobs();
    sHosted.exec('Transit.MapLayer.Redraw(); Transit.PhoneMap.Redraw()');
    const activeLinesML = sHosted.inspectMapLines().filter(l => l.visible && l.effectiveAlpha >= 0.85);
    const activeLinesPM = sHosted.inspectPhoneMapLines().filter(l => l.visible && l.effectiveAlpha >= 0.85);
    assert.equal(activeLinesML.length, 0, 'P9_MAP_LEGIT_SAMEDEST: MapLayer must draw 0 active lines for mismatched unrouted leg 2');
    assert.equal(activeLinesPM.length, 0, 'P9_MAP_LEGIT_SAMEDEST: PhoneMap must draw 0 active lines for mismatched unrouted leg 2');

    sHosted.exec('Transit.Nav.Trip().multi.legs[1] = nil; Transit.MapLayer.Redraw(); Transit.PhoneMap.Redraw()');
    assert.equal(sHosted.json('Transit.MapLayer.State().lines'), 0, 'P9_MAP_LEGIT_SAMEDEST: MapLayer.State().lines == 0 when only mismatched leg 2 exists');
    assert.equal(sHosted.json('Transit.PhoneMap.State().lines'), 0, 'P9_MAP_LEGIT_SAMEDEST: PhoneMap.State().lines == 0 when only mismatched leg 2 exists');
    sHosted.assertNoLuaErrors();
  });
});

// Wave 2C: live vessel boarding (Nav.IsAboardVessel), voyage survival across the continent change, missed-boat recovery, /transit commands.
describe('Tier 5 — Wave 2C: boarding detection, voyage survival, slash commands', () => {
  // Horde at the Orgrimmar zeppelin tower with OG_UC calibrated to leave `leaveIn` s from now; the trip to Undercity is followed.
  // Spirit is stopped, so only the boarding logic (not a path deviation) can re-plan.
  function zeppelinTrip(leaveIn = 20) {
    const s = hordeOG();
    const t0 = s.now();
    s.setEpochs({ OG_UC: { e: t0 - (60 - leaveIn), acc: 0.3 } });
    s.setPos(1, 1320, -4647);
    s.exec(`__w2 = nil; Transit.MultiRoute.PlanAsync(${luaVal([H.UC, H.BB])}, { mode = "ordered", fixedEnd = false }, function(p) __w2 = p end)`);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__w2); __w2replans = 0; Transit.Nav.On(function(ev) if ev == "replan" then __w2replans = __w2replans + 1 end end)');
    s.drainJobs();                                    // (the "follow" job starts the spirit; it is stopped after it)
    s.exec('Transit.Spirit.Stop(); __w2replans = 0');
    assert.equal(s.json('(function() for _, l in ipairs(Transit.Nav.Trip().res.best.legs) do if l.mode == "zeppelin" then return l.route end end end)()'), 'OG_UC', 'the trip rides the OG_UC zeppelin');
    // the DB2 voyage polylines are kept apart from the ground ones (polys[li] is walk / ride / fly only)
    const tp = s.json('(function() local p = Transit.Nav.Trip().polys; local t = p and p.transport and p.transport[2]; local o = {}; for m, subs in pairs(t or {}) do o[#o + 1] = tostring(m) .. ":" .. #subs end; table.sort(o); return { maps = o, zep = p and p[2] ~= nil } end)()');
    assert.ok(tp.maps.length >= 1, 'polys.transport[2] has the zeppelin voyage per map: ' + JSON.stringify(tp));
    assert.equal(tp.zep, false, 'polys[2] (the zeppelin leg) stays unset');
    return s;
  }
  const zepLeg = 'local zl; for _, l in ipairs(Transit.Nav.Trip().res.best.legs) do if l.mode == "zeppelin" then zl = l end end';
  // the player rides the live vessel for `sec` seconds (position follows it each second)
  function ride(s, sec) {
    s.exec(`for i = 1, ${sec} do
      for _, v in ipairs(Transit.Clock.LiveVessels(Transit.State.Now(), __mock.inst)) do
        if v.key == "OG_UC" then __mock.px, __mock.py = v.x, v.y end
      end
      __mock.speed = 0
      __tick(1)
    end`);
  }

  test('T5-2C-01: a zeppelin that left while the player stood on land 400 yd away is re-planned at once (once per departure)', () => {
    const s = zeppelinTrip(20);
    s.advance(4);                                     // the short walk to the tower is over: the zeppelin leg is current
    s.exec('__w2replans = 0; __mock.px, __mock.py = 1720, -4647');    // walked off (no world change, so no PLAYER_ENTERING_WORLD)
    s.advance(18);                                    // before departure + 8 s: nothing yet
    assert.equal(s.json('Transit.Nav.Trip().missedReplanFor'), null);
    s.advance(14);
    const key = s.json('Transit.Nav.Trip().missedReplanFor');
    assert.match(String(key), /^OG_UC@/, 'a missed vessel triggers the re-plan');
    assert.ok(s.json('__w2replans') >= 1, 'the itinerary was re-planned');
    assert.equal(s.json(`(function() ${zepLeg}; return zl and Transit.Nav.IsAboardVessel(zl, { map = 1, x = 1720, y = -4647 }, Transit.State.Now()) or false end)()`), false);
    s.assertNoLuaErrors();
  });

  test('T5-2C-02: riding the zeppelin latches aboard; the re-plan stays frozen and PLAYER_ENTERING_WORLD on the arrival continent keeps the voyage', () => {
    const s = zeppelinTrip(20);
    ride(s, 70);                                      // boarded, departed, ~50 s in
    assert.equal(s.json('Transit.Nav.Trip().aboardRoute'), 'OG_UC', 'the boarding latch is set');
    assert.equal(s.json('Transit.Nav.Trip().missedReplanFor'), null, 'a rider is never "missed"');
    assert.equal(s.json('__w2replans'), 0, 'no re-plan while aboard');
    // the world changes to the arrival continent well before the dock
    s.exec(`
      Transit.Nav.Trip().boarding = nil
      __w2res = Transit.Nav.Trip().res
      local t = Transit.State.Now()
      local dep = ${s.now()} -- placeholder, replaced below
      for c = 0, 350, 2 do
        local m, x, y = Transit.Clock.PosAt("OG_UC", c)
        if m == 0 and math.sqrt((x - 2062.4) ^ 2 + (y - 293) ^ 2) > 300 then __mock.inst, __mock.px, __mock.py = m, x, y; break end
      end
      __fire("PLAYER_ENTERING_WORLD")
    `);
    s.advance(4);
    assert.equal(s.json('__mock.inst'), 0, 'the player is on the arrival continent');
    assert.equal(s.json('Transit.Nav.Trip().res == __w2res'), true, 'the voyage plan was not replaced mid-ocean');
    assert.equal(s.json('__w2replans'), 0);
    s.assertNoLuaErrors();
  });

  test('T5-2C-03: landed at the dock (PLAYER_ENTERING_WORLD, not mid-voyage) re-plans as before', () => {
    const s = zeppelinTrip(20);
    ride(s, 160);                                     // the whole voyage: the zeppelin leg is over
    s.exec(`__w2replans = 0; __mock.inst, __mock.px, __mock.py = 0, 2062.4, 293; __fire("PLAYER_ENTERING_WORLD")`);
    s.advance(3);
    assert.ok(s.json('__w2replans') >= 1, 'a re-plan from the arrival dock');
    s.assertNoLuaErrors();
  });

  test('T5-2C-04: /transit commands: status counts form samples, home / bank / ah / map route through the shared helpers', () => {
    const s = hordeOG();
    s.exec(`local c = Transit.State.CharDB(); c.speeds.form = { [1] = { 7, 7, 7 }, [3] = { 9 } }; __mock.log = {}; SlashCmdList.TRANSIT("status")`);
    assert.ok(s.json('__mock.log').some(l => /form [-\d.]+ \(4 samples\)/.test(l)), 'form samples are totalled over the form buckets');
    s.exec(`
      __k = {}
      Transit.UI.PlanNearest = function(k) __k[#__k + 1] = k end
      Transit.POI.HasCategory = function() return true end
      Transit.UI.ToggleMap = function() __k[#__k + 1] = "map" end
      SlashCmdList.TRANSIT("bank"); SlashCmdList.TRANSIT("ah"); SlashCmdList.TRANSIT("auction"); SlashCmdList.TRANSIT("repair"); SlashCmdList.TRANSIT("trainer"); SlashCmdList.TRANSIT("map")
    `);
    assert.deepEqual(s.json('__k'), ['bank', 'auction', 'auction', 'repair', 'trainer', 'map']);
    s.exec('SlashCmdList.TRANSIT("home")');
    s.drainJobs();
    assert.match(s.json('Transit.Nav.Trip() and Transit.Nav.Trip().dest.name') || '', /Orgrimmar/, '/transit home follows the hearthstone bind');
    s.exec('Transit.Nav.Stop(); __mock.log = {}; SlashCmdList.TRANSIT("inn:orgrimmar")');
    s.drainJobs();
    assert.match(s.json('Transit.Nav.Trip() and Transit.Nav.Trip().dest.key') || '', /^inn:/, 'inn:<name> still picks an inn');
    s.assertNoLuaErrors();
  });

  test('T5-2C-05: an uncalibrated zeppelin departing early survives mid-ride Clock.Sample calibration + continent change and unlatches at the arrival dock', () => {
    const s = hordeOG();
    s.exec('if TransitDB then TransitDB.clocks = {} end');
    s.setPos(1, 1318.1, -4658);
    s.exec(`Transit.Nav.Plan(${luaVal(H.UC)}, function(res, ctx) Transit.Nav.Follow(${luaVal(H.UC)}, res, 1, ctx) end)`);
    s.drainJobs();
    s.exec('Transit.Spirit.Stop()');
    assert.equal(s.json(`(function() ${zepLeg}; return zl and zl.estimatedWait == true end)()`), true);
    // Real zeppelin departs 5 s from now (~174 s before estimated legDep): Clock.Sample calibrates mid-air without replacing the voyage
    s.exec(`for sec = 1, 130 do
      local m, x, y = Transit.Clock.PosAt("OG_UC", 55 + sec)
      local prev = __mock.inst
      __mock.inst, __mock.px, __mock.py = m, x, y
      if m ~= prev then __fire("PLAYER_ENTERING_WORLD") end
      __tick(1)
      for _ = 1, 40 do __tick(0.05); if not Transit.Jobs.ForegroundName() then break end end
    end`);
    assert.equal(s.json('(select(2, Transit.Clock.Epochs())) >= 1'), true, 'Clock.Sample calibrated OG_UC during the ride');
    assert.equal(s.json('(function() local l = Transit.Nav.Trip().res.best.legs; return #l == 1 and (l[1].mode == "walk" or l[1].mode == "ride") end)()'), true,
      'landing at Undercity unlatches at once and re-plans to the final walk leg without waiting out phantom P/2 wait');
    s.assertNoLuaErrors();
  });

  test('T5-2C-06: a late walker 47 yd from the tower never false-latches aboard; Deeprun Tram (map 369) latches TRAM_N cleanly', () => {
    const s = hordeOG();
    const t0 = s.now();
    s.setEpochs({ OG_UC: { e: t0 - 45, acc: 0.3 } });   // departs in 15 s
    s.setPos(1, 1365, -4658);                           // 46.9 yd from tower (inside NEAR_DOCK)
    s.exec(`__w2replans = 0; Transit.Nav.On(function(ev) if ev == "replan" then __w2replans = __w2replans + 1 end end)
      Transit.Nav.Plan(${luaVal(H.UC)}, function(res, ctx) Transit.Nav.Follow(${luaVal(H.UC)}, res, 1, ctx) end)`);
    s.drainJobs();
    s.exec('Transit.Spirit.Stop(); __w2replans = 0; Transit.Nav.Trip().lastPlan = __mock.t + 20');
    s.advance(33);
    s.drainJobs();
    assert.equal(s.json('Transit.Nav.Trip().aboardRoute'), null, 'stationary walker 47 yd from tower never false-latched');
    assert.match(String(s.json('Transit.Nav.Trip().missedReplanFor')), /^OG_UC@/, 'missedVessel triggers cleanly');
    assert.ok(s.json('__w2replans') >= 1);
    s.assertNoLuaErrors();

    // Deeprun Tram (Map 369) portal entry + TRAM_N ride
    const a = createSession({ faction: 'Alliance', pos: { map: 0, x: -8346.5, y: 514 }, knownTaxi: [], epochs: 'clear' });
    const ta = a.now();
    a.setEpochs({ TRAM_N: { e: ta - 69.7, acc: 0.3 } });
    a.exec(`Transit.Nav.Plan(${luaVal(A.IF)}, function(res, ctx) Transit.Nav.Follow(${luaVal(A.IF)}, res, 1, ctx) end)`);
    a.drainJobs();
    a.exec('__mock.inst, __mock.px, __mock.py = 369, 80.2, 2490.9; __fire("PLAYER_ENTERING_WORLD")');
    a.advance(3);
    a.drainJobs();
    a.exec('Transit.Spirit.Stop(); __trReplans = 0; Transit.Nav.On(function(ev) if ev == "replan" then __trReplans = __trReplans + 1 end end)');
    a.exec(`for _ = 1, 65 do
      for _, v in ipairs(Transit.Clock.LiveVessels(Transit.State.Now(), 369)) do
        if v.key == "TRAM_N" then __mock.px, __mock.py = v.x, v.y end
      end
      __tick(1)
    end`);
    assert.equal(a.json('Transit.Nav.Trip().aboardRoute'), 'TRAM_N');
    assert.equal(a.json('__trReplans'), 0, 'no mid-tram replans on Map 369');
    a.assertNoLuaErrors();

    // a final-leg vessel running 5-15 s late (dest IS the arrival tower, so legs[#legs] is the zeppelin) stays protected during the +20 s grace
    const late = hordeOG();
    const tl0 = late.now();
    late.setEpochs({ OG_UC: { e: tl0 - 40, acc: 0.3 } });
    late.setPos(1, 1320, -4647);
    const ucDock = { key: 'dk:OG_UC:2', name: 'Undercity zeppelin tower', map: 0, x: 2062.4, y: 293 };
    late.exec(`Transit.Nav.Plan(${luaVal(ucDock)}, function(res, ctx) Transit.Nav.Follow(${luaVal(ucDock)}, res, 1, ctx) end)`);
    late.drainJobs();
    late.exec('Transit.Spirit.Stop(); __lateReplans = 0; Transit.Nav.On(function(ev) if ev == "replan" then __lateReplans = __lateReplans + 1 end end)');
    assert.equal(late.json('(function() local legs = Transit.Nav.Trip().res.best.legs; return legs[#legs].mode end)()'), 'zeppelin');
    late.exec(`
      local legs = Transit.Nav.Trip().res.best.legs
      local last = legs[#legs]
      local rem = math.floor(last.arrive - Transit.State.Now())
      -- ride normally until 10 s before planned arrival, then hold 60 yd off the arrival tower until +10 s past last.arrive
      for i = 1, rem - 10 do
        for _, m in ipairs({ 1, 0 }) do
          for _, v in ipairs(Transit.Clock.LiveVessels(Transit.State.Now(), m)) do
            if v.key == "OG_UC" then __mock.inst, __mock.px, __mock.py = v.map, v.x, v.y end
          end
        end
        __mock.speed = 0
        __tick(1)
      end
      __mock.inst, __mock.px, __mock.py = 0, 2062.4 + 60, 293
      for _ = 1, 20 do __tick(1) end
    `);
    assert.equal(late.json('Transit.Nav.CurrentLeg(Transit.Nav.Trip().res.best, Transit.State.Now())'), null, 'past planned arrive');
    assert.equal(late.json('__lateReplans'), 0, 'final transport leg +20s aboard grace suppresses mid-air replan');
    late.setPos(0, 2062.4, 293);
    late.advance(0.5);
    assert.equal(late.json('Transit.Nav.Trip()'), null, 'touching down at the dock completes the trip');
    late.assertNoLuaErrors();
  });
});

// Wave 5 / 5B - hostile input, combat, scale and GC regressions of the standalone desktop (every test also runs hosted: no iZeroth is needed)
describe('Tier 5 — Wave 5B: Standalone Desktop Security, Combat & Scale Regressions', () => {
  // the table inside a module's upvalue (debug.getupvalue on one of its closures): how the tests see Core/ClockSync.lua's private state
  const upvalue = (s, fn, name) => s.exec(`__uv = nil; local f = ${fn}; local i = 1
    while true do local n, v = debug.getupvalue(f, i); if not n then break end; if n == ${luaVal(name)} then __uv = v; break end; i = i + 1 end`);
  const lastInboundSize = (s) => { upvalue(s, 'Transit.ClockSync.ResetState', 'lastInbound'); return s.json('(function() local n = 0 for _ in pairs(__uv) do n = n + 1 end return n end)()'); };
  const storeKeys = (s) => s.json('(function() local o = {} for k in pairs(Transit.Clock.Epochs(Transit.State.Now())) do o[#o + 1] = k end table.sort(o) return o end)()');

  test('T5-SE-01: Hostile addon channels — Friends LOC nan/inf/1e16, the Liang-Barsky clipper at 1e16, and a ClockSync YELL unknown-RouteKey flood', () => {
    const s = hordeOG();

    // --- Friends: a pending whisper request, then hostile LOC replies from the right friend ---
    s.exec('__loc = {}; Transit.Friends.On(function(ev, a) if ev == "located" then __loc[#__loc + 1] = a end end)');
    const asked = s.json('{ Transit.Friends.Request("Baine") }');
    assert.equal(asked[0], true);
    const id = asked[1];
    const loc = (map, x, y, zone = 'Barrens') => `LOC|${id}|${map}|${x}|${y}|Horde|${zone}`;
    const hostile = [
      loc(1, 'nan', 0), loc(1, 0, 'nan'), loc(1, 'inf', 0), loc(1, 0, 'inf'), loc(1, '-inf', 0), loc(1, 0, '-inf'), loc('nan', 0, 0), loc('inf', 0, 0),
      loc(1, '1e16', 0), loc(1, 0, '1e16'), loc(1, '-1e16', '1e16'), loc(1, '1e999', 0), loc(1, 0, '-1e999'), loc('1e16', 0, 0), loc(-1, 0, 0), loc(1.5, 0, 0),
      loc(1, '50001', 0), loc(1, '', ''), loc('', '', ''), `LOC|${id}`, `LOC|${id}|1`,
    ];
    for (const msg of hostile) {
      s.exec(`__fire("CHAT_MSG_ADDON", "iZTransitLoc", ${luaVal(msg)}, "WHISPER", "Baine")`);
      assert.equal(s.json('Transit.Friends.Outgoing().state'), 'waiting', 'dropped: ' + msg);
    }
    s.advance(0.5);
    assert.equal(s.json('Transit.Friends.Outgoing().state'), 'waiting', 'every hostile LOC is dropped: the request is still waiting');
    assert.equal(s.json('#__loc'), 0, 'no "located" event');
    assert.equal(s.json('Transit.Nav.Trip()'), null);
    // a spoofed sender is dropped too (only the asked friend answers), then the genuine reply still works
    s.exec(`__fire("CHAT_MSG_ADDON", "iZTransitLoc", ${luaVal(loc(1, -441.8, -2596.1))}, "WHISPER", "Mallory")`);
    assert.equal(s.json('Transit.Friends.Outgoing().state'), 'waiting');
    s.exec(`__fire("CHAT_MSG_ADDON", "iZTransitLoc", ${luaVal(loc(1, -441.8, -2596.1, 'Crossroads'))}, "WHISPER", "Baine")`);
    assert.equal(s.json('Transit.Friends.Outgoing().state'), 'located');
    assert.deepEqual(s.json('{ __loc[1].map, __loc[1].x, __loc[1].y }'), [1, -441.8, -2596.1]);
    s.assertNoLuaErrors();

    // --- the clipper: a segment of 1e16 yd never spins the dash loop, the line budget holds ---
    const clip = s.json(`(function()
      local RG, o = Transit.RouteGeometry, {}
      local emitted, worst = 0, 0
      local function timed(...)
        local t = os.clock()
        RG.DashSegment(...)
        local ms = (os.clock() - t) * 1000
        if ms > worst then worst = ms end
      end
      local count = function() emitted = emitted + 1 end
      for i = 1, 50 do
        timed(0, 0, 1e16, 1e16, 0, 9, 6, -10, -10, 1010, 670, count)
        timed(-1e16, 3, 1e16, 7, 0, 9, 6, -10, -10, 1010, 670, count)
        timed(0/0, 0, 1, 1, 0, 9, 6, 0, 0, 10, 10, count)
        timed(0, 0, math.huge, 1, 0, 9, 6, 0, 0, 10, 10, count)
      end
      o.ms = worst
      o.emitted = emitted
      o.nanClip = { RG.ClipT(0/0, 0, 1, 1, 0, 0, 10, 10) }
      o.infClip = { RG.ClipT(0, 0, math.huge, 1, 0, 0, 10, 10) }
      o.huge = { RG.ClipT(0, 0, 1e16, 1e16, -10, -10, 1010, 670) }
      -- a stopped dash run reports it
      local n = 0
      local _, stopped = RG.DashSegment(0, 0, 1e16, 1e16, 0, 9, 6, -10, -10, 1010, 670, function() n = n + 1; return n >= 5 end)
      o.stopped = { n, stopped }
      return o
    end)()`);
    assert.ok(clip.ms < 20, `the slowest of 200 hostile segments took ${clip.ms.toFixed(2)} ms (< 20 ms)`);
    assert.ok(clip.emitted <= 50 * 2 * 4096, 'each dash loop is iteration-guarded');
    assert.deepEqual(clip.nanClip, [], 'NaN end -> nil');
    assert.deepEqual(clip.infClip, [], 'infinite end -> nil');
    assert.ok(clip.huge[0] === 0 && clip.huge[1] < 1e-10, 'the visible slice of a 1e16 segment is its first sliver');
    assert.deepEqual(clip.stopped, [5, true]);

    // --- the world map: a followed ground leg whose path carries 1e16 / NaN / inf points, drawn on the live map ---
    const m = hordeOG({ knownTaxi: [], worldMap: { shown: true, mapID: 1414 } });
    m.exec(`Transit.Nav.Plan(${luaVal(H.XR)}, function(res, ctx) Transit.Nav.Follow(${luaVal(H.XR)}, res, 1, ctx) end)`);
    m.drainJobs();
    m.advance(0.5);
    assert.equal(m.json('Transit.Nav.Trip().res.best.legs[1].mode'), 'ride', 'a ground leg: dashed on the map');
    assert.ok(m.json('Transit.MapLayer.State().lines') > 0, 'the honest path is drawn');
    const pts = [];
    for (let i = 0; i < 60; i++) pts.push(`{ x = ${i % 2 ? '1e16' : '-1e16'}, y = ${i % 3 ? '-1e16' : '1e16'} }`);
    pts.push('{ x = 0/0, y = 1 }', '{ x = math.huge, y = -math.huge }', '{ x = 1e308, y = 1e308 }', `{ x = ${H.OG.x}, y = ${H.OG.y} }`, '{ x = 1e16, y = 1e16 }');
    m.exec(`local t = Transit.Nav.Trip(); t.polys = t.polys or {}; t.polys[1] = { ${pts.join(', ')} }; t._rev = (t._rev or 0) + 1
      __ms = {}
      for i = 1, 5 do local c = os.clock(); Transit.MapLayer.Redraw(); __ms[i] = (os.clock() - c) * 1000 end`);
    const lines = m.json('Transit.MapLayer.State().lines');
    assert.ok(lines > 0 && lines <= 600, `MAX_LINES (600) holds: ${lines} lines`);
    // 20 ms is the in-game budget; the fengari VM is several times slower than the client's Lua, so the bound here is 3x
    assert.ok(Math.min(...m.json('__ms')) < 60, 'a hostile path redraws within budget: ' + m.json('__ms').map(x => x.toFixed(1)).join(', ') + ' ms');
    m.assertNoLuaErrors();

    // --- ClockSync: 300 YELL readings for unknown route keys are rejected at the door ---
    const c = hordeOG();
    const before = { keys: storeKeys(c), inbound: lastInboundSize(c) };
    const t0 = c.now();
    c.exec(`local t = os.clock()
      for i = 1, 300 do
        local key = string.format("ZZ%d_%x", i, (i * 7919) % 4096)
        __fire("CHAT_MSG_ADDON", "iZTransit", string.format("T1|%s|%.2f|1.0|%d|P", key, ${t0}, ${Math.floor(t0)}), "YELL", "Spam" .. (i % 7) .. "-Realm")
        if i % 3 == 0 then __fire("CHAT_MSG_ADDON", "iZTransit", string.format("Q1|%s", key), "YELL", "Spam" .. (i % 7) .. "-Realm") end
      end
      __ms = (os.clock() - t) * 1000`);
    assert.ok(c.json('__ms') < 400, `300 flooded messages cost ${c.json('__ms').toFixed(1)} ms`);
    assert.equal(c.json('Transit.Clock.HasRoute("ZZ1_1ef")'), false);
    assert.deepEqual(storeKeys(c), before.keys, 'no clock entry was created');
    assert.equal(lastInboundSize(c), before.inbound, 'lastInbound does not grow for unknown keys');
    assert.deepEqual(c.json('{ Transit.ClockSync.PendingCounts() }'), [0, 0], 'no reply was queued for an unknown key');
    // the genuine reading from the same flooder still lands (and is the only entry the throttle table gained)
    c.exec(`__fire("CHAT_MSG_ADDON", "iZTransit", string.format("T1|OG_UC|%.2f|1.0|%d|P", ${t0 - 20}, ${Math.floor(t0)}), "YELL", "Spam1-Realm")`);
    assert.equal(c.json('Transit.Clock.GetEntry("OG_UC").src'), 'peer');
    assert.equal(lastInboundSize(c), before.inbound + 1);
    // 600 distinct Sybil senders spamming a valid routeKey within 30 s are strictly bounded <= INBOUND_KEEP (256)
    upvalue(c, 'Transit.ClockSync.ResetState', 'lastInbound');
    c.exec(`__peakInbound = 0
      for i = 1, 600 do
        __fire("CHAT_MSG_ADDON", "iZTransit", string.format("T1|OG_UC|%.2f|1.0|%d|P", ${t0 - 20}, ${Math.floor(t0)}), "YELL", string.format("Sybil%03d-Realm", i))
        local n = 0; for _ in pairs(__uv) do n = n + 1 end
        if n > __peakInbound then __peakInbound = n end
      end`);
    assert.ok(c.json('__peakInbound') <= 256, `lastInbound peak under 600-sender flood must stay <= 256, got ${c.json('__peakInbound')}`);
    assert.ok(lastInboundSize(c) <= 256, `lastInbound final count must stay <= 256, got ${lastInboundSize(c)}`);
    upvalue(c, 'Transit.ClockSync.ResetState', 'inboundCount');
    assert.equal(c.json('__uv'), lastInboundSize(c), 'inboundCount tracks exact lastInbound cardinality');
    c.assertNoLuaErrors();
  });

  test('T5-SE-02: Combat-lockdown LoadOnDemand deferral & recovery; monotonic TAXIMAP_OPENED on an isolated flight master', () => {
    // --- NavEngine: an unloaded Zephras pack, the player in combat ---
    const s = createSession({ faction: 'Alliance', class: 'WARRIOR', pos: { map: 2991, x: 1848.3, y: 569.1 }, knownTaxi: 'all', epochs: 'clear' });
    s.h.installEncoding();
    s.file('iZeroth_Transit_Nav_Zephras/Map2991.lua');
    s.file('iZeroth_Transit_Nav_Zephras/Regions_01.lua');
    // the pack's two files were just "loaded" by the harness: stash them behind a LoadOnDemand that only a real LoadAddOn can open
    s.exec(`__stash = TransitNavPacks[2991]; TransitNavPacks[2991] = nil; Transit.NavEngine.Reset(); __loads = 0; __loaded = {}
      C_AddOns = { GetAddOnInfo = function(n) return n, n, "", true, "DEMAND_LOADED" end,
        IsAddOnLoaded = function(n) return __loaded[n] or false end,
        LoadAddOn = function(n) __loads = __loads + 1; __loaded[n] = true; TransitNavPacks[2991] = __stash; return true end }`);
    const find = () => {
      s.exec(`__r = nil; Transit.NavEngine.Find(2991, { x = 1848.3, y = 569.1 }, { x = 1870, y = 580 }, function(pts, why) __r = { pts = pts and #pts or 0, why = why } end, {})
        for i = 1, 100000 do if not Transit.NavEngine.Step(50) then break end end`);
      return s.json('__r');
    };
    s.setCombat(true);
    assert.equal(s.json('InCombatLockdown()'), true);
    assert.equal(s.json('Transit.NavEngine.Available(2991)'), false, 'in combat the pack is not available');
    const inCombat = find();
    assert.deepEqual(inCombat, { pts: 0, why: 'deferred during combat' });
    assert.equal(s.json('__loads'), 0, 'LoadAddOn is never called in combat');
    assert.equal(s.json('Transit.NavEngine.Status(2991)'), 'Zephras ready (LoadOnDemand)', 'no permanent failure was latched');
    // a plan made in combat falls back to the straight-line estimate and does not break
    const dest = { key: 't5se02', name: 'Skydock lookout', zone: 'Zephras Isle', kind: 'Point', icon: 'pin', map: 2991, x: 1950, y: 700 };
    const how = () => {
      s.exec(`__res = nil; Transit.Nav.Plan(${luaVal(dest)}, function(res) __res = res end)`);
      s.drainJobs();
      return s.json('(function() local l = __res.best.legs; return { mode = l[1].mode, how = l[1].how, n = #l } end)()');
    };
    assert.equal(how().how, 'nonet', 'combat: no terrain route yet');
    assert.equal(s.json('__loads'), 0);

    // out of combat the same engine loads the pack on demand and the terrain route arrives
    s.setCombat(false);
    assert.equal(s.json('Transit.NavEngine.Available(2991)'), true, 'out of combat the pack is available again');
    const after = find();
    assert.equal(s.json('__loads'), 1, 'LoadAddOn ran exactly once');
    assert.ok(after.pts >= 2 && after.why > 0, 'a terrain path: ' + JSON.stringify(after));
    assert.equal(s.json('Transit.NavEngine.Status(2991)'), 'Zephras v2 loaded');
    let routed = how();
    for (let i = 0; i < 6 && routed.how !== 'terrain'; i++) routed = how();     // the terrain jobs finish in the background between plans
    assert.equal(routed.how, 'terrain', 'terrain routing succeeds once combat ends');
    assert.equal(s.json('__loads'), 1, 'the pack stays loaded');
    s.setCombat(true);
    assert.equal(s.json('Transit.NavEngine.Available(2991)'), true, 'an already registered pack keeps serving during combat');
    s.setCombat(false);
    s.assertNoLuaErrors();

    // --- TAXIMAP_OPENED at an isolated flight master: nodes the open map reports as "NONE" are not forgotten ---
    const t = hordeOG({ pos: { map: 1, x: H.RA.x, y: H.RA.y }, knownTaxi: [] });
    t.exec(`local c = Transit.State.CharDB()
      c.taxi = { [23] = true, [25] = true, [22] = true, [11] = true }; c.taxiConts = { [0] = true, [1] = true }; c.taxiFromFlightMaster = true
      Enum = Enum or {}; Enum.FlightPathState = { Current = 0, Reachable = 1, Unreachable = 2 }
      GetTaxiMapID = function() return 1414 end
      __types = { "CURRENT", "NONE", "NONE", "NONE", "NONE" }
      TaxiNodeGetType = function(slot) return __types[slot] end
      C_TaxiMap.GetAllTaxiNodes = function(m)
        if m ~= 1414 then return {} end
        return { { nodeID = 80, state = 0, slotIndex = 1, isUndiscovered = false },      -- Ratchet: the open flight master (CURRENT)
                 { nodeID = 23, state = 2, slotIndex = 2, isUndiscovered = false },      -- known, but no hop chain from Ratchet: "NONE"
                 { nodeID = 25, state = 2, slotIndex = 3 },
                 { nodeID = 22, state = 2, slotIndex = 4 },
                 { nodeID = 40, state = 2, slotIndex = 5, isUndiscovered = true } }      -- never discovered
      end`);
    const known = () => t.json('(function() local o = {} for id in pairs(Transit.State.CharDB().taxi) do o[#o + 1] = id end table.sort(o) return o end)()');
    t.exec('__fire("TAXIMAP_OPENED")');
    assert.deepEqual(known(), [11, 22, 23, 25, 80], 'Ratchet is added, nothing known is wiped, the undiscovered node is not invented');
    assert.equal(t.json('TaxiNodeGetType(2)'), 'NONE');
    // the same map opened again, and an isolated map that reports every other node NONE with no state info at all
    t.exec('__fire("TAXIMAP_OPENED")');
    assert.deepEqual(known(), [11, 22, 23, 25, 80], 'idempotent');
    t.exec(`C_TaxiMap.GetAllTaxiNodes = function(m) if m ~= 1414 then return {} end
        return { { nodeID = 40, slotIndex = 1 }, { nodeID = 23, slotIndex = 2 }, { nodeID = 25, slotIndex = 3 }, { nodeID = 80, slotIndex = 4 } } end
      __types = { "CURRENT", "NONE", "NONE", "NONE" }
      __fire("TAXIMAP_OPENED")`);
    assert.deepEqual(known(), [11, 22, 23, 25, 40, 80], 'Gadgetzan is added; every earlier flight master survives');
    // the legacy API (no GetAllTaxiNodes data): NumTaxiNodes / TaxiNodeName with NONE for the far nodes
    t.exec(`C_TaxiMap.GetAllTaxiNodes = function() return {} end
      NumTaxiNodes = function() return 3 end
      __names = { "Ratchet, The Barrens", "Orgrimmar, Durotar", "Crossroads, The Barrens" }
      TaxiNodeName = function(i) return __names[i] end
      __types = { "CURRENT", "NONE", "NONE" }
      __fire("TAXIMAP_OPENED")`);
    assert.deepEqual(known(), [11, 22, 23, 25, 40, 80], 'the legacy fallback is monotonic too');
    assert.equal(t.json('Transit.State.CharDB().taxiConts[0]'), true, 'the other continent stays recorded');
    // and the planner still flies from Ratchet to the known Orgrimmar
    t.exec(`Transit.Nav.Plan(${luaVal(H.OG)}, function(res) __res = res end)`);
    t.drainJobs();
    assert.ok(t.json('(function() for _, l in ipairs(__res.best.legs) do if l.mode == "fly" then return true end end return false end)()'), 'a flight from Ratchet to Orgrimmar is still planned');
    t.assertNoLuaErrors();
  });

  test('T5-SE-03: Surface.SetScale rescales saved positions (physical position invariant) & the rich leg / alternative tooltips survive nil and secret inputs', () => {
    const s = hordeOG();
    s.exec('UIParent:SetSize(1920, 1080)');
    // --- a dragged route sheet saved at scale 1.0 ---
    s.exec('local ui = Transit.State.UI(); ui.scale = nil; ui.pos = ui.pos or {}; ui.pos.sheet = { x = 600, y = -180 }; ui.pos.pill = { x = 300, y = -50 }; ui.pos.junk = "x"; ui.pos.bad = { x = "a", y = 2 }');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    s.waitForSheet();
    s.advance(1);
    const pos = () => s.json('{ sheet = TransitDB.ui.pos.sheet, pill = TransitDB.ui.pos.pill, scale = TransitDB.ui.scale, bad = TransitDB.ui.pos.bad, junk = TransitDB.ui.pos.junk }');
    const placed = () => s.json('{ pt = TransitRouteSheet.__points[#TransitRouteSheet.__points], scale = TransitRouteSheet.__uiScale }');
    assert.equal(s.json('Transit.Surface.Scale()'), 1);
    {
      const q = placed();
      assert.ok(Math.abs(q.pt.x - 600) < 1 && Math.abs(q.pt.y + 180) < 1 && q.scale === 1, `the saved spot at scale 1 (pixel-snapped): ${JSON.stringify(q)}`);
    }
    const phys = (p, sc) => [p.x * sc, p.y * sc];
    const near2 = (a, b, msg) => { assert.ok(Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6, `${msg}: ${a} vs ${b}`); };

    assert.equal(s.json('Transit.Surface.SetScale(1.25)'), 1.25);
    let p = pos();
    assert.equal(p.scale, 1.25);
    assert.deepEqual([p.sheet.x, p.sheet.y], [480, -144], '600 / 1.25 = 480, -180 / 1.25 = -144');
    assert.deepEqual([p.pill.x, p.pill.y], [240, -40], 'every saved window moves with it');
    assert.deepEqual([p.bad.x, p.bad.y], ['a', 2], 'a malformed entry is left alone');
    assert.equal(p.junk, 'x');
    near2(phys(p.sheet, 1.25), [600, -180], 'physical UIParent position unchanged (1.25)');
    let pl = placed();
    assert.equal(pl.scale, 1.25, 'the open sheet takes the new scale');
    assert.ok(Math.abs(pl.pt.x * pl.scale - 600) < 1.5 && Math.abs(pl.pt.y * pl.scale + 180) < 1.5, 'the open sheet stays where it was on the screen (within a pixel of snapping)');

    assert.equal(s.json('Transit.Surface.SetScale(0.85)'), 0.85);
    p = pos();
    assert.ok(Math.abs(p.sheet.x - 600 / 0.85) < 1e-9 && Math.abs(p.sheet.y - (-180 / 0.85)) < 1e-9, `rescaled again: ${JSON.stringify(p.sheet)}`);
    near2(phys(p.sheet, 0.85), [600, -180], 'physical position unchanged (0.85)');
    pl = placed();
    assert.equal(pl.scale, 0.85);
    assert.ok(Math.abs(pl.pt.x * 0.85 - 600) < 1, 'the open sheet follows (within a pixel of snapping)');
    // the same scale again moves nothing; junk and out-of-range scales clamp (0.80 .. 1.40) and still keep the physical spot
    const keep = pos().sheet;
    s.exec('Transit.Surface.SetScale(0.85)');
    assert.deepEqual(pos().sheet, keep, 'an unchanged scale leaves the positions alone');
    for (const [arg, want] of [['9', 1.4], ['0.1', 0.8], ['"junk"', 1], ['0/0', 1], ['math.huge', 1], ['-math.huge', 1]]) {
      s.exec(`Transit.Surface.SetScale(${arg})`);
      p = pos();
      assert.equal(p.scale, want, `SetScale(${arg}) -> ${want}`);
      near2(phys(p.sheet, p.scale), [600, -180], `physical position after SetScale(${arg})`);
    }
    // clicking RouteSheet's Map button mid-FadeIn (0.04 s into the 0.18 s rise tween) preserves side-by-side placement
    s.exec('Transit.RouteSheet.Close(); __tick(0.25); local ui = Transit.State.UI(); ui.pos = {}; Transit.Surface.SetScale(1)');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    s.waitForSheet();
    s.advance(0.04);
    s.exec('__script(Transit.RouteSheet.Surface:View().mapBtn, "OnClick")');
    s.advance(0.5);
    const midFadeBoxes = s.json(`(function()
      local function box(f)
        local pt = f.__points[#f.__points]
        local half = f:GetWidth() / 2
        local cx = UIParent:GetWidth() / 2 + pt.x
        return { left = cx - half, right = cx + half, alpha = f:GetAlpha() }
      end
      return { sheet = box(TransitRouteSheet), map = box(TransitMapFrame) }
    end)()`);
    assert.ok(midFadeBoxes.sheet.right < midFadeBoxes.map.left, `mid-FadeIn Map click keeps side-by-side layout: ${JSON.stringify(midFadeBoxes)}`);
    assert.equal(midFadeBoxes.sheet.alpha, 1);
    s.exec('Transit.PhoneMap.Close(); __tick(0.2)');
    s.assertNoLuaErrors();

    // --- Copy.AltStats / AltTip / LegTip / ChipLabels ---
    s.exec(`
      SECRET = setmetatable({}, { __add = function() error("secret arithmetic") end, __lt = function() error("secret compare") end, __le = function() error("secret compare") end,
        __concat = function() error("secret concat") end, __tostring = function() error("secret tostring") end, __index = function() error("secret index") end })
      issecretvalue = function(v) return rawequal(v, SECRET) end
      local f1, f2 = TransitGraph.flights[1], TransitGraph.flights[2]
      __path = { f1.pathId, f2.pathId }; __pathCost = f1.cost + f2.cost
    `);
    const pathCost = s.json('__pathCost');
    const money = (c) => s.json(`Transit.Copy.Money(${c})`);
    // two alternatives that share their flight towns: a hearthstone after the flight tells them apart
    s.exec(`__its = {
      { seconds = 300, legs = { { mode = "ride", yards = 1200, how = "terrain", to = { name = "Crossroads, The Barrens" } },
                                { mode = "fly", cost = 380, via = { "Crossroads, The Barrens" }, from = { name = "Crossroads, The Barrens" }, to = { name = "Gadgetzan, Tanaris" } } } },
      { seconds = 420, legs = { { mode = "fly", cost = SECRET, hops = __path, to = { name = "Gadgetzan, Tanaris" } },
                                { mode = "hearth", wait = 90, depart = 100, to = { name = "Gadgetzan, Tanaris" } } } },
      { seconds = 480, legs = { { mode = "teleport", spell = 556, wait = SECRET, depart = 0, to = { name = "Astral Recall (to the hearth point)" } },
                                { mode = "ride", yards = SECRET and 0, to = { name = "Orgrimmar" } } } } }`);
    const labels = s.json('Transit.Copy.ChipLabels(__its)');
    assert.deepEqual(labels, ['Option 1 · 5:00', 'Flight + Hearthstone · 7:00', 'Teleport · 8:00'], 'shared towns: no "Via", the hearthstone names the second');
    let st = s.json('Transit.Copy.AltStats(__its, 1)');
    assert.deepEqual([st.seconds, st.slower, st.walk, st.cost, st.uses ?? null], [300, 0, 1200, 380, null], 'copper flight cost l.cost');
    st = s.json('Transit.Copy.AltStats(__its, 2)');
    assert.deepEqual([st.seconds, st.slower, st.cost, st.uses], [420, 120, pathCost, 'Hearthstone'], 'a secret l.cost falls back to the hop costs (' + pathCost + ' c)');
    st = s.json('Transit.Copy.AltStats(__its, 3)');
    assert.equal(st.dockWait, 0, 'a secret wait is ignored');
    assert.equal(typeof st.uses, 'string');
    assert.deepEqual(s.json('Transit.Copy.AltTip(__its, 1)'), ['Total 5:00', 'Fastest', '1,200 yd walk', `${money(380)} flight cost`]);
    assert.deepEqual(s.json('Transit.Copy.AltTip(__its, 2)'), ['Total 7:00', '+2:00 slower', `${money(pathCost)} flight cost`, 'Uses Hearthstone']);
    assert.equal(s.json('Transit.Copy.AltStats(__its, 9)'), null);
    assert.equal(s.json('Transit.Copy.AltStats(nil, 1)'), null);
    assert.equal(s.json('Transit.Copy.AltTip({ {} }, 1)'), null, 'an itinerary without legs has no tooltip');

    // leg tooltips
    const tip = (leg, t = 'nil') => s.json(`Transit.Copy.LegTip(${leg}, ${t})`);
    const flyLeg = '{ mode = "fly", cost = 380, via = { "Crossroads" }, learned = true, to = { name = "Gadgetzan, Tanaris" } }';
    assert.deepEqual(tip(flyLeg), ['Fly to Gadgetzan · 1 stop', 'Via Crossroads', '2 hops', `Cost ${money(380)}`, 'Duration learned from your flights']);
    assert.ok(tip('{ mode = "fly", cost = 0, estimatedTime = true, to = { name = "Gadgetzan" } }').includes('Duration estimated'));
    assert.ok(tip('{ mode = "fly", to = { name = "Gadgetzan" } }').includes('Duration from game data'));
    assert.ok(tip('{ mode = "fly", cost = SECRET, to = { name = "Gadgetzan" } }').every(l => !/^Cost/.test(l)), 'a secret cost shows no price');
    assert.ok(tip('{ mode = "fly", splitFlight = true, splitRebookAt = "Crossroads, The Barrens", savedSeconds = 60, to = { name = "X" } }').some(l => /^Land & re-book at Crossroads to save/.test(l)));
    const terrain = tip('{ mode = "ride", yards = 193, how = "terrain", to = { name = "Gadgetzan" } }');
    assert.deepEqual(terrain.slice(0, 3), ['Ride 193 yd', '193 yd on foot (mounted)', 'Terrain-true path']);
    assert.match(terrain[3], /^Roads preferred · safe drops on$/);
    assert.ok(tip('{ mode = "walk", yards = 40, how = "nonet", to = { name = "X" } }').includes('Straight-line estimate'));
    const plain = tip('{ mode = "walk", yards = 40, to = { name = "X" } }');
    assert.ok(!plain.includes('Terrain-true path') && !plain.includes('Straight-line estimate'));
    s.exec('Transit.Nav.SetSetting("preferRoads", false)');
    assert.match(tip('{ mode = "walk", yards = 40, to = { name = "X" } }')[2], /^Roads not preferred/);
    assert.deepEqual(tip('{ mode = "zeppelin", vessel = "The Iron Eagle", wait = 45, estimatedWait = true, tight = true, margin = 3.4, from = { name = "Orgrimmar, Durotar" }, to = { name = "Grom\'gol, Stranglethorn" } }'),
      ['Zeppelin to Grom\'gol', 'The Iron Eagle', 'Orgrimmar to Grom\'gol', 'Wait 0:45 estimated', 'Tight boarding · 3s to spare']);
    assert.ok(tip('{ mode = "boat", wait = 12, from = { name = "A" }, to = { name = "B" } }').includes('Wait 0:12 live synced'));
    assert.ok(tip('{ mode = "hearth", wait = 90, depart = 100, to = { name = "Undercity, Tirisfal" } }', '110').includes('Ready in 1:20'));
    assert.ok(tip('{ mode = "teleport", spell = 556, to = { name = "Astral Recall (to the hearth point)" } }').some(l => /^Uses /.test(l)));

    // nil and secret edges: no error, still a table of lines (or nil for a non-leg)
    const edge = s.json(`(function()
      local C, out = Transit.Copy, {}
      local function try(name, f) local ok, r = pcall(f); out[#out + 1] = { name = name, ok = ok, err = (not ok) and tostring(r) or nil } end
      try("nil leg", function() assert(C.LegTip(nil) == nil) end)
      try("string leg", function() assert(C.LegTip("x") == nil) end)
      try("fly no fields", function() assert(type(C.LegTip({ mode = "fly" })) == "table") end)
      try("walk nil yards", function() assert(type(C.LegTip({ mode = "walk" })) == "table") end)
      try("boat nil from/to", function() assert(type(C.LegTip({ mode = "boat" })) == "table") end)
      try("boat secret wait / vessel / margin", function() assert(type(C.LegTip({ mode = "boat", wait = SECRET, vessel = SECRET, tight = true, margin = SECRET, from = { name = "A" }, to = { name = "B" } })) == "table") end)
      try("hearth secret wait", function() assert(type(C.LegTip({ mode = "hearth", wait = SECRET, depart = 1, to = { name = "A" } }, 5)) == "table") end)
      try("teleport secret spell", function() assert(type(C.LegTip({ mode = "teleport", spell = SECRET, to = { name = "A: B" } })) == "table") end)
      try("unknown mode", function() assert(type(C.LegTip({ mode = "swim" })) == "table") end)
      try("portal without from", function() assert(type(C.LegTip({ mode = "portal", to = { name = "A" } })) == "table") end)
      try("AltStats nothing", function() assert(C.AltStats({ {} }, 1) == nil and C.AltStats({}, 1) == nil) end)
      try("AltStats secret seconds / wait / cost", function() assert(C.AltStats({ { seconds = SECRET, legs = { { mode = "boat", wait = SECRET }, { mode = "fly", cost = SECRET } } } }, 1).cost == 0) end)
      try("AltStats secret yards", function() assert(C.AltStats({ { seconds = 10, legs = { { mode = "walk", yards = SECRET } } } }, 1).walk == 0) end)
      try("ChipLabels nil seconds", function() assert(#C.ChipLabels({ { legs = {} }, { seconds = SECRET, legs = {} } }) == 2) end)
      try("Money secret / nil / huge", function() assert(C.Money(SECRET) == C.Money(nil) and C.Money(math.huge) == "0c" and C.Money(-math.huge) == "0c") end)
      try("PlaceName nested parens & all hubs", function()
        assert(C.PlaceName({ name = "Dalaran, Alterac Mountains (zeppelin to Zephras Isle (Valanaar Skydocks))" }, { mode = "zeppelin" }) == "Dalaran, Alterac Mountains zeppelin tower")
        assert(C.PlaceName({ name = "Zephras Isle (Valanaar Skydocks) (zeppelin to Dalaran, Alterac Mountains)" }, { mode = "zeppelin" }) == "Zephras Isle zeppelin tower")
        for _, h in ipairs(TransitGraph.hubs) do
          local pn = C.PlaceName(h, { mode = "zeppelin" })
          local tn = C.TownOf(h)
          assert(not string.find(pn, "[()]"), "stray paren in PlaceName: " .. pn)
          assert(not string.find(tn, "[()]"), "stray paren in TownOf: " .. tn)
        end
      end)
      try("Yards / PlaceName / TownOf / LegText / Badge / via / TripSummary secrets", function()
        assert(C.Yards(SECRET) == "0" and C.Yards(math.huge) == "0" and C.Yards(0/0) == "0")
        assert(C.PlaceName(SECRET, SECRET) == "?" and C.PlaceName({ name = SECRET }, { mode = SECRET }) == "?")
        assert(C.TownOf(SECRET) == "?" and C.TownOf({ name = SECRET }) == "?")
        assert(C.LegText(SECRET) == "?" and C.LegText({ mode = SECRET }) == "?")
        assert(C.LegText({ mode = "walk", yards = SECRET }) == "Walk 0 yd")
        assert(C.LegText({ mode = "fly", via = SECRET, to = SECRET }) == "Fly to ?")
        assert(C.LegText({ mode = "fly", via = { "Crossroads", SECRET, 42, {} }, to = { name = "Gadgetzan, Tanaris" } }) == "Fly to Gadgetzan · 1 stop")
        local lt = C.LegTip({ mode = "fly", via = { "Crossroads", SECRET, 42, {} }, to = { name = "Gadgetzan, Tanaris" } })
        assert(lt[2] == "Via Crossroads" and lt[3] == "2 hops")
        assert(C.Badge(SECRET, SECRET) == nil)
        assert(C.Badge({ mode = "boat", depart = SECRET, wait = SECRET }, SECRET) == nil)
        assert(C.Badge({ mode = "hearth", depart = 10, wait = SECRET }, 12) == nil)
        assert(C.Badge({ mode = "fly", splitFlight = true, splitRebookAt = "X", to = { name = "X" }, savedSeconds = SECRET }, 0) == "Land & re-book · saves 0s")
        assert(C.TripSummary(SECRET, SECRET) == nil)
      end)
      return out
    end)()`);
    for (const e of edge) assert.ok(e.ok, `${e.name}: ${e.err}`);
    s.assertNoLuaErrors();
  });
});
