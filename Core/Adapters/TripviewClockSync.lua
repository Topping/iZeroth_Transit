-------------------------------------------------------------------------------
--  Transit Core/Adapters/TripviewClockSync.lua - Passive read-only listener
--  adapter for the external "AzTripview" addon channel (Contract 2C).
--
--  Strictly receive-only (mode = "ro"):
--    * Registers "AzTripview" solely to receive inbound CHAT_MSG_ADDON frames.
--    * Never transmits, replies, or queries on the channel.
--    * Translates inbound S|route|epoch|acc|at|how payloads using a verified
--      per-route phaseOffset table; routes without verified alignment are
--      safely ignored.
--    * Submits readings to WS.Clock.Calibrate with src = "peer" and
--      conservative accuracy max(acc, WS.Clock.MinAcc("X")) (1.5 s).
--    * Dormant while no route has a verified offset: IsAvailable() is false, so
--      no prefix and no listener are registered; the first SetPhaseOffset(s)
--      that adds one starts it (WS.ClockSync.Start).
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local TV = {}
WS.TripviewClockSync = TV

local max = math.max
local PREFIX = "AzTripview"
local SRC_CHAR = "X"               -- an external read-only feed (Clock.MinAcc)

-- Verified per-route phase-0 offsets (seconds): ourEpoch = inboundEpoch + offset.
-- Only routes independently verified against DB2 trajectories belong here;
-- any route absent from this table is ignored.
local PHASE_OFFSETS = {}

local onReadingCb = nil
local listening = false

-------------------------------------------------------------------------------
--  Helpers
-------------------------------------------------------------------------------
local num = WS.Num                 -- finite plain numbers only (Core/State.lua)

local function minAcc()
    local C = WS.Clock
    return (C and type(C.MinAcc) == "function") and C.MinAcc(SRC_CHAR) or 1.5
end

-- a verified offset was added: start the listener (ClockSync starts available adapters)
local function wake()
    if next(PHASE_OFFSETS) == nil then return end
    local CS = WS.ClockSync
    if CS and type(CS.Start) == "function" then CS.Start() end
end

local function parseInbound(msg)
    if type(msg) ~= "string" or string.sub(msg, 1, 2) ~= "S|" then return nil end
    local routeKey, epStr, accStr, atStr, how = string.match(msg, "^S|([^|]+)|([^|]+)|([^|]+)|([^|]+)|([^|]+)$")
    if not routeKey then
        routeKey, epStr, accStr, atStr = string.match(msg, "^S|([^|]+)|([^|]+)|([^|]+)|([^|]+)$")
        how = ""
    end
    if not routeKey then return nil end
    local ep = tonumber(epStr)
    local acc = tonumber(accStr)
    local at = tonumber(atStr)
    if not num(ep) or not num(acc) or not num(at) or acc < 0 then return nil end
    return routeKey, ep, acc, at, how
end

-------------------------------------------------------------------------------
--  Phase-offset configuration API
-------------------------------------------------------------------------------
function TV.SetPhaseOffset(routeKey, offset)
    if type(routeKey) ~= "string" or routeKey == "" then return end
    if offset == nil then
        PHASE_OFFSETS[routeKey] = nil
        return
    end
    if num(offset) then
        PHASE_OFFSETS[routeKey] = offset
        wake()
    end
end

function TV.SetPhaseOffsets(tbl)
    PHASE_OFFSETS = {}
    if type(tbl) ~= "table" then return end
    for k, v in pairs(tbl) do
        if type(k) == "string" and num(v) then
            PHASE_OFFSETS[k] = v
        end
    end
    wake()
end

function TV.GetPhaseOffset(routeKey)
    return PHASE_OFFSETS[routeKey]
end

-------------------------------------------------------------------------------
--  Read-only Adapter (mode = "ro")
-------------------------------------------------------------------------------
local function onMessage(msg, _channel, sender, event)
    if event ~= "CHAT_MSG_ADDON" or WS.IsSelfSender(sender) then return end
    local routeKey, ep, acc, at = parseInbound(msg)
    if not routeKey then return end
    local offset = PHASE_OFFSETS[routeKey]
    if not num(offset) then return end
    local mappedEpoch = ep + offset
    local conservativeAcc = max(acc, minAcc())
    if type(onReadingCb) == "function" then
        onReadingCb(routeKey, mappedEpoch, conservativeAcc, at, "peer", sender, SRC_CHAR)
    elseif WS.Clock and type(WS.Clock.Calibrate) == "function" then
        pcall(WS.Clock.Calibrate, routeKey, mappedEpoch, conservativeAcc, "peer", sender, at)
    end
end

local adapter = {
    id = "tripview-ro",
    mode = "ro",
    -- dormant (nothing registered in game) until a route has a verified offset
    IsAvailable = function()
        return next(PHASE_OFFSETS) ~= nil
    end,
    Start = function(onReading)
        onReadingCb = onReading
        if not listening then listening = WS.Comm.Listen(PREFIX, onMessage) end
    end,
}

TV.Adapter = adapter

function TV.Register()
    if WS.ClockSync and type(WS.ClockSync.RegisterAdapter) == "function" then
        return WS.ClockSync.RegisterAdapter(adapter)
    end
    return false
end

TV.Register()
