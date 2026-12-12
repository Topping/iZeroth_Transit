-------------------------------------------------------------------------------
--  Transit Core/Main.lua - glue: the trip being followed (WS.Nav: plan,
--  estimate, follow, stop, re-plan, multi-stop pause / step), events and the
--  per-frame driver. Slash commands live in Core/Commands.lua; presentation in
--  UI/*. Planning runs in Core/Jobs.lua coroutines; every planner ctx is built
--  by Nav.PlanCtx so bans, options and terrain costs never drift between callers.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local State, Router, Spirit, Jobs, MR = WS.State, WS.Router, WS.Spirit, WS.Jobs, WS.MultiRoute
local Print = WS.Print
local floor = math.floor

local REPLAN_EVERY, OFF_PATH, ARRIVE_YARDS = 30, 60, 15
local Nav = {}
WS.Nav = Nav
WS.UI = WS.UI or {}     -- filled by UI/*.lua (TogglePalette, ToggleGallery)
local cur          -- the trip: { dest, res = {best}, plan, sel, ctx, side, bans, lastPlan, polys, fromCommand, claimedBy }
local said = {}    -- one-time messages
local delayed = {} -- { at, fn }
local settingsSeq, settingsPending = 0, false   -- settingsPending: a settings re-optimise not yet announced
WS.timing = {}

local function clock() return debugprofilestop and debugprofilestop() or 0 end
local function hyp(ax, ay, bx, by) local dx, dy = ax - bx, ay - by; return math.sqrt(dx * dx + dy * dy) end
local function now() return GetTime and GetTime() or 0 end
local function after(sec, fn) delayed[#delayed + 1] = { at = now() + sec, fn = fn } end
local function once(key, msg) if not said[key] then said[key] = true; Print(msg) end end
local function copyArray(arr)
    local o = {}
    if not arr then return o end
    for i = 1, #arr do o[i] = arr[i] end
    return o
end
local function sameDest(a, b)
    if a == b then return true end
    if not a or not b then return false end
    if a.key and b.key then return a.key == b.key end
    return a.map == b.map and a.x == b.x and a.y == b.y and a.name == b.name
end
local function routed(leg) return leg ~= nil and (leg.res ~= nil or leg.it ~= nil) end
local function failure(key, err)
    if not WS.failures[key] then WS.failures[key] = tostring(err); Print("|cffff6060error|r in " .. key .. ": " .. tostring(err)) end
end

-------------------------------------------------------------------------------
--  Settings (TransitDB.ui) and listeners
-------------------------------------------------------------------------------
-- The one declarative list of user switches (TransitDB.ui). Drives the defaults below, the
-- standalone RouteSheet settings popover and the iZeroth phone Settings page, so they never drift.
--   key: TransitDB.ui field; label: switch text; default: value when unset;
--   replan: flipping it changes routes (calls Nav.SettingsChanged); group: route | smart | display | privacy.
-- Order is part of the contract: the phone app's settings[1] is "Use hearthstone".
Nav.SETTINGS = {
    { key = "useHearth",          label = "Use hearthstone",                default = true, replan = true,  group = "route" },
    { key = "useTeleports",       label = "Use class teleports",            default = true, replan = true,  group = "route" },
    { key = "minimapRoute",       label = "Route on the minimap",           default = true, replan = false, group = "display" },
    { key = "corpseRoute",        label = "Route to corpse when dead",      default = true, replan = false, group = "route" },
    { key = "allowFriendLoc",     label = "Allow friend location requests", default = true, replan = false, group = "privacy" },
    { key = "preferRoads",        label = "Prefer roads",                   default = true, replan = true,  group = "smart" },   -- ground paths favour roads
    { key = "allowDropShortcuts", label = "Safe ledge shortcuts",           default = true, replan = true,  group = "smart" },   -- ground paths may take safe ledge drops
    { key = "allowSplitFlights",  label = "Suggest land & re-book flights", default = true, replan = true,  group = "smart" },   -- highlight faster land-and-rebook flights
    { key = "adHocFlightPill",    label = "Flight pill outside a trip",     default = true, replan = false, group = "display" }, -- pill on flights that are not part of a trip
    { key = "sounds",             label = "Sound cues",                     default = true, replan = false, group = "display" }, -- subtle audio cues on arrival and dock departure
}
function Nav.Settings()
    local db = State.DB()
    if type(db.ui) ~= "table" then db.ui = {} end
    local s = db.ui
    for _, d in ipairs(Nav.SETTINGS) do
        if s[d.key] == nil then s[d.key] = d.default end
    end
    return s
end
-- write one switch; route-changing switches re-plan the trip (and forget cached terrain)
function Nav.SetSetting(key, v)
    Nav.Settings()[key] = v
    for _, d in ipairs(Nav.SETTINGS) do
        if d.key == key then
            if d.replan then Nav.SettingsChanged() end
            return
        end
    end
end
-- the settings as router bans (nil when nothing is switched off); a ghost only walks
function Nav.SettingBans(dest)
    if dest and dest.corpse then
        return Router.MergeBans(nil, { "fly", "boat", "zeppelin", "tram", "portal", "hearth", "teleport" }, nil)
    end
    local s = Nav.Settings()
    local modes = {}
    if not s.useHearth then modes[#modes + 1] = "hearth" end
    if not s.useTeleports then modes[#modes + 1] = "teleport" end
    if #modes == 0 then return nil end
    return Router.MergeBans(nil, modes, nil)
end

local subs = {}
function Nav.On(fn) subs[#subs + 1] = fn end
local function notify(ev, ...)
    for _, fn in ipairs(subs) do
        local ok, err = pcall(fn, ev, ...)
        if not ok then
            local k = "listener " .. ev
            if not WS.failures[k] then WS.failures[k] = tostring(err); Print("|cffff6060error|r in " .. k .. ": " .. tostring(err)) end
        end
    end
end
Nav.Notify = notify

-------------------------------------------------------------------------------
--  Ownership (D4-A): a surface that drives a trip itself (the RouteSheet editing a
--  multi-stop trip) claims it; Core then leaves its re-optimisation to that owner.
-------------------------------------------------------------------------------
function Nav.Claim(trip, owner)
    if not trip then return nil end
    trip.claimedBy = owner or true
    return trip
end
-- owner = nil releases any claim; otherwise only the owner's own
function Nav.Release(trip, owner)
    if trip and (owner == nil or trip.claimedBy == owner) then trip.claimedBy = nil end
end
function Nav.IsClaimed(trip)
    return trip ~= nil and trip.claimedBy ~= nil
end

-------------------------------------------------------------------------------
--  The trip
-------------------------------------------------------------------------------
function Nav.Trip() return cur end

-- the leg running at time t (State.Now() base) -> leg, next leg, index
function Nav.CurrentLeg(it, t)
    if not it then return nil end
    local legs = it.legs
    for i, l in ipairs(legs) do if l.arrive > t then return l, legs[i + 1], i end end
    return nil
end

-------------------------------------------------------------------------------
--  Boarding: is the player on the vessel of a boat / zeppelin / tram leg?
--  The answer is kept per leg on the trip (cur.boarding = { route, dep, near, aboard }), so a
--  ride survives the continent change (PLAYER_ENTERING_WORLD fires well before the arrival
--  dock) and a missed vessel is told apart from a ride that has only just left the dock.
-------------------------------------------------------------------------------
local TRANSPORT = { boat = true, zeppelin = true, tram = true }
local NEAR_DOCK, OFF_DOCK, LIVE_NEAR, LIVE_FAR, PATH_NEAR = 50, 75, 65, 150, 70
local VOYAGE_TAIL, DEVIATION = 45, 120
local function legDep(l) return l.depart + (l.wait or 0) end
local function legPoint(p) return p.px or p.x, p.py or p.y end

-- the per-leg latch (a new one when the trip's leg is another vessel run)
local function boardingOf(leg, dep)
    local b = cur and cur.boarding
    if b and b.route == leg.route and math.abs(b.dep - dep) <= VOYAGE_TAIL then return b end
    b = { route = leg.route, dep = dep }
    if cur then cur.boarding = b end
    return b
end

-- the calibrated live position of the leg's vessel on `map`, or nil
local function liveVesselPos(leg, map, t)
    local C = WS.Clock
    if not (C and C.LiveVessels and leg.route) then return nil end
    local ok, list = pcall(C.LiveVessels, t, map)
    if not ok or type(list) ~= "table" then return nil end
    for _, v in ipairs(list) do
        if v.key == leg.route and v.calibrated and v.map == map then return v.x, v.y end
    end
    return nil
end

local function segDist(px, py, ax, ay, bx, by)
    local dx, dy = bx - ax, by - ay
    local len2 = dx * dx + dy * dy
    local f = len2 > 0 and ((px - ax) * dx + (py - ay) * dy) / len2 or 0
    if f < 0 then f = 0 elseif f > 1 then f = 1 end
    return hyp(px, py, ax + dx * f, ay + dy * f)
end

-- yards from (x, y) to the vessel's dock-to-dock voyage on `map` (DB2 trajectory), or nil
local function voyageDist(b, leg, map, x, y)
    local C = WS.Clock
    if not (C and C.SegmentPolyline and leg.route) then return nil end
    b.paths = b.paths or {}
    local subs = b.paths[map]
    if subs == nil then
        local ok, r = pcall(C.SegmentPolyline, leg.route, map, leg.from, leg.to)
        subs = (ok and type(r) == "table") and r or false
        b.paths[map] = subs
    end
    if not subs then return nil end
    local best
    for _, poly in ipairs(subs) do
        for i = 2, #poly do
            local d = segDist(x, y, poly[i - 1].x, poly[i - 1].y, poly[i].x, poly[i].y)
            if not best or d < best then best = d end
        end
    end
    return best
end

-- Nav.IsAboardVessel(leg, pos, t): true while the player rides the vessel of transport `leg`.
--   pos  { map, x, y } (default: the player now);  t  State.Now() base (default: now)
-- Sticky once decided by strong evidence: the player was at the dock and has moved off it along
-- the voyage path (or with the calibrated live vessel, or is mid-voyage on the arrival map).
-- Standing next to a docked vessel counts only while the calibrated live vessel is within reach.
function Nav.IsAboardVessel(leg, pos, t)
    if not (leg and TRANSPORT[leg.mode] and leg.from and leg.to and leg.depart and leg.arrive) then return false end
    t = t or State.Now()
    if t > leg.arrive + VOYAGE_TAIL then return false end
    local dep = legDep(leg)
    local b = boardingOf(leg, dep)
    local map, x, y
    if pos then map, x, y = pos.map, pos.x, pos.y else map, x, y = State.PlayerPos() end
    local fx, fy = legPoint(leg.from)
    local tx, ty = legPoint(leg.to)
    local dFrom = (map and x and y and map == leg.from.map) and hyp(x, y, fx, fy) or nil
    local dTo = (map and x and y and map == leg.to.map) and hyp(x, y, tx, ty) or nil
    -- an uncalibrated voyage carries P/2 of phantom wait in leg.arrive; landing at leg.to ends it at once
    if leg.estimatedWait and b.aboard and dTo and dTo <= 25 and (not dFrom or dFrom > OFF_DOCK) then
        return false
    end
    if b.aboard then return true end
    local approach = math.min(leg.depart, dep) - 60
    if not (map and x and y) or t < approach then return false end

    local nearEnd = leg.estimatedWait and leg.arrive or (dep + 15)
    if dFrom and dFrom <= NEAR_DOCK and t <= nearEnd then b.near = true end

    local function latch()
        b.aboard = true
        if cur then
            cur.aboardRoute = leg.route
            cur._transitDone = true
            if cur.bans and cur.bans.keys then cur.bans.keys.pureground = nil end
        end
        return true
    end
    local lx, ly = liveVesselPos(leg, map, t)
    local dLive = lx and hyp(x, y, lx, ly) or nil
    local crossMap = leg.from.map ~= leg.to.map
    local crossStart = leg.estimatedWait and (leg.depart - 15) or (dep - 15)
    -- mid-voyage on the arrival continent (the world changes 40-80 s before the dock)
    if crossMap and map == leg.to.map and t >= crossStart then
        if dTo and dTo > ARRIVE_YARDS then return latch() end
    end
    local earliest = leg.estimatedWait and (leg.depart - 15) or (dep - 2)
    if t < earliest then return false end
    -- calibrated live vessel on this map: far away means we are not on it; moving off the dock with us latches
    if dLive then
        if dLive > LIVE_FAR then return false end
        if dLive <= LIVE_NEAR then
            if map ~= leg.from.map or hyp(lx, ly, fx, fy) > 120 then return latch() end
            return true
        end
        return false
    end
    -- uncalibrated (no live vessel position on this map): require moving off the dock along the voyage path
    local dPath = (not dFrom or dFrom > OFF_DOCK) and voyageDist(b, leg, map, x, y) or nil
    if b.near and dFrom and dFrom > OFF_DOCK and (dPath == nil or dPath <= PATH_NEAR) then return latch() end
    if leg.mode == "boat" and (not dFrom or dFrom > OFF_DOCK) and dPath and dPath <= PATH_NEAR then return latch() end
    return false
end

-- the transport leg running at st, including a 20 s arrival grace on a final vessel leg running late
local function activeTransportLeg(it, st)
    local l = Nav.CurrentLeg(it, st)
    if l then return TRANSPORT[l.mode] and l or nil, true end
    local legs = it and it.legs
    local last = legs and legs[#legs]
    if last and TRANSPORT[last.mode] and st < last.arrive + 20 then return last, false end
    return nil, false
end

-- the vessel of `leg` left and the player never reached it (on the departure map)
local function missedVessel(leg, map, x, y, t)
    if leg.estimatedWait or not TRANSPORT[leg.mode] or map ~= leg.from.map then return false end
    local dep = legDep(leg)
    if t <= dep + 8 then return false end
    local b = boardingOf(leg, dep)
    if b.aboard then return false end
    local lx, ly = liveVesselPos(leg, map, t)
    if lx then return hyp(x, y, lx, ly) > LIVE_FAR end    -- a calibrated vessel is far away and we are not on it
    if not b.near then return true end                    -- never within reach of the dock
    local fx, fy = legPoint(leg.from)
    return t > dep + VOYAGE_TAIL and hyp(x, y, fx, fy) <= OFF_DOCK   -- still on the dock long after
end

local function startSpirit(res, side)
    -- the spirit leads along the first ground leg on the player's map; otherwise it steps aside
    local Terrain = WS.Terrain
    if not (res and res.best and res.best.legs) then
        if Terrain then Terrain.Forget() end
        Spirit.Stop()
        return false
    end
    local map, px, py = State.PlayerPos()
    local l = res.best.legs[1]
    if l and (l.mode == "walk" or l.mode == "ride") and l.from.map == map then
        -- a terrain path to this leg's end that still fits is kept as it is
        if Terrain and Spirit.IsActive() and Terrain.Fits(map, l.to.x, l.to.y, Spirit.offPath) then return true end
        local pts = Router.LegPolyline(TransitGraph, side, l)
        local started = pts and #pts >= 2 and Spirit.Start(pts, map)
        if Terrain and px then
            local trip = cur
            Terrain.Lead(map, px, py, l.to.x, l.to.y, function(tpts)
                if cur == trip and cur ~= nil then
                    Spirit.Start(tpts, map)
                    if trip.polys then trip.polys[1] = tpts; notify("polys", trip) end
                end
            end, { ghost = (cur and cur.dest and cur.dest.corpse) and true or nil })
        end
        if started then return true end
    end
    if Terrain then Terrain.Forget() end
    Spirit.Stop()
    return false
end

-- DB2 sea / air trajectories of an itinerary's boat / zeppelin / tram legs:
-- { [leg index] = { [mapId] = { subPolyline, ... } } } or nil. Kept apart from the ground
-- polylines (polys[li] stays walk / ride / fly only).
local function transportPolys(legs)
    local C = WS.Clock
    if not (C and C.SegmentPolyline) then return nil end
    local out
    for i, l in ipairs(legs) do
        if TRANSPORT[l.mode] and l.route and l.from and l.to then
            local byMap
            for _, m in ipairs({ l.from.map, l.to.map }) do
                if m ~= nil and not (byMap and byMap[m]) then
                    local ok, subs = pcall(C.SegmentPolyline, l.route, m, l.from, l.to)
                    if ok and type(subs) == "table" and #subs > 0 then
                        byMap = byMap or {}
                        byMap[m] = subs
                    end
                end
            end
            if byMap then out = out or {}; out[i] = byMap end
        end
    end
    return out
end

-- polylines of the trip's ground legs for the world map (background)
local function computePolys(trip)
    Jobs.CancelBackground("poly")
    Jobs.Background("map polylines", function()
        local polys = {}
        local activeLegs = (trip.res and trip.res.best and trip.res.best.legs) or {}
        for i, l in ipairs(activeLegs) do
            if (l.mode == "walk" or l.mode == "ride") and l.parts then polys[i] = Router.LegPolyline(TransitGraph, trip.side, l)
            elseif l.mode == "fly" and l.hops and WS.Flight then polys[i] = WS.Flight.Polyline(l.hops) end
        end
        if cur ~= trip then return end
        polys.transport = transportPolys(activeLegs)
        trip.polys = polys
        -- over real terrain where the walking router has the map: the first leg takes the
        -- path being followed, the later legs (between fixed points) are found once and kept
        local T = WS.Terrain
        if T then
            for i, l in ipairs(activeLegs) do
                if (l.mode == "walk" or l.mode == "ride") and l.from.map == l.to.map then
                    if i == 1 then
                        local led = T.LedPath(l.to.map, l.to.x, l.to.y)
                        if led then polys[1] = led end
                    else
                        pcall(T.PathAsync, l.from.map, l.from.x, l.from.y, l.to.x, l.to.y, function(pts)
                            if cur == trip and trip.polys == polys then polys[i] = pts; notify("polys", trip) end
                        end)
                    end
                end
            end
        end
        if trip.stops and trip.multi and trip.multi.legs then
            local byStop = trip.polysByStop or {}
            local legRefs = trip._polyLegs or {}
            local idx = trip.stopIdx or 1
            byStop[idx] = polys
            legRefs[idx] = trip.multi.legs[idx]
            for k = 1, #trip.multi.legs do
                if k ~= idx then
                    local mleg = trip.multi.legs[k]
                    if byStop[k] == nil or legRefs[k] ~= mleg then
                        local sp = {}
                        local mlegs = (mleg and mleg.it and mleg.it.legs) or {}
                        for j, ml in ipairs(mlegs) do
                            if (ml.mode == "walk" or ml.mode == "ride") and ml.parts then
                                sp[j] = Router.LegPolyline(TransitGraph, trip.side, ml)
                            elseif ml.mode == "fly" and ml.hops and WS.Flight then
                                sp[j] = WS.Flight.Polyline(ml.hops)
                            end
                        end
                        if T then
                            for j, ml in ipairs(mlegs) do
                                if (ml.mode == "walk" or ml.mode == "ride") and ml.from.map == ml.to.map then
                                    pcall(T.PathAsync, ml.from.map, ml.from.x, ml.from.y, ml.to.x, ml.to.y, function(pts)
                                        if cur == trip and byStop[k] == sp then sp[j] = pts; notify("polys", trip) end
                                    end)
                                end
                            end
                        end
                        sp.transport = transportPolys(mlegs)
                        byStop[k] = sp
                        legRefs[k] = mleg
                    end
                end
            end
            for k in pairs(byStop) do
                if k > #trip.multi.legs then byStop[k] = nil; legRefs[k] = nil end
            end
            if cur ~= trip then return end
            trip.polysByStop = byStop
            trip._polyLegs = legRefs
        end
        notify("polys", trip)
    end, "poly", "poly")
end

-------------------------------------------------------------------------------
--  Planner ctx: the one place a ctx is built (plans, estimates, re-plans,
--  multi-stop refreshes, UI/Catalog, MultiRoute.PlanAsync)
-------------------------------------------------------------------------------
local function inCoroutine()
    local co, isMain = coroutine.running()
    return co ~= nil and not isMain
end

-- Walking yards over real terrain for the planner (Core/Terrain.lua). Inside a job it
-- waits for the walking router to settle (`wait == true`), or up to `wait` seconds if a
-- numeric cap is explicitly supplied, so user plans never fall back early on a timer.
local function withTerrain(ctx, wait, which, lane)
    local T = WS.Terrain
    if not T or not T.Costs then return end
    ctx.lane, ctx.terrainWhich = lane, which
    local ok, lookup, pending = pcall(T.Costs, TransitGraph, ctx)
    ctx.lane, ctx.terrainWhich = nil, nil
    if not ok or type(lookup) ~= "function" then return end
    if inCoroutine() then
        local cap = type(wait) == "number" and wait or nil
        local t0 = cap and GetTime() or 0
        while pending(which) do
            if cap and GetTime() - t0 >= cap then break end
            if T.EngineIdle and T.EngineIdle() then break end
            coroutine.yield()
        end
        if lane ~= "background" and pending(which) and T.YieldSearches then T.YieldSearches() end
    end
    ctx.params = ctx.params or {}
    ctx.params.terrain = lookup
end

-- ctx (position, speeds, cooldowns, taxi, timings: State.BuildCtx) with the user's bans
-- and options. -> ctx, info | nil, reason
--   opts.bans            router bans; nil = Nav.SettingBans(dest), false = none
--   opts.noAlternatives  the best itinerary only
--   opts.terrain         true = wait until walking costs over terrain settle; number = max seconds; nil/false = none
--   opts.which           "origin": wait for the origin's walking batch only
--   opts.lane            "background": terrain batches on the engine's background lane
function Nav.PlanCtx(dest, opts)
    opts = opts or {}
    local ctx, info = State.BuildCtx(dest)
    if not ctx then return nil, info end
    if opts.bans == nil then ctx.bans = Nav.SettingBans(dest) else ctx.bans = opts.bans or nil end
    if opts.noAlternatives then ctx.noAlternatives = true end
    if opts.terrain then withTerrain(ctx, opts.terrain, opts.which, opts.lane) end
    return ctx, info
end

local function timedPlan(ctx)
    local t0 = clock()
    local res = Router.Plan(TransitGraph, ctx)
    WS.timing.planWall = clock() - t0
    return res
end

-- Plan with alternatives (foreground). cb(res, ctx, info) or cb(nil, reason).
function Nav.Plan(dest, cb)
    return Jobs.Foreground("plan", function()
        local ctx, info = Nav.PlanCtx(dest, { terrain = true })
        if not ctx then cb(nil, info); return end
        local res = timedPlan(ctx)
        if not res.best then cb(nil, "no way found"); return end
        cb(res, ctx, info)
    end)
end

-- Travel time only (background, best itinerary). cb(seconds) or cb(false) when there is no way / no position.
function Nav.Estimate(dest, key, cb)
    return Jobs.Background("estimate", function()
        -- terrain batches on the background lane: an estimate never holds up a plan someone waits for
        local ctx = Nav.PlanCtx(dest, { noAlternatives = true, terrain = true, which = "origin", lane = "background" })
        if not ctx then cb(false); return end
        local res = Router.Plan(TransitGraph, ctx)
        cb(res.best and res.best.seconds or false)
    end, "estimate", key)
end

-------------------------------------------------------------------------------
--  Following
-------------------------------------------------------------------------------
local function setPaused(trip, lastRefresh)
    trip.pausedAtStop = true
    trip.lastRefresh = lastRefresh
    trip.lastDepTriggered = nil
    local m, x, y = State.PlayerPos()
    trip.pausePos = m and { map = m, x = x, y = y } or nil
end
local function clearPause(trip)
    trip.pausedAtStop = false
    trip.pausePos = nil
    trip.lastRefresh = nil
    trip.lastDepTriggered = nil
    trip._needsPauseRefresh = nil
end

-- what a queued job checks before it touches the trip: the same trip, stop, destination,
-- revision and pause state as when it was queued
local function snapshot(trip)
    return { trip = trip, idx = trip.stopIdx, dest = trip.dest, rev = trip._rev or 0, paused = trip.pausedAtStop == true }
end
local function stale(s)
    local trip = s.trip
    return cur ~= trip or (trip.pausedAtStop == true) ~= s.paused or trip.stopIdx ~= s.idx
        or trip.dest ~= s.dest or (trip._rev or 0) ~= s.rev
end

-- the trip takes leg `res` (a Router.Plan result) as the plan of its active stop
local function adoptRes(trip, res, ctx)
    trip.res = res
    trip.plan = res
    trip.ctx = ctx or trip.ctx
    trip.side = (res.best and res.best.side) or trip.side
end

local function startFollowing(trip)
    Jobs.Foreground("follow", function()
        if cur ~= trip or trip.pausedAtStop then return end
        startSpirit(trip.res, trip.side)
        computePolys(trip)
    end)
    notify("replan", trip)
end

-- Follow itinerary `sel` (1 = best, 2.. = alternatives) of a plan.
function Nav.Follow(dest, res, sel, ctx, opts)
    sel = sel or 1
    local it = (sel == 1) and res.best or (res.alternatives and res.alternatives[sel - 1]) or res.best
    local side = it.side or (res.best and res.best.side) or Router.SideOf(ctx and ctx.faction)
    local rawStops = (opts and opts.stops) or (opts and opts.multi and opts.multi.stops)
    local isMulti = opts and opts.multi and type(rawStops) == "table" and #rawStops >= 2
    local tripStops, idx, paused
    if isMulti then
        tripStops = copyArray(rawStops)
        idx = (opts.stopIdx and opts.stopIdx >= 1 and opts.stopIdx <= #tripStops) and opts.stopIdx or 1
        paused = opts.pausedAtStop == true
        dest = dest or tripStops[idx]
    end
    cur = { dest = dest, res = { best = it, alternatives = {} }, plan = res, sel = sel, ctx = ctx, side = side,
            bans = Router.BansOf(it.banned, Nav.SettingBans(dest)), lastPlan = now(), fromCommand = opts and opts.fromCommand, _rev = 1 }
    if isMulti then
        cur.stops = tripStops
        cur.stopIdx = idx
        cur.mode = opts.mode or opts.multi.mode or "ordered"
        if opts.fixedEnd ~= nil then
            cur.fixedEnd = opts.fixedEnd and true or false
        else
            cur.fixedEnd = opts.multi.fixedEnd and true or false
        end
        cur.multi = opts.multi
        cur.polysByStop = {}
        cur.dest = tripStops[idx]
        if paused then setPaused(cur, State.Now()) else cur.pausedAtStop = false end
    end
    local trip = cur
    Jobs.Foreground("follow", function()
        if cur ~= trip then return end
        if trip.pausedAtStop then
            if WS.Terrain then WS.Terrain.Forget() end
            Spirit.Stop()
        else
            if WS.Terrain and WS.Terrain.YieldSearches then WS.Terrain.YieldSearches() end
            startSpirit(trip.res, side)
        end
        computePolys(trip)
    end)
    notify("start", trip)
    if paused then notify("pause", trip) end
    return trip
end

function Nav.FollowMulti(multiPlan, opts)
    if not multiPlan or type(multiPlan.stops) ~= "table" or #multiPlan.stops == 0 or type(multiPlan.legs) ~= "table" then
        return nil
    end
    local idx = (opts and opts.stopIdx and opts.stopIdx >= 1 and opts.stopIdx <= #multiPlan.stops) and opts.stopIdx or 1
    local res = MR.LegRes(multiPlan.legs[idx])
    local dest = multiPlan.stops[idx]
    if not res then return nil end
    local legCtx = multiPlan.legs[idx].ctx
    if #multiPlan.stops == 1 then
        return Nav.Follow(dest, res, 1, legCtx, opts)
    end
    local fopts = {
        multi = multiPlan,
        stops = multiPlan.stops,
        mode = (opts and opts.mode) or multiPlan.mode,
        fixedEnd = (opts and opts.fixedEnd ~= nil) and opts.fixedEnd or multiPlan.fixedEnd,
        stopIdx = idx,
        pausedAtStop = opts and opts.pausedAtStop,
        fromCommand = opts and opts.fromCommand,
    }
    return Nav.Follow(dest, res, 1, legCtx, fopts)
end

local function clearPureGround(trip)
    if not trip then return end
    trip._transitDone = true
    if trip.bans and trip.bans.keys then trip.bans.keys.pureground = nil end
end

-- Re-plans the trip's active stop (foreground). The one body behind replan() and
-- Nav.NextStop(); `stepped` (NextStop) keeps following the cached leg when no new
-- way is found, and reports a failure when there is none to keep.
local function replanJob(trip, stepped)
    local s = snapshot(trip)
    Jobs.Foreground("re-plan", function()
        if stale(s) then return end
        if trip.bans and trip.bans.keys and trip.bans.keys.pureground then
            local pm, px, py = State.PlayerPos()
            local legs = trip.res and trip.res.best and trip.res.best.legs
            if pm and legs then
                for _, lg in ipairs(legs) do
                    if lg.mode ~= "walk" and lg.mode ~= "ride" and lg.to and lg.to.map == pm and hyp(px, py, legPoint(lg.to)) <= 250 then
                        clearPureGround(trip)
                        break
                    end
                end
            end
        end
        local ctx = Nav.PlanCtx(s.dest, { bans = trip.bans or false, noAlternatives = true, terrain = true })
        local res
        if ctx then
            res = timedPlan(ctx)
            if stale(s) then return end
        end
        trip._needsReplan = nil
        if res and res.best then
            -- trip.plan (the alternatives the user picked from) stays: its bans still apply
            trip.res, trip.ctx = res, ctx
            trip.side = res.best.side or trip.side
            trip.riding = nil
            if trip.stops and trip.multi and trip.multi.legs and s.idx then
                trip.multi.legs[s.idx] = MR.LegRecord(s.idx, ctx, s.dest, res)
            end
            startSpirit(res, trip.side)
            computePolys(trip)
            notify("replan", trip)
        elseif trip.res and trip.res.best then
            if stepped then
                startSpirit(trip.res, trip.side)
                computePolys(trip)
            end
        elseif stepped or not trip.res then
            notify("replan_failed", trip)
        end
    end)
end

local function replan()
    local trip = cur
    if not trip or trip.pausedAtStop then return end
    trip.lastPlan = now()
    replanJob(trip, false)
end

local function stop(msg)
    local trip = cur
    cur = nil
    Jobs.CancelForeground()
    Jobs.CancelBackground("poly")
    if WS.Terrain then WS.Terrain.Forget() end
    Spirit.Stop()
    -- navigation is over: uncompressed navmesh regions go back to the cache's rest size
    if WS.NavEngine and WS.NavEngine.Trim then pcall(WS.NavEngine.Trim, 4) end
    if type(msg) == "string" then Print(msg) end
    if trip then notify("stop", trip) end
end
-- msg (optional): a line for the chat (/transit stop)
function Nav.Stop(msg) stop(msg) end

-- hearthstone / teleport switches changed: the trip keeps its alternative's bans with the new settings, re-plans soon
function Nav.SettingsChanged()
    if WS.Terrain and WS.Terrain.Forget then WS.Terrain.Forget() end
    settingsSeq = settingsSeq + 1
    settingsPending = false
    if cur then
        cur._settingsSeq = (cur._settingsSeq or 0) + 1
        local it = cur.plan and (cur.sel == 1 and cur.plan.best or (cur.plan.alternatives and cur.plan.alternatives[cur.sel - 1]))
        cur.bans = Router.BansOf(it and it.banned, Nav.SettingBans(cur.dest))
        if cur._transitDone and cur.bans and cur.bans.keys then cur.bans.keys.pureground = nil end
        if cur.pausedAtStop then
            cur.lastRefresh = -1e9
        else
            cur.lastPlan = -1e9
            cur._needsPauseRefresh = true
        end
    end
    local trip = cur
    -- an unclaimed "fastest" multi-stop trip under way re-optimises its remaining stops here;
    -- a claimed one (the RouteSheet) re-plans itself on the "settings" event
    if trip and not trip.pausedAtStop and trip.stops and #trip.stops >= 2 and trip.mode == "fastest" and not Nav.IsClaimed(trip) then
        local idx = trip.stopIdx or 1
        local s = snapshot(trip)
        local tripSeq = trip._settingsSeq or 0
        local mySeq = settingsSeq
        local rem = {}
        for k = idx, #trip.stops do rem[#rem + 1] = trip.stops[k] end
        if #rem >= 2 and MR and MR.PlanAsync then
            settingsPending = true
            local job = MR.PlanAsync(rem, { mode = "fastest", fixedEnd = trip.fixedEnd and true or false }, function(plan)
                if not stale(s) and (trip._settingsSeq or 0) == tripSeq and plan and plan.complete then
                    -- the stops before the active one stay; the re-ordered rest follows them
                    local orderedRem = (plan.orderedStops and #plan.orderedStops == #rem) and plan.orderedStops or rem
                    local combined = {}
                    for k = 1, idx - 1 do combined[k] = trip.stops[k] end
                    for _, st in ipairs(orderedRem) do combined[#combined + 1] = st end
                    Nav.UpdateMultiStops(combined, "fastest", trip.fixedEnd, plan)
                end
            end)
            -- announced once the planner is idle: after this job ends (done, or dropped for another)
            local function announce()
                Jobs.WhenIdle(function()
                    if settingsSeq ~= mySeq or not settingsPending then return end
                    settingsPending = false
                    notify("settings", cur)
                end)
            end
            if type(job) == "table" then Jobs.OnEnd(job, announce) else announce() end
            return
        end
    end
    notify("settings", trip)
end

local function arrived()
    local trip = cur
    if not trip then return end
    if trip.stops and (trip.stopIdx or 1) < #trip.stops then
        Jobs.CancelForeground()
        if WS.Terrain then WS.Terrain.Forget() end
        Spirit.Stop()
        trip._rev = (trip._rev or 0) + 1
        setPaused(trip, (trip._needsPauseRefresh or settingsPending) and -1e9 or State.Now())
        trip._needsPauseRefresh = nil
        notify("pause", trip)
        return
    end
    stop(trip.fromCommand and ("arrived at " .. tostring(trip.dest.name) .. ".") or nil)
    notify("arrived", trip)
end

function Nav.NextStop()
    local trip = cur
    if not trip or not trip.stops or not trip.pausedAtStop or (trip.stopIdx or 1) >= #trip.stops then
        return false
    end
    local idx = (trip.stopIdx or 1) + 1
    trip._rev = (trip._rev or 0) + 1
    trip.stopIdx = idx
    clearPause(trip)
    trip.dest = trip.stops[idx]
    trip.lastPlan = now()
    trip.riding, trip.boarding, trip.aboardRoute, trip.missedReplanFor = nil, nil, nil, nil
    trip.devLeg, trip.bestDistToLegEnd = nil, nil
    trip.bans = Nav.SettingBans(trip.dest)
    local cachedLeg = trip.multi and trip.multi.legs and trip.multi.legs[idx]
    local cres = cachedLeg and sameDest(cachedLeg.dest, trip.dest) and MR.LegRes(cachedLeg)
    if cres then
        adoptRes(trip, cres, cachedLeg.ctx)
        trip._needsReplan = nil
    else
        trip.res = nil
        trip.plan = nil
        trip._needsReplan = true
    end
    trip.polys = (trip.polysByStop and trip.polysByStop[idx]) or nil
    notify("step", trip)
    replanJob(trip, true)
    return true
end

-------------------------------------------------------------------------------
--  Editing a multi-stop trip
-------------------------------------------------------------------------------
-- Pure: the trip's leg records kept for new stop list `stops` (no new plan). A leg is kept
-- where its destination still matches (re-indexed); the active leg and every later one is
-- dropped once the active destination changed, or once the chain after it breaks.
-- -> newLegs, hasActiveRoute, allUpcomingRouted
local function reconcileLegs(oldLegs, stops, idx, destSame)
    local n = #stops
    local newLegs, used = {}, {}
    for k = 1, n do
        local leg = oldLegs[k]
        if leg and sameDest(leg.dest, stops[k]) then
            used[k] = true
            leg.index = k
            newLegs[k] = leg
        end
    end
    for k = 1, n do
        if not newLegs[k] then
            for j = 1, #oldLegs do
                if not used[j] and oldLegs[j] and sameDest(oldLegs[j].dest, stops[k]) then
                    used[j] = true
                    local leg = oldLegs[j]
                    leg.index = k
                    newLegs[k] = leg
                    break
                end
            end
            if not newLegs[k] then newLegs[k] = { index = k, dest = stops[k] } end
        end
    end
    if not destSame then
        for k = idx, n do newLegs[k] = { index = k, dest = stops[k] } end
    else
        local chainBroken = false
        for k = idx + 1, n do
            local lg = newLegs[k]
            if chainBroken or oldLegs[k] ~= lg or not routed(lg) then
                newLegs[k] = { index = k, dest = stops[k] }
                chainBroken = true
            end
        end
    end
    local allUpcomingRouted = true
    for k = idx + 1, n do
        if not routed(newLegs[k]) then allUpcomingRouted = false; break end
    end
    return newLegs, routed(newLegs[idx]), allUpcomingRouted
end

function Nav.UpdateMultiStops(stops, mode, fixedEnd, multiPlan)
    local trip = cur
    if not trip then return nil end
    local raw = stops or (multiPlan and multiPlan.stops) or trip.stops
    if type(raw) ~= "table" or #raw == 0 then
        stop(nil)
        return nil
    end
    local oldDest = trip.dest
    local wasPaused = trip.pausedAtStop == true
    trip._rev = (trip._rev or 0) + 1
    if wasPaused then
        Jobs.CancelForeground()
        trip.lastDepTriggered = nil
    end
    if mode ~= nil then
        trip.mode = mode
    elseif multiPlan and multiPlan.mode then
        trip.mode = multiPlan.mode
    end
    if fixedEnd ~= nil then
        trip.fixedEnd = fixedEnd and true or false
    elseif multiPlan and multiPlan.fixedEnd ~= nil then
        trip.fixedEnd = multiPlan.fixedEnd and true or false
    end
    if #raw == 1 then
        -- down to one stop: a plain trip
        if trip.stops ~= nil then
            trip._downgradeSeq = (trip._downgradeSeq or 0) + 1
        end
        trip.stops = nil
        trip.stopIdx = nil
        trip.multi = nil
        trip.polysByStop = nil
        trip._polyLegs = nil
        clearPause(trip)
        trip.dest = raw[1]
        local destSame = sameDest(oldDest, trip.dest)
        local ares = multiPlan and multiPlan.legs and multiPlan.legs[1] and MR.LegRes(multiPlan.legs[1])
        if ares and ares.best then
            adoptRes(trip, ares, multiPlan.legs[1].ctx)
            trip._needsReplan = nil
        elseif not destSame or not (trip.res and trip.res.best) then
            trip.res = nil
            trip.plan = nil
            trip._needsReplan = true
        end
        trip.bans = Nav.SettingBans(trip.dest)
        if not destSame or not (trip.res and trip.res.best) then
            trip.polys = nil
        end
        if wasPaused then
            if destSame then
                arrived()
                return cur
            end
            replan()
        elseif not destSame or trip._needsReplan or not (trip.res and trip.res.best) then
            trip._needsReplan = true
            replan()
        else
            startFollowing(trip)
        end
        return trip
    end

    trip.stops = copyArray(raw)
    local n = #trip.stops
    local idx = trip.stopIdx or 1
    if idx < 1 then idx = 1 elseif idx > n then idx = n end
    trip.stopIdx = idx
    trip.dest = trip.stops[idx]
    local destSame = sameDest(oldDest, trip.dest)
    local oldLegs = trip.multi and trip.multi.legs
    if multiPlan then
        trip._needsPauseRefresh = nil
        if multiPlan.stops and #multiPlan.stops == n then
            trip.multi = multiPlan
        elseif multiPlan.legs and oldLegs and #multiPlan.legs == n - idx + 1 then
            MR.Splice(trip.multi, idx, multiPlan, trip.stops)             -- the active stop on
        elseif wasPaused and multiPlan.legs and oldLegs and #multiPlan.legs == n - idx then
            MR.Splice(trip.multi, idx + 1, multiPlan, trip.stops)         -- the stops after the pause
        else
            trip.multi = multiPlan
        end
    elseif trip.multi then
        trip.multi.stops = copyArray(trip.stops)
        if oldLegs then
            local newLegs, hasActiveRoute, allUpcomingRouted = reconcileLegs(oldLegs, trip.stops, idx, destSame)
            trip.multi.legs = newLegs
            local lastLeg, firstLeg = newLegs[n], newLegs[1]
            if hasActiveRoute and allUpcomingRouted and lastLeg and lastLeg.arrive then
                trip.multi.arrive = lastLeg.arrive
                local dep = (firstLeg and firstLeg.depart) or trip.multi.depart or State.Now()
                trip.multi.totalSeconds = lastLeg.arrive - dep
                trip.multi.complete = true
            else
                trip.multi.arrive = nil
                trip.multi.totalSeconds = nil
                trip.multi.complete = false
            end
            if not allUpcomingRouted then trip._needsPauseRefresh = true end
        end
    elseif idx < n then
        trip._needsPauseRefresh = true
    end

    if trip.polysByStop then
        for k in pairs(trip.polysByStop) do
            if not (trip.multi and trip.multi.legs and trip._polyLegs and trip._polyLegs[k] == trip.multi.legs[k]) then
                trip.polysByStop[k] = nil
                if trip._polyLegs then trip._polyLegs[k] = nil end
            end
        end
    end
    local activeLeg = trip.multi and trip.multi.legs and trip.multi.legs[idx]
    local activeMatches = activeLeg and routed(activeLeg) and sameDest(activeLeg.dest, trip.dest)
    if not destSame then
        trip.boarding, trip.aboardRoute, trip.missedReplanFor = nil, nil, nil
        trip.devLeg, trip.bestDistToLegEnd = nil, nil
        trip.bans = Nav.SettingBans(trip.dest)
        trip.polys = (multiPlan and trip.polysByStop and trip.polysByStop[idx]) or nil
        if not (multiPlan and activeMatches) then
            trip.res = nil
            trip.plan = nil
            trip._needsReplan = true
        end
    elseif not activeMatches and not wasPaused then
        trip._needsReplan = true
    end
    if activeMatches and (not wasPaused or idx == 1 or not destSame) then
        if multiPlan or (destSame and not (trip.res and trip.res.best)) then
            adoptRes(trip, MR.LegRes(activeLeg), activeLeg.ctx)
            trip.bans = Nav.SettingBans(trip.dest)
            if multiPlan then trip._needsReplan = nil end
        end
    end
    if wasPaused then
        if idx >= n or not destSame then
            -- the pause ends: at the last stop already, or the stop it waited at is gone
            local atLast = idx >= n
            clearPause(trip)
            if atLast and destSame then
                arrived()
                return cur
            end
            replan()
            return trip
        end
        local needsImmediateRefresh = trip._needsPauseRefresh == true
        if not needsImmediateRefresh and trip.multi and trip.multi.legs then
            for k = idx + 1, n do
                if not routed(trip.multi.legs[k]) then needsImmediateRefresh = true; break end
            end
        end
        if needsImmediateRefresh then
            trip.lastRefresh = -1e9
            trip._needsPauseRefresh = true
        else
            trip.lastRefresh = State.Now()
        end
        local m, x, y = State.PlayerPos()
        if m then trip.pausePos = { map = m, x = x, y = y } end
        computePolys(trip)
        notify("refresh", trip)
    elseif not destSame or trip._needsReplan or not (trip.res and trip.res.best) then
        trip._needsReplan = true
        replan()
    else
        startFollowing(trip)
    end
    return trip
end

-- the user's map pin as a destination, or nil, why
function Nav.PinDest()
    if not (C_Map and C_Map.GetUserWaypoint) then return nil, "map pins are not available" end
    local ok, point = WS.Try("C_Map.GetUserWaypoint", C_Map.GetUserWaypoint)
    if not ok or not point then return nil, "no map pin set: place one on the world map first" end
    local okW, cont, world = WS.Try("GetWorldPosFromMapPos", C_Map.GetWorldPosFromMapPos, point.uiMapID, point.position)
    if not okW or not world or not WS.Num(cont) or not WS.Num(world.x) then return nil, "cannot read the pin's world position" end
    return { name = "Map pin", map = cont, x = world.x, y = world.y }
end

-------------------------------------------------------------------------------
--  Driver: every frame
-------------------------------------------------------------------------------
-- paused at a stop: re-plan the stops after it from here (they may re-order in "fastest")
local function pauseRefresh(st, map, x, y)
    local trip = cur
    if not trip or not trip.pausedAtStop or not trip.stops then return end
    local idx = trip.stopIdx or 1
    trip.lastRefresh = st
    trip._needsPauseRefresh = nil
    trip.pausePos = { map = map, x = x, y = y }
    local rem = {}
    for k = idx + 1, #trip.stops do rem[#rem + 1] = trip.stops[k] end
    if #rem == 0 then return end
    local s = snapshot(trip)
    Jobs.Foreground("re-plan", function()
        if stale(s) then return end
        local ctx = Nav.PlanCtx(rem[1])
        if not ctx then return end
        local plan
        if trip.mode == "fastest" and #rem >= 2 then
            plan = MR.SolveAndChain(TransitGraph, ctx, rem, { mode = "fastest", fixedEnd = trip.fixedEnd })
        else
            plan = MR.Chain(TransitGraph, ctx, rem)
        end
        if stale(s) then return end
        if not plan or not plan.complete then return end
        for j = 1, #rem do trip.stops[idx + j] = plan.stops[j] end
        if trip.multi then MR.Splice(trip.multi, idx + 1, plan, trip.stops) end
        computePolys(trip)
        trip._autoRefreshSeq = (trip._autoRefreshSeq or 0) + 1
        notify("refresh", trip)
    end)
end

-- the next boat / zeppelin / tram of the leg after the pause leaves within 5 s (once per departure)
local function departureDue(trip, st)
    local nxt = trip.multi and trip.multi.legs and trip.multi.legs[(trip.stopIdx or 1) + 1]
    local legs = nxt and nxt.it and nxt.it.legs
    if not legs then return false end
    for _, ml in ipairs(legs) do
        if (ml.mode == "boat" or ml.mode == "zeppelin" or ml.mode == "tram") and not ml.estimatedWait then
            local dep = (ml.depart or 0) + (ml.wait or 0)
            local depKey = floor(dep * 10 + 0.5)
            if st + 1e-6 >= dep - 5 and trip.lastDepTriggered ~= depKey then
                trip.lastDepTriggered = depKey
                return true
            end
            return false
        end
    end
    return false
end

local lastSample, lastCheck = 0, 0
local function onUpdate()
    State.TickClock()
    -- the navmesh engine and the planner jobs share the frame's coroutine budget
    Jobs.Step(WS.NavEngine and WS.NavEngine.LastStepMs and WS.NavEngine.LastStepMs() or 0)
    local t = now()
    for i = #delayed, 1, -1 do
        local d = delayed[i]
        if t >= d.at then
            table.remove(delayed, i)
            local ok, err = pcall(d.fn)
            if not ok then failure("timer", err) end
        end
    end
    if t - lastSample >= 1 then lastSample = t; State.SampleSpeed() end
    if not cur then return end
    Spirit.OnUpdate(t)
    if t - lastCheck < 0.25 then return end
    lastCheck = t
    local map, x, y = State.PlayerPos()
    if not map then once("instance", "no position here (inside an instance?): waiting until you are back outside"); return end
    said.instance = nil
    if cur.pausedAtStop then
        if Jobs.ForegroundBusy() then return end
        local st = State.Now()
        local due = (st - (cur.lastRefresh or 0) + 1e-6 >= REPLAN_EVERY)
        if not due and cur.pausePos and (map ~= cur.pausePos.map or hyp(x, y, cur.pausePos.x, cur.pausePos.y) > OFF_PATH + 1e-6) then
            due = true
        end
        if not due then due = departureDue(cur, st) end
        if due then pauseRefresh(st, map, x, y) end
        return
    end
    local d = cur.dest
    if map == d.map and hyp(x, y, d.x, d.y) <= ARRIVE_YARDS then arrived(); return end
    if Jobs.ForegroundBusy() then return end
    local onTaxi = select(2, WS.Quiet("UnitOnTaxi", UnitOnTaxi, "player"))
    if not WS.IsSecret(onTaxi) and onTaxi then return end
    -- aboard a boat, zeppelin or tram: no re-plans until it should have arrived; a vessel that
    -- left without the player (still on land, out of reach of it) is re-planned at once
    local st = State.Now()
    local best = cur.res and cur.res.best
    local l = Nav.CurrentLeg(best, st)
    local tl, isCurrent = activeTransportLeg(best, st)
    if tl then
        if Nav.IsAboardVessel(tl, { map = map, x = x, y = y }, st) then
            if st < tl.arrive + 20 then return end
        elseif isCurrent and missedVessel(tl, map, x, y, st) then
            local key = tostring(tl.route) .. "@" .. floor(legDep(tl) + 0.5)
            if cur.missedReplanFor ~= key then
                cur.missedReplanFor = key
                replan()
                return
            end
        end
    end
    local due = cur._needsReplan or (t - (cur.lastPlan or 0) >= REPLAN_EVERY)
    local since = t - (cur.lastPlan or 0)
    if Spirit.IsActive() then
        if since >= 5 then
            if (Spirit.offPath or 0) > OFF_PATH then due = true end
            -- end of this leg; standing at a dock keeps this true, so not more than every 10 s
            if since >= 10 and Spirit.remaining and Spirit.remaining < 8 then due = true end
        end
    elseif l and (l.mode == "walk" or l.mode == "ride") and l.to.map == map then
        -- no spirit path to measure from: a gross turn away from the leg's end re-plans
        local d2 = hyp(x, y, legPoint(l.to))
        if cur.devLeg ~= l or not cur.bestDistToLegEnd or d2 < cur.bestDistToLegEnd then
            cur.devLeg, cur.bestDistToLegEnd = l, d2
        elseif d2 > cur.bestDistToLegEnd + DEVIATION then
            cur.bestDistToLegEnd = d2
            due = true
        end
    end
    if due then replan() end
end

-------------------------------------------------------------------------------
--  Events
-------------------------------------------------------------------------------
local events = CreateFrame("Frame")
local function register(e)
    local ok, err = pcall(events.RegisterEvent, events, e)
    if not ok then WS.failures["event " .. e] = tostring(err) end
end
for _, e in ipairs({ "ADDON_LOADED", "PLAYER_LOGIN", "PLAYER_ENTERING_WORLD", "PLAYER_CONTROL_GAINED", "PLAYER_REGEN_ENABLED",
    "HEARTHSTONE_BOUND", "TAXIMAP_OPENED", "UI_INFO_MESSAGE" }) do register(e) end

-- something changed the ways (a landing, a flight master learned): plan again soon
local function replanSoon()
    if not cur then return end
    if cur.pausedAtStop then cur.lastRefresh = -1e9 else cur.lastPlan = -1e9 end
end

-- the trip's current leg is a vessel the player is riding (see Nav.IsAboardVessel)
local function onVessel()
    local trip = cur
    if not trip then return false end
    local st = State.Now()
    local tl = activeTransportLeg(trip.res and trip.res.best, st)
    if not tl then return false end
    local map, x, y = State.PlayerPos()
    return Nav.IsAboardVessel(tl, map and { map = map, x = x, y = y } or nil, st)
end

-- a calibration moved the timing of a route the itinerary still has to board by 8 s or more
local EPOCH_SHIFT = 8
local periodOf = {}
local function routePeriod(key)
    local p = periodOf[key]
    if p == nil then
        p = false
        local tr = TransitGraph and TransitGraph.transports
        for i = 1, tr and #tr or 0 do
            if tr[i].key == key and type(tr[i].period) == "number" then p = tr[i].period; break end
        end
        periodOf[key] = p
    end
    return p or nil
end
local function onClockChanged(routeKey)
    local trip = cur
    if not trip or trip.pausedAtStop or not (trip.res and trip.res.best) or type(routeKey) ~= "string" then return end
    local st = State.Now()
    local uses
    for _, l in ipairs(trip.res.best.legs) do
        if l.route == routeKey and TRANSPORT[l.mode] and legDep(l) > st and not Nav.IsAboardVessel(l, nil, st) then uses = l; break end
    end
    if not uses then return end
    local epochs = WS.Clock and WS.Clock.Epochs and WS.Clock.Epochs(st)
    local new = epochs and epochs[routeKey]
    local old = trip.ctx and trip.ctx.epochs and trip.ctx.epochs[routeKey]
    if not new then return end
    if not old then replanSoon(); return end         -- the wait was an estimate until now
    local P = routePeriod(routeKey) or 0
    local shift = math.abs(new.e - old.e)
    if P > 0 then shift = shift % P; if shift > P / 2 then shift = P - shift end end
    if shift >= EPOCH_SHIFT then replanSoon() end
end
if WS.Clock and WS.Clock.On then WS.Clock.On(onClockChanged) end

events:SetScript("OnEvent", function(_, event, arg1, arg2)
    if event == "ADDON_LOADED" then
        if arg1 == "iZeroth_Transit" then
            State.DB()
            TransitDB.version = 1
            TransitDB.spiritFacingSign, TransitDB.spiritDisplay, TransitDB.lookahead = nil, nil, nil
            Nav.Settings()
        end
    elseif event == "PLAYER_LOGIN" then
        State.DB()
        if WS.Flight then
            -- live flight: tell the UI, and plan again from where the player lands
            WS.Flight.On(function(ev, fl)
                -- a landing, also an early one ("Request Stop"): plan again from the flight master it ends at
                if ev == "land" then clearPureGround(cur); replanSoon() end
                notify("flight", ev, fl)
            end)
        end
        after(3, function() State.RefreshTaxi() end)
        Print("loaded. Open the search with /transit, the minimap button or a key binding.")
    elseif event == "PLAYER_ENTERING_WORLD" or event == "PLAYER_CONTROL_GAINED" then
        if cur and not cur.pausedAtStop then
            after(1.5, function()
                if not cur or cur.pausedAtStop or Jobs.ForegroundBusy() then return end
                -- a boat or zeppelin carries the player across the continent change well before the
                -- arrival dock: the voyage plan stays as it is
                if onVessel() then return end
                replan()
            end)
        end
    elseif event == "PLAYER_REGEN_ENABLED" then
        if cur and not cur.pausedAtStop and WS.Terrain then
            local l = cur.res and cur.res.best and cur.res.best.legs and cur.res.best.legs[1]
            local map = State.PlayerPos()
            if l and (l.mode == "walk" or l.mode == "ride") and l.from and l.from.map == map
                and WS.Terrain.Available(map) and not WS.Terrain.Fits(map, l.to.x, l.to.y, Spirit.offPath) then
                replanSoon()
            end
        end
    elseif event == "HEARTHSTONE_BOUND" then
        State.OnHearthBound()
        Print("hearthstone bind point recorded.")
        replanSoon()
    elseif event == "TAXIMAP_OPENED" then
        local n = State.CaptureTaxiMap()
        if n > 0 then
            Print(n .. " flight master(s) recorded.")
            replanSoon()
            notify("taxi", cur)
        end
    elseif event == "UI_INFO_MESSAGE" then
        local learned = State.OnNewTaxiPath(arg2)
        if learned then
            Print("flight master recorded: " .. learned .. ".")
            replanSoon()
            notify("taxi", cur)
        end
    end
end)
events:SetScript("OnUpdate", onUpdate)
