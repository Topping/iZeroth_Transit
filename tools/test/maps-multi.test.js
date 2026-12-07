'use strict';
// tools/test/maps-multi.test.js - Unit & integration tests for Milestone M4:
//   1. Single-stop backward compatibility (MapLayer & PhoneMap: 0 numeric pins, Alt+Click PlanTo)
//   2. Multi-stop full path & numbered pins 1..N (MapLayer & PhoneMap)
//   3. Active leg highlight (effectiveAlpha >= 0.85), completed leg/pin dimming (<= 0.45),
//      upcoming medium alpha, and immediate redraw on "pause" / "step" / "refresh"
//   4. Cross-continent filtering & Hearthstone jump leg omission with destination pin kept
//   5. 6-stop line/dot caps (MapLayer <= 600 / <= 40, PhoneMap <= 320) with active leg preserved,
//      plus PhoneMap mapArt=false placeholder cleanup
//   6. Shift+Alt+Click (AddStop when present, fallback when absent, no IsShiftKeyDown failure when nil)
//   7. MapLayer signature() OnUpdate reactivity on _rev / stopIdx / pausedAtStop / polysByStop

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { newState, ROOT, readToc } = require('./lua-harness');

const TOC = readToc('iZeroth_Transit.toc');

// Transit's own textures (UI/Kit.lua K.MEDIA): no ../iZeroth needed.
const MEDIA = path.join(ROOT, 'Media');

// Optional host phone addon: IZEROTH_DIR, else the sibling checkout ../iZeroth. MapLayer tests always run; the
// PhoneMap tests open the phone's map app and skip with a clear message when the host addon is absent.
const IZEROTH_DIR = path.resolve(ROOT, process.env.IZEROTH_DIR || path.join('..', 'iZeroth'));
const IZEROTH_FILES = ['Base.lua', 'Kit.lua', 'Phone.lua', 'Apps.lua'];
const HAVE_IZEROTH = IZEROTH_FILES.every(f => fs.existsSync(path.join(IZEROTH_DIR, f)));
const NO_IZEROTH = HAVE_IZEROTH ? false : `iZeroth host addon not found at ${IZEROTH_DIR} (set IZEROTH_DIR or check out ../iZeroth)`;

const H = {
  OG: { key: 'fp23', name: 'Orgrimmar', zone: 'Durotar', kind: 'Flight master', icon: 'feather', map: 1, x: 1677.6, y: -4315.7 },
  XR: { key: 'fp25', name: 'Crossroads', zone: 'The Barrens', kind: 'Flight master', icon: 'feather', map: 1, x: -441.8, y: -2596.1 },
  RA: { key: 'fp80', name: 'Ratchet', zone: 'The Barrens', kind: 'Flight master', icon: 'feather', map: 1, x: -894.6, y: -3773 },
  GZ: { key: 'fp40', name: 'Gadgetzan', zone: 'Tanaris', kind: 'Flight master', icon: 'feather', map: 1, x: -7048.9, y: -3780.4 },
  BB: { key: 'fp18', name: 'Booty Bay', zone: 'Stranglethorn', kind: 'Flight master', icon: 'feather', map: 0, x: -14444.3, y: 509.6 },
  UC: { key: 'fp11', name: 'Undercity', zone: 'Tirisfal', kind: 'Flight master', icon: 'feather', map: 0, x: 1568.6, y: 268 },
  TB: { key: 'fp22', name: 'Thunder Bluff', zone: 'Mulgore', kind: 'Flight master', icon: 'feather', map: 1, x: -1196.4, y: 27.6 },
  SG: { key: 'fp42', name: 'Camp Taurajo', zone: 'The Barrens', kind: 'Flight master', icon: 'feather', map: 1, x: -2383.5, y: -1957.6 },
  AS: { key: 'fp58', name: 'Zoram\'gar Outpost', zone: 'Ashenvale', kind: 'Flight master', icon: 'feather', map: 1, x: 3366.8, y: 985.3 },
};

const A = {
  SW: { key: 'fp2', name: 'Stormwind', zone: 'Elwynn', kind: 'Flight master', icon: 'feather', map: 0, x: -8835.7, y: 490.8 },
  IF: { key: 'fp6', name: 'Ironforge', zone: 'Dun Morogh', kind: 'Flight master', icon: 'feather', map: 0, x: -4821.8, y: -1155.4 },
  LS: { key: 'fp8', name: 'Thelsamar', zone: 'Loch Modan', kind: 'Flight master', icon: 'feather', map: 0, x: -5424.8, y: -2929.8 },
  MH: { key: 'fp7', name: 'Menethil Harbor', zone: 'Wetlands', kind: 'Flight master', icon: 'feather', map: 0, x: -3793.4, y: -782.4 },
  SH: { key: 'fp14', name: 'Southshore', zone: 'Hillsbrad', kind: 'Flight master', icon: 'feather', map: 0, x: -715.2, y: -512.1 },
  DG: { key: 'fp12', name: 'Darkshire', zone: 'Duskwood', kind: 'Flight master', icon: 'feather', map: 0, x: -10513.8, y: -1258.5 },
  BB: { key: 'fp19', name: 'Booty Bay', zone: 'Stranglethorn', kind: 'Flight master', icon: 'feather', map: 0, x: -14477.7, y: 464.5 },
  TH: { key: 'fp32', name: 'Theramore', zone: 'Dustwallow Marsh', kind: 'Flight master', icon: 'feather', map: 1, x: -3825.4, y: -4516.6 },
};

function luaVal(v) {
  if (v === null || v === undefined) return 'nil';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'nil';
  if (typeof v === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return '{ ' + v.map(luaVal).join(', ') + ' }';
  const parts = [];
  for (const [k, val] of Object.entries(v)) {
    if (val === undefined) continue;
    const keyExpr = /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ? k : '[' + JSON.stringify(k) + ']';
    parts.push(`${keyExpr} = ${luaVal(val)}`);
  }
  return '{ ' + parts.join(', ') + ' }';
}

function createMapVM(opts = {}) {
  const h = newState();
  h.file('tools/test/wow-mock.lua');
  h.exec(`
    __mock.faction = ${luaVal(opts.faction || 'Horde')}
    __mock.inst = ${opts.map !== undefined ? opts.map : 1}
    __mock.px = ${opts.x !== undefined ? opts.x : H.OG.x}
    __mock.py = ${opts.y !== undefined ? opts.y : H.OG.y}
    __mock.knowGadgetzan = true
    __mock.bindLocation = ${luaVal(opts.bindLocation || 'Orgrimmar')}
    __mock.hearthStart = ${opts.hearthReady ? 0 : 50}
    __mock.hearthDur = ${opts.hearthReady ? 0 : 3600}
    __mock.worldMapID = ${opts.worldMapID !== undefined ? opts.worldMapID : 1414}
    __mock.worldMapShown = ${opts.worldMapShown === false ? 'false' : 'true'}
    __mock.mapArtEnabled = ${opts.mapArt === false ? 'false' : 'true'}
    __mock.alt = false
    __mock.shift = false
    __mock.mapCursorX = 0.5
    __mock.mapCursorY = 0.5
    __mock.lines = {}
    __mock.textures = {}
    __mock.fontStrings = {}
    __mock.timers = {}

    function GetBindLocation() return __mock.bindLocation end
    function UnitIsGhost() return __mock.ghost or false end
    C_Container.GetItemCooldown = function() return __mock.hearthStart, __mock.hearthDur, 1 end
    ${opts.omitShift ? 'IsShiftKeyDown = nil' : 'function IsShiftKeyDown() return __mock.shift or false end'}

    C_Timer = {
      After = function(sec, fn)
        __mock.timers[#__mock.timers + 1] = { at = __mock.t + (sec or 0), fn = fn }
      end,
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

    local mt = getmetatable(UIParent)
    local origIdx = mt.__index
    local function resolveW(self)
      if self.__width then return self.__width end
      if type(self.__allPoints) == "table" and self.__allPoints.GetWidth then return self.__allPoints:GetWidth() end
      if self.__allPoints and self.__parent and self.__parent.GetWidth then return self.__parent:GetWidth() end
      return 1024
    end
    local function resolveH(self)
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
    function ext:SetSize(w, hgt) self.__width = w; self.__height = hgt end
    function ext:SetWidth(w) self.__width = w end
    function ext:SetHeight(hgt) self.__height = hgt end
    function ext:GetWidth() return resolveW(self) end
    function ext:GetHeight() return resolveH(self) end
    function ext:SetAllPoints(target) self.__allPoints = target or self.__parent or true end
    function ext:ClearAllPoints() self.__points = {}; self.__allPoints = nil end
    function ext:SetPoint(point, rel, relPoint, x, y)
      if type(rel) == "number" then x, y = rel, relPoint; rel, relPoint = self.__parent, point end
      self.__points = self.__points or {}
      self.__points[#self.__points + 1] = { point = point, relPoint = relPoint, x = x or 0, y = y or 0 }
    end
    function ext:GetLeft() return self.__left or 0 end
    function ext:GetTop() return self.__top or resolveH(self) end
    function ext:SetAlpha(a) self.__alpha = a end
    function ext:GetAlpha() return self.__alpha or 1 end
    function ext:SetColorTexture(r, g, b, a) self.__color = { r, g, b, a or 1 } end
    function ext:SetVertexColor(r, g, b, a) self.__vertexColor = { r, g, b, a or 1 } end
    function ext:SetTextColor(r, g, b, a) self.__textColor = { r, g, b, a or 1 } end
    function ext:SetTexture(tex) self.__texture = tex end
    function ext:GetTexture() return self.__texture end
    function ext:SetStartPoint(point, rel, x, y) if type(rel) == "number" then x, y = rel, x end; self.__start = { point = point, x = x or 0, y = y or 0 } end
    function ext:SetEndPoint(point, rel, x, y) if type(rel) == "number" then x, y = rel, x end; self.__end = { point = point, x = x or 0, y = y or 0 } end
    function ext:SetThickness(w) self.__thickness = w end
    function ext:SetMaxLines(n) self.__maxLines = n end
    function ext:SetFrameLevel(l) self.__level = l end
    function ext:GetFrameLevel() return self.__level or 1 end
    function ext:CreateTexture(name, layer, tmpl, sub)
      local orig = origIdx(self, "CreateTexture")
      local t = orig(self, name, layer, tmpl, sub)
      t.__layer = layer or "ARTWORK"
      t.__subLevel = sub or 0
      t.__alpha = 1
      t.__points = {}
      __mock.textures[#__mock.textures + 1] = t
      return t
    end
    function ext:CreateFontString(name, layer, tmpl)
      local orig = origIdx(self, "CreateFontString")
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
    mt.__index = function(t, k) return ext[k] or origIdx(t, k) end

    WorldMapFrame = CreateFrame("Frame", "WorldMapFrame", UIParent)
    WorldMapFrame:SetSize(1002, 668)
    WorldMapFrame:SetShown(__mock.worldMapShown)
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

    __rects = {
      [1411] = { 1, -1716.67, 1808.33, -7250, -1962.5 },
      [1413] = { 1, -5143.75, 1612.5, -7510.42, 2622.92 },
      [1414] = { 1, -12000, 12000, -6000, 6000 },
      [1415] = { 0, -16000, 4000, -7000, 5000 },
    }
    C_Map.GetWorldPosFromMapPos = function(id, v)
      local r = __rects[id]
      if not r then return nil end
      return r[1], CreateVector2D(r[3] - v.y * (r[3] - r[2]), r[5] - v.x * (r[5] - r[4]))
    end
    C_Map.GetBestMapForUnit = function()
      if __mock.inst == 0 then return 1415 end
      return 1414
    end
    C_Map.GetMapInfo = function(id)
      local r = __rects[id]
      local cont = r and r[1]
      local isCont = (id == 1414 or id == 1415)
      return {
        mapID = id,
        name = (id == 1415 and "Eastern Kingdoms") or (id == 1414 and "Kalimdor") or ("Zone " .. tostring(id)),
        mapType = isCont and 2 or 3,
        parentMapID = (not isCont and cont == 1 and 1414) or (not isCont and cont == 0 and 1415) or nil,
      }
    end
    C_Map.GetMapArtLayers = function(id)
      if not __mock.mapArtEnabled then return nil end
      if not __rects[id] then return nil end
      return { { layerWidth = 1002, layerHeight = 668, tileWidth = 256, tileHeight = 256, minScale = 1, maxScale = 1, additionalZoomSteps = 0 } }
    end
    C_Map.GetMapArtLayerTextures = function(id)
      if not __mock.mapArtEnabled then return nil end
      if not __rects[id] then return nil end
      local t = {}
      for k = 1, 12 do t[k] = 100000 + k end
      return t
    end
  `);

  if (HAVE_IZEROTH) for (const f of IZEROTH_FILES) h.file(path.join(IZEROTH_DIR, f));
  for (const f of TOC) h.file(f);

  h.exec(`
    if TransitZones then
      for _, z in ipairs(TransitZones) do
        __rects[z[1]] = { z[2], z[3], z[4], z[5], z[6] }
      end
    end
    __fire("ADDON_LOADED", "iZeroth_Transit")
    __fire("PLAYER_LOGIN")
    __fire("PLAYER_ENTERING_WORLD")
    for i = 1, 20 do __tick(0.05) end
    Transit.Jobs.sliceMs = 250
    Transit.Jobs.askedMs = 250

    C_TaxiMap.GetTaxiNodesForMap = function(uiMapID)
      local list = {}
      local cont = (uiMapID == 1415) and 0 or 1
      for _, hub in ipairs(TransitGraph.hubs) do
        if hub.kind == "fp" and hub.map == cont and hub.taxiNode then
          list[#list + 1] = { nodeID = hub.taxiNode, isUndiscovered = false }
        end
      end
      return list
    end
    -- test seeding (RefreshTaxi is a no-op on Forever)
for _, m in ipairs({ 1414, 1415 }) do for _, n in ipairs(C_TaxiMap.GetTaxiNodesForMap(m) or {}) do if n.isUndiscovered == false then local c = Transit.State.CharDB(); c.taxi[n.nodeID] = true; c.taxiFromMapApi = true end end end
    Transit.State.Epochs(Transit.State.Now())

    function __drain()
      for i = 1, 2000 do
        __tick(0.05)
        if not Transit.Jobs.ForegroundBusy() and Transit.Jobs.BackgroundCount() == 0 then break end
      end
    end
    function __arriveAt(stop)
      __mock.inst, __mock.px, __mock.py = stop.map, stop.x, stop.y
      for i = 1, 8 do __tick(0.05) end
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
    function __inspectLines(which)
      local root = (which == "phonemap") and Transit.PhoneMap.Clip() or WorldMapFrame
      local out = {}
      for _, l in ipairs(__mock.lines) do
        if hasAncestor(l, root) and isVisible(l) then
          local ca = (l.__color and l.__color[4] or 1) * (l.__vertexColor and l.__vertexColor[4] or 1)
          out[#out + 1] = {
            alpha = l.__alpha or 1,
            effectiveAlpha = effectiveAlpha(l, ca),
            thickness = l.__thickness,
          }
        end
      end
      return out
    end
    function __inspectNumericPins(which)
      local root = (which == "phonemap") and Transit.PhoneMap.Clip() or WorldMapFrame
      local out = {}
      for _, fs in ipairs(__mock.fontStrings) do
        if hasAncestor(fs, root) and isVisible(fs) then
          local txt = tostring(fs.__text or "")
          if string.match(txt, "^%d+$") then
            local ta = fs.__textColor and fs.__textColor[4] or 1
            out[#out + 1] = {
              text = txt,
              effectiveAlpha = effectiveAlpha(fs, ta),
              parentAlpha = fs.__parent and fs.__parent.__alpha or 1,
            }
          end
        end
      end
      return out
    end
  `);
  return h;
}

function assertClean(h) {
  const out = h.json('{ log = __mock.log, failures = Transit.failures }');
  for (const line of out.log) {
    assert.ok(!/error/i.test(String(line)), 'Unexpected Lua error: ' + line);
  }
  const keys = Array.isArray(out.failures) ? out.failures : Object.keys(out.failures || {});
  assert.equal(keys.length, 0, 'Transit.failures must be empty: ' + JSON.stringify(out.failures));
}

test('1. Single-stop backward compatibility on MapLayer and PhoneMap', { skip: NO_IZEROTH }, () => {
  const h = createMapVM({ faction: 'Horde', map: 1, x: H.OG.x, y: H.OG.y, worldMapID: 1414 });
  h.exec(`
    iZeroth.SetMode(true)
    Transit.RouteSheet.PlanTo(${luaVal(H.GZ)})
    __drain()
    __script(Transit.RouteSheet.FollowButton(), "OnClick")
    __drain()
    Transit.MapLayer.Redraw()
    __script(iZeroth.AppButton("map"), "OnClick")
    __tick(0.2)
    Transit.PhoneMap.Load("continent")
    __tick(0.2)
    __ml = {
      stats = Transit.MapLayer.stats,
      lines = __inspectLines("maplayer"),
      pins = __inspectNumericPins("maplayer"),
    }
    __pm = {
      state = Transit.PhoneMap.State(),
      lines = __inspectLines("phonemap"),
      pins = __inspectNumericPins("phonemap"),
    }
  `);
  const out = h.json('{ ml = __ml, pm = __pm }');
  assert.ok(out.ml.stats.lines > 0 && out.ml.lines.length > 0, 'MapLayer draws single-stop lines');
  assert.equal(out.ml.pins.length, 0, 'MapLayer shows 0 numeric pins in single-stop mode');
  assert.ok(out.pm.state.dest && out.pm.state.lines > 0 && out.pm.lines.length > 0, 'PhoneMap draws single-stop route and dest pin');
  assert.equal(out.pm.state.pins, 0, 'PhoneMap State().pins is 0 in single-stop mode');
  assert.equal(out.pm.pins.length, 0, 'PhoneMap shows 0 numeric pins in single-stop mode');
  assertClean(h);
});

test('2. Multi-stop full path, numbered pins 1..N, active highlight, completed dimming, and pause/step/refresh events', { skip: NO_IZEROTH }, () => {
  const h = createMapVM({ faction: 'Horde', map: 1, x: H.OG.x, y: H.OG.y, worldMapID: 1414 });
  h.exec(`
    iZeroth.SetMode(true)
    __script(iZeroth.AppButton("map"), "OnClick")
    __tick(0.2)
    Transit.PhoneMap.Load("continent")
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ, H.RA])}, { mode = "ordered" }, function(p) __mp = p end)
    __drain()
    Transit.Nav.FollowMulti(__mp)
    __drain()
    __ml1 = { lines = __inspectLines("maplayer"), pins = __inspectNumericPins("maplayer"), state = Transit.MapLayer.State() }
    __pm1 = { lines = __inspectLines("phonemap"), pins = __inspectNumericPins("phonemap"), state = Transit.PhoneMap.State() }

    -- Arrive at stop 1 (fires "pause") -> step to stop 2 (fires "step" and "replan")
    __arriveAt(${luaVal(H.XR)})
    __mlPause = { pins = __inspectNumericPins("maplayer") }
    Transit.Nav.NextStop()
    __drain()
    -- No manual Redraw() call: event listeners must have updated both MapLayer and PhoneMap immediately
    __ml2 = { lines = __inspectLines("maplayer"), pins = __inspectNumericPins("maplayer") }
    __pm2 = { lines = __inspectLines("phonemap"), pins = __inspectNumericPins("phonemap"), state = Transit.PhoneMap.State() }

    -- Arrive at stop 2 and verify "refresh" triggers redraw
    __arriveAt(${luaVal(H.GZ)})
    Transit.Nav.Notify("refresh", Transit.Nav.Trip())
    __mlRefresh = { lines = __inspectLines("maplayer"), pins = __inspectNumericPins("maplayer") }
  `);
  const out = h.json('{ ml1 = __ml1, pm1 = __pm1, mlPause = __mlPause, ml2 = __ml2, pm2 = __pm2, mlRefresh = __mlRefresh }');

  // Stop 1 active
  assert.ok(out.ml1.lines.length > 0 && out.ml1.state.pins === 3);
  assert.ok(out.pm1.lines.length > 0 && out.pm1.state.pins === 3);
  assert.deepEqual(out.ml1.pins.map(p => p.text).sort(), ['1', '2', '3']);
  assert.deepEqual(out.pm1.pins.map(p => p.text).sort(), ['1', '2', '3']);
  assert.ok(out.ml1.pins.find(p => p.text === '1').effectiveAlpha >= 0.85);
  assert.ok(out.pm1.pins.find(p => p.text === '1').effectiveAlpha >= 0.85);

  // After NextStop() to stop 2: pin 1 dimmed <= 0.45, pin 2 highlighted >= 0.85, upcoming pin 3 medium, lines dimmed & highlighted
  for (const [label, snap] of [['MapLayer', out.ml2], ['PhoneMap', out.pm2]]) {
    const p1 = snap.pins.find(p => p.text === '1');
    const p2 = snap.pins.find(p => p.text === '2');
    const p3 = snap.pins.find(p => p.text === '3');
    assert.ok(p1 && p2 && p3, label + ' shows pins 1, 2, 3');
    assert.ok(p1.effectiveAlpha <= 0.45, `${label} completed pin 1 dimmed (${p1.effectiveAlpha})`);
    assert.ok(p2.effectiveAlpha >= 0.85, `${label} active pin 2 highlighted (${p2.effectiveAlpha})`);
    assert.ok(p3.effectiveAlpha > 0.45 && p3.effectiveAlpha < 0.85, `${label} upcoming pin 3 medium (${p3.effectiveAlpha})`);
    assert.ok(snap.lines.some(l => l.effectiveAlpha <= 0.45), `${label} has dimmed completed leg`);
    assert.ok(snap.lines.some(l => l.effectiveAlpha >= 0.85), `${label} has highlighted active leg`);
  }
  assert.equal(out.mlPause.pins.length, 3);
  assert.equal(out.mlRefresh.pins.length, 3);
  assertClean(h);
});

test('3. Cross-continent filtering and Hearthstone jump leg omission with destination pin rendered', () => {
  const h = createMapVM({
    faction: 'Horde',
    map: 1,
    x: H.OG.x,
    y: H.OG.y,
    bindLocation: 'Undercity',
    hearthReady: true,
    worldMapID: 1414,
  });
  h.exec(`
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.GZ, H.UC, H.BB])}, { mode = "ordered" }, function(p) __mp = p end)
    __drain()
    -- Confirm leg 2 uses hearthstone
    __hasHearth = false
    for _, l in ipairs(__mp.legs[2].it.legs) do
      if l.mode == "hearth" then __hasHearth = true end
    end
    Transit.Nav.FollowMulti(__mp)
    __drain()

    __mock.worldMapID = 1414
    Transit.MapLayer.Redraw()
    __kalPins = __inspectNumericPins("maplayer")
    __kalLines = __inspectLines("maplayer")

    __mock.worldMapID = 1415
    Transit.MapLayer.Redraw()
    __ekPins = __inspectNumericPins("maplayer")
    __ekLines = __inspectLines("maplayer")
  `);
  const out = h.json('{ hasHearth = __hasHearth, kalPins = __kalPins, kalLines = __kalLines, ekPins = __ekPins, ekLines = __ekLines }');
  assert.equal(out.hasHearth, true, 'GZ -> UC uses Hearthstone jump leg');
  assert.deepEqual(out.kalPins.map(p => p.text), ['1'], 'Kalimdor 1414 shows only stop 1');
  assert.deepEqual(out.ekPins.map(p => p.text).sort(), ['2', '3'], 'EK 1415 shows jump destination pin 2 and stop 3');
  assert.ok(out.kalLines.length > 0 && out.ekLines.length > 0, 'both continents render local non-jump legs');
  assertClean(h);
});

test('4. 6-stop line & dot caps (MapLayer <= 600/40, PhoneMap <= 320), active leg not truncated, and mapArt=false fallback', { skip: NO_IZEROTH }, () => {
  const h = createMapVM({ faction: 'Alliance', map: 0, x: A.SW.x, y: A.SW.y, worldMapID: 1415, mapArt: false });
  h.exec(`
    iZeroth.SetMode(true)
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([A.IF, A.LS, A.MH, A.SH, A.DG, A.BB])}, { mode = "ordered" }, function(p) __mp = p end)
    __drain()
    -- Inflate polys on legs 1..5 to stress MAX_LINES=600 / 320 and verify active leg 6 is still drawn!
    local dense = {}
    for i = 0, 260 do
      local f = i / 260
      dense[#dense + 1] = { x = ${A.IF.x} + (${A.LS.x} - ${A.IF.x}) * f, y = ${A.IF.y} + (${A.LS.y} - ${A.IF.y}) * f }
    end
    Transit.Nav.FollowMulti(__mp)
    __drain()
    local t = Transit.Nav.Trip()
    for k = 1, 5 do
      t.polysByStop[k] = { dense }
      if t.multi.legs[k].it and t.multi.legs[k].it.legs[1] then
        t.multi.legs[k].it.legs[1].mode = "walk"
      end
    end
    -- Advance to stop 6 so legs 1..5 are completed and leg 6 is active
    t.stopIdx = 6
    t.dest = t.stops[6]
    t.res = { best = t.multi.legs[6].it, alternatives = {} }
    t.polys = t.polysByStop[6]
    t._rev = (t._rev or 1) + 1
    Transit.MapLayer.Redraw()
    __ml = { stats = Transit.MapLayer.stats, lines = __inspectLines("maplayer"), pins = __inspectNumericPins("maplayer") }

    -- PhoneMap with mapArt = false
    __script(iZeroth.AppButton("map"), "OnClick")
    __tick(0.2)
    __pmNoArt = { state = Transit.PhoneMap.State(), pins = __inspectNumericPins("phonemap") }

    -- Enable mapArt and switch to continent
    __mock.mapArtEnabled = true
    Transit.PhoneMap.Load("continent")
    __tick(0.2)
    __pmArt = { state = Transit.PhoneMap.State(), lines = __inspectLines("phonemap"), pins = __inspectNumericPins("phonemap") }
  `);
  const out = h.json('{ ml = __ml, pmNoArt = __pmNoArt, pmArt = __pmArt }');
  assert.ok(out.ml.stats.lines > 0 && out.ml.stats.lines <= 600, `MapLayer lines ${out.ml.stats.lines} <= 600`);
  assert.ok(out.ml.stats.dots <= 40, `MapLayer dots ${out.ml.stats.dots} <= 40`);
  assert.equal(out.ml.pins.length, 6, 'all 6 numbered pins fit inside dot budget');
  assert.ok(out.ml.lines.some(l => l.effectiveAlpha >= 0.85), 'MapLayer active leg 6 is not truncated by dense legs 1..5');

  assert.equal(out.pmNoArt.state.placeholder, true);
  assert.equal(out.pmNoArt.state.lines, 0);
  assert.equal(out.pmNoArt.state.pins, 0);
  assert.equal(out.pmNoArt.pins.length, 0);

  assert.ok(out.pmArt.state.lines > 0 && out.pmArt.state.lines <= 320, `PhoneMap lines ${out.pmArt.state.lines} <= 320`);
  assert.ok(out.pmArt.lines.some(l => l.effectiveAlpha >= 0.85), 'PhoneMap active leg 6 is not truncated by dense legs 1..5');
  assert.equal(out.pmArt.pins.length, 6, 'PhoneMap renders all 6 numbered pins on continent view');
  assertClean(h);
});

test('5. Shift+Alt+Click calls AddStop when present, PlanTo without Shift, and falls back safely when AddStop or IsShiftKeyDown is absent', () => {
  // Part A: With AddStop present and IsShiftKeyDown defined
  const hA = createMapVM({ faction: 'Horde', map: 1, x: H.OG.x, y: H.OG.y, worldMapID: 1414 });
  hA.exec(`
    __calls = {}
    local origPlanTo = Transit.RouteSheet.PlanTo
    Transit.RouteSheet.PlanTo = function(entry, at)
      __calls[#__calls + 1] = { fn = "PlanTo", key = entry.key }
      return origPlanTo(entry, at)
    end
    Transit.RouteSheet.AddStop = function(entry, at)
      __calls[#__calls + 1] = { fn = "AddStop", key = entry.key }
    end

    -- Shift+Alt+Click on WorldMap
    __mock.alt = true
    __mock.shift = true
    __mock.mapCursorX, __mock.mapCursorY = 0.45, 0.55
    Transit.MapLayer.OnMapClick(WorldMapFrame.ScrollContainer, "LeftButton")

    -- Plain Alt+Click on WorldMap
    __mock.shift = false
    Transit.MapLayer.OnMapClick(WorldMapFrame.ScrollContainer, "LeftButton")

    -- PhoneMap Alt+Shift click via OnMouseUp (hosted phone only)
    if iZeroth then
      iZeroth.SetMode(true)
      __script(iZeroth.AppButton("map"), "OnClick")
      __tick(0.2)
      Transit.PhoneMap.Load("continent")
      __mock.shift = true
      local clip = Transit.PhoneMap.Clip()
      function GetCursorPosition() return 140, 480 end
      __script(clip, "OnMouseDown", "LeftButton")
      __script(clip, "OnMouseUp", "LeftButton")
    end
  `);
  const callsA = hA.json('__calls');
  assert.equal(callsA.length, HAVE_IZEROTH ? 3 : 2);
  assert.equal(callsA[0].fn, 'AddStop');
  assert.equal(callsA[1].fn, 'PlanTo');
  if (HAVE_IZEROTH) assert.equal(callsA[2].fn, 'AddStop');
  else console.log('# note: PhoneMap Shift+Alt part skipped - ' + NO_IZEROTH);
  assertClean(hA);

  // Part B: With IsShiftKeyDown == nil AND RouteSheet.AddStop == nil (no Transit.failures!)
  const hB = createMapVM({ faction: 'Horde', map: 1, x: H.OG.x, y: H.OG.y, worldMapID: 1414, omitShift: true });
  hB.exec(`
    __callsB = {}
    local origPlanTo = Transit.RouteSheet.PlanTo
    Transit.RouteSheet.PlanTo = function(entry, at)
      __callsB[#__callsB + 1] = { fn = "PlanTo", key = entry.key }
      return origPlanTo(entry, at)
    end
    Transit.RouteSheet.AddStop = nil
    __mock.alt = true
    Transit.MapLayer.OnMapClick(WorldMapFrame.ScrollContainer, "LeftButton")
  `);
  const callsB = hB.json('__callsB');
  assert.equal(callsB.length, 1);
  assert.equal(callsB[0].fn, 'PlanTo');
  assertClean(hB);
});

test('6. MapLayer signature() triggers OnUpdate redraw when _rev / stopIdx / pausedAtStop / polysByStop change', () => {
  const h = createMapVM({ faction: 'Horde', map: 1, x: H.OG.x, y: H.OG.y, worldMapID: 1414 });
  h.exec(`
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ, H.RA])}, { mode = "ordered" }, function(p) __mp = p end)
    __drain()
    Transit.Nav.FollowMulti(__mp)
    __drain()
    __tick(0.25)
    __p1 = __inspectNumericPins("maplayer")
    local t = Transit.Nav.Trip()
    -- Mutate trip fields directly (without firing Nav event) and rely solely on OnUpdate signature() diff
    t.stopIdx = 2
    t.pausedAtStop = true
    t.dest = t.stops[2]
    t.res = { best = t.multi.legs[2].it, alternatives = {} }
    t.polys = t.polysByStop[2]
    t._rev = (t._rev or 1) + 1
    __tick(0.25)
    __p2 = __inspectNumericPins("maplayer")
  `);
  const out = h.json('{ p1 = __p1, p2 = __p2 }');
  assert.ok(out.p1.find(p => p.text === '1').effectiveAlpha >= 0.85);
  assert.ok(out.p2.find(p => p.text === '1').effectiveAlpha <= 0.45, 'OnUpdate signature() caught _rev/stopIdx change');
  assert.ok(out.p2.find(p => p.text === '2').effectiveAlpha >= 0.85);
  assertClean(h);
});

test('7. Media TGA check: every media name used by MapLayer and PhoneMap (when hosted) exists', () => {
  const h = createMapVM();
  h.exec(`
    if iZeroth then iZeroth.SetMode(true) end
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ])}, { mode = "ordered" }, function(p) __mp = p end)
    __drain()
    Transit.Nav.FollowMulti(__mp)
    __drain()
    Transit.MapLayer.Redraw()
    if iZeroth then
      __script(iZeroth.AppButton("map"), "OnClick")
      __tick(0.2)
      Transit.PhoneMap.Load("continent")
    end
    local used = {}
    for k in pairs(Transit.Kit.used) do used[#used + 1] = k end
    __used = used
  `);
  const used = h.json('__used');
  assert.ok(used.length > 0);
  for (const name of used) {
    assert.ok(fs.existsSync(path.join(MEDIA, name + '.tga')), 'missing Media/' + name + '.tga');
  }
  assertClean(h);
});

test('8. MapLayer sparse-pin cleanup when stop 1 is off-continent across Stop, UpdateMultiStops shrink, continent switch, and single-stop PlanTo', () => {
  const h = createMapVM({
    faction: 'Horde',
    map: 1,
    x: H.OG.x,
    y: H.OG.y,
    bindLocation: 'Undercity',
    hearthReady: true,
    worldMapID: 1415,
  });
  h.exec(`
    if iZeroth then iZeroth.SetMode(true) end
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.GZ, H.UC, H.BB])}, { mode = "ordered" }, function(p) __mp = p end)
    __drain()

    -- Draw on EK (1415): stop 1 (GZ) is off-continent, stops 2 & 3 (UC, BB) are visible
    Transit.Nav.FollowMulti(__mp)
    __drain()
    Transit.MapLayer.Redraw()
    __ekInit = __inspectNumericPins("maplayer")

    -- (1) Nav.Stop()
    Transit.Nav.Stop()
    Transit.MapLayer.Redraw()
    __afterStop = __inspectNumericPins("maplayer")

    -- Re-draw sparse pins 2,3 on EK -> (2) UpdateMultiStops shrink to 1 stop
    Transit.Nav.FollowMulti(__mp)
    __drain()
    Transit.MapLayer.Redraw()
    __ekBeforeShrink = __inspectNumericPins("maplayer")
    Transit.Nav.UpdateMultiStops({ ${luaVal(H.GZ)} })
    __drain()
    Transit.MapLayer.Redraw()
    __afterShrink = __inspectNumericPins("maplayer")

    -- Re-draw sparse pins 2,3 on EK -> (3) switch worldMapID to Kalimdor (1414)
    Transit.Nav.FollowMulti(__mp)
    __drain()
    Transit.MapLayer.Redraw()
    __ekBeforeSwitch = __inspectNumericPins("maplayer")
    __mock.worldMapID = 1414
    Transit.MapLayer.Redraw()
    __afterSwitchKal = __inspectNumericPins("maplayer")

    -- Switch back to EK (sparse pins 2,3) -> (4) single-stop PlanTo + Follow
    __mock.worldMapID = 1415
    Transit.MapLayer.Redraw()
    __ekBeforePlanTo = __inspectNumericPins("maplayer")
    Transit.RouteSheet.PlanTo(${luaVal(H.OG)})
    __drain()
    __script(Transit.RouteSheet.FollowButton(), "OnClick")
    __drain()
    Transit.MapLayer.Redraw()
    __afterPlanTo = __inspectNumericPins("maplayer")
  `);
  const out = h.json('{ ekInit = __ekInit, afterStop = __afterStop, ekBeforeShrink = __ekBeforeShrink, afterShrink = __afterShrink, ekBeforeSwitch = __ekBeforeSwitch, afterSwitchKal = __afterSwitchKal, ekBeforePlanTo = __ekBeforePlanTo, afterPlanTo = __afterPlanTo }');
  assert.deepEqual(out.ekInit.map(p => p.text).sort(), ['2', '3']);
  assert.equal(out.afterStop.length, 0, 'Nav.Stop() hides sparse pins 2,3');
  assert.deepEqual(out.ekBeforeShrink.map(p => p.text).sort(), ['2', '3']);
  assert.equal(out.afterShrink.length, 0, 'UpdateMultiStops shrink to 1 hides sparse pins 2,3');
  assert.deepEqual(out.ekBeforeSwitch.map(p => p.text).sort(), ['2', '3']);
  assert.deepEqual(out.afterSwitchKal.map(p => p.text), ['1'], 'switching to Kalimdor shows only pin 1 and no stale pins 2,3');
  assert.deepEqual(out.ekBeforePlanTo.map(p => p.text).sort(), ['2', '3']);
  assert.equal(out.afterPlanTo.length, 0, 'single-stop PlanTo hides sparse pins 2,3');
  assertClean(h);
});

test('9. PhoneMap sparse-pin cleanup in zone view when stop 1 is out of bounds across Nav.Stop() and mapArt=false placeholder', { skip: NO_IZEROTH }, () => {
  const h = createMapVM({ faction: 'Horde', map: 1, x: H.OG.x, y: H.OG.y, worldMapID: 1414 });
  h.exec(`
    C_Map.GetBestMapForUnit = function() return 1411 end
    iZeroth.SetMode(true)
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.GZ, H.OG, H.XR])}, { mode = "ordered" }, function(p) __mp = p end)
    __drain()

    Transit.Nav.FollowMulti(__mp)
    __drain()
    __script(iZeroth.AppButton("map"), "OnClick")
    __tick(0.2)
    Transit.PhoneMap.Load("zone")
    __tick(0.2)
    __zoneInit = { state = Transit.PhoneMap.State(), pins = __inspectNumericPins("phonemap") }

    -- (1) Nav.Stop()
    Transit.Nav.Stop()
    __tick(0.2)
    __afterStop = { state = Transit.PhoneMap.State(), pins = __inspectNumericPins("phonemap") }

    -- Re-draw sparse pins 2,3 in zone view -> (2) mapArt = false Load("zone") placeholder
    Transit.Nav.FollowMulti(__mp)
    __drain()
    __tick(0.2)
    __zoneBeforeNoArt = __inspectNumericPins("phonemap")
    __mock.mapArtEnabled = false
    Transit.PhoneMap.Load("zone")
    __tick(0.2)
    __afterNoArt = { state = Transit.PhoneMap.State(), pins = __inspectNumericPins("phonemap") }
  `);
  const out = h.json('{ zoneInit = __zoneInit, afterStop = __afterStop, zoneBeforeNoArt = __zoneBeforeNoArt, afterNoArt = __afterNoArt }');
  assert.deepEqual(out.zoneInit.pins.map(p => p.text).sort(), ['2', '3']);
  assert.equal(out.zoneInit.state.pins, 2);
  assert.equal(out.afterStop.pins.length, 0, 'Nav.Stop() hides sparse PhoneMap pins 2,3');
  assert.equal(out.afterStop.state.pins, 0);
  assert.deepEqual(out.zoneBeforeNoArt.map(p => p.text).sort(), ['2', '3']);
  assert.equal(out.afterNoArt.state.placeholder, true);
  assert.equal(out.afterNoArt.state.pins, 0);
  assert.equal(out.afterNoArt.pins.length, 0, 'mapArt=false Load("zone") hides sparse PhoneMap pins 2,3');
  assertClean(h);
});

test('10. MapLayer signature() includes IsShown() so hidden-to-shown Show() triggers redraw on next tick', () => {
  const h = createMapVM({ faction: 'Horde', map: 1, x: H.OG.x, y: H.OG.y, worldMapID: 1414, worldMapShown: false });
  h.exec(`
    __mp = nil
    Transit.MultiRoute.PlanAsync(${luaVal([H.XR, H.GZ, H.RA])}, { mode = "ordered" }, function(p) __mp = p end)
    __drain()
    WorldMapFrame:Hide()
    Transit.Nav.FollowMulti(__mp)
    __drain()
    __tick(0.25)
    __whileHidden = { stats = Transit.MapLayer.State(), lines = __inspectLines("maplayer"), pins = __inspectNumericPins("maplayer") }
    WorldMapFrame:Show()
    __tick(0.25)
    __afterShow = { stats = Transit.MapLayer.State(), lines = __inspectLines("maplayer"), pins = __inspectNumericPins("maplayer") }
  `);
  const out = h.json('{ whileHidden = __whileHidden, afterShow = __afterShow }');
  assert.equal(out.whileHidden.stats.lines, 0);
  assert.equal(out.whileHidden.stats.pins, 0);
  assert.ok(out.afterShow.stats.lines > 0 && out.afterShow.lines.length > 0, 'MapLayer draws lines after Show()');
  assert.ok(out.afterShow.stats.pins > 0 && out.afterShow.pins.length === 3, 'MapLayer draws all 3 pins after Show()');
  assertClean(h);
});
