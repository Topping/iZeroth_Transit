'use strict';
// WP-5.3: validates tools/data/nav-zones.json (faction hostile zones + verified elevator / lift off-mesh links).
//
// 1. Schema + hygiene (always runs): db2Build, per-map arrays, record shape, unique off-mesh IDs, no duplicate
//    hostile records, no neutral hubs in hostileZones, known Alliance / Horde towns tagged on the right side.
// 2. DB2 cross-check (runs when tools/data/db2/TaxiNodes.csv exists, gitignored): every hostile record whose name
//    matches a single-faction TaxiNodes row must carry the opposite faction of that row.
// 3. Real mesh check (skipped when the TrinityCore mmaps are absent, e.g. CI): every off-mesh endpoint must lie
//    within 8 yd horizontally and 4 yd vertically of a walkable ground polygon, and both ends of each lift must
//    resolve to a ground component.
//    Tiles: TRANSIT_MMAPS (default $TRANSIT_EXTRACT_OUT/mmaps, the tools/nav/bake.sh layout; unset = skipped).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { loadMap, buildAdjacency, listTiles, forEachTri, AREA } = require('../nav/pack/mmtile');

const ROOT = path.join(__dirname, '..', '..');
const DATA_PATH = path.join(ROOT, 'tools', 'data', 'nav-zones.json');
const TAXI_PATH = path.join(ROOT, 'tools', 'data', 'db2', 'TaxiNodes.csv');
const MMAPS = process.env.TRANSIT_MMAPS || (process.env.TRANSIT_EXTRACT_OUT ? path.join(process.env.TRANSIT_EXTRACT_OUT, 'mmaps') : null);
const MAP_KEYS = ['0', '1', '2991'];
const DB2_BUILD = '1.60.1.71309';
const NEUTRAL_HUBS = ['Booty Bay', 'Ratchet', 'Gadgetzan', 'Everlook', "Light's Hope", 'Cenarion Hold', "Marshal's Refuge", 'Thorium Point'];
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const DATA = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));
const ALL_ZONES = MAP_KEYS.flatMap(m => (DATA.hostileZones[m] || []).map(z => ({ ...z, map: m })));
const ALL_LINKS = MAP_KEYS.flatMap(m => (DATA.offmesh[m] || []).map(l => ({ ...l, map: m })));
const finite = (v) => typeof v === 'number' && Number.isFinite(v);

test('nav-zones.json: envelope and map keys', () => {
  assert.equal(DATA.db2Build, DB2_BUILD);
  assert.deepEqual(Object.keys(DATA.hostileZones).sort(), MAP_KEYS.slice().sort());
  assert.deepEqual(Object.keys(DATA.offmesh).sort(), MAP_KEYS.slice().sort());
  for (const m of MAP_KEYS) {
    assert.ok(Array.isArray(DATA.hostileZones[m]), `hostileZones[${m}] is an array`);
    assert.ok(Array.isArray(DATA.offmesh[m]), `offmesh[${m}] is an array`);
  }
});

test('hostileZones: record shape and ranges', () => {
  assert.ok(ALL_ZONES.length > 0);
  for (const z of ALL_ZONES) {
    assert.deepEqual(Object.keys(z).sort(), ['hostileTo', 'map', 'name', 'radius', 'x', 'y'].sort(), `keys of ${z.name}`);
    assert.equal(typeof z.name, 'string');
    assert.ok(z.name.length > 0);
    assert.ok(finite(z.x) && finite(z.y), `${z.name} x/y finite`);
    assert.ok(finite(z.radius) && z.radius >= 40 && z.radius <= 300, `${z.name} radius ${z.radius} in [40,300]`);
    assert.ok(z.hostileTo === 'Alliance' || z.hostileTo === 'Horde', `${z.name} hostileTo`);
  }
});

test('hostileZones: no duplicate records per map and faction', () => {
  const seen = new Set();
  for (const z of ALL_ZONES) {
    const k = `${z.map}|${z.name}|${z.hostileTo}`;
    assert.ok(!seen.has(k), `duplicate hostile record ${k}`);
    seen.add(k);
  }
});

test('hostileZones: zero neutral / both-faction hubs', () => {
  for (const z of ALL_ZONES) {
    for (const hub of NEUTRAL_HUBS) {
      assert.ok(!z.name.includes(hub), `neutral hub "${hub}" must not be hostile (found "${z.name}")`);
    }
  }
});

test('hostileZones: known faction towns are tagged on the correct side', () => {
  const has = (name, side) => ALL_ZONES.some(z => z.name.includes(name) && z.hostileTo === side);
  for (const name of ['Crossroads', 'Orgrimmar', 'Tarren Mill']) assert.ok(has(name, 'Alliance'), `${name} hostile to Alliance`);
  for (const name of ['Stormwind', 'Astranaar', 'Southshore']) assert.ok(has(name, 'Horde'), `${name} hostile to Horde`);
  assert.ok(!has('Crossroads', 'Horde') && !has('Stormwind', 'Alliance'), 'no same-faction mistags on the examples');
});

test('hostileZones: every single-faction TaxiNodes hub matches its DB2 faction (skipped without tools/data/db2)', { skip: !fs.existsSync(TAXI_PATH) && 'tools/data/db2 absent' }, () => {
  const lines = fs.readFileSync(TAXI_PATH, 'utf8').split(/\r?\n/).filter(Boolean);
  const hdr = lines[0].split(',');
  const rows = lines.slice(1).map(parseCsvLine).map(v => Object.fromEntries(hdr.map((h, i) => [h, v[i]])));
  const shortName = (n) => n.split(',')[0].trim();
  let checked = 0;
  for (const z of ALL_ZONES) {
    const base = z.name.replace(/ \(flight master\)$/, '');
    const taxi = rows.filter(r => shortName(r.Name_lang) === base && +r.ContinentID === +z.map);
    const singles = taxi.filter(r => ((+r.Flags & 1) ? 1 : 0) !== ((+r.Flags & 2) ? 1 : 0));
    if (!singles.length) continue;
    checked++;
    const factions = new Set(singles.map(r => (+r.Flags & 1) ? 'Alliance' : 'Horde'));
    if (factions.size !== 1) continue; // same town name, different factions (e.g. duplicated nodes) -> not a mistag signal
    const owner = [...factions][0];
    assert.equal(z.hostileTo, owner === 'Alliance' ? 'Horde' : 'Alliance', `${z.name} (map ${z.map}) is owned by ${owner} in DB2`);
  }
  assert.ok(checked > 0, 'at least one hostile record matched a single-faction TaxiNodes row');
});

test('offmesh: record shape, slugs and unique IDs', () => {
  assert.ok(ALL_LINKS.length > 0);
  const ids = new Set();
  for (const l of ALL_LINKS) {
    assert.deepEqual(Object.keys(l).sort(), ['bidir', 'costSec', 'from', 'id', 'kind', 'label', 'map', 'to', 'yards'].sort(), `keys of ${l.id}`);
    assert.ok(SLUG.test(l.id), `id "${l.id}" is a slug`);
    assert.ok(!ids.has(l.id), `duplicate offmesh id ${l.id}`);
    ids.add(l.id);
    assert.equal(l.kind, 'elevator');
    assert.equal(l.bidir, true);
    assert.ok(finite(l.costSec) && l.costSec > 0, `${l.id} costSec`);
    assert.ok(finite(l.yards) && l.yards > 0, `${l.id} yards`);
    for (const end of [l.from, l.to]) assert.ok(finite(end.x) && finite(end.y) && finite(end.z), `${l.id} endpoint finite`);
    assert.ok(typeof l.label === 'string' && l.label.length > 0, `${l.id} label`);
  }
});

// ---- real mesh checks -------------------------------------------------------------------------------

const HAVE_MMAPS = (() => {
  try { return !!MMAPS && listTiles(MMAPS, 0).length > 0 && listTiles(MMAPS, 1).length > 0; } catch (e) { return false; }
})();
const meshTest = (name, fn) => test(name, { skip: !HAVE_MMAPS && (MMAPS ? `mmaps absent at ${MMAPS}` : 'mmaps absent (set TRANSIT_MMAPS or TRANSIT_EXTRACT_OUT)') }, fn);

// Closest point on the 2D footprint of triangle T to (x, y). Returns { hd, z } with z taken from the triangle
// plane (inside the footprint) or linearly along the nearest edge (outside it).
function triSnap(T, x, y) {
  const V = [[T.ax, T.ay, T.az], [T.bx, T.by, T.bz], [T.cx, T.cy, T.cz]];
  const [[ax, ay, az], [bx, by, bz], [cx, cy, cz]] = V;
  const d = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
  if (Math.abs(d) < 1e-9) return null;
  const l1 = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / d;
  const l2 = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / d;
  const l3 = 1 - l1 - l2;
  if (l1 >= 0 && l2 >= 0 && l3 >= 0) return { hd: 0, z: l1 * az + l2 * bz + l3 * cz };
  let best = null;
  for (const [i, j] of [[0, 1], [1, 2], [2, 0]]) {
    const [x1, y1, z1] = V[i], [x2, y2, z2] = V[j];
    const vx = x2 - x1, vy = y2 - y1;
    const len2 = vx * vx + vy * vy || 1;
    const t = Math.max(0, Math.min(1, ((x - x1) * vx + (y - y1) * vy) / len2));
    const hd = Math.hypot(x1 + vx * t - x, y1 + vy * t - y);
    if (!best || hd < best.hd) best = { hd, z: z1 + (z2 - z1) * t };
  }
  return best;
}

// Global polygon index offset per tile (same order as buildAdjacency).
function baseOffsets(tiles) {
  const base = [];
  let n = 0;
  for (const t of tiles) { base.push(n); n += t.polys.length; }
  return base;
}

// Walkable ground triangles whose footprint is within `pad` yd of (x, y), tagged with their global polygon index.
function trisNear(tiles, base, x, y, pad) {
  const out = [];
  tiles.forEach((t, ti) => {
    if (x < t.bmin.x - pad || x > t.bmax.x + pad || y < t.bmin.y - pad || y > t.bmax.y + pad) return;
    t.polys.forEach((P, pi) => {
      if (P.area !== AREA.GROUND) return;
      forEachTri(t, pi, (ax, ay, az, bx, by, bz, cx, cy, cz) => {
        const mnx = Math.min(ax, bx, cx), mxx = Math.max(ax, bx, cx), mny = Math.min(ay, by, cy), mxy = Math.max(ay, by, cy);
        if (x < mnx - pad || x > mxx + pad || y < mny - pad || y > mxy + pad) return;
        out.push({ ax, ay, az, bx, by, bz, cx, cy, cz, g: base[ti] + pi });
      });
    });
  });
  return out;
}

// Snap test: exists a ground triangle within 8 yd (2D) whose surface is within 4 yd (z) of the endpoint.
function snapOk(tris, p) {
  let ok = null;
  for (const T of tris) {
    const s = triSnap(T, p.x, p.y);
    if (!s || s.hd > 8) continue;
    const dz = Math.abs(s.z - p.z);
    if (dz <= 4 && (!ok || s.hd < ok.hd)) ok = { hd: s.hd, dz };
  }
  return ok;
}

// Union-find over ground polygons (buildAdjacency links), returning root lookup over global polygon indices.
function componentRoots(tiles) {
  const adj = buildAdjacency(tiles);
  const N = adj.count;
  const par = new Int32Array(N);
  for (let i = 0; i < N; i++) par[i] = i;
  const find = (x) => { while (par[x] !== x) { par[x] = par[par[x]]; x = par[x]; } return x; };
  const ground = new Uint8Array(N);
  for (let g = 0; g < N; g++) ground[g] = tiles[adj.tileOf[g]].polys[adj.polyOf[g]].area === AREA.GROUND ? 1 : 0;
  for (let g = 0; g < N; g++) if (ground[g]) for (const h of adj.adj[g]) if (ground[h]) { const a = find(g), b = find(h); if (a !== b) par[a] = b; }
  return find;
}

meshTest('offmesh endpoints snap to walkable ground polygons (<= 8 yd horizontal, <= 4 yd vertical)', () => {
  const byMap = new Map();
  for (const l of ALL_LINKS) {
    if (!byMap.has(l.map)) { const tiles = loadMap(MMAPS, Number(l.map)); byMap.set(l.map, { tiles, base: baseOffsets(tiles) }); }
  }
  for (const l of ALL_LINKS) {
    const { tiles, base } = byMap.get(l.map);
    for (const [label, p] of [['from', l.from], ['to', l.to]]) {
      const hit = snapOk(trisNear(tiles, base, p.x, p.y, 8), p);
      assert.ok(hit, `${l.id} ${label} (${p.x}, ${p.y}, ${p.z}) has no ground polygon within 8 yd / 4 yd`);
    }
  }
});

// Informational-to-asserted: both ends must resolve to a ground component. Ends in different components mean the
// lift bridges a true gap; ends in the same component mean the lift is a shortcut over a long ground detour
// (e.g. The Great Lift), which is allowed.
meshTest('each lift end resolves to a walkable ground component', () => {
  const byMap = new Map();
  for (const l of ALL_LINKS) {
    if (!byMap.has(l.map)) { const tiles = loadMap(MMAPS, Number(l.map)); byMap.set(l.map, { tiles, base: baseOffsets(tiles), find: componentRoots(tiles) }); }
  }
  for (const l of ALL_LINKS) {
    const { tiles, base, find } = byMap.get(l.map);
    const compOf = (p) => {
      let best = null;
      for (const T of trisNear(tiles, base, p.x, p.y, 8)) {
        const s = triSnap(T, p.x, p.y);
        if (!s || s.hd > 8 || Math.abs(s.z - p.z) > 4) continue;
        if (!best || s.hd < best.hd) best = { hd: s.hd, g: T.g };
      }
      return best ? find(best.g) : null;
    };
    const a = compOf(l.from), b = compOf(l.to);
    assert.ok(a !== null && b !== null, `${l.id}: both ends resolve to a component`);
  }
});

// Minimal CSV line splitter (quoted fields with doubled quotes) for TaxiNodes.csv.
function parseCsvLine(line) {
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out;
}
