-------------------------------------------------------------------------------
--  Transit Core/ClockSync.lua - Transport Clock Sync Anti-Corruption Layer.
--
--  Decouples Core/Clock.lua from sync channels while enforcing:
--    * Read-only ("ro") adapters NEVER receive Broadcast or Query calls.
--    * Built-in primary "iztransit" adapter on prefix "iZTransit" (mode="rw"):
--        - Reading: T1|<routeKey>|<epoch:.2f>|<acc:.1f>|<at:%d>|<srcChar>
--        - Query:   Q1|<routeKey1>,<routeKey2>,...
--    * Polite WoW etiquette: respects TransitDB.clockShare ~= false, defers
--      outbound sends during InCombatLockdown(), enforces per-route cooldowns
--      (>= 60 s group/guild, >= 300 s dock YELL), and uses randomized 1-5 s
--      reply jitter with duplicate suppression when a peer already replied.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local CS = {}
WS.ClockSync = CS

local State = WS.State
local floor, max, huge = math.floor, math.max, math.huge

-------------------------------------------------------------------------------
--  Constants
-------------------------------------------------------------------------------
local PREFIX = "iZTransit"
local MAX_MSG_LEN = 250
local COOLDOWN_GROUP = 60          -- seconds per route for PARTY/RAID/INSTANCE_CHAT
local COOLDOWN_GUILD = 60          -- seconds per route for GUILD
local COOLDOWN_DOCK = 300          -- seconds per route for dock YELL
local QUERY_COOLDOWN = 60          -- seconds per scope for outbound Q1 queries
local JITTER_MIN = 1.0             -- seconds minimum query reply jitter
local JITTER_MAX = 5.0             -- seconds maximum query reply jitter
local MAX_DEFERRED = 32            -- bounded combat-deferral queue size
local TICK_INTERVAL = 0.25         -- seconds between OnUpdate flushes

local SRC_TO_CHAR = { ride = "R", peer = "P", twin = "T" }
local CHAR_TO_MIN_ACC = { R = 1.0, P = 1.2, T = 1.5 }

-------------------------------------------------------------------------------
--  State
-------------------------------------------------------------------------------
local adapters = {}                -- ordered list of adapters
local adapterById = {}             -- [id] = adapter
local startedIds = {}              -- [id] = true
local lastSent = {}                -- [scope .. ":" .. routeKey] = monoTime
local lastQuery = {}               -- [scope] = monoTime
local pendingReplies = {}          -- [scope .. ":" .. routeKey] = { routeKey, scope, dueAt, reading }
local deferred = {}                -- ordered queue of deferred sends while in combat
local deferredKeys = {}            -- [dedupeKey] = index/entry

-------------------------------------------------------------------------------
--  Helpers
-------------------------------------------------------------------------------
local function num(v)
    if WS.Num then return WS.Num(v) end
    if type(v) ~= "number" or v ~= v or v == huge or v == -huge then return nil end
    return v
end

local function monoNow()
    return GetTime and GetTime() or 0
end

local function serverNow()
    if State and State.Now then return State.Now() end
    return monoNow()
end

local function shortName(name)
    if type(name) ~= "string" then return "" end
    return string.match(name, "^([^%-]+)") or name
end

local function playerShortName()
    if not UnitName then return "" end
    local ok, n
    if WS.Quiet then
        ok, n = WS.Quiet("UnitName", UnitName, "player")
    else
        ok, n = pcall(UnitName, "player")
    end
    if ok and type(n) == "string" and not (WS.IsSecret and WS.IsSecret(n)) then
        return shortName(n)
    end
    return ""
end

local function isSelfSender(sender)
    local me = playerShortName()
    if me == "" or type(sender) ~= "string" or sender == "" then return false end
    return string.lower(shortName(sender)) == string.lower(me)
end

local function shareEnabled()
    local db
    if State and State.DB then
        db = State.DB()
    else
        db = TransitDB
    end
    if type(db) == "table" and db.clockShare == false then return false end
    return true
end

local function inCombat()
    if type(InCombatLockdown) ~= "function" then return false end
    local ok, v = pcall(InCombatLockdown)
    return ok and v and true or false
end

local function normalizeScope(scope)
    if scope == "group" or scope == "PARTY" or scope == "RAID" or scope == "INSTANCE_CHAT" then
        return "group"
    end
    if scope == "guild" or scope == "GUILD" then
        return "guild"
    end
    if scope == "dock" or scope == "YELL" then
        return "dock"
    end
    return nil
end

local function cooldownForScope(scope)
    if scope == "dock" then return COOLDOWN_DOCK end
    if scope == "guild" then return COOLDOWN_GUILD end
    return COOLDOWN_GROUP
end

local function adapterAvailable(a)
    if type(a.IsAvailable) ~= "function" then return true end
    local ok, res = pcall(a.IsAvailable)
    return ok and res and true or false
end

local function resolveChannel(scope)
    if scope == "group" then
        if type(IsInGroup) == "function" then
            local okInst, inInst = false, false
            if LE_PARTY_CATEGORY_INSTANCE ~= nil then
                okInst, inInst = pcall(IsInGroup, LE_PARTY_CATEGORY_INSTANCE)
            end
            if okInst and inInst then return "INSTANCE_CHAT" end
        end
        if type(IsInRaid) == "function" then
            local ok, inRaid = pcall(IsInRaid)
            if ok and inRaid then return "RAID" end
        end
        if type(IsInGroup) == "function" then
            local ok, inGrp = pcall(IsInGroup)
            if ok and inGrp then return "PARTY" end
        end
        return nil
    elseif scope == "guild" then
        if type(IsInGuild) == "function" then
            local ok, inG = pcall(IsInGuild)
            if ok and inG then return "GUILD" end
        end
        return nil
    elseif scope == "dock" then
        return "YELL"
    end
    return nil
end

-------------------------------------------------------------------------------
--  Wire encoding & decoding for built-in "iZTransit" protocol
-------------------------------------------------------------------------------
local function encodeReading(routeKey, reading)
    if type(routeKey) ~= "string" or routeKey == "" or type(reading) ~= "table" then return nil end
    local ep = num(reading.epoch or reading.e)
    local acc = num(reading.acc)
    local at = num(reading.at) or serverNow()
    if not ep or not acc then return nil end
    local srcChar = SRC_TO_CHAR[reading.src] or "P"
    local msg = string.format("T1|%s|%.2f|%.1f|%d|%s", routeKey, ep, acc, floor(at + 0.5), srcChar)
    if #msg > MAX_MSG_LEN then return nil end
    return msg
end

local function decodeReading(msg)
    if type(msg) ~= "string" or string.sub(msg, 1, 3) ~= "T1|" then return nil end
    local routeKey, epStr, accStr, atStr, srcChar = string.match(msg, "^T1|([^|]+)|([^|]+)|([^|]+)|([^|]+)|([A-Z])$")
    if not routeKey then return nil end
    local ep = tonumber(epStr)
    local acc = tonumber(accStr)
    local at = tonumber(atStr)
    if not num(ep) or not num(acc) or not num(at) or acc < 0 then return nil end
    local minAcc = CHAR_TO_MIN_ACC[srcChar] or 1.2
    if acc < minAcc then acc = minAcc end
    return routeKey, ep, acc, at, srcChar
end

local function encodeQuery(routeKeys)
    if type(routeKeys) ~= "table" or #routeKeys == 0 then return nil end
    local parts = {}
    local len = 3 -- "Q1|"
    for i = 1, #routeKeys do
        local k = tostring(routeKeys[i] or "")
        if k ~= "" and not string.find(k, "[|,]") then
            local add = (#parts == 0) and #k or (#k + 1)
            if len + add > MAX_MSG_LEN then break end
            parts[#parts + 1] = k
            len = len + add
        end
    end
    if #parts == 0 then return nil end
    return "Q1|" .. table.concat(parts, ",")
end

local function decodeQuery(msg)
    if type(msg) ~= "string" or string.sub(msg, 1, 3) ~= "Q1|" then return nil end
    local body = string.sub(msg, 4)
    if body == "" then return nil end
    local keys = {}
    for k in string.gmatch(body, "[^,]+") do
        if k ~= "" then keys[#keys + 1] = k end
    end
    if #keys == 0 then return nil end
    return keys
end

-------------------------------------------------------------------------------
--  Duplicate suppression & Inbound handlers
-------------------------------------------------------------------------------
local function suppressPendingReplies(routeKey, incomingAcc, incomingAt)
    for pKey, p in pairs(pendingReplies) do
        if p.routeKey == routeKey then
            local r = p.reading
            local ourAcc = (r and num(r.acc)) or huge
            local ourAt = (r and num(r.at)) or 0
            -- Suppress our queued reply if peer's broadcast is already as good or fresher
            if incomingAcc <= ourAcc + 0.5 and incomingAt >= ourAt - 60 then
                pendingReplies[pKey] = nil
            end
        end
    end
end

local function handleInboundReading(routeKey, epoch, acc, observedAt, src, sender)
    if type(routeKey) ~= "string" or routeKey == "" then return end
    local ep = num(epoch)
    local a = num(acc)
    local at = num(observedAt)
    if not ep or not a or not at then return end

    suppressPendingReplies(routeKey, a, at)

    local Clk = WS.Clock
    if Clk and type(Clk.Calibrate) == "function" then
        pcall(Clk.Calibrate, routeKey, ep, a, src or "peer", sender, at)
    end
end

local function getLocalReading(routeKey)
    local Clk = WS.Clock
    if not Clk then return nil end
    local now = serverNow()
    if type(Clk.Epochs) == "function" then
        local epochs = Clk.Epochs(now)
        local ep = epochs and epochs[routeKey]
        if not ep then return nil end
        local raw = type(Clk.GetEntry) == "function" and Clk.GetEntry(routeKey) or nil
        return {
            epoch = ep.e,
            acc = ep.acc,
            at = (raw and raw.at) or floor(now + 0.5),
            src = ep.src,
        }
    end
    return nil
end

local function handleInboundQuery(routeKeys, channelOrScope, _sender)
    if not shareEnabled() then return end
    local scope = normalizeScope(channelOrScope)
    if not scope then return end
    if type(routeKeys) ~= "table" then return end

    local t = monoNow()
    local cd = cooldownForScope(scope)

    for i = 1, #routeKeys do
        local key = routeKeys[i]
        local reading = getLocalReading(key)
        if reading then
            local cKey = scope .. ":" .. key
            local prev = lastSent[cKey]
            if not prev or (t - prev) >= cd then
                if not pendingReplies[cKey] then
                    local jitter = JITTER_MIN + math.random() * (JITTER_MAX - JITTER_MIN)
                    pendingReplies[cKey] = {
                        routeKey = key,
                        scope = scope,
                        dueAt = t + jitter,
                        reading = reading,
                    }
                end
            end
        end
    end
end

-------------------------------------------------------------------------------
--  Outbound dispatch (strict mode == "rw" enforcement + combat deferral)
-------------------------------------------------------------------------------
local function dispatchBroadcastNow(routeKey, reading, scope, t)
    local cKey = scope .. ":" .. routeKey
    local cd = cooldownForScope(scope)
    local prev = lastSent[cKey]
    if prev and (t - prev) < cd then return false end

    local sent = false
    for i = 1, #adapters do
        local a = adapters[i]
        -- STRICT Contract 2C enforcement: mode == "ro" NEVER receives Broadcast calls
        if a.mode == "rw" and type(a.Broadcast) == "function" and adapterAvailable(a) then
            local ok, res = pcall(a.Broadcast, routeKey, reading, scope)
            if ok and res ~= false then sent = true end
        end
    end
    if sent then
        lastSent[cKey] = t
    end
    return sent
end

local function dispatchQueryNow(routeKeys, scope, t)
    local prev = lastQuery[scope]
    if prev and (t - prev) < QUERY_COOLDOWN then return false end

    local sent = false
    for i = 1, #adapters do
        local a = adapters[i]
        -- STRICT Contract 2C enforcement: mode == "ro" NEVER receives Query calls
        if a.mode == "rw" and type(a.Query) == "function" and adapterAvailable(a) then
            local ok, res = pcall(a.Query, routeKeys, scope)
            if ok and res ~= false then sent = true end
        end
    end
    if sent then
        lastQuery[scope] = t
    end
    return sent
end

local function enqueueDeferred(item)
    local existing = deferredKeys[item.dedupe]
    if existing then
        existing.reading = item.reading or existing.reading
        existing.routeKeys = item.routeKeys or existing.routeKeys
        return
    end
    if #deferred >= MAX_DEFERRED then
        local dropped = table.remove(deferred, 1)
        if dropped then deferredKeys[dropped.dedupe] = nil end
    end
    deferred[#deferred + 1] = item
    deferredKeys[item.dedupe] = item
end

function CS.Broadcast(routeKey, reading, scope)
    if not shareEnabled() then return false end
    local s = normalizeScope(scope)
    if not s or type(routeKey) ~= "string" or type(reading) ~= "table" then return false end

    local t = monoNow()
    local cKey = s .. ":" .. routeKey
    local prev = lastSent[cKey]
    if prev and (t - prev) < cooldownForScope(s) then return false end

    if inCombat() then
        enqueueDeferred({
            kind = "broadcast",
            dedupe = "B:" .. cKey,
            routeKey = routeKey,
            reading = reading,
            scope = s,
        })
        return false
    end

    return dispatchBroadcastNow(routeKey, reading, s, t)
end

function CS.Query(routeKeys, scope)
    if not shareEnabled() then return false end
    local s = normalizeScope(scope)
    if not s or type(routeKeys) ~= "table" or #routeKeys == 0 then return false end

    local t = monoNow()
    local prev = lastQuery[s]
    if prev and (t - prev) < QUERY_COOLDOWN then return false end

    if inCombat() then
        enqueueDeferred({
            kind = "query",
            dedupe = "Q:" .. s,
            routeKeys = routeKeys,
            scope = s,
        })
        return false
    end

    return dispatchQueryNow(routeKeys, s, t)
end

function CS.OnLocalCalibration(routeKey, reading)
    if not shareEnabled() then return end
    if type(routeKey) ~= "string" or type(reading) ~= "table" then return end
    CS.Broadcast(routeKey, reading, "group")
    CS.Broadcast(routeKey, reading, "guild")
    CS.Broadcast(routeKey, reading, "dock")
end

function CS.Tick(now)
    if not shareEnabled() then
        deferred = {}
        deferredKeys = {}
        pendingReplies = {}
        return
    end
    if inCombat() then return end

    local t = num(now) or monoNow()

    -- Flush combat-deferred sends
    if #deferred > 0 then
        local queue = deferred
        deferred = {}
        deferredKeys = {}
        for i = 1, #queue do
            local item = queue[i]
            if item.kind == "broadcast" then
                dispatchBroadcastNow(item.routeKey, item.reading, item.scope, t)
            elseif item.kind == "query" then
                dispatchQueryNow(item.routeKeys, item.scope, t)
            end
        end
    end

    -- Flush due jittered query replies
    local dueKeys = {}
    for pKey, p in pairs(pendingReplies) do
        if t >= p.dueAt then
            dueKeys[#dueKeys + 1] = pKey
        end
    end
    table.sort(dueKeys)
    for i = 1, #dueKeys do
        local pKey = dueKeys[i]
        local p = pendingReplies[pKey]
        if p then
            pendingReplies[pKey] = nil
            local fresh = getLocalReading(p.routeKey) or p.reading
            if fresh then
                dispatchBroadcastNow(p.routeKey, fresh, p.scope, t)
            end
        end
    end
end

-------------------------------------------------------------------------------
--  Adapter Registry (Contract 2C)
-------------------------------------------------------------------------------
local function startAdapter(a)
    if startedIds[a.id] then return true end
    if not adapterAvailable(a) then return false end
    if type(a.Start) ~= "function" then
        startedIds[a.id] = true
        return true
    end
    -- Pass a no-op query handler for mode="ro" adapters so they never initiate replies
    local qCb = (a.mode == "rw") and handleInboundQuery or function() end
    local ok, err = pcall(a.Start, handleInboundReading, qCb)
    if ok then
        startedIds[a.id] = true
        return true
    elseif WS.failures then
        WS.failures["ClockSync.Start." .. a.id] = tostring(err)
    end
    return false
end

function CS.RegisterAdapter(adapter)
    if type(adapter) ~= "table" then return false end
    if type(adapter.id) ~= "string" or adapter.id == "" then return false end
    if adapter.mode ~= "rw" and adapter.mode ~= "ro" then return false end

    local existing = adapterById[adapter.id]
    if existing then
        for i = 1, #adapters do
            if adapters[i].id == adapter.id then
                adapters[i] = adapter
                break
            end
        end
        startedIds[adapter.id] = nil
    else
        adapters[#adapters + 1] = adapter
    end
    adapterById[adapter.id] = adapter
    startAdapter(adapter)
    return true
end

function CS.Start()
    for i = 1, #adapters do
        startAdapter(adapters[i])
    end
end

function CS.Adapters()
    local out = {}
    for i = 1, #adapters do
        local a = adapters[i]
        out[i] = { id = a.id, mode = a.mode, started = startedIds[a.id] and true or false }
    end
    return out
end

function CS.Status()
    local parts = {}
    for i = 1, #adapters do
        local a = adapters[i]
        parts[#parts + 1] = a.id .. " (" .. a.mode .. ")"
    end
    return #parts > 0 and table.concat(parts, ", ") or "none"
end

function CS.ResetState()
    lastSent = {}
    lastQuery = {}
    pendingReplies = {}
    deferred = {}
    deferredKeys = {}
end

function CS.PendingCounts()
    local replies = 0
    for _ in pairs(pendingReplies) do replies = replies + 1 end
    return #deferred, replies
end

-------------------------------------------------------------------------------
--  Built-in Primary Adapter: "iztransit" (prefix "iZTransit", mode = "rw")
-------------------------------------------------------------------------------
local izOnReading = nil
local izOnQuery = nil
local izRegistered = false
local izFrame = nil

local function registerIzPrefix()
    if izRegistered then return true end
    if C_ChatInfo and type(C_ChatInfo.RegisterAddonMessagePrefix) == "function" then
        local ok = pcall(C_ChatInfo.RegisterAddonMessagePrefix, PREFIX)
        if ok then izRegistered = true end
    end
    return izRegistered
end

local izAdapter = {
    id = "iztransit",
    mode = "rw",
    IsAvailable = function()
        return C_ChatInfo ~= nil and type(C_ChatInfo.SendAddonMessage) == "function"
    end,
    Start = function(onReading, onQuery)
        izOnReading = onReading
        izOnQuery = onQuery
        registerIzPrefix()
        if not izFrame and type(CreateFrame) == "function" then
            izFrame = CreateFrame("Frame")
            pcall(izFrame.RegisterEvent, izFrame, "CHAT_MSG_ADDON")
            izFrame:SetScript("OnEvent", function(_, event, prefix, msg, channel, sender)
                if event ~= "CHAT_MSG_ADDON" or prefix ~= PREFIX then return end
                if isSelfSender(sender) then return end
                local rKey, ep, acc, at = decodeReading(msg)
                if rKey then
                    if izOnReading then izOnReading(rKey, ep, acc, at, "peer", sender) end
                    return
                end
                local qKeys = decodeQuery(msg)
                if qKeys then
                    if izOnQuery then izOnQuery(qKeys, channel, sender) end
                end
            end)
        end
    end,
    Broadcast = function(routeKey, reading, scope)
        if not (C_ChatInfo and type(C_ChatInfo.SendAddonMessage) == "function") then return false end
        local channel = resolveChannel(scope)
        if not channel then return false end
        local msg = encodeReading(routeKey, reading)
        if not msg then return false end
        registerIzPrefix()
        local ok = pcall(C_ChatInfo.SendAddonMessage, PREFIX, msg, channel)
        return ok and true or false
    end,
    Query = function(routeKeys, scope)
        if not (C_ChatInfo and type(C_ChatInfo.SendAddonMessage) == "function") then return false end
        local channel = resolveChannel(scope)
        if not channel then return false end
        local msg = encodeQuery(routeKeys)
        if not msg then return false end
        registerIzPrefix()
        local ok = pcall(C_ChatInfo.SendAddonMessage, PREFIX, msg, channel)
        return ok and true or false
    end,
}

CS.RegisterAdapter(izAdapter)

-------------------------------------------------------------------------------
--  Frame driver: login start, combat end flush, and jittered reply ticks
-------------------------------------------------------------------------------
if type(CreateFrame) == "function" then
    local driver = CreateFrame("Frame")
    pcall(driver.RegisterEvent, driver, "PLAYER_LOGIN")
    pcall(driver.RegisterEvent, driver, "PLAYER_REGEN_ENABLED")
    driver:SetScript("OnEvent", function(_, event)
        if event == "PLAYER_LOGIN" then
            CS.Start()
        elseif event == "PLAYER_REGEN_ENABLED" then
            local ok, err = pcall(CS.Tick)
            if not ok and WS.failures then
                WS.failures["ClockSync.Tick"] = WS.failures["ClockSync.Tick"] or tostring(err)
            end
        end
    end)
    local acc = 0
    driver:SetScript("OnUpdate", function(_, dt)
        acc = acc + (dt or 0)
        if acc < TICK_INTERVAL then return end
        acc = 0
        local ok, err = pcall(CS.Tick)
        if not ok and WS.failures then
            WS.failures["ClockSync.Tick"] = WS.failures["ClockSync.Tick"] or tostring(err)
        end
    end)
end
