'use strict';
// walknet.js - the ForeverDungeonJournal walking net: reader and router.
//
// parseWalknetLua(text)  ForeverDungeonJournal/Data/WalkNet.lua -> { net: {cont: {nodes, edges, meshFrom?, avoid}}, stats }
// createWalkNet(cont, opts) router over one continent; .route(side, px, py, tx, ty) -> { yards, useNet, reason, ... }
//
// Both are copied from Reroute/tools/lib/travel-data.js (buildWalknet, Heap, createWalkNet; the project
// owner's own port of ForeverDungeonJournal Systems/WalkNet.lua). Changes here: the Lua text is passed in
// (no fixed path), field() results are memoised in a small LRU and route() results in a Map, and joinDist()
// is exported. The routing rules themselves are unchanged.
//
// Edge format of the source: "a b yards cost flags"; flags 1 Alliance, 2 Horde, 4 a->b walkable,
// 8 b->a walkable, 16 corridor (keep to it). side: 1 Alliance, 2 Horde, 3 either.

const luasv = require('./luasv');

function tableAfter(text, marker) {
  const i = text.indexOf(marker);
  if (i < 0) throw new Error(`marker '${marker}' not found`);
  return luasv.parseLuaValue(text.slice(i + marker.length));
}

function parseWalknetLua(text) {
  const wn = tableAfter(text, 'FDJ.WALKNET = ');
  const avoid = tableAfter(text, 'FDJ.WALKNET_AVOID = ');
  const out = {}, stats = {};
  for (const c of Object.keys(wn).sort((a, b) => a - b)) {
    const data = wn[c];
    const nodes = [];
    for (const chunk of data.nodes) {
      const re = /(-?\d+) (-?\d+) /g; let m;
      while ((m = re.exec(chunk))) nodes.push([Number(m[1]), Number(m[2])]);
    }
    const edges = [];
    let dropped = 0;
    for (const chunk of data.edges) {
      const re = /(\d+) (\d+) (\d+) (\d+) (\d+) /g; let m;
      while ((m = re.exec(chunk))) {
        const a = Number(m[1]) - 1, b = Number(m[2]) - 1; // 1-based in the Lua, 0-based here
        if (a < 0 || b < 0 || a >= nodes.length || b >= nodes.length) { dropped++; continue; }
        edges.push([a, b, Number(m[3]), Number(m[4]), Number(m[5])]);
      }
    }
    const cont = { nodes, edges };
    if (data.mesh !== undefined) cont.meshFrom = Number(data.mesh) - 1;
    cont.avoid = (avoid[c] || []).map(a => {
      const pts = [];
      const re = /(-?\d+) (-?\d+) /g; let m;
      while ((m = re.exec(a.points || ''))) pts.push([Number(m[1]), Number(m[2])]);
      return { side: a.side, r: a.r, points: pts };
    });
    out[c] = cont;
    let a1 = 0, h2 = 0, oneWay = 0;
    for (const e of edges) { if ((e[4] & 3) === 1) a1++; else if ((e[4] & 3) === 2) h2++; if (((e[4] >> 2) & 3) !== 3) oneWay++; }
    stats[c] = { nodes: nodes.length, edges: edges.length, droppedEdges: dropped, allianceOnlyEdges: a1, hordeOnlyEdges: h2, oneWayEdges: oneWay, avoidCamps: cont.avoid.length };
  }
  return { net: out, stats };
}

class Heap {
  constructor() { this.c = []; this.n = []; }
  get size() { return this.c.length; }
  push(cost, node) {
    const c = this.c, n = this.n;
    let i = c.length; c.push(cost); n.push(node);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (c[p] <= cost) break;
      c[i] = c[p]; n[i] = n[p]; i = p;
    }
    c[i] = cost; n[i] = node;
  }
  pop() {
    const c = this.c, n = this.n;
    const rc = c[0], rn = n[0];
    const lc = c.pop(), ln = n.pop();
    const size = c.length;
    if (size > 0) {
      let i = 0;
      for (;;) {
        let ch = 2 * i + 1;
        if (ch >= size) break;
        if (ch + 1 < size && c[ch + 1] < c[ch]) ch++;
        if (c[ch] >= lc) break;
        c[i] = c[ch]; n[i] = n[ch]; i = ch;
      }
      c[i] = lc; n[i] = ln;
    }
    return [rc, rn];
  }
}

function createWalkNet(cont, opts) {
  opts = opts || {};
  const zoneAt = opts.zoneAt || null;
  const OFF = 1.5, NEAR = 300, FAR = 900, BUCKET = 250, ONROAD = 12, LONGER = 1.35, CORRIDOR = 30;
  const nodes = cont.nodes, edges = cont.edges;
  const nN = nodes.length, nE = edges.length;
  const X = new Float64Array(nN), Y = new Float64Array(nN);
  for (let i = 0; i < nN; i++) { X[i] = nodes[i][0]; Y[i] = nodes[i][1]; }
  const A = new Int32Array(nE), B = new Int32Array(nE), L = new Float64Array(nE), C = new Float64Array(nE), F = new Int32Array(nE);
  const at = Array.from({ length: nN }, () => []);
  const buckets = new Map();
  const bk = (bx, by) => (bx + 1024) * 4096 + (by + 1024);
  for (let e = 0; e < nE; e++) {
    const r = edges[e];
    A[e] = r[0]; B[e] = r[1]; L[e] = r[2]; C[e] = r[3]; F[e] = r[4];
    at[A[e]].push(e); at[B[e]].push(e);
    const x0 = Math.floor(Math.min(X[A[e]], X[B[e]]) / BUCKET), x1 = Math.floor(Math.max(X[A[e]], X[B[e]]) / BUCKET);
    const y0 = Math.floor(Math.min(Y[A[e]], Y[B[e]]) / BUCKET), y1 = Math.floor(Math.max(Y[A[e]], Y[B[e]]) / BUCKET);
    for (let bx = x0; bx <= x1; bx++) for (let by = y0; by <= y1; by++) {
      const k = bk(bx, by);
      let l = buckets.get(k);
      if (!l) { l = []; buckets.set(k, l); }
      l.push(e);
    }
  }
  const bit = (f, b) => (f & b) !== 0;
  const camps = (cont.avoid || []).map(a => ({ side: a.side, r: a.r || 90, list: a.points }));
  const dist2 = (ax, ay, bx, by) => Math.hypot(ax - bx, ay - by);

  function project(e, x, y) {
    const ax = X[A[e]], ay = Y[A[e]], dx = X[B[e]] - ax, dy = Y[B[e]] - ay, len2 = dx * dx + dy * dy;
    let t = 0;
    if (len2 > 0) t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2));
    return { t, x: ax + t * dx, y: ay + t * dy };
  }

  function joins(side, x, y, reach, zone, wide) {
    const found = [], seen = new Set();
    const bx0 = Math.floor((x - reach) / BUCKET), bx1 = Math.floor((x + reach) / BUCKET);
    const by0 = Math.floor((y - reach) / BUCKET), by1 = Math.floor((y + reach) / BUCKET);
    for (let bx = bx0; bx <= bx1; bx++) for (let by = by0; by <= by1; by++) {
      const l = buckets.get(bk(bx, by));
      if (!l) continue;
      for (const e of l) {
        if (seen.has(e)) continue;
        seen.add(e);
        if (side === 3 || bit(F[e], side)) {
          const p = project(e, x, y), d = dist2(x, y, p.x, p.y);
          if (d <= reach) found.push({ d, e, t: p.t, x: p.x, y: p.y });
        }
      }
    }
    found.sort((p, q) => p.d - q.d || p.e - q.e);
    const out = [];
    let limit = null;
    for (const j of found) {
      if (limit !== null && j.d > limit) break;
      if (zone == null || !zoneAt || zoneAt(j.x, j.y) === zone) {
        if (limit === null && !wide) limit = j.d * 1.3 + 40;
        out.push(j);
        if (out.length >= (wide ? 40 : 12)) break;
      }
    }
    return out;
  }
  function joinsFor(side, x, y, zone, wide) {
    if (wide) return joins(side, x, y, FAR, zone, true);
    let j = joins(side, x, y, NEAR, zone);
    if (!j.length) j = joins(side, x, y, FAR, zone);
    return j;
  }
  // Distance from (x, y) to the nearest stretch of the net the side may walk (Infinity: none within FAR).
  function joinDist(side, x, y) {
    const j = joins(side, x, y, FAR, null, true);
    return j.length ? j[0].d : Infinity;
  }

  const fieldCache = new Map(); // LRU of recent fields (each is a full Dijkstra over the continent)
  const FIELD_CACHE = 12;
  function field(side, tx, ty, plain, zone, wide) {
    const key = side + '|' + tx + '|' + ty + '|' + (plain ? 1 : 0) + '|' + zone + '|' + (wide ? 1 : 0);
    const hit = fieldCache.get(key);
    if (hit) { fieldCache.delete(key); fieldCache.set(key, hit); return hit; }
    const f = fieldRaw(side, tx, ty, plain, zone, wide);
    fieldCache.set(key, f);
    if (fieldCache.size > FIELD_CACHE) fieldCache.delete(fieldCache.keys().next().value);
    return f;
  }
  function fieldRaw(side, tx, ty, plain, zone, wide) {
    const j = joinsFor(side, tx, ty, zone, wide);
    const f = { dist: new Map(), walk: new Map(), none: !j.length };
    if (f.none) return f;
    const Cc = plain ? L : C, off = plain ? 1 : OFF;
    const heap = new Heap();
    for (const q of j) {
      const e = q.e;
      if (bit(F[e], 4)) { const cost = off * q.d + q.t * Cc[e]; const a = A[e]; if (!f.dist.has(a) || cost < f.dist.get(a)) { f.dist.set(a, cost); f.walk.set(a, q.d + q.t * L[e]); heap.push(cost, a); } }
      if (bit(F[e], 8)) { const cost = off * q.d + (1 - q.t) * Cc[e]; const b = B[e]; if (!f.dist.has(b) || cost < f.dist.get(b)) { f.dist.set(b, cost); f.walk.set(b, q.d + (1 - q.t) * L[e]); heap.push(cost, b); } }
    }
    while (heap.size) {
      const [cost, u] = heap.pop();
      if (cost > f.dist.get(u)) continue;
      for (const e of at[u]) {
        const fl = F[e];
        if (!(side === 3 || bit(fl, side))) continue;
        let v, open;
        if (B[e] === u) { v = A[e]; open = bit(fl, 4); } else { v = B[e]; open = bit(fl, 8); }
        if (!open) continue;
        const to = cost + Cc[e];
        if (!f.dist.has(v) || to < f.dist.get(v)) { f.dist.set(v, to); f.walk.set(v, f.walk.get(u) + L[e]); heap.push(to, v); }
      }
    }
    return f;
  }

  function crosses(side, px, py, tx, ty) {
    if (side !== 1 && side !== 2) return false;
    const dx = tx - px, dy = ty - py, len2 = dx * dx + dy * dy;
    for (const c of camps) {
      if (c.side !== side && c.side !== 3) continue;
      for (const q of c.list) {
        let t = 0;
        if (len2 > 0) t = Math.max(0, Math.min(1, ((q[0] - px) * dx + (q[1] - py) * dy) / len2));
        if (dist2(q[0], q[1], px + t * dx, py + t * dy) <= c.r) return true;
      }
    }
    return false;
  }
  function inCorridor(side, x, y) {
    const bx0 = Math.floor((x - CORRIDOR) / BUCKET), bx1 = Math.floor((x + CORRIDOR) / BUCKET);
    const by0 = Math.floor((y - CORRIDOR) / BUCKET), by1 = Math.floor((y + CORRIDOR) / BUCKET);
    for (let bx = bx0; bx <= bx1; bx++) for (let by = by0; by <= by1; by++) {
      const l = buckets.get(bk(bx, by));
      for (const e of l || []) {
        if (bit(F[e], 16) && (side === 3 || bit(F[e], side))) { const p = project(e, x, y); if (dist2(x, y, p.x, p.y) <= CORRIDOR) return true; }
      }
    }
    return false;
  }

  function netWay(side, px, py, tx, ty, wide) {
    const zT = zoneAt ? zoneAt(tx, ty) : null, zP = zoneAt ? zoneAt(px, py) : null;
    const fld = field(side, tx, ty, false, zT, wide);
    if (fld.none) return null;
    const j = joinsFor(side, px, py, zP, wide);
    let best = null, way = null, pick = null;
    for (const q of j) {
      const e = q.e;
      if (bit(F[e], 8) && fld.dist.has(A[e])) { const cost = OFF * q.d + q.t * C[e] + fld.dist.get(A[e]); if (best === null || cost < best) { best = cost; way = q.d + q.t * L[e] + fld.walk.get(A[e]); pick = q; } }
      if (bit(F[e], 4) && fld.dist.has(B[e])) { const cost = OFF * q.d + (1 - q.t) * C[e] + fld.dist.get(B[e]); if (best === null || cost < best) { best = cost; way = q.d + (1 - q.t) * L[e] + fld.walk.get(B[e]); pick = q; } }
    }
    if (best === null) return null;
    return { yards: way, cost: best, pick, zoneFrom: zP, zoneTo: zT, joinDistFrom: pick.d };
  }

  function routeRaw(side, px, py, tx, ty) {
    const straight = dist2(px, py, tx, ty);
    const res = { straight, yards: straight, cost: straight, useNet: false, reason: 'straight' };
    if (straight < 40) { res.reason = 'near'; return res; }
    let nw = netWay(side, px, py, tx, ty), wide = false;
    if (!nw && opts.wideRetry !== false) { nw = netWay(side, px, py, tx, ty, true); wide = true; }
    if (!nw) { res.reason = 'no-net-way'; return res; }
    res.wideAttach = wide;
    res.netYards = nw.yards; res.netCost = nw.cost;
    const sameZone = nw.zoneFrom != null && nw.zoneFrom === nw.zoneTo;
    const cross = crosses(side, px, py, tx, ty) || inCorridor(side, px, py);
    if (sameZone && !cross) {
      const plain = field(side, tx, ty, true, nw.zoneTo);
      if (!plain.none) {
        let short = null;
        for (const q of joinsFor(side, px, py, nw.zoneFrom)) {
          const e = q.e;
          if (bit(F[e], 8) && plain.walk.has(A[e])) { const w = q.d + q.t * L[e] + plain.walk.get(A[e]); if (short === null || w < short) short = w; }
          if (bit(F[e], 4) && plain.walk.has(B[e])) { const w = q.d + (1 - q.t) * L[e] + plain.walk.get(B[e]); if (short === null || w < short) short = w; }
        }
        if (short !== null && short < straight * 1.2 + 60) { res.reason = 'openahead'; return res; }
      }
    }
    if (nw.yards > straight * 6 + 600) { res.reason = 'netsane'; return res; }
    const onRoad = nw.pick && nw.pick.d <= ONROAD && L[nw.pick.e] > 0 && C[nw.pick.e] / L[nw.pick.e] <= 0.9;
    if (sameZone && !onRoad && !cross && nw.yards < straight * LONGER + 60) { res.reason = 'samezone'; return res; }
    res.yards = nw.yards; res.cost = nw.cost; res.useNet = true; res.reason = 'net';
    return res;
  }
  const routeMemo = new Map();
  function route(side, px, py, tx, ty) {
    const key = side + '|' + px + '|' + py + '|' + tx + '|' + ty;
    let r = routeMemo.get(key);
    if (!r) { r = routeRaw(side, px, py, tx, ty); routeMemo.set(key, r); }
    return r;
  }

  return { nodeCount: nN, edgeCount: nE, joins: joinsFor, joinDist, netWay, route, field };
}

module.exports = { parseWalknetLua, createWalkNet, Heap };
