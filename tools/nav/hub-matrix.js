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

// ------------------------------------------------------------------ pack loading
const num = (txt, name) => { const m = new RegExp(name + '\\s*=\\s*(-?[0-9.eE+-]+)').exec(txt); return m ? Number(m[1]) : undefined; };
const inflate = (s) => zlib.inflateSync(Buffer.from(s, 'base64'));

function loadPack(addon, mapId) {
  const dir = path.join(ROOT, addon);
  const head = fs.readFileSync(path.join(dir, `Map${mapId}.lua`), 'latin1');
  if (!/encoding\s*=\s*"b64zlib"/.test(head)) throw new Error(addon + ': only b64zlib packs are supported');
  const portals = /portals\s*=\s*"([^"]+)"/.exec(head)[1], edges = /edges\s*=\s*"([^"]+)"/.exec(head)[1];
  const size = num(head, 'clusterSize'), want = num(head, 'cellSize');
  const n = Math.max(1, Math.round(size / want));
  const P = {
    map: mapId, n, cs: size / n, ox: num(head, 'originX') ?? -32 * 533.33333, oy: num(head, 'originY') ?? -32 * 533.33333,
    waterCost: num(head, 'waterCost') ?? 4, climb: num(head, 'climbCost') ?? 1, raw: new Map(), live: new Map(),
  };
  for (const f of fs.readdirSync(dir)) {
    if (!/^Regions_\d+\.lua$/.test(f)) continue;
    const re = /R\["(-?\d+):(-?\d+)"\]\s*=\s*"([^"]*)"/g; const txt = fs.readFileSync(path.join(dir, f), 'latin1'); let m;
    while ((m = re.exec(txt))) P.raw.set(+m[1] + ':' + +m[2], m[3]);
  }
  const ps = inflate(portals), es = inflate(edges);
  if (ps[0] !== 1 || es[0] !== 1) throw new Error('coarse layer version');
  const np = ps.readUIntLE(1, 3), ne = es.readUIntLE(1, 3);
  P.np = np; P.pKey = new Array(np); P.pLid = new Int32Array(np); P.cports = new Map();
  for (let k = 0; k < np; k++) {
    const o = 4 + k * 9;
    const cx = ps.readInt16LE(o), cy = ps.readInt16LE(o + 2), i = ps.readUInt16LE(o + 4), j = ps.readUInt16LE(o + 6), l = ps[o + 8];
    const key = cx + ':' + cy; P.pKey[k] = key; P.pLid[k] = (j * n + i) * 16 + l;
    let list = P.cports.get(key); if (!list) P.cports.set(key, list = []); list.push(k);
  }
  const eF = new Int32Array(ne), eT = new Int32Array(ne), eC = new Float64Array(ne), eY = new Float64Array(ne), deg = new Int32Array(np + 1);
  for (let e = 0; e < ne; e++) {
    const o = 4 + e * 19;
    eF[e] = es.readUIntLE(o, 3); eT[e] = es.readUIntLE(o + 3, 3);
    eC[e] = es.readUIntLE(o + 6, 3) / 4; eY[e] = es.readUIntLE(o + 12, 3) / 4;
    deg[eF[e] + 1]++;
  }
  for (let k = 0; k < np; k++) deg[k + 1] += deg[k];
  const fill = Int32Array.from(deg), list = new Int32Array(ne);
  for (let e = 0; e < ne; e++) list[fill[eF[e]]++] = e;
  P.start = deg; P.list = list; P.eT = eT; P.eC = eC; P.eY = eY;
  return P;
}

function region(P, cx, cy) {
  const key = cx + ':' + cy;
  let r = P.live.get(key);
  if (r !== undefined) return r;
  const raw = P.raw.get(key); r = null;
  if (raw) {
    const s = inflate(raw);
    if (s.length >= 8 && s[0] === 1 && s.readUInt16LE(1) === P.n) r = { s, base: 8 + P.n * P.n * 4 };
  }
  P.live.set(key, r);
  return r;
}

// ------------------------------------------------------------------ snap (NavEngine.snap with no z)
function snap(P, pt) {
  const n = P.n, gi0 = Math.floor((pt.x - P.ox) / P.cs), gj0 = Math.floor((pt.y - P.oy) / P.cs);
  let best = null, bestD = Infinity;
  for (let rad = 0; rad <= 6; rad++) {
    for (let di = -rad; di <= rad; di++) for (let dj = -rad; dj <= rad; dj++) {
      if (Math.abs(di) !== rad && Math.abs(dj) !== rad) continue;
      const gi = gi0 + di, gj = gj0 + dj, cx = Math.floor(gi / n), cy = Math.floor(gj / n);
      const r = region(P, cx, cy); if (!r) continue;
      const i = gi - cx * n, j = gj - cy * n, co = 8 + (j * n + i) * 4, cnt = r.s[co + 3];
      if (!cnt) continue;
      const first = r.s[co] + r.s[co + 1] * 256 + r.s[co + 2] * 65536;
      for (let l = 0; l < cnt; l++) {
        if (r.s[r.base + (first + l) * 8 + 2] !== 0) {
          const d = di * di + dj * dj;
          if (d < bestD) { bestD = d; best = { cx, cy, key: cx + ':' + cy, id: (j * n + i) * 16 + l }; }
          break;
        }
      }
    }
    if (best && bestD <= (rad + 1) * (rad + 1)) return best;
  }
  return best;
}

// ------------------------------------------------------------------ fine search (forward) inside one cluster
function fineSearch(P, cx, cy, seedId, seedCost, seedYards, want, wantCount) {
  const r = region(P, cx, cy), dist = new Map(), yd = new Map();
  if (!r) return { dist, yd };
  const { s, base } = r, n = P.n, cs = P.cs, climb = P.climb, wm = P.waterCost, h = new Heap(), closed = new Set();
  for (let k = 0; k < seedId.length; k++) {
    const id = seedId[k], c = seedCost[k];
    if (!dist.has(id) || c < dist.get(id)) { dist.set(id, c); yd.set(id, seedYards[k]); h.push(c, id); }
  }
  let settled = 0;
  while (h.size) {
    const id = h.pop()[1];
    if (closed.has(id)) continue;
    closed.add(id);
    if (want && want.has(id)) { if (++settled >= wantCount) break; }
    const l = id & 15, c = id >> 4, i = c % n, j = (c - i) / n;
    const co = 8 + c * 4, o = base + (s[co] + s[co + 1] * 256 + s[co + 2] * 65536 + l) * 8;
    const z = s.readInt16LE(o) / 4, g = dist.get(id), y = yd.get(id);
    for (let d = 0; d < 8; d++) {
      const b = s[o + 4 + (d >> 1)], nb = (d & 1) ? b >> 4 : b & 15;
      if (!nb) continue;
      const ni = i + DX[d], nj = j + DY[d];
      if (ni < 0 || ni >= n || nj < 0 || nj >= n) continue;
      const nc = nj * n + ni, co2 = 8 + nc * 4, nl = nb - 1;
      if (nl >= s[co2 + 3]) continue;
      const o2 = base + (s[co2] + s[co2 + 1] * 256 + s[co2 + 2] * 65536 + nl) * 8, surf = s[o2 + 2];
      if (surf === 0) continue;
      const nid = nc * 16 + nl;
      if (closed.has(nid)) continue;
      const hz = (d & 1) ? cs * SQRT2 : cs, dz = s.readInt16LE(o2) / 4 - z, len = Math.sqrt(hz * hz + dz * dz);
      let cost = surf === 2 ? len * wm : len;
      if (dz > 0) cost += dz * climb;
      const ng = g + cost, old = dist.get(nid);
      if (old === undefined || ng < old) { dist.set(nid, ng); yd.set(nid, y + len); h.push(ng, nid); }
    }
  }
  return { dist, yd };
}

function coarseSearch(P, seeds, seedCost, seedYards, want, wantCount) {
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
      const ng = g + P.eC[e], old = dist.get(q);
      if (old === undefined || ng < old) { dist.set(q, ng); yd.set(q, yd.get(p) + P.eY[e]); h.push(ng, q); }
    }
  }
  return { dist, yd };
}

// NavEngine.FindMany: walked yards from `pt` to every target (undefined = unreachable / off the mesh)
function findMany(P, pt, targets) {
  const out = new Array(targets.length).fill(undefined);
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
    const wantS = new Set(sPorts.map(p => P.pLid[p]));
    const f = fineSearch(P, s.cx, s.cy, [s.id], [0], [0], wantS, wantS.size);
    const seeds = [], sc = [], sy = [];
    for (const p of sPorts) { const lid = P.pLid[p]; if (f.dist.has(lid)) { seeds.push(p); sc.push(f.dist.get(lid)); sy.push(f.yd.get(lid)); } }
    const wantP = new Set();
    for (const g of groups.values()) for (const p of P.cports.get(g.key) || []) wantP.add(p);
    if (seeds.length && wantP.size) { const c = coarseSearch(P, seeds, sc, sy, wantP, wantP.size); cd = c.dist; cy = c.yd; }
  }
  for (const g of groups.values()) {
    const ids = [], cst = [], yds = [];
    if (g.key === s.key) { ids.push(s.id); cst.push(0); yds.push(0); }
    for (const p of P.cports.get(g.key) || []) if (cd.has(p)) { ids.push(P.pLid[p]); cst.push(cd.get(p)); yds.push(cy.get(p)); }
    if (!ids.length) continue;
    const want = new Set(g.ids);
    const f = fineSearch(P, g.cx, g.cy, ids, cst, yds, want, want.size);
    g.idx.forEach((k, q) => { const id = g.ids[q]; if (f.dist.has(id)) out[k] = f.yd.get(id); });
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
  for (const mapKey of Object.keys(PACKS).map(Number)) {
    const P = packs[mapKey] = loadPack(PACKS[mapKey], mapKey);
    const hubs = graph.hubs.filter(x => x.map === mapKey);
    const st = stats.maps[mapKey] = { hubs: hubs.length, candidates: 0, reached: 0, unreachable: 0, tooLong: 0, pairs: 0, regionBlocked: 0 };
    const rows = new Map();
    for (const a of hubs) {
      const tg = hubs.filter(b => b !== a && Math.hypot(a.x - b.x, a.y - b.y) <= walkMax);
      const res = findMany(P, a, tg);
      tg.forEach((b, i) => {
        st.candidates++;
        const y = res[i];
        if (y === undefined) { st.unreachable++; return; }
        if (y > walkMax) { st.tooLong++; return; }
        st.reached++;
        const yards = Math.max(1, Math.round(y));
        const row = [a.id, b.id, -1, -1]; let any = false;
        for (const sd of [1, 2]) {
          if (!(a.faction & sd) || !(b.faction & sd)) continue;
          if (ground.region(sd, a) !== ground.region(sd, b)) continue;
          row[1 + sd] = yards; any = true;
        }
        if (!any) { st.regionBlocked++; return; }
        rows.set(a.id + '|' + b.id, row);
        samples.push({ map: mapKey, a, b, yards: y });
      });
    }
    const list = Array.from(rows.values()).sort((p, q) => (p[0] < q[0] ? -1 : p[0] > q[0] ? 1 : p[1] < q[1] ? -1 : p[1] > q[1] ? 1 : 0));
    st.pairs = list.length; walk[mapKey] = list;
  }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ build, walkMaxYards: walkMax, walk }) + '\n');
  stats.ms = Date.now() - t0;

  if (SPOT > 0) spotCheck(samples, stats);
  const byId = Object.fromEntries(graph.hubs.map(h => [h.id, h]));
  stats.iconic = [];
  for (const [map, rows] of Object.entries(walk)) for (const r of rows) {
    const a = byId[r[0]], b = byId[r[1]], txt = ((a.name || '') + ' | ' + (b.name || '')).toLowerCase();
    if (/(stormwind|goldshire|lakeshire|ironforge|menethil|thelsamar|orgrimmar|crossroads|ratchet)/.test(txt)) stats.iconic.push(`${map}: ${a.name} -> ${b.name}  A=${r[2]} H=${r[3]}`);
  }
  console.log(JSON.stringify({ ...stats, iconic: stats.iconic.length }, null, 1));
  if (REPORT) {
    fs.mkdirSync(path.dirname(REPORT), { recursive: true });
    fs.writeFileSync(REPORT, 'WP-3E hub walk matrix\n' + JSON.stringify({ ...stats, iconic: undefined }, null, 1) + '\n\nIconic pairs (yards, A/H):\n' + stats.iconic.join('\n') + '\n');
  }
}

// Re-run SPOT evenly spread short pairs through Core/NavEngine.lua (fengari) and compare yards.
function spotCheck(samples, stats) {
  const { newState } = require('../test/lua-harness');
  const { installEncodingShim } = require('../test/encoding-shim');
  const pool = samples.filter(s => s.yards > 150 && s.yards < 2500);
  const picks = [];
  const seenMaps = {};
  for (const s of pool) { if (!seenMaps[s.map] || seenMaps[s.map] < Math.ceil(SPOT / 2)) { picks.push(s); seenMaps[s.map] = (seenMaps[s.map] || 0) + 1; } }
  const step = Math.max(1, Math.floor(picks.length / SPOT)), chosen = [];
  for (let i = 0; i < picks.length && chosen.length < SPOT; i += step) chosen.push(picks[i]);
  const h = installEncodingShim(newState());
  h.exec('Transit = {}; WS = Transit'); h.file('Core/Heap.lua'); h.file('Core/NavEngine.lua'); h.exec('TransitNavPacks = TransitNavPacks or {}');
  const loaded = new Set();
  for (const s of chosen) {
    if (!loaded.has(s.map)) {
      const addon = PACKS[s.map];
      for (const f of fs.readFileSync(path.join(ROOT, addon, addon + '.toc'), 'utf8').split(/\r?\n/).map(x => x.trim()).filter(x => x && !x.startsWith('#'))) h.file(addon + '/' + f);
      loaded.add(s.map);
    }
    h.exec(`__r = nil
      Transit.NavEngine.FindMany(${s.map}, {x=${s.a.x},y=${s.a.y}}, {{x=${s.b.x},y=${s.b.y}}}, function(c, w, j) __r = { y = j and j.yards and j.yards[1] } end, {})
      for i = 1, 10000000 do if not Transit.NavEngine.Step(50) then break end end`);
    const lua = h.json('__r').y;
    const ok = lua !== undefined && Math.abs(lua - s.yards) < 0.5;
    stats.spot.push(`${s.a.id}->${s.b.id} map ${s.map}: native ${s.yards.toFixed(2)} lua ${lua === undefined ? 'nil' : lua.toFixed(2)} ${ok ? 'OK' : 'MISMATCH'}`);
    if (!ok) { console.log(JSON.stringify(stats, null, 1)); throw new Error('spot-check mismatch ' + s.a.id + '->' + s.b.id); }
  }
}

main();
