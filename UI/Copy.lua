-------------------------------------------------------------------------------
--  Transit UI/Copy.lua - the words every surface uses for a route: mode names
--  and icons, place names ("Ratchet dock"), leg lines ("Fly to Gadgetzan ·
--  2 stops"), live badges ("departs 1:20", "tight · ..."), alternative chip
--  labels and the one-line trip summary (home-screen widget, notifications).
--  Frame-free: the route sheet, the pill, the palette, the phone apps and the
--  alerts all read WS.Copy; WS.RouteSheet keeps aliases of the old names.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local Copy = {}
WS.Copy = Copy
local K, Cat, Nav = WS.Kit, WS.Catalog, WS.Nav
local C = K.C
local floor = math.floor

Copy.MODE = { walk = "Walk", ride = "Ride", fly = "Flight", boat = "Boat", zeppelin = "Zeppelin", tram = "Tram", portal = "Portal", hearth = "Hearthstone", teleport = "Teleport" }
Copy.ICON = { walk = "walk", ride = "mount", fly = "flight", boat = "boat", zeppelin = "zeppelin", tram = "tram", portal = "portal", hearth = "hearth", teleport = "teleport" }
Copy.TRANSPORT = { boat = true, zeppelin = true, tram = true }
Copy.GROUND = { walk = true, ride = true }
Copy.PLACE_WORD = { zeppelin = "tower", boat = "dock", tram = "station" }
local MODE, TRANSPORT, GROUND, PLACE_WORD = Copy.MODE, Copy.TRANSPORT, Copy.GROUND, Copy.PLACE_WORD

local function isSecret(v) return WS.IsSecret ~= nil and WS.IsSecret(v) end
local function plainStr(v) return (not isSecret(v) and type(v) == "string") and v or nil end
local function plainTbl(v) return (not isSecret(v) and type(v) == "table") and v or nil end
local function num(v)
    if WS.Num then return WS.Num(v) end
    if isSecret(v) or type(v) ~= "number" or v ~= v or v == math.huge or v == -math.huge then return nil end
    return v
end
local function trim(s) return (string.gsub(s, "^%s*(.-)%s*$", "%1")) end
local function stripParens(s)
    s = string.gsub(s, "%s*%b()", "")
    if string.find(s, "[()]") then s = string.gsub((string.gsub(s, "[()]+", " ")), "%s+", " ") end
    return trim(s)
end
local function cleanVia(v)
    v = plainTbl(v)
    if not v then return nil end
    local out
    for i = 1, #v do
        local s = plainStr(v[i])
        if s and s ~= "" then out = out or {}; out[#out + 1] = s end
    end
    return out
end

-- 1234 -> "1,234"
function Copy.Yards(n)
    n = floor(math.max(0, num(n) or 0) + 0.5)
    if n >= 1000 then return string.format("%d,%03d", floor(n / 1000), n % 1000) end
    return tostring(n)
end
local yd = Copy.Yards

-- a stop's name: "Your location", no "Hearthstone: " or "(...)", plus the dock word before a transport leg
function Copy.PlaceName(p, nextLeg)
    p = plainTbl(p)
    nextLeg = plainTbl(nextLeg)
    local n = (p and plainStr(p.name)) or "?"
    if n == "You" or n == "Start" then return "Your location" end
    n = string.gsub(n, "^Hearthstone: ", "")
    n = stripParens(n)
    if n == "" then n = "?" end
    local nm = nextLeg and plainStr(nextLeg.mode)
    local w = nm and PLACE_WORD[nm]
    if w and not string.find(string.lower(n), w, 1, true) then n = n .. " " .. (nm == "zeppelin" and "zeppelin tower" or w) end
    return n
end

function Copy.TownOf(p)
    p = plainTbl(p)
    local n = (p and plainStr(p.name)) or "?"
    local t = Cat.Town((string.gsub(n, "^Hearthstone: ", "")))
    return t ~= "" and t or "?"
end
local town = Copy.TownOf

-- "Walk 120 yd", "Fly to Gadgetzan · 1 stop", "Zeppelin to Undercity", ...
function Copy.LegText(l)
    l = plainTbl(l)
    if not l then return "?" end
    local m = plainStr(l.mode)
    if not m then return "?" end
    if m == "walk" then return "Walk " .. yd(l.yards) .. " yd"
    elseif m == "ride" then return "Ride " .. yd(l.yards) .. " yd"
    elseif m == "fly" then
        local via = cleanVia(l.via)
        return "Fly to " .. town(l.to) .. ((via and #via > 0) and (" · " .. #via .. (#via == 1 and " stop" or " stops")) or "")
    elseif TRANSPORT[m] then return MODE[m] .. " to " .. town(l.to)
    elseif m == "portal" then return "Portal to " .. town(l.to)
    elseif m == "hearth" then return "Hearthstone to " .. town(l.to)
    elseif m == "teleport" then
        local to = plainTbl(l.to)
        local tn = to and plainStr(to.name)
        local head = tn and string.match(tn, "^(.-): ")
        if head and head ~= "" then return head end
        local stripped = tn and stripParens(tn)
        return (stripped and stripped ~= "") and stripped or "Teleport"
    end
    return m
end

-- the live badge of a leg (departures, cooldowns) -> text, colour
function Copy.Badge(l, t)
    l = plainTbl(l)
    if not l then return nil end
    local m = plainStr(l.mode)
    local now = num(t)
    if m and TRANSPORT[m] then
        local dep = num(l.depart)
        if not (dep and now) then return nil end
        local left = dep + (num(l.wait) or 0) - now
        if left < 0 then return "departed", C.text2 end
        local est = not isSecret(l.estimatedWait) and l.estimatedWait
        local s = "departs " .. (est and "about " or "") .. K.Dur(left)
        if not isSecret(l.tight) and l.tight then return "tight · " .. s, C.amber end
        return s, C.teal
    elseif m == "hearth" or m == "teleport" then
        local dep, w = num(l.depart), num(l.wait) or 0
        if dep and now and w > 0.5 then
            local left = dep + w - now
            if left > 0 then return "ready " .. K.Dur(left), C.teal end
        end
    elseif m == "fly" and not isSecret(l.splitFlight) and l.splitFlight then
        local at = plainStr(l.splitRebookAt)
        local to = plainTbl(l.to)
        if at and to and plainStr(to.name) == at then
            -- a land-and-rebook split that beats the one-click flight (Core/Router.lua)
            return "Land & re-book · saves " .. floor((num(l.savedSeconds) or 0) + 0.5) .. "s", C.teal
        end
    end
    return nil
end

local function legsOf(it)
    it = plainTbl(it)
    return it and plainTbl(it.legs) or nil
end
local function firstVehicle(it)
    local legs = legsOf(it)
    if not legs then return nil end
    for _, raw in ipairs(legs) do
        local l = plainTbl(raw)
        local m = l and plainStr(l.mode)
        if m and not GROUND[m] then return l end
    end
end
-- the first town only this itinerary's vehicles reach ("Via Grom'gol")
local function uniqueTown(its, i)
    local legs = legsOf(its[i])
    if not legs then return nil end
    for _, raw in ipairs(legs) do
        local l = plainTbl(raw)
        local m = l and plainStr(l.mode)
        if m and not GROUND[m] then
            local tn, shared = town(l.to), false
            for j, o in ipairs(its) do
                if j ~= i then
                    local olegs = legsOf(o)
                    if olegs then
                        for _, oraw in ipairs(olegs) do
                            local ol = plainTbl(oraw)
                            local om = ol and plainStr(ol.mode)
                            if om and not GROUND[om] and town(ol.to) == tn then shared = true end
                        end
                    end
                end
            end
            if not shared then return "Via " .. tn end
        end
    end
end
-- the first hearthstone / teleport leg of an itinerary, wherever it stands (not only the first vehicle)
local function cooldownLeg(it)
    local legs = legsOf(it)
    if not legs then return nil end
    for _, raw in ipairs(legs) do
        local l = plainTbl(raw)
        local m = l and plainStr(l.mode)
        if m == "hearth" or m == "teleport" then return l end
    end
end
Copy.CooldownLeg = cooldownLeg

-- chip labels: the distinguishing leg + total ("Zeppelin · 10:56", "Via Grom'gol · 14:27");
-- a hearthstone / teleport after another vehicle is named too ("Boat + Hearthstone · 12:01")
function Copy.ChipLabels(its)
    its = plainTbl(its)
    local out = {}
    if not its then return out end
    for i, rawIt in ipairs(its) do
        local it = plainTbl(rawIt)
        local legs = legsOf(it)
        local f, label = firstVehicle(it), nil
        local sa = it and plainStr(it.splitAlternative)
        if sa == "direct" then label = "Direct"
        elseif sa == "split" and legs then
            for _, raw in ipairs(legs) do
                local l = plainTbl(raw)
                local at = l and not isSecret(l.splitFlight) and l.splitFlight and plainStr(l.splitRebookAt)
                if at then label = "Split via " .. (string.match(at, "^[^,]+") or at); break end
            end
        end
        if label then -- a split-ticket pair keeps its own wording
        elseif not f then
            local l1 = legs and plainTbl(legs[1])
            label = (l1 and plainStr(l1.mode) == "ride") and "Ride" or "Walk"
        else
            local fm = plainStr(f.mode) or "?"
            local unique = true
            for j, o in ipairs(its) do local g = j ~= i and firstVehicle(o); if g and plainStr(g.mode) == fm then unique = false end end
            if unique then label = MODE[fm] or fm else label = uniqueTown(its, i) end
            local cd = cooldownLeg(it)
            local cdm = cd and plainStr(cd.mode)
            if cd and cd ~= f and cdm then label = (label or MODE[fm] or fm) .. " + " .. (MODE[cdm] or cdm) end
        end
        out[i] = (label or ("Option " .. i)) .. " · " .. K.Dur(it and it.seconds)
    end
    return out
end

-- copper -> "4s 50c" (the client's coin string when it has one)
function Copy.Money(copper)
    local n = num(copper) or 0
    copper = math.max(0, floor(n + 0.5))
    if type(GetCoinTextureString) == "function" then
        local ok, s = pcall(GetCoinTextureString, copper)
        if ok and plainStr(s) and s ~= "" then return s end
    end
    local g, sv, c = floor(copper / 10000), floor(copper / 100) % 100, copper % 100
    local parts = {}
    if g > 0 then parts[#parts + 1] = g .. "g" end
    if sv > 0 then parts[#parts + 1] = sv .. "s" end
    if c > 0 or #parts == 0 then parts[#parts + 1] = c .. "c" end
    return table.concat(parts, " ")
end

local function spellName(l)
    l = plainTbl(l)
    local id = l and num(l.spell)
    if id and C_Spell and C_Spell.GetSpellName then
        local ok, n = pcall(C_Spell.GetSpellName, id)
        if ok and plainStr(n) and n ~= "" then return n end
    end
    return nil
end

local costByPath, costGraph
local function flightCost(l)
    l = plainTbl(l)
    if not l then return 0 end
    local c = num(l.cost)
    if c and c > 0 then return c end
    local hops = plainTbl(l.hops)
    if not hops or type(TransitGraph) ~= "table" or type(TransitGraph.flights) ~= "table" then return 0 end
    if costGraph ~= TransitGraph.flights then
        costByPath, costGraph = {}, TransitGraph.flights
        for _, f in ipairs(costGraph) do
            if type(f.pathId) == "number" and type(f.cost) == "number" then costByPath[f.pathId] = f.cost end
        end
    end
    local sum = 0
    for _, rawPid in ipairs(hops) do
        local pid = num(rawPid)
        if pid then sum = sum + (costByPath[pid] or 0) end
    end
    return sum
end

-- the numbers behind alternative i of its (chip tooltips) -> { seconds, slower, walk, dockWait, cost, uses }
function Copy.AltStats(its, i)
    its = plainTbl(its)
    if not its then return nil end
    local idx = num(i)
    local it = idx and plainTbl(its[idx])
    local legs = legsOf(it)
    if not legs then return nil end
    local secs = num(it.seconds) or 0
    local fastest = secs
    for _, rawO in ipairs(its) do
        local o = plainTbl(rawO)
        local os = o and num(o.seconds)
        if os and os < fastest then fastest = os end
    end
    local st = { seconds = secs, slower = math.max(0, secs - fastest), walk = 0, dockWait = 0, cost = 0 }
    for _, rawL in ipairs(legs) do
        local l = plainTbl(rawL)
        local m = l and plainStr(l.mode)
        if m and GROUND[m] then st.walk = st.walk + (num(l.yards) or 0)
        elseif m and TRANSPORT[m] then st.dockWait = st.dockWait + (num(l.wait) or 0)
        elseif m == "fly" then st.cost = st.cost + flightCost(l) end
    end
    local cd = cooldownLeg(it)
    if cd then st.uses = (plainStr(cd.mode) == "hearth") and "Hearthstone" or (spellName(cd) or Copy.LegText(cd)) end
    return st
end

-- alternative chip tooltip lines (frame-free; the sheet adds them to GameTooltip)
function Copy.AltTip(its, i)
    local st = Copy.AltStats(its, i)
    if not st then return nil end
    local lines = { "Total " .. K.Dur(st.seconds), (st.slower < 1) and "Fastest" or ("+" .. K.Dur(st.slower) .. " slower") }
    if st.walk >= 1 then lines[#lines + 1] = yd(st.walk) .. " yd walk" end
    if st.dockWait >= 1 then lines[#lines + 1] = K.Dur(st.dockWait) .. " dock wait" end
    if st.cost > 0 then lines[#lines + 1] = Copy.Money(st.cost) .. " flight cost" end
    if st.uses then lines[#lines + 1] = "Uses " .. st.uses end
    return lines
end

-- timeline leg tooltip lines (frame-free): title first, then what the one-line row leaves out
function Copy.LegTip(l, t)
    l = plainTbl(l)
    if not l then return nil end
    local lines = { Copy.LegText(l) }
    local m = plainStr(l.mode)
    if m == "fly" then
        local via = cleanVia(l.via)
        if via and #via > 0 then lines[#lines + 1] = "Via " .. table.concat(via, ", ") end
        local hops = (via and #via or 0) + 1
        lines[#lines + 1] = hops .. (hops == 1 and " hop" or " hops")
        local cost = flightCost(l)
        if cost > 0 then lines[#lines + 1] = "Cost " .. Copy.Money(cost) end
        local lrn = not isSecret(l.learned) and l.learned
        local est = not isSecret(l.estimatedTime) and l.estimatedTime
        lines[#lines + 1] = lrn and "Duration learned from your flights" or (est and "Duration estimated" or "Duration from game data")
        local rebook = not isSecret(l.splitFlight) and l.splitFlight and plainStr(l.splitRebookAt)
        if rebook then
            lines[#lines + 1] = "Land & re-book at " .. (string.match(rebook, "^[^,]+") or rebook) .. " to save " .. K.Dur(num(l.savedSeconds) or 0)
        end
    elseif m and TRANSPORT[m] then
        local vessel = plainStr(l.vessel)
        if vessel and vessel ~= "" then lines[#lines + 1] = vessel end
        lines[#lines + 1] = town(l.from) .. " to " .. town(l.to)
        local w = num(l.wait) or 0
        local est = not isSecret(l.estimatedWait) and l.estimatedWait
        if w >= 1 then lines[#lines + 1] = "Wait " .. K.Dur(w) .. (est and " estimated" or " live synced") end
        if not isSecret(l.tight) and l.tight then
            local margin = num(l.margin)
            lines[#lines + 1] = "Tight boarding" .. (margin and (" · " .. floor(margin + 0.5) .. "s to spare") or "")
        end
    elseif m and GROUND[m] then
        lines[#lines + 1] = yd(l.yards) .. " yd on foot" .. ((m == "ride") and " (mounted)" or "")
        local how = plainStr(l.how)
        if how == "terrain" then lines[#lines + 1] = "Terrain-true path"
        elseif how == "nonet" then lines[#lines + 1] = "Straight-line estimate" end
        local st = Nav and Nav.Settings and Nav.Settings() or {}
        lines[#lines + 1] = (st.preferRoads ~= false and "Roads preferred" or "Roads not preferred") .. " · " .. (st.allowDropShortcuts ~= false and "safe drops on" or "safe drops off")
    elseif m == "hearth" or m == "teleport" then
        local w, dep, now = num(l.wait) or 0, num(l.depart), num(t)
        if w > 0.5 and dep and now then
            local left = dep + w - now
            if left > 0 then lines[#lines + 1] = "Ready in " .. K.Dur(left) end
        end
        lines[#lines + 1] = "Uses " .. ((m == "hearth") and "Hearthstone" or (spellName(l) or Copy.LegText(l)))
    elseif m == "portal" then
        if plainTbl(l.from) then lines[#lines + 1] = town(l.from) .. " to " .. town(l.to) end
    end
    return lines
end

-- the trip at time t in three lines -> { label, title, text } (phone widget, alerts), or nil without a plan
function Copy.TripSummary(trip, t)
    trip = plainTbl(trip)
    local res = trip and plainTbl(trip.res)
    local it = res and plainTbl(res.best)
    if not it then return nil end
    t = num(t) or (WS.State and WS.State.Now()) or 0
    local l = Nav and Nav.CurrentLeg and Nav.CurrentLeg(it, t)
    local badge = l and Copy.Badge(l, t)
    local dest = plainTbl(trip.dest)
    local destName = (dest and plainStr(dest.name)) or "?"
    local tail = (l and (" · " .. Copy.LegText(l)) or "") .. (badge and (" · " .. badge) or "")
    local stops = plainTbl(trip.stops)
    if stops and #stops >= 2 then
        local idx, n = num(trip.stopIdx) or 1, #stops
        local frac = string.format("%d/%d", idx, n)
        if not isSecret(trip.pausedAtStop) and trip.pausedAtStop and idx < n then
            local nxt = plainTbl(stops[idx + 1])
            local multi = plainTbl(trip.multi)
            local mlegs = multi and plainTbl(multi.legs)
            local legPlan = mlegs and plainTbl(mlegs[idx + 1])
            local legIt = legPlan and plainTbl(legPlan.it)
            local eta = (legPlan and num(legPlan.seconds)) or (legIt and num(legIt.seconds))
            return {
                label = "Waiting · " .. frac,
                title = "Next: " .. ((nxt and plainStr(nxt.name)) or "?"),
                text = "Tap Next in pill" .. (eta and (" · " .. K.Dur(eta)) or ""),
            }
        end
        return { label = "Navigating", title = frac .. " · " .. destName, text = "Arrive in " .. K.Dur((num(it.arrive) or t) - t) .. tail }
    end
    return { label = "Navigating", title = destName, text = "Arrive in " .. K.Dur((num(it.arrive) or t) - t) .. tail }
end
