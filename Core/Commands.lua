-------------------------------------------------------------------------------
--  Transit Core/Commands.lua - the /transit slash command: open the search,
--  `/transit <place>` (plan, print the itinerary to chat, follow: debugging),
--  pin / rest / mail / friend / departures / minimap, stop, status and the
--  planner self-test.
--  Loaded right after Core/Main.lua; drives the trip only through WS.Nav.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local State, Router, Spirit, Jobs, Nav = WS.State, WS.Router, WS.Spirit, WS.Jobs, WS.Nav
local Print = WS.Print
local floor, abs = math.floor, math.abs

local lastCands    -- candidates of the last ambiguous /transit
local said = {}    -- one-time messages
local function once(key, msg) if not said[key] then said[key] = true; Print(msg) end end
local function clock() return debugprofilestop and debugprofilestop() or 0 end

local function MMSS(s)
    local neg = s < 0
    s = floor(abs(s) + 0.5)
    local h, m, se = floor(s / 3600), floor((s % 3600) / 60), s % 60
    local body = h > 0 and string.format("%d:%02d:%02d", h, m, se) or string.format("%02d:%02d", m, se)
    return (neg and "-" or "") .. body
end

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
    local trip = Nav.Trip()
    if trip then Print("active: to " .. tostring(trip.dest.name) .. (Spirit.IsActive() and string.format(", %.0f yd off the path", Spirit.offPath or 0) or ", no ground path right now")) end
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
    "/transit departures  - the live board of boats, zeppelins and trams (Esc closes it)",
    "/transit minimap  - show or hide the minimap button",
    "/transit stop  |  /transit status  |  /transit selftest  |  /transit ui (component gallery)",
}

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
    elseif cmd == "stop" then Nav.Stop("stopped.")
    elseif cmd == "status" then status()
    elseif cmd == "selftest" then selftest()
    elseif cmd == "pin" then
        local d, why = Nav.PinDest()
        if d then go(d) else Print(why) end
    elseif cmd == "rest" then
        if WS.POI and WS.POI.HasCategory and WS.POI.HasCategory("rest", State.Class()) then ui("PlanNearest", "rest")
        else Print("nearest rest area is unavailable: no POI provider is loaded") end
    elseif cmd == "mail" or cmd == "mailbox" then
        if WS.POI and WS.POI.HasCategory and WS.POI.HasCategory("mail", State.Class()) then ui("PlanNearest", "mail")
        else Print("nearest mailbox is unavailable: no POI provider is loaded") end
    elseif cmd == "friend" then ui("OpenFriends", arg)
    elseif cmd == "departures" or cmd == "board" then ui("ToggleDepartures")
    elseif cmd == "minimap" then ui("ToggleMinimapButton")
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
SLASH_TRANSIT1 = "/transit"
if not SlashCmdList then SlashCmdList = {} end
SlashCmdList.TRANSIT = command
