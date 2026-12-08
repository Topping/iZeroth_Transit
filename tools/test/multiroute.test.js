'use strict';
// Tests for Core/MultiRoute.lua (Milestone M1):
//   - CloneCtxForLeg purity & cooldown propagation
//   - Chain sequential Router.Plan with epochs, Hearthstone (3600s), Astral Recall (900s), Mage teleport (0s), edge cases
//   - BuildMatrix <= 42 noAlternatives searches, zero Terrain calls, Jobs.Foreground("plan") coroutine yielding
//   - SolveOrder Held-Karp DP verified against JS brute-force permutation + hearth-placement oracle (N=2..6)
//   - SolveAndChain Mode 1 ("ordered" + Suggest order) & Mode 2 ("fastest") with fixedEnd=false/true on synthetic + TransitGraph

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { newState, PLANNER_FILES, ROOT, readToc } = require('./lua-harness');

// tools/out/graph.json when built, else committed Data/Graph.lua (fresh checkout / CI)
const { graph } = require('./graph-loader');
const TOC = readToc('iZeroth_Transit.toc');

const EPS = 1e-6;

function hub(id) {
  const h = graph.hubs.find(x => x.id === id);
  assert.ok(h, 'missing hub ' + id);
  return { name: h.name, map: h.map, x: h.x, y: h.y };
}

function toLua(v) {
  if (v === null || v === undefined) return 'nil';
  if (v === Infinity) return 'math.huge';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return '{' + v.map(toLua).join(',') + '}';
  return '{' + Object.keys(v)
    .filter(k => v[k] !== undefined)
    .map(k => {
      const key = /^[0-9]+$/.test(k) ? `[${k}]` : `[${JSON.stringify(k)}]`;
      return key + '=' + toLua(v[k]);
    })
    .join(',') + '}';
}

function rng(seed) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function newPlannerState() {
  const h = newState();
  for (const f of PLANNER_FILES) h.file(f);
  h.file('Core/MultiRoute.lua');
  // Synthetic graph on map 99 (no WalkNet -> straight * 1.3 detour at 10 yd/s)
  h.exec(`
    __synGraph = {
      meta = { factions = 3 },
      hubs = {},
      walk = {},
      flights = {},
      transports = {},
      portals = {},
      teleports = {
        { spell = 556, name = "Astral Recall", class = "SHAMAN", faction = 3, level = 30, cast = 10, hearth = true },
        { spell = 3567, name = "Teleport: Orgrimmar", class = "MAGE", faction = 2, level = 20, cast = 10,
          to = { name = "Orgrimmar", map = 99, x = 0, y = 0, approx = true } },
      },
      regions = {},
      inns = {},
    }
  `);
  return h;
}

// Brute-force oracle for SolveOrder (N <= 6, optional hearth & astral)
function bruteForceSolve(matrix, n, opts) {
  const fixedEnd = !!(opts && opts.fixedEnd && n >= 2);
  const now0 = matrix.now || 0;
  const noHearth = matrix.noHearth;
  const hToStop = matrix.hToStop || null;
  const synHearth = matrix.hearth || null;
  const hasHearth = !!matrix.hasHearth;
  const hearthReadyAt = matrix.hearthReadyAt || 0;
  const hearthCast = matrix.hearthCast != null ? matrix.hearthCast : 10;
  const hearthLoad = matrix.hearthLoad || {};
  const hasAstral = !!matrix.hasAstral;
  const astralReadyAt = matrix.astralReadyAt || 0;
  const astralCast = matrix.astralCast != null ? matrix.astralCast : 10;

  function cNo(u, j) {
    const v = noHearth[u] && noHearth[u][j];
    return v == null ? Infinity : v;
  }
  function cH(u, j, elapsed) {
    if (!hasHearth) return Infinity;
    const wait = Math.max(0, hearthReadyAt - (now0 + elapsed));
    if (hToStop) {
      const hs = hToStop[j];
      return hs == null || hs >= Infinity ? Infinity : wait + hearthCast + (hearthLoad[u] || 0) + hs;
    }
    const v = synHearth && synHearth[u] && synHearth[u][j];
    return v == null || v >= Infinity ? Infinity : wait + v;
  }
  function cA(u, j, elapsed) {
    if (!hasAstral) return Infinity;
    const wait = Math.max(0, astralReadyAt - (now0 + elapsed));
    if (hToStop) {
      const hs = hToStop[j];
      return hs == null || hs >= Infinity ? Infinity : wait + astralCast + (hearthLoad[u] || 0) + hs;
    }
    return Infinity;
  }

  // Generate all permutations of [1..n]
  const perms = [];
  const used = new Array(n + 1).fill(false);
  const cur = [];
  function gen() {
    if (cur.length === n) {
      if (!fixedEnd || cur[n - 1] === n) perms.push(cur.slice());
      return;
    }
    for (let i = 1; i <= n; i++) {
      if (!used[i]) {
        used[i] = true;
        cur.push(i);
        gen();
        cur.pop();
        used[i] = false;
      }
    }
  }
  gen();

  let bestCost = Infinity;
  let bestOrder = null;

  for (const perm of perms) {
    // Choose which leg (if any) uses hearth (-1 = none, 0..n-1 = leg) and astral (-1 = none, 0..n-1 = leg)
    const hChoices = hasHearth ? [-1, ...Array.from({ length: n }, (_, k) => k)] : [-1];
    const aChoices = hasAstral ? [-1, ...Array.from({ length: n }, (_, k) => k)] : [-1];
    for (const hLeg of hChoices) {
      for (const aLeg of aChoices) {
        if (hLeg >= 0 && hLeg === aLeg) continue;
        let elapsed = 0;
        let u = 0;
        let ok = true;
        for (let k = 0; k < n; k++) {
          const j = perm[k];
          let step;
          if (k === hLeg) step = cH(u, j, elapsed);
          else if (k === aLeg) step = cA(u, j, elapsed);
          else step = cNo(u, j);
          if (!(step < Infinity)) { ok = false; break; }
          elapsed += step;
          u = j;
        }
        if (ok && elapsed < bestCost - 1e-9) {
          bestCost = elapsed;
          bestOrder = perm;
        }
      }
    }
  }

  return bestOrder ? { estSeconds: bestCost, order: bestOrder } : null;
}

let sharedPlanner;
function getPlanner() {
  if (!sharedPlanner) sharedPlanner = newPlannerState();
  return sharedPlanner;
}

test('CloneCtxForLeg & Chain never mutate baseCtx or caller stop tables', () => {
  const h = getPlanner();
  const res = h.exec(`
    local MR = Transit.MultiRoute
    local baseCtx = {
      faction = "Horde",
      class = "SHAMAN",
      now = 1000,
      origin = { name = "Origin", map = 99, x = 0, y = 0 },
      dest = { name = "OldDest", map = 99, x = 50, y = 0 },
      speeds = { run = 10, mounted = 10 },
      knownTaxi = { [23] = true },
      hearth = { name = "Inn", map = 99, x = 500, y = 0, readyAt = 900 },
      teleports = { { spell = 556, readyAt = 800 }, { spell = 3567, readyAt = 0 } },
      epochs = { OG_UC = { e = 100, acc = 1 } },
      bans = { modes = { fly = true }, keys = { ["portal@x"] = true } },
      params = { detour = 1.0, terrain = function() return nil end },
    }
    local stops = {
      { name = "S1", map = 99, x = 500, y = 0 },
      { name = "S2", map = 99, x = 600, y = 0 },
    }
    -- Snapshot excluding function in params.terrain (handled by __json)
    local snapCtx = __json(baseCtx)
    local snapStops = __json(stops)

    local legCtx = MR.CloneCtxForLeg(baseCtx, stops[1], stops[2], 1250, {
      hearthReadyAt = 4610,
      teleports = { [556] = 2150 },
    })
    assert(legCtx.noAlternatives == true, "noAlternatives should be true")
    assert(legCtx.now == 1250, "now updated")
    assert(legCtx.hearth.readyAt == 4610, "hearth readyAt updated")
    assert(legCtx.teleports[1].readyAt == 2150, "astral readyAt updated")
    -- Mutate legCtx aggressively to verify total isolation
    legCtx.origin.x = -9999
    legCtx.dest.y = -9999
    legCtx.hearth.readyAt = 99999
    legCtx.teleports[1].readyAt = 99999
    legCtx.bans.modes.hearth = true
    legCtx.params.detour = 99

    local chainPlan = MR.Chain(__synGraph, baseCtx, stops)
    local matrix = MR.BuildMatrix(__synGraph, baseCtx, stops)
    local solvedPlan = MR.SolveAndChain(__synGraph, baseCtx, stops, { mode = "ordered", compareWithCurrent = true })

    return __json({
      sameCtx = (__json(baseCtx) == snapCtx),
      sameStops = (__json(stops) == snapStops),
      complete = chainPlan.complete and solvedPlan.complete,
      searches = matrix.searches,
    })
  `);
  const out = JSON.parse(res);
  assert.equal(out.sameCtx, true, 'baseCtx must remain completely unmutated');
  assert.equal(out.sameStops, true, 'stops must remain unmutated');
  assert.equal(out.complete, true);
  assert.ok(out.searches <= 6);
});

test('Chain handles empty stops, identical adjacent stops (< 1 yd), and unreachable stops', () => {
  const h = getPlanner();
  const out = JSON.parse(h.exec(`
    local MR = Transit.MultiRoute
    local baseCtx = {
      faction = "Horde",
      now = 500,
      origin = { name = "O", map = 99, x = 0, y = 0 },
      speeds = { run = 10, mounted = 10 },
      knownTaxi = "all",
      params = { detour = 1.0, mountUpMinYards = 99999 },
    }
    local empty = MR.Chain(__synGraph, baseCtx, {})
    local samePt = MR.Chain(__synGraph, baseCtx, {
      { name = "Same", map = 99, x = 0.2, y = 0.2 },
      { name = "Next", map = 99, x = 100, y = 0 },
    })
    local unreach = MR.Chain(__synGraph, baseCtx, {
      { name = "Reachable", map = 99, x = 100, y = 0 },
      { name = "OtherMap", map = 98, x = 0, y = 0 },
      { name = "After", map = 99, x = 200, y = 0 },
    })
    return __json({
      empty = { complete = empty.complete, totalSeconds = empty.totalSeconds, depart = empty.depart, arrive = empty.arrive, n = #empty.legs },
      samePt = { complete = samePt.complete, totalSeconds = samePt.totalSeconds, leg1Sec = samePt.legs[1].seconds, leg2Sec = samePt.legs[2].seconds },
      unreach = { complete = unreach.complete, failedAt = unreach.failedAt, doneLegs = #unreach.legs },
    })
  `));

  assert.equal(out.empty.complete, true);
  assert.equal(out.empty.totalSeconds, 0);
  assert.equal(out.empty.depart, 500);
  assert.equal(out.empty.arrive, 500);
  assert.equal(out.empty.n, 0);

  assert.equal(out.samePt.complete, true);
  assert.equal(out.samePt.leg1Sec, 0);
  assert.ok(Math.abs(out.samePt.leg2Sec - 10) < 0.2);

  assert.equal(out.unreach.complete, false);
  assert.equal(out.unreach.failedAt, 2);
  assert.equal(out.unreach.doneLegs, 1);
});

test('Chain propagates Hearthstone (3600s), Astral Recall (900s), mid-trip CD expiry, and Mage teleport (0s)', () => {
  const h = getPlanner();
  const out = JSON.parse(h.exec(`
    local MR = Transit.MultiRoute
    -- 1) Hearthstone at (2000, 0) ready at t=0: Leg 1 (0 -> 2000) hearths in 10s (readyAt = 3610).
    --    Leg 2 (2000 -> 0 -> 2000): must walk back to 2000 instead of reusing hearth!
    local hearthCtx = {
      faction = "Horde",
      now = 0,
      origin = { name = "Start", map = 99, x = 0, y = 0 },
      speeds = { run = 10, mounted = 10 },
      knownTaxi = {},
      hearth = { name = "Bind", map = 99, x = 2000, y = 0, readyAt = 0 },
      params = { detour = 1.0, hearthCast = 10, mountUpMinYards = 99999 },
    }
    local hPlan = MR.Chain(__synGraph, hearthCtx, {
      { name = "AtBind", map = 99, x = 2000, y = 0 },
      { name = "NearStart", map = 99, x = 1000, y = 0 },
      { name = "BackToBind", map = 99, x = 2000, y = 0 },
    })

    -- 2) Shaman with Hearthstone on 99999s CD and Astral Recall (556) ready at t=0:
    --    Leg 1 (0 -> 2500): Astral Recall (10s -> t = 10, readyAt = 910).
    --    Leg 2 (2500 -> 0): walk 250s (t = 260, cannot reuse 556).
    --    Leg 3 (0 -> 2500): walk 250s (t = 510, walk 250s < waiting 400s + 10s).
    --    Leg 4 (2500 -> -2500): walk 500s (t = 1010, CD expired at 910).
    --    Leg 5 (-2500 -> 2500): Astral Recall (10s vs 500s walk -> reuses 556!).
    local astralCtx = {
      faction = "Horde",
      class = "SHAMAN",
      now = 0,
      origin = { name = "Start", map = 99, x = 0, y = 0 },
      speeds = { run = 10, mounted = 10 },
      knownTaxi = {},
      hearth = { name = "Bind", map = 99, x = 2500, y = 0, readyAt = 99999 },
      teleports = { { spell = 556, readyAt = 0 } },
      params = { detour = 1.0, teleportCast = 10, mountUpMinYards = 99999 },
    }
    local aPlan = MR.Chain(__synGraph, astralCtx, {
      { name = "Bind1", map = 99, x = 2500, y = 0 },
      { name = "Away1", map = 99, x = 0, y = 0 },
      { name = "Away2", map = 99, x = 2500, y = 0 },
      { name = "FarAway", map = 99, x = -2500, y = 0 },
      { name = "Bind2", map = 99, x = 2500, y = 0 },
    })

    -- 3) Mage teleport 3567 (0s CD) is reusable on Leg 1 and Leg 3
    local mageCtx = {
      faction = "Horde",
      class = "MAGE",
      now = 0,
      origin = { name = "Far", map = 99, x = 5000, y = 0 },
      speeds = { run = 10, mounted = 10 },
      knownTaxi = {},
      teleports = { { spell = 3567, readyAt = 0 } },
      params = { detour = 1.0, teleportCast = 10, mountUpMinYards = 99999 },
    }
    local mPlan = MR.Chain(__synGraph, mageCtx, {
      { name = "OG1", map = 99, x = 0, y = 0 },
      { name = "Far2", map = 99, x = 5000, y = 0 },
      { name = "OG2", map = 99, x = 0, y = 0 },
    })

    -- 4) Custom opts.teleportCooldowns
    local customPlan = MR.Chain(__synGraph, mageCtx, {
      { name = "OG1", map = 99, x = 0, y = 0 },
      { name = "Far2", map = 99, x = 5000, y = 0 },
      { name = "OG2", map = 99, x = 0, y = 0 },
    }, { teleportCooldowns = { [3567] = 2000 } })

    return __json({
      h = {
        complete = hPlan.complete,
        l1H = hPlan.legs[1].usedHearth,
        l2H = hPlan.legs[2].usedHearth,
        l3H = hPlan.legs[3].usedHearth,
        cd = hPlan.usedCooldowns.hearthReadyAt,
        l2ReadyAt = hPlan.legs[2].ctx.hearth.readyAt,
      },
      a = {
        complete = aPlan.complete,
        l1A = aPlan.legs[1].usedAstral,
        l2A = aPlan.legs[2].usedAstral,
        l3A = aPlan.legs[3].usedAstral,
        l5A = aPlan.legs[5].usedAstral,
        l2Ready = aPlan.legs[2].ctx.teleports[1].readyAt,
      },
      m = {
        complete = mPlan.complete,
        l1T = mPlan.legs[1].usedTeleports[3567] or false,
        l3T = mPlan.legs[3].usedTeleports[3567] or false,
      },
      custom = {
        l1T = customPlan.legs[1].usedTeleports[3567] or false,
        l3T = customPlan.legs[3].usedTeleports[3567] or false,
        cd = customPlan.usedCooldowns.teleports[3567],
      },
    })
  `));

  assert.equal(out.h.complete, true);
  assert.equal(out.h.l1H, true);
  assert.equal(out.h.l2H, false);
  assert.equal(out.h.l3H, false);
  assert.equal(out.h.cd, 3610);
  assert.equal(out.h.l2ReadyAt, 3610);

  assert.equal(out.a.complete, true);
  assert.equal(out.a.l1A, true);
  assert.equal(out.a.l2A, false);
  assert.equal(out.a.l3A, false);
  assert.equal(out.a.l5A, true);
  assert.equal(out.a.l2Ready, 910);

  assert.equal(out.m.complete, true);
  assert.equal(out.m.l1T, true);
  assert.equal(out.m.l3T, true);

  assert.equal(out.custom.l1T, true);
  assert.equal(out.custom.l3T, false);
  assert.equal(out.custom.cd, 2010);
});

test('Chain on real TransitGraph propagates arrival times & transport epochs across scheduled zeppelins', () => {
  const h = getPlanner();
  const stops = [
    hub('fp11'), // Undercity (crosses OG_UC zeppelin from Orgrimmar)
    hub('fp20'), // Grom'gol (crosses UC_GG zeppelin from Undercity)
    hub('fp18'), // Booty Bay
  ];
  const runCase = nowVal => JSON.parse(h.exec(`
    local MR = Transit.MultiRoute
    local baseCtx = {
      faction = "Horde",
      now = ${nowVal},
      origin = ${toLua(hub('fp23'))},
      speeds = { run = 7.0, mounted = 11.2 },
      knownTaxi = {}, -- no flight paths known (with them the DB2 flights beat the zeppelins)
      hearth = nil,
      teleports = {},
      epochs = {
        OG_UC = { e = 1000, acc = 0 },
        UC_GG = { e = 1000, acc = 0 },
      },
    }
    local plan = MR.Chain(TransitGraph, baseCtx, ${toLua(stops)})
    local zepWaits = {}
    for i, leg in ipairs(plan.legs) do
      for _, l in ipairs(leg.it.legs) do
        if l.mode == "zeppelin" then
          zepWaits[#zepWaits + 1] = { leg = i, route = l.route, wait = l.wait, depart = l.depart, arrive = l.arrive }
        end
      end
    end
    return __json({
      complete = plan.complete,
      depart = plan.depart,
      arrive = plan.arrive,
      totalSeconds = plan.totalSeconds,
      legs = {
        { depart = plan.legs[1].depart, arrive = plan.legs[1].arrive, ctxNow = plan.legs[1].ctx.now },
        { depart = plan.legs[2].depart, arrive = plan.legs[2].arrive, ctxNow = plan.legs[2].ctx.now },
        { depart = plan.legs[3].depart, arrive = plan.legs[3].arrive, ctxNow = plan.legs[3].ctx.now },
      },
      zepWaits = zepWaits,
    })
  `));

  const a = runCase(1000);
  const b = runCase(1150);

  for (const r of [a, b]) {
    assert.equal(r.complete, true);
    assert.ok(Math.abs(r.totalSeconds - (r.arrive - r.depart)) < EPS);
    assert.equal(r.legs[0].ctxNow, r.depart);
    assert.ok(Math.abs(r.legs[1].depart - r.legs[0].arrive) < EPS);
    assert.ok(Math.abs(r.legs[1].ctxNow - r.legs[0].arrive) < EPS);
    assert.ok(Math.abs(r.legs[2].depart - r.legs[1].arrive) < EPS);
    assert.ok(Math.abs(r.legs[2].ctxNow - r.legs[1].arrive) < EPS);
    assert.ok(r.zepWaits.length >= 1, 'should ride a scheduled zeppelin (OG -> UC goes via Grom\'gol on the DB2 schedule) ' + JSON.stringify(r.zepWaits));
  }
  const waitA = a.zepWaits[0].wait;
  const waitB = b.zepWaits[0].wait;
  assert.ok(Math.abs(waitA - waitB) > 10, `expected different zeppelin waits for t=1000 (${waitA}) vs t=1150 (${waitB})`);
});

test('BuildMatrix uses <= N*(N+1) <= 42 noAlternatives searches, strips terrain, and preserves Astral Recall', () => {
  const h = getPlanner();
  const out = JSON.parse(h.exec(`
    local MR = Transit.MultiRoute
    local R = Transit.Router
    local origPlan = R.Plan
    local spyCount = 0
    local allNoAlt = true
    local sawTerrain = false
    R.Plan = function(graph, ctx)
      spyCount = spyCount + 1
      if not ctx.noAlternatives then allNoAlt = false end
      if ctx.params and ctx.params.terrain ~= nil then sawTerrain = true end
      return origPlan(graph, ctx)
    end

    local stops6 = {}
    for i = 1, 6 do stops6[i] = { name = "S" .. i, map = 99, x = i * 100, y = (i % 2) * 50 } end

    local baseNoH = {
      faction = "Horde", now = 100,
      origin = { name = "O", map = 99, x = 0, y = 0 },
      speeds = { run = 10, mounted = 10 },
      knownTaxi = {},
      hearth = nil,
      params = { detour = 1.0, terrain = function() error("terrain must not be called") end },
    }
    spyCount = 0
    local mNoH = MR.BuildMatrix(__synGraph, baseNoH, stops6)
    local cntNoH = spyCount

    local baseWithH = {
      faction = "Horde", now = 100,
      origin = { name = "O", map = 99, x = 0, y = 0 },
      speeds = { run = 10, mounted = 10 },
      knownTaxi = {},
      hearth = { name = "H", map = 99, x = 250, y = 0, readyAt = 0 },
      params = { detour = 1.0, terrain = function() error("terrain must not be called") end },
    }
    spyCount = 0
    local mWithH = MR.BuildMatrix(__synGraph, baseWithH, stops6)
    local cntWithH = spyCount

    -- Shaman with hearth banned, Astral Recall (556) unbanned -> must keep ctx.hearth for Astral Recall!
    local baseAstralOnly = {
      faction = "Horde", class = "SHAMAN", now = 100,
      origin = { name = "O", map = 99, x = 0, y = 0 },
      speeds = { run = 10, mounted = 10 },
      knownTaxi = {},
      hearth = { name = "H", map = 99, x = 250, y = 0, readyAt = 0 },
      teleports = { { spell = 556, readyAt = 0 } },
      bans = { modes = { hearth = true }, keys = {} },
      params = { detour = 1.0 },
    }
    spyCount = 0
    local mAstral = MR.BuildMatrix(__synGraph, baseAstralOnly, { stops6[1], stops6[2], stops6[3] })
    local cntAstral = spyCount

    -- > 6 stops must throw
    local stops7 = {}
    for i = 1, 7 do stops7[i] = { name = "S" .. i, map = 99, x = i * 50, y = 0 } end
    local ok7 = pcall(MR.BuildMatrix, __synGraph, baseNoH, stops7)

    R.Plan = origPlan

    -- OptimizeAndPlan inside coroutine runs synchronously and invokes cb
    local optCtx = {
      faction = "Horde", now = 100,
      origin = { name = "O", map = 99, x = 0, y = 0 },
      speeds = { run = 10, mounted = 10 },
      knownTaxi = {},
      params = { detour = 1.0 },
    }
    local optPlan, optErr
    local co = coroutine.create(function()
      MR.OptimizeAndPlan(__synGraph, optCtx, { stops6[1], stops6[2], stops6[3] }, { mode = "fastest" }, function(p, e)
        optPlan, optErr = p, e
      end)
    end)
    while coroutine.status(co) ~= "dead" do
      local okCo, errCo = coroutine.resume(co)
      assert(okCo, errCo)
    end
    return __json({
      cntNoH = cntNoH,
      mNoHSearches = mNoH.searches,
      cntWithH = cntWithH,
      mWithHSearches = mWithH.searches,
      allNoAlt = allNoAlt,
      sawTerrain = sawTerrain,
      astralHasH = mAstral.hasHearth,
      astralHasA = mAstral.hasAstral,
      cntAstral = cntAstral,
      ok7 = ok7,
      optComplete = optPlan and optPlan.complete or false,
      optErr = optErr,
    })
  `));

  assert.equal(out.cntNoH, 36);
  assert.equal(out.mNoHSearches, 36);
  assert.equal(out.cntWithH, 42);
  assert.equal(out.mWithHSearches, 42);
  assert.equal(out.allNoAlt, true);
  assert.equal(out.sawTerrain, false);
  assert.equal(out.astralHasH, false);
  assert.equal(out.astralHasA, true);
  assert.equal(out.cntAstral, 12); // 3^2 + 3 = 12
  assert.equal(out.ok7, false, 'BuildMatrix must reject > MAX_STOPS');
  assert.equal(out.optComplete, true);
  assert.equal(out.optErr, undefined);
});

test('SolveOrder Held-Karp DP matches brute-force permutation + hearth oracle across N=2..6', () => {
  const h = getPlanner();
  const R = rng(20261205);

  for (let n = 2; n <= 6; n++) {
    const trials = n <= 4 ? 8 : 5;
    for (let t = 0; t < trials; t++) {
      const hasHearth = t % 2 === 0;
      const hasAstral = n <= 4 && t === 2;
      const fixedEnd = (t % 3 === 1);
      const now0 = 100;
      const hearthReadyAt = (t % 4 === 0) ? 100 : 100 + Math.round(R() * 250);
      const astralReadyAt = 100 + Math.round(R() * 150);

      const noHearth = {};
      for (let u = 0; u <= n; u++) {
        noHearth[u] = {};
        for (let j = 1; j <= n; j++) {
          if (u === j) noHearth[u][j] = 0;
          else if (R() < 0.08) noHearth[u][j] = Infinity; // occasional unreachable edge
          else noHearth[u][j] = 20 + Math.round(R() * 200);
        }
      }
      const hToStop = {};
      const hearthLoad = {};
      for (let j = 1; j <= n; j++) {
        hToStop[j] = R() < 0.1 ? Infinity : 10 + Math.round(R() * 80);
      }
      for (let u = 0; u <= n; u++) {
        hearthLoad[u] = R() < 0.5 ? 0 : 8;
      }

      const matrix = {
        n,
        now: now0,
        noHearth,
        hToStop,
        hasHearth,
        hearthReadyAt,
        hearthCast: 10,
        hearthLoad,
        hasAstral,
        astralReadyAt,
        astralCast: 10,
      };
      const stops = Array.from({ length: n }, (_, idx) => ({ name: 'S' + (idx + 1), idx: idx + 1 }));
      const oracle = bruteForceSolve(matrix, n, { fixedEnd });

      const luaRes = JSON.parse(h.exec(`
        local solved, err = Transit.MultiRoute.SolveOrder(${toLua(matrix)}, ${toLua(stops)}, { fixedEnd = ${fixedEnd} })
        return __json({ solved = solved, err = err })
      `));

      if (!oracle) {
        assert.equal(luaRes.solved, undefined, `N=${n} trial=${t}: expected unreachable`);
      } else {
        assert.ok(luaRes.solved, `N=${n} trial=${t}: expected reachable`);
        assert.ok(
          Math.abs(luaRes.solved.estSeconds - oracle.estSeconds) < EPS,
          `N=${n} trial=${t} fixedEnd=${fixedEnd}: Lua ${luaRes.solved.estSeconds} vs oracle ${oracle.estSeconds}`
        );
        assert.equal(luaRes.solved.order.length, n);
        const set = new Set(luaRes.solved.order);
        assert.equal(set.size, n, 'order must be a permutation');
        if (fixedEnd) {
          assert.equal(luaRes.solved.order[n - 1], n, 'fixedEnd must pin last stop');
        }
      }
    }
  }

  // Also test synthetic matrix fallback without hToStop (using matrix.hearth[u][j]), plus completely unreachable case
  const fallbackOut = JSON.parse(h.exec(`
    local MR = Transit.MultiRoute
    local synMatrix = {
      noHearth = {
        [0] = { 100, 100, 100 },
        [1] = { 0, 100, 100 },
        [2] = { 100, 0, 100 },
        [3] = { 100, 100, 0 },
      },
      hearth = {
        [0] = { 100, 10, 100 },
        [1] = { 100, 100, 100 },
        [2] = { 100, 100, 100 },
        [3] = { 100, 100, 100 },
      },
    }
    local stops = { { name = "A" }, { name = "B" }, { name = "C" } }
    local sol = MR.SolveOrder(synMatrix, stops, { fixedEnd = true })

    local discMatrix = {
      noHearth = { [0] = { math.huge, 10 }, [1] = { 0, 10 }, [2] = { math.huge, 0 } },
      hasHearth = false,
    }
    local discSol, discErr = MR.SolveOrder(discMatrix, { { name = "A" }, { name = "B" } })
    return __json({ sol = sol, discSol = discSol, discErr = discErr })
  `));

  assert.ok(fallbackOut.sol);
  assert.equal(fallbackOut.sol.order[0], 2);
  assert.equal(fallbackOut.sol.order[2], 3);
  assert.equal(fallbackOut.sol.estSeconds, 210); // 0->2 via hearth (10) + 2->1 (100) + 1->3 (100)
  assert.equal(fallbackOut.discSol, undefined);
  assert.equal(fallbackOut.discErr, 'unreachable');
});

test('SolveAndChain Mode 1 (ordered + Suggest order) and Mode 2 (fastest) with fixedEnd on synthetic + real TransitGraph', () => {
  const h = getPlanner();
  // Synthetic 4-stop zig-zag: Origin=0, S1=1000, S2=600, S3=200, S4=1200
  const synOut = JSON.parse(h.exec(`
    local MR = Transit.MultiRoute
    local baseCtx = {
      faction = "Horde", now = 0,
      origin = { name = "O", map = 99, x = 0, y = 0 },
      speeds = { run = 10, mounted = 10 },
      knownTaxi = {},
      params = { detour = 1.0, mountUpMinYards = 99999 },
    }
    local zigStops = {
      { name = "S1_far", map = 99, x = 1000, y = 0 },
      { name = "S2_mid", map = 99, x = 600, y = 0 },
      { name = "S3_near", map = 99, x = 200, y = 0 },
      { name = "S4_end", map = 99, x = 1200, y = 0 },
    }
    local ordNoSug = MR.SolveAndChain(__synGraph, baseCtx, zigStops, { mode = "ordered" })
    local ordSug = MR.SolveAndChain(__synGraph, baseCtx, zigStops, { mode = "ordered", compareWithCurrent = true, fixedEnd = true })
    local fastFree = MR.SolveAndChain(__synGraph, baseCtx, zigStops, { mode = "fastest", fixedEnd = false })
    local fastPin = MR.SolveAndChain(__synGraph, baseCtx, zigStops, { mode = "fastest", fixedEnd = true })

    local optStops = {
      { name = "S3_near", map = 99, x = 200, y = 0 },
      { name = "S2_mid", map = 99, x = 600, y = 0 },
      { name = "S1_far", map = 99, x = 1000, y = 0 },
      { name = "S4_end", map = 99, x = 1200, y = 0 },
    }
    local alreadyOpt = MR.SolveAndChain(__synGraph, baseCtx, optStops, { mode = "ordered", compareWithCurrent = true })

    -- N=2 with fixedEnd skips BuildMatrix
    local twoPin = MR.SolveAndChain(__synGraph, baseCtx, { zigStops[1], zigStops[2] }, { mode = "fastest", fixedEnd = true })

    return __json({
      ordNoSug = { mode = ordNoSug.mode, sec = ordNoSug.totalSeconds, order = ordNoSug.order, hasSug = ordNoSug.suggest ~= nil },
      ordSug = {
        sec = ordSug.totalSeconds,
        sugSec = ordSug.suggest.totalSeconds,
        saved = ordSug.suggest.savedSeconds,
        sugOrder = ordSug.suggest.order,
        sugPlanSec = ordSug.suggest.plan.totalSeconds,
      },
      fastFree = { mode = fastFree.mode, sec = fastFree.totalSeconds, order = fastFree.order, searches = fastFree.matrixSearches },
      fastPin = { mode = fastPin.mode, sec = fastPin.totalSeconds, order = fastPin.order, searches = fastPin.matrixSearches },
      alreadyOpt = { saved = alreadyOpt.suggest.savedSeconds, order = alreadyOpt.suggest.order },
      twoPin = { searches = twoPin.matrixSearches, order = twoPin.order },
    })
  `));

  assert.equal(synOut.ordNoSug.mode, 'ordered');
  assert.equal(synOut.ordNoSug.hasSug, false);
  // 0->1000 (1000) + 1000->600 (400) + 600->200 (400) + 200->1200 (1000) = 2800 yd / 10 = 280s
  assert.ok(Math.abs(synOut.ordNoSug.sec - 280) < 0.1);
  // Optimal: 0->200->600->1000->1200 = 1200 yd / 10 = 120s
  assert.ok(Math.abs(synOut.ordSug.sugSec - 120) < 0.1);
  assert.ok(Math.abs(synOut.ordSug.saved - 160) < 0.1);
  assert.deepEqual(synOut.ordSug.sugOrder, [3, 2, 1, 4]);
  assert.equal(synOut.ordSug.sugPlanSec, synOut.ordSug.sugSec);

  assert.equal(synOut.fastFree.mode, 'fastest');
  assert.ok(Math.abs(synOut.fastFree.sec - 120) < 0.1);
  assert.deepEqual(synOut.fastFree.order, [3, 2, 1, 4]);
  assert.ok(synOut.fastFree.searches <= 16);

  assert.equal(synOut.fastPin.order[3], 4);
  assert.ok(Math.abs(synOut.fastPin.sec - 120) < 0.1);

  assert.equal(synOut.alreadyOpt.saved, 0);
  assert.deepEqual(synOut.alreadyOpt.order, [1, 2, 3, 4]);

  assert.equal(synOut.twoPin.searches, 0);
  assert.deepEqual(synOut.twoPin.order, [1, 2]);

  // Real TransitGraph 3-stop out-of-order Horde trip: Crossroads -> Ratchet -> Durotar (Razor Hill / Orgrimmar)
  const realStops = [
    hub('fp40'), // Gadgetzan (far south)
    hub('fp80'), // Ratchet (middle)
    hub('fp25'), // Crossroads (near Orgrimmar)
  ];
  const realOut = JSON.parse(h.exec(`
    local MR = Transit.MultiRoute
    local baseCtx = {
      faction = "Horde",
      now = 1000,
      origin = ${toLua(hub('fp23'))}, -- Orgrimmar
      speeds = { run = 7.0, mounted = 11.2 },
      knownTaxi = "all",
      hearth = nil,
      teleports = {},
      epochs = {},
    }
    local ord = MR.SolveAndChain(TransitGraph, baseCtx, ${toLua(realStops)}, { mode = "ordered", compareWithCurrent = true })
    local fast = MR.SolveAndChain(TransitGraph, baseCtx, ${toLua(realStops)}, { mode = "fastest" })
    return __json({
      ordSec = ord.totalSeconds,
      sugSaved = ord.suggest.savedSeconds,
      sugSec = ord.suggest.totalSeconds,
      sugOrder = ord.suggest.order,
      fastComplete = fast.complete,
      fastSec = fast.totalSeconds,
      fastOrder = fast.order,
      fastSearches = fast.matrixSearches,
    })
  `));

  assert.equal(realOut.fastComplete, true);
  assert.ok(realOut.fastSearches <= 9);
  assert.ok(realOut.sugSaved > 10, 'expected Suggest order to save significant time on out-of-order Kalimdor stops');
  assert.ok(Math.abs(realOut.fastSec - realOut.sugSec) < EPS);
  assert.deepEqual(realOut.fastOrder, realOut.sugOrder);
});

test('PlanAsync runs via Jobs.Foreground("plan") coroutine, yields across frames, resolves Nav.SettingBans, and skips Terrain', () => {
  const h = newState();
  h.file('tools/test/wow-mock.lua');
  // Load TOC up to Core/Main.lua (so State, Jobs, MultiRoute, and Nav exist)
  const upToMain = [];
  for (const f of TOC) {
    upToMain.push(f);
    if (f === 'Core/Main.lua') break;
  }
  for (const f of upToMain) h.file(f);

  const stops = [
    hub('fp25'), // Crossroads
    hub('fp80'), // Ratchet
    hub('fp22'), // Thunder Bluff
  ];
  const out = JSON.parse(h.exec(`
    local MR = Transit.MultiRoute
    local terrainCalled = false
    if Transit.Terrain then
      local origCosts = Transit.Terrain.Costs
      Transit.Terrain.Costs = function(...) terrainCalled = true; return origCosts(...) end
    end

    -- Force hearth disabled via Nav.Settings so we verify dynamic WS.Nav.SettingBans()
    Transit.Nav.Settings().useHearth = false

    local donePlan, doneErr, doneCtx
    local j = MR.PlanAsync(${toLua(stops)}, { mode = "fastest" }, function(plan, err, ctx)
      donePlan, doneErr, doneCtx = plan, err, ctx
    end)

    local steps = 0
    for i = 1, 2000 do
      __tick(0.05)
      steps = i
      if donePlan or doneErr then break end
    end

    return __json({
      fgName = j and j.name or nil,
      frames = j and j.frames or 0,
      steps = steps,
      err = doneErr,
      complete = donePlan and donePlan.complete or false,
      mode = donePlan and donePlan.mode or nil,
      searches = donePlan and donePlan.matrixSearches or 0,
      banHearth = doneCtx and doneCtx.bans and doneCtx.bans.modes and doneCtx.bans.modes.hearth or false,
      terrainCalled = terrainCalled,
      legCount = donePlan and #donePlan.legs or 0,
    })
  `));

  assert.equal(out.fgName, 'plan');
  assert.ok(out.frames > 1, `expected PlanAsync to yield across >1 frames, got ${out.frames}`);
  assert.equal(out.err, undefined);
  assert.equal(out.complete, true);
  assert.equal(out.mode, 'fastest');
  assert.equal(out.banHearth, true, 'PlanAsync must apply Nav.SettingBans()');
  assert.equal(out.terrainCalled, false, 'BuildMatrix/PlanAsync must not block on Terrain.Costs');
  assert.equal(out.legCount, 3);
  assert.ok(out.searches <= 9);
});

test('6-stop real TransitGraph SolveAndChain with Hearthstone respects <= 42 searches and fixedEnd', () => {
  const h = getPlanner();
  const stops6 = [
    hub('fp40'), // Gadgetzan
    hub('fp25'), // Crossroads
    hub('fp80'), // Ratchet
    hub('fp22'), // Thunder Bluff
    hub('fp79'), // Camp Taurajo
    hub('fp11'), // Undercity (pinned last when fixedEnd=true)
  ];
  const hearth = hub('fp23'); // Orgrimmar
  hearth.readyAt = 0;

  const out = JSON.parse(h.exec(`
    local MR = Transit.MultiRoute
    local baseCtx = {
      faction = "Horde",
      now = 1000,
      origin = ${toLua(hub('fp73'))}, -- Camp Mojache / south Kalimdor
      speeds = { run = 7.0, mounted = 11.2 },
      knownTaxi = "all",
      hearth = ${toLua(hearth)},
      teleports = {},
      epochs = { OG_UC = { e = 1000, acc = 0 } },
    }
    local plan = MR.SolveAndChain(TransitGraph, baseCtx, ${toLua(stops6)}, { mode = "fastest", fixedEnd = true })
    return __json({
      complete = plan.complete,
      legCount = #plan.legs,
      searches = plan.matrixSearches,
      order = plan.order,
      totalSeconds = plan.totalSeconds,
    })
  `));

  assert.equal(out.complete, true);
  assert.equal(out.legCount, 6);
  assert.ok(out.searches <= 42, `expected <= 42 searches, got ${out.searches}`);
  assert.equal(out.order[5], 6, 'fixedEnd must pin stop 6 last');
  assert.ok(out.totalSeconds > 0);
});

test('Lua 5.1 pcall yield safety: PlanAsync & OptimizeAndPlan never yield inside pcall/xpcall and validate inputs upfront', () => {
  const h = newState();
  h.file('tools/test/wow-mock.lua');
  const upToMain = [];
  for (const f of TOC) {
    upToMain.push(f);
    if (f === 'Core/Main.lua') break;
  }
  for (const f of upToMain) h.file(f);

  const stops = [
    hub('fp25'), // Crossroads
    hub('fp80'), // Ratchet
    hub('fp22'), // Thunder Bluff
    hub('fp79'), // Camp Taurajo
  ];
  const out = JSON.parse(h.exec(`
    local MR = Transit.MultiRoute
    local pcallDepth = 0
    local yieldsObserved = 0
    local origPcall = pcall
    local origXpcall = xpcall
    local origYield = coroutine.yield

    local function finishCall(...)
      pcallDepth = pcallDepth - 1
      return ...
    end
    pcall = function(fn, ...)
      pcallDepth = pcallDepth + 1
      return finishCall(origPcall(fn, ...))
    end
    xpcall = function(fn, msgh, ...)
      pcallDepth = pcallDepth + 1
      return finishCall(origXpcall(fn, msgh, ...))
    end
    coroutine.yield = function(...)
      yieldsObserved = yieldsObserved + 1
      if pcallDepth > 0 then
        error("attempt to yield across metamethod/C-call boundary (pcallDepth=" .. pcallDepth .. ")", 2)
      end
      return origYield(...)
    end

    -- 1) PlanAsync across multiple Jobs.Step() frames
    local pPlan, pErr
    local j1 = MR.PlanAsync(${toLua(stops)}, { mode = "fastest" }, function(plan, err)
      pPlan, pErr = plan, err
    end)
    for i = 1, 2000 do
      __tick(0.05)
      if pPlan or pErr then break end
    end
    local yieldsAfterPlanAsync = yieldsObserved

    -- 2) OptimizeAndPlan across multiple Jobs.Step() frames
    local baseCtx = {
      faction = "Horde",
      now = 1000,
      origin = ${toLua(hub('fp23'))},
      speeds = { run = 7.0, mounted = 11.2 },
      knownTaxi = "all",
    }
    local oPlan, oErr
    local j2 = MR.OptimizeAndPlan(TransitGraph, baseCtx, ${toLua(stops)}, { mode = "ordered", compareWithCurrent = true }, function(plan, err)
      oPlan, oErr = plan, err
    end)
    for i = 1, 2000 do
      __tick(0.05)
      if oPlan or oErr then break end
    end
    local yieldsAfterOpt = yieldsObserved - yieldsAfterPlanAsync

    -- 3) Upfront validation returns clean errors without throwing
    local err7P, err7O, errOrigin, errFaction
    local stops7 = {}
    for i = 1, 7 do stops7[i] = ${toLua(hub('fp25'))} end
    MR.PlanAsync(stops7, { mode = "fastest" }, function(_, err) err7P = err end)
    __tick(0.05)
    MR.OptimizeAndPlan(TransitGraph, baseCtx, stops7, { mode = "fastest" }, function(_, err) err7O = err end)
    __tick(0.05)
    MR.OptimizeAndPlan(TransitGraph, { faction = "Horde" }, ${toLua(stops)}, {}, function(_, err) errOrigin = err end)
    __tick(0.05)
    MR.OptimizeAndPlan(TransitGraph, { faction = "Neutral", origin = baseCtx.origin }, ${toLua(stops)}, {}, function(_, err) errFaction = err end)
    __tick(0.05)

    pcall = origPcall
    xpcall = origXpcall
    coroutine.yield = origYield

    return __json({
      pComplete = pPlan and pPlan.complete or false,
      pErr = pErr,
      pFrames = j1 and j1.frames or 0,
      yieldsPlanAsync = yieldsAfterPlanAsync,
      oComplete = oPlan and oPlan.complete or false,
      oErr = oErr,
      oFrames = j2 and j2.frames or 0,
      yieldsOpt = yieldsAfterOpt,
      err7P = err7P,
      err7O = err7O,
      errOrigin = errOrigin,
      errFaction = errFaction,
    })
  `));

  assert.equal(out.pErr, undefined);
  assert.equal(out.pComplete, true);
  assert.ok(out.pFrames > 1, `expected PlanAsync frames > 1, got ${out.pFrames}`);
  assert.ok(out.yieldsPlanAsync > 0, 'expected coroutine.yield during PlanAsync');

  assert.equal(out.oErr, undefined);
  assert.equal(out.oComplete, true);
  assert.ok(out.oFrames > 1, `expected OptimizeAndPlan frames > 1, got ${out.oFrames}`);
  assert.ok(out.yieldsOpt > 0, 'expected coroutine.yield during OptimizeAndPlan');

  assert.ok(out.err7P && out.err7P.includes('at most 6'));
  assert.ok(out.err7O && out.err7O.includes('at most 6'));
  assert.ok(out.errOrigin && out.errOrigin.includes('origin'));
  assert.ok(out.errFaction && out.errFaction.includes('faction'));
});

test('Reservation enforcement: real TransitGraph Horde Shaman 4-stop trip preserves hearthLeg & astralLeg', () => {
  const h = getPlanner();
  const stops = [
    hub('fp80'), // Ratchet
    hub('fp22'), // Thunder Bluff
    hub('fp79'), // Camp Taurajo
    hub('fp11'), // Undercity (fixedEnd)
  ];
  const hearth = hub('fp23'); // Orgrimmar
  hearth.readyAt = 1000;

  const out = JSON.parse(h.exec(`
    local MR = Transit.MultiRoute
    local baseCtx = {
      faction = "Horde",
      class = "SHAMAN",
      now = 1000,
      origin = ${toLua(hub('fp40'))}, -- Gadgetzan
      speeds = { run = 7.0, mounted = 11.2 },
      knownTaxi = "all",
      hearth = ${toLua(hearth)},
      teleports = { { spell = 556, readyAt = 1000 } },
      epochs = { OG_UC = { e = 1000, acc = 0 }, UC_GG = { e = 1000, acc = 0 } },
      bans = { modes = {}, keys = { ["portal@test"] = true } },
    }
    local snapBans = __json(baseCtx.bans)

    local matrix = MR.BuildMatrix(TransitGraph, baseCtx, ${toLua(stops)})
    local solved = MR.SolveOrder(matrix, ${toLua(stops)}, { fixedEnd = true })

    local hookLegs = 0
    local fast = MR.SolveAndChain(TransitGraph, baseCtx, ${toLua(stops)}, {
      mode = "fastest",
      fixedEnd = true,
      prepareLegCtx = function(legCtx, i)
        hookLegs = hookLegs + 1
      end,
    })

    local ord = MR.SolveAndChain(TransitGraph, baseCtx, ${toLua(stops)}, {
      mode = "ordered",
      fixedEnd = true,
      compareWithCurrent = true,
    })

    return __json({
      sameBans = (__json(baseCtx.bans) == snapBans),
      solvedOrder = solved.order,
      solvedHearthLeg = solved.hearthLeg,
      solvedAstralLeg = solved.astralLeg,
      fastComplete = fast.complete,
      fastOrder = fast.order,
      fastHearthLeg = fast.hearthLeg,
      fastAstralLeg = fast.astralLeg,
      fastTotal = fast.totalSeconds,
      l2H = fast.legs[2].usedHearth,
      l3A = fast.legs[3].usedAstral,
      l4A = fast.legs[4].usedAstral,
      hookLegs = hookLegs,
      sugTotal = ord.suggest.totalSeconds,
      sugL4A = ord.suggest.plan.legs[4].usedAstral,
    })
  `));

  assert.equal(out.sameBans, true, 'baseCtx.bans must not be mutated');
  assert.equal(out.hookLegs, 4, 'caller opts.prepareLegCtx must still be invoked for each leg');
  assert.equal(out.solvedHearthLeg, 2);
  assert.equal(out.solvedAstralLeg, 4);
  assert.deepEqual(out.solvedOrder, [3, 1, 2, 4]);

  assert.equal(out.fastComplete, true);
  assert.deepEqual(out.fastOrder, [3, 1, 2, 4]);
  assert.equal(out.fastHearthLeg, 2);
  assert.equal(out.fastAstralLeg, 4);
  assert.equal(out.l2H, true);
  assert.equal(out.l3A, false, 'Astral Recall must NOT be burned greedily on leg 3');
  assert.equal(out.l4A, true, 'Astral Recall must be reserved for leg 4');
  assert.ok(out.fastTotal < 1120, `expected < 1120s (around 1103.23s), got ${out.fastTotal}`);

  assert.equal(out.sugL4A, true);
  assert.ok(out.sugTotal < 1120, `expected Suggest < 1120s, got ${out.sugTotal}`);
});

test('Reservation enforcement: synthetic one-way island trap reserves Hearthstone for island return', () => {
  const h = getPlanner();
  const out = JSON.parse(h.exec(`
    local MR = Transit.MultiRoute
    -- Map 99 (mainland) -> one-way portal to Map 98 (island with no return except Hearthstone).
    -- Origin=(0,0), Bind=(1200,0), S2=(1000,0), pMain=(1000,50) -> pIsland=(0,0) on Map 98, S1=(50,0) on Map 98, S3=(1200,0).
    local islandGraph = {
      meta = { factions = 3 },
      hubs = {
        { id = "pMain", name = "MainPortal", map = 99, x = 1000, y = 50, kind = "portal", faction = 3 },
        { id = "pIsland", name = "IslandArrival", map = 98, x = 0, y = 0, kind = "portal", faction = 3 },
      },
      walk = {},
      flights = {},
      transports = {},
      portals = {
        { from = "pMain", to = "pIsland", faction = 3, seconds = 5 },
        { from = "pIsland", to = "pIsland", faction = 3, seconds = 9999 },
      },
      teleports = {},
      regions = {},
      inns = {},
    }
    local baseCtx = {
      faction = "Horde",
      now = 0,
      origin = { name = "Origin", map = 99, x = 0, y = 0 },
      speeds = { run = 10, mounted = 10 },
      knownTaxi = {},
      hearth = { name = "Bind", map = 99, x = 1200, y = 0, readyAt = 0 },
      params = { detour = 1.0, hearthCast = 10, loading = 8, mountUpMinYards = 99999 },
    }
    local stops = {
      { name = "S1_Island", map = 98, x = 50, y = 0 },
      { name = "S2_Main", map = 99, x = 1000, y = 0 },
      { name = "S3_End", map = 99, x = 1200, y = 0 },
    }

    local matrix = MR.BuildMatrix(islandGraph, baseCtx, stops)
    local solved = MR.SolveOrder(matrix, stops, { fixedEnd = true })
    local fast = MR.SolveAndChain(islandGraph, baseCtx, stops, { mode = "fastest", fixedEnd = true })

    return __json({
      solvedOrder = solved.order,
      solvedHearthLeg = solved.hearthLeg,
      solvedEst = solved.estSeconds,
      fastComplete = fast.complete,
      fastOrder = fast.order,
      fastTotal = fast.totalSeconds,
      l1H = fast.legs[1].usedHearth,
      l2H = fast.legs[2].usedHearth,
      l3H = fast.legs[3].usedHearth,
    })
  `));

  assert.deepEqual(out.solvedOrder, [2, 1, 3]);
  assert.equal(out.solvedHearthLeg, 3);
  assert.ok(Math.abs(out.solvedEst - 141) < 0.1, `expected ~141s, got ${out.solvedEst}`);

  assert.equal(out.fastComplete, true);
  assert.deepEqual(out.fastOrder, [2, 1, 3]);
  assert.equal(out.l1H, false, 'Hearthstone must NOT be burned greedily on leg 1');
  assert.equal(out.l2H, false);
  assert.equal(out.l3H, true, 'Hearthstone must be reserved for leg 3 island exit');
  assert.ok(Math.abs(out.fastTotal - 141) < 0.1, `expected ~141s (not ~3638s), got ${out.fastTotal}`);
});

test('Chain per-spell tp.cast, BuildMatrix faction check on 556, and Suggest fixesUnreachable', () => {
  const h = getPlanner();
  const out = JSON.parse(h.exec(`
    local MR = Transit.MultiRoute
    local customGraph = {
      meta = { factions = 3 },
      hubs = {
        { id = "pMain", name = "MainPortal", map = 99, x = 100, y = 0, kind = "portal", faction = 3 },
        { id = "pIsland", name = "IslandArrival", map = 98, x = 0, y = 0, kind = "portal", faction = 3 },
      },
      walk = {},
      flights = {},
      transports = {},
      portals = {
        { from = "pMain", to = "pIsland", faction = 3, seconds = 5 },
        { from = "pIsland", to = "pIsland", faction = 3, seconds = 9999 },
      },
      teleports = {
        -- Alliance-only Astral Recall (556) with custom cast time 4
        { spell = 556, name = "Astral Recall", class = "SHAMAN", faction = 1, level = 30, cast = 4, hearth = true },
        -- Custom teleport with cast = 3 (no params.teleportCast override)
        { spell = 99999, name = "CustomGate", class = "MAGE", faction = 2, level = 20, cast = 3,
          to = { name = "GateDest", map = 99, x = 1000, y = 0 } },
      },
      regions = {},
      inns = {},
    }

    -- 1) Chain resolves tp.cast = 3 from graph.teleports when params.teleportCast == nil
    local mageCtx = {
      faction = "Horde",
      class = "MAGE",
      now = 500,
      origin = { name = "O", map = 99, x = 0, y = 0 },
      speeds = { run = 10, mounted = 10 },
      knownTaxi = {},
      teleports = { { spell = 99999, readyAt = 0 } },
      params = { detour = 1.0, mountUpMinYards = 99999 },
    }
    local tpPlan = MR.Chain(customGraph, mageCtx, {
      { name = "GateDest", map = 99, x = 1000, y = 0 },
    }, { teleportCooldowns = { [99999] = 100 } })

    -- 2) BuildMatrix checks gtp.faction against baseCtx.faction for spell 556
    local hordeShamanCtx = {
      faction = "Horde",
      class = "SHAMAN",
      now = 0,
      origin = { name = "O", map = 99, x = 0, y = 0 },
      speeds = { run = 10, mounted = 10 },
      knownTaxi = {},
      hearth = { name = "Bind", map = 99, x = 500, y = 0, readyAt = 0 },
      teleports = { { spell = 556, readyAt = 0 } },
      params = { detour = 1.0, mountUpMinYards = 99999 },
    }
    local mat = MR.BuildMatrix(customGraph, hordeShamanCtx, {
      { name = "S1", map = 99, x = 50, y = 0 },
      { name = "S2", map = 99, x = 150, y = 0 },
    })

    -- 3) SolveAndChain ordered Suggest sets fixesUnreachable = true when current is incomplete and suggested is complete
    local noHearthCtx = {
      faction = "Horde",
      now = 0,
      origin = { name = "O", map = 99, x = 0, y = 0 },
      speeds = { run = 10, mounted = 10 },
      knownTaxi = {},
      hearth = nil,
      params = { detour = 1.0, loading = 8, mountUpMinYards = 99999 },
    }
    local badOrder = {
      { name = "IslandStop", map = 98, x = 50, y = 0 },
      { name = "MainStop", map = 99, x = 200, y = 0 },
    }
    local ord = MR.SolveAndChain(customGraph, noHearthCtx, badOrder, { mode = "ordered", compareWithCurrent = true })

    return __json({
      tpReadyAt = tpPlan.usedCooldowns.teleports[99999],
      matHasAstral = mat.hasAstral,
      ordComplete = ord.complete,
      sugComplete = ord.suggest.plan.complete,
      sugFixesUnreachable = ord.suggest.fixesUnreachable,
      sugSavedIsHuge = (ord.suggest.savedSeconds == math.huge),
      sugOrder = ord.suggest.order,
    })
  `));

  assert.equal(out.tpReadyAt, 603, 'expected depart (500) + tp.cast (3) + cd (100) = 603');
  assert.equal(out.matHasAstral, false, 'Alliance-only 556 must not enable hasAstral for Horde Shaman');
  assert.equal(out.ordComplete, false);
  assert.equal(out.sugComplete, true);
  assert.equal(out.sugFixesUnreachable, true);
  assert.equal(out.sugSavedIsHuge, true);
  assert.deepEqual(out.sugOrder, [2, 1]);
});

test('N=2 fixedEnd=true in fastest mode reserves Hearthstone & Astral Recall on synthetic island and real TransitGraph', () => {
  const h = getPlanner();
  const hearth = hub('fp23'); // Orgrimmar
  hearth.readyAt = 1000;
  const twoStopsReal = [
    hub('fp22'), // Thunder Bluff
    hub('fp11'), // Undercity (pinned last)
  ];

  const out = JSON.parse(h.exec(`
    local MR = Transit.MultiRoute

    -- 1) Synthetic 2-stop one-way island trap (fixedEnd = true)
    local islandGraph = {
      meta = { factions = 3 },
      hubs = {
        { id = "pMain", name = "MainPortal", map = 99, x = 1000, y = 0, kind = "portal", faction = 3 },
        { id = "pIsland", name = "IslandArrival", map = 98, x = 0, y = 0, kind = "portal", faction = 3 },
      },
      walk = {},
      flights = {},
      transports = {},
      portals = {
        { from = "pMain", to = "pIsland", faction = 3, seconds = 5 },
        { from = "pIsland", to = "pIsland", faction = 3, seconds = 9999 },
      },
      teleports = {
        { spell = 556, name = "Astral Recall", class = "SHAMAN", faction = 3, level = 30, cast = 10, hearth = true },
      },
      regions = {},
      inns = {},
    }
    local islandStops = {
      { name = "S1_Island", map = 98, x = 50, y = 0 },
      { name = "S2_Bind", map = 99, x = 1200, y = 0 },
    }
    local synHearthCtx = {
      faction = "Horde",
      now = 0,
      origin = { name = "Origin", map = 99, x = 0, y = 0 },
      speeds = { run = 10, mounted = 10 },
      knownTaxi = {},
      hearth = { name = "Bind", map = 99, x = 1200, y = 0, readyAt = 0 },
      params = { detour = 1.0, hearthCast = 10, loading = 8, mountUpMinYards = 99999 },
    }
    local synH = MR.SolveAndChain(islandGraph, synHearthCtx, islandStops, { mode = "fastest", fixedEnd = true })

    local synAstralCtx = {
      faction = "Horde",
      class = "SHAMAN",
      now = 0,
      origin = { name = "Origin", map = 99, x = 0, y = 0 },
      speeds = { run = 10, mounted = 10 },
      knownTaxi = {},
      hearth = { name = "Bind", map = 99, x = 1200, y = 0, readyAt = 0 },
      teleports = { { spell = 556, readyAt = 0 } },
      bans = { modes = { hearth = true }, keys = {} },
      params = { detour = 1.0, hearthCast = 10, teleportCast = 10, loading = 8, mountUpMinYards = 99999 },
    }
    local synA = MR.SolveAndChain(islandGraph, synAstralCtx, islandStops, { mode = "fastest", fixedEnd = true })

    -- 2) Real TransitGraph N=2 fixedEnd=true: Ratchet -> { Thunder Bluff, Undercity }
    local realHearthCtx = {
      faction = "Horde",
      class = "WARRIOR",
      now = 1000,
      origin = ${toLua(hub('fp80'))}, -- Ratchet
      speeds = { run = 7.0, mounted = 11.2 },
      knownTaxi = "all",
      hearth = ${toLua(hearth)},
      teleports = {},
      epochs = { OG_UC = { e = 1000, acc = 0 }, UC_GG = { e = 1000, acc = 0 } },
    }
    local realH = MR.SolveAndChain(TransitGraph, realHearthCtx, ${toLua(twoStopsReal)}, { mode = "fastest", fixedEnd = true })

    local realAstralCtx = {
      faction = "Horde",
      class = "SHAMAN",
      now = 1000,
      origin = ${toLua(hub('fp80'))}, -- Ratchet
      speeds = { run = 7.0, mounted = 11.2 },
      knownTaxi = "all",
      hearth = { name = "Orgrimmar", map = ${hearth.map}, x = ${hearth.x}, y = ${hearth.y}, readyAt = 99999 },
      teleports = { { spell = 556, readyAt = 1000 } },
      epochs = { OG_UC = { e = 1000, acc = 0 }, UC_GG = { e = 1000, acc = 0 } },
    }
    local realA = MR.SolveAndChain(TransitGraph, realAstralCtx, ${toLua(twoStopsReal)}, { mode = "fastest", fixedEnd = true })

    return __json({
      synH = {
        complete = synH.complete, order = synH.order, hearthLeg = synH.hearthLeg,
        searches = synH.matrixSearches, total = synH.totalSeconds,
        l1H = synH.legs[1].usedHearth, l2H = synH.legs[2].usedHearth,
      },
      synA = {
        complete = synA.complete, order = synA.order, astralLeg = synA.astralLeg,
        searches = synA.matrixSearches, total = synA.totalSeconds,
        l1A = synA.legs[1].usedAstral, l2A = synA.legs[2].usedAstral,
      },
      realH = {
        complete = realH.complete, order = realH.order, hearthLeg = realH.hearthLeg,
        searches = realH.matrixSearches, total = realH.totalSeconds,
        l1H = realH.legs[1].usedHearth, l2H = realH.legs[2].usedHearth,
      },
      realA = {
        complete = realA.complete, order = realA.order, astralLeg = realA.astralLeg,
        searches = realA.matrixSearches, total = realA.totalSeconds,
        l1A = realA.legs[1].usedAstral, l2A = realA.legs[2].usedAstral,
      },
    })
  `));

  assert.equal(out.synH.complete, true);
  assert.deepEqual(out.synH.order, [1, 2]);
  assert.equal(out.synH.hearthLeg, 2);
  assert.ok(out.synH.searches > 0 && out.synH.searches <= 6);
  assert.equal(out.synH.l1H, false);
  assert.equal(out.synH.l2H, true);
  assert.ok(Math.abs(out.synH.total - 136) < 0.1, `expected ~136s (not 3628s), got ${out.synH.total}`);

  assert.equal(out.synA.complete, true);
  assert.deepEqual(out.synA.order, [1, 2]);
  assert.equal(out.synA.astralLeg, 2);
  assert.ok(out.synA.searches > 0 && out.synA.searches <= 6);
  assert.equal(out.synA.l1A, false);
  assert.equal(out.synA.l2A, true);
  assert.ok(Math.abs(out.synA.total - 136) < 0.1, `expected ~136s (not 928s), got ${out.synA.total}`);

  assert.equal(out.realH.complete, true);
  assert.deepEqual(out.realH.order, [1, 2]);
  assert.equal(out.realH.hearthLeg, 2);
  assert.ok(out.realH.searches > 0 && out.realH.searches <= 6);
  assert.equal(out.realH.l1H, false);
  assert.equal(out.realH.l2H, true);
  assert.ok(out.realH.total < 780, `expected < 780s (not 1056.57s), got ${out.realH.total}`);

  assert.equal(out.realA.complete, true);
  assert.deepEqual(out.realA.order, [1, 2]);
  assert.equal(out.realA.astralLeg, 2);
  assert.ok(out.realA.searches > 0 && out.realA.searches <= 6);
  assert.equal(out.realA.l1A, false);
  assert.equal(out.realA.l2A, true);
  assert.ok(out.realA.total < 780, `expected < 780s (not 1056.57s), got ${out.realA.total}`);
});

test('Opportunistic mid-trip Hearthstone/Astral Recall when solved.hearthLeg/astralLeg is nil and boat schedule shifts', () => {
  const h = getPlanner();
  const out = JSON.parse(h.exec(`
    local MR = Transit.MultiRoute
    -- Boat B1 departs dMain (600,0) on Map 99 at t = 10 mod 300 (15s ride) to dIsle (0,0) on Map 98.
    -- At t = 0 (matrix estimate), S1->S2 via boat takes 25s (< 48s hearth/astral), so SolveOrder picks hearthLeg = nil.
    -- During Chain, Leg 1 (0 -> 600) arrives at t = 60 (> readyAt = 50), missing the t = 10 boat (next = 310 -> 265s).
    -- With banAllHearth/banAllAstral removed, Chain opportunistically uses Hearthstone / Astral Recall on Leg 2 (~108s vs 325s).
    local boatGraph = {
      meta = { factions = 3 },
      hubs = {
        { id = "dMain", name = "MainDock", map = 99, x = 600, y = 0, kind = "dock", route = "B1", dock = 1, faction = 3 },
        { id = "dIsle", name = "IsleDock", map = 98, x = 0, y = 0, kind = "dock", route = "B1", dock = 2, faction = 3 },
      },
      walk = {},
      flights = {},
      transports = {
        {
          key = "B1",
          kind = "boat",
          faction = 3,
          period = 300,
          docks = {
            { hub = "dMain", arrive = 0, depart = 10 },
            { hub = "dIsle", arrive = 25, depart = 150 },
          },
        },
      },
      portals = {},
      teleports = {
        { spell = 556, name = "Astral Recall", class = "SHAMAN", faction = 3, level = 30, cast = 10, hearth = true },
      },
      regions = {},
      inns = {},
    }
    local stops = {
      { name = "S1_Dock", map = 99, x = 600, y = 0 },
      { name = "S2_Isle", map = 98, x = 0, y = 0 },
    }
    local epochs = { B1 = { e = 0, acc = 0 } }

    local hCtx = {
      faction = "Horde",
      now = 0,
      origin = { name = "Origin", map = 99, x = 0, y = 0 },
      speeds = { run = 10, mounted = 10 },
      knownTaxi = {},
      hearth = { name = "Bind", map = 98, x = 300, y = 0, readyAt = 50 },
      epochs = epochs,
      params = { detour = 1.0, hearthCast = 10, loading = 8, mountUpMinYards = 99999 },
    }
    local hMat = MR.BuildMatrix(boatGraph, hCtx, stops)
    local hSolved = MR.SolveOrder(hMat, stops, { fixedEnd = true })
    local hFast = MR.SolveAndChain(boatGraph, hCtx, stops, { mode = "fastest", fixedEnd = true })

    local aCtx = {
      faction = "Horde",
      class = "SHAMAN",
      now = 0,
      origin = { name = "Origin", map = 99, x = 0, y = 0 },
      speeds = { run = 10, mounted = 10 },
      knownTaxi = {},
      hearth = { name = "Bind", map = 98, x = 300, y = 0, readyAt = 99999 },
      teleports = { { spell = 556, readyAt = 50 } },
      epochs = epochs,
      params = { detour = 1.0, hearthCast = 10, teleportCast = 10, loading = 8, mountUpMinYards = 99999 },
    }
    local aMat = MR.BuildMatrix(boatGraph, aCtx, stops)
    local aSolved = MR.SolveOrder(aMat, stops, { fixedEnd = true })
    local aFast = MR.SolveAndChain(boatGraph, aCtx, stops, { mode = "fastest", fixedEnd = true })

    return __json({
      hSolvedLeg = hSolved.hearthLeg,
      hFastTotal = hFast.totalSeconds,
      hFastL2H = hFast.legs[2].usedHearth,
      aSolvedLeg = aSolved.astralLeg,
      aFastTotal = aFast.totalSeconds,
      aFastL2A = aFast.legs[2].usedAstral,
    })
  `));

  assert.equal(out.hSolvedLeg, undefined, 'DP at t=0 must set hearthLeg = nil');
  assert.equal(out.hFastL2H, true, 'Chain must opportunistically use Hearthstone on Leg 2');
  assert.ok(Math.abs(out.hFastTotal - 108) < 0.1, `expected ~108s (not 325s), got ${out.hFastTotal}`);

  assert.equal(out.aSolvedLeg, undefined, 'DP at t=0 must set astralLeg = nil');
  assert.equal(out.aFastL2A, true, 'Chain must opportunistically use Astral Recall on Leg 2');
  assert.ok(Math.abs(out.aFastTotal - 108) < 0.1, `expected ~108s (not 325s), got ${out.aFastTotal}`);
});

test('validatePlanInputs rejects malformed baseCtx.origin missing map/x/y via cb(nil, "missing origin")', () => {
  const h = newState();
  h.file('tools/test/wow-mock.lua');
  const upToMain = [];
  for (const f of TOC) {
    upToMain.push(f);
    if (f === 'Core/Main.lua') break;
  }
  for (const f of upToMain) h.file(f);

  const stops = [hub('fp25'), hub('fp80')];
  const out = JSON.parse(h.exec(`
    local MR = Transit.MultiRoute
    local results = {}
    local cases = {
      emptyOrigin = { faction = "Horde", origin = { name = "Empty" } },
      noX = { faction = "Horde", origin = { map = 1413, y = 0 } },
      noY = { faction = "Horde", origin = { map = 1413, x = 0 } },
      notTable = { faction = "Horde", origin = "Orgrimmar" },
    }
    for k, ctx in pairs(cases) do
      local gotPlan, gotErr
      MR.OptimizeAndPlan(TransitGraph, ctx, ${toLua(stops)}, { mode = "fastest" }, function(p, e)
        gotPlan, gotErr = p, e
      end)
      __tick(0.05)
      results[k] = { hasPlan = (gotPlan ~= nil), err = gotErr }
    end
    return __json(results)
  `));

  for (const key of ['emptyOrigin', 'noX', 'noY', 'notTable']) {
    assert.equal(out[key].hasPlan, false, `${key} should not produce a plan`);
    assert.equal(out[key].err, 'missing origin', `${key} should return "missing origin"`);
  }
});


// ---------------------------------------------------------------------------------------------------------------
//  Migrated from e2e/tier2-boundaries F2-F4 (WP-C3.3): real-graph chain / matrix / DP boundaries (E2E fixtures, golden DB2 numbers)
// ---------------------------------------------------------------------------------------------------------------
{
  const { describe, before, beforeEach } = require('node:test');
  const { createE2ESession: createSession, FIXTURES, luaVal } = require('./session');
  const A = FIXTURES.ALLIANCE, H = FIXTURES.HORDE, S = FIXTURES.SETS;
  const approx = (actual, expected, tol = 2.0, label = 'value') => assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= tol, `${label}: expected ~${expected} (±${tol}), got ${actual}`);
  describe("Real TransitGraph Chain / BuildMatrix / SolveAndChain boundaries", () => {
    let s;
    before(() => { s = createSession({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' }); });
    beforeEach(() => { s.reset({ faction: 'Alliance', pos: { map: 0, x: A.SW.x, y: A.SW.y }, knownTaxi: 'all', epochs: 'clear' }); });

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

    test('T2-F2-05: Margin < acc across a leg boundary gives the departure up: next cycle, not flagged tight', () => {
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
      assert.equal(out.tight, false, 'a whole-period wait is not a tight connection (the flag marks close catches)');
      assert.ok(out.wait > 300, `waits for next zeppelin (~358s), got ${out.wait}`);
      s.assertNoLuaErrors();
    });


    test('T2-F2-05b: A close catch across a leg boundary (acc <= margin < max(15, acc + 10)) is flagged tight', () => {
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
        -- Set dep0 = arr1 + 10 so arrival at dock is ~8s before dep0 (>= acc = 5.0, < 15).
        Transit.Clock.Calibrate("OG_UC", arr1 + 10 - 60, 5.0, "ride", nil, ${t0})
        local ctx = Transit.State.BuildCtx(${luaVal(dockOG)})
        local r = Transit.MultiRoute.Chain(TransitGraph, ctx, ${luaVal([dockOG, H.UC])})
        local tight, wait = false, 0
        for _, l in ipairs(r.legs[2].it.legs) do
          if l.mode == "zeppelin" then tight = l.tight == true; wait = l.wait or 0 end
        end
        return { tight = tight, wait = wait }
      end)()`);
      assert.equal(out.tight, true, 'caught with ~8 s to spare: tight');
      assert.ok(out.wait > 5 && out.wait < 15, `boards the calibrated departure, got ${out.wait}`);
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
}
