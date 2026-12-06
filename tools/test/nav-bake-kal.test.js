'use strict';
// WP-3D-KAL: choke-point regression for the full Kalimdor (map 1) bake in iZeroth_Transit_Nav_Kalimdor/.
// Loads Core/Heap.lua + Core/NavEngine.lua + every file in the sub-addon TOC into fengari and routes
// between Kalimdor's major hubs. Skips when the baked addon is absent.
// Optional: TRANSIT_NAV_REPORT=<file> appends a size / choke-point summary.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { newState, ROOT } = require('./lua-harness');
const { installEncodingShim } = require('./encoding-shim');

const NAME = 'iZeroth_Transit_Nav_Kalimdor';
const DIR = path.join(ROOT, NAME);
const TOC = path.join(DIR, NAME + '.toc');
const HAVE = fs.existsSync(TOC);
const real = HAVE ? test : test.skip;
const REPORT = process.env.TRANSIT_NAV_REPORT || null;
const R = { lines: [], pass: 0 };

const tocFiles = () => fs.readFileSync(TOC, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#'));
let H = null;
function engine() {
  if (H) return H;
  const h = installEncodingShim(newState());
  h.exec('Transit = {}; WS = Transit; TransitNavPacks = {}');
  h.file('Core/Heap.lua');
  h.file('Core/NavEngine.lua');
  for (const f of tocFiles()) h.file(path.posix.join(NAME, f));
  return (H = h);
}
const luaPt = (p) => `{x=${p.x},y=${p.y}}`;
function find(h, a, b, opts = '{}') {
  h.exec(`__r = nil
    __job = Transit.NavEngine.Find(1, ${luaPt(a)}, ${luaPt(b)}, function(pts, c, job)
      __r = { n = pts and #pts, c = c, yards = job.yards } end, ${opts})
    for i = 1, 1000000 do if not Transit.NavEngine.Step(100) then break end end`);
  return h.json('__r') || {};
}

// world (x, y) in the addon's coordinate frame, i.e. the task's quoted coordinates
const P = {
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
  const files = tocFiles();
  assert.ok(files.length >= 2);
  for (const f of files) assert.ok(fs.existsSync(path.join(DIR, f)), 'missing ' + f);
  const onDisk = fs.readdirSync(DIR).filter(f => f.endsWith('.lua'));
  assert.deepEqual(onDisk.sort(), files.slice().sort(), 'every .lua is listed in the TOC and vice versa');
  for (const f of fs.readdirSync(DIR)) {
    assert.ok(!/polestar|wayspirit|^LICENSE$|^NOTICE/i.test(f), 'legacy file ' + f);
    assert.ok(!/polestar/i.test(fs.readFileSync(path.join(DIR, f), 'latin1').slice(0, 4096)), 'Polestar reference in ' + f);
  }
  const toc = fs.readFileSync(TOC, 'utf8');
  assert.ok(/LoadOnDemand:\s*1/.test(toc) && !/GPL/i.test(toc));
  const h = engine();
  const s = h.json(`(function() local p = TransitNavPacks[1]; local n = 0; for _ in pairs(p.regions) do n = n + 1 end
    return { schema = p.schema, map = p.map, enc = p.encoding, cs = p.cellSize, n = n, coarse = #p.coarse.portals + #p.coarse.edges,
             avail = Transit.NavEngine.Available(1) } end)()`);
  assert.equal(s.schema, 1); assert.equal(s.map, 1); assert.equal(s.enc, 'b64zlib');
  assert.ok(s.n > 100, 'regions ' + s.n);
  assert.ok(s.coarse < 500 * 1024, `coarse b64 ${s.coarse} bytes`);
  assert.equal(s.avail, true);
  let total = 0; for (const f of fs.readdirSync(DIR)) total += fs.statSync(path.join(DIR, f)).size;
  R.lines.push(`regions=${s.n} coarse_b64_bytes=${s.coarse} cellSize=${s.cs} pack_bytes=${total} (${(total / 1048576).toFixed(2)} MB)`);
});

for (const [label, a, b] of PAIRS) {
  real('choke point: ' + label, () => {
    const h = engine();
    const fw = find(h, P[a], P[b]), rv = find(h, P[b], P[a]);
    assert.ok(fw.n >= 2 && fw.c > 0, `${label}: no forward route (${JSON.stringify(fw)})`);
    assert.ok(rv.n >= 2 && rv.c > 0, `${label}: no reverse route`);
    const straight = Math.hypot(P[a].x - P[b].x, P[a].y - P[b].y);
    assert.ok(fw.yards >= straight * 0.95, `route shorter than straight line? ${fw.yards} < ${straight}`);
    R.pass++;
    R.lines.push(`PASS ${label}: ${fw.yards.toFixed(0)} yd (straight ${straight.toFixed(0)}), cost ${fw.c.toFixed(0)}, ${fw.n} pts`);
  });
}

real('FindMany from Crossroads reaches every hub and agrees with Find', () => {
  const h = engine();
  const names = ['vos', 'razorHill', 'astranaar', 'mulgore', 'bloodhoof', 'ratchet', 'auberdine', 'gadgetzan', 'steamwheedle'];
  const tg = names.map(n => luaPt(P[n])).join(',');
  const run = (rev) => {
    h.exec(`__m = nil
      Transit.NavEngine.FindMany(1, ${luaPt(P.crossroads)}, {${tg}}, function(costs, reason, job)
        local c = {}; for i = 1, ${names.length} do c[i] = costs and costs[i] or false end
        __m = { c = c, reason = reason } end, {}, ${rev})
      for i = 1, 1000000 do if not Transit.NavEngine.Step(100) then break end end`);
    return h.json('__m');
  };
  for (const rev of ['false', 'true']) {
    const m = run(rev);
    assert.ok(m && m.c, 'FindMany produced no result: ' + JSON.stringify(m));
    names.forEach((n, i) => assert.ok(m.c[i] > 0, `FindMany(${rev}) cannot reach ${n}`));
    if (rev === 'false') {
      const one = find(h, P.crossroads, P.ratchet);
      const i = names.indexOf('ratchet');
      assert.ok(Math.abs(one.c - m.c[i]) <= m.c[i] * 0.05 + 1, `Find ${one.c} ~ FindMany ${m.c[i]}`);
    }
  }
  R.pass++;
  R.lines.push('PASS FindMany forward + reverse from Crossroads to 9 hubs');
});

real('Thunder Bluff mesa is an elevator-only island (documented navmesh gap)', () => {
  const r = find(engine(), P.tb, P.bloodhoof);
  assert.equal(r.n, undefined, 'mesa unexpectedly connected by ground: update the choke-point list');
  R.lines.push('NOTE Thunder Bluff mesa <-> Mulgore plain: no ground link (elevators are transports, not navmesh)');
});

test('write report', { skip: !HAVE || !REPORT }, () => {
  fs.writeFileSync(REPORT, `WP-3D-KAL Kalimdor bake report\nchoke-point/FindMany passes: ${R.pass}\n` + R.lines.join('\n') + '\n');
});
