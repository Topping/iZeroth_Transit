'use strict';
// features.js - schema 2 side inputs of the packer:
//   RoadMask   lazily loaded WP-5.1 `.road` tiles (tools/nav/extract/roads/README.md): 24-byte header + 256 x 256 bitmap
//   loadZones  tools/data/nav-zones.json: hostileZones[map] circles, offmesh[map] links (elevators / drops)
//   HUBS       capital footprints per map (adaptive resolution: dense clusters)

const fs = require('fs');
const path = require('path');

const ADT = 533.3333;
const ROAD_RES = 256;
const ROAD_BYTES = 24 + ROAD_RES * ROAD_RES / 8;
// default road tiles: $TRANSIT_ROADS, else $TRANSIT_EXTRACT_OUT/roads (tools/nav/bake.sh layout); none otherwise
function defaultRoads(env = process.env) {
  if (env.TRANSIT_ROADS) return env.TRANSIT_ROADS;
  if (env.TRANSIT_EXTRACT_OUT) return path.join(env.TRANSIT_EXTRACT_OUT, 'roads');
  return null;
}
const DEFAULT_ROADS = defaultRoads();
const DEFAULT_ZONES = path.resolve(__dirname, '../../data/nav-zones.json');

class RoadMask {
  constructor(dir, map) {
    this.dir = dir; this.map = map;
    this.tiles = new Map();   // "tx_ty" -> Uint8Array bitmap | null
    this.loaded = 0; this.samples = 0;
    this.lastKey = null; this.lastBits = null;
  }
  tile(tx, ty) {
    const key = tx * 4096 + ty;
    if (key === this.lastKey) return this.lastBits;
    let bits = this.tiles.get(key);
    if (bits === undefined) {
      bits = null;
      const f = path.join(this.dir, `${String(this.map).padStart(4, '0')}_${tx}_${ty}.road`);
      if (fs.existsSync(f)) {
        const b = fs.readFileSync(f);
        if (b.length >= ROAD_BYTES && b.toString('latin1', 0, 4) === 'ROAD' && b.readUInt16LE(4) === 1 && b.readUInt16LE(6) === ROAD_RES &&
            b.readInt16LE(8) === tx && b.readInt16LE(10) === ty && b.readUInt32LE(12) === this.map) {
          bits = new Uint8Array(b.buffer.slice(b.byteOffset + 24, b.byteOffset + ROAD_BYTES));
          this.loaded++; this.samples += b.readUInt32LE(16);
        }
      }
      this.tiles.set(key, bits);
    }
    this.lastKey = key; this.lastBits = bits;
    return bits;
  }
  // README lookup: tx = floor(32 - x / ADT), r = floor(((32 - tx) * ADT - x) / (ADT / 256)), likewise ty / c
  isRoad(x, y) {
    const tx = Math.floor(32 - x / ADT), ty = Math.floor(32 - y / ADT);
    const bits = this.tile(tx, ty);
    if (!bits) return false;
    let r = Math.floor(((32 - tx) * ADT - x) / (ADT / ROAD_RES)), c = Math.floor(((32 - ty) * ADT - y) / (ADT / ROAD_RES));
    if (r < 0) r = 0; else if (r > ROAD_RES - 1) r = ROAD_RES - 1;
    if (c < 0) c = 0; else if (c > ROAD_RES - 1) c = ROAD_RES - 1;
    const i = r * ROAD_RES + c;
    return ((bits[i >> 3] >> (i & 7)) & 1) === 1;
  }
}

// --roads <dir> | 'none' -> RoadMask | null. No option: defaultRoads(). A road directory that was named (or set by
// the environment) but cannot be opened is an error - a schema 2 pack would silently lose every F_ROAD flag.
// An existing directory without a single .road tile for the map is fine (map 2991, Zephras Isle, has none).
// required: true (pack.js --schema 2 on the command line) also refuses "no directory at all" unless --roads none.
function openRoads(opt, map, { required = false } = {}) {
  if (opt === false || opt === 'none') return null;
  const dir = opt || defaultRoads();
  if (!dir) {
    if (required) throw new Error('schema 2 needs road tiles: pass --roads <dir> (or set TRANSIT_ROADS / TRANSIT_EXTRACT_OUT), or --roads none to pack without roads');
    return null;
  }
  try {
    if (!fs.statSync(dir).isDirectory()) throw new Error('not a directory');
    fs.readdirSync(dir);
  } catch (e) {
    throw new Error(`cannot open the road tile directory ${dir} (${e.code || e.message}); pass --roads none to pack without roads`);
  }
  return new RoadMask(dir, map);
}

// --zones <file> | 'none' | object; default tools/data/nav-zones.json when it exists
// -> { hostile: [{ x, y, r, bit: 'A' | 'H', name }], offmesh: [...] }
function loadZones(opt, map) {
  if (opt === false || opt === 'none') return { hostile: [], offmesh: [] };
  let z = opt;
  if (!z || typeof z === 'string') {
    const f = z || DEFAULT_ZONES;
    if (!fs.existsSync(f)) return { hostile: [], offmesh: [] };
    z = JSON.parse(fs.readFileSync(f, 'utf8'));
  }
  const hostile = ((z.hostileZones || {})[String(map)] || []).map((h) => ({
    name: h.name, x: +h.x, y: +h.y, r: +h.radius, to: h.hostileTo,
  })).filter(h => isFinite(h.x) && isFinite(h.y) && h.r > 0 && (h.to === 'Alliance' || h.to === 'Horde'));
  const offmesh = ((z.offmesh || {})[String(map)] || []).filter(l => l && l.from && l.to);
  return { hostile, offmesh };
}

// capital footprints (world x, y, radius in yards): clusters overlapping them get the dense cell size
const HUBS = {
  0: [
    { name: 'Stormwind City', x: -8650, y: 750, r: 400 },
    { name: 'Ironforge', x: -4900, y: -960, r: 330 },
    { name: 'Undercity', x: 1600, y: 240, r: 260 },
  ],
  1: [
    { name: 'Orgrimmar', x: 1650, y: -4400, r: 420 },
    { name: 'Thunder Bluff', x: -1280, y: 80, r: 330 },
    { name: 'Darnassus', x: 9900, y: 2300, r: 450 },
  ],
  2991: [],
};

module.exports = { RoadMask, openRoads, defaultRoads, loadZones, HUBS, ADT, DEFAULT_ROADS, DEFAULT_ZONES };
