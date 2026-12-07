#!/usr/bin/env node
'use strict';
// bench.js - whole-continent schema 2 pack measurement (size, coarse budget, RAM, time) without writing an addon.
//
//   node --max-old-space-size=4096 tools/nav/pack/bench.js --mmaps <dir> --map <0|1|2991> [--out-dir tools/out]
//        [--cluster-size 1066.66666] [--spanner 1.3] [--max-run 60] [any pack.js option]
//
// Writes <out-dir>/wp55-full-<map>.json (read by tools/test/nav-pack.test.js for its size report) and
// <out-dir>/Map<map>.full.lua. The defaults here are the continent-bake flags: 1066.67 yd clusters keep
// the coarse layer of EK / Kalimdor under 500 KB (533.33 yd ones did not in v0.4 either).

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { packMap, PRESETS } = require('./pack');

const CONTINENT = PRESETS.continent;   // the shipped packs' flags (pack.js --preset continent, tools/nav/bake.sh)

function main() {
  const argv = process.argv.slice(2);
  const o = {};
  for (let k = 0; k < argv.length; k += 2) {
    const key = argv[k].replace(/^--/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const v = argv[k + 1];
    o[key] = v !== undefined && v !== '' && !isNaN(+v) ? +v : v;
  }
  if (!o.mmaps || o.map === undefined) {
    console.error('usage: bench.js --mmaps <dir> --map <id> [--out-dir tools/out] [pack.js options]');
    process.exit(2);
  }
  const outDir = o.outDir || path.resolve(__dirname, '../../out');
  delete o.outDir;
  const opts = Object.assign({}, CONTINENT, o);
  const t0 = Date.now();
  let peak = 0;
  const iv = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 250);
  const r = packMap(opts);
  clearInterval(iv);
  peak = Math.max(peak, process.memoryUsage().rss);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, `Map${opts.map}.full.lua`), r.lua);
  const zipped = zlib.deflateRawSync(Buffer.from(r.lua), { level: 9 }).length;
  const s = r.stats;
  const out = {
    map: opts.map, tiles: s.tiles, clusters: s.clusters, clusterSize: opts.clusterSize, spanner: opts.spanner, maxRun: opts.maxRun,
    counts: s.adaptive && s.adaptive.counts, byClass: s.adaptive && s.adaptive.byClass,
    luaMB: s.bytes.lua / 1048576, zipMB: zipped / 1048576, fineZMB: s.bytes.fineZ / 1048576,
    coarseB64KB: s.bytes.coarseB64 / 1024, coarseZKB: s.bytes.coarseZ / 1024,
    coarse: s.coarse, grid: s.grid, offmesh: s.offmesh, ms: s.ms,
    peakRssMB: Math.round(peak / 1048576), wallMs: Date.now() - t0,
  };
  fs.writeFileSync(path.join(outDir, `wp55-full-${opts.map}.json`), JSON.stringify(out, null, 1) + '\n');
  console.log(JSON.stringify({ map: out.map, tiles: out.tiles, counts: out.counts, zipMB: +out.zipMB.toFixed(2), coarseB64KB: +out.coarseB64KB.toFixed(1), peakRssMB: out.peakRssMB, wallMs: out.wallMs }));
}

if (require.main === module) main();

module.exports = { CONTINENT };
