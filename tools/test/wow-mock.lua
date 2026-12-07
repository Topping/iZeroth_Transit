-- wow-mock.lua - the shared WoW API mock every fengari suite loads (directly or via tools/test/session.js):
-- enough to load every addon file and drive a simulated session. Records what the addon did in __mock.
-- Player state is configurable through __mock fields (faction, class/className, bindLocation, inst/px/py, taxi,
-- ghost/corpse, combat, shift/alt, knownSpells, itemCooldowns/spellCooldowns, bnetFriends/wowFriends/ignored, ...).
__mock = { t = 100, px = 300, py = -4700, inst = 1, frames = {}, waypoints = {}, log = {}, errors = {}, superTracking = false,
           speed = 0, taxi = false,
           -- frame geometry / visuals (CreateTexture / CreateFontString / CreateLine are tracked here)
           lines = {}, textures = {}, fontStrings = {},
           -- C_Timer.After callbacks, run from __tick once due
           timers = {},
           -- spells, cooldowns, death, minimap, world map, cursor
           knownSpells = {}, itemCooldowns = {}, spellCooldowns = {}, ghost = false, corpse = nil, combat = false,
           minimapRadius = 100, worldMapID = 1414, mapCursorX = 0.5, mapCursorY = 0.5, cursorX = 500, cursorY = 400,
           -- comms: what the addon sent, and the friend lists it can read
           sentAddon = {}, sentWhisper = {}, sentBnet = {}, bnetFriends = {}, wowFriends = {}, ignored = {} }

local noop = function() end
local frameMeta
local function newObject(kind, parent)
    local o = { __kind = kind, __scripts = {}, __events = {}, __shown = true, __parent = parent }
    return setmetatable(o, frameMeta)
end
-- size: explicit SetSize / SetWidth, else the SetAllPoints target (or parent), else the 1024 x 768 screen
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
local function rgba(r, g, b, a) return { r, g, b, a or 1 } end
local methods = {
    SetScript = function(self, name, fn) self.__scripts[name] = fn end,
    GetScript = function(self, name) return self.__scripts[name] end,
    RegisterEvent = function(self, e) self.__events[e] = true end,
    UnregisterEvent = function(self, e) self.__events[e] = nil end,
    UnregisterAllEvents = function(self) self.__events = {} end,
    CreateTexture = function(self, name, layer, tmpl, sub)
        local t = newObject("Texture", self)
        t.__layer, t.__subLevel, t.__alpha, t.__points = layer or "ARTWORK", sub or 0, 1, {}
        __mock.textures[#__mock.textures + 1] = t
        return t
    end,
    CreateFontString = function(self, name, layer)
        local fs = newObject("FontString", self)
        fs.__layer, fs.__alpha, fs.__points = layer or "OVERLAY", 1, {}
        __mock.fontStrings[#__mock.fontStrings + 1] = fs
        return fs
    end,
    CreateLine = function(self, name, layer, tmpl, sub)
        local l = newObject("Line", self)
        l.__layer, l.__subLevel, l.__alpha = layer or "OVERLAY", sub or 0, 1
        __mock.lines[#__mock.lines + 1] = l
        return l
    end,
    Show = function(self) self.__shown = true end,
    Hide = function(self) self.__shown = false end,
    SetShown = function(self, v) self.__shown = v and true or false end,
    IsShown = function(self) return self.__shown ~= false end,
    -- shown and every ancestor shown
    IsVisible = function(self)
        local cur = self
        for _ = 1, 32 do
            if not cur then return true end
            if cur.__shown == false then return false end
            cur = cur.__parent
        end
        return true
    end,
    SetSize = function(self, w, h) self.__width = w; self.__height = h end,
    SetWidth = function(self, w) self.__width = w end,
    SetHeight = function(self, h) self.__height = h end,
    GetWidth = resolveWidth,
    GetHeight = resolveHeight,
    GetSize = function(self) return resolveWidth(self), resolveHeight(self) end,
    SetAllPoints = function(self, target) self.__allPoints = target or self.__parent or true end,
    ClearAllPoints = function(self) self.__points = {}; self.__allPoints = nil end,
    SetPoint = function(self, point, rel, relPoint, x, y)
        if type(rel) == "number" then x, y = rel, relPoint; rel, relPoint = self.__parent, point end
        self.__points = self.__points or {}
        self.__points[#self.__points + 1] = { point = point, relPoint = relPoint, x = x or 0, y = y or 0 }
    end,
    GetLeft = function(self) return self.__left or 0 end,
    GetTop = function(self) return self.__top or resolveHeight(self) end,
    GetRight = function(self) return (self.__left or 0) + resolveWidth(self) end,
    GetBottom = function(self) return (self.__top or resolveHeight(self)) - resolveHeight(self) end,
    SetColorTexture = function(self, r, g, b, a) self.__color = rgba(r, g, b, a) end,
    SetVertexColor = function(self, r, g, b, a) self.__vertexColor = rgba(r, g, b, a) end,
    SetTextColor = function(self, r, g, b, a) self.__textColor = rgba(r, g, b, a) end,
    SetTexture = function(self, tex) self.__texture = tex end,
    GetTexture = function(self) return self.__texture end,
    -- lines (CreateLine)
    SetStartPoint = function(self, point, rel, x, y)
        if type(rel) == "number" then x, y = rel, x end
        self.__start = { point = point, x = x or 0, y = y or 0 }
    end,
    SetEndPoint = function(self, point, rel, x, y)
        if type(rel) == "number" then x, y = rel, x end
        self.__end = { point = point, x = x or 0, y = y or 0 }
    end,
    SetThickness = function(self, w) self.__thickness = w end,
    SetMaxLines = function(self, n) self.__maxLines = n end,
    GetMaxLines = function(self) return self.__maxLines end,
    SetWordWrap = function(self, v) self.__wordWrap = v and true or false end,
    Enable = function(self) self.__enabled = true end,
    Disable = function(self) self.__enabled = false end,
    SetEnabled = function(self, v) self.__enabled = v and true or false end,
    IsEnabled = function(self) return self.__enabled ~= false end,
    SetVerticalScroll = function(self, v) self.__vscroll = v end,
    GetVerticalScroll = function(self) return self.__vscroll or 0 end,
    GetCenter = function() return 512, 384 end,
    GetEffectiveScale = function() return 1 end,
    GetPoint = function() return "CENTER", nil, "CENTER", 0, 0 end,
    SetText = function(self, t) self.__text = t end,
    GetText = function(self) return self.__text end,
    SetAtlas = function() return true end,
    HookScript = function(self, name, fn)
        local old = self.__scripts[name]
        self.__scripts[name] = old and function(...) old(...); fn(...) end or fn
    end,
    SetFont = function(self, path) self.__font = path; return true end,
    GetFont = function(self) return self.__font end,
    SetFocus = function(self) self.__focus = true end,
    ClearFocus = function(self) self.__focus = false end,
    SetAlpha = function(self, a) self.__alpha = a end,
    GetAlpha = function(self) return self.__alpha or 1 end,
    IsMouseOver = function() return false end,
    SetFrameLevel = function(self, l) self.__level = l end,
    GetFrameLevel = function(self) return self.__level or 1 end,
    SetFrameStrata = function(self, s) self.__strata = s end,
    GetFrameStrata = function(self) return self.__strata or "MEDIUM" end,
}
-- unknown methods (capitalised) are no-ops; other fields are nil, as on real frames
frameMeta = { __index = function(_, k) return methods[k] or (type(k) == "string" and string.find(k, "^%u") and noop) or nil end }

function CreateFrame(kind, name, parent)
    local f = newObject(kind, parent)
    __mock.frames[#__mock.frames + 1] = f
    if name then _G[name] = f end
    return f
end
UIParent = newObject("Frame")
WorldFrame = newObject("Frame")
DEFAULT_CHAT_FRAME = { AddMessage = function(_, m) __mock.log[#__mock.log + 1] = m end }
SlashCmdList = {}

function GetTime() return __mock.t end
function GetServerTime() return math.floor(__mock.t) + 1700000000 end
function UnitPosition(u) if __mock.inst == nil then return nil end return __mock.px, __mock.py, 0, __mock.inst end
function UnitIsGhost() return __mock.ghost or false end
function UnitIsDeadOrGhost() return __mock.ghost or false end
function InCombatLockdown() return __mock.combat or false end
function GetPlayerFacing() return 0 end
function GetUnitSpeed() return __mock.speed, 7, 4.5, 4.7 end
function IsMounted() return false end
function GetShapeshiftForm() return 0 end
function UnitOnTaxi() return __mock.taxi end
function IsSwimming() return false end
function IsFlying() return false end
function IsOutdoors() return true end
function UnitFactionGroup() local f = __mock.faction or "Horde"; return f, f end
function UnitClass() return __mock.className or "Warrior", __mock.class or "WARRIOR", 1 end
function UnitName() return __mock.playerName or "Tester" end
function GetRealmName() return "Testrealm" end
function GetBindLocation() return __mock.bindLocation or "Orgrimmar" end
function GetItemCount() return 1 end
function GetCameraZoom() return 5 end
function GetCVar() return "90" end
function IsPlayerSpell(id) return __mock.knownSpells[id] == true end
function IsSpellKnown(id) return __mock.knownSpells[id] == true end
C_SpellBook = { IsSpellKnown = function(id) return IsSpellKnown(id) end }
C_Container = {
    -- __mock.itemCooldowns[id] = { start, duration }; else __mock.hearthStart / hearthDur (every item);
    -- else the hearthstone used at t = 50: ready in ~1 h
    GetItemCooldown = function(id)
        local cd = __mock.itemCooldowns[id]
        if cd then return cd.start or 0, cd.duration or 0, 1 end
        if __mock.hearthStart then return __mock.hearthStart, __mock.hearthDur or 0, 1 end
        return 50, 3600, 1
    end,
}
C_Spell = {
    GetSpellCooldown = function(id)
        local cd = __mock.spellCooldowns[id]
        return { startTime = cd and cd.startTime or 0, duration = cd and cd.duration or 0, isEnabled = true, isActive = false }
    end,
}
C_TaxiMap = {
    GetTaxiNodesForMap = function(m) if m == 1414 then return { { nodeID = 23, isUndiscovered = false }, { nodeID = 25, isUndiscovered = false }, { nodeID = 40, isUndiscovered = not __mock.knowGadgetzan } } end return {} end,
    GetAllTaxiNodes = function() return {} end,
}
function CreateVector2D(x, y) return { x = x, y = y, GetXY = function(self) return self.x, self.y end } end
UiMapPoint = { CreateFromCoordinates = function(id, x, y) return { uiMapID = id, position = CreateVector2D(x, y) } end }

-- uiMaps: Durotar (1411) and Kalimdor (1414): world rectangles {continent, minX, maxX, minY, maxY}.
-- __mock.rects is shared with C_DeathInfo; sessions may add zones (tools/test/session.js).
__mock.rects = { [1411] = { 1, -1716.67, 1808.33, -7250, -1962.5 }, [1413] = { 1, -5000, 1500, -5000, 1500 }, [1414] = { 1, -12000, 12000, -6000, 6000 } }
C_Map = {
    GetBestMapForUnit = function() if __mock.px < -1716 then return 1413 end return 1411 end,
    GetWorldPosFromMapPos = function(id, v)
        local r = __mock.rects[id]
        if not r then return nil end
        -- uiToWorld (tools/lib/db2.js): x = maxX - uy * (maxX - minX), y = maxY - ux * (maxY - minY)
        return r[1], CreateVector2D(r[3] - v.y * (r[3] - r[2]), r[5] - v.x * (r[5] - r[4]))
    end,
    CanSetUserWaypointOnMap = function() return true end,
    SetUserWaypoint = function(p)
        __mock.waypoints[#__mock.waypoints + 1] = { id = p.uiMapID, x = p.position.x, y = p.position.y }
        __mock.userWaypoint = p
    end,
    GetUserWaypoint = function() return __mock.userWaypoint end,
    ClearUserWaypoint = function() __mock.userWaypoint = nil; __mock.cleared = (__mock.cleared or 0) + 1 end,
    HasUserWaypoint = function() return __mock.userWaypoint ~= nil end,
    GetMapInfo = function(id) return { name = "Zone " .. tostring(id) } end,
}
C_SuperTrack = {
    IsSuperTrackingUserWaypoint = function() return __mock.superTracking end,
    SetSuperTrackedUserWaypoint = function(v) __mock.superTracking = v; __mock.superTrackCalls = (__mock.superTrackCalls or 0) + 1 end,
}
local nav = newObject("Frame")
C_Navigation = {
    GetFrame = function() return nav end,
    HasValidScreenPosition = function() return true end,
    WasClampedToScreen = function() return __mock.clamped or false end,
    GetDistance = function() return 28 end,
    GetTargetState = function() return 0 end,
}

function __fire(event, ...)
    for _, f in ipairs(__mock.frames) do
        local fn = f.__scripts.OnEvent
        if fn and f.__events[event] then fn(f, event, ...) end
    end
end
-- corpse position on a uiMap (normalized), from __mock.corpse = { map, x, y } while dead
C_DeathInfo = {
    GetCorpseMapPosition = function(mapID)
        local c = __mock.corpse
        if not c then return nil end
        local r = __mock.rects[mapID]
        if not r or r[1] ~= c.map then return nil end
        return CreateVector2D((r[5] - c.y) / (r[5] - r[4]), (r[3] - c.x) / (r[3] - r[2]))
    end,
}
C_Minimap = { GetViewRadius = function() return __mock.minimapRadius or 100 end }

-- addon messages: every send is recorded in __mock.sentAddon, whispers also in __mock.sentWhisper
C_ChatInfo = {
    RegisterAddonMessagePrefix = function() return true end,
    SendAddonMessage = function(prefix, msg, chan, target)
        local m = { prefix = prefix, msg = msg, chan = chan, target = target }
        __mock.sentAddon[#__mock.sentAddon + 1] = m
        if chan == "WHISPER" then __mock.sentWhisper[#__mock.sentWhisper + 1] = m end
        return true
    end,
}
-- Battle.net / friend list: __mock.bnetFriends (C_BattleNet account infos), __mock.wowFriends, __mock.ignored[name]
BNET_CLIENT_WOW = "WoW"
function BNGetNumFriends() return #__mock.bnetFriends end
function BNSendGameData(gameAccountID, prefix, msg)
    __mock.sentBnet[#__mock.sentBnet + 1] = { id = gameAccountID, prefix = prefix, msg = msg }
end
C_BattleNet = {
    GetFriendAccountInfo = function(i) return __mock.bnetFriends[i] end,
    GetGameAccountInfoByID = function(id)
        for _, a in ipairs(__mock.bnetFriends) do
            if a.gameAccountInfo and a.gameAccountInfo.gameAccountID == id then return a.gameAccountInfo end
        end
    end,
}
C_FriendList = {
    GetNumFriends = function() return #__mock.wowFriends end,
    GetFriendInfoByIndex = function(i) return __mock.wowFriends[i] end,
    IsIgnored = function(n) return __mock.ignored[n] == true end,
}

-- UI support
Minimap = newObject("Frame")
UISpecialFrames = {}
GameTooltip = newObject("Frame")
-- hooksecurefunc(table, "name", fn) and hooksecurefunc("globalName", fn)
function hooksecurefunc(t, name, fn)
    if type(t) == "string" then t, name, fn = _G, t, name end
    local old = t[name]
    t[name] = function(...) local r = old(...); fn(...); return r end
end
function IsAltKeyDown() return __mock.alt or false end
function IsShiftKeyDown() return __mock.shift or false end
function GetCursorPosition() return __mock.cursorX or 500, __mock.cursorY or 400 end

-- world map (hidden): ScrollContainer + canvas (1002 x 668), normalized cursor from __mock.mapCursorX / Y
WorldMapFrame = CreateFrame("Frame", "WorldMapFrame", UIParent)
WorldMapFrame:SetSize(1002, 668)
WorldMapFrame:Hide()
do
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
    WorldMapFrame.SetMapID = function(self, id) __mock.worldMapID = id; self:OnMapChanged() end
end
function GetPhysicalScreenSize() return 1920, 1080 end
-- phone mode status bar (UI/Phone.lua)
function GetGameTime() return 14, 5 end
function GetNetStats() return 0, 0, 40, 95 end
function GetInventoryItemDurability(slot) if slot == 1 then return 30, 100 elseif slot == 5 then return 50, 100 end return nil end
-- runs a frame's script as the game would
function __script(f, name, ...) local fn = f.__scripts[name]; if fn then return fn(f, ...) end end

-- C_Timer.After: callbacks run from __tick once __mock.t reaches them (in scheduling order)
C_Timer = {
    After = function(sec, fn) __mock.timers[#__mock.timers + 1] = { at = __mock.t + (sec or 0), fn = fn } end,
}

function __tick(dt)
    __mock.t = __mock.t + dt
    for _, f in ipairs(__mock.frames) do
        local fn = f.__scripts.OnUpdate
        if fn then fn(f, dt) end
    end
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
