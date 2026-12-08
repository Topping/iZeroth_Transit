'use strict';
// Data checks on the graph: references, factions, direct flights, Graph.lua == graph.json.
// Uses tools/out/graph.json when built (`npm run build:data`), else committed Data/Graph.lua (fresh checkout / CI);
// only the DB2 TaxiPath cross-check and the graph.json-vs-luasv round trip need the local build inputs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { parseGraphLua } = require('./lua-subset');
const { readTable } = require('../lib/db2');
const { CONFIG } = require('../build-data');

const { graph, graphSource, HAVE_OUT, HAVE_DB2 } = require('./graph-loader');
const hubs = new Map(graph.hubs.map(h => [h.id, h]));

test('every hub referenced by flights, transports, portals and walk exists', () => {
  for (const f of graph.flights) { assert.ok(hubs.has(f.from), f.from); assert.ok(hubs.has(f.to), f.to); }
  for (const t of graph.transports) for (const d of t.docks) {
    assert.ok(hubs.has(d.hub), d.hub);
    const h = hubs.get(d.hub);
    assert.equal(h.route, t.key);
    assert.equal(t.docks[h.dock - 1].hub, h.id, 'hub.dock is the 1-based index into docks');
  }
  for (const p of graph.portals) { assert.ok(hubs.has(p.from), p.from); assert.ok(hubs.has(p.to), p.to); }
  for (const k of Object.keys(graph.walk)) for (const [a, b] of graph.walk[k]) { assert.ok(hubs.has(a), a); assert.ok(hubs.has(b), b); assert.equal(hubs.get(a).map, Number(k)); assert.equal(hubs.get(b).map, Number(k)); }
  assert.equal(new Set(graph.hubs.map(h => h.id)).size, graph.hubs.length, 'hub ids unique');
});

test('hub fields and factions are in range', () => {
  for (const h of graph.hubs) {
    assert.ok(['fp', 'dock', 'portal'].includes(h.kind), h.id);
    assert.ok([1, 2, 3].includes(h.faction), h.id);
    assert.ok(Number.isFinite(h.x) && Number.isFinite(h.y) && Number.isInteger(h.map), h.id);
    if (h.kind === 'fp') assert.equal(h.id, 'fp' + h.taxiNode);
  }
  for (const f of graph.flights) {
    assert.ok([1, 2, 3].includes(f.faction));
    assert.ok(['measured', 'db2'].includes(f.src));
    assert.ok(f.seconds > 0);
    const a = hubs.get(f.from), b = hubs.get(f.to);
    assert.ok((a.faction & f.faction) === f.faction && (b.faction & f.faction) === f.faction, `${f.from}>${f.to} faction ${f.faction} outside its ends`);
  }
  for (const t of graph.transports) {
    assert.ok(t.period > 0);
    for (const d of t.docks) { assert.ok(d.arrive >= 0 && d.arrive < t.period && d.depart >= 0 && d.depart < t.period, t.key); assert.equal(hubs.get(d.hub).faction, t.faction); }
  }
});

test('flights are direct hops: one TaxiPath row each, no duplicates per faction', { skip: HAVE_DB2 ? false : 'needs tools/data/db2/TaxiPath.csv' }, () => {
  const rows = readTable(CONFIG.db2Dir, 'TaxiPath');
  const direct = new Set(rows.map(r => 'fp' + r.FromTaxiNode + '>fp' + r.ToTaxiNode));
  const seen = new Set();
  for (const f of graph.flights) {
    assert.ok(direct.has(f.from + '>' + f.to), `${f.from}>${f.to} is not a TaxiPath row`);
    for (const s of [1, 2]) if (f.faction & s) { const k = s + ':' + f.from + '>' + f.to; assert.ok(!seen.has(k), 'duplicate ' + k); seen.add(k); }
  }
});

test('walk entries: yards in range, -1 only as "no way", at least one faction set', () => {
  for (const k of Object.keys(graph.walk)) for (const row of graph.walk[k]) {
    assert.equal(row.length, 4);
    const [, , yA, yH] = row;
    assert.ok(yA >= 0 || yH >= 0, JSON.stringify(row));
    for (const y of [yA, yH]) assert.ok(y === -1 || (y >= 0 && y <= graph.meta.walkMaxYards), JSON.stringify(row));
  }
});

test(`Data/Graph.lua parses (strict subset parser) to exactly ${graphSource}`, () => {
  const text = fs.readFileSync(CONFIG.luaOut, 'utf8');
  const { name, value } = parseGraphLua(text);
  assert.equal(name, 'TransitGraph');
  assert.deepStrictEqual(value, graph);
});

test('Data/Graph.lua also parses with the general luasv parser to the same data as tools/out/graph.json', { skip: HAVE_OUT ? false : 'tools/out/graph.json absent (the graph itself was loaded with luasv)' }, () => {
  const luasv = require('../lib/luasv');
  const g = luasv.parseLuaChunk(fs.readFileSync(CONFIG.luaOut, 'utf8')).globals.TransitGraph;
  assert.deepStrictEqual(g, graph);
});

test('restAreas and mailboxes are no longer baked into the graph (POI provider layer, WP-1B)', () => {
  assert.equal(graph.restAreas, undefined);
  assert.equal(graph.mailboxes, undefined);
});

// ---------------------------------------------------------------------------------------------------------------
// Wave 2 / Slice 2A: Zephras docks, WoW Forever teleports, dungeon + raid entrances.
// The committed Data/Graph.lua is rebuilt at wave convergence (build-data + hub-matrix + build-data), so the
// checks that need the new build skip until the dock names carry "Zephras" (the marker of that rebuild).
const REBUILT = /Zephras Isle \(Valanaar Skydocks\)/.test((hubs.get('dk:ZI_DA:2') || {}).name || '');
const needRebuild = REBUILT ? false : 'Data/Graph.lua not rebuilt yet (Wave 2 convergence)';

test('teleports.json: Astral Recall is usable by both factions (WoW Forever: Alliance Shamans)', () => {
  const src = JSON.parse(fs.readFileSync(CONFIG.teleportsFile, 'utf8'));
  const ar = src.find(t => t.spell === 556);
  assert.equal(ar.name, 'Astral Recall');
  assert.equal(ar.class, 'SHAMAN');
  assert.equal(ar.faction, 3);
  assert.equal(ar.hearth, true);
});

test('graph.teleports: Astral Recall carries faction 3', { skip: needRebuild }, () => {
  const ar = graph.teleports.find(t => t.spell === 556);
  assert.ok(ar, 'Astral Recall present');
  assert.equal(ar.faction, 3);
});

test('Zephras docks are named for Zephras Isle (Valanaar Skydocks), never "Zephyr"', { skip: needRebuild }, () => {
  for (const id of ['dk:ZI_MU:2', 'dk:ZI_DA:2']) {
    const h = hubs.get(id);
    assert.equal(h.map, 2991, id);
    assert.match(h.name, /Zephras Isle \(Valanaar Skydocks\)/, id);
    assert.ok(/zephras/i.test(h.name) && /valanaar/i.test(h.name), 'a search for either word matches ' + id);
  }
  assert.ok(!graph.hubs.some(h => /zephyr/i.test(h.name || '')), 'no Zephyr misspelling left in hub names');
});

test('every dock on a nav-pack continent (0, 1) is joined to its continent by terrain-true walk edges (dk:ZI_DA:1 included)', { skip: needRebuild }, () => {
  const edges = new Map();
  for (const k of ['0', '1']) for (const [a, b, yA, yH] of graph.walk[k] || []) {
    for (const id of [a, b]) edges.set(id, (edges.get(id) || 0) + 1);
    assert.ok(yA >= 0 || yH >= 0);
  }
  const docks = graph.hubs.filter(h => h.kind === 'dock' && (h.map === 0 || h.map === 1));
  assert.ok(docks.length >= 20);
  for (const d of docks) assert.ok(edges.get(d.id) > 0, d.id + ' has no walk edge (pier off the main mesh component?)');
  const da = hubs.get('dk:ZI_DA:1');
  assert.equal(da.map, 0);
  assert.equal(da.faction, 1);
  assert.ok(graph.walk[0].some(([a, , yA]) => a === 'dk:ZI_DA:1' && yA > 0), 'Alliance can walk out of the Dalaran dock');
  assert.ok(graph.walk[0].some(([, b, yA]) => b === 'dk:ZI_DA:1' && yA > 0), 'Alliance can walk to the Dalaran dock');
});

const CLASSIC_DUNGEONS = [33, 34, 36, 43, 47, 48, 70, 90, 109, 129, 189, 209, 229, 230, 289, 329, 349, 389, 429];
const CLASSIC_RAIDS = [249, 309, 409, 469, 509, 531];

test('graph.dungeons: schema, ordering and continents', { skip: needRebuild }, () => {
  const d = graph.dungeons;
  assert.ok(Array.isArray(d) && d.length >= 25, 'at least the 25 Classic dungeons and raids');
  const seen = new Set();
  let prev = -Infinity;
  for (const e of d) {
    assert.deepEqual(Object.keys(e).sort(), ['id', 'kind', 'map', 'mapId', 'name', 'x', 'y', 'zone'], JSON.stringify(e));
    assert.equal(e.id, 'dg:' + e.mapId);
    assert.ok(!seen.has(e.id), 'unique ' + e.id); seen.add(e.id);
    assert.ok(e.mapId > prev, 'sorted by mapId'); prev = e.mapId;
    assert.ok(e.kind === 'dungeon' || e.kind === 'raid', e.id);
    assert.ok([0, 1, 2991].includes(e.map), e.id + ' map');
    assert.ok(Number.isFinite(e.x) && Number.isFinite(e.y) && !(e.x === 0 && e.y === 0), e.id + ' coordinates');
    assert.ok(typeof e.name === 'string' && e.name.length && !/^</.test(e.name), e.id + ' name');
    assert.ok(typeof e.zone === 'string' && e.zone.length, e.id + ' zone');
    assert.ok(!hubs.has(e.id), 'dungeon ids do not collide with hubs');
  }
});

test('graph.dungeons: every Classic 5-man dungeon and raid has an outer-world entrance', { skip: needRebuild }, () => {
  const byMap = new Map(graph.dungeons.map(e => [e.mapId, e]));
  for (const id of CLASSIC_DUNGEONS) assert.equal((byMap.get(id) || {}).kind, 'dungeon', 'dungeon map ' + id);
  for (const id of CLASSIC_RAIDS) assert.equal((byMap.get(id) || {}).kind, 'raid', 'raid map ' + id);
  // spot values straight from DB2 Map.csv (Corpse_0 / Corpse_1) and the zone those points lie in
  assert.deepEqual(byMap.get(36), { id: 'dg:36', mapId: 36, name: 'Deadmines', kind: 'dungeon', map: 0, x: -11207.8, y: 1681.2, zone: 'Westfall' });
  assert.deepEqual(byMap.get(409), { id: 'dg:409', mapId: 409, name: 'Molten Core', kind: 'raid', map: 0, x: -7510.6, y: -1036.7, zone: 'Burning Steppes' });
  assert.equal(byMap.get(389).zone, 'Orgrimmar');
  assert.equal(byMap.get(349).map, 1);
  assert.ok(!byMap.has(44), 'the "<unused> Monastery" duplicate is left out');
  assert.ok(!byMap.has(533), 'Naxxramas has no outer entrance in Map.csv, so it is not invented');
});

test('graph.dungeons equals a fresh tools/lib/dungeons.js compile of the DB2 Map table', { skip: !fs.existsSync(path.join(CONFIG.db2Dir, 'Map.csv')) ? 'DB2 Map.csv absent' : needRebuild }, () => {
  const { compileDungeons } = require('../lib/dungeons');
  const out = compileDungeons({ db2Dir: CONFIG.db2Dir });
  assert.deepStrictEqual(graph.dungeons, out.dungeons);
});
