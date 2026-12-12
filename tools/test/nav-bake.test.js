'use strict';
// nav-bake.test.js - regression suite for the baked schema-2 LoadOnDemand nav sub-addons (one parameterized file,
// merged from nav-bake-{ek,kal,zep}.test.js). Per pack: loads Core/Heap.lua + Core/NavEngine.lua + every Lua file
// in the sub-addon TOC into fengari, then checks TOC completeness / clean-room / size budgets / luac5.1 -p and the
// pack's choke points (Find both ways, FindMany forward + reverse, smart-nav profiles, lifts, faction safety).
// A pack whose sub-addon folder is absent is skipped.
//
// Env (all optional):
//   TRANSIT_NAV_BAKE=ek,kal,zep   only run these packs (default: all; e.g. TRANSIT_NAV_BAKE=zep while iterating)
//   TRANSIT_NAV_REPORT_DIR=<dir>  write nav-bake-<pack>.txt size / choke-point reports there (default: none)
//   TRANSIT_EK_REPORT / TRANSIT_NAV_REPORT / TRANSIT_ZEP_REPORT  per-pack report file (EK / Kalimdor / Zephras)
//   LUAC=<path>                   luac 5.1 binary (default: luac5.1 on PATH)

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { newState, ROOT, readToc, installEncoding } = require('./lua-harness');

const ONLY = (process.env.TRANSIT_NAV_BAKE || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const LUAC = process.env.LUAC || 'luac5.1';
const HAVE_LUAC = !spawnSync(LUAC, ['-v']).error;

function reportPath(key, envName) {
  if (process.env[envName]) return process.env[envName];
  if (process.env.TRANSIT_NAV_REPORT_DIR) return path.join(process.env.TRANSIT_NAV_REPORT_DIR, `nav-bake-${key}.txt`);
  return null;
}
function writeReport(file, lines) {
  if (!file) return;
  try { fs.writeFileSync(file, lines.join('\n') + '\n'); } catch (e) { /* report dir absent */ }
}

// luac5.1 -p on the given files: { skipped } where luac is not reachable (e.g. Windows node without WSL), else { status, err }
function luacCheck(files) {
  if (process.platform === 'win32') {
    const wsl = files.map(f => /^\\\\wsl(?:\.localhost|\$)\\[^\\]+(\\.*)$/i.exec(f));
    if (wsl.some(m => !m)) return { skipped: 'not a WSL path' };
    const r = spawnSync('wsl.exe', ['-e', 'luac5.1', '-p', ...wsl.map(m => m[1].replace(/\\/g, '/'))], { encoding: 'utf8' });
    if (r.error || r.status === null) return { skipped: 'wsl.exe unavailable' };
    return { status: r.status, err: (r.stderr || '') + (r.stdout || '') };
  }
  if (!HAVE_LUAC) return { skipped: `no ${LUAC}` };
  const r = spawnSync(LUAC, ['-p', ...files], { encoding: 'utf8' });
  return { status: r.status, err: r.stderr };
}

const luaPt = (p) => `{x=${p.x},y=${p.y}${typeof p.z === 'number' ? ',z=' + p.z : ''}}`;
const straight = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

// One baked sub-addon: lazy fengari engine + Find / FindMany runners.
function bakedPack(key, addon, map, step) {
  const dir = path.join(ROOT, addon);
  const toc = path.join(dir, addon + '.toc');
  const have = fs.existsSync(toc) && (ONLY.length === 0 || ONLY.includes(key));
  const pack = {
    key, addon, map, dir, toc, have, loadMs: 0, h: null,
    real: have ? test : test.skip,
    tocFiles: () => readToc(dir, toc),
    engine() {
      if (pack.h) return pack.h;
      const h = installEncoding(newState());
      h.exec('Transit = {}; WS = Transit; TransitNavPacks = {}');
      h.file('Core/Heap.lua');
      h.file('Core/NavEngine.lua');
      const t0 = Date.now();
      for (const f of pack.tocFiles().filter(f => f.endsWith('.lua'))) h.file(path.posix.join(addon, f));
      pack.loadMs = Date.now() - t0;
      h.exec(`__rawCoarse = TransitNavPacks[${map}] and type(TransitNavPacks[${map}].coarse) == "table" and { portals = TransitNavPacks[${map}].coarse.portals, edges = TransitNavPacks[${map}].coarse.edges } or nil`);
      return (pack.h = h);
    },
    // { pts (array | null), n, c, yards, ms }
    find(a, b, opts = '{}') {
      const h = pack.engine();
      const t0 = Date.now();
      h.exec(`__r = nil
        __job = Transit.NavEngine.Find(${map}, ${luaPt(a)}, ${luaPt(b)}, function(pts, c, job)
          __r = { pts = pts, n = pts and #pts or 0, c = c, yards = job.yards } end, ${opts})
        for i = 1, 1000000 do if not Transit.NavEngine.Step(${step}) then break end end`);
      return Object.assign({ pts: null, n: 0 }, h.json('__r') || {}, { ms: Date.now() - t0 });
    },
    // { costs = [cost | false], yards = [yd | false], reason }
    findMany(p, targets, reverse) {
      const h = pack.engine();
      h.exec(`__m = nil
        Transit.NavEngine.FindMany(${map}, ${luaPt(p)}, {${targets.map(luaPt).join(',')}}, function(costs, reason, job)
          local c, y = {}, {}
          for i = 1, ${targets.length} do c[i] = costs and costs[i] or false; y[i] = job.yards and job.yards[i] or false end
          __m = { costs = c, yards = y, reason = reason } end, {}, ${reverse ? 'true' : 'false'})
        for i = 1, 1000000 do if not Transit.NavEngine.Step(${step}) then break end end`);
      return h.json('__m');
    },
    folderBytes: () => fs.readdirSync(dir).reduce((s, f) => s + fs.statSync(path.join(dir, f)).size, 0),
  };
  return pack;
}

// ---------------------------------------------------------------------------------------------------------------
//  Eastern Kingdoms (map 0) - WP-5.7-EK
// ---------------------------------------------------------------------------------------------------------------
describe('Eastern Kingdoms (map 0): iZeroth_Transit_Nav_EK', () => {
  const P = bakedPack('ek', 'iZeroth_Transit_Nav_EK', 0, 50);
  const real = P.real;
  const R = { sizes: {}, links: [], many: null, adaptive: null, smart: null };
  after(() => { P.h = null; });

  real('TOC completeness and TransitNavPacks[0] schema / size budgets', () => {
    const files = P.tocFiles();
    assert.ok(files.includes('Map0.lua'));
    assert.ok(files.some(f => /^Regions_\d+\.lua$/.test(f)));
    for (const f of files) assert.ok(fs.existsSync(path.join(P.dir, f)), 'missing ' + f);
    const onDisk = fs.readdirSync(P.dir).filter(f => f.endsWith('.lua')).sort();
    assert.deepEqual(files.filter(f => f.endsWith('.lua')).sort(), onDisk, 'every .lua is listed in the TOC');
    for (const f of fs.readdirSync(P.dir)) {
      const txt = fs.readFileSync(path.join(P.dir, f), 'latin1');
      assert.ok(!/polestar/i.test(txt) && !/polestar/i.test(f), 'Polestar reference in ' + f);
    }
    const h = P.engine();
    const s = h.json(`(function()
      local p = TransitNavPacks[0]; local c = type(p.coarse) == "table" and p.coarse or __rawCoarse; local n, bytes = 0, 0
      for _, v in pairs(p.regions) do n = n + 1; bytes = bytes + #v end
      return { schema = p.schema, map = p.map, enc = p.encoding, regions = n, regionB64 = bytes,
        portalsB64 = #c.portals, edgesB64 = #c.edges, avail = Transit.NavEngine.Available(0) } end)()`);
    assert.equal(s.schema, 2); assert.equal(s.map, 0); assert.equal(s.enc, 'b64zlib');
    assert.equal(s.avail, true);
    const cn = h.json('(function() local t = {} for _, v in pairs(TransitNavPacks[0].clusterN) do t[#t+1] = v end return t end)()');
    // clusterN only lists non-default clusters (default N = clusterSize / cellSize = 213); standard clusters are implicit
    const nDef = Math.round(1066.66666 / 5);
    R.adaptive = { dense: cn.filter(v => v > nDef).length, sparse: cn.filter(v => v < nDef).length };
    R.adaptive.std = s.regions - R.adaptive.dense - R.adaptive.sparse;
    assert.ok(R.adaptive.dense > 0 && R.adaptive.sparse > 0 && R.adaptive.std > 0, 'dense/standard/sparse ' + JSON.stringify(R.adaptive));
    const om = h.json('TransitNavPacks[0].offmesh');
    assert.ok(Array.isArray(om) && om.length >= 1, 'offmesh (Undercity lift) present');
    assert.ok(JSON.stringify(om).includes('Undercity'), 'offmesh Undercity link');
    assert.ok(s.regions >= 150, 'regions ' + s.regions);
    const coarseB64 = s.portalsB64 + s.edgesB64;
    const coarseRaw = Buffer.from(h.json('(type(TransitNavPacks[0].coarse) == "table" and TransitNavPacks[0].coarse or __rawCoarse).portals') + '', 'base64').length +
      Buffer.from(h.json('(type(TransitNavPacks[0].coarse) == "table" and TransitNavPacks[0].coarse or __rawCoarse).edges') + '', 'base64').length;
    const total = P.folderBytes();
    R.sizes = { regions: s.regions, coarseB64, coarseDeflated: coarseRaw, regionB64: s.regionB64, packBytes: total };
    // budget is on the deflated coarse graph (same basis as nav-pack.test.js); base64 is only sanity-bounded
    assert.ok(coarseRaw < 500 * 1024, `coarse deflated ${coarseRaw} B`);
    assert.ok(coarseB64 < 700 * 1024, `coarse base64 ${coarseB64} B`);
    assert.ok(total < 25 * 1024 * 1024, `pack folder ${total} B`);
  });

  const LINKS = [
    ['Stormwind Trade District <-> Goldshire', { x: -8868, y: 673 }, { x: -9464, y: 62 }],
    ['Ironforge Commons <-> Kharanos', { x: -4841, y: -860 }, { x: -5602, y: -482 }],
    ['Menethil Harbor <-> Thelsamar', { x: -3793, y: -782 }, { x: -5424, y: -2929 }],
    ['Undercity <-> Brill', { x: 1633, y: 227 }, { x: 2248, y: 240 }],
    ['Booty Bay <-> Stranglethorn road', { x: -14284, y: 558 }, { x: -13200, y: 150 }],
  ];
  for (const [name, a, b] of LINKS) {
    real('choke point: ' + name + ' connected (both directions)', () => {
      const d = straight(a, b);
      const f = P.find(a, b), r = P.find(b, a);
      R.links.push({ name, straight: d, fwd: f, rev: r });
      assert.ok(f && f.n > 1, `${name} forward: no path (${JSON.stringify(f)})`);
      assert.ok(r && r.n > 1, `${name} reverse: no path (${JSON.stringify(r)})`);
      assert.ok(f.yards >= d * 0.95 && f.yards <= d * 3, `yards ${f.yards} vs straight ${d.toFixed(0)}`);
    });
  }

  (P.have && HAVE_LUAC ? test : test.skip)(`${LUAC} -p passes on every emitted .lua (skipped where luac is not reachable, e.g. Windows node)`, () => {
    const luas = fs.readdirSync(P.dir).filter(f => f.endsWith('.lua')).map(f => path.join(P.dir, f));
    assert.ok(luas.length > 1);
    const r = luacCheck(luas);
    assert.equal(r.status, 0, 'luac5.1 -p: ' + r.err);
  });

  real('smart-nav: mounted is cheaper than foot; roads and Alliance/Horde profiles route', () => {
    const a = LINKS[0][2], b = LINKS[0][1];
    const foot = P.find(a, b, '{}'), mount = P.find(a, b, '{mountSpeed=2}');
    assert.ok(foot && mount && foot.n > 1 && mount.n > 1);
    assert.ok(mount.c < foot.c * 0.75, `mounted cost ${mount.c} vs foot ${foot.c}`);
    const road = P.find(a, b, '{preferRoads=true}'), noRoad = P.find(a, b, '{preferRoads=false}');
    assert.ok(road.n > 1 && noRoad.n > 1);
    assert.ok(road.c <= noRoad.c + 1, `roads ${road.c} vs no roads ${noRoad.c}`);
    // Undercity -> Brill, Stormwind -> Goldshire must stay routable under both faction profiles
    for (const [x, y] of [LINKS[0], LINKS[3]].map(l => [l[1], l[2]])) {
      for (const prof of ['Alliance', 'Horde']) {
        const r = P.find(x, y, `{profile="${prof}"}`);
        assert.ok(r && r.n > 1, prof + ' route failed');
      }
    }
    // hostile-zone penalty: a long Horde-vs-Alliance cross-continent trek (recorded in the report)
    const far = [{ x: -8868, y: 673 }, { x: 1633, y: 227 }];
    const al = P.find(far[0], far[1], '{profile="Alliance"}'), ho = P.find(far[0], far[1], '{profile="Horde"}');
    R.smart = { foot: foot.c, mount: mount.c, road: road.c, noRoad: noRoad.c, al: al && al.c, ho: ho && ho.c };
  });

  real('FindMany works on the real EK pack', () => {
    const [a, b] = [LINKS[0][2], LINKS[0][1]];
    const tg = [LINKS[0][1], LINKS[1][1], LINKS[3][1]];
    const fwd = P.findMany(a, tg, false), rev = P.findMany(a, tg, true);
    R.many = { fwd, rev };
    assert.ok(fwd && fwd.costs[0], 'Trade District reachable from Goldshire: ' + JSON.stringify(fwd));
    assert.ok(rev && rev.costs[0], 'reverse FindMany: ' + JSON.stringify(rev));
    const single = P.find(a, b);
    assert.ok(Math.abs(fwd.costs[0] - single.c) <= single.c * 0.05 + 1, `FindMany ${fwd.costs[0]} vs Find ${single.c}`);
  });

  real('writes size / choke-point report', () => {
    assert.ok(R.sizes.packBytes > 0, 'size test ran first');
    const file = reportPath('ek', 'TRANSIT_EK_REPORT');
    if (!file) return;
    const mb = (R.sizes.packBytes / 1048576).toFixed(2);
    let zipMB = 'n/a';
    try { const z = require('zlib'); let t = 0; for (const f of fs.readdirSync(P.dir)) t += z.gzipSync(fs.readFileSync(path.join(P.dir, f)), { level: 9 }).length; zipMB = (t / 1048576).toFixed(2); } catch (e) { /* ignore */ }
    const L = ['WP-5.7-EK v2 report', `regions: ${R.sizes.regions}`,
      `clusters dense/std/sparse: ${R.adaptive && R.adaptive.dense}/${R.adaptive && R.adaptive.std}/${R.adaptive && R.adaptive.sparse}`,
      `coarse deflated KB: ${(R.sizes.coarseDeflated / 1024).toFixed(1)}; zipped pack MB (per-file gzip): ${zipMB}`,
      `smart-nav: ${JSON.stringify(R.smart)}`,
      `coarse base64 bytes: ${R.sizes.coarseB64} (${(R.sizes.coarseB64 / 1024).toFixed(1)} KB); deflated bytes: ${R.sizes.coarseDeflated}`,
      `region base64 bytes: ${R.sizes.regionB64}`, `pack folder: ${R.sizes.packBytes} bytes (${mb} MB)`,
      `Lua load time: ${P.loadMs} ms`, ''];
    for (const l of R.links) L.push(`${l.name}: straight ${l.straight.toFixed(0)}y fwd ${l.fwd && l.fwd.yards && l.fwd.yards.toFixed(0)}y rev ${l.rev && l.rev.yards && l.rev.yards.toFixed(0)}y`);
    L.push('FindMany: ' + JSON.stringify(R.many));
    writeReport(file, L);
  });
});

// ---------------------------------------------------------------------------------------------------------------
//  Kalimdor (map 1) - WP-3D-KAL
// ---------------------------------------------------------------------------------------------------------------
describe('Kalimdor (map 1): iZeroth_Transit_Nav_Kalimdor', () => {
  const P = bakedPack('kal', 'iZeroth_Transit_Nav_Kalimdor', 1, 100);
  const real = P.real;
  const REPORT = reportPath('kal', 'TRANSIT_NAV_REPORT');
  const R = { lines: [], pass: 0 };
  after(() => { P.h = null; });

  // world (x, y) in the addon's coordinate frame, i.e. the task's quoted coordinates
  const PT = {
    vos: { x: 1633, y: -4439 }, razorHill: { x: 315, y: -4740 },
    crossroads: { x: -441, y: -2596 }, astranaar: { x: 2780, y: -390 },
    tb: { x: -1295, y: 40 }, tbEdge: { x: -1180, y: 40 }, bloodhoof: { x: -2340, y: -350 }, mulgore: { x: -1000, y: -150 },
    ratchet: { x: -996, y: -3826 },
    auberdine: { x: 6447, y: 558 },
    gadgetzan: { x: -7178, y: -3788 }, steamwheedle: { x: -6932, y: -4900 },
  };
  const PAIRS = [
    ['Orgrimmar Valley of Strength <-> Razor Hill', 'vos', 'razorHill'],
    ['Crossroads <-> Astranaar (Barrens -> Ashenvale)', 'crossroads', 'astranaar'],
    // Thunder Bluff's mesa is only reachable by elevator (a GameObject transport, not part of the navmesh), so the
    // choke point is split: mesa top internally connected, Mulgore plain (Bloodhoof) connected to the rest of Kalimdor.
    ['Thunder Bluff mesa: city centre <-> east rim', 'tb', 'tbEdge'],
    ['Bloodhoof Village <-> Mulgore plain (TB base) ', 'bloodhoof', 'mulgore'],
    ['Bloodhoof Village <-> Crossroads', 'bloodhoof', 'crossroads'],
    ['Ratchet <-> Crossroads', 'ratchet', 'crossroads'],
    ['Auberdine <-> Astranaar', 'auberdine', 'astranaar'],
    ['Gadgetzan <-> Steamwheedle Port', 'gadgetzan', 'steamwheedle'],
  ];

  real('TOC completeness, no Polestar remnants, schema + size budgets', () => {
    const files = P.tocFiles();
    assert.ok(files.length >= 2);
    for (const f of files) assert.ok(fs.existsSync(path.join(P.dir, f)), 'missing ' + f);
    const onDisk = fs.readdirSync(P.dir).filter(f => f.endsWith('.lua'));
    assert.deepEqual(onDisk.sort(), files.slice().sort(), 'every .lua is listed in the TOC and vice versa');
    for (const f of fs.readdirSync(P.dir)) {
      assert.ok(!/polestar|wayspirit|^LICENSE$|^NOTICE/i.test(f), 'legacy file ' + f);
      assert.ok(!/polestar/i.test(fs.readFileSync(path.join(P.dir, f), 'latin1').slice(0, 4096)), 'Polestar reference in ' + f);
    }
    const toc = fs.readFileSync(P.toc, 'utf8');
    assert.ok(/LoadOnDemand:\s*1/.test(toc) && !/GPL/i.test(toc));
    const h = P.engine();
    const s = h.json(`(function() local p = TransitNavPacks[1]; local c = type(p.coarse) == "table" and p.coarse or __rawCoarse; local n = 0; for _ in pairs(p.regions) do n = n + 1 end
      local cn = 0; for _ in pairs(p.clusterN or {}) do cn = cn + 1 end
      local om = {}; for _, o in ipairs(p.offmesh or {}) do om[#om + 1] = o[#o] end
      return { clusterN = cn, offmesh = om, schema = p.schema, map = p.map, enc = p.encoding, cs = p.cellSize, n = n, coarse = #c.portals + #c.edges,
               avail = Transit.NavEngine.Available(1) } end)()`);
    assert.equal(s.schema, 2); assert.equal(s.map, 1); assert.equal(s.enc, 'b64zlib');
    assert.ok(s.n > 100, 'regions ' + s.n);
    assert.ok(s.coarse < 500 * 1024, `coarse b64 ${s.coarse} bytes`);
    assert.equal(s.avail, true);
    assert.ok(s.clusterN > 100, 'adaptive clusterN entries ' + s.clusterN);
    const om = s.offmesh.map(n => n.toLowerCase().replace(/[^a-z]+/g, '-'));
    for (const k of ['thunder-bluff-south-lift', 'thunder-bluff-west-lift', 'great-lift']) {
      assert.ok(om.some(n => n.includes(k)), 'offmesh lift missing: ' + k + ' in ' + om);
    }
    const lint = luacCheck(files.filter(f => f.endsWith('.lua')).map(f => path.join(P.dir, f)));
    if (!lint.skipped) assert.equal(lint.status, 0, 'luac5.1 -p: ' + lint.err);
    const total = P.folderBytes();
    R.lines.push(`regions=${s.n} coarse_b64_bytes=${s.coarse} cellSize=${s.cs} pack_bytes=${total} (${(total / 1048576).toFixed(2)} MB)`);
  });

  for (const [label, a, b] of PAIRS) {
    real('choke point: ' + label, () => {
      const fw = P.find(PT[a], PT[b]), rv = P.find(PT[b], PT[a]);
      assert.ok(fw.n >= 2 && fw.c > 0, `${label}: no forward route (${JSON.stringify({ n: fw.n, c: fw.c, yards: fw.yards })})`);
      assert.ok(rv.n >= 2 && rv.c > 0, `${label}: no reverse route`);
      const d = straight(PT[a], PT[b]);
      assert.ok(fw.yards >= d * 0.95, `route shorter than straight line? ${fw.yards} < ${d}`);
      R.pass++;
      R.lines.push(`PASS ${label}: ${fw.yards.toFixed(0)} yd (straight ${d.toFixed(0)}), cost ${fw.c.toFixed(0)}, ${fw.n} pts`);
    });
  }

  real('FindMany from Crossroads reaches every hub and agrees with Find', () => {
    const names = ['vos', 'razorHill', 'astranaar', 'mulgore', 'bloodhoof', 'ratchet', 'auberdine', 'gadgetzan', 'steamwheedle'];
    for (const rev of [false, true]) {
      const m = P.findMany(PT.crossroads, names.map(n => PT[n]), rev);
      assert.ok(m && m.costs, 'FindMany produced no result: ' + JSON.stringify(m));
      names.forEach((n, i) => assert.ok(m.costs[i] > 0, `FindMany(${rev}) cannot reach ${n}`));
      if (!rev) {
        const one = P.find(PT.crossroads, PT.ratchet);
        const i = names.indexOf('ratchet');
        assert.ok(Math.abs(one.c - m.costs[i]) <= m.costs[i] * 0.05 + 1, `Find ${one.c} ~ FindMany ${m.costs[i]}`);
      }
    }
    R.pass++;
    R.lines.push('PASS FindMany forward + reverse from Crossroads to 9 hubs');
  });

  real('Thunder Bluff mesa <-> Bloodhoof Village is connected both ways via the Thunder Bluff Lift', () => {
    const fw = P.find(PT.tb, PT.bloodhoof), rv = P.find(PT.bloodhoof, PT.tb);
    assert.ok(fw.n >= 2 && fw.c > 0, 'mesa -> Bloodhoof not connected: ' + JSON.stringify({ n: fw.n, c: fw.c }));
    assert.ok(rv.n >= 2 && rv.c > 0, 'Bloodhoof -> mesa not connected: ' + JSON.stringify({ n: rv.n, c: rv.c }));
    R.pass++;
    R.lines.push(`PASS Thunder Bluff mesa <-> Bloodhoof via lift: ${fw.yards.toFixed(0)} / ${rv.yards.toFixed(0)} yd`);
  });

  real('Crossroads faction safety: Alliance avoids / pays for it, Horde and Alliance ghost go straight through', () => {
    const a = { x: -441 - 330, y: -2596 }, b = { x: -441 + 330, y: -2596 + 20 };
    const run = (o) => P.find(a, b, o);
    const horde = run('{profile="Horde"}'), ally = run('{profile="Alliance"}'), ghost = run('{profile="Alliance", ghost=true}');
    for (const [k, r] of Object.entries({ horde, ally, ghost })) assert.ok(r.n >= 2 && r.c > 0, k + ' no route');
    assert.ok(ally.c > horde.c * 1.05 || ally.yards > horde.yards * 1.05, `Alliance not penalised: ally ${ally.c}/${ally.yards} horde ${horde.c}/${horde.yards}`);
    assert.ok(Math.abs(ghost.c - horde.c) <= horde.c * 0.02 + 1, `ghost should ignore hostility: ghost ${ghost.c} horde ${horde.c}`);
    assert.ok(ghost.c < ally.c || ghost.yards < ally.yards, 'ghost not cheaper than living Alliance');
    R.pass++;
    R.lines.push(`PASS Crossroads faction safety: Horde ${horde.yards.toFixed(0)} yd/${horde.c.toFixed(0)}, Alliance ${ally.yards.toFixed(0)} yd/${ally.c.toFixed(0)}, Alliance ghost ${ghost.yards.toFixed(0)} yd/${ghost.c.toFixed(0)}`);
  });

  real('Thousand Needles <-> southern Dustwallow mountain barrier holds with allowDrops = true (uses The Great Lift)', () => {
    const freewind = { x: -5407.7, y: -2414.3 };
    const emberstrife = { x: -4605.0, y: -3626.0 };
    const r = P.find(freewind, emberstrife, '{ profile = "Horde", preferRoads = true, allowDrops = true }');
    assert.ok(r.pts && r.n >= 10 && r.c > 0, 'Freewind -> Emberstrife reachable around Southern Barrens');
    const maxZ = Math.max(...r.pts.map(p => typeof p.z === 'number' ? p.z : -Infinity));
    const usedLift = r.pts.some(p => p.kind === 'elevator' && /Great Lift/i.test(p.label || ''));
    assert.equal(usedLift, true, 'routes up The Great Lift instead of chaining cliff drops over the mountain wall');
    assert.ok(maxZ < 110, `never climbs the z ~ 223 Shimmering Flats / Dustwallow mountain ridge (maxZ=${maxZ})`);
    assert.ok(r.yards > 4800, `takes the real Southern Barrens pass (${r.yards} yd)`);
    R.pass++;
    R.lines.push(`PASS Freewind -> southern Dustwallow barrier (allowDrops=true): ${r.yards.toFixed(0)} yd via Great Lift, maxZ=${maxZ.toFixed(1)}`);
  });

  test('write report', { skip: !P.have || !REPORT }, () => {
    writeReport(REPORT, [`WP-5.7-KAL Kalimdor schema-2 bake report`, `choke-point/FindMany passes: ${R.pass}`, ...R.lines]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
//  Zephras Isle (map 2991) - WP-3D-ZEP
// ---------------------------------------------------------------------------------------------------------------
describe('Zephras Isle (map 2991): iZeroth_Transit_Nav_Zephras', () => {
  const P = bakedPack('zep', 'iZeroth_Transit_Nav_Zephras', 2991, 50);
  const real = P.real;
  const MAP = 2991;
  const R = { paths: [], many: null, sizes: null };
  after(() => {
    P.h = null;
    const file = reportPath('zep', 'TRANSIT_ZEP_REPORT');
    if (!file || !R.sizes) return;
    const f = (n) => (typeof n === 'number' ? Math.round(n * 100) / 100 : n);
    const L = ['WP-5.7-ZEP: Zephras Isle (map 2991) schema v2 bake + pack regression summary', ''];
    L.push(`pack folder: ${R.sizes.folderBytes} B (${f(R.sizes.folderBytes / 1024)} KB / ${f(R.sizes.folderBytes / 1048576)} MB); lua ${R.sizes.luaBytes} B; files ${R.sizes.files.join(', ')}`);
    if (R.pack) L.push(`regions ${R.pack.regions}; fine b64 ${R.pack.fine} B; coarse b64 ${R.pack.coarse} B (${f(R.pack.coarse / 1024)} KB); cell ${R.pack.cs}; build ${R.pack.build}`);
    L.push(`fengari load of TOC files: ${P.loadMs} ms`, '', '== paths (cost, yards, waypoints, straight, ms) ==');
    for (const p of R.paths) L.push(`  ${p.name}: cost ${f(p.c)} (rev ${f(p.rc)}), ${f(p.yards)} yd, ${p.n} pts, straight ${f(p.straight)}, ${p.ms} ms`);
    L.push('  dk:ZI_DA:2 -> TaxiNode: no path (isolated platform, expected)');
    if (R.many) L.push('', '== FindMany from dk:ZI_DA:2 -> [dockMU, west, east, taxi] ==', `  forward ${JSON.stringify(R.many.fw)}`, `  reverse ${JSON.stringify(R.many.rv)}`, `  from TaxiNode -> [ledge, dockDA] ${JSON.stringify(R.many.taxi)}`);
    writeReport(file, L);
  });

  // Hubs on map 2991 (Data/Graph.lua): the two zeppelin docks. Landmarks are probed spike coordinates.
  const PT = {
    dockDA: { x: 1848.3, y: 569.1 },     // dk:ZI_DA:2 (Alliance, to Dalaran)
    dockMU: { x: 1952.1, y: 1017.1 },    // dk:ZI_MU:2 (Horde, to Mulgore)
    taxi: { x: 3014, y: 135 },           // TaxiNode platform
    ledge: { x: 2998, y: 102 },
    west: { x: 2599, y: 391 },
    east: { x: 3825, y: 1468 },
  };

  real('TOC is complete, Lua 5.1 clean, clean-room and within size budgets', () => {
    const lua = P.tocFiles().filter(f => f.endsWith('.lua'));
    assert.ok(lua.includes('Map2991.lua') && lua.some(f => /^Regions_\d+\.lua$/.test(f)), 'Map + Regions files listed');
    const toc = fs.readFileSync(P.toc, 'utf8');
    assert.match(toc, /^## LoadOnDemand: 1$/m);
    assert.match(toc, /^## Dependencies: iZeroth_Transit$/m);
    assert.doesNotMatch(toc, /OptionalDeps/i);
    let total = 0;
    for (const f of lua) {
      const p = path.join(P.dir, f);
      assert.ok(fs.existsSync(p), `${f} listed in the TOC exists`);
      const st = fs.statSync(p); total += st.size;
      assert.ok(st.size < 1.3 * 1024 * 1024, `${f} under the chunk budget (${st.size})`);
      const r = luacCheck([p]);
      if (!r.skipped) assert.equal(r.status, 0, `${f}: ${r.err}`);
    }
    // every .lua on disk is listed (nothing orphaned)
    const onDisk = fs.readdirSync(P.dir).filter(f => f.endsWith('.lua')).sort();
    assert.deepEqual(onDisk, lua.slice().sort());
    for (const f of fs.readdirSync(P.dir)) assert.doesNotMatch(fs.readFileSync(path.join(P.dir, f), 'utf8'), /polestar/i, `${f} is clean-room`);
    const folder = P.folderBytes();
    assert.ok(folder < 2 * 1024 * 1024, `pack folder ${folder} bytes`);
    R.sizes = { luaBytes: total, folderBytes: folder, files: lua };
  });

  real('TransitNavPacks[2991] schema, regions, coarse graph < 500 KB', () => {
    const h = P.engine();
    const s = h.json(`(function()
      local p = TransitNavPacks[${MAP}]
      local n, fine = 0, 0
      for _, v in pairs(p.regions) do n = n + 1; fine = fine + #v end
      local coarse = 0
      for _, v in pairs(type(p.coarse) == 'table' and p.coarse or __rawCoarse) do if type(v) == 'string' then coarse = coarse + #v end end
      local cn = 0; if type(p.clusterN) == 'table' then for _ in pairs(p.clusterN) do cn = cn + 1 end end
      return { clusterN = cn, schema = p.schema, map = p.map, enc = p.encoding, cs = p.cellSize, build = p.build, regions = n, fine = fine,
        coarse = coarse, avail = Transit.NavEngine.Available(${MAP}), none = Transit.NavEngine.Available(0) }
    end)()`);
    assert.equal(s.schema, 2); assert.ok(s.clusterN && s.clusterN > 0, 'adaptive clusterN present'); assert.equal(s.map, MAP); assert.equal(s.enc, 'b64zlib');
    assert.equal(s.cs, 5); assert.match(s.build, /^1\.60\.1\./);
    assert.ok(s.regions >= 1, 'regions present');
    assert.ok(s.coarse > 0 && s.coarse < 500 * 1024, `coarse base64 ${s.coarse} B`);
    assert.equal(s.avail, true); assert.ok(!s.none, 'map 0 not available from the Zephras pack');
    R.pack = s;
  });

  real('hub walks: docks, TaxiNode and island multi-cluster traversals', () => {
    const cases = [
      ['dk:ZI_DA:2 -> dk:ZI_MU:2', PT.dockDA, PT.dockMU],
      ['dk:ZI_DA:2 -> west shore', PT.dockDA, PT.west],
      ['dk:ZI_MU:2 -> west shore', PT.dockMU, PT.west],
      ['dk:ZI_MU:2 -> east end (multi-cluster)', PT.dockMU, PT.east],
      ['west shore -> east end (multi-cluster)', PT.west, PT.east],
      ['TaxiNode -> upper ledge', PT.taxi, PT.ledge],
    ];
    for (const [name, a, b] of cases) {
      const f = P.find(a, b), r = P.find(b, a);
      assert.ok(f.pts && f.pts.length >= 2, `${name}: ${f.c}`);
      assert.ok(r.pts && r.pts.length >= 2, `${name} reversed: ${r.c}`);
      const d = straight(a, b);
      assert.ok(f.yards >= d - 1, `${name}: ${f.yards} yd not shorter than straight ${d}`);
      assert.ok(f.yards < d * 4 + 100, `${name}: detour sane (${f.yards} vs ${d})`);
      // schema v2 prices drops/climbs asymmetrically (TaxiNode ledge is a one-way-cheap drop), so allow a wider band there
      const tol = name.startsWith('TaxiNode') ? 0.8 : 0.25;
      assert.ok(Math.abs(f.c - r.c) <= Math.max(f.c, r.c) * tol + 5, `${name}: forward ${f.c} ~ reverse ${r.c}`);
      for (const p of f.pts) assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y), 'finite waypoints');
      assert.ok(f.pts[0].z !== undefined, 'waypoints carry z');
      R.paths.push({ name, c: f.c, yards: f.yards, n: f.pts.length, straight: d, ms: f.ms, rc: r.c });
    }
    // the TaxiNode platform is an isolated island piece
    const iso = P.find(PT.dockDA, PT.taxi);
    assert.equal(iso.pts, null, 'TaxiNode platform is not walkable from the docks');
    // a long path crosses several 533 yd clusters
    const long = R.paths.find(p => p.name.startsWith('west shore -> east'));
    assert.ok(long.yards > 1066, 'spans 3+ clusters');
  });

  real('FindMany forward and reverse agree with Find on the real pack', () => {
    const tg = [PT.dockMU, PT.west, PT.east, PT.taxi];
    const fw = P.findMany(PT.dockDA, tg, false), rv = P.findMany(PT.dockDA, tg, true);
    assert.ok(fw && rv, 'callbacks fired');
    for (let i = 0; i < 3; i++) {
      assert.ok(fw.costs[i] !== false, `forward target ${i} reachable`);
      assert.ok(rv.costs[i] !== false, `reverse target ${i} reachable`);
      const one = P.find(PT.dockDA, tg[i]);
      assert.ok(Math.abs(one.c - fw.costs[i]) <= one.c * 0.1 + 5, `target ${i}: Find ${one.c} ~ FindMany ${fw.costs[i]}`);
      assert.ok(Math.abs(fw.costs[i] - rv.costs[i]) <= Math.max(fw.costs[i], rv.costs[i]) * 0.25 + 5, `target ${i}: fw ${fw.costs[i]} ~ rv ${rv.costs[i]}`);
    }
    assert.equal(fw.costs[3], false, 'TaxiNode unreachable forward');
    assert.equal(rv.costs[3], false, 'TaxiNode unreachable reverse');
    const tx = P.findMany(PT.taxi, [PT.ledge, PT.dockDA], false), txr = P.findMany(PT.taxi, [PT.ledge], true);
    assert.ok(tx.costs[0] !== false && tx.costs[1] === false);
    assert.ok(txr.costs[0] !== false);
    R.many = { fw: fw.costs, rv: rv.costs, taxi: tx.costs, taxiRev: txr.costs };
  });
});
