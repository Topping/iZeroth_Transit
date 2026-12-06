#!/usr/bin/env node
'use strict';
// pack.js - WP-3C offline nav packer: TrinityCore MMAP_VERSION 16 .mmtile -> TransitNavPacks[mapId]
// (Core/NavEngine.lua schema 1). Pure Node (zlib + Buffer), no npm dependencies.
//
//   node tools/nav/pack/pack.js --mmaps <dir> --map <id> --out <Map.lua> [--stats <json>]
//        [--cell-size 5] [--cluster-size 533.33333] [--build 1.60.1.71309] [--encoding b64zlib]
//        [--min-component 12] [--max-run 40] [--spanner 1.2] [--z-quant 0.5] [--gap 3] [--reach 6] [--min-portal-component 1000]
//        [--water-cost 4] [--climb-cost 1]
//   LoadOnDemand sub-addon mode (instead of / in addition to --out):
//        --addon-dir <dir> --addon-name <name> [--title <title>] [--chunk-kb 1200]
//        -> <dir>/<name>.toc, Map<id>.lua (header, empty regions), Regions_<nn>.lua (~chunk-kb each)
//
// Stages: A parse tiles (mmtile.js) -> B multi-floor raster (raster.js) -> C coarse portal graph +
// region encoding (encode.js) -> D Lua pack + JSON stats (this file).

const fs = require('fs');
const path = require('path');
const { loadMap, listTiles, parseTile, buildAdjacency } = require('./mmtile');
const { rasterize } = require('./raster');
const { encodeRegion, buildCoarse, compress, clusterRange } = require('./encode');

const ADT = 533.33333;
const DEFAULTS = {
  clusterSize: ADT, cellSize: 5.0, originX: -32 * ADT, originY: -32 * ADT,
  waterCost: 4, climbCost: 1, encoding: 'b64zlib', build: '1.60.1.71309',
  minComponent: 12, maxRun: 40, spanner: 1.2, zQuant: 0.5, gap: 3, reach: 6, minPortalComponent: 1000,
};
// tiles with navmesh per continent, for size extrapolation
const CONTINENT_TILES = { EK: 450, Kalimdor: 500, Zephras: 33 };

function round(v, d = 5) { const f = 10 ** d; return Math.round(v * f) / f; }

// -> { pack (plain object in the TransitNavPacks shape), lua, stats, grid }
function packMap(opts) {
  const o = Object.assign({}, DEFAULTS, opts);
  const t0 = Date.now();
  // optional o.tileFilter(basename) -> bool: restrict to a tile subset (spike tests) before parsing
  const tiles = typeof o.tileFilter === 'function'
    ? listTiles(o.mmaps, o.map).filter(f => o.tileFilter(path.basename(f)))
        .map(f => parseTile(fs.readFileSync(f), path.basename(f)))
    : loadMap(o.mmaps, o.map);
  if (!tiles.length) throw new Error(`no .mmtile files for map ${o.map} in ${o.mmaps}`);
  const adj = buildAdjacency(tiles);
  const t1 = Date.now();
  const grid = rasterize(tiles, adj, o);
  const t2 = Date.now();
  const coarse = buildCoarse(grid, o);
  const t3 = Date.now();
  const { cx0, cy0, cx1, cy1 } = clusterRange(grid);
  const regions = {};
  let fineRaw = 0, fineZ = 0, fineB64 = 0, regionCount = 0, maxRegionRaw = 0;
  for (let cy = cy0; cy <= cy1; cy++) {
    for (let cx = cx0; cx <= cx1; cx++) {
      const r = encodeRegion(grid, cx, cy, o);
      if (!r) continue;
      const c = compress(r.raw, o.encoding);
      regions[cx + ':' + cy] = c.str;
      fineRaw += r.raw.length; fineZ += c.zbytes; fineB64 += c.str.length; regionCount++;
      if (r.raw.length > maxRegionRaw) maxRegionRaw = r.raw.length;
    }
  }
  const cp = compress(coarse.portals, o.encoding), ce = compress(coarse.edges, o.encoding);
  const t4 = Date.now();
  const pack = {
    schema: 1, build: o.build, map: o.map, encoding: o.encoding,
    clusterSize: o.clusterSize, cellSize: o.cellSize, originX: round(o.originX), originY: round(o.originY),
    waterCost: o.waterCost, climbCost: o.climbCost,
    coarse: { portals: cp.str, edges: ce.str },
    regions,
  };
  const lua = emitLua(pack, o);
  const coarseRaw = coarse.portals.length + coarse.edges.length;
  const coarseZ = cp.zbytes + ce.zbytes;
  const coarseB64 = cp.str.length + ce.str.length;
  const nT = tiles.length;
  const perTile = { fineZKB: fineZ / 1024 / nT, fineB64KB: fineB64 / 1024 / nT, coarseZKB: coarseZ / 1024 / nT, coarseB64KB: coarseB64 / 1024 / nT, luaKB: lua.length / 1024 / nT };
  const extrapolated = {};
  for (const [k, n] of Object.entries(CONTINENT_TILES)) {
    extrapolated[k] = {
      tiles: n,
      coarseKB: round(perTile.coarseB64KB * n, 1),
      fineZMB: round(perTile.fineZKB * n / 1024, 2),
      luaMB: round(perTile.luaKB * n / 1024, 2),
    };
  }
  extrapolated.totalFineZMB = round(Object.values(CONTINENT_TILES).reduce((s, n) => s + perTile.fineZKB * n, 0) / 1024, 2);
  extrapolated.totalLuaMB = round(Object.values(CONTINENT_TILES).reduce((s, n) => s + perTile.luaKB * n, 0) / 1024, 2);
  const stats = {
    map: o.map, tiles: nT, polys: adj.count, crossTileLinks: adj.crossLinks,
    cellSize: o.cellSize, N: grid.N, effectiveCell: round(grid.cs, 4), clusters: regionCount,
    grid: grid.stats, coarse: coarse.stats,
    bytes: {
      fineRaw, fineZ, fineB64, maxRegionRaw, coarseRaw, coarseZ, coarseB64, lua: lua.length,
      mmtiles: tiles.reduce((s, t) => s + t.bytes, 0),
    },
    perTileKB: Object.fromEntries(Object.entries(perTile).map(([k, v]) => [k, round(v, 2)])),
    extrapolated,
    ms: { parse: t1 - t0, raster: t2 - t1, coarse: t3 - t2, encode: t4 - t3, total: t4 - t0 },
  };
  return { pack, lua, stats, grid };
}

function emitLua(pack, o) {
  const L = [];
  L.push('-- Generated by tools/nav/pack/pack.js (iZeroth: Transit, MIT). Do not edit.');
  L.push(`-- Source: TrinityCore-format navmesh tiles for map ${pack.map}, client build ${pack.build}.`);
  L.push('TransitNavPacks = TransitNavPacks or {}');
  L.push(`TransitNavPacks[${pack.map}] = {`);
  L.push(`  schema = 1, build = ${JSON.stringify(pack.build)}, map = ${pack.map}, encoding = ${JSON.stringify(pack.encoding)},`);
  L.push(`  clusterSize = ${pack.clusterSize}, cellSize = ${pack.cellSize}, originX = ${pack.originX}, originY = ${pack.originY},`);
  L.push(`  waterCost = ${pack.waterCost}, climbCost = ${pack.climbCost},`);
  L.push(`  coarse = { portals = ${luaStr(pack.coarse.portals)}, edges = ${luaStr(pack.coarse.edges)} },`);
  L.push('  regions = {');
  for (const k of Object.keys(pack.regions)) L.push(`    [${JSON.stringify(k)}] = ${luaStr(pack.regions[k])},`);
  L.push('  },');
  L.push('}');
  return L.join('\n') + '\n';
}

// Emit a LoadOnDemand sub-addon: <name>.toc + Map<id>.lua + Regions_<nn>.lua chunks.
// Returns { files: [paths], chunks }.
function emitAddon(pack, o) {
  const dir = o.addonDir, name = o.addonName;
  const title = o.title || name;
  const chunkBytes = Math.max(1, Number(o.chunkKb || 1200)) * 1024;
  fs.mkdirSync(dir, { recursive: true });
  const files = [];
  const write = (f, txt) => { fs.writeFileSync(path.join(dir, f), txt); files.push(f); };
  const hdr = '-- Generated by tools/nav/pack/pack.js (iZeroth: Transit, MIT). Do not edit.\n';
  write(`Map${pack.map}.lua`, hdr + [
    'TransitNavPacks = TransitNavPacks or {}',
    `TransitNavPacks[${pack.map}] = {`,
    `  schema = 1, build = ${JSON.stringify(pack.build)}, map = ${pack.map}, encoding = ${JSON.stringify(pack.encoding)},`,
    `  clusterSize = ${pack.clusterSize}, cellSize = ${pack.cellSize}, originX = ${pack.originX}, originY = ${pack.originY},`,
    `  waterCost = ${pack.waterCost}, climbCost = ${pack.climbCost},`,
    `  coarse = { portals = ${luaStr(pack.coarse.portals)}, edges = ${luaStr(pack.coarse.edges)} },`,
    '  regions = {},',
    '}', ''].join('\n'));
  const keys = Object.keys(pack.regions).sort((a, b) => {
    const [ax, ay] = a.split(':').map(Number), [bx, by] = b.split(':').map(Number);
    return ay - by || ax - bx;
  });
  const pre = `${hdr}local R = TransitNavPacks[${pack.map}].regions\n`;
  const chunks = [];
  let cur = [], size = pre.length;
  for (const k of keys) {
    const line = `R[${JSON.stringify(k)}] = ${luaStr(pack.regions[k])}\n`;
    if (cur.length && size + line.length > chunkBytes) { chunks.push(cur); cur = []; size = pre.length; }
    cur.push(line); size += line.length;
  }
  if (cur.length || !chunks.length) chunks.push(cur);
  const pad = String(chunks.length).length < 2 ? 2 : String(chunks.length).length;
  const names = chunks.map((c, i) => {
    const f = `Regions_${String(i + 1).padStart(pad, '0')}.lua`;
    write(f, pre + c.join(''));
    return f;
  });
  const rootToc = fs.readFileSync(path.resolve(__dirname, '../../../iZeroth_Transit.toc'), 'utf8');
  const iface = (rootToc.match(/^## Interface:\s*(.+?)\s*$/m) || [])[1];
  if (!iface) throw new Error('cannot read Interface from root iZeroth_Transit.toc');
  write(`${name}.toc`, [
    `## Interface: ${iface}`, `## Title: ${title}`,
    '## Notes: Clean-room MIT navmesh data for iZeroth: Transit',
    '## Author: Topping', '## Dependencies: iZeroth_Transit', '## LoadOnDemand: 1', '',
    `Map${pack.map}.lua`, ...names, ''].join('\n'));
  return { files, chunks: chunks.length };
}

function luaStr(s) {
  if (/^[A-Za-z0-9+/=]*$/.test(s)) return '"' + s + '"';
  let out = '"';
  for (const b of Buffer.from(s, 'latin1')) out += '\\' + b;
  return out + '"';
}

function parseArgs(argv) {
  const o = {};
  const num = new Set(['map', 'cell-size', 'cluster-size', 'min-component', 'max-run', 'water-cost', 'climb-cost', 'origin-x', 'origin-y', 'spanner', 'z-quant', 'gap', 'reach', 'min-portal-component', 'big-component', 'layer-gap', 'chunk-kb']);
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k];
    if (!a.startsWith('--')) throw new Error('unexpected argument ' + a);
    const key = a.slice(2);
    const v = argv[++k];
    if (v === undefined) throw new Error('missing value for ' + a);
    const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    o[camel] = num.has(key) ? Number(v) : v;
  }
  return o;
}

function main() {
  const o = parseArgs(process.argv.slice(2));
  if (!o.mmaps || o.map === undefined || (!o.out && !o.addonDir) || (o.addonDir && !o.addonName)) {
    console.error('usage: pack.js --mmaps <dir> --map <id> (--out <file.lua> | --addon-dir <dir> --addon-name <name> [--title <t>] [--chunk-kb 1200]) [--stats <file.json>] [--cell-size 5] ...');
    process.exit(2);
  }
  const { pack, lua, stats } = packMap(o);
  if (o.out) {
    fs.mkdirSync(path.dirname(path.resolve(o.out)), { recursive: true });
    fs.writeFileSync(o.out, lua);
  }
  if (o.addonDir) stats.addon = emitAddon(pack, o);
  if (o.stats) fs.writeFileSync(o.stats, JSON.stringify(stats, null, 2) + '\n');
  console.log(JSON.stringify(stats, null, 2));
}

if (require.main === module) main();

module.exports = { packMap, emitLua, emitAddon, DEFAULTS, CONTINENT_TILES };
