'use strict';
// flights.js - clean-room flight compiler. Reads Blizzard DB2 (TaxiNodes, TaxiPath, TaxiPathNode) and the
// optional own tools/data/flight-times.json and produces
//   flights   direct TaxiPath hops for TransitGraph.flights:
//             { from, to, pathId, seconds, faction, src, yards, straightYards, cost, delay }
//   fp        TransitFlightPaths (Data/FlightPaths.lua): Douglas-Peucker simplified 2D polylines per pathId,
//             dx/dy = delta-encoded tenths of a yard, ds = delta-encoded 3D arc-length progress (sums to 1000).
//
//   compileFlights({ db2Dir, overridesPath, db2Build }) -> { flights, fp, stats }
//   formatFlightPathsLua(fp) -> string
//
// Frame: UnitPosition (x = north, y = west, yards), same as db2.js.

const fs = require('fs');
const path = require('path');
const { readTable } = require('./db2');

const FLIGHT_YARDS_PER_SECOND = 30.0;
const DP_EPSILON = 250;         // yards; max deviation of the simplified 2D polyline from the real path
const MAX_VERTICES = 10;

const num = Number;
const r1 = v => Math.round(v * 10) / 10;

// Douglas-Peucker on [{x,y,s}] (s = cumulative 3D arc length); returns the kept indices (sorted).
function simplify(pts, eps) {
  const n = pts.length;
  if (n <= 2) return pts.map((_, i) => i);
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let dmax = -1, idx = -1;
    const ax = pts[a].x, ay = pts[a].y, bx = pts[b].x, by = pts[b].y;
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    for (let i = a + 1; i < b; i++) {
      let d;
      if (len2 === 0) d = Math.hypot(pts[i].x - ax, pts[i].y - ay);
      else {
        let t = ((pts[i].x - ax) * dx + (pts[i].y - ay) * dy) / len2;
        t = Math.max(0, Math.min(1, t));
        d = Math.hypot(pts[i].x - (ax + t * dx), pts[i].y - (ay + t * dy));
      }
      if (d > dmax) { dmax = d; idx = i; }
    }
    if (dmax > eps) { keep[idx] = 1; stack.push([a, idx], [idx, b]); }
  }
  let out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(i);
  // too many vertices: raise the tolerance until it fits
  if (out.length > MAX_VERTICES) return simplify(pts, eps * 1.5);
  return out;
}

function compileFlights(opts) {
  const { db2Dir, overridesPath, db2Build } = opts || {};
  if (!db2Dir) throw new Error('compileFlights: db2Dir required');
  const nodesRaw = readTable(db2Dir, 'TaxiNodes');
  const pathsRaw = readTable(db2Dir, 'TaxiPath');
  const pnRaw = readTable(db2Dir, 'TaxiPathNode');

  const nodes = new Map();
  for (const r of nodesRaw) {
    nodes.set(num(r.ID), { id: num(r.ID), name: r.Name_lang, x: num(r.Pos_0), y: num(r.Pos_1), z: num(r.Pos_2), f: num(r.Flags) & 3 });
  }
  const pathNodes = new Map();
  for (const r of pnRaw) {
    const k = num(r.PathID);
    if (!pathNodes.has(k)) pathNodes.set(k, []);
    pathNodes.get(k).push({ x: num(r.Loc_0), y: num(r.Loc_1), z: num(r.Loc_2), idx: num(r.NodeIndex), cont: num(r.ContinentID), fl: num(r.Flags), delay: num(r.Delay) });
  }

  let overrides = {}, ovBuild = null;
  if (overridesPath && fs.existsSync(overridesPath)) {
    const j = JSON.parse(fs.readFileSync(overridesPath, 'utf8'));
    overrides = j.overrides || {};
    ovBuild = j.db2Build || null;
  }
  const build = db2Build || ovBuild || 'unknown';

  const paths = Array.from(pathsRaw).map(p => ({ id: num(p.ID), from: num(p.FromTaxiNode), to: num(p.ToTaxiNode), cost: num(p.Cost) }))
    .sort((a, b) => a.id - b.id);
  const flights = [];
  const fpPaths = {};
  const seen = new Set();
  const stats = { hops: 0, measured: 0, db2: 0, duplicates: [], skipped: 0 };

  for (const p of paths) {
    const a = nodes.get(p.from), b = nodes.get(p.to);
    if (!a || !b) { stats.skipped++; continue; }
    const faction = a.f & b.f;
    if (!faction) { stats.skipped++; continue; }
    const pts = (pathNodes.get(p.id) || []).sort((u, v) => u.idx - v.idx);
    if (pts.length < 2) { stats.skipped++; continue; }
    let yards = 0, delay = 0;
    const line = [{ x: pts[0].x, y: pts[0].y, s: 0 }];
    let contiguous = true;
    for (let i = 0; i < pts.length; i++) {
      delay += pts[i].delay;
      if (i === 0) continue;
      const u = pts[i - 1], v = pts[i];
      if (u.cont !== v.cont) { contiguous = false; continue; }
      if (u.fl & 1) { contiguous = false; continue; } // flag 1 = teleport to the next point
      yards += Math.hypot(v.x - u.x, v.y - u.y, v.z - u.z);
      if (contiguous) line.push({ x: v.x, y: v.y, s: yards });
    }
    if (yards <= 0) { stats.skipped++; continue; }
    const key = 'fp' + p.from + '>fp' + p.to;
    if (seen.has(key)) { stats.duplicates.push({ key, pathId: p.id }); continue; }
    seen.add(key);

    const straight = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    let seconds = yards / FLIGHT_YARDS_PER_SECOND + delay, src = 'db2';
    const ov = overrides[key];
    const ovSec = ov && typeof ov === 'object' ? ov.seconds : ov;
    if (typeof ovSec === 'number' && ovSec > 0) { seconds = ovSec; src = 'measured'; }
    flights.push({
      from: 'fp' + p.from, to: 'fp' + p.to, pathId: p.id, seconds: r1(seconds), faction, src,
      yards: Math.round(yards), straightYards: Math.round(straight), cost: p.cost, delay,
    });
    stats.hops++; stats[src]++;

    // simplified 2D polyline + progress
    const total = line[line.length - 1].s || 1;
    const keepIdx = simplify(line, DP_EPSILON);
    let px = 0, py = 0, ps = 0;
    const dx = [], dy = [], ds = [];
    for (let k = 0; k < keepIdx.length; k++) {
      const q = line[keepIdx[k]];
      const tx = Math.round(q.x * 10), ty = Math.round(q.y * 10);
      const ts = k === keepIdx.length - 1 ? 1000 : Math.round(q.s / total * 1000);
      dx.push(tx - px); dy.push(ty - py); ds.push(ts - ps);
      px = tx; py = ty; ps = ts;
    }
    fpPaths[p.id] = { map: pts[0].cont, yards: Math.round(yards), dx: dx.join(','), dy: dy.join(','), ds: ds.join(',') };
  }
  return { flights, fp: { schema: 1, db2Build: build, paths: fpPaths }, stats };
}

function formatFlightPathsLua(fp) {
  const lines = [
    '-- Transit flight paths. GENERATED by tools/lib/flights.js from Blizzard DB2 (TaxiNodes, TaxiPath, TaxiPathNode) - do not edit by hand.',
    '-- Simplified 2D polylines (Douglas-Peucker) of every direct TaxiPath hop, for crooked flight curves on the maps and live flight progress.',
    '-- dx/dy: delta-encoded tenths of a yard (UnitPosition frame: x = north, y = west); ds: delta-encoded 3D arc-length progress, sums to 1000.',
    'TransitFlightPaths = {',
    'schema=' + fp.schema + ',',
    'db2Build="' + fp.db2Build + '",',
    'paths={',
  ];
  const ids = Object.keys(fp.paths).map(Number).sort((a, b) => a - b);
  for (const id of ids) {
    const p = fp.paths[id];
    lines.push(`[${id}]={map=${p.map},yards=${p.yards},dx="${p.dx}",dy="${p.dy}",ds="${p.ds}"},`);
  }
  lines.push('},', '}', '');
  return lines.join('\n');
}

module.exports = { compileFlights, formatFlightPathsLua, FLIGHT_YARDS_PER_SECOND, DP_EPSILON };
