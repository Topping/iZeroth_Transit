#!/usr/bin/env node
'use strict';
// pack.js - offline nav packer: TrinityCore MMAP_VERSION 16 .mmtile -> TransitNavPacks[mapId]
// (Core/NavEngine.lua schema 2 by default, schema 1 with --schema 1). Pure Node (zlib + Buffer), no npm deps.
//
//   node tools/nav/pack/pack.js --mmaps <dir> --map <id> --out <Map.lua> [--stats <json>]
//        [--schema 2] [--adaptive on|off] [--cell-size 5] [--cell-dense 3.5] [--cell-sparse 7.5]
//        [--cluster-size 533.33333] [--build 1.60.1.71309] [--encoding b64zlib]
//        [--roads <dir>|none] [--zones <nav-zones.json>|none] [--drops on|off]
//        [--min-component 12] [--max-run 40] [--spanner 1.2] [--z-quant 0.5] [--gap 3] [--reach 6] [--min-portal-component 1000]
//        [--water-cost 1 (schema 2) | 4 (schema 1)] [--climb-cost 1] [--road-discount 0.9] [--max-step-down 6] [--ref-mount-speed 2]
//   LoadOnDemand sub-addon mode (instead of / in addition to --out):
//        --addon-dir <dir> --addon-name <name> [--title <title>] [--chunk-kb 1200]
//        -> <dir>/<name>.toc, Map<id>.lua (header, empty regions), Regions_<nn>.lua (~chunk-kb each)
//
// Stages: A parse tiles (mmtile.js) -> A2 per-cluster N (adaptive.js) -> B multi-floor raster + drops + span
// flags (raster.js, features.js) -> C coarse portal graph + region encoding (encode.js) -> D Lua pack + stats.
// Defaults for --roads / --zones: /home/nikolai/dev/trinity-extract-out/roads and tools/data/nav-zones.json
// when present.

const fs = require('fs');
const path = require('path');
const { loadMap, listTiles, parseTile, buildAdjacency } = require('./mmtile');
const { rasterize, addDrops, stampFlags, snapPoint } = require('./raster');
const { encodeRegion, buildCoarse, compress, clusterList, clusterKey } = require('./encode');
const { chooseClusterN, ADAPTIVE } = require('./adaptive');
const { openRoads, loadZones } = require('./features');
const { F } = require('./cost');
const G = require('./grid');

const ADT = 533.33333;
const RUN_SPEED = 7;   // yards per second at base run speed (off-mesh costSec -> cost yards)
const DEFAULTS = {
  schema: 2, clusterSize: ADT, cellSize: 5.0, originX: -32 * ADT, originY: -32 * ADT,
  climbCost: 1, encoding: 'b64zlib', build: '1.60.1.71309',
  minComponent: 12, maxRun: 40, spanner: 1.2, zQuant: 0.5, gap: 3, reach: 6, minPortalComponent: 1000,
  roadDiscount: 0.9, maxStepDown: 6, refMountSpeed: 2.0,
};
// tiles with navmesh per continent (mmtile counts of the 1.60.1 extract), for size extrapolation
const CONTINENT_TILES = { EK: 736, Kalimdor: 988, Zephras: 33 };

function round(v, d = 5) { const f = 10 ** d; return Math.round(v * f) / f; }
const onOff = (v, def) => (v === undefined ? def : !(v === false || v === 'off' || v === 'false' || v === '0' || v === 0));

// -> { pack (plain object in the TransitNavPacks shape), lua, stats, grid, offmesh }
function packMap(opts) {
  const o = Object.assign({}, DEFAULTS, opts);
  o.schema = Number(o.schema) === 1 ? 1 : 2;
  const v2 = o.schema === 2;
  if (o.waterCost === undefined) o.waterCost = v2 ? 1 : 4;
  const adaptive = v2 && onOff(o.adaptive, true);
  if (!v2) delete o.nOf;   // schema 1 packs have one N everywhere
  const t0 = Date.now();
  // optional o.tileFilter(basename) -> bool: restrict to a tile subset (spike tests) before parsing
  const tiles = typeof o.tileFilter === 'function'
    ? listTiles(o.mmaps, o.map).filter(f => o.tileFilter(path.basename(f)))
        .map(f => parseTile(fs.readFileSync(f), path.basename(f)))
    : loadMap(o.mmaps, o.map);
  if (!tiles.length) throw new Error(`no .mmtile files for map ${o.map} in ${o.mmaps}`);
  const adj = buildAdjacency(tiles, { csr: true });
  const t1 = Date.now();
  let chooser = null;
  if (adaptive) {
    chooser = chooseClusterN(tiles, Object.assign({}, o, {
      adaptiveOpts: Object.assign({}, o.adaptiveOpts, o.cellDense ? { cellDense: +o.cellDense } : {}, o.cellSparse ? { cellSparse: +o.cellSparse } : {}),
    }));
    o.nOf = chooser.nOf;
  }
  const grid = rasterize(tiles, adj, o);
  const polyCount = adj.count, crossLinks = adj.crossLinks;
  const tileCount = tiles.length, mmBytes = tiles.reduce((s, t) => s + t.bytes, 0);
  tiles.length = 0;   // let the parsed tiles go before the coarse stage
  const t2 = Date.now();
  // schema 2 side inputs: drops, span flags, off-mesh links
  const offmesh = [];
  let zones = { hostile: [], offmesh: [] }, roads = null;
  if (v2) {
    zones = loadZones(o.zones, o.map);
    roads = openRoads(o.roads, o.map);
    if (onOff(o.drops, true)) addDrops(grid, o);
    stampFlags(grid, { roads, hostile: zones.hostile });
    for (const L of zones.offmesh) {
      const sa = snapPoint(grid, +L.from.x, +L.from.y, +L.from.z), sb = snapPoint(grid, +L.to.x, +L.to.y, +L.to.z);
      const yards = typeof L.yards === 'number' ? L.yards : Math.hypot(L.to.x - L.from.x, L.to.y - L.from.y, L.to.z - L.from.z);
      const cost = typeof L.cost === 'number' ? L.cost : typeof L.costSec === 'number' ? L.costSec * RUN_SPEED : yards;
      const kind = L.kind === 'drop' || L.kind === 2 ? 2 : 1;
      const rec = { id: L.id, label: L.label || L.id || null, sa, sb, cost, yards, bidir: L.bidir === undefined ? kind === 1 : !!L.bidir, kind, from: L.from, to: L.to };
      if (sa >= 0) grid.flags[sa] |= F.OFFMESH;
      if (sb >= 0) grid.flags[sb] |= F.OFFMESH;
      offmesh.push(rec);
    }
  }
  const coarse = buildCoarse(grid, Object.assign({}, o, { offmesh }));
  const t3 = Date.now();
  const regions = {}, clusterN = {};
  let fineRaw = 0, fineZ = 0, fineB64 = 0, regionCount = 0, maxRegionRaw = 0;
  const byClass = {};
  for (const ci of clusterList(grid)) {
    const r = encodeRegion(grid, ci, o);
    if (!r) continue;
    const c = compress(r.raw, o.encoding);
    const key = clusterKey(grid, ci);
    regions[key] = c.str;
    if (grid.cN[ci] !== grid.defN) clusterN[key] = grid.cN[ci];
    fineRaw += r.raw.length; fineZ += c.zbytes; fineB64 += c.str.length; regionCount++;
    if (r.raw.length > maxRegionRaw) maxRegionRaw = r.raw.length;
    const cls = chooser ? chooser.classes.get(key) || 'standard' : 'uniform';
    const b = byClass[cls] || (byClass[cls] = { clusters: 0, N: grid.cN[ci], fineZ: 0 });
    b.clusters++; b.fineZ += c.zbytes;
  }
  const cp = compress(coarse.portals, o.encoding), ce = compress(coarse.edges, o.encoding);
  const t4 = Date.now();
  const omOut = [];
  for (const L of offmesh) {
    if (L.sa < 0 || L.sb < 0) continue;
    const A = G.spanInfo(grid, L.sa), B = G.spanInfo(grid, L.sb);
    omOut.push([A.cx, A.cy, A.i, A.j, A.l, round(+L.from.x, 2), round(+L.from.y, 2), round(+L.from.z, 2),
      B.cx, B.cy, B.i, B.j, B.l, round(+L.to.x, 2), round(+L.to.y, 2), round(+L.to.z, 2),
      round(L.cost, 2), round(L.yards, 2), L.bidir, L.kind, L.label]);
  }
  const pack = {
    schema: o.schema, build: o.build, map: o.map, encoding: o.encoding,
    clusterSize: o.clusterSize, cellSize: o.cellSize, originX: round(o.originX), originY: round(o.originY),
    waterCost: o.waterCost, climbCost: o.climbCost,
    coarse: { portals: cp.str, edges: ce.str },
    regions,
  };
  if (v2) {
    Object.assign(pack, { maxStepDown: o.maxStepDown, roadDiscount: o.roadDiscount, refMountSpeed: o.refMountSpeed, clusterN, offmesh: omOut });
  }
  const lua = emitLua(pack, o);
  const coarseRaw = coarse.portals.length + coarse.edges.length;
  const coarseZ = cp.zbytes + ce.zbytes;
  const coarseB64 = cp.str.length + ce.str.length;
  const nT = tileCount;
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
    map: o.map, schema: o.schema, tiles: nT, polys: polyCount, crossTileLinks: crossLinks,
    cellSize: o.cellSize, N: grid.defN, effectiveCell: round(grid.cs, 4), clusters: regionCount,
    adaptive: chooser ? { counts: chooser.counts, byClass, thresholds: Object.assign({}, ADAPTIVE, o.adaptiveOpts || {}) } : null,
    clusterN,
    grid: grid.stats, coarse: coarse.stats,
    roads: roads ? { dir: roads.dir, tilesLoaded: roads.loaded, samples: roads.samples } : null,
    hostileZones: zones.hostile.length,
    offmesh: offmesh.map(L => ({ id: L.id, label: L.label, ok: L.sa >= 0 && L.sb >= 0, cost: L.cost, yards: L.yards, kind: L.kind, bidir: L.bidir,
      portals: [coarse.portalOf(L.sa), coarse.portalOf(L.sb)] })),
    bytes: {
      fineRaw, fineZ, fineB64, maxRegionRaw, coarseRaw, coarseZ, coarseB64, lua: lua.length,
      mmtiles: mmBytes,
    },
    perTileKB: Object.fromEntries(Object.entries(perTile).map(([k, v]) => [k, round(v, 2)])),
    extrapolated,
    ms: { parse: t1 - t0, raster: t2 - t1, coarse: t3 - t2, encode: t4 - t3, total: t4 - t0 },
  };
  return { pack, lua, stats, grid, offmesh };
}

function luaQuote(s) {
  let out = '"';
  for (const ch of String(s)) {
    const c = ch.codePointAt(0);
    if (ch === '"' || ch === '\\') out += '\\' + ch;
    else if (c >= 32 && c < 127) out += ch;
    else for (const b of Buffer.from(ch, 'utf8')) out += '\\' + b;
  }
  return out + '"';
}
const luaVal = (v) => (v === null || v === undefined ? 'nil' : typeof v === 'boolean' ? String(v) : typeof v === 'number' ? String(v) : luaQuote(v));

// header lines of TransitNavPacks[map] (everything but regions)
function headerLines(pack) {
  const L = [];
  L.push(`  schema = ${pack.schema}, build = ${JSON.stringify(pack.build)}, map = ${pack.map}, encoding = ${JSON.stringify(pack.encoding)},`);
  L.push(`  clusterSize = ${pack.clusterSize}, cellSize = ${pack.cellSize}, originX = ${pack.originX}, originY = ${pack.originY},`);
  L.push(`  waterCost = ${pack.waterCost}, climbCost = ${pack.climbCost},`);
  if (pack.schema === 2) {
    L.push(`  maxStepDown = ${pack.maxStepDown}, roadDiscount = ${pack.roadDiscount}, refMountSpeed = ${pack.refMountSpeed},`);
    const keys = Object.keys(pack.clusterN || {});
    L.push('  clusterN = {' + (keys.length ? '\n' + keys.map(k => `    [${JSON.stringify(k)}] = ${pack.clusterN[k]},`).join('\n') + '\n  ' : ' ') + '},');
    const om = pack.offmesh || [];
    L.push('  offmesh = {' + (om.length ? '\n' + om.map(r => '    { ' + r.map(luaVal).join(', ') + ' },').join('\n') + '\n  ' : ' ') + '},');
  }
  L.push(`  coarse = { portals = ${luaStr(pack.coarse.portals)}, edges = ${luaStr(pack.coarse.edges)} },`);
  return L;
}

function emitLua(pack) {
  const L = [];
  L.push('-- Generated by tools/nav/pack/pack.js (iZeroth: Transit, MIT). Do not edit.');
  L.push(`-- Source: TrinityCore-format navmesh tiles for map ${pack.map}, client build ${pack.build}.`);
  L.push('TransitNavPacks = TransitNavPacks or {}');
  L.push(`TransitNavPacks[${pack.map}] = {`);
  L.push(...headerLines(pack));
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
    ...headerLines(pack),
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
  const num = new Set(['map', 'schema', 'cell-size', 'cell-dense', 'cell-sparse', 'cluster-size', 'min-component', 'max-run', 'water-cost', 'climb-cost',
    'origin-x', 'origin-y', 'spanner', 'z-quant', 'gap', 'reach', 'min-portal-component', 'big-component', 'layer-gap', 'chunk-kb',
    'road-discount', 'max-step-down', 'ref-mount-speed', 'drop-min-component']);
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
    console.error('usage: pack.js --mmaps <dir> --map <id> (--out <file.lua> | --addon-dir <dir> --addon-name <name> [--title <t>] [--chunk-kb 1200]) [--stats <file.json>] [--schema 2] [--adaptive on|off] [--roads <dir>|none] [--zones <json>|none] [--cell-size 5] ...');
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

module.exports = { packMap, emitLua, emitAddon, headerLines, DEFAULTS, CONTINENT_TILES, RUN_SPEED };
