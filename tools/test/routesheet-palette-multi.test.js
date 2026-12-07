'use strict';
// tools/test/routesheet-palette-multi.test.js - Unit & integration tests for Milestone M3:
//   1. Single-stop backward compatibility + PlanTo reset + AddStopButton at N=1
//   2. AddStop upgrade (1->2), 6-stop cap, co-located stop, RemoveStop (2->1 revert), unreachable err/recovery
//   3. Mode 1 ("ordered") reorder boundaries & Suggest -> Apply -> Revert -> Apply + fixesUnreachable
//   4. Mode 2 ("fastest") toggle, fastest->ordered order preservation, fixedEnd Pin, Hearthstone Replan, Suggest hidden
//   5. Floating (W=360) 0.85 height cap & mousewheel scroll vs Hosted (W=280) ContentHeight
//   6. Active trip Follow, ShowTrip, Nav.On sync, live edits via UpdateMultiStops
//   7. Palette.OpenPick (search/Home/Nearby/Esc/esc-btn/combat/Open reset) & PhoneApps (CanBack/OnBack/Widget/Notify)

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSession, assertClean, luaVal, NO_IZEROTH } = require('./session');

// Optional host phone addon: IZEROTH_DIR, else the sibling checkout ../iZeroth. Floating (standalone) parts always
// run; the hosted parts are subtests that skip with a clear message when the host addon is absent.

const H = {
  OG: { key: 'fp23', name: 'Orgrimmar', zone: 'Durotar', kind: 'Flight master', icon: 'feather', map: 1, x: 1677.6, y: -4315.7 },
  XR: { key: 'fp25', name: 'Crossroads', zone: 'The Barrens', kind: 'Flight master', icon: 'feather', map: 1, x: -441.8, y: -2596.1 },
  RA: { key: 'fp80', name: 'Ratchet', zone: 'The Barrens', kind: 'Flight master', icon: 'feather', map: 1, x: -894.6, y: -3773 },
  GZ: { key: 'fp40', name: 'Gadgetzan', zone: 'Tanaris', kind: 'Flight master', icon: 'feather', map: 1, x: -7048.9, y: -3780.4 },
  BB: { key: 'fp18', name: 'Booty Bay', zone: 'Stranglethorn', kind: 'Flight master', icon: 'feather', map: 0, x: -14444.3, y: 509.6 },
  GG: { key: 'fp20', name: "Grom'gol", zone: 'Stranglethorn', kind: 'Flight master', icon: 'feather', map: 0, x: -12412.6, y: 215.9 },
  UC: { key: 'fp11', name: 'Undercity', zone: 'Tirisfal', kind: 'Flight master', icon: 'feather', map: 0, x: 1568.6, y: 268 },
  TB: { key: 'fp22', name: 'Thunder Bluff', zone: 'Mulgore', kind: 'Flight master', icon: 'feather', map: 1, x: -1197.4, y: 29.1 },
};

const A = {
  SW: { key: 'fp2', name: 'Stormwind', zone: 'Elwynn Forest', kind: 'Flight master', icon: 'feather', map: 0, x: -8835.7, y: 490.2 },
  IF: { key: 'fp6', name: 'Ironforge', zone: 'Dun Morogh', kind: 'Flight master', icon: 'feather', map: 0, x: -4821.8, y: -1155.4 },
  MH: { key: 'fp7', name: 'Menethil Harbor', zone: 'Wetlands', kind: 'Flight master', icon: 'feather', map: 0, x: -3793.2, y: -782.0 },
  TH: { key: 'fp32', name: 'Theramore', zone: 'Dustwallow Marsh', kind: 'Flight master', icon: 'feather', map: 1, x: -3825.4, y: -4516.6 },
  GZ: H.GZ,
  NW: { key: 'nowhere:9999', name: 'Nowhere', zone: 'Void', kind: 'Point', icon: 'pin', map: 9999, x: 0, y: 0 },
};

// Floating (standalone) or hosted (phone mode) session with every flight master known.
function createVM(opts = {}) {
  return createSession({
    mode: opts.hosted ? 'phone' : 'standalone',
    faction: opts.faction || 'Horde',
    pos: { map: opts.map !== undefined ? opts.map : 1, x: opts.x !== undefined ? opts.x : H.OG.x, y: opts.y !== undefined ? opts.y : H.OG.y },
    bindLocation: opts.bindLocation || 'Orgrimmar',
    knownTaxi: 'graph',
    sliceMs: 250,
    pre: `
      __mock.knowGadgetzan = true
      __mock.hearthStart = ${opts.hearthReady ? 0 : 50}
      __mock.hearthDur = ${opts.hearthReady ? 0 : 3600}
    `,
  });
}

test('1. Single-stop backward compatibility, AddStopButton at N=1, and PlanTo reset', () => {
  const h = createVM();
  h.exec(`
    Transit.RouteSheet.PlanTo(${luaVal(H.XR)})
    __s1 = __waitSheet()
    __addVis = Transit.RouteSheet.AddStopButton():IsShown()
    Transit.RouteSheet.AddStop(${luaVal(H.GZ)})
    __s2 = __waitSheet()
    Transit.RouteSheet.PlanTo(${luaVal(H.XR)})
    __s3 = __waitSheet()
  `);
  const out = h.json('{ s1 = __s1, addVis = __addVis, s2 = __s2, s3 = __s3 }');
  assert.equal(out.s1.multi, false);
  assert.equal(out.s1.mode, undefined);
  assert.equal(out.s1.stopCount, 1);
  assert.equal(out.s1.stops.length, out.s1.legs.length + 1);
  assert.equal(out.addVis, true);
  assert.equal(out.s2.multi, true);
  assert.equal(out.s2.stopCount, 2);
  assert.equal(out.s3.multi, false);
  assert.equal(out.s3.stopCount, 1);
  assert.equal(out.s3.subtitle, 'to Crossroads');
  assertClean(h);
});

test('2. AddStop cap (N=6), co-located stop, RemoveStop (2->1 revert), and unreachable recovery', () => {
  const h = createVM();
  h.exec(`
    Transit.RouteSheet.AddStop(${luaVal(H.XR)}) -- N=0 -> PlanTo
    __n1 = __waitSheet()
    Transit.RouteSheet.AddStop(${luaVal(H.XR)}) -- duplicate co-located
    __coloc = __waitSheet()
    for _, stp in ipairs(${luaVal([H.RA, H.GZ, H.TB, H.BB])}) do
      Transit.RouteSheet.AddStop(stp); __waitSheet()
    end
    __n6 = Transit.RouteSheet.State()
    __rej7 = Transit.RouteSheet.AddStop(${luaVal(H.UC)})
    __after7 = Transit.RouteSheet.State()

    -- Reset to XR + Nowhere (unreachable) -> err & alpha < 1 -> RemoveStopButton(2) recovers to single-stop
    Transit.RouteSheet.PlanTo(${luaVal(H.XR)}); __waitSheet()
    Transit.RouteSheet.AddStop(${luaVal(A.NW)})
    __errSt = __waitSheet()
    __errAlpha = Transit.RouteSheet.FollowButton():GetAlpha()
    __script(Transit.RouteSheet.RemoveStopButton(2), "OnClick")
    __recSt = __waitSheet()
    __recAlpha = Transit.RouteSheet.FollowButton():GetAlpha()
  `);
  const out = h.json('{ n1 = __n1, coloc = __coloc, n6 = __n6, rej7 = __rej7, after7 = __after7, errSt = __errSt, errAlpha = __errAlpha, recSt = __recSt, recAlpha = __recAlpha }');
  assert.equal(out.n1.multi, false);
  assert.equal(out.coloc.multi, true);
  assert.ok(!out.coloc.err);
  assert.equal(out.n6.stopCount, 6);
  assert.equal(out.rej7, false);
  assert.equal(out.after7.stopCount, 6);
  assert.ok(out.errSt.err);
  assert.ok(out.errAlpha < 1);
  assert.equal(out.recSt.multi, false);
  assert.equal(out.recSt.stopCount, 1);
  assert.ok(!out.recSt.err);
  assert.equal(out.recAlpha, 1);
  assertClean(h);
});

test('3. Mode 1 reorder bounds, Suggest -> Apply -> Revert -> Apply, stale clear, fixesUnreachable', () => {
  const h = createVM({ faction: 'Alliance', map: 0, x: A.SW.x, y: A.SW.y });
  h.exec(`
    Transit.RouteSheet.PlanTo(${luaVal(A.GZ)}); __waitSheet()
    for _, stp in ipairs(${luaVal([A.IF, A.TH, A.MH])}) do
      Transit.RouteSheet.AddStop(stp); __waitSheet()
    end
    __orig = Transit.RouteSheet.State()
    -- Boundary clicks must be no-ops
    __script(Transit.RouteSheet.MoveUpButton(1), "OnClick")
    __script(Transit.RouteSheet.MoveDownButton(4), "OnClick")
    __afterBound = Transit.RouteSheet.State()
    -- Suggest -> Apply -> Revert -> Apply
    __script(Transit.RouteSheet.SuggestButton(), "OnClick")
    __sug = __waitSheet()
    __script(Transit.RouteSheet.ApplySuggestButton(), "OnClick")
    __app1 = __waitSheet()
    __script(Transit.RouteSheet.RevertSuggestButton(), "OnClick")
    __rev = __waitSheet()
    __script(Transit.RouteSheet.ApplySuggestButton(), "OnClick")
    __app2 = __waitSheet()
    -- Editing clears suggest
    __script(Transit.RouteSheet.MoveDownButton(1), "OnClick")
    __edited = __waitSheet()

    -- fixesUnreachable (math.huge guard)
    Transit.RouteSheet.PlanTo(${luaVal(A.IF)}); __waitSheet()
    Transit.RouteSheet.AddStop(${luaVal(A.MH)}); __waitSheet()
    -- Simulate unreachable current order vs reachable suggested via SolveAndChain mock or pin
    local origPlanAsync = Transit.MultiRoute.PlanAsync
    Transit.MultiRoute.PlanAsync = function(stops, opts, cb)
      if opts and opts.suggest then
        origPlanAsync(stops, { mode = "ordered", fixedEnd = opts.fixedEnd }, function(p)
          p.suggest = { order = { 2, 1 }, orderedStops = { stops[2], stops[1] }, plan = p, totalSeconds = p.totalSeconds, savedSeconds = math.huge, fixesUnreachable = true }
          cb(p)
        end)
      else
        origPlanAsync(stops, opts, cb)
      end
    end
    __script(Transit.RouteSheet.SuggestButton(), "OnClick")
    __hugeSt = __waitSheet()
    Transit.MultiRoute.PlanAsync = origPlanAsync
  `);
  const out = h.json('{ orig = __orig, afterBound = __afterBound, sug = __sug, app1 = __app1, rev = __rev, app2 = __app2, edited = __edited, hugeSt = __hugeSt }');
  assert.deepEqual(out.afterBound.stopKeys, out.orig.stopKeys);
  assert.ok(out.sug.suggest && out.sug.suggest.savedSeconds > 100);
  assert.ok(out.app1.seconds < out.orig.seconds);
  assert.equal(out.app1.suggest.applied, true);
  assert.ok(Math.abs(out.rev.seconds - out.orig.seconds) < 1.0);
  assert.equal(out.rev.suggest.applied, false);
  assert.ok(Math.abs(out.app2.seconds - out.app1.seconds) < 1.0);
  assert.equal(out.edited.suggest, undefined);
  assert.equal(out.hugeSt.suggest.fixesUnreachable, true);
  assertClean(h);
});

test('4. Mode 2 fastest auto-order, fastest->ordered preserve, PinButton, Hearthstone Replan', () => {
  const h = createVM({ faction: 'Horde', map: 1, x: H.OG.x, y: H.OG.y, bindLocation: 'Undercity', hearthReady: true });
  h.exec(`
    Transit.RouteSheet.PlanTo(${luaVal(H.UC)}); __waitSheet()
    Transit.RouteSheet.AddStop(${luaVal(H.BB)}); __waitSheet()
    Transit.RouteSheet.AddStop(${luaVal(H.GZ)}); __waitSheet()
    __script(Transit.RouteSheet.PinButton(), "OnClick")
    __pinOrd = __waitSheet()
    __script(Transit.RouteSheet.ModeButton(), "OnClick")
    __fastPinned = __waitSheet()
    __sugShown = Transit.RouteSheet.SuggestButton():IsShown()
    __sugEnabled = Transit.RouteSheet.SuggestButton():IsEnabled()
    __script(Transit.RouteSheet.PinButton(), "OnClick")
    __unpinned = __waitSheet()
    Transit.Nav.Settings().useHearth = false
    Transit.Nav.SettingsChanged()
    Transit.RouteSheet.Replan()
    __noHearth = __waitSheet()
    __script(Transit.RouteSheet.ModeButton(), "OnClick")
    __backOrd = __waitSheet()
  `);
  const out = h.json('{ pinOrd = __pinOrd, fastPinned = __fastPinned, sugShown = __sugShown, sugEnabled = __sugEnabled, unpinned = __unpinned, noHearth = __noHearth, backOrd = __backOrd }');
  assert.equal(out.pinOrd.fixedEnd, true);
  assert.equal(out.fastPinned.mode, 'fastest');
  assert.equal(out.fastPinned.stopKeys[out.fastPinned.stopKeys.length - 1], H.GZ.key);
  assert.ok(!out.sugShown || !out.sugEnabled);
  assert.equal(out.unpinned.fixedEnd, false);
  assert.ok(out.noHearth.seconds > out.unpinned.seconds);
  assert.equal(out.backOrd.mode, 'ordered');
  assert.deepEqual(out.backOrd.stopKeys, out.noHearth.stopKeys);
  assertClean(h);
});

test('5. Floating (W=360) 0.85 height cap & scroll vs Hosted (W=280) ContentHeight', async (t) => {
  const hFloat = createVM({ faction: 'Alliance', map: 0, x: A.SW.x, y: A.SW.y });
  hFloat.exec(`
    Transit.RouteSheet.PlanTo(${luaVal(A.IF)}); __waitSheet()
    for _, stp in ipairs(${luaVal([A.MH, A.TH, A.GZ, A.SW, H.BB])}) do
      Transit.RouteSheet.AddStop(stp); __waitSheet()
    end
    __fh = TransitRouteSheet:GetHeight()
    __uiH = UIParent:GetHeight()
    __ch = Transit.RouteSheet.ContentHeight()
    -- Find ScrollFrame child and trigger mousewheel down
    for _, f in ipairs(__mock.frames) do
      if f.__parent == TransitRouteSheet and f.__kind == "ScrollFrame" then
        __script(f, "OnMouseWheel", -1)
        __scrollAfter = f:GetVerticalScroll()
      end
    end
  `);
  const oF = hFloat.json('{ fh = __fh, uiH = __uiH, ch = __ch, scrollAfter = __scrollAfter }');
  assert.ok(oF.fh <= oF.uiH * 0.85, `floating height ${oF.fh} <= ${oF.uiH * 0.85}`);
  assert.ok(oF.ch > oF.fh, 'ideal content height exceeds capped viewport');
  assert.ok(oF.scrollAfter > 0, 'mousewheel scrolls floating sheet');
  assertClean(hFloat);

  await t.test('hosted (W=280) ContentHeight', { skip: NO_IZEROTH }, () => {
    const hHost = createVM({ hosted: true });
    hHost.exec(`
      __script(iZeroth.AppButton("transit"), "OnClick")
      for i = 1, 6 do __tick(0.05) end
      Transit.RouteSheet.PlanTo(${luaVal(H.XR)}); __waitSheet()
      Transit.RouteSheet.AddStop(${luaVal(H.GZ)}); __waitSheet()
      Transit.RouteSheet.AddStop(${luaVal(H.BB)}); __waitSheet()
      __out = { hosted = Transit.RouteSheet.Hosted(), ch = Transit.RouteSheet.ContentHeight(), st = Transit.RouteSheet.State() }
    `);
    const oH = hHost.json('__out');
    assert.equal(oH.hosted, true);
    assert.equal(oH.st.stopCount, 3);
    assert.ok(oH.ch > 200);
    assertClean(hHost);
  });
});

test('6. Active trip Follow, ShowTrip, Nav.On sync, and live edits via UpdateMultiStops', () => {
  const h = createVM();
  h.exec(`
    Transit.RouteSheet.PlanTo(${luaVal(H.XR)}); __waitSheet()
    Transit.RouteSheet.AddStop(${luaVal(H.RA)}); __waitSheet()
    Transit.RouteSheet.AddStop(${luaVal(H.GZ)}); __waitSheet()
    __script(Transit.RouteSheet.FollowButton(), "OnClick")
    __drain()
    __closedAfterFollow = Transit.RouteSheet.IsShown()

    -- Closed-sheet AddStop during active trip reopens & updates Nav.Trip()
    Transit.RouteSheet.AddStop(${luaVal(H.BB)})
    __reopened = __waitSheet()
    __tripN = #Transit.Nav.Trip().stops
    Transit.RouteSheet.Close()
    for i = 1, 6 do __tick(0.05) end

    -- Arrive at XR (paused), reopen via ShowTrip, swap stops 3 & 4
    __mock.inst, __mock.px, __mock.py = ${H.XR.map}, ${H.XR.x}, ${H.XR.y}
    for i = 1, 8 do __tick(0.05) end
    Transit.RouteSheet.ShowTrip()
    __shownTrip = Transit.RouteSheet.State()
    __script(Transit.RouteSheet.MoveDownButton(3), "OnClick")
    __afterMove = __waitSheet()
    __liveKeys = {}
    for i, s in ipairs(Transit.Nav.Trip().stops) do __liveKeys[i] = s.key end
  `);
  const out = h.json('{ closed = __closedAfterFollow, reopened = __reopened, tripN = __tripN, shownTrip = __shownTrip, afterMove = __afterMove, liveKeys = __liveKeys }');
  assert.equal(out.closed, false);
  assert.equal(out.reopened.shown, true);
  assert.equal(out.reopened.stopCount, 4);
  assert.equal(out.tripN, 4);
  assert.equal(out.shownTrip.multi, true);
  assert.equal(out.shownTrip.stopIdx, 1);
  assert.deepEqual(out.liveKeys, [H.XR.key, H.RA.key, H.BB.key, H.GZ.key]);
  assertClean(h);
});

test('7. Palette.OpenPick (floating + hosted) & PhoneApps CanBack/OnBack/Widget/Notify', async (t) => {
  // Part A: Floating pick-stop search, Home chip, Nearby tile, Esc, combat, Open() reset
  const hF = createVM({ bindLocation: 'Undercity' });
  hF.exec(`
    Transit.RouteSheet.PlanTo(${luaVal(H.XR)}); __waitSheet()
    __script(Transit.RouteSheet.AddStopButton(), "OnClick")
    for i = 1, 4 do __tick(0.05) end
    __palPick = Transit.Palette.State()
    -- Cancel via Esc
    __script(Transit.Palette.Edit(), "OnEscapePressed")
    for i = 1, 6 do __tick(0.05) end
    __afterEsc = { pal = Transit.Palette.IsShown(), sheet = Transit.RouteSheet.State() }

    -- Pick via Home quick chip
    __script(Transit.RouteSheet.AddStopButton(), "OnClick")
    for i = 1, 4 do __tick(0.05) end
    __homeChip = Transit.Palette.HomeChip()
    __homeLabel = __homeChip and __homeChip.text and __homeChip.text:GetText()
    __script(__homeChip, "OnClick")
    __afterHome = __waitSheet()

    -- Pick via Nearby tile (Flight)
    __script(Transit.RouteSheet.AddStopButton(), "OnClick")
    for i = 1, 4 do __tick(0.05) end
    __script(Transit.Palette.NearbyTile(1), "OnClick")
    __afterNear = __waitSheet()

    -- Combat close
    __script(Transit.RouteSheet.AddStopButton(), "OnClick")
    for i = 1, 4 do __tick(0.05) end
    __fire("PLAYER_REGEN_DISABLED")
    for i = 1, 6 do __tick(0.05) end
    __afterCombat = Transit.Palette.IsShown()

    -- Normal Palette.Open() restores PlanTo
    Transit.Palette.Open("")
    for i = 1, 3 do __tick(0.05) end
    local eb = Transit.Palette.Edit()
    eb:SetText("gadg"); __script(eb, "OnTextChanged", true); __script(eb, "OnEnterPressed")
    __afterOpen = __waitSheet()
  `);
  const oF = hF.json('{ palPick = __palPick, afterEsc = __afterEsc, afterHome = __afterHome, homeLabel = __homeLabel, afterNear = __afterNear, afterCombat = __afterCombat, afterOpen = __afterOpen }');
  assert.equal(oF.palPick.picking, true);
  assert.equal(oF.afterEsc.pal, false);
  assert.equal(oF.afterEsc.sheet.shown, true);
  assert.equal(oF.afterEsc.sheet.stopCount, 1);
  assert.match(oF.homeLabel || '', /^Home/, 'Palette.HomeChip() is the "Home" quick chip');
  assert.equal(oF.afterHome.stopCount, 2);
  assert.equal(oF.afterNear.stopCount, 3);
  assert.equal(oF.afterCombat, false);
  assert.equal(oF.afterOpen.multi, false);
  assert.equal(oF.afterOpen.subtitle, 'to Gadgetzan');
  assertClean(hF);

  await t.test('Part B: hosted PhoneApps CanBack/OnBack, Widget, Notify', { skip: NO_IZEROTH }, () => {
    // Part B: Hosted PhoneApps CanBack/OnBack, Widget, Notify
    const hH = createVM({ hosted: true });
    hH.exec(`
      __notifs = {}
      local origN = iZeroth.Notify
      iZeroth.Notify = function(id, title, text, glyph, payload)
        __notifs[#__notifs + 1] = { id = id, title = title, text = text }
        return origN(id, title, text, glyph, payload)
      end
      __script(iZeroth.AppButton("transit"), "OnClick")
      for i = 1, 6 do __tick(0.05) end
      Transit.RouteSheet.PlanTo(${luaVal(H.XR)}); __waitSheet()
      __script(Transit.RouteSheet.AddStopButton(), "OnClick")
      for i = 1, 4 do __tick(0.05) end
      __pickState = { focus = Transit.Palette.State().focus, canBack = iZeroth.GetApp("transit").CanBack(), pick = Transit.Palette.IsPickMode() }
      iZeroth.Escape()
      for i = 1, 6 do __tick(0.05) end
      __backRes = { app = iZeroth.App(), pal = Transit.Palette.IsShown(), sheet = Transit.RouteSheet.IsShown() }

      Transit.RouteSheet.AddStop(${luaVal(H.GZ)}); __waitSheet()
      __script(Transit.RouteSheet.FollowButton(), "OnClick"); __drain()
      __w1 = iZeroth.GetApp("transit").Widget()
      __mock.inst, __mock.px, __mock.py = ${H.XR.map}, ${H.XR.x}, ${H.XR.y}
      for i = 1, 8 do __tick(0.05) end
      __wPause = iZeroth.GetApp("transit").Widget()
      -- Refresh event must NOT fire a notification
      local nBefore = #__notifs
      Transit.Nav.Trip().lastRefresh = -1e9
      for i = 1, 8 do __tick(0.05) end
      __drain()
      __nAfterRefresh = #__notifs - nBefore

      __script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp"); __drain()
      __w2 = iZeroth.GetApp("transit").Widget()
      __mock.inst, __mock.px, __mock.py = ${H.GZ.map}, ${H.GZ.x}, ${H.GZ.y}
      for i = 1, 8 do __tick(0.05) end
      __notifsOut = __notifs
    `);
    const oH = hH.json('{ pickState = __pickState, backRes = __backRes, w1 = __w1, wPause = __wPause, nAfterRefresh = __nAfterRefresh, w2 = __w2, notifs = __notifsOut }');
    assert.ok(!oH.pickState.focus);
    assert.equal(oH.pickState.canBack, true);
    assert.equal(oH.pickState.pick, true);
    assert.equal(oH.backRes.app, 'transit');
    assert.equal(oH.backRes.pal, false);
    assert.equal(oH.backRes.sheet, true);
    assert.match(JSON.stringify(oH.w1), /1\/2/);
    assert.match(JSON.stringify(oH.wPause), /Next.*Gadgetzan/i);
    assert.equal(oH.nAfterRefresh, 0);
    assert.match(JSON.stringify(oH.w2), /2\/2/);
    assert.ok(oH.notifs.some(n => /Arrived at Crossroads/i.test(n.title)));
    assert.ok(oH.notifs.some(n => /You have arrived/i.test(n.title)));
    assertClean(hH);
  });
});

test('8. Regressions: suggestLoading lock, active Suggest Revert clone, pending replan RemoveStop 2->1, and Nav.On err clear', () => {
  // 8A: Interrupted suggestLoading must not deadlock controls (Bug #1)
  const h1 = createVM({ faction: 'Alliance', map: 0, x: A.SW.x, y: A.SW.y });
  h1.exec(`
    Transit.RouteSheet.PlanTo(${luaVal(A.IF)}); __waitSheet()
    Transit.RouteSheet.AddStop(${luaVal(A.GZ)}); __waitSheet()
    local origPA = Transit.MultiRoute.PlanAsync
    local pending = {}
    Transit.MultiRoute.PlanAsync = function(stops, opts, cb)
      pending[#pending + 1] = { stops = stops, opts = opts, cb = cb }
    end
    __script(Transit.RouteSheet.SuggestButton(), "OnClick")
    __duringSug = Transit.RouteSheet.State()
    Transit.RouteSheet.AddStop(${luaVal(A.TH)})
    for _, job in ipairs(pending) do
      origPA(job.stops, job.opts, job.cb)
    end
    Transit.MultiRoute.PlanAsync = origPA
    __afterBoth = __waitSheet()
    __sugEnabled = Transit.RouteSheet.SuggestButton():IsEnabled()
    __folEnabled = Transit.RouteSheet.FollowButton():IsEnabled()
    __script(Transit.RouteSheet.ModeButton(), "OnClick")
    __afterMode = __waitSheet()
  `);
  const o1 = h1.json('{ duringSug = __duringSug, afterBoth = __afterBoth, sugEnabled = __sugEnabled, folEnabled = __folEnabled, afterMode = __afterMode }');
  assert.equal(o1.duringSug.loading, true);
  assert.equal(o1.afterBoth.loading, false);
  assert.equal(o1.afterBoth.stopCount, 3);
  assert.equal(o1.sugEnabled, true);
  assert.equal(o1.folEnabled, true);
  assert.equal(o1.afterMode.mode, 'fastest');
  assertClean(h1);

  // 8B: Active-trip Suggest -> Apply -> Revert preserves original legs when pausedAtStop (Bug #2)
  const h2 = createVM({ faction: 'Alliance', map: 0, x: A.IF.x, y: A.IF.y });
  h2.exec(`
    Transit.RouteSheet.PlanTo(${luaVal(A.IF)}); __waitSheet()
    for _, stp in ipairs(${luaVal([A.GZ, A.TH, A.MH])}) do
      Transit.RouteSheet.AddStop(stp); __waitSheet()
    end
    __script(Transit.RouteSheet.FollowButton(), "OnClick"); __drain()
    -- Arrive at Stop 1 (IF) -> pausedAtStop = true
    for i = 1, 8 do __tick(0.05) end
    Transit.RouteSheet.ShowTrip()
    __origLegs = {}
    for i, l in ipairs(Transit.Nav.Trip().multi.legs) do __origLegs[i] = l.dest.key end
    __script(Transit.RouteSheet.SuggestButton(), "OnClick")
    __sug = __waitSheet()
    __script(Transit.RouteSheet.ApplySuggestButton(), "OnClick")
    __app = __waitSheet()
    __appLeg2 = Transit.Nav.Trip().multi.legs[2].dest.key
    __script(Transit.RouteSheet.RevertSuggestButton(), "OnClick")
    __rev = __waitSheet()
    __revLegs = {}
    for i, l in ipairs(Transit.Nav.Trip().multi.legs) do __revLegs[i] = l.dest.key end
    -- Second Apply must still work
    __script(Transit.RouteSheet.ApplySuggestButton(), "OnClick")
    __app2 = __waitSheet()
  `);
  const o2 = h2.json('{ origLegs = __origLegs, sug = __sug, app = __app, appLeg2 = __appLeg2, rev = __rev, revLegs = __revLegs, app2 = __app2 }');
  assert.ok(o2.sug.suggest && o2.sug.suggest.savedSeconds > 10);
  assert.notEqual(o2.appLeg2, A.GZ.key);
  assert.deepEqual(o2.rev.stopKeys, [A.IF.key, A.GZ.key, A.TH.key, A.MH.key]);
  assert.deepEqual(o2.revLegs, o2.origLegs);
  assert.equal(o2.app2.suggest.applied, true);
  assertClean(h2);

  // 8C: RemoveStop(2->1) during pending replanMulti handles loading (true until replan when dest changes, false immediately when sameTarget) & ignores stale callback, plus Nav.On clears err (Bugs #3, #5)
  const h3 = createVM();
  h3.exec(`
    Transit.RouteSheet.PlanTo(${luaVal(H.XR)}); __waitSheet()
    Transit.RouteSheet.AddStop(${luaVal(H.RA)}); __waitSheet()
    __script(Transit.RouteSheet.FollowButton(), "OnClick"); __drain()
    Transit.RouteSheet.ShowTrip()

    local origPA = Transit.MultiRoute.PlanAsync
    local deferred = {}
    Transit.MultiRoute.PlanAsync = function(stops, opts, cb)
      deferred[#deferred + 1] = { stops = stops, opts = opts, cb = cb }
    end
    __script(Transit.RouteSheet.MoveDownButton(1), "OnClick")
    __remRes = Transit.RouteSheet.RemoveStop(2)
    __immAfterRem = Transit.RouteSheet.State()
    for _, job in ipairs(deferred) do origPA(job.stops, job.opts, job.cb) end
    Transit.MultiRoute.PlanAsync = origPA
    __drain()
    for i = 1, 6 do __tick(0.05) end
    __drain()
    __afterFlush = Transit.RouteSheet.State()
    __tripStopsAfter = Transit.Nav.Trip().stops

    -- Also verify sameTarget=true during pending replanMulti clears loading immediately
    Transit.Nav.Stop()
    Transit.RouteSheet.PlanTo(${luaVal(H.XR)}); __waitSheet()
    Transit.RouteSheet.AddStop(${luaVal(H.RA)}); __waitSheet()
    __script(Transit.RouteSheet.FollowButton(), "OnClick"); __drain()
    Transit.RouteSheet.ShowTrip()
    local deferredSame = {}
    Transit.MultiRoute.PlanAsync = function(stops, opts, cb)
      deferredSame[#deferredSame + 1] = { stops = stops, opts = opts, cb = cb }
    end
    __script(Transit.RouteSheet.MoveDownButton(1), "OnClick")
    __remSameRes = Transit.RouteSheet.RemoveStop(1)
    __immSame = Transit.RouteSheet.State()
    for _, job in ipairs(deferredSame) do origPA(job.stops, job.opts, job.cb) end
    Transit.MultiRoute.PlanAsync = origPA
    __drain()
    __afterFlushSame = Transit.RouteSheet.State()

    -- Bug #5: AddStop(unreachable) sets view.err; arriving at Stop 1 resyncs & clears err
    Transit.Nav.Stop()
    Transit.RouteSheet.PlanTo(${luaVal(H.XR)}); __waitSheet()
    Transit.RouteSheet.AddStop(${luaVal(H.RA)}); __waitSheet()
    __script(Transit.RouteSheet.FollowButton(), "OnClick"); __drain()
    Transit.RouteSheet.ShowTrip()
    Transit.RouteSheet.AddStop(${luaVal(A.NW)})
    __withErr = __waitSheet()
    __mock.inst, __mock.px, __mock.py = ${H.XR.map}, ${H.XR.x}, ${H.XR.y}
    for i = 1, 8 do __tick(0.05) end
    __afterPause = Transit.RouteSheet.State()
    __folEnAfterPause = Transit.RouteSheet.FollowButton():IsEnabled()
  `);
  const o3 = h3.json('{ remRes = __remRes, imm = __immAfterRem, afterFlush = __afterFlush, tripStopsAfter = __tripStopsAfter, remSameRes = __remSameRes, immSame = __immSame, afterFlushSame = __afterFlushSame, withErr = __withErr, afterPause = __afterPause, folEn = __folEnAfterPause }');
  assert.equal(o3.remRes, true);
  assert.equal(o3.imm.loading, true);
  assert.equal(o3.imm.multi, false);
  assert.equal(o3.imm.stopCount, 1);
  assert.equal(o3.afterFlush.loading, false);
  assert.equal(o3.afterFlush.multi, false);
  assert.equal(o3.afterFlush.stopCount, 1);
  assert.equal(o3.afterFlush.subtitle, 'to Ratchet');
  assert.equal(o3.tripStopsAfter, undefined);
  assert.equal(o3.remSameRes, true);
  assert.equal(o3.immSame.loading, false);
  assert.equal(o3.immSame.multi, false);
  assert.equal(o3.immSame.stopCount, 1);
  assert.equal(o3.afterFlushSame.loading, false);
  assert.equal(o3.afterFlushSame.multi, false);
  assert.equal(o3.afterFlushSame.stopCount, 1);
  assert.ok(o3.withErr.err);
  assert.equal(o3.afterPause.stopCount, 2);
  assert.equal(o3.afterPause.err, undefined);
  assert.equal(o3.folEn, true);
  assertClean(h3);
});

test('9. Regressions: RemoveStop at stopIdx==2/pausedAtStop, floating ShowTrip closes Palette, hosted SyncBack & OnHide', async (t) => {
  // 9A: Bug #4 & Reviewer Finding 3
  const h4 = createVM();
  h4.exec(`
    -- Case 1: paused at Stop 1 of 2 -> RemoveStop(2) cleanly completes without "No route"
    Transit.RouteSheet.PlanTo(${luaVal(H.XR)}); __waitSheet()
    Transit.RouteSheet.AddStop(${luaVal(H.RA)}); __waitSheet()
    __script(Transit.RouteSheet.FollowButton(), "OnClick"); __drain()
    __mock.inst, __mock.px, __mock.py = ${H.XR.map}, ${H.XR.x}, ${H.XR.y}
    for i = 1, 8 do __tick(0.05) end
    Transit.RouteSheet.ShowTrip()
    __pauseRemEn = Transit.RouteSheet.RemoveStopButton(2):IsEnabled()
    __pauseRemRes = Transit.RouteSheet.RemoveStop(2)
    __pauseTripAfter = Transit.Nav.Trip()
    __pauseSheetAfter = Transit.RouteSheet.State()

    -- Case 2: en route to Stop 2 of 2 (stopIdx == 2, pausedAtStop == false) -> RemoveStop(2) blocked
    __mock.inst, __mock.px, __mock.py = ${H.OG.map}, ${H.OG.x}, ${H.OG.y}
    Transit.RouteSheet.PlanTo(${luaVal(H.XR)}); __waitSheet()
    Transit.RouteSheet.AddStop(${luaVal(H.RA)}); __waitSheet()
    __script(Transit.RouteSheet.FollowButton(), "OnClick"); __drain()
    __mock.inst, __mock.px, __mock.py = ${H.XR.map}, ${H.XR.x}, ${H.XR.y}
    for i = 1, 8 do __tick(0.05) end
    __script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp"); __drain()
    Transit.RouteSheet.ShowTrip()
    __s2Rem1En = Transit.RouteSheet.RemoveStopButton(1):IsEnabled()
    __s2Rem2En = Transit.RouteSheet.RemoveStopButton(2):IsEnabled()
    __s2Rem2Res = Transit.RouteSheet.RemoveStop(2)
    __s2After = Transit.RouteSheet.State()

    -- Case 3: paused at Stop 2 of 3 -> RemoveStop(3) shrinks 3->2 and completes cleanly (Probe 2A)
    Transit.Nav.Stop()
    __mock.inst, __mock.px, __mock.py = ${H.OG.map}, ${H.OG.x}, ${H.OG.y}
    Transit.RouteSheet.PlanTo(${luaVal(H.XR)}); __waitSheet()
    Transit.RouteSheet.AddStop(${luaVal(H.RA)}); __waitSheet()
    Transit.RouteSheet.AddStop(${luaVal(H.GZ)}); __waitSheet()
    __script(Transit.RouteSheet.FollowButton(), "OnClick"); __drain()
    __mock.inst, __mock.px, __mock.py = ${H.XR.map}, ${H.XR.x}, ${H.XR.y}
    for i = 1, 8 do __tick(0.05) end
    __script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp"); __drain()
    __mock.inst, __mock.px, __mock.py = ${H.RA.map}, ${H.RA.x}, ${H.RA.y}
    for i = 1, 8 do __tick(0.05) end
    Transit.RouteSheet.ShowTrip()
    __p2Rem3Res = Transit.RouteSheet.RemoveStop(3)
    __p2TripAfter = Transit.Nav.Trip()
    __p2Pill = Transit.Pill.State()
    __p2Sheet = Transit.RouteSheet.State()

    -- Bug #6: Floating ShowTrip closes open Palette.OpenPick without spurious onCancel reopen
    __mock.inst, __mock.px, __mock.py = ${H.OG.map}, ${H.OG.x}, ${H.OG.y}
    Transit.RouteSheet.PlanTo(${luaVal(H.XR)}); __waitSheet()
    __script(Transit.RouteSheet.FollowButton(), "OnClick"); __drain()
    Transit.RouteSheet.ShowTrip()
    __script(Transit.RouteSheet.AddStopButton(), "OnClick")
    for i = 1, 4 do __tick(0.05) end
    __palBeforeShow = Transit.Palette.IsShown()
    Transit.RouteSheet.ShowTrip()
    for i = 1, 10 do __tick(0.05) end
    __palAfterShow = Transit.Palette.IsShown()
    __sheetAfterShow = Transit.RouteSheet.IsShown()
  `);
  const o4 = h4.json(`{
    pauseRemEn = __pauseRemEn, pauseRemRes = __pauseRemRes, pauseTrip = __pauseTripAfter, pauseSheet = __pauseSheetAfter,
    s2Rem1En = __s2Rem1En, s2Rem2En = __s2Rem2En, s2Rem2Res = __s2Rem2Res, s2After = __s2After,
    p2Rem3Res = __p2Rem3Res, p2Trip = __p2TripAfter, p2Pill = __p2Pill, p2Sheet = __p2Sheet,
    palBefore = __palBeforeShow, palAfter = __palAfterShow, sheetAfter = __sheetAfterShow
  }`);
  assert.equal(o4.pauseRemEn, true);
  assert.equal(o4.pauseRemRes, true);
  assert.equal(o4.pauseTrip, undefined);
  assert.equal(o4.pauseSheet.multi, false);
  assert.equal(o4.pauseSheet.err, undefined);
  assert.notEqual(o4.pauseSheet.headline, 'No route');
  assert.ok(o4.pauseSheet.seconds > 0);

  assert.equal(o4.s2Rem1En, false);
  assert.equal(o4.s2Rem2En, false);
  assert.equal(o4.s2Rem2Res, false);
  assert.equal(o4.s2After.multi, true);
  assert.equal(o4.s2After.stopCount, 2);

  assert.equal(o4.p2Rem3Res, true);
  assert.equal(o4.p2Trip, undefined);
  assert.equal(o4.p2Pill.arrived, true);
  assert.equal(o4.p2Sheet.stopCount, 2);

  assert.equal(o4.palBefore, true);
  assert.equal(o4.palAfter, false);
  assert.equal(o4.sheetAfter, true);
  assertClean(h4);

  await t.test('9B: hosted SyncBack ordering & app-switch OnHide', { skip: NO_IZEROTH }, () => {
    // 9B: Bug #7: Hosted Z.SyncBack() ordering on NearbyTile pick & ShowTrip, plus app-switch OnHide
    const h5 = createVM({ hosted: true });
    h5.exec(`
      __script(iZeroth.AppButton("transit"), "OnClick")
      for i = 1, 6 do __tick(0.05) end
      Transit.RouteSheet.PlanTo(${luaVal(H.XR)}); __waitSheet()
      __backOnSheet = iZeroth.State().backLabel
      __script(Transit.RouteSheet.AddStopButton(), "OnClick")
      for i = 1, 6 do __tick(0.05) end
      __backOnPick = iZeroth.State().backLabel
      __script(Transit.Palette.NearbyTile(1), "OnClick")
      __afterNearby = __waitSheet()
      __backAfterNearby = iZeroth.State().backLabel

      -- Switching away from transit clears pick mode without yanking back
      __script(Transit.RouteSheet.AddStopButton(), "OnClick")
      for i = 1, 6 do __tick(0.05) end
      iZeroth.Home()
      for i = 1, 10 do __tick(0.05) end
      __appAfterHome = iZeroth.App()
      __pickAfterHome = Transit.Palette.IsPickMode()
    `);
    const o5 = h5.json('{ backOnSheet = __backOnSheet, backOnPick = __backOnPick, afterNearby = __afterNearby, backAfterNearby = __backAfterNearby, appAfterHome = __appAfterHome, pickAfterHome = __pickAfterHome }');
    assert.equal(o5.backOnSheet, 'Back');
    assert.equal(o5.backOnPick, 'Back');
    assert.equal(o5.afterNearby.shown, true);
    assert.equal(o5.afterNearby.stopCount, 2);
    assert.equal(o5.backAfterNearby, 'Back');
    assert.equal(o5.appAfterHome, 'home');
    assert.equal(o5.pickAfterHome, false);
    assertClean(h5);
  });
});

test('10. Regressions (R2-2 & R2-6): active-trip Suggest invalidation on Stop/arrived and prefixEnd advance', () => {
  // 10A (R2-2): Suggest -> Nav.Stop() clears partial Suggest & Follow starts all 4 stops;
  // also Suggest -> Apply -> Nav.Stop() -> Revert safety, plus in-flight Suggest -> Nav.Stop().
  const h1 = createVM({ faction: 'Alliance', map: 0, x: A.IF.x, y: A.IF.y });
  h1.exec(`
    Transit.RouteSheet.PlanTo(${luaVal(A.IF)}); __waitSheet()
    for _, stp in ipairs(${luaVal([A.GZ, A.TH, A.MH])}) do
      Transit.RouteSheet.AddStop(stp); __waitSheet()
    end
    __script(Transit.RouteSheet.FollowButton(), "OnClick"); __drain()
    for i = 1, 8 do __tick(0.05) end -- paused at Stop 1 (IF)
    Transit.RouteSheet.ShowTrip()

    -- Case 1: Completed Suggest -> Nav.Stop() -> Apply (no-op) -> Follow
    __script(Transit.RouteSheet.SuggestButton(), "OnClick")
    __sugBeforeStop = __waitSheet()
    Transit.Nav.Stop(); __drain()
    __afterStop = Transit.RouteSheet.State()
    __script(Transit.RouteSheet.ApplySuggestButton(), "OnClick"); __drain()
    __script(Transit.RouteSheet.FollowButton(), "OnClick"); __drain()
    __trip1Count = #Transit.Nav.Trip().stops
    __trip1Legs = #Transit.Nav.Trip().multi.legs

    -- Case 2: Suggest -> Apply -> Nav.Stop() -> Revert (no-op) -> Follow
    for i = 1, 8 do __tick(0.05) end -- paused at Stop 1 (IF)
    Transit.RouteSheet.ShowTrip()
    __script(Transit.RouteSheet.SuggestButton(), "OnClick")
    __waitSheet()
    __script(Transit.RouteSheet.ApplySuggestButton(), "OnClick")
    __appliedSt = __waitSheet()
    Transit.Nav.Stop(); __drain()
    __afterStop2 = Transit.RouteSheet.State()
    __script(Transit.RouteSheet.RevertSuggestButton(), "OnClick"); __drain()
    __script(Transit.RouteSheet.FollowButton(), "OnClick"); __drain()
    __trip2Keys = {}
    for i, s in ipairs(Transit.Nav.Trip().stops) do __trip2Keys[i] = s.key end
    __trip2Legs = #Transit.Nav.Trip().multi.legs

    -- Case 3: In-flight Suggest -> Nav.Stop() -> flush callback -> Follow
    for i = 1, 8 do __tick(0.05) end -- paused at Stop 1 (IF)
    Transit.RouteSheet.ShowTrip()
    local origPA = Transit.MultiRoute.PlanAsync
    local pending = {}
    Transit.MultiRoute.PlanAsync = function(stops, opts, cb)
      pending[#pending + 1] = { stops = stops, opts = opts, cb = cb }
    end
    __script(Transit.RouteSheet.SuggestButton(), "OnClick")
    __inFlightDuring = Transit.RouteSheet.State()
    Transit.Nav.Stop(); __drain()
    for _, job in ipairs(pending) do origPA(job.stops, job.opts, job.cb) end
    Transit.MultiRoute.PlanAsync = origPA
    __drain()
    __afterStopInFlight = Transit.RouteSheet.State()
    __script(Transit.RouteSheet.FollowButton(), "OnClick"); __drain()
    __trip3Count = #Transit.Nav.Trip().stops
  `);
  const o1 = h1.json(`{
    sugBeforeStop = __sugBeforeStop, afterStop = __afterStop, trip1Count = __trip1Count, trip1Legs = __trip1Legs,
    appliedSt = __appliedSt, afterStop2 = __afterStop2, trip2Keys = __trip2Keys, trip2Legs = __trip2Legs,
    inFlightDuring = __inFlightDuring, afterStopInFlight = __afterStopInFlight, trip3Count = __trip3Count
  }`);
  assert.ok(o1.sugBeforeStop.suggest && o1.sugBeforeStop.suggest.savedSeconds > 10);
  assert.equal(o1.afterStop.suggest, undefined);
  assert.equal(o1.afterStop.loading, false);
  assert.equal(o1.trip1Count, 4);
  assert.equal(o1.trip1Legs, 4);

  assert.equal(o1.afterStop2.suggest, undefined);
  assert.deepEqual(o1.trip2Keys, o1.appliedSt.stopKeys);
  assert.equal(o1.trip2Legs, 4);

  assert.equal(o1.inFlightDuring.loading, true);
  assert.equal(o1.afterStopInFlight.suggest, undefined);
  assert.equal(o1.afterStopInFlight.loading, false);
  assert.equal(o1.trip3Count, 4);
  assertClean(h1);

  // 10B (R2-6): Completed AND in-flight Suggest from Stop 1 invalidated when arriving at Stop 2 (GZ)
  const h2 = createVM({ faction: 'Alliance', map: 0, x: A.IF.x, y: A.IF.y });
  h2.exec(`
    -- Part 1: Completed Suggest at Stop 1 -> Next -> arrive at GZ (Stop 2)
    Transit.RouteSheet.PlanTo(${luaVal(A.IF)}); __waitSheet()
    for _, stp in ipairs(${luaVal([A.GZ, A.TH, A.MH])}) do
      Transit.RouteSheet.AddStop(stp); __waitSheet()
    end
    __script(Transit.RouteSheet.FollowButton(), "OnClick"); __drain()
    for i = 1, 8 do __tick(0.05) end -- paused at Stop 1 (IF)
    Transit.RouteSheet.ShowTrip()
    __script(Transit.RouteSheet.SuggestButton(), "OnClick")
    __sugComp = __waitSheet()
    __script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp"); __drain()
    __mock.inst, __mock.px, __mock.py = ${A.GZ.map}, ${A.GZ.x}, ${A.GZ.y}
    for i = 1, 8 do __tick(0.05) end -- paused at Stop 2 (GZ)
    __atStop2Comp = Transit.RouteSheet.State()
    __script(Transit.RouteSheet.ApplySuggestButton(), "OnClick"); __drain()
    __tripComp = {
      idx = Transit.Nav.Trip().stopIdx,
      paused = Transit.Nav.Trip().pausedAtStop,
      stop2 = Transit.Nav.Trip().stops[2].key,
    }

    -- Part 2: In-flight Suggest at Stop 1 -> Next -> arrive at GZ (Stop 2) -> flush callback
    Transit.Nav.Stop(); __drain()
    __mock.inst, __mock.px, __mock.py = ${A.IF.map}, ${A.IF.x}, ${A.IF.y}
    Transit.RouteSheet.PlanTo(${luaVal(A.IF)}); __waitSheet()
    for _, stp in ipairs(${luaVal([A.GZ, A.TH, A.MH])}) do
      Transit.RouteSheet.AddStop(stp); __waitSheet()
    end
    __script(Transit.RouteSheet.FollowButton(), "OnClick"); __drain()
    for i = 1, 8 do __tick(0.05) end -- paused at Stop 1 (IF)
    Transit.RouteSheet.ShowTrip()
    local origPA = Transit.MultiRoute.PlanAsync
    local pending = {}
    Transit.MultiRoute.PlanAsync = function(stops, opts, cb)
      pending[#pending + 1] = { stops = stops, opts = opts, cb = cb }
    end
    __script(Transit.RouteSheet.SuggestButton(), "OnClick")
    __duringInFlight = Transit.RouteSheet.State()
    __script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp"); __drain()
    __mock.inst, __mock.px, __mock.py = ${A.GZ.map}, ${A.GZ.x}, ${A.GZ.y}
    for i = 1, 8 do __tick(0.05) end -- paused at Stop 2 (GZ)
    for _, job in ipairs(pending) do origPA(job.stops, job.opts, job.cb) end
    Transit.MultiRoute.PlanAsync = origPA
    __drain()
    __atStop2InFlight = Transit.RouteSheet.State()
    __script(Transit.RouteSheet.ApplySuggestButton(), "OnClick"); __drain()
    __tripInFlight = {
      idx = Transit.Nav.Trip().stopIdx,
      paused = Transit.Nav.Trip().pausedAtStop,
      stop2 = Transit.Nav.Trip().stops[2].key,
    }
  `);
  const o2 = h2.json(`{
    sugComp = __sugComp, atStop2Comp = __atStop2Comp, tripComp = __tripComp,
    duringInFlight = __duringInFlight, atStop2InFlight = __atStop2InFlight, tripInFlight = __tripInFlight
  }`);
  assert.ok(o2.sugComp.suggest && o2.sugComp.suggest.savedSeconds > 10);
  assert.equal(o2.atStop2Comp.suggest, undefined);
  assert.equal(o2.tripComp.idx, 2);
  assert.equal(o2.tripComp.paused, true);
  assert.equal(o2.tripComp.stop2, A.GZ.key);

  assert.equal(o2.duringInFlight.loading, true);
  assert.equal(o2.atStop2InFlight.suggest, undefined);
  assert.equal(o2.atStop2InFlight.loading, false);
  assert.equal(o2.tripInFlight.idx, 2);
  assert.equal(o2.tripInFlight.paused, true);
  assert.equal(o2.tripInFlight.stop2, A.GZ.key);
  assertClean(h2);
});

// ---------------------------------------------------------------------------------------------------------------
//  Migrated from e2e/tier2-boundaries F1 + F9 (WP-C3.3): single-stop slash / co-located / empty-palette and Suggest edge cases
// ---------------------------------------------------------------------------------------------------------------
{
  const { describe, before, beforeEach } = require('node:test');
  const { createE2ESession: createSession, FIXTURES, luaVal } = require('./session');
  const A = FIXTURES.ALLIANCE, H = FIXTURES.HORDE, S = FIXTURES.SETS;
  const approx = (actual, expected, tol = 2.0, label = 'value') => assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= tol, `${label}: expected ~${expected} (±${tol}), got ${actual}`);
  describe('Single-stop boundaries (F1)', () => {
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

  describe("Suggest order boundaries (F9)", () => {
    let s;
    before(() => { s = createSession({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' }); });
    beforeEach(() => { s.reset({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' }); });

    function loadA4() {
      s.assertExists('Transit.RouteSheet.AddStop', 'M3 RouteSheet.AddStop required');
      s.exec(`Transit.RouteSheet.PlanTo(${luaVal(S.A4.stops[0])})`);
      s.waitForSheet();
      for (let i = 1; i < S.A4.stops.length; i++) {
        s.exec(`Transit.RouteSheet.AddStop(${luaVal(S.A4.stops[i])})`);
        s.waitForSheet();
      }
    }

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
  });
}
