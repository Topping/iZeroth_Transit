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
-- a plain finite number, or nil when absent, secret, not a number, NaN or +-infinity
local huge = math.huge
function WS.Num(v)
    if WS.IsSecret(v) or type(v) ~= "number" or v ~= v or v == huge or v == -huge then return nil end
    return v
end
local num = WS.Num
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

-- "Name-Realm" -> "Name" ("" for anything that is not a plain string)
function WS.ShortName(name)
    if type(name) ~= "string" or WS.IsSecret(name) then return "" end
    return string.match(name, "^([^%-]+)") or name
end
-- the player's own name without the realm, or "" while unknown
function WS.PlayerShortName()
    local ok, n = WS.Quiet("UnitName", UnitName, "player")
    if not ok or type(n) ~= "string" or WS.IsSecret(n) then return "" end
    return WS.ShortName(n)
end
-- true when an addon message's sender is this player (realm suffix and case ignored)
function WS.IsSelfSender(sender)
    local me = WS.PlayerShortName()
    if me == "" or type(sender) ~= "string" or WS.IsSecret(sender) or sender == "" then return false end
    return string.lower(WS.ShortName(sender)) == string.lower(me)
end

-------------------------------------------------------------------------------
--  WS.Every(interval, label, fn): one shared OnUpdate frame drives every ticker;
--  fn() runs under pcall (the first failure per label lands in WS.failures),
--  after S.TickClock (so S.Now is current whatever the frame order).
--  -> handle with :Sleep() / :Wake() / :Stop(); the frame hides while every
--  ticker sleeps.
-------------------------------------------------------------------------------
local tickers, tickFrame = {}, nil
local function syncTickFrame()
    if not tickFrame then return end
    for i = 1, #tickers do
        if not tickers[i].asleep then tickFrame:Show(); return end
    end
    tickFrame:Hide()
end
local Ticker = {}
Ticker.__index = Ticker
function Ticker:Sleep() if not self.asleep then self.asleep = true; self.acc = 0; syncTickFrame() end end
function Ticker:Wake() if self.asleep and not self.stopped then self.asleep = false; syncTickFrame() end end
function Ticker:Stop()
    self.stopped, self.asleep = true, true
    for i = #tickers, 1, -1 do if tickers[i] == self then table.remove(tickers, i) end end
    syncTickFrame()
end
local function runTickers(_, dt)
    dt = type(dt) == "number" and dt or 0
    S.TickClock()                  -- tickers read S.Now(): same time base as Main's frame
    for i = 1, #tickers do
        local t = tickers[i]
        if t and not t.asleep then
            t.acc = t.acc + dt
            if t.acc >= t.interval then
                t.acc = 0
                local ok, err = pcall(t.fn)
                if not ok and not failed[t.label] then failed[t.label] = tostring(err) end
            end
        end
    end
end
function WS.Every(interval, label, fn)
    if type(fn) ~= "function" then return nil end
    local t = setmetatable({ interval = num(interval) or 0, label = tostring(label or "ticker"), fn = fn, acc = 0 }, Ticker)
    tickers[#tickers + 1] = t
    if not tickFrame and type(CreateFrame) == "function" then
        tickFrame = CreateFrame("Frame")
        tickFrame:SetScript("OnUpdate", runTickers)
    end
    syncTickFrame()
    return t
end

-------------------------------------------------------------------------------
--  WS.Comm.Listen(prefix, fn): one CHAT_MSG_ADDON / BN_CHAT_MSG_ADDON dispatcher.
--  Registers the prefix once; fn(msg, channel, sender, event) runs under pcall
--  for every message on it (self-sent ones included: see WS.IsSelfSender).
-------------------------------------------------------------------------------
local Comm = {}
WS.Comm = Comm
local commHandlers, commFrame = {}, nil
local function onAddonMessage(_, event, prefix, msg, channel, sender)
    local list = type(prefix) == "string" and commHandlers[prefix]
    if not list then return end
    for i = 1, #list do
        local ok, err = pcall(list[i], msg, channel, sender, event)
        if not ok then local k = "Comm." .. prefix; if not failed[k] then failed[k] = tostring(err) end end
    end
end
function Comm.Listen(prefix, fn)
    if type(prefix) ~= "string" or prefix == "" or type(fn) ~= "function" then return false end
    local list = commHandlers[prefix]
    if not list then
        list = {}
        commHandlers[prefix] = list
        if C_ChatInfo then WS.Quiet("RegisterAddonMessagePrefix", C_ChatInfo.RegisterAddonMessagePrefix, prefix) end
    end
    for i = 1, #list do if list[i] == fn then return true end end
    list[#list + 1] = fn
    if not commFrame and type(CreateFrame) == "function" then
        commFrame = CreateFrame("Frame")
        pcall(commFrame.RegisterEvent, commFrame, "CHAT_MSG_ADDON")
        pcall(commFrame.RegisterEvent, commFrame, "BN_CHAT_MSG_ADDON")
        commFrame:SetScript("OnEvent", onAddonMessage)
    end
    return true
end
function Comm.Listening(prefix) return commHandlers[prefix] ~= nil end

-------------------------------------------------------------------------------
--  SavedVariables: TransitDB (account), TransitDB.chars["Name-Realm"] (character),
--  TransitDB.ui (settings). S.Migrate upgrades an older save once (TransitDB.schema).
-------------------------------------------------------------------------------
local DB_SCHEMA = 2
local TAXI_VERSION = 3
local LEGACY_KEYS = { "spiritFacingSign", "spiritDisplay", "lookahead" }

-- a character key from before the "?" guard: a name or realm that was not known yet
local function pollutedCharKey(k)
    return type(k) ~= "string" or k == "" or string.find(k, "?", 1, true) ~= nil
        or string.sub(k, 1, 1) == "-" or string.sub(k, -1) == "-"
end

function S.Migrate(db)
    db = db or TransitDB
    if type(db) ~= "table" then return end
    local v = tonumber(db.schema) or 1
    if v >= DB_SCHEMA then return end
    for _, k in ipairs(LEGACY_KEYS) do db[k] = nil end
    if db.ui ~= nil and type(db.ui) ~= "table" then db.ui = nil end
    if type(db.chars) == "table" then
        for k, c in pairs(db.chars) do
            if pollutedCharKey(k) or type(c) ~= "table" then db.chars[k] = nil end
        end
    elseif db.chars ~= nil then
        db.chars = nil
    end
    db.schema = DB_SCHEMA
end

function S.DB()
    if type(TransitDB) ~= "table" then TransitDB = {} end
    if TransitDB.schema ~= DB_SCHEMA then S.Migrate(TransitDB) end
    return TransitDB
end

-- the settings table TransitDB.ui (created when missing)
function S.UI()
    local db = S.DB()
    if type(db.ui) ~= "table" then db.ui = {} end
    return db.ui
end

local function initChar(c)
    if type(c.speeds) ~= "table" then c.speeds = {} end
    if type(c.speeds.run) ~= "table" then c.speeds.run = {} end
    if type(c.speeds.mounted) ~= "table" then c.speeds.mounted = {} end
    if type(c.speeds.ghost) ~= "table" then c.speeds.ghost = {} end
    if type(c.speeds.form) ~= "table" then c.speeds.form = {} end
    if c.taxiVersion ~= TAXI_VERSION then
        c.taxi = {}
        c.taxiConts = {}
        c.taxiFromMapApi = nil
        c.taxiFromFlightMaster = nil
        c.taxiVersion = TAXI_VERSION
    end
    if type(c.taxi) ~= "table" then c.taxi = {} end
    if type(c.taxiConts) ~= "table" then c.taxiConts = {} end
    if next(c.taxi) == nil then
        c.taxiFromMapApi = nil
        c.taxiFromFlightMaster = nil
        if next(c.taxiConts) ~= nil then c.taxiConts = {} end
    end
    return c
end

-- name / realm as a key part, or nil while unknown (secret, empty, "?", "Unknown")
local function keyPart(ok, s)
    if not ok or type(s) ~= "string" or WS.IsSecret(s) or s == "" or s == "?" or s == "Unknown" or s == UNKNOWNOBJECT then return nil end
    return s
end
local transientChar   -- name or realm not known yet (early login): kept off TransitDB.chars
local cachedName, cachedRealm, cachedCharKey

function S.CharDB()
    local db = S.DB()
    if type(db.chars) ~= "table" then db.chars = {} end
    local name = keyPart(WS.Quiet("UnitName", UnitName, "player"))
    local realm = keyPart(WS.Quiet("GetRealmName", GetRealmName))
    if not (name and realm) then
        cachedName, cachedRealm, cachedCharKey = nil, nil, nil
        transientChar = initChar(transientChar or {})
        return transientChar, nil
    end
    local key = cachedCharKey
    if not key or name ~= cachedName or realm ~= cachedRealm then
        key = name .. "-" .. realm
        cachedName, cachedRealm, cachedCharKey = name, realm, key
    end
    local c = db.chars[key]
    if type(c) ~= "table" then c = {}; db.chars[key] = c end
    return initChar(c), key
end

-- true while the player is a ghost (released spirit)
function S.IsGhost()
    local ok, v = WS.Quiet("UnitIsGhost", UnitIsGhost, "player")
    return ok and not WS.IsSecret(v) and v and true or false
end

-------------------------------------------------------------------------------
--  Time: server seconds with GetTime's smoothness (so transport epochs
--  and our `now` share one time base)
-------------------------------------------------------------------------------
local clockOff, lastServer, lastTickTime
function S.TickClock()
    if not GetServerTime or not GetTime then return end
    local t = num(GetTime())
    if not t or t == lastTickTime then return end
    lastTickTime = t
    local s = num(GetServerTime())
    if not s then return end
    if lastServer and s ~= lastServer then clockOff = s - t end
    lastServer = s
end
function S.Now()
    local t = (GetTime and num(GetTime())) or 0
    if not clockOff then
        local s = (GetServerTime and num(GetServerTime())) or 0
        clockOff = s - t + 0.5
    end
    return t + clockOff
end

-------------------------------------------------------------------------------
--  Position: UnitPosition a = north (planner x), b = west (planner y); nil in instances
-------------------------------------------------------------------------------
function S.PlayerPos()
    if not UnitPosition then return nil end
    local ok, a, b, _, inst = WS.Quiet("UnitPosition", UnitPosition, "player")
    if not ok then return nil end
    a, b, inst = num(a), num(b), num(inst)
    if not (a and b and inst) then return nil end
    return inst, a, b
end

-------------------------------------------------------------------------------
--  Speeds: a sample a second while moving outdoors; median of the last 15.
--  speeds.run / mounted / ghost are lists; speeds.form[formIndex] is one list
--  per shapeshift form (Travel Form and Cat Form do not share a pace).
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

-- GetUnitSpeed("player") -> current, run, flight, swim (yd/s; each nil when absent, secret or
-- not a number: older clients and mocks return fewer values). run / swim are the paces the
-- player would move at right now (mount, form, ghost and buffs included), even standing still.
-- loud = WS.Try (failure printed once) for the sampler, else WS.Quiet.
local function unitSpeeds(loud)
    local ok, cur, run, flight, swim = (loud and WS.Try or WS.Quiet)("GetUnitSpeed", GetUnitSpeed, "player")
    if not ok then return nil end
    return num(cur), num(run), num(flight), num(swim)
end
S.UnitSpeeds = unitSpeeds

-- speeds.form as { [formIndex] = samples }. Saves from before per-form buckets hold one flat
-- list of numbers pooled over every form; those samples cannot be told apart, so they are
-- dropped in place (a form relearns its pace within seconds of moving).
local function formBuckets(c)
    local f = c.speeds.form
    if type(f) ~= "table" then f = {}; c.speeds.form = f end
    for k, v in pairs(f) do
        if type(v) ~= "table" or type(k) ~= "number" then f[k] = nil end
    end
    return f
end
S.FormBuckets = formBuckets

function S.SampleSpeed()
    if not S.PlayerPos() then return end
    local cur = unitSpeeds(true)
    if not cur or cur < 3 then return end             -- standing, or the walk toggle
    if flag("UnitOnTaxi", UnitOnTaxi, "player") then return end
    if flag("IsSwimming", IsSwimming) or flag("IsFlying", IsFlying) then return end
    if IsOutdoors and flag("IsOutdoors", IsOutdoors) == false then return end
    local c = S.CharDB()
    if S.IsGhost() then                                         -- a ghost runs faster: kept apart
        c.speeds.ghost = c.speeds.ghost or {}
        push(c.speeds.ghost, cur)
        return
    end
    if flag("IsMounted", IsMounted) then
        c.seenMounted = true
        push(c.speeds.mounted, cur)
    else
        local form = flag("GetShapeshiftForm", GetShapeshiftForm)
        if type(form) == "number" and form > 0 then
            local buckets = formBuckets(c)
            local list = buckets[form]
            if not list then list = {}; buckets[form] = list end
            push(list, cur)
        else
            push(c.speeds.run, cur)
        end
    end
end

function S.Speeds()
    local c = S.CharDB()
    local run = median(c.speeds.run) or 7.0
    if S.IsGhost() then
        return { run = (c.speeds.ghost and median(c.speeds.ghost)) or run * 1.25 }
    end
    local out = { run = run }
    local mountedNow = flag("IsMounted", IsMounted) and not flag("UnitOnTaxi", UnitOnTaxi, "player")
        and not flag("IsSwimming", IsSwimming) and not flag("IsFlying", IsFlying)
    local liveMount
    if mountedNow then
        local cur, liveRun = unitSpeeds()
        liveMount = (liveRun and (not cur or liveRun > cur)) and liveRun or cur
        if not c.seenMounted and liveMount and liveMount > run + 0.5 then
            c.seenMounted = true
            push(c.speeds.mounted, liveMount)
        end
    end
    if c.seenMounted then
        local m = median(c.speeds.mounted)
        if liveMount and (not m or liveMount > m) then m = liveMount end
        if m and m > run + 0.5 then out.mounted = m end
    end
    local form = flag("GetShapeshiftForm", GetShapeshiftForm)
    if type(form) == "number" and form > 0 then
        local f = median(formBuckets(c)[form])
        if f and f > 0 then out.form = f end
    end
    return out
end

-------------------------------------------------------------------------------
--  Flight masters
-------------------------------------------------------------------------------
local CONT_TO_UIMAP = { [0] = 1415, [1] = 1414, [2991] = 2521 }
local UIMAP_TO_CONT = { [1415] = 0, [1414] = 1, [2521] = 2991 }

local nodeContMap, nodeContSrc
local function continentOfTaxiNode(nodeID)
    local hubs = TransitGraph and TransitGraph.hubs
    if type(hubs) ~= "table" then return nil end
    if nodeContSrc ~= hubs then
        nodeContMap, nodeContSrc = {}, hubs
        for _, h in ipairs(hubs) do
            if h.kind == "fp" and h.taxiNode and h.map ~= nil then
                nodeContMap[h.taxiNode] = h.map
            end
        end
    end
    return nodeContMap[nodeID]
end

-- Intentional no-op: Classic/Forever reports isUndiscovered == false for every flight
-- master, so C_TaxiMap.GetTaxiNodesForMap cannot tell us what is discovered. Only
-- S.CaptureTaxiMap (TAXIMAP_OPENED) and S.OnNewTaxiPath are authoritative.
function S.RefreshTaxi()
    return 0
end

-- Monotonic node probe: Classic/Forever TaxiNodeGetType returns "NONE" both for
-- undiscovered FPs and for already-discovered FPs lacking a connected hop chain
-- from the currently open flight master, so "NONE" must never wipe known nodes.
local function taxiNodeKnown(node)
    if not WS.IsSecret(node.isUndiscovered) and node.isUndiscovered == true then return false end
    local fpState = Enum and Enum.FlightPathState
    local st = num(node.state)
    if st ~= nil and fpState then
        local undisc = num(fpState.Undiscovered)
        if undisc ~= nil and st == undisc then return false end
    end
    local slot = num(node.slotIndex)
    if slot and type(TaxiNodeGetType) == "function" then
        local okT, typ = WS.Quiet("TaxiNodeGetType", TaxiNodeGetType, slot)
        if okT and type(typ) == "string" and not WS.IsSecret(typ) then
            if typ == "CURRENT" or typ == "REACHABLE" or typ == "DISTANT" then return true end
            if typ == "NONE" then return nil end
        end
    end
    if st ~= nil then
        local cur = (fpState and num(fpState.Current)) or 0
        local reach = (fpState and num(fpState.Reachable)) or 1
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

-- TAXIMAP_OPENED: monotonically record flight masters this character has on the open continent
function S.CaptureTaxiMap()
    local c, n = S.CharDB(), 0
    local gotAny = false
    if C_TaxiMap and C_TaxiMap.GetAllTaxiNodes then
        local taxiMap
        if GetTaxiMapID then
            local ok, id = WS.Quiet("GetTaxiMapID", GetTaxiMapID)
            if ok and num(id) then taxiMap = id end
        end
        local playerMap = S.PlayerPos()
        if not taxiMap then
            taxiMap = playerMap and CONT_TO_UIMAP[playerMap] or nil
        end
        if taxiMap then
            local ok, nodes = WS.Try("C_TaxiMap.GetAllTaxiNodes", C_TaxiMap.GetAllTaxiNodes, taxiMap)
            if ok and type(nodes) == "table" and #nodes > 0 then
                gotAny = true
                local cont = UIMAP_TO_CONT[taxiMap]
                for _, node in ipairs(nodes) do
                    local id = num(node.nodeID)
                    if id then
                        if cont == nil then cont = continentOfTaxiNode(id) end
                        if taxiNodeKnown(node) == true then
                            if not c.taxi[id] then n = n + 1 end
                            c.taxi[id] = true
                            c.taxiFromFlightMaster = true
                        end
                    end
                end
                if cont == nil then cont = playerMap end
                if cont ~= nil then c.taxiConts[cont] = true end
            end
        end
    end
    -- Fallback for clients where C_TaxiMap.GetAllTaxiNodes is unavailable or empty
    if not gotAny and type(NumTaxiNodes) == "function" and type(TaxiNodeGetType) == "function" and type(TaxiNodeName) == "function" then
        local okN, total = WS.Quiet("NumTaxiNodes", NumTaxiNodes)
        total = okN and num(total) or 0
        if total > 0 then
            local map = S.PlayerPos()
            local side = WS.Router and WS.Router.SideOf and WS.Router.SideOf(S.Faction()) or nil
            local cls = S.Class()
            local matchedAny = false
            for i = 1, total do
                local okT, typ = WS.Quiet("TaxiNodeGetType", TaxiNodeGetType, i)
                local okNm, nm = WS.Quiet("TaxiNodeName", TaxiNodeName, i)
                if okT and okNm and type(typ) == "string" and type(nm) == "string" and not WS.IsSecret(typ) and not WS.IsSecret(nm) then
                    local h = matchHubByTaxiName(nm, map, side, cls)
                    if h then
                        matchedAny = true
                        if typ == "CURRENT" or typ == "REACHABLE" or typ == "DISTANT" then
                            if not c.taxi[h.taxiNode] then n = n + 1 end
                            c.taxi[h.taxiNode] = true
                            c.taxiFromFlightMaster = true
                        end
                    end
                end
            end
            if matchedAny and map ~= nil then c.taxiConts[map] = true end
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
-- When includeUnvisited is truthy (planner ctx), continents not yet captured in c.taxiConts
-- (while not c.taxiFromMapApi and at least one continent was captured) are optimistically included
-- so cross-continent journeys route via flights on unvisited continents until opened there.
function S.KnownTaxi(includeUnvisited)
    local c = S.CharDB()
    local n = 0
    for _ in pairs(c.taxi) do n = n + 1 end
    if n == 0 then return c.taxi, 0, "none recorded yet (open a flight master map to record yours)" end
    local src = {}
    if c.taxiFromMapApi then src[#src + 1] = "map API" end
    if c.taxiFromFlightMaster then src[#src + 1] = "flight master map" end
    local out = c.taxi
    if includeUnvisited and not c.taxiFromMapApi and type(c.taxiConts) == "table"
        and TransitGraph and type(TransitGraph.hubs) == "table" then
        local hasContScans = next(c.taxiConts) ~= nil
        local hasRecordedOnCont = {}
        if not hasContScans then
            for id in pairs(c.taxi) do
                local m = continentOfTaxiNode(id)
                if m ~= nil then hasRecordedOnCont[m] = true end
            end
        end
        if hasContScans or next(hasRecordedOnCont) ~= nil then
            local merged, addedOther = nil, false
            for _, h in ipairs(TransitGraph.hubs) do
                local scanned = hasContScans and c.taxiConts[h.map] or hasRecordedOnCont[h.map]
                if h.kind == "fp" and h.taxiNode and h.map ~= nil and not scanned and not c.taxi[h.taxiNode] then
                    if not merged then
                        merged = {}
                        for k, v in pairs(c.taxi) do merged[k] = v end
                    end
                    merged[h.taxiNode] = true
                    addedOther = true
                end
            end
            if merged then
                out = merged
                if addedOther then src[#src + 1] = "unvisited continents assumed" end
            end
        end
    end
    return out, n, n .. " known (" .. table.concat(src, ", ") .. ")"
end

-------------------------------------------------------------------------------
--  Hearthstone & Class teleports: HEARTHSTONE_BOUND records where the player
--  stands; otherwise GetBindLocation() is matched against TransitGraph.inns
--  and faction-appropriate town hubs in TransitGraph.hubs.
-------------------------------------------------------------------------------
local HEARTHSTONE = 6948
local ALT_HEARTHSTONES = { 278162, 282006 }
local ASTRAL_RECALL = 556
local RUNE_OF_TELEPORTATION = 17031   -- mage reagent (Classic item id, unverified on this client)

local BIND_ALIASES = {
    ["stormwind city"] = "stormwind",
    ["trade district"] = "stormwind",
    ["dwarven district"] = "stormwind",
    ["the canals"] = "stormwind",
    ["mage quarter"] = "stormwind",
    ["old town"] = "stormwind",
    ["cathedral square"] = "stormwind",
    ["the park"] = "stormwind",
    ["the commons"] = "ironforge",
    ["tinker town"] = "ironforge",
    ["the mystic ward"] = "ironforge",
    ["hall of explorers"] = "ironforge",
    ["the military ward"] = "ironforge",
    ["the great forge"] = "ironforge",
    ["craftsmen's terrace"] = "darnassus",
    ["tradesmen's terrace"] = "darnassus",
    ["warrior's terrace"] = "darnassus",
    ["cenarion enclave"] = "darnassus",
    ["temple gardens"] = "darnassus",
    ["valley of strength"] = "orgrimmar",
    ["valley of honor"] = "orgrimmar",
    ["valley of wisdom"] = "orgrimmar",
    ["valley of spirits"] = "orgrimmar",
    ["the drag"] = "orgrimmar",
    ["cleft of shadow"] = "orgrimmar",
    ["trade quarter"] = "undercity",
    ["magic quarter"] = "undercity",
    ["rogues' quarter"] = "undercity",
    ["war quarter"] = "undercity",
    ["the apothecarium"] = "undercity",
    ["lion's pride inn"] = "goldshire",
    ["lion's pride"] = "goldshire",
    ["thunderbrew distillery"] = "kharanos",
    ["gallows' end tavern"] = "brill",
    ["scarlet raven tavern"] = "darkshire",
    ["stoutlager inn"] = "thelsamar",
    ["deepwater tavern"] = "menethil harbor",
    ["salty sailor tavern"] = "booty bay",
    ["zephras isle"] = "zephyr",
    ["zephyr isle"] = "zephyr",
    ["valanaar"] = "zephyr",
}

local function trimLower(s)
    s = string.lower(tostring(s or ""))
    return (string.gsub(s, "^%s*(.-)%s*$", "%1"))
end

local function placeHead(s)
    local h = string.match(tostring(s or ""), "^([^,(]+)")
    return trimLower(h or s)
end

local function placeParen(s)
    local p = string.match(tostring(s or ""), "%(([^)]+)%)")
    return p and trimLower(p) or nil
end

local function canonTown(s)
    local t = placeHead(s)
    t = string.gsub(t, "^the%s+", "")
    for _, suf in ipairs({ "%s+city$", "%s+isle$", "%s+stronghold$", "%s+base%s+camp$", "%s+inn$", "%s+tavern$" }) do
        local stripped = string.gsub(t, suf, "")
        if stripped ~= "" then t = stripped end
    end
    return t
end

local function matchBindLocation(bind, side, cls)
    if not (bind and TransitGraph) then return nil end
    local q = trimLower(bind)
    if q == "" then return nil end
    local qHead = placeHead(bind)
    local qCanon = canonTown(bind)
    local qAlias = BIND_ALIASES[q] or BIND_ALIASES[qHead] or BIND_ALIASES[qCanon]

    local inns = TransitGraph.inns
    if type(inns) == "table" then
        local aliasHit, subHit
        for _, inn in ipairs(inns) do
            if type(inn) == "table" and type(inn.name) == "string"
                and num(inn.map) and num(inn.x) and num(inn.y)
                and (not side or not inn.faction or inn.faction == 3 or inn.faction == side) then
                local iFull = trimLower(inn.name)
                local iHead = placeHead(inn.name)
                local iCanon = canonTown(inn.name)
                local iParen = placeParen(inn.name)
                if iFull == q or iHead == q or iHead == qHead or iCanon == qCanon
                    or (iParen and (iParen == q or canonTown(iParen) == qCanon)) then
                    return { map = inn.map, x = inn.x, y = inn.y, name = inn.name }
                end
                if not aliasHit and qAlias and (iHead == qAlias or iCanon == qAlias) then
                    aliasHit = { map = inn.map, x = inn.x, y = inn.y, name = inn.name }
                end
                if not subHit and ((#q >= 3 and string.find(iFull, q, 1, true))
                    or (#qCanon >= 4 and string.find(iCanon, qCanon, 1, true))
                    or (#iCanon >= 4 and string.find(qCanon, iCanon, 1, true))) then
                    subHit = { map = inn.map, x = inn.x, y = inn.y, name = inn.name }
                end
            end
        end
        if aliasHit then return aliasHit end
        if subHit then return subHit end
    end

    local hubs = TransitGraph.hubs
    if type(hubs) == "table" then
        local bestHub, bestScore = nil, 0
        for _, h in ipairs(hubs) do
            if type(h) == "table" and type(h.name) == "string"
                and num(h.map) and num(h.x) and num(h.y)
                and (not side or not h.faction or h.faction == 3 or h.faction == side)
                and (not h.class or h.class == cls) then
                local hHead = placeHead(h.name)
                local hCanon = canonTown(h.name)
                local isFp = (h.kind == "fp")
                local score = 0
                if hHead == q or hHead == qHead or hCanon == qCanon then
                    score = isFp and 6 or 3
                elseif qAlias and (hHead == qAlias or hCanon == qAlias) then
                    score = isFp and 5 or 2
                elseif #qCanon >= 4 and (string.sub(hCanon, 1, #qCanon) == qCanon
                    or (#hCanon >= 4 and string.sub(qCanon, 1, #hCanon) == hCanon)) then
                    score = isFp and 4 or 1
                end
                if score > bestScore then
                    bestHub, bestScore = h, score
                    if bestScore == 6 then break end
                end
            end
        end
        if bestHub then
            return { map = bestHub.map, x = bestHub.x, y = bestHub.y, name = bestHub.name }
        end
    end
    return nil
end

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
    if type(a) == "table" then start, dur = num(a.startTime), num(a.duration) else start, dur = num(a), num(b) end
    if not start or not dur or start <= 0 or dur <= 0 then return 0 end
    local nowT = (GetTime and num(GetTime())) or 0
    local left = start + dur - nowT
    return left > 0 and left or 0
end

local function itemCount(itemID)
    local fn = (C_Item and C_Item.GetItemCount) or GetItemCount
    local ok, n = WS.Quiet("GetItemCount", fn, itemID)
    if ok and num(n) then return n end
    return nil  -- unknown
end

local function spellKnown(id)
    local fns = { IsPlayerSpell, IsSpellKnown, C_SpellBook and C_SpellBook.IsSpellKnown }
    for i = 1, 3 do
        if type(fns[i]) == "function" then
            local ok, v = WS.Quiet("IsSpellKnown#" .. i, fns[i], id)
            if ok and not WS.IsSecret(v) and v == true then return true end
        end
    end
    return false
end

local function spellCooldownLeft(id)
    local fn = (C_Spell and C_Spell.GetSpellCooldown) or GetSpellCooldown
    local ok, a, b = WS.Try("GetSpellCooldown", fn, id)
    if not ok then return 0 end
    local start, dur
    if type(a) == "table" then start, dur = num(a.startTime), num(a.duration) else start, dur = num(a), num(b) end
    if not start or not dur or start <= 0 or dur <= 2 then return 0 end   -- secret, none, or the global cooldown
    local nowT = (GetTime and num(GetTime())) or 0
    local left = start + dur - nowT
    return left > 0 and left or 0
end

-- -> hearth {map,x,y,readyAt,name} or nil, note
function S.Hearth(now)
    now = num(now) or S.Now()
    local c = S.CharDB()
    local bind = bindLocation()
    local h
    if type(c.hearth) == "table" and num(c.hearth.map) and num(c.hearth.x) and num(c.hearth.y) then
        local savedName = (type(c.hearth.name) == "string" and not WS.IsSecret(c.hearth.name)) and c.hearth.name or nil
        if not bind or savedName == bind then
            h = { map = c.hearth.map, x = c.hearth.x, y = c.hearth.y, name = savedName or bind or "bind point" }
        end
    end
    if not h and bind then
        local side = WS.Router and WS.Router.SideOf and WS.Router.SideOf(S.Faction()) or nil
        h = matchBindLocation(bind, side, S.Class())
    end
    if not h then return nil, "bind point " .. (bind or "?") .. " not known (bind again at an innkeeper to record it)" end

    local activeItem
    local count = itemCount(HEARTHSTONE)
    if count == nil or count > 0 then
        activeItem = HEARTHSTONE
    else
        for i = 1, #ALT_HEARTHSTONES do
            local altId = ALT_HEARTHSTONES[i]
            local altCount = itemCount(altId)
            if altCount and altCount > 0 then
                activeItem = altId
                break
            end
        end
    end
    if activeItem then
        local left = itemCooldownLeft(activeItem)
        h.readyAt = now + left
        return h, h.name .. (left > 0 and string.format(" (ready in %d s)", floor(left + 0.5)) or " (ready)")
    end
    if spellKnown(ASTRAL_RECALL) then
        local left = spellCooldownLeft(ASTRAL_RECALL)
        h.readyAt = now + left
        h.astralOnly = true
        return h, h.name .. " via Astral Recall" .. (left > 0 and string.format(" (ready in %d s)", floor(left + 0.5)) or " (ready)")
    end
    return nil, "no hearthstone in the bags"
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
    if ok and type(f) == "string" and not WS.IsSecret(f) and (f == "Alliance" or f == "Horde") then return f end
    return nil
end
function S.Class()
    local ok, _, cls = WS.Quiet("UnitClass", UnitClass, "player")
    if ok and type(cls) == "string" and not WS.IsSecret(cls) and cls ~= "" then return cls end
    return nil
end

-------------------------------------------------------------------------------
--  Water Walking: a helpful aura that lets the player walk on water (Water Walking,
--  its elixir, Levitate, Path of Frost). Spell ids first, English names as a
--  fallback; C_UnitAuras where present, else UnitBuff. The whole probe runs under
--  WS.Quiet: any API surprise reads as "no".
-------------------------------------------------------------------------------
local WATER_WALK_SPELLS = { [546] = true, [11319] = true, [1706] = true, [3714] = true }
local WATER_WALK_NAMES = { ["Water Walking"] = true, ["Levitate"] = true, ["Path of Frost"] = true }

local function walksOnWater(name, spellId)
    spellId = num(spellId)
    if spellId and WATER_WALK_SPELLS[spellId] then return true end
    return type(name) == "string" and not WS.IsSecret(name) and WATER_WALK_NAMES[name] == true
end

local function probeWaterWalking()
    local CA = C_UnitAuras
    if type(CA) == "table" and type(CA.GetPlayerAuraBySpellID) == "function" then
        for id in pairs(WATER_WALK_SPELLS) do
            local a = CA.GetPlayerAuraBySpellID(id)
            if type(a) == "table" and not WS.IsSecret(a) then return true end
        end
    end
    if type(CA) == "table" and type(CA.GetAuraDataByIndex) == "function" then
        for i = 1, 40 do
            local a = CA.GetAuraDataByIndex("player", i, "HELPFUL")
            if type(a) ~= "table" or WS.IsSecret(a) then return false end
            if walksOnWater(a.name, a.spellId) then return true end
        end
        return false
    end
    if type(UnitBuff) == "function" then
        for i = 1, 40 do
            local name, _, _, _, _, _, _, _, _, spellId = UnitBuff("player", i)
            if WS.IsSecret(name) then
                if walksOnWater(nil, spellId) then return true end
            else
                if name == nil then return false end
                if walksOnWater(name, spellId) then return true end
            end
        end
    end
    return false
end

function S.WaterWalking()
    local ok, v = WS.Quiet("WaterWalkingAura", probeWaterWalking)
    return ok and v == true
end

-------------------------------------------------------------------------------
--  Live options for WS.NavEngine.Find / FindMany: the player's faction, ghost
--  state, paces (x the 7 yd/s base run), Water Walking and the road / ledge
--  settings. overrides (e.g. { waterWalking = true } or { ghost = true }) win
--  over the live values.
--  mountSpeed is the outdoor pace; footSpeed the pace indoors. They differ only
--  on a mount or an outdoor-only form (Travel Form), where NavEngine charges its
--  dismount penalty on entering a building. A ghost, an indoor-capable form
--  (Ghost Wolf, Cat Form) or a run buff (Sprint, Aspect of the Cheetah, gear)
--  keeps its pace indoors: footSpeed = mountSpeed, no penalty.
-------------------------------------------------------------------------------
local BASE_RUN = 7.0
local BASE_SWIM = 0.67                              -- x BASE_RUN: the unbuffed swim pace
local OUTDOOR_FORMS = { [783] = true }              -- Travel Form: cancelled indoors
local SWIM_FORMS = { [1066] = true }                -- Aquatic Form: a swim pace (GetUnitSpeed's swim)

-- spell id of shapeshift form `form` (icon, active, castable, spellID on current clients), or nil
local function formSpell(form)
    local ok, _, _, _, id = WS.Quiet("GetShapeshiftFormInfo", GetShapeshiftFormInfo, form)
    if not ok then return nil end
    return num(id)
end

function S.NavOpts(overrides)
    local ghost = S.IsGhost()
    local cur, run, _, swimNow = unitSpeeds()
    local live = cur                                -- moving: current; standing: the run pace on offer
    if run and (not live or run > live) then live = run end
    local mounted = flag("IsMounted", IsMounted) and true or false
    local form = flag("GetShapeshiftForm", GetShapeshiftForm)
    local formed = not mounted and not ghost and type(form) == "number" and form > 0
    local spell = formed and formSpell(form) or nil
    if spell and SWIM_FORMS[spell] then formed = false end
    local mount, indoorPace = 1.0, true
    if mounted or formed or ghost then
        local sp = S.Speeds()                       -- a ghost's sp.run is its ghost pace
        local v = (mounted and sp.mounted) or (formed and sp.form) or sp.run
        if live and live > v then v = live end
        mount = v / BASE_RUN
        if mounted or (spell and OUTDOOR_FORMS[spell] and not flag("IsIndoors", IsIndoors)) then indoorPace = false end
    elseif live and live > BASE_RUN + 0.5 then
        mount = live / BASE_RUN
    end
    if mount < 1.0 then mount = 1.0 end
    local swim = BASE_SWIM
    local function raiseSwim(v)
        if v and v > BASE_SWIM * BASE_RUN * 1.05 and v / BASE_RUN > swim then swim = v / BASE_RUN end
    end
    raiseSwim(swimNow)                              -- Aquatic Form, swim-speed buffs
    if flag("IsSwimming", IsSwimming) then raiseSwim(cur) end
    local ui = S.UI()
    local o = {
        profile = S.Faction(), ghost = ghost,
        mountSpeed = mount, footSpeed = indoorPace and mount or 1.0, swimSpeed = swim,
        waterWalking = S.WaterWalking(),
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
    ctx.knownTaxi, info.taxiCount, info.taxi = S.KnownTaxi(true)
    ctx.hearth, info.hearth = S.Hearth(now)
    ctx.teleports, info.teleports = S.Teleports(now, cls)
    ctx.epochs, info.epochCount, info.epochs = S.Epochs(now)
    ctx.flightTimes = WS.Flight and WS.Flight.LearnedTimes() or {}
    ctx.allowSplitFlights = S.UI().allowSplitFlights ~= false
    return ctx, info
end
