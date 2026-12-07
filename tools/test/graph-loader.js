'use strict';
// graph-loader.js - the travel graph for tests, on a fresh checkout or a full local build.
//
//   tools/out/graph.json    (gitignored, `npm run build:data`) when present, else
//   Data/Graph.lua          (committed; build-data.js writes the same content, see its header) via tools/lib/luasv.js.
//
//   tools/out/walknet.json  when present, else { note, zones } rebuilt from committed Data/Zones.lua
//   (rows {uiMapID, instance, minX, maxX, minY, maxY}; only the UiMap `name` is missing, and the planner's
//   second argument is unused by tools/lib/ground.js anyway).
//
// Exports:
//   graph, walknet                - lazily loaded, cached
//   HAVE_OUT                      - tools/out/graph.json exists (graph.json-vs-Graph.lua comparisons)
//   HAVE_DB2                      - tools/data/db2 has the given CSVs (default TaxiPath)
//   graphSource                   - 'tools/out/graph.json' | 'Data/Graph.lua'
//   loadLuaGlobal(rel, name)      - parse a committed Data/*.lua file with luasv and return one global

const fs = require('fs');
const path = require('path');
const luasv = require('../lib/luasv');

const ROOT = path.join(__dirname, '..', '..');
const OUT = path.join(ROOT, 'tools', 'out');
const DB2 = path.join(ROOT, 'tools', 'data', 'db2');
const GRAPH_JSON = path.join(OUT, 'graph.json');
const WALKNET_JSON = path.join(OUT, 'walknet.json');

const HAVE_OUT = fs.existsSync(GRAPH_JSON);
const haveDb2 = (tables = ['TaxiPath']) => tables.every(t => fs.existsSync(path.join(DB2, t + '.csv')));

const luaCache = new Map();
function loadLuaGlobal(rel, name) {
  const key = rel + '|' + name;
  if (!luaCache.has(key)) {
    const text = fs.readFileSync(path.join(ROOT, rel.replace(/\\/g, '/')), 'utf8');
    const v = luasv.parseLuaChunk(text).globals[name];
    if (v === undefined) throw new Error(`${rel} does not define ${name}`);
    luaCache.set(key, v);
  }
  return luaCache.get(key);
}

let graph, walknet;
function loadGraph() {
  if (!graph) graph = HAVE_OUT ? JSON.parse(fs.readFileSync(GRAPH_JSON, 'utf8')) : loadLuaGlobal('Data/Graph.lua', 'TransitGraph');
  return graph;
}
function loadWalknet() {
  if (!walknet) {
    if (fs.existsSync(WALKNET_JSON)) walknet = JSON.parse(fs.readFileSync(WALKNET_JSON, 'utf8'));
    else {
      const rows = loadLuaGlobal('Data/Zones.lua', 'TransitZones');
      walknet = {
        note: 'Zone rectangles only, rebuilt from committed Data/Zones.lua by tools/test/graph-loader.js.',
        zones: rows.map(([id, instance, minX, maxX, minY, maxY]) => ({ id, instance, minX, maxX, minY, maxY })),
      };
    }
  }
  return walknet;
}

module.exports = {
  ROOT, OUT, DB2, HAVE_OUT,
  HAVE_DB2: haveDb2(),
  haveDb2,
  graphSource: HAVE_OUT ? 'tools/out/graph.json' : 'Data/Graph.lua',
  loadLuaGlobal,
  get graph() { return loadGraph(); },
  get walknet() { return loadWalknet(); },
};
