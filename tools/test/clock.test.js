'use strict';
// clock.test.js - Clean-room Core/Clock.lua, Core/ClockSync.lua ACL, and
// Core/Adapters/TripviewClockSync.lua tests using synthetic Contract 2A fixtures.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { newState, ROOT } = require('./lua-harness');

// Encode an array of world coordinates (yards) into Contract 2A tenths-of-a-yard delta CSV.
function encodeDeltas(coords) {
  let prev = 0;
  const out = [];
  for (const v of coords) {
    const q = Math.round(v * 10);
    out.push(q - prev);
    prev = q;
  }
  return out.join(',');
}

// Build a synthetic 2-continent boat route (period = 240s, step = 1s, 240 samples):
//   0..60   : docked at Dock A (map 0, x=1000, y=200)
//   60..119 : sailing east/north on map 0 at 15 yd/s (from x=1000 to x=1885), jump at 119 -> 120
//   120..180: docked at Dock B (map 1, x=-500, y=-300)
//   180..239: sailing on map 1 at 15 yd/s (from x=-500 to x=385), jump at 239 -> 0
function makeBoatFixture() {
  const xs = [];
  const ys = [];
  for (let s = 0; s < 240; s++) {
    if (s <= 60) {
      xs.push(1000);
      ys.push(200);
    } else if (s < 120) {
      const dt = s - 60;
      xs.push(1000 + dt * 15);
      ys.push(200 + dt * 4);
    } else if (s <= 180) {
      xs.push(-500);
      ys.push(-300);
    } else {
      const dt = s - 180;
      xs.push(-500 + dt * 15);
      ys.push(-300 - dt * 3);
    }
  }
  return {
    step: 1,
    period: 240,
    count: 240,
    dx: encodeDeltas(xs),
    dy: encodeDeltas(ys),
    mapRuns: [0, 0, 120, 1],
    jumps: [119, 239],
    bounds: {
      0: [950, 1950, 150, 500],
      1: [-550, 450, -550, -250],
    },
    docks: [
      { place: 'Harbor Alpha', hub: 'dk:BOAT_AB:1', map: 0, x: 1000, y: 200, arrive: 0, depart: 60 },
      { place: 'Port Beta', hub: 'dk:BOAT_AB:2', map: 1, x: -500, y: -300, arrive: 120, depart: 180 },
    ],
  };
}

// Build a synthetic same-map ferry with a wrap-around dock stay at Dock 1 (arrive=210, depart=30, period=240).
function makeWrapFerryFixture() {
  const xs = [];
  const ys = [];
  for (let s = 0; s < 240; s++) {
    if (s <= 30 || s >= 210) {
      xs.push(4000);
      ys.push(3000);
    } else if (s < 90) {
      const dt = s - 30;
      xs.push(4000 + dt * 12);
      ys.push(3000);
    } else if (s <= 150) {
      xs.push(4720);
      ys.push(3000);
    } else {
      const dt = s - 150;
      xs.push(4720 - dt * 12);
      ys.push(3000);
    }
  }
  return {
    step: 1,
    period: 240,
    count: 240,
    dx: encodeDeltas(xs),
    dy: encodeDeltas(ys),
    mapRuns: [0, 1],
    bounds: { 1: [3950, 4800, 2950, 3050] },
    docks: [
      { place: 'Isle West', hub: 'dk:FERRY_WRAP:1', map: 1, x: 4000, y: 3000, arrive: 210, depart: 30 },
      { place: 'Coast East', hub: 'dk:FERRY_WRAP:2', map: 1, x: 4720, y: 3000, arrive: 90, depart: 150 },
    ],
  };
}

// Build twin tram fixtures (TRAM_N / TRAM_S) on map 369, period = 140s, dock 2 wraps at depart = 0.
function makeTramFixture(yTrack, twinKey, key) {
  const xs = [];
  const ys = [];
  for (let s = 0; s < 140; s++) {
    if (s <= 50) {
      xs.push(s * 20);
      ys.push(yTrack);
    } else if (s <= 70) {
      xs.push(1000);
      ys.push(yTrack);
    } else if (s <= 120) {
      xs.push(1000 - (s - 70) * 20);
      ys.push(yTrack);
    } else {
      xs.push(0);
      ys.push(yTrack);
    }
  }
  return {
    step: 1,
    period: 140,
    count: 140,
    twin: twinKey,
    dx: encodeDeltas(xs),
    dy: encodeDeltas(ys),
    mapRuns: [0, 369],
    bounds: { 369: [-50, 1050, yTrack - 30, yTrack + 30] },
    docks: [
      { place: 'North Station', hub: `dk:${key}:1`, map: 369, x: 1000, y: yTrack, arrive: 50, depart: 70 },
      { place: 'South Station', hub: `dk:${key}:2`, map: 369, x: 0, y: yTrack, arrive: 120, depart: 0 },
    ],
  };
}

function toLua(v) {
  if (v === null || v === undefined) return 'nil';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return '{' + v.map(toLua).join(',') + '}';
  const entries = Object.keys(v).map((k) => {
    const keyExpr = /^\d+$/.test(k) ? `[${k}]` : `[${JSON.stringify(k)}]`;
    return `${keyExpr}=${toLua(v[k])}`;
  });
  return '{' + entries.join(',') + '}';
}

function buildFixturesLua() {
  const boat = makeBoatFixture();
  const ferry = makeWrapFerryFixture();
  const tramN = makeTramFixture(100, 'TRAM_S', 'TRAM_N');
  const tramS = makeTramFixture(250, 'TRAM_N', 'TRAM_S');

  const routes = {
    schema: 2,
    db2Build: '1.60.1.71309',
    routes: {
      BOAT_AB: boat,
      FERRY_WRAP: ferry,
      TRAM_N: tramN,
      TRAM_S: tramS,
    },
  };

  const graph = {
    hubs: [
      { id: 'dk:BOAT_AB:1', kind: 'dock', name: 'Harbor Alpha (boat to Port Beta)', map: 0, x: 1000, y: 200, faction: 3, route: 'BOAT_AB', dock: 1 },
      { id: 'dk:BOAT_AB:2', kind: 'dock', name: 'Port Beta (boat to Harbor Alpha)', map: 1, x: -500, y: -300, faction: 3, route: 'BOAT_AB', dock: 2 },
      { id: 'dk:FERRY_WRAP:1', kind: 'dock', name: 'Isle West (boat to Coast East)', map: 1, x: 4000, y: 3000, faction: 1, route: 'FERRY_WRAP', dock: 1 },
      { id: 'dk:FERRY_WRAP:2', kind: 'dock', name: 'Coast East (boat to Isle West)', map: 1, x: 4720, y: 3000, faction: 1, route: 'FERRY_WRAP', dock: 2 },
      { id: 'dk:TRAM_N:1', kind: 'dock', name: 'North Station (tram)', map: 369, x: 1000, y: 100, faction: 1, route: 'TRAM_N', dock: 1 },
      { id: 'dk:TRAM_N:2', kind: 'dock', name: 'South Station (tram)', map: 369, x: 0, y: 100, faction: 1, route: 'TRAM_N', dock: 2 },
      { id: 'dk:TRAM_S:1', kind: 'dock', name: 'North Station (tram)', map: 369, x: 1000, y: 250, faction: 1, route: 'TRAM_S', dock: 1 },
      { id: 'dk:TRAM_S:2', kind: 'dock', name: 'South Station (tram)', map: 369, x: 0, y: 250, faction: 1, route: 'TRAM_S', dock: 2 },
    ],
    transports: [
      { key: 'BOAT_AB', kind: 'boat', faction: 3, vessel: 'The Maiden', period: 240, docks: [{ hub: 'dk:BOAT_AB:1', arrive: 0, depart: 60 }, { hub: 'dk:BOAT_AB:2', arrive: 120, depart: 180 }] },
      { key: 'FERRY_WRAP', kind: 'boat', faction: 1, vessel: 'Isle Ferry', period: 240, docks: [{ hub: 'dk:FERRY_WRAP:1', arrive: 210, depart: 30 }, { hub: 'dk:FERRY_WRAP:2', arrive: 90, depart: 150 }] },
      { key: 'TRAM_N', kind: 'tram', faction: 1, vessel: 'Tram North', period: 140, twin: 'TRAM_S', docks: [{ hub: 'dk:TRAM_N:1', arrive: 50, depart: 70 }, { hub: 'dk:TRAM_N:2', arrive: 120, depart: 0 }] },
      { key: 'TRAM_S', kind: 'tram', faction: 1, vessel: 'Tram South', period: 140, twin: 'TRAM_N', docks: [{ hub: 'dk:TRAM_S:1', arrive: 50, depart: 70 }, { hub: 'dk:TRAM_S:2', arrive: 120, depart: 0 }] },
    ],
  };

  return `TransitRoutes = ${toLua(routes)}\nTransitGraph = ${toLua(graph)}\n`;
}

function bootClock() {
  const h = newState();
  h.file('tools/test/wow-mock.lua');
  h.exec(`
    -- Clean-room mock extensions for addon channels, group/guild, combat lockdown
    TransitDB = {}
    __mock.inCombat = false
    __mock.inGroup = true
    __mock.inRaid = false
    __mock.inGuild = true
    __mock.prefixes = {}
    __mock.sent = {}
    function InCombatLockdown() return __mock.inCombat end
    function IsInGroup() return __mock.inGroup end
    function IsInRaid() return __mock.inRaid end
    function IsInGuild() return __mock.inGuild end
    C_ChatInfo = {
      RegisterAddonMessagePrefix = function(prefix)
        __mock.prefixes[prefix] = true
        return true
      end,
      SendAddonMessage = function(prefix, msg, channel, target)
        __mock.sent[#__mock.sent + 1] = { prefix = prefix, msg = msg, channel = channel, target = target, t = __mock.t }
        return true
      end,
    }
  `, '=clock-mock');
  h.exec(buildFixturesLua(), '=synthetic-routes');
  h.file('Core/State.lua');
  h.file('Core/Clock.lua');
  h.file('Core/ClockSync.lua');
  h.file('Core/Adapters/TripviewClockSync.lua');
  h.exec('__fire("PLAYER_LOGIN"); C = Transit.Clock; CS = Transit.ClockSync; TV = Transit.TripviewClockSync; NOW = Transit.State.Now()', '=boot');
  return h;
}

test('PosAt interpolates positions, headings, wrap-around, and respects continent jumps', () => {
  const h = bootClock();
  const res = h.json(`(function()
    local m1, x1, y1, hx1, hy1 = C.PosAt("BOAT_AB", 70.5)
    local m2, x2, y2 = C.PosAt("BOAT_AB", 70.5 + 240)
    local m3, x3, y3 = C.PosAt("BOAT_AB", 70.5 - 240)
    -- At jump boundary s0=119 -> 120: must NOT linearly interpolate between map 0 and map 1
    local mj, xj, yj = C.PosAt("BOAT_AB", 119.5)
    local mAfter, xAfter, yAfter = C.PosAt("BOAT_AB", 120.0)
    return {
      m1 = m1, x1 = x1, y1 = y1, hx1 = hx1, hy1 = hy1,
      m2 = m2, x2 = x2, y2 = y2,
      m3 = m3, x3 = x3, y3 = y3,
      mj = mj, xj = xj, yj = yj,
      mAfter = mAfter, xAfter = xAfter, yAfter = yAfter,
    }
  end)()`);

  assert.equal(res.m1, 0);
  // dt = 10.5 -> x = 1000 + 10.5*15 = 1157.5, y = 200 + 10.5*4 = 242
  assert.ok(Math.abs(res.x1 - 1157.5) < 1e-4, 'x1=' + res.x1);
  assert.ok(Math.abs(res.y1 - 242.0) < 1e-4, 'y1=' + res.y1);
  const norm = Math.hypot(15, 4);
  assert.ok(Math.abs(res.hx1 - 15 / norm) < 1e-4);
  assert.ok(Math.abs(res.hy1 - 4 / norm) < 1e-4);

  // Periodic wrap-around (+P and -P)
  assert.equal(res.m2, res.m1);
  assert.ok(Math.abs(res.x2 - res.x1) < 1e-4);
  assert.equal(res.m3, res.m1);
  assert.ok(Math.abs(res.x3 - res.x1) < 1e-4);

  // Jump boundary: stays on map 0 at sample 119 (x = 1000 + 59*15 = 1885), then map 1 at 120 (-500, -300)
  assert.equal(res.mj, 0);
  assert.ok(Math.abs(res.xj - 1885) < 1e-4);
  assert.equal(res.mAfter, 1);
  assert.ok(Math.abs(res.xAfter - (-500)) < 1e-4);
  assert.ok(Math.abs(res.yAfter - (-300)) < 1e-4);
});

test('Layer 3 unobserved fallback reports estimated=true and P/2 wait', () => {
  const h = bootClock();
  const res = h.json(`(function()
    local ep, n, note = C.Epochs(NOW)
    local board = C.Board(NOW)
    return { n = n, note = note, count = #board, first = board[1], status = C.Status() }
  end)()`);

  assert.equal(res.n, 0);
  assert.match(res.note, /no observations/i);
  assert.equal(res.count, 8, '4 routes * 2 docks = 8 rows');
  assert.equal(res.first.estimated, true);
  assert.equal(res.first.docked, false);
  assert.equal(res.first.departsIn, res.first.period / 2);
  assert.equal(res.first.acc, undefined);
  assert.equal(res.first.src, undefined);
  assert.match(res.status, /0\/4 calibrated/);
});

test('Phase wrap-around and dock arrive/depart countdowns (normal, wrap-around, depart==0)', () => {
  const h = bootClock();
  const res = h.json(`(function()
    -- Calibrate BOAT_AB with epoch = NOW - 20 (phase = 20: docked at Harbor Alpha 0..60)
    C.Calibrate("BOAT_AB", NOW - 20, 0.5, "ride", nil, NOW)
    -- Calibrate FERRY_WRAP with epoch = NOW - 225 (phase = 225: docked at Isle West 210..30 wrap!)
    C.Calibrate("FERRY_WRAP", NOW - 225, 0.5, "ride", nil, NOW)
    -- Calibrate TRAM_N with epoch = NOW - 130 (phase = 130: docked at South Station 120..0 wrap!)
    C.Calibrate("TRAM_N", NOW - 130, 0.5, "ride", nil, NOW)

    local function findRow(board, route, from)
      for _, r in ipairs(board) do
        if r.route == route and r.from == from then return r end
      end
    end

    local b0 = C.Board(NOW)
    local bAfterWrap = C.Board(NOW + 30)   -- FERRY_WRAP phase = (225+30)%240 = 15 (still docked, departs in 15s)
    local bUnderway  = C.Board(NOW + 50)   -- FERRY_WRAP phase = (225+50)%240 = 35 (departed 5s ago, next dep in 235s)

    return {
      boatDock1 = findRow(b0, "BOAT_AB", "Harbor Alpha"),
      boatDock2 = findRow(b0, "BOAT_AB", "Port Beta"),
      ferryPreZero = findRow(b0, "FERRY_WRAP", "Isle West"),
      ferryPostZero = findRow(bAfterWrap, "FERRY_WRAP", "Isle West"),
      ferryUnderway = findRow(bUnderway, "FERRY_WRAP", "Isle West"),
      tramWrap0 = findRow(b0, "TRAM_N", "South Station"),
      tramTwin = findRow(b0, "TRAM_S", "South Station"),
    }
  end)()`);

  // BOAT_AB at phase 20: Dock 1 (0..60) docked, departsIn 40; Dock 2 (120..180) not docked, departsIn 160
  assert.equal(res.boatDock1.docked, true);
  assert.equal(res.boatDock1.estimated, false);
  assert.ok(Math.abs(res.boatDock1.departsIn - 40) < 0.05);
  assert.equal(res.boatDock1.to, 'Port Beta');
  assert.equal(res.boatDock1.fromHub, 'dk:BOAT_AB:1');
  assert.equal(res.boatDock2.docked, false);
  assert.ok(Math.abs(res.boatDock2.departsIn - 160) < 0.05);

  // FERRY_WRAP dock 1 (arrive=210, depart=30, period=240):
  assert.equal(res.ferryPreZero.docked, true, 'docked at phase 225');
  assert.ok(Math.abs(res.ferryPreZero.departsIn - 45) < 0.05);
  assert.equal(res.ferryPostZero.docked, true, 'still docked after wrap at phase 15');
  assert.ok(Math.abs(res.ferryPostZero.departsIn - 15) < 0.05);
  assert.equal(res.ferryUnderway.docked, false, 'underway at phase 35');
  assert.ok(Math.abs(res.ferryUnderway.departsIn - 235) < 0.05);

  // TRAM_N dock 2 (arrive=120, depart=0, period=140) at phase 130: docked, departsIn 10
  assert.equal(res.tramWrap0.docked, true);
  assert.ok(Math.abs(res.tramWrap0.departsIn - 10) < 0.05);

  // Twin derivation: TRAM_S automatically derived with src="twin"
  assert.equal(res.tramTwin.estimated, false);
  assert.equal(res.tramTwin.src, 'twin');
  assert.equal(res.tramTwin.docked, true);
  assert.ok(res.tramTwin.acc >= 1.5);
  assert.ok(Math.abs(res.tramTwin.departsIn - 10) < 0.05);
});

test('Layer 1 sliding-window fit recovers epoch within +-1s on clean, noisy, and jump traces (and rejects non-rides)', () => {
  const h = bootClock();
  const res = h.json(`(function()
    local trueEpoch = NOW - 72.37
    local events = {}
    C.On(function(k) events[#events + 1] = k end)

    -- 1. Stationary player standing at dock: must NOT calibrate
    __mock.inst, __mock.px, __mock.py = 0, 1000, 200
    for i = 1, 8 do
      __mock.t = __mock.t + 1
      C.Sample(Transit.State.Now())
    end
    local afterStationary = C.GetEntry("BOAT_AB")

    -- 2. Player on taxi flying through bbox: must NOT calibrate
    C.ResetRider()
    __mock.taxi = true
    for i = 1, 8 do
      __mock.t = __mock.t + 1
      local tNow = Transit.State.Now()
      local m, x, y = C.PosAt("BOAT_AB", tNow - trueEpoch)
      __mock.inst, __mock.px, __mock.py = m, x, y
      C.Sample(tNow)
    end
    __mock.taxi = false
    local afterTaxi = C.GetEntry("BOAT_AB")

    -- 3. Moving aboard trace with realistic off-center deck offset (6 yd, -4 yd) + small jitter
    C.ResetRider()
    local jx = { 0.4, -0.3, 0.2, -0.5, 0.3, -0.2, 0.4, -0.1 }
    local jy = { -0.2, 0.5, -0.4, 0.1, -0.3, 0.4, -0.2, 0.2 }
    for i = 1, 8 do
      __mock.t = __mock.t + 1
      local tNow = Transit.State.Now()
      local m, x, y = C.PosAt("BOAT_AB", tNow - trueEpoch)
      __mock.inst, __mock.px, __mock.py = m, x + 6 + jx[i], y - 4 + jy[i]
      C.Sample(tNow)
    end
    local fitted = C.GetEntry("BOAT_AB")

    -- 4. Continent-jump trace spanning map 0 -> map 1 jump (s = 116..121)
    C.ResetRider()
    TransitDB.clocks = {}
    local jumpTrueEpoch = Transit.State.Now() - 115.25
    for i = 1, 7 do
      __mock.t = __mock.t + 1
      local tNow = Transit.State.Now()
      local m, x, y = C.PosAt("BOAT_AB", tNow - jumpTrueEpoch)
      __mock.inst, __mock.px, __mock.py = m, x, y
      C.Sample(tNow)
    end
    local jumpFitted = C.GetEntry("BOAT_AB")

    -- 5. Second route: TRAM_N moving trace -> recovers TRAM_N and derives TRAM_S twin
    C.ResetRider()
    local tramTrueEpoch = Transit.State.Now() - 15.62
    for i = 1, 7 do
      __mock.t = __mock.t + 1
      local tNow = Transit.State.Now()
      local m, x, y = C.PosAt("TRAM_N", tNow - tramTrueEpoch)
      __mock.inst, __mock.px, __mock.py = m, x, y
      C.Sample(tNow)
    end
    local tramN = C.GetEntry("TRAM_N")
    local tramS = C.GetEntry("TRAM_S")

    local function circDiff(a, b, P)
      local d = ((a - b + P * 0.5) % P) - P * 0.5
      return d
    end

    return {
      afterStationary = afterStationary,
      afterTaxi = afterTaxi,
      boatDiff = fitted and circDiff(fitted.epoch, trueEpoch, 240) or 999,
      boatSrc = fitted and fitted.src,
      boatAcc = fitted and fitted.acc,
      jumpDiff = jumpFitted and circDiff(jumpFitted.epoch, jumpTrueEpoch, 240) or 999,
      jumpSrc = jumpFitted and jumpFitted.src,
      tramNDiff = tramN and circDiff(tramN.epoch, tramTrueEpoch, 140) or 999,
      tramNSrc = tramN and tramN.src,
      tramSSrc = tramS and tramS.src,
      tramSDiff = tramS and circDiff(tramS.epoch, tramTrueEpoch, 140) or 999,
      eventCount = #events,
      storedInClocks = TransitDB.clocks and TransitDB.clocks.Testrealm and TransitDB.clocks.Testrealm.TRAM_N ~= nil,
    }
  end)()`);

  assert.equal(res.afterStationary, undefined, 'stationary dock wait must not calibrate');
  assert.equal(res.afterTaxi, undefined, 'taxi flight through bbox must not calibrate');
  assert.equal(res.boatSrc, 'ride');
  assert.ok(Math.abs(res.boatDiff) <= 1.0, `expected boat epoch recovery within +-1s, got ${res.boatDiff}s`);
  assert.ok(res.boatAcc >= 0.2 && res.boatAcc <= 2.0, 'reasonable fit acc=' + res.boatAcc);
  assert.equal(res.jumpSrc, 'ride', 'jump-spanning trace calibrates cleanly');
  assert.ok(Math.abs(res.jumpDiff) <= 1.0, `expected jump-trace epoch recovery within +-1s, got ${res.jumpDiff}s`);
  assert.equal(res.tramNSrc, 'ride');
  assert.ok(Math.abs(res.tramNDiff) <= 0.5, `expected tram epoch recovery within +-0.5s, got ${res.tramNDiff}s`);
  assert.equal(res.tramSSrc, 'twin');
  assert.ok(Math.abs(res.tramSDiff) <= 0.5);
  assert.ok(res.eventCount >= 2, 'Clock.On listeners fired');
  assert.equal(res.storedInClocks, true, 'persisted in TransitDB.clocks[realm][routeKey]');
});

test('iZTransit rw wire format (T1/Q1), cooldowns, clockShare opt-out, and combat deferral', () => {
  const h = bootClock();
  const res = h.json(`(function()
    __mock.sent = {}
    -- Local ride triggers broadcasts on group (PARTY), guild (GUILD), and dock (YELL)
    C.Calibrate("BOAT_AB", NOW - 45.25, 0.6, "ride", nil, NOW)
    local sentAfterRide = {}
    for i = 1, #__mock.sent do sentAfterRide[i] = __mock.sent[i] end

    -- Immediate second broadcast within cooldown (< 60s) must be suppressed
    __mock.t = __mock.t + 20
    local bGroupEarly = CS.Broadcast("BOAT_AB", { epoch = NOW - 45.25, acc = 0.6, at = NOW, src = "ride" }, "group")
    local bDockEarly  = CS.Broadcast("BOAT_AB", { epoch = NOW - 45.25, acc = 0.6, at = NOW, src = "ride" }, "dock")

    -- After 65s total: group/guild cooldown (60s) cleared, dock cooldown (300s) still active!
    __mock.t = __mock.t + 45
    local bGroupReady = CS.Broadcast("BOAT_AB", { epoch = NOW - 45.25, acc = 0.6, at = NOW, src = "ride" }, "group")
    local bDockStill  = CS.Broadcast("BOAT_AB", { epoch = NOW - 45.25, acc = 0.6, at = NOW, src = "ride" }, "dock")

    -- After 305s total: dock cooldown (300s) cleared!
    __mock.t = __mock.t + 240
    local bDockReady = CS.Broadcast("BOAT_AB", { epoch = NOW - 45.25, acc = 0.6, at = NOW, src = "ride" }, "dock")

    -- Query Q1 wire format
    local sentBeforeQ = #__mock.sent
    local qSent = CS.Query({ "BOAT_AB", "FERRY_WRAP" }, "guild")
    local qMsg = __mock.sent[sentBeforeQ + 1]

    -- Combat deferral: enters combat, attempts Broadcast + Query -> 0 sent during combat, flushed on PLAYER_REGEN_ENABLED
    __mock.t = __mock.t + 100
    __mock.inCombat = true
    local beforeCombatCount = #__mock.sent
    CS.Broadcast("FERRY_WRAP", { epoch = NOW - 10, acc = 0.8, at = NOW, src = "ride" }, "group")
    CS.Query({ "TRAM_N" }, "group")
    local duringCombatCount = #__mock.sent
    local defCount, _ = CS.PendingCounts()
    __mock.inCombat = false
    __fire("PLAYER_REGEN_ENABLED")
    local afterCombatCount = #__mock.sent

    -- clockShare = false blocks outbound Broadcast and Query
    __mock.t = __mock.t + 400
    TransitDB.clockShare = false
    local beforeOptOut = #__mock.sent
    local optOutB = CS.Broadcast("BOAT_AB", { epoch = NOW - 10, acc = 0.5, at = NOW, src = "ride" }, "group")
    local optOutQ = CS.Query({ "BOAT_AB" }, "guild")
    local afterOptOut = #__mock.sent

    -- Verify zero sends on AzTripview across the entire test
    local azSends = 0
    for _, s in ipairs(__mock.sent) do
      if s.prefix == "AzTripview" then azSends = azSends + 1 end
    end

    return {
      sentAfterRide = sentAfterRide,
      bGroupEarly = bGroupEarly,
      bDockEarly = bDockEarly,
      bGroupReady = bGroupReady,
      bDockStill = bDockStill,
      bDockReady = bDockReady,
      qSent = qSent,
      qMsg = qMsg,
      duringDelta = duringCombatCount - beforeCombatCount,
      defCount = defCount,
      afterDelta = afterCombatCount - duringCombatCount,
      optOutB = optOutB,
      optOutQ = optOutQ,
      optOutDelta = afterOptOut - beforeOptOut,
      azSends = azSends,
      prefixRegistered = __mock.prefixes["iZTransit"] == true,
    }
  end)()`);

  assert.equal(res.prefixRegistered, true);
  assert.equal(res.sentAfterRide.length, 3, 'broadcasts to PARTY, GUILD, YELL');
  const channels = res.sentAfterRide.map((s) => s.channel).sort();
  assert.deepEqual(channels, ['GUILD', 'PARTY', 'YELL']);
  for (const s of res.sentAfterRide) {
    assert.equal(s.prefix, 'iZTransit');
    assert.ok(s.msg.length < 255);
    assert.match(s.msg, /^T1\|BOAT_AB\|[\d.-]+\|0\.6\|\d+\|R$/);
  }

  assert.equal(res.bGroupEarly, false);
  assert.equal(res.bDockEarly, false);
  assert.equal(res.bGroupReady, true);
  assert.equal(res.bDockStill, false, 'dock YELL cooldown must be >= 300s');
  assert.equal(res.bDockReady, true);

  assert.equal(res.qSent, true);
  assert.equal(res.qMsg.prefix, 'iZTransit');
  assert.equal(res.qMsg.channel, 'GUILD');
  assert.equal(res.qMsg.msg, 'Q1|BOAT_AB,FERRY_WRAP');

  assert.equal(res.duringDelta, 0, 'zero sends while InCombatLockdown()');
  assert.equal(res.defCount, 2, '2 deferred messages queued');
  assert.equal(res.afterDelta, 2, 'both deferred messages flushed on PLAYER_REGEN_ENABLED');

  assert.equal(res.optOutB, false);
  assert.equal(res.optOutQ, false);
  assert.equal(res.optOutDelta, 0, 'clockShare=false prevents all outbound traffic');
  assert.equal(res.azSends, 0, 'ZERO outbound SendAddonMessage calls on AzTripview');
});

test('Inbound Q1 reply jitter (1-5s) and duplicate suppression when another peer replies first', () => {
  const h = bootClock();
  const res = h.json(`(function()
    -- Seed local calibration without burning guild cooldown
    TransitDB.clockShare = false
    C.Calibrate("BOAT_AB", NOW - 30, 1.0, "ride", nil, NOW)
    C.Calibrate("FERRY_WRAP", NOW - 50, 1.0, "ride", nil, NOW)
    TransitDB.clockShare = true
    CS.ResetState()
    __mock.sent = {}

    -- Case A: Receive Q1|BOAT_AB on GUILD; must NOT reply before 1s, MUST reply by 5.2s
    __fire("CHAT_MSG_ADDON", "iZTransit", "Q1|BOAT_AB", "GUILD", "OtherPlayer-Testrealm")
    local _, pendingAfterQ = CS.PendingCounts()

    __tick(0.5)
    local sentAt05 = #__mock.sent
    for i = 1, 20 do __tick(0.25) end -- +5.0s -> total 5.5s
    local sentAt55 = #__mock.sent
    local replyMsg = __mock.sent[1]

    -- Case B: Duplicate suppression: receive Q1|FERRY_WRAP, then another peer broadcasts T1|FERRY_WRAP before our jitter fires
    __mock.sent = {}
    __fire("CHAT_MSG_ADDON", "iZTransit", "Q1|FERRY_WRAP", "GUILD", "Requester-Testrealm")
    local _, pendingBeforePeer = CS.PendingCounts()
    __tick(0.5)
    local tNow = Transit.State.Now()
    __fire("CHAT_MSG_ADDON", "iZTransit", string.format("T1|FERRY_WRAP|%.2f|1.0|%d|R", tNow - 50, math.floor(tNow)), "GUILD", "FastPeer-Testrealm")
    local _, pendingAfterPeer = CS.PendingCounts()
    for i = 1, 24 do __tick(0.25) end -- +6.0s
    local sentAfterDupSuppress = #__mock.sent

    return {
      pendingAfterQ = pendingAfterQ,
      sentAt05 = sentAt05,
      sentAt55 = sentAt55,
      replyMsg = replyMsg,
      pendingBeforePeer = pendingBeforePeer,
      pendingAfterPeer = pendingAfterPeer,
      sentAfterDupSuppress = sentAfterDupSuppress,
    }
  end)()`);

  assert.equal(res.pendingAfterQ, 1);
  assert.equal(res.sentAt05, 0, 'jittered reply must wait at least 1s');
  assert.equal(res.sentAt55, 1, 'jittered reply fires within 5s');
  assert.equal(res.replyMsg.prefix, 'iZTransit');
  assert.equal(res.replyMsg.channel, 'GUILD');
  assert.match(res.replyMsg.msg, /^T1\|BOAT_AB\|/);

  assert.equal(res.pendingBeforePeer, 1);
  assert.equal(res.pendingAfterPeer, 0, 'duplicate suppression cancelled pending reply');
  assert.equal(res.sentAfterDupSuppress, 0, 'suppressed reply never sent');
});

test('TripviewClockSync ro listener: verified phaseOffset mapping, conservative acc>=1.5, ignores unverified, ZERO AzTripview TX', () => {
  const h = bootClock();
  const res = h.json(`(function()
    __mock.sent = {}
    -- Configure verified phaseOffset ONLY for BOAT_AB (+54.3s); leave FERRY_WRAP unverified
    TV.SetPhaseOffsets({ BOAT_AB = 54.3 })

    -- 1. Unverified route FERRY_WRAP must be ignored
    __fire("CHAT_MSG_ADDON", "AzTripview", string.format("S|FERRY_WRAP|%.2f|0.3|%d|ride", NOW - 10, math.floor(NOW)), "YELL", "PeerOne-Testrealm")
    local unverifiedEntry = C.GetEntry("FERRY_WRAP")

    -- 2. Verified route BOAT_AB with acc=0.4 -> mapped epoch = ext + 54.3, conservative acc >= 1.5, src = "peer"
    local extEpoch = NOW - 100.0
    __fire("CHAT_MSG_ADDON", "AzTripview", string.format("S|BOAT_AB|%.2f|0.4|%d|ride", extEpoch, math.floor(NOW)), "YELL", "PeerOne-Testrealm")
    local verifiedEntry = C.GetEntry("BOAT_AB")

    -- 3. Self sender on AzTripview is ignored
    __fire("CHAT_MSG_ADDON", "AzTripview", string.format("S|BOAT_AB|%.2f|0.2|%d|ride", extEpoch + 20, math.floor(NOW + 10)), "YELL", "Tester-Testrealm")
    local afterSelf = C.GetEntry("BOAT_AB")

    -- 4. Verify ClockSync NEVER calls Broadcast or Query on mode="ro" adapters even if spies exist
    local roBroadcastCalls, roQueryCalls = 0, 0
    CS.RegisterAdapter({
      id = "spy-ro",
      mode = "ro",
      IsAvailable = function() return true end,
      Start = function() end,
      Broadcast = function() roBroadcastCalls = roBroadcastCalls + 1 end,
      Query = function() roQueryCalls = roQueryCalls + 1 end,
    })

    -- Trigger Broadcast, Query, and local ride calibration
    CS.Broadcast("BOAT_AB", { epoch = NOW - 45.7, acc = 0.5, at = NOW, src = "ride" }, "group")
    CS.Query({ "BOAT_AB" }, "guild")
    C.Calibrate("TRAM_N", NOW - 20, 0.5, "ride", nil, NOW)

    local azSends = 0
    for _, s in ipairs(__mock.sent) do
      if s.prefix == "AzTripview" then azSends = azSends + 1 end
    end

    local function circDiff(a, b, P)
      return ((a - b + P * 0.5) % P) - P * 0.5
    end

    return {
      azPrefixRegistered = __mock.prefixes["AzTripview"] == true,
      unverifiedEntry = unverifiedEntry,
      verifiedSrc = verifiedEntry and verifiedEntry.src,
      verifiedAcc = verifiedEntry and verifiedEntry.acc,
      verifiedDiff = verifiedEntry and circDiff(verifiedEntry.epoch, extEpoch + 54.3, 240) or 999,
      afterSelfEpoch = afterSelf and afterSelf.epoch,
      verifiedEpoch = verifiedEntry and verifiedEntry.epoch,
      roBroadcastCalls = roBroadcastCalls,
      roQueryCalls = roQueryCalls,
      azSends = azSends,
      tvHasBroadcast = TV.Adapter.Broadcast ~= nil,
      tvHasQuery = TV.Adapter.Query ~= nil,
    }
  end)()`);

  assert.equal(res.azPrefixRegistered, true, 'registers AzTripview strictly for inbound listening');
  assert.equal(res.unverifiedEntry, undefined, 'unverified route must be ignored');
  assert.equal(res.verifiedSrc, 'peer');
  assert.ok(res.verifiedAcc >= 1.5, 'conservative acc >= 1.5, got ' + res.verifiedAcc);
  assert.ok(Math.abs(res.verifiedDiff) < 0.05, 'phaseOffset applied accurately, diff=' + res.verifiedDiff);
  assert.equal(res.afterSelfEpoch, res.verifiedEpoch, 'self messages ignored');
  assert.equal(res.roBroadcastCalls, 0, 'ClockSync NEVER calls Broadcast on mode="ro" adapters');
  assert.equal(res.roQueryCalls, 0, 'ClockSync NEVER calls Query on mode="ro" adapters');
  assert.equal(res.azSends, 0, 'ZERO outbound SendAddonMessage calls on AzTripview');
  assert.equal(res.tvHasBroadcast, false);
  assert.equal(res.tvHasQuery, false);
});

test('Freshness arbitration: local "ride" outranks "peer" and self-heals disagreeing peer readings', () => {
  const h = bootClock();
  const res = h.json(`(function()
    -- 1. Peer reading arrives first
    local okPeer1 = C.Calibrate("BOAT_AB", NOW - 10, 1.5, "peer", "PeerA", NOW)
    -- 2. Local ride disagrees by 25s -> local ride MUST overwrite peer
    local okRide, rideDelta = C.Calibrate("BOAT_AB", NOW - 35, 1.0, "ride", nil, NOW + 2)
    local afterRide = C.GetEntry("BOAT_AB")
    -- 3. Subsequent peer reading claiming better accuracy (0.5s) 10s later -> MUST be rejected (ride outranks peer)
    local okPeer2 = C.Calibrate("BOAT_AB", NOW - 90, 0.5, "peer", "PeerB", NOW + 12)
    local afterPeer2 = C.GetEntry("BOAT_AB")
    -- 4. Peer reading via iZTransit CHAT_MSG_ADDON also cannot overwrite recent local ride
    __fire("CHAT_MSG_ADDON", "iZTransit", string.format("T1|BOAT_AB|%.2f|0.3|%d|R", NOW - 120, math.floor(NOW + 15)), "GUILD", "PeerC-Testrealm")
    local afterWirePeer = C.GetEntry("BOAT_AB")
    -- 5. After > 1 hour (4000s), fresh peer reading CAN refresh a stale local ride
    __mock.t = __mock.t + 4000
    local later = Transit.State.Now()
    local okPeerStale = C.Calibrate("BOAT_AB", later - 50, 1.2, "peer", "PeerD", later)
    local afterStalePeer = C.GetEntry("BOAT_AB")

    return {
      okPeer1 = okPeer1,
      okRide = okRide,
      rideDelta = rideDelta,
      afterRideSrc = afterRide.src,
      afterRideEpoch = afterRide.epoch,
      okPeer2 = okPeer2,
      afterPeer2Src = afterPeer2.src,
      afterPeer2Epoch = afterPeer2.epoch,
      afterWirePeerSrc = afterWirePeer.src,
      afterWirePeerEpoch = afterWirePeer.epoch,
      okPeerStale = okPeerStale,
      afterStalePeerSrc = afterStalePeer.src,
    }
  end)()`);

  assert.equal(res.okPeer1, true);
  assert.equal(res.okRide, true, 'local ride overwrites peer');
  assert.ok(Math.abs(Math.abs(res.rideDelta) - 25) < 0.1, 'delta reported accurately: ' + res.rideDelta);
  assert.equal(res.afterRideSrc, 'ride');
  assert.equal(res.okPeer2, false, 'peer cannot overwrite fresh local ride');
  assert.equal(res.afterPeer2Src, 'ride');
  assert.equal(res.afterPeer2Epoch, res.afterRideEpoch);
  assert.equal(res.afterWirePeerSrc, 'ride');
  assert.equal(res.afterWirePeerEpoch, res.afterRideEpoch);
  assert.equal(res.okPeerStale, true, 'fresh peer can refresh >1h stale ride');
  assert.equal(res.afterStalePeerSrc, 'peer');
});

test('Consumer compatibility: State.Epochs and Router.NextDeparture consume WS.Clock cleanly', () => {
  const h = bootClock();
  h.file('Core/Heap.lua');
  h.file('Core/Ground.lua');
  h.file('Core/Router.lua');
  const res = h.json(`(function()
    local epEmpty, nEmpty = Transit.State.Epochs(NOW)
    local route = TransitGraph.transports[1] -- BOAT_AB
    local estDep = Transit.Router.NextDeparture(route, 1, NOW, epEmpty)

    C.Calibrate("BOAT_AB", NOW - 20, 0.5, "ride", nil, NOW)
    local epLive, nLive, noteLive = Transit.State.Epochs(NOW)
    local liveDep = Transit.Router.NextDeparture(route, 1, NOW, epLive)
    return {
      nEmpty = nEmpty,
      estWait = estDep.estimatedWait,
      estDelta = estDep.dep - NOW,
      nLive = nLive,
      noteLive = noteLive,
      liveDock = liveDep.docked,
      liveDelta = liveDep.dep - NOW,
    }
  end)()`);

  assert.equal(res.nEmpty, 0);
  assert.equal(res.estWait, true);
  assert.equal(res.estDelta, 120);
  assert.equal(res.nLive, 1);
  assert.match(res.noteLive, /1 route \(ride 1\)/);
  assert.equal(res.liveDock, true);
  assert.ok(Math.abs(res.liveDelta - 40) < 0.05);
});

test('State helpers: WS.Num rejects NaN/+-inf, ShortName/IsSelfSender, IsGhost, CharDB "?" guard and version-gated Migrate', () => {
  const h = bootClock();
  const res = h.json(`(function()
    local W, S = Transit, Transit.State
    local out = {
      numInf = W.Num(math.huge) == nil, numNegInf = W.Num(-math.huge) == nil, numNaN = W.Num(0/0) == nil,
      numOk = W.Num(4.5), numStr = W.Num("4") == nil,
      short = W.ShortName("Peer-Some Realm"), shortBad = W.ShortName(nil),
      me = W.PlayerShortName(),
      selfA = W.IsSelfSender("tester-Testrealm"), selfB = W.IsSelfSender("Other-Testrealm"), selfC = W.IsSelfSender(""),
      ghost0 = S.IsGhost(),
    }
    function UnitIsGhost() return true end
    out.ghost1 = S.IsGhost()
    UnitIsGhost = nil
    out.ghost2 = S.IsGhost()

    -- unknown name: a transient character table, nothing written under "?-Testrealm"
    local realName = UnitName
    UnitName = function() return nil end
    local c1, k1 = S.CharDB()
    c1.taxi[7] = true
    local c2 = S.CharDB()
    out.transientKey = k1 == nil
    out.transientSame = c1 == c2
    local polluted = 0
    for k in pairs(TransitDB.chars) do if string.find(k, "?", 1, true) then polluted = polluted + 1 end end
    out.polluted = polluted
    UnitName = realName
    local c3, k3 = S.CharDB()
    out.realKey = k3
    out.realFresh = c3.taxi[7] == nil

    -- an older save: legacy keys and "?" characters dropped once, schema stamped
    TransitDB = { version = 1, lookahead = 3, spiritDisplay = "x", ui = "bad",
      chars = { ["?-Testrealm"] = { taxi = {} }, ["Tester-?"] = {}, ["Tester-Testrealm"] = { taxi = { [5] = true }, taxiVersion = 3 } } }
    local db = S.DB()
    out.schema = db.schema
    out.lookahead = db.lookahead == nil and db.spiritDisplay == nil
    local keys = {}
    for k in pairs(db.chars) do keys[#keys + 1] = k end
    table.sort(keys)
    out.keys = keys
    out.kept = S.CharDB().taxi[5] == true
    out.uiTable = type(S.UI()) == "table" and S.UI() == TransitDB.ui
    -- version-gated: a later "?" key is not swept again (S.CharDB never writes one)
    db.chars["?-Late"] = {}
    S.DB()
    out.notResweep = db.chars["?-Late"] ~= nil
    return out
  end)()`);
  assert.equal(res.numInf, true);
  assert.equal(res.numNegInf, true);
  assert.equal(res.numNaN, true);
  assert.equal(res.numOk, 4.5);
  assert.equal(res.numStr, true);
  assert.equal(res.short, 'Peer');
  assert.equal(res.shortBad, '');
  assert.equal(res.me, 'Tester');
  assert.equal(res.selfA, true, 'self sender: realm suffix and case ignored');
  assert.equal(res.selfB, false);
  assert.equal(res.selfC, false);
  assert.equal(res.ghost0, false);
  assert.equal(res.ghost1, true);
  assert.equal(res.ghost2, false);
  assert.equal(res.transientKey, true);
  assert.equal(res.transientSame, true);
  assert.equal(res.polluted, 0, 'no "?" character key written');
  assert.equal(res.realKey, 'Tester-Testrealm');
  assert.equal(res.realFresh, true);
  assert.equal(res.schema, 2);
  assert.equal(res.lookahead, true);
  assert.deepEqual(res.keys, ['Tester-Testrealm']);
  assert.equal(res.kept, true);
  assert.equal(res.uiTable, true);
  assert.equal(res.notResweep, true);
});

test('ClockSync inbound: srcChar floors via Clock.MinAcc, per sender:route 30 s throttle, and the 4 Hz tick sleeps when idle', () => {
  const h = bootClock();
  const res = h.json(`(function()
    CS.ResetState()
    __mock.sent = {}
    local out = { minR = C.MinAcc("R"), minP = C.MinAcc("P"), minT = C.MinAcc("T"), minX = C.MinAcc("X"),
      minRide = C.MinAcc("ride"), minPeer = C.MinAcc("peer"), minTwin = C.MinAcc("twin"), minUnknown = C.MinAcc("Z") }
    out.asleep0 = not CS.Awake()

    -- floors by the sender's own source char
    local t0 = Transit.State.Now()
    __fire("CHAT_MSG_ADDON", "iZTransit", string.format("T1|FERRY_WRAP|%.2f|0.3|%d|P", t0 - 40, math.floor(t0)), "GUILD", "PeerY-Testrealm")
    out.accP = C.GetEntry("FERRY_WRAP").acc
    __fire("CHAT_MSG_ADDON", "iZTransit", string.format("T1|TRAM_N|%.2f|0.3|%d|R", t0 - 40, math.floor(t0)), "GUILD", "PeerY-Testrealm")
    out.accR = C.GetEntry("TRAM_N").acc

    -- throttle: a second, better reading from the same sender and route inside 30 s is dropped
    __fire("CHAT_MSG_ADDON", "iZTransit", string.format("T1|BOAT_AB|%.2f|3.0|%d|R", t0 - 20, math.floor(t0)), "GUILD", "PeerZ-Testrealm")
    out.first = C.GetEntry("BOAT_AB").acc
    __mock.t = __mock.t + 10
    local t1 = Transit.State.Now()
    __fire("CHAT_MSG_ADDON", "iZTransit", string.format("T1|BOAT_AB|%.2f|1.0|%d|R", t1 - 30, math.floor(t1)), "GUILD", "PeerZ-Testrealm")
    out.throttled = C.GetEntry("BOAT_AB").acc
    -- another sender is not throttled by PeerZ
    __fire("CHAT_MSG_ADDON", "iZTransit", string.format("T1|BOAT_AB|%.2f|1.0|%d|R", t1 - 30, math.floor(t1)), "GUILD", "PeerW-Testrealm")
    out.otherSender = C.GetEntry("BOAT_AB").by
    -- 65 s later (past the throttle, and > 60 s fresher so peer arbitration takes it)
    __mock.t = __mock.t + 65
    local t2 = Transit.State.Now()
    __fire("CHAT_MSG_ADDON", "iZTransit", string.format("T1|BOAT_AB|%.2f|1.0|%d|R", t2 - 25, math.floor(t2)), "GUILD", "PeerZ-Testrealm")
    out.afterGap = C.GetEntry("BOAT_AB").by

    -- tick: wakes on an inbound Q1, sleeps again once the reply went out
    out.asleep1 = not CS.Awake()
    __fire("CHAT_MSG_ADDON", "iZTransit", "Q1|BOAT_AB", "GUILD", "Asker-Testrealm")
    out.awakeQ = CS.Awake()
    for i = 1, 24 do __tick(0.25) end
    out.replied = #__mock.sent
    out.asleep2 = not CS.Awake()
    -- combat-deferred sends wake it too
    __mock.inCombat = true
    CS.Query({ "TRAM_S" }, "group")
    out.awakeDeferred = CS.Awake()
    __mock.inCombat = false
    __fire("PLAYER_REGEN_ENABLED")
    out.asleep3 = not CS.Awake()
    return out
  end)()`);
  assert.deepEqual([res.minR, res.minP, res.minT, res.minX], [1.0, 1.2, 1.5, 1.5]);
  assert.deepEqual([res.minRide, res.minPeer, res.minTwin, res.minUnknown], [0.2, 1.0, 1.5, 1.2]);
  assert.equal(res.asleep0, true, 'tick asleep with nothing queued');
  assert.equal(res.accP, 1.2, 'relayed peer reading floored at 1.2 s');
  assert.equal(res.accR, 1.0, "sender's own ride floored at 1.0 s");
  assert.equal(res.first, 3.0);
  assert.equal(res.throttled, 3.0, 'same sender and route within 30 s ignored');
  assert.equal(res.otherSender, 'PeerW-Testrealm');
  assert.equal(res.afterGap, 'PeerZ-Testrealm', 'accepted again after 30 s');
  assert.equal(res.asleep1, true);
  assert.equal(res.awakeQ, true, 'a queued reply wakes the tick');
  assert.equal(res.replied, 1);
  assert.equal(res.asleep2, true, 'asleep again once the reply is sent');
  assert.equal(res.awakeDeferred, true);
  assert.equal(res.asleep3, true);
});

test('ClockSync Q1 for uncalibrated routes: QueryUncalibrated (Departures open) and edge-triggered dock arrival', () => {
  const h = bootClock();
  const res = h.json(`(function()
    TransitDB.clockShare = false
    C.Calibrate("BOAT_AB", NOW - 30, 1.0, "ride", nil, NOW)
    TransitDB.clockShare = true
    CS.ResetState()
    __mock.sent = {}
    local out = { uncal = C.Uncalibrated() }
    out.sentGuild = CS.QueryUncalibrated("guild")
    out.guildMsg = __mock.sent[1] and __mock.sent[1].msg
    out.guildChannel = __mock.sent[1] and __mock.sent[1].channel

    -- standing at Isle West (FERRY_WRAP dock 1, uncalibrated): one YELL query for that route
    __mock.sent = {}
    __mock.inst, __mock.px, __mock.py = 1, 4005, 3002
    C.Sample()
    out.dockMsgs = #__mock.sent
    out.dockMsg = __mock.sent[1] and __mock.sent[1].msg
    out.dockChannel = __mock.sent[1] and __mock.sent[1].channel
    __mock.t = __mock.t + 400
    C.Sample()
    out.stillThere = #__mock.sent
    -- Harbor Alpha (BOAT_AB, calibrated): no query
    __mock.inst, __mock.px, __mock.py = 0, 1003, 201
    __mock.t = __mock.t + 400
    C.Sample()
    out.calibratedDock = #__mock.sent
    return out
  end)()`);
  assert.deepEqual(res.uncal, ['FERRY_WRAP', 'TRAM_N', 'TRAM_S']);
  assert.equal(res.sentGuild, true);
  assert.equal(res.guildChannel, 'GUILD');
  assert.equal(res.guildMsg, 'Q1|FERRY_WRAP,TRAM_N,TRAM_S');
  assert.equal(res.dockMsgs, 1);
  assert.equal(res.dockChannel, 'YELL');
  assert.equal(res.dockMsg, 'Q1|FERRY_WRAP');
  assert.equal(res.stillThere, 1, 'edge-triggered: no second query while standing at the same dock');
  assert.equal(res.calibratedDock, 1, 'a calibrated dock asks nothing');
});

test('TripviewClockSync is dormant (no prefix, no listener) until a verified phase offset exists', () => {
  const h = bootClock();
  const res = h.json(`(function()
    local function started()
      for _, a in ipairs(CS.Adapters()) do if a.id == "tripview-ro" then return a.started end end
    end
    local out = { avail0 = TV.Adapter.IsAvailable(), started0 = started(),
      prefix0 = __mock.prefixes["AzTripview"] == true, listen0 = Transit.Comm.Listening("AzTripview") }
    TV.SetPhaseOffset("BOAT_AB", 12.5)
    out.avail1 = TV.Adapter.IsAvailable()
    out.started1 = started()
    out.prefix1 = __mock.prefixes["AzTripview"] == true
    out.listen1 = Transit.Comm.Listening("AzTripview")
    return out
  end)()`);
  assert.equal(res.avail0, false);
  assert.equal(res.started0, false);
  assert.equal(res.prefix0, false, 'no AzTripview prefix registered while dormant');
  assert.equal(res.listen0, false, 'no AzTripview listener while dormant');
  assert.equal(res.avail1, true);
  assert.equal(res.started1, true);
  assert.equal(res.prefix1, true);
  assert.equal(res.listen1, true);
});

test('Clean-room static hygiene: zero third-party refs in Clock/ClockSync and zero SendAddonMessage in TripviewClockSync', () => {
  const clockSrc = fs.readFileSync(path.join(ROOT, 'Core', 'Clock.lua'), 'utf8');
  const syncSrc = fs.readFileSync(path.join(ROOT, 'Core', 'ClockSync.lua'), 'utf8');
  const tvSrc = fs.readFileSync(path.join(ROOT, 'Core', 'Adapters', 'TripviewClockSync.lua'), 'utf8');

  assert.equal(/AzerothTripview/i.test(clockSrc), false, 'Core/Clock.lua must have zero AzerothTripview references');
  assert.equal(/AzTripview/i.test(clockSrc), false, 'Core/Clock.lua must have zero AzTripview references');
  assert.equal(/AzerothTripview/i.test(syncSrc), false, 'Core/ClockSync.lua must have zero AzerothTripview references');
  assert.equal(/AzTripview/i.test(syncSrc), false, 'Core/ClockSync.lua must have zero AzTripview references');
  assert.equal(/AzerothTripview/i.test(tvSrc), false, 'TripviewClockSync.lua must have zero AzerothTripview references');
  assert.equal(/SendAddonMessage/.test(tvSrc), false, 'TripviewClockSync.lua must contain ZERO SendAddonMessage calls');
});
