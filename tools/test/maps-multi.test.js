'use strict';
// tools/test/maps-multi.test.js - Unit & integration tests for Milestone M4:
//   1. Single-stop backward compatibility (MapLayer & PhoneMap: 0 numeric pins, Alt+Click PlanTo)
//   2. Multi-stop full path & numbered pins 1..N (MapLayer & PhoneMap)
//   3. Active leg highlight (effectiveAlpha >= 0.85), completed leg/pin dimming (<= 0.45),
//      upcoming medium alpha, and immediate redraw on "pause" / "step" / "refresh"
//   4. Cross-continent filtering & Hearthstone jump leg omission with destination pin kept
//   5. 6-stop line/dot caps (MapLayer <= 600 / <= 40, PhoneMap <= 320) with active leg preserved,
//      plus PhoneMap mapArt=false placeholder cleanup
//   6. Shift+Alt+Click (AddStop when present, fallback when absent, no IsShiftKeyDown failure when nil)
//   7. MapLayer signature() OnUpdate reactivity on _rev / stopIdx / pausedAtStop / polysByStop

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ROOT } = require('./lua-harness');
const { createSession, assertClean, luaVal, HAVE_IZEROTH, NO_IZEROTH } = require('./session');

// Transit's own textures (UI/Kit.lua K.MEDIA): no ../iZeroth needed.
const MEDIA = path.join(ROOT, 'Media');

// Optional host phone addon (IZEROTH_DIR, else ../iZeroth): loaded when present (phone mode off); MapLayer tests
// always run, the PhoneMap tests open the phone's map app and skip with a clear message when it is absent.
const H = {
  OG: { key: 'fp23', name: 'Orgrimmar', zone: 'Durotar', kind: 'Flight master', icon: 'feather', map: 1, x: 1677.6, y: -4315.7 },
  XR: { key: 'fp25', name: 'Crossroads', zone: 'The Barrens', kind: 'Flight master', icon: 'feather', map: 1, x: -441.8, y: -2596.1 },
  RA: { key: 'fp80', name: 'Ratchet', zone: 'The Barrens', kind: 'Flight master', icon: 'feather', map: 1, x: -894.6, y: -3773 },
  GZ: { key: 'fp40', name: 'Gadgetzan', zone: 'Tanaris', kind: 'Flight master', icon: 'feather', map: 1, x: -7048.9, y: -3780.4 },
  BB: { key: 'fp18', name: 'Booty Bay', zone: 'Stranglethorn', kind: 'Flight master', icon: 'feather', map: 0, x: -14444.3, y: 509.6 },
  UC: { key: 'fp11', name: 'Undercity', zone: 'Tirisfal', kind: 'Flight master', icon: 'feather', map: 0, x: 1568.6, y: 268 },
  TB: { key: 'fp22', name: 'Thunder Bluff', zone: 'Mulgore', kind: 'Flight master', icon: 'feather', map: 1, x: -1196.4, y: 27.6 },
  SG: { key: 'fp42', name: 'Camp Taurajo', zone: 'The Barrens', kind: 'Flight master', icon: 'feather', map: 1, x: -2383.5, y: -1957.6 },
  AS: { key: 'fp58', name: 'Zoram\'gar Outpost', zone: 'Ashenvale', kind: 'Flight master', icon: 'feather', map: 1, x: 3366.8, y: 985.3 },
};

const A = {
  SW: { key: 'fp2', name: 'Stormwind', zone: 'Elwynn', kind: 'Flight master', icon: 'feather', map: 0, x: -8835.7, y: 490.8 },
  IF: { key: 'fp6', name: 'Ironforge', zone: 'Dun Morogh', kind: 'Flight master', icon: 'feather', map: 0, x: -4821.8, y: -1155.4 },
  LS: { key: 'fp8', name: 'Thelsamar', zone: 'Loch Modan', kind: 'Flight master', icon: 'feather', map: 0, x: -5424.8, y: -2929.8 },
  MH: { key: 'fp7', name: 'Menethil Harbor', zone: 'Wetlands', kind: 'Flight master', icon: 'feather', map: 0, x: -3793.4, y: -782.4 },
  SH: { key: 'fp14', name: 'Southshore', zone: 'Hillsbrad', kind: 'Flight master', icon: 'feather', map: 0, x: -715.2, y: -512.1 },
  DG: { key: 'fp12', name: 'Darkshire', zone: 'Duskwood', kind: 'Flight master', icon: 'feather', map: 0, x: -10513.8, y: -1258.5 },
  BB: { key: 'fp19', name: 'Booty Bay', zone: 'Stranglethorn', kind: 'Flight master', icon: 'feather', map: 0, x: -14477.7, y: 464.5 },
  TH: { key: 'fp32', name: 'Theramore', zone: 'Dustwallow Marsh', kind: 'Flight master', icon: 'feather', map: 1, x: -3825.4, y: -4516.6 },
};

// Map-world session (session.js world 'maps': WorldMapFrame shown, uiMap rects / art / names) with every flight
// master known, hearthstone cooldown via __mock.hearthStart, and the continent-level GetBestMapForUnit.
function createMapVM(opts = {}) {
  return createSession({
    loadIZeroth: 'ifPresent',
    world: 'maps',
    faction: opts.faction || 'Horde',
    pos: { map: opts.map !== undefined ? opts.map : 1, x: opts.x !== undefined ? opts.x : H.OG.x, y: opts.y !== undefined ? opts.y : H.OG.y },
    bindLocation: opts.bindLocation || 'Orgrimmar',
    worldMap: { mapID: opts.worldMapID !== undefined ? opts.worldMapID : 1414, shown: opts.worldMapShown !== false },
    mapArt: opts.mapArt !== false,
    knownTaxi: 'graph',
    sliceMs: 250,
    pre: `
      __mock.knowGadgetzan = true
      __mock.hearthStart = ${opts.hearthReady ? 0 : 50}
      __mock.hearthDur = ${opts.hearthReady ? 0 : 3600}
      ${opts.omitShift ? 'IsShiftKeyDown = nil' : ''}
      C_Map.GetBestMapForUnit = function() if __mock.inst == 0 then return 1415 end return 1414 end
    `,
  });
}

test('1. Single-stop backward compatibility on MapLayer and PhoneMap', { skip: NO_IZEROTH }, () => {
  const h = createMapVM({ faction: 'Horde', map: 1, x: H.OG.x, y: H.OG.y, worldMapID: 1414 });
  h.exec(`
    iZeroth.SetMode(true)
    Transit.RouteSheet.PlanTo(${luaVal(H.GZ)})
    __drain()
    __script(Transit.RouteSheet.FollowButton(), "OnClick")
    __drain()
    Transit.MapLayer.Redraw()
    __script(iZeroth.AppButton("map"), "OnClick")
    __tick(0.2)
    Transit.PhoneMap.Load("continent")
    __tick(0.2)
    __ml = {
      stats = Transit.MapLayer.stats,
      lines = __inspectLines("maplayer"),
      pins = __inspectNumericPins("maplayer"),
    }
    __pm = {
      state = Transit.PhoneMap.State(),
      lines = __inspectLines("phonemap"),
      pins = __inspectNumericPins("phonemap"),
    }
  `);
  const out = h.json('{ ml = __ml, pm = __pm }');
  assert.ok(out.ml.stats.lines > 0 && out.ml.lines.length > 0, 'MapLayer draws single-stop lines');
  assert.equal(out.ml.pins.length, 0, 'MapLayer shows 0 numeric pins in single-stop mode');
  assert.ok(out.pm.state.dest && out.pm.state.lines > 0 && out.pm.lines.length > 0, 'PhoneMap draws single-stop route and dest pin');
  assert.equal(out.pm.state.pins, 0, 'PhoneMap State().pins is 0 in single-stop mode');
  assert.equal(out.pm.pins.length, 0, 'PhoneMap shows 0 numeric pins in single-stop mode');
  assertClean(h);
});

test('2. Multi-stop full path, numbered pins 1..N, active highlight, completed dimming, and pause/step/refresh events', { skip: NO_IZEROTH }, () => {
  const h = createMapVM({ faction: 'Horde', map: 1, x: H.OG.x, y: H.OG.y, worldMapID: 1414 });
  h.exec(`
    iZeroth.SetMode(true)
    __script(iZeroth.AppButton("map"), "OnClick")
    __tick(0.2)
    Transit.PhoneMap.Load("continent")
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ, H.RA])}, { mode = "ordered" }, function(p) __mp = p end)
    __drain()
    Transit.Nav.FollowMulti(__mp)
    __drain()
    __ml1 = { lines = __inspectLines("maplayer"), pins = __inspectNumericPins("maplayer"), state = Transit.MapLayer.State() }
    __pm1 = { lines = __inspectLines("phonemap"), pins = __inspectNumericPins("phonemap"), state = Transit.PhoneMap.State() }

    -- Arrive at stop 1 (fires "pause") -> step to stop 2 (fires "step" and "replan")
    __arriveAt(${luaVal(H.XR)})
    __mlPause = { pins = __inspectNumericPins("maplayer") }
    Transit.Nav.NextStop()
    __drain()
    -- No manual Redraw() call: event listeners must have updated both MapLayer and PhoneMap immediately
    __ml2 = { lines = __inspectLines("maplayer"), pins = __inspectNumericPins("maplayer") }
    __pm2 = { lines = __inspectLines("phonemap"), pins = __inspectNumericPins("phonemap"), state = Transit.PhoneMap.State() }

    -- Arrive at stop 2 and verify "refresh" triggers redraw
    __arriveAt(${luaVal(H.GZ)})
    Transit.Nav.Notify("refresh", Transit.Nav.Trip())
    __mlRefresh = { lines = __inspectLines("maplayer"), pins = __inspectNumericPins("maplayer") }
  `);
  const out = h.json('{ ml1 = __ml1, pm1 = __pm1, mlPause = __mlPause, ml2 = __ml2, pm2 = __pm2, mlRefresh = __mlRefresh }');

  // Stop 1 active
  assert.ok(out.ml1.lines.length > 0 && out.ml1.state.pins === 3);
  assert.ok(out.pm1.lines.length > 0 && out.pm1.state.pins === 3);
  assert.deepEqual(out.ml1.pins.map(p => p.text).sort(), ['1', '2', '3']);
  assert.deepEqual(out.pm1.pins.map(p => p.text).sort(), ['1', '2', '3']);
  assert.ok(out.ml1.pins.find(p => p.text === '1').effectiveAlpha >= 0.85);
  assert.ok(out.pm1.pins.find(p => p.text === '1').effectiveAlpha >= 0.85);

  // After NextStop() to stop 2: pin 1 dimmed <= 0.45, pin 2 highlighted >= 0.85, upcoming pin 3 medium, lines dimmed & highlighted
  for (const [label, snap] of [['MapLayer', out.ml2], ['PhoneMap', out.pm2]]) {
    const p1 = snap.pins.find(p => p.text === '1');
    const p2 = snap.pins.find(p => p.text === '2');
    const p3 = snap.pins.find(p => p.text === '3');
    assert.ok(p1 && p2 && p3, label + ' shows pins 1, 2, 3');
    assert.ok(p1.effectiveAlpha <= 0.45, `${label} completed pin 1 dimmed (${p1.effectiveAlpha})`);
    assert.ok(p2.effectiveAlpha >= 0.85, `${label} active pin 2 highlighted (${p2.effectiveAlpha})`);
    assert.ok(p3.effectiveAlpha > 0.45 && p3.effectiveAlpha < 0.85, `${label} upcoming pin 3 medium (${p3.effectiveAlpha})`);
    assert.ok(snap.lines.some(l => l.effectiveAlpha <= 0.45), `${label} has dimmed completed leg`);
    assert.ok(snap.lines.some(l => l.effectiveAlpha >= 0.85), `${label} has highlighted active leg`);
  }
  assert.equal(out.mlPause.pins.length, 3);
  assert.equal(out.mlRefresh.pins.length, 3);
  assertClean(h);
});

test('3. Cross-continent filtering and Hearthstone jump leg omission with destination pin rendered', () => {
  const h = createMapVM({
    faction: 'Horde',
    map: 1,
    x: H.OG.x,
    y: H.OG.y,
    bindLocation: 'Undercity',
    hearthReady: true,
    worldMapID: 1414,
  });
  h.exec(`
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.GZ, H.UC, H.BB])}, { mode = "ordered" }, function(p) __mp = p end)
    __drain()
    -- Confirm leg 2 uses hearthstone
    __hasHearth = false
    for _, l in ipairs(__mp.legs[2].it.legs) do
      if l.mode == "hearth" then __hasHearth = true end
    end
    Transit.Nav.FollowMulti(__mp)
    __drain()

    __mock.worldMapID = 1414
    Transit.MapLayer.Redraw()
    __kalPins = __inspectNumericPins("maplayer")
    __kalLines = __inspectLines("maplayer")

    __mock.worldMapID = 1415
    Transit.MapLayer.Redraw()
    __ekPins = __inspectNumericPins("maplayer")
    __ekLines = __inspectLines("maplayer")
  `);
  const out = h.json('{ hasHearth = __hasHearth, kalPins = __kalPins, kalLines = __kalLines, ekPins = __ekPins, ekLines = __ekLines }');
  assert.equal(out.hasHearth, true, 'GZ -> UC uses Hearthstone jump leg');
  assert.deepEqual(out.kalPins.map(p => p.text), ['1'], 'Kalimdor 1414 shows only stop 1');
  assert.deepEqual(out.ekPins.map(p => p.text).sort(), ['2', '3'], 'EK 1415 shows jump destination pin 2 and stop 3');
  assert.ok(out.kalLines.length > 0 && out.ekLines.length > 0, 'both continents render local non-jump legs');
  assertClean(h);
});

test('4. 6-stop line & dot caps (MapLayer <= 600/40, PhoneMap <= 320), active leg not truncated, and mapArt=false fallback', { skip: NO_IZEROTH }, () => {
  const h = createMapVM({ faction: 'Alliance', map: 0, x: A.SW.x, y: A.SW.y, worldMapID: 1415, mapArt: false });
  h.exec(`
    iZeroth.SetMode(true)
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([A.IF, A.LS, A.MH, A.SH, A.DG, A.BB])}, { mode = "ordered" }, function(p) __mp = p end)
    __drain()
    -- Inflate polys on legs 1..5 to stress MAX_LINES=600 / 320 and verify active leg 6 is still drawn!
    local dense = {}
    for i = 0, 260 do
      local f = i / 260
      dense[#dense + 1] = { x = ${A.IF.x} + (${A.LS.x} - ${A.IF.x}) * f, y = ${A.IF.y} + (${A.LS.y} - ${A.IF.y}) * f }
    end
    Transit.Nav.FollowMulti(__mp)
    __drain()
    local t = Transit.Nav.Trip()
    for k = 1, 5 do
      t.polysByStop[k] = { dense }
      if t.multi.legs[k].it and t.multi.legs[k].it.legs[1] then
        t.multi.legs[k].it.legs[1].mode = "walk"
      end
    end
    -- Advance to stop 6 so legs 1..5 are completed and leg 6 is active
    t.stopIdx = 6
    t.dest = t.stops[6]
    t.res = { best = t.multi.legs[6].it, alternatives = {} }
    t.polys = t.polysByStop[6]
    t._rev = (t._rev or 1) + 1
    Transit.MapLayer.Redraw()
    __ml = { stats = Transit.MapLayer.stats, lines = __inspectLines("maplayer"), pins = __inspectNumericPins("maplayer") }

    -- PhoneMap with mapArt = false
    __script(iZeroth.AppButton("map"), "OnClick")
    __tick(0.2)
    __pmNoArt = { state = Transit.PhoneMap.State(), pins = __inspectNumericPins("phonemap") }

    -- Enable mapArt and switch to continent
    __mock.mapArtEnabled = true
    Transit.PhoneMap.Load("continent")
    __tick(0.2)
    __pmArt = { state = Transit.PhoneMap.State(), lines = __inspectLines("phonemap"), pins = __inspectNumericPins("phonemap") }
  `);
  const out = h.json('{ ml = __ml, pmNoArt = __pmNoArt, pmArt = __pmArt }');
  assert.ok(out.ml.stats.lines > 0 && out.ml.stats.lines <= 600, `MapLayer lines ${out.ml.stats.lines} <= 600`);
  assert.ok(out.ml.stats.dots <= 40, `MapLayer dots ${out.ml.stats.dots} <= 40`);
  assert.equal(out.ml.pins.length, 6, 'all 6 numbered pins fit inside dot budget');
  assert.ok(out.ml.lines.some(l => l.effectiveAlpha >= 0.85), 'MapLayer active leg 6 is not truncated by dense legs 1..5');

  assert.equal(out.pmNoArt.state.placeholder, true);
  assert.equal(out.pmNoArt.state.lines, 0);
  assert.equal(out.pmNoArt.state.pins, 0);
  assert.equal(out.pmNoArt.pins.length, 0);

  assert.ok(out.pmArt.state.lines > 0 && out.pmArt.state.lines <= 320, `PhoneMap lines ${out.pmArt.state.lines} <= 320`);
  assert.ok(out.pmArt.lines.some(l => l.effectiveAlpha >= 0.85), 'PhoneMap active leg 6 is not truncated by dense legs 1..5');
  assert.equal(out.pmArt.pins.length, 6, 'PhoneMap renders all 6 numbered pins on continent view');
  assertClean(h);
});

test('5. Shift+Alt+Click calls AddStop when present, PlanTo without Shift, and falls back safely when AddStop or IsShiftKeyDown is absent', () => {
  // Part A: With AddStop present and IsShiftKeyDown defined
  const hA = createMapVM({ faction: 'Horde', map: 1, x: H.OG.x, y: H.OG.y, worldMapID: 1414 });
  hA.exec(`
    __calls = {}
    local origPlanTo = Transit.RouteSheet.PlanTo
    Transit.RouteSheet.PlanTo = function(entry, at)
      __calls[#__calls + 1] = { fn = "PlanTo", key = entry.key }
      return origPlanTo(entry, at)
    end
    Transit.RouteSheet.AddStop = function(entry, at)
      __calls[#__calls + 1] = { fn = "AddStop", key = entry.key }
    end

    -- Shift+Alt+Click on WorldMap
    __mock.alt = true
    __mock.shift = true
    __mock.mapCursorX, __mock.mapCursorY = 0.45, 0.55
    Transit.MapLayer.OnMapClick(WorldMapFrame.ScrollContainer, "LeftButton")

    -- Plain Alt+Click on WorldMap
    __mock.shift = false
    Transit.MapLayer.OnMapClick(WorldMapFrame.ScrollContainer, "LeftButton")

    -- PhoneMap Alt+Shift click via OnMouseUp (hosted phone only)
    if iZeroth then
      iZeroth.SetMode(true)
      __script(iZeroth.AppButton("map"), "OnClick")
      __tick(0.2)
      Transit.PhoneMap.Load("continent")
      __mock.shift = true
      local clip = Transit.PhoneMap.Clip()
      function GetCursorPosition() return 140, 480 end
      __script(clip, "OnMouseDown", "LeftButton")
      __script(clip, "OnMouseUp", "LeftButton")
    end
  `);
  const callsA = hA.json('__calls');
  assert.equal(callsA.length, HAVE_IZEROTH ? 3 : 2);
  assert.equal(callsA[0].fn, 'AddStop');
  assert.equal(callsA[1].fn, 'PlanTo');
  if (HAVE_IZEROTH) assert.equal(callsA[2].fn, 'AddStop');
  else console.log('# note: PhoneMap Shift+Alt part skipped - ' + NO_IZEROTH);
  assertClean(hA);

  // Part B: With IsShiftKeyDown == nil AND RouteSheet.AddStop == nil (no Transit.failures!)
  const hB = createMapVM({ faction: 'Horde', map: 1, x: H.OG.x, y: H.OG.y, worldMapID: 1414, omitShift: true });
  hB.exec(`
    __callsB = {}
    local origPlanTo = Transit.RouteSheet.PlanTo
    Transit.RouteSheet.PlanTo = function(entry, at)
      __callsB[#__callsB + 1] = { fn = "PlanTo", key = entry.key }
      return origPlanTo(entry, at)
    end
    Transit.RouteSheet.AddStop = nil
    __mock.alt = true
    Transit.MapLayer.OnMapClick(WorldMapFrame.ScrollContainer, "LeftButton")
  `);
  const callsB = hB.json('__callsB');
  assert.equal(callsB.length, 1);
  assert.equal(callsB[0].fn, 'PlanTo');
  assertClean(hB);
});

test('6. MapLayer signature() triggers OnUpdate redraw when _rev / stopIdx / pausedAtStop / polysByStop change', () => {
  const h = createMapVM({ faction: 'Horde', map: 1, x: H.OG.x, y: H.OG.y, worldMapID: 1414 });
  h.exec(`
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ, H.RA])}, { mode = "ordered" }, function(p) __mp = p end)
    __drain()
    Transit.Nav.FollowMulti(__mp)
    __drain()
    __tick(0.25)
    __p1 = __inspectNumericPins("maplayer")
    local t = Transit.Nav.Trip()
    -- Mutate trip fields directly (without firing Nav event) and rely solely on OnUpdate signature() diff
    t.stopIdx = 2
    t.pausedAtStop = true
    t.dest = t.stops[2]
    t.res = { best = t.multi.legs[2].it, alternatives = {} }
    t.polys = t.polysByStop[2]
    t._rev = (t._rev or 1) + 1
    __tick(0.25)
    __p2 = __inspectNumericPins("maplayer")
  `);
  const out = h.json('{ p1 = __p1, p2 = __p2 }');
  assert.ok(out.p1.find(p => p.text === '1').effectiveAlpha >= 0.85);
  assert.ok(out.p2.find(p => p.text === '1').effectiveAlpha <= 0.45, 'OnUpdate signature() caught _rev/stopIdx change');
  assert.ok(out.p2.find(p => p.text === '2').effectiveAlpha >= 0.85);
  assertClean(h);
});

test('7. Media TGA check: every media name used by MapLayer and PhoneMap (when hosted) exists', () => {
  const h = createMapVM();
  h.exec(`
    if iZeroth then iZeroth.SetMode(true) end
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ])}, { mode = "ordered" }, function(p) __mp = p end)
    __drain()
    Transit.Nav.FollowMulti(__mp)
    __drain()
    Transit.MapLayer.Redraw()
    if iZeroth then
      __script(iZeroth.AppButton("map"), "OnClick")
      __tick(0.2)
      Transit.PhoneMap.Load("continent")
    end
    local used = {}
    for k in pairs(Transit.Kit.used) do used[#used + 1] = k end
    __used = used
  `);
  const used = h.json('__used');
  assert.ok(used.length > 0);
  for (const name of used) {
    assert.ok(fs.existsSync(path.join(MEDIA, name + '.tga')), 'missing Media/' + name + '.tga');
  }
  assertClean(h);
});

test('8. MapLayer sparse-pin cleanup when stop 1 is off-continent across Stop, UpdateMultiStops shrink, continent switch, and single-stop PlanTo', () => {
  const h = createMapVM({
    faction: 'Horde',
    map: 1,
    x: H.OG.x,
    y: H.OG.y,
    bindLocation: 'Undercity',
    hearthReady: true,
    worldMapID: 1415,
  });
  h.exec(`
    if iZeroth then iZeroth.SetMode(true) end
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.GZ, H.UC, H.BB])}, { mode = "ordered" }, function(p) __mp = p end)
    __drain()

    -- Draw on EK (1415): stop 1 (GZ) is off-continent, stops 2 & 3 (UC, BB) are visible
    Transit.Nav.FollowMulti(__mp)
    __drain()
    Transit.MapLayer.Redraw()
    __ekInit = __inspectNumericPins("maplayer")

    -- (1) Nav.Stop()
    Transit.Nav.Stop()
    Transit.MapLayer.Redraw()
    __afterStop = __inspectNumericPins("maplayer")

    -- Re-draw sparse pins 2,3 on EK -> (2) UpdateMultiStops shrink to 1 stop
    Transit.Nav.FollowMulti(__mp)
    __drain()
    Transit.MapLayer.Redraw()
    __ekBeforeShrink = __inspectNumericPins("maplayer")
    Transit.Nav.UpdateMultiStops({ ${luaVal(H.GZ)} })
    __drain()
    Transit.MapLayer.Redraw()
    __afterShrink = __inspectNumericPins("maplayer")

    -- Re-draw sparse pins 2,3 on EK -> (3) switch worldMapID to Kalimdor (1414)
    Transit.Nav.FollowMulti(__mp)
    __drain()
    Transit.MapLayer.Redraw()
    __ekBeforeSwitch = __inspectNumericPins("maplayer")
    __mock.worldMapID = 1414
    Transit.MapLayer.Redraw()
    __afterSwitchKal = __inspectNumericPins("maplayer")

    -- Switch back to EK (sparse pins 2,3) -> (4) single-stop PlanTo + Follow
    __mock.worldMapID = 1415
    Transit.MapLayer.Redraw()
    __ekBeforePlanTo = __inspectNumericPins("maplayer")
    Transit.RouteSheet.PlanTo(${luaVal(H.OG)})
    __drain()
    __script(Transit.RouteSheet.FollowButton(), "OnClick")
    __drain()
    Transit.MapLayer.Redraw()
    __afterPlanTo = __inspectNumericPins("maplayer")
  `);
  const out = h.json('{ ekInit = __ekInit, afterStop = __afterStop, ekBeforeShrink = __ekBeforeShrink, afterShrink = __afterShrink, ekBeforeSwitch = __ekBeforeSwitch, afterSwitchKal = __afterSwitchKal, ekBeforePlanTo = __ekBeforePlanTo, afterPlanTo = __afterPlanTo }');
  assert.deepEqual(out.ekInit.map(p => p.text).sort(), ['2', '3']);
  assert.equal(out.afterStop.length, 0, 'Nav.Stop() hides sparse pins 2,3');
  assert.deepEqual(out.ekBeforeShrink.map(p => p.text).sort(), ['2', '3']);
  assert.equal(out.afterShrink.length, 0, 'UpdateMultiStops shrink to 1 hides sparse pins 2,3');
  assert.deepEqual(out.ekBeforeSwitch.map(p => p.text).sort(), ['2', '3']);
  assert.deepEqual(out.afterSwitchKal.map(p => p.text), ['1'], 'switching to Kalimdor shows only pin 1 and no stale pins 2,3');
  assert.deepEqual(out.ekBeforePlanTo.map(p => p.text).sort(), ['2', '3']);
  assert.equal(out.afterPlanTo.length, 0, 'single-stop PlanTo hides sparse pins 2,3');
  assertClean(h);
});

test('9. PhoneMap sparse-pin cleanup in zone view when stop 1 is out of bounds across Nav.Stop() and mapArt=false placeholder', { skip: NO_IZEROTH }, () => {
  const h = createMapVM({ faction: 'Horde', map: 1, x: H.OG.x, y: H.OG.y, worldMapID: 1414 });
  h.exec(`
    C_Map.GetBestMapForUnit = function() return 1411 end
    iZeroth.SetMode(true)
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.GZ, H.OG, H.XR])}, { mode = "ordered" }, function(p) __mp = p end)
    __drain()

    Transit.Nav.FollowMulti(__mp)
    __drain()
    __script(iZeroth.AppButton("map"), "OnClick")
    __tick(0.2)
    Transit.PhoneMap.Load("zone")
    __tick(0.2)
    __zoneInit = { state = Transit.PhoneMap.State(), pins = __inspectNumericPins("phonemap") }

    -- (1) Nav.Stop()
    Transit.Nav.Stop()
    __tick(0.2)
    __afterStop = { state = Transit.PhoneMap.State(), pins = __inspectNumericPins("phonemap") }

    -- Re-draw sparse pins 2,3 in zone view -> (2) mapArt = false Load("zone") placeholder
    Transit.Nav.FollowMulti(__mp)
    __drain()
    __tick(0.2)
    __zoneBeforeNoArt = __inspectNumericPins("phonemap")
    __mock.mapArtEnabled = false
    Transit.PhoneMap.Load("zone")
    __tick(0.2)
    __afterNoArt = { state = Transit.PhoneMap.State(), pins = __inspectNumericPins("phonemap") }
  `);
  const out = h.json('{ zoneInit = __zoneInit, afterStop = __afterStop, zoneBeforeNoArt = __zoneBeforeNoArt, afterNoArt = __afterNoArt }');
  assert.deepEqual(out.zoneInit.pins.map(p => p.text).sort(), ['2', '3']);
  assert.equal(out.zoneInit.state.pins, 2);
  assert.equal(out.afterStop.pins.length, 0, 'Nav.Stop() hides sparse PhoneMap pins 2,3');
  assert.equal(out.afterStop.state.pins, 0);
  assert.deepEqual(out.zoneBeforeNoArt.map(p => p.text).sort(), ['2', '3']);
  assert.equal(out.afterNoArt.state.placeholder, true);
  assert.equal(out.afterNoArt.state.pins, 0);
  assert.equal(out.afterNoArt.pins.length, 0, 'mapArt=false Load("zone") hides sparse PhoneMap pins 2,3');
  assertClean(h);
});

test('10. MapLayer signature() includes IsShown() so hidden-to-shown Show() triggers redraw on next tick', () => {
  const h = createMapVM({ faction: 'Horde', map: 1, x: H.OG.x, y: H.OG.y, worldMapID: 1414, worldMapShown: false });
  h.exec(`
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ, H.RA])}, { mode = "ordered" }, function(p) __mp = p end)
    __drain()
    WorldMapFrame:Hide()
    Transit.Nav.FollowMulti(__mp)
    __drain()
    __tick(0.25)
    __whileHidden = { stats = Transit.MapLayer.State(), lines = __inspectLines("maplayer"), pins = __inspectNumericPins("maplayer") }
    WorldMapFrame:Show()
    __tick(0.25)
    __afterShow = { stats = Transit.MapLayer.State(), lines = __inspectLines("maplayer"), pins = __inspectNumericPins("maplayer") }
  `);
  const out = h.json('{ whileHidden = __whileHidden, afterShow = __afterShow }');
  assert.equal(out.whileHidden.stats.lines, 0);
  assert.equal(out.whileHidden.stats.pins, 0);
  assert.ok(out.afterShow.stats.lines > 0 && out.afterShow.lines.length > 0, 'MapLayer draws lines after Show()');
  assert.ok(out.afterShow.stats.pins > 0 && out.afterShow.pins.length === 3, 'MapLayer draws all 3 pins after Show()');
  assertClean(h);
});

// ---------------------------------------------------------------------------------------------------------------
//  Migrated from e2e/tier2-boundaries F11 (WP-C3.3): continent filter on a 4-stop chain, Shift+Alt+Click at the cap, jump-leg omission
// ---------------------------------------------------------------------------------------------------------------
{
  const { describe, before, beforeEach } = require('node:test');
  const { createE2ESession: createSession, FIXTURES, luaVal } = require('./session');
  const A = FIXTURES.ALLIANCE, H = FIXTURES.HORDE, S = FIXTURES.SETS;
  const approx = (actual, expected, tol = 2.0, label = 'value') => assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= tol, `${label}: expected ~${expected} (±${tol}), got ${actual}`);
  const { NO_IZEROTH } = require('./session');
  describe('MapLayer / PhoneMap boundaries (F11)', () => {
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

    test('T2-F11-06: Hearth/Teleport jump legs omitted from map polylines while numbered pins still appear', { skip: NO_IZEROTH }, () => {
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
}
