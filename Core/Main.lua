-------------------------------------------------------------------------------
--  Transit Core/Main.lua - glue: the trip being followed (WS.Nav: plan,
--  estimate, follow, stop, re-plan), /transit commands, events and the per-frame
--  driver. Presentation lives in UI/*; the itinerary goes to chat only for
--  `/transit <name>` (debugging). Planning runs in Core/Jobs.lua coroutines.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local State, Router, Spirit, WN, Jobs = WS.State, WS.Router, WS.Spirit, WS.WalkNet, WS.Jobs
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
WS.timing = {}

local function clock() return debugprofilestop and debugprofilestop() or 0 end
local function hyp(ax, ay, bx, by) local dx, dy = ax - bx, ay - by; return math.sqrt(dx * dx + dy * dy) end
local function now() return GetTime and GetTime() or 0 end
local function after(sec, fn) delayed[#delayed + 1] = { at = now() + sec, fn = fn } end
local function once(key, msg) if not said[key] then said[key] = true; Print(msg) end end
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
function Nav.Settings()
    local db = State.DB()
    if type(db.ui) ~= "table" then db.ui = {} end
    local s = db.ui
    if s.useHearth == nil then s.useHearth = true end
    if s.useTeleports == nil then s.useTeleports = true end
    if s.minimapRoute == nil then s.minimapRoute = true end
    if s.corpseRoute == nil then s.corpseRoute = true end
    if s.allowFriendLoc == nil then s.allowFriendLoc = true end
    return s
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
    local map, px, py = State.PlayerPos()
    local l = res.best.legs[1]
    local Terrain = WS.Terrain
    if l and (l.mode == "walk" or l.mode == "ride") and l.from.map == map then
        -- a terrain path (Polestar) to this leg's end that still fits is kept as it is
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
            end)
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
        for i, l in ipairs(trip.res.best.legs) do
            if (l.mode == "walk" or l.mode == "ride") and l.parts then polys[i] = Router.LegPolyline(TransitGraph, trip.side, l) end
        end
        if cur ~= trip then return end
        trip.polys = polys
        -- over real terrain where the walking router has the map: the first leg takes the
        -- path being followed, the later legs (between fixed points) are found once and kept
        local T = WS.Terrain
        if T then
            for i, l in ipairs(trip.res.best.legs) do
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
    Jobs.Foreground("plan", function()
        local ctx, info = State.BuildCtx(dest)
        if not ctx then cb(nil, info); return end
        ctx.bans = Nav.SettingBans(dest)
        withTerrain(ctx, 2.0)
        local t0, f0 = clock(), WN.stats.fieldMs
        local res = Router.Plan(TransitGraph, ctx)
        WS.timing.planWall, WS.timing.planFieldMs = clock() - t0, WN.stats.fieldMs - f0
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

-- Follow itinerary `sel` (1 = best, 2.. = alternatives) of a plan.
function Nav.Follow(dest, res, sel, ctx, opts)
    sel = sel or 1
    local it = (sel == 1) and res.best or res.alternatives[sel - 1] or res.best
    local side = it.side or res.best.side or Router.SideOf(ctx and ctx.faction)
    cur = { dest = dest, res = { best = it, alternatives = {} }, plan = res, sel = sel, ctx = ctx, side = side,
            bans = Router.BansOf(it.banned, Nav.SettingBans(dest)), lastPlan = now(), fromCommand = opts and opts.fromCommand }
    local trip = cur
    Jobs.Foreground("follow", function()
        if cur ~= trip then return end
        startSpirit(trip.res, side)
        computePolys(trip)
    end)
    notify("start", trip)
    return trip
end

local function replan()
    local trip = cur
    trip.lastPlan = now()
    Jobs.Foreground("re-plan", function()
        local ctx = State.BuildCtx(trip.dest)
        if not ctx then return end
        ctx.bans, ctx.noAlternatives = trip.bans, true
        withTerrain(ctx, 1.0)
        local t0, f0 = clock(), WN.stats.fieldMs
        local res = Router.Plan(TransitGraph, ctx)
        WS.timing.planWall, WS.timing.planFieldMs = clock() - t0, WN.stats.fieldMs - f0
        if cur ~= trip or not res.best then return end
        trip.res, trip.ctx = res, ctx
        trip.side = res.best.side or trip.side
        trip.riding = nil
        startSpirit(res, trip.side)
        computePolys(trip)
        notify("replan", trip)
    end)
end

-- hearthstone / teleport switches changed: the trip keeps its alternative's bans with the new settings, re-plans soon
function Nav.SettingsChanged()
    if not cur then return end
    local it = cur.sel == 1 and cur.plan.best or cur.plan.alternatives[cur.sel - 1]
    cur.bans = Router.BansOf(it and it.banned, Nav.SettingBans(cur.dest))
    cur.lastPlan = -1e9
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
    stop(trip.fromCommand and ("arrived at " .. tostring(trip.dest.name) .. ".") or nil)
    notify("arrived", trip)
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
        Print(string.format("self-test: %d passed, %d failed; last field %.0f ms over %d nodes", pass, fail, WN.last.ms or 0, WN.last.nodes or 0))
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
    Print(string.format("last field search: %.1f ms (%s, %d nodes settled, map %s); %d fields, %.0f ms in all",
        WN.last.ms or 0, WN.last.kind or "-", WN.last.nodes or 0, tostring(WN.last.map), WN.stats.fields, WN.stats.fieldMs))
    if WS.timing.planWall then Print(string.format("last plan: %.0f ms wall, %.0f ms in field searches", WS.timing.planWall, WS.timing.planFieldMs or 0)) end
    local s = Nav.Settings()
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
    elseif cmd == "rest" then ui("PlanNearest", "rest")
    elseif cmd == "mail" or cmd == "mailbox" then ui("PlanNearest", "mail")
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
local lastSample, lastCheck = 0, 0
local function onUpdate()
    State.TickClock()
    Jobs.Step()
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
    local d = cur.dest
    if map == d.map and hyp(x, y, d.x, d.y) <= ARRIVE_YARDS then arrived(); return end
    if Jobs.ForegroundBusy() then return end
    local onTaxi = select(2, WS.Quiet("UnitOnTaxi", UnitOnTaxi, "player"))
    if not WS.IsSecret(onTaxi) and onTaxi then return end
    -- aboard a boat, zeppelin or tram: no re-plans until it should have arrived
    local st = State.Now()
    local l = Nav.CurrentLeg(cur.res.best, st)
    if l and (l.mode == "boat" or l.mode == "zeppelin" or l.mode == "tram") and st > l.depart + (l.wait or 0)
        and hyp(x, y, l.from.px or l.from.x, l.from.py or l.from.y) > 40 and st < l.arrive + 20 then return end
    local due = t - (cur.lastPlan or 0) >= REPLAN_EVERY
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
        after(3, function() State.RefreshTaxi() end)
        Print("loaded. Open the search with /transit, the minimap button or a key binding.")
    elseif event == "PLAYER_ENTERING_WORLD" or event == "PLAYER_CONTROL_GAINED" then
        if cur then after(1.5, function() if cur and not Jobs.ForegroundBusy() then replan() end end) end
    elseif event == "HEARTHSTONE_BOUND" then
        State.OnHearthBound()
        Print("hearthstone bind point recorded.")
    elseif event == "TAXIMAP_OPENED" then
        local n = State.CaptureTaxiMap()
        if n > 0 then
            Print(n .. " flight master(s) recorded.")
            if cur then cur.lastPlan = -1e9 end
        end
    elseif event == "UI_INFO_MESSAGE" then
        local learned = State.OnNewTaxiPath(arg2)
        if learned then
            Print("flight master recorded: " .. learned .. ".")
            if cur then cur.lastPlan = -1e9 end
        end
    end
end)
events:SetScript("OnUpdate", onUpdate)
