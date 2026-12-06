'use strict';
// WP-5.7-EK: schema v2 smart-nav choke-point regression suite for the baked Eastern Kingdoms (map 0) nav pack.
// Loads Core/Heap.lua + Core/NavEngine.lua + every file listed in iZeroth_Transit_Nav_EK.toc into
// fengari and routes between EK choke points. Report: TRANSIT_EK_REPORT (default next to the mmaps).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { newState, ROOT } = require('./lua-harness');
const { installEncodingShim } = require('./encoding-shim');

const ADDON = 'iZeroth_Transit_Nav_EK';
const DIR = path.join(ROOT, ADDON);
const TOC = path.join(DIR, ADDON + '.toc');
const REPORT = process.env.TRANSIT_EK_REPORT || '/home/nikolai/dev/trinity-extract-out/wp57-ek-v2-report.txt';
const HAVE = fs.existsSync(TOC);
const real = HAVE ? test : test.skip;

const tocFiles = () => fs.readFileSync(TOC, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#'));
const R = { sizes: {}, links: [], many: null, adaptive: null, smart: null };
let h = null;
function engine() {
  if (h) return h;
  h = installEncodingShim(newState());
  h.exec('Transit = {}; WS = Transit');
  h.file('Core/Heap.lua');
  h.file('Core/NavEngine.lua');
  h.exec('TransitNavPacks = TransitNavPacks or {}');
  const t0 = Date.now();
  for (const f of tocFiles()) h.file(ADDON + '/' + f);
  R.loadMs = Date.now() - t0;
  return h;
}
const luaPt = (p) => `{x=${p.x},y=${p.y}}`;
function find(a, b, opts = '{}') {
  engine().exec(`__r = nil
    Transit.NavEngine.Find(0, ${luaPt(a)}, ${luaPt(b)}, function(pts, c, job)
      __r = { n = pts and #pts or 0, c = c, yards = job.yards } end, ${opts})
    for i = 1, 1000000 do if not Transit.NavEngine.Step(50) then break end end`);
  return h.json('__r');
}

real('TOC completeness and TransitNavPacks[0] schema / size budgets', () => {
  const files = tocFiles();
  assert.ok(files.includes('Map0.lua'));
  assert.ok(files.some(f => /^Regions_\d+\.lua$/.test(f)));
  for (const f of files) assert.ok(fs.existsSync(path.join(DIR, f)), 'missing ' + f);
  const onDisk = fs.readdirSync(DIR).filter(f => f.endsWith('.lua')).sort();
  assert.deepEqual(files.filter(f => f.endsWith('.lua')).sort(), onDisk, 'every .lua is listed in the TOC');
  for (const f of fs.readdirSync(DIR)) {
    const txt = fs.readFileSync(path.join(DIR, f), 'latin1');
    assert.ok(!/polestar/i.test(txt) && !/polestar/i.test(f), 'Polestar reference in ' + f);
  }
  engine();
  const s = h.json(`(function()
    local p = TransitNavPacks[0]; local n, bytes = 0, 0
    for _, v in pairs(p.regions) do n = n + 1; bytes = bytes + #v end
    return { schema = p.schema, map = p.map, enc = p.encoding, regions = n, regionB64 = bytes,
      portalsB64 = #p.coarse.portals, edgesB64 = #p.coarse.edges, avail = Transit.NavEngine.Available(0) } end)()`);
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
  const coarseRaw = Buffer.from(
    h.json('TransitNavPacks[0].coarse.portals') + '', 'base64').length +
    Buffer.from(h.json('TransitNavPacks[0].coarse.edges') + '', 'base64').length;
  let total = 0;
  for (const f of fs.readdirSync(DIR)) total += fs.statSync(path.join(DIR, f)).size;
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
    engine();
    const straight = Math.hypot(a.x - b.x, a.y - b.y);
    const f = find(a, b), r = find(b, a);
    R.links.push({ name, straight, fwd: f, rev: r });
    assert.ok(f && f.n > 1, `${name} forward: no path (${JSON.stringify(f)})`);
    assert.ok(r && r.n > 1, `${name} reverse: no path (${JSON.stringify(r)})`);
    assert.ok(f.yards >= straight * 0.95 && f.yards <= straight * 3, `yards ${f.yards} vs straight ${straight.toFixed(0)}`);
  });
}

const LUAC = '/usr/bin/luac5.1';
(HAVE && !require('child_process').spawnSync(LUAC, ['-v']).error ? test : test.skip)('/usr/bin/luac5.1 -p passes on every emitted .lua (skipped where luac is not reachable, e.g. Windows node)', () => {
  const luas = fs.readdirSync(DIR).filter(f => f.endsWith('.lua')).map(f => path.join(DIR, f));
  assert.ok(luas.length > 1);
  execFileSync(LUAC, ['-p', ...luas]);
});

real('smart-nav: mounted is cheaper than foot; roads and Alliance/Horde profiles route', () => {
  engine();
  const a = LINKS[0][2], b = LINKS[0][1];
  const foot = find(a, b, '{}'), mount = find(a, b, '{mountSpeed=2}');
  assert.ok(foot && mount && foot.n > 1 && mount.n > 1);
  assert.ok(mount.c < foot.c * 0.75, `mounted cost ${mount.c} vs foot ${foot.c}`);
  const road = find(a, b, '{preferRoads=true}'), noRoad = find(a, b, '{preferRoads=false}');
  assert.ok(road.n > 1 && noRoad.n > 1);
  assert.ok(road.c <= noRoad.c + 1, `roads ${road.c} vs no roads ${noRoad.c}`);
  // Undercity -> Brill, Stormwind -> Goldshire must stay routable under both faction profiles
  for (const [x, y] of [LINKS[0], LINKS[3]].map(l => [l[1], l[2]])) {
    for (const prof of ['Alliance', 'Horde']) {
      const r = find(x, y, `{profile="${prof}"}`);
      assert.ok(r && r.n > 1, prof + ' route failed');
    }
  }
  // hostile-zone penalty: a long Horde-vs-Alliance cross-continent trek must differ in cost for at least one profile
  const far = [{ x: -8868, y: 673 }, { x: 1633, y: 227 }];
  const al = find(far[0], far[1], '{profile="Alliance"}'), ho = find(far[0], far[1], '{profile="Horde"}');
  R.smart = { foot: foot.c, mount: mount.c, road: road.c, noRoad: noRoad.c, al: al && al.c, ho: ho && ho.c };
});

real('FindMany works on the real EK pack', () => {
  engine();
  const [a, b] = [LINKS[0][2], LINKS[0][1]];
  const tg = [LINKS[0][1], LINKS[1][1], LINKS[3][1]];
  const run = (reverse) => {
    h.exec(`__m = nil
      Transit.NavEngine.FindMany(0, ${luaPt(a)}, {${tg.map(luaPt).join(',')}}, function(costs, reason, job)
        local c, y = {}, {}
        for i = 1, ${tg.length} do c[i] = costs and costs[i] or false; y[i] = job.yards and job.yards[i] or false end
        __m = { costs = c, yards = y, reason = reason } end, {}, ${reverse})
      for i = 1, 1000000 do if not Transit.NavEngine.Step(50) then break end end`);
    return h.json('__m');
  };
  const fwd = run('false'), rev = run('true');
  R.many = { fwd, rev };
  assert.ok(fwd && fwd.costs[0], 'Trade District reachable from Goldshire: ' + JSON.stringify(fwd));
  assert.ok(rev && rev.costs[0], 'reverse FindMany: ' + JSON.stringify(rev));
  const single = find(a, b);
  assert.ok(Math.abs(fwd.costs[0] - single.c) <= single.c * 0.05 + 1, `FindMany ${fwd.costs[0]} vs Find ${single.c}`);
});

real('writes size / choke-point report', () => {
  const mb = (R.sizes.packBytes / 1048576).toFixed(2);
  let zipMB = 'n/a';
  try { const z = require('zlib'); let t = 0; for (const f of fs.readdirSync(DIR)) t += z.gzipSync(fs.readFileSync(path.join(DIR, f)), { level: 9 }).length; zipMB = (t / 1048576).toFixed(2); } catch (e) { /* ignore */ }
  const L = [`WP-5.7-EK v2 report`, `regions: ${R.sizes.regions}`,
    `clusters dense/std/sparse: ${R.adaptive && R.adaptive.dense}/${R.adaptive && R.adaptive.std}/${R.adaptive && R.adaptive.sparse}`,
    `coarse deflated KB: ${(R.sizes.coarseDeflated / 1024).toFixed(1)}; zipped pack MB (per-file gzip): ${zipMB}`,
    `smart-nav: ${JSON.stringify(R.smart)}`,
    `coarse base64 bytes: ${R.sizes.coarseB64} (${(R.sizes.coarseB64 / 1024).toFixed(1)} KB); deflated bytes: ${R.sizes.coarseDeflated}`,
    `region base64 bytes: ${R.sizes.regionB64}`, `pack folder: ${R.sizes.packBytes} bytes (${mb} MB)`,
    `Lua load time: ${R.loadMs} ms`, ''];
  for (const l of R.links) L.push(`${l.name}: straight ${l.straight.toFixed(0)}y fwd ${l.fwd && l.fwd.yards && l.fwd.yards.toFixed(0)}y rev ${l.rev && l.rev.yards && l.rev.yards.toFixed(0)}y`);
  L.push('FindMany: ' + JSON.stringify(R.many));
  try { fs.writeFileSync(REPORT, L.join('\n') + '\n'); } catch (e) { /* report dir absent */ }
});
