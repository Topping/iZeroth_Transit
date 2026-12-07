'use strict';
// WP-5.6: live smart-nav options (State.NavOpts), their forwarding by Terrain into WS.NavEngine,
// the Spirit elevator hint and the two RouteSheet settings toggles. Fengari + wow-mock.lua.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { newState, readToc, ROOT } = require('./lua-harness');

const TOC = readToc('iZeroth_Transit.toc');

// The host addon is a sibling checkout (../iZeroth) or IZEROTH_DIR. Standalone CI and isolated worktrees
// do not have it, so only the hosted-UI test skips; every standalone assertion still runs.
const IZEROTH_DIR = path.resolve(ROOT, process.env.IZEROTH_DIR || path.join('..', 'iZeroth'));
const IZEROTH_FILES = ['Base.lua', 'Kit.lua', 'Phone.lua', 'Apps.lua'];
const HAVE_IZEROTH = IZEROTH_FILES.every(f => fs.existsSync(path.join(IZEROTH_DIR, f)));
const NO_IZEROTH = HAVE_IZEROTH ? false
  : `iZeroth host addon not found at ${IZEROTH_DIR} (set IZEROTH_DIR or check out ../iZeroth)`;

function boot() {
  const h = newState();
  h.file('tools/test/wow-mock.lua');
  for (const f of TOC) h.file(f);
  h.exec(`
    __fire("ADDON_LOADED", "iZeroth_Transit")
    __fire("PLAYER_LOGIN")
    __fire("PLAYER_ENTERING_WORLD")
    for i = 1, 40 do __tick(0.05) end
  `);
  return h;
}

test('State.NavOpts: faction, ghost, pace, swim and settings', () => {
  const h = boot();
  const o = h.json(`(function()
    local S, out = Transit.State, {}
    __mock.speed = 0
    __mock.faction = "Alliance"
    out.ally = S.NavOpts()
    __mock.faction = "Horde"
    out.horde = S.NavOpts()
    IsMounted = function() return true end
    __mock.speed = 14
    out.mounted = S.NavOpts()
    IsMounted = function() return false end
    __mock.speed = 7
    out.foot = S.NavOpts()
    UnitIsGhost = function() return true end
    out.ghost = S.NavOpts()
    UnitIsGhost = nil
    TransitDB.ui.preferRoads = false
    TransitDB.ui.allowDropShortcuts = false
    out.off = S.NavOpts()
    out.over = S.NavOpts({ waterWalking = true, ghost = true })
    return out
  end)()`);
  assert.equal(o.ally.profile, 'Alliance');
  assert.equal(o.horde.profile, 'Horde');
  assert.equal(o.ally.ghost, false);
  assert.equal(o.ally.mountSpeed, 1);
  assert.equal(o.ally.footSpeed, 1);
  assert.equal(o.ally.swimSpeed, 0.67);
  assert.equal(o.ally.preferRoads, true);
  assert.equal(o.ally.allowDrops, true);
  assert.equal(o.ally.waterWalking, false);
  assert.ok(Math.abs(o.mounted.mountSpeed - 2) < 1e-9, 'mounted at 14 yd/s = 2.0');
  assert.equal(o.foot.mountSpeed, 1);
  assert.equal(o.ghost.ghost, true);
  assert.ok(o.ghost.mountSpeed >= 1);
  assert.equal(o.off.preferRoads, false);
  assert.equal(o.off.allowDrops, false);
  assert.equal(o.over.waterWalking, true);
  assert.equal(o.over.ghost, true);
});

test('Terrain forwards live opts to NavEngine.Find / FindMany; a changed setting is not served from cache', () => {
  const h = boot();
  const o = h.json(`(function()
    local out = { find = {}, many = {} }
    local ne = Transit.NavEngine
    ne.Available = function() return true end
    ne.Find = function(map, a, b, cb, opts) out.find[#out.find + 1] = opts; return {} end
    ne.FindMany = function(map, p, t, cb, opts, rev) out.many[#out.many + 1] = opts; return {} end
    ne.Cancel = function() end
    local T = Transit.Terrain
    __mock.faction = "Alliance"
    T.Lead(0, 1, 1, 50, 50, function() end)
    T.Lead(0, 1, 1, 50, 50, function() end, { ghost = true })
    T.PathAsync(0, 1, 1, 90, 90, function() end)
    TransitDB.ui.preferRoads = false
    T.PathAsync(0, 1, 1, 90, 90, function() end)
    T.Costs({ hubs = { { map = 0, x = 10, y = 10 } } }, { origin = { map = 0, x = 1, y = 1 }, dest = { map = 0, x = 80, y = 80 } })
    return out
  end)()`);
  assert.equal(o.find[0].profile, 'Alliance');
  assert.equal(o.find[0].ghost, false);
  assert.equal(o.find[0].allowDrops, true);
  assert.equal(o.find[1].ghost, true, 'corpse run override');
  assert.equal(o.find[2].preferRoads, true);
  assert.equal(o.find.length, 4, 'PathAsync re-searches after preferRoads changed');
  assert.equal(o.find[3].preferRoads, false);
  assert.ok(o.many.length >= 1);
  assert.equal(o.many[0].preferRoads, false);
  assert.equal(o.many[0].profile, 'Alliance');
});

test('Spirit surfaces "Take <label>" near an elevator waypoint', () => {
  const h = boot();
  const o = h.json(`(function()
    local SP = Transit.Spirit
    __mock.inst, __mock.px, __mock.py = 1, 0, 0
    SP.Start({ { x = 0, y = 0 }, { x = 10, y = 0 }, { x = 10, y = 0, kind = "elevator", label = "Thunder Bluff Lift" }, { x = 10, y = 30 } }, 1)
    local out = { start = SP.Hint() }
    SP.OnUpdate(100)
    out.hint = SP.hint
    SP.Start({ { x = 0, y = 0 }, { x = 200, y = 0 }, { x = 200, y = 0, kind = "elevator", label = "Far Lift" }, { x = 200, y = 30 } }, 1)
    SP.OnUpdate(200)
    out.far = SP.hint
    SP.Stop()
    out.stopped = SP.hint
    return out
  end)()`);
  assert.equal(o.hint, 'Take Thunder Bluff Lift');
  assert.ok(o.far == null);
  assert.ok(o.stopped == null);
});

test('RouteSheet toggles persist preferRoads / allowDropShortcuts', () => {
  const h = boot();
  const o = h.json(`(function()
    local out = { defaults = { Transit.Nav.Settings().preferRoads, Transit.Nav.Settings().allowDropShortcuts } }
    Transit.RouteSheet.ToggleSettings()
    local pop = Transit.RouteSheet.Popover()
    out.found = pop ~= nil
    local labels = {}
    for _, t in ipairs(pop.toggles) do
      local txt = t.text:GetText()
      labels[#labels + 1] = txt
      if txt == "Prefer roads" or txt == "Safe ledge shortcuts" then __script(t, "OnClick") end
    end
    out.labels = labels
    out.after = { TransitDB.ui.preferRoads, TransitDB.ui.allowDropShortcuts }
    return out
  end)()`);
  assert.deepEqual(o.defaults, [true, true]);
  assert.ok(o.labels.includes('Prefer roads') && o.labels.includes('Safe ledge shortcuts'));
  assert.deepEqual(o.after, [false, false]);
});

// ---------------------------------------------------------------------------
//  v0.4.2 hotfix: flight points, phone settings, RouteSheet chips, pack status
// ---------------------------------------------------------------------------
test('State.RefreshTaxi never trusts isUndiscovered == false (Forever marks every node that way)', () => {
  const h = newState();
  h.file('tools/test/wow-mock.lua');
  h.exec(`C_TaxiMap.GetTaxiNodesForMap = function(m)
    if m == 1414 then return { { nodeID = 23, name = "Orgrimmar", isUndiscovered = false }, { nodeID = 25, name = "Crossroads", isUndiscovered = false } } end
    return {}
  end`);
  for (const f of TOC) h.file(f);
  h.exec(`
    __fire("ADDON_LOADED", "iZeroth_Transit")
    __fire("PLAYER_LOGIN")
    for i = 1, 40 do __tick(0.05) end
    local n = Transit.State.RefreshTaxi()
    local _, count = Transit.State.KnownTaxi()
    __out = { n = n, count = count, api = Transit.State.CharDB().taxiFromMapApi }
  `);
  const o = h.json('__out');
  assert.equal(o.n, 0);
  assert.equal(o.count, 0);
  assert.ok(o.api == null);
});

test('TAXI_VERSION 3 wipes a polluted taxiVersion 2 cache on load', () => {
  const h = boot();
  const o = h.json(`(function()
    local c = Transit.State.CharDB()
    c.taxi = { [23] = true, [25] = true }; c.taxiFromMapApi = true; c.taxiVersion = 2
    local c2 = Transit.State.CharDB()
    local n = 0
    for _ in pairs(c2.taxi) do n = n + 1 end
    return { n = n, api = c2.taxiFromMapApi, v = c2.taxiVersion }
  end)()`);
  assert.equal(o.n, 0);
  assert.ok(o.api == null);
  assert.equal(o.v, 3);
});

test('iZeroth Phone settings list registers every Smart Nav switch', () => {
  // PhoneApps builds its list from Nav.SETTINGS (Core/Main.lua); parity is checked at runtime in ui-flow.test.js
  const phone = fs.readFileSync(path.join(ROOT, 'UI', 'PhoneApps.lua'), 'utf8');
  assert.ok(phone.includes('Nav.SETTINGS'), 'PhoneApps settings come from Nav.SETTINGS');
  const main = fs.readFileSync(path.join(ROOT, 'Core', 'Main.lua'), 'utf8');
  const settings = main.slice(main.indexOf('Nav.SETTINGS = {'));
  for (const [label, key] of [['Prefer roads', 'preferRoads'], ['Safe ledge shortcuts', 'allowDropShortcuts'],
    ['Suggest land & re-book flights', 'allowSplitFlights'], ['Flight pill outside a trip', 'adHocFlightPill']]) {
    assert.ok(new RegExp(`key = "${key}",\\s*label = "${label.replace(/[&]/g, '\\$&')}"`).test(settings), label);
  }
});

test('hosted RouteSheet shows Roads / Safe drops chips; clicking toggles, forgets terrain and replans', { skip: NO_IZEROTH }, () => {
  const h = newState();
  h.file('tools/test/wow-mock.lua');
  h.exec('__mock.knowGadgetzan = true');
  for (const f of IZEROTH_FILES) h.file(path.join(IZEROTH_DIR, f));
  for (const f of TOC) h.file(f);
  h.exec(`
    local function ticks(n) for i = 1, n do __tick(0.05) end end
    __fire("ADDON_LOADED", "iZeroth_Transit")
    __fire("PLAYER_LOGIN")
    __fire("PLAYER_ENTERING_WORLD")
    ticks(80)
    Transit.Jobs.sliceMs = 250
    iZeroth.SetMode(false); iZeroth.SetMode(true); ticks(10)
    __script(iZeroth.AppButton("transit"), "OnClick"); ticks(6)
    local eb = Transit.Palette.Edit()
    eb:SetText("gadg"); __script(eb, "OnTextChanged", true)
    __script(eb, "OnEnterPressed")
    for i = 1, 6000 do __tick(0.05); local s = Transit.RouteSheet.State(); if s.shown and not s.loading then break end end
    local forgets = 0
    local orig = Transit.Terrain.Forget
    Transit.Terrain.Forget = function(...) forgets = forgets + 1; return orig(...) end
    local chips = Transit.RouteSheet.NavOptChips()
    local out = { hosted = Transit.RouteSheet.Hosted(), n = chips and #chips or 0, labels = {}, shown = {} }
    for i, c in ipairs(chips or {}) do out.labels[i] = c.text:GetText(); out.shown[i] = c:IsShown() end
    out.before = { Transit.Nav.Settings().preferRoads, Transit.Nav.Settings().allowDropShortcuts }
    for _, c in ipairs(chips) do __script(c, "OnClick") end
    out.after = { Transit.Nav.Settings().preferRoads, Transit.Nav.Settings().allowDropShortcuts }
    out.forgets = forgets
    __out = out
  `);
  const o = h.json('__out');
  assert.equal(o.hosted, true);
  assert.deepEqual(o.labels, ['Roads', 'Safe drops']);
  assert.deepEqual(o.shown, [true, true]);
  assert.deepEqual(o.before, [true, true]);
  assert.deepEqual(o.after, [false, false]);
  assert.equal(o.forgets, 2);
});

test('NavEngine.Status / Terrain.Status report pack and decoder state', () => {
  const h = boot();
  const o = h.json(`(function()
    local E, T = Transit.NavEngine, Transit.Terrain
    local out = {}
    local saved = C_EncodingUtil
    C_EncodingUtil = nil
    out.noDecoder = E.Status(0)
    out.unknown = E.Status(12345)
    C_EncodingUtil = { DecodeBase64 = function() end, DecompressString = function() end }
    C_AddOns = C_AddOns or {}
    local savedL = C_AddOns.IsAddOnLoadable
    C_AddOns.IsAddOnLoadable = function() return true end
    out.ready = E.Status(0)
    C_AddOns.IsAddOnLoadable = savedL
    C_EncodingUtil = saved
    out.terrain = T.Status(0)
    return out
  end)()`);
  assert.equal(o.noDecoder, 'C_EncodingUtil unavailable');
  assert.equal(o.unknown, 'no pack');
  assert.equal(o.ready, 'EK ready (LoadOnDemand)');
  assert.match(o.terrain, /terrain router \[/);
});
