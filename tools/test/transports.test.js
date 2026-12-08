'use strict';
// transports.test.js - tools/lib/transports.js against the real DB2 CSVs (tools/data/db2, build pinned in
// tools/data/transport-ids.json); those compiler tests skip when the gitignored CSV directory is absent.
// The committed Data/Routes.lua (what Core/Clock.lua ships with) is checked structurally on every run, CI included.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const T = require('../lib/transports.js');
const { readTable } = require('../lib/db2.js');
const { newState } = require('./lua-harness.js');
const loader = require('./graph-loader.js');

const DB2 = path.join(__dirname, '..', 'data', 'db2');
const IDS_PATH = path.join(__dirname, '..', 'data', 'transport-ids.json');
const IDS = JSON.parse(fs.readFileSync(IDS_PATH, 'utf8'));
const BUILD = '1.60.1.71309';
const HAVE_DB2 = ['TaxiPathNode', 'TransportAnimation', 'AreaTrigger'].every(t => fs.existsSync(path.join(DB2, t + '.csv')));
const skip = HAVE_DB2 ? false : 'tools/data/db2 CSVs not present';
const EXPECTED_KEYS = ['MH_TH', 'MH_AU', 'RT_AU', 'SW_AU', 'RG_TA', 'RA_BB', 'FM_FC', 'OG_UC', 'OG_GG', 'UC_GG', 'ZI_MU', 'ZI_DA', 'TRAM_N', 'TRAM_S'];

let OUT, PN, ANIM;
function compiled() {
  if (!OUT) {
    OUT = T.compileTransports({ db2Dir: DB2, transportIdsPath: IDS_PATH, db2Build: BUILD });
    PN = readTable(DB2, 'TaxiPathNode');
    ANIM = readTable(DB2, 'TransportAnimation');
  }
  return OUT;
}
const SPLINE_SPEED_SLACK = 1.75;
const mod = (a, p) => ((a % p) + p) % p;
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

// Fastest the vessel can move between two samples (yards per second), from the DB2 source itself.
function maxSpeed(key) {
  const def = IDS.routes[key];
  if (def.kind !== 'tram') return def.moveSpeed || T.DEFAULT_MOVE_SPEED;
  const fr = ANIM.filter(r => +r.TransportID === def.transportId).map(r => ({ t: +r.TimeIndex / 1000, y: +r.Pos_1, x: +r.Pos_0 })).sort((a, b) => a.t - b.t);
  let v = 0;
  for (let i = 1; i < fr.length; i++) if (fr[i].t > fr[i - 1].t) v = Math.max(v, Math.hypot(fr[i].x - fr[i - 1].x, fr[i].y - fr[i - 1].y) / (fr[i].t - fr[i - 1].t));
  return v;
}

// Dwell seconds straight from DB2: sum of Delay over the dock's stop nodes / stationary keyframe run length.
function db2Dwell(key, dockIndex) {
  const def = IDS.routes[key], dk = def.docks[dockIndex];
  if (def.kind !== 'tram') {
    return [].concat(dk.stopNodeIndex).reduce((s, idx) => {
      const row = PN.find(r => +r.PathID === def.pathId && +r.NodeIndex === idx);
      assert.ok(row, `${key}: node ${idx}`);
      assert.ok(+row.Flags & 2, `${key}: node ${idx} has the STOP flag`);
      return s + Number(row.Delay);
    }, 0);
  }
  const fr = ANIM.filter(r => +r.TransportID === def.transportId).map(r => ({ t: +r.TimeIndex, y: +r.Pos_1 })).sort((a, b) => a.t - b.t);
  const P = fr[fr.length - 1].t;
  let i = fr.findIndex(f => f.t === dk.timeIndex);
  assert.ok(i >= 0, `${key}: keyframe at ${dk.timeIndex}`);
  const y0 = fr[i].y;
  let end = dk.timeIndex, wrapped = 0;
  for (;;) {
    let j = i + 1;
    if (j >= fr.length) { j = 0; wrapped = P; while (j + 1 < fr.length && fr[j].t === fr[0].t) j++; }
    if (Math.abs(fr[j].y - y0) > 0.05) break;
    end = fr[j].t + wrapped;
    if (j === i || end - dk.timeIndex > P) break;
    i = j;
  }
  return (end - dk.timeIndex) / 1000;
}

test('compiles all 14 transport routes from DB2 ' + BUILD, { skip }, () => {
  const out = compiled();
  assert.equal(out.routes.schema, 2);
  assert.equal(out.routes.db2Build, BUILD);
  assert.deepEqual(Object.keys(out.routes.routes).sort(), [...EXPECTED_KEYS].sort());
  assert.deepEqual(out.transports.map(t => t.key).sort(), [...EXPECTED_KEYS].sort());
  assert.equal(out.report.length, 14);
});

test('rejects a db2Build that does not match transport-ids.json', { skip }, () => {
  assert.throws(() => T.compileTransports({ db2Dir: DB2, transportIdsPath: IDS_PATH, db2Build: '1.60.1.1' }), /db2Build/);
});

test('TransitRoutes Lua parses and runs in fengari and round-trips', { skip }, () => {
  const out = compiled();
  const src = T.formatRoutesLua(out.routes);
  assert.match(src, /^-- /);
  assert.ok(!/tripview|clockq|AzerothTripview/i.test(src), 'no third-party field names');
  const L = newState();
  L.exec(src, '=Routes.lua');
  assert.equal(L.json('TransitRoutes.schema'), 2);
  assert.equal(L.json('TransitRoutes.db2Build'), BUILD);
  const keys = L.json('(function() local t = {} for k in pairs(TransitRoutes.routes) do t[#t + 1] = k end table.sort(t) return t end)()');
  assert.deepEqual(keys, [...EXPECTED_KEYS].sort());
  for (const k of EXPECTED_KEYS) {
    const r = out.routes.routes[k];
    assert.equal(L.json(`TransitRoutes.routes.${k}.count`), r.count);
    assert.equal(L.json(`TransitRoutes.routes.${k}.period`), r.period);
    assert.equal(L.json(`TransitRoutes.routes.${k}.dx`), r.dx);
    assert.deepEqual(L.json(`TransitRoutes.routes.${k}.mapRuns`), r.mapRuns);
    assert.deepEqual(L.json(`TransitRoutes.routes.${k}.docks`), r.docks);
    for (const m of Object.keys(r.bounds)) assert.deepEqual(L.json(`TransitRoutes.routes.${k}.bounds[${m}]`), r.bounds[m]);
    if (r.jumps) assert.deepEqual(L.json(`TransitRoutes.routes.${k}.jumps`), r.jumps);
    else assert.equal(L.json(`TransitRoutes.routes.${k}.jumps`), null);
  }
});

for (const key of EXPECTED_KEYS) {
  test(`${key}: period, docks, dwell, continuity, wrap, bounds, mapRuns, jumps`, { skip }, () => {
    const out = compiled();
    const r = out.routes.routes[key];
    const def = IDS.routes[key];
    const P = r.period, step = r.step;
    assert.equal(step, 1);
    assert.ok(Number.isFinite(P) && P > 0, 'period');
    assert.equal(r.count, Math.ceil(P / step));
    const s = T.decodeRoute(r);
    assert.equal(s.length, r.count);
    assert.equal(r.dx.split(',').length, r.count);
    assert.equal(r.dy.split(',').length, r.count);

    // Docks: aligned with transport-ids, phase 0 = dock 1 arrival, loop order, DB2 dwell.
    assert.equal(r.docks.length, def.docks.length);
    assert.equal(r.docks[0].arrive, 0);
    let prev = -1;
    r.docks.forEach((d, i) => {
      // "Zephyr Isle" is the pre-Wave-2 spelling still in Data/Routes.lua until the wave-convergence rebuild; drop this allowance then
      assert.ok(d.place === def.docks[i].place || (d.place === 'Zephyr Isle' && def.docks[i].place === 'Zephras Isle (Valanaar Skydocks)'), d.place);
      assert.ok(d.arrive >= 0 && d.arrive < P && d.depart >= 0 && d.depart < P, `dock ${i + 1} in [0, P)`);
      assert.ok(d.arrive > prev, 'loop order');
      prev = d.arrive;
      const dwell = mod(d.depart - d.arrive, P);
      assert.ok(Math.abs(dwell - db2Dwell(key, i)) < 0.002, `dock ${i + 1} dwell ${dwell} vs DB2 ${db2Dwell(key, i)}`);
      // Every sample inside the dwell sits on the dock.
      for (let k = Math.ceil(d.arrive); mod(k - d.arrive, P) <= dwell && k < d.arrive + dwell + 1e-9; k++) {
        const q = s[mod(k, r.count)];
        assert.equal(q.map, d.map);
        assert.ok(dist(q, d) < 0.25, `${key} sample ${k} at dock ${i + 1}: ${dist(q, d).toFixed(2)} yd`);
      }
    });
    // Dock windows do not overlap.
    for (let i = 0; i < r.docks.length; i++) {
      const a = r.docks[i], b = r.docks[(i + 1) % r.docks.length];
      if (r.docks.length > 1) assert.ok(mod(b.arrive - a.arrive, P) >= mod(a.depart - a.arrive, P), 'dwells disjoint');
    }

    // mapRuns
    const mr = r.mapRuns;
    assert.equal(mr.length % 2, 0);
    assert.equal(mr[0], 0);
    for (let i = 2; i < mr.length; i += 2) { assert.ok(mr[i] > mr[i - 2] && mr[i] < r.count); assert.notEqual(mr[i + 1], mr[i - 1]); }

    // Continuity: no step faster than the DB2 vessel speed unless it is a declared jump; jumps are real.
    const jumps = new Set(r.jumps || []);
    if (r.jumps) {
      assert.ok(r.jumps.length > 0);
      for (const j of r.jumps) assert.ok(Number.isInteger(j) && j >= 0 && j < r.count);
      assert.deepEqual([...r.jumps].sort((a, b) => a - b), r.jumps);
    }
    // Boats/zeppelins: inside a curve segment the parameter advances linearly with arc length measured on the
    // segment as a whole, so uneven node spacing makes the drawn point run up to ~1.6x cruise speed locally.
    // Real discontinuities (teleports, continent changes) are hundreds of yards and still stand out.
    const vmax = maxSpeed(key) * (def.kind === 'tram' ? 1 : SPLINE_SPEED_SLACK);
    for (let k = 0; k < r.count; k++) {
      const a = s[k], b = s[(k + 1) % r.count];
      const dt = k + 1 < r.count ? step : P - (r.count - 1) * step; // wrap: the last interval is shorter
      const lim = vmax * dt + 0.3;
      if (jumps.has(k)) {
        assert.ok(a.map !== b.map || dist(a, b) > lim, `${key} jump ${k} is not a discontinuity`);
      } else {
        assert.equal(a.map, b.map, `${key} map change at ${k} without a jump`);
        assert.ok(dist(a, b) <= lim, `${key} step ${k} -> ${(k + 1) % r.count}: ${dist(a, b).toFixed(1)} yd > ${lim.toFixed(1)}`);
      }
    }
    // Every mapRuns boundary is preceded by a jump.
    for (let i = 2; i < mr.length; i += 2) assert.ok(jumps.has(mr[i] - 1), `mapRun at ${mr[i]} has a jump`);
    if (mr.length > 2 && mr[mr.length - 1] !== mr[1]) assert.ok(jumps.has(r.count - 1), 'continent change over the wrap');

    // Bounds: one box per map used, strictly containing every sample.
    const used = [...new Set(s.map(q => q.map))].sort((a, b) => a - b);
    assert.deepEqual(Object.keys(r.bounds).map(Number).sort((a, b) => a - b), used);
    for (const q of s) {
      const b = r.bounds[q.map];
      assert.ok(b[0] < b[1] && b[2] < b[3]);
      assert.ok(q.x > b[0] && q.x < b[1] && q.y > b[2] && q.y < b[3], `${key} sample outside bounds`);
    }
    for (const d of r.docks) { const b = r.bounds[d.map]; assert.ok(d.x > b[0] && d.x < b[1] && d.y > b[2] && d.y < b[3]); }

    // Boats / zeppelins: dock coordinates are the DB2 stop node position.
    if (def.kind !== 'tram') {
      r.docks.forEach((d, i) => {
        const idx = [].concat(def.docks[i].stopNodeIndex)[0];
        const row = PN.find(x => +x.PathID === def.pathId && +x.NodeIndex === idx);
        assert.equal(+row.ContinentID, d.map);
        assert.ok(Math.hypot(+row.Loc_0 - d.x, +row.Loc_1 - d.y) < 0.1, `${key} dock ${i + 1} at node ${idx}`);
      });
    }
  });
}

test('Graph transports and dock hubs keep the consumer contract', { skip }, () => {
  const out = compiled();
  const hubIds = new Set(out.hubs.map(h => h.id));
  for (const t of out.transports) {
    const def = IDS.routes[t.key], r = out.routes.routes[t.key];
    assert.equal(t.kind, { boat: 'boat', zep: 'zeppelin', tram: 'tram' }[def.kind]);
    assert.equal(t.faction, def.faction);
    assert.equal(t.vessel, def.vessel);
    assert.equal(t.period, r.period);
    assert.equal(t.twin, def.twin);
    assert.equal(t.docks.length, r.docks.length);
    t.docks.forEach((d, i) => {
      assert.deepEqual(Object.keys(d).sort(), ['arrive', 'depart', 'hub']);
      assert.equal(d.hub, def.docks[i].hub);
      assert.equal(d.arrive, r.docks[i].arrive);
      assert.equal(d.depart, r.docks[i].depart);
      assert.ok(hubIds.has(d.hub));
    });
  }
  for (const h of out.hubs) {
    const r = out.routes.routes[h.route], d = r.docks[h.dock - 1];
    assert.equal(h.kind, 'dock');
    const pier = IDS.routes[h.route].docks[h.dock - 1].pier;   // walkable landing override (hub only; Routes.lua keeps the vessel stop)
    assert.equal(h.map, pier && pier.map !== undefined ? pier.map : d.map);
    const at = pier ? { x: pier.x, y: pier.y } : d;
    assert.ok(Math.hypot(h.x - at.x, h.y - at.y) < 0.11);
    if (pier) assert.ok(Math.hypot(h.x - d.x, h.y - d.y) < 25, h.id + ' pier stays next to the stop node');
  }
});

test('Deeprun Tram twins: same timetable, opposite directions, ends match the AreaTrigger stations', () => {
  // DB2 compile when the CSVs are present, else the committed Data/Routes.lua + Data/Graph.lua
  const out = HAVE_DB2 ? compiled() : { routes: committedRoutes(), transports: loader.graph.transports };
  const N = out.routes.routes.TRAM_N, S = out.routes.routes.TRAM_S;
  assert.equal(N.period, 143.333);
  assert.equal(S.period, N.period);
  assert.deepEqual(N.docks.map(d => [d.arrive, d.depart]), S.docks.map(d => [d.arrive, d.depart]));
  assert.equal(N.docks[0].place, S.docks[1].place);
  assert.equal(N.docks[1].place, S.docks[0].place);
  const sN = T.decodeRoute(N), sS = T.decodeRoute(S);
  assert.ok(sN.every(q => q.map === 369) && sS.every(q => q.map === 369));
  // While moving, the trains head in opposite directions along the track (y).
  const k = Math.round((N.docks[0].depart + N.docks[1].arrive) / 2);
  assert.ok(Math.sign(sN[k + 1].y - sN[k].y) === -Math.sign(sS[k + 1].y - sS[k].y));
  // Stormwind end y ~ 2490 (AreaTrigger 2171), Ironforge end y ~ 10 (AreaTrigger 2166) on map 369.
  for (const r of [N, S]) for (const d of r.docks) {
    const want = /Stormwind/.test(d.place) ? 2490.9 : 10.5;
    assert.ok(Math.abs(d.y - want) < 5, `${d.place} y ${d.y}`);
  }
  const twins = out.transports.filter(t => t.kind === 'tram');
  assert.deepEqual(twins.map(t => [t.key, t.twin]).sort(), [['TRAM_N', 'TRAM_S'], ['TRAM_S', 'TRAM_N']]);
});

// ---- committed Data/Routes.lua: always runs (no DB2 needed) ------------------------------------------------
// luasv maps a table keyed exactly 1..n to a JS array, so bounds = { [1] = box } comes back as [box]: re-key it.
function committedRoutes() {
  const R = structuredClone(loader.loadLuaGlobal('Data/Routes.lua', 'TransitRoutes'));
  for (const r of Object.values(R.routes)) {
    if (Array.isArray(r.bounds)) r.bounds = Object.fromEntries(r.bounds.map((b, i) => [String(i + 1), b]));
  }
  return R;
}
const TRAM_MAX_SPEED = 60; // yd/s: no TransportAnimation without DB2; the real tram tops out well below this

test('committed Data/Routes.lua: schema, build, the 14 routes, and identical data in fengari', () => {
  const R = committedRoutes();
  assert.equal(R.schema, 2);
  assert.equal(R.db2Build, BUILD);
  assert.equal(IDS.db2Build, BUILD);
  assert.deepEqual(Object.keys(R.routes).sort(), [...EXPECTED_KEYS].sort());
  const src = fs.readFileSync(path.join(loader.ROOT, 'Data', 'Routes.lua'), 'utf8');
  assert.ok(!/tripview|clockq|AzerothTripview/i.test(src), 'no third-party field names');
  const L = newState();
  L.exec(src, '@Data/Routes.lua');
  assert.equal(L.json('TransitRoutes.schema'), 2);
  for (const k of EXPECTED_KEYS) {
    const r = R.routes[k];
    assert.equal(L.json(`TransitRoutes.routes.${k}.count`), r.count, k);
    assert.equal(L.json(`TransitRoutes.routes.${k}.period`), r.period, k);
    assert.equal(L.json(`TransitRoutes.routes.${k}.dx`), r.dx, k);
    assert.deepEqual(L.json(`TransitRoutes.routes.${k}.docks`), r.docks, k);
    for (const m of Object.keys(r.bounds)) assert.deepEqual(L.json(`TransitRoutes.routes.${k}.bounds[${m}]`), r.bounds[m], k);
  }
});

for (const key of EXPECTED_KEYS) {
  test(`committed Data/Routes.lua ${key}: samples, docks, mapRuns, jumps, bounds, speed`, () => {
    const r = committedRoutes().routes[key];
    const def = IDS.routes[key];
    const P = r.period;
    assert.equal(r.step, 1);
    assert.ok(Number.isFinite(P) && P > 0, 'period');
    if (def.kind === 'tram') assert.ok(P > 100 && P < 200, `${key} period ${P}`);
    else assert.ok(P > 150 && P < 700, `${key} period ${P}`);
    assert.equal(r.count, Math.ceil(P / r.step));
    assert.equal(r.dx.split(',').length, r.count);
    assert.equal(r.dy.split(',').length, r.count);
    const s = T.decodeRoute(r);
    assert.equal(s.length, r.count);
    for (const q of s) assert.ok(Number.isFinite(q.x) && Number.isFinite(q.y) && Number.isInteger(q.map), `${key} bad sample`);

    // docks: aligned with transport-ids.json, phase 0 = dock 1 arrival, loop order, disjoint dwells, on the dock
    assert.equal(r.docks.length, def.docks.length);
    assert.equal(r.docks[0].arrive, 0);
    let prev = -1;
    r.docks.forEach((d, i) => {
      assert.deepEqual(Object.keys(d).sort(), ['arrive', 'depart', 'map', 'place', 'x', 'y']);
      // "Zephyr Isle" is the pre-Wave-2 spelling still in Data/Routes.lua until the wave-convergence rebuild; drop this allowance then
      assert.ok(d.place === def.docks[i].place || (d.place === 'Zephyr Isle' && def.docks[i].place === 'Zephras Isle (Valanaar Skydocks)'), d.place);
      assert.ok(d.arrive >= 0 && d.arrive < P && d.depart >= 0 && d.depart < P, `dock ${i + 1} in [0, P)`);
      assert.ok(d.arrive > prev, 'loop order');
      prev = d.arrive;
      const dwell = mod(d.depart - d.arrive, P);
      assert.ok(dwell > 0 && dwell <= 60.001, `dock ${i + 1} dwell ${dwell}`);
      for (let k = Math.ceil(d.arrive); k < d.arrive + dwell + 1e-9; k++) {
        const q = s[mod(k, r.count)];
        assert.equal(q.map, d.map);
        assert.ok(dist(q, d) < 0.25, `${key} sample ${k} at dock ${i + 1}: ${dist(q, d).toFixed(2)} yd`);
      }
    });
    if (r.docks.length > 1) for (let i = 0; i < r.docks.length; i++) {
      const a = r.docks[i], b = r.docks[(i + 1) % r.docks.length];
      assert.ok(mod(b.arrive - a.arrive, P) >= mod(a.depart - a.arrive, P), 'dwells disjoint');
    }

    // mapRuns {firstSample0, map, ...}; jumps sorted, in range, and the only places the vessel may teleport
    const mr = r.mapRuns;
    assert.equal(mr.length % 2, 0);
    assert.equal(mr[0], 0);
    for (let i = 2; i < mr.length; i += 2) { assert.ok(mr[i] > mr[i - 2] && mr[i] < r.count); assert.notEqual(mr[i + 1], mr[i - 1]); }
    const jumps = new Set(r.jumps || []);
    if (r.jumps) {
      assert.ok(r.jumps.length > 0);
      for (const j of r.jumps) assert.ok(Number.isInteger(j) && j >= 0 && j < r.count);
      assert.deepEqual([...r.jumps].sort((a, b) => a - b), r.jumps);
    }
    const vmax = def.kind === 'tram' ? TRAM_MAX_SPEED : (def.moveSpeed || T.DEFAULT_MOVE_SPEED) * SPLINE_SPEED_SLACK;
    for (let k = 0; k < r.count; k++) {
      const a = s[k], b = s[(k + 1) % r.count];
      const dt = k + 1 < r.count ? r.step : P - (r.count - 1) * r.step;
      const lim = vmax * dt + 0.3;
      if (jumps.has(k)) assert.ok(a.map !== b.map || dist(a, b) > lim, `${key} jump ${k} is not a discontinuity`);
      else {
        assert.equal(a.map, b.map, `${key} map change at ${k} without a jump`);
        assert.ok(dist(a, b) <= lim, `${key} step ${k}: ${dist(a, b).toFixed(1)} yd > ${lim.toFixed(1)}`);
      }
    }
    for (let i = 2; i < mr.length; i += 2) assert.ok(jumps.has(mr[i] - 1), `mapRun at ${mr[i]} has a jump`);

    // bounds: one box per map used, strictly containing every sample and dock
    const used = [...new Set(s.map(q => q.map))].sort((a, b) => a - b);
    assert.deepEqual(Object.keys(r.bounds).map(Number).sort((a, b) => a - b), used);
    for (const q of s) {
      const b = r.bounds[q.map];
      assert.ok(b.length === 4 && b[0] < b[1] && b[2] < b[3]);
      assert.ok(q.x > b[0] && q.x < b[1] && q.y > b[2] && q.y < b[3], `${key} sample outside bounds`);
    }
    for (const d of r.docks) { const b = r.bounds[d.map]; assert.ok(d.x > b[0] && d.x < b[1] && d.y > b[2] && d.y < b[3]); }
  });
}

test('committed Data/Graph.lua transports and dock hubs agree with committed Data/Routes.lua', () => {
  const R = committedRoutes(), graph = loader.graph;
  const hubs = new Map(graph.hubs.map(h => [h.id, h]));
  assert.deepEqual(graph.transports.map(t => t.key).sort(), [...EXPECTED_KEYS].sort());
  for (const t of graph.transports) {
    const def = IDS.routes[t.key], r = R.routes[t.key];
    assert.equal(t.kind, { boat: 'boat', zep: 'zeppelin', tram: 'tram' }[def.kind]);
    assert.equal(t.faction, def.faction);
    assert.equal(t.vessel, def.vessel);
    assert.equal(t.period, r.period);
    assert.equal(t.twin, def.twin);
    assert.equal(t.docks.length, r.docks.length);
    t.docks.forEach((d, i) => {
      assert.equal(d.hub, def.docks[i].hub);
      assert.equal(d.arrive, r.docks[i].arrive);
      assert.equal(d.depart, r.docks[i].depart);
      const h = hubs.get(d.hub);
      assert.ok(h, d.hub);
      assert.equal(h.kind, 'dock');
      assert.equal(h.map, r.docks[i].map);
      // at the Routes.lua dock, or (Data/Graph.lua rebuilt with a transport-ids.json "pier") at the pier next to it
      const pier = def.docks[i].pier;
      const near = (p) => Math.hypot(h.x - p.x, h.y - p.y) < 0.11;
      assert.ok(near(r.docks[i]) || (pier && near(pier)), `${d.hub} at its Routes.lua dock or pier`);
    });
  }
});

test('committed Data/Routes.lua is byte-identical to a fresh DB2 compile', { skip }, () => {
  const src = fs.readFileSync(path.join(loader.ROOT, 'Data', 'Routes.lua'), 'utf8');
  assert.equal(T.formatRoutesLua(compiled().routes), src, 'Data/Routes.lua is stale: npm run build:data');
});

test('kinematics: trapezoid / triangle / one-sided stretches', () => {
  const v = 30, a = 1;
  const full = T.makeStretch(3000, true, true, v, a);
  assert.ok(Math.abs(full.time - (3000 / v + v / a)) < 0.001);
  assert.equal(full.distAt(0), 0);
  assert.ok(Math.abs(full.distAt(full.time) - 3000) < 1e-6);
  assert.ok(Math.abs(full.distAt(30) - 450) < 0.1, 'accelerates for v/a seconds over v^2/2a yards');
  const tri = T.makeStretch(400, true, true, v, a);
  assert.ok(Math.abs(tri.time - 2 * Math.sqrt(400 / a)) < 0.001);
  assert.ok(Math.abs(tri.distAt(tri.time / 2) - 200) < 0.5);
  const inb = T.makeStretch(1000, false, true, v, a);
  assert.ok(Math.abs(inb.time - ((1000 - 450) / v + v / a)) < 0.001);
  const outb = T.makeStretch(1000, true, false, v, a);
  assert.equal(outb.time, inb.time);
  assert.ok(Math.abs(T.makeStretch(300, false, false, v, a).time - 10) < 0.001);
  // Monotone distance.
  for (const st of [full, tri, inb, outb]) {
    let last = -1;
    for (let t = 0; t <= st.time; t += 0.25) { const d = st.distAt(t); assert.ok(d >= last - 1e-9); last = d; }
  }
});

test('spline: passes through interior nodes, ends at the leg control points', () => {
  const pts = [[0, 0, 0], [10, 0, 0], [20, 5, 0], [30, 0, 0], [40, 0, 0]];
  const sp = T.makeSpline(pts);
  assert.deepEqual(sp.at(0), pts[1]);
  assert.deepEqual(sp.at(sp.total), pts[3]);
  const mid = sp.at(sp.lengthTo(2));
  assert.ok(Math.hypot(mid[0] - 20, mid[1] - 5) < 1e-9);
  assert.ok(sp.total > 2 * Math.hypot(10, 5) - 1e-6 && sp.total < 30);
});

// The report is printed; TRANSIT_TRANSPORTS_REPORT=<file> also writes it (tests never write into the repo).
test('summary: periods and dock-to-dock times are sane (report printed / TRANSIT_TRANSPORTS_REPORT)', { skip }, () => {
  const out = compiled();
  const lines = ['route    kind  period   docks (arrive-depart)  travel s'];
  for (const rep of out.report) {
    const r = out.routes.routes[rep.key];
    if (rep.kind === 'tram') assert.ok(rep.period > 100 && rep.period < 200);
    else assert.ok(rep.period > 150 && rep.period < 700, `${rep.key} period ${rep.period}`);
    rep.legs.forEach((t, i) => {
      assert.ok(t > 10, `${rep.key} leg ${i + 1} travel ${t}`);
      const a = r.docks[i], b = r.docks[(i + 1) % r.docks.length];
      // Same map: never faster than the straight line at cruise speed.
      const jumped = (r.jumps || []).some(j => mod(j - a.depart, r.period) < mod(b.arrive - a.depart, r.period));
      if (a.map === b.map && !jumped && rep.kind !== 'tram' && r.docks.length > 1) assert.ok(t >= Math.hypot(a.x - b.x, a.y - b.y) / T.DEFAULT_MOVE_SPEED);
    });
    lines.push(`${rep.key.padEnd(8)} ${rep.kind.padEnd(5)} ${rep.period.toFixed(3).padStart(8)}  ` +
      rep.docks.map(d => `${d.place.split(/[,(]/)[0].trim()} ${d.arrive.toFixed(1)}-${d.depart.toFixed(1)}`).join(' | ') + `  [${rep.legs.map(t => t.toFixed(1)).join(' / ')}]`);
  }
  const text = lines.join('\n') + '\n';
  if (process.env.TRANSIT_TRANSPORTS_REPORT) fs.writeFileSync(process.env.TRANSIT_TRANSPORTS_REPORT, text);
  console.log(text);
});

// ---------------------------------------------------------------------------------------------------------------
// Wave 2 / Slice 2A: Zephras Isle docks and the walkable Dalaran pier (dk:ZI_DA:1).

const allDocks = () => Object.entries(IDS.routes).flatMap(([key, def]) => def.docks.map((dk, i) => ({ key, def, dk, i })));

test('transport-ids.json: the Zephras docks are spelled "Zephras Isle (Valanaar Skydocks)" (no "Zephyr")', () => {
  assert.ok(!/zephyr/i.test(fs.readFileSync(IDS_PATH, 'utf8')), 'no Zephyr misspelling anywhere in transport-ids.json');
  assert.equal(IDS.routes.ZI_MU.docks[1].hub, 'dk:ZI_MU:2');
  assert.equal(IDS.routes.ZI_DA.docks[1].hub, 'dk:ZI_DA:2');
  for (const dk of [IDS.routes.ZI_MU.docks[1], IDS.routes.ZI_DA.docks[1]]) {
    assert.equal(dk.place, 'Zephras Isle (Valanaar Skydocks)');
    assert.ok(/zephras/i.test(dk.place) && /valanaar/i.test(dk.place), 'matches searches for both words');
  }
});

test('transport-ids.json: ZI_DA is the Alliance Skycutter, Dalaran dock first, with a walkable pier override', () => {
  const r = IDS.routes.ZI_DA;
  assert.equal(r.faction, 1);
  assert.equal(r.kind, 'zep');
  assert.equal(r.docks.length, 2);
  assert.equal(r.docks[0].hub, 'dk:ZI_DA:1');
  assert.match(r.docks[0].place, /Dalaran/);
  const p = r.docks[0].pier;
  assert.ok(p && Number.isFinite(p.x) && Number.isFinite(p.y), 'dk:ZI_DA:1 has a pier');
  // the raw stop node (544.8, 424.2, z 107) sits on a roof layer the nav pack cannot walk to; the pier is ground level next to it
  assert.ok(Math.hypot(p.x - 544.8, p.y - 424.2) < 10, 'pier is within a few yards of the stop node');
  assert.ok(p.map === undefined || p.map === 0, 'pier stays on Eastern Kingdoms');
});

test('transport-ids.json: every pier override is well-formed', () => {
  for (const { dk } of allDocks()) {
    if (dk.pier === undefined) continue;
    assert.ok(Number.isFinite(dk.pier.x) && Number.isFinite(dk.pier.y), dk.hub);
    assert.ok(dk.pier.map === undefined || Number.isInteger(dk.pier.map), dk.hub);
  }
});

test('compiled dock hubs: dk:ZI_DA:1 uses the pier, the Routes dock keeps the vessel stop node', { skip }, () => {
  const out = compiled();
  const hub = out.hubs.find(h => h.id === 'dk:ZI_DA:1');
  assert.equal(hub.map, 0);
  assert.deepEqual([hub.x, hub.y], [IDS.routes.ZI_DA.docks[0].pier.x, IDS.routes.ZI_DA.docks[0].pier.y]);
  assert.equal(hub.faction, 1);
  assert.equal(hub.route, 'ZI_DA');
  const rd = out.routes.routes.ZI_DA.docks[0];
  assert.ok(Math.hypot(rd.x - 544.8, rd.y - 424.2) < 0.2, 'Core/Clock.lua still sees the vessel at the TaxiPathNode');
  for (const id of ['dk:ZI_MU:2', 'dk:ZI_DA:2']) {
    const z = out.hubs.find(h => h.id === id);
    assert.equal(z.map, 2991, id);
    assert.equal(z.name, 'Zephras Isle (Valanaar Skydocks)', id);
  }
});

// FindMany on the committed EK pack through Core/NavEngine.lua: the Dalaran pier is on the main walkable component
// (Stormwind reaches it), so hub-matrix.js gives dk:ZI_DA:1 walk edges and FindMany no longer marks it UNREACHABLE.
const EK_DIR = path.join(__dirname, '..', '..', 'iZeroth_Transit_Nav_EK');
test('dk:ZI_DA:1 pier snaps onto the main walkable component of the committed Eastern Kingdoms nav pack', { skip: fs.existsSync(path.join(EK_DIR, 'Map0.lua')) ? false : 'nav pack absent' }, () => {
  const { installEncoding } = require('./lua-harness.js');
  const pier = IDS.routes.ZI_DA.docks[0].pier;
  const h = installEncoding(newState());
  h.exec('Transit = {}; WS = Transit');
  h.file('Core/Heap.lua');
  h.file('Core/NavEngine.lua');
  h.exec('TransitNavPacks = TransitNavPacks or {}');
  for (const f of fs.readFileSync(path.join(EK_DIR, 'iZeroth_Transit_Nav_EK.toc'), 'utf8').split(/\r?\n/).map(x => x.trim()).filter(x => x && !x.startsWith('#'))) h.file('iZeroth_Transit_Nav_EK/' + f);
  h.exec(`__r = nil
    Transit.NavEngine.FindMany(0, {x=-8832.8,y=478.6}, {{x=${pier.x},y=${pier.y}}}, function(c, w, j) __r = { y = j and j.yards and j.yards[1] } end, { profile = "Alliance", preferRoads = true, allowDrops = true })
    for i = 1, 10000000 do if not Transit.NavEngine.Step(50) then break end end`);
  const yards = h.json('__r').y;
  assert.ok(Number.isFinite(yards) && yards > 500 && yards < 12000, 'Stormwind -> Dalaran pier walks ' + yards + ' yd');
});
