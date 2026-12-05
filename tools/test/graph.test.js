'use strict';
// Data checks on the built graph: references, factions, direct flights, Graph.lua == graph.json.
// Run `node tools\build-data.js` first (the tests read tools\out and Data\Graph.lua).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { parseGraphLua } = require('./lua-subset');
const { readTable } = require('../lib/db2');
const { CONFIG } = require('../build-data');

const OUT = path.join(__dirname, '..', 'out');
const graph = JSON.parse(fs.readFileSync(path.join(OUT, 'graph.json'), 'utf8'));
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
    assert.ok(['measured', 'rxp', 'estimated'].includes(f.src));
    assert.ok(f.seconds > 0);
    const a = hubs.get(f.from), b = hubs.get(f.to);
    assert.ok((a.faction & f.faction) === f.faction && (b.faction & f.faction) === f.faction, `${f.from}>${f.to} faction ${f.faction} outside its ends`);
  }
  for (const t of graph.transports) {
    assert.ok(t.period > 0);
    for (const d of t.docks) { assert.ok(d.arrive >= 0 && d.arrive < t.period && d.depart >= 0 && d.depart < t.period, t.key); assert.equal(hubs.get(d.hub).faction, t.faction); }
  }
});

test('flights are direct hops: one TaxiPath row each, no duplicates per faction', () => {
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

test('Data/Graph.lua parses (strict subset parser) to exactly graph.json', () => {
  const text = fs.readFileSync(CONFIG.luaOut, 'utf8');
  const { name, value } = parseGraphLua(text);
  assert.equal(name, 'TransitGraph');
  assert.deepStrictEqual(value, graph);
});

test('Data/Graph.lua also parses with the general luasv parser to the same data', () => {
  const luasv = require('../lib/luasv');
  const g = luasv.parseLuaChunk(fs.readFileSync(CONFIG.luaOut, 'utf8')).globals.TransitGraph;
  assert.deepStrictEqual(g, graph);
});

test('restAreas and mailboxes have valid fields and faction-safe assignments', () => {
  assert.ok(Array.isArray(graph.restAreas) && graph.restAreas.length >= 40, 'restAreas populated');
  assert.ok(Array.isArray(graph.mailboxes) && graph.mailboxes.length >= 100, 'mailboxes populated');
  for (const list of [graph.restAreas, graph.mailboxes]) {
    for (const p of list) {
      assert.ok(typeof p.name === 'string' && p.name.length > 0);
      assert.ok([0, 1, 2991].includes(p.map), p.name);
      assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y), p.name);
      assert.ok([1, 2, 3].includes(p.faction), `${p.name} bad faction ${p.faction}`);
    }
  }
  const byName = (list, re) => list.filter(p => re.test(p.name));
  // Alliance-only hubs (including WoW Forever Dalaran & Farholde Keep) must never allow Horde
  for (const re of [/^Stormwind/, /^Ironforge/, /^Darnassus/, /^Southshore/, /^Farholde Keep/, /^Dalaran/]) {
    for (const p of [...byName(graph.restAreas, re), ...byName(graph.mailboxes, re)]) {
      assert.equal(p.faction, 1, `${p.name} should be Alliance-only, got ${p.faction}`);
    }
  }
  // Horde-only hubs (including WoW Forever Rog'mar) must never allow Alliance
  for (const re of [/^Orgrimmar/, /^Undercity/, /^Thunder Bluff/, /^Tarren Mill/, /^Grom'gol/, /^Rog'mar/]) {
    for (const p of [...byName(graph.restAreas, re), ...byName(graph.mailboxes, re)]) {
      assert.equal(p.faction, 2, `${p.name} should be Horde-only, got ${p.faction}`);
    }
  }
  // Neutral hubs (including WoW Forever Powderfuse Port & Summit of Eternity) allow both
  for (const re of [/^Booty Bay/, /^Gadgetzan/, /^Ratchet/, /^Everlook/, /^Light's Hope Chapel/, /^Powderfuse Port/, /^Summit of Eternity/]) {
    const rest = byName(graph.restAreas, re);
    const mail = byName(graph.mailboxes, re);
    assert.ok(rest.length > 0 && mail.length > 0, `expected neutral rest+mail for ${re}`);
    for (const p of [...rest, ...mail]) assert.equal(p.faction, 3, `${p.name} should be Neutral, got ${p.faction}`);
  }
});
