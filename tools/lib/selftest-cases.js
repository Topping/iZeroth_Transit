'use strict';
// selftest-cases.js - the fixed planner cases behind Data/SelfTest.lua (`/ws selftest` in game) and
// tools/test/lua-run.test.js. Each case is a plain ctx (no Sets, no nulls) so it can be written to Lua as is:
//   knownTaxi: 'all' or an array of taxi node ids; hearth / epochs / class only when set.
// expected() runs the JS planner on a case and returns what the Lua port must reproduce.

const { plan, modeSeq } = require('./router');

const MOUNT = { run: 7.0, mounted: 11.2 };
const RUN = { run: 7.0 };

function caseList(graph) {
  const hubById = new Map(graph.hubs.map(h => [h.id, h]));
  const at = (id, dx, dy) => {
    const h = hubById.get(id);
    if (!h) throw new Error('selftest: no hub ' + id);
    return { name: h.name, map: h.map, x: Math.round((h.x + (dx || 0)) * 10) / 10, y: Math.round((h.y + (dy || 0)) * 10) / 10 };
  };
  const inn = re => {
    const i = graph.inns.find(x => re.test(x.name));
    if (!i) throw new Error('selftest: no inn ' + re);
    return { name: 'Inn: ' + i.name, map: i.map, x: i.x, y: i.y };
  };
  const allEpochs = (e, acc) => { const o = {}; for (const t of graph.transports) o[t.key] = { e, acc }; return o; };
  const base = o => Object.assign({ now: 1000, speeds: MOUNT, knownTaxi: 'all', teleports: [] }, o);
  const og = inn(/Orgrimmar/), sw = inn(/Stormwind/);
  return [
    { id: 'horde-flight', note: 'Orgrimmar FP to Gadgetzan FP, all flight masters known', ctx: base({ faction: 'Horde', origin: at('fp23'), dest: at('fp40') }) },
    { id: 'horde-flight-known', note: 'the same, knowing only Orgrimmar, Crossroads and Gadgetzan', ctx: base({ faction: 'Horde', origin: at('fp23'), dest: at('fp40'), knownTaxi: [23, 25, 40] }) },
    { id: 'horde-zeppelin-epoch', note: 'Orgrimmar to Undercity, zeppelin with an epoch', ctx: base({ faction: 'Horde', now: 1050, origin: at('fp23'), dest: at('fp11'), epochs: { OG_UC: { e: 1000, acc: 2 } } }) },
    { id: 'horde-zeppelin-noepoch', note: 'Orgrimmar to Undercity, no epoch (wait = period / 2)', ctx: base({ faction: 'Horde', now: 1050, origin: at('fp23'), dest: at('fp11') }) },
    { id: 'horde-tight', note: 'at the Orgrimmar zeppelin 3 s before it leaves, uncertainty 5 s: the next one', ctx: base({ faction: 'Horde', now: 106.775, origin: at('dk:OG_UC:1'), dest: at('dk:OG_UC:2'), epochs: { OG_UC: { e: 0, acc: 5 } } }) },
    { id: 'horde-hearth', note: 'Gadgetzan to the Orgrimmar inn, hearthstone bound there and ready', ctx: base({ faction: 'Horde', now: 100, origin: at('fp40'), dest: { name: og.name, map: og.map, x: og.x, y: og.y }, hearth: { name: og.name, map: og.map, x: og.x, y: og.y, readyAt: 50 } }) },
    { id: 'horde-teleport', note: 'mage in Gadgetzan to Orgrimmar, Teleport: Orgrimmar ready', ctx: base({ faction: 'Horde', class: 'MAGE', origin: at('fp40'), dest: { name: 'Orgrimmar', map: 1, x: 1469.9, y: -4221.5 }, teleports: [{ spell: 3567, readyAt: 0 }] }) },
    { id: 'horde-tb-gromgol', note: 'Thunder Bluff to Grom\'gol, every route timed', ctx: base({ faction: 'Horde', now: 777, origin: at('fp22'), dest: at('fp20'), epochs: allEpochs(123.4, 3) }) },
    { id: 'horde-walk-points', note: 'on foot, no flight masters, off-hub points: Razor Hill to the Crossroads', ctx: base({ faction: 'Horde', speeds: RUN, knownTaxi: [], origin: { name: 'near Razor Hill', map: 1, x: 300, y: -4700 }, dest: at('fp25', 60, -40) }) },
    { id: 'alliance-tram', note: 'Stormwind to Ironforge, no flight masters: portal + tram + portal', ctx: base({ faction: 'Alliance', knownTaxi: [], origin: at('fp2'), dest: at('fp6'), epochs: allEpochs(0, 0) }) },
    { id: 'alliance-darnassus', note: 'Stormwind FP to the Darnassus portal (flight, boat, portal)', ctx: base({ faction: 'Alliance', origin: at('fp2'), dest: at('pt:darnassus'), epochs: allEpochs(55.5, 1.5) }) },
    { id: 'alliance-boat', note: 'Menethil to Theramore, boat timed', ctx: base({ faction: 'Alliance', origin: at('fp7'), dest: at('fp32'), epochs: { MH_TH: { e: 0, acc: 1 } } }) },
    { id: 'alliance-hearth-cross', note: 'Booty Bay to the Stormwind inn, hearth ready in 2 minutes', ctx: base({ faction: 'Alliance', now: 500, origin: at('fp19'), dest: { name: sw.name, map: sw.map, x: sw.x, y: sw.y }, hearth: { name: sw.name, map: sw.map, x: sw.x, y: sw.y, readyAt: 620 } }) },
    { id: 'alliance-ride-points', note: 'mounted, Goldshire area to Sentinel Hill area, flights known', ctx: base({ faction: 'Alliance', origin: { name: 'near Goldshire', map: 0, x: -9465, y: 62 }, dest: { name: 'near Sentinel Hill', map: 0, x: -10628, y: 1037 } }) },
  ];
}

// JS ctx for router.plan: knownTaxi array -> Set.
function jsCtx(c) {
  const o = Object.assign({}, c);
  if (Array.isArray(o.knownTaxi)) o.knownTaxi = new Set(o.knownTaxi);
  if (!o.epochs) o.epochs = {};
  if (!o.hearth) o.hearth = null;
  return o;
}

const r3 = v => Math.round(v * 1000) / 1000;

function expected(graph, walknet, c) {
  const r = plan(graph, walknet, jsCtx(c));
  if (!r.best) return { found: false };
  return {
    found: true,
    seconds: r3(r.best.seconds),
    modes: modeSeq(r.best.legs),
    legs: r.best.legs.length,
    alts: r.alternatives.map(a => ({ modes: modeSeq(a.legs), seconds: r3(a.seconds) })),
  };
}

module.exports = { caseList, expected, jsCtx };
