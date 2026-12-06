'use strict';
// router.js - Transit reference router: time-dependent earliest-arrival search over the travel graph.
//
//   plan(graph, walknet, ctx) -> { best, alternatives }
//
// graph   tools/out/graph.json (same content as Data/Graph.lua)
// walknet tools/out/walknet.json ({ nets, zones })
// ctx     { faction: 'Alliance'|'Horde'|1|2, now, origin {map,x,y,name?}, dest {map,x,y,name?},
//           speeds {run, mounted, form}, knownTaxi: Set of taxiNode ids | array | 'all',
//           hearth: {map,x,y,readyAt,name?} | null, teleports: [{spell, readyAt}],
//           epochs: { routeKey: {e, acc} }, class?: 'DRUID'|..., params? }
//
// Model (one state per place and situation; every edge's arrival time is a non-decreasing function of its
// start time - FIFO - so Dijkstra on arrival time is exact):
//   'O' start, 'D' destination, 'g:<hub>' on the ground at a hub, 'w:<hub>' the same but arrived mounted
//   (no second mount-up), 'f:<fp>' landed from a flight with re-booking suppressed, 'X:H' hearthstone landing,
//   'X:T<spell>' teleport landing.
//   ground leg   t + [mountUp] + yards / speed          (mounted speed and mount-up only for legs > 60 yd)
//   flight       g:fp -> g:B      t + fmInteract + duration of Blizzard's single-click TaxiPathGraph route fp -> B
//                (Dijkstra over known direct hops weighted by straightYards, tie-break cost, hop count). Every
//                click lands (g:B): a second flight from there is a re-book (new fmInteract), never merged -
//                'split ticket'. ctx.allowSplitFlights === false (or the 'nosplit' ban) lands in 'f:B', a ground
//                state that cannot board a flight again ('v:' the same, arrived mounted); short walks keep that state,
//                so stepping away and back does not count as a one-click flight.
//   transport    dock -> dock     next departure (epoch, conservative on uncertainty) + loop time
//   portal       hub -> hub       t + seconds (+ loading screen when the map changes)
//   hearth/tele  any ground state max(t, readyAt) + cast (+ loading screen when the map changes)

const { makeGround } = require('./ground');
const { Heap } = require('./walknet');

const DEFAULT_PARAMS = {
  fmInteract: 8,        // s: talk to the flight master and take off
  flightStop: 0,        // s: per intermediate flight stop (measured multi-hop trips showed ~0)
  mountUp: 3,           // s: once per ground leg longer than mountUpMinYards when a mount speed is given
  mountUpMinYards: 60,
  loading: 8,           // s: loading screen per map change (portals, hearth, teleports; not on boats - see notes)
  hearthCast: 10,
  teleportCast: 10,
  detour: 1.3,          // straight line -> walked, where there is no walk net
  attachHubs: 15,       // nearest usable hubs joined to a start/landing point and to the destination
  flightSplitMinSave: 20, // s: a land-and-rebook split must beat the one-click flight by this much to be offered
  rebookWalkYards: 1200,  // yd: with re-booking suppressed, a walk this short from a landing still cannot board a flight
};

const NON_GROUND = ['fly', 'boat', 'zeppelin', 'tram', 'portal', 'hearth', 'teleport'];

function mod(a, p) { const r = a % p; return r < 0 ? r + p : r; }

function sideOf(f) {
  if (f === 1 || f === 2) return f;
  const s = String(f || '').toLowerCase();
  if (s.startsWith('a')) return 1;
  if (s.startsWith('h')) return 2;
  throw new Error('faction must be Alliance or Horde, got ' + f);
}

const prepCache = new WeakMap();
function prepare(graph) {
  let P = prepCache.get(graph);
  if (P) return P;
  const hubById = new Map(graph.hubs.map(h => [h.id, h]));
  const hubsByMap = new Map();
  for (const h of graph.hubs) { if (!hubsByMap.has(h.map)) hubsByMap.set(h.map, []); hubsByMap.get(h.map).push(h); }
  const walkAdj = { 1: new Map(), 2: new Map() };
  for (const k of Object.keys(graph.walk || {})) for (const [a, b, yA, yH] of graph.walk[k]) {
    for (const [s, y] of [[1, yA], [2, yH]]) {
      if (y < 0) continue;
      if (!walkAdj[s].has(a)) walkAdj[s].set(a, []);
      walkAdj[s].get(a).push({ to: b, yards: y });
    }
  }
  const flightsFrom = new Map();
  for (const f of graph.flights) { if (!flightsFrom.has(f.from)) flightsFrom.set(f.from, []); flightsFrom.get(f.from).push(f); }
  const routeByKey = new Map(graph.transports.map(t => [t.key, t]));
  const portalsFrom = new Map();
  for (const p of graph.portals) { if (!portalsFrom.has(p.from)) portalsFrom.set(p.from, []); portalsFrom.get(p.from).push(p); }
  const teleportBySpell = new Map(graph.teleports.map(t => [t.spell, t]));
  const netMaps = new Set(Object.keys(graph.walk || {}).map(Number));
  P = { hubById, hubsByMap, walkAdj, flightsFrom, routeByKey, portalsFrom, teleportBySpell, netMaps };
  prepCache.set(graph, P);
  return P;
}

// Next departure of `route` from its dock index i at time t. -> {dep, docked?, tight?, margin?, estimatedWait?}
function nextDeparture(route, i, t, epochs) {
  const P = route.period, d = route.docks[i];
  const ep = epochs && (epochs[route.key] || (route.twin && epochs[route.twin]));
  if (!ep || !Number.isFinite(ep.e)) return { dep: t + P / 2, estimatedWait: true };
  const acc = ep.acc || 0;
  const c = mod(t - ep.e, P);                 // cycle position now
  const dep0 = t + mod(d.depart - c, P);      // first departure at or after t
  const docked = d.depart >= d.arrive ? (c >= d.arrive && c <= d.depart) : (c >= d.arrive || c <= d.depart);
  const margin = dep0 - t;
  if (margin < acc) return { dep: dep0 + P, tight: true, margin };
  const out = { dep: dep0 };
  if (docked) out.docked = true;
  return out;
}
// Seconds on board from dock i (leaving) to dock j (arriving).
function rideSeconds(route, i, j) {
  const r = mod(route.docks[j].arrive - route.docks[i].depart, route.period);
  return r > 0 ? r : route.period;
}

// Blizzard's TaxiPathGraph: for a flight master `from`, the single-click route to every other known flight master.
// Dijkstra over the known direct hops weighted by straightYards (3D distance of the two nodes; falls back to the path
// yards, then the 2D hub distance, for graphs without it), tie-broken by copper cost, then hop count.
// -> [{ to, hops: [flight], seconds }]  (seconds = flight time only, learned times first)
function hopWeight(f, P) {
  if (Number.isFinite(f.straightYards)) return f.straightYards;
  if (Number.isFinite(f.yards)) return f.yards;
  const a = P.hubById.get(f.from), b = P.hubById.get(f.to);
  return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
}
function chainSeconds(hops, params, flightTimes) {
  const key = hops.map((f, i) => (i ? '' : f.from + '>') + f.to).join('>');
  const learned = flightTimes[key];
  if (Number.isFinite(learned)) return learned;
  let s = 0;
  for (let i = 0; i < hops.length; i++) {
    const v = flightTimes[hops[i].from + '>' + hops[i].to];
    s += Number.isFinite(v) ? v : hops[i].seconds;
    if (i) s += params.flightStop;
  }
  return s;
}
function makeClicks(P, side, cls, fpOk, params, flightTimes) {
  const cache = new Map();
  const edges = h => (P.flightsFrom.get(h) || []).filter(f => (f.faction & side) && !(f.class && f.class !== cls) && fpOk(P.hubById.get(f.to)));
  return function clicksFrom(src) {
    let out = cache.get(src);
    if (out) return out;
    const best = new Map([[src, { w: 0, c: 0, n: 0, prev: null, hop: null }]]);
    const done = new Set();
    for (;;) {
      let u = null, ub = null;
      for (const [id, b] of best) {
        if (done.has(id)) continue;
        if (!ub || b.w < ub.w - 1e-9 || (Math.abs(b.w - ub.w) < 1e-9 && (b.c < ub.c || (b.c === ub.c && (b.n < ub.n || (b.n === ub.n && id < u)))))) { u = id; ub = b; }
      }
      if (u === null) break;
      done.add(u);
      for (const f of edges(u)) {
        if (done.has(f.to)) continue;
        const w = ub.w + hopWeight(f, P), c = ub.c + (f.cost || 0), n = ub.n + 1;
        const cur = best.get(f.to);
        if (!cur || w < cur.w - 1e-9 || (Math.abs(w - cur.w) < 1e-9 && (c < cur.c || (c === cur.c && n < cur.n)))) best.set(f.to, { w, c, n, prev: u, hop: f });
      }
    }
    out = [];
    for (const [id, b] of best) {
      if (id === src) continue;
      const hops = [];
      for (let x = b; x.prev !== null; x = best.get(x.prev)) hops.push(x.hop);
      hops.reverse();
      out.push({ to: id, hops, seconds: chainSeconds(hops, params, flightTimes) });
    }
    out.sort((a, b) => (a.to < b.to ? -1 : 1));
    cache.set(src, out);
    return out;
  };
}

function search(graph, walknet, ctx, params, bans) {
  const P = prepare(graph);
  const side = sideOf(ctx.faction);
  const cls = ctx.class ? String(ctx.class).toUpperCase() : null;
  const ground = makeGround(walknet, graph.regions, params);
  const sp = ctx.speeds || {};
  const run = sp.form || sp.run || 7.0;
  const mountSpeed = sp.mounted || null;
  const now = ctx.now || 0;
  const known = ctx.knownTaxi === 'all' ? null : new Set(ctx.knownTaxi instanceof Set ? ctx.knownTaxi : (ctx.knownTaxi || []));
  const banMode = (bans && bans.modes) || new Set();
  const banKey = (bans && bans.keys) || new Set();
  const epochs = ctx.epochs || {};

  const usable = h => (h.faction & side) !== 0 && (!h.class || h.class === cls);
  const fpOk = h => h && h.kind === 'fp' && usable(h) && (!known || known.has(h.taxiNode));
  const routeOk = r => r && (r.faction & side) !== 0 && !banMode.has(r.kind) && !banKey.has('route@' + r.key);
  const active = h => usable(h) && (h.kind === 'fp' ? fpOk(h) : h.kind === 'dock' ? routeOk(P.routeByKey.get(h.route)) : (P.portalsFrom.get(h.id) || []).some(p => p.faction & side));

  const noSplit = ctx.allowSplitFlights === false || banKey.has('nosplit');
  const flightTimes = ctx.flightTimes || {};
  const clicks = makeClicks(P, side, cls, fpOk, params, flightTimes);

  const origin = Object.assign({ name: 'Start' }, ctx.origin);
  const dest = Object.assign({ name: 'Destination' }, ctx.dest);
  const pos = new Map([['O', origin], ['D', dest]]);
  const posOf = st => pos.get(st) || P.hubById.get(st.slice(2));

  // nearest usable hubs on the same map and region as p (straight-line pre-filter)
  function nearestHubs(p, filter) {
    const reg = ground.region(side, p);
    const list = (P.hubsByMap.get(p.map) || []).filter(h => filter(h) && ground.region(side, h) === reg);
    return list.map(h => ({ h, d: Math.hypot(h.x - p.x, h.y - p.y) })).sort((a, b) => a.d - b.d || (a.h.id < b.h.id ? -1 : 1)).slice(0, params.attachHubs).map(e => e.h);
  }
  // destination attachments: hub id -> yards
  const toDest = new Map();
  for (const h of nearestHubs(dest, active)) { const g = ground.yards(side, h, dest); if (g && ground.hubLinkOk(side, h, dest, g, true, false)) toDest.set(h.id, g.yards); }
  // dynamic points: start, hearth and teleport landings -> [{to state, yards}]
  const attachCache = new Map();
  function attach(st) {
    let a = attachCache.get(st);
    if (a) return a;
    const p = pos.get(st);
    a = [];
    for (const h of nearestHubs(p, active)) { const g = ground.yards(side, p, h); if (g && ground.hubLinkOk(side, p, h, g, false, true)) a.push({ to: h.id, yards: g.yards }); }
    const gd = ground.yards(side, p, dest);
    if (gd) a.push({ to: 'D', yards: gd.yards });
    attachCache.set(st, a);
    return a;
  }
  // hub -> hub ground links: the matrix, or straight lines on maps without a walk net
  const noNetCache = new Map();
  function hubWalks(h) {
    if (P.netMaps.has(h.map)) return P.walkAdj[side].get(h.id) || [];
    let l = noNetCache.get(h.id);
    if (!l) {
      l = [];
      for (const o of P.hubsByMap.get(h.map) || []) if (o !== h && usable(o)) { const g = ground.yards(side, h, o); if (g) l.push({ to: o.id, yards: g.yards }); }
      noNetCache.set(h.id, l);
    }
    return l;
  }

  const dist = new Map(), prev = new Map();
  const heap = new Heap();
  let seq = 0;
  const closed = new Set();
  function relax(from, to, arrive, leg) {
    if (closed.has(to)) return;
    const cur = dist.get(to);
    if (cur !== undefined && cur <= arrive + 1e-9) return;
    dist.set(to, arrive);
    prev.set(to, { from, leg });
    heap.push(arrive + (seq++) * 1e-12, to); // tiny tie-break keeps pops deterministic
  }
  dist.set('O', now);
  heap.push(now, 'O');

  const hearth = ctx.hearth && !banMode.has('hearth') && !banKey.has('hearth') ? ctx.hearth : null;
  if (hearth) pos.set('X:H', Object.assign({ name: 'Hearthstone: ' + (hearth.name || 'inn') }, hearth));
  const tps = [];
  for (const t of ctx.teleports || []) {
    const tp = P.teleportBySpell.get(Number(t.spell));
    if (!tp || !(tp.faction & side) || banMode.has('teleport') || banKey.has('teleport@' + tp.spell)) continue;
    if (cls && tp.class !== cls) continue;
    const to = tp.hearth ? ctx.hearth : tp.to;
    if (!to) continue;
    const st = 'X:T' + tp.spell;
    pos.set(st, Object.assign({}, to, { name: tp.name + (tp.hearth ? ' (to the hearth point)' : ': ' + to.name) }));
    tps.push({ tp, st, readyAt: t.readyAt || 0 });
  }

  function groundLeg(from, fromPos, mountedNow, to, toPos, yards, t) {
    const useMount = !!mountSpeed && (mountedNow || yards > params.mountUpMinYards);
    const extra = useMount && !mountedNow ? params.mountUp : 0;
    const arr = t + extra + yards / (useMount ? mountSpeed : run);
    const nofly = noSplit && (from[0] === 'f' || from[0] === 'v') && yards <= params.rebookWalkYards;
    const target = to === 'D' ? 'D' : (nofly ? (useMount ? 'v:' : 'f:') : (useMount ? 'w:' : 'g:')) + to;
    relax(from, target, arr, { mode: useMount ? 'ride' : 'walk', from: fromPos, to: toPos, depart: t, arrive: arr, yards });
  }

  while (heap.size) {
    const [, st] = heap.pop();
    if (closed.has(st)) continue; // stale heap entry
    closed.add(st);
    const t = dist.get(st);
    if (st === 'D') break;
    const p = posOf(st);
    const kind = st[0];

    // every other state is on the ground
    const mountedNow = kind === 'w' || kind === 'v';
    if (kind === 'O' || kind === 'X') {
      for (const a of attach(st)) groundLeg(st, p, mountedNow, a.to, a.to === 'D' ? dest : P.hubById.get(a.to), a.yards, t);
    } else {
      const hid = st.slice(2), h = P.hubById.get(hid);
      for (const w of hubWalks(h)) { const o = P.hubById.get(w.to); if (usable(o)) groundLeg(st, h, mountedNow, w.to, o, w.yards, t); }
      if (toDest.has(hid)) groundLeg(st, h, mountedNow, 'D', dest, toDest.get(hid), t);
      // flights: one click = Blizzard's route to any known destination; landing ends the flight
      if (kind !== 'f' && kind !== 'v' && fpOk(h) && !banMode.has('fly') && !banKey.has('fly@' + hid)) {
        for (const c of clicks(hid)) {
          const to = P.hubById.get(c.to);
          const arr = t + params.fmInteract + c.seconds;
          relax(st, (noSplit ? 'f:' : 'g:') + c.to, arr, { mode: 'fly', from: h, to, depart: t, arrive: arr, click: c, key: 'fly@' + hid });
        }
      }
      // boats, zeppelins, trams
      if (h.kind === 'dock') {
        const r = P.routeByKey.get(h.route);
        if (routeOk(r)) {
          const i = h.dock - 1;
          const nd = nextDeparture(r, i, t, epochs);
          for (let j = 0; j < r.docks.length; j++) {
            if (j === i) continue;
            const to = P.hubById.get(r.docks[j].hub);
            const arr = nd.dep + rideSeconds(r, i, j);
            const leg = { mode: r.kind, from: h, to, depart: t, arrive: arr, wait: nd.dep - t, route: r.key, vessel: r.vessel, key: 'route@' + r.key };
            if (nd.tight) { leg.tight = true; leg.margin = nd.margin; }
            if (nd.estimatedWait) leg.estimatedWait = true;
            if (nd.docked) leg.docked = true;
            relax(st, 'g:' + to.id, arr, leg);
          }
        }
      }
      // portals
      if (!banMode.has('portal')) for (const pt of P.portalsFrom.get(hid) || []) {
        if (!(pt.faction & side) || banKey.has('portal@' + pt.from)) continue;
        const to = P.hubById.get(pt.to);
        if (!usable(to)) continue;
        const arr = t + pt.seconds + (to.map !== h.map ? params.loading : 0);
        relax(st, 'g:' + to.id, arr, { mode: 'portal', from: h, to, depart: t, arrive: arr, key: 'portal@' + pt.from });
      }
    }
    // hearthstone and teleports from any ground state
    if (hearth) {
      const hp = pos.get('X:H');
      const leave = Math.max(t, hearth.readyAt || 0);
      const arr = leave + params.hearthCast + (hp.map !== p.map ? params.loading : 0);
      relax(st, 'X:H', arr, { mode: 'hearth', from: p, to: hp, depart: t, arrive: arr, wait: leave - t, key: 'hearth' });
    }
    for (const e of tps) {
      const tpos = pos.get(e.st);
      const leave = Math.max(t, e.readyAt);
      const cast = params.teleportCast != null ? params.teleportCast : e.tp.cast;
      const arr = leave + cast + (tpos.map !== p.map ? params.loading : 0);
      relax(st, e.st, arr, { mode: 'teleport', from: p, to: tpos, depart: t, arrive: arr, wait: leave - t, spell: e.tp.spell, key: 'teleport@' + e.tp.spell });
    }
  }

  if (!dist.has('D')) return null;
  // walk back
  const raw = [];
  for (let s = 'D'; s !== 'O';) { const pr = prev.get(s); raw.push(pr.leg); s = pr.from; }
  raw.reverse();
  const res = { arrive: dist.get('D'), seconds: dist.get('D') - now, legs: finishLegs(raw, id => (P.hubById.get(id) || {}).name), raw };
  Object.defineProperty(res, '_clicks', { value: clicks, enumerable: false });
  return res;
}

const placeOf = p => {
  const o = { name: p.name, map: p.map, x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10 };
  if (p.id && p.kind) o.hub = p.id; // graph hubs only (start, destination and landings have no id)
  return o;
};

// One 'fly' leg per click (via = Blizzard's intermediate stops, hops = TaxiPath ids), drop empty ground legs, merge ground legs.
function finishLegs(raw, hubName) {
  const out = [];
  for (const l of raw) {
    if ((l.mode === 'walk' || l.mode === 'ride') && l.yards < 0.5 && l.arrive - l.depart < 1e-9) continue;
    const last = out[out.length - 1];
    if ((l.mode === 'walk' || l.mode === 'ride') && last && last.mode === l.mode) {
      (last.via || (last.via = [])).push(last.to.name);
      last.to = placeOf(l.to); last.arrive = l.arrive; last.yards += l.yards;
      continue;
    }
    const o = { mode: l.mode, from: placeOf(l.from), to: placeOf(l.to), depart: l.depart, arrive: l.arrive };
    if (l.yards !== undefined) o.yards = l.yards;
    if (l.wait !== undefined) o.wait = l.wait;
    if (l.tight) { o.tight = true; o.margin = l.margin; }
    if (l.estimatedWait) o.estimatedWait = true;
    if (l.docked) o.docked = true;
    if (l.route) { o.route = l.route; o.vessel = l.vessel; }
    if (l.spell) o.spell = l.spell;
    if (l.mode === 'fly') {
      const hops = l.click.hops;
      o.via = hops.slice(0, -1).map(f => hubName(f.to));
      if (hops.every(f => Number.isFinite(f.pathId))) o.hops = hops.map(f => f.pathId);
      if (hops.some(f => f.src === 'estimated')) o.estimatedTime = true;
      Object.defineProperty(o, '_click', { value: l.click, enumerable: false, writable: true });
    }
    Object.defineProperty(o, '_key', { value: l.key, enumerable: false, writable: true });
    out.push(o);
  }
  for (const o of out) { if (o.yards !== undefined) o.yards = Math.round(o.yards); }
  return out;
}

function modeSeq(legs) {
  const s = [];
  for (const l of legs) { const m = l.mode === 'ride' ? 'walk' : l.mode; if (s[s.length - 1] !== m) s.push(m); }
  return s.join('>');
}

// Runs of consecutive fly legs (land & re-book) with the time they save against the one-click flight.
// -> [{ i, j, directSeconds, splitSeconds, saved }]  (only where the one-click route exists)
function splitRuns(res, params) {
  const runs = [];
  const legs = res.legs;
  for (let i = 0; i < legs.length; i++) {
    if (legs[i].mode !== 'fly') continue;
    let j = i;
    while (j + 1 < legs.length && legs[j + 1].mode === 'fly') j++;
    if (j > i) {
      const a = legs[i].from.hub, b = legs[j].to.hub;
      const c = a && b ? res._clicks(a).find(x => x.to === b) : null;
      if (c) {
        const splitSeconds = legs[j].arrive - legs[i].depart - params.fmInteract;
        runs.push({ i, j, directSeconds: c.seconds, splitSeconds, saved: c.seconds - splitSeconds });
      }
    }
    i = j;
  }
  return runs;
}
function tagSplits(res, params, runs) {
  for (const r of runs) {
    if (r.saved < params.flightSplitMinSave - 1e-9) continue;
    for (let k = r.i; k <= r.j; k++) {
      const l = res.legs[k];
      l.splitFlight = true; l.splitRebookAt = res.legs[r.i].to.name;
      l.directSeconds = r1(r.directSeconds); l.savedSeconds = r1(r.saved);
    }
  }
}
const r1 = v => Math.round(v * 10) / 10;
// bans for "the same trip without the land-and-rebook": no consecutive flights, and no boarding at the rebook hubs
// (otherwise a short walk away and back would count as a one-click flight)
function directBans(res, runs) {
  const keys = ['nosplit'];
  for (const r of runs) for (let k = r.i; k < r.j; k++) { const h = res.legs[k].to.hub; if (h) keys.push('fly@' + h); }
  return { modes: new Set(), keys: new Set(keys) };
}
const hasFly = res => res.legs.some(l => l.mode === 'fly');

function plan(graph, walknet, ctx) {
  const params = Object.assign({}, DEFAULT_PARAMS, (ctx && ctx.params) || {});
  const o = ctx.origin, d = ctx.dest;
  const now = ctx.now || 0;
  if (o.map === d.map && Math.hypot(o.x - d.x, o.y - d.y) < 1) return { best: { arrive: now, seconds: 0, legs: [] }, alternatives: [] };
  let best = search(graph, walknet, ctx, params, null);
  if (!best) return { best: null, alternatives: [] };
  delete best.raw;
  // split tickets: keep a land-and-rebook only where it beats the one-click flight by flightSplitMinSave
  let directAlt = null;
  if (ctx.allowSplitFlights !== false) {
    let runs = splitRuns(best, params);
    if (runs.some(r => r.saved < params.flightSplitMinSave - 1e-9)) {
      const ns = search(graph, walknet, ctx, params, directBans(best, runs.filter(r => r.saved < params.flightSplitMinSave - 1e-9)));
      if (ns && ns.arrive - best.arrive < params.flightSplitMinSave) { delete ns.raw; best = ns; runs = []; }
    }
    tagSplits(best, params, runs);
    if (best.legs.some(l => l.splitFlight)) {
      const bans = directBans(best, runs.filter(r => r.saved >= params.flightSplitMinSave - 1e-9));
      const d = search(graph, walknet, ctx, params, bans);
      if (d && hasFly(d)) { delete d.raw; d.banned = Array.from(bans.keys); d.splitAlternative = 'direct'; directAlt = d; best.splitAlternative = 'split'; }
    }
  }
  const alternatives = [];
  if (directAlt) alternatives.push(directAlt);
  const seen = new Set([modeSeq(best.legs)]);
  const nonGround = best.legs.filter(l => NON_GROUND.includes(l.mode));
  const cands = [];
  if (nonGround.length) {
    const first = nonGround[0];
    cands.push({ modes: new Set([first.mode]), keys: new Set() });
    if (first._key) cands.push({ modes: new Set(), keys: new Set([first._key]) });
    for (const l of nonGround.slice(1)) if (l.mode !== first.mode) cands.push({ modes: new Set([l.mode]), keys: new Set() });
    const allModes = Array.from(new Set(nonGround.map(l => l.mode)));
    if (allModes.length > 1) cands.push({ modes: new Set(allModes), keys: new Set() });
    cands.push({ modes: new Set(NON_GROUND), keys: new Set() });
  }
  for (const b of cands) {
    if (alternatives.length >= 2) break;
    const alt = search(graph, walknet, ctx, params, b);
    if (!alt) continue;
    delete alt.raw;
    if (ctx.allowSplitFlights !== false) tagSplits(alt, params, splitRuns(alt, params));
    const k = modeSeq(alt.legs);
    if (seen.has(k)) continue;
    seen.add(k);
    alt.banned = Array.from(b.modes).concat(Array.from(b.keys));
    alternatives.push(alt);
  }
  if (directAlt) alternatives.shift();
  alternatives.sort((a, b) => a.arrive - b.arrive);
  if (directAlt) alternatives.unshift(directAlt);
  return { best, alternatives };
}

module.exports = { plan, DEFAULT_PARAMS, nextDeparture, rideSeconds, modeSeq, sideOf };
