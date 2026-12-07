'use strict';
// tools/test/nav-pill-multi.test.js - Unit & integration tests for Milestone M2:
//   1. Single-stop backward compatibility (Nav.Trip().stops == nil, Pill.State() unchanged)
//   2. Multi-stop Nav.FollowMulti & Nav.Follow(..., { multi }) state + polysByStop + "polys"
//   3. Active-leg-only replan() preserving multi.legs[k] for k ~= stopIdx
//   4. En-route Pill 1/N display & NextButton hidden
//   5. Intermediate pause (15.1 vs 15.0 yd) + Pill waiting-at-stop UI & no replan while paused
//   6. Nav.NextStop() & Pill.NextButton() progression + final arrival + close button
//   7. Quiet auto-refresh while paused (nextDep-5, 30s elapsed, >60 yd move, Mode 2 + fixedEnd)
//   8. Nav.UpdateMultiStops & Corpse multi-stop preserve/resume
//   9. Zero Lua errors & TGA media integrity

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ROOT } = require('./lua-harness');
const { createSession, assertClean, luaVal } = require('./session');

const MEDIA = path.join(ROOT, 'Media');

const H = {
  OG: { key: 'fp23', name: 'Orgrimmar', zone: 'Durotar', kind: 'Flight master', icon: 'feather', map: 1, x: 1677.6, y: -4315.7 },
  XR: { key: 'fp25', name: 'Crossroads', zone: 'The Barrens', kind: 'Flight master', icon: 'feather', map: 1, x: -441.8, y: -2596.1 },
  RA: { key: 'fp80', name: 'Ratchet', zone: 'The Barrens', kind: 'Flight master', icon: 'feather', map: 1, x: -894.6, y: -3773 },
  GZ: { key: 'fp40', name: 'Gadgetzan', zone: 'Tanaris', kind: 'Flight master', icon: 'feather', map: 1, x: -7048.9, y: -3780.4 },
  BB: { key: 'fp18', name: 'Booty Bay', zone: 'Stranglethorn', kind: 'Flight master', icon: 'feather', map: 0, x: -14444.3, y: 509.6 },
  UC: { key: 'fp11', name: 'Undercity', zone: 'Tirisfal', kind: 'Flight master', icon: 'feather', map: 0, x: 1568.6, y: 268 },
};

const A = {
  IF: { key: 'fp6', name: 'Ironforge', zone: 'Dun Morogh', kind: 'Flight master', icon: 'feather', map: 0, x: -4821.8, y: -1155.4 },
  MH_DOCK: { key: 'dk:MH_TH:1', name: 'Menethil Harbor to Theramore Isle', zone: 'Wetlands', kind: 'Boat', icon: 'boat', map: 0, x: -3898.2, y: -598.6 },
  TH: { key: 'fp32', name: 'Theramore', zone: 'Dustwallow Marsh', kind: 'Flight master', icon: 'feather', map: 1, x: -3825.4, y: -4516.6 },
};

// Standalone session with every flight master known; the corpse sits wherever __mock.corpse says (the corpse
// lookup maps any uiMap position onto it while a ghost).
function createVM(opts = {}) {
  return createSession({
    faction: opts.faction || 'Horde',
    pos: { map: opts.map !== undefined ? opts.map : 1, x: opts.x !== undefined ? opts.x : H.OG.x, y: opts.y !== undefined ? opts.y : H.OG.y },
    bindLocation: opts.bindLocation || 'Orgrimmar',
    knownTaxi: 'graph',
    sliceMs: 250,
    pre: `
      __mock.knowGadgetzan = true
      __mock.hearthStart = ${opts.hearthReady ? 0 : 50}
      __mock.hearthDur = ${opts.hearthReady ? 0 : 3600}
      C_DeathInfo.GetCorpseMapPosition = function()
        if not __mock.corpse then return nil end
        return CreateVector2D(0.5, 0.5)
      end
      local origWorldPos = C_Map.GetWorldPosFromMapPos
      C_Map.GetWorldPosFromMapPos = function(id, pos)
        if __mock.ghost and __mock.corpse and pos then
          return __mock.corpse.map, CreateVector2D(__mock.corpse.x, __mock.corpse.y)
        end
        return origWorldPos(id, pos)
      end
    `,
  });
}

test('1. Single-stop backward compatibility (Nav.Trip().stops == nil, Pill unchanged)', () => {
  const h = createVM();
  h.exec(`
    SlashCmdList.TRANSIT("")
    for i = 1, 3 do __tick(0.05) end
    local eb = Transit.Palette.Edit()
    eb:SetText("gadg"); __script(eb, "OnTextChanged", true)
    __script(eb, "OnEnterPressed")
    __drain()
    __script(Transit.RouteSheet.FollowButton(), "OnClick")
    __drain()
    __advance(0.3)
    __p1 = Transit.Pill.State()
    __next1 = Transit.Pill.NextButton():IsShown()
    __hasStops = Transit.Nav.Trip().stops ~= nil
    __advance(2.0)
    __p2 = Transit.Pill.State()
    local d = Transit.Nav.Trip().dest
    __arriveAt(d, 0)
    __arrived = Transit.Pill.State()
    __advance(4.5)
    __after = Transit.Pill.State()
  `);
  const out = h.json('{ hasStops = __hasStops, p1 = __p1, p2 = __p2, next1 = __next1, arrived = __arrived, after = __after }');
  assert.equal(out.hasStops, false);
  assert.equal(out.p1.shown, true);
  assert.equal(out.p1.stopCount, undefined);
  assert.equal(out.p1.stopIdx, undefined);
  assert.equal(out.p1.pausedAtStop, undefined);
  assert.equal(out.p1.nextText, undefined);
  assert.doesNotMatch(out.p1.line1 || '', /\b1\/\d+\b/);
  assert.equal(out.next1, false);
  assert.ok(out.p2.ringLeft < out.p1.ringLeft, 'countdown ring ticks down');
  assert.equal(out.arrived.line1, 'You have arrived');
  assert.equal(out.after.shown, false);
  assertClean(h);
});

test('2. Nav.FollowMulti & Nav.Follow(opts.multi) state + polysByStop + "polys"', () => {
  const h = createVM();
  h.exec(`
    __polysCount = 0
    Transit.Nav.On(function(ev) if ev == "polys" then __polysCount = __polysCount + 1 end end)
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ, H.BB])}, { mode = "ordered", fixedEnd = true }, function(p) __mp = p end)
    __drain()
    Transit.Nav.FollowMulti(__mp)
    __drain()
    local t = Transit.Nav.Trip()
    __outA = {
      nStops = t.stops and #t.stops,
      stopIdx = t.stopIdx,
      mode = t.mode,
      fixedEnd = t.fixedEnd,
      pausedAtStop = t.pausedAtStop,
      destKey = t.dest and t.dest.key,
      s1Key = t.stops[1].key,
      nLegs = t.multi and #t.multi.legs,
      p1 = t.polysByStop and t.polysByStop[1] ~= nil,
      p2 = t.polysByStop and t.polysByStop[2] ~= nil,
      p3 = t.polysByStop and t.polysByStop[3] ~= nil,
      polysCount = __polysCount,
    }
    Transit.Nav.Stop()
    local leg1 = __mp.legs[1]
    Transit.Nav.Follow(__mp.stops[1], { best = leg1.it, alternatives = {} }, 1, leg1.ctx, {
      multi = __mp, stops = __mp.stops, mode = "ordered", fixedEnd = true
    })
    __drain()
    local t2 = Transit.Nav.Trip()
    __outB = { nStops = t2.stops and #t2.stops, stopIdx = t2.stopIdx, mode = t2.mode, fixedEnd = t2.fixedEnd }
  `);
  const outA = h.json('__outA');
  const outB = h.json('__outB');
  assert.equal(outA.nStops, 3);
  assert.equal(outA.stopIdx, 1);
  assert.equal(outA.mode, 'ordered');
  assert.equal(outA.fixedEnd, true);
  assert.equal(outA.pausedAtStop, false);
  assert.equal(outA.destKey, outA.s1Key);
  assert.equal(outA.nLegs, 3);
  assert.ok(outA.p1 && outA.p2 && outA.p3, 'polysByStop populated for all 3 stops');
  assert.ok(outA.polysCount >= 1);
  assert.equal(outB.nStops, 3);
  assert.equal(outB.stopIdx, 1);
  assert.equal(outB.mode, 'ordered');
  assert.equal(outB.fixedEnd, true);
  assertClean(h);
});

test('3. Active-leg-only replan() updates only multi.legs[stopIdx]', () => {
  const h = createVM();
  h.exec(`
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ, H.BB])}, { mode = "ordered", fixedEnd = false }, function(p) __mp = p end)
    __drain()
    Transit.Nav.FollowMulti(__mp)
    __drain()
    local t = Transit.Nav.Trip()
    __b = { l1 = t.multi.legs[1].seconds, l2 = t.multi.legs[2].seconds, l3 = t.multi.legs[3].seconds }
    __mock.inst, __mock.px, __mock.py = 1, -200, -2596.1
    __advance(31)
    __drain()
    __a1 = { l1 = t.multi.legs[1].seconds, l2 = t.multi.legs[2].seconds, l3 = t.multi.legs[3].seconds, res = t.res.best.seconds }
    __arriveAt(${luaVal(H.XR)}, 0)
    Transit.Nav.NextStop()
    __drain()
    __b2 = { l1 = t.multi.legs[1].seconds, l2 = t.multi.legs[2].seconds, l3 = t.multi.legs[3].seconds }
    __mock.inst, __mock.px, __mock.py = 1, ${H.GZ.x} + 220, ${H.GZ.y}
    __advance(31)
    __drain()
    __a2 = { l1 = t.multi.legs[1].seconds, l2 = t.multi.legs[2].seconds, l3 = t.multi.legs[3].seconds }
  `);
  const out = h.json('{ b = __b, a1 = __a1, b2 = __b2, a2 = __a2 }');
  assert.notEqual(out.a1.l1, out.b.l1);
  assert.ok(Math.abs(out.a1.res - out.a1.l1) < 1e-3);
  assert.equal(out.a1.l2, out.b.l2);
  assert.equal(out.a1.l3, out.b.l3);
  assert.equal(out.a2.l1, out.b2.l1);
  assert.notEqual(out.a2.l2, out.b2.l2);
  assert.equal(out.a2.l3, out.b2.l3);
  assertClean(h);
});

test('4. En-route Pill 1/N display and NextButton hidden', () => {
  const h = createVM();
  h.exec(`
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ, H.BB])}, { mode = "ordered" }, function(p) __mp = p end)
    __drain()
    Transit.Nav.FollowMulti(__mp)
    __advance(0.3)
    __p1 = Transit.Pill.State()
    __nb1 = Transit.Pill.NextButton():IsShown()
    __advance(2.0)
    __p2 = Transit.Pill.State()
  `);
  const out = h.json('{ p1 = __p1, p2 = __p2, nb1 = __nb1 }');
  assert.equal(out.p1.shown, true);
  assert.equal(out.p1.stopIdx, 1);
  assert.equal(out.p1.stopCount, 3);
  assert.equal(out.p1.pausedAtStop, false);
  assert.equal(out.p1.nextText, undefined);
  assert.match(out.p1.line1, /^1\/3 · /);
  assert.equal(out.nb1, false);
  assert.ok(out.p2.ringLeft < out.p1.ringLeft);
  assertClean(h);
});

test('5. Intermediate pause (15.1 vs 15.0 yd), Pill waiting UI, SetMaxLines(1), and no replan while paused', () => {
  const h = createVM();
  const longStop = { key: 'pt:long', name: 'Gadgetzan Long Pier Observation Deck Dockside', map: 1, x: H.GZ.x, y: H.GZ.y };
  h.exec(`
    __evs = {}
    Transit.Nav.On(function(ev) __evs[#__evs + 1] = ev end)
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.XR, longStop, H.BB])}, { mode = "ordered" }, function(p) __mp = p end)
    __drain()
    Transit.Nav.FollowMulti(__mp)
    __drain()
    __arriveAt(${luaVal(H.XR)}, 15.1)
    __before = { paused = Transit.Nav.Trip().pausedAtStop }
    __evs = {}
    __arriveAt(${luaVal(H.XR)}, 15.0)
    __pausedOut = {
      paused = Transit.Nav.Trip().pausedAtStop,
      spirit = Transit.Spirit.IsActive(),
      evs = __evs,
      pill = Transit.Pill.State(),
      nbShown = Transit.Pill.NextButton():IsShown(),
      lastRefresh = Transit.Nav.Trip().lastRefresh,
      pausePos = Transit.Nav.Trip().pausePos,
      maxLinesOk = (function()
        for _, fs in ipairs(__mock.fontStrings) do
          if fs.__parent == TransitPill and fs.__maxLines == 1 then return true end
        end
        return false
      end)(),
    }
    __replanCount = 0
    Transit.Nav.On(function(ev) if ev == "replan" then __replanCount = __replanCount + 1 end end)
    __advance(31)
    __drain()
    __afterIdle = { replanCount = __replanCount, spirit = Transit.Spirit.IsActive(), paused = Transit.Nav.Trip().pausedAtStop }
  `);
  const out = h.json('{ before = __before, paused = __pausedOut, afterIdle = __afterIdle }');
  assert.equal(out.before.paused, false);
  assert.equal(out.paused.paused, true);
  assert.equal(out.paused.spirit, false);
  assert.ok(out.paused.evs.includes('pause'));
  assert.ok(!out.paused.evs.includes('arrived'));
  assert.ok(out.paused.lastRefresh > 0);
  assert.ok(out.paused.pausePos && out.paused.pausePos.map === 1);
  assert.equal(out.paused.nbShown, true);
  assert.equal(out.paused.pill.pausedAtStop, true);
  assert.equal(out.paused.pill.stopIdx, 1);
  assert.equal(out.paused.pill.stopCount, 3);
  assert.match(out.paused.pill.nextText, /Gadgetzan Long Pier/);
  assert.match(out.paused.pill.line1, /^1\/3 · Next:/);
  assert.ok(out.paused.pill.line2 && out.paused.pill.line2.length > 0);
  assert.equal(out.paused.maxLinesOk, true);
  assert.equal(out.afterIdle.replanCount, 0);
  assert.equal(out.afterIdle.spirit, false);
  assert.equal(out.afterIdle.paused, true);
  assertClean(h);
});

test('6. Nav.NextStop() & Pill.NextButton() progression, final arrival, and close button', () => {
  const h = createVM();
  h.exec(`
    __evs = {}
    Transit.Nav.On(function(ev) __evs[#__evs + 1] = ev end)
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ, H.BB])}, { mode = "ordered" }, function(p) __mp = p end)
    __drain()
    Transit.Nav.FollowMulti(__mp)
    __noopRes = Transit.Nav.NextStop()
    __noopIdx = Transit.Nav.Trip().stopIdx
    __arriveAt(${luaVal(H.XR)}, 0)
    __evs = {}
    __script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")
    __drain()
    __advance(0.3)
    __step2 = {
      idx = Transit.Nav.Trip().stopIdx,
      paused = Transit.Nav.Trip().pausedAtStop,
      evs = __evs,
      pill = Transit.Pill.State(),
      nbShown = Transit.Pill.NextButton():IsShown(),
    }
    __arriveAt(${luaVal(H.GZ)}, 0)
    __script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")
    __drain()
    __evs = {}
    __arriveAt(${luaVal(H.BB)}, 0)
    __final = {
      evs = __evs,
      hasTrip = Transit.Nav.Trip() ~= nil,
      pill = Transit.Pill.State(),
      nbShown = Transit.Pill.NextButton():IsShown(),
    }
    __advance(4.5)
    __afterFade = Transit.Pill.IsShown()

    -- Close button while paused stops entire multi-stop trip
    Transit.Nav.FollowMulti(__mp)
    __arriveAt(${luaVal(H.XR)}, 0)
    __script(Transit.Pill.CloseButton(), "OnClick")
    __advance(0.3)
    __afterClose = { hasTrip = Transit.Nav.Trip() ~= nil, shown = Transit.Pill.IsShown(), nbShown = Transit.Pill.NextButton():IsShown() }
  `);
  const out = h.json('{ noopRes = __noopRes, noopIdx = __noopIdx, step2 = __step2, final = __final, afterFade = __afterFade, afterClose = __afterClose }');
  assert.equal(out.noopRes, false);
  assert.equal(out.noopIdx, 1);
  assert.equal(out.step2.idx, 2);
  assert.equal(out.step2.paused, false);
  assert.ok(out.step2.evs.includes('step'));
  assert.equal(out.step2.nbShown, false);
  assert.match(out.step2.pill.line1, /^2\/3 · /);
  assert.ok(out.final.evs.includes('arrived'));
  assert.equal(out.final.hasTrip, false);
  assert.equal(out.final.pill.line1, 'You have arrived');
  assert.equal(out.final.nbShown, false);
  assert.equal(out.afterFade, false);
  assert.equal(out.afterClose.hasTrip, false);
  assert.equal(out.afterClose.shown, false);
  assert.equal(out.afterClose.nbShown, false);
  assertClean(h);
});

test('7. Quiet auto-refresh while paused (all 3 triggers + no spam + Mode 2 & fixedEnd)', () => {
  // Part A: Trigger (a) nextDep - 5, no spam, Trigger (b) 30s, Trigger (c) >60 yd, quiet event contract
  const hA = createVM({ faction: 'Alliance', map: 0, x: A.IF.x, y: A.IF.y });
  hA.exec(`
    local t0 = Transit.State.Now()
    Transit.Clock.Calibrate("MH_TH", t0 - 50, 5.5, "ride", nil, t0)
    Transit.State.Epochs(t0)
    __f7p = nil
    Transit.MultiRoute.PlanAsync(${luaVal([A.MH_DOCK, A.TH])}, { mode = "ordered" }, function(p) __f7p = p end)
    __drain()
    Transit.Nav.FollowMulti(__f7p)
    __arriveAt(${luaVal(A.MH_DOCK)}, 0)
    local tPause = Transit.State.Now()
    Transit.Clock.Calibrate("MH_TH", tPause - 50, 5.5, "ride", nil, tPause)
    Transit.State.Epochs(tPause)
    local t = Transit.Nav.Trip()
    for _, l in ipairs(t.multi.legs[2].it.legs) do
      if l.mode == "boat" then l.depart = tPause; l.wait = 10; l.estimatedWait = nil end
    end
    __qEvs = {}
    Transit.Nav.On(function(ev) __qEvs[#__qEvs + 1] = ev end)
    __lr0 = t.lastRefresh
    __advance(4.9) -- nextDep - 5.1
    __lrPre = t.lastRefresh
    __advance(0.2) -- >= nextDep - 5.0
    __drain()
    __lrA = t.lastRefresh
    __arrA = t.multi.legs[2].arrive
    __advance(5.0) -- no spam
    __lrNoSpam = t.lastRefresh

    -- Trigger (b): 29.8s from lrA (note 5.0 already elapsed -> +24.8 = 29.8) -> no, +0.4 = 30.2 -> fires
    __advance(24.8)
    __lrPreB = t.lastRefresh
    __advance(0.4)
    __drain()
    __lrB = t.lastRefresh

    -- Trigger (c): 60.0 yd no, 60.1 yd yes
    local p0 = t.pausePos
    __mock.px = p0.x + 60.0
    __advance(0.3)
    __lrPreC = t.lastRefresh
    __mock.px = p0.x + 60.1
    __advance(0.3)
    __drain()
    __lrC = t.lastRefresh
    __finalState = {
      paused = t.pausedAtStop,
      spirit = Transit.Spirit.IsActive(),
      pausePosX = t.pausePos.x,
      expectedX = p0.x + 60.1,
      tPause = tPause,
      qEvs = __qEvs,
    }
  `);
  const oA = hA.json('{ lr0 = __lr0, lrPre = __lrPre, lrA = __lrA, arrA = __arrA, lrNoSpam = __lrNoSpam, lrPreB = __lrPreB, lrB = __lrB, lrPreC = __lrPreC, lrC = __lrC, s = __finalState }');
  assert.equal(oA.lrPre, oA.lr0);
  assert.ok(oA.lrA > oA.lr0);
  assert.ok(oA.arrA > oA.s.tPause + 300);
  assert.equal(oA.lrNoSpam, oA.lrA);
  assert.equal(oA.lrPreB, oA.lrA);
  // Allow 1e-5s tolerance for Core/Main.lua's +1e-6s due check and State.TickClock() IEEE-754 ULP drift (~2.4e-7s at 1.7e9).
  assert.ok(oA.lrB >= oA.lrA + 30.0 - 1e-5);
  assert.equal(oA.lrPreC, oA.lrB);
  assert.ok(oA.lrC > oA.lrB);
  assert.ok(Math.abs(oA.s.pausePosX - oA.s.expectedX) < 0.01);
  assert.equal(oA.s.paused, true);
  assert.equal(oA.s.spirit, false);
  assert.ok(oA.s.qEvs.includes('refresh'));
  for (const bad of ['start', 'stop', 'arrived', 'replan']) {
    assert.ok(!oA.s.qEvs.includes(bad), 'quiet refresh must not emit ' + bad);
  }
  assertClean(hA);

  // Part B: Mode 2 ("fastest") re-check with fixedEnd=false and fixedEnd=true
  for (const fixedEnd of [false, true]) {
    const hB = createVM({ faction: 'Horde', map: 1, x: H.OG.x, y: H.OG.y, bindLocation: 'Undercity', hearthReady: true });
    hB.exec(`
      __m2 = nil
      Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.UC, H.BB, H.GZ])}, { mode = "fastest", fixedEnd = ${fixedEnd ? 'true' : 'false'} }, function(p) __m2 = p end)
      __drain()
      Transit.Nav.FollowMulti(__m2)
      local stop1 = Transit.Nav.Trip().stops[1]
      __arriveAt(stop1, 0)
      local before = {}
      for i, v in ipairs(Transit.Nav.Trip().stops) do before[i] = v.key end
      __before = before
      -- Put hearthstone on 1h CD
      __mock.hearthStart = __mock.t - 5
      __mock.hearthDur = 3600
      __advance(30.2)
      __drain()
      local after = {}
      for i, v in ipairs(Transit.Nav.Trip().stops) do after[i] = v.key end
      __after = after
    `);
    const oB = hB.json('{ before = __before, after = __after }');
    assert.equal(oB.after[0], oB.before[0]);
    if (fixedEnd) {
      assert.equal(oB.after[oB.after.length - 1], 'fp40', 'fixedEnd=true pins Gadgetzan last');
    } else {
      assert.notDeepEqual(oB.after.slice(1), oB.before.slice(1), 'Mode 2 re-orders remaining stops');
    }
    assertClean(hB);
  }
});

test('8. Nav.UpdateMultiStops & Corpse multi-stop preserve/resume', () => {
  const h = createVM();
  h.exec(`
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.RA, H.GZ])}, { mode = "ordered" }, function(p) __mp = p end)
    __drain()
    Transit.Nav.FollowMulti(__mp)
    __drain()

    -- UpdateMultiStops live
    __upd = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.GZ, H.XR, H.RA])}, { mode = "fastest", fixedEnd = true }, function(p) __upd = p end)
    __drain()
    Transit.Nav.UpdateMultiStops(__upd.stops, "fastest", true, __upd)
    __drain()
    __afterUpd = {
      mode = Transit.Nav.Trip().mode,
      fixedEnd = Transit.Nav.Trip().fixedEnd,
      destKey = Transit.Nav.Trip().dest.key,
      stop1Key = Transit.Nav.Trip().stops[1].key,
    }

    -- Restart ordered [XR, RA, GZ] -> advance to stopIdx=2 -> die -> resurrect
    Transit.Nav.FollowMulti(__mp)
    __arriveAt(${luaVal(H.XR)}, 0)
    Transit.Nav.NextStop()
    __drain()
    __preDeathIdx = Transit.Nav.Trip().stopIdx

    __mock.inst, __mock.px, __mock.py = 1, -500, -2900
    __mock.ghost = true
    __mock.corpse = { map = 1, x = -700, y = -3200 }
    __fire("PLAYER_ALIVE")
    __advance(1.6)
    __drain()
    __corpseDest = Transit.Nav.Trip() and Transit.Nav.Trip().dest and Transit.Nav.Trip().dest.corpse

    __mock.ghost = false
    __fire("PLAYER_UNGHOST")
    __advance(2.0)
    __drain()
    local rt = Transit.Nav.Trip()
    __resumed = rt and { idx = rt.stopIdx, n = rt.stops and #rt.stops, destKey = rt.dest and rt.dest.key }

    -- Complete stop 2 and stop 3
    __arriveAt(${luaVal(H.RA)}, 0)
    Transit.Nav.NextStop()
    __drain()
    __arriveAt(${luaVal(H.GZ)}, 0)
    __doneHasTrip = Transit.Nav.Trip() ~= nil
  `);
  const out = h.json('{ afterUpd = __afterUpd, preDeathIdx = __preDeathIdx, corpseDest = __corpseDest, resumed = __resumed, doneHasTrip = __doneHasTrip }');
  assert.equal(out.afterUpd.mode, 'fastest');
  assert.equal(out.afterUpd.fixedEnd, true);
  assert.equal(out.afterUpd.destKey, out.afterUpd.stop1Key);
  assert.equal(out.preDeathIdx, 2);
  assert.equal(out.corpseDest, true);
  assert.deepEqual(out.resumed, { idx: 2, n: 3, destKey: H.RA.key });
  assert.equal(out.doneHasTrip, false);
  assertClean(h);
});

test('9. Zero Lua errors & TGA media integrity across all Pill icons', () => {
  const h = createVM();
  h.exec(`
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ])}, { mode = "ordered" }, function(p) __mp = p end)
    __drain()
    Transit.Nav.FollowMulti(__mp)
    __advance(0.2)
    __arriveAt(${luaVal(H.XR)}, 0)
    __script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")
    __drain()
    __arriveAt(${luaVal(H.GZ)}, 0)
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

test('10. Regression (Bug 1): Stale pauseRefresh coroutine cannot overwrite Nav.UpdateMultiStops', () => {
  const h = createVM();
  h.exec(`
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ, H.BB, H.UC])}, { mode = "fastest", fixedEnd = false }, function(p) __mp = p end)
    __drain()
    Transit.Nav.FollowMulti(__mp)
    __drain()
    local s1 = Transit.Nav.Trip().stops[1]
    local ra = ${luaVal(H.RA)}
    __arriveAt(s1, 0)

    __upd = nil
    Transit.MultiRoute.PlanAsync({ s1, ra }, { mode = "ordered", fixedEnd = true }, function(p) __upd = p end)
    __drain()

    Transit.Jobs.sliceMs = 2
    Transit.Jobs.askedMs = 6
    __advance(30.2)
    __busyMid = Transit.Jobs.ForegroundBusy()
    __fgName = Transit.Jobs.ForegroundName()
    Transit.Nav.UpdateMultiStops({ s1, ra }, "ordered", true, __upd)
    local tImm = Transit.Nav.Trip()
    __imm = {}
    for i, v in ipairs(tImm.stops) do __imm[i] = v.key end
    __drain()
    local tEnd = Transit.Nav.Trip()
    __end = {}
    for i, v in ipairs(tEnd.stops) do __end[i] = v.key end
    __endMeta = { mode = tEnd.mode, fixedEnd = tEnd.fixedEnd, nLegs = tEnd.multi and #tEnd.multi.legs }
  `);
  const out = h.json('{ busyMid = __busyMid, fgName = __fgName, imm = __imm, afterDrain = __end, meta = __endMeta }');
  assert.equal(out.busyMid, true);
  assert.equal(out.fgName, 're-plan');
  assert.equal(out.imm.length, 2);
  assert.deepEqual(out.afterDrain, out.imm);
  assert.equal(out.afterDrain[1], H.RA.key);
  assert.equal(out.meta.mode, 'ordered');
  assert.equal(out.meta.fixedEnd, true);
  assert.equal(out.meta.nLegs, 2);
  assertClean(h);
});

test('11. Regression (Bug 2): Corpse.alive() while paused in fastest mode pins stops[1..idx]', () => {
  const h = createVM();
  h.exec(`
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ, H.BB])}, { mode = "fastest", fixedEnd = false }, function(p) __mp = p end)
    __drain()
    Transit.Nav.FollowMulti(__mp)
    __drain()
    local s1 = Transit.Nav.Trip().stops[1]
    __s1Key = s1.key
    __arriveAt(s1, 0)
    __prePaused = Transit.Nav.Trip().pausedAtStop

    -- Die while paused at s1, then resurrect near Gadgetzan (fp40)
    __mock.ghost = true
    __mock.corpse = { map = s1.map, x = s1.x + 50, y = s1.y }
    __fire("PLAYER_ALIVE")
    __advance(1.6)
    __drain()

    __mock.inst, __mock.px, __mock.py = ${H.GZ.map}, ${H.GZ.x} + 80, ${H.GZ.y}
    __mock.ghost = false
    __fire("PLAYER_UNGHOST")
    __advance(2.0)
    __drain()

    local rt = Transit.Nav.Trip()
    __resumed = rt and {
      idx = rt.stopIdx,
      paused = rt.pausedAtStop,
      destKey = rt.dest and rt.dest.key,
      stops = { rt.stops[1].key, rt.stops[2].key, rt.stops[3].key },
    }
    -- Advance to stop 2 and stop 3 and verify clean completion without revisiting s1
    local stop2, stop3 = rt.stops[2], rt.stops[3]
    __script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")
    __drain()
    __arriveAt(stop2, 0)
    __script(Transit.Pill.NextButton(), "OnClick", "LeftButtonUp")
    __drain()
    __arriveAt(stop3, 0)
    __doneHasTrip = Transit.Nav.Trip() ~= nil
  `);
  const out = h.json('{ s1Key = __s1Key, prePaused = __prePaused, resumed = __resumed, doneHasTrip = __doneHasTrip }');
  assert.equal(out.prePaused, true);
  assert.equal(out.resumed.idx, 1);
  assert.equal(out.resumed.paused, true);
  assert.equal(out.resumed.destKey, out.s1Key);
  assert.equal(out.resumed.stops[0], out.s1Key);
  assert.equal(out.resumed.stops.length, 3);
  assert.notEqual(out.resumed.stops[1], out.s1Key);
  assert.notEqual(out.resumed.stops[2], out.s1Key);
  assert.equal(out.doneHasTrip, false);
  assertClean(h);
});

test('12. Regression (Bug 3): Nav.UpdateMultiStops shrinking or replacing paused stop never wedges trip', () => {
  // Case A: Paused at stop 2 of 3, remove stop 3 -> completes cleanly
  const hA = createVM();
  hA.exec(`
    __evs = {}
    Transit.Nav.On(function(ev) __evs[#__evs + 1] = ev end)
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ, H.BB])}, { mode = "ordered" }, function(p) __mp = p end)
    __drain()
    Transit.Nav.FollowMulti(__mp)
    __drain()
    __arriveAt(${luaVal(H.XR)}, 0)
    Transit.Nav.NextStop()
    __drain()
    __arriveAt(${luaVal(H.GZ)}, 0)
    __evs = {}
    Transit.Nav.UpdateMultiStops(${luaVal([H.XR, H.GZ])}, "ordered", false, nil)
    __advance(0.5)
    __outA = {
      hasTrip = Transit.Nav.Trip() ~= nil,
      evs = __evs,
      pill = Transit.Pill.State(),
      nbShown = Transit.Pill.NextButton():IsShown(),
    }
  `);
  const oA = hA.json('__outA');
  assert.equal(oA.hasTrip, false);
  assert.ok(oA.evs.includes('arrived'));
  assert.equal(oA.pill.line1, 'You have arrived');
  assert.equal(oA.nbShown, false);
  assertClean(hA);

  // Case B: Paused at stop 1 of 2, remove stop 2 (#stops == 1, same dest) -> collapses & completes
  const hB = createVM();
  hB.exec(`
    __evs = {}
    Transit.Nav.On(function(ev) __evs[#__evs + 1] = ev end)
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ])}, { mode = "ordered" }, function(p) __mp = p end)
    __drain()
    Transit.Nav.FollowMulti(__mp)
    __drain()
    __arriveAt(${luaVal(H.XR)}, 0)
    __evs = {}
    Transit.Nav.UpdateMultiStops(${luaVal([H.XR])}, "ordered", false, nil)
    __advance(0.5)
    __outB = {
      hasTrip = Transit.Nav.Trip() ~= nil,
      evs = __evs,
      pill = Transit.Pill.State(),
      nbShown = Transit.Pill.NextButton():IsShown(),
    }
  `);
  const oB = hB.json('__outB');
  assert.equal(oB.hasTrip, false);
  assert.ok(oB.evs.includes('arrived'));
  assert.equal(oB.pill.line1, 'You have arrived');
  assert.equal(oB.nbShown, false);
  assertClean(hB);

  // Case C & D: Paused at stop 1, replaced by different dest (#stops == 1 and #stops == 3) -> unpauses & replans
  const hC = createVM();
  hC.exec(`
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ])}, { mode = "ordered" }, function(p) __mp = p end)
    __drain()
    Transit.Nav.FollowMulti(__mp)
    __drain()
    __arriveAt(${luaVal(H.XR)}, 0)
    Transit.Nav.UpdateMultiStops(${luaVal([H.RA])}, "ordered", false, nil)
    __drain()
    local t1 = Transit.Nav.Trip()
    __c1 = { hasStops = t1.stops ~= nil, paused = t1.pausedAtStop, destKey = t1.dest and t1.dest.key, nbShown = Transit.Pill.NextButton():IsShown() }

    Transit.Nav.FollowMulti(__mp)
    __drain()
    __arriveAt(${luaVal(H.XR)}, 0)
    Transit.Nav.UpdateMultiStops(${luaVal([H.RA, H.GZ, H.BB])}, "ordered", false, nil)
    __drain()
    local t2 = Transit.Nav.Trip()
    __c2 = { idx = t2.stopIdx, n = t2.stops and #t2.stops, paused = t2.pausedAtStop, destKey = t2.dest and t2.dest.key, nbShown = Transit.Pill.NextButton():IsShown() }
  `);
  const oC = hC.json('{ c1 = __c1, c2 = __c2 }');
  assert.equal(oC.c1.hasStops, false);
  assert.equal(oC.c1.paused, false);
  assert.equal(oC.c1.destKey, H.RA.key);
  assert.equal(oC.c1.nbShown, false);
  assert.equal(oC.c2.idx, 1);
  assert.equal(oC.c2.n, 3);
  assert.equal(oC.c2.paused, false);
  assert.equal(oC.c2.destKey, H.RA.key);
  assert.equal(oC.c2.nbShown, false);
  assertClean(hC);
});

// ---------------------------------------------------------------------------------------------------------------
//  Migrated from e2e/tier2-boundaries F5-F6 (WP-C3.3): instance entry, aboard-vessel replan suppression, Pill text / 6-of-6 / chevron
// ---------------------------------------------------------------------------------------------------------------
{
  const { describe, before, beforeEach } = require('node:test');
  const { createE2ESession: createSession, FIXTURES, luaVal } = require('./session');
  const A = FIXTURES.ALLIANCE, H = FIXTURES.HORDE, S = FIXTURES.SETS;
  const approx = (actual, expected, tol = 2.0, label = 'value') => assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= tol, `${label}: expected ~${expected} (±${tol}), got ${actual}`);
  describe("Nav multi-stop execution boundaries (F5)", () => {
    let s;
    before(() => { s = createSession({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' }); });
    beforeEach(() => { s.reset({ faction: 'Horde', pos: { map: 1, x: H.OG.x, y: H.OG.y }, knownTaxi: 'all', epochs: 'clear' }); });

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

  describe("Pill boundaries (F6)", () => {
    let s;
    before(() => { s = createSession({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' }); });
    beforeEach(() => { s.reset({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' }); });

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
      s.exec('__script(Transit.Pill.ExpandButton(), "OnClick")');
      s.advance(0.3);
      const rs = s.json('Transit.RouteSheet.State()');
      assert.equal(rs.shown, true);
      assert.equal(rs.multi, true);
      s.assertNoLuaErrors();
    });
  });
}
