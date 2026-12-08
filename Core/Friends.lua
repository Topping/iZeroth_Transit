-------------------------------------------------------------------------------
--  Transit Core/Friends.lua - consent-based "Find a friend" location sharing.
--  Supports both Battle.net friends (BNSendGameData / BN_CHAT_MSG_ADDON, works
--  cross-realm and cross-faction) and same-realm character friends (WHISPER
--  via C_ChatInfo.SendAddonMessage / CHAT_MSG_ADDON).
--
--  Wire protocol (prefix "iZTransitLoc"):
--    REQ|<id>|<senderName>|<faction>   (<senderName> is informational only: identity,
--                                       display name and rate limits always come from
--                                       the verified event sender / BNet gameAccountID)
--    LOC|<id>|<map>|<x>|<y>|<faction>|<zone>
--    INST|<id>|<instanceName>
--    DENY|<id>
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local F = {}
WS.Friends = F

local State = WS.State
local Quiet, Num = WS.Quiet, WS.Num
local floor, ceil, abs = math.floor, math.ceil, math.abs

local PREFIX = "iZTransitLoc"
local IN_TTL = 60          -- incoming request expires after 60 s
local OUT_TTL = 30         -- outgoing request times out after 30 s
local RATE_LIMIT = 15      -- minimum seconds between requests per sender / target
local MAX_ZONE = 64
local MAX_ID = 32          -- request ids are short ("<tenths>_<seq>"); longer ones are junk
local MAX_MAP_ID = 1000000 -- finite integer map id ceiling
local MAX_COORD = 50000    -- finite world coordinate bound (yards)
local MAX_INCOMING = 8     -- pending incoming requests kept at once (oldest dropped)
local MAX_LASTFROM = 64    -- rate-limit memory; stale entries are pruned before it grows past this
local BURST_WINDOW, BURST_MAX = 10, 6   -- at most 6 new requests surface per 10 s, whoever sends them

local seq = 0
local incoming = {}        -- array of { id, sender, short, faction, transport, target, bnetId, at, expiresAt }
local outgoing = nil       -- { id, friend, state, message, at, expiresAt, dest }
local lastFrom = {}        -- [senderKey] = GetTime()
local lastFromN = 0
local lastOut = {}         -- [targetKey] = GetTime()
local lastOutN = 0
local burst = { at = -1e9, n = 0 }
local subs = {}
local frame, acc = nil, 0

local function now() return GetTime and GetTime() or 0 end
local function cleanField(s, maxLen)
    s = tostring(s or "")
    s = string.gsub(s, "[|\r\n]", " ")
    s = string.gsub(s, "^%s*(.-)%s*$", "%1")
    if maxLen and #s > maxLen then s = string.sub(s, 1, maxLen) end
    return s
end
local function shortName(s)
    if type(s) ~= "string" then return "" end
    return string.match(s, "^([^%-]+)") or s
end
local function playerName()
    local ok, n = Quiet("UnitName", UnitName, "player")
    if ok and type(n) == "string" and not WS.IsSecret(n) and n ~= "" then return n end
    return "Player"
end
local function currentZone()
    local okS, sub = Quiet("GetSubZoneText", GetSubZoneText)
    local okZ, zone = Quiet("GetRealZoneText", GetRealZoneText)
    local s = (okS and type(sub) == "string" and not WS.IsSecret(sub)) and sub or ""
    local z = (okZ and type(zone) == "string" and not WS.IsSecret(zone)) and zone or ""
    if s ~= "" and z ~= "" and s ~= z then return cleanField(s .. ", " .. z, MAX_ZONE) end
    return cleanField(z ~= "" and z or s, MAX_ZONE)
end
local function currentInstance()
    local ok, name = Quiet("GetInstanceInfo", GetInstanceInfo)
    if ok and type(name) == "string" and not WS.IsSecret(name) and name ~= "" then
        return cleanField(name, MAX_ZONE)
    end
    return "an instance"
end
local function isIgnored(name)
    if not (name and name ~= "") then return false end
    if C_FriendList and type(C_FriendList.IsIgnored) == "function" then
        local ok, res = pcall(C_FriendList.IsIgnored, name)
        if ok and res then return true end
    end
    return false
end
local function allowed()
    local db = State and State.DB and State.DB()
    if type(db) == "table" and type(db.ui) == "table" and db.ui.allowFriendLoc == false then return false end
    return true
end

-- the verified BNet friend behind a gameAccountID -> character name (or nil: not a WoW friend we can see)
local function bnetName(bnetId)
    if bnetId == nil then return nil end
    if C_BattleNet and type(C_BattleNet.GetGameAccountInfoByID) == "function" then
        local ok, ga = pcall(C_BattleNet.GetGameAccountInfoByID, bnetId)
        if ok and type(ga) == "table" and type(ga.characterName) == "string" and ga.characterName ~= ""
            and not WS.IsSecret(ga.characterName) then
            return ga.characterName
        end
    end
    if type(BNGetNumFriends) == "function" and C_BattleNet and type(C_BattleNet.GetFriendAccountInfo) == "function" then
        local okN, total = pcall(BNGetNumFriends)
        total = okN and Num(total) or 0
        for i = 1, total do
            local okA, acc = pcall(C_BattleNet.GetFriendAccountInfo, i)
            local ga = okA and type(acc) == "table" and acc.gameAccountInfo
            if type(ga) == "table" and ga.gameAccountID == bnetId then
                local n = type(ga.characterName) == "string" and ga.characterName or ""
                if n == "" then n = type(acc.accountName) == "string" and acc.accountName or "" end
                return n ~= "" and n or nil
            end
        end
    end
    return nil
end
-- whisper names: "Name" and "Name-Realm" are the same person when one side has no realm
local function sameWhisperName(a, b)
    if type(a) ~= "string" or type(b) ~= "string" or a == "" or b == "" then return false end
    a, b = string.lower(a), string.lower(b)
    if a == b then return true end
    if string.find(a, "-", 1, true) and string.find(b, "-", 1, true) then return false end
    return shortName(a) == shortName(b)
end
-- does a reply really come from the friend we asked?
local function fromPendingFriend(transport, sender, bnetId)
    local f = outgoing and outgoing.friend
    if type(f) ~= "table" then return false end
    if f.transport == "bnet" then
        return transport == "bnet" and bnetId ~= nil and bnetId == f.bnetId
    end
    return transport == "whisper" and sameWhisperName(sender, f.target or f.name)
end
local function targetKeyOf(friend)
    if type(friend) ~= "table" then return nil end
    if friend.transport == "bnet" and friend.bnetId ~= nil then
        return "bnet:" .. tostring(friend.bnetId)
    end
    local nm = shortName(friend.target or friend.name or "")
    if nm == "" then return nil end
    return "w:" .. string.lower(nm)
end
local function pruneRateMap(tbl, window, t)
    local n = 0
    for k, at in pairs(tbl) do
        if t - at >= window or t < at then tbl[k] = nil else n = n + 1 end
    end
    return n
end
local function pruneLastFrom(t)
    lastFromN = pruneRateMap(lastFrom, RATE_LIMIT, t)
end
local function pruneLastOut(t)
    lastOutN = pruneRateMap(lastOut, RATE_LIMIT, t)
end
local function syncDriver()
    if not frame then return end
    if #incoming > 0 or lastFromN > 0 or lastOutN > 0 or (outgoing ~= nil and (outgoing.state == "waiting" or outgoing.state == "cooldown")) then
        frame:Show()
    else
        acc = 0
        frame:Hide()
    end
end

-------------------------------------------------------------------------------
--  Listeners
-------------------------------------------------------------------------------
function F.On(fn) subs[#subs + 1] = fn end
local function emit(ev, ...)
    for _, fn in ipairs(subs) do
        local ok, err = pcall(fn, ev, ...)
        if not ok then
            local k = "friends " .. ev
            if not WS.failures[k] then
                WS.failures[k] = tostring(err)
                WS.Print("|cffff6060error|r in " .. k .. ": " .. tostring(err))
            end
        end
    end
end

-------------------------------------------------------------------------------
--  Transport send
-------------------------------------------------------------------------------
local function sendMsg(transport, target, bnetId, msg)
    if transport == "bnet" and bnetId and type(BNSendGameData) == "function" then
        local ok, res = pcall(BNSendGameData, bnetId, PREFIX, msg)
        return ok and (res == nil or res == true or res == 0)
    end
    if target and target ~= "" and C_ChatInfo and type(C_ChatInfo.SendAddonMessage) == "function" then
        local ok, res = pcall(C_ChatInfo.SendAddonMessage, PREFIX, msg, "WHISPER", target)
        return ok and (res == nil or res == true or res == 0)
    end
    return false
end

-------------------------------------------------------------------------------
--  Friend discovery (Battle.net WoW friends + character friends)
-------------------------------------------------------------------------------
function F.List()
    local list, seen = {}, {}
    local me = string.lower(playerName())

    -- 1. Online Battle.net friends currently in WoW
    if type(BNGetNumFriends) == "function" and C_BattleNet and type(C_BattleNet.GetFriendAccountInfo) == "function" then
        local okN, total = pcall(BNGetNumFriends)
        total = okN and Num(total) or 0
        for i = 1, total do
            local okA, acc = pcall(C_BattleNet.GetFriendAccountInfo, i)
            if okA and type(acc) == "table" then
                local ga = acc.gameAccountInfo
                if type(ga) == "table" and ga.isOnline and ga.gameAccountID
                    and (ga.clientProgram == "WoW" or ga.clientProgram == BNET_CLIENT_WOW) then
                    local charName = type(ga.characterName) == "string" and ga.characterName or ""
                    local accName = type(acc.accountName) == "string" and acc.accountName or ""
                    local name = charName ~= "" and charName or accName
                    local k = string.lower(shortName(name))
                    if name ~= "" and k ~= me and not seen[k] then
                        seen[k] = true
                        local display = (accName ~= "" and charName ~= "" and accName ~= charName)
                            and (charName .. " (" .. accName .. ")") or name
                        list[#list + 1] = {
                            key = "bnet:" .. tostring(ga.gameAccountID),
                            name = name,
                            display = display,
                            area = type(ga.areaName) == "string" and ga.areaName or "",
                            faction = type(ga.factionName) == "string" and ga.factionName or "",
                            transport = "bnet",
                            bnetId = ga.gameAccountID,
                            target = charName ~= "" and charName or nil,
                        }
                    end
                end
            end
        end
    end

    -- 2. Online same-realm WoW character friends
    if C_FriendList and type(C_FriendList.GetNumFriends) == "function" and type(C_FriendList.GetFriendInfoByIndex) == "function" then
        local okN, total = pcall(C_FriendList.GetNumFriends)
        total = okN and Num(total) or 0
        for i = 1, total do
            local okF, info = pcall(C_FriendList.GetFriendInfoByIndex, i)
            if okF and type(info) == "table" and info.connected and type(info.name) == "string" and info.name ~= "" then
                local k = string.lower(shortName(info.name))
                if k ~= me and not seen[k] then
                    seen[k] = true
                    list[#list + 1] = {
                        key = "whisper:" .. info.name,
                        name = shortName(info.name),
                        display = shortName(info.name),
                        area = type(info.area) == "string" and info.area or "",
                        faction = State.Faction() or "",
                        transport = "whisper",
                        target = info.name,
                    }
                end
            end
        end
    end

    table.sort(list, function(a, b) return string.lower(a.name) < string.lower(b.name) end)
    return list
end

-------------------------------------------------------------------------------
--  State accessors
-------------------------------------------------------------------------------
function F.Incoming() return incoming end
function F.PendingCount() return #incoming end
function F.Outgoing() return outgoing end
function F.FindIncoming(id)
    for i, r in ipairs(incoming) do if r.id == id then return r, i end end
    return nil
end

-------------------------------------------------------------------------------
--  Actions: Request, Cancel, Accept, Decline
-------------------------------------------------------------------------------
function F.Request(friend)
    if type(friend) == "string" then
        local nm = cleanField(friend, 48)
        if nm == "" then return false, "no friend name" end
        -- Prefer matching online friend entry (so BNet friends work by name too)
        local ql = string.lower(shortName(nm))
        local matched = nil
        for _, f in ipairs(F.List()) do
            if string.lower(shortName(f.name)) == ql or string.lower(f.display) == ql then matched = f; break end
        end
        friend = matched or { key = "whisper:" .. nm, name = shortName(nm), display = shortName(nm), transport = "whisper", target = nm }
    end
    if type(friend) ~= "table" then return false, "invalid friend" end
    local t = now()
    local tKey = targetKeyOf(friend)
    if not tKey then return false, "invalid friend" end
    if outgoing and outgoing.state == "waiting" and targetKeyOf(outgoing.friend) == tKey then
        syncDriver()
        return false, "already waiting"
    end
    local prevOut = lastOut[tKey]
    if prevOut and t >= prevOut and t - prevOut < RATE_LIMIT then
        local wait = ceil(RATE_LIMIT - (t - prevOut))
        if not (outgoing and outgoing.state == "waiting") then
            outgoing = {
                id = "",
                friend = friend,
                state = "cooldown",
                message = "Please wait " .. tostring(wait) .. "s before asking " .. tostring(friend.name or "friend") .. " again",
                at = t,
                expiresAt = prevOut + RATE_LIMIT,
            }
            emit("outgoing", outgoing)
        end
        syncDriver()
        return false, "cooldown"
    end
    seq = seq + 1
    local id = string.format("%d_%d", floor(t * 10), seq)
    local me = cleanField(playerName(), 48)
    local fac = cleanField(State.Faction() or "", 16)
    local ok = sendMsg(friend.transport, friend.target, friend.bnetId, "REQ|" .. id .. "|" .. me .. "|" .. fac)
    if not ok then
        outgoing = { id = id, friend = friend, state = "error", message = "Could not send request", at = t, expiresAt = t + 10 }
        syncDriver()
        emit("outgoing", outgoing)
        return false, "send failed"
    end
    if not lastOut[tKey] then
        if lastOutN >= MAX_LASTFROM then pruneLastOut(t) end
        if lastOutN < MAX_LASTFROM then
            lastOutN = lastOutN + 1
            lastOut[tKey] = t
        end
    else
        lastOut[tKey] = t
    end
    outgoing = { id = id, friend = friend, state = "waiting", message = "Waiting for " .. friend.name .. "…", at = t, expiresAt = t + OUT_TTL }
    syncDriver()
    emit("outgoing", outgoing)
    return true, id
end

function F.CancelOutgoing()
    if not outgoing then return end
    outgoing = nil
    syncDriver()
    emit("outgoing", nil)
end

function F.Accept(id)
    local req, idx = F.FindIncoming(id)
    if not req then return false end
    table.remove(incoming, idx)
    local map, x, y = State.PlayerPos()
    if map and x and y then
        local fac = cleanField(State.Faction() or "", 16)
        local zone = currentZone()
        local msg = string.format("LOC|%s|%d|%.1f|%.1f|%s|%s", req.id, map, x, y, fac, zone)
        sendMsg(req.transport, req.target, req.bnetId, msg)
    else
        sendMsg(req.transport, req.target, req.bnetId, "INST|" .. req.id .. "|" .. currentInstance())
    end
    syncDriver()
    emit("handled", req, "accept")
    return true
end

function F.Decline(id)
    local req, idx = F.FindIncoming(id)
    if not req then return false end
    table.remove(incoming, idx)
    sendMsg(req.transport, req.target, req.bnetId, "DENY|" .. req.id)
    syncDriver()
    emit("handled", req, "decline")
    return true
end

-------------------------------------------------------------------------------
--  Message handling
-------------------------------------------------------------------------------
local function splitPipe(msg)
    local parts = {}
    local start = 1
    while true do
        local p = string.find(msg, "|", start, true)
        if not p then parts[#parts + 1] = string.sub(msg, start); break end
        parts[#parts + 1] = string.sub(msg, start, p - 1)
        start = p + 1
    end
    return parts
end

function F.OnMessage(prefix, msg, transport, sender, bnetId)
    if prefix ~= PREFIX or type(msg) ~= "string" then return end
    local p = splitPipe(msg)
    local kind, id = p[1], p[2]
    if not (kind and id and id ~= "") then return end
    local t = now()

    if kind == "REQ" then
        if not allowed() then return end
        if #id > MAX_ID then return end
        -- identity comes only from what WoW verified: the whisper sender or the BNet game account
        local who, key
        if transport == "bnet" then
            if bnetId == nil then return end
            who = bnetName(bnetId)
            key = "bnet:" .. tostring(bnetId)
        elseif transport == "whisper" and type(sender) == "string" and sender ~= "" then
            who = sender
            key = "w:" .. string.lower(sender)
        end
        if not who then return end
        local short = cleanField(shortName(who), 48)
        if short == "" then return end
        if isIgnored(who) or isIgnored(short) then return end
        if lastFrom[key] and t - lastFrom[key] < RATE_LIMIT and t >= lastFrom[key] then return end
        if t - burst.at >= BURST_WINDOW or t < burst.at then burst.at, burst.n = t, 0 end
        if burst.n >= BURST_MAX then return end
        burst.n = burst.n + 1
        if not lastFrom[key] then
            if lastFromN >= MAX_LASTFROM then pruneLastFrom(t) end
            if lastFromN >= MAX_LASTFROM then return end
            lastFromN = lastFromN + 1
        end
        lastFrom[key] = t
        -- replace any older pending request from the same sender
        for i = #incoming, 1, -1 do
            if incoming[i].senderKey == key then table.remove(incoming, i) end
        end
        while #incoming >= MAX_INCOMING do table.remove(incoming) end
        local req = {
            id = id,
            sender = who,
            short = short,
            senderKey = key,
            faction = cleanField(p[4], 16),
            transport = transport,
            target = transport == "whisper" and sender or nil,
            bnetId = transport == "bnet" and bnetId or nil,
            at = t,
            expiresAt = t + IN_TTL,
        }
        table.insert(incoming, 1, req)
        syncDriver()
        emit("request", req)

    elseif kind == "LOC" then
        if not (outgoing and outgoing.id == id and outgoing.state == "waiting") then return end
        if not fromPendingFriend(transport, sender, bnetId) then return end
        local map = Num(tonumber(p[3]))
        local x = Num(tonumber(p[4]))
        local y = Num(tonumber(p[5]))
        if not (map and x and y and map >= 0 and map <= MAX_MAP_ID and map % 1 == 0 and abs(x) <= MAX_COORD and abs(y) <= MAX_COORD) then
            return
        end
        local fac, zone = cleanField(p[6], 16), cleanField(p[7], MAX_ZONE)
        local name = outgoing.friend.name
        local dest = {
            key = "friend:" .. name,
            name = name,
            zone = zone ~= "" and zone or "Friend",
            kind = "Friend",
            icon = "locate",
            map = map,
            x = x,
            y = y,
            friendFaction = fac,
            transient = true,
        }
        outgoing.state = "located"
        outgoing.dest = dest
        outgoing.message = "Location received"
        local done = outgoing
        syncDriver()
        emit("located", dest, done)

    elseif kind == "INST" then
        if not (outgoing and outgoing.id == id and outgoing.state == "waiting") then return end
        if not fromPendingFriend(transport, sender, bnetId) then return end
        local inst = cleanField(p[3], MAX_ZONE)
        if inst == "" then inst = "an instance" end
        outgoing.state = "instance"
        outgoing.message = outgoing.friend.name .. " is inside " .. inst
        outgoing.expiresAt = t + 15
        syncDriver()
        emit("instance", outgoing, inst)

    elseif kind == "DENY" then
        if not (outgoing and outgoing.id == id and outgoing.state == "waiting") then return end
        if not fromPendingFriend(transport, sender, bnetId) then return end
        outgoing.state = "denied"
        outgoing.message = outgoing.friend.name .. " declined to share location"
        outgoing.expiresAt = t + 15
        syncDriver()
        emit("denied", outgoing)
    end
end

-------------------------------------------------------------------------------
--  Tick (expiry & timeouts)
-------------------------------------------------------------------------------
function F.Tick(t)
    t = t or now()
    local expired = false
    for i = #incoming, 1, -1 do
        if t >= incoming[i].expiresAt then
            local r = table.remove(incoming, i)
            expired = true
            emit("expired", r)
        end
    end
    if lastFromN > 0 then pruneLastFrom(t) end
    if lastOutN > 0 then pruneLastOut(t) end
    if outgoing and outgoing.state == "waiting" and t >= outgoing.expiresAt then
        outgoing.state = "timeout"
        outgoing.message = "No response from " .. outgoing.friend.name .. " (busy or Transit not installed)"
        emit("timeout", outgoing)
    elseif outgoing and outgoing.state == "cooldown" and t >= outgoing.expiresAt then
        outgoing = nil
        emit("outgoing", nil)
    end
    syncDriver()
    return expired
end

-------------------------------------------------------------------------------
--  Events & Driver (OnUpdate sleeps while idle; OnEvent still fires when hidden)
-------------------------------------------------------------------------------
frame = CreateFrame("Frame")
local function reg(e) pcall(frame.RegisterEvent, frame, e) end
reg("PLAYER_LOGIN")
reg("CHAT_MSG_ADDON")
reg("BN_CHAT_MSG_ADDON")

frame:SetScript("OnEvent", function(_, event, arg1, arg2, arg3, arg4)
    if event == "PLAYER_LOGIN" then
        if C_ChatInfo and type(C_ChatInfo.RegisterAddonMessagePrefix) == "function" then
            pcall(C_ChatInfo.RegisterAddonMessagePrefix, PREFIX)
        end
    elseif event == "CHAT_MSG_ADDON" then
        if arg1 == PREFIX and arg3 == "WHISPER" then
            F.OnMessage(arg1, arg2, "whisper", arg4, nil)
        end
    elseif event == "BN_CHAT_MSG_ADDON" then
        -- BN_CHAT_MSG_ADDON(prefix, text, _, gameAccountID)
        if arg1 == PREFIX then
            F.OnMessage(arg1, arg2, "bnet", nil, arg4)
        end
    end
end)

frame:SetScript("OnUpdate", function(self, dt)
    if not self:IsShown() then return end
    acc = acc + (dt or 0)
    if acc < 1 then return end
    acc = 0
    local ok, err = pcall(F.Tick, now())
    if not ok and WS.failures and not WS.failures["Friends.Tick"] then
        WS.failures["Friends.Tick"] = tostring(err)
    end
end)
syncDriver()

F.Driver = frame
F.PREFIX = PREFIX
