'use strict';
// session.js - one declarative fengari session for the UI / E2E suites (replaces e2e/e2e-harness.js and the inline
// VM builders of friends / ui-flow / maps-multi / nav-pill-multi / routesheet-palette-multi).
//
//   const { createSession, NO_IZEROTH } = require('./session');
//   const s = createSession({ mode: 'standalone' | 'phone', faction: 'Alliance', pos: { map, x, y }, ... });
//   s.exec(lua); s.json(expr); s.tick(); s.advance(sec); s.waitForSheet(); s.reset(); ...
//
// Layers: lua-harness newState -> tools/test/wow-mock.lua (the universal WoW API mock) -> optional map world
// (world: 'maps' | 'e2e': uiMap rects + names, zone-aware GetBestMapForUnit, map art, taxi-node control) -> `pre` Lua ->
// iZeroth phone files (mode 'phone' / 'hosted', or loadIZeroth) -> iZeroth_Transit TOC -> boot events + ticks ->
// `post` Lua. Mode aliases: 'floating' = 'standalone', 'hosted' = 'phone'.
//
// Host phone addon: IZEROTH_DIR, else the sibling checkout ../iZeroth. Phone-mode sessions need it: guard those
// tests with { skip: NO_IZEROTH }.

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { newState, ROOT, readToc, luaVal, luaStr } = require('./lua-harness');

const IZEROTH_DIR = path.resolve(ROOT, process.env.IZEROTH_DIR || path.join('..', 'iZeroth'));
const HAVE_IZEROTH = fs.existsSync(path.join(IZEROTH_DIR, 'iZeroth.toc'));
const NO_IZEROTH = HAVE_IZEROTH ? false : `iZeroth host addon not found at ${IZEROTH_DIR} (set IZEROTH_DIR or check out ../iZeroth)`;
const TRANSIT_TOC = readToc('iZeroth_Transit.toc');
const MODES = { standalone: 'standalone', floating: 'standalone', phone: 'phone', hosted: 'phone' };
const CLASS_NAMES = { WARRIOR: 'Warrior', SHAMAN: 'Shaman', MAGE: 'Mage', DRUID: 'Druid', PRIEST: 'Priest', PALADIN: 'Paladin', ROGUE: 'Rogue', HUNTER: 'Hunter', WARLOCK: 'Warlock' };

// Shared Lua helpers (always installed): job / sheet waiters, movement, and the visual inspectors.
const HELPERS_LUA = `
function __drain(max)
  for i = 1, max or 2000 do
    __tick(0.05)
    if not Transit.Jobs.ForegroundBusy() and Transit.Jobs.BackgroundCount() == 0 then return i end
  end
  return max or 2000
end
function __waitSheet(max)
  for i = 1, max or 2000 do
    __tick(0.05)
    local s = Transit.RouteSheet.State()
    if s.shown and not s.loading and not Transit.Jobs.ForegroundBusy() then return s end
  end
  return Transit.RouteSheet.State()
end
function __advance(sec)
  local steps = math.max(1, math.ceil(sec / 0.05))
  local dt = sec / steps
  for i = 1, steps do __tick(dt) end
end
function __arriveAt(stop, dist)
  __mock.inst, __mock.px, __mock.py = stop.map, stop.x + (dist or 0), stop.y
  for i = 1, 8 do __tick(0.05) end
end
-- seed the character's known flight nodes from C_TaxiMap (RefreshTaxi is a no-op on Forever)
function __seedTaxi()
  for _, m in ipairs({ 1414, 1415 }) do
    for _, n in ipairs(C_TaxiMap.GetTaxiNodesForMap(m) or {}) do
      if n.isUndiscovered == false then local c = Transit.State.CharDB(); c.taxi[n.nodeID] = true; c.taxiFromMapApi = true end
    end
  end
end

local function hasAncestor(obj, target)
  if not target then return false end
  local cur = obj
  for _ = 1, 32 do
    if not cur then return false end
    if cur == target then return true end
    cur = cur.__parent
  end
  return false
end
local function isVisible(obj)
  local cur = obj
  for _ = 1, 32 do
    if not cur then return true end
    if cur.__shown == false then return false end
    cur = cur.__parent
  end
  return true
end
local function effectiveAlpha(obj, leafColorAlpha)
  local a = leafColorAlpha or 1
  local cur = obj
  for _ = 1, 32 do
    if not cur then break end
    a = a * (cur.__alpha or 1)
    cur = cur.__parent
  end
  return a
end
local function inspectRoot(which)
  if which == "phonemap" then return Transit and Transit.PhoneMap and Transit.PhoneMap.Clip and Transit.PhoneMap.Clip() end
  return WorldMapFrame
end
local function lineAlpha(l) return (l.__color and l.__color[4] or 1) * (l.__vertexColor and l.__vertexColor[4] or 1) end
-- every line under the root (visible or not)
local function snapLines(root)
  local out = {}
  if not root then return out end
  for _, l in ipairs(__mock.lines) do
    if hasAncestor(l, root) then
      out[#out + 1] = { shown = l.__shown ~= false, visible = isVisible(l), alpha = l.__alpha or 1, color = l.__color or l.__vertexColor,
        effectiveAlpha = effectiveAlpha(l, lineAlpha(l)), thickness = l.__thickness, start = l.__start, ["end"] = l.__end, layer = l.__layer }
    end
  end
  return out
end
function __e2e_inspectMapLines() return snapLines(WorldMapFrame) end
function __e2e_inspectPhoneMapLines() return snapLines(inspectRoot("phonemap")) end
-- visible lines only (which = "maplayer" | "phonemap")
function __inspectLines(which)
  local out = {}
  for _, l in ipairs(snapLines(inspectRoot(which))) do
    if l.visible then out[#out + 1] = { alpha = l.alpha, effectiveAlpha = l.effectiveAlpha, thickness = l.thickness } end
  end
  return out
end
-- visible numbered stop pins (font strings "1".."N")
function __inspectNumericPins(which)
  local root, out = inspectRoot(which), {}
  for _, fs in ipairs(__mock.fontStrings) do
    if hasAncestor(fs, root) and isVisible(fs) then
      local txt = tostring(fs.__text or "")
      if string.match(txt, "^%d+$") then
        out[#out + 1] = { text = txt, effectiveAlpha = effectiveAlpha(fs, fs.__textColor and fs.__textColor[4] or 1),
          parentAlpha = fs.__parent and fs.__parent.__alpha or 1 }
      end
    end
  end
  return out
end
function __e2e_inspectPins(which)
  local root = inspectRoot(which)
  if not root then return { textures = {}, fontStrings = {} } end
  local texs, fss = {}, {}
  for _, t in ipairs(__mock.textures) do
    if hasAncestor(t, root) and isVisible(t) then
      texs[#texs + 1] = { texture = t.__texture, alpha = t.__alpha or 1, vertexColor = t.__vertexColor,
        effectiveAlpha = effectiveAlpha(t, t.__vertexColor and t.__vertexColor[4] or 1),
        width = t.__width, height = t.__height, points = t.__points, layer = t.__layer }
    end
  end
  for _, fs in ipairs(__mock.fontStrings) do
    if hasAncestor(fs, root) and isVisible(fs) then
      fss[#fss + 1] = { text = fs.__text, alpha = fs.__alpha or 1, textColor = fs.__textColor,
        effectiveAlpha = effectiveAlpha(fs, fs.__textColor and fs.__textColor[4] or 1), points = fs.__points, layer = fs.__layer }
    end
  end
  return { textures = texs, fontStrings = fss }
end
`;

// world: 'maps' | 'e2e' - uiMaps of both continents (zones added from TransitZones after the TOC loads), map names / art,
// a zone-aware GetBestMapForUnit (__mock.uiMapID overrides) and C_TaxiMap driven by __mock.knowAllTaxis /
// __mock.taxiNodeList / __mock.taxiNodes.
const E2E_WORLD_LUA = `
if date == nil and os and os.date then date = os.date end
__mock.taxiNodes = { [1414] = { { nodeID = 23, isUndiscovered = false }, { nodeID = 25, isUndiscovered = false }, { nodeID = 40, isUndiscovered = false } }, [1415] = {} }
__mock.taxiNodeList = nil
__mock.knowAllTaxis = false
__mock.mapArtEnabled = true
local R = __mock.rects
R[1413] = { 1, -5143.75, 1612.5, -7510.42, 2622.92 }
R[1415] = { 0, -16000, 4000, -7000, 5000 }
__e2eRects = R
__e2eMapNames = {
  [1411] = "Durotar", [1412] = "Mulgore", [1413] = "The Barrens", [1414] = "Kalimdor", [1415] = "Eastern Kingdoms",
  [1416] = "Alterac Mountains", [1420] = "Tirisfal Glades", [1426] = "Dun Morogh", [1429] = "Elwynn Forest",
  [1434] = "Stranglethorn Vale", [1437] = "Wetlands", [1439] = "Darkshore", [1445] = "Dustwallow Marsh", [1446] = "Tanaris",
  [1453] = "Stormwind City", [1454] = "Orgrimmar", [1455] = "Ironforge", [1456] = "Thunder Bluff", [1457] = "Darnassus",
  [1458] = "Undercity",
}
C_Map.GetBestMapForUnit = function()
  if __mock.uiMapID then return __mock.uiMapID end
  if __mock.inst == nil then return nil end
  local bestId, bestArea
  for _, z in ipairs(TransitZones or {}) do
    if z[2] == __mock.inst and __mock.px >= z[3] and __mock.px <= z[4] and __mock.py >= z[5] and __mock.py <= z[6] then
      local area = (z[4] - z[3]) * (z[6] - z[5])
      if not bestArea or area < bestArea then bestId, bestArea = z[1], area end
    end
  end
  if bestId then return bestId end
  return __mock.inst == 0 and 1415 or 1414
end
C_Map.GetMapInfo = function(id)
  local r = R[id]
  local cont = r and r[1]
  local isCont = (id == 1414 or id == 1415)
  return { mapID = id, name = __e2eMapNames[id] or ("Zone " .. tostring(id)), mapType = isCont and 2 or 3,
    parentMapID = (not isCont and cont == 1 and 1414) or (not isCont and cont == 0 and 1415) or nil }
end
C_Map.GetMapArtLayers = function(id)
  if not __mock.mapArtEnabled or not R[id] then return nil end
  return { { layerWidth = 1002, layerHeight = 668, tileWidth = 256, tileHeight = 256, minScale = 1, maxScale = 1, additionalZoomSteps = 0 } }
end
C_Map.GetMapArtLayerTextures = function(id)
  if not __mock.mapArtEnabled or not R[id] then return nil end
  local t = {}
  for k = 1, 12 do t[k] = 100000 + k end
  return t
end
C_TaxiMap.GetTaxiNodesForMap = function(m)
  local wantCont = (m == 1414 and 1) or (m == 1415 and 0)
  if wantCont == nil then return {} end
  local list = __mock.knowAllTaxis and true or __mock.taxiNodeList
  if list and TransitGraph and TransitGraph.hubs then
    local out, seen = {}, {}
    for _, h in ipairs(TransitGraph.hubs) do
      if h.kind == "fp" and h.taxiNode and h.map == wantCont and (list == true or list[h.taxiNode]) and not seen[h.taxiNode] then
        seen[h.taxiNode] = true
        out[#out + 1] = { nodeID = h.taxiNode, isUndiscovered = false }
      end
    end
    return out
  end
  return (__mock.taxiNodes and __mock.taxiNodes[m]) or {}
end
`;
const E2E_POST_TOC_LUA = 'for _, z in ipairs(TransitZones or {}) do __mock.rects[z[1]] = { z[2], z[3], z[4], z[5], z[6] } end';

// knownTaxi: 'graph' (after boot) - every flight master of Data/Graph.lua is known, seeded into the character
const GRAPH_TAXI_LUA = `
C_TaxiMap.GetTaxiNodesForMap = function(uiMapID)
  local list, cont = {}, (uiMapID == 1415) and 0 or 1
  for _, hub in ipairs(TransitGraph.hubs) do
    if hub.kind == "fp" and hub.map == cont and hub.taxiNode then list[#list + 1] = { nodeID = hub.taxiNode, isUndiscovered = false } end
  end
  return list
end
__seedTaxi()
Transit.State.Epochs(Transit.State.Now())
`;

function cooldownLua(hearth, spells) {
  const lines = [];
  if (hearth !== undefined) {
    if (hearth === null || hearth.remaining <= 0) lines.push('__mock.itemCooldowns[6948] = { start = 0, duration = 0 }');
    else if (hearth.remaining !== undefined) lines.push(`__mock.itemCooldowns[6948] = { start = __mock.t, duration = ${hearth.remaining} }`);
    else lines.push(`__mock.itemCooldowns[6948] = { start = ${hearth.start || 0}, duration = ${hearth.duration || 0} }`);
  }
  if (spells !== undefined) {
    lines.push('__mock.spellCooldowns = {}');
    for (const [id, sc] of Object.entries(spells)) {
      if (sc.remaining === undefined) lines.push(`__mock.spellCooldowns[${Number(id)}] = { startTime = ${sc.startTime || 0}, duration = ${sc.duration || 0} }`);
      else if (sc.remaining <= 0) lines.push(`__mock.spellCooldowns[${Number(id)}] = { startTime = 0, duration = 0 }`);
      else lines.push(`do local rem = ${sc.remaining}; local dur = rem > 2 and rem or 3; local st = __mock.t - (dur - rem); if st <= 0 then st, dur = __mock.t, rem end; __mock.spellCooldowns[${Number(id)}] = { startTime = st, duration = dur } end`);
    }
  }
  return lines;
}
const classLua = (cls) => { const up = String(cls).toUpperCase(); return `__mock.class = ${luaStr(up)}; __mock.className = ${luaStr(CLASS_NAMES[up] || up)}`; };
const knownSpellsLua = (ids) => ['__mock.knownSpells = {}', ...ids.map(id => `__mock.knownSpells[${Number(id)}] = true`)].join('\n');
function knownTaxiMockLua(knownTaxi) {
  if (knownTaxi === 'all') return '__mock.knowAllTaxis = true; __mock.taxiNodeList = nil';
  const list = Array.isArray(knownTaxi) ? knownTaxi : [];
  const nodes = list.map(id => `{ nodeID = ${Number(id)}, isUndiscovered = false }`).join(', ');
  return `__mock.knowAllTaxis = false; __mock.taxiNodeList = { ${list.map(id => `[${Number(id)}] = true`).join(', ')} }; __mock.taxiNodes = { [1414] = { ${nodes} }, [1415] = { ${nodes} } }`;
}

// Player / world configuration -> __mock Lua (before the addon loads, or live through the session setters).
function configLua(cfg) {
  const lines = [];
  if (cfg.faction) lines.push(`__mock.faction = ${luaStr(cfg.faction)}`);
  if (cfg.class) lines.push(classLua(cfg.class));
  if (cfg.pos) lines.push(`__mock.inst = ${luaVal(cfg.pos.map)}; __mock.px = ${luaVal(cfg.pos.x)}; __mock.py = ${luaVal(cfg.pos.y)}`);
  if (cfg.bindLocation !== undefined) lines.push(`__mock.bindLocation = ${luaStr(cfg.bindLocation)}`);
  if (cfg.knownSpells) lines.push(knownSpellsLua(cfg.knownSpells));
  lines.push(...cooldownLua(cfg.hearthCooldown, cfg.spellCooldowns));
  if (cfg.knownTaxi !== undefined && cfg.knownTaxi !== 'graph') lines.push(knownTaxiMockLua(cfg.knownTaxi));
  if (cfg.worldMap) {
    if (cfg.worldMap.mapID !== undefined) lines.push(`__mock.worldMapID = ${Number(cfg.worldMap.mapID)}`);
    if (cfg.worldMap.shown !== undefined) lines.push(cfg.worldMap.shown ? 'WorldMapFrame:Show()' : 'WorldMapFrame:Hide()');
  }
  if (cfg.mapArt !== undefined) lines.push(`__mock.mapArtEnabled = ${cfg.mapArt ? 'true' : 'false'}`);
  return lines.join('\n');
}

const MOUNTED_LUA = (on) => `local c = Transit.State.CharDB(); c.seenMounted = ${on ? 'true' : 'false'}; c.speeds.mounted = ${on ? '{ 11.2 }' : '{}'}; c.speeds.run = { 7.0 }`;

/**
 * createSession(opts) -> session
 *   mode         'standalone' (default) | 'floating' | 'phone' | 'hosted'
 *   loadIZeroth  also load the phone files in standalone mode: true | 'ifPresent' (default: phone mode only)
 *   world        'maps' -> map world layer; 'e2e' -> map world + E2E boot (bootTicks 80, sliceMs 250 set before boot,
 *                taxi seeding, mounted speeds, epochs)
 *   pre / post   Lua run before the addon files / after boot
 *   boot         true (ADDON_LOADED, PLAYER_LOGIN, PLAYER_ENTERING_WORLD) | 'login' (no PLAYER_ENTERING_WORLD) | false
 *   bootTicks    0.05 s ticks after the boot events (default 20; e2e 80)
 *   sliceMs / askedMs   Transit.Jobs budgets (applied after the boot ticks; before boot for world 'e2e')
 *   phoneBoot    Lua run in phone mode after boot (default: SetMode(false) / SetMode(true) / EnsureApp("transit") + 10 ticks)
 *   faction, class, pos, bindLocation, knownSpells, hearthCooldown, spellCooldowns, worldMap, mapArt   player / world state
 *   knownTaxi    'graph' (every Data/Graph.lua flight master, after boot) | 'all' | [nodeIDs] (world 'e2e')
 *   epochs       'clear' | { routeKey: { e, acc, src } } (world 'e2e')
 *   mounted      seed mounted speeds (world 'e2e': default true)
 */
function createSession(opts = {}) {
  const mode = MODES[opts.mode || 'standalone'];
  if (!mode) throw new Error('createSession: unknown mode ' + opts.mode);
  const e2e = opts.world === 'e2e';
  const worldLayer = e2e || opts.world === 'maps';
  const izDir = opts.izerothDir || IZEROTH_DIR;
  const haveIz = fs.existsSync(path.join(izDir, 'iZeroth.toc'));
  const loadIz = mode === 'phone' || opts.loadIZeroth === true || (opts.loadIZeroth === 'ifPresent' && haveIz);
  if (loadIz && !haveIz) throw new Error(`createSession(${opts.mode}): iZeroth host addon not found at ${izDir} (guard the test with { skip: NO_IZEROTH })`);
  const sliceMs = opts.sliceMs !== undefined ? opts.sliceMs : (e2e ? 250 : undefined);
  const askedMs = opts.askedMs !== undefined ? opts.askedMs : sliceMs;
  const jobsLua = [sliceMs !== undefined && sliceMs !== null ? `Transit.Jobs.sliceMs = ${sliceMs}` : '',
    askedMs !== undefined && askedMs !== null && askedMs !== false ? `Transit.Jobs.askedMs = ${askedMs}` : ''].filter(Boolean).join('\n');

  const h = newState();
  h.file('tools/test/wow-mock.lua');
  h.exec(HELPERS_LUA, '=session-helpers');
  if (worldLayer) h.exec(E2E_WORLD_LUA, '=map-world');
  const cfg = configLua(opts);
  if (cfg) h.exec(cfg, '=session-cfg');
  if (opts.pre) h.exec(opts.pre, '=session-pre');

  if (loadIz) for (const f of readToc(izDir, 'iZeroth.toc')) h.file(path.join(izDir, f));
  for (const f of TRANSIT_TOC) h.file(f);
  if (worldLayer) h.exec(E2E_POST_TOC_LUA, '=map-world-zones');
  if (e2e && jobsLua) h.exec(jobsLua, '=session-jobs');

  const boot = opts.boot === undefined ? true : opts.boot;
  const bootTicks = opts.bootTicks !== undefined ? opts.bootTicks : (e2e ? 80 : 20);
  if (boot) {
    h.exec([
      mode === 'phone' ? '__fire("ADDON_LOADED", "iZeroth")' : '',
      '__fire("ADDON_LOADED", "iZeroth_Transit")',
      '__fire("PLAYER_LOGIN")',
      boot === 'login' ? '' : '__fire("PLAYER_ENTERING_WORLD")',
      bootTicks ? `for i = 1, ${bootTicks} do __tick(0.05) end` : '',
      e2e ? '__seedTaxi()' : '',
    ].filter(Boolean).join('\n'), '=session-boot');
  }
  if (!e2e && jobsLua) h.exec(jobsLua, '=session-jobs');
  if (opts.knownTaxi === 'graph') h.exec(GRAPH_TAXI_LUA, '=session-taxi');

  const setEpochs = (epochs) => {
    if (!epochs) return;
    const lines = ['if Transit.Clock and Transit.Clock.ServerClock then Transit.Clock.ServerClock.disabled = true end', 'if TransitDB then TransitDB.clock = {} end'];
    if (typeof epochs === 'object') {
      lines.push('local now = Transit.State.Now()');
      for (const [k, v] of Object.entries(epochs)) lines.push(`Transit.Clock.Calibrate(${luaStr(k)}, ${v.e}, ${v.acc ?? 0.3}, ${luaStr(v.src || 'ride')}, nil, now)`);
    }
    h.exec(lines.join('\n'), '=session-epochs');
  };
  if (e2e && boot) {
    h.exec(MOUNTED_LUA(opts.mounted !== false), '=session-mounted');
    setEpochs(opts.epochs);
  }
  if (mode === 'phone' && boot) {
    h.exec(opts.phoneBoot !== undefined ? opts.phoneBoot
      : 'iZeroth.SetMode(false)\niZeroth.SetMode(true)\niZeroth.EnsureApp("transit")\nfor i = 1, 10 do __tick(0.05) end', '=session-phone');
  }
  if (opts.post) h.exec(opts.post, '=session-post');

  const lua = (code, name) => { if (code) h.exec(code, name); };
  const session = {
    mode: opts.mode || 'standalone',
    phone: mode === 'phone',
    h,
    exec(code, name) { return h.exec(code, name); },
    json(expr) { return h.json(expr); },
    file(rel) { return h.file(rel); },
    tick(dt = 0.05) { h.exec(`__tick(${dt})`, '=tick'); },
    advance(sec, stepDt = 0.05) { h.exec(`for i = 1, ${Math.max(1, Math.round(sec / stepDt))} do __tick(${stepDt}) end`, '=advance'); },
    drainJobs(maxTicks = 4000) { return h.json(`__drain(${maxTicks})`); },
    waitForSheet(maxTicks = 4000) { return h.json(`__waitSheet(${maxTicks})`); },
    now() { return h.json('Transit.State.Now()'); },
    gameTime() { return h.json('__mock.t'); },
    setPos(map, x, y) { lua(configLua({ pos: { map, x, y } }), '=setPos'); },
    setTaxi(on) { h.exec(`__mock.taxi = ${on ? 'true' : 'false'}`, '=setTaxi'); },
    setGhost(on, corpse) {
      h.exec(`__mock.ghost = ${on ? 'true' : 'false'}` + (corpse ? `\n__mock.corpse = ${luaVal(corpse)}` : !on ? '\n__mock.corpse = nil' : ''), '=setGhost');
    },
    setCombat(on) { h.exec(`__mock.combat = ${on ? 'true' : 'false'}`, '=setCombat'); },
    setFaction(faction) { lua(configLua({ faction }), '=setFaction'); },
    setClass(cls) { h.exec(classLua(cls), '=setClass'); },
    setBindLocation(loc) { h.exec(`__mock.bindLocation = ${luaStr(loc)}; local c = Transit.State.CharDB(); c.hearth = nil`, '=setBind'); },
    setKnownSpells(ids) { h.exec(knownSpellsLua(ids), '=setKnownSpells'); },
    setCooldowns({ hearth, spells } = {}) { lua(cooldownLua(hearth, spells).join('\n'), '=setCooldowns'); },
    setKnownTaxi(knownTaxi) {
      h.exec(knownTaxiMockLua(knownTaxi) + '\nTransit.State.CharDB().taxi = {}\n__seedTaxi()', '=setKnownTaxi');
    },
    setEpochs(epochs) { setEpochs(epochs === 'clear' || typeof epochs === 'object' ? epochs : null); },
    setModifiers({ shift, alt } = {}) {
      lua([shift !== undefined ? `__mock.shift = ${shift ? 'true' : 'false'}` : '', alt !== undefined ? `__mock.alt = ${alt ? 'true' : 'false'}` : ''].filter(Boolean).join('\n'), '=setModifiers');
    },
    setWorldMap({ shown, mapID, cursorX, cursorY } = {}) {
      lua([mapID !== undefined ? `WorldMapFrame:SetMapID(${Number(mapID)})` : '',
        shown !== undefined ? (shown ? 'WorldMapFrame:Show()' : 'WorldMapFrame:Hide()') : '',
        cursorX !== undefined ? `__mock.mapCursorX = ${Number(cursorX)}` : '',
        cursorY !== undefined ? `__mock.mapCursorY = ${Number(cursorY)}` : ''].filter(Boolean).join('\n'), '=setWorldMap');
    },
    setMapArt(enabled) { h.exec(`__mock.mapArtEnabled = ${enabled ? 'true' : 'false'}`, '=setMapArt'); },
    arriveAtStop(stop, { dist = 5, ticks = 6 } = {}) {
      h.exec(`__mock.inst = ${luaVal(stop.map)}; __mock.px = ${luaVal(stop.x + dist)}; __mock.py = ${luaVal(stop.y)}
        for i = 1, ${ticks} do __tick(0.05) end`, '=arriveAtStop');
    },
    boardVessel(routeKey, cycleTime) {
      h.exec(`local m, x, y = Transit.Clock.PosAt(${luaStr(routeKey)}, ${cycleTime})
        __mock.inst, __mock.px, __mock.py = m, x, y
        __mock.speed = 0`, '=boardVessel');
    },
    mapClick({ nx, ny, worldX, worldY, shift = false, alt = true, button = 'LeftButton' } = {}) {
      h.exec(`
        __mock.shift = ${shift ? 'true' : 'false'}
        __mock.alt = ${alt ? 'true' : 'false'}
        local id = WorldMapFrame:GetMapID()
        local nx, ny = ${luaVal(nx)}, ${luaVal(ny)}
        if not nx and ${luaVal(worldX)} and ${luaVal(worldY)} then
          local r = __mock.rects[id]
          if r then
            ny = (r[3] - ${luaVal(worldX)}) / (r[3] - r[2])
            nx = (r[5] - ${luaVal(worldY)}) / (r[5] - r[4])
          end
        end
        __mock.mapCursorX = nx or 0.5
        __mock.mapCursorY = ny or 0.5
        Transit.MapLayer.OnMapClick(WorldMapFrame.ScrollContainer, ${luaStr(button)})
        __mock.shift = false
        __mock.alt = false
      `, '=mapClick');
    },
    // --- shared trip / sheet setup (the plan -> follow -> pause boilerplate of the E2E tiers) ---
    // PlanAsync(stops, { mode }) into the Lua global `varName`, then run the Jobs to completion.
    planMulti(varName, stops, mode = 'ordered') {
      h.exec(`${varName} = nil
        Transit.MultiRoute.PlanAsync(${luaVal(stops)}, { mode = ${luaStr(mode)} }, function(p) ${varName} = p end)`, '=planMulti');
      return session.drainJobs();
    },
    // Nav.FollowMulti(varName) + drain
    followMulti(varName) { h.exec(`Transit.Nav.FollowMulti(${varName})`, '=followMulti'); return session.drainJobs(); },
    startMulti(varName, stops, mode = 'ordered') { session.planMulti(varName, stops, mode); session.followMulti(varName); },
    // RouteSheet.PlanTo(stops[1]) then AddStop(stops[2..]) with the sheet settled after each; returns the last sheet state
    planSheet(stops) {
      let st;
      stops.forEach((stop, i) => {
        h.exec(`Transit.RouteSheet.${i === 0 ? 'PlanTo' : 'AddStop'}(${luaVal(stop)})`, '=planSheet');
        st = session.waitForSheet();
      });
      return st;
    },
    // click the sheet's Follow button, then drain
    followSheet() { h.exec('__script(Transit.RouteSheet.FollowButton(), "OnClick")', '=followSheet'); return session.drainJobs(); },
    // hosted: open an iZeroth phone app (map / transit) through its launcher button
    openApp(id) { h.exec(`__script(iZeroth.AppButton(${luaStr(id)}), "OnClick")`, '=openApp'); },
    inspectMapLines() { return h.json('__e2e_inspectMapLines()'); },
    inspectPhoneMapLines() { return h.json('__e2e_inspectPhoneMapLines()'); },
    inspectPins(which = 'maplayer') { return h.json(`__e2e_inspectPins(${luaStr(which)})`); },
    // chat log lines mentioning "error" and Transit (+ iZeroth) failures
    errors() {
      const res = h.json(`(function()
        local f = {}
        for k, v in pairs(Transit.failures or {}) do f[#f + 1] = tostring(k) .. ": " .. tostring(v) end
        if iZeroth and iZeroth.failures then for k, v in pairs(iZeroth.failures) do f[#f + 1] = "iZeroth." .. k .. ": " .. tostring(v) end end
        return { log = __mock.log, failures = f }
      end)()`);
      return { log: (res.log || []).filter(line => /error/i.test(String(line))), failures: res.failures || [] };
    },
    assertNoLuaErrors() {
      const e = session.errors();
      assert.deepEqual(e.log, [], 'Unexpected Lua error printed in chat log: ' + e.log.join('\n'));
      assert.deepEqual(e.failures, [], 'Unexpected addon failures recorded: ' + e.failures.join('; '));
    },
    assertExists(expr, msg) { assert.ok(h.json(`(${expr}) ~= nil`), msg || `Missing contract: ${expr}`); },
    // back to a clean idle state (world 'e2e' sessions): no trip / sheet / palette, default settings and player state
    reset(r = {}) {
      h.exec(`
        Transit.Nav.Stop()
        if Transit.RouteSheet then
          if Transit.RouteSheet.Clear then Transit.RouteSheet.Clear() end
          if Transit.RouteSheet.Close then Transit.RouteSheet.Close() end
        end
        if Transit.Palette and Transit.Palette.IsShown and Transit.Palette.IsShown() then Transit.Palette.Close() end
        for i = 1, 10 do __tick(0.05) end
        ${jobsLua}
        local s = Transit.Nav.Settings()
        s.useHearth, s.useTeleports, s.minimapRoute, s.corpseRoute, s.allowFriendLoc, s.recent = true, true, true, true, true, {}
        __mock.class, __mock.className = "WARRIOR", "Warrior"
        __mock.taxi, __mock.ghost, __mock.corpse, __mock.shift, __mock.alt, __mock.speed, __mock.uiMapID = false, false, nil, false, false, 0, nil
        __mock.mapArtEnabled, __mock.bindLocation = true, "Orgrimmar"
        __mock.itemCooldowns, __mock.spellCooldowns = {}, {}
        __mock.knowAllTaxis, __mock.taxiNodeList, __mock.taxiNodes = false, nil, { [1414] = {}, [1415] = {} }
        Transit.State.CharDB().taxi = {}
        Transit.State.CharDB().hearth = nil
        WorldMapFrame:Hide()
        __mock.log = {}
        Transit.failures = {}
        if iZeroth and iZeroth.failures then iZeroth.failures = {} end
      `, '=session-reset');
      if (r.faction) session.setFaction(r.faction);
      h.exec('__mock.worldMapID = (__mock.faction == "Alliance") and 1415 or 1414', '=session-reset-wm');
      if (r.class) session.setClass(r.class);
      if (r.pos) session.setPos(r.pos.map, r.pos.x, r.pos.y);
      if (r.bindLocation !== undefined) session.setBindLocation(r.bindLocation);
      session.setKnownSpells(r.knownSpells || []);
      if (r.hearthCooldown !== undefined || r.spellCooldowns !== undefined) session.setCooldowns({ hearth: r.hearthCooldown, spells: r.spellCooldowns });
      if (r.knownTaxi !== undefined) session.setKnownTaxi(r.knownTaxi);
      const ep = r.epochs !== undefined ? r.epochs : opts.epochs;
      if (ep !== undefined) setEpochs(ep);
      else h.exec('if Transit.Clock and Transit.Clock.ServerClock then Transit.Clock.ServerClock.disabled = false end\nif TransitDB then TransitDB.clock = {} end', '=session-epochs-reset');
      if (r.mounted !== undefined) h.exec(MOUNTED_LUA(r.mounted), '=session-mounted');
      if (r.worldMap) session.setWorldMap(r.worldMap);
    },
  };
  return session;
}

// ---------------------------------------------------------------------------------------------------------------
//  Azeroth fixtures for the E2E tiers. SETS carry the golden DB2 timings (seconds / optimal orders, build
//  1.60.1.71309 Data/*.lua): tier tests assert plans against these numbers explicitly - change them only with a
//  data rebuild that moves them, never to make a test pass.
// ---------------------------------------------------------------------------------------------------------------
const FIXTURES = {
  ALLIANCE: {
    SW: { key: 'fp2', name: 'Stormwind', zone: 'Elwynn', kind: 'Flight master', icon: 'feather', map: 0, x: -8832.8, y: 478.6 },
    SW_INN: { key: 'inn:Stormwind (Trade District)', name: 'Stormwind', zone: 'Trade District', kind: 'Inn', icon: 'inn', map: 0, x: -8868.1, y: 673.5 },
    IF: { key: 'fp6', name: 'Ironforge', zone: 'Dun Morogh', kind: 'Flight master', icon: 'feather', map: 0, x: -4821.8, y: -1155.4 },
    IF_INN: { key: 'inn:Ironforge (The Commons)', name: 'Ironforge', zone: 'The Commons', kind: 'Inn', icon: 'inn', map: 0, x: -4841, y: -859.9 },
    MH: { key: 'fp7', name: 'Menethil Harbor', zone: 'Wetlands', kind: 'Flight master', icon: 'feather', map: 0, x: -3792.3, y: -783.3 },
    MH_DOCK: { key: 'dk:MH_TH:1', name: 'Menethil Harbor to Theramore Isle', zone: 'Wetlands', kind: 'Boat', icon: 'boat', map: 0, x: -3905.2, y: -585.8 },
    TH: { key: 'fp32', name: 'Theramore', zone: 'Dustwallow Marsh', kind: 'Flight master', icon: 'feather', map: 1, x: -3825.4, y: -4516.6 },
    TH_DOCK: { key: 'dk:MH_TH:2', name: 'Theramore Isle to Menethil Harbor', zone: 'Dustwallow Marsh', kind: 'Boat', icon: 'boat', map: 1, x: -4016.4, y: -4740.6 },
    AU: { key: 'fp26', name: 'Auberdine', zone: 'Darkshore', kind: 'Flight master', icon: 'feather', map: 1, x: 6341.4, y: 557.7 },
    DN_INN: { key: "inn:Darnassus (Craftsmen's Terrace)", name: 'Darnassus', zone: "Craftsmen's Terrace", kind: 'Inn', icon: 'inn', map: 1, x: 10128.2, y: 2227.2 },
    DN_PT: { key: 'pt:darnassus', name: 'Darnassus portal', zone: 'Teldrassil', kind: 'Portal', icon: 'portal', map: 1, x: 9947.6, y: 2620.9 },
    RT_FP: { key: 'fp27', name: "Rut'theran Village", zone: 'Teldrassil', kind: 'Flight master', icon: 'feather', map: 1, x: 8643.6, y: 841.1 },
    BB: { key: 'fp19', name: 'Booty Bay', zone: 'Stranglethorn', kind: 'Flight master', icon: 'feather', map: 0, x: -14473, y: 464.2 },
    GZ: { key: 'fp39', name: 'Gadgetzan', zone: 'Tanaris', kind: 'Flight master', icon: 'feather', map: 1, x: -7224, y: -3734.6 },
    SH: { key: 'fp4', name: 'Sentinel Hill', zone: 'Westfall', kind: 'Flight master', icon: 'feather', map: 0, x: -10628.9, y: 1036.7 },
    FARLEY: { key: 'rest:9', name: 'Innkeeper Farley', zone: 'Elwynn Forest', kind: 'Rest area', icon: 'inn', map: 0, x: -9462.6, y: 16.2, transient: true },
  },
  HORDE: {
    OG: { key: 'fp23', name: 'Orgrimmar', zone: 'Durotar', kind: 'Flight master', icon: 'feather', map: 1, x: 1677.6, y: -4315.7 },
    OG_INN: { key: 'inn:Orgrimmar (Valley of Strength)', name: 'Orgrimmar', zone: 'Valley of Strength', kind: 'Inn', icon: 'inn', map: 1, x: 1633.1, y: -4439.4 },
    TB: { key: 'fp22', name: 'Thunder Bluff', zone: 'Mulgore', kind: 'Flight master', icon: 'feather', map: 1, x: -1197.2, y: 29.7 },
    UC: { key: 'fp11', name: 'Undercity', zone: 'Tirisfal', kind: 'Flight master', icon: 'feather', map: 0, x: 1568.6, y: 268 },
    UC_INN: { key: 'inn:Undercity (Trade Quarter)', name: 'Undercity', zone: 'Trade Quarter', kind: 'Inn', icon: 'inn', map: 0, x: 1633.4, y: 226.6 },
    GG: { key: 'fp20', name: "Grom'gol", zone: 'Stranglethorn', kind: 'Flight master', icon: 'feather', map: 0, x: -12414.2, y: 146.3 },
    RA: { key: 'fp80', name: 'Ratchet', zone: 'The Barrens', kind: 'Flight master', icon: 'feather', map: 1, x: -894.6, y: -3773 },
    RA_DOCK: { key: 'dk:RA_BB:1', name: 'Ratchet to Booty Bay', zone: 'The Barrens', kind: 'Boat', icon: 'boat', map: 1, x: -1005.6, y: -3841.6 },
    XR: { key: 'fp25', name: 'Crossroads', zone: 'The Barrens', kind: 'Flight master', icon: 'feather', map: 1, x: -441.8, y: -2596.1 },
    GZ: { key: 'fp40', name: 'Gadgetzan', zone: 'Tanaris', kind: 'Flight master', icon: 'feather', map: 1, x: -7048.9, y: -3780.4 },
    BB: { key: 'fp18', name: 'Booty Bay', zone: 'Stranglethorn', kind: 'Flight master', icon: 'feather', map: 0, x: -14444.3, y: 509.6 },
  },
  TRANSPORTS: {
    MH_TH: { key: 'MH_TH', kind: 'boat', faction: 1, period: 329.31, docks: [{ hub: 'dk:MH_TH:1', arrive: 0, depart: 60 }, { hub: 'dk:MH_TH:2', arrive: 163.683, depart: 223.683 }] },
    SW_AU: { key: 'SW_AU', kind: 'boat', faction: 1, period: 246.633, docks: [{ hub: 'dk:SW_AU:1', arrive: 0, depart: 60 }, { hub: 'dk:SW_AU:2', arrive: 127.268, depart: 187.268 }] },
    RA_BB: { key: 'RA_BB', kind: 'boat', faction: 3, period: 350.817, docks: [{ hub: 'dk:RA_BB:1', arrive: 0, depart: 60 }, { hub: 'dk:RA_BB:2', arrive: 166.873, depart: 226.873 }] },
    OG_UC: { key: 'OG_UC', kind: 'zeppelin', faction: 2, period: 356.282, docks: [{ hub: 'dk:OG_UC:1', arrive: 0, depart: 60 }, { hub: 'dk:OG_UC:2', arrive: 190.919, depart: 250.919 }] },
    OG_GG: { key: 'OG_GG', kind: 'zeppelin', faction: 2, period: 303.459, docks: [{ hub: 'dk:OG_GG:1', arrive: 0, depart: 60 }, { hub: 'dk:OG_GG:2', arrive: 165.018, depart: 225.018 }] },
    TRAM_N: { key: 'TRAM_N', kind: 'tram', faction: 1, period: 143.333, docks: [{ hub: 'dk:TRAM_N:1', arrive: 0, depart: 12.1 }, { hub: 'dk:TRAM_N:2', arrive: 70.733, depart: 84.699 }] },
  },
};

FIXTURES.SETS = {
  A4: {
    faction: 'Alliance',
    origin: FIXTURES.ALLIANCE.SW,
    stops: [FIXTURES.ALLIANCE.GZ, FIXTURES.ALLIANCE.IF, FIXTURES.ALLIANCE.TH, FIXTURES.ALLIANCE.MH],
    orderedSeconds: 2050.7,
    optimalOrderKeys: ['fp6', 'fp7', 'fp32', 'fp39'],
    optimalSeconds: 863.1,
    savedSeconds: 1189.0,
    pinnedEndKey: 'fp7',
    pinnedOrderKeys: ['fp6', 'fp39', 'fp32', 'fp7'],
    pinnedSeconds: 1371.8,
  },
  A3_PIN: {
    faction: 'Alliance',
    origin: FIXTURES.ALLIANCE.SW,
    stops: [FIXTURES.ALLIANCE.TH, FIXTURES.ALLIANCE.MH, FIXTURES.ALLIANCE.IF],
    freeOrderKeys: ['fp6', 'fp7', 'fp32'],
    freeSeconds: 698.6,
    pinnedOrderKeys: ['fp32', 'fp7', 'fp6'],
    pinnedSeconds: 1112.7,
  },
  H4: {
    faction: 'Horde',
    origin: FIXTURES.HORDE.OG,
    stops: [FIXTURES.HORDE.UC, FIXTURES.HORDE.GZ, FIXTURES.HORDE.GG, FIXTURES.HORDE.XR],
    orderedSeconds: 2556.3,
    optimalOrderKeys: ['fp25', 'fp40', 'fp20', 'fp11'],
    optimalSeconds: 1457.5,
    savedSeconds: 1035.8,
    pinnedEndKey: 'fp25',
    pinnedOrderKeys: ['fp20', 'fp11', 'fp40', 'fp25'],
    pinnedSeconds: 1777.9,
  },
  A6: {
    faction: 'Alliance',
    origin: FIXTURES.ALLIANCE.SW,
    stops: [FIXTURES.ALLIANCE.GZ, FIXTURES.ALLIANCE.AU, FIXTURES.ALLIANCE.IF, FIXTURES.ALLIANCE.BB, FIXTURES.ALLIANCE.TH, FIXTURES.ALLIANCE.MH],
    orderedSeconds: 3138.1,
    optimalOrderKeys: ['fp26', 'fp7', 'fp6', 'fp19', 'fp32', 'fp39'],
    optimalSeconds: 1902.4,
    extraStop: FIXTURES.ALLIANCE.SH,
  },
  H6: {
    faction: 'Horde',
    origin: FIXTURES.HORDE.OG,
    stops: [FIXTURES.HORDE.UC, FIXTURES.HORDE.GZ, FIXTURES.HORDE.GG, FIXTURES.HORDE.TB, FIXTURES.HORDE.BB, FIXTURES.HORDE.XR],
    orderedSeconds: 3612.2,
    optimalOrderKeys: ['fp22', 'fp40', 'fp25', 'fp18', 'fp20', 'fp11'],
    optimalSeconds: 1752.6,
    extraStop: FIXTURES.HORDE.RA,
  },
  HEARTH_FLIP: {
    faction: 'Horde',
    origin: FIXTURES.HORDE.OG,
    bindLocation: 'Undercity',
    stops: [FIXTURES.HORDE.UC, FIXTURES.HORDE.BB, FIXTURES.HORDE.GZ],
    readyOrderKeys: ['fp40', 'fp11', 'fp18'],
    readySeconds: 864.8,
    cdOrderKeys: ['fp40', 'fp18', 'fp11'],
    cdSeconds: 1564.2,
  },
  EDGE: {
    colocated036: { map: 1, x: 1677.9, y: -4315.9 },
    nowhere: { key: 'nowhere:9999', name: 'Nowhere', zone: 'Void', kind: 'Point', icon: 'pin', map: 9999, x: 0, y: 0 },
  },
};

// Assert a session / harness state printed no Lua errors and recorded no Transit failures.
function assertClean(s, label = 'Lua error') {
  const out = s.json('{ log = __mock.log, failures = Transit.failures }');
  for (const line of out.log || []) assert.ok(!/error/i.test(String(line)), `${label}: ${line}`);
  const keys = Array.isArray(out.failures) ? out.failures : Object.keys(out.failures || {});
  assert.equal(keys.length, 0, 'Transit.failures must be empty: ' + JSON.stringify(out.failures));
}

// E2E tier sessions: map world + E2E boot, floating by default (hosted tests: { skip: NO_IZEROTH }, strict IZEROTH_DIR)
function createE2ESession(opts = {}) {
  return createSession(Object.assign({ mode: 'floating', world: 'e2e' }, opts));
}

module.exports = {
  createSession, createE2ESession, assertClean, FIXTURES, TRANSIT_TOC, CLASS_NAMES, luaVal, luaStr,
  IZEROTH_DIR, HAVE_IZEROTH, NO_IZEROTH,
};
