'use strict';
// db2.js - DB2 CSV reading (wago.tools export), flight-path table and UiMap helpers.
// parseCsv, readTable, buildTaxi, buildUiMap and makeZoneLocator are copied from
// Reroute/tools/lib/travel-data.js (the project owner's own code); uiToWorld is new.
//
// Frame: UnitPosition (x = north, y = west, yards). DB2 TaxiNodes Pos_0/Pos_1, TaxiPathNode Loc_0/Loc_1
// and UiMapAssignment Region_* are in this frame already (verified for Reroute).

const fs = require('fs');
const path = require('path');

function parseCsv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [], f = '', q = false;
  const n = text.length;
  for (let i = 0; i < n; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n') { row.push(f); rows.push(row); row = []; f = ''; }
    else if (c !== '\r') f += c;
  }
  if (f !== '' || row.length) { row.push(f); rows.push(row); }
  return rows;
}

// Read a DB2 csv as an array of {column: string} records.
function readTable(dir, name) {
  const file = path.join(dir, name + '.csv');
  const rows = parseCsv(fs.readFileSync(file, 'utf8'));
  const head = rows[0];
  if (!head || head.length < 2) throw new Error(`${file}: bad header`);
  const out = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (r.length === 1 && r[0] === '') continue;
    if (r.length !== head.length) throw new Error(`${file}: row ${i + 1} has ${r.length} fields, header ${head.length}`);
    const o = {};
    for (let k = 0; k < head.length; k++) o[head[k]] = r[k];
    out.push(o);
  }
  return out;
}

const num = Number;
function round(v, d) { const m = Math.pow(10, d); return Math.round(v * m) / m; }

function buildTaxi(db2) {
  const nodesRaw = readTable(db2, 'TaxiNodes');
  const pathsRaw = readTable(db2, 'TaxiPath');
  const pnRaw = readTable(db2, 'TaxiPathNode');

  const nodes = nodesRaw.map(r => {
    const flags = num(r.Flags);
    const f = flags & 3; // bit 1 Alliance, bit 2 Horde
    return {
      id: num(r.ID), name: r.Name_lang,
      x: round(num(r.Pos_0), 3), y: round(num(r.Pos_1), 3), z: round(num(r.Pos_2), 3),
      instance: num(r.ContinentID), flags, f, obsolete: /^zz/i.test(r.Name_lang),
      conditionId: num(r.ConditionID),
    };
  }).sort((a, b) => a.id - b.id);
  const byId = new Map(nodes.map(n => [n.id, n]));

  const pathNodes = new Map();
  for (const r of pnRaw) {
    const k = num(r.PathID);
    if (!pathNodes.has(k)) pathNodes.set(k, []);
    pathNodes.get(k).push({ x: num(r.Loc_0), y: num(r.Loc_1), z: num(r.Loc_2), idx: num(r.NodeIndex), cont: num(r.ContinentID), fl: num(r.Flags), delay: num(r.Delay) });
  }

  const edges = [];
  let skippedMissingNode = 0, crossSegments = 0, teleportSegments = 0;
  for (const p of pathsRaw) {
    const from = num(p.FromTaxiNode), to = num(p.ToTaxiNode);
    if (!byId.has(from) || !byId.has(to)) { skippedMissingNode++; continue; }
    const pts = (pathNodes.get(num(p.ID)) || []).sort((a, b) => a.idx - b.idx);
    let yards = 0, delay = 0;
    for (let i = 0; i < pts.length; i++) {
      delay += pts[i].delay;
      if (i === 0) continue;
      const a = pts[i - 1], b = pts[i];
      if (a.cont !== b.cont) { crossSegments++; continue; } // ContinentID changes: not a distance
      if (a.fl & 1) { teleportSegments++; continue; }      // flag 1 = teleport to the next point
      yards += Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    }
    edges.push({ from, to, yards: round(yards, 2), delay, pathId: num(p.ID), cost: num(p.Cost), points: pts.length });
  }
  edges.sort((a, b) => a.from - b.from || a.to - b.to || a.pathId - b.pathId);
  return { nodes, byId, edges, stats: { skippedMissingNode, crossSegments, teleportSegments } };
}

function buildUiMap(db2) {
  const ui = readTable(db2, 'UiMap');
  const asg = readTable(db2, 'UiMapAssignment');
  const uiMaps = ui.map(r => ({ id: num(r.ID), name: r.Name_lang, parent: num(r.ParentUiMapID), type: num(r.Type), system: num(r.System), flags: num(r.Flags) })).sort((a, b) => a.id - b.id);
  const assignments = asg.map(r => ({
    uiMapId: num(r.UiMapID), instance: num(r.MapID), order: num(r.OrderIndex), areaId: num(r.AreaID),
    minX: num(r.Region_0), minY: num(r.Region_1), maxX: num(r.Region_3), maxY: num(r.Region_4),
    uiMin: [num(r.UiMin_0), num(r.UiMin_1)], uiMax: [num(r.UiMax_0), num(r.UiMax_1)], id: num(r.ID),
  })).sort((a, b) => a.uiMapId - b.uiMapId || a.order - b.order || a.id - b.id);
  return { maps: uiMaps, assignments };
}

// Zone rectangles usable by makeZoneLocator: [{id, instance, minX, maxX, minY, maxY}] (zone/city maps, whole-map
// assignments only). Kept small so the router can carry them in walknet.json.
function zoneRects(uimap) {
  const typeOf = new Map(uimap.maps.map(m => [m.id, m]));
  const out = [];
  for (const a of uimap.assignments) {
    const m = typeOf.get(a.uiMapId);
    if (!m || m.type !== 3 || m.system !== 0) continue;
    if (a.uiMin[0] !== 0 || a.uiMin[1] !== 0 || a.uiMax[0] !== 1 || a.uiMax[1] !== 1) continue;
    out.push({ id: a.uiMapId, name: m.name, instance: a.instance, minX: round(a.minX, 2), maxX: round(a.maxX, 2), minY: round(a.minY, 2), maxY: round(a.maxY, 2) });
  }
  return out;
}

// Zone of a world point. Approximation: the smallest zone/city rectangle on the instance that contains the point.
// rects: zoneRects() output. -> { zoneAt(instance, x, y) -> uiMapID | null }
function makeZoneLocator(rects) {
  const byInstance = new Map();
  for (const a of rects) {
    if (!byInstance.has(a.instance)) byInstance.set(a.instance, []);
    byInstance.get(a.instance).push({ id: a.id, minX: a.minX, maxX: a.maxX, minY: a.minY, maxY: a.maxY, area: (a.maxX - a.minX) * (a.maxY - a.minY) });
  }
  return {
    zoneAt(instance, x, y) {
      const list = byInstance.get(instance);
      if (!list) return null;
      let best = null;
      for (const r of list) if (x >= r.minX && x <= r.maxX && y >= r.minY && y <= r.maxY && (!best || r.area < best.area)) best = r;
      return best ? best.id : null;
    },
  };
}

// uiMap 0..1 coordinates (uiX west->east, uiY north->south) -> world {map, x, y} via the map's assignment.
function uiToWorld(uimap, uiMapId, ux, uy) {
  const a = uimap.assignments.find(r => r.uiMapId === uiMapId && r.uiMin[0] === 0 && r.uiMax[0] === 1);
  if (!a) return null;
  return { map: a.instance, x: a.maxX - uy * (a.maxX - a.minX), y: a.maxY - ux * (a.maxY - a.minY) };
}

module.exports = { parseCsv, readTable, buildTaxi, buildUiMap, zoneRects, makeZoneLocator, uiToWorld, round };
