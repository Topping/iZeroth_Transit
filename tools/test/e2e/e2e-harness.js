'use strict';
// tools/test/e2e/e2e-harness.js - Shared E2E Lua VM harness, WoW mock extensions, and Azeroth fixtures.
// Wraps ../lua-harness.js and loads tools/test/wow-mock.lua unmodified.

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { newState, ROOT } = require('../lua-harness');

function readToc(tocPath) {
  return fs
    .readFileSync(tocPath, 'utf8')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'));
}

const TRANSIT_TOC = () => readToc(path.join(ROOT, 'iZeroth_Transit.toc'));
const IZEROTH_TOC = () => readToc(path.join(ROOT, '..', 'iZeroth', 'iZeroth.toc'));

function luaStr(s) {
  return JSON.stringify(String(s));
}

function luaVal(v) {
  if (v === null || v === undefined) return 'nil';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'nil';
  if (typeof v === 'string') return luaStr(v);
  if (Array.isArray(v)) return '{ ' + v.map(luaVal).join(', ') + ' }';
  if (typeof v === 'object') {
    const parts = [];
    for (const [k, val] of Object.entries(v)) {
      if (val === undefined) continue;
      const keyExpr = /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ? k : '[' + luaStr(k) + ']';
      parts.push(`${keyExpr} = ${luaVal(val)}`);
    }
    return '{ ' + parts.join(', ') + ' }';
  }
  return 'nil';
}

const CLASS_NAMES = {
  WARRIOR: 'Warrior',
  SHAMAN: 'Shaman',
  MAGE: 'Mage',
  DRUID: 'Druid',
  PRIEST: 'Priest',
  PALADIN: 'Paladin',
  ROGUE: 'Rogue',
  HUNTER: 'Hunter',
  WARLOCK: 'Warlock',
};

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

const E2E_PRELUDE_LUA = `
do
  if date == nil and os and os.date then date = os.date end
  local mt = getmetatable(UIParent)
  local origIndex = mt.__index

  __mock.lines = {}
  __mock.textures = {}
  __mock.fontStrings = {}
  __mock.timers = {}
  __mock.knownSpells = {}
  __mock.itemCooldowns = {}
  __mock.spellCooldowns = {}
  __mock.taxiNodes = { [1414] = { { nodeID = 23, isUndiscovered = false }, { nodeID = 25, isUndiscovered = false }, { nodeID = 40, isUndiscovered = false } }, [1415] = {} }
  __mock.taxiNodeList = nil
  __mock.knowAllTaxis = false
  __mock.shift = false
  __mock.alt = false
  __mock.ghost = false
  __mock.corpse = nil
  __mock.minimapRadius = 100
  __mock.worldMapID = 1414
  __mock.mapCursorX = 0.5
  __mock.mapCursorY = 0.5
  __mock.cursorX = 500
  __mock.cursorY = 400
  __mock.mapArtEnabled = true

  local function resolveWidth(self)
    if self.__width then return self.__width end
    if type(self.__allPoints) == "table" and self.__allPoints.GetWidth then return self.__allPoints:GetWidth() end
    if self.__allPoints and self.__parent and self.__parent.GetWidth then return self.__parent:GetWidth() end
    return 1024
  end
  local function resolveHeight(self)
    if self.__height then return self.__height end
    if type(self.__allPoints) == "table" and self.__allPoints.GetHeight then return self.__allPoints:GetHeight() end
    if self.__allPoints and self.__parent and self.__parent.GetHeight then return self.__parent:GetHeight() end
    return 768
  end

  local ext = {}
  function ext:IsVisible()
    local cur = self
    for _ = 1, 32 do
      if not cur then return true end
      if cur.__shown == false then return false end
      cur = cur.__parent
    end
    return true
  end
  function ext:SetSize(w, h) self.__width = w; self.__height = h end
  function ext:SetWidth(w) self.__width = w end
  function ext:SetHeight(h) self.__height = h end
  function ext:GetWidth() return resolveWidth(self) end
  function ext:GetHeight() return resolveHeight(self) end
  function ext:SetAllPoints(target) self.__allPoints = target or self.__parent or true end
  function ext:ClearAllPoints() self.__points = {}; self.__allPoints = nil end
  function ext:SetPoint(point, rel, relPoint, x, y)
    if type(rel) == "number" then
      x, y = rel, relPoint
      rel, relPoint = self.__parent, point
    end
    self.__points = self.__points or {}
    self.__points[#self.__points + 1] = { point = point, relPoint = relPoint, x = x or 0, y = y or 0 }
  end
  function ext:GetLeft() return self.__left or 0 end
  function ext:GetTop() return self.__top or resolveHeight(self) end
  function ext:GetRight() return (self.__left or 0) + resolveWidth(self) end
  function ext:GetBottom() return (self.__top or resolveHeight(self)) - resolveHeight(self) end
  function ext:SetAlpha(a) self.__alpha = a end
  function ext:GetAlpha() return self.__alpha or 1 end
  function ext:SetColorTexture(r, g, b, a) self.__color = { r, g, b, a or 1 } end
  function ext:SetVertexColor(r, g, b, a) self.__vertexColor = { r, g, b, a or 1 } end
  function ext:SetTextColor(r, g, b, a) self.__textColor = { r, g, b, a or 1 } end
  function ext:SetTexture(tex) self.__texture = tex end
  function ext:GetTexture() return self.__texture end
  function ext:SetStartPoint(point, rel, x, y)
    if type(rel) == "number" then x, y = rel, x; rel = nil end
    self.__start = { point = point, x = x or 0, y = y or 0 }
  end
  function ext:SetEndPoint(point, rel, x, y)
    if type(rel) == "number" then x, y = rel, x; rel = nil end
    self.__end = { point = point, x = x or 0, y = y or 0 }
  end
  function ext:SetThickness(w) self.__thickness = w end
  function ext:SetMaxLines(n) self.__maxLines = n end
  function ext:SetWordWrap(v) self.__wordWrap = v and true or false end
  function ext:Enable() self.__enabled = true end
  function ext:Disable() self.__enabled = false end
  function ext:SetEnabled(v) self.__enabled = v and true or false end
  function ext:IsEnabled() return self.__enabled ~= false end
  function ext:SetShown(v) self.__shown = v and true or false end
  function ext:Show() self.__shown = true end
  function ext:Hide() self.__shown = false end
  function ext:IsShown() return self.__shown ~= false end
  function ext:SetText(t) self.__text = t end
  function ext:GetText() return self.__text end
  function ext:CreateTexture(name, layer, tmpl, sub)
    local orig = type(origIndex) == "function" and origIndex(self, "CreateTexture") or origIndex.CreateTexture
    local t = orig(self, name, layer, tmpl, sub)
    t.__layer = layer or "ARTWORK"
    t.__subLevel = sub or 0
    t.__alpha = 1
    t.__points = {}
    __mock.textures[#__mock.textures + 1] = t
    return t
  end
  function ext:CreateFontString(name, layer, tmpl)
    local orig = type(origIndex) == "function" and origIndex(self, "CreateFontString") or origIndex.CreateFontString
    local fs = orig(self, name, layer, tmpl)
    fs.__layer = layer or "OVERLAY"
    fs.__alpha = 1
    fs.__points = {}
    __mock.fontStrings[#__mock.fontStrings + 1] = fs
    return fs
  end
  function ext:CreateLine(name, layer, tmpl, sub)
    local l = setmetatable({
      __kind = "Line",
      __parent = self,
      __layer = layer or "OVERLAY",
      __subLevel = sub or 0,
      __shown = true,
      __alpha = 1,
      __scripts = {},
      __events = {},
    }, mt)
    __mock.lines[#__mock.lines + 1] = l
    return l
  end

  mt.__index = function(t, k)
    local fn = ext[k]
    if fn ~= nil then return fn end
    if type(origIndex) == "function" then return origIndex(t, k) end
    return origIndex and origIndex[k]
  end

  -- WorldMapFrame
  WorldMapFrame = CreateFrame("Frame", "WorldMapFrame", UIParent)
  WorldMapFrame:SetSize(1002, 668)
  WorldMapFrame:Hide()
  local sc = CreateFrame("Frame", nil, WorldMapFrame)
  sc:SetSize(1002, 668)
  local canvas = CreateFrame("Frame", nil, sc)
  canvas:SetSize(1002, 668)
  sc.Child = canvas
  sc.GetNormalizedCursorPosition = function() return __mock.mapCursorX or 0.5, __mock.mapCursorY or 0.5 end
  WorldMapFrame.ScrollContainer = sc
  WorldMapFrame.GetCanvas = function() return canvas end
  WorldMapFrame.GetMapID = function() return __mock.worldMapID or 1414 end
  WorldMapFrame.OnMapChanged = function() end
  WorldMapFrame.SetMapID = function(self, id)
    __mock.worldMapID = id
    self:OnMapChanged()
  end

  -- Modifiers & cursor
  function IsShiftKeyDown() return __mock.shift or false end
  function IsAltKeyDown() return __mock.alt or false end
  function GetCursorPosition() return __mock.cursorX or 500, __mock.cursorY or 400 end

  -- Class, Bind, Spells, Cooldowns, Ghost/Corpse, Minimap
  function UnitClass()
    return __mock.className or "Warrior", __mock.class or "WARRIOR", 1
  end
  function GetBindLocation()
    return __mock.bindLocation or "Orgrimmar"
  end
  function IsPlayerSpell(id)
    return __mock.knownSpells and __mock.knownSpells[id] == true or false
  end
  function IsSpellKnown(id)
    return __mock.knownSpells and __mock.knownSpells[id] == true or false
  end
  C_SpellBook = {
    IsSpellKnown = function(id) return IsSpellKnown(id) end
  }
  C_Container = {
    GetItemCooldown = function(id)
      local cd = __mock.itemCooldowns and __mock.itemCooldowns[id]
      if cd then return cd.start or 0, cd.duration or 0, 1 end
      return 50, 3600, 1
    end
  }
  C_Spell = {
    GetSpellCooldown = function(id)
      local cd = __mock.spellCooldowns and __mock.spellCooldowns[id]
      if cd then return { startTime = cd.startTime or 0, duration = cd.duration or 0, isEnabled = true, isActive = false } end
      return { startTime = 0, duration = 0, isEnabled = true, isActive = false }
    end
  }
  function UnitIsGhost() return __mock.ghost or false end
  C_Minimap = {
    GetViewRadius = function() return __mock.minimapRadius or 100 end
  }

  -- C_Timer wired to __tick
  C_Timer = {
    After = function(sec, fn)
      __mock.timers[#__mock.timers + 1] = { at = __mock.t + (sec or 0), fn = fn }
    end
  }
  local origTick = __tick
  function __tick(dt)
    origTick(dt)
    local i = 1
    while i <= #__mock.timers do
      local tm = __mock.timers[i]
      if __mock.t >= tm.at then
        table.remove(__mock.timers, i)
        tm.fn()
      else
        i = i + 1
      end
    end
  end

  -- Map rectangles (seeded with 1414 & 1415; populated with TransitZones after TOC load)
  __e2eRects = {
    [1411] = { 1, -1716.67, 1808.33, -7250, -1962.5 },
    [1413] = { 1, -5143.75, 1612.5, -7510.42, 2622.92 },
    [1414] = { 1, -12000, 12000, -6000, 6000 },
    [1415] = { 0, -16000, 4000, -7000, 5000 },
  }
  __e2eMapNames = {
    [1411] = "Durotar",
    [1412] = "Mulgore",
    [1413] = "The Barrens",
    [1414] = "Kalimdor",
    [1415] = "Eastern Kingdoms",
    [1416] = "Alterac Mountains",
    [1420] = "Tirisfal Glades",
    [1426] = "Dun Morogh",
    [1429] = "Elwynn Forest",
    [1434] = "Stranglethorn Vale",
    [1437] = "Wetlands",
    [1439] = "Darkshore",
    [1445] = "Dustwallow Marsh",
    [1446] = "Tanaris",
    [1453] = "Stormwind City",
    [1454] = "Orgrimmar",
    [1455] = "Ironforge",
    [1456] = "Thunder Bluff",
    [1457] = "Darnassus",
    [1458] = "Undercity",
  }

  C_Map.GetWorldPosFromMapPos = function(id, v)
    local r = __e2eRects[id]
    if not r then return nil end
    return r[1], CreateVector2D(r[3] - v.y * (r[3] - r[2]), r[5] - v.x * (r[5] - r[4]))
  end
  C_Map.GetBestMapForUnit = function()
    if __mock.uiMapID then return __mock.uiMapID end
    if __mock.inst == nil then return nil end
    local bestId, bestArea
    if TransitZones then
      for _, z in ipairs(TransitZones) do
        if z[2] == __mock.inst and __mock.px >= z[3] and __mock.px <= z[4] and __mock.py >= z[5] and __mock.py <= z[6] then
          local area = (z[4] - z[3]) * (z[6] - z[5])
          if not bestArea or area < bestArea then bestId, bestArea = z[1], area end
        end
      end
    end
    if bestId then return bestId end
    if __mock.inst == 0 then return 1415 end
    return 1414
  end
  C_Map.GetMapInfo = function(id)
    local r = __e2eRects[id]
    local cont = r and r[1]
    local isCont = (id == 1414 or id == 1415)
    return {
      mapID = id,
      name = __e2eMapNames[id] or ("Zone " .. tostring(id)),
      mapType = isCont and 2 or 3,
      parentMapID = (not isCont and cont == 1 and 1414) or (not isCont and cont == 0 and 1415) or nil,
    }
  end
  C_Map.GetMapArtLayers = function(id)
    if not __mock.mapArtEnabled then return nil end
    if not __e2eRects[id] then return nil end
    return { { layerWidth = 1002, layerHeight = 668, tileWidth = 256, tileHeight = 256, minScale = 1, maxScale = 1, additionalZoomSteps = 0 } }
  end
  C_Map.GetMapArtLayerTextures = function(id, layer)
    if not __mock.mapArtEnabled then return nil end
    if not __e2eRects[id] then return nil end
    local t = {}
    for k = 1, 12 do t[k] = 100000 + k end
    return t
  end

  C_DeathInfo = {
    GetCorpseMapPosition = function(mapID)
      local c = __mock.corpse
      if not c then return nil end
      local r = __e2eRects[mapID]
      if not r or r[1] ~= c.map then return nil end
      local ux = (r[5] - c.y) / (r[5] - r[4])
      local uy = (r[3] - c.x) / (r[3] - r[2])
      return CreateVector2D(ux, uy)
    end
  }

  C_TaxiMap.GetTaxiNodesForMap = function(m)
    local wantCont = (m == 1414 and 1) or (m == 1415 and 0)
    if wantCont == nil then return {} end
    if __mock.knowAllTaxis and TransitGraph and TransitGraph.hubs then
      local out = {}
      for _, h in ipairs(TransitGraph.hubs) do
        if h.kind == "fp" and h.taxiNode and h.map == wantCont then
          out[#out + 1] = { nodeID = h.taxiNode, isUndiscovered = false }
        end
      end
      return out
    end
    if __mock.taxiNodeList and TransitGraph and TransitGraph.hubs then
      local out, seen = {}, {}
      for _, h in ipairs(TransitGraph.hubs) do
        if h.kind == "fp" and h.taxiNode and __mock.taxiNodeList[h.taxiNode] and h.map == wantCont and not seen[h.taxiNode] then
          seen[h.taxiNode] = true
          out[#out + 1] = { nodeID = h.taxiNode, isUndiscovered = false }
        end
      end
      return out
    end
    return (__mock.taxiNodes and __mock.taxiNodes[m]) or {}
  end

  -- Visual inspection helpers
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
  local function snapLines(root)
    local out = {}
    for _, l in ipairs(__mock.lines) do
      if hasAncestor(l, root) then
        local ca = (l.__color and l.__color[4] or 1) * (l.__vertexColor and l.__vertexColor[4] or 1)
        out[#out + 1] = {
          shown = l.__shown ~= false,
          visible = isVisible(l),
          alpha = l.__alpha or 1,
          color = l.__color or l.__vertexColor,
          effectiveAlpha = effectiveAlpha(l, ca),
          thickness = l.__thickness,
          start = l.__start,
          ["end"] = l.__end,
          layer = l.__layer,
        }
      end
    end
    return out
  end
  function __e2e_inspectMapLines()
    return snapLines(WorldMapFrame)
  end
  function __e2e_inspectPhoneMapLines()
    local clip = Transit and Transit.PhoneMap and Transit.PhoneMap.Clip and Transit.PhoneMap.Clip()
    if not clip then return {} end
    return snapLines(clip)
  end
  function __e2e_inspectPins(which)
    local root = (which == "phonemap")
      and (Transit and Transit.PhoneMap and Transit.PhoneMap.Clip and Transit.PhoneMap.Clip())
      or WorldMapFrame
    if not root then return { textures = {}, fontStrings = {} } end
    local texs, fss = {}, {}
    for _, t in ipairs(__mock.textures) do
      if hasAncestor(t, root) and isVisible(t) then
        local va = t.__vertexColor and t.__vertexColor[4] or 1
        texs[#texs + 1] = {
          texture = t.__texture,
          alpha = t.__alpha or 1,
          vertexColor = t.__vertexColor,
          effectiveAlpha = effectiveAlpha(t, va),
          width = t.__width,
          height = t.__height,
          points = t.__points,
          layer = t.__layer,
        }
      end
    end
    for _, fs in ipairs(__mock.fontStrings) do
      if hasAncestor(fs, root) and isVisible(fs) then
        local ta = fs.__textColor and fs.__textColor[4] or 1
        fss[#fss + 1] = {
          text = fs.__text,
          alpha = fs.__alpha or 1,
          textColor = fs.__textColor,
          effectiveAlpha = effectiveAlpha(fs, ta),
          points = fs.__points,
          layer = fs.__layer,
        }
      end
    end
    return { textures = texs, fontStrings = fss }
  end
end
`;

const POST_TOC_LUA = `
do
  if TransitZones then
    for _, z in ipairs(TransitZones) do
      __e2eRects[z[1]] = { z[2], z[3], z[4], z[5], z[6] }
    end
  end
end
`;

function createSession(opts = {}) {
  const h = newState();
  h.file('tools\\test\\wow-mock.lua');
  h.exec(E2E_PRELUDE_LUA, '=e2e-prelude');

  const mode = opts.mode || 'floating';
  const sliceMs = opts.sliceMs || 250;

  // Apply pre-TOC configuration
  const applyPreCfg = (cfg) => {
    const lines = [];
    if (cfg.faction) lines.push(`__mock.faction = ${luaStr(cfg.faction)}`);
    if (cfg.class) {
      const cls = String(cfg.class).toUpperCase();
      lines.push(`__mock.class = ${luaStr(cls)}`);
      lines.push(`__mock.className = ${luaStr(CLASS_NAMES[cls] || cls)}`);
    }
    if (cfg.pos) {
      lines.push(`__mock.inst = ${luaVal(cfg.pos.map)}`);
      lines.push(`__mock.px = ${luaVal(cfg.pos.x)}`);
      lines.push(`__mock.py = ${luaVal(cfg.pos.y)}`);
    }
    if (cfg.bindLocation !== undefined) {
      lines.push(`__mock.bindLocation = ${luaStr(cfg.bindLocation)}`);
    }
    if (cfg.knownSpells) {
      lines.push('__mock.knownSpells = {}');
      for (const id of cfg.knownSpells) lines.push(`__mock.knownSpells[${Number(id)}] = true`);
    }
    if (cfg.hearthCooldown) {
      const hc = cfg.hearthCooldown;
      if (hc.remaining !== undefined) {
        if (hc.remaining <= 0) {
          lines.push('__mock.itemCooldowns[6948] = { start = 0, duration = 0 }');
        } else {
          lines.push(`__mock.itemCooldowns[6948] = { start = __mock.t, duration = ${hc.remaining} }`);
        }
      } else {
        lines.push(`__mock.itemCooldowns[6948] = { start = ${hc.start || 0}, duration = ${hc.duration || 0} }`);
      }
    }
    if (cfg.spellCooldowns) {
      lines.push('__mock.spellCooldowns = {}');
      for (const [id, sc] of Object.entries(cfg.spellCooldowns)) {
        if (sc.remaining !== undefined) {
          if (sc.remaining <= 0) {
            lines.push(`__mock.spellCooldowns[${Number(id)}] = { startTime = 0, duration = 0 }`);
          } else {
            lines.push(`do local rem = ${sc.remaining}; local dur = rem > 2 and rem or 3; local st = __mock.t - (dur - rem); if st <= 0 then st, dur = __mock.t, rem end; __mock.spellCooldowns[${Number(id)}] = { startTime = st, duration = dur } end`);
          }
        } else {
          lines.push(`__mock.spellCooldowns[${Number(id)}] = { startTime = ${sc.startTime || 0}, duration = ${sc.duration || 0} }`);
        }
      }
    }
    if (cfg.knownTaxi === 'all') {
      lines.push('__mock.knowAllTaxis = true');
      lines.push('__mock.taxiNodeList = nil');
    } else if (Array.isArray(cfg.knownTaxi)) {
      lines.push('__mock.knowAllTaxis = false');
      const nodes = cfg.knownTaxi.map(id => `{ nodeID = ${Number(id)}, isUndiscovered = false }`).join(', ');
      const setMap = cfg.knownTaxi.map(id => `[${Number(id)}] = true`).join(', ');
      lines.push(`__mock.taxiNodeList = { ${setMap} }`);
      lines.push(`__mock.taxiNodes = { [1414] = { ${nodes} }, [1415] = { ${nodes} } }`);
    }
    if (cfg.worldMap) {
      if (cfg.worldMap.mapID !== undefined) lines.push(`__mock.worldMapID = ${Number(cfg.worldMap.mapID)}`);
      if (cfg.worldMap.shown !== undefined) lines.push(`if ${cfg.worldMap.shown ? 'true' : 'false'} then WorldMapFrame:Show() else WorldMapFrame:Hide() end`);
    }
    if (cfg.mapArt !== undefined) {
      lines.push(`__mock.mapArtEnabled = ${cfg.mapArt ? 'true' : 'false'}`);
    }
    if (lines.length) h.exec(lines.join('\n'), '=e2e-cfg');
  };

  applyPreCfg(opts);

  if (mode === 'hosted') {
    for (const f of IZEROTH_TOC()) h.file(path.join('..', 'iZeroth', f));
  }
  for (const f of TRANSIT_TOC()) h.file(f);
  h.exec(POST_TOC_LUA, '=e2e-post-toc');
  h.exec(`
    Transit.Jobs.sliceMs = ${sliceMs}
    Transit.Jobs.askedMs = ${sliceMs}
  `, '=e2e-jobs');

  if (mode === 'hosted') h.exec('__fire("ADDON_LOADED", "iZeroth")', '=boot-izeroth');
  h.exec(`
    __fire("ADDON_LOADED", "iZeroth_Transit")
    __fire("PLAYER_LOGIN")
    __fire("PLAYER_ENTERING_WORLD")
    for i = 1, 80 do __tick(0.05) end
    -- RefreshTaxi is a no-op on Forever: seed the discovered nodes the mock's map API lists
    for _, m in ipairs({ 1414, 1415 }) do for _, n in ipairs(C_TaxiMap.GetTaxiNodesForMap(m) or {}) do if n.isUndiscovered == false then local c = Transit.State.CharDB(); c.taxi[n.nodeID] = true; c.taxiFromMapApi = true end end end
  `, '=e2e-boot');

  const seedMounted = (mounted = true) => {
    if (mounted) {
      h.exec(`
        local c = Transit.State.CharDB()
        c.seenMounted = true
        c.speeds.mounted = { 11.2 }
        c.speeds.run = { 7.0 }
      `, '=e2e-mounted');
    } else {
      h.exec(`
        local c = Transit.State.CharDB()
        c.seenMounted = false
        c.speeds.mounted = {}
        c.speeds.run = { 7.0 }
      `, '=e2e-unmounted');
    }
  };
  seedMounted(opts.mounted !== false);

  const setEpochs = (epochs) => {
    if (epochs === 'clear') {
      h.exec(`
        if Transit.Clock and Transit.Clock.ServerClock then Transit.Clock.ServerClock.disabled = true end
        if TransitDB then TransitDB.clock = {} end
      `, '=e2e-epochs-clear');
      return;
    }
    if (epochs && typeof epochs === 'object') {
      const lines = [
        'if Transit.Clock and Transit.Clock.ServerClock then Transit.Clock.ServerClock.disabled = true end',
        'if TransitDB then TransitDB.clock = {} end',
        'local now = Transit.State.Now()',
      ];
      for (const [k, v] of Object.entries(epochs)) {
        lines.push(`Transit.Clock.Calibrate(${luaStr(k)}, ${v.e}, ${v.acc ?? 0.3}, ${luaStr(v.src || 'ride')}, nil, now)`);
      }
      h.exec(lines.join('\n'), '=e2e-epochs-set');
    }
  };
  if (opts.epochs) setEpochs(opts.epochs);

  if (mode === 'hosted') {
    h.exec(`
      iZeroth.SetMode(false)
      iZeroth.SetMode(true)
      iZeroth.EnsureApp("transit")
      for i = 1, 10 do __tick(0.05) end
    `, '=e2e-hosted-boot');
  }

  const session = {
    mode,
    h,
    exec(code, name) { return h.exec(code, name); },
    json(expr) { return h.json(expr); },
    tick(dt = 0.05) { h.exec(`__tick(${dt})`, '=tick'); },
    advance(sec, stepDt = 0.05) {
      const steps = Math.max(1, Math.round(sec / stepDt));
      h.exec(`for i = 1, ${steps} do __tick(${stepDt}) end`, '=advance');
    },
    drainJobs(maxTicks = 4000) {
      return h.json(`(function()
        local n = 0
        for i = 1, ${maxTicks} do
          __tick(0.05)
          n = i
          if not Transit.Jobs.ForegroundBusy() and Transit.Jobs.BackgroundCount() == 0 then
            return n
          end
        end
        return n
      end)()`);
    },
    waitForSheet(maxTicks = 4000) {
      return h.json(`(function()
        for i = 1, ${maxTicks} do
          __tick(0.05)
          local s = Transit.RouteSheet.State()
          if s.shown and not s.loading and not Transit.Jobs.ForegroundBusy() then return s end
        end
        return Transit.RouteSheet.State()
      end)()`);
    },
    now() { return h.json('Transit.State.Now()'); },
    gameTime() { return h.json('__mock.t'); },
    setPos(map, x, y) {
      h.exec(`__mock.inst = ${luaVal(map)}; __mock.px = ${luaVal(x)}; __mock.py = ${luaVal(y)}`, '=setPos');
    },
    setTaxi(on) { h.exec(`__mock.taxi = ${on ? 'true' : 'false'}`, '=setTaxi'); },
    setGhost(on, corpse) {
      const lines = [`__mock.ghost = ${on ? 'true' : 'false'}`];
      if (corpse) lines.push(`__mock.corpse = ${luaVal(corpse)}`);
      else if (!on) lines.push('__mock.corpse = nil');
      h.exec(lines.join('\n'), '=setGhost');
    },
    setFaction(faction) { h.exec(`__mock.faction = ${luaStr(faction)}`, '=setFaction'); },
    setClass(cls) {
      const up = String(cls).toUpperCase();
      h.exec(`__mock.class = ${luaStr(up)}; __mock.className = ${luaStr(CLASS_NAMES[up] || up)}`, '=setClass');
    },
    setBindLocation(loc) {
      h.exec(`__mock.bindLocation = ${luaStr(loc)}; local c = Transit.State.CharDB(); c.hearth = nil`, '=setBind');
    },
    setKnownSpells(ids) {
      const lines = ['__mock.knownSpells = {}'];
      for (const id of ids) lines.push(`__mock.knownSpells[${Number(id)}] = true`);
      h.exec(lines.join('\n'), '=setKnownSpells');
    },
    setCooldowns({ hearth, spells } = {}) {
      const lines = [];
      if (hearth !== undefined) {
        if (hearth === null || hearth.remaining <= 0) {
          lines.push('__mock.itemCooldowns[6948] = { start = 0, duration = 0 }');
        } else if (hearth.remaining !== undefined) {
          lines.push(`__mock.itemCooldowns[6948] = { start = __mock.t, duration = ${hearth.remaining} }`);
        } else {
          lines.push(`__mock.itemCooldowns[6948] = { start = ${hearth.start || 0}, duration = ${hearth.duration || 0} }`);
        }
      }
      if (spells !== undefined) {
        lines.push('__mock.spellCooldowns = {}');
        for (const [id, sc] of Object.entries(spells)) {
          if (sc.remaining !== undefined) {
            if (sc.remaining <= 0) lines.push(`__mock.spellCooldowns[${Number(id)}] = { startTime = 0, duration = 0 }`);
            else {
              lines.push(`do local rem = ${sc.remaining}; local dur = rem > 2 and rem or 3; local st = __mock.t - (dur - rem); if st <= 0 then st, dur = __mock.t, rem end; __mock.spellCooldowns[${Number(id)}] = { startTime = st, duration = dur } end`);
            }
          } else {
            lines.push(`__mock.spellCooldowns[${Number(id)}] = { startTime = ${sc.startTime || 0}, duration = ${sc.duration || 0} }`);
          }
        }
      }
      if (lines.length) h.exec(lines.join('\n'), '=setCooldowns');
    },
    setKnownTaxi(knownTaxi) {
      if (knownTaxi === 'all') {
        h.exec(`
          __mock.knowAllTaxis = true
          __mock.taxiNodeList = nil
          local c = Transit.State.CharDB(); c.taxi = {}
          -- test seeding (RefreshTaxi is a no-op on Forever)
for _, m in ipairs({ 1414, 1415 }) do for _, n in ipairs(C_TaxiMap.GetTaxiNodesForMap(m) or {}) do if n.isUndiscovered == false then local c = Transit.State.CharDB(); c.taxi[n.nodeID] = true; c.taxiFromMapApi = true end end end
        `, '=setTaxiAll');
      } else {
        const list = Array.isArray(knownTaxi) ? knownTaxi : [];
        const nodes = list.map(id => `{ nodeID = ${Number(id)}, isUndiscovered = false }`).join(', ');
        const setMap = list.map(id => `[${Number(id)}] = true`).join(', ');
        h.exec(`
          __mock.knowAllTaxis = false
          __mock.taxiNodeList = { ${setMap} }
          __mock.taxiNodes = { [1414] = { ${nodes} }, [1415] = { ${nodes} } }
          local c = Transit.State.CharDB(); c.taxi = {}
          -- test seeding (RefreshTaxi is a no-op on Forever)
for _, m in ipairs({ 1414, 1415 }) do for _, n in ipairs(C_TaxiMap.GetTaxiNodesForMap(m) or {}) do if n.isUndiscovered == false then local c = Transit.State.CharDB(); c.taxi[n.nodeID] = true; c.taxiFromMapApi = true end end end
        `, '=setTaxiList');
      }
    },
    setEpochs,
    setModifiers({ shift, alt } = {}) {
      const lines = [];
      if (shift !== undefined) lines.push(`__mock.shift = ${shift ? 'true' : 'false'}`);
      if (alt !== undefined) lines.push(`__mock.alt = ${alt ? 'true' : 'false'}`);
      if (lines.length) h.exec(lines.join('\n'), '=setModifiers');
    },
    setWorldMap({ shown, mapID, cursorX, cursorY } = {}) {
      const lines = [];
      if (mapID !== undefined) lines.push(`WorldMapFrame:SetMapID(${Number(mapID)})`);
      if (shown !== undefined) lines.push(shown ? 'WorldMapFrame:Show()' : 'WorldMapFrame:Hide()');
      if (cursorX !== undefined) lines.push(`__mock.mapCursorX = ${Number(cursorX)}`);
      if (cursorY !== undefined) lines.push(`__mock.mapCursorY = ${Number(cursorY)}`);
      if (lines.length) h.exec(lines.join('\n'), '=setWorldMap');
    },
    setMapArt(enabled) {
      h.exec(`__mock.mapArtEnabled = ${enabled ? 'true' : 'false'}`, '=setMapArt');
    },
    arriveAtStop(stop, arriveOpts = {}) {
      const dx = arriveOpts.dist !== undefined ? arriveOpts.dist : 5;
      const ticks = arriveOpts.ticks !== undefined ? arriveOpts.ticks : 6;
      h.exec(`
        __mock.inst = ${luaVal(stop.map)}
        __mock.px = ${luaVal(stop.x + dx)}
        __mock.py = ${luaVal(stop.y)}
        for i = 1, ${ticks} do __tick(0.05) end
      `, '=arriveAtStop');
    },
    boardVessel(routeKey, cycleTime) {
      h.exec(`
        local m, x, y = Transit.Clock.PosAt(${luaStr(routeKey)}, ${cycleTime})
        __mock.inst, __mock.px, __mock.py = m, x, y
        __mock.speed = 0
      `, '=boardVessel');
    },
    mapClick({ nx, ny, worldX, worldY, shift = false, alt = true, button = 'LeftButton' } = {}) {
      h.exec(`
        __mock.shift = ${shift ? 'true' : 'false'}
        __mock.alt = ${alt ? 'true' : 'false'}
        local id = WorldMapFrame:GetMapID()
        local nx, ny = ${luaVal(nx)}, ${luaVal(ny)}
        if not nx and ${luaVal(worldX)} and ${luaVal(worldY)} then
          local r = __e2eRects[id]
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
    inspectMapLines() { return h.json('__e2e_inspectMapLines()'); },
    inspectPhoneMapLines() { return h.json('__e2e_inspectPhoneMapLines()'); },
    inspectPins(which = 'maplayer') { return h.json(`__e2e_inspectPins(${luaStr(which)})`); },
    assertNoLuaErrors() {
      const res = h.json(`(function()
        local f = {}
        for k, v in pairs(Transit.failures or {}) do f[#f + 1] = k .. ": " .. tostring(v) end
        if iZeroth and iZeroth.failures then
          for k, v in pairs(iZeroth.failures) do f[#f + 1] = "iZeroth." .. k .. ": " .. tostring(v) end
        end
        return { log = __mock.log, failures = f }
      end)()`);
      const errLines = (res.log || []).filter(line => /error/i.test(line));
      assert.deepEqual(errLines, [], 'Unexpected Lua error printed in chat log: ' + errLines.join('\n'));
      assert.deepEqual(res.failures, [], 'Unexpected addon failures recorded: ' + res.failures.join('; '));
    },
    assertExists(expr, msg) {
      const ok = h.json(`(${expr}) ~= nil`);
      assert.ok(ok, msg || `Missing contract: ${expr}`);
    },
    reset(resetOpts = {}) {
      h.exec(`
        Transit.Nav.Stop()
        if Transit.RouteSheet then
          if Transit.RouteSheet.Clear then Transit.RouteSheet.Clear() end
          if Transit.RouteSheet.Close then Transit.RouteSheet.Close() end
        end
        if Transit.Palette and Transit.Palette.IsShown and Transit.Palette.IsShown() then Transit.Palette.Close() end
        for i = 1, 10 do __tick(0.05) end
        Transit.Jobs.sliceMs = ${sliceMs}
        Transit.Jobs.askedMs = ${sliceMs}
        local s = Transit.Nav.Settings()
        s.useHearth = true
        s.useTeleports = true
        s.minimapRoute = true
        s.corpseRoute = true
        s.allowFriendLoc = true
        s.recent = {}
        __mock.class = "WARRIOR"
        __mock.className = "Warrior"
        __mock.taxi = false
        __mock.ghost = false
        __mock.corpse = nil
        __mock.shift = false
        __mock.alt = false
        __mock.speed = 0
        __mock.uiMapID = nil
        __mock.mapArtEnabled = true
        __mock.bindLocation = "Orgrimmar"
        __mock.itemCooldowns = {}
        __mock.spellCooldowns = {}
        __mock.knowAllTaxis = false
        __mock.taxiNodeList = nil
        __mock.taxiNodes = { [1414] = {}, [1415] = {} }
        Transit.State.CharDB().taxi = {}
        Transit.State.CharDB().hearth = nil
        WorldMapFrame:Hide()
        __mock.log = {}
        Transit.failures = {}
        if iZeroth and iZeroth.failures then iZeroth.failures = {} end
      `, '=e2e-reset');
      if (resetOpts.faction) session.setFaction(resetOpts.faction);
      h.exec('__mock.worldMapID = (__mock.faction == "Alliance") and 1415 or 1414', '=e2e-reset-wm');
      if (resetOpts.class) session.setClass(resetOpts.class);
      if (resetOpts.pos) session.setPos(resetOpts.pos.map, resetOpts.pos.x, resetOpts.pos.y);
      if (resetOpts.bindLocation !== undefined) session.setBindLocation(resetOpts.bindLocation);
      if (resetOpts.knownSpells) session.setKnownSpells(resetOpts.knownSpells);
      else session.setKnownSpells([]);
      if (resetOpts.hearthCooldown !== undefined || resetOpts.spellCooldowns !== undefined) {
        session.setCooldowns({ hearth: resetOpts.hearthCooldown, spells: resetOpts.spellCooldowns });
      }
      if (resetOpts.knownTaxi !== undefined) session.setKnownTaxi(resetOpts.knownTaxi);
      if (resetOpts.epochs !== undefined) {
        session.setEpochs(resetOpts.epochs);
      } else if (opts.epochs !== undefined) {
        session.setEpochs(opts.epochs);
      } else {
        h.exec(`
          if Transit.Clock and Transit.Clock.ServerClock then Transit.Clock.ServerClock.disabled = false end
          if TransitDB then TransitDB.clock = {} end
        `, '=e2e-epochs-reset');
      }
      if (resetOpts.mounted !== undefined) seedMounted(resetOpts.mounted);
      if (resetOpts.worldMap) session.setWorldMap(resetOpts.worldMap);
    },
  };

  return session;
}

module.exports = { createSession, FIXTURES, luaVal, luaStr };
