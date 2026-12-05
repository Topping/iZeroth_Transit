#!/usr/bin/env node
'use strict';
// route.js - print a Transit itinerary.
//
//   node tools\route.js --faction horde --from "Orgrimmar" --to "Gadgetzan" --mounted 11.2
//
// Places: a name (flight master, dock, portal, inn or teleport landing; "Orgrimmar", "Gadgetzan",
//         "Menethil Harbor (boat to Theramore", "inn:Undercity") or coordinates "map:x,y" (UnitPosition frame).
// Flags:  --faction alliance|horde      --from P --to P
//         --run 7 --mounted 11.2 --form 9.8     speeds (yd/s)
//         --known all|none|23,25,77      known flight masters (taxi node ids; default all)
//         --hearth P [--hearth-ready S]  hearthstone point, ready S seconds from now (default 0)
//         --teleport SPELL[:S]           class teleport by spell id or name, ready in S s (repeatable)
//         --class DRUID                  class (druid-only flight masters)
//         --now T                        clock (default 0)
//         --epoch KEY=E[:ACC]            transport epoch (repeatable); --epochs-all E[:ACC] for every route
//         --param name=value             router parameter override (repeatable)
//         --json                         raw JSON

const fs = require('fs');
const path = require('path');
const { plan, sideOf } = require('./lib/router');

function loadData(dir) {
  dir = dir || path.join(__dirname, 'out');
  return { graph: JSON.parse(fs.readFileSync(path.join(dir, 'graph.json'), 'utf8')), walknet: JSON.parse(fs.readFileSync(path.join(dir, 'walknet.json'), 'utf8')) };
}

function parseArgs(argv) {
  const a = { teleport: [], epoch: [], param: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith('--')) throw new Error('unexpected argument ' + k);
    const name = k.slice(2);
    if (name === 'json') { a.json = true; continue; }
    const v = argv[++i];
    if (v === undefined) throw new Error('missing value for ' + k);
    if (Array.isArray(a[name])) a[name].push(v); else a[name] = v;
  }
  return a;
}

const norm = s => String(s || '').toLowerCase().replace(/^the\s+/, '').replace(/[^a-z0-9:]+/g, ' ').trim();

// name or "map:x,y" -> {name, map, x, y}
function resolvePlace(graph, text, side) {
  const m = /^\s*(\d+)\s*:\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*$/.exec(text);
  if (m) return { name: `${m[1]}:${m[2]},${m[3]}`, map: Number(m[1]), x: Number(m[2]), y: Number(m[3]) };
  let q = norm(text), only = null;
  const im = /^inn:\s*(.*)$/.exec(q);
  if (im) { q = im[1]; only = 'inn'; }
  const cands = [];
  if (only !== 'inn') for (const h of graph.hubs) cands.push({ name: h.name, map: h.map, x: h.x, y: h.y, ok: (h.faction & side) !== 0, rank: h.kind === 'fp' ? 0 : h.kind === 'dock' ? 1 : 2 });
  for (const i of graph.inns) cands.push({ name: 'Inn: ' + i.name, map: i.map, x: i.x, y: i.y, ok: true, rank: only === 'inn' ? -1 : 3, key: i.name });
  if (only !== 'inn') for (const t of graph.teleports) if (t.to) cands.push({ name: t.to.name, map: t.to.map, x: t.to.x, y: t.to.y, ok: (t.faction & side) !== 0, rank: 4 });
  const score = c => {
    const raw = c.key || c.name, n = norm(raw), town = norm(raw.split(/[,(]/)[0]);
    if (town === q || n === q) return 0;
    if (n.startsWith(q)) return 1;
    if (n.includes(q)) return 2;
    return null;
  };
  const hits = cands.map(c => ({ c, s: score(c) })).filter(e => e.s !== null)
    .sort((a, b) => a.s - b.s || (b.c.ok - a.c.ok) || a.c.rank - b.c.rank || (a.c.name < b.c.name ? -1 : 1));
  if (!hits.length) throw new Error(`no place matches "${text}"`);
  const c = hits[0].c;
  return { name: c.name, map: c.map, x: c.x, y: c.y };
}

function mmss(s) {
  const neg = s < 0; s = Math.abs(Math.round(s));
  const h = Math.floor(s / 3600), mi = Math.floor((s % 3600) / 60), se = s % 60;
  const body = (h ? h + ':' + String(mi).padStart(2, '0') : String(mi).padStart(2, '0')) + ':' + String(se).padStart(2, '0');
  return (neg ? '-' : '') + body;
}

function describe(it, now, title) {
  const lines = [`${title}: ${mmss(it.seconds)} total (arrive at T+${Math.round(it.seconds)} s)`];
  it.legs.forEach((l, i) => {
    let s = `  ${String(i + 1).padStart(2)}. ${mmss(l.depart - now)}-${mmss(l.arrive - now)}  ${l.mode.padEnd(8)} ${l.from.name} -> ${l.to.name}`;
    const extra = [];
    if (l.yards !== undefined) extra.push(`${l.yards} yd`);
    if (l.via && l.via.length) extra.push('via ' + l.via.join(', '));
    if (l.vessel) extra.push(l.vessel);
    if (l.wait !== undefined && l.wait > 0.05) extra.push('wait ' + mmss(l.wait));
    if (l.docked) extra.push('docked now');
    if (l.estimatedWait) extra.push('NO EPOCH: wait assumed period/2');
    if (l.tight) extra.push(`TIGHT: previous departure missed by margin ${l.margin.toFixed(1)} s < acc`);
    if (l.estimatedTime) extra.push('flight time estimated');
    if (extra.length) s += '  [' + extra.join('; ') + ']';
    lines.push(s);
  });
  return lines.join('\n');
}

function buildCtx(graph, a) {
  if (!a.faction) throw new Error('--faction is required');
  const side = sideOf(a.faction);
  const now = a.now !== undefined ? Number(a.now) : 0;
  const ctx = {
    faction: side, now,
    origin: resolvePlace(graph, a.from, side), dest: resolvePlace(graph, a.to, side),
    speeds: { run: Number(a.run || 7.0), mounted: a.mounted ? Number(a.mounted) : null, form: a.form ? Number(a.form) : null },
    knownTaxi: 'all', hearth: null, teleports: [], epochs: {}, params: {},
  };
  if (a.class) ctx.class = a.class.toUpperCase();
  if (a.known && a.known !== 'all') ctx.knownTaxi = new Set(a.known === 'none' ? [] : a.known.split(',').map(Number));
  if (a.hearth) ctx.hearth = Object.assign(resolvePlace(graph, a.hearth.includes(':') || /^inn/i.test(a.hearth) ? a.hearth : 'inn:' + a.hearth, side), { readyAt: now + Number(a['hearth-ready'] || 0) });
  for (const t of a.teleport) {
    const [k, r] = t.split(/:(?=[\d.]+$)/);
    const tp = graph.teleports.find(x => String(x.spell) === k || norm(x.name) === norm(k) || norm(x.name).includes(norm(k)));
    if (!tp) throw new Error('unknown teleport ' + k);
    ctx.teleports.push({ spell: tp.spell, readyAt: now + Number(r || 0) });
  }
  if (a['epochs-all']) { const [e, acc] = a['epochs-all'].split(':').map(Number); for (const r of graph.transports) ctx.epochs[r.key] = { e, acc: acc || 0 }; }
  for (const s of a.epoch) { const m = /^(\w+)=(-?[\d.]+)(?::([\d.]+))?$/.exec(s); if (!m) throw new Error('bad --epoch ' + s); ctx.epochs[m[1]] = { e: Number(m[2]), acc: Number(m[3] || 0) }; }
  for (const s of a.param) { const [k, v] = s.split('='); ctx.params[k] = Number(v); }
  return ctx;
}

function main() {
  const a = parseArgs(process.argv.slice(2));
  const { graph, walknet } = loadData(a.data);
  const ctx = buildCtx(graph, a);
  const res = plan(graph, walknet, ctx);
  if (a.json) { console.log(JSON.stringify(res, null, 1)); return; }
  console.log(`From ${ctx.origin.name} (${ctx.origin.map}: ${ctx.origin.x}, ${ctx.origin.y})  to  ${ctx.dest.name} (${ctx.dest.map}: ${ctx.dest.x}, ${ctx.dest.y})`);
  if (!res.best) { console.log('No itinerary found.'); process.exitCode = 1; return; }
  console.log(describe(res.best, ctx.now, 'Best'));
  res.alternatives.forEach((alt, i) => console.log(describe(alt, ctx.now, `Alternative ${i + 1} (without ${alt.banned.join(', ')})`)));
}

if (require.main === module) {
  try { main(); } catch (e) { console.error('route.js: ' + e.message); process.exitCode = 2; }
}

module.exports = { resolvePlace, buildCtx, loadData, describe, mmss };
