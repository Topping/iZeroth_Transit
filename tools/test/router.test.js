'use strict';
// Router property and scenario tests. Uses tools/out/graph.json when built, else committed Data/Graph.lua.

const test = require('node:test');
const assert = require('node:assert/strict');
const { plan, nextDeparture, modeSeq } = require('../lib/router');
const { newState, PLANNER_FILES } = require('./lua-harness');

// tools/out/graph.json when built, else committed Data/Graph.lua + Data/Zones.lua (fresh checkout / CI)
const { graph } = require('./graph-loader');
const hub = id => { const h = graph.hubs.find(x => x.id === id); assert.ok(h, 'no hub ' + id); return { name: h.name, map: h.map, x: h.x, y: h.y }; };
const route = key => graph.transports.find(t => t.key === key);
const MOUNT = { run: 7.0, mounted: 11.2, form: null };
const EPS = 1e-6;

function ctx(o) {
  return Object.assign({ faction: 'Horde', now: 0, speeds: MOUNT, knownTaxi: 'all', hearth: null, teleports: [], epochs: {} }, o);
}
// seeded PRNG (mulberry32) so failures reproduce
function rng(seed) { return () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function allEpochs(e, acc) { const o = {}; for (const t of graph.transports) o[t.key] = { e, acc }; return o; }

function checkItinerary(it, now) {
  assert.ok(it, 'no itinerary');
  assert.ok(Math.abs(it.seconds - (it.arrive - now)) < EPS);
  if (!it.legs.length) return;
  assert.ok(Math.abs(it.legs[0].depart - now) < EPS, 'first leg starts now');
  assert.ok(Math.abs(it.legs[it.legs.length - 1].arrive - it.arrive) < EPS, 'last leg ends at arrival');
  for (let i = 0; i < it.legs.length; i++) {
    const l = it.legs[i];
    assert.ok(l.arrive >= l.depart - EPS, `leg ${i} goes back in time`);
    if (i) assert.ok(Math.abs(it.legs[i - 1].arrive - l.depart) < EPS, `legs ${i - 1}/${i} not contiguous`);
    if (l.wait !== undefined) assert.ok(l.wait >= -EPS && l.wait <= l.arrive - l.depart + EPS);
  }
}

// a spread of trips used by several tests
const TRIPS = [
  { name: 'Horde OG FP -> Gadgetzan FP', c: { faction: 'Horde', origin: hub('fp23'), dest: hub('fp40') } },
  { name: 'Horde OG FP -> UC FP (zeppelin)', c: { faction: 'Horde', origin: hub('fp23'), dest: hub('fp11') } },
  { name: 'Horde TB -> Grom\'gol', c: { faction: 'Horde', origin: hub('fp22'), dest: hub('fp20') } },
  { name: 'Alliance SW -> IF, no flights (tram)', c: { faction: 'Alliance', origin: hub('fp2'), dest: hub('fp6'), knownTaxi: new Set() } },
  { name: 'Alliance SW -> Darnassus portal', c: { faction: 'Alliance', origin: hub('fp2'), dest: hub('pt:darnassus') } },
  { name: 'Alliance Menethil -> Theramore', c: { faction: 'Alliance', origin: hub('fp7'), dest: hub('fp32') } },
  { name: 'Alliance Gadgetzan -> Booty Bay', c: { faction: 'Alliance', origin: hub('fp39'), dest: hub('fp19') } },
];

test('zero-length trip takes 0 s and has no legs', () => {
  const p = hub('fp23');
  const r = plan(graph, ctx({ origin: p, dest: p, now: 500 }));
  assert.equal(r.best.seconds, 0);
  assert.equal(r.best.arrive, 500);
  assert.deepEqual(r.best.legs, []);
});

test('legs are contiguous and non-decreasing (best and alternatives, with and without epochs)', () => {
  for (const t of TRIPS) for (const epochs of [{}, allEpochs(17.5, 2)]) {
    const r = plan(graph, ctx(Object.assign({ now: 1000, epochs }, t.c)));
    checkItinerary(r.best, 1000);
    for (const a of r.alternatives) {
      checkItinerary(a, 1000);
      // a split-ticket best and its one-click twin (WP-2C) intentionally share the mode sequence
      const splitPair = a.splitAlternative === 'direct' || r.best.splitAlternative === 'split';
      if (!splitPair) assert.notEqual(modeSeq(a.legs), modeSeq(r.best.legs), t.name + ': alternative repeats the best mode sequence');
    }
    assert.ok(r.alternatives.length <= 2);
  }
});

test('FIFO: over 200 random start times, starting later never arrives earlier', () => {
  const R = rng(42);
  const cases = [
    { faction: 'Horde', origin: hub('fp22'), dest: hub('fp20'), epochs: allEpochs(123.4, 3) },
    { faction: 'Alliance', origin: hub('fp2'), dest: hub('fp6'), knownTaxi: new Set(), epochs: allEpochs(55.5, 1.5) },
    { faction: 'Alliance', origin: hub('fp6'), dest: hub('fp26'), epochs: { MH_AU: { e: 10, acc: 4 }, SW_AU: { e: 200, acc: 0 } } },
  ];
  for (const c of cases) {
    const times = Array.from({ length: 200 }, () => R() * 3000).sort((a, b) => a - b);
    let last = -Infinity, lastT = null;
    for (const now of times) {
      const r = plan(graph, ctx(Object.assign({ now }, c)));
      assert.ok(r.best.arrive >= last - EPS, `start ${now} arrives ${r.best.arrive} before start ${lastT} (${last})`);
      last = r.best.arrive; lastT = now;
    }
  }
});

test('factions cannot use the other side\'s transports, flights or hubs', () => {
  const fac = { Alliance: 1, Horde: 2 };
  const trips = TRIPS.concat([
    { c: { faction: 'Horde', origin: hub('fp7'), dest: hub('fp32') } },              // Horde standing in Menethil, to Theramore
    { c: { faction: 'Horde', origin: hub('fp39'), dest: hub('fp18') } },              // Horde at the Alliance Gadgetzan FP, to Booty Bay
    { c: { faction: 'Alliance', origin: hub('fp23'), dest: hub('fp11') } },           // Alliance in Orgrimmar to Undercity
  ]);
  for (const t of trips) {
    const side = fac[t.c.faction];
    const r = plan(graph, ctx(t.c));
    for (const it of [r.best].concat(r.alternatives)) for (const l of it.legs) {
      if (l.route) assert.ok(route(l.route).faction & side, `${t.c.faction} rides ${l.route}`);
      for (const end of [l.from, l.to]) if (end.hub) assert.ok(graph.hubs.find(h => h.id === end.hub).faction & side, `${t.c.faction} uses hub ${end.hub}`);
    }
  }
  // the Alliance-only Menethil-Theramore boat is not offered to the Horde
  const r = plan(graph, ctx({ faction: 'Horde', origin: hub('dk:MH_TH:1'), dest: hub('dk:MH_TH:2'), knownTaxi: new Set() }));
  for (const it of [r.best].concat(r.alternatives).filter(Boolean)) assert.ok(!it.legs.some(l => l.route === 'MH_TH'));
});

test('with knownTaxi empty there are no fly legs', () => {
  for (const t of TRIPS) {
    const r = plan(graph, ctx(Object.assign({}, t.c, { knownTaxi: new Set() })));
    for (const it of [r.best].concat(r.alternatives)) assert.ok(!it.legs.some(l => l.mode === 'fly'), t.name);
  }
});

test('a ready hearthstone bound at the destination is used', () => {
  const inn = graph.inns.find(i => /Orgrimmar/.test(i.name));
  const r = plan(graph, ctx({ origin: hub('fp40'), dest: { map: inn.map, x: inn.x, y: inn.y }, now: 100, hearth: { map: inn.map, x: inn.x, y: inn.y, readyAt: 50 } }));
  assert.equal(r.best.legs[0].mode, 'hearth');
  assert.equal(r.best.legs.length, 1);
  assert.ok(Math.abs(r.best.seconds - 10) < EPS, 'same continent: cast only, ' + r.best.seconds);
  // not ready for an hour: Gadgetzan -> Orgrimmar by air wins
  const r2 = plan(graph, ctx({ origin: hub('fp40'), dest: { map: inn.map, x: inn.x, y: inn.y }, now: 100, hearth: { map: inn.map, x: inn.x, y: inn.y, readyAt: 3700 } }));
  assert.ok(!r2.best.legs.some(l => l.mode === 'hearth'));
  // cross-continent hearth pays the loading screen
  const uc = graph.inns.find(i => /Undercity/.test(i.name));
  const r3 = plan(graph, ctx({ origin: hub('fp40'), dest: { map: uc.map, x: uc.x, y: uc.y }, hearth: { map: uc.map, x: uc.x, y: uc.y, readyAt: 0 } }));
  assert.equal(r3.best.legs[0].mode, 'hearth');
  assert.ok(Math.abs(r3.best.seconds - 18) < EPS);
});

test('a ready mage teleport is used, and only by its faction', () => {
  const dest = { map: 1, x: 1469.9, y: -4221.5 };
  const r = plan(graph, ctx({ origin: hub('fp40'), dest, teleports: [{ spell: 3567, readyAt: 0 }] }));
  assert.equal(r.best.legs[0].mode, 'teleport');
  const a = plan(graph, ctx({ faction: 'Alliance', origin: hub('fp39'), dest, teleports: [{ spell: 3567, readyAt: 0 }] }));
  assert.ok(!a.best.legs.some(l => l.mode === 'teleport'));
});

test('epoch given: the wait equals the hand-computed value (normal and wrap-around dock)', () => {
  // OG_UC (DB2 schedule): Orgrimmar dock arrive 0, depart 60 s into a 356.282 s loop. Epoch 1000, now 1050 -> cycle 50
  // -> wait 60 - 50 = 10 s; ride to Undercity (arrive 190.919) 130.919 s -> arrival 1050 + 10 + 130.919 = 1190.919.
  const r = plan(graph, ctx({ origin: hub('dk:OG_UC:1'), dest: hub('dk:OG_UC:2'), now: 1050, epochs: { OG_UC: { e: 1000, acc: 0 } } }));
  const z = r.best.legs.find(l => l.mode === 'zeppelin');
  assert.equal(z.route, 'OG_UC');
  assert.ok(Math.abs(z.wait - 10) < 1e-6, 'wait ' + z.wait);
  assert.ok(Math.abs(r.best.arrive - 1190.919) < 1e-6, 'arrive ' + r.best.arrive);
  assert.ok(!z.tight && !z.estimatedWait);
  // FM_FC, Feathermoon dock: arrive 0, depart 60, loop 317.04 s; Forgotten Coast arrive 120.108 (ride 60.108 s).
  // Epoch 0, now 300 -> cycle 300: boat away; next departure at cycle 60 of the next loop: wait 60 - 300 + 317.04 = 77.04 s.
  const f = plan(graph, ctx({ faction: 'Alliance', origin: hub('dk:FM_FC:1'), dest: hub('dk:FM_FC:2'), knownTaxi: new Set(), now: 300, epochs: { FM_FC: { e: 0, acc: 0 } } }));
  const b = f.best.legs.find(l => l.mode === 'boat');
  assert.equal(b.route, 'FM_FC');
  assert.ok(Math.abs(b.wait - 77.04) < 1e-6, 'wait ' + b.wait);
  assert.ok(!b.docked);
  assert.ok(Math.abs(f.best.arrive - (300 + 77.04 + 60.108)) < 1e-6);
  // now 30 (cycle 30): the boat is docked and leaves at 60 -> wait 30, docked
  const dk = plan(graph, ctx({ faction: 'Alliance', origin: hub('dk:FM_FC:1'), dest: hub('dk:FM_FC:2'), knownTaxi: new Set(), now: 30, epochs: { FM_FC: { e: 0, acc: 0 } } }));
  const bd = dk.best.legs.find(l => l.mode === 'boat');
  assert.ok(Math.abs(bd.wait - 30) < 1e-6 && bd.docked === true);
  // wrap-around: now 100 (cycle 100, boat away): wait 60 - 100 + 317.04 = 277.04
  const nd = nextDeparture(route('FM_FC'), 0, 100, { FM_FC: { e: 0, acc: 0 } });
  assert.ok(Math.abs(nd.dep - 100 - 277.04) < 1e-6);
  assert.ok(!nd.docked);
  // tram twin: an epoch on TRAM_N is used for TRAM_S (depart 12.1 s into the loop)
  const t = nextDeparture(route('TRAM_S'), 0, 10, { TRAM_N: { e: 0, acc: 0 } });
  assert.ok(Math.abs(t.dep - 12.1) < 1e-6 && !t.estimatedWait);
});

test('a margin smaller than the epoch uncertainty is flagged tight and the next departure is taken', () => {
  const P = route('OG_UC').period;
  // arrive at the dock 3 s before departure (cycle 57, depart 60), uncertainty 5 s -> miss it, wait 3 + period
  const r = plan(graph, ctx({ origin: hub('dk:OG_UC:1'), dest: hub('dk:OG_UC:2'), now: 57, epochs: { OG_UC: { e: 0, acc: 5 } } }));
  const z = r.best.legs.find(l => l.mode === 'zeppelin');
  assert.equal(z.tight, true);
  assert.ok(Math.abs(z.margin - 3) < 1e-6, 'margin ' + z.margin);
  assert.ok(Math.abs(z.wait - (3 + P)) < 1e-6, 'wait ' + z.wait);
  // uncertainty 2 s < margin 3 s: catch it
  const r2 = plan(graph, ctx({ origin: hub('dk:OG_UC:1'), dest: hub('dk:OG_UC:2'), now: 57, epochs: { OG_UC: { e: 0, acc: 2 } } }));
  const z2 = r2.best.legs.find(l => l.mode === 'zeppelin');
  assert.ok(!z2.tight && Math.abs(z2.wait - 3) < 1e-6);
});

test('no epoch: wait is half the period and flagged estimatedWait', () => {
  const r = plan(graph, ctx({ origin: hub('dk:OG_UC:1'), dest: hub('dk:OG_UC:2'), now: 0 }));
  const z = r.best.legs.find(l => l.mode === 'zeppelin');
  assert.equal(z.estimatedWait, true);
  assert.ok(Math.abs(z.wait - route('OG_UC').period / 2) < 1e-6);
});

test('Alliance Stormwind -> Ironforge without flights takes the tram', () => {
  const r = plan(graph, ctx({ faction: 'Alliance', origin: hub('fp2'), dest: hub('fp6'), knownTaxi: new Set(), epochs: allEpochs(0, 0) }));
  assert.ok(r.best.legs.some(l => l.mode === 'tram'));
  assert.deepEqual(r.best.legs.filter(l => l.mode === 'portal').length, 2);
});

test('flight hops merge into one fly leg with via, and only known nodes are used', () => {
  const r = plan(graph, ctx({ origin: hub('fp23'), dest: hub('fp40'), allowSplitFlights: false }));
  const fl = r.best.legs.filter(l => l.mode === 'fly');
  assert.equal(fl.length, 1);
  assert.ok(Array.isArray(fl[0].via)); // DB2 has a direct Orgrimmar -> Gadgetzan TaxiPath, so via may be empty
  // knowing only Orgrimmar, Crossroads and Gadgetzan: no stop elsewhere
  const r2 = plan(graph, ctx({ origin: hub('fp23'), dest: hub('fp40'), knownTaxi: new Set([23, 25, 40]), allowSplitFlights: false }));
  for (const l of r2.best.legs.filter(x => x.mode === 'fly')) for (const v of l.via) assert.ok(/Crossroads/.test(v), v);
});

// ---- D6-A: the JS oracle and Core/Router.lua take ctx.bans (and split tickets, noAlternatives) the same way ----
function toLua(v) {
  if (v === null || v === undefined) return 'nil';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return '{' + v.map(toLua).join(',') + '}';
  return '{' + Object.keys(v).filter(k => v[k] !== null && v[k] !== undefined).map(k => '[' + JSON.stringify(k) + ']=' + toLua(v[k])).join(',') + '}';
}
const summary = it => it && { seconds: Math.round(it.seconds * 1000) / 1000, modes: modeSeq(it.legs), banned: (it.banned || []).slice().sort(),
  split: it.splitAlternative || null, splitLegs: it.legs.filter(l => l.splitFlight).length };
let luaPlanner;
function luaPlan(c) {
  if (!luaPlanner) { luaPlanner = newState(); for (const f of PLANNER_FILES) luaPlanner.file(f); }
  luaPlanner.exec(`
    local r = Transit.Router.Plan(TransitGraph, ${toLua(c)})
    local function sum(it)
      if not it then return nil end
      local banned = {}
      for i, b in ipairs(it.banned or {}) do banned[i] = b end
      table.sort(banned)
      local n = 0
      for _, l in ipairs(it.legs) do if l.splitFlight then n = n + 1 end end
      return { seconds = math.floor(it.seconds * 1000 + 0.5) / 1000, modes = Transit.Router.ModeSeq(it.legs), banned = banned,
               split = it.splitAlternative or false, splitLegs = n }
    end
    __out = { best = sum(r.best), alts = {} }
    for i, a in ipairs(r.alternatives) do __out.alts[i] = sum(a) end`);
  const o = luaPlanner.json('__out');
  const fix = s => s && Object.assign({}, s, { split: s.split || null, banned: Array.isArray(s.banned) ? s.banned : [] });
  return { best: fix(o.best), alts: (Array.isArray(o.alts) ? o.alts : []).map(fix) };
}

test('ctx.bans: JS oracle and Core/Router.lua give the same best and alternatives', () => {
  const lua = { knownTaxi: 'all', teleports: [], epochs: {}, speeds: { run: 7.0, mounted: 11.2 } };
  const cases = [
    { name: 'no bans', c: { faction: 'Horde', origin: hub('fp23'), dest: hub('fp11') } },
    { name: 'ban zeppelin mode', c: { faction: 'Horde', origin: hub('fp23'), dest: hub('fp11'), bans: { modes: { zeppelin: true }, keys: {} } } },
    { name: 'ban fly mode', c: { faction: 'Horde', origin: hub('fp23'), dest: hub('fp40'), bans: { modes: { fly: true }, keys: {} } } },
    { name: 'ban one route key', c: { faction: 'Horde', origin: hub('fp23'), dest: hub('fp11'), bans: { modes: {}, keys: { 'route@OG_UC': true } } } },
    { name: 'ban boarding at one flight master', c: { faction: 'Horde', origin: hub('fp22'), dest: hub('fp20'), bans: { modes: {}, keys: { 'fly@fp22': true } } } },
    { name: 'split ticket, no bans', c: { faction: 'Horde', origin: hub('fp53'), dest: hub('fp23') } },
    { name: 'split ticket under a nosplit ban', c: { faction: 'Horde', origin: hub('fp53'), dest: hub('fp23'), bans: { modes: {}, keys: { nosplit: true } } } },
    { name: 'split ticket, portal banned', c: { faction: 'Horde', origin: hub('fp53'), dest: hub('fp23'), bans: { modes: { portal: true }, keys: {} } } },
    { name: 'Alliance tram trip, portal banned', c: { faction: 'Alliance', origin: hub('fp2'), dest: hub('fp6'), knownTaxi: [], bans: { modes: { portal: true }, keys: {} } } },
    { name: 'noAlternatives with bans', c: { faction: 'Horde', origin: hub('fp23'), dest: hub('fp40'), noAlternatives: true, bans: { modes: { zeppelin: true }, keys: {} } } },
  ];
  for (const t of cases) {
    const c = Object.assign({ now: 1000 }, lua, t.c);
    const js = plan(graph, Object.assign({}, c, { knownTaxi: Array.isArray(c.knownTaxi) ? new Set(c.knownTaxi) : c.knownTaxi }));
    const lu = luaPlan(c);
    const jsSum = { best: summary(js.best), alts: js.alternatives.map(summary) };
    assert.ok(jsSum.best, t.name + ': JS finds a way');
    assert.deepEqual(lu, jsSum, t.name);
    // every ctx.bans entry stays banned in the best and every alternative
    for (const it of [js.best].concat(js.alternatives)) {
      for (const m of Object.keys((t.c.bans || {}).modes || {})) assert.ok(!it.legs.some(l => l.mode === m), `${t.name}: banned mode ${m} used`);
      if (((t.c.bans || {}).keys || {})['route@OG_UC']) assert.ok(!it.legs.some(l => l.route === 'OG_UC'), t.name + ': banned route used');
    }
    if (t.c.noAlternatives) assert.equal(js.alternatives.length, 0, t.name + ': noAlternatives');
  }
});

test('ctx.bans accepts Sets, arrays or {name: true} maps alike', () => {
  const base = ctx({ origin: hub('fp23'), dest: hub('fp11') });
  const asMap = plan(graph, Object.assign({}, base, { bans: { modes: { zeppelin: true } } }));
  const asSet = plan(graph, Object.assign({}, base, { bans: { modes: new Set(['zeppelin']) } }));
  const asArr = plan(graph, Object.assign({}, base, { bans: { modes: ['zeppelin'], keys: [] } }));
  assert.ok(!asMap.best.legs.some(l => l.mode === 'zeppelin'));
  assert.deepEqual(summary(asSet.best), summary(asMap.best));
  assert.deepEqual(summary(asArr.best), summary(asMap.best));
  // the legacy plan(graph, walknet, ctx) form still answers the same
  assert.deepEqual(summary(plan(graph, null, Object.assign({}, base, { bans: { modes: ['zeppelin'] } })).best), summary(asMap.best));
});
