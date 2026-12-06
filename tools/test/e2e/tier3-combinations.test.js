'use strict';
// tools/test/e2e/tier3-combinations.test.js - Tier 3 Pairwise Cross-Feature Combinations (14 tests)

const { describe, test } = require('node:test');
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

describe('Tier 3 — Cross-Feature Combinations', () => {
  test('T3-01: F1 x F8 x F10 — Single-stop upgrades via + Add stop -> Palette.OpenPick -> AddStop', () => {
    const s = createSession({
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      knownTaxi: 'all',
      epochs: 'clear',
      worldMap: { shown: true, mapID: 1414 },
    });
    s.assertExists('Transit.RouteSheet.AddStopButton', 'M3 RouteSheet.AddStopButton required');
    s.assertExists('Transit.RouteSheet.RemoveStopButton', 'M3 RouteSheet.RemoveStopButton required');
    s.assertExists('Transit.Palette.OpenPick', 'M3 Palette.OpenPick required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.XR)})`);
    s.waitForSheet();
    s.exec('__script(Transit.RouteSheet.AddStopButton(), "OnClick")');
    s.advance(0.2);
    const palPick = s.json('Transit.Palette.State()');
    assert.equal(palPick.pickMode, true);
    assert.equal(palPick.placeholder, 'Add stop…');
    s.exec('local eb = Transit.Palette.Edit(); eb:SetText("gadg"); __script(eb, "OnTextChanged", true); __script(eb, "OnEnterPressed")');
    const st = s.waitForSheet();
    assert.ok(st.err == null, `unexpected RouteSheet error: ${st.err}`);
    assert.equal(st.multi, true);
    assert.equal(st.stopCount, 2);
    assert.equal(st.mode, 'ordered');
    assert.ok(typeof st.seconds === 'number' && st.seconds > 0);
    assert.ok(Array.isArray(st.legs) && st.legs.length >= 2);
    assert.deepEqual(st.stopKeys, ['fp25', 'fp40']);
    assert.equal(s.json('Transit.Palette.IsShown()'), false);

    // Downgrade 2 -> 1 stop via RemoveStopButton(2) restores single-stop state & MapLayer pin (F1 x F11)
    s.exec('__script(Transit.RouteSheet.FollowButton(), "OnClick")');
    s.drainJobs();
    s.advance(0.25);
    const pins2 = s.inspectPins('maplayer').fontStrings.filter(f => /^[12]$/.test((f.text || '').trim()));
    assert.equal(pins2.length, 2, 'MapLayer renders numbered pins 1..2 before downgrade');
    s.exec('Transit.RouteSheet.ShowTrip()');
    s.advance(0.1);
    s.exec('__script(Transit.RouteSheet.RemoveStopButton(2), "OnClick")');
    const st1 = s.waitForSheet();
    s.drainJobs();
    s.advance(0.25);
    assert.equal(st1.multi, false);
    assert.equal(st1.stopCount, 1);
    assert.equal(s.json('Transit.Nav.Trip().stops'), null);
    const ml1 = s.json('Transit.MapLayer.State()');
    const pins1 = s.inspectPins('maplayer').fontStrings.filter(f => /^[12]$/.test((f.text || '').trim()));
    assert.equal(ml1.pins, 0, 'single-stop downgrade removes numbered pins');
    assert.equal(pins1.length, 0);
    assert.ok(ml1.lines > 0 && ml1.dots > 0, 'single-stop MapLayer lines & destination dot restored');
    s.assertNoLuaErrors();
  });

  test('T3-02: F2 x F4 x F9 — Mode 1 Suggest order uses MultiRoute matrix+DP & updates exact Chain', () => {
    const s = createSession({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.assertExists('Transit.RouteSheet.SuggestButton', 'M3 SuggestButton required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(S.A4.stops[0])})`);
    s.waitForSheet();
    for (let i = 1; i < S.A4.stops.length; i++) {
      s.exec(`Transit.RouteSheet.AddStop(${luaVal(S.A4.stops[i])})`);
      s.waitForSheet();
    }
    s.exec('__script(Transit.RouteSheet.SuggestButton(), "OnClick")');
    const preview = s.waitForSheet();
    assert.equal(preview.mode, 'ordered');
    approx(preview.seconds, S.A4.orderedSeconds, 5.0, 'ordered preview seconds');
    assert.equal(preview.suggest.applied, false);
    approx(preview.suggest.savedSeconds, S.A4.savedSeconds, 5.0);
    s.exec('__script(Transit.RouteSheet.ApplySuggestButton(), "OnClick")');
    const applied = s.waitForSheet();
    assert.equal(applied.suggest.applied, true);
    assert.deepEqual(applied.stopKeys, S.A4.optimalOrderKeys);
    approx(applied.seconds, S.A4.optimalSeconds, 5.0);
    assert.ok(applied.legs && applied.legs.length >= 4, 'stitched timeline populated with chained legs');
    s.assertNoLuaErrors();
  });

  test('T3-03: F4 x F9 x F2 — Mode 2 (fastest) + fixedEnd=true + Hearthstone CD flip', () => {
    const s = createSession({
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      bindLocation: 'Undercity',
      hearthCooldown: { remaining: 0 },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.assertExists('Transit.RouteSheet.ModeButton', 'M3 ModeButton required');
    s.assertExists('Transit.RouteSheet.PinButton', 'M3 PinButton required');
    // Stops: [UC, GZ, BB], fixedEnd=true pins BB last
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.UC)})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.GZ)})`);
    s.waitForSheet();
    s.exec('__script(Transit.RouteSheet.ModeButton(), "OnClick")');
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.BB)})`);
    s.waitForSheet();
    s.exec('__script(Transit.RouteSheet.PinButton(), "OnClick")');
    const readySt = s.waitForSheet();
    assert.ok(readySt.err == null, `unexpected readySt error: ${readySt.err}`);
    assert.equal(readySt.mode, 'fastest');
    assert.equal(readySt.fixedEnd, true);
    assert.equal(readySt.legs.some(l => l.mode === 'hearth'), true, 'ready Mode 2 plan uses hearth');
    const keys1 = readySt.stopKeys || readySt.stops.map(x => x.key);
    assert.equal(keys1[keys1.length - 1], 'fp18', 'Booty Bay pinned last');

    s.exec('Transit.Nav.Settings().useHearth = false; Transit.Nav.SettingsChanged(); Transit.RouteSheet.Replan()');
    const cdSt = s.waitForSheet();
    assert.ok(cdSt.err == null, `unexpected cdSt error: ${cdSt.err}`);
    assert.equal(cdSt.legs.every(l => l.mode !== 'hearth'), true, 'disabled hearth removes hearth legs');
    const keys2 = cdSt.stopKeys || cdSt.stops.map(x => x.key);
    assert.equal(keys2[keys2.length - 1], 'fp18', 'Booty Bay stays pinned after Hearth toggle');
    assert.ok(cdSt.seconds > readySt.seconds, 'disabling hearth increases chained total time');
    s.assertNoLuaErrors();
  });

  test('T3-04: F5 x F6 x F7 — Active-leg replan() vs paused auto-refresh nextDep - 5', () => {
    const s = createSession({ faction: 'Alliance', pos: { map: 0, x: A.IF.x, y: A.IF.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    const t0 = s.now();
    s.setEpochs({ MH_TH: { e: t0 - 104.307, acc: 5.5 } });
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
    s.setEpochs({ MH_TH: { e: tPause - 104.307, acc: 5.5 } });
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

  test('T3-05: F6 x F7 x F4 — Mode 2 pause refresh (moved > 60 yd) re-optimizes remaining stops', () => {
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

  test('T3-06: F8 x F10 x F9 — Hosted Phone (W=280) + RouteSheet Mode 2 + OpenPick + OnBack', () => {
    const s = createSession({ mode: 'hosted', faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.RouteSheet.AddStopButton', 'M3 RouteSheet.AddStopButton required');
    s.assertExists('Transit.RouteSheet.ModeButton', 'M3 ModeButton required');
    s.exec('__script(iZeroth.AppButton("transit"), "OnClick")');
    s.advance(0.3);
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(H.UC)})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(H.GZ)})`);
    s.waitForSheet();
    s.exec('__script(Transit.RouteSheet.ModeButton(), "OnClick")');
    s.waitForSheet();
    s.exec('__script(Transit.RouteSheet.AddStopButton(), "OnClick")');
    s.advance(0.2);
    s.exec('local eb = Transit.Palette.Edit(); eb:SetText("booty"); __script(eb, "OnTextChanged", true); __script(eb, "OnEnterPressed")');
    const st3 = s.waitForSheet();
    assert.equal(s.json('Transit.RouteSheet.Hosted()'), true);
    assert.ok(st3.err == null, `unexpected st3 error: ${st3.err}`);
    assert.equal(st3.stopCount, 3);
    assert.equal(st3.mode, 'fastest');
    assert.ok(typeof st3.seconds === 'number' && st3.seconds > 0);
    assert.ok(Array.isArray(st3.stopKeys) && st3.stopKeys.includes('fp18'), 'stopKeys includes Booty Bay fp18');

    // Click + Add stop again then OnBack via Escape
    s.exec('__script(Transit.RouteSheet.AddStopButton(), "OnClick")');
    s.advance(0.2);
    assert.equal(s.json('Transit.Palette.State().pickMode'), true);
    s.exec('iZeroth.Escape()');
    s.advance(0.3);
    const back = s.json('{ app = iZeroth.App(), sheet = Transit.RouteSheet.State(), pal = Transit.Palette.IsShown() }');
    assert.equal(back.app, 'transit');
    assert.equal(back.pal, false);
    assert.equal(back.sheet.shown, true);
    assert.equal(back.sheet.stopCount, 3);
    s.assertNoLuaErrors();
  });

  test('T3-07: F5 x F11 x F6 — Multi-stop progression synced with Pill, MapLayer & PhoneMap', () => {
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
    s.assertExists('Transit.Pill.NextButton', 'M2 Pill.NextButton required');
    s.exec(`
      __t307 = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ, H.RA])}, { mode = "ordered" }, function(p) __t307 = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__t307)');
    s.drainJobs();
    s.exec('__script(iZeroth.AppButton("map"), "OnClick"); Transit.PhoneMap.Load("continent")');
    s.advance(0.3);
    const pill1 = s.json('Transit.Pill.State()');
    assert.equal(pill1.stopIdx, 1);
    assert.equal(pill1.stopCount, 3);
    assert.match(pill1.line1 || '', /^1\/3/);

    s.arriveAtStop(H.XR);
    assert.equal(s.json('Transit.Pill.State().pausedAtStop'), true);
    s.exec('__script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")');
    s.drainJobs();
    s.advance(0.3);
    const pill2 = s.json('Transit.Pill.State()');
    assert.equal(pill2.stopIdx, 2);
    assert.equal(pill2.stopCount, 3);
    assert.match(pill2.line1 || '', /^2\/3/);

    const mlPins = s.inspectPins('maplayer').fontStrings;
    const pmPins = s.inspectPins('phonemap').fontStrings;
    const findPin = (list, label) => list.find(f => (f.text || '').trim() === label);
    const mlPin1 = findPin(mlPins, '1');
    const mlPin2 = findPin(mlPins, '2');
    const mlPin3 = findPin(mlPins, '3');
    const pmPin1 = findPin(pmPins, '1');
    const pmPin2 = findPin(pmPins, '2');
    const pmPin3 = findPin(pmPins, '3');
    assert.ok(mlPin1 && mlPin1.effectiveAlpha <= 0.45, 'MapLayer dimmed pin 1');
    assert.ok(mlPin2 && mlPin2.effectiveAlpha >= 0.9, 'MapLayer highlighted active pin 2');
    assert.ok(mlPin3 && mlPin3.effectiveAlpha >= 0.65 && mlPin3.effectiveAlpha <= 0.85, 'MapLayer upcoming pin 3');
    assert.ok(pmPin1 && pmPin1.effectiveAlpha <= 0.45, 'PhoneMap dimmed pin 1');
    assert.ok(pmPin2 && pmPin2.effectiveAlpha >= 0.9, 'PhoneMap highlighted active pin 2');
    assert.ok(pmPin3 && pmPin3.effectiveAlpha >= 0.65 && pmPin3.effectiveAlpha <= 0.85, 'PhoneMap upcoming pin 3');

    const mlLines = s.inspectMapLines();
    const pmLines = s.inspectPhoneMapLines();
    assert.ok(mlLines.some(l => l.visible && l.effectiveAlpha <= 0.35), 'MapLayer completed leg dimmed');
    assert.ok(mlLines.some(l => l.visible && l.effectiveAlpha >= 0.85), 'MapLayer active leg highlighted');
    assert.ok(mlLines.some(l => l.visible && l.effectiveAlpha >= 0.50 && l.effectiveAlpha <= 0.65), 'MapLayer upcoming leg medium alpha');
    assert.ok(pmLines.some(l => l.visible && l.effectiveAlpha <= 0.35), 'PhoneMap completed leg dimmed');
    assert.ok(pmLines.some(l => l.visible && l.effectiveAlpha >= 0.85), 'PhoneMap active leg highlighted');
    assert.ok(pmLines.some(l => l.visible && l.effectiveAlpha >= 0.50 && l.effectiveAlpha <= 0.65), 'PhoneMap upcoming leg medium alpha');

    s.arriveAtStop(H.GZ);
    const pillPause2 = s.json('Transit.Pill.State()');
    assert.equal(pillPause2.pausedAtStop, true);
    assert.equal(pillPause2.stopCount, 3);
    s.exec('__script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")');
    s.drainJobs();
    s.advance(0.2);
    const pill3 = s.json('Transit.Pill.State()');
    assert.equal(pill3.stopIdx, 3);
    assert.equal(pill3.pausedAtStop, false);
    s.arriveAtStop(H.RA);
    assert.equal(s.json('Transit.Nav.Trip()'), null);
    assert.equal(s.json('Transit.Pill.State().line1'), 'You have arrived');
    s.assertNoLuaErrors();
  });

  test('T3-08: F8 x F11 x F5 — Shift+Alt+Click on World Map appends stop to active multi-stop trip', () => {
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
    s.exec('__script(Transit.RouteSheet.FollowButton(), "OnClick")');
    s.drainJobs();

    s.mapClick({ worldX: H.RA.x, worldY: H.RA.y, shift: true, alt: true });
    const st = s.waitForSheet();
    s.drainJobs();
    s.advance(0.25);
    const trip = s.json('Transit.Nav.Trip()');
    const mlState = s.json('Transit.MapLayer.State()');
    const pins = s.inspectPins('maplayer').fontStrings.filter(f => /^[123]$/.test((f.text || '').trim()));
    assert.equal(st.shown, true);
    assert.equal(st.stopCount, 3);
    assert.equal(trip.stops.length, 3);
    assert.equal(trip.stops[2].name, 'Map point');
    assert.equal(trip.multi.legs.length, 3);
    assert.equal(pins.length, 3, 'MapLayer auto-redrew 3 numbered pins without manual Redraw()');
    assert.ok(mlState.lines > 0, 'MapLayer auto-redrew multi-stop lines');
    s.assertNoLuaErrors();
  });

  test('T3-09: F3 x F5 x F7 — Jobs coroutine non-interference between pause refresh and map polylines', () => {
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

  test('T3-10: F1 x F5 x Corpse — Death & resurrection mid-multi-stop resumes at stopIdx', () => {
    const s = createSession({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' });
    s.assertExists('Transit.MultiRoute.PlanAsync', 'M1 MultiRoute.PlanAsync required');
    s.assertExists('Transit.Nav.FollowMulti', 'M2 Nav.FollowMulti required');
    s.assertExists('Transit.Nav.NextStop', 'M2 Nav.NextStop required');
    s.exec(`
      __t310 = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.RA, H.GZ])}, { mode = "ordered" }, function(p) __t310 = p end)
    `);
    s.drainJobs();
    s.exec('Transit.Nav.FollowMulti(__t310)');
    s.arriveAtStop(H.XR);
    s.exec('Transit.Nav.NextStop()');
    s.drainJobs();
    assert.equal(s.json('Transit.Nav.Trip().stopIdx'), 2);

    // Player dies as ghost in Barrens with corpse nearby
    s.setPos(1, -500, -2900);
    s.setGhost(true, { map: 1, x: -700, y: -3200 });
    s.exec('__fire("PLAYER_ALIVE")');
    s.advance(1.6);
    s.drainJobs();
    const corpseTrip = s.json(`(function()
      local t = Transit.Nav.Trip()
      if not t then return nil end
      local allWalk = true
      for _, l in ipairs(t.res and t.res.best and t.res.best.legs or {}) do
        if l.mode ~= "walk" then allWalk = false end
      end
      return { corpse = t.dest and t.dest.corpse, hasStops = t.stops ~= nil, allWalk = allWalk }
    end)()`);
    assert.equal(corpseTrip.corpse, true, 'Corpse walk-only trip active while ghost');
    assert.equal(corpseTrip.hasStops, false, 'Corpse trip is single-stop (stops == nil)');
    assert.equal(corpseTrip.allWalk, true, 'Corpse trip uses walk-only legs (F1)');

    // Resurrect -> multi-stop resumes at stopIdx=2 with remaining stops
    s.setGhost(false);
    s.exec('__fire("PLAYER_UNGHOST")');
    s.advance(2.0);
    s.drainJobs();
    const resumed = s.json('Transit.Nav.Trip() and { idx = Transit.Nav.Trip().stopIdx, n = Transit.Nav.Trip().stops and #Transit.Nav.Trip().stops, dest = Transit.Nav.Trip().dest.key, paused = Transit.Nav.Trip().pausedAtStop, complete = Transit.Nav.Trip().multi and Transit.Nav.Trip().multi.complete }');
    assert.ok(resumed && resumed.n === 3 && resumed.idx === 2, `resumed at stopIdx=2/3, got ${JSON.stringify(resumed)}`);
    assert.equal(resumed.dest, H.RA.key);
    assert.equal(resumed.paused, false);
    assert.equal(resumed.complete, true);
    s.assertNoLuaErrors();
  });

  test('T3-11: F2 x F8 x F10 — RouteSheet Hearth popover toggle changes Mode 1 vs Mode 2 plan', () => {
    const s = createSession({
      faction: 'Horde',
      pos: { map: 1, x: H.OG.x, y: H.OG.y },
      bindLocation: 'Undercity',
      hearthCooldown: { remaining: 0 },
      knownTaxi: 'all',
      epochs: 'clear',
    });
    s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
    s.assertExists('Transit.RouteSheet.AddStopButton', 'M3 RouteSheet.AddStopButton required');
    s.assertExists('Transit.RouteSheet.ModeButton', 'M3 ModeButton required');
    s.assertExists('Transit.Palette.OpenPick', 'M3 Palette.OpenPick required');
    s.exec(`Transit.RouteSheet.PlanTo(${luaVal(S.HEARTH_FLIP.stops[0])})`);
    s.waitForSheet();
    s.exec(`Transit.RouteSheet.AddStop(${luaVal(S.HEARTH_FLIP.stops[1])})`);
    s.waitForSheet();
    // Pick 3rd stop (Gadgetzan fp40) via F10 Palette.OpenPick
    s.exec('__script(Transit.RouteSheet.AddStopButton(), "OnClick")');
    s.advance(0.2);
    assert.equal(s.json('Transit.Palette.State().pickMode'), true);
    s.exec('local eb = Transit.Palette.Edit(); eb:SetText("gadg"); __script(eb, "OnTextChanged", true); __script(eb, "OnEnterPressed")');
    const m1Ready = s.waitForSheet();
    assert.equal(m1Ready.mode, 'ordered');
    assert.deepEqual(m1Ready.stopKeys, ['fp11', 'fp18', 'fp40']);

    const toggleHearth = `
      __script(Transit.RouteSheet.StopButton(), "OnClick")
      for _, f in ipairs(__mock.frames) do
        if f.__kind == "Button" and f.text and f.text:GetText() == "Use hearthstone" then
          __script(f, "OnClick")
          break
        end
      end
    `;
    // Mode 1 ("ordered") preserves user stop order while disabling hearth increases time
    s.exec(toggleHearth);
    const m1Cd = s.waitForSheet();
    assert.equal(s.json('Transit.Nav.Settings().useHearth'), false);
    assert.equal(m1Cd.mode, 'ordered');
    assert.deepEqual(m1Cd.stopKeys, m1Ready.stopKeys, 'Mode 1 preserves exact stop order');
    assert.ok(m1Cd.seconds > m1Ready.seconds, 'Mode 1 disabling hearth increases total time');

    // Re-enable hearth, switch to Mode 2 ("fastest"), then toggle hearth off again
    s.exec(toggleHearth);
    s.waitForSheet();
    assert.equal(s.json('Transit.Nav.Settings().useHearth'), true);
    s.exec('__script(Transit.RouteSheet.ModeButton(), "OnClick")');
    const readySt = s.waitForSheet();
    assert.equal(readySt.mode, 'fastest');
    assert.deepEqual(readySt.stopKeys, S.HEARTH_FLIP.readyOrderKeys);
    approx(readySt.seconds, S.HEARTH_FLIP.readySeconds, 5.0);

    s.exec(toggleHearth);
    const cdSt = s.waitForSheet();
    assert.equal(s.json('Transit.Nav.Settings().useHearth'), false);
    assert.equal(cdSt.mode, 'fastest');
    assert.deepEqual(cdSt.stopKeys, S.HEARTH_FLIP.cdOrderKeys, 'Mode 2 flips order when hearth disabled');
    approx(cdSt.seconds, S.HEARTH_FLIP.cdSeconds, 5.0);
    assert.ok(cdSt.seconds > readySt.seconds);
    s.assertNoLuaErrors();
  });

  test('T3-12: F6 x F10 x F8 — Phone Widget() + Hosted RouteSheet + Banner notifications across pause & Next ->', () => {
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

  test('T3-13: F2 x F3 x F4 — Dual-CD (Hearthstone 6948 + Astral Recall 556) in SolveAndChain', () => {
    const s = createSession({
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
    s.assertExists('Transit.MultiRoute.SolveAndChain', 'M1 MultiRoute.SolveAndChain required');
    const out = s.json(`(function()
      local ctx = Transit.State.BuildCtx(${luaVal(H.UC)})
      local plan = Transit.MultiRoute.SolveAndChain(TransitGraph, ctx, ${luaVal([H.UC, H.BB, H.GZ, H.UC])}, { mode = "fastest", fixedEnd = true })
      local hearthCount, astralCount = 0, 0
      for _, leg in ipairs(plan.legs) do
        for _, l in ipairs(leg.it.legs) do
          if l.mode == "hearth" then hearthCount = hearthCount + 1
          elseif l.mode == "teleport" then astralCount = astralCount + 1 end
        end
      end
      return {
        complete = plan.complete,
        matrixSearches = plan.matrixSearches,
        hearthLeg = plan.hearthLeg,
        astralLeg = plan.astralLeg,
        hearthCount = hearthCount,
        astralCount = astralCount,
      }
    end)()`);
    assert.equal(out.complete, true);
    assert.ok(out.matrixSearches > 0 && out.matrixSearches <= 42, `BuildMatrix ran (${out.matrixSearches} searches)`);
    assert.ok(out.hearthLeg != null && out.astralLeg != null, 'SolveOrder selected both hearthLeg and astralLeg');
    assert.equal(out.hearthCount, 1, 'uses Hearthstone 6948 once');
    assert.equal(out.astralCount, 1, 'uses Astral Recall 556 once');
    s.assertNoLuaErrors();
  });

  test('T3-14: F8 x F6 x F5 — Reordering remaining unvisited stops during active paused trip', () => {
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
    // Open RouteSheet via Pill chevron
    s.exec(`
      for _, f in ipairs(__mock.frames) do
        if f.__parent == TransitPill and f.__kind == "Button" and f.__width == 28 then
          __script(f, "OnClick")
          break
        end
      end
    `);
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
