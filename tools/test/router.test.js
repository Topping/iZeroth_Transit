'use strict';
// Router property and scenario tests. Uses tools/out/graph.json when built, else committed Data/Graph.lua.

const test = require('node:test');
const assert = require('node:assert/strict');
const { plan, nextDeparture, modeSeq, altKey } = require('../lib/router');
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
      // an alternative may share the mode sequence only by riding other transport routes (another harbor)
      if (!splitPair) assert.notEqual(altKey(a.legs), altKey(r.best.legs), t.name + ': alternative repeats the best itinerary');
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
    { faction: 'Horde', origin: { map: 0, x: 931.3, y: -1430.1 }, dest: { map: 0, x: -6554.9, y: -1100.0 }, speeds: { run: 7, mounted: 14 }, knownTaxi: new Set([11, 21, 75]), epochs: allEpochs(42, 2) },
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
  assert.ok(!z.estimatedWait);
  assert.equal(z.tight, true, 'caught with 10 s to spare (< max(15, acc + 10)): tight');
  assert.ok(Math.abs(z.margin - 10) < 1e-6);
  // plenty of time (cycle 0, depart 60 -> 60 s): not tight
  const roomy = plan(graph, ctx({ origin: hub('dk:OG_UC:1'), dest: hub('dk:OG_UC:2'), now: 1000, epochs: { OG_UC: { e: 1000, acc: 0 } } }));
  assert.ok(!roomy.best.legs.find(l => l.mode === 'zeppelin').tight);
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

test('a margin smaller than the epoch uncertainty gives the departure up (next cycle, NOT tight); a close catch is tight', () => {
  const P = route('OG_UC').period;
  // arrive at the dock 3 s before departure (cycle 57, depart 60), uncertainty 5 s -> miss it, wait 3 + period
  const r = plan(graph, ctx({ origin: hub('dk:OG_UC:1'), dest: hub('dk:OG_UC:2'), now: 57, epochs: { OG_UC: { e: 0, acc: 5 } } }));
  const z = r.best.legs.find(l => l.mode === 'zeppelin');
  assert.ok(!z.tight, 'waiting a whole period at the dock is not a tight connection');
  assert.ok(Math.abs(z.wait - (3 + P)) < 1e-6, 'wait ' + z.wait);
  // uncertainty 2 s < margin 3 s: catch it - with 3 s to spare that is the tight one
  const r2 = plan(graph, ctx({ origin: hub('dk:OG_UC:1'), dest: hub('dk:OG_UC:2'), now: 57, epochs: { OG_UC: { e: 0, acc: 2 } } }));
  const z2 = r2.best.legs.find(l => l.mode === 'zeppelin');
  assert.equal(z2.tight, true);
  assert.ok(Math.abs(z2.wait - 3) < 1e-6 && Math.abs(z2.margin - 3) < 1e-6);
  // threshold: wait < max(15, acc + 10)
  const dep = (now, acc) => nextDeparture(route('OG_UC'), 0, now, { OG_UC: { e: 0, acc } });
  assert.equal(dep(46, 0).tight, true);       // 14 s < 15
  assert.ok(!dep(44, 0).tight);               // 16 s
  assert.equal(dep(43, 8).tight, true);       // 17 s < max(15, 18)
  assert.ok(!dep(40, 8).tight);               // 20 s
});

test('gangplank buffer: epoch.buffer / ctx.boardingBuffer (number or per kind) widen the miss window, 0 by default', () => {
  const R0 = route('OG_UC'), P = R0.period;
  // cycle 55, depart 60: margin 5 s, acc 1
  const at = (epoch, buffer) => nextDeparture(R0, 0, 55, { OG_UC: Object.assign({ e: 0, acc: 1 }, epoch) }, buffer);
  assert.ok(!at({}).missed && Math.abs(at({}).dep - 60) < 1e-6, 'no buffer: boarded');
  assert.equal(at({ buffer: 5 }).missed, true, 'epoch buffer 5 + acc 1 > margin 5');
  assert.ok(Math.abs(at({ buffer: 5 }).dep - (60 + P)) < 1e-6);
  assert.equal(at({}, 5).missed, true, 'buffer argument');
  assert.ok(!at({ buffer: 2 }, 9).missed, "the epoch's own buffer wins over the argument");
  // through plan(): ctx.boardingBuffer as a number and per kind
  const c = o => ctx(Object.assign({ origin: hub('dk:OG_UC:1'), dest: hub('dk:OG_UC:2'), now: 55, epochs: { OG_UC: { e: 0, acc: 1 } } }, o));
  const wait = o => plan(graph, c(o)).best.legs.find(l => l.mode === 'zeppelin').wait;
  assert.ok(Math.abs(wait({}) - 5) < 1e-6);
  assert.ok(Math.abs(wait({ boardingBuffer: 5 }) - (5 + P)) < 1e-6);
  assert.ok(Math.abs(wait({ boardingBuffer: { boat: 5, zeppelin: 5, tram: 2 } }) - (5 + P)) < 1e-6);
  assert.ok(Math.abs(wait({ boardingBuffer: { boat: 5, tram: 2 } }) - 5) < 1e-6, 'a kind without an entry: 0');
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
const summary = it => it && { seconds: Math.round(it.seconds * 1000) / 1000, modes: modeSeq(it.legs), key: altKey(it.legs), tight: it.legs.filter(l => l.tight).length, banned: (it.banned || []).slice().sort(),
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
      local tight = 0
      for _, l in ipairs(it.legs) do if l.tight then tight = tight + 1 end end
      return { seconds = math.floor(it.seconds * 1000 + 0.5) / 1000, modes = Transit.Router.ModeSeq(it.legs), key = Transit.Router.AltKey(it.legs), tight = tight, banned = banned,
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
    // WP-2B: calibrated waits, the boarding buffer, learned flight times (with outliers), distinct harbors as alternatives
    { name: 'calibrated: long zeppelin wait is banned first', c: { faction: 'Horde', origin: hub('fp22'), dest: hub('fp20'), epochs: allEpochs(1, 2) } },
    { name: 'calibrated: Horde OG -> UC', c: { faction: 'Horde', origin: hub('fp23'), dest: hub('fp11'), epochs: allEpochs(1, 2) } },
    { name: 'calibrated: another harbor, same mode sequence', c: { faction: 'Alliance', origin: hub('fp5'), dest: hub('fp26'), epochs: allEpochs(1, 2) } },
    { name: 'boarding buffer (number)', c: { faction: 'Alliance', origin: hub('fp5'), dest: hub('fp26'), epochs: allEpochs(1, 2), boardingBuffer: 5 } },
    { name: 'boarding buffer (per kind)', c: { faction: 'Horde', origin: hub('fp23'), dest: hub('fp11'), now: 57, epochs: { OG_UC: { e: 0, acc: 2 } }, boardingBuffer: { boat: 5, zeppelin: 5, tram: 2 } } },
    { name: 'tight catch', c: { faction: 'Horde', origin: hub('dk:OG_UC:1'), dest: hub('dk:OG_UC:2'), now: 50, epochs: { OG_UC: { e: 0, acc: 2 } } } },
    { name: 'learned flight time', c: { faction: 'Horde', origin: hub('fp53'), dest: hub('fp23'), flightTimes: { 'fp53>fp23': 250 } } },
    { name: 'corrupted learned flight time', c: { faction: 'Horde', origin: hub('fp53'), dest: hub('fp23'), flightTimes: { 'fp53>fp23': 12 } } },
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

test('alternatives: another harbor / zeppelin is a distinct itinerary, and a long calibrated wait is banned first', () => {
  const base = { faction: 'Alliance', now: 1000, origin: hub('fp5'), dest: hub('fp26'), epochs: allEpochs(1, 2) };
  const r = plan(graph, ctx(base));
  const best = r.best.legs.find(l => l.route);
  assert.ok(best, 'best rides a boat');
  const rival = r.alternatives.find(a => modeSeq(a.legs) === modeSeq(r.best.legs));
  assert.ok(rival, 'a second harbor with the same mode sequence is offered');
  assert.notEqual(rival.legs.find(l => l.route).route, best.route);
  assert.ok(rival.arrive >= r.best.arrive - EPS);
  assert.notEqual(altKey(rival.legs), altKey(r.best.legs));
  // Horde Thunder Bluff -> Grom'gol: waits ~150 s for the zeppelin; the first alternative is the trip without that route
  const z = plan(graph, ctx({ faction: 'Horde', now: 1000, origin: hub('fp22'), dest: hub('fp20'), epochs: allEpochs(1, 2) }));
  const zl = z.best.legs.find(l => l.mode === 'zeppelin');
  assert.ok(zl && zl.wait > 45, 'long wait ' + (zl && zl.wait));
  assert.deepEqual(z.alternatives[0].banned, ['route@' + zl.route]);
  assert.ok(!z.alternatives[0].legs.some(l => l.route === zl.route));
  // an uncalibrated (estimated) wait never triggers the extra pass beyond the first-route ban
  const e = plan(graph, ctx({ faction: 'Horde', now: 1000, origin: hub('fp22'), dest: hub('fp20') }));
  assert.ok(e.alternatives.length <= 2);
});

test('Ground: yardsFast gives yards, physical like yards() without a table (Lua and JS), region ids are numbers', () => {
  const { makeGround } = require('../lib/ground');
  const regions = [{ id: 1002, map: 1, x0: 0, x1: 100, y0: 0, y1: 100 }, { id: 1003, map: 1, x0: 200, x1: 300, y0: 0, y1: 100, faction: 1 }];
  const pts = [[1, 10, 10], [1, 20, 10], [1, 250, 50], [1, 500, 500], [0, 10, 10], [1, 50, 99]].map(([map, x, y]) => ({ map, x, y }));
  const terrain = (a, b) => (b.x === 20 ? [80, 70] : b.x === 500 ? false : b.y === 99 ? 60 : null);
  const lua = newState();
  for (const f of ['Core/Heap.lua', 'Core/Ground.lua']) lua.file(f);
  lua.exec(`
    local pts = ${toLua(pts)}
    local G = Transit.Ground.Make({ regions = ${toLua(regions)} }, { terrain = function(a, b)
      if b.x == 20 then return 80, 70 elseif b.x == 500 then return false elseif b.y == 99 then return 60 end end })
    __out = { rows = {}, regions = {} }
    for _, side in ipairs({ 1, 2 }) do
      for i, a in ipairs(pts) do
        __out.regions[#__out.regions + 1] = G.region(side, a)
        for j, b in ipairs(pts) do
          local g = G.yards(side, a, b)
          local fy, fp = G.yardsFast(side, a, b)
          __out.rows[#__out.rows + 1] = { fast = fy ~= nil, tab = g ~= nil, y = fy and (fy - g.yards) or 0, p = fp and (fp - (g.physical or g.yards)) or 0 }
        end
      end
    end`);
  const o = lua.json('__out');
  for (const r of o.rows) { assert.equal(r.fast, r.tab); assert.ok(Math.abs(r.y) < 1e-9); assert.ok(Math.abs(r.p) < 1e-9 || r.p === undefined); }
  assert.ok(o.regions.every(v => typeof v === 'number'));
  const G = makeGround(regions, { terrain });
  for (const side of [1, 2]) for (const a of pts) for (const b of pts) {
    const g = G.yards(side, a, b), f = G.yardsFast(side, a, b);
    assert.equal(f === null, g === null);
    if (g) { assert.ok(Math.abs(f[0] - g.yards) < 1e-9 && Math.abs(f[1] - (g.physical ?? g.yards)) < 1e-9); }
  }
  assert.equal(typeof G.region(1, pts[0]), 'number');
  assert.notEqual(G.region(1, pts[0]), G.region(1, pts[3]));
  assert.equal(G.region(2, pts[2]), G.region(2, pts[3]), 'the Horde does not see the Alliance-only region');
});

test('learned flight times: believable ones replace DB2, corrupted outliers (< 0.35 x or > 3 x) are ignored', () => {
  const c = { faction: 'Horde', allowSplitFlights: false, origin: hub('fp53'), dest: hub('fp23') };
  const secs = ft => plan(graph, ctx(Object.assign({}, c, ft ? { flightTimes: ft } : {}))).best.seconds;
  const db2 = secs(null);
  assert.ok(Math.abs(secs({ 'fp53>fp23': 250 }) - 258) < EPS, 'believable: used');
  assert.ok(Math.abs(secs({ 'fp53>fp23': 5 }) - db2) < EPS, 'far too fast: ignored');
  assert.ok(Math.abs(secs({ 'fp53>fp23': 99999 }) - db2) < EPS, 'far too slow: ignored');
  assert.ok(Math.abs(secs({ 'fp53>fp23': 'x' }) - db2) < EPS && Math.abs(secs({}) - db2) < EPS);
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

// ---- Terrain.Costs also refines the walks from a hearth / teleport landing on the trip's maps ----
test('Terrain.Costs: hearth and teleport landings on the destination map get their own terrain batch (origin batch kept)', () => {
  const h = newState();
  h.exec(`
    Transit = {}; WS = Transit
    __jobs = {}
    Transit.NavEngine = {
      Available = function(map) return map == 0 or map == 1 end,
      ProfileKey = function(o) return tostring(o.profile) .. "," .. tostring(o.mountSpeed) end,
      Find = function() return {} end,
      FindMany = function(map, p, t, cb, opts, rev) local j = { cb = cb, map = map, p = p, targets = t, rev = rev, status = "queued" }; __jobs[#__jobs + 1] = j; return j end,
      Cancel = function(j) if j.status ~= "queued" then return false end j.status = "cancelled"; return true end,
    }
    function __settle(j, costs, yards) j.status = "done"; j.yards = yards; j.cb(costs, nil, j) end
    Transit.State = { NavOpts = function() return { mountSpeed = 1 } end }`);
  h.file('Core/Terrain.lua');
  const r = h.json(`(function()
    local T, out = Transit.Terrain, {}
    local H1, H2 = { map = 1, x = 1000, y = 1000 }, { map = 1, x = 1300, y = 1000 }
    local graph = { hubs = { H1, H2, { map = 0, x = 50, y = 50 } }, teleports = { { spell = 3567, to = { map = 1, x = 1100, y = 1000 } }, { spell = 556, hearth = true } } }
    local O, D = { map = 0, x = 0, y = 0 }, { map = 1, x = 1200, y = 1000 }
    local hearth = { map = 1, x = 1050, y = 1000, readyAt = 0 }
    local lookup, pending = T.Costs(graph, { origin = O, dest = D, hearth = hearth, teleports = { { spell = 3567, readyAt = 0 }, { spell = 556, readyAt = 0 } } })
    out.jobs = #__jobs
    local fw = {}
    for _, j in ipairs(__jobs) do if not j.rev and j.map == 1 then fw[#fw + 1] = j end end
    out.originOpen = __jobs[1].status                      -- the origin's batch survived the landings' batches
    out.hearthBatches = #fw                                 -- hearth + teleport landing (hearth spell reuses the hearth point)
    out.before = { lookup(hearth, H1) }
    for _, j in ipairs(fw) do
      local costs = {}
      for i = 1, #j.targets do costs[i] = 10 + i end
      __settle(j, costs, costs)
    end
    out.hearthToHub = { lookup(hearth, H1) }
    out.hearthToDest = { lookup(hearth, D) }
    out.tpToHub = { lookup({ map = 1, x = 1100, y = 1000 }, H2) }
    out.elsewhere = { lookup({ map = 1, x = 5, y = 5 }, H1) }
    -- a landing on a third map (neither origin nor destination) and an astral-only hearth start nothing
    local n = #__jobs
    T.Costs(graph, { origin = { map = 0, x = 900, y = 900 }, dest = D, hearth = { map = 5, x = 1, y = 1, readyAt = 0 } })
    out.farLanding = #__jobs - n
    n = #__jobs
    T.Costs(graph, { origin = { map = 0, x = 900, y = 900 }, dest = D, hearth = { map = 1, x = 1, y = 1, readyAt = 0, astralOnly = true } })
    out.astral = #__jobs - n
    -- banned hearth/teleport modes spawn nothing; unsettled landing batches survive the player walking 200 yd
    n = #__jobs
    T.Costs(graph, { origin = { map = 0, x = 900, y = 900 }, dest = D, hearth = { map = 1, x = 1500, y = 1000, readyAt = 0 },
      teleports = { { spell = 3567, readyAt = 0 } }, bans = { modes = { hearth = true, teleport = true }, keys = {} } })
    out.banned = #__jobs - n
    local freshHearth = { map = 1, x = 1600, y = 1000, readyAt = 0 }
    T.Costs(graph, { origin = { map = 0, x = 1100, y = 900 }, dest = D, hearth = freshHearth })
    local movOriginJob, fixedLandingJob = __jobs[#__jobs - 1], __jobs[#__jobs]
    T.Costs(graph, { origin = { map = 0, x = 1300, y = 900 }, dest = D, hearth = freshHearth })
    out.movedOrigin = movOriginJob.status
    out.fixedLanding = fixedLandingJob.status
    return out
  end)()`);
  assert.equal(r.originOpen, 'queued', 'a landing batch never drops the origin batch');
  assert.equal(r.hearthBatches, 2, 'one batch for the hearth point, one for the teleport landing');
  assert.equal(r.before.length, 0, 'unsettled: the caller keeps its estimate');
  assert.equal(r.hearthToHub.length, 2, 'settled: terrain cost + physical yards');
  assert.equal(r.hearthToDest.length, 2, 'the destination is a target of the landing batch');
  assert.equal(r.tpToHub.length, 2);
  assert.equal(r.elsewhere.length, 0);
  assert.equal(r.farLanding, 1, 'only the new origin spot (the destination batch is reused), no batch for a third map');
  assert.equal(r.astral, 0, 'a new origin batch is not asked twice; an astral-only hearth adds none');
  assert.equal(r.banned, 0, 'banned hearth/teleport modes start no landing batches');
  assert.equal(r.movedOrigin, 'cancelled', 'stale origin search is cancelled when the player walks on');
  assert.equal(r.fixedLanding, 'queued', 'unsettled fixed hearth landing search survives player movement');
});

test('Chillwind Camp -> Thorium Point & pureground alternatives: Flight wins cross-continent and surfaces cleanly when Ride is slightly faster (JS + Lua parity)', () => {
  const chillwind = { name: 'Chillwind Camp', map: 0, x: 931.3, y: -1430.1 };
  const thorium = { name: 'Thorium Point', map: 0, x: -6554.9, y: -1100.0 };
  const goldshire = { name: 'near Goldshire', map: 0, x: -9465, y: 62 };
  const sentinel = { name: 'near Sentinel Hill', map: 0, x: -10628, y: 1037 };

  const cases = [
    { name: 'Chillwind -> Thorium (sparse FPs, 100% mount)', c: { faction: 'Horde', origin: chillwind, dest: thorium, speeds: { run: 7, mounted: 14 }, knownTaxi: [11, 21, 75] },
      expectBest: 'walk>fly', expectFlyFrom: 'fp11' },
    { name: 'Chillwind -> Thorium (sparse FPs, 60% mount)', c: { faction: 'Horde', origin: chillwind, dest: thorium, speeds: { run: 7, mounted: 11.2 }, knownTaxi: [11, 21, 75] },
      expectBest: 'walk>fly', expectFlyFrom: 'fp11' },
    { name: 'Chillwind -> Thorium (20 yd/s fast mount: pureground skips Kargath stub and offers Undercity flight)', c: { faction: 'Horde', origin: chillwind, dest: thorium, speeds: { run: 7, mounted: 20 }, knownTaxi: [11, 21, 75] },
      expectBest: 'walk', expectAlt: 'walk>fly', expectAltFlyFrom: 'fp11' },
    { name: 'Goldshire -> Sentinel Hill (100% mount: Ride best + Stormwind Flight alternative)', c: { faction: 'Alliance', origin: goldshire, dest: sentinel, speeds: { run: 7, mounted: 14 }, knownTaxi: 'all' },
      expectBest: 'walk', expectAlt: 'walk>fly>walk', expectAltFlyFrom: 'fp2' },
    { name: 'Chillwind -> Thorium (no FPs: pureground rejects pointless cross-continent zeppelin joyrides)', c: { faction: 'Horde', origin: chillwind, dest: thorium, speeds: { run: 7, mounted: 14 }, knownTaxi: [] },
      expectBest: 'walk', expectNoAlts: true },
  ];

  for (const t of cases) {
    const c = Object.assign({ now: 1000, teleports: [], epochs: {} }, t.c);
    const js = plan(graph, Object.assign({}, c, { knownTaxi: Array.isArray(c.knownTaxi) ? new Set(c.knownTaxi) : c.knownTaxi }));
    const lu = luaPlan(c);
    const jsSum = { best: summary(js.best), alts: js.alternatives.map(summary) };
    assert.deepEqual(lu, jsSum, t.name + ': Lua matches JS oracle');
    assert.equal(modeSeq(js.best.legs), t.expectBest, t.name + ': best modes');
    if (t.expectFlyFrom) {
      const fly = js.best.legs.find(l => l.mode === 'fly');
      assert.equal(fly && fly.from.hub, t.expectFlyFrom, t.name + ': boards at nearby FP');
    }
    if (t.expectAlt) {
      assert.ok(js.alternatives.length >= 1, t.name + ': transit alternative offered');
      assert.equal(modeSeq(js.alternatives[0].legs), t.expectAlt, t.name + ': alt modes');
      const fly = js.alternatives[0].legs.find(l => l.mode === 'fly');
      assert.equal(fly && fly.from.hub, t.expectAltFlyFrom, t.name + ': alt boards at nearby FP');
    }
    if (t.expectNoAlts) assert.equal(js.alternatives.length, 0, t.name + ': no pointless joyride alts');
  }
});

test('Terrain.Costs: full route plans cover distant active attachHubs (> 4000 yd) and align mount pace when dismounted', () => {
  const h = newState();
  h.exec(`
    Transit = {}; WS = Transit
    __jobs = {}
    Transit.NavEngine = {
      Available = function(map) return map == 0 end,
      ProfileKey = function(o) return tostring(o.profile) .. "," .. string.format("%.2f", o.mountSpeed or 1) .. "," .. string.format("%.2f", o.footSpeed or 1) end,
      Find = function() return {} end,
      FindMany = function(map, p, t, cb, opts, rev) local j = { cb = cb, map = map, p = p, targets = t, opts = opts, rev = rev, status = "queued" }; __jobs[#__jobs + 1] = j; return j end,
      Cancel = function(j) j.status = "cancelled"; return true end,
    }
    Transit.State = { NavOpts = function(over)
      local o = { profile = "Horde", mountSpeed = 1, footSpeed = 1 }
      if over then for k, v in pairs(over) do o[k] = v end end
      return o
    end }`);
  h.file('Core/Ground.lua');
  h.file('Core/Terrain.lua');
  const r = h.json(`(function()
    local T = Transit.Terrain
    local graph = {
      hubs = {
        { id = "fp11", kind = "fp", map = 0, x = 1568.6, y = 268.0, faction = 2, taxiNode = 11 },
        { id = "fp21", kind = "fp", map = 0, x = -6670.9, y = -1180.0, faction = 2, taxiNode = 21 },
        { id = "fp75", kind = "fp", map = 0, x = -6554.9, y = -1100.0, faction = 2, taxiNode = 75 },
      },
    }
    local O = { map = 0, x = 931.3, y = -1430.1 }
    local D = { map = 0, x = -6554.9, y = -1100.0 }
    -- 1. originOnly background estimate keeps REACH = 4000 (only fp11 + D)
    T.Costs(graph, { faction = "Horde", origin = O, dest = D, terrainWhich = "origin", knownTaxi = { [11] = true, [21] = true, [75] = true }, speeds = { run = 7, mounted = 14 } })
    local estTargets = #__jobs[1].targets
    local estMount = __jobs[1].opts.mountSpeed
    local estFoot = __jobs[1].opts.footSpeed
    -- 2. full route plan also includes distant active hubs fp21 & fp75 (> 7000 yd)
    __jobs = {}
    T.Forget()
    T.Costs(graph, { faction = "Horde", origin = { map = 0, x = 980, y = -1430.1 }, dest = D, knownTaxi = { [11] = true, [21] = true, [75] = true }, speeds = { run = 7, mounted = 14 } })
    return { estTargets = estTargets, estMount = estMount, estFoot = estFoot, fullOriginTargets = #__jobs[1].targets }
  end)()`);
  assert.equal(r.estTargets, 2, 'originOnly keeps 4000 yd reach (fp11 + dest)');
  assert.equal(r.estMount, 2, 'dismounted character with 14 yd/s mount plans at mountSpeed = 2');
  assert.equal(r.estFoot, 1, 'indoor footSpeed stays 1.0 when riding');
  assert.equal(r.fullOriginTargets, 4, 'full plan includes distant active hubs fp21 and fp75 plus fp11 and dest');
});
