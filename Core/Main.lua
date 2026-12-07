-------------------------------------------------------------------------------
--  Transit Core/Main.lua - glue: the trip being followed (WS.Nav: plan,
--  estimate, follow, stop, re-plan), /transit commands, events and the per-frame
--  driver. Presentation lives in UI/*; the itinerary goes to chat only for
--  `/transit <name>` (debugging). Planning runs in Core/Jobs.lua coroutines.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local State, Router, Spirit, Jobs, MR = WS.State, WS.Router, WS.Spirit, WS.Jobs, WS.MultiRoute
local Print, Try, Num = WS.Print, WS.Try, WS.Num
local floor, abs = math.floor, math.abs

local REPLAN_EVERY, OFF_PATH, ARRIVE_YARDS = 30, 60, 15
local Nav = {}
WS.Nav = Nav
WS.UI = WS.UI or {}     -- filled by UI/*.lua (TogglePalette, ToggleGallery)
local cur          -- the trip: { dest, res = {best}, plan, sel, ctx, side, bans, lastPlan, polys, fromCommand }
local lastCands    -- candidates of the last ambiguous /transit
local said = {}    -- one-time messages
local delayed = {} -- { at, fn }
local settingsSeq, pendingSettingsSeq = 0, nil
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
WS.After = after

function WS.MMSS(s)
    local neg = s < 0
    s = floor(abs(s) + 0.5)
    local h, m, se = floor(s / 3600), floor((s % 3600) / 60), s % 60
    local body = h > 0 and string.format("%d:%02d:%02d", h, m, se) or string.format("%02d:%02d", m, se)
    return (neg and "-" or "") .. body
end
local MMSS = WS.MMSS

-------------------------------------------------------------------------------
--  Places for /transit <name>: fuzzy match over hub and inn names (as tools/route.js)
-------------------------------------------------------------------------------
local function norm(s)
    s = string.lower(tostring(s or ""))
    s = string.gsub(s, "^the%s+", "")
    s = string.gsub(s, "[^%w:]+", " ")
    return (string.gsub(s, "^%s*(.-)%s*$", "%1"))
end

local function findPlaces(text, side)
    local q, only = norm(text), nil
    local im = string.match(q, "^inn:%s*(.*)$")
    if im then q, only = im, "inn" end
    if q == "" then return {} end
    local cands = {}
    if only ~= "inn" then
        for _, h in ipairs(TransitGraph.hubs) do
            cands[#cands + 1] = { name = h.name, map = h.map, x = h.x, y = h.y, ok = (h.faction == 3 or h.faction == side) and 1 or 0,
                rank = h.kind == "fp" and 0 or (h.kind == "dock" and 1 or 2) }
        end
    end
    for _, i in ipairs(TransitGraph.inns) do
        cands[#cands + 1] = { name = "Inn: " .. i.name, key = i.name, map = i.map, x = i.x, y = i.y, ok = 1, rank = only == "inn" and -1 or 3 }
    end
    local hits = {}
    for _, c in ipairs(cands) do
        local raw = c.key or c.name
        local n, town = norm(raw), norm(string.match(raw, "^[^,(]*") or raw)
        local s
        if town == q or n == q then s = 0
        elseif string.sub(n, 1, #q) == q then s = 1
        elseif string.find(n, q, 1, true) then s = 2 end
        if s then c.score = s; hits[#hits + 1] = c end
    end
    table.sort(hits, function(a, b)
        if a.score ~= b.score then return a.score < b.score end
        if a.ok ~= b.ok then return a.ok > b.ok end
        if a.rank ~= b.rank then return a.rank < b.rank end
        return a.name < b.name
    end)
    return hits
end

-------------------------------------------------------------------------------
--  Chat itinerary (/transit <name> only)
-------------------------------------------------------------------------------
local function legNotes(l)
    local x = {}
    if l.yards then x[#x + 1] = l.yards .. " yd" end
    if l.via and #l.via > 0 then x[#x + 1] = "via " .. table.concat(l.via, ", ") end
    if l.vessel then x[#x + 1] = l.vessel end
    if l.wait and l.wait > 0.05 then x[#x + 1] = "wait " .. MMSS(l.wait) end
    if l.docked then x[#x + 1] = "docked now" end
    if l.estimatedWait then x[#x + 1] = "|cffffd000estimated wait|r (no timing: half a loop assumed)" end
    if l.tight then x[#x + 1] = string.format("|cffff8040tight|r: the one before leaves %.0f s after you arrive, inside its uncertainty", l.margin or 0) end
    if l.estimatedTime then x[#x + 1] = "flight time estimated" end
    return #x > 0 and ("  [" .. table.concat(x, "; ") .. "]") or ""
end

local function describe(it, t0, title)
    Print(string.format("%s: |cffffffff%s|r", title, MMSS(it.seconds)))
    for i, l in ipairs(it.legs) do
        Print(string.format("  %d. %s-%s %s %s -> %s%s", i, MMSS(l.depart - t0), MMSS(l.arrive - t0), l.mode, l.from.name, l.to.name, legNotes(l)))
    end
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

-- Walking yards over real terrain for the planner (Core/Terrain.lua). Called inside a
-- job: waits up to `wait` seconds for the walking router, then plans with what it has.
local function withTerrain(ctx, wait, which)
    local T = WS.Terrain
    if not T or not T.Costs then return end
    local ok, lookup, pending = pcall(T.Costs, TransitGraph, ctx)
    if not ok or type(lookup) ~= "function" then return end
    local t0 = GetTime()
    while pending(which) and GetTime() - t0 < wait do coroutine.yield() end
    ctx.params = ctx.params or {}
    ctx.params.terrain = lookup
end

-- Plan with alternatives (foreground). cb(res, ctx, info) or cb(nil, reason).
function Nav.Plan(dest, cb)
    return Jobs.Foreground("plan", function()
        local ctx, info = State.BuildCtx(dest)
        if not ctx then cb(nil, info); return end
        ctx.bans = Nav.SettingBans(dest)
        withTerrain(ctx, 2.0)
        local t0 = clock()
        local res = Router.Plan(TransitGraph, ctx)
        WS.timing.planWall = clock() - t0
        if not res.best then cb(nil, "no way found"); return end
        cb(res, ctx, info)
    end)
end

-- Travel time only (background, best itinerary). cb(seconds) or cb(false) when there is no way / no position.
function Nav.Estimate(dest, key, cb)
    return Jobs.Background("estimate", function()
        local ctx = State.BuildCtx(dest)
        if not ctx then cb(false); return end
        ctx.bans = Nav.SettingBans(dest)
        ctx.noAlternatives = true
        withTerrain(ctx, 1.5, "origin")
        local res = Router.Plan(TransitGraph, ctx)
        cb(res.best and res.best.seconds or false)
    end, "estimate", key)
end

local function makeLegRecord(idx, ctx, dest, res, oldLeg)
    local it = res.best
    local arrive = it.arrive or (ctx.now + (it.seconds or 0))
    return {
        index = idx,
        origin = ctx.origin,
        dest = dest,
        res = res,
        it = it,
        ctx = ctx,
        depart = ctx.now,
        arrive = arrive,
        seconds = it.seconds or (arrive - ctx.now),
        usedHearth = oldLeg and oldLeg.usedHearth or false,
        usedAstral = oldLeg and oldLeg.usedAstral or false,
        usedTeleports = oldLeg and oldLeg.usedTeleports or {},
    }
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
        cur.pausedAtStop = paused
        cur.multi = opts.multi
        cur.polysByStop = {}
        cur.dest = tripStops[idx]
        if paused then
            cur.lastRefresh = State.Now()
            local pm, px, py = State.PlayerPos()
            cur.pausePos = pm and { map = pm, x = px, y = py } or nil
        end
    end
    local trip = cur
    Jobs.Foreground("follow", function()
        if cur ~= trip then return end
        if trip.pausedAtStop then
            if WS.Terrain then WS.Terrain.Forget() end
            Spirit.Stop()
        else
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
    local leg = multiPlan.legs[idx]
    local dest = multiPlan.stops[idx]
    if not leg or not (leg.res or leg.it) then return nil end
    local res = leg.res or { best = leg.it, alternatives = {} }
    if #multiPlan.stops == 1 then
        return Nav.Follow(dest, res, 1, leg.ctx, opts)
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
    return Nav.Follow(dest, res, 1, leg.ctx, fopts)
end

local function replan()
    local trip = cur
    if not trip or trip.pausedAtStop then return end
    trip.lastPlan = now()
    local idx = trip.stopIdx
    local dest = trip.dest
    local rev = trip._rev or 0
    Jobs.Foreground("re-plan", function()
        if cur ~= trip or trip.pausedAtStop or trip.stopIdx ~= idx or trip.dest ~= dest or (trip._rev or 0) ~= rev then return end
        local ctx = State.BuildCtx(dest)
        if not ctx then
            trip._needsReplan = nil
            if not trip.res then notify("replan_failed", trip) end
            return
        end
        ctx.bans, ctx.noAlternatives = trip.bans, true
        withTerrain(ctx, 1.0)
        local t0 = clock()
        local res = Router.Plan(TransitGraph, ctx)
        WS.timing.planWall = clock() - t0
        if cur ~= trip or trip.pausedAtStop or trip.stopIdx ~= idx or trip.dest ~= dest or (trip._rev or 0) ~= rev then return end
        trip._needsReplan = nil
        if not res.best then
            if not trip.res then notify("replan_failed", trip) end
            return
        end
        trip.res, trip.ctx = res, ctx
        trip.side = res.best.side or trip.side
        trip.riding = nil
        if trip.stops and trip.multi and trip.multi.legs and idx then
            trip.multi.legs[idx] = makeLegRecord(idx, ctx, dest, res, trip.multi.legs[idx])
        end
        startSpirit(res, trip.side)
        computePolys(trip)
        notify("replan", trip)
    end)
end

-- hearthstone / teleport switches changed: the trip keeps its alternative's bans with the new settings, re-plans soon
function Nav.SettingsChanged()
    if WS.Terrain and WS.Terrain.Forget then WS.Terrain.Forget() end
    settingsSeq = settingsSeq + 1
    pendingSettingsSeq = nil
    if cur then
        cur._settingsSeq = (cur._settingsSeq or 0) + 1
        local it = cur.plan and (cur.sel == 1 and cur.plan.best or (cur.plan.alternatives and cur.plan.alternatives[cur.sel - 1]))
        cur.bans = Router.BansOf(it and it.banned, Nav.SettingBans(cur.dest))
        if cur.pausedAtStop then
            cur.lastRefresh = -1e9
        else
            cur.lastPlan = -1e9
            cur._needsPauseRefresh = true
        end
    end
    local trip = cur
    local U = WS.UI
    local sheetOwns = U and type(U["SheetOwnsTrip"]) == "function" and U["SheetOwnsTrip"](trip)
    if trip and cur == trip and not trip.pausedAtStop and trip.stops and #trip.stops >= 2 and trip.mode == "fastest" and not sheetOwns then
        local idx = trip.stopIdx or 1
        local rev = trip._rev or 0
        local tripSeq = trip._settingsSeq or 0
        local mySeq = settingsSeq
        local rem = {}
        for k = idx, #trip.stops do rem[#rem + 1] = trip.stops[k] end
        if #rem >= 2 and MR and MR.PlanAsync then
            local prefix = {}
            for k = 1, idx - 1 do prefix[#prefix + 1] = trip.stops[k] end
            pendingSettingsSeq = mySeq
            local done = false
            MR.PlanAsync(rem, { mode = "fastest", fixedEnd = trip.fixedEnd and true or false }, function(plan)
                done = true
                if cur == trip and not trip.pausedAtStop and (trip.stopIdx or 1) == idx and (trip._rev or 0) == rev and (trip._settingsSeq or 0) == tripSeq then
                    if plan and plan.complete then
                        local orderedRem = (plan.orderedStops and #plan.orderedStops == #rem) and plan.orderedStops or rem
                        local combined = copyArray(prefix)
                        for _, s in ipairs(orderedRem) do combined[#combined + 1] = s end
                        Nav.UpdateMultiStops(combined, "fastest", trip.fixedEnd, plan)
                    end
                end
                if settingsSeq == mySeq and not Jobs.ForegroundBusy() then
                    pendingSettingsSeq = nil
                    notify("settings", cur)
                end
            end)
            if done and settingsSeq == mySeq and not Jobs.ForegroundBusy() then
                pendingSettingsSeq = nil
                notify("settings", cur)
            end
            return
        end
    end
    notify("settings", trip)
end

local function stop(msg)
    local trip = cur
    cur = nil
    Jobs.CancelForeground()
    Jobs.CancelBackground("poly")
    if WS.Terrain then WS.Terrain.Forget() end
    Spirit.Stop()
    if msg then Print(msg) end
    if trip then notify("stop", trip) end
end
WS.Stop = stop
function Nav.Stop() stop(nil) end

local function arrived()
    local trip = cur
    if not trip then return end
    if trip.stops and (trip.stopIdx or 1) < #trip.stops then
        Jobs.CancelForeground()
        if WS.Terrain then WS.Terrain.Forget() end
        Spirit.Stop()
        trip._rev = (trip._rev or 0) + 1
        trip.pausedAtStop = true
        trip.lastRefresh = (trip._needsPauseRefresh or pendingSettingsSeq ~= nil) and -1e9 or State.Now()
        trip._needsPauseRefresh = nil
        trip.lastDepTriggered = nil
        local map, x, y = State.PlayerPos()
        trip.pausePos = map and { map = map, x = x, y = y } or nil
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
    local rev = trip._rev
    trip.stopIdx = idx
    trip.pausedAtStop = false
    trip.pausePos = nil
    trip.lastRefresh = nil
    trip.lastDepTriggered = nil
    trip._needsPauseRefresh = nil
    trip.dest = trip.stops[idx]
    trip.lastPlan = now()
    trip.riding = nil
    trip.bans = Nav.SettingBans(trip.dest)
    local cachedLeg = trip.multi and trip.multi.legs and trip.multi.legs[idx]
    if cachedLeg and (cachedLeg.res or cachedLeg.it) and sameDest(cachedLeg.dest, trip.dest) then
        local cres = cachedLeg.res or { best = cachedLeg.it, alternatives = {} }
        trip.res = cres
        trip.plan = cres
        trip.ctx = cachedLeg.ctx or trip.ctx
        trip.side = (cres.best and cres.best.side) or trip.side
        trip._needsReplan = nil
    else
        trip.res = nil
        trip.plan = nil
        trip._needsReplan = true
    end
    trip.polys = (trip.polysByStop and trip.polysByStop[idx]) or nil
    notify("step", trip)
    local dest = trip.dest
    Jobs.Foreground("re-plan", function()
        if cur ~= trip or trip.pausedAtStop or trip.stopIdx ~= idx or trip.dest ~= dest or (trip._rev or 0) ~= rev then return end
        local ctx = State.BuildCtx(dest)
        local planned = false
        if ctx then
            ctx.bans, ctx.noAlternatives = trip.bans, true
            withTerrain(ctx, 1.0)
            local t0 = clock()
            local res = Router.Plan(TransitGraph, ctx)
            WS.timing.planWall = clock() - t0
            if cur ~= trip or trip.pausedAtStop or trip.stopIdx ~= idx or trip.dest ~= dest or (trip._rev or 0) ~= rev then return end
            if res and res.best then
                planned = true
                trip._needsReplan = nil
                trip.res, trip.ctx = res, ctx
                trip.side = res.best.side or trip.side
                trip.riding = nil
                if trip.multi and trip.multi.legs then
                    trip.multi.legs[idx] = makeLegRecord(idx, ctx, dest, res, trip.multi.legs[idx])
                end
                startSpirit(res, trip.side)
                computePolys(trip)
                notify("replan", trip)
            end
        end
        if not planned then
            trip._needsReplan = nil
            if trip.res and trip.res.best then
                startSpirit(trip.res, trip.side)
                computePolys(trip)
            else
                notify("replan_failed", trip)
            end
        end
    end)
    return true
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
        local newDest = raw[1]
        if trip.stops ~= nil then
            trip._downgradeSeq = (trip._downgradeSeq or 0) + 1
        end
        trip.stops = nil
        trip.stopIdx = nil
        trip.multi = nil
        trip.polysByStop = nil
        trip._polyLegs = nil
        trip.pausedAtStop = false
        trip.pausePos = nil
        trip.lastRefresh = nil
        trip.lastDepTriggered = nil
        trip._needsPauseRefresh = nil
        trip.dest = newDest
        local destSame = sameDest(oldDest, trip.dest)
        local leg1 = multiPlan and multiPlan.legs and multiPlan.legs[1]
        if leg1 and ((leg1.res and leg1.res.best) or leg1.it) then
            local ares = leg1.res or { best = leg1.it, alternatives = {} }
            trip.res = ares
            trip.plan = ares
            trip.ctx = leg1.ctx or trip.ctx
            trip.side = (ares.best and ares.best.side) or trip.side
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
            else
                replan()
                return trip
            end
        elseif not destSame or trip._needsReplan or not (trip.res and trip.res.best) then
            trip._needsReplan = true
            replan()
        else
            Jobs.Foreground("follow", function()
                if cur ~= trip or trip.pausedAtStop then return end
                startSpirit(trip.res, trip.side)
                computePolys(trip)
            end)
            notify("replan", trip)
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
    if multiPlan then
        trip._needsPauseRefresh = nil
        if multiPlan.stops and #multiPlan.stops == n then
            trip.multi = multiPlan
        elseif multiPlan.legs and trip.multi and trip.multi.legs and #multiPlan.legs == n - idx + 1 then
            local newLegs = {}
            for k = 1, idx - 1 do newLegs[k] = trip.multi.legs[k] end
            for j = 1, #multiPlan.legs do
                local leg = multiPlan.legs[j]
                leg.index = idx + j - 1
                newLegs[idx + j - 1] = leg
            end
            trip.multi.stops = copyArray(trip.stops)
            trip.multi.legs = newLegs
            trip.multi.arrive = multiPlan.arrive or (newLegs[n] and newLegs[n].arrive)
            local dep = (newLegs[1] and newLegs[1].depart) or trip.multi.depart or State.Now()
            trip.multi.totalSeconds = (trip.multi.arrive or dep) - dep
            trip.multi.complete = multiPlan.complete
        elseif wasPaused and multiPlan.legs and trip.multi and trip.multi.legs and #multiPlan.legs == n - idx then
            local newLegs = {}
            for k = 1, idx do newLegs[k] = trip.multi.legs[k] end
            for j = 1, #multiPlan.legs do
                local leg = multiPlan.legs[j]
                leg.index = idx + j
                newLegs[idx + j] = leg
            end
            trip.multi.stops = copyArray(trip.stops)
            trip.multi.legs = newLegs
            trip.multi.arrive = multiPlan.arrive or (newLegs[n] and newLegs[n].arrive)
            local dep = (newLegs[1] and newLegs[1].depart) or trip.multi.depart or State.Now()
            trip.multi.totalSeconds = (trip.multi.arrive or dep) - dep
            trip.multi.complete = multiPlan.complete
        else
            trip.multi = multiPlan
        end
    elseif trip.multi then
        trip.multi.stops = copyArray(trip.stops)
        if trip.multi.legs then
            local oldLegs = trip.multi.legs
            local newLegs, used = {}, {}
            for k = 1, n do
                local leg = oldLegs[k]
                if leg and sameDest(leg.dest, trip.stops[k]) then
                    used[k] = true
                    leg.index = k
                    newLegs[k] = leg
                end
            end
            for k = 1, n do
                if not newLegs[k] then
                    for j = 1, #oldLegs do
                        if not used[j] and oldLegs[j] and sameDest(oldLegs[j].dest, trip.stops[k]) then
                            used[j] = true
                            local leg = oldLegs[j]
                            leg.index = k
                            newLegs[k] = leg
                            break
                        end
                    end
                    if not newLegs[k] then
                        newLegs[k] = { index = k, dest = trip.stops[k] }
                    end
                end
            end
            if not destSame then
                for k = idx, n do
                    newLegs[k] = { index = k, dest = trip.stops[k] }
                end
            else
                local chainBroken = false
                for k = idx + 1, n do
                    local lg = newLegs[k]
                    if chainBroken or oldLegs[k] ~= lg or not (lg and (lg.res or lg.it)) then
                        newLegs[k] = { index = k, dest = trip.stops[k] }
                        chainBroken = true
                    end
                end
            end
            trip.multi.legs = newLegs
            local lastLeg = newLegs[n]
            local firstLeg = newLegs[1]
            local hasActiveRoute = newLegs[idx] and (newLegs[idx].res or newLegs[idx].it) and true or false
            local allUpcomingRouted = true
            for k = idx + 1, n do
                local lg = newLegs[k]
                if not (lg and (lg.res or lg.it)) then
                    allUpcomingRouted = false
                    break
                end
            end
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
            if not allUpcomingRouted then
                trip._needsPauseRefresh = true
            end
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
    local activeMatches = activeLeg and (activeLeg.res or activeLeg.it) and sameDest(activeLeg.dest, trip.dest)
    if not destSame then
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
            local ares = activeLeg.res or { best = activeLeg.it, alternatives = {} }
            trip.res = ares
            trip.plan = ares
            trip.ctx = activeLeg.ctx or trip.ctx
            trip.side = (ares.best and ares.best.side) or trip.side
            trip.bans = Nav.SettingBans(trip.dest)
            if multiPlan then trip._needsReplan = nil end
        end
    end
    if wasPaused then
        if idx >= n then
            trip.pausedAtStop = false
            trip.pausePos = nil
            trip.lastRefresh = nil
            trip.lastDepTriggered = nil
            trip._needsPauseRefresh = nil
            if destSame then
                arrived()
                return cur
            else
                replan()
                return trip
            end
        elseif not destSame then
            trip.pausedAtStop = false
            trip.pausePos = nil
            trip.lastRefresh = nil
            trip.lastDepTriggered = nil
            trip._needsPauseRefresh = nil
            replan()
            return trip
        else
            local needsImmediateRefresh = trip._needsPauseRefresh == true
            if not needsImmediateRefresh and trip.multi and trip.multi.legs then
                for k = idx + 1, n do
                    local lg = trip.multi.legs[k]
                    if not (lg and (lg.res or lg.it)) then
                        needsImmediateRefresh = true
                        break
                    end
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
        end
    else
        if not destSame or trip._needsReplan or not (trip.res and trip.res.best) then
            trip._needsReplan = true
            replan()
        else
            Jobs.Foreground("follow", function()
                if cur ~= trip or trip.pausedAtStop then return end
                startSpirit(trip.res, trip.side)
                computePolys(trip)
            end)
            notify("replan", trip)
        end
    end
    return trip
end

-- /transit <name>: plan, print, follow at once
local function go(dest)
    Nav.Plan(dest, function(res, ctx, info)
        if not res then
            if ctx and string.find(tostring(ctx), "position") then once("noctx:" .. tostring(ctx), "cannot plan: " .. tostring(ctx))
            else Print((ctx == "no way found" and "no way found to " .. tostring(dest.name)) or ("cannot plan: " .. tostring(ctx))) end
            return
        end
        Print(string.format("to %s (%s):", dest.name or "?", ctx.faction))
        describe(res.best, ctx.now, "Best")
        for i, a in ipairs(res.alternatives) do describe(a, ctx.now, "Alternative " .. i .. " (without " .. table.concat(a.banned or {}, ", ") .. ")") end
        if info.taxiCount == 0 then Print("note: " .. info.taxi) end
        if info.epochCount == 0 then Print("note: no transport timings (" .. info.epochs .. "); waits are estimated") end
        Nav.Follow(dest, res, 1, ctx, { fromCommand = true })
    end)
end

-------------------------------------------------------------------------------
--  Self-test: the Lua planner on the JS planner's fixed cases
-------------------------------------------------------------------------------
local function selftest()
    if type(TransitSelfTest) ~= "table" then Print("no self-test data (Data/SelfTest.lua)"); return end
    Jobs.Foreground("selftest", function()
        local pass, fail = 0, 0
        for _, c in ipairs(TransitSelfTest) do
            local t0 = clock()
            local res = Router.Plan(TransitGraph, c.ctx)
            local ms = clock() - t0
            local b, e = res.best, c.expect
            local modes = b and Router.ModeSeq(b.legs) or "none"
            local ok = b and abs(b.seconds - e.seconds) <= 1 and modes == e.modes
            if ok then pass = pass + 1 else fail = fail + 1 end
            Print(string.format("%s %s: %.3f s %s (JS %.3f s %s) %.0f ms", ok and "|cff40ff40pass|r" or "|cffff4040FAIL|r", c.id,
                b and b.seconds or -1, modes, e.seconds, e.modes, ms))
        end
        Print(string.format("self-test: %d passed, %d failed", pass, fail))
    end)
end

-------------------------------------------------------------------------------
--  Status
-------------------------------------------------------------------------------
local function status()
    local c = State.CharDB()
    local sp = State.Speeds()
    Print(string.format("speeds: run %.2f (%d samples), mounted %s (%d samples%s), form %s (%d samples)",
        sp.run, #c.speeds.run, sp.mounted and string.format("%.2f", sp.mounted) or "-", #c.speeds.mounted,
        c.seenMounted and ", seen mounted" or ", never seen mounted", sp.form and string.format("%.2f", sp.form) or "-", #c.speeds.form))
    local _, _, taxiNote = State.KnownTaxi()
    Print("flight masters: " .. taxiNote)
    if WS.Terrain then Print("ground paths: " .. WS.Terrain.Status()) end
    local t = State.Now()
    local _, hNote = State.Hearth(t)
    Print("hearthstone: " .. tostring(hNote))
    local _, tpNote = State.Teleports(t, State.Class())
    Print("teleports: " .. tpNote)
    local _, _, epNote = State.Epochs(t)
    Print("transport timings: " .. epNote)
    if WS.Clock and WS.Clock.Status then Print("clocks: " .. tostring(WS.Clock.Status())) end
    if WS.timing.planWall then Print(string.format("last plan: %.0f ms wall", WS.timing.planWall)) end
    local s = Nav.Settings()
    Print(string.format("smart nav: prefer roads %s, safe drops %s", s.preferRoads ~= false and "on" or "off", s.allowDropShortcuts ~= false and "on" or "off"))
    Print(string.format("settings: hearthstone %s, class teleports %s; jobs: %s, %d queued", s.useHearth and "on" or "off", s.useTeleports and "on" or "off",
        Jobs.ForegroundName() or "idle", Jobs.BackgroundCount()))
    local n = 0
    for _ in pairs(WS.failures) do n = n + 1 end
    if n > 0 then
        local l = {}
        for k, v in pairs(WS.failures) do l[#l + 1] = k .. " (" .. tostring(v) .. ")" end
        table.sort(l)
        Print("API calls that failed or are missing: " .. table.concat(l, "; "))
    end
    if cur then Print("active: to " .. tostring(cur.dest.name) .. (Spirit.IsActive() and string.format(", %.0f yd off the path", Spirit.offPath or 0) or ", no ground path right now")) end
end

-------------------------------------------------------------------------------
--  Commands
-------------------------------------------------------------------------------
local HELP = {
    "/transit  - open the search (also: the minimap button, the key binding, Directions on the world map)",
    "/transit <place>  - lead me there now and print the itinerary (debugging; inn:<name> for inns)",
    "/transit #<n>  - pick from the last list;  /transit pin  - go to my map pin",
    "/transit rest  |  /transit mail  - route to the nearest faction-safe rest area or mailbox",
    "/transit friend [name]  - find a friend (opens picker, or requests location from <name>)",
    "/transit stop  |  /transit status  |  /transit selftest  |  /transit ui (component gallery)",
}

local function pinDest()
    if not (C_Map and C_Map.GetUserWaypoint) then return nil, "map pins are not available" end
    local ok, point = Try("C_Map.GetUserWaypoint", C_Map.GetUserWaypoint)
    if not ok or not point then return nil, "no map pin set: place one on the world map first" end
    local okW, cont, world = Try("GetWorldPosFromMapPos", C_Map.GetWorldPosFromMapPos, point.uiMapID, point.position)
    if not okW or not world or not Num(cont) or not Num(world.x) then return nil, "cannot read the pin's world position" end
    return { name = "Map pin", map = cont, x = world.x, y = world.y }
end
Nav.PinDest = pinDest

local function ui(name, ...)
    local U = WS.UI
    local fn = U and U[name]
    if type(fn) == "function" then return fn(...) end
    Print("the interface is not loaded")
end

local function command(msg)
    msg = string.gsub(msg or "", "^%s*(.-)%s*$", "%1")
    local cmd, arg = string.match(msg, "^(%S*)%s*(.-)$")
    cmd = string.lower(cmd or "")
    if msg == "" then ui("TogglePalette")
    elseif cmd == "help" then for _, l in ipairs(HELP) do Print(l) end
    elseif cmd == "ui" then ui("ToggleGallery")
    elseif cmd == "stop" then stop("stopped.")
    elseif cmd == "status" then status()
    elseif cmd == "selftest" then selftest()
    elseif cmd == "pin" then
        local d, why = pinDest()
        if d then go(d) else Print(why) end
    elseif cmd == "rest" then
        if WS.POI and WS.POI.HasCategory and WS.POI.HasCategory("rest", State.Class()) then ui("PlanNearest", "rest")
        else Print("nearest rest area is unavailable: no POI provider is loaded") end
    elseif cmd == "mail" or cmd == "mailbox" then
        if WS.POI and WS.POI.HasCategory and WS.POI.HasCategory("mail", State.Class()) then ui("PlanNearest", "mail")
        else Print("nearest mailbox is unavailable: no POI provider is loaded") end
    elseif cmd == "friend" then ui("OpenFriends", arg)
    elseif string.match(msg, "^#%d+$") then
        local c = lastCands and lastCands[tonumber(string.sub(msg, 2))]
        if not c then Print("no such choice"); return end
        go({ name = c.name, map = c.map, x = c.x, y = c.y })
    else
        local side = Router.SideOf(State.Faction())
        local hits = findPlaces(msg, side)
        if #hits == 0 then Print("no place matches \"" .. msg .. "\""); return end
        local a, b = hits[1], hits[2]
        if b and a.score == b.score and a.ok == b.ok and a.rank == b.rank then
            lastCands = {}
            Print("\"" .. msg .. "\" matches several places; /transit #<n> picks one:")
            for i = 1, math.min(#hits, 8) do lastCands[i] = hits[i]; Print(string.format("  #%d %s", i, hits[i].name)) end
            return
        end
        go({ name = a.name, map = a.map, x = a.x, y = a.y })
    end
end
WS.Command = command
SLASH_TRANSIT1 = "/transit"
if not SlashCmdList then SlashCmdList = {} end
SlashCmdList.TRANSIT = command

-------------------------------------------------------------------------------
--  Driver: every frame
-------------------------------------------------------------------------------
local function pauseRefresh(st, map, x, y)
    local trip = cur
    if not trip or not trip.pausedAtStop or not trip.stops then return end
    local idx = trip.stopIdx or 1
    local rev = trip._rev or 0
    trip.lastRefresh = st
    trip._needsPauseRefresh = nil
    trip.pausePos = { map = map, x = x, y = y }
    local rem = {}
    for k = idx + 1, #trip.stops do rem[#rem + 1] = trip.stops[k] end
    if #rem == 0 then return end
    Jobs.Foreground("re-plan", function()
        if cur ~= trip or not trip.pausedAtStop or (trip.stopIdx or 1) ~= idx or (trip._rev or 0) ~= rev then return end
        local ctx = State.BuildCtx(rem[1])
        if not ctx then return end
        ctx.bans = Nav.SettingBans()
        local plan
        if trip.mode == "fastest" and #rem >= 2 then
            plan = MR.SolveAndChain(TransitGraph, ctx, rem, { mode = "fastest", fixedEnd = trip.fixedEnd })
        else
            plan = MR.Chain(TransitGraph, ctx, rem)
        end
        if cur ~= trip or not trip.pausedAtStop or (trip.stopIdx or 1) ~= idx or (trip._rev or 0) ~= rev then return end
        if not plan or not plan.complete then return end
        for j = 1, #rem do
            trip.stops[idx + j] = plan.stops[j]
            if trip.multi and trip.multi.stops then trip.multi.stops[idx + j] = plan.stops[j] end
            if trip.multi and trip.multi.legs and plan.legs and plan.legs[j] then
                local leg = plan.legs[j]
                leg.index = idx + j
                trip.multi.legs[idx + j] = leg
            end
        end
        if trip.multi then
            trip.multi.arrive = plan.arrive or (trip.multi.legs[#trip.stops] and trip.multi.legs[#trip.stops].arrive)
            local dep = (trip.multi.legs and trip.multi.legs[1] and trip.multi.legs[1].depart) or trip.multi.depart or st
            trip.multi.totalSeconds = (trip.multi.arrive or dep) - dep
            trip.multi.complete = plan.complete
        end
        computePolys(trip)
        trip._autoRefreshSeq = (trip._autoRefreshSeq or 0) + 1
        notify("refresh", trip)
    end)
end

local lastSample, lastCheck = 0, 0
local function onUpdate()
    State.TickClock()
    Jobs.Step()
    if pendingSettingsSeq and not Jobs.ForegroundBusy() then
        local seq = pendingSettingsSeq
        pendingSettingsSeq = nil
        if seq == settingsSeq then notify("settings", cur) end
    end
    local t = now()
    for i = #delayed, 1, -1 do
        local d = delayed[i]
        if t >= d.at then table.remove(delayed, i); d.fn() end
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
        if not due and cur.multi and cur.multi.legs then
            local nxt = cur.multi.legs[(cur.stopIdx or 1) + 1]
            local legs = nxt and nxt.it and nxt.it.legs
            if legs then
                for _, ml in ipairs(legs) do
                    if (ml.mode == "boat" or ml.mode == "zeppelin" or ml.mode == "tram") and not ml.estimatedWait then
                        local dep = (ml.depart or 0) + (ml.wait or 0)
                        local depKey = floor(dep * 10 + 0.5)
                        if st + 1e-6 >= dep - 5 and cur.lastDepTriggered ~= depKey then
                            due = true
                            cur.lastDepTriggered = depKey
                        end
                        break
                    end
                end
            end
        end
        if due then pauseRefresh(st, map, x, y) end
        return
    end
    local d = cur.dest
    if map == d.map and hyp(x, y, d.x, d.y) <= ARRIVE_YARDS then arrived(); return end
    if Jobs.ForegroundBusy() then return end
    local onTaxi = select(2, WS.Quiet("UnitOnTaxi", UnitOnTaxi, "player"))
    if not WS.IsSecret(onTaxi) and onTaxi then return end
    -- aboard a boat, zeppelin or tram: no re-plans until it should have arrived
    local st = State.Now()
    local l = Nav.CurrentLeg(cur.res and cur.res.best, st)
    if l and (l.mode == "boat" or l.mode == "zeppelin" or l.mode == "tram") and st > l.depart + (l.wait or 0)
        and hyp(x, y, l.from.px or l.from.x, l.from.py or l.from.y) > 40 and st < l.arrive + 20 then return end
    local due = cur._needsReplan or (t - (cur.lastPlan or 0) >= REPLAN_EVERY)
    local since = t - (cur.lastPlan or 0)
    if Spirit.IsActive() and since >= 5 then
        if (Spirit.offPath or 0) > OFF_PATH then due = true end
        -- end of this leg; standing at a dock keeps this true, so not more than every 10 s
        if since >= 10 and Spirit.remaining and Spirit.remaining < 8 then due = true end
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
for _, e in ipairs({ "ADDON_LOADED", "PLAYER_LOGIN", "PLAYER_ENTERING_WORLD", "PLAYER_CONTROL_GAINED", "HEARTHSTONE_BOUND",
    "TAXIMAP_OPENED", "UI_INFO_MESSAGE" }) do register(e) end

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
                if ev == "land" and cur and not fl.aborted then
                    if cur.pausedAtStop then cur.lastRefresh = -1e9 else cur.lastPlan = -1e9 end
                end
                notify("flight", ev, fl)
            end)
        end
        after(3, function() State.RefreshTaxi() end)
        Print("loaded. Open the search with /transit, the minimap button or a key binding.")
    elseif event == "PLAYER_ENTERING_WORLD" or event == "PLAYER_CONTROL_GAINED" then
        if cur and not cur.pausedAtStop then after(1.5, function() if cur and not cur.pausedAtStop and not Jobs.ForegroundBusy() then replan() end end) end
    elseif event == "HEARTHSTONE_BOUND" then
        State.OnHearthBound()
        Print("hearthstone bind point recorded.")
    elseif event == "TAXIMAP_OPENED" then
        local n = State.CaptureTaxiMap()
        if n > 0 then
            Print(n .. " flight master(s) recorded.")
            if cur then if cur.pausedAtStop then cur.lastRefresh = -1e9 else cur.lastPlan = -1e9 end end
        end
    elseif event == "UI_INFO_MESSAGE" then
        local learned = State.OnNewTaxiPath(arg2)
        if learned then
            Print("flight master recorded: " .. learned .. ".")
            if cur then if cur.pausedAtStop then cur.lastRefresh = -1e9 else cur.lastPlan = -1e9 end end
        end
    end
end)
events:SetScript("OnUpdate", onUpdate)
