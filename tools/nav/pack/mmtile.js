'use strict';
// mmtile.js - clean-room reader for TrinityCore MMAP_VERSION 16 .mmtile files (Detour DT_NAVMESH_VERSION 7).
//
// File layout (little-endian):
//   MmapTileHeader (20 bytes): u32 magic 'MMAP' (0x4d4d4150), u32 dtVersion, u32 mmapVersion, u32 size,
//                              u8 usesLiquids, 3 bytes padding
//   dtMeshHeader (100 bytes):  i32 magic, version, x, y, layer, userId, polyCount, vertCount, maxLinkCount,
//                              detailMeshCount, detailVertCount, detailTriCount, bvNodeCount, offMeshConCount,
//                              offMeshBase; f32 walkableHeight, walkableRadius, walkableClimb, bmin[3], bmax[3],
//                              bvQuantFactor
//   verts          vertCount * 3 f32
//   polys          polyCount * 32 bytes: u32 firstLink, u16 verts[6], u16 neis[6], u16 flags, u8 vertCount,
//                                        u8 areaAndType (area = low 6 bits, type = high 2 bits)
//   links          maxLinkCount * 16 bytes (runtime only, skipped; TrinityCore builds Detour with
//                  DT_POLYREF64, so dtLink = u64 ref, u32 next, u8 edge, side, bmin, bmax)
//   detailMeshes   detailMeshCount * 12 bytes: u32 vertBase, u32 triBase, u8 vertCount, u8 triCount, 2 pad
//   detailVerts    detailVertCount * 3 f32
//   detailTris     detailTriCount * 4 bytes: u8 v0, v1, v2, flags (index < poly.vertCount -> poly vert,
//                                            else detailVerts[vertBase + index - poly.vertCount])
//   bvTree         bvNodeCount * 16 bytes, offMeshCons offMeshConCount * 36 bytes (unused here)
//   The section sizes add up to MmapTileHeader.size exactly (checked).
//
// Coordinate frame: Detour (dx, dy, dz) = (worldY, worldZ (up), worldX), i.e. UnitPosition
// world x = dz, world y = dx, world z = dy. Everything this module returns is in world coordinates.

const fs = require('fs');
const path = require('path');

const MMAP_MAGIC = 0x4d4d4150;
const MMAP_VERSION = 16;
const DT_MAGIC = ('D'.charCodeAt(0) << 24) | ('N'.charCodeAt(0) << 16) | ('A'.charCodeAt(0) << 8) | 'V'.charCodeAt(0);
const EXT_LINK = 0x8000;

// TrinityCore NavArea: 11 = NAV_AREA_GROUND, 12 = NAV_AREA_GROUND_INDOORS (WMO indoor floors, WP-5.2), 9 = water
const AREA = { MAGMA_SLIME: 8, WATER: 9, GROUND_STEEP: 10, GROUND: 11, GROUND_INDOORS: 12 };
const NAV_AREA_GROUND = AREA.GROUND, NAV_AREA_GROUND_INDOORS = AREA.GROUND_INDOORS, NAV_AREA_WATER = AREA.WATER;
// polygons the packer rasterizes: walkable ground (outdoor, steep, indoor) and water
const isNavArea = (a) => a === AREA.GROUND || a === AREA.GROUND_INDOORS || a === AREA.GROUND_STEEP || a === AREA.WATER;

function parseTile(buf, name) {
  const fail = (m) => { throw new Error(`${name || 'mmtile'}: ${m}`); };
  if (buf.length < 120) fail('truncated header');
  const magic = buf.readUInt32LE(0);
  if (magic !== MMAP_MAGIC) fail('bad MMAP magic');
  const dtVersion = buf.readUInt32LE(4);
  const mmapVersion = buf.readUInt32LE(8);
  if (mmapVersion !== MMAP_VERSION) fail(`mmapVersion ${mmapVersion} (want ${MMAP_VERSION})`);
  const size = buf.readUInt32LE(12);
  const usesLiquids = buf.readUInt8(16);
  let o = 20;
  const h = [];
  for (let k = 0; k < 15; k++) h.push(buf.readInt32LE(o + 4 * k));
  const f = [];
  for (let k = 0; k < 10; k++) f.push(buf.readFloatLE(o + 60 + 4 * k));
  const [dmagic, version, tx, ty, layer, userId, polyCount, vertCount, maxLinkCount,
    detailMeshCount, detailVertCount, detailTriCount, bvNodeCount, offMeshConCount] = h;
  if ((dmagic >>> 0) !== (DT_MAGIC >>> 0)) fail('bad DNAV magic');
  o += 100;
  const LINK = 16;
  const need = o + vertCount * 12 + polyCount * 32 + maxLinkCount * LINK + detailMeshCount * 12 + detailVertCount * 12 + detailTriCount * 4;
  if (buf.length < need) fail(`truncated body (${buf.length} < ${need})`);
  const dataSize = need - 20 + bvNodeCount * 16 + offMeshConCount * 36;
  if (dataSize !== size) fail(`section sizes ${dataSize} != header size ${size}`);

  // verts -> world (x, y, z)
  const verts = new Float64Array(vertCount * 3);
  for (let v = 0; v < vertCount; v++) {
    const dx = buf.readFloatLE(o), dy = buf.readFloatLE(o + 4), dz = buf.readFloatLE(o + 8);
    verts[v * 3] = dz; verts[v * 3 + 1] = dx; verts[v * 3 + 2] = dy;
    o += 12;
  }
  const polys = new Array(polyCount);
  for (let p = 0; p < polyCount; p++) {
    const nv = buf.readUInt8(o + 30);
    const at = buf.readUInt8(o + 31);
    const pv = [], neis = [];
    for (let k = 0; k < nv; k++) { pv.push(buf.readUInt16LE(o + 4 + 2 * k)); neis.push(buf.readUInt16LE(o + 16 + 2 * k)); }
    polys[p] = { verts: pv, neis, flags: buf.readUInt16LE(o + 28), area: at & 0x3f, type: at >> 6 };
    o += 32;
  }
  o += maxLinkCount * LINK;
  for (let p = 0; p < detailMeshCount; p++) {
    if (p < polyCount) {
      const P = polys[p];
      P.dVertBase = buf.readUInt32LE(o); P.dTriBase = buf.readUInt32LE(o + 4);
      P.dVertCount = buf.readUInt8(o + 8); P.dTriCount = buf.readUInt8(o + 9);
    }
    o += 12;
  }
  const dverts = new Float64Array(detailVertCount * 3);
  for (let v = 0; v < detailVertCount; v++) {
    const dx = buf.readFloatLE(o), dy = buf.readFloatLE(o + 4), dz = buf.readFloatLE(o + 8);
    dverts[v * 3] = dz; dverts[v * 3 + 1] = dx; dverts[v * 3 + 2] = dy;
    o += 12;
  }
  const dtris = Buffer.from(buf.subarray(o, o + detailTriCount * 4));
  // bounds (Detour bmin/bmax -> world)
  const bmin = { x: f[5], y: f[3], z: f[4] };
  const bmax = { x: f[8], y: f[6], z: f[7] };
  return {
    name, bytes: buf.length, dtVersion, mmapVersion, size, usesLiquids, tx, ty, layer, userId,
    walkableHeight: f[0], walkableRadius: f[1], walkableClimb: f[2],
    bmin, bmax, verts, polys, dverts, dtris, bvNodeCount, offMeshConCount,
  };
}

// world-space triangles of poly p: calls fn(ax, ay, az, bx, by, bz, cx, cy, cz)
function forEachTri(tile, p, fn) {
  const P = tile.polys[p];
  const V = tile.verts, D = tile.dverts, T = tile.dtris;
  const nv = P.verts.length;
  const pt = (idx) => {
    if (idx < nv) { const v = P.verts[idx] * 3; return [V[v], V[v + 1], V[v + 2]]; }
    const v = (P.dVertBase + idx - nv) * 3;
    return [D[v], D[v + 1], D[v + 2]];
  };
  if (P.dTriCount) {
    for (let k = 0; k < P.dTriCount; k++) {
      const t = (P.dTriBase + k) * 4;
      const a = pt(T[t]), b = pt(T[t + 1]), c = pt(T[t + 2]);
      fn(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    }
  } else {
    // fan over the polygon itself
    const a = pt(0);
    for (let k = 1; k + 1 < nv; k++) { const b = pt(k), c = pt(k + 1); fn(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]); }
  }
}

function listTiles(dir, mapId) {
  const re = new RegExp('^' + String(mapId).padStart(4, '0') + '_(\\d+)_(\\d+)\\.mmtile$');
  return fs.readdirSync(dir).filter(f => re.test(f)).sort().map(f => path.join(dir, f));
}

function loadMap(dir, mapId) {
  const files = listTiles(dir, mapId);
  return files.map(f => parseTile(fs.readFileSync(f), path.basename(f)));
}

// Global polygon ids + adjacency (internal neis and matched external tile-border edges).
// -> { count, tileOf, polyOf, base[], adj: Array<Int32Array>, crossLinks }
// opts.csr: instead of adj, return the closed neighbourhoods as CSR (memory friendly for whole continents):
//   nbStart: Int32Array(count + 1), nbList: Int32Array - polygon g's sorted { g } + neighbours at
//   nbList[nbStart[g] .. nbStart[g + 1] - 1]
function buildAdjacency(tiles, opts = {}) {
  const base = [];
  let count = 0;
  for (const t of tiles) { base.push(count); count += t.polys.length; }
  const tileOf = new Int32Array(count), polyOf = new Int32Array(count);
  const adj = new Array(count);
  const ext = new Map();
  let crossLinks = 0;
  tiles.forEach((t, ti) => {
    t.polys.forEach((P, pi) => {
      const g = base[ti] + pi;
      tileOf[g] = ti; polyOf[g] = pi;
      const list = [];
      const nv = P.verts.length;
      for (let k = 0; k < nv; k++) {
        const nei = P.neis[k];
        if (!nei) continue;
        if (nei & EXT_LINK) {
          // side 0/4: edge on a Detour-x (= world y) boundary; 2/6: on a Detour-z (= world x) boundary
          const a = P.verts[k] * 3, b = P.verts[(k + 1) % nv] * 3;
          const side = nei & 0xff;
          if (side === 0xff) continue;
          const V = t.verts;
          let coord, lo, hi;
          if (side === 0 || side === 4) { coord = V[a + 1]; lo = Math.min(V[a], V[b]); hi = Math.max(V[a], V[b]); }
          else { coord = V[a]; lo = Math.min(V[a + 1], V[b + 1]); hi = Math.max(V[a + 1], V[b + 1]); }
          const key = ((side === 0 || side === 4) ? 'y' : 'x') + Math.round(coord * 10);
          if (!ext.has(key)) ext.set(key, []);
          ext.get(key).push({ g, ti, side, lo, hi, z: (V[a + 2] + V[b + 2]) / 2 });
        } else {
          list.push(base[ti] + nei - 1);
        }
      }
      adj[g] = list;
    });
  });
  for (const lst of ext.values()) {
    for (const e of lst) {
      for (const f of lst) {
        if (f.ti === e.ti || f.side !== ((e.side + 4) & 7)) continue;
        if (Math.min(e.hi, f.hi) - Math.max(e.lo, f.lo) > 0.05 && Math.abs(e.z - f.z) < 4) {
          adj[e.g].push(f.g); crossLinks++;
        }
      }
    }
  }
  if (opts.csr) {
    const nbStart = new Int32Array(count + 1);
    const sets = new Array(count);
    for (let g = 0; g < count; g++) {
      const st = new Set(adj[g]); st.add(g);
      const a = Int32Array.from(st).sort();
      sets[g] = a; nbStart[g + 1] = nbStart[g] + a.length;
      adj[g] = null;
    }
    const nbList = new Int32Array(nbStart[count]);
    for (let g = 0; g < count; g++) nbList.set(sets[g], nbStart[g]);
    return { count, base, tileOf, polyOf, nbStart, nbList, crossLinks };
  }
  const out = new Array(count);
  for (let g = 0; g < count; g++) out[g] = Int32Array.from(new Set(adj[g]));
  return { count, base, tileOf, polyOf, adj: out, crossLinks };
}

module.exports = { parseTile, loadMap, listTiles, forEachTri, buildAdjacency, AREA, NAV_AREA_GROUND, NAV_AREA_GROUND_INDOORS, NAV_AREA_WATER, isNavArea, MMAP_VERSION, EXT_LINK };
