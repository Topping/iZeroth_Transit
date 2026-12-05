'use strict';
// clock.test.js - Core/Clock.lua (the AzerothTripview timing port) in fengari against the mock API:
// departure maths for a known epoch, the source-preference rule, and a synthetic ride recovering the epoch.

const test = require('node:test');
const assert = require('node:assert/strict');
const { newState } = require('./lua-harness');

function session() {
  const h = newState();
  h.file('tools\\test\\wow-mock.lua');
  for (const f of ['Data\\Graph.lua', 'Data\\Routes.lua', 'Core\\State.lua', 'Core\\Clock.lua']) h.file(f);
  h.exec('AzerothTripviewDB = nil; __fire("PLAYER_LOGIN"); C = Transit.Clock; NOW = Transit.State.Now()');
  return h;
}
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);

test('next departure for a known epoch, including a dock whose stay wraps over the loop end', () => {
  const h = session();
  // MH_TH (P 329.31492; Menethil 54.307-114.307, Theramore 217.990-277.990) at loop time 100 and 300;
  // FM_FC (P 317.0442; Feathermoon 287.040-30.000 wraps, Forgotten Coast 90.108-150.108) at 10 and 200
  const rows = h.json(`(function()
    local out = {}
    for _, c in ipairs({ { "MH_TH", 100 }, { "MH_TH", 300 }, { "FM_FC", 10 }, { "FM_FC", 200 } }) do
      Transit.State.DB().clock = {}
      C.Calibrate(c[1], NOW - c[2], 0.5, "ride", nil, NOW)
      local got = {}
      for _, row in ipairs(C.Board(NOW)) do
        if row.route == c[1] then got[#got + 1] = { from = row.from, d = row.departsIn, docked = row.docked, est = row.estimated, src = row.src } end
      end
      table.sort(got, function(a, b) return a.from < b.from end)
      out[#out + 1] = got
    end
    return out end)()`);
  const [mh100, mh300, fm10, fm200] = rows;
  // sorted by place name: Menethil Harbor < Theramore Isle
  near(mh100[0].d, 14.307, 1e-6, 'MH_TH c=100 Menethil'); assert.equal(mh100[0].docked, true);
  near(mh100[1].d, 177.990, 1e-6, 'MH_TH c=100 Theramore'); assert.equal(mh100[1].docked, false);
  near(mh300[0].d, 143.62192, 1e-6, 'MH_TH c=300 Menethil (next loop)'); assert.equal(mh300[0].docked, false);
  near(mh300[1].d, 307.30492, 1e-6, 'MH_TH c=300 Theramore (just left)');
  assert.equal(mh100[0].est, false); assert.equal(mh100[0].src, 'ride');
  const fmF = fm10.find(r => /Feathermoon/.test(r.from)), fmC = fm10.find(r => !/Feathermoon/.test(r.from));
  near(fmF.d, 20, 1e-6, 'FM_FC c=10 Feathermoon (stay spans the wrap)'); assert.equal(fmF.docked, true);
  near(fmC.d, 140.108, 1e-6, 'FM_FC c=10 other dock');
  const fmF2 = fm200.find(r => /Feathermoon/.test(r.from));
  near(fmF2.d, 147.0442, 1e-6, 'FM_FC c=200 Feathermoon'); assert.equal(fmF2.docked, false);
  // no reading at all: half a loop, flagged estimated
  const est = h.json('(function() Transit.State.DB().clock = {}; Transit.Clock.ServerClock.disabled = true; Transit.Clock._seed.dirty = true; local b = C.Board(NOW); return b[1] end)()');
  assert.equal(est.estimated, true);
  near(est.departsIn, est.period / 2, 1e-9, 'estimated wait');
});

test('source preference follows Tripview Calibrate', () => {
  const h = session();
  const r = h.json(`(function()
    local P, out = 329.31492, {}
    Transit.State.DB().clock = {}
    out.seed1 = C.Calibrate("MH_TH", NOW - 50, 4, "seed", "x", NOW)
    out.rideOverSeed = C.Calibrate("MH_TH", NOW - 80, 0.5, "ride", nil, NOW)
    out.seedOverRide = C.Calibrate("MH_TH", NOW - 10, 4, "seed", nil, NOW + 10)
    out.shareWithin6h = C.Calibrate("MH_TH", NOW - 20, 1, "share", "Bob", NOW + 600)
    out.agreeLessPrecise = C.Calibrate("MH_TH", NOW - 80.3, 2, "share", "Bob", NOW + 700)
    out.atAfterConfirm = C.Reading("MH_TH").at - NOW
    out.olderDisagree = C.Calibrate("MH_TH", NOW - 30, 0.4, "ride", nil, NOW - 100)
    out.newerRide = C.Calibrate("MH_TH", NOW - 30, 0.4, "ride", nil, NOW + 800)
    out.shareAfter6h = C.Calibrate("MH_TH", NOW - 60, 1, "share", "Bob", NOW + 800 + 21700)
    local s = C.Reading("MH_TH")
    out.final = { src = s.src, by = s.by }
    return out end)()`);
  assert.equal(r.seed1, true);
  assert.equal(r.rideOverSeed, true, 'a real reading replaces a seed');
  assert.equal(r.seedOverRide, false, 'a seed never replaces a real reading');
  assert.equal(r.shareWithin6h, false, 'your own ride beats a disagreeing share for six hours');
  assert.equal(r.agreeLessPrecise, false, 'an agreeing, less precise reading only confirms');
  near(r.atAfterConfirm, 700, 1e-6, 'confirmation moves `at`');
  assert.equal(r.olderDisagree, false, 'an older disagreeing reading is dropped');
  assert.equal(r.newerRide, true, 'a newer disagreeing ride wins');
  assert.equal(r.shareAfter6h, true, 'after six hours a share wins');
  assert.deepEqual(r.final, { src: 'share', by: 'Bob' });
});

test('a synthetic ride along the MH_TH trace recovers its epoch', () => {
  const h = session();
  const r = h.json(`(function()
    Transit.State.DB().clock = {}
    local P = 329.31492
    local E = NOW - 140.37                        -- 26 s out of Menethil
    __mock.speed = 0
    local function place()
      local c = (Transit.State.Now() - E) % P
      local m, x, y, hx, hy = C.PosAt("MH_TH", c)
      __mock.inst, __mock.px, __mock.py = m, x + 4 * hx - 2 * hy, y + 4 * hy + 2 * hx   -- 4 yd ahead, 2 aside
    end
    for i = 1, 400 do place(); __tick(0.05); if (C.Reading("MH_TH") or {}).src == "ride" then break end end
    for i = 1, 100 do place(); __tick(0.05) end
    local s = C.Reading("MH_TH")
    return { src = s and s.src, err = s and C.Wrap(s.e - E, P), q = s and s.q }
  end)()`);
  console.log(`# ride fit: epoch error ${r.err && r.err.toFixed(3)} s, claimed q ${r.q}`);
  assert.equal(r.src, 'ride');
  assert.ok(r.q <= 6, 'accepted fits are within 6 s');
  assert.ok(Math.abs(r.err) <= Math.max(r.q, 1), `error ${r.err} within q ${r.q} (Tripview: rides time a ship to about a second)`);
});

test('wire format: a Tripview S| message is accepted, a Q| gets an answer', () => {
  const h = session();
  const r = h.json(`(function()
    Transit.State.DB().clock = {}
    local sent = {}
    C_ChatInfo = { SendAddonMessage = function(p, t, ch) sent[#sent + 1] = p .. " " .. ch .. " " .. t end }
    IsInGuild = function() return true end
    local at = math.floor(NOW) - 60
    C.Receive("AzTripview", string.format("S|OG_UC|%.2f|%.1f|%d|r", NOW - 77, 0.6, at), "GUILD", "Someone-Realm")
    local s = C.Reading("OG_UC")
    C.Receive("AzTripview", "Q|OG_UC,BOGUS", "GUILD", "Other")
    for i = 1, 200 do __tick(0.05) end
    return { src = s.src, q = s.q, by = s.by, sent = sent }
  end)()`);
  assert.equal(r.src, 'share');
  assert.equal(r.q, 1, 'share accuracy is at least 1 s');
  assert.equal(r.by, 'Someone-Realm');
  const answers = r.sent.filter(m => / S\|/.test(m));
  assert.equal(answers.length, 1, 'a relayed reading answers the question: ' + JSON.stringify(r.sent));
  assert.ok(r.sent.some(m => /^AzTripview GUILD Q\|/.test(m)), 'the background query asks about untimed/seeded routes');
  assert.match(answers[0],/^AzTripview GUILD S\|OG_UC\|\d+\.\d\d\|1\.0\|\d+\|s$/);
});
