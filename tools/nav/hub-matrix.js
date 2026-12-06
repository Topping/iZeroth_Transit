'use strict';
// hub-matrix.js - WP-3E: terrain-true hub-to-hub walking yards from our clean-room nav packs.
//   node tools/nav/hub-matrix.js [--graph tools/out/graph.json] [--out tools/out/hub-walk.json] [--spot 5] [--report file]
// Native Node port of Core/NavEngine.lua's FindMany (HPA*): reads the packs' Map<id>.lua / Regions_*.lua
// text directly, zlib-inflates the coarse portal/edge graph and fine regions, then for every hub runs
//   fine Dijkstra in its cluster -> coarse portal Dijkstra -> fine Dijkstra in each target cluster.
// Output (Contract 4D): walk[map] = [[from, to, yardsAlliance, yardsHorde]]; -1 = no way / > walkMaxYards /
// different region bucket for that faction. Yards are walked yards (job.yards of NavEngine.FindMany).
// --spot N re-runs N pairs through Core/NavEngine.lua in fengari and fails on any mismatch.
// Needs tools/out/graph.json from a prior `node tools/build-data.js` (hubs + regions).

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { makeGround } = require('../lib/ground');

const ROOT = path.join(__dirname, '..', '..');
const PACKS = { 0: 'iZeroth_Transit_Nav_EK', 1: 'iZeroth_Transit_Nav_Kalimdor', 2991: 'iZeroth_Transit_Nav_Zephras' };
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const GRAPH = path.resolve(ROOT, arg('--graph', 'tools/out/graph.json'));
const OUT = path.resolve(ROOT, arg('--out', 'tools/out/hub-walk.json'));
const SPOT = Number(arg('--spot', 5));
const REPORT = arg('--report', null);

const SQRT2 = Math.SQRT2, DIAG = SQRT2 - 1;
const DX = [1, 1, 0, -1, -1, -1, 0, 1], DY = [0, 1, 1, 1, 0, -1, -1, -1];

// ------------------------------------------------------------------ heap
class Heap {
  constructor() { this.k = []; this.v = []; }
  get size() { return this.k.length; }
  push(key, val) {
    const K = this.k, V = this.v; let i = K.length; K.push(key); V.push(val);
    while (i > 0) { const p = (i - 1) >> 1; if (K[p] <= key) break; K[i] = K[p]; V[i] = V[p]; i = p; }
    K[i] = key; V[i] = val;
  }
  pop() {
    const K = this.k, V = this.v, rk = K[0], rv = V[0], lk = K.pop(), lv = V.pop(), n = K.length;
    if (n) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1; if (c >= n) break;
        if (c + 1 < n && K[c + 1] < K[c]) c++;
        if (K[c] >= lk) break;
        K[i] = K[c]; V[i] = V[c]; i = c;
      }
      K[i] = lk; V[i] = lv;
    }
    return [rk, rv];
  }
}

// ------------------------------------------------------------------ pack loading (schema 1 and 2)
const num = (txt, name) => { const m = new RegExp('(?:^|[\\s,{])' + name + '\\s*=\\s*(-?[0-9.eE+-]+)').exec(txt); return m ? Number(m[1]) : undefined; };
const inflate = (s) => zlib.inflateSync(Buffer.from(s, 'base64'));
const F_ROAD = 1, F_INDOORS = 2, F_HOSTILE_A = 4, F_HOSTILE_H = 8;
const EF_HOSTILE_A = 2, EF_HOSTILE_H = 4;
const HOSTILE_PENALTY = 6, SWIM_SPEED = 0.67;

function crossAxis(c, n, nb) {
  if (c < 0) return nb - 1;
  if (c >= n) return 0;
  if (n === nb) return c;
  const v = Math.floor((c + 0.5) * nb / n);
  return v < 0 ? 0 : v > nb - 1 ? nb - 1 : v;
}

function loadPack(addon, mapId) {
  const dir = path.join(ROOT, addon);
  const head = fs.readFileSync(path.join(dir, `Map${mapId}.lua`), 'latin1');
  if (!/encoding\s*=\s*"b64zlib"/.test(head)) throw new Error(addon + ': only b64zlib packs are supported');
  const schema = num(head, 'schema');
  if (schema !== 2) throw new Error(addon + ': hub-matrix needs a schema 2 pack (got ' + schema + ')');
  const portals = /portals\s*=\s*"([^"]+)"/.exec(head)[1], edges = /edges\s*=\s*"([^"]+)"/.exec(head)[1];
  const size = num(head, 'clusterSize'), want = num(head, 'cellSize');
  const n = Math.max(1, Math.round(size / want));
  const P = {
    map: mapId, n, size, ox: num(head, 'originX') ?? -32 * 533.33333, oy: num(head, 'originY') ?? -32 * 533.33333,
    waterCost: num(head, 'waterCost') ?? 1, climb: num(head, 'climbCost') ?? 1,
    maxDown: num(head, 'maxStepDown') ?? 6, roadDiscount: num(head, 'roadDiscount') ?? 0.9,
    raw: new Map(), live: new Map(), cN: new Map(), prof: {},
  };
  const cn = /clusterN\s*=\s*\{([^}]*)\}/.exec(head);
  if (cn) { const re = /\["(-?\d+:-?\d+)"\]\s*=\s*(\d+)/g; let m; while ((m = re.exec(cn[1]))) P.cN.set(m[1], +m[2]); }
  for (const f of fs.readdirSync(dir)) {
    if (!/^Regions_\d+\.lua$/.test(f)) continue;
    const re = /R\["(-?\d+):(-?\d+)"\]\s*=\s*"([^"]*)"/g; const txt = fs.readFileSync(path.join(dir, f), 'latin1'); let m;
    while ((m = re.exec(txt))) P.raw.set(+m[1] + ':' + +m[2], m[3]);
  }
  const ps = inflate(portals), es = inflate(edges);
  if (ps[0] !== 1 || es[0] !== 2) throw new Error(addon + ': coarse layer version (need portals v1, edges v2)');
  const np0 = ps.readUIntLE(1, 3), ne0 = es.readUIntLE(1, 3);
  P.pCx = []; P.pCy = []; P.pI = []; P.pJ = []; P.pL = []; P.pKey = []; P.pLid = []; P.cports = new Map(); P.cpos = new Map();
  const addPortal = (cx, cy, i, j, l) => {
    const k = P.pCx.length, key = cx + ':' + cy;
    P.pCx.push(cx); P.pCy.push(cy); P.pI.push(i); P.pJ.push(j); P.pL.push(l); P.pKey.push(key); P.pLid.push(-1);
    let list = P.cports.get(key); if (!list) { P.cports.set(key, list = []); P.cpos.set(key, new Map()); }
    list.push(k); P.cpos.get(key).set((j * 65536 + i) * 16 + l, k);
    return k;
  };
  for (let k = 0; k < np0; k++) {
    const o = 4 + k * 9;
    addPortal(ps.readInt16LE(o), ps.readInt16LE(o + 2), ps.readUInt16LE(o + 4), ps.readUInt16LE(o + 6), ps[o + 8]);
  }
  const eF = [], eT = [], eC = [], eY = [], eH = [], eFl = [], eArc = [];
  for (let e = 0; e < ne0; e++) {
    const o = 4 + e * 28;
    eF.push(es.readUIntLE(o, 3)); eT.push(es.readUIntLE(o + 3, 3));
    eC.push(es.readUIntLE(o + 6, 3) / 4); eY.push(es.readUIntLE(o + 15, 3) / 4);
    eH.push(es.readUIntLE(o + 24, 3) / 4); eFl.push(es[o + 27]); eArc.push(-1);
  }
  // off-mesh links: each direction is an arc + a coarse edge (NavEngine.buildPack)
  P.aCost = []; P.aYd = []; P.aKind = []; P.aFrom = []; P.aTo = []; P.omOut = new Map(); P.omRatio = Infinity;
  const ob = /offmesh\s*=\s*\{([\s\S]*?)\n  \},/.exec(head);
  if (ob) {
    const lre = /\{([^{}]+)\}/g; let lm;
    while ((lm = lre.exec(ob[1]))) {
      const f = lm[1].split(',').map(s => s.trim());
      const v = f.slice(0, 18).map(Number);
      if (v.length < 18 || v.some(Number.isNaN)) continue;
      const bidir = f[18] === 'true', kind = Number(f[19]) || 1;
      const ends = [0, 1].map(side => {
        const b = side * 8, cx = v[b], cy = v[b + 1], i = v[b + 2], j = v[b + 3], l = v[b + 4], key = cx + ':' + cy;
        const k = P.cpos.get(key) && P.cpos.get(key).get((j * 65536 + i) * 16 + l);
        return k !== undefined ? k : addPortal(cx, cy, i, j, l);
      });
      const hd = Math.hypot(v[13] - v[5], v[14] - v[6]);
      const dir = bidir ? [[ends[0], ends[1]], [ends[1], ends[0]]] : [[ends[0], ends[1]]];
      for (const [fk, tk] of dir) {
        const a = P.aCost.length; P.aCost.push(v[16]); P.aYd.push(v[17]); P.aKind.push(kind); P.aFrom.push(fk); P.aTo.push(tk);
        if (hd > 0.5 && v[16] / hd < P.omRatio) P.omRatio = v[16] / hd;
        eF.push(fk); eT.push(tk); eC.push(v[16]); eY.push(v[17]); eH.push(0); eFl.push(0); eArc.push(a);
      }
    }
  }
  const np = P.pCx.length, ne = eF.length;
  P.np = np;
  const deg = new Int32Array(np + 1);
  for (let e = 0; e < ne; e++) deg[eF[e] + 1]++;
  for (let k = 0; k < np; k++) deg[k + 1] += deg[k];
  const fill = Int32Array.from(deg), list = new Int32Array(ne);
  for (let e = 0; e < ne; e++) list[fill[eF[e]]++] = e;
  P.start = deg; P.list = list; P.eT = eT; P.eC = eC; P.eY = eY; P.eH = eH; P.eFl = eFl; P.eArc = eArc;
  return P;
}

function region(P, cx, cy) {
  const key = cx + ':' + cy;
  let r = P.live.get(key);
  if (r !== undefined) return r;
  const raw = P.raw.get(key); r = null;
  if (raw) {
    const s = inflate(raw);
    if (s.length >= 8 && s[0] === 1) {
      const n = s.readUInt16LE(1);
      if (n >= 1) r = { s, n, cs: P.size / n, base: 8 + n * n * 4 };
    }
  }
  P.live.set(key, r);
  return r;
}

// local id of portal k in its own cluster grid (that cluster's N: region header, else clusterN hint, else default)
function lidOf(P, k) {
  let v = P.pLid[k];
  if (v < 0) {
    const r = region(P, P.pCx[k], P.pCy[k]);
    const n = r ? r.n : (P.cN.get(P.pKey[k]) || P.n);
    v = P.pLid[k] = (P.pJ[k] * n + P.pI[k]) * 16 + P.pL[k];
  }
  return v;
}

// intra-cluster off-mesh arcs, keyed by the local id of their source portal (forward search only)
function omOut(P, key) {
  let m = P.omOut.get(key);
  if (m === undefined) {
    m = null;
    for (let a = 0; a < P.aFrom.length; a++) {
      if (P.pKey[P.aFrom[a]] !== key || P.pKey[P.aTo[a]] !== key) continue;
      if (!m) m = new Map();
      const lid = lidOf(P, P.aFrom[a]); let l = m.get(lid); if (!l) m.set(lid, l = []); l.push(a);
    }
    P.omOut.set(key, m);
  }
  return m;
}

// ------------------------------------------------------------------ cost profile (NavEngine.profileOf, defaults)
// profile 'Alliance' | 'Horde', preferRoads, allowDrops, mountSpeed = footSpeed = 1, swimSpeed 0.67, hostilePenalty 6
function profileOf(P, faction) {
  let pf = P.prof[faction];
  if (pf) return pf;
  const hostBit = faction === 'Alliance' ? F_HOSTILE_A : F_HOSTILE_H;
  const swimMul = P.waterCost / SWIM_SPEED, mul = new Float64Array(1024);
  for (let surf = 1; surf <= 3; surf++) for (let fl = 0; fl < 256; fl++) {
    const indoor = surf !== 2 && (fl & F_INDOORS) !== 0;
    let base;
    if (surf === 2) base = swimMul;
    else { base = 1; if (!indoor && (fl & F_ROAD)) base *= P.roadDiscount; }
    if (fl & hostBit) base *= HOSTILE_PENALTY;
    mul[surf * 256 + fl] = base;
  }
  pf = P.prof[faction] = { mul, hostEdge: faction === 'Alliance' ? EF_HOSTILE_A : EF_HOSTILE_H, hxs: HOSTILE_PENALTY - 1 };
  return pf;
}

// ------------------------------------------------------------------ snap (NavEngine.snap with no z)
function snap(P, pt) {
  const size = P.size, qcx = Math.floor((pt.x - P.ox) / size), qcy = Math.floor((pt.y - P.oy) / size);
  const qr = region(P, qcx, qcy), n = qr ? qr.n : (P.cN.get(qcx + ':' + qcy) || P.n), cs = size / n;
  const gi0 = Math.floor((pt.x - P.ox) / cs), gj0 = Math.floor((pt.y - P.oy) / cs);
  let best = null, bestD = Infinity;
  for (let rad = 0; rad <= 6; rad++) {
    for (let di = -rad; di <= rad; di++) for (let dj = -rad; dj <= rad; dj++) {
      if (Math.abs(di) !== rad && Math.abs(dj) !== rad) continue;
      const gi = gi0 + di, gj = gj0 + dj, cx = Math.floor(gi / n), cy = Math.floor(gj / n);
      const r = region(P, cx, cy); if (!r) continue;
      const rn = r.n; let i = gi - cx * n, j = gj - cy * n;
      if (rn !== n) { i = crossAxis(i, n, rn); j = crossAxis(j, n, rn); }
      const co = 8 + (j * rn + i) * 4, cnt = r.s[co + 3];
      if (!cnt) continue;
      const first = r.s[co] + r.s[co + 1] * 256 + r.s[co + 2] * 65536;
      for (let l = 0; l < cnt; l++) {
        if (r.s[r.base + (first + l) * 8 + 2] !== 0) {
          const d = di * di + dj * dj;
          if (d < bestD) { bestD = d; best = { cx, cy, key: cx + ':' + cy, id: (j * rn + i) * 16 + l }; }
          break;
        }
      }
    }
    if (best && bestD <= (rad + 1) * (rad + 1)) return best;
  }
  return best;
}

// ------------------------------------------------------------------ fine search (forward) inside one cluster
// scratch arrays are reused (generation stamps); the returned view is only valid until the next fineSearch
function scratch(P) {
  if (!P.sc) {
    let mx = P.n; for (const v of P.cN.values()) if (v > mx) mx = v;
    const len = mx * mx * 16;
    P.sc = { dist: new Float64Array(len), yd: new Float64Array(len), seen: new Int32Array(len), closed: new Int32Array(len), gen: 0 };
  }
  return P.sc;
}

function fineSearch(P, pf, cx, cy, seedId, seedCost, seedYards, want, wantCount) {
  const r = region(P, cx, cy), sc = scratch(P), gen = ++sc.gen;
  const { dist, yd, seen, closed } = sc;
  const view = { has: (id) => seen[id] === gen, get: (id) => dist[id], yds: (id) => yd[id] };
  if (!r) return { dist: { has: () => false }, yd: view };
  const { s, base, n, cs } = r, climb = P.climb, mul = pf.mul, h = new Heap();
  const key = cx + ':' + cy, om = omOut(P, key);
  for (let k = 0; k < seedId.length; k++) {
    const id = seedId[k], c = seedCost[k];
    if (seen[id] !== gen || c < dist[id]) { seen[id] = gen; dist[id] = c; yd[id] = seedYards[k]; h.push(c, id); }
  }
  let settled = 0;
  while (h.size) {
    const id = h.pop()[1];
    if (closed[id] === gen) continue;
    closed[id] = gen;
    if (want && want.has(id)) { if (++settled >= wantCount) break; }
    const l = id & 15, c = id >> 4, i = c % n, j = (c - i) / n;
    const co = 8 + c * 4, o = base + (s[co] + s[co + 1] * 256 + s[co + 2] * 65536 + l) * 8;
    const z = s.readInt16LE(o) / 4, g = dist[id], y = yd[id];
    for (let d = 0; d < 8; d++) {
      const b = s[o + 4 + (d >> 1)], nb = (d & 1) ? b >> 4 : b & 15;
      if (!nb) continue;
      const ni = i + DX[d], nj = j + DY[d];
      if (ni < 0 || ni >= n || nj < 0 || nj >= n) continue;
      const nc = nj * n + ni, co2 = 8 + nc * 4, nl = nb - 1;
      if (nl >= s[co2 + 3]) continue;
      const o2 = base + (s[co2] + s[co2 + 1] * 256 + s[co2 + 2] * 65536 + nl) * 8;
      let surf = s[o2 + 2];
      if (surf === 0) continue;
      if (surf > 3) surf = 1;
      const nid = nc * 16 + nl;
      if (closed[nid] === gen) continue;
      const hz = (d & 1) ? cs * SQRT2 : cs, dz = s.readInt16LE(o2) / 4 - z, len = Math.sqrt(hz * hz + dz * dz);
      let cost = len * mul[surf * 256 + s[o2 + 3]];
      if (dz > 0) cost += dz * climb; // cmul = climbCost / mountSpeed(1) = climbCost
      const ng = g + cost;
      if (seen[nid] !== gen || ng < dist[nid]) { seen[nid] = gen; dist[nid] = ng; yd[nid] = y + len; h.push(ng, nid); }
    }
    const arcs = om && om.get(id);
    if (arcs) for (const a of arcs) {
      const nid = lidOf(P, P.aTo[a]);
      if (closed[nid] === gen) continue;
      const ng = g + P.aCost[a];
      if (seen[nid] !== gen || ng < dist[nid]) { seen[nid] = gen; dist[nid] = ng; yd[nid] = y + P.aYd[a]; h.push(ng, nid); }
    }
  }
  return { dist: view, yd: view };
}

function coarseSearch(P, pf, seeds, seedCost, seedYards, want, wantCount) {
  const dist = new Map(), yd = new Map(), closed = new Set(), h = new Heap();
  for (let k = 0; k < seeds.length; k++) {
    const p = seeds[k], c = seedCost[k];
    if (!dist.has(p) || c < dist.get(p)) { dist.set(p, c); yd.set(p, seedYards[k]); h.push(c, p); }
  }
  let settled = 0;
  while (h.size) {
    const p = h.pop()[1];
    if (closed.has(p)) continue;
    closed.add(p);
    if (want.has(p) && ++settled >= wantCount) break;
    const g = dist.get(p);
    for (let k = P.start[p]; k < P.start[p + 1]; k++) {
      const e = P.list[k], q = P.eT[e];
      if (closed.has(q)) continue;
      let c;
      if (P.eArc[e] >= 0) c = P.eC[e];
      else { c = P.eC[e]; if (P.eFl[e] & pf.hostEdge) c += P.eH[e] * pf.hxs; }
      const ng = g + c, old = dist.get(q);
      if (old === undefined || ng < old) { dist.set(q, ng); yd.set(q, yd.get(p) + P.eY[e]); h.push(ng, q); }
    }
  }
  return { dist, yd };
}

// NavEngine.FindMany: walked yards from `pt` to every target (undefined = unreachable / off the mesh)
function findMany(P, faction, pt, targets) {
  const pf = profileOf(P, faction), out = new Array(targets.length).fill(undefined);
  const s = snap(P, pt); if (!s) return out;
  const groups = new Map();
  targets.forEach((t, k) => {
    const sn = snap(P, t); if (!sn) return;
    let g = groups.get(sn.key); if (!g) groups.set(sn.key, g = { cx: sn.cx, cy: sn.cy, key: sn.key, idx: [], ids: [] });
    g.idx.push(k); g.ids.push(sn.id);
  });
  let cd = new Map(), cy = new Map();
  const sPorts = P.cports.get(s.key);
  if (sPorts) {
    const wantS = new Set(sPorts.map(p => lidOf(P, p)));
    const f = fineSearch(P, pf, s.cx, s.cy, [s.id], [0], [0], wantS, wantS.size);
    const seeds = [], sc = [], sy = [];
    for (const p of sPorts) { const lid = lidOf(P, p); if (f.dist.has(lid)) { seeds.push(p); sc.push(f.dist.get(lid)); sy.push(f.yd.yds(lid)); } }
    const wantP = new Set();
    for (const g of groups.values()) for (const p of P.cports.get(g.key) || []) wantP.add(p);
    if (seeds.length && wantP.size) { const c = coarseSearch(P, pf, seeds, sc, sy, wantP, wantP.size); cd = c.dist; cy = c.yd; }
  }
  for (const g of groups.values()) {
    const ids = [], cst = [], yds = [];
    if (g.key === s.key) { ids.push(s.id); cst.push(0); yds.push(0); }
    for (const p of P.cports.get(g.key) || []) if (cd.has(p)) { ids.push(lidOf(P, p)); cst.push(cd.get(p)); yds.push(cy.get(p)); }
    if (!ids.length) continue;
    const want = new Set(g.ids);
    const f = fineSearch(P, pf, g.cx, g.cy, ids, cst, yds, want, want.size);
    g.idx.forEach((k, q) => { const id = g.ids[q]; if (f.dist.has(id)) out[k] = f.yd.yds(id); });
  }
  return out;
}

// ------------------------------------------------------------------ main
function main() {
  const t0 = Date.now();
  const graph = JSON.parse(fs.readFileSync(GRAPH, 'utf8'));
  const walkMax = graph.meta.walkMaxYards, build = graph.meta.db2Build;
  const ground = makeGround(null, graph.regions, { detour: 1 });
  const stats = { build, walkMaxYards: walkMax, maps: {}, spot: [] };
  const walk = {}, packs = {}, samples = [];
  const FACTIONS = [[1, 'Alliance'], [2, 'Horde']];
  for (const mapKey of Object.keys(PACKS).map(Number)) {
    const P = packs[mapKey] = loadPack(PACKS[mapKey], mapKey);
    const hubs = graph.hubs.filter(x => x.map === mapKey);
    const st = stats.maps[mapKey] = { hubs: hubs.length, candidates: 0, reached: 0, unreachable: 0, tooLong: 0, pairs: 0, regionBlocked: 0, bothFactions: 0, allianceNeHorde: 0 };
    const rows = new Map();
    for (const a of hubs) {
      const tg = hubs.filter(b => b !== a && Math.hypot(a.x - b.x, a.y - b.y) <= walkMax);
      const res = {};
      for (const [sd, name] of FACTIONS) res[sd] = (a.faction & sd) ? findMany(P, name, a, tg) : null;
      tg.forEach((b, i) => {
        st.candidates++;
        const row = [a.id, b.id, -1, -1], raw = {}; let any = false, seen = false;
        for (const [sd] of FACTIONS) {
          if (!res[sd] || !(b.faction & sd)) continue;
          if (ground.region(sd, a) !== ground.region(sd, b)) continue;
          const y = res[sd][i];
          if (y === undefined) continue;
          seen = true;
          if (y > walkMax) continue;
          row[1 + sd] = Math.max(1, Math.round(y)); raw[sd] = y; any = true;
        }
        if (!any) { if (seen) st.tooLong++; else st.unreachable++; return; }
        st.reached++;
        if (row[2] >= 0 && row[3] >= 0) { st.bothFactions++; if (row[2] !== row[3]) st.allianceNeHorde++; }
        rows.set(a.id + '|' + b.id, row);
        samples.push({ map: mapKey, a, b, yA: raw[1], yH: raw[2] });
      });
    }
    const list = Array.from(rows.values()).sort((p, q) => (p[0] < q[0] ? -1 : p[0] > q[0] ? 1 : p[1] < q[1] ? -1 : p[1] > q[1] ? 1 : 0));
    st.pairs = list.length; walk[mapKey] = list;
  }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ build, walkMaxYards: walkMax, walk }) + '\n');
  stats.ms = Date.now() - t0;

  const byId = Object.fromEntries(graph.hubs.map(h => [h.id, h]));
  stats.iconic = [];
  for (const [map, rows] of Object.entries(walk)) for (const r of rows) {
    const a = byId[r[0]], b = byId[r[1]], txt = ((a.name || '') + ' | ' + (b.name || '')).toLowerCase();
    if (/(stormwind|goldshire|lakeshire|ironforge|menethil|thelsamar|orgrimmar|crossroads|ratchet|thunder bluff|bloodhoof)/.test(txt)) stats.iconic.push(`${map}: ${a.name} -> ${b.name}  A=${r[2]} H=${r[3]}`);
  }
  if (SPOT > 0) spotCheck(samples, stats, byId);
  console.log(JSON.stringify({ ...stats, iconic: stats.iconic.length }, null, 1));
  if (REPORT) {
    fs.mkdirSync(path.dirname(REPORT), { recursive: true });
    fs.writeFileSync(REPORT, 'WP-5.7 hub walk matrix (schema 2)\n' + JSON.stringify({ ...stats, iconic: undefined }, null, 1) + '\n\nIconic pairs (yards, A/H):\n' + stats.iconic.join('\n') + '\n');
  }
}

// Re-run pairs through Core/NavEngine.lua (fengari) with profile Alliance / Horde and compare yards:
// a Thunder Bluff <-> Mulgore pair (off-mesh lift), a Kalimdor pair with Alliance > Horde, then evenly spread others.
function spotCheck(samples, stats, byId) {
  const { newState } = require('../test/lua-harness');
  const { installEncodingShim } = require('../test/encoding-shim');
  const nm = (s) => ((s.a.name || '') + ' | ' + (s.b.name || '')).toLowerCase();
  const chosen = [];
  const add = (s) => { if (s && !chosen.includes(s)) chosen.push(s); };
  // Thunder Bluff <-> its Mulgore-side hub (off-mesh lift) in both directions
  add(samples.find(s => s.map === 1 && /^thunder bluff/.test((s.a.name || '').toLowerCase()) && /thunder bluff side/.test((s.b.name || '').toLowerCase())));
  add(samples.find(s => s.map === 1 && /thunder bluff side/.test((s.a.name || '').toLowerCase()) && /^thunder bluff/.test((s.b.name || '').toLowerCase())));
  add(samples.find(s => s.map === 1 && s.yA !== undefined && s.yH !== undefined && s.yA - s.yH > 20));
  // faction-ungated probe: Kalimdor pairs whose Alliance route is longer than the Horde one (hostile Horde towns)
  const P1 = loadPack(PACKS[1], 1), probe = [];
  const names = /(crossroads|ratchet|taurajo|sun rock|auberdine|astranaar|nijel|feathermoon|gadgetzan|marshal|everlook|razor hill|orgrimmar)/i;
  const hubs1 = byId ? Object.values(byId).filter(h => h.map === 1 && names.test(h.name || '')) : [];
  for (const a of hubs1) {
    const tg = hubs1.filter(b => b !== a && Math.hypot(a.x - b.x, a.y - b.y) <= 6000);
    const rA = findMany(P1, 'Alliance', a, tg), rH = findMany(P1, 'Horde', a, tg);
    tg.forEach((b, i) => { if (rA[i] !== undefined && rH[i] !== undefined && Math.abs(rA[i] - rH[i]) > 5) probe.push({ map: 1, a, b, yA: rA[i], yH: rH[i] }); });
  }
  probe.sort((p, q) => (q.yA - q.yH) - (p.yA - p.yH));
  stats.probeAllianceNeHorde = probe.length;
  stats.probeAllianceGtHorde = probe.filter(p => p.yA > p.yH).length;
  probe.slice(0, 2).forEach(add);
  const pool = samples.filter(s => Math.min(s.yA ?? 1e9, s.yH ?? 1e9) > 150 && Math.max(s.yA ?? 0, s.yH ?? 0) < 2500 && !chosen.includes(s));
  const step = Math.max(1, Math.floor(pool.length / Math.max(1, SPOT - chosen.length)));
  for (let i = 0; i < pool.length && chosen.length < Math.max(SPOT, 5); i += step) add(pool[i]);
  const h = installEncodingShim(newState());
  h.exec('Transit = {}; WS = Transit'); h.file('Core/Heap.lua'); h.file('Core/NavEngine.lua'); h.exec('TransitNavPacks = TransitNavPacks or {}');
  const loaded = new Set();
  for (const s of chosen) {
    if (!loaded.has(s.map)) {
      const addon = PACKS[s.map];
      for (const f of fs.readFileSync(path.join(ROOT, addon, addon + '.toc'), 'utf8').split(/\r?\n/).map(x => x.trim()).filter(x => x && !x.startsWith('#'))) h.file(addon + '/' + f);
      loaded.add(s.map);
    }
    for (const [sd, name, native] of [[1, 'Alliance', s.yA], [2, 'Horde', s.yH]]) {
      if (native === undefined) continue;
      h.exec(`__r = nil
        Transit.NavEngine.FindMany(${s.map}, {x=${s.a.x},y=${s.a.y}}, {{x=${s.b.x},y=${s.b.y}}}, function(c, w, j) __r = { y = j and j.yards and j.yards[1] } end, { profile = "${name}", preferRoads = true, allowDrops = true })
        for i = 1, 10000000 do if not Transit.NavEngine.Step(50) then break end end`);
      const lua = h.json('__r').y;
      const ok = lua !== undefined && Math.abs(lua - native) <= Math.max(0.5, native * 0.01);
      stats.spot.push(`${s.a.id}->${s.b.id} map ${s.map} ${name}: native ${native.toFixed(2)} lua ${lua === undefined ? 'nil' : lua.toFixed(2)} ${ok ? 'OK' : 'MISMATCH'}`);
      if (!ok) { console.log(JSON.stringify(stats, null, 1)); throw new Error('spot-check mismatch ' + name + ' ' + s.a.id + '->' + s.b.id); }
    }
  }
}

main();
