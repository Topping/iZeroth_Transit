'use strict';
// Runs the addon's Lua in fengari (Lua 5.3 VM with 5.1 shims, see lua-harness.js):
//   1. every Data/SelfTest.lua case through Core/Router.lua: total within 1 s of the JS planner, same mode sequence;
//   2. random origin/destination pairs per faction through both planners (best itinerary only);
//   3. every addon file loaded against a mock WoW API (wow-mock.lua) and a short simulated session.
// Run `node tools\build-data.js` first.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { newState, PLANNER_FILES, ROOT } = require('./lua-harness');
const { plan, modeSeq } = require('../lib/router');

const OUT = path.join(__dirname, '..', 'out');
const graph = JSON.parse(fs.readFileSync(path.join(OUT, 'graph.json'), 'utf8'));
const walknet = JSON.parse(fs.readFileSync(path.join(OUT, 'walknet.json'), 'utf8'));
const TOC = fs.readFileSync(path.join(ROOT, 'iZeroth_Transit.toc'), 'utf8').split(/\r?\n/).filter(l => l && !l.startsWith('#')).map(l => l.trim());

let planner;
function getPlanner() {
  if (!planner) { planner = newState(); for (const f of PLANNER_FILES) planner.file(f); }
  return planner;
}

test('Lua planner reproduces every self-test case (within 1 s, same modes)', () => {
  const h = getPlanner();
  h.exec(`
    __st = {}
    for i, c in ipairs(TransitSelfTest) do
      local t0 = debugprofilestop()
      local r = Transit.Router.Plan(TransitGraph, c.ctx)
      local b = r.best
      __st[i] = { id = c.id, seconds = b and b.seconds or -1, modes = b and Transit.Router.ModeSeq(b.legs) or "none",
                  exp = c.expect.seconds, expModes = c.expect.modes, ms = debugprofilestop() - t0, alts = #r.alternatives, expAlts = #c.expect.alts }
    end`);
  const rows = h.json('__st');
  assert.ok(rows.length >= 12, 'at least 12 cases');
  for (const r of rows) {
    console.log(`# ${r.id}: Lua ${r.seconds.toFixed(3)} s ${r.modes} | JS ${r.exp} s ${r.expModes} | ${Math.round(r.ms)} ms`);
    assert.ok(Math.abs(r.seconds - r.exp) <= 1, `${r.id}: ${r.seconds} vs ${r.exp}`);
    assert.equal(r.modes, r.expModes, r.id);
    assert.equal(r.alts, r.expAlts, r.id + ': number of alternatives');
  }
  const t = h.json('{ last = Transit.WalkNet.last, stats = Transit.WalkNet.stats }');
  console.log(`# fengari: last field ${t.last.ms.toFixed(0)} ms over ${t.last.nodes} nodes (map ${t.last.map}); ${t.stats.fields} fields, mean ${(t.stats.fieldMs / t.stats.fields).toFixed(0)} ms; parse ${JSON.stringify(t.stats.parseMs)}`);
});

// seeded PRNG (mulberry32)
function rng(seed) { return () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

test('random trips: Lua and JS planners agree (30 per faction)', () => {
  const h = getPlanner();
  const R = rng(20261127);
  const worst = [];
  for (const faction of ['Alliance', 'Horde']) {
    const side = faction === 'Alliance' ? 1 : 2;
    const pool = graph.hubs.filter(x => (x.faction & side) && (x.map === 0 || x.map === 1));
    for (let k = 0; k < 30; k++) {
      const pick = () => { const b = pool[Math.floor(R() * pool.length)]; return { name: 'near ' + b.name, map: b.map, x: Math.round(b.x + (R() - 0.5) * 600), y: Math.round(b.y + (R() - 0.5) * 600) }; };
      const ctx = { faction, now: Math.round(R() * 5000), origin: pick(), dest: pick(), speeds: R() < 0.5 ? { run: 7 } : { run: 7, mounted: 11.2 }, knownTaxi: 'all', teleports: [], epochs: {} };
      if (R() < 0.5) for (const t of graph.transports) ctx.epochs[t.key] = { e: 100, acc: 2 };
      const js = plan(graph, walknet, Object.assign({}, ctx, { hearth: null }));
      h.exec('__ctx = ' + toLua(ctx) + '; __ctx.noAlternatives = true; local r = Transit.Router.Plan(TransitGraph, __ctx); __out = { s = r.best and r.best.seconds or -1, m = r.best and Transit.Router.ModeSeq(r.best.legs) or "none" }');
      const lu = h.json('__out');
      const jsS = js.best ? js.best.seconds : -1;
      const d = lu.s - jsS;
      worst.push({ faction, d, rel: jsS > 0 ? Math.abs(d) / jsS : 0, js: jsS, lua: lu.s, jsModes: js.best ? modeSeq(js.best.legs) : 'none', luaModes: lu.m, from: ctx.origin, to: ctx.dest });
    }
  }
  worst.sort((a, b) => Math.abs(b.d) - Math.abs(a.d));
  const w = worst[0];
  console.log(`# random trips: worst difference ${w.d.toExponential(2)} s over ${worst.length} trips (${(w.rel * 100).toExponential(2)} %) ${w.faction} ${w.from.map}:${w.from.x},${w.from.y} -> ${w.to.map}:${w.to.x},${w.to.y}  JS ${w.js.toFixed(1)} ${w.jsModes} | Lua ${w.lua.toFixed(1)} ${w.luaModes}`);
  const over = worst.filter(x => x.rel > 0.01);
  for (const o of over) console.log(`#   over 1 %: ${o.faction} ${o.from.map}:${o.from.x},${o.from.y} -> ${o.to.map}:${o.to.x},${o.to.y} JS ${o.js.toFixed(1)} ${o.jsModes} | Lua ${o.lua.toFixed(1)} ${o.luaModes}`);
  assert.equal(worst.filter(x => (x.js < 0) !== (x.lua < 0)).length, 0, 'one planner finds a way the other does not');
  assert.ok(over.length <= 2, over.length + ' trips differ by more than 1 %');
});

function toLua(v) {
  if (v === null || v === undefined) return 'nil';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return String(v);
  if (typeof v === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return '{' + v.map(toLua).join(',') + '}';
  return '{' + Object.keys(v).filter(k => v[k] !== null && v[k] !== undefined).map(k => '[' + JSON.stringify(k) + ']=' + toLua(v[k])).join(',') + '}';
}

test('all addon files load against a mock WoW API and a simulated session runs without errors', () => {
  const h = newState();
  h.file('tools\\test\\wow-mock.lua');
  for (const f of TOC) h.file(f);
  h.exec(`
    __fire("ADDON_LOADED", "iZeroth_Transit")
    __fire("PLAYER_LOGIN")
    __fire("PLAYER_ENTERING_WORLD")
    for i = 1, 80 do __tick(0.05) end            -- the delayed taxi refresh runs at 3 s
    SlashCmdList.TRANSIT("status")
    SlashCmdList.TRANSIT("Crossroads")
    local n = 0
    for i = 1, 4000 do                            -- until the first plan is done (time-sliced)
      __tick(0.05); n = i
      if Transit.Spirit.IsActive() then break end
    end
    __mock.planTicks = n
    __mock.speed = 7
    -- walk along the path for 30 simulated seconds (the minimap route draws each tick)
    for i = 1, 600 do
      local poly = Transit.Spirit.Path()
      local t = poly and poly[math.min(#poly, (Transit.Spirit.segment or 1) + 1)]
      if t then
        local dx, dy = t.x - __mock.px, t.y - __mock.py
        local d = math.sqrt(dx * dx + dy * dy)
        if d > 0.01 then __mock.px = __mock.px + dx / d * 0.35; __mock.py = __mock.py + dy / d * 0.35 end
      end
      __tick(0.05)
    end
    SlashCmdList.TRANSIT("status")
    SlashCmdList.TRANSIT("dock")                -- ambiguous: a list
    SlashCmdList.TRANSIT("stop")
    __mock.inst = nil
    SlashCmdList.TRANSIT("Orgrimmar")
    for i = 1, 20 do __tick(0.05) end
  `);
  const m = h.json('{ log = __mock.log, waypoints = __mock.waypoints, planTicks = __mock.planTicks, px = __mock.px, py = __mock.py, superTrackCalls = __mock.superTrackCalls, cleared = __mock.cleared, failures = Transit.failures, db = TransitDB }');
  const log = m.log.join('\n');
  console.log('# session chat (first lines):\n' + m.log.slice(0, 18).map(l => '#   ' + l).join('\n'));
  console.log(`# plan took ${m.planTicks} frames (time-sliced); ${m.waypoints.length} waypoint moves; player moved to ${m.px.toFixed(0)},${m.py.toFixed(0)}`);
  assert.ok(!/error/i.test(log), 'a Lua error was printed:\n' + log);
  assert.ok(/Best/.test(log), 'the itinerary was printed');
  assert.equal(m.waypoints.length, 0, 'the map pin is never touched');
  assert.ok(/matches several places/.test(log), 'ambiguous names list candidates');
  assert.ok(/no position here/.test(log), 'instances are reported');
  assert.ok(m.db.chars && m.db.chars['Tester-Testrealm'].speeds.run.length > 0, 'run speed sampled');
  assert.ok(/transport timings: 14 routes \(ride 1, seed 13\)/.test(log), 'clock: one imported ride, the rest seeded from the server clock');
  assert.equal(m.db.clock.Testrealm.OG_UC.src, 'ride', 'the AzerothTripview ride was imported');
  assert.notEqual(m.db.clock.Testrealm.OG_GG.by, undefined);
  assert.ok(!m.failures['Clock.Tick'] && !m.failures['Clock.Sample'], 'clock heartbeat ran clean: ' + JSON.stringify(m.failures));
});
