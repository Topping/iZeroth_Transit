-------------------------------------------------------------------------------
--  Transit Core/Clock.lua - boat, zeppelin and tram clocks.
--  A port of AzerothTripview 1.16.1's timing model (GPL-3.0, AzerothTripview.lua):
--  Calibrate (source preference), SEED.Twins / CLOCK (server millisecond
--  counter seeds) / SEED.Solve (shared start), RIDE (position-trace fit while
--  aboard) and COMM (addon-message sharing, wire-compatible: prefix
--  "AzTripview", "S|route|loopstart|acc|seenat|how" and "Q|route,route").
--  Until someone rides a route (you, a group member whose position we can read,
--  or a player who sends a reading), its time is worked out from the server
--  clock. Data: TransitGraph.transports (periods, docks) + TransitRoutes (traces).
--  Store: TransitDB.clock[realm][routeKey] = { e, q, at, src, by, carried? },
--  the same meaning as AzerothTripviewDB.sync (see State.lua's S.Epochs).
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local S = WS.State
local C = {}
WS.Clock = C

local floor, abs, sqrt, min, max = math.floor, math.abs, math.sqrt, math.min, math.max
local format = string.format

local PREFIX = "AzTripview"
local NEAR = 150                    -- yards from a dock that count as "at the dock"
local STALE = 12 * 3600             -- a timing this old is worth refreshing

local function Plain(v)
    if WS.IsSecret(v) then return nil end
    return v
end
-- call an optional game API: nil on failure, secret values become nil
local function Call(fn, ...)
    if type(fn) ~= "function" then return nil end
    local ok, a, b, c, d = pcall(fn, ...)
    if not ok then return nil end
    return Plain(a), Plain(b), Plain(c), Plain(d)
end
local function Msg(text) WS.Print(text) end
local function Now() return S.Now() end
local function GameTime() return GetTime and GetTime() or 0 end

-------------------------------------------------------------------------------
--  Routes: TransitGraph.transports joined with TransitRoutes (lazy decode)
-------------------------------------------------------------------------------
local ROUTES, BYKEY = {}, {}
local DATA = TransitRoutes or {}
local CK = DATA.clock or {}

local function BuildRoutes()
    local hubs = {}
    for _, h in ipairs((TransitGraph and TransitGraph.hubs) or {}) do hubs[h.id] = h end
    for _, t in ipairs((TransitGraph and TransitGraph.transports) or {}) do
        local d = DATA.routes and DATA.routes[t.key]
        if d then
            local r = { key = t.key, kind = t.kind, faction = t.faction, vessel = t.vessel, period = t.period, twin = t.twin,
                        clockq = d.clockq, data = d, box = d.box or {}, docks = {} }
            for k, dk in ipairs(t.docks) do
                local spot, h = d.spots and d.spots[k], hubs[dk.hub]
                r.docks[k] = { arrive = dk.arrive, depart = dk.depart, dwell = (dk.depart - dk.arrive) % t.period, hub = dk.hub,
                               place = d.places and d.places[k] or (h and h.name) or dk.hub,
                               map = spot and spot[1], x = spot and spot[2], y = spot and spot[3],
                               hubMap = h and h.map, hubX = h and h.x, hubY = h and h.y }
            end
            ROUTES[#ROUTES + 1] = r
            BYKEY[r.key] = r
        end
    end
end
BuildRoutes()
C.routes, C.byKey = ROUTES, BYKEY

local function Decode(s)
    local out, acc = {}, 0
    for tok in string.gmatch(s, "[^,]+") do
        acc = acc + tonumber(tok)
        out[#out + 1] = acc / 10
    end
    return out
end

-- the per-sample fields Tripview derives at load (n, m, jumps, headings)
local function Prep(r)
    if r.n then return r end
    local d = r.data
    r.step = d.step or 1
    r.x, r.y = Decode(d.x), Decode(d.y)
    r.n = #r.x
    r.m = {}
    local runs = d.maps
    for i = 1, #runs, 2 do
        local last = (runs[i + 2] or r.n) - 1
        for s = runs[i], last do r.m[s + 1] = runs[i + 1] end
    end
    r.jumps = {}
    for _, j in ipairs(d.jumps or {}) do r.jumps[j] = true end
    -- heading at each sample (unit vector, x north / y west): towards where the
    -- ship is next seen; a docked ship faces the way it will leave
    r.hx, r.hy = {}, {}
    for s = 1, r.n do
        local hx, hy = 0, 0
        for k = 1, 90 do
            local j = (s - 1 + k) % r.n + 1
            if r.m[j] ~= r.m[s] or r.jumps[(s - 2 + k) % r.n] then break end
            local dx, dy = r.x[j] - r.x[s], r.y[j] - r.y[s]
            local d2 = dx * dx + dy * dy
            if d2 > 4 then
                local l = sqrt(d2)
                hx, hy = dx / l, dy / l
                break
            end
        end
        if hx == 0 and hy == 0 and s > 1 then hx, hy = r.hx[s - 1], r.hy[s - 1] end
        r.hx[s], r.hy[s] = hx, hy
    end
    if r.hx[1] == 0 and r.hy[1] == 0 then r.hx[1], r.hy[1] = r.hx[r.n], r.hy[r.n] end
    return r
end

-- Where route r's ship is at `t` seconds into its loop: continent, x, y, heading.
local function PosAt(r, t)
    Prep(r)
    local n, step = r.n, r.step
    t = t % r.period
    local i = floor(t / step)
    if i >= n then i = n - 1 end
    local x1, y1 = r.x[i + 1], r.y[i + 1]
    if r.jumps[i] then return r.m[i + 1], x1, y1, r.hx[i + 1], r.hy[i + 1] end
    local j, span = i + 1, step
    if j >= n then j, span = 0, r.period - i * step end
    local u = (t - i * step) / span
    return r.m[i + 1], x1 + (r.x[j + 1] - x1) * u, y1 + (r.y[j + 1] - y1) * u, r.hx[i + 1], r.hy[i + 1]
end
function C.PosAt(key, t) local r = BYKEY[key]; if r then return PosAt(r, t) end end

-- Docked: dock index, nil, seconds until it leaves. Sailing: nil, next dock, seconds until it arrives.
local function StateAt(r, t)
    local docks, P = r.docks, r.period
    for k, d in ipairs(docks) do
        local into = (t - d.arrive) % P
        if into < d.dwell then return k, nil, d.dwell - into, into / d.dwell end
    end
    local best, bk
    for k, d in ipairs(docks) do
        local wait = (d.arrive - t) % P
        if not best or wait < best then best, bk = wait, k end
    end
    local prev = docks[bk - 1] or docks[#docks]
    local leg = (docks[bk].arrive - prev.depart) % P
    return nil, bk, best, leg > 0 and (leg - best) / leg or 0
end
C.StateAt = StateAt

-------------------------------------------------------------------------------
--  Store and source preference (Tripview A.Calibrate)
-------------------------------------------------------------------------------
local listeners = {}
local SEED = { dirty = true, span = 3 * 86400, risk = 0.05 }

local function Realm()
    local _, realm = WS.Quiet("GetRealmName", GetRealmName)
    if type(realm) ~= "string" or WS.IsSecret(realm) then realm = "?" end
    return realm
end
local function Store()
    local db = S.DB()
    db.clock = db.clock or {}
    return db
end
local function RealmTimings()
    local db, realm = Store(), Realm()
    local t = db.clock[realm]
    if not t then t = {}; db.clock[realm] = t end
    return t
end
local function Timing(r) return RealmTimings()[r.key] end

local function Changed(key, src)
    if src ~= "seed" then SEED.dirty = true end
    for _, fn in ipairs(listeners) do pcall(fn, key) end
end
function C.On(fn) if type(fn) == "function" then listeners[#listeners + 1] = fn end end

local function Wrap(d, P)                   -- a signed difference folded into (-P/2, P/2]
    d = d % P
    if d > P / 2 then d = d - P end
    return d
end
C.Wrap = Wrap

-- Take a new reading, unless it agrees with a more precise one we already have
-- (that one just counts as confirmed) or disagrees with a newer one. A newer
-- reading that disagrees wins (the server may have restarted), except that
-- your own reading beats someone else's for six hours (layers).
local function Calibrate(r, e, q, src, by, at)
    local t = RealmTimings()
    at = at or Now()
    e = at - ((at - e) % r.period)
    local old = t[r.key]
    if old and old.src == "seed" and src ~= "seed" then old = nil end   -- a real reading always replaces a worked-out one
    if old then
        if src == "seed" and old.src ~= "seed" then return false end     -- and is never replaced by one
        local d = Wrap(e - old.e, r.period)
        if abs(d) <= q + old.q + 0.5 then
            if q >= old.q then
                if at > old.at then old.at = at end
                return false, d
            end
            if old.at > at then at = old.at end
        elseif at < old.at then
            return false, d
        elseif src == "share" and old.src ~= "share" and at - old.at < 21600 then
            return false, d
        end
    end
    t[r.key] = { e = e, q = q, at = at, src = src, by = by }
    Changed(r.key, src)
    return true
end
function C.Calibrate(key, e, q, src, by, at)
    local r = BYKEY[key]
    if not r then return false end
    return Calibrate(r, e, q, src, by, at)
end

-------------------------------------------------------------------------------
--  Seeds: the twin tram, the server millisecond counter (CLOCK) and, when the
--  counter does not hold, the start many routes agree on (SEED.Solve).
-------------------------------------------------------------------------------
function SEED.Solve()
    local now, list = Now(), {}
    for _, r in ipairs(ROUTES) do
        local s = Timing(r)
        if s and s.src ~= "seed" and s.q <= 1.5 and now - s.at < SEED.span and r.kind ~= "tram" then
            list[#list + 1] = { r = r, s = s }
        end
    end
    table.sort(list, function(a, b) return a.s.at > b.s.at end)
    SEED.total, SEED.timed, SEED.hits, SEED.cands, SEED.chance, SEED.start, SEED.base = #list, 0, 0, 0, 1, nil, list[1]
    if #list == 0 then return end
    local base, best = list[1], 1
    local P = base.r.period
    local lo, hi = now - SEED.span, base.s.e
    local B = hi - ((hi - base.s.e) % P)
    while B >= lo do
        SEED.cands = SEED.cands + 1
        local agree, odds = 1, 1
        for i = 2, #list do
            local it = list[i]
            local loops = (it.s.at - B) / it.r.period
            local tol = it.s.q + base.s.q + 0.3 + loops * 0.0005
            if abs(Wrap(it.s.e - B, it.r.period)) <= tol then
                agree, odds = agree + 1, odds * min(1, 2 * tol / it.r.period)
            end
        end
        if agree > SEED.timed then
            SEED.timed, SEED.hits, SEED.start, best = agree, 1, B, odds
        elseif agree == SEED.timed then
            SEED.hits = SEED.hits + 1
        end
        B = B - P
    end
    SEED.chance = (SEED.cands - 1) * best
    if SEED.hits ~= 1 or SEED.chance > SEED.risk or SEED.timed * 3 < SEED.total * 2 then SEED.start = nil end
end

function SEED.Twins()
    for _, r in ipairs(ROUTES) do
        local s, twin = Timing(r), r.twin and BYKEY[r.twin]
        if twin and s and s.src ~= "seed" then
            local t = Timing(twin)
            if not t or (t.src == "seed" and abs(Wrap(t.e - s.e, twin.period)) > 0.05) then
                RealmTimings()[twin.key] = { e = s.e, q = max(2, s.q), at = s.at, src = "seed", by = "the other tram" }
                Changed(twin.key, "seed")
            end
        end
    end
end

local CLOCK = {
    wrap = CK.wrap or 4294967.296, lag = CK.lag or 1, tol = CK.tol or 2.5, BY = "the server clock", OLD = "the ship clock",
    kinds = {
        ship = { name = "ships", short = "ship", agree = 0, disagree = 0 },
        tram = { name = "trams", short = "tram", agree = 0, disagree = 0 },
    },
}
C.ServerClock = CLOCK
local function ClockKind(r) return CLOCK.kinds[r.kind == "tram" and "tram" or "ship"] end

function CLOCK.Start(t) return floor((t - CLOCK.lag) / CLOCK.wrap) * CLOCK.wrap end
function CLOCK.Offset(r, s) return Wrap(s.e - CLOCK.Start(s.at), r.period) end

function CLOCK.Check()
    for _, k in pairs(CLOCK.kinds) do k.sum, k.weight, k.agree, k.disagree = 0, 0, 0, 0 end
    for _, r in ipairs(ROUTES) do
        local s, k = Timing(r), ClockKind(r)
        if s and s.src ~= "seed" and not s.carried and s.q <= 1.5 then
            local d, unsure = CLOCK.Offset(r, s), r.clockq or 0
            if abs(d) <= CLOCK.tol + s.q + unsure then
                local w = 1 / (s.q * s.q + unsure * unsure + 0.1)
                k.sum, k.weight, k.agree = k.sum + d * w, k.weight + w, k.agree + 1
            else
                k.disagree = k.disagree + 1
            end
        end
    end
    for _, k in pairs(CLOCK.kinds) do
        k.fit = k.weight > 0 and k.sum / k.weight or 0
        k.on = not CLOCK.disabled and (k.disagree < 2 or k.agree > k.disagree)
    end
    CLOCK.on = CLOCK.kinds.ship.on
    return CLOCK.on
end

local function RealTiming(r)
    local s = r and Timing(r)
    return s and s.src ~= "seed" and s
end

function CLOCK.Run(now)
    local was, t = {}, RealmTimings()
    for key, k in pairs(CLOCK.kinds) do was[key] = k.on end
    CLOCK.Check()
    local start = CLOCK.Start(now)
    CLOCK.next = start + CLOCK.wrap + CLOCK.lag
    local changed, gone = {}, 0
    for _, r in ipairs(ROUTES) do
        local s, k = t[r.key], ClockKind(r)
        if not k.on then
            if s and s.src == "seed" and (s.by == CLOCK.BY or s.by == CLOCK.OLD) then
                t[r.key] = nil
                gone = gone + 1
                changed[#changed + 1] = r.key
            end
        elseif s and s.src ~= "seed" and CLOCK.Start(s.at) < start then
            -- seen before the counter last wrapped: the loop jumped with it
            s.e, s.at, s.carried = s.e + (start - CLOCK.Start(s.at)), start + CLOCK.lag + 1, true
            changed[#changed + 1] = r.key
        elseif (not s or s.src == "seed") and not RealTiming(BYKEY[r.twin]) then
            local e = now - ((now - start - k.fit) % r.period)
            if not s or s.by ~= CLOCK.BY or abs(Wrap(s.e - e, r.period)) > 0.05 then
                t[r.key] = { e = e, q = r.clockq or 2, at = now, src = "seed", by = CLOCK.BY }
                changed[#changed + 1] = r.key
            end
        end
    end
    for key, k in pairs(CLOCK.kinds) do
        if was[key] and not k.on and gone > 0 then
            Msg(format("some %s times looked wrong, so they were cleared. Ride one to set them.", k.short))
        end
    end
    for _, key in ipairs(changed) do Changed(key, "seed") end
    return CLOCK.on
end

function SEED.Run()
    SEED.Twins()
    if CLOCK.Run(Now()) then return end
    SEED.Solve()
    local db, realm = Store(), Realm()
    db.clockSeedStart = db.clockSeedStart or {}
    local last = db.clockSeedStart[realm]
    if SEED.start then
        db.clockSeedStart[realm] = SEED.start
        local added = 0
        for _, r in ipairs(ROUTES) do
            local s = Timing(r)
            if r.kind ~= "tram" and (not s or s.src == "seed") and Calibrate(r, SEED.start, 2, "seed") and not s then added = added + 1 end
        end
        if added > 0 then Msg(format("worked out %d more ship times.", added)) end
        return
    end
    -- the newest reading contradicts the clock the seeds came from: the server
    -- has probably restarted, so the worked-out timers go
    local base = SEED.base
    if last and base and abs(Wrap(base.s.e - last, base.r.period)) > base.s.q + 1.5 then
        db.clockSeedStart[realm] = nil
        local t, gone = RealmTimings(), {}
        for key, s in pairs(t) do
            if s.src == "seed" then t[key] = nil; gone[#gone + 1] = key end
        end
        if #gone > 0 then
            Msg("ship times moved, so the estimates were cleared. Ride a ship to set them.")
            for _, key in ipairs(gone) do Changed(key, "seed") end
        end
    end
end

-------------------------------------------------------------------------------
--  A small timer queue (in place of C_Timer.After)
-------------------------------------------------------------------------------
local queue = {}
local function After(sec, fn) queue[#queue + 1] = { at = GameTime() + sec, fn = fn } end
local function RunQueue()
    local t = GameTime()
    for i = #queue, 1, -1 do
        local q = queue[i]
        if t >= q.at then table.remove(queue, i); pcall(q.fn) end
    end
end

-------------------------------------------------------------------------------
--  Sharing (Tripview COMM), all automatic. TransitDB.clockShare = false stops it.
-------------------------------------------------------------------------------
local COMM = { due = {}, lastSent = {}, lastQuery = 0, lastAsk = 0, lastYell = {}, heard = {}, sent = 0, got = 0 }
C.comm = COMM
local function Sharing() return Store().clockShare ~= false end

function COMM.Channels(send)
    if Call(IsInGuild) then send("GUILD") end
    if Call(IsInRaid) then send("RAID")
    elseif Call(IsInGroup) then send("PARTY") end
end

function COMM.Send(text, only)
    if not (Sharing() and C_ChatInfo and type(C_ChatInfo.SendAddonMessage) == "function") then return end
    local send = function(chan)
        if pcall(C_ChatInfo.SendAddonMessage, PREFIX, text, chan) then COMM.sent = COMM.sent + 1 end
    end
    if only then send(only) else COMM.Channels(send) end
end

function COMM.SendTiming(r, force, only, relay)
    local s = Timing(r)
    if not s or s.src == "seed" or s.carried or (s.src == "share" and not relay) then return end
    local now = Now()
    local id = r.key .. (only or "")
    if not force and now - (COMM.lastSent[id] or 0) < 60 then return end
    COMM.lastSent[id] = now
    local how = (s.src == "ride" and "r") or (s.src == "dock" and "d") or "s"
    COMM.Send(format("S|%s|%.2f|%.1f|%d|%s", r.key, s.e, s.q, floor(s.at), how), only)
end

function COMM.Wanted(now)
    local keys = {}
    for _, r in ipairs(ROUTES) do
        local s = Timing(r)
        if not s or s.src == "seed" or now - s.at > STALE then keys[#keys + 1] = r.key end
    end
    return keys
end

function COMM.Query(soon)
    local now = Now()
    if now - COMM.lastQuery < (soon and 120 or 600) then return end
    local keys = COMM.Wanted(now)
    if #keys == 0 then return end
    COMM.lastQuery = now
    COMM.Send("Q|" .. table.concat(keys, ","))
end

function COMM.Dock(near, now)
    if not Sharing() or #near == 0 then return end
    local want, seen = {}, {}
    for _, n in ipairs(near) do
        local s = Timing(n.r)
        if not s or s.src == "seed" or now - s.at > STALE then
            if not seen[n.r.key] then
                seen[n.r.key] = true
                want[#want + 1] = n.r.key
            end
        elseif (s.src == "ride" or s.src == "dock") and now - (COMM.lastYell[n.r.key] or 0) >= 300 then
            COMM.lastYell[n.r.key] = now
            COMM.SendTiming(n.r, true, "YELL")
        end
    end
    if #want > 0 then
        if now - COMM.lastAsk >= 120 then
            COMM.lastAsk = now
            COMM.Send("Q|" .. table.concat(want, ","), "YELL")
        end
        COMM.Query(true)
    end
end

function COMM.Later(r) COMM.due[r.key] = Now() + 20 end

function COMM.Tick(now)
    for key, when in pairs(COMM.due) do
        if now >= when then
            COMM.due[key] = nil
            if BYKEY[key] then COMM.SendTiming(BYKEY[key]) end
        end
    end
    COMM.Query()
end

function COMM.Reply(chan, list)
    local yell = (chan == "YELL")
    local now = Now()
    local delay = 1 + math.random() * 4
    for _, r in ipairs(list or ROUTES) do
        local s = Timing(r)
        local id = r.key .. (yell and "YELL" or "")
        if s and s.src ~= "seed" and now - s.at < STALE and (s.src ~= "share" or not yell)
            and now - (COMM.lastSent[id] or 0) >= 30 then
            delay = delay + 0.3
            After(delay, function()
                if (COMM.heard[r.key] or 0) > now then return end      -- answered since we were asked
                COMM.SendTiming(r, true, yell and "YELL" or nil, true)
            end)
        end
    end
end

function COMM.Receive(prefix, text, chan, sender)
    if Plain(prefix) ~= PREFIX then return end
    text, chan, sender = Plain(text), Plain(chan), Plain(sender)
    if type(text) ~= "string" then return end
    local who = sender
    if type(sender) == "string" and Ambiguate then who = Call(Ambiguate, sender, "short") or sender end
    if who and who == Call(UnitName, "player") then return end
    if text == "Q" or text:sub(1, 2) == "Q|" then
        if not Sharing() then return end
        local list
        if text ~= "Q" then
            list = {}
            for key in text:sub(3):gmatch("[%w_]+") do
                if BYKEY[key] then list[#list + 1] = BYKEY[key] end
            end
        end
        COMM.Reply(chan, list)
        return
    end
    local key, e, q, at = text:match("^S|([%w_]+)|([%d%.]+)|([%d%.]+)|(%d+)|%a$")
    local r = key and BYKEY[key]
    e, q, at = tonumber(e), tonumber(q), tonumber(at)
    if not r or not e or not q or not at then return end
    local now = Now()
    COMM.heard[key] = now
    COMM.got = COMM.got + 1
    if at > now + 120 or now - at > 7 * 86400 or q > 30 then return end
    Calibrate(r, e, max(q, 1), "share", who, at)
end
C.Receive = COMM.Receive

-------------------------------------------------------------------------------
--  Riding (Tripview RIDE): while a ship carries you, your position moves
--  although you do not; the last 8 s are fitted against every route nearby.
-------------------------------------------------------------------------------
local RIDE = { size = 48, n = 0, head = 0, map = nil, t = {}, x = {}, y = {}, still = {}, group = {} }
local WIN = { n = 0, t = {}, x = {}, y = {} }
C.ride = RIDE

local function SelfMoving()
    if type(IsPlayerMoving) == "function" then
        if Call(IsPlayerMoving) then return true end
    elseif type(GetUnitSpeed) == "function" then
        local s = Call(GetUnitSpeed, "player")
        if type(s) == "number" and s > 0.1 then return true end
    end
    if type(IsFalling) == "function" and Call(IsFalling) then return true end
    return false
end

local function Push(buf, map, x, y, still)
    if map ~= buf.map then
        buf.map = map
        buf.n = 0
    end
    local h = buf.head % buf.size + 1
    buf.head = h
    buf.t[h], buf.x[h], buf.y[h], buf.still[h] = GameTime(), x, y, still
    if buf.n < buf.size then buf.n = buf.n + 1 end
end

local function UnitPos(unit)
    local x, y, _, map = Call(UnitPosition, unit)
    if type(x) ~= "number" or type(y) ~= "number" or map == nil then return nil end
    return map, x, y
end

function RIDE.SampleGroup()
    local raid = Call(IsInRaid)
    local count = 0
    if raid then count = Call(GetNumGroupMembers) or 0
    elseif Call(IsInGroup) then count = Call(GetNumSubgroupMembers) or 0 end
    if type(count) ~= "number" then count = 0 end
    local me = Call(UnitName, "player")
    local seen = {}
    for i = 1, count do
        local unit = (raid and "raid" or "party") .. i
        local name = Call(UnitName, unit)
        if name and name ~= me then
            seen[unit] = true
            local buf = RIDE.group[unit]
            if not buf or buf.name ~= name then
                buf = { size = 48, n = 0, head = 0, t = {}, x = {}, y = {}, still = {}, name = name }
                RIDE.group[unit] = buf
            end
            local map, x, y = UnitPos(unit)
            if not map or Call(UnitOnTaxi, unit) then
                buf.n = 0
            else
                local speed = Call(GetUnitSpeed, unit)
                Push(buf, map, x, y, not (type(speed) == "number" and speed > 0.1))
            end
        end
    end
    for unit in pairs(RIDE.group) do
        if not seen[unit] then RIDE.group[unit] = nil end
    end
end

function RIDE.Sample()
    local carried = Call(UnitOnTaxi, "player") or Call(UnitInVehicle, "player")
    local map, x, y = S.PlayerPos()
    if carried or not map then
        RIDE.n = 0
    else
        Push(RIDE, map, x, y, not SelfMoving())
    end
    RIDE.SampleGroup()
end

local function FillWindow(span, buf)
    local size, head = buf.size, buf.head
    if buf.n < 12 then return false end
    local tNew, c, k = buf.t[head], 0, head
    while c < buf.n and tNew - buf.t[k] <= span do
        if not buf.still[k] then return false end
        c = c + 1
        k = (k - 2) % size + 1
    end
    if c < 12 then return false end
    k = (head - c) % size + 1
    for i = 1, c do
        WIN.t[i], WIN.x[i], WIN.y[i] = buf.t[k], buf.x[k], buf.y[k]
        k = k % size + 1
    end
    WIN.n = c
    return true
end

-- Mean squared misfit (yd^2) if route r's ship was at loop time tau at the
-- newest sample; a fixed deck offset (a yd ahead, b aside) is solved per tau.
local function Misfit(r, tau, map)
    local n = WIN.n
    local tn = WIN.t[n]
    local sa, sb, sd = 0, 0, 0
    for k = 1, n do
        local m, mx, my, hx, hy = PosAt(r, tau - (tn - WIN.t[k]))
        if m ~= map then return nil end
        local dx, dy = WIN.x[k] - mx, WIN.y[k] - my
        sa = sa + dx * hx + dy * hy
        sb = sb + dy * hx - dx * hy
        sd = sd + dx * dx + dy * dy
    end
    local A, B = sa / n, sb / n
    local a, b = max(-35, min(35, A)), max(-15, min(15, B))
    return sd / n - 2 * a * A - 2 * b * B + a * a + b * b + 0.002 * (a * a + b * b)
end

local function FitStretch(r, a, b, map)
    local bestM, bestTau
    local tau, hi = a * r.step - 3, b * r.step + 3
    while tau <= hi do
        local m = Misfit(r, tau, map)
        if m and (not bestM or m < bestM) then bestM, bestTau = m, tau end
        tau = tau + 0.5
    end
    if not bestM then return nil end
    local center = bestTau
    for k = -10, 10 do
        local m = Misfit(r, center + k * 0.05, map)
        if m and m < bestM then bestM, bestTau = m, center + k * 0.05 end
    end
    local lim, w1, w2 = bestM + 6, 0, 0
    for k = 1, 40 do
        local m = Misfit(r, bestTau - k * 0.25, map)
        if not m or m > lim then break end
        w1 = k * 0.25
    end
    for k = 1, 40 do
        local m = Misfit(r, bestTau + k * 0.25, map)
        if not m or m > lim then break end
        w2 = k * 0.25
    end
    return bestTau, bestM, max(r.kind == "tram" and 0.75 or 0.3, (w1 + w2) / 2 + 0.1)
end

function RIDE.Evaluate(buf)
    buf = buf or RIDE
    if not FillWindow(8, buf) then return end
    local n, map = WIN.n, buf.map
    local px, py = WIN.x[n], WIN.y[n]
    local mx, my = px - WIN.x[1], py - WIN.y[1]
    if mx * mx + my * my < 36 then return end              -- not being carried anywhere
    if buf ~= RIDE and mx * mx + my * my < 14400 then return end   -- others: faster than 15 yd/s only
    local best, second
    for _, r in ipairs(ROUTES) do
        local b = r.box[map]
        if b and px > b[1] - 80 and px < b[2] + 80 and py > b[3] - 80 and py < b[4] + 80 then
            Prep(r)
            local s = 0
            while s < r.n do
                local dx, dy = r.x[s + 1] - px, r.y[s + 1] - py
                if r.m[s + 1] == map and dx * dx + dy * dy < 6400 then
                    local a = s
                    while s + 1 < r.n and r.m[s + 2] == map do
                        local ex, ey = r.x[s + 2] - px, r.y[s + 2] - py
                        if ex * ex + ey * ey >= 6400 then break end
                        s = s + 1
                    end
                    local tau, m, q = FitStretch(r, a, s, map)
                    if tau then
                        local fit = { r = r, tau = tau, m = m, q = q }
                        if not best or m < best.m then
                            if best and best.r ~= r then second = best end
                            best = fit
                        elseif best.r ~= r and (not second or m < second.m) then
                            second = fit
                        end
                    end
                end
                s = s + 1
            end
        end
    end
    buf.last, buf.lastAt = best, GameTime()
    if not best or best.m > 36 or best.q > 6 then return end
    if second and second.m < best.m * 2 + 9 then return end    -- two routes fit: wait
    local e = (WIN.t[n] + (Now() - GameTime())) - best.tau
    Calibrate(best.r, e, best.q, "ride", buf.name)
    COMM.Later(best.r)
end

local function NearbyDocks(map, x, y)
    local out = {}
    if not map then return out end
    for _, r in ipairs(ROUTES) do
        for k, d in ipairs(r.docks) do
            if d.map == map and d.x then
                local dx, dy = d.x - x, d.y - y
                local dist = sqrt(dx * dx + dy * dy)
                if dist <= NEAR then out[#out + 1] = { r = r, k = k, dist = dist } end
            end
        end
    end
    table.sort(out, function(a, b) return a.dist < b.dist end)
    return out
end

-------------------------------------------------------------------------------
--  One-time import of what AzerothTripview learned (better entries only)
-------------------------------------------------------------------------------
local function ImportTripview()
    local db = AzerothTripviewDB
    if type(db) ~= "table" or type(db.sync) ~= "table" then return 0 end
    local sync = db.sync[Realm()]
    if type(sync) ~= "table" then return 0 end
    local n = 0
    for key, s in pairs(sync) do
        local r = BYKEY[key]
        if r and type(s) == "table" and s.src ~= "seed" and WS.Num(s.e) and WS.Num(s.q) and WS.Num(s.at) then
            local by = type(s.by) == "string" and s.by or nil
            if Calibrate(r, s.e, s.q, tostring(s.src or "share"), by, s.at) then
                n = n + 1
                if s.carried then RealmTimings()[key].carried = true end
            end
        end
    end
    return n
end

-------------------------------------------------------------------------------
--  API
-------------------------------------------------------------------------------
local function Acc(r, s, now)
    local loops = (now - s.at) / r.period
    if loops < 0 then loops = 0 end
    return s.q + loops * 0.0005
end

local function Refresh()
    if SEED.dirty and C.ready then SEED.dirty = false; SEED.Run() end
end

function C.Epochs(now)
    now = now or Now()
    Refresh()
    local out, n, srcs = {}, 0, {}
    local t = RealmTimings()
    for _, r in ipairs(ROUTES) do
        local s = t[r.key]
        if s and WS.Num(s.e) then
            out[r.key] = { e = s.e, acc = Acc(r, s, now), src = s.src }
            n = n + 1
            srcs[s.src or "?"] = (srcs[s.src or "?"] or 0) + 1
        end
    end
    if n == 0 then return out, 0, "no readings yet (waits are estimated)" end
    local parts = {}
    for k, v in pairs(srcs) do parts[#parts + 1] = k .. " " .. v end
    table.sort(parts)
    return out, n, n .. " routes (" .. table.concat(parts, ", ") .. ")"
end

function C.Reading(key)
    local r = BYKEY[key]
    local s = r and RealmTimings()[key]
    if not s then return nil end
    return { e = s.e, q = s.q, acc = Acc(r, s, Now()), src = s.src, at = s.at, by = s.by, carried = s.carried }
end

function C.Board(now)
    now = now or Now()
    Refresh()
    local rows, t = {}, RealmTimings()
    for _, r in ipairs(ROUTES) do
        local s = t[r.key]
        local P = r.period
        local c = s and WS.Num(s.e) and (now - s.e) % P
        local at = c and StateAt(r, c)
        local acc = s and c and Acc(r, s, now) or nil
        for k, d in ipairs(r.docks) do
            local nd = r.docks[k % #r.docks + 1]
            rows[#rows + 1] = {
                route = r.key, kind = r.kind, vessel = r.vessel, from = d.place, to = nd.place, fromHub = d.hub,
                map = d.hubMap or d.map, x = d.hubX or d.x, y = d.hubY or d.y,
                departsIn = c and (d.depart - c) % P or P / 2, docked = (at == k),
                period = P, acc = acc, src = c and s.src or nil, estimated = not c, faction = r.faction,
            }
        end
    end
    table.sort(rows, function(a, b)
        if a.departsIn ~= b.departsIn then return a.departsIn < b.departsIn end
        if a.route ~= b.route then return a.route < b.route end
        return a.fromHub < b.fromHub
    end)
    return rows
end

function C.Status()
    local _, n, note = C.Epochs(Now())
    local k = CLOCK.kinds
    local function kind(x) return x.on == nil and "?" or (x.on and "on" or "off") .. format(" %d/%d", x.agree or 0, x.disagree or 0) end
    return format("%s; server clock ships %s, trams %s; sharing %s (%d sent, %d heard)", n > 0 and note or "no readings",
        kind(k.ship), kind(k.tram), Sharing() and "on" or "off", COMM.sent, COMM.got)
end

-- for tests and /transit debugging
C._seed = SEED
C._comm = COMM
C._ride = RIDE
C._import = ImportTripview
function C.Tick(now) -- the once-a-second work
    now = now or Now()
    RIDE.Evaluate()
    for _, buf in pairs(RIDE.group) do RIDE.Evaluate(buf) end
    local map, x, y = S.PlayerPos()
    local near = NearbyDocks(map, x, y)
    COMM.Tick(now)
    COMM.Dock(near, now)
    if CLOCK.next and now >= CLOCK.next then SEED.dirty = true end
    Refresh()
end

-------------------------------------------------------------------------------
--  Driver: its own frame (ride samples 4 times a second, the rest once a second)
-------------------------------------------------------------------------------
local frame = CreateFrame and CreateFrame("Frame")
local beat = { sample = 0, slow = 0 }
local function OnUpdate(_, elapsed)
    elapsed = type(elapsed) == "number" and elapsed or 0
    RunQueue()
    beat.sample = beat.sample + elapsed
    if beat.sample >= 0.25 then
        beat.sample = 0
        local ok, err = pcall(RIDE.Sample)
        if not ok then WS.failures["Clock.Sample"] = WS.failures["Clock.Sample"] or tostring(err) end
    end
    beat.slow = beat.slow + elapsed
    if beat.slow >= 1 then
        beat.slow = 0
        local ok, err = pcall(C.Tick)
        if not ok then WS.failures["Clock.Tick"] = WS.failures["Clock.Tick"] or tostring(err) end
    end
end

local function Register(event)
    if frame then pcall(frame.RegisterEvent, frame, event) end
end

local function OnEvent(_, event, a1, ...)
    if event == "PLAYER_LOGIN" then
        if C.ready then return end
        C.ready = true
        Store()
        C.imported = ImportTripview()
        if C_ChatInfo and type(C_ChatInfo.RegisterAddonMessagePrefix) == "function" then
            pcall(C_ChatInfo.RegisterAddonMessagePrefix, PREFIX)
        end
        Register("CHAT_MSG_ADDON")
        Register("PLAYER_ENTERING_WORLD")
        Register("GROUP_JOINED")
        SEED.dirty = true
        Refresh()
        After(25, function() COMM.Query() end)
        if frame then frame:SetScript("OnUpdate", OnUpdate) end
    elseif event == "CHAT_MSG_ADDON" then
        pcall(COMM.Receive, a1, ...)
    elseif event == "PLAYER_ENTERING_WORLD" then
        RIDE.n = 0
    elseif event == "GROUP_JOINED" then
        After(5, function() COMM.Query() end)
    end
end

if frame then
    frame:SetScript("OnEvent", OnEvent)
    frame:RegisterEvent("PLAYER_LOGIN")
end
