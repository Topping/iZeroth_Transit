'use strict';
// tools/test/e2e/tier4-scenarios.test.js - Tier 4 Real-World Azeroth Journeys (7 dedicated VM scenarios + 5 cross-feature combos folded from the former tier3, WP-C3.3)

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
// E2E world sessions (tools/test/session.js); hosted (phone) tests skip when no iZeroth checkout is found
const { createE2ESession: createSession, FIXTURES, luaVal, NO_IZEROTH } = require('../session');

const A = FIXTURES.ALLIANCE;
const H = FIXTURES.HORDE;
const S = FIXTURES.SETS;

function approx(actual, expected, tol = 4.0, label = 'value') {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= tol,
    `${label}: expected ~${expected} (±${tol}), got ${actual}`
  );
}

describe('Tier 4 — Real-World Azeroth Journeys', () => {
  test('T4-01: Alliance Cross-Continent Grand Tour (Floating W=440, Mode 1 + Suggest Order Apply/Revert)', () => {
    const s = createSession({
      mode: 'floating',
      faction: 'Alliance',
      pos: { map: 0, x: A.SW.x, y: A.SW.y },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.assertExists('Transit.RouteSheet.AddStopButton', 'M3 RouteSheet.AddStopButton required');
    s.assertExists('Transit.RouteSheet.SuggestButton', 'M3 RouteSheet.SuggestButton required');
    s.assertExists('Transit.Pill.NextButton', 'M2 Pill.NextButton required');

    // 1. /transit -> "Gadgetzan" -> Enter -> single-stop RouteSheet
    s.exec(`
      SlashCmdList.TRANSIT("")
      for i = 1, 3 do __tick(0.05) end
      local eb = Transit.Palette.Edit()
      eb:SetText("gadgetzan"); __script(eb, "OnTextChanged", true)
      __script(eb, "OnEnterPressed")
    `);
    const st1 = s.waitForSheet();
    assert.ok(!st1.multi && !st1.err, 'single-stop Gadgetzan sheet open');
    assert.equal(st1.shown, true);
    assert.equal(st1.stopCount, 1);
    assert.equal(st1.subtitle, 'to Gadgetzan');
    assert.equal(s.json('Transit.Palette.IsShown()'), false);

    // 2. Click + Add stop -> pick Ironforge
    s.exec('__script(Transit.RouteSheet.AddStopButton(), "OnClick")');
    s.advance(0.2);
    const palPick = s.json('Transit.Palette.State()');
    assert.equal(palPick.pickMode, true);
    assert.equal(palPick.placeholder, 'Add stop…');
    s.exec(`
      local eb = Transit.Palette.Edit()
      eb:SetText("ironforge"); __script(eb, "OnTextChanged", true)
      __script(eb, "OnEnterPressed")
    `);
    const st2 = s.waitForSheet();
    assert.equal(st2.err == null, true);
    assert.equal(st2.multi, true);
    assert.equal(st2.mode, 'ordered');
    assert.equal(st2.stopCount, 2);
    assert.deepEqual(st2.stopKeys, ['fp39', 'fp6']);

    // 3. Add Theramore & Menethil Harbor (FIX-A4)
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(A.TH)})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(A.MH)})`);
    const st4 = s.waitForSheet();
    assert.equal(st4.err == null, true);
    assert.equal(st4.mode, 'ordered');
    assert.equal(st4.fixedEnd, false);
    assert.equal(st4.stopCount, 4);
    assert.deepEqual(st4.stopKeys, ['fp39', 'fp6', 'fp32', 'fp7']);
    assert.equal(s.json('Transit.RouteSheet.Hosted()'), false);
    assert.equal(s.json('TransitRouteSheet:GetWidth()'), 440);
    assert.equal(s.json('Transit.RouteSheet.ContentHeight() > TransitRouteSheet:GetHeight()'), true);
    approx(st4.seconds, S.A4.orderedSeconds, 6.0, 'FIX-A4 ordered total');

    // 4. Suggest order -> Apply -> Revert -> Apply
    s.exec('__script(Transit.RouteSheet.SuggestButton(), "OnClick")');
    const sug = s.waitForSheet();
    approx(sug.suggest.savedSeconds, S.A4.savedSeconds, 6.0, 'Suggest order savings');
    assert.equal(sug.suggest.applied, false);
    assert.deepEqual(sug.stopKeys, ['fp39', 'fp6', 'fp32', 'fp7']);
    assert.equal(s.json('Transit.RouteSheet.ApplySuggestButton():IsEnabled()'), true);
    assert.equal(s.json('Transit.RouteSheet.RevertSuggestButton():IsEnabled()'), false);

    s.exec('__script(Transit.RouteSheet.ApplySuggestButton(), "OnClick")');
    const app1 = s.waitForSheet();
    approx(app1.seconds, S.A4.optimalSeconds, 6.0);
    assert.equal(app1.suggest.applied, true);
    assert.deepEqual(app1.stopKeys, S.A4.optimalOrderKeys);
    assert.equal(s.json('Transit.RouteSheet.ApplySuggestButton():IsEnabled()'), false);
    assert.equal(s.json('Transit.RouteSheet.RevertSuggestButton():IsEnabled()'), true);

    s.exec('__script(Transit.RouteSheet.RevertSuggestButton(), "OnClick")');
    const rev = s.waitForSheet();
    approx(rev.seconds, S.A4.orderedSeconds, 6.0);
    assert.equal(rev.suggest.applied, false);
    assert.deepEqual(rev.stopKeys, ['fp39', 'fp6', 'fp32', 'fp7']);
    assert.equal(s.json('Transit.RouteSheet.ApplySuggestButton():IsEnabled()'), true);
    assert.equal(s.json('Transit.RouteSheet.RevertSuggestButton():IsEnabled()'), false);

    s.exec('__script(Transit.RouteSheet.ApplySuggestButton(), "OnClick")');
    const app2 = s.waitForSheet();
    approx(app2.seconds, S.A4.optimalSeconds, 6.0);
    assert.equal(app2.suggest.applied, true);
    assert.deepEqual(app2.stopKeys, S.A4.optimalOrderKeys);
    assert.equal(s.json('Transit.RouteSheet.ApplySuggestButton():IsEnabled()'), false);
    assert.equal(s.json('Transit.RouteSheet.RevertSuggestButton():IsEnabled()'), true);

    // 5. Start trip -> step through 4 stops
    s.exec('__script(Transit.RouteSheet.FollowButton(), "OnClick")');
    s.drainJobs();
    s.advance(0.2);
    assert.equal(s.json('Transit.RouteSheet.IsShown()'), false);
    const pillStart = s.json('Transit.Pill.State()');
    assert.equal(pillStart.stopIdx, 1);
    assert.equal(pillStart.stopCount, 4);
    assert.match(pillStart.line1, /^1\/4 · /);

    const optOrder = [A.IF, A.MH, A.TH, A.GZ];
    for (let i = 0; i < 3; i++) {
      s.arriveAtStop(optOrder[i]);
      const p = s.json('{ paused = Transit.Nav.Trip().pausedAtStop, spirit = Transit.Spirit.IsActive(), pill = Transit.Pill.State() }');
      assert.equal(p.paused, true, `paused at stop ${i + 1}`);
      assert.equal(p.spirit, false);
      assert.equal(p.pill.pausedAtStop, true);
      assert.equal(p.pill.stopIdx, i + 1);
      assert.equal(p.pill.stopCount, 4);
      assert.ok(p.pill.nextText && p.pill.nextText.includes(optOrder[i + 1].name), `nextText mentions ${optOrder[i + 1].name}`);
      assert.equal(s.json('Transit.Pill.NextButton():IsShown()'), true);
      s.exec('__script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")');
      s.drainJobs();
      s.advance(0.2);
      const pNext = s.json('Transit.Pill.State()');
      assert.equal(pNext.stopIdx, i + 2);
      assert.match(pNext.line1, new RegExp(`^${i + 2}/4 · `));
      assert.equal(s.json('Transit.Nav.Trip().dest.key'), optOrder[i + 1].key);
    }

    s.arriveAtStop(optOrder[3]);
    assert.equal(s.json('Transit.Nav.Trip()'), null);
    assert.equal(s.json('Transit.Pill.State().line1'), 'You have arrived');
    s.advance(4.5);
    assert.equal(s.json('Transit.Pill.IsShown()'), false);
    s.assertNoLuaErrors();
  });

  test('T4-02: Horde Multi-Modal Expedition in iZeroth Phone (W=280, Mode 2 + fixedEnd + Missing Zeppelin)', { skip: NO_IZEROTH }, () => {
    const s = createSession({
      mode: 'hosted',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.assertExists('Transit.RouteSheet.AddStopButton', 'M3 RouteSheet.AddStopButton required');
    s.assertExists('Transit.RouteSheet.ModeButton', 'M3 ModeButton required');
    s.assertExists('Transit.RouteSheet.PinButton', 'M3 PinButton required');
    s.assertExists('Transit.Pill.NextButton', 'M2 Pill.NextButton required');

    // 1. Open Phone -> Transit -> Undercity
    s.exec('__script(iZeroth.AppButton("transit"), "OnClick")');
    s.advance(0.3);
    assert.equal(s.json('Transit.RouteSheet.Hosted()'), true);
    assert.equal(s.json('iZeroth.SW'), 280);
    assert.equal(s.json('iZeroth.State().app'), 'transit');
    s.exec(`
      local eb = Transit.Palette.Edit()
      eb:SetText("undercity"); __script(eb, "OnTextChanged", true)
      __script(eb, "OnEnterPressed")
    `);
    s.waitForSheet();

    // 2. Add Gadgetzan, Grom'gol, Crossroads (FIX-H4)
    let stAdded;
    for (const stop of [H.GZ, H.GG, H.XR]) {
      s.exec('__script(Transit.RouteSheet.AddStopButton(), "OnClick")');
      s.advance(0.2);
      assert.equal(s.json('Transit.Palette.State().pickMode'), true);
      s.exec(`
        local eb = Transit.Palette.Edit()
        eb:SetText(${luaVal(stop.name.toLowerCase())}); __script(eb, "OnTextChanged", true)
        __script(eb, "OnEnterPressed")
      `);
      stAdded = s.waitForSheet();
    }
    assert.equal(stAdded.stopCount, 4);
    assert.deepEqual(stAdded.stopKeys, ['fp11', 'fp40', 'fp20', 'fp25']);

    // 3. Toggle Mode -> Fastest, then Pin last -> fixedEnd=true (pins Crossroads)
    s.exec('__script(Transit.RouteSheet.ModeButton(), "OnClick")');
    const fast = s.waitForSheet();
    assert.equal(fast.mode, 'fastest');
    assert.equal(fast.err == null, true);
    assert.deepEqual(fast.stopKeys, S.H4.optimalOrderKeys);
    assert.equal(s.json('Transit.RouteSheet.SuggestButton():IsShown()'), false);
    approx(fast.seconds, S.H4.optimalSeconds, 6.0);
    s.exec('__script(Transit.RouteSheet.PinButton(), "OnClick")');
    const pinned = s.waitForSheet();
    assert.equal(pinned.err == null, true);
    assert.equal(pinned.fixedEnd, true);
    assert.deepEqual(pinned.stopKeys, S.H4.pinnedOrderKeys);
    assert.equal(s.json('Transit.RouteSheet.PinButton().text:GetText()'), 'End at Crossroads');
    approx(pinned.seconds, S.H4.pinnedSeconds, 6.0);

    // 4. Start in phone mode
    s.exec('__script(Transit.RouteSheet.FollowButton(), "OnClick")');
    s.drainJobs();
    s.advance(0.2);
    assert.equal(s.json('Transit.RouteSheet.State().follow'), 'Navigating');
    const wStart = s.json('iZeroth.GetApp("transit").Widget()');
    assert.ok(wStart !== null);
    assert.equal(wStart.label, 'Navigating');
    assert.match(wStart.title, /^1\/4 · /);
    assert.match(wStart.text, /Arrive in/);
    assert.match(JSON.stringify(s.json('iZeroth.State().last')), /Navigating to 1\/4/);

    // 5. Arrive at Stop 1 (Grom'gol), calibrate UC_GG or OG_UC departure for pause refresh
    const s1 = s.json('Transit.Nav.Trip().stops[1]');
    s.arriveAtStop(s1);
    const tPause = s.now();
    // Calibrate UC_GG Dock 1 (Grom'gol -> Undercity, depart=60) to depart in 10s (acc=5.5 misses at +5.5s)
    s.setEpochs({ UC_GG: { e: tPause - 50, acc: 5.5 } });
    s.exec(`
      local t = Transit.Nav.Trip()
      if t and t.multi and t.multi.legs[2] then
        for _, l in ipairs(t.multi.legs[2].it.legs) do
          if l.mode == "zeppelin" then l.depart = ${tPause}; l.wait = 10; l.estimatedWait = nil end
        end
      end
    `);
    const preRefresh = s.json(`(function()
      local t = Transit.Nav.Trip()
      local l2 = t.multi and t.multi.legs[2]
      return { lr = t.lastRefresh or 0, l2Arr = l2 and l2.arrive }
    end)()`);
    // 6. Miss zeppelin (now >= nextDep - 5) -> quiet refresh
    s.advance(5.5);
    s.drainJobs();
    const postRefresh = s.json(`(function()
      local t = Transit.Nav.Trip()
      local l2 = t.multi and t.multi.legs[2]
      local zeppWait = nil
      if l2 and l2.it and l2.it.legs then
        for _, l in ipairs(l2.it.legs) do
          if l.mode == "zeppelin" then zeppWait = l.wait end
        end
      end
      local keys = {}
      for i, stp in ipairs(t.stops or {}) do keys[i] = stp.key end
      return {
        lr = t.lastRefresh,
        pausedAtStop = t.pausedAtStop,
        spirit = Transit.Spirit.IsActive(),
        zeppWait = zeppWait,
        stopKeys = keys,
        pill = Transit.Pill.State(),
        widget = iZeroth.GetApp("transit").Widget(),
      }
    end)()`);
    assert.ok(postRefresh.lr > preRefresh.lr, 'missed zeppelin triggered quiet pause refresh');
    assert.equal(postRefresh.pausedAtStop, true);
    assert.equal(postRefresh.spirit, false);
    assert.ok(typeof postRefresh.zeppWait === 'number' && postRefresh.zeppWait > 300, 'legs[2] replanned onto next zeppelin departure (>300s wait)');
    assert.deepEqual(postRefresh.stopKeys, ['fp20', 'fp11', 'fp40', 'fp25']);
    assert.match(postRefresh.pill.line2, /Zeppelin/);
    assert.match(postRefresh.pill.line2, /departs/);
    assert.equal(postRefresh.widget.label, 'Waiting · 1/4');
    assert.equal(postRefresh.widget.title, 'Next: Undercity');

    // 7. Complete stops 2, 3, 4
    for (let i = 1; i < 3; i++) {
      s.exec('__script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")');
      s.drainJobs();
      assert.equal(s.json('Transit.Nav.Trip().stopIdx'), i + 1);
      assert.equal(s.json('Transit.Nav.Trip().stops[4].key'), 'fp25');
      s.arriveAtStop(s.json('Transit.Nav.Trip().dest'));
      assert.equal(s.json('Transit.Nav.Trip().pausedAtStop'), true);
      assert.equal(s.json('iZeroth.GetApp("transit").Widget().label'), `Waiting · ${i + 1}/4`);
    }
    s.exec('__script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")');
    s.drainJobs();
    assert.equal(s.json('Transit.Nav.Trip().stopIdx'), 4);
    assert.equal(s.json('Transit.Nav.Trip().dest.key'), 'fp25');
    s.arriveAtStop(s.json('Transit.Nav.Trip().dest'));
    assert.equal(s.json('Transit.Nav.Trip()'), null);
    assert.match(JSON.stringify(s.json('iZeroth.State().last')), /arrived/i);
    s.assertNoLuaErrors();
  });

  test('T4-03: Hearthstone Cooldown Strategy & Live Settings Toggle (Mode 2 Auto-Reoptimization)', () => {
    const s = createSession({
      mode: 'floating',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      bindLocation: 'Undercity',
      hearthCooldown: { remaining: 0 },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.assertExists('Transit.RouteSheet.ModeButton', 'M3 ModeButton required');

    // 1. Build Mode 2 3-stop route [UC, BB, GZ]
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(S.HEARTH_FLIP.stops[0])})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(S.HEARTH_FLIP.stops[1])})`);
    s.waitForSheet();
    s.exec('__script(Transit.RouteSheet.ModeButton(), "OnClick")');
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(S.HEARTH_FLIP.stops[2])})`);
    const stReady = s.waitForSheet();
    assert.equal(stReady.mode, 'fastest');
    approx(stReady.seconds, S.HEARTH_FLIP.readySeconds, 6.0);
    assert.deepEqual(stReady.stopKeys || stReady.stops.map(x => x.key), S.HEARTH_FLIP.readyOrderKeys);
    assert.equal(stReady.legs.some(l => l.mode === 'hearth'), true);

    // 3. Settings popover -> toggle Use hearthstone OFF -> re-optimizes
    s.exec('__script(Transit.RouteSheet.StopButton(), "OnClick")');
    s.advance(0.2);
    s.exec(`
      local t = Transit.RouteSheet.SettingToggle("useHearth")
      assert(t and t.text and t.text:GetText() == "Use hearthstone", "SettingToggle(useHearth) is the Use hearthstone switch")
      __script(t, "OnClick")
    `);
    const stNoHearth = s.waitForSheet();
    assert.equal(s.json('Transit.Nav.Settings().useHearth'), false);
    approx(stNoHearth.seconds, S.HEARTH_FLIP.cdSeconds, 6.0);
    assert.deepEqual(stNoHearth.stopKeys || stNoHearth.stops.map(x => x.key), S.HEARTH_FLIP.cdOrderKeys);
    assert.equal(stNoHearth.legs.every(l => l.mode !== 'hearth'), true);

    // 4. Toggle Use hearthstone back ON and Start
    s.exec(`
      local t = Transit.RouteSheet.SettingToggle("useHearth")
      assert(t and t.text and t.text:GetText() == "Use hearthstone", "SettingToggle(useHearth) is the Use hearthstone switch")
      __script(t, "OnClick")
    `);
    const stBack = s.waitForSheet();
    assert.equal(s.json('Transit.Nav.Settings().useHearth'), true);
    approx(stBack.seconds, S.HEARTH_FLIP.readySeconds, 6.0);
    assert.deepEqual(stBack.stopKeys || stBack.stops.map(x => x.key), S.HEARTH_FLIP.readyOrderKeys);
    s.exec('__script(Transit.RouteSheet.FollowButton(), "OnClick")');
    s.drainJobs();

    // 5. Complete stop 1 (Gadgetzan), put Hearthstone on 1h CD, advance 30s -> Mode 2 pause refresh re-optimizes
    s.arriveAtStop(H.GZ);
    s.setCooldowns({ hearth: { remaining: 3600 } });
    const pre = s.json(`(function()
      local t = Transit.Nav.Trip()
      local keys = {}
      for i, stp in ipairs(t.stops or {}) do keys[i] = stp.key end
      return { lr = t.lastRefresh or 0, stops = keys, total = t.multi and t.multi.totalSeconds }
    end)()`);
    s.advance(30.5);
    s.drainJobs();
    const post = s.json(`(function()
      local t = Transit.Nav.Trip()
      local keys = {}
      for i, stp in ipairs(t.stops or {}) do keys[i] = stp.key end
      local m = {}
      if t.multi and t.multi.legs[2] and t.multi.legs[2].it and t.multi.legs[2].it.legs then
        for _, l in ipairs(t.multi.legs[2].it.legs) do m[#m + 1] = l.mode end
      end
      return {
        lr = t.lastRefresh,
        pausedAtStop = t.pausedAtStop,
        stops = keys,
        l2DestKey = t.multi and t.multi.legs[2] and t.multi.legs[2].dest and t.multi.legs[2].dest.key,
        l2Modes = m,
        total = t.multi and t.multi.totalSeconds,
        pill = Transit.Pill.State(),
      }
    end)()`);
    assert.ok(post.lr > pre.lr);
    assert.equal(post.pausedAtStop, true);
    assert.deepEqual(post.stops, ['fp40', 'fp18', 'fp11']);
    assert.equal(post.l2DestKey, 'fp18');
    assert.ok(!post.l2Modes.includes('hearth'), 'Mode 2 pause refresh respects new Hearthstone cooldown');
    assert.ok(post.total > pre.total);
    assert.equal(post.pill.line1, '1/3 · Next: Booty Bay');
    assert.match(post.pill.nextText, /Booty Bay/);
    s.assertNoLuaErrors();
  });

  test('T4-04: Shaman Astral Recall (556) + Hearthstone (6948) Dual-Cooldown Chained Journey', () => {
    const s = createSession({
      mode: 'floating',
      faction: 'Horde',
      class: 'SHAMAN',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      bindLocation: 'Undercity',
      knownSpells: [556],
      hearthCooldown: { remaining: 0 },
      spellCooldowns: { 556: { remaining: 0 } },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.assertExists('Transit.Pill.NextButton', 'M2 Pill.NextButton required');

    // 1. Verify F3/F4 (BuildMatrix + SolveOrder) with Mode 2 + fixedEnd using both recalls
    s.exec(`
      __shamanFast = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.GZ, H.UC, H.BB, H.UC])}, { mode = "fastest", fixedEnd = true }, function(p) __shamanFast = p end)
    `);
    s.drainJobs();
    const fastInfo = s.json(`(function()
      local p = __shamanFast
      local keys = {}
      for i, stp in ipairs(p.stops or {}) do keys[i] = stp.key end
      local l3Astral = false
      for _, l in ipairs(p.legs[3].it.legs) do
        if l.mode == "teleport" and l.spell == 556 then l3Astral = true end
      end
      return {
        complete = p.complete,
        matrixSearches = p.matrixSearches,
        hearthLeg = p.hearthLeg,
        astralLeg = p.astralLeg,
        stopKeys = keys,
        depart = p.depart,
        l2Hearth = p.legs[2].usedHearth,
        l2Astral = p.legs[2].usedAstral,
        l3Hearth = p.legs[3].usedHearth,
        l3Astral = p.legs[3].usedAstral,
        l3HasAstral = l3Astral,
        hearthReadyAt = p.usedCooldowns and p.usedCooldowns.hearthReadyAt,
        astralReadyAt = p.usedCooldowns and p.usedCooldowns.teleports and (p.usedCooldowns.teleports[556] or p.usedCooldowns.teleports["556"]),
      }
    end)()`);
    assert.equal(fastInfo.complete, true);
    assert.ok(fastInfo.matrixSearches > 0, 'F3 BuildMatrix ran');
    assert.equal(fastInfo.hearthLeg, 2);
    assert.equal(fastInfo.astralLeg, 3);
    assert.deepEqual(fastInfo.stopKeys, ['fp40', 'fp18', 'fp11', 'fp11']);
    assert.equal(fastInfo.l2Hearth, true);
    assert.equal(fastInfo.l2Astral, false);
    assert.equal(fastInfo.l3Astral, true);
    assert.equal(fastInfo.l3Hearth, false);
    assert.equal(fastInfo.l3HasAstral, true);
    assert.ok(fastInfo.hearthReadyAt >= fastInfo.depart + 3600, 'Hearthstone 3600s cooldown recorded');
    assert.ok(fastInfo.astralReadyAt >= fastInfo.depart + 900, 'Astral Recall 900s cooldown recorded');
    assert.ok(fastInfo.astralReadyAt < fastInfo.hearthReadyAt, 'Astral Recall cooldown independent of Hearthstone');

    // 2. Plan & execute 4-stop ordered journey using Hearthstone (6948) on leg 2 and Astral Recall (556) on leg 4
    s.exec(`
      __shamanPlan = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.GZ, H.UC, H.BB, H.UC])}, { mode = "ordered", fixedEnd = false }, function(p) __shamanPlan = p end)
    `);
    s.drainJobs();
    const info = s.json(`(function()
      local p = __shamanPlan
      local l2Modes, l4Astral = {}, false
      for _, l in ipairs(p.legs[2].it.legs) do l2Modes[#l2Modes + 1] = l.mode end
      for _, l in ipairs(p.legs[4].it.legs) do
        if l.mode == "teleport" and l.spell == 556 then l4Astral = true end
      end
      return {
        complete = p.complete,
        depart = p.depart,
        l2Modes = l2Modes,
        l2Hearth = p.legs[2].usedHearth,
        l2Astral = p.legs[2].usedAstral,
        l4Hearth = p.legs[4].usedHearth,
        l4Astral = p.legs[4].usedAstral,
        l4HasAstral = l4Astral,
        hearthReadyAt = p.usedCooldowns and p.usedCooldowns.hearthReadyAt,
        astralReadyAt = p.usedCooldowns and p.usedCooldowns.teleports and (p.usedCooldowns.teleports[556] or p.usedCooldowns.teleports["556"]),
      }
    end)()`);
    assert.equal(info.complete, true);
    assert.equal(info.l2Hearth, true);
    assert.equal(info.l2Astral, false);
    assert.ok(info.l2Modes.includes('hearth'), 'Leg 2 uses Hearthstone (6948) to Undercity');
    assert.equal(info.l4Astral, true);
    assert.equal(info.l4Hearth, false);
    assert.equal(info.l4HasAstral, true, 'Leg 4 uses Astral Recall (556) to Undercity');
    assert.ok(info.hearthReadyAt >= info.depart + 3600);
    assert.ok(info.astralReadyAt >= info.depart + 900);
    assert.ok(info.astralReadyAt < info.hearthReadyAt);

    s.exec('Transit.Nav.FollowMulti(__shamanPlan)');
    s.drainJobs();
    s.advance(0.2);
    const tripKeys = s.json('(function() local k={} for i,x in ipairs(Transit.Nav.Trip().stops) do k[i]=x.key end return k end)()');
    assert.deepEqual(tripKeys, ['fp40', 'fp11', 'fp18', 'fp11']);
    const pill0 = s.json('Transit.Pill.State()');
    assert.equal(pill0.stopIdx, 1);
    assert.equal(pill0.stopCount, 4);
    assert.match(pill0.line1, /^1\/4 · /);

    const orderedStops = [H.GZ, H.UC, H.BB, H.UC];
    for (let i = 0; i < 3; i++) {
      s.arriveAtStop(orderedStops[i]);
      const p = s.json('{ paused = Transit.Nav.Trip().pausedAtStop, spirit = Transit.Spirit.IsActive(), pill = Transit.Pill.State() }');
      assert.equal(p.paused, true, `paused at stop ${i + 1}`);
      assert.equal(p.spirit, false);
      assert.equal(p.pill.pausedAtStop, true);
      assert.equal(p.pill.stopIdx, i + 1);
      assert.equal(p.pill.stopCount, 4);
      assert.ok(p.pill.nextText && p.pill.nextText.includes(orderedStops[i + 1].name));
      s.exec('__script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")');
      s.drainJobs();
      s.advance(0.2);
      const pn = s.json('Transit.Pill.State()');
      assert.equal(pn.stopIdx, i + 2);
      assert.match(pn.line1, new RegExp(`^${i + 2}/4 · `));
      assert.equal(s.json('Transit.Nav.Trip().dest.key'), orderedStops[i + 1].key);
    }

    s.arriveAtStop(orderedStops[3]);
    assert.equal(s.json('Transit.Nav.Trip()'), null);
    assert.equal(s.json('Transit.Pill.State().line1'), 'You have arrived');
    s.advance(4.5);
    assert.equal(s.json('Transit.Pill.IsShown()'), false);
    s.assertNoLuaErrors();
  });

  test('T4-05: World Map Shift+Alt+Click + Phone Map Tracking + OnBack Cancel Flow', { skip: NO_IZEROTH }, () => {
    const s = createSession({
      mode: 'hosted',
      faction: 'Alliance',
      pos: { map: 0, x: A.SW.x, y: A.SW.y },
      knownTaxi: 'all',
      epochs: 'clear',
      worldMap: { shown: true, mapID: 1415 },
    });
    s.assertExists('Transit.RouteSheet.AddStopButton', 'M3 RouteSheet.AddStopButton required');
    s.assertExists('Transit.Pill.NextButton', 'M2 Pill.NextButton required');

    // 1. Plan to Ironforge, Shift+Alt+Click Menethil Harbor on EK world map
    s.exec('__script(iZeroth.AppButton("transit"), "OnClick")');
    s.advance(0.3);
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(A.IF)})`);
    s.waitForSheet();
    s.mapClick({ worldX: A.MH.x, worldY: A.MH.y, shift: true, alt: true });
    const st2 = s.waitForSheet();
    const lastClickKey = s.json('Transit.MapLayer.lastClick and Transit.MapLayer.lastClick.key');
    assert.match(lastClickKey, /^pt:0:/);
    assert.equal(st2.err == null, true);
    assert.equal(st2.multi, true);
    assert.equal(st2.mode, 'ordered');
    assert.ok(st2.seconds > 0);
    assert.equal(st2.stopCount, 2);
    assert.deepEqual(st2.stopKeys, ['fp6', lastClickKey]);

    // 2. Click + Add stop -> OnBack cancel -> returns to 2-stop RouteSheet
    s.exec('__script(Transit.RouteSheet.AddStopButton(), "OnClick")');
    s.advance(0.2);
    assert.equal(s.json('Transit.Palette.IsShown()'), true);
    assert.equal(s.json('Transit.Palette.State().pickMode'), true);
    assert.equal(s.json('Transit.RouteSheet.IsShown()'), false);
    assert.equal(s.json('iZeroth.GetApp("transit").CanBack()'), true);
    s.exec('iZeroth.Escape()');
    s.advance(0.3);
    assert.equal(s.json('iZeroth.App()'), 'transit');
    assert.equal(s.json('Transit.Palette.IsShown()'), false);
    assert.equal(s.json('Transit.Palette.State().pickMode'), false);
    assert.equal(s.json('Transit.RouteSheet.IsShown()'), true);
    const stBack = s.json('Transit.RouteSheet.State()');
    assert.equal(stBack.err == null, true);
    assert.equal(stBack.stopCount, 2);
    assert.deepEqual(stBack.stopKeys, st2.stopKeys);

    // 3. Pick Auberdine and Start 3-stop trip
    s.exec('__script(Transit.RouteSheet.AddStopButton(), "OnClick")');
    s.advance(0.2);
    s.exec(`
      local eb = Transit.Palette.Edit()
      eb:SetText("auberdine"); __script(eb, "OnTextChanged", true)
      __script(eb, "OnEnterPressed")
    `);
    const st3 = s.waitForSheet();
    assert.equal(st3.err == null, true);
    assert.equal(st3.multi, true);
    assert.equal(st3.stopCount, 3);
    assert.deepEqual(st3.stopKeys, ['fp6', lastClickKey, 'fp26']);
    assert.equal(s.json('Transit.Palette.IsShown()'), false);
    s.exec('__script(Transit.RouteSheet.FollowButton(), "OnClick")');
    s.drainJobs();
    s.advance(0.25);
    assert.equal(s.json('Transit.RouteSheet.State().follow'), 'Navigating');
    const pill1 = s.json('Transit.Pill.State()');
    assert.equal(pill1.stopIdx, 1);
    assert.equal(pill1.stopCount, 3);
    assert.match(pill1.line1, /^1\/3 · /);
    const wStart = s.json('iZeroth.GetApp("transit").Widget()');
    assert.ok(wStart && wStart.title.includes('1/3'));

    // 4. Verify MapLayer & PhoneMap pins & lines (Nav.On auto-redraws without manual MapLayer.Redraw)
    s.exec('__script(iZeroth.AppButton("map"), "OnClick"); Transit.PhoneMap.Load("continent")');
    s.advance(0.3);
    const ekPins = s.inspectPins('maplayer').fontStrings.filter(f => /^[123]$/.test((f.text || '').trim()));
    const mlPin1 = ekPins.find(p => p.text.trim() === '1');
    const mlPin2 = ekPins.find(p => p.text.trim() === '2');
    assert.ok(mlPin1 && mlPin1.effectiveAlpha >= 0.9, 'MapLayer Pin 1 active');
    assert.ok(mlPin2 && mlPin2.effectiveAlpha >= 0.65 && mlPin2.effectiveAlpha <= 0.85, 'MapLayer Pin 2 upcoming');
    const mlLines1 = s.inspectMapLines().filter(l => l.visible);
    assert.ok(mlLines1.some(l => l.effectiveAlpha >= 0.85), 'MapLayer active leg 1 line highlighted');
    assert.ok(mlLines1.some(l => l.effectiveAlpha >= 0.50 && l.effectiveAlpha <= 0.65), 'MapLayer upcoming leg 2 line medium alpha');

    const pmPins1 = s.inspectPins('phonemap').fontStrings.filter(f => /^[123]$/.test((f.text || '').trim()));
    const pmPin1 = pmPins1.find(p => p.text.trim() === '1');
    const pmPin2 = pmPins1.find(p => p.text.trim() === '2');
    assert.ok(pmPin1 && pmPin1.effectiveAlpha >= 0.9, 'PhoneMap Pin 1 active');
    assert.ok(pmPin2 && pmPin2.effectiveAlpha >= 0.65 && pmPin2.effectiveAlpha <= 0.85, 'PhoneMap Pin 2 upcoming');
    const pmLines1 = s.inspectPhoneMapLines().filter(l => l.visible);
    assert.ok(pmLines1.some(l => l.effectiveAlpha >= 0.85), 'PhoneMap active leg 1 line highlighted');
    assert.ok(pmLines1.some(l => l.effectiveAlpha >= 0.50 && l.effectiveAlpha <= 0.65), 'PhoneMap upcoming leg 2 line medium alpha');

    // Verify Kalimdor Pin 3 on WorldMap (1414) then restore EK (1415)
    s.exec('WorldMapFrame:SetMapID(1414)');
    s.advance(0.25);
    const kalPins = s.inspectPins('maplayer').fontStrings.filter(f => /^[123]$/.test((f.text || '').trim()));
    const mlPin3 = kalPins.find(p => p.text.trim() === '3');
    assert.ok(mlPin3 && mlPin3.effectiveAlpha >= 0.65 && mlPin3.effectiveAlpha <= 0.85, 'Kalimdor Pin 3 upcoming');
    s.exec('WorldMapFrame:SetMapID(1415)');
    s.advance(0.25);

    // 5. Complete stops 1 -> 2 -> 3 (verify Nav.On immediate auto-redraws on both MapLayer & PhoneMap)
    s.arriveAtStop(A.IF);
    s.advance(0.3);
    const pause1 = s.json('Transit.Pill.State()');
    assert.equal(pause1.pausedAtStop, true);
    assert.equal(pause1.stopIdx, 1);
    assert.match(pause1.nextText, /Map point/);

    // Pan/zoom PhoneMap so st.follow == false (disables PhoneMap OnUpdate follow-redraw)
    s.exec('Transit.PhoneMap.ZoomBy(1.1, 10, 10)');
    assert.equal(s.json('Transit.PhoneMap.State().follow'), false);

    // Click Next -> and verify synchronous Nav.On redraw with 0 OnUpdate ticks on both MapLayer & PhoneMap
    s.exec('__script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")');
    const step2Imm = s.json('Transit.Pill.State()');
    assert.equal(step2Imm.stopIdx, 2);
    assert.match(step2Imm.line1, /^2\/3/);

    const ekPinsImm = s.inspectPins('maplayer').fontStrings.filter(f => /^[123]$/.test((f.text || '').trim()));
    const pin1Imm = ekPinsImm.find(p => p.text.trim() === '1');
    const pin2Imm = ekPinsImm.find(p => p.text.trim() === '2');
    assert.ok(pin1Imm && pin1Imm.effectiveAlpha <= 0.45, 'MapLayer Pin 1 dimmed immediately via Nav.On');
    assert.ok(pin2Imm && pin2Imm.effectiveAlpha >= 0.9, 'MapLayer Pin 2 active immediately via Nav.On');
    const mlLinesImm = s.inspectMapLines().filter(l => l.visible);
    assert.ok(mlLinesImm.some(l => l.effectiveAlpha <= 0.35), 'MapLayer completed leg 1 line dimmed immediately via Nav.On');
    assert.ok(mlLinesImm.some(l => l.effectiveAlpha >= 0.85), 'MapLayer active leg 2 line highlighted immediately via Nav.On');

    const pmPinsImm = s.inspectPins('phonemap').fontStrings.filter(f => /^[123]$/.test((f.text || '').trim()));
    const pmPin1Imm = pmPinsImm.find(p => p.text.trim() === '1');
    const pmPin2Imm = pmPinsImm.find(p => p.text.trim() === '2');
    assert.ok(pmPin1Imm && pmPin1Imm.effectiveAlpha <= 0.45, 'PhoneMap Pin 1 dimmed immediately via Nav.On (follow=false)');
    assert.ok(pmPin2Imm && pmPin2Imm.effectiveAlpha >= 0.9, 'PhoneMap Pin 2 active immediately via Nav.On (follow=false)');
    const pmLinesImm = s.inspectPhoneMapLines().filter(l => l.visible);
    assert.ok(pmLinesImm.some(l => l.effectiveAlpha <= 0.35), 'PhoneMap completed leg 1 line dimmed immediately via Nav.On (follow=false)');

    s.drainJobs();
    s.advance(0.25);
    assert.equal(s.json('Transit.PhoneMap.State().follow'), false);
    const step2 = s.json('Transit.Pill.State()');
    assert.equal(step2.stopIdx, 2);
    assert.match(step2.line1, /^2\/3/);

    const ekPins2 = s.inspectPins('maplayer').fontStrings.filter(f => /^[123]$/.test((f.text || '').trim()));
    const pin1Dim = ekPins2.find(p => p.text.trim() === '1');
    const mlPin2Active = ekPins2.find(p => p.text.trim() === '2');
    assert.ok(pin1Dim && pin1Dim.effectiveAlpha <= 0.45, 'MapLayer Pin 1 dimmed after advancing past stop 1');
    assert.ok(mlPin2Active && mlPin2Active.effectiveAlpha >= 0.9, 'MapLayer Pin 2 active');
    const mlLines2 = s.inspectMapLines().filter(l => l.visible);
    assert.ok(mlLines2.some(l => l.effectiveAlpha <= 0.35), 'MapLayer completed leg 1 line dimmed');
    assert.ok(mlLines2.some(l => l.effectiveAlpha >= 0.85), 'MapLayer active leg 2 line highlighted');

    const pmPins2 = s.inspectPins('phonemap').fontStrings.filter(f => /^[123]$/.test((f.text || '').trim()));
    const pmPin1Dim = pmPins2.find(p => p.text.trim() === '1');
    const pmPin2Active = pmPins2.find(p => p.text.trim() === '2');
    assert.ok(pmPin1Dim && pmPin1Dim.effectiveAlpha <= 0.45, 'PhoneMap Pin 1 dimmed');
    assert.ok(pmPin2Active && pmPin2Active.effectiveAlpha >= 0.9, 'PhoneMap Pin 2 active');
    const pmLines2 = s.inspectPhoneMapLines().filter(l => l.visible);
    assert.ok(pmLines2.some(l => l.effectiveAlpha <= 0.35), 'PhoneMap completed leg 1 line dimmed');
    assert.ok(pmLines2.some(l => l.effectiveAlpha >= 0.85), 'PhoneMap active leg 2 line highlighted');

    s.arriveAtStop(A.MH);
    const pause2 = s.json('Transit.Pill.State()');
    assert.equal(pause2.pausedAtStop, true);
    assert.equal(pause2.stopIdx, 2);
    assert.match(pause2.nextText, /Auberdine/);
    s.exec('__script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")');
    s.drainJobs();
    s.advance(0.25);
    const step3 = s.json('Transit.Pill.State()');
    assert.equal(step3.stopIdx, 3);
    assert.equal(step3.pausedAtStop, false);
    assert.match(step3.line1, /^3\/3/);

    s.arriveAtStop(A.AU);
    assert.equal(s.json('Transit.Nav.Trip()'), null);
    assert.equal(s.json('Transit.Pill.State().line1'), 'You have arrived');
    const mlEnd = s.json('Transit.MapLayer.State()');
    assert.equal(mlEnd.lines, 0);
    assert.equal(mlEnd.pins, 0);
    const pmEnd = s.json('Transit.PhoneMap.State()');
    assert.equal(pmEnd.lines, 0);
    assert.equal(pmEnd.pins, 0);
    s.advance(4.5);
    assert.equal(s.json('Transit.Pill.IsShown()'), false);
    s.assertNoLuaErrors();
  });

  test('T4-06: Intermediate Pause Triple-Trigger Auto-Refresh at Menethil Harbor Dock', () => {
    const s = createSession({
      mode: 'floating',
      faction: 'Alliance',
      pos: { map: 0, x: A.IF.x, y: A.IF.y },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.assertExists('Transit.Pill.NextButton', 'M2 Pill.NextButton required');

    const t0 = s.now();
    s.setEpochs({ MH_TH: { e: t0 - 40, acc: 5.5 } });
    s.exec(`
      __t406 = nil
      Transit.MultiRoute.PlanAsync(${luaVal([A.MH_DOCK, A.TH])}, { mode = "ordered" }, function(p) __t406 = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__t406)');
    s.drainJobs();
    s.arriveAtStop(A.MH_DOCK, { dist: 0 });
    const tPause = s.now();
    s.setEpochs({ MH_TH: { e: tPause - 40, acc: 5.5 } }); // nextDep = T_pause + 20s (acc=5.5 misses at +15.1s)
    s.exec(`
      local t = Transit.Nav.Trip()
      for _, l in ipairs(t.multi.legs[2].it.legs) do
        if l.mode == "boat" then l.depart = ${tPause}; l.wait = 20; l.estimatedWait = nil end
      end
    `);

    const preA = s.json(`{
      lr = Transit.Nav.Trip().lastRefresh or 0,
      l2Arr = Transit.Nav.Trip().multi.legs[2].arrive,
    }`);
    // Trigger (a): 14.9s -> now = nextDep - 5.1 (no refresh)
    s.advance(14.9);
    assert.equal(s.json('Transit.Nav.Trip().lastRefresh or 0'), preA.lr);
    assert.equal(s.json('Transit.Nav.Trip().multi.legs[2].arrive'), preA.l2Arr);
    // +0.3s -> now >= nextDep - 5 (fires and replans onto next boat)
    s.advance(0.3);
    s.drainJobs();
    const postA = s.json(`{
      lr = Transit.Nav.Trip().lastRefresh,
      paused = Transit.Nav.Trip().pausedAtStop,
      spirit = Transit.Spirit.IsActive(),
      l2Arr = Transit.Nav.Trip().multi.legs[2].arrive,
      l2Dep = Transit.Nav.Trip().multi.legs[2].depart,
      l2Sec = Transit.Nav.Trip().multi.legs[2].seconds,
      boatWait = Transit.Nav.Trip().multi.legs[2].it.legs[1].wait,
      pill = Transit.Pill.State(),
    }`);
    assert.ok(postA.lr > preA.lr, 'trigger (a) fired');
    assert.ok(postA.l2Arr > preA.l2Arr, 'missed boat replanned to later arrival');
    assert.ok(postA.l2Arr > tPause + 300, 'missed boat replanned onto next cycle (> tPause + 300)');
    assert.ok(postA.boatWait > 300, 'missed boat wait jumped onto next cycle (> 300s)');
    assert.equal(postA.paused, true);
    assert.equal(postA.spirit, false);
    assert.equal(postA.pill.pausedAtStop, true);

    // Trigger (b): negative boundary at 29.5s, then fires at +0.7s (30.2s total)
    s.advance(29.5);
    assert.equal(s.json('Transit.Nav.Trip().lastRefresh'), postA.lr);
    s.advance(0.7);
    s.drainJobs();
    const postB = s.json(`{
      lr = Transit.Nav.Trip().lastRefresh,
      paused = Transit.Nav.Trip().pausedAtStop,
      spirit = Transit.Spirit.IsActive(),
      l2Dep = Transit.Nav.Trip().multi.legs[2].depart,
      l2Sec = Transit.Nav.Trip().multi.legs[2].seconds,
    }`);
    assert.ok(postB.lr >= postA.lr + 30.0 - 1e-5, 'trigger (b) fired');
    assert.ok(postB.l2Dep > postA.l2Dep + 25, 'legs[2] depart updated at new State.Now()');
    assert.ok(postB.l2Sec < postA.l2Sec - 25, 'legs[2] seconds decreased as departure approached');
    assert.equal(postB.paused, true);
    assert.equal(postB.spirit, false);

    // Trigger (c): move 60.0 yd (no), then +0.2 yd = 60.2 yd (yes)
    const p0 = s.json('Transit.Nav.Trip().pausePos');
    s.setPos(p0.map, p0.x + 60.0, p0.y);
    s.advance(0.3);
    assert.equal(s.json('Transit.Nav.Trip().lastRefresh'), postB.lr);
    assert.equal(s.json('Transit.Nav.Trip().pausePos.x'), p0.x);
    s.setPos(p0.map, p0.x + 60.2, p0.y);
    s.advance(0.3);
    s.drainJobs();
    const postC = s.json(`{
      lr = Transit.Nav.Trip().lastRefresh,
      paused = Transit.Nav.Trip().pausedAtStop,
      spirit = Transit.Spirit.IsActive(),
      pausePosX = Transit.Nav.Trip().pausePos.x,
      l2OrigX = Transit.Nav.Trip().multi.legs[2].origin.x,
      pill = Transit.Pill.State(),
    }`);
    assert.ok(postC.lr > postB.lr, 'trigger (c) fired');
    assert.ok(Math.abs(postC.pausePosX - (p0.x + 60.2)) < 0.5);
    assert.ok(Math.abs(postC.l2OrigX - (p0.x + 60.2)) < 0.5);
    assert.equal(postC.paused, true);
    assert.equal(postC.spirit, false);
    assert.equal(postC.pill.pausedAtStop, true);

    // Next -> and arrive at Theramore
    s.exec('__script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")');
    s.drainJobs();
    s.advance(0.2);
    const pill2 = s.json('Transit.Pill.State()');
    assert.equal(pill2.stopIdx, 2);
    assert.equal(pill2.pausedAtStop, false);
    assert.match(pill2.line1, /^2\/2/);
    s.arriveAtStop(A.TH);
    assert.equal(s.json('Transit.Nav.Trip()'), null);
    assert.equal(s.json('Transit.Pill.State().line1'), 'You have arrived');
    s.advance(4.5);
    assert.equal(s.json('Transit.Pill.IsShown()'), false);
    s.assertNoLuaErrors();
  });

  test('T4-07: Mid-Trip Death/Corpse Recovery + Multi-Stop Resume & Completion', () => {
    const s = createSession({
      mode: 'floating',
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
      worldMap: { shown: true, mapID: 1414 },
    });
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.assertExists('Transit.Pill.NextButton', 'M2 Pill.NextButton required');

    s.exec(`
      __t407 = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.RA, H.GZ])}, { mode = "ordered" }, function(p) __t407 = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__t407)');
    s.drainJobs();
    s.arriveAtStop(H.XR);
    assert.equal(s.json('Transit.Pill.State().pausedAtStop'), true);
    s.exec('__script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")');
    s.drainJobs();
    s.advance(0.25);
    assert.equal(s.json('Transit.Nav.Trip().stopIdx'), 2);
    const pillPreDeath = s.json('Transit.Pill.State()');
    assert.equal(pillPreDeath.stopIdx, 2);
    assert.equal(pillPreDeath.stopCount, 3);
    assert.match(pillPreDeath.line1, /^2\/3/);
    const pinsBeforeDeath = s.inspectPins('maplayer').fontStrings.filter(f => /^[123]$/.test((f.text || '').trim()));
    const bd1 = pinsBeforeDeath.find(p => p.text.trim() === '1');
    const bd2 = pinsBeforeDeath.find(p => p.text.trim() === '2');
    const bd3 = pinsBeforeDeath.find(p => p.text.trim() === '3');
    assert.ok(bd1 && bd1.effectiveAlpha <= 0.45, 'Pin 1 dimmed before death');
    assert.ok(bd2 && bd2.effectiveAlpha >= 0.9, 'Pin 2 active before death');
    assert.ok(bd3 && bd3.effectiveAlpha >= 0.65 && bd3.effectiveAlpha <= 0.85, 'Pin 3 upcoming before death');

    // Die mid-leg 2 near Crossroads with corpse > 30 yd outside Ratchet (would fly XR -> RA without corpse ban)
    s.setPos(H.XR.map, H.XR.x, H.XR.y);
    s.setGhost(true, { map: H.RA.map, x: H.RA.x + 80, y: H.RA.y });
    s.exec('__fire("PLAYER_ALIVE")');
    s.advance(1.6);
    s.drainJobs();
    const ghost = s.json(`(function()
      local t = Transit.Nav.Trip()
      local allWalk, hasFly = true, false
      for _, l in ipairs((t and t.res and t.res.best and t.res.best.legs) or {}) do
        if l.mode ~= "walk" then allWalk = false end
        if l.mode == "fly" then hasFly = true end
      end
      return {
        corpse = t and t.dest and t.dest.corpse,
        stops = t and t.stops,
        multi = t and t.multi,
        stopIdx = t and t.stopIdx,
        bansModes = t and t.bans and t.bans.modes,
        allWalk = allWalk,
        hasFly = hasFly,
        spirit = Transit.Spirit.IsActive(),
        pill = Transit.Pill.State(),
        pins = Transit.MapLayer.State().pins,
      }
    end)()`);
    assert.equal(ghost.corpse, true, 'walking to corpse');
    assert.equal(ghost.stops == null, true);
    assert.equal(ghost.multi == null, true);
    assert.equal(ghost.stopIdx == null, true);
    assert.equal(ghost.allWalk, true);
    assert.equal(ghost.hasFly, false, 'ghost route must not fly XR -> RA');
    for (const mode of ['fly', 'hearth', 'boat', 'zeppelin', 'tram', 'portal', 'teleport']) {
      assert.equal(ghost.bansModes && ghost.bansModes[mode], true, `ghost trip bans mode ${mode}`);
    }
    assert.equal(ghost.spirit, true);
    assert.equal(ghost.pill.stopIdx == null, true);
    assert.equal(ghost.pill.stopCount == null, true);
    assert.equal(ghost.pins, 0);

    // Resurrect at corpse (H.RA.x + 80, H.RA.y) -> resumes multi-stop at 2/3 without immediately arriving at H.RA
    s.setPos(H.RA.map, H.RA.x + 80, H.RA.y);
    s.setGhost(false);
    s.exec('__fire("PLAYER_UNGHOST")');
    s.advance(2.0);
    s.drainJobs();
    const resumed = s.json(`(function()
      local t = Transit.Nav.Trip()
      local keys = {}
      for i, stp in ipairs((t and t.stops) or {}) do keys[i] = stp.key end
      local leg1 = t and t.multi and t.multi.legs and t.multi.legs[1]
      return {
        stopIdx = t and t.stopIdx,
        stops = keys,
        destKey = t and t.dest and t.dest.key,
        destCorpse = t and t.dest and t.dest.corpse,
        pausedAtStop = t and t.pausedAtStop,
        mode = t and t.mode,
        complete = t and t.multi and t.multi.complete,
        legsCount = t and t.multi and t.multi.legs and #t.multi.legs,
        leg1DestKey = leg1 and leg1.dest and leg1.dest.key,
        leg1HasIt = leg1 and leg1.it ~= nil or false,
        leg1Seconds = leg1 and leg1.seconds,
        leg1Depart = leg1 and leg1.depart,
        leg1Arrive = leg1 and leg1.arrive,
        spirit = Transit.Spirit.IsActive(),
        pill = Transit.Pill.State(),
      }
    end)()`);
    assert.equal(resumed.stopIdx, 2);
    assert.deepEqual(resumed.stops, ['fp25', 'fp80', 'fp40']);
    assert.equal(resumed.destKey, 'fp80');
    assert.equal(resumed.destCorpse == null, true);
    assert.equal(resumed.pausedAtStop, false);
    assert.equal(resumed.mode, 'ordered');
    assert.equal(resumed.complete, true);
    assert.equal(resumed.legsCount, 3);
    assert.equal(resumed.leg1DestKey, 'fp25');
    assert.equal(resumed.leg1HasIt, true, 'prevMulti preserved leg 1 itinerary');
    assert.ok(typeof resumed.leg1Seconds === 'number' && resumed.leg1Seconds > 0, 'leg 1 seconds preserved');
    assert.ok(typeof resumed.leg1Arrive === 'number' && typeof resumed.leg1Depart === 'number' && resumed.leg1Arrive > resumed.leg1Depart, 'leg 1 arrive > depart preserved');
    assert.equal(resumed.spirit, true);
    assert.equal(resumed.pill.stopIdx, 2);
    assert.equal(resumed.pill.stopCount, 3);
    assert.equal(resumed.pill.pausedAtStop, false);
    assert.match(resumed.pill.line1, /^2\/3/);

    const pinsResumed = s.inspectPins('maplayer').fontStrings.filter(f => /^[123]$/.test((f.text || '').trim()));
    const rp1 = pinsResumed.find(p => p.text.trim() === '1');
    const rp2 = pinsResumed.find(p => p.text.trim() === '2');
    const rp3 = pinsResumed.find(p => p.text.trim() === '3');
    assert.ok(rp1 && rp1.effectiveAlpha <= 0.45, 'Pin 1 dimmed after resume');
    assert.ok(rp2 && rp2.effectiveAlpha >= 0.9, 'Pin 2 active after resume');
    assert.ok(rp3 && rp3.effectiveAlpha >= 0.65 && rp3.effectiveAlpha <= 0.85, 'Pin 3 upcoming after resume');
    const mlLinesResumed = s.inspectMapLines().filter(l => l.visible);
    assert.ok(mlLinesResumed.some(l => l.effectiveAlpha <= 0.35), 'MapLayer dimmed completed leg 1 line after resume');
    assert.ok(mlLinesResumed.some(l => l.effectiveAlpha >= 0.85), 'MapLayer active leg 2 line highlighted after resume');

    // Finish stop 2 and stop 3
    s.arriveAtStop(H.RA);
    const pauseRa = s.json('Transit.Pill.State()');
    assert.equal(pauseRa.pausedAtStop, true);
    assert.equal(pauseRa.stopIdx, 2);
    assert.match(pauseRa.nextText, /Gadgetzan/);
    s.exec('__script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")');
    s.drainJobs();
    s.advance(0.2);
    const step3 = s.json('Transit.Pill.State()');
    assert.equal(step3.stopIdx, 3);
    assert.equal(step3.pausedAtStop, false);
    assert.match(step3.line1, /^3\/3/);
    s.arriveAtStop(H.GZ);
    assert.equal(s.json('Transit.Nav.Trip()'), null);
    assert.equal(s.json('Transit.Pill.State().line1'), 'You have arrived');
    s.advance(4.5);
    assert.equal(s.json('Transit.Pill.IsShown()'), false);
    s.assertNoLuaErrors();
  });
  test('T4-08 (was T3-04): F5 x F6 x F7 — Active-leg replan() vs paused auto-refresh nextDep - 5', () => {
    const s = createSession({ faction: 'Alliance', pos: { map: 0, x: A.IF.x, y: A.IF.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    const t0 = s.now();
    s.setEpochs({ MH_TH: { e: t0 - 50, acc: 5.5 } });
    s.exec(`
      __t304 = nil
      Transit.MultiRoute.PlanAsync(${luaVal([A.MH_DOCK, A.TH])}, { mode = "ordered" }, function(p) __t304 = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__t304)');
    s.drainJobs();
    // En-route replan on leg 1 updates leg 1 while leaving leg 2 untouched
    const leg1Pre = s.json('{ x = Transit.Nav.Trip().multi.legs[1].origin.x, sec = Transit.Nav.Trip().multi.legs[1].seconds }');
    const leg2Pre = s.json('Transit.Nav.Trip().multi.legs[2].arrive');
    s.setPos(0, A.MH_DOCK.x + 120, A.MH_DOCK.y);
    s.advance(31);
    s.drainJobs();
    const leg1Post = s.json('{ x = Transit.Nav.Trip().multi.legs[1].origin.x, sec = Transit.Nav.Trip().multi.legs[1].seconds }');
    assert.ok(leg1Post.sec < leg1Pre.sec, `en-route replan reduces leg 1 seconds (${leg1Post.sec} < ${leg1Pre.sec})`);
    assert.ok(Math.abs(leg1Post.x - (A.MH_DOCK.x + 120)) < 1, `en-route replan updates leg 1 origin.x (${leg1Post.x})`);
    assert.equal(s.json('Transit.Nav.Trip().multi.legs[2].arrive'), leg2Pre, 'en-route replan only touches leg 1');

    // Now pause at Menethil dock with nextDep = T_pause + 10s (acc=5.5 misses at +5.2s)
    s.arriveAtStop(A.MH_DOCK);
    const tPause = s.now();
    s.setEpochs({ MH_TH: { e: tPause - 50, acc: 5.5 } });
    s.exec(`
      local t = Transit.Nav.Trip()
      for _, l in ipairs(t.multi.legs[2].it.legs) do
        if l.mode == "boat" then l.depart = ${tPause}; l.wait = 10; l.estimatedWait = nil end
      end
    `);
    const prePause = s.json('{ lr = Transit.Nav.Trip().lastRefresh or 0, l2Arr = Transit.Nav.Trip().multi.legs[2].arrive }');
    s.advance(5.2);
    s.drainJobs();
    const after = s.json('{ paused = Transit.Nav.Trip().pausedAtStop, spirit = Transit.Spirit.IsActive(), lr = Transit.Nav.Trip().lastRefresh or 0, l2Arr = Transit.Nav.Trip().multi.legs[2].arrive }');
    assert.equal(after.paused, true);
    assert.equal(after.spirit, false);
    assert.ok(after.lr > prePause.lr, `paused refresh advanced lastRefresh (${after.lr} > ${prePause.lr})`);
    assert.ok(after.l2Arr > prePause.l2Arr, `paused refresh replanned leg 2 onto later boat (${after.l2Arr} > ${prePause.l2Arr})`);
    assert.ok(after.l2Arr > tPause + 300, 'paused refresh updates leg 2 to next boat');
    s.assertNoLuaErrors();
  });

  test('T4-09 (was T3-05): F6 x F7 x F4 — Mode 2 pause refresh (moved > 60 yd) re-optimizes remaining stops', () => {
    const s = createSession({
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
      __t305 = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.OG, H.UC, H.GG, H.GZ])}, { mode = "fastest" }, function(p) __t305 = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__t305)');
    s.arriveAtStop(s.json('Transit.Nav.Trip().stops[1]'));
    const before = s.json('(function() local k={} for i,v in ipairs(Transit.Nav.Trip().stops) do k[i]=v.key end return k end)()');
    // Disable hearth and move > 60 yd while paused
    s.setCooldowns({ hearth: { remaining: 3600 } });
    const p0 = s.json('Transit.Nav.Trip().pausePos');
    s.setPos(p0.map, p0.x + 80, p0.y);
    s.advance(0.4);
    s.drainJobs();
    const stateCheck = s.json(`(function()
      local t = Transit.Nav.Trip()
      local k = {}
      local legsSynced = true
      for i, v in ipairs(t.stops) do
        k[i] = v.key
        if i >= 2 and (not t.multi.legs[i] or t.multi.legs[i].dest.key ~= v.key) then legsSynced = false end
      end
      return { keys = k, pausedAtStop = t.pausedAtStop, stopIdx = t.stopIdx, legsSynced = legsSynced }
    end)()`);
    assert.equal(stateCheck.pausedAtStop, true);
    assert.equal(stateCheck.stopIdx, 1);
    assert.equal(stateCheck.legsSynced, true, 'multi.legs[2..4] destinations stay synced with stops[2..4]');
    assert.equal(stateCheck.keys[0], before[0], 'stop 1 stays fixed');
    assert.notDeepEqual(stateCheck.keys.slice(1), before.slice(1), 'remaining stops re-optimized on >60 yd move');
    s.assertNoLuaErrors();
  });

  test('T4-10 (was T3-09): F3 x F5 x F7 — Jobs coroutine non-interference between pause refresh and map polylines', () => {
    const s = createSession({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.exec(`
      Transit.Jobs.sliceMs = 2
      Transit.Jobs.askedMs = 2
      __t309 = nil
      Transit.MultiRoute.PlanAsync(${luaVal(S.H4.stops)}, { mode = "fastest" }, function(p) __t309 = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__t309)');
    s.arriveAtStop(s.json('Transit.Nav.Trip().stops[1]'));
    // Advance close to the 30.0s pauseRefresh threshold, then queue background Estimate so both contend inside Jobs
    s.advance(29.6);
    const lr0 = s.json('Transit.Nav.Trip().lastRefresh');
    s.exec('__t309est = nil; Transit.Nav.Estimate(' + luaVal(H.BB) + ', "t309bg", function(sec) __t309est = sec end)');
    s.advance(0.6);
    s.drainJobs();
    const res = s.json(`(function()
      local t = Transit.Nav.Trip()
      local np = 0
      if t and t.polysByStop then for _ in pairs(t.polysByStop) do np = np + 1 end end
      return {
        fgBusy = Transit.Jobs.ForegroundBusy(),
        bgCount = Transit.Jobs.BackgroundCount(),
        est = __t309est,
        lastRefresh = t and t.lastRefresh,
        pausedAtStop = t and t.pausedAtStop,
        polysCount = np,
      }
    end)()`);
    assert.equal(res.fgBusy, false);
    assert.equal(res.bgCount, 0);
    assert.ok(typeof res.est === 'number' && res.est > 0, `background Estimate completed (${res.est})`);
    assert.ok(res.lastRefresh > lr0, `pauseRefresh advanced lastRefresh (${res.lastRefresh} > ${lr0})`);
    assert.equal(res.pausedAtStop, true);
    assert.equal(res.polysCount, 4, 'polysByStop populated for all 4 stops');
    s.assertNoLuaErrors();
  });

  test('T4-11 (was T3-12): F6 x F10 x F8 — Phone Widget() + Hosted RouteSheet + Banner notifications across pause & Next ->', { skip: NO_IZEROTH }, () => {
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
      __t312 = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ, H.BB])}, { mode = "ordered" }, function(p) __t312 = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__t312)');
    s.exec('__script(iZeroth.AppButton("transit"), "OnClick")');
    s.advance(0.3);
    assert.equal(s.json('Transit.RouteSheet.Hosted()'), true);
    const rsStart = s.json('Transit.RouteSheet.State()');
    assert.equal(rsStart.shown, true);
    assert.equal(rsStart.stopIdx, 1);
    assert.equal(rsStart.stopCount, 3);
    assert.match(JSON.stringify(s.json('iZeroth.GetApp("transit").Widget()')), /1\/3/);

    s.arriveAtStop(H.XR);
    s.advance(0.3);
    const wPause = s.json('iZeroth.GetApp("transit").Widget()');
    assert.ok(wPause && /next|wait|pause|Gadgetzan/i.test(JSON.stringify(wPause)));
    const rsPause = s.json('Transit.RouteSheet.State()');
    assert.equal(rsPause.shown, true);
    assert.equal(rsPause.stopIdx, 1);
    assert.equal(rsPause.stopCount, 3);

    s.exec('__script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")');
    s.drainJobs();
    s.advance(0.3);
    assert.match(JSON.stringify(s.json('iZeroth.GetApp("transit").Widget()')), /2\/3/);
    const rsStep = s.json('Transit.RouteSheet.State()');
    assert.equal(rsStep.shown, true);
    assert.equal(rsStep.stopIdx, 2);
    assert.equal(rsStep.stopCount, 3);

    const notifs = s.json('__notifs');
    assert.ok(notifs.some(n => /Navigating to 1\/3/i.test(n.title || '')), 'start banner fired');
    assert.ok(notifs.some(n => /Arrived at Crossroads/i.test(n.title || '') && /Gadgetzan.*1\/3/i.test(n.text || '')), 'pause banner fired');
    assert.ok(notifs.some(n => /Next stop 2\/3/i.test(n.title || '')), 'next-step banner fired');
    s.assertNoLuaErrors();
  });

  test('T4-12 (was T3-14): F8 x F6 x F5 — Reordering remaining unvisited stops during active paused trip', () => {
    const s = createSession({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.assertExists('Transit.RouteSheet.MoveDownButton', 'M3 MoveDownButton required');
    s.exec(`
      __t314 = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.RA, H.GZ, H.BB])}, { mode = "ordered" }, function(p) __t314 = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__t314)');
    s.arriveAtStop(H.XR);
    // Open RouteSheet via the Pill chevron (Pill.ExpandButton accessor)
    s.exec('__script(Transit.Pill.ExpandButton(), "OnClick")');
    s.advance(0.2);

    const preState = s.json(`{
      pill = Transit.Pill.State(),
      down1 = Transit.RouteSheet.MoveDownButton(1):IsEnabled(),
      up2 = Transit.RouteSheet.MoveUpButton(2):IsEnabled(),
      rem1 = Transit.RouteSheet.RemoveStopButton(1):IsEnabled(),
    }`);
    assert.equal(preState.pill.pausedAtStop, true);
    assert.equal(preState.pill.stopIdx, 1);
    assert.match(preState.pill.nextText || '', /Ratchet/);
    assert.equal(preState.down1, false, 'MoveDownButton(1) disabled while paused at stop 1');
    assert.equal(preState.up2, false, 'MoveUpButton(2) disabled while paused at stop 1');
    assert.equal(preState.rem1, false, 'RemoveStopButton(1) disabled while paused at stop 1');

    // Swap stop 2 (Ratchet) and stop 3 (Gadgetzan) -> Pill.State().nextText updates live
    s.exec('__script(Transit.RouteSheet.MoveDownButton(2), "OnClick")');
    s.waitForSheet();
    s.advance(0.2);
    const midCheck = s.json(`(function()
      local t = Transit.Nav.Trip()
      local keys, legsMatch = {}, true
      for i, v in ipairs(t.stops) do
        keys[i] = v.key
        if not t.multi.legs[i] or t.multi.legs[i].dest.key ~= v.key then legsMatch = false end
      end
      return { pill = Transit.Pill.State(), keys = keys, legsMatch = legsMatch }
    end)()`);
    assert.equal(midCheck.pill.pausedAtStop, true);
    assert.equal(midCheck.pill.stopIdx, 1);
    assert.match(midCheck.pill.nextText || '', /Gadgetzan/, 'Pill nextText updates live from Ratchet to Gadgetzan');
    assert.deepEqual(midCheck.keys, ['fp25', 'fp40', 'fp80', 'fp18']);
    assert.equal(midCheck.legsMatch, true, 'trip.multi.legs destinations match reordered stops');

    // Swap stop 3 (Ratchet) and stop 4 (Booty Bay)
    s.exec('__script(Transit.RouteSheet.MoveDownButton(3), "OnClick")');
    s.waitForSheet();
    const finalCheck = s.json(`(function()
      local t = Transit.Nav.Trip()
      local keys, legsMatch = {}, true
      for i, v in ipairs(t.stops) do
        keys[i] = v.key
        if not t.multi.legs[i] or t.multi.legs[i].dest.key ~= v.key then legsMatch = false end
      end
      return { keys = keys, legsMatch = legsMatch }
    end)()`);
    assert.deepEqual(finalCheck.keys, ['fp25', 'fp40', 'fp18', 'fp80'], 'active trip stops updated live');
    assert.equal(finalCheck.legsMatch, true, 'trip.multi.legs destinations stay synced after second reorder');
    s.assertNoLuaErrors();
  });

});

// ---------------------------------------------------------------------------------------------------------------
//  Wave 5 / 5B - standalone desktop excellence: the floating Palette, the standalone Azeroth map, the compass Pill and
//  the Departures board, all with zero iZeroth loaded (IZEROTH_DIR may point nowhere; every test here also runs hosted).
// ---------------------------------------------------------------------------------------------------------------
describe('Tier 4 — Wave 5B: Standalone Desktop Excellence', () => {
  // Skycutter airship Dalaran <-> Zephras Isle (Data/Graph.lua, build 1.60.1.71309): period 358.808 s, docks leave at cycle 60 s
  const ZI_DA = { period: 358.808, departAt: 60, pier: { map: 0, x: 543.8, y: 428.4 }, skydock: { map: 2991, x: 1848.3, y: 569.1 } };
  // the Alliance dock-side leg of a plan to the Valanaar Skydocks entry
  const zephrasDest = 'for _, e in ipairs(Transit.Catalog.Entries()) do if e.key == "dk:ZI_DA:2" then __zi = e end end';

  test('T4-SE-01: Non-Mage Alliance Eastern Kingdoms -> Zephras Isle Airship Expedition (walkable Dalaran pier, mid-air world change, Valanaar arrival, Shaman Astral Recall)', () => {
    const s = createSession({ faction: 'Alliance', class: 'WARRIOR', pos: { map: 0, x: -711.5, y: -515.5 }, knownTaxi: 'all', epochs: 'clear' });   // Southshore
    const t0 = s.now();
    // the airship leaves the Dalaran pier ~170 s from now (a rider reaches the pier in ~160 s)
    s.setEpochs({ ZI_DA: { e: t0 + 170 - ZI_DA.departAt - ZI_DA.period, acc: 0.3 } });
    s.exec(`${zephrasDest}
      __replans = 0
      Transit.Nav.On(function(ev) if ev == "replan" then __replans = __replans + 1 end end)
      Transit.Nav.Plan(__zi, function(res, ctx) __res = res; Transit.Nav.Follow(__zi, res, 1, ctx) end)`);
    s.drainJobs();
    s.exec('Transit.Spirit.Stop()');

    const plan = s.json(`(function()
      local o, t = {}, Transit.Nav.Trip()
      for i, l in ipairs(t.res.best.legs) do o[i] = { mode = l.mode, route = l.route, toHub = l.to and l.to.hub, toMap = l.to and l.to.map, tx = l.to and l.to.x, ty = l.to and l.to.y, wait = l.wait } end
      local cont = {}
      for m, subs in pairs(t.polys and t.polys.transport and t.polys.transport[2] or {}) do cont[#cont + 1] = tostring(m) .. ":" .. #subs end
      table.sort(cont)
      return { legs = o, voyageMaps = cont, key = t.dest.key, destMap = t.dest.map }
    end)()`);
    assert.equal(plan.key, 'dk:ZI_DA:2');
    assert.equal(plan.destMap, 2991);
    assert.deepEqual(plan.legs.map(l => l.mode), ['ride', 'zeppelin'], 'Southshore -> the Dalaran pier on foot / mount, then the airship');
    assert.equal(plan.legs[1].route, 'ZI_DA');
    assert.ok(Math.hypot(plan.legs[0].tx - ZI_DA.pier.x, plan.legs[0].ty - ZI_DA.pier.y) < 25, 'the ground leg ends on the walkable Dalaran pier (dk:ZI_DA:1)');
    assert.equal(plan.legs[0].toHub, 'dk:ZI_DA:1');
    assert.ok(plan.voyageMaps.length >= 2 && plan.voyageMaps.some(m => m.startsWith('0:')) && plan.voyageMaps.some(m => m.startsWith('2991:')),
      'the DB2 voyage curve is kept on both continents: ' + plan.voyageMaps);

    // walks onto the pier, waits for the docked airship, boards
    s.setPos(ZI_DA.pier.map, 540, 428.4);
    s.advance(115);                                    // ~5 s into the dwell: the airship is docked
    assert.equal(s.json('Transit.Nav.Trip().aboardRoute'), null, 'still on the pier: not aboard yet');
    // the rider's position follows the live airship every 50 ms (a coarser step would feed Clock.Sample a stale position and shift the epoch)
    s.exec(`__aboardAt, __worldChanges, __midAir, __res0, __midAirBroken = nil, 0, nil, nil, nil
      local function follow()
        local now = Transit.State.Now()
        for _, mp in ipairs({ 0, 2991 }) do
          for _, v in ipairs(Transit.Clock.LiveVessels(now, mp)) do
            if v.key == "ZI_DA" then
              local prev = __mock.inst
              __mock.inst, __mock.px, __mock.py = mp, v.x, v.y
              if prev ~= mp then
                __worldChanges = __worldChanges + 1
                __midAir = { map = mp, d = math.sqrt((v.x - ${ZI_DA.skydock.x}) ^ 2 + (v.y - ${ZI_DA.skydock.y}) ^ 2), trip = Transit.Nav.Trip() ~= nil, aboard = Transit.Nav.Trip() and Transit.Nav.Trip().aboardRoute }
                __fire("PLAYER_ENTERING_WORLD")
              end
            end
          end
        end
      end
      for i = 1, 260 do
        for k = 1, 20 do
          follow()
          __mock.speed = 0
          __tick(0.05)
          local t = Transit.Nav.Trip()
          if t and t.aboardRoute == "ZI_DA" and not __aboardAt then __aboardAt = i; __replans = 0; __res0 = t.res end
          if __midAir and t and (t.res ~= __res0 or __replans ~= 0) and not __midAirBroken then
            __midAirBroken = { i = i, replans = __replans, planSwapped = t.res ~= __res0 }
          end
        end
        if not Transit.Nav.Trip() then break end
      end`);
    const voyage = s.json('{ aboardAt = __aboardAt, worldChanges = __worldChanges, midAir = __midAir, broken = __midAirBroken, tripNil = Transit.Nav.Trip() == nil, inst = __mock.inst }');
    assert.ok(voyage.aboardAt != null, 'riding the airship latched the boarding');
    assert.equal(voyage.midAir.map, 2991, 'the world changed while the airship was on Map 2991');
    assert.ok(voyage.midAir.d > 150, `the player is offshore (${Math.round(voyage.midAir.d)} yd from the Valanaar Skydocks)`);
    assert.equal(voyage.midAir.trip, true, 'the trip is alive at the continent change');
    assert.equal(voyage.midAir.aboard, 'ZI_DA', 'the boarding latch was already set when the world changed');
    assert.equal(voyage.broken ?? null, null, 'cross-continent PLAYER_ENTERING_WORLD mid-air neither replaces the plan nor re-plans: ' + JSON.stringify(voyage.broken));
    assert.equal(s.json('__replans'), 0, '__replanCount === 0 from boarding to the skydocks');

    // arrival at the Valanaar Skydocks
    assert.equal(voyage.tripNil, true, 'the airship docked and the trip ended');
    assert.equal(voyage.inst, 2991);
    assert.equal(s.json('Transit.Pill.State().line1'), 'You have arrived');
    s.assertNoLuaErrors();

    // Alliance Shaman: Astral Recall (556) beats the zeppelin home from the isle
    const sh = createSession({ faction: 'Alliance', class: 'SHAMAN', pos: { map: 2991, x: ZI_DA.skydock.x, y: ZI_DA.skydock.y }, bindLocation: 'Stormwind',
      knownSpells: [556], hearthCooldown: { remaining: 3000 }, spellCooldowns: { 556: { remaining: 0 } }, knownTaxi: 'all', epochs: 'clear' });
    sh.exec(`Transit.Nav.Plan(${luaVal(A.SW)}, function(res) __res = res end)`);
    sh.drainJobs();
    const home = sh.json('(function() local o = {} for i, l in ipairs(__res.best.legs) do o[i] = { mode = l.mode, spell = l.spell } end return { legs = o, seconds = __res.best.seconds } end)()');
    assert.equal(home.legs[0].mode, 'teleport');
    assert.equal(home.legs[0].spell, 556, 'Astral Recall');
    assert.ok(home.seconds < 120, `Astral Recall to the Stormwind bind: ${Math.round(home.seconds)} s`);
    const wl = createSession({ faction: 'Alliance', class: 'WARRIOR', pos: { map: 2991, x: ZI_DA.skydock.x, y: ZI_DA.skydock.y }, bindLocation: 'Stormwind',
      hearthCooldown: { remaining: 3000 }, knownTaxi: 'all', epochs: 'clear' });
    wl.exec(`Transit.Nav.Plan(${luaVal(A.SW)}, function(res) __res = res end)`);
    wl.drainJobs();
    assert.ok(wl.json('__res.best.seconds') > 5 * home.seconds, 'a Warrior has no Astral Recall: the airship + ground + flight takes far longer');
    assert.equal(wl.json('__res.best.legs[1].mode'), 'zeppelin');
    sh.assertNoLuaErrors();
    wl.assertNoLuaErrors();
  });

  test('T4-SE-02: Desktop Spotlight Palette — acronyms, DB2 dungeons, services, favorites & power keys (Ctrl+Enter, combat focus)', () => {
    const s = createSession({ faction: 'Alliance', class: 'WARRIOR', pos: { map: 0, x: A.SW.x, y: A.SW.y }, bindLocation: 'Stormwind', knownTaxi: 'all', epochs: 'clear' });
    // what the palette lists for `q`, first row first
    const rows = (q) => {
      s.exec(`Transit.Palette.Open(${luaVal(q)})`);
      s.advance(0.3);
      return s.json('Transit.Palette.State().items');
    };
    s.exec('IsControlKeyDown = function() return __ctrl end; __ctrl = false');
    assert.equal(s.json('Transit.Palette.Surface.spec.W'), 500, 'the floating palette is 500 wide');

    // acronyms and DB2 dungeon entrances
    const sw = rows('sw');
    assert.deepEqual(sw.slice(0, 2).map(r => [r.name, r.key]), [['Stormwind', 'fp2'], ['Stormwind', 'inn:Stormwind (Trade District)']], '"sw" -> Stormwind flight master first');
    assert.equal(s.json('Transit.Palette.Surface:View().frame:GetWidth()'), 500);
    const iF = rows('if')[0];
    assert.deepEqual([iF.name, iF.key], ['Ironforge', 'fp6'], '"if" -> Ironforge #1');
    for (const [q, name, label] of [['zg', "Zul'Gurub", 'Raid'], ['mc', 'Molten Core', 'Raid'], ['brd', 'Blackrock Depths', 'Dungeon'], ['sm', 'Scarlet Monastery', 'Dungeon']]) {
      const r = rows(q)[0];
      assert.equal(r.name, name, `"${q}" -> ${name}`);
      assert.match(String(r.key), /^dg:\d+$/, `${name} is a DB2 dungeon entrance`);
      assert.ok(r.sub.endsWith(label), `${name} subtitle says ${label}: ${r.sub}`);
    }
    // the faction filter: an Alliance character is never offered the Horde capitals' acronyms
    for (const q of ['uc', 'xr', 'gg']) assert.ok(!rows(q).some(r => /Undercity|Crossroads|Grom/.test(r.name)), `"${q}" is a Horde acronym`);
    // "flight" -> the Nearest Flight Master service row: an action, never a coordinate entry, never starrable
    const fl = rows('flight')[0];
    assert.equal(fl.name, 'Nearest Flight Master');
    assert.equal(fl.action, 'fastest:flight');
    assert.equal(fl.fav, false);
    // "ah" lists the auction service only while a POI provider supplies the category
    assert.ok(!rows('ah').some(r => r.action), 'no provider: no "Nearest Auction House" row');
    s.exec(`Transit.POI.RegisterProvider({ id = "t4se02", priority = 5, IsAvailable = function() return true end,
      Categories = function() return { "auction", "rest" } end,
      FindNearest = function(cat) return { { key = "ah:1", name = "Stormwind Auction House", map = 0, x = -8800, y = 640, category = cat } } end })`);
    const ah = rows('ah')[0];
    assert.deepEqual([ah.name, ah.action], ['Nearest Auction House', 'fastest:auction']);
    assert.ok(s.json('Transit.Palette.State().nearby').includes('Auction'), 'the Nearby tiles follow the provider');

    // the same acronyms on a Horde character
    const h = createSession({ faction: 'Horde', class: 'WARRIOR', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    for (const [q, key, name] of [['uc', 'fp11', 'Undercity'], ['xr', 'fp25', 'Crossroads'], ['gg', 'fp20', "Grom'gol"]]) {
      h.exec(`Transit.Palette.Open(${luaVal(q)})`);
      h.advance(0.3);
      const r = h.json('Transit.Palette.State().items[1]');
      assert.deepEqual([r.name, r.key], [name, key], `Horde "${q}"`);
    }
    h.assertNoLuaErrors();

    // favorites: the star persists in TransitDB.ui.favorites and fills the empty field ...
    assert.equal(s.json('TransitDB.ui.favorites'), null, 'nothing starred yet');
    rows('if');
    s.exec('__script(Transit.Palette.Surface:View().rows[1].star, "OnClick", "LeftButton")');
    assert.deepEqual(s.json('(function() local o = {} for i, f in ipairs(TransitDB.ui.favorites) do o[i] = f.key end return o end)()'), ['fp6']);
    assert.equal(s.json('Transit.Palette.State().items[1].fav'), true, 'the row repaints as a favourite');
    s.exec('Transit.Palette.Open("")');
    s.advance(0.3);
    const empty = s.json('Transit.Palette.State()');
    assert.deepEqual(empty.favorites, ['Ironforge']);
    assert.equal(empty.items[0].key, 'fp6', 'the empty field lists Favorites first');
    // ... and the route sheet keeps the star across Follow -> ShowTrip()
    s.exec('__script(Transit.Palette.Surface:View().rows[1], "OnClick", "LeftButton")');
    s.waitForSheet();
    const star = () => s.json('{ fav = Transit.RouteSheet.Surface:View().starFav, shown = Transit.RouteSheet.Surface:View().starBtn:IsShown(), sheet = Transit.RouteSheet.IsShown() }');
    assert.deepEqual(star(), { fav: true, shown: true, sheet: true }, 'the sheet planned to the favourite shows the filled star');
    s.followSheet();
    s.advance(0.5);
    assert.equal(s.json('Transit.Nav.Trip() ~= nil'), true, 'Start follows the route');
    assert.equal(s.json('Transit.RouteSheet.IsShown()'), false, 'the floating sheet makes way for the pill');
    s.exec('Transit.RouteSheet.ShowTrip()');
    s.advance(0.5);
    assert.deepEqual(star(), { fav: true, shown: true, sheet: true }, 'ShowTrip() on the followed trip still shows the star');
    assert.equal(s.json('Transit.Catalog.IsFavorite("fp6")'), true);
    s.exec('Transit.Nav.Stop(); Transit.RouteSheet.Clear(); Transit.RouteSheet.Close()');
    s.advance(0.5);

    // Enter plans; Ctrl+Enter plans AND starts navigation
    rows('ironforge');
    s.exec('__script(Transit.Palette.Edit(), "OnEnterPressed")');
    s.waitForSheet();
    s.advance(1);
    assert.equal(s.json('Transit.Nav.Trip()'), null, 'plain Enter only plans');
    assert.equal(s.json('Transit.RouteSheet.IsShown()'), true);
    s.exec('Transit.RouteSheet.Clear(); Transit.RouteSheet.Close()');
    s.advance(0.5);
    rows('ironforge');
    s.exec('__ctrl = true; __script(Transit.Palette.Edit(), "OnEnterPressed"); __ctrl = false');
    s.drainJobs();
    s.advance(1);
    assert.equal(s.json('Transit.Nav.Trip() ~= nil'), true, 'Ctrl+Enter plans and starts');
    assert.equal(s.json('Transit.Nav.Trip().dest.key'), 'fp6');
    s.exec('Transit.Nav.Stop(); Transit.RouteSheet.Clear(); Transit.RouteSheet.Close()');
    s.advance(0.5);

    // combat: the palette still opens and searches, but never takes keyboard focus; entering combat drops it
    s.exec('Transit.Palette.Close(true)');
    s.advance(0.5);
    s.setCombat(true);
    const inCombat = rows('sw');
    assert.equal(inCombat[0].key, 'fp2', 'searching works in combat');
    assert.notEqual(s.json('Transit.Palette.Edit().__focus'), true, 'InCombatLockdown() keeps Palette.Open() from stealing the keyboard');
    s.setCombat(false);
    s.exec('Transit.Palette.Close(true)');
    s.advance(0.5);
    rows('sw');
    assert.equal(s.json('Transit.Palette.Edit().__focus'), true, 'out of combat the search field takes focus');
    s.setCombat(true);
    s.exec('__fire("PLAYER_REGEN_DISABLED")');
    s.advance(0.5);
    assert.notEqual(s.json('Transit.Palette.Edit().__focus'), true, 'entering combat releases the keyboard');
    assert.equal(s.json('Transit.Palette.IsShown()'), false, 'and closes the floating palette');
    s.assertNoLuaErrors();
  });

  test('T4-SE-03: Standalone Azeroth Map (TransitMapFrame 760x520) — continents, live calibrated vessels, side-by-side route preview with DB2 vessel curves & Alternative swap', () => {
    const s = createSession({ faction: 'Alliance', class: 'WARRIOR', pos: { map: 0, x: A.SW.x, y: A.SW.y }, bindLocation: 'Stormwind', knownTaxi: 'all', epochs: 'clear' });
    // a wide desktop (the side-by-side layout needs one) and the name the real client gives the isle's map
    s.exec('UIParent:SetSize(1920, 1080); __e2eMapNames[2521] = "Zephras Isle"');
    assert.equal(s.json('iZeroth == nil and not (Transit.Phone and Transit.Phone.ModeOn and Transit.Phone.ModeOn())'), true, 'standalone: no iZeroth phone is loaded');
    const t0 = s.now();
    // live-synced boats and an airship that is in flight over Zephras Isle (cycle ~150 s of 358.8 s)
    s.setEpochs({ SW_AU: { e: t0 - 30, acc: 0.3 }, MH_TH: { e: t0 - 40, acc: 0.3 }, ZI_DA: { e: t0 - 150, acc: 0.3 } });
    const markers = () => s.json(`(function()
      local out, root = {}, TransitMapFrame
      for _, f in ipairs(__mock.frames) do
        if f.vname and f.__shown ~= false then
          local cur, inside = f, false
          for _ = 1, 32 do if not cur then break end; if cur == root then inside = true; break end; cur = cur.__parent end
          local p = f.__points and f.__points[1]
          if inside and p then out[#out + 1] = { name = f.vname, docked = f.vdocked, cal = f.vcal, x = p.x, y = p.y } end
        end
      end
      return out
    end)()`);
    const liveNames = (map) => s.json(`(function() local o = {} for i, v in ipairs(Transit.Clock.LiveVessels(Transit.State.Now(), ${map})) do o[i] = tostring(v.vessel or v.label) end table.sort(o) return o end)()`);

    // ToggleMap opens the 760 x 520 window on the player's continent
    assert.equal(s.json('Transit.PhoneMap.IsShown()'), false);
    s.exec('Transit.UI.ToggleMap()');
    s.advance(0.6);
    assert.deepEqual([s.json('TransitMapFrame:GetWidth()'), s.json('TransitMapFrame:GetHeight()')], [760, 520]);
    let st = s.json('Transit.PhoneMap.State()');
    assert.equal(st.floating, true);
    assert.deepEqual([st.id, st.title, st.art, st.player], [1415, 'Eastern Kingdoms', true, true]);
    assert.ok(st.tiles > 0);
    assert.ok(markers().some(m => m.name === 'The Lady Mehley'), 'the Stormwind-Auberdine ferry is on the Eastern Kingdoms map: ' + JSON.stringify(markers()));

    // the continent chips: Eastern Kingdoms, Kalimdor, Zephras Isle
    const want = [[1, 1415, 'Eastern Kingdoms', 0], [2, 1414, 'Kalimdor', 1], [3, 2521, 'Zephras Isle', 2991]];
    for (const [chip, id, title, inst] of want) {
      s.exec(`__script(Transit.PhoneMap.Chip(${chip}), "OnClick")`);
      s.advance(0.6);
      st = s.json('Transit.PhoneMap.State()');
      assert.deepEqual([st.id, st.title, st.kind, st.art], [id, title, 'continent', true], `chip ${chip}`);
      // every vessel the clock puts on this continent is a marker (the window shows them all inside the view)
      const live = liveNames(inst), mk = markers().map(m => m.name).sort();
      assert.ok(mk.every(n => live.includes(n)), `${title}: markers ${mk} are all live vessels ${live}`);
      assert.equal(st.vessels, mk.length);
    }
    // Zephras Isle: the airship is calibrated, in flight, and its marker moves with the clock
    const sky = markers().filter(m => m.name === 'Skycutter');
    assert.equal(sky.length, 1, 'the Skycutter is flying over the isle');
    assert.equal(sky[0].cal, true, 'live synced');
    assert.equal(sky[0].docked, false);
    s.advance(6);
    const sky2 = markers().filter(m => m.name === 'Skycutter');
    assert.equal(sky2.length, 1);
    assert.ok(Math.hypot(sky2[0].x - sky[0].x, sky2[0].y - sky[0].y) > 1, 'the marker moved: ' + JSON.stringify([sky[0], sky2[0]]));
    s.exec('Transit.UI.ToggleMap()');
    s.advance(0.6);
    assert.equal(s.json('Transit.PhoneMap.IsShown()'), false, 'ToggleMap closes it again');

    // the route sheet first, then its Map button: preview next to the sheet, no overlap
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(A.AU)})`);
    s.waitForSheet();
    s.advance(1);                                       // the sheet's fade-in has finished
    assert.deepEqual(s.json('{ shown = Transit.PhoneMap.IsShown(), preview = Transit.PhoneMap.State().preview }'), { shown: false, preview: true }, 'the sheet hands its itinerary to the map even before the map is up');
    s.exec('__script(Transit.RouteSheet.Surface:View().mapBtn, "OnClick")');
    s.advance(0.6);
    st = s.json('Transit.PhoneMap.State()');
    assert.equal(st.preview, true, 'the sheet previews the selected itinerary on the map before Start');
    assert.equal(s.json('Transit.Nav.Trip()'), null, 'nothing is being followed');
    const box = (name) => s.json(`(function() local f = ${name}; local p = f.__points[#f.__points]; local half = f:GetWidth() / 2
      local cx = UIParent:GetWidth() / 2 + p.x
      return { w = f:GetWidth(), left = cx - half, right = cx + half, point = p.point, x = p.x } end)()`);
    const sheet = box('TransitRouteSheet'), map = box('TransitMapFrame');
    assert.equal(sheet.w, 440);
    assert.equal(map.w, 760);
    assert.ok(sheet.right < map.left, `sheet [${sheet.left}, ${sheet.right}] and map [${map.left}, ${map.right}] do not overlap`);
    assert.ok(sheet.left >= 0 && map.right <= 1920, 'both fit on the screen');

    // DB2 sea trajectory: the boat leg is drawn as a curve, not a straight line between the docks
    const strokes = (alt) => s.json(`(function()
      local p = Transit.PhoneMap.GetPreview()
      local out = Transit.RouteGeometry.Strokes(Transit.RouteGeometry.PreviewTrip(p), Transit.Catalog.MapCorners(1415), { maxLines = 600 })
      local vs, n = {}, 0
      for i = 1, out.n do if out[i].vessel then vs[#vs + 1] = #out[i].pts / 2 end; n = n + #out[i].pts / 2 end
      return { which = p.which, vessel = vs, points = n, lines = Transit.PhoneMap.State().lines, sel = Transit.RouteSheet.State().sel }
    end)()`);
    const a1 = strokes();
    assert.equal(a1.which, 1);
    assert.equal(a1.sel, 1);
    assert.ok(a1.vessel.length >= 1 && Math.max(...a1.vessel) >= 8, 'a curved DB2 ferry trajectory: ' + JSON.stringify(a1));
    assert.ok(a1.lines > 0);
    // swapping to Alternative 2 (the Portal / Menethil ferry route) BEFORE Start redraws the preview
    const chips = s.json('Transit.RouteSheet.State().chips');
    assert.equal(chips.length >= 2, true);
    s.exec('Transit.RouteSheet.Select(2)');
    s.waitForSheet();
    s.advance(0.6);
    const a2 = strokes();
    assert.equal(a2.which, 2);
    assert.equal(a2.sel, 2);
    assert.ok(a2.vessel.length >= 1 && Math.max(...a2.vessel) >= 8, 'Alternative 2 (portal, tram, Menethil ferry) draws its own curved ferry: ' + JSON.stringify(a2));
    assert.notDeepEqual(a2.vessel, a1.vessel, 'a different ferry trajectory than Alternative 1');
    assert.notEqual(a2.lines, a1.lines, 'the map redraws for Alternative 2');
    assert.equal(s.json('Transit.Nav.Trip()'), null, 'still previewing: nothing was started');
    s.exec('Transit.RouteSheet.Select(1)');
    s.waitForSheet();
    s.advance(0.6);
    assert.equal(strokes().lines, a1.lines, 'back on Alternative 1');

    // the Zephras airship: its DB2 curve is drawn on both continents it touches
    s.exec('Transit.RouteSheet.Clear(); Transit.RouteSheet.Close()');
    s.advance(0.6);
    s.exec(`${zephrasDest}; Transit.RouteSheet.PlanTo(__zi)`);
    s.waitForSheet();
    s.advance(0.6);
    const air = s.json(`(function()
      local p = Transit.PhoneMap.GetPreview()
      local trip, o = Transit.RouteGeometry.PreviewTrip(p), {}
      for _, id in ipairs({ 1415, 2521 }) do
        local out = Transit.RouteGeometry.Strokes(trip, Transit.Catalog.MapCorners(id), { maxLines = 600 })
        local best = 0
        for i = 1, out.n do if out[i].vessel then best = math.max(best, #out[i].pts / 2) end end
        o[tostring(id)] = best
      end
      return o
    end)()`);
    assert.ok(air['1415'] >= 8 && air['2521'] >= 8, 'airship curve on both continents: ' + JSON.stringify(air));

    // closing the sheet cleans the preview off both maps
    s.exec('Transit.RouteSheet.Close()');
    s.advance(1);
    assert.deepEqual(s.json('{ pm = Transit.PhoneMap.GetPreview() == nil, ml = Transit.MapLayer.GetPreview() == nil, lines = Transit.PhoneMap.State().lines, preview = Transit.PhoneMap.State().preview }'),
      { pm: true, ml: true, lines: 0, preview: false });
    s.assertNoLuaErrors();
  });

  test('T4-SE-04: Terrain-lookahead compass Pill (W=430) — CCW arrow across the 4 headings, curved lookahead, lift prompt, sound cues; live Departures dwell countdown & filters', () => {
    const s = createSession({ faction: 'Alliance', class: 'WARRIOR', pos: { map: 0, x: A.SW.x, y: A.SW.y }, bindLocation: 'Stormwind', knownTaxi: 'all', epochs: 'clear' });
    // a recording PlaySound, and a GetPlayerFacing the test steers
    s.exec('__sounds = {}; PlaySound = function(id) __sounds[#__sounds + 1] = id end; __facing = 0; GetPlayerFacing = function() return __facing end');
    const follow = () => {
      s.exec(`Transit.Nav.Plan(${luaVal(A.SW_INN)}, function(res, ctx) Transit.Nav.Follow(${luaVal(A.SW_INN)}, res, 1, ctx) end)`);
      s.drainJobs();
      s.advance(0.3);
    };
    // the followed path: a curved 5-point route from where the player stands, with a lift on the second bend. Main's re-plan clock is parked.
    const X = A.SW.x, Y = A.SW.y;
    const curved = `Transit.Spirit.Stop(); Transit.Nav.Trip().lastPlan = 1e9
      Transit.Spirit.Start({ { x = ${X}, y = ${Y} }, { x = ${X + 20}, y = ${Y} }, { x = ${X + 20}, y = ${Y + 30}, kind = "elevator", label = "The Great Lift" },
        { x = ${X + 60}, y = ${Y + 30} }, { x = ${X + 60}, y = ${Y + 80} } }, 0)`;
    follow();
    assert.equal(s.json('#Transit.Nav.Trip().res.best.legs'), 1, 'the inn is a single ground leg');
    s.exec(curved);
    s.advance(0.5);
    assert.equal(s.json('Transit.Pill.IsShown()'), true);
    assert.equal(s.json('TransitPill:GetWidth()'), 430, 'the pill is 430 wide');
    const wrap = (a) => { a = (a + Math.PI) % (2 * Math.PI); if (a < 0) a += 2 * Math.PI; return a - Math.PI; };
    const near = (a, b, msg) => assert.ok(Math.abs(wrap(a - b)) < 1e-6, `${msg}: ${a} vs ${b}`);
    // line1 sits right of the compass badge (84) while the arrow shows, back at 52 once it hides
    const line1x = () => s.json(`(function() local f, t = Transit.Pill.Frame(), Transit.Pill.State().line1
      for _, fs in ipairs(__mock.fontStrings) do if fs.__parent == f and fs.__text == t then return fs.__points[1].x end end end)()`);

    // the 28 yd lookahead point of the fresh path: 20 yd to the first bend, then 8 yd along the second leg
    const look0 = { x: X + 20, y: Y + 8 };
    for (const f of [0, Math.PI / 2, Math.PI, 3 * Math.PI / 2]) {
      s.exec(`__facing = ${f}`);
      s.advance(0.3);
      const a = s.json('Transit.Pill.Arrow()');
      assert.equal(a.shown, true);
      assert.equal(a.lookahead, true, 'aimed along the terrain path, not the straight line to the inn');
      assert.ok(Math.abs(a.targetX - look0.x) < 1e-6 && Math.abs(a.targetY - look0.y) < 1e-6, `target ${a.targetX}, ${a.targetY}`);
      near(a.angle, wrap(Math.atan2(look0.y - Y, look0.x - X) - f), `facing ${f}`);
    }
    assert.equal(line1x(), 84, 'text makes room for the compass badge');
    // tracks the lookahead along the curve: the player on the first bend sees the point 28 yd on (all of it on the second leg)
    s.exec(`__facing = 0; __mock.px, __mock.py = ${X + 20}, ${Y}; Transit.Nav.Trip().lastPlan = 1e9`);
    s.advance(0.4);
    let a = s.json('Transit.Pill.Arrow()');
    assert.equal(a.lookahead, true);
    assert.ok(Math.abs(a.targetX - (X + 20)) < 1e-6 && Math.abs(a.targetY - (Y + 28)) < 1e-6, `bend 1: ${a.targetX}, ${a.targetY}`);
    near(a.angle, wrap(Math.atan2(28, 0)), 'straight west of the player');
    // the lift prompt: within 40 yd of the lift the second line leads with it
    assert.match(s.json('Transit.Spirit.hint'), /^Take The Great Lift$/);
    assert.match(s.json('Transit.Pill.State().line2'), /^Take The Great Lift · [\d,]+ yd$/, 'Spirit.hint -> "Take ..."');
    // further along the lookahead turns the next bend
    s.exec(`__mock.px, __mock.py = ${X + 20}, ${Y + 30}; Transit.Nav.Trip().lastPlan = 1e9`);
    s.advance(0.4);
    a = s.json('Transit.Pill.Arrow()');
    assert.ok(Math.abs(a.targetX - (X + 48)) < 1e-6 && Math.abs(a.targetY - (Y + 30)) < 1e-6, `bend 2: ${a.targetX}, ${a.targetY}`);
    // < 3 yd from the path's end: the arrow hides and the text shifts back
    s.exec(`__mock.px, __mock.py = ${X + 60}, ${Y + 79}; Transit.Nav.Trip().lastPlan = 1e9`);
    s.advance(0.4);
    a = s.json('Transit.Pill.Arrow()');
    assert.equal(a.shown, false, 'within 3 yd of the end the arrow hides');
    assert.equal(line1x(), 52, 'layoutText(false): the text moves back left');
    // on a taxi: no arrow either
    s.exec(`__mock.px, __mock.py = ${X + 20}, ${Y + 30}; Transit.Nav.Trip().lastPlan = 1e9`);
    s.advance(0.4);
    assert.equal(s.json('Transit.Pill.Arrow().shown'), true);
    assert.equal(line1x(), 84);
    s.setTaxi(true);
    s.advance(0.4);
    assert.equal(s.json('Transit.Pill.Arrow().shown'), false, 'riding a taxi hides the arrow');
    assert.equal(line1x(), 52);
    s.setTaxi(false);

    // sound cue: exactly one on arrival ...
    assert.deepEqual(s.json('__sounds'), []);
    s.arriveAtStop(A.SW_INN, { dist: 2 });
    s.advance(0.5);
    assert.equal(s.json('Transit.Nav.Trip()'), null);
    assert.equal(s.json('Transit.Pill.State().line1'), 'You have arrived');
    s.advance(4.5);
    assert.equal(s.json('#__sounds'), 1, 'one arrival cue');
    assert.equal(s.json('Transit.Pill.IsShown()'), false);
    // ... none once "Sound cues" is switched off, and no failure recorded either way
    s.exec('Transit.Nav.SetSetting("sounds", false)');
    assert.equal(s.json('TransitDB.ui.sounds'), false);
    s.setPos(0, X, Y);
    follow();
    s.arriveAtStop(A.SW_INN, { dist: 2 });
    s.advance(5);
    assert.equal(s.json('Transit.Nav.Trip()'), null, 'arrived again');
    assert.equal(s.json('#__sounds'), 1, 'sounds = false: the second arrival is silent');
    assert.equal(s.json('next(Transit.failures) == nil'), true, 'WS.failures stays empty');
    s.assertNoLuaErrors();

    // --- the Departures board: live dwell countdown, then it leaves; the vessel filters ---
    const t1 = s.now();
    s.setEpochs({ TRAM_N: { e: t1 - 5, acc: 0.3 }, ZI_DA: { e: t1 - 20, acc: 0.3 }, MH_TH: { e: t1 - 100, acc: 0.3 } });
    s.exec('Transit.Departures.Open()');
    s.advance(1.2);
    assert.deepEqual([s.json('TransitDeparturesFrame:GetWidth()'), s.json('TransitDeparturesFrame:GetHeight()')], [460, 520]);
    const board = () => s.json(`(function() local o = {} for i = 1, 30 do local r = Transit.Departures.Row(i)
      if r and r:IsShown() then o[#o + 1] = { kind = r.data.kind, route = r.data.route, title = r.title:GetText(), time = r.time:GetText(), sub = r.sub:GetText() } end end return o end)()`);
    const chip = (f) => { s.exec(`__script(Transit.Departures.Chip(${luaVal(f)}), "OnClick")`); s.advance(0.2); };
    const dwellLeft = (b) => { const m = /leaves in (\d+):(\d\d)/.exec(b.sub); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
    const zep = () => board().find(r => r.route === 'ZI_DA' && r.time === 'boarding');
    const first = zep();
    assert.ok(first, 'the Skycutter is boarding at Dalaran');
    assert.equal(first.kind, 'zeppelin');
    let prev = dwellLeft(first);
    assert.ok(prev >= 37 && prev <= 40, `dwell left ${prev}`);
    for (let i = 0; i < 6; i++) {
      s.advance(1);
      const left = dwellLeft(zep());
      assert.equal(left, prev - 1, 'the dwell counts down one second at a time');
      prev = left;
    }
    // once the dwell has run out it is no longer "boarding"; the next run is a full countdown away
    s.advance(prev - 1);
    assert.equal(dwellLeft(zep()), 1, 'one second of dwell left: still boarding');
    s.advance(1.6);                                     // departsIn elapsed: it flips at once, without waiting for the 10 s refetch
    assert.equal(zep(), undefined, 'the airship left the dock');
    const next = board().find(r => r.route === 'ZI_DA' && r.title.startsWith('Dalaran'));
    assert.match(next.time, /^\d+:\d\d$/);
    assert.ok(Number(next.time.split(':')[0]) >= 4, 'the next departure from Dalaran is minutes away: ' + next.time);
    // the vessel filters
    chip('all');
    const kinds = new Set(board().map(r => r.kind));
    assert.deepEqual([...kinds].sort(), ['boat', 'tram', 'zeppelin']);
    for (const [f, k] of [['boat', 'boat'], ['zeppelin', 'zeppelin'], ['tram', 'tram']]) {
      chip(f);
      const rows = board();
      assert.ok(rows.length > 0, `${f} filter lists rows`);
      assert.ok(rows.every(r => r.kind === k), `${f} filter only lists ${k}s: ` + JSON.stringify(rows.map(r => r.kind)));
    }
    s.assertNoLuaErrors();
  });
});
