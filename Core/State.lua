-------------------------------------------------------------------------------
--  Transit Core/State.lua - shared helpers and the live planner ctx:
--  faction, class, origin, smooth server time, learned speeds, known flight
--  masters, hearthstone, class teleports and transport epochs (Core/Clock.lua).
--  Every game API call that is not proven on this client goes through WS.Try
--  (pcall, failure logged once per label).
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local S = {}
WS.State = S

local floor = math.floor

-------------------------------------------------------------------------------
--  Helpers (used by Spirit.lua and Main.lua too)
-------------------------------------------------------------------------------
function WS.IsSecret(v) return issecretvalue ~= nil and issecretvalue(v) and true or false end
-- a plain number, or nil when absent, secret or not a number
function WS.Num(v)
    if WS.IsSecret(v) or type(v) ~= "number" or v ~= v then return nil end
    return v
end
function WS.Print(msg)
    local cf = DEFAULT_CHAT_FRAME
    local line = "|cff9fe8ffTransit|r " .. tostring(msg)
    if cf and cf.AddMessage then cf:AddMessage(line) elseif print then print(line) end
end
local failed = {}
WS.failures = failed
function WS.Try(label, func, ...)
    if type(func) ~= "function" then
        if not failed[label] then failed[label] = "missing"; WS.Print(label .. ": not available on this client") end
        return false
    end
    local ok, a, b, c, d, e = pcall(func, ...)
    if not ok then
        if not failed[label] then failed[label] = tostring(a); WS.Print(label .. " failed: " .. tostring(a)) end
        return false
    end
    return true, a, b, c, d, e
end
-- the same, silent: for probing optional functions (still logged once to failures)
function WS.Quiet(label, func, ...)
    if type(func) ~= "function" then failed[label] = failed[label] or "missing"; return false end
    local ok, a, b, c, d, e = pcall(func, ...)
    if not ok then failed[label] = failed[label] or tostring(a); return false end
    return true, a, b, c, d, e
end

function S.DB()
    if type(TransitDB) ~= "table" then TransitDB = {} end
    return TransitDB
end
local TAXI_VERSION = 2

function S.CharDB()
    local db = S.DB()
    db.chars = db.chars or {}
    local _, name = WS.Quiet("UnitName", UnitName, "player")
    local _, realm = WS.Quiet("GetRealmName", GetRealmName)
    if WS.IsSecret(name) or type(name) ~= "string" then name = "?" end
    if WS.IsSecret(realm) or type(realm) ~= "string" then realm = "?" end
    local key = name .. "-" .. realm
    local c = db.chars[key]
    if not c then c = {}; db.chars[key] = c end
    c.speeds = c.speeds or { run = {}, mounted = {}, form = {} }
    if c.taxiVersion ~= TAXI_VERSION then
        c.taxi = {}
        c.taxiFromMapApi = nil
        c.taxiFromFlightMaster = nil
        c.taxiVersion = TAXI_VERSION
    end
    c.taxi = c.taxi or {}
    return c, key
end

-------------------------------------------------------------------------------
--  Time: server seconds with GetTime's smoothness (so transport epochs
--  and our `now` share one time base)
-------------------------------------------------------------------------------
local clockOff, lastServer
function S.TickClock()
    if not GetServerTime or not GetTime then return end
    local s = GetServerTime()
    if lastServer and s ~= lastServer then clockOff = s - GetTime() end
    lastServer = s
end
function S.Now()
    local t = GetTime and GetTime() or 0
    if not clockOff then clockOff = (GetServerTime and GetServerTime() or 0) - t + 0.5 end
    return t + clockOff
end

-------------------------------------------------------------------------------
--  Position: UnitPosition a = north (planner x), b = west (planner y); nil in instances
-------------------------------------------------------------------------------
function S.PlayerPos()
    if not UnitPosition then return nil end
    local a, b, _, inst = UnitPosition("player")
    if WS.IsSecret(a) or WS.IsSecret(b) or WS.IsSecret(inst) or a == nil or b == nil then return nil end
    return inst, a, b
end

-------------------------------------------------------------------------------
--  Speeds: a sample a second while moving outdoors; median of the last 15
-------------------------------------------------------------------------------
local KEEP = 15
local function push(list, v)
    list[#list + 1] = floor(v * 100 + 0.5) / 100
    while #list > KEEP do table.remove(list, 1) end
end
local function median(list)
    if type(list) ~= "table" or #list == 0 then return nil end
    local s = {}
    for i = 1, #list do s[i] = list[i] end
    table.sort(s)
    local n = #s
    if n % 2 == 1 then return s[(n + 1) / 2] end
    return (s[n / 2] + s[n / 2 + 1]) / 2
end
S.Median = median

local function flag(label, func, ...)
    local ok, v = WS.Quiet(label, func, ...)
    if not ok or WS.IsSecret(v) then return nil end
    return v
end

function S.SampleSpeed()
    if not S.PlayerPos() then return end
    local ok, cur = WS.Try("GetUnitSpeed", GetUnitSpeed, "player")
    cur = ok and WS.Num(cur) or nil
    if not cur or cur < 3 then return end             -- standing, or the walk toggle
    if flag("UnitOnTaxi", UnitOnTaxi, "player") then return end
    if flag("IsSwimming", IsSwimming) or flag("IsFlying", IsFlying) then return end
    if IsOutdoors and flag("IsOutdoors", IsOutdoors) == false then return end
    local c = S.CharDB()
    if flag("UnitIsGhost", UnitIsGhost, "player") then        -- a ghost runs faster: kept apart
        c.speeds.ghost = c.speeds.ghost or {}
        push(c.speeds.ghost, cur)
        return
    end
    if flag("IsMounted", IsMounted) then
        c.seenMounted = true
        push(c.speeds.mounted, cur)
    else
        local form = flag("GetShapeshiftForm", GetShapeshiftForm)
        if type(form) == "number" and form > 0 then push(c.speeds.form, cur) else push(c.speeds.run, cur) end
    end
end

function S.Speeds()
    local c = S.CharDB()
    local run = median(c.speeds.run) or 7.0
    if flag("UnitIsGhost", UnitIsGhost, "player") then
        return { run = (c.speeds.ghost and median(c.speeds.ghost)) or run * 1.25 }
    end
    local out = { run = run }
    if c.seenMounted then
        local m = median(c.speeds.mounted)
        if m and m > run + 0.5 then out.mounted = m end
    end
    local form = flag("GetShapeshiftForm", GetShapeshiftForm)
    if type(form) == "number" and form > 0 then
        local f = median(c.speeds.form)
        if f and f > 0 then out.form = f end
    end
    return out
end

-------------------------------------------------------------------------------
--  Flight masters
-------------------------------------------------------------------------------
local CONTINENT_UIMAPS = { 1414, 1415 }  -- Kalimdor, Eastern Kingdoms
local CONT_TO_UIMAP = { [0] = 1415, [1] = 1414 }

function S.RefreshTaxi()
    if not C_TaxiMap then return 0 end
    local c, n = S.CharDB(), 0
    for _, m in ipairs(CONTINENT_UIMAPS) do
        local ok, nodes = WS.Try("C_TaxiMap.GetTaxiNodesForMap", C_TaxiMap.GetTaxiNodesForMap, m)
        if ok and type(nodes) == "table" then
            for _, node in ipairs(nodes) do
                local id = WS.Num(node.nodeID)
                -- Only trust explicit isUndiscovered == false (standard MapTaxiNodeInfo omits it
                -- and may list undiscovered flight masters too).
                if id and node.isUndiscovered == false then
                    if not c.taxi[id] then n = n + 1 end
                    c.taxi[id] = true
                    c.taxiFromMapApi = true
                end
            end
        end
    end
    return n
end

local function taxiNodeKnown(node)
    local slot = WS.Num(node.slotIndex)
    if slot and type(TaxiNodeGetType) == "function" then
        local okT, typ = WS.Quiet("TaxiNodeGetType", TaxiNodeGetType, slot)
        if okT and type(typ) == "string" and not WS.IsSecret(typ) then
            if typ == "CURRENT" or typ == "REACHABLE" or typ == "DISTANT" then return true end
            if typ == "NONE" then return false end
        end
    end
    local st = WS.Num(node.state)
    if st ~= nil then
        local fpState = Enum and Enum.FlightPathState
        local cur = (fpState and WS.Num(fpState.Current)) or 0
        local reach = (fpState and WS.Num(fpState.Reachable)) or 1
        if st == cur or st == reach then return true end
    end
    return nil
end

local function normTaxiName(s)
    s = string.lower(tostring(s or ""))
    s = string.gsub(s, "^%s*(.-)%s*$", "%1")
    return s
end

local function matchHubByTaxiName(name, map, side, cls)
    if not (TransitGraph and TransitGraph.hubs and type(name) == "string" and name ~= "") then return nil end
    local q = normTaxiName(name)
    local qTown = normTaxiName(string.match(name, "^[^,]+") or name)
    local fallback
    for _, h in ipairs(TransitGraph.hubs) do
        if h.kind == "fp" and h.taxiNode
            and (not map or h.map == map)
            and (not side or h.faction == 3 or h.faction == side)
            and (not h.class or h.class == cls) then
            local hn = normTaxiName(h.name)
            if hn == q then return h end
            local hTown = normTaxiName(string.match(h.name, "^[^,]+") or h.name)
            if hTown == qTown then fallback = fallback or h end
        end
    end
    return fallback
end

-- TAXIMAP_OPENED: record only flight masters this character actually has
function S.CaptureTaxiMap()
    local c, n = S.CharDB(), 0
    local gotAny = false
    if C_TaxiMap and C_TaxiMap.GetAllTaxiNodes then
        local taxiMap
        if GetTaxiMapID then
            local ok, id = WS.Quiet("GetTaxiMapID", GetTaxiMapID)
            if ok and WS.Num(id) then taxiMap = id end
        end
        if not taxiMap then
            local map = S.PlayerPos()
            taxiMap = map and CONT_TO_UIMAP[map] or nil
        end
        if taxiMap then
            local ok, nodes = WS.Try("C_TaxiMap.GetAllTaxiNodes", C_TaxiMap.GetAllTaxiNodes, taxiMap)
            if ok and type(nodes) == "table" and #nodes > 0 then
                gotAny = true
                for _, node in ipairs(nodes) do
                    local id = WS.Num(node.nodeID)
                    if id then
                        local known = taxiNodeKnown(node)
                        if known == true then
                            if not c.taxi[id] then n = n + 1 end
                            c.taxi[id] = true
                            c.taxiFromFlightMaster = true
                        elseif known == false then
                            c.taxi[id] = nil
                        end
                    end
                end
            end
        end
    end
    -- Fallback for clients where C_TaxiMap.GetAllTaxiNodes is unavailable or empty
    if not gotAny and type(NumTaxiNodes) == "function" and type(TaxiNodeGetType) == "function" and type(TaxiNodeName) == "function" then
        local okN, total = WS.Quiet("NumTaxiNodes", NumTaxiNodes)
        total = okN and WS.Num(total) or 0
        if total > 0 then
            local map = S.PlayerPos()
            local side = WS.Router and WS.Router.SideOf and WS.Router.SideOf(S.Faction()) or nil
            local cls = S.Class()
            for i = 1, total do
                local okT, typ = WS.Quiet("TaxiNodeGetType", TaxiNodeGetType, i)
                local okNm, nm = WS.Quiet("TaxiNodeName", TaxiNodeName, i)
                if okT and okNm and type(typ) == "string" and type(nm) == "string" and not WS.IsSecret(typ) and not WS.IsSecret(nm) then
                    local h = matchHubByTaxiName(nm, map, side, cls)
                    if h then
                        if typ == "CURRENT" or typ == "REACHABLE" or typ == "DISTANT" then
                            if not c.taxi[h.taxiNode] then n = n + 1 end
                            c.taxi[h.taxiNode] = true
                            c.taxiFromFlightMaster = true
                        elseif typ == "NONE" then
                            c.taxi[h.taxiNode] = nil
                        end
                    end
                end
            end
        end
    end
    return n
end

-- UI_INFO_MESSAGE: discovering a new flight path while standing at the flight master
function S.OnNewTaxiPath(msg)
    if type(msg) ~= "string" or WS.IsSecret(msg) then return nil end
    local match = (type(ERR_NEWTAXIPATH) == "string" and msg == ERR_NEWTAXIPATH) or msg == "New flight path discovered!"
    if not match then return nil end
    local map, x, y = S.PlayerPos()
    if not (map and TransitGraph and TransitGraph.hubs) then return nil end
    local side = WS.Router and WS.Router.SideOf and WS.Router.SideOf(S.Faction()) or nil
    local cls = S.Class()
    local best, bestD2 = nil, 40 * 40
    for _, h in ipairs(TransitGraph.hubs) do
        if h.kind == "fp" and h.taxiNode and h.map == map
            and (not side or h.faction == 3 or h.faction == side)
            and (not h.class or h.class == cls) then
            local dx, dy = h.x - x, h.y - y
            local d2 = dx * dx + dy * dy
            if d2 <= bestD2 then best, bestD2 = h, d2 end
        end
    end
    if not best then return nil end
    local c = S.CharDB()
    if c.taxi[best.taxiNode] then return nil end
    c.taxi[best.taxiNode] = true
    c.taxiFromFlightMaster = true
    return best.name
end

-- -> {[id]=true}, count, note
function S.KnownTaxi()
    local c = S.CharDB()
    local n = 0
    for _ in pairs(c.taxi) do n = n + 1 end
    if n == 0 then return c.taxi, 0, "none recorded yet (open a flight master map to record yours)" end
    local src = {}
    if c.taxiFromMapApi then src[#src + 1] = "map API" end
    if c.taxiFromFlightMaster then src[#src + 1] = "flight master map" end
    return c.taxi, n, n .. " known (" .. table.concat(src, ", ") .. ")"
end

-------------------------------------------------------------------------------
--  Hearthstone: HEARTHSTONE_BOUND records where the player stands; otherwise
--  GetBindLocation() is matched against the inns in the graph.
-------------------------------------------------------------------------------
local HEARTHSTONE = 6948

local function bindLocation()
    local ok, b = WS.Try("GetBindLocation", GetBindLocation)
    if ok and type(b) == "string" and not WS.IsSecret(b) and b ~= "" then return b end
    return nil
end

function S.OnHearthBound()
    local map, x, y = S.PlayerPos()
    if not map then return end
    local c = S.CharDB()
    c.hearth = { map = map, x = x, y = y, name = bindLocation() or "bind point", at = S.Now() }
end

local function itemCooldownLeft(itemID)
    local fn = (C_Container and C_Container.GetItemCooldown) or GetItemCooldown
    local ok, a, b = WS.Try("GetItemCooldown", fn, itemID)
    if not ok then return 0 end
    local start, dur
    if type(a) == "table" then start, dur = WS.Num(a.startTime), WS.Num(a.duration) else start, dur = WS.Num(a), WS.Num(b) end
    if not start or not dur or start <= 0 or dur <= 0 then return 0 end
    local left = start + dur - GetTime()
    return left > 0 and left or 0
end

local function itemCount(itemID)
    local fn = (C_Item and C_Item.GetItemCount) or GetItemCount
    local ok, n = WS.Quiet("GetItemCount", fn, itemID)
    if ok and WS.Num(n) then return n end
    return nil  -- unknown
end

-- -> hearth {map,x,y,readyAt,name} or nil, note
function S.Hearth(now)
    local c = S.CharDB()
    local bind = bindLocation()
    local h
    if c.hearth and (not bind or c.hearth.name == bind) then
        h = { map = c.hearth.map, x = c.hearth.x, y = c.hearth.y, name = c.hearth.name }
    elseif bind and TransitGraph and TransitGraph.inns then
        local q = string.lower(bind)
        for _, inn in ipairs(TransitGraph.inns) do
            if string.find(string.lower(inn.name), q, 1, true) then h = { map = inn.map, x = inn.x, y = inn.y, name = inn.name }; break end
        end
    end
    if not h then return nil, "bind point " .. (bind or "?") .. " not known (bind again at an innkeeper to record it)" end
    local count = itemCount(HEARTHSTONE)
    if count == 0 then return nil, "no hearthstone in the bags" end
    local left = itemCooldownLeft(HEARTHSTONE)
    h.readyAt = now + left
    return h, h.name .. (left > 0 and string.format(" (ready in %d s)", floor(left + 0.5)) or " (ready)")
end

-------------------------------------------------------------------------------
--  Class teleports
-------------------------------------------------------------------------------
local RUNE_OF_TELEPORTATION = 17031   -- mage reagent (Classic item id, unverified on this client)

local function spellKnown(id)
    local fns = { IsPlayerSpell, IsSpellKnown, C_SpellBook and C_SpellBook.IsSpellKnown }
    for i = 1, 3 do
        if type(fns[i]) == "function" then
            local ok, v = WS.Quiet("IsSpellKnown#" .. i, fns[i], id)
            if ok and v == true then return true end
        end
    end
    return false
end

local function spellCooldownLeft(id)
    local fn = (C_Spell and C_Spell.GetSpellCooldown) or GetSpellCooldown
    local ok, a, b = WS.Try("GetSpellCooldown", fn, id)
    if not ok then return 0 end
    local start, dur
    if type(a) == "table" then start, dur = WS.Num(a.startTime), WS.Num(a.duration) else start, dur = WS.Num(a), WS.Num(b) end
    if not start or not dur or start <= 0 or dur <= 2 then return 0 end   -- secret, none, or the global cooldown
    local left = start + dur - GetTime()
    return left > 0 and left or 0
end

function S.Teleports(now, cls)
    local out, names = {}, {}
    if not (TransitGraph and TransitGraph.teleports and cls) then return out, "none" end
    for _, tp in ipairs(TransitGraph.teleports) do
        if tp.class == cls and spellKnown(tp.spell) then
            local reagentOk = true
            if cls == "MAGE" and string.find(tp.name, "Teleport", 1, true) then reagentOk = itemCount(RUNE_OF_TELEPORTATION) ~= 0 end
            if reagentOk then
                local left = spellCooldownLeft(tp.spell)
                out[#out + 1] = { spell = tp.spell, readyAt = now + left }
                names[#names + 1] = tp.name .. (left > 0 and string.format(" (%d s)", floor(left + 0.5)) or "")
            end
        end
    end
    return out, #names > 0 and table.concat(names, ", ") or "none"
end

-------------------------------------------------------------------------------
--  Transport epochs: Core/Clock.lua (DB2 trajectory timing model)
--  keeps TransitDB.clock[realm][routeKey] = { e, q, at, src, by, carried? }:
--    e   server time (S.Now's time base) at which the vessel was at the start
--        of its loop; cycle = (now - e) % period
--    q   how sure, in seconds; at = when it was read; src = how:
--        "ride"  fitted from your own ride or a group member's (q 0.3..6 s)
--        "share" from another player over the addon channel (q at least 1 s)
--        "seed"  worked out from the server's millisecond clock (q = the
--                route's clockq, 2 to 25 s), a start many routes agree on
--                (q = 2) or the twin tram (q = max(2, twin's q))
--  acc = q + (now - at) / period * 0.0005 (the loop length may be a hair off).
--  -> { [routeKey] = { e, acc, src } }, count, note
-------------------------------------------------------------------------------
function S.Epochs(now)
    if WS.Clock and WS.Clock.Epochs then return WS.Clock.Epochs(now) end
    return {}, 0, "transport clock not loaded"
end
-------------------------------------------------------------------------------
--  The ctx
-------------------------------------------------------------------------------
function S.Faction()
    local ok, f = WS.Quiet("UnitFactionGroup", UnitFactionGroup, "player")
    if ok and (f == "Alliance" or f == "Horde") then return f end
    return nil
end
function S.Class()
    local ok, _, cls = WS.Quiet("UnitClass", UnitClass, "player")
    if ok and type(cls) == "string" then return cls end
    return nil
end

-- Live options for WS.NavEngine.Find / FindMany (schema 1 and 2 packs): the player's faction, ghost
-- state, outdoor pace (x the 7 yd/s base run), swim pace and the road / ledge settings.
-- overrides (e.g. { waterWalking = true } or { ghost = true }) win over the live values.
local BASE_RUN = 7.0
function S.NavOpts(overrides)
    local ghost = flag("UnitIsGhost", UnitIsGhost, "player") and true or false
    local mount = 1.0
    local cur = WS.Num(flag("GetUnitSpeed", GetUnitSpeed, "player"))
    local mounted = flag("IsMounted", IsMounted) and true or false
    local form = flag("GetShapeshiftForm", GetShapeshiftForm)
    local formed = type(form) == "number" and form > 0
    if mounted or formed or ghost then
        local sp = S.Speeds()
        local v = (mounted and sp.mounted) or (formed and sp.form) or sp.run
        if cur and cur > v then v = cur end
        mount = v / BASE_RUN
    elseif cur and cur > BASE_RUN + 0.5 then
        mount = cur / BASE_RUN
    end
    if mount < 1.0 then mount = 1.0 end
    local swim = 0.67
    if flag("IsSwimming", IsSwimming) and cur and cur > 0 then
        local v = cur / BASE_RUN
        if v > swim then swim = v end
    end
    local ui = S.DB().ui
    if type(ui) ~= "table" then ui = {} end
    local o = {
        profile = S.Faction(), ghost = ghost,
        mountSpeed = mount, footSpeed = 1.0, swimSpeed = swim,
        waterWalking = false,
        preferRoads = ui.preferRoads ~= false,
        allowDrops = ui.allowDropShortcuts ~= false,
    }
    if type(overrides) == "table" then for k, v in pairs(overrides) do o[k] = v end end
    return o
end

-- -> ctx, info  (nil, reason when there is no position)
function S.BuildCtx(dest)
    local map, x, y = S.PlayerPos()
    if not map then return nil, "no position here (inside an instance?)" end
    local faction = S.Faction()
    if not faction then return nil, "faction unknown (neutral?)" end
    local now = S.Now()
    local cls = S.Class()
    local info = {}
    local ctx = { faction = faction, class = cls, now = now, origin = { name = "You", map = map, x = x, y = y }, dest = dest }
    ctx.speeds = S.Speeds()
    ctx.knownTaxi, info.taxiCount, info.taxi = S.KnownTaxi()
    ctx.hearth, info.hearth = S.Hearth(now)
    ctx.teleports, info.teleports = S.Teleports(now, cls)
    ctx.epochs, info.epochCount, info.epochs = S.Epochs(now)
    ctx.flightTimes = WS.Flight and WS.Flight.LearnedTimes() or {}
    local ui = S.DB().ui
    ctx.allowSplitFlights = not (type(ui) == "table" and ui.allowSplitFlights == false)
    return ctx, info
end
