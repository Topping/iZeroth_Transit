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
--    * Inbound readings: floored by WS.Clock.MinAcc(srcChar), at most one per
--      sender and route every 30 s.
--    * CS.QueryUncalibrated(scope): asks for the routes without an epoch (the
--      Departures board opening; Core/Clock.lua's dock arrival uses "dock").
--    * The 4 Hz tick sleeps while no reply or combat-deferred send is queued.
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
local MAX_ROUTE_KEY = 16           -- maximum valid routeKey byte length
local COOLDOWN_GROUP = 60          -- seconds per route for PARTY/RAID/INSTANCE_CHAT
local COOLDOWN_GUILD = 60          -- seconds per route for GUILD
local COOLDOWN_DOCK = 300          -- seconds per route for dock YELL
local QUERY_COOLDOWN = 60          -- seconds per scope for outbound Q1 queries
local JITTER_MIN = 1.0             -- seconds minimum query reply jitter
local JITTER_MAX = 5.0             -- seconds maximum query reply jitter
local MAX_DEFERRED = 32            -- bounded combat-deferral / pacing queue size
local TICK_INTERVAL = 0.25         -- seconds between OnUpdate flushes
local OUT_BURST = 6                -- immediate outbound token-bucket burst allowance
local OUT_RATE = 4.0               -- outbound token refill rate (messages / second)

local INBOUND_GAP = 30             -- seconds between accepted readings per sender and route
local INBOUND_KEEP = 256           -- throttle entries kept before old ones are pruned

local SRC_TO_CHAR = { ride = "R", peer = "P", twin = "T" }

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
local lastInbound = {}             -- [sender .. ":" .. routeKey] = monoTime of the last accepted reading
local inboundCount = 0
local outTokens = OUT_BURST
local outLastAt = nil
local ticker                       -- WS.Every handle (asleep while nothing is queued)

-------------------------------------------------------------------------------
--  Helpers
-------------------------------------------------------------------------------
local num = WS.Num                 -- finite plain numbers only (Core/State.lua)

local function monoNow()
    return GetTime and GetTime() or 0
end

local function serverNow()
    if State and State.Now then return State.Now() end
    return monoNow()
end

local function shareEnabled()
    return State.DB().clockShare ~= false
end

local function validRouteKey(routeKey)
    if type(routeKey) ~= "string" or routeKey == "" or #routeKey > MAX_ROUTE_KEY then return false end
    local Clk = WS.Clock
    if Clk and type(Clk.HasRoute) == "function" and not Clk.HasRoute(routeKey) then return false end
    return true
end

local function refillTokens(t)
    if outLastAt == nil then
        outTokens = OUT_BURST
        outLastAt = t
        return
    end
    if t > outLastAt then
        outTokens = outTokens + (t - outLastAt) * OUT_RATE
        if outTokens > OUT_BURST then outTokens = OUT_BURST end
        outLastAt = t
    elseif t < outLastAt then
        outLastAt = t
    end
end

-- the tick runs only while a reply or a combat-deferred send waits
local function syncTicker()
    if not ticker then return end
    if next(pendingReplies) ~= nil or #deferred > 0 then ticker:Wake() else ticker:Sleep() end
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

local function pruneInbound(t)
    local n = 0
    for k, v in pairs(lastInbound) do
        if (t - v) >= INBOUND_GAP then lastInbound[k] = nil else n = n + 1 end
    end
    if n >= INBOUND_KEEP then
        local list = {}
        for k, v in pairs(lastInbound) do list[#list + 1] = { k = k, v = v } end
        table.sort(list, function(a, b)
            if a.v ~= b.v then return a.v < b.v end
            return a.k < b.k
        end)
        local drop = #list - floor(INBOUND_KEEP / 2)
        for i = 1, drop do lastInbound[list[i].k] = nil end
        n = #list - drop
    end
    inboundCount = n
end

-- true when this sender's reading of this route may be taken now (>= INBOUND_GAP since the last)
local function inboundAllowed(sender, routeKey, t)
    local s = (not (WS.IsSecret and WS.IsSecret(sender)) and type(sender) == "string" and sender ~= "") and sender or "?"
    local key = s .. ":" .. routeKey
    local prev = lastInbound[key]
    if prev and (t - prev) < INBOUND_GAP then return false end
    if not prev then
        if inboundCount >= INBOUND_KEEP then pruneInbound(t) end
        inboundCount = inboundCount + 1
    end
    lastInbound[key] = t
    return true
end

-- onReading(routeKey, epoch, acc, observedAt, src, sender, srcChar) for every adapter:
-- srcChar is the sender's own source (wire char, see Clock.MinAcc) and sets the accuracy floor
local function handleInboundReading(routeKey, epoch, acc, observedAt, src, sender, srcChar)
    if not validRouteKey(routeKey) then return end
    local ep = num(epoch)
    local a = num(acc)
    local at = num(observedAt)
    if not ep or not a or not at or a < 0 then return end
    local Clk = WS.Clock
    local floorAcc = (Clk and type(Clk.MinAcc) == "function") and Clk.MinAcc(srcChar or "P") or 1.2
    if a < floorAcc then a = floorAcc end
    if not inboundAllowed(sender, routeKey, monoNow()) then return end

    suppressPendingReplies(routeKey, a, at)
    syncTicker()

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
    local seen = {}

    for i = 1, #routeKeys do
        local key = routeKeys[i]
        if validRouteKey(key) and not seen[key] then
            seen[key] = true
            local cKey = scope .. ":" .. key
            local prev = lastSent[cKey]
            if (not prev or (t - prev) >= cd) and not pendingReplies[cKey] then
                local reading = getLocalReading(key)
                if reading then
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
    syncTicker()
end

-------------------------------------------------------------------------------
--  Outbound dispatch (strict mode == "rw" enforcement + combat deferral)
-------------------------------------------------------------------------------
local sendAttempted = false

local function dispatchBroadcastNow(routeKey, reading, scope, t)
    local cKey = scope .. ":" .. routeKey
    local cd = cooldownForScope(scope)
    local prev = lastSent[cKey]
    if prev and (t - prev) < cd then return false end

    local sent = false
    sendAttempted = false
    for i = 1, #adapters do
        local a = adapters[i]
        -- STRICT Contract 2C enforcement: mode == "ro" NEVER receives Broadcast calls
        if a.mode == "rw" and type(a.Broadcast) == "function" and adapterAvailable(a) then
            local ok, res = pcall(a.Broadcast, routeKey, reading, scope)
            if ok and res ~= false then sent = true end
        end
    end
    if sent then
        outTokens = max(0, outTokens - 1)
        lastSent[cKey] = t
    elseif sendAttempted then
        outTokens = max(0, outTokens - 1)
    end
    return sent
end

local function dispatchQueryNow(routeKeys, scope, t)
    local prev = lastQuery[scope]
    if prev and (t - prev) < QUERY_COOLDOWN then return false end

    local sent = false
    sendAttempted = false
    for i = 1, #adapters do
        local a = adapters[i]
        -- STRICT Contract 2C enforcement: mode == "ro" NEVER receives Query calls
        if a.mode == "rw" and type(a.Query) == "function" and adapterAvailable(a) then
            local ok, res = pcall(a.Query, routeKeys, scope)
            if ok and res ~= false then sent = true end
        end
    end
    if sent then
        outTokens = max(0, outTokens - 1)
        lastQuery[scope] = t
    elseif sendAttempted then
        outTokens = max(0, outTokens - 1)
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
    syncTicker()
end

function CS.Broadcast(routeKey, reading, scope)
    if not shareEnabled() then return false end
    local s = normalizeScope(scope)
    if not s or type(routeKey) ~= "string" or type(reading) ~= "table" then return false end

    local t = monoNow()
    local cKey = s .. ":" .. routeKey
    local prev = lastSent[cKey]
    if prev and (t - prev) < cooldownForScope(s) then return false end

    refillTokens(t)
    if inCombat() or outTokens < 1 then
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

    refillTokens(t)
    if inCombat() or outTokens < 1 then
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

-- asks scope ("group" / "guild" / "dock") about every route with no usable epoch (open to the
-- player's faction) -> true when a query went out
function CS.QueryUncalibrated(scope)
    local Clk = WS.Clock
    if not (Clk and type(Clk.Uncalibrated) == "function") then return false end
    local side
    if WS.Router and type(WS.Router.SideOf) == "function" and State.Faction then side = WS.Router.SideOf(State.Faction()) end
    local keys = Clk.Uncalibrated(nil, side)
    if #keys == 0 then return false end
    return CS.Query(keys, scope)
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
        syncTicker()
        return
    end
    if inCombat() then return end

    local t = num(now) or monoNow()
    refillTokens(t)

    -- Flush combat-deferred / burst-paced sends up to available token budget
    while #deferred > 0 do
        local item = deferred[1]
        if item.kind == "broadcast" then
            local cKey = item.scope .. ":" .. item.routeKey
            local prev = lastSent[cKey]
            local suppressed = prev and (t - prev) < cooldownForScope(item.scope)
            if not suppressed and outTokens < 1 then break end
            table.remove(deferred, 1)
            deferredKeys[item.dedupe] = nil
            if not suppressed then
                dispatchBroadcastNow(item.routeKey, item.reading, item.scope, t)
            end
        elseif item.kind == "query" then
            local prev = lastQuery[item.scope]
            local suppressed = prev and (t - prev) < QUERY_COOLDOWN
            if not suppressed and outTokens < 1 then break end
            table.remove(deferred, 1)
            deferredKeys[item.dedupe] = nil
            if not suppressed then
                dispatchQueryNow(item.routeKeys, item.scope, t)
            end
        else
            table.remove(deferred, 1)
            if item.dedupe then deferredKeys[item.dedupe] = nil end
        end
    end

    -- Flush due jittered query replies up to available token budget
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
            local cKey = p.scope .. ":" .. p.routeKey
            local prev = lastSent[cKey]
            if prev and (t - prev) < cooldownForScope(p.scope) then
                pendingReplies[pKey] = nil
            else
                if outTokens < 1 then break end
                pendingReplies[pKey] = nil
                local fresh = getLocalReading(p.routeKey) or p.reading
                if fresh then
                    dispatchBroadcastNow(p.routeKey, fresh, p.scope, t)
                end
            end
        end
    end
    syncTicker()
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
    lastInbound = {}
    inboundCount = 0
    outTokens = OUT_BURST
    outLastAt = nil
    syncTicker()
end

-- true while the reply tick is running (something is queued)
function CS.Awake() return ticker ~= nil and not ticker.asleep end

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
local izListening = false

local function registerIzPrefix()
    if izRegistered then return true end
    if C_ChatInfo and type(C_ChatInfo.RegisterAddonMessagePrefix) == "function" then
        local ok = pcall(C_ChatInfo.RegisterAddonMessagePrefix, PREFIX)
        if ok then izRegistered = true end
    end
    return izRegistered
end

-- Treat nil / true / 0 (Enum.SendAddonMessageResult.Success) as sent; false or non-zero
-- error codes (e.g. 3 = AddonMessageThrottle, 8 = ChannelThrottle) return false so lastSent is not stamped.
local function sendAddonOk(msg, channel)
    sendAttempted = true
    local ok, res = pcall(C_ChatInfo.SendAddonMessage, PREFIX, msg, channel)
    if ok and (res == nil or res == true or res == 0) then
        return true
    end
    if ok and (res == 3 or res == 8) then
        outTokens = 0
    end
    return false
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
        if izListening then return end
        izListening = WS.Comm.Listen(PREFIX, function(msg, channel, sender, event)
            if event ~= "CHAT_MSG_ADDON" or WS.IsSelfSender(sender) then return end
            local rKey, ep, acc, at, srcChar = decodeReading(msg)
            if rKey then
                if izOnReading then izOnReading(rKey, ep, acc, at, "peer", sender, srcChar) end
                return
            end
            local qKeys = decodeQuery(msg)
            if qKeys and izOnQuery then izOnQuery(qKeys, channel, sender) end
        end)
    end,
    Broadcast = function(routeKey, reading, scope)
        if not (C_ChatInfo and type(C_ChatInfo.SendAddonMessage) == "function") then return false end
        local channel = resolveChannel(scope)
        if not channel then return false end
        local msg = encodeReading(routeKey, reading)
        if not msg then return false end
        registerIzPrefix()
        return sendAddonOk(msg, channel)
    end,
    Query = function(routeKeys, scope)
        if not (C_ChatInfo and type(C_ChatInfo.SendAddonMessage) == "function") then return false end
        local channel = resolveChannel(scope)
        if not channel then return false end
        local msg = encodeQuery(routeKeys)
        if not msg then return false end
        registerIzPrefix()
        return sendAddonOk(msg, channel)
    end,
}

CS.RegisterAdapter(izAdapter)

-------------------------------------------------------------------------------
--  Driver: login start, combat end flush, and the jittered reply tick (WS.Every,
--  asleep while nothing is queued)
-------------------------------------------------------------------------------
ticker = WS.Every(TICK_INTERVAL, "ClockSync.Tick", function() CS.Tick() end)
syncTicker()
if type(CreateFrame) == "function" then
    local driver = CreateFrame("Frame")
    pcall(driver.RegisterEvent, driver, "PLAYER_LOGIN")
    pcall(driver.RegisterEvent, driver, "PLAYER_REGEN_ENABLED")
    driver:SetScript("OnEvent", function(_, event)
        if event == "PLAYER_LOGIN" then
            CS.Start()
        elseif event == "PLAYER_REGEN_ENABLED" then
            local ok, err = pcall(CS.Tick)
            if not ok and not WS.failures["ClockSync.Tick"] then WS.failures["ClockSync.Tick"] = tostring(err) end
        end
    end)
end
