'use strict';
// Known flight path tracking & filtering tests (Core/State.lua + Core/Main.lua + Core/Router.lua).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { newState, ROOT } = require('./lua-harness');

const TOC = fs.readFileSync(path.join(ROOT, 'iZeroth_Transit.toc'), 'utf8')
  .split(/\r?\n/).filter(l => l && !l.startsWith('#')).map(l => l.trim());

function boot(setupLua = '') {
  const h = newState();
  h.file('tools\\test\\wow-mock.lua');
  if (setupLua) h.exec(setupLua);
  for (const f of TOC) h.file(f);
  return h;
}

test('with no flight paths discovered, KnownTaxi is empty (never "all") and routing does not suggest flights', () => {
  // Real WoW MapTaxiNodeInfo has no isUndiscovered field and may list all map nodes
  const h = boot(`
    C_TaxiMap.GetTaxiNodesForMap = function(m)
      if m == 1414 then return { { nodeID = 23, name = "Orgrimmar" }, { nodeID = 25, name = "Crossroads" }, { nodeID = 40, name = "Gadgetzan" } } end
      return {}
    end
  `);
  h.exec(`
    __fire("ADDON_LOADED", "iZeroth_Transit")
    __fire("PLAYER_LOGIN")
    for i = 1, 80 do __tick(0.05) end
    local known, count, note = Transit.State.KnownTaxi()
    local ctx = Transit.State.BuildCtx({ name = "Crossroads", map = 1, x = -441.8, y = -2596.1 })
    ctx.noAlternatives = true
    local res = Transit.Router.Plan(TransitGraph, ctx)
    local nearest = Transit.Catalog.NearestFlightMasters(3)
    __out = {
      isAll = known == "all",
      count = count,
      note = note,
      modes = res.best and Transit.Router.ModeSeq(res.best.legs) or "none",
      nearestCount = #nearest,
    }
  `);
  const o = h.json('__out');
  assert.equal(o.isAll, false, 'KnownTaxi must not fall back to "all"');
  assert.equal(o.count, 0);
  assert.ok(!o.modes.includes('fly'), 'must not suggest fly legs when no flight paths are known, got: ' + o.modes);
  assert.ok(o.nearestCount > 0, 'NearestFlightMasters quick button still finds nearby flight masters to walk to');
});

test('TAXIMAP_OPENED only records Current/Reachable/DISTANT nodes on the open taxi map, never Unreachable/NONE', () => {
  const h = boot(`
    C_TaxiMap.GetTaxiNodesForMap = function() return {} end
    Enum = { FlightPathState = { Current = 0, Reachable = 1, Unreachable = 2 } }
    GetTaxiMapID = function() return 1414 end
    local slotTypes = { [1] = "CURRENT", [2] = "REACHABLE", [3] = "NONE", [4] = "DISTANT" }
    TaxiNodeGetType = function(slot) return slotTypes[slot] end
    C_TaxiMap.GetAllTaxiNodes = function(m)
      if m == 1414 then
        return {
          { nodeID = 23, state = 0, slotIndex = 1 }, -- Orgrimmar: CURRENT -> known
          { nodeID = 25, state = 1, slotIndex = 2 }, -- Crossroads: REACHABLE -> known
          { nodeID = 40, state = 2, slotIndex = 3 }, -- Gadgetzan: NONE -> NOT known
          { nodeID = 42, state = 2, slotIndex = 4 }, -- Camp Mojache: DISTANT -> known
          { nodeID = 53, state = 2 },                -- Everlook: Unreachable, no slot -> NOT known
        }
      elseif m == 1415 then
        return { { nodeID = 11, state = 1 } }        -- Undercity on other continent -> must not be queried
      end
      return {}
    end
  `);
  h.exec(`
    __fire("ADDON_LOADED", "iZeroth_Transit")
    __fire("PLAYER_LOGIN")
    __fire("TAXIMAP_OPENED")
    local known, count = Transit.State.KnownTaxi()
    -- Plan Orgrimmar FP -> Crossroads FP (both known: should fly)
    __mock.px, __mock.py, __mock.inst = 1677.6, -4315.7, 1
    local ctxKnown = Transit.State.BuildCtx({ name = "Crossroads", map = 1, x = -441.8, y = -2596.1 })
    ctxKnown.noAlternatives = true
    local resKnown = Transit.Router.Plan(TransitGraph, ctxKnown)
    -- Plan Orgrimmar FP -> Gadgetzan FP (Gadgetzan NOT known: must not land at Gadgetzan via fly)
    local ctxUnknown = Transit.State.BuildCtx({ name = "Gadgetzan", map = 1, x = -7048.9, y = -3780.4 })
    ctxUnknown.noAlternatives = true
    local resUnknown = Transit.Router.Plan(TransitGraph, ctxUnknown)
    local unknownEnds = {}
    for _, l in ipairs(resUnknown.best.legs) do
      if l.mode == "fly" then unknownEnds[#unknownEnds + 1] = l.to.hub end
    end
    __out = {
      count = count,
      has23 = known[23] == true,
      has25 = known[25] == true,
      has40 = known[40] == true,
      has42 = known[42] == true,
      has53 = known[53] == true,
      has11 = known[11] == true,
      modesKnown = Transit.Router.ModeSeq(resKnown.best.legs),
      unknownFlyTargets = unknownEnds,
    }
  `);
  const o = h.json('__out');
  assert.equal(o.count, 3);
  assert.equal(o.has23, true, 'Current node recorded');
  assert.equal(o.has25, true, 'Reachable node recorded');
  assert.equal(o.has42, true, 'DISTANT node recorded');
  assert.equal(o.has40, false, 'NONE node must not be recorded');
  assert.equal(o.has53, false, 'Unreachable node without DISTANT must not be recorded');
  assert.equal(o.has11, false, 'Other continent must not be queried on TAXIMAP_OPENED');
  assert.equal(o.modesKnown, 'fly', 'should fly between two known flight masters');
  assert.ok(!o.unknownFlyTargets.includes('fp40'), 'must not fly to undiscovered Gadgetzan: ' + JSON.stringify(o.unknownFlyTargets));
});

test('legacy NumTaxiNodes/TaxiNodeGetType fallback and UI_INFO_MESSAGE discovery work', () => {
  const h = boot(`
    C_TaxiMap.GetTaxiNodesForMap = function() return {} end
    C_TaxiMap.GetAllTaxiNodes = function() return {} end
    NumTaxiNodes = function() return 3 end
    local types = { "CURRENT", "REACHABLE", "NONE" }
    local names = { "Orgrimmar, Durotar", "Crossroads, The Barrens", "Gadgetzan, Tanaris" }
    TaxiNodeGetType = function(i) return types[i] end
    TaxiNodeName = function(i) return names[i] end
    ERR_NEWTAXIPATH = "New flight path discovered!"
  `);
  h.exec(`
    __fire("ADDON_LOADED", "iZeroth_Transit")
    __fire("PLAYER_LOGIN")
    __fire("TAXIMAP_OPENED")
    local k1, n1 = Transit.State.KnownTaxi()
    local before40 = k1[40] == true
    -- Walk up to Gadgetzan Horde FP and discover it
    __mock.px, __mock.py, __mock.inst = -7048.9, -3780.4, 1
    __fire("UI_INFO_MESSAGE", 1, "New flight path discovered!")
    local k2, n2 = Transit.State.KnownTaxi()
    __out = {
      n1 = n1,
      has23 = k1[23] == true,
      has25 = k1[25] == true,
      before40 = before40,
      n2 = n2,
      after40 = k2[40] == true,
    }
  `);
  const o = h.json('__out');
  assert.equal(o.n1, 2);
  assert.equal(o.has23, true);
  assert.equal(o.has25, true);
  assert.equal(o.before40, false);
  assert.equal(o.n2, 3);
  assert.equal(o.after40, true, 'UI_INFO_MESSAGE near Gadgetzan FP records node 40');
});

test('stale v1 SavedVariables taxi cache is cleared on migration', () => {
  const h = boot(`
    C_TaxiMap.GetTaxiNodesForMap = function() return {} end
    TransitDB = { chars = { ["Tester-Testrealm"] = { taxi = { [23] = true, [40] = true, [53] = true }, taxiFromFlightMaster = true } } }
  `);
  h.exec(`
    __fire("ADDON_LOADED", "iZeroth_Transit")
    local known, count = Transit.State.KnownTaxi()
    __out = { count = count, ver = TransitDB.chars["Tester-Testrealm"].taxiVersion, has40 = known[40] == true }
  `);
  const o = h.json('__out');
  assert.equal(o.count, 0, 'polluted v1 taxi table must be cleared');
  assert.equal(o.ver, 2);
  assert.equal(o.has40, false);
});
