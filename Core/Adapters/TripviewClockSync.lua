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
--      conservative accuracy max(acc, 1.5).
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local TV = {}
WS.TripviewClockSync = TV

local max, huge = math.max, math.huge
local PREFIX = "AzTripview"
local MIN_ACC = 1.5

-- Verified per-route phase-0 offsets (seconds): ourEpoch = inboundEpoch + offset.
-- Only routes independently verified against DB2 trajectories belong here;
-- any route absent from this table is ignored.
local PHASE_OFFSETS = {}

local onReadingCb = nil
local prefixRegistered = false
local frame = nil

-------------------------------------------------------------------------------
--  Helpers
-------------------------------------------------------------------------------
local function num(v)
    if WS.Num then return WS.Num(v) end
    if type(v) ~= "number" or v ~= v or v == huge or v == -huge then return nil end
    return v
end

local function shortName(name)
    if type(name) ~= "string" then return "" end
    return string.match(name, "^([^%-]+)") or name
end

local function isSelfSender(sender)
    if not UnitName or type(sender) ~= "string" or sender == "" then return false end
    local ok, me
    if WS.Quiet then
        ok, me = WS.Quiet("UnitName", UnitName, "player")
    else
        ok, me = pcall(UnitName, "player")
    end
    if not ok or type(me) ~= "string" or (WS.IsSecret and WS.IsSecret(me)) or me == "" then
        return false
    end
    return string.lower(shortName(sender)) == string.lower(shortName(me))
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
end

function TV.GetPhaseOffset(routeKey)
    return PHASE_OFFSETS[routeKey]
end

-------------------------------------------------------------------------------
--  Read-only Adapter (mode = "ro")
-------------------------------------------------------------------------------
local function registerPrefix()
    if prefixRegistered then return true end
    if C_ChatInfo and type(C_ChatInfo.RegisterAddonMessagePrefix) == "function" then
        local ok = pcall(C_ChatInfo.RegisterAddonMessagePrefix, PREFIX)
        if ok then prefixRegistered = true end
    end
    return prefixRegistered
end

local adapter = {
    id = "tripview-ro",
    mode = "ro",
    IsAvailable = function()
        return C_ChatInfo ~= nil and type(C_ChatInfo.RegisterAddonMessagePrefix) == "function"
    end,
    Start = function(onReading)
        onReadingCb = onReading
        registerPrefix()
        if not frame and type(CreateFrame) == "function" then
            frame = CreateFrame("Frame")
            pcall(frame.RegisterEvent, frame, "CHAT_MSG_ADDON")
            frame:SetScript("OnEvent", function(_, event, prefix, msg, _channel, sender)
                if event ~= "CHAT_MSG_ADDON" or prefix ~= PREFIX then return end
                if isSelfSender(sender) then return end
                local routeKey, ep, acc, at = parseInbound(msg)
                if not routeKey then return end
                local offset = PHASE_OFFSETS[routeKey]
                if not num(offset) then return end
                local mappedEpoch = ep + offset
                local conservativeAcc = max(acc, MIN_ACC)
                if type(onReadingCb) == "function" then
                    onReadingCb(routeKey, mappedEpoch, conservativeAcc, at, "peer", sender)
                elseif WS.Clock and type(WS.Clock.Calibrate) == "function" then
                    pcall(WS.Clock.Calibrate, routeKey, mappedEpoch, conservativeAcc, "peer", sender, at)
                end
            end)
        end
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
