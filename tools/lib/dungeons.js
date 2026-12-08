'use strict';
// dungeons.js - TransitGraph.dungeons: outer-world entrance of every 5-man dungeon / raid, from Blizzard DB2 only.
//
// Source (clean-room, no addon data): Map.csv. For every instance map the client stores where a ghost appears
// outside it: CorpseMapID (the continent) + Corpse_0 / Corpse_1 (UnitPosition x north, y west, yards). That
// point is the physical entrance. UiMap.csv + UiMapAssignment.csv (tools/lib/db2.js zoneRects) name the zone
// the point lies in. AreaTable.csv / AreaTrigger.csv carry no outer-world link to an instance (the triggers
// are the exits on the instance's own map), so they are not read.
//
//   Map.InstanceType 1 = party -> kind "dungeon", 2 = raid -> kind "raid" (3 battleground, 0 none: left out).
//   Left out, with a reason in `skipped`: no CorpseMapID / Corpse (0, 0) (Naxxramas, Caverns of Time, every
//   1.60.1 scenario-style instance such as Karazhan Crypts), not on a Transit continent (0, 1, 2991),
//   "<unused>" duplicates, entrance outside every zone rectangle.
//
// Row: { id: "dg:<mapId>", mapId, name, kind, map, x, y, zone }   sorted by mapId.
// `zone` = the UiMap zone rectangle containing the point whose centre is nearest (normalised). The rectangles
// are bounding boxes and overlap, so the label is a best guess near zone borders; x/y are exact.

const path = require('path');
const { readTable, buildUiMap, zoneRects, round } = require('./db2');

const CONTINENTS = new Set([0, 1, 2991]);
const KIND = { 1: 'dungeon', 2: 'raid' };

// zone rectangle for a point: containing rects, the one whose centre is nearest (relative to its size)
function zoneName(rects, map, x, y) {
  let best = null, bestOff = Infinity;
  for (const r of rects) {
    if (r.instance !== map || x < r.minX || x > r.maxX || y < r.minY || y > r.maxY) continue;
    const off = Math.max(Math.abs(x - (r.minX + r.maxX) / 2) / (r.maxX - r.minX), Math.abs(y - (r.minY + r.maxY) / 2) / (r.maxY - r.minY));
    if (off < bestOff || (off === bestOff && r.id < best.id)) { best = r; bestOff = off; }
  }
  return best ? best.name : null;
}

function compileDungeons(opts) {
  opts = opts || {};
  const db2Dir = opts.db2Dir || process.env.WOW_DB2_DIR || path.join(__dirname, '..', 'data', 'db2');
  const rects = zoneRects(buildUiMap(db2Dir));
  const dungeons = [], skipped = [];
  for (const r of readTable(db2Dir, 'Map')) {
    const kind = KIND[Number(r.InstanceType)];
    if (!kind) continue;
    const mapId = Number(r.ID), name = (r.MapName_lang || '').trim();
    const skip = why => skipped.push({ mapId, name, why });
    if (!name || /^<unused>/i.test(name)) { skip('unused / unnamed map'); continue; }
    const map = Number(r.CorpseMapID), x = Number(r.Corpse_0), y = Number(r.Corpse_1);
    if (!(map >= 0) || (x === 0 && y === 0)) { skip('Map.csv has no outer-world entrance (CorpseMapID ' + r.CorpseMapID + ', Corpse ' + x + ', ' + y + ')'); continue; }
    if (!CONTINENTS.has(map)) { skip('entrance on map ' + map + ', not a Transit continent'); continue; }
    const zone = zoneName(rects, map, x, y);
    if (!zone) { skip('entrance (' + x + ', ' + y + ') on map ' + map + ' lies in no UiMap zone rectangle'); continue; }
    dungeons.push({ id: 'dg:' + mapId, mapId, name, kind, map, x: round(x, 1), y: round(y, 1), zone });
  }
  dungeons.sort((a, b) => a.mapId - b.mapId);
  return { dungeons, skipped };
}

module.exports = { compileDungeons, zoneName, CONTINENTS };

if (require.main === module) {
  const out = compileDungeons();
  console.log(out.dungeons.length + ' dungeons / raids, ' + out.skipped.length + ' skipped');
  for (const k of out.skipped) console.log('  skip', k.mapId, k.name, '-', k.why);
  for (const d of out.dungeons) console.log(d.id.padEnd(8), d.kind.padEnd(8), String(d.map).padEnd(2), String(d.x).padStart(9), String(d.y).padStart(9), d.name, '-', d.zone);
}
