'use strict';
// transports.js - clean-room DB2 transport compiler (boats, zeppelins, Deeprun Tram) -> TransitRoutes (schema 2).
//
// Inputs (all Blizzard DB2 CSVs from wago.tools, build pinned in tools/data/transport-ids.json):
//   TaxiPathNode.csv        boat / zeppelin paths (Loc_*, ContinentID, Flags, Delay)
//   TransportAnimation.csv  Deeprun Tram keyframes (TimeIndex ms, Pos_* local offsets)
//   AreaTrigger.csv         only to place the tram track ends in the map-369 frame (see compileTram)
//   tools/data/transport-ids.json  routeKey -> path / animation id, dock names, optional overrides
//
// Frame: UnitPosition (x = north, y = west, yards). TaxiPathNode Loc_0/Loc_1 are in this frame already.
//
// ---------------------------------------------------------------------------------------------------------
// Moving-object transport model (boats and zeppelins)
// ---------------------------------------------------------------------------------------------------------
// A transport path (TaxiPathNode rows of one PathID, NodeIndex order) is cut into LEGS. A new leg starts at
// a node whose ContinentID differs from the current leg's, or at the node right after one with the
// TELEPORT flag (Flags & 1). Within a leg:
//   * the node list is a uniform Catmull-Rom control polygon; the vessel travels the curve from the leg's
//     second node to its second-to-last node (first and last nodes only shape the end tangents) - except that
//     a leg ending in a TELEPORT node travels up to that node (its end tangent uses a repeated end point);
//   * arc length is measured per curve segment as the sum of STEPS_PER_SEGMENT chords, and inside a segment
//     the curve parameter advances linearly with distance;
//   * nodes with the STOP flag (Flags & 2) are pauses of Delay seconds; between pauses the vessel follows a
//     trapezoid speed profile (accelerate at `accelRate` to `moveSpeed`, cruise, brake) - or a triangle when
//     the stretch is too short to reach cruise speed;
//   * the vessel enters a leg at cruise speed (braking into the first pause) and leaves it at cruise speed
//     (accelerating out of the last pause); a leg without pauses is flown at constant cruise speed;
//   * leg changes (continent change, teleport, and the wrap from the last leg back to the first) are
//     instantaneous. Each movement stretch is quantised to whole milliseconds (server timeline).
// moveSpeed / accelRate are not part of the client DB2 (they live in the server's moving-object template);
// the classic-era defaults are 30 yd/s and 1 yd/s^2 and can be overridden per route in transport-ids.json.
//
// Phase origin: phase 0 is the arrival of the vessel at Dock 1 (transport-ids.json dock order).
// ---------------------------------------------------------------------------------------------------------

const fs = require('fs');
const path = require('path');
const { readTable } = require('./db2.js');
const { emit, luaString } = require('./lua-emit.js');

const FLAG_TELEPORT = 1;
const FLAG_STOP = 2;
const DEFAULT_MOVE_SPEED = 30; // yd/s
const DEFAULT_ACCEL_RATE = 1; // yd/s^2
const STEPS_PER_SEGMENT = 20;
const STEP = 1; // seconds per trajectory sample
const JUMP_YARDS = 5; // leg changes moving the vessel further than this are recorded as jumps
const BOUNDS_PAD = { boat: 60, zep: 60, tram: 30 };
const TRAM_BOUNDS_PAD_X = 120; // tram track x is approximate (see compileTram), keep the aboard box wide
const TRAM_STILL_YARDS = 0.05;
const TRAM_MIN_DWELL = 1; // seconds; shorter stationary runs are not docks
const KIND_GRAPH = { boat: 'boat', zep: 'zeppelin', tram: 'tram' };

const num = Number;
const r1 = v => Math.round(v * 10) / 10;
const r3 = v => Math.round(v * 1000) / 1000;
const mod = (a, p) => ((a % p) + p) % p;

// ------------------------------------------------------------------------------------------- spline ----

// Uniform Catmull-Rom on segment [p1, p2] with neighbours p0, p3, parameter u in [0, 1].
function catmullRom(p0, p1, p2, p3, u) {
  const u2 = u * u, u3 = u2 * u;
  const a = -0.5 * u3 + u2 - 0.5 * u;
  const b = 1.5 * u3 - 2.5 * u2 + 1;
  const c = -1.5 * u3 + 2 * u2 + 0.5 * u;
  const d = 0.5 * u3 - 0.5 * u2;
  return [
    a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0],
    a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1],
    a * p0[2] + b * p1[2] + c * p2[2] + d * p3[2],
  ];
}

// Spline over raw control points pts[0..n-1]; travelled from pts[1] to pts[n-2].
// lengths[i] (i = 1..n-2) = arc length from pts[1] to pts[i].
function makeSpline(pts) {
  const n = pts.length;
  const lo = 1, hi = n - 2;
  const lengths = new Array(n).fill(0);
  if (hi > lo) {
    for (let i = lo; i < hi; i++) {
      let len = 0, prev = pts[i];
      for (let s = 1; s <= STEPS_PER_SEGMENT; s++) {
        const q = catmullRom(pts[i - 1], pts[i], pts[i + 1], pts[i + 2], s / STEPS_PER_SEGMENT);
        len += Math.hypot(q[0] - prev[0], q[1] - prev[1], q[2] - prev[2]);
        prev = q;
      }
      lengths[i + 1] = lengths[i] + len;
    }
  }
  const total = hi > lo ? lengths[hi] : 0;
  // Arc length from the curve start to raw node index i (control-only end nodes clamp to the curve ends).
  function lengthTo(i) { return i <= lo ? 0 : i >= hi ? total : lengths[i]; }
  function at(dist) {
    if (hi <= lo) return pts[Math.min(lo, n - 1)];
    if (dist <= 0) return pts[lo];
    if (dist >= total) return pts[hi];
    let i = lo;
    while (i < hi - 1 && lengths[i + 1] <= dist) i++;
    const seg = lengths[i + 1] - lengths[i];
    const u = seg > 0 ? (dist - lengths[i]) / seg : 0;
    return catmullRom(pts[i - 1], pts[i], pts[i + 1], pts[i + 2], u);
  }
  return { total, lengthTo, at, start: hi <= lo ? pts[Math.min(lo, n - 1)] : pts[lo], end: hi <= lo ? pts[Math.min(lo, n - 1)] : pts[hi] };
}

// --------------------------------------------------------------------------------------- kinematics ----

// A movement stretch of length D: `startStopped` / `endStopped` say whether the vessel is at rest at each end
// (otherwise it is at cruise speed v). Returns { time (s, ms-quantised), distAt(t) }.
function makeStretch(D, startStopped, endStopped, v, a) {
  const ad = 0.5 * v * v / a; // distance needed to reach cruise speed from rest
  let raw, distAt;
  if (D <= 0) {
    raw = 0; distAt = () => 0;
  } else if (startStopped && endStopped) {
    if (2 * ad >= D) { // triangle: accelerate to the midpoint, brake
      const th = Math.sqrt(D / a);
      raw = 2 * th;
      distAt = t => t <= th ? 0.5 * a * t * t : D - 0.5 * a * (2 * th - t) * (2 * th - t);
    } else {
      const ta = v / a, tc = (D - 2 * ad) / v;
      raw = 2 * ta + tc;
      distAt = t => t <= ta ? 0.5 * a * t * t : t <= ta + tc ? ad + v * (t - ta) : D - 0.5 * a * (raw - t) * (raw - t);
    }
  } else if (startStopped || endStopped) {
    // One end at rest: accelerate (or brake) over min(D, ad), cruise the rest.
    let tAcc, vMax;
    if (ad >= D) { tAcc = Math.sqrt(2 * D / a); vMax = a * tAcc; } else { tAcc = v / a; vMax = v; }
    const dAcc = Math.min(D, ad), tc = (D - dAcc) / vMax;
    raw = tAcc + tc;
    const accelOut = t => t <= tAcc ? 0.5 * a * t * t : dAcc + vMax * (t - tAcc); // from rest
    distAt = startStopped ? accelOut : t => D - accelOut(raw - t);
  } else {
    raw = D / v; distAt = t => v * t;
  }
  const time = Math.floor(raw * 1000) / 1000;
  const scale = time > 0 ? raw / time : 1; // stretch the profile onto the quantised duration
  return { time, D, distAt: t => Math.max(0, Math.min(D, distAt(Math.min(raw, t * scale)))) };
}

// ----------------------------------------------------------------------------------------- boats -------

function pathNodes(pnRows, pathId) {
  const nodes = pnRows.filter(r => num(r.PathID) === pathId).map(r => ({
    idx: num(r.NodeIndex), map: num(r.ContinentID), flags: num(r.Flags), delay: num(r.Delay),
    p: [num(r.Loc_0), num(r.Loc_1), num(r.Loc_2)],
  })).sort((a, b) => a.idx - b.idx);
  if (nodes.length < 4) throw new Error(`TaxiPath ${pathId}: ${nodes.length} TaxiPathNode rows`);
  return nodes;
}

function splitLegs(nodes) {
  const legs = [];
  let cur = null, prevTeleport = false;
  for (const nd of nodes) {
    if (!cur || nd.map !== cur.map || prevTeleport) { cur = { map: nd.map, nodes: [] }; legs.push(cur); }
    cur.nodes.push(nd);
    prevTeleport = (nd.flags & FLAG_TELEPORT) !== 0;
  }
  return legs;
}

// Absolute (unshifted) timeline of one TaxiPath loop:
//   pieces: [{ t0, t1, map, leg, kind: 'move'|'stop', stretch?, d0, node? }]  contiguous over [0, period)
//   stops:  [{ idx, arrive, depart, map, p }]  (absolute seconds)
//   legStarts: [{ t, map }] times where a new leg begins (instantaneous jump)
function boatTimeline(nodes, v, a) {
  const legs = splitLegs(nodes);
  const pieces = [], stops = [], legStarts = [];
  let t = 0;
  for (let li = 0; li < legs.length; li++) {
    const leg = legs[li];
    const pts = leg.nodes.map(n => n.p);
    // A TELEPORT node is the last point the vessel actually reaches on its leg: it is travelled, with the end
    // tangent taken from a repeated end point. (A plain continent change leaves the leg's last node as a
    // control point only, like the first node of every leg.)
    if (leg.nodes[leg.nodes.length - 1].flags & FLAG_TELEPORT) pts.push(pts[pts.length - 1]);
    const spline = makeSpline(pts);
    leg.spline = spline;
    legStarts.push({ t, map: leg.map, leg: li });
    const pauses = [];
    leg.nodes.forEach((nd, j) => { if (nd.flags & FLAG_STOP) pauses.push({ j, nd, at: spline.lengthTo(j) }); });
    let dPrev = 0;
    const pushMove = (dEnd, startStopped, endStopped) => {
      const s = makeStretch(dEnd - dPrev, startStopped, endStopped, v, a);
      if (s.time > 0) pieces.push({ t0: t, t1: t + s.time, kind: 'move', leg: li, map: leg.map, stretch: s, d0: dPrev });
      t += s.time;
      dPrev = dEnd;
    };
    if (!pauses.length) {
      pushMove(spline.total, false, false);
    } else {
      pauses.forEach((ps, k) => {
        pushMove(ps.at, k > 0, true);
        const arrive = t;
        if (ps.nd.delay > 0) pieces.push({ t0: t, t1: t + ps.nd.delay, kind: 'stop', leg: li, map: leg.map, d0: ps.at, node: ps.nd.idx });
        t += ps.nd.delay;
        stops.push({ idx: ps.nd.idx, arrive, depart: t, map: leg.map, p: spline.at(ps.at), delay: ps.nd.delay });
      });
      pushMove(spline.total, true, false);
    }
  }
  const period = r3(t);
  function posAt(tt) { // absolute time in [0, period)
    tt = mod(tt, period);
    let lo = 0, hi = pieces.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (pieces[m].t0 <= tt) lo = m; else hi = m - 1; }
    const pc = pieces[lo];
    const leg = legs[pc.leg];
    const d = pc.kind === 'move' ? pc.d0 + pc.stretch.distAt(tt - pc.t0) : pc.d0;
    const q = leg.spline.at(d);
    return { map: leg.map, x: q[0], y: q[1], z: q[2], leg: pc.leg };
  }
  return { legs, pieces, stops, legStarts, period, posAt };
}

// Merge stop windows that touch in time at the same place (e.g. a pause on the last curve node followed,
// after the loop wrap, by a pause on the first curve node).
function mergeStops(stops, period) {
  const out = stops.map(s => ({ ...s, idxs: [s.idx] }));
  for (let changed = true; changed && out.length > 1;) {
    changed = false;
    for (let i = 0; i < out.length; i++) {
      const a = out[i], j = (i + 1) % out.length, b = out[j];
      if (i === j) break;
      const touch = Math.abs(mod(b.arrive - a.depart, period)) < 1e-6 || Math.abs(mod(b.arrive - a.depart, period) - period) < 1e-6;
      if (touch && a.map === b.map && Math.hypot(a.p[0] - b.p[0], a.p[1] - b.p[1]) < 1) {
        a.depart = b.depart; a.delay += b.delay; a.idxs = a.idxs.concat(b.idxs);
        out.splice(j, 1);
        changed = true;
        break;
      }
    }
  }
  return out;
}

function compileBoat(key, def, pnRows, opts) {
  const v = def.moveSpeed || opts.moveSpeed || DEFAULT_MOVE_SPEED;
  const a = def.accelRate || opts.accelRate || DEFAULT_ACCEL_RATE;
  const nodes = pathNodes(pnRows, def.pathId);
  const tl = boatTimeline(nodes, v, a);
  const period = tl.period;
  const merged = mergeStops(tl.stops, period);
  // Dock i <- the merged stop that contains transport-ids stopNodeIndex (number or list; first = arrival node).
  const docks = def.docks.map((dk, i) => {
    const want = [].concat(dk.stopNodeIndex);
    const st = merged.find(s => s.idxs.includes(want[0]));
    if (!st) throw new Error(`${key}: dock ${i + 1} stopNodeIndex ${want[0]} is not a stop node of TaxiPath ${def.pathId}`);
    for (const w of want) if (!st.idxs.includes(w)) throw new Error(`${key}: dock ${i + 1} stop nodes ${want} are not one dwell`);
    return { dk, st };
  });
  const unmapped = merged.filter(s => !docks.some(d => d.st === s));
  if (unmapped.length) throw new Error(`${key}: stop node(s) ${unmapped.map(s => s.idxs.join('+')).join(', ')} not mapped to a dock`);
  const t0 = docks[0].st.arrive;
  // Docks must be in loop order.
  const rel = docks.map(d => mod(d.st.arrive - t0, period));
  for (let i = 1; i < rel.length; i++) if (!(rel[i] > rel[i - 1])) throw new Error(`${key}: docks not in loop order`);
  const jumpsAbs = [];
  for (let i = 0; i < tl.legStarts.length; i++) {
    const ls = tl.legStarts[i];
    const prevLeg = tl.legs[(i - 1 + tl.legs.length) % tl.legs.length];
    const from = prevLeg.spline.end, to = tl.legs[i].spline.start;
    const mapChange = prevLeg.map !== tl.legs[i].map;
    const gap = Math.hypot(from[0] - to[0], from[1] - to[1]);
    if (mapChange || gap > JUMP_YARDS) jumpsAbs.push({ t: ls.t, mapChange, gap });
  }
  return {
    key, def, period, t0,
    posAtPhase: ph => tl.posAt(t0 + ph),
    jumpPhases: jumpsAbs.map(j => ({ ...j, phase: mod(j.t - t0, period) })),
    docks: docks.map(({ dk, st }) => ({
      dk, map: st.map, x: st.p[0], y: st.p[1], z: st.p[2],
      arrive: mod(st.arrive - t0, period), depart: mod(st.depart - t0, period), dwell: st.delay, nodes: st.idxs,
    })),
    info: { moveSpeed: v, accelRate: a, legs: tl.legs.length, nodes: nodes.length, stops: tl.stops.length },
  };
}

// ----------------------------------------------------------------------------------------- tram --------

// Deeprun Tram: TransportAnimation keyframes are offsets (yards) from the car's spawn point, linear between
// keyframes, period = last TimeIndex. The spawn point is server data, not DB2: the track ends are placed with
// AreaTrigger rows of map 369 (def.origin.areaTriggerId, or explicit def.origin.x/y), facing 0 (local axes =
// world axes). The x of a track is therefore approximate; y (along the track) is what the clock fits on.
function compileTram(key, def, animRows, triggers) {
  const frames = animRows.filter(r => num(r.TransportID) === def.transportId)
    .map(r => ({ t: num(r.TimeIndex) / 1000, p: [num(r.Pos_0), num(r.Pos_1), num(r.Pos_2)] }))
    .sort((a, b) => a.t - b.t);
  if (frames.length < 4) throw new Error(`${key}: TransportAnimation ${def.transportId} has ${frames.length} rows`);
  const period = frames[frames.length - 1].t;
  if (frames[0].t !== 0) frames.unshift({ t: 0, p: frames[frames.length - 1].p });
  const o = def.origin || {};
  let ox = o.x, oy = o.y, oz = o.z || 0;
  if (o.areaTriggerId != null && (ox == null || oy == null)) {
    const tr = triggers.find(r => num(r.ID) === o.areaTriggerId);
    if (!tr) throw new Error(`${key}: AreaTrigger ${o.areaTriggerId} not found`);
    if (num(tr.ContinentID) !== def.map) throw new Error(`${key}: AreaTrigger ${o.areaTriggerId} is not on map ${def.map}`);
    if (ox == null) ox = num(tr.Pos_0);
    if (oy == null) oy = num(tr.Pos_1);
  }
  if (ox == null || oy == null) throw new Error(`${key}: tram origin unknown`);
  const facing = o.facing || 0, cf = Math.cos(facing), sf = Math.sin(facing);
  const world = p => [ox + p[0] * cf - p[1] * sf, oy + p[0] * sf + p[1] * cf, oz + p[2]];
  function localAt(t) {
    t = mod(t, period);
    let i = 0;
    while (i < frames.length - 2 && frames[i + 1].t <= t) i++;
    const A = frames[i], B = frames[i + 1];
    const u = B.t > A.t ? (t - A.t) / (B.t - A.t) : 0;
    return [A.p[0] + (B.p[0] - A.p[0]) * u, A.p[1] + (B.p[1] - A.p[1]) * u, A.p[2] + (B.p[2] - A.p[2]) * u];
  }
  // Stationary runs: consecutive keyframes at the same offset, merged over the wrap (t = period == t = 0).
  const still = [];
  for (let i = 0; i + 1 < frames.length; i++) {
    const A = frames[i], B = frames[i + 1];
    if (B.t > A.t && Math.hypot(B.p[0] - A.p[0], B.p[1] - A.p[1], B.p[2] - A.p[2]) < TRAM_STILL_YARDS) {
      const last = still[still.length - 1];
      if (last && Math.abs(last.t1 - A.t) < 1e-9) last.t1 = B.t; else still.push({ t0: A.t, t1: B.t, p: A.p });
    }
  }
  if (still.length > 1 && still[0].t0 === 0 && Math.abs(still[still.length - 1].t1 - period) < 1e-9) {
    const tail = still.pop();
    still[0] = { t0: tail.t0, t1: period + still[0].t1, p: tail.p };
  }
  const dwells = still.filter(s => s.t1 - s.t0 >= TRAM_MIN_DWELL);
  const docks0 = def.docks.map((dk, i) => {
    const want = dk.timeIndex / 1000;
    const dw = dwells.find(s => Math.abs(s.t0 - want) < 1e-6);
    if (!dw) throw new Error(`${key}: dock ${i + 1} timeIndex ${dk.timeIndex} does not start a dwell`);
    return { dk, dw };
  });
  if (dwells.length !== docks0.length) throw new Error(`${key}: ${dwells.length} dwells, ${docks0.length} docks`);
  const t0 = docks0[0].dw.t0;
  return {
    key, def, period, t0,
    posAtPhase: ph => { const q = world(localAt(t0 + ph)); return { map: def.map, x: q[0], y: q[1], z: q[2], leg: 0 }; },
    jumpPhases: [],
    docks: docks0.map(({ dk, dw }) => {
      const q = world(dw.p);
      return { dk, map: def.map, x: q[0], y: q[1], z: q[2], arrive: mod(dw.t0 - t0, period), depart: mod(dw.t1 - t0, period), dwell: dw.t1 - dw.t0 };
    }),
    info: { frames: frames.length, origin: [ox, oy], facing, approxX: o.x == null },
  };
}

// --------------------------------------------------------------------------------------- sampling ------

function sampleRoute(c, step) {
  const period = c.period;
  const count = Math.ceil(period / step - 1e-9);
  const xs = [], ys = [], maps = [];
  for (let k = 0; k < count; k++) {
    const p = c.posAtPhase(k * step);
    xs.push(Math.round(p.x * 10)); ys.push(Math.round(p.y * 10)); maps.push(p.map);
  }
  const dx = [], dy = [];
  for (let k = 0; k < count; k++) { dx.push(k ? xs[k] - xs[k - 1] : xs[k]); dy.push(k ? ys[k] - ys[k - 1] : ys[k]); }
  const mapRuns = [];
  for (let k = 0; k < count; k++) if (!k || maps[k] !== maps[k - 1]) mapRuns.push(k, maps[k]);
  // A jump at phase j lies between samples floor-ish: first sample at/after j is post-jump.
  const jumps = [...new Set(c.jumpPhases.map(j => {
    let post = Math.ceil(j.phase / step - 1e-9);
    if (post >= count) post = 0;
    return mod(post - 1, count);
  }))].sort((a, b) => a - b);
  const pad = BOUNDS_PAD[c.def.kind] || 60;
  const padX = c.def.kind === 'tram' && c.info.approxX ? TRAM_BOUNDS_PAD_X : pad;
  const bb = {};
  for (let k = 0; k < count; k++) {
    const m = maps[k], x = xs[k] / 10, y = ys[k] / 10;
    const b = bb[m] || (bb[m] = [x, x, y, y]);
    if (x < b[0]) b[0] = x; if (x > b[1]) b[1] = x; if (y < b[2]) b[2] = y; if (y > b[3]) b[3] = y;
  }
  const bounds = {};
  for (const m of Object.keys(bb).map(Number).sort((a, b) => a - b)) {
    const b = bb[m];
    bounds[m] = [Math.floor(b[0] - padX), Math.ceil(b[1] + padX), Math.floor(b[2] - pad), Math.ceil(b[3] + pad)];
  }
  return { count, xs, ys, maps, dx, dy, mapRuns, jumps, bounds };
}

// ------------------------------------------------------------------------------------------ public -----

function compileTransports(opts) {
  opts = opts || {};
  const root = path.join(__dirname, '..');
  const db2Dir = opts.db2Dir || path.join(root, 'data', 'db2');
  const idsPath = opts.transportIdsPath || path.join(root, 'data', 'transport-ids.json');
  const ids = JSON.parse(fs.readFileSync(idsPath, 'utf8'));
  const db2Build = opts.db2Build || ids.db2Build;
  if (ids.db2Build && db2Build !== ids.db2Build) throw new Error(`db2Build ${db2Build} != transport-ids.json ${ids.db2Build}`);
  const step = opts.step || STEP;
  const keys = Object.keys(ids.routes);
  const needBoat = keys.some(k => ids.routes[k].pathId != null);
  const needTram = keys.some(k => ids.routes[k].transportId != null);
  const pnRows = needBoat ? readTable(db2Dir, 'TaxiPathNode') : [];
  const animRows = needTram ? readTable(db2Dir, 'TransportAnimation') : [];
  const triggers = needTram ? readTable(db2Dir, 'AreaTrigger') : [];

  const routes = {}, transports = [], hubs = [], report = [];
  for (const key of keys) {
    const def = ids.routes[key];
    const c = def.kind === 'tram' ? compileTram(key, def, animRows, triggers) : compileBoat(key, def, pnRows, opts);
    const s = sampleRoute(c, step);
    const route = {
      step, period: r3(c.period), count: s.count,
      dx: s.dx.join(','), dy: s.dy.join(','),
      mapRuns: s.mapRuns,
    };
    if (s.jumps.length) route.jumps = s.jumps;
    route.bounds = s.bounds;
    route.docks = c.docks.map(d => ({ place: d.dk.place, map: d.map, x: r1(d.x), y: r1(d.y), arrive: r3(d.arrive), depart: r3(d.depart) }));
    routes[key] = route;

    const tr = {
      key, kind: KIND_GRAPH[def.kind] || def.kind, faction: def.faction, vessel: def.vessel, period: r3(c.period),
      docks: route.docks.map((d, i) => ({ hub: c.docks[i].dk.hub, arrive: d.arrive, depart: d.depart })),
    };
    if (def.twin) tr.twin = def.twin;
    transports.push(tr);

    c.docks.forEach((d, i) => {
      const pier = d.dk.pier || {};
      const hub = {
        id: d.dk.hub, kind: 'dock', name: d.dk.place, map: pier.map != null ? pier.map : d.map,
        x: r1(pier.x != null ? pier.x : d.x), y: r1(pier.y != null ? pier.y : d.y),
        faction: def.faction, route: key, dock: i + 1,
      };
      if (def.kind === 'tram' && c.info.approxX && pier.x == null) hub.approx = true;
      hubs.push(hub);
    });

    report.push({
      key, kind: def.kind, period: r3(c.period), count: s.count, maps: [...new Set(s.maps)],
      jumps: s.jumps.length,
      docks: c.docks.map(d => ({ place: d.dk.place, arrive: r3(d.arrive), depart: r3(d.depart), dwell: r3(d.dwell) })),
      legs: c.docks.map((d, i) => {
        const nx = c.docks[(i + 1) % c.docks.length];
        return r3(mod(nx.arrive - d.depart, c.period));
      }),
      info: c.info,
    });
  }
  return { routes: { schema: 2, db2Build, routes }, transports, hubs, report };
}

// Data/Routes.lua source. One route per line keeps diffs readable.
function formatRoutesLua(routesObj) {
  const r = routesObj.routes;
  const lines = Object.keys(r).sort().map(k => '  ' + k + '=' + emit(r[k], 'routes.' + k));
  return [
    '-- iZeroth: Transit vessel trajectories for Core/Clock.lua. GENERATED by tools/lib/transports.js - do not edit by hand.',
    '-- Source: Blizzard DB2 ' + routesObj.db2Build + ' (TaxiPathNode, TransportAnimation, AreaTrigger) + tools/data/transport-ids.json.',
    '-- Frame: UnitPosition (x north, y west). dx/dy: tenths of a yard, first value absolute, then deltas; one sample',
    '-- per `step` seconds from phase 0 = arrival at docks[1]. mapRuns: {firstSample0, map, ...}. jumps: 0-based samples',
    '-- followed by a teleport / continent change. bounds[map] = {minX, maxX, minY, maxY}.',
    'TransitRoutes = {',
    'schema=' + routesObj.schema + ',',
    'db2Build=' + luaString(routesObj.db2Build) + ',',
    'routes={',
    lines.join(',\n'),
    '}',
    '}',
    '',
  ].join('\n');
}

// Decode helper (tests / tooling): route -> [{ map, x, y }] per sample.
function decodeRoute(route) {
  const dx = route.dx.split(',').map(Number), dy = route.dy.split(',').map(Number);
  const out = [];
  let x = 0, y = 0, run = 0;
  for (let k = 0; k < route.count; k++) {
    x += dx[k]; y += dy[k];
    while (run + 2 < route.mapRuns.length && route.mapRuns[run + 2] <= k) run += 2;
    out.push({ map: route.mapRuns[run + 1], x: x / 10, y: y / 10 });
  }
  return out;
}

module.exports = {
  compileTransports, formatRoutesLua, decodeRoute,
  // internals, exported for tests
  makeSpline, makeStretch, splitLegs, boatTimeline, pathNodes,
  DEFAULT_MOVE_SPEED, DEFAULT_ACCEL_RATE,
};
