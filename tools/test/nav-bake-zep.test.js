'use strict';
// WP-3D-ZEP: regression suite for the baked Zephras Isle (map 2991) LoadOnDemand nav sub-addon.
// Loads Core/Heap.lua + Core/NavEngine.lua + every Lua file listed in the sub-addon TOC into fengari and
// checks TOC completeness, pack schema / size budgets, island hub and landmark walks (docks, TaxiNode,
// multi-cluster traversals) and FindMany forward / reverse. Skipped when the sub-addon is not generated.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { newState, ROOT } = require('./lua-harness');
const { installEncodingShim } = require('./encoding-shim');

const DIR = path.join(ROOT, 'iZeroth_Transit_Nav_Zephras');
const TOC = path.join(DIR, 'iZeroth_Transit_Nav_Zephras.toc');
const REPORT = process.env.TRANSIT_ZEP_REPORT || '/home/nikolai/dev/trinity-extract-out/wp57-zep-v2-report.txt';
const HAVE = fs.existsSync(TOC);
const real = HAVE ? test : test.skip;

const tocFiles = () => fs.readFileSync(TOC, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#'));
const MAP = 2991;
// Hubs on map 2991 (Data/Graph.lua): the two zeppelin docks. Landmarks are probed spike coordinates.
const P = {
  dockDA: { x: 1848.3, y: 569.1 },     // dk:ZI_DA:2 (Alliance, to Dalaran)
  dockMU: { x: 1952.1, y: 1017.1 },    // dk:ZI_MU:2 (Horde, to Mulgore)
  taxi: { x: 3014, y: 135 },           // TaxiNode platform
  ledge: { x: 2998, y: 102 },
  west: { x: 2599, y: 391 },
  east: { x: 3825, y: 1468 },
};
const luaPt = (p) => `{x=${p.x},y=${p.y}${typeof p.z === 'number' ? ',z=' + p.z : ''}}`;

let H = null;
const R = { paths: [], many: null, sizes: null, loadMs: 0 };
function engine() {
  if (H) return H;
  const h = installEncodingShim(newState());
  h.exec('Transit = {}; WS = Transit');
  h.file('Core/Heap.lua');
  h.file('Core/NavEngine.lua');
  h.exec('TransitNavPacks = TransitNavPacks or {}');
  const t0 = Date.now();
  for (const f of tocFiles().filter(f => f.endsWith('.lua'))) h.file('iZeroth_Transit_Nav_Zephras/' + f);
  R.loadMs = Date.now() - t0;
  return (H = h);
}
function find(h, a, b) {
  const t0 = Date.now();
  h.exec(`__r = nil
    __job = Transit.NavEngine.Find(${MAP}, ${luaPt(a)}, ${luaPt(b)}, function(pts, c, job)
      __r = { pts = pts, c = c, yards = job.yards } end)
    for i = 1, 1000000 do if not Transit.NavEngine.Step(50) then break end end`);
  const r = h.json('__r') || {};
  return Object.assign({ pts: null }, r, { ms: Date.now() - t0 });
}
function findMany(h, p, targets, reverse) {
  h.exec(`__r = nil
    Transit.NavEngine.FindMany(${MAP}, ${luaPt(p)}, {${targets.map(luaPt).join(',')}}, function(costs, reason, job)
      local c = {}
      for i = 1, ${targets.length} do c[i] = costs and costs[i] or false end
      __r = { costs = c, reason = reason } end, {}, ${reverse ? 'true' : 'false'})
    for i = 1, 1000000 do if not Transit.NavEngine.Step(50) then break end end`);
  return h.json('__r');
}
const straight = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
function luacCheck(file) {
  if (process.platform === 'win32') {
    const m = /^\\\\wsl(?:\.localhost|\$)\\[^\\]+(\\.*)$/i.exec(file);
    if (!m) return { skipped: 'not a WSL path' };
    const r = spawnSync('wsl.exe', ['-e', '/usr/bin/luac5.1', '-p', m[1].replace(/\\/g, '/')], { encoding: 'utf8' });
    if (r.error || r.status === null) return { skipped: 'wsl.exe unavailable' };
    return { status: r.status, err: (r.stderr || '') + (r.stdout || '') };
  }
  if (!fs.existsSync('/usr/bin/luac5.1')) return { skipped: 'no /usr/bin/luac5.1' };
  const r = spawnSync('/usr/bin/luac5.1', ['-p', file], { encoding: 'utf8' });
  return { status: r.status, err: r.stderr };
}

real('TOC is complete, Lua 5.1 clean, clean-room and within size budgets', () => {
  const lua = tocFiles().filter(f => f.endsWith('.lua'));
  assert.ok(lua.includes('Map2991.lua') && lua.some(f => /^Regions_\d+\.lua$/.test(f)), 'Map + Regions files listed');
  const toc = fs.readFileSync(TOC, 'utf8');
  assert.match(toc, /^## LoadOnDemand: 1$/m);
  assert.match(toc, /^## Dependencies: iZeroth_Transit$/m);
  assert.doesNotMatch(toc, /OptionalDeps/i);
  let total = 0;
  for (const f of lua) {
    const p = path.join(DIR, f);
    assert.ok(fs.existsSync(p), `${f} listed in the TOC exists`);
    const st = fs.statSync(p); total += st.size;
    assert.ok(st.size < 1.3 * 1024 * 1024, `${f} under the chunk budget (${st.size})`);
    const r = luacCheck(p);
    if (!r.skipped) assert.equal(r.status, 0, `${f}: ${r.err}`);
  }
  // every .lua on disk is listed (nothing orphaned)
  const onDisk = fs.readdirSync(DIR).filter(f => f.endsWith('.lua')).sort();
  assert.deepEqual(onDisk, lua.slice().sort());
  for (const f of fs.readdirSync(DIR)) assert.doesNotMatch(fs.readFileSync(path.join(DIR, f), 'utf8'), /polestar/i, `${f} is clean-room`);
  const folder = fs.readdirSync(DIR).reduce((s, f) => s + fs.statSync(path.join(DIR, f)).size, 0);
  assert.ok(folder < 2 * 1024 * 1024, `pack folder ${folder} bytes`);
  R.sizes = { luaBytes: total, folderBytes: folder, files: lua };
});

real('TransitNavPacks[2991] schema, regions, coarse graph < 500 KB', () => {
  const h = engine();
  const s = h.json(`(function()
    local p = TransitNavPacks[${MAP}]
    local n, fine = 0, 0
    for _, v in pairs(p.regions) do n = n + 1; fine = fine + #v end
    local coarse = 0
    for _, v in pairs(p.coarse) do if type(v) == 'string' then coarse = coarse + #v end end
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
  const h = engine();
  const cases = [
    ['dk:ZI_DA:2 -> dk:ZI_MU:2', P.dockDA, P.dockMU, 1],
    ['dk:ZI_DA:2 -> west shore', P.dockDA, P.west, 1],
    ['dk:ZI_MU:2 -> west shore', P.dockMU, P.west, 1],
    ['dk:ZI_MU:2 -> east end (multi-cluster)', P.dockMU, P.east, 2],
    ['west shore -> east end (multi-cluster)', P.west, P.east, 2],
    ['TaxiNode -> upper ledge', P.taxi, P.ledge, 1],
  ];
  for (const [name, a, b, minRatio] of cases) {
    const f = find(h, a, b), r = find(h, b, a);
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
  const iso = find(h, P.dockDA, P.taxi);
  assert.equal(iso.pts, null, 'TaxiNode platform is not walkable from the docks');
  // a long path crosses several 533 yd clusters
  const long = R.paths.find(p => p.name.startsWith('west shore -> east'));
  assert.ok(long.yards > 1066, 'spans 3+ clusters');
});

real('FindMany forward and reverse agree with Find on the real pack', () => {
  const h = engine();
  const tg = [P.dockMU, P.west, P.east, P.taxi];
  const fw = findMany(h, P.dockDA, tg, false), rv = findMany(h, P.dockDA, tg, true);
  assert.ok(fw && rv, 'callbacks fired');
  for (let i = 0; i < 3; i++) {
    assert.ok(fw.costs[i] !== false, `forward target ${i} reachable`);
    assert.ok(rv.costs[i] !== false, `reverse target ${i} reachable`);
    const one = find(h, P.dockDA, tg[i]);
    assert.ok(Math.abs(one.c - fw.costs[i]) <= one.c * 0.1 + 5, `target ${i}: Find ${one.c} ~ FindMany ${fw.costs[i]}`);
    assert.ok(Math.abs(fw.costs[i] - rv.costs[i]) <= Math.max(fw.costs[i], rv.costs[i]) * 0.25 + 5, `target ${i}: fw ${fw.costs[i]} ~ rv ${rv.costs[i]}`);
  }
  assert.equal(fw.costs[3], false, 'TaxiNode unreachable forward');
  assert.equal(rv.costs[3], false, 'TaxiNode unreachable reverse');
  const tx = findMany(h, P.taxi, [P.ledge, P.dockDA], false), txr = findMany(h, P.taxi, [P.ledge], true);
  assert.ok(tx.costs[0] !== false && tx.costs[1] === false);
  assert.ok(txr.costs[0] !== false);
  R.many = { fw: fw.costs, rv: rv.costs, taxi: tx.costs, taxiRev: txr.costs };
});

test.after(() => {
  if (!HAVE || !R.sizes) return;
  const f = (n) => (typeof n === 'number' ? Math.round(n * 100) / 100 : n);
  const L = ['WP-5.7-ZEP: Zephras Isle (map 2991) schema v2 bake + pack regression summary', ''];
  L.push(`pack folder: ${R.sizes.folderBytes} B (${f(R.sizes.folderBytes / 1024)} KB / ${f(R.sizes.folderBytes / 1048576)} MB); lua ${R.sizes.luaBytes} B; files ${R.sizes.files.join(', ')}`);
  if (R.pack) L.push(`regions ${R.pack.regions}; fine b64 ${R.pack.fine} B; coarse b64 ${R.pack.coarse} B (${f(R.pack.coarse / 1024)} KB); cell ${R.pack.cs}; build ${R.pack.build}`);
  L.push(`fengari load of TOC files: ${R.loadMs} ms`, '', '== paths (cost, yards, waypoints, straight, ms) ==');
  for (const p of R.paths) L.push(`  ${p.name}: cost ${f(p.c)} (rev ${f(p.rc)}), ${f(p.yards)} yd, ${p.n} pts, straight ${f(p.straight)}, ${p.ms} ms`);
  L.push('  dk:ZI_DA:2 -> TaxiNode: no path (isolated platform, expected)');
  if (R.many) L.push('', '== FindMany from dk:ZI_DA:2 -> [dockMU, west, east, taxi] ==', `  forward ${JSON.stringify(R.many.fw)}`, `  reverse ${JSON.stringify(R.many.rv)}`, `  from TaxiNode -> [ledge, dockDA] ${JSON.stringify(R.many.taxi)}`);
  try { fs.writeFileSync(REPORT, L.join('\n') + '\n'); } catch (e) { /* report dir absent */ }
});
