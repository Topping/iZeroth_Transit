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

-- 1234 -> "1,234"
function Copy.Yards(n)
    n = floor((n or 0) + 0.5)
    if n >= 1000 then return string.format("%d,%03d", floor(n / 1000), n % 1000) end
    return tostring(n)
end
local yd = Copy.Yards

-- a stop's name: "Your location", no "Hearthstone: " or "(...)", plus the dock word before a transport leg
function Copy.PlaceName(p, nextLeg)
    local n = p and p.name or "?"
    if n == "You" or n == "Start" then return "Your location" end
    n = string.gsub(n, "^Hearthstone: ", "")
    n = string.gsub(n, "%s*%(.-%)", "")
    local w = nextLeg and PLACE_WORD[nextLeg.mode]
    if w and not string.find(string.lower(n), w, 1, true) then n = n .. " " .. (nextLeg.mode == "zeppelin" and "zeppelin tower" or w) end
    return n
end

function Copy.TownOf(p) return Cat.Town(string.gsub(p and p.name or "?", "^Hearthstone: ", "")) end
local town = Copy.TownOf

-- "Walk 120 yd", "Fly to Gadgetzan · 1 stop", "Zeppelin to Undercity", ...
function Copy.LegText(l)
    local m = l.mode
    if m == "walk" then return "Walk " .. yd(l.yards) .. " yd"
    elseif m == "ride" then return "Ride " .. yd(l.yards) .. " yd"
    elseif m == "fly" then return "Fly to " .. town(l.to) .. ((l.via and #l.via > 0) and (" · " .. #l.via .. (#l.via == 1 and " stop" or " stops")) or "")
    elseif TRANSPORT[m] then return MODE[m] .. " to " .. town(l.to)
    elseif m == "portal" then return "Portal to " .. town(l.to)
    elseif m == "hearth" then return "Hearthstone to " .. town(l.to)
    elseif m == "teleport" then
        local tn = l.to and l.to.name
        return string.match(tn or "", "^(.*): ") or string.gsub(tn or "Teleport", "%s*%(.-%)", "")
    end
    return m
end

-- the live badge of a leg (departures, cooldowns) -> text, colour
function Copy.Badge(l, t)
    if TRANSPORT[l.mode] then
        local left = l.depart + (l.wait or 0) - t
        if left < 0 then return "departed", C.text2 end
        local s = "departs " .. (l.estimatedWait and "about " or "") .. K.Dur(left)
        if l.tight then return "tight · " .. s, C.amber end
        return s, C.teal
    elseif (l.mode == "hearth" or l.mode == "teleport") and (l.wait or 0) > 0.5 then
        local left = l.depart + l.wait - t
        if left > 0 then return "ready " .. K.Dur(left), C.teal end
    elseif l.mode == "fly" and l.splitFlight and l.splitRebookAt and l.to and l.to.name == l.splitRebookAt then
        -- a land-and-rebook split that beats the one-click flight (Core/Router.lua)
        return "Land & re-book · saves " .. floor((l.savedSeconds or 0) + 0.5) .. "s", C.teal
    end
    return nil
end

local function firstVehicle(it) for _, l in ipairs(it.legs) do if not GROUND[l.mode] then return l end end end
-- the first town only this itinerary's vehicles reach ("Via Grom'gol")
local function uniqueTown(its, i)
    for _, l in ipairs(its[i].legs) do
        if not GROUND[l.mode] then
            local tn, shared = town(l.to), false
            for j, o in ipairs(its) do
                if j ~= i then for _, ol in ipairs(o.legs) do if not GROUND[ol.mode] and town(ol.to) == tn then shared = true end end end
            end
            if not shared then return "Via " .. tn end
        end
    end
end
-- the first hearthstone / teleport leg of an itinerary, wherever it stands (not only the first vehicle)
local function cooldownLeg(it)
    for _, l in ipairs(it.legs) do if l.mode == "hearth" or l.mode == "teleport" then return l end end
end
Copy.CooldownLeg = cooldownLeg

-- chip labels: the distinguishing leg + total ("Zeppelin · 10:56", "Via Grom'gol · 14:27");
-- a hearthstone / teleport after another vehicle is named too ("Boat + Hearthstone · 12:01")
function Copy.ChipLabels(its)
    local out = {}
    for i, it in ipairs(its) do
        local f, label = firstVehicle(it), nil
        if it.splitAlternative == "direct" then label = "Direct"
        elseif it.splitAlternative == "split" then
            for _, l in ipairs(it.legs) do
                if l.splitFlight and l.splitRebookAt then label = "Split via " .. (string.match(l.splitRebookAt, "^[^,]+") or l.splitRebookAt); break end
            end
        end
        if label then -- a split-ticket pair keeps its own wording
        elseif not f then label = (it.legs[1] and it.legs[1].mode == "ride") and "Ride" or "Walk"
        else
            local unique = true
            for j, o in ipairs(its) do local g = j ~= i and firstVehicle(o); if g and g.mode == f.mode then unique = false end end
            if unique then label = MODE[f.mode] or f.mode else label = uniqueTown(its, i) end
            local cd = cooldownLeg(it)
            if cd and cd ~= f then label = (label or MODE[f.mode] or f.mode) .. " + " .. (MODE[cd.mode] or cd.mode) end
        end
        out[i] = (label or ("Option " .. i)) .. " · " .. K.Dur(it.seconds)
    end
    return out
end

-- copper -> "4s 50c" (the client's coin string when it has one)
function Copy.Money(copper)
    local n = WS.Num and WS.Num(copper) or ((not (WS.IsSecret and WS.IsSecret(copper))) and tonumber(copper)) or 0
    copper = math.max(0, floor(n + 0.5))
    if type(GetCoinTextureString) == "function" then
        local ok, s = pcall(GetCoinTextureString, copper)
        if ok and type(s) == "string" and not (WS.IsSecret and WS.IsSecret(s)) and s ~= "" then return s end
    end
    local g, sv, c = floor(copper / 10000), floor(copper / 100) % 100, copper % 100
    local parts = {}
    if g > 0 then parts[#parts + 1] = g .. "g" end
    if sv > 0 then parts[#parts + 1] = sv .. "s" end
    if c > 0 or #parts == 0 then parts[#parts + 1] = c .. "c" end
    return table.concat(parts, " ")
end

local function spellName(l)
    local raw = l and l.spell
    local id = (not (WS.IsSecret and WS.IsSecret(raw))) and tonumber(raw) or nil
    if id and C_Spell and C_Spell.GetSpellName then
        local ok, n = pcall(C_Spell.GetSpellName, id)
        if ok and type(n) == "string" and not (WS.IsSecret and WS.IsSecret(n)) and n ~= "" then return n end
    end
    return nil
end

local costByPath, costGraph
local function flightCost(l)
    local c = (not (WS.IsSecret and WS.IsSecret(l.cost))) and tonumber(l.cost) or nil
    if c and c > 0 then return c end
    if type(l.hops) ~= "table" or type(TransitGraph) ~= "table" or type(TransitGraph.flights) ~= "table" then return 0 end
    if costGraph ~= TransitGraph.flights then
        costByPath, costGraph = {}, TransitGraph.flights
        for _, f in ipairs(costGraph) do
            if type(f.pathId) == "number" and type(f.cost) == "number" then costByPath[f.pathId] = f.cost end
        end
    end
    local sum = 0
    for _, pid in ipairs(l.hops) do sum = sum + (costByPath[pid] or 0) end
    return sum
end

-- the numbers behind alternative i of its (chip tooltips) -> { seconds, slower, walk, dockWait, cost, uses }
function Copy.AltStats(its, i)
    if type(its) ~= "table" then return nil end
    local it = its[i]
    if not (it and type(it.legs) == "table") then return nil end
    local secs = tonumber(it.seconds) or 0
    local fastest = secs
    for _, o in ipairs(its) do
        local os = type(o) == "table" and tonumber(o.seconds) or nil
        if os and os < fastest then fastest = os end
    end
    local st = { seconds = secs, slower = math.max(0, secs - fastest), walk = 0, dockWait = 0, cost = 0 }
    for _, l in ipairs(it.legs) do
        if GROUND[l.mode] then st.walk = st.walk + (tonumber(l.yards) or 0)
        elseif TRANSPORT[l.mode] then st.dockWait = st.dockWait + (tonumber(l.wait) or 0)
        elseif l.mode == "fly" then st.cost = st.cost + flightCost(l) end
    end
    local cd = cooldownLeg(it)
    if cd then st.uses = (cd.mode == "hearth") and "Hearthstone" or (spellName(cd) or Copy.LegText(cd)) end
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
    if type(l) ~= "table" then return nil end
    local lines = { Copy.LegText(l) }
    local m = l.mode
    if m == "fly" then
        local via = type(l.via) == "table" and l.via or nil
        if via and #via > 0 then lines[#lines + 1] = "Via " .. table.concat(via, ", ") end
        local hops = (via and #via or 0) + 1
        lines[#lines + 1] = hops .. (hops == 1 and " hop" or " hops")
        local cost = flightCost(l)
        if cost > 0 then lines[#lines + 1] = "Cost " .. Copy.Money(cost) end
        lines[#lines + 1] = l.learned and "Duration learned from your flights" or (l.estimatedTime and "Duration estimated" or "Duration from game data")
        if l.splitFlight and type(l.splitRebookAt) == "string" then
            lines[#lines + 1] = "Land & re-book at " .. (string.match(l.splitRebookAt, "^[^,]+") or l.splitRebookAt) .. " to save " .. K.Dur(l.savedSeconds or 0)
        end
    elseif TRANSPORT[m] then
        if type(l.vessel) == "string" and l.vessel ~= "" then lines[#lines + 1] = l.vessel end
        lines[#lines + 1] = town(l.from) .. " to " .. town(l.to)
        local w = tonumber(l.wait) or 0
        if w >= 1 then lines[#lines + 1] = "Wait " .. K.Dur(w) .. (l.estimatedWait and " estimated" or " live synced") end
        if l.tight then lines[#lines + 1] = "Tight boarding" .. (type(l.margin) == "number" and (" · " .. floor(l.margin + 0.5) .. "s to spare") or "") end
    elseif GROUND[m] then
        lines[#lines + 1] = yd(l.yards) .. " yd on foot" .. ((m == "ride") and " (mounted)" or "")
        if l.how == "terrain" then lines[#lines + 1] = "Terrain-true path"
        elseif l.how == "nonet" then lines[#lines + 1] = "Straight-line estimate" end
        local st = Nav and Nav.Settings and Nav.Settings() or {}
        lines[#lines + 1] = (st.preferRoads ~= false and "Roads preferred" or "Roads not preferred") .. " · " .. (st.allowDropShortcuts ~= false and "safe drops on" or "safe drops off")
    elseif m == "hearth" or m == "teleport" then
        local w = tonumber(l.wait) or 0
        if w > 0.5 and type(l.depart) == "number" and type(t) == "number" then
            local left = l.depart + w - t
            if left > 0 then lines[#lines + 1] = "Ready in " .. K.Dur(left) end
        end
        lines[#lines + 1] = "Uses " .. ((m == "hearth") and "Hearthstone" or (spellName(l) or Copy.LegText(l)))
    elseif m == "portal" then
        if l.from then lines[#lines + 1] = town(l.from) .. " to " .. town(l.to) end
    end
    return lines
end

-- the trip at time t in three lines -> { label, title, text } (phone widget, alerts), or nil without a plan
function Copy.TripSummary(trip, t)
    if not (trip and trip.res and trip.res.best) then return nil end
    local it = trip.res.best
    t = t or (WS.State and WS.State.Now()) or 0
    local l = Nav and Nav.CurrentLeg and Nav.CurrentLeg(it, t)
    local badge = l and Copy.Badge(l, t)
    local destName = tostring(trip.dest and trip.dest.name or "?")
    local tail = (l and (" · " .. Copy.LegText(l)) or "") .. (badge and (" · " .. badge) or "")
    if trip.stops and #trip.stops >= 2 then
        local idx, n = trip.stopIdx or 1, #trip.stops
        local frac = string.format("%d/%d", idx, n)
        if trip.pausedAtStop and idx < n then
            local nxt = trip.stops[idx + 1]
            local legPlan = trip.multi and trip.multi.legs and trip.multi.legs[idx + 1]
            local eta = (legPlan and legPlan.seconds) or (legPlan and legPlan.it and legPlan.it.seconds)
            return {
                label = "Waiting · " .. frac,
                title = "Next: " .. tostring(nxt and nxt.name or "?"),
                text = "Tap Next in pill" .. (eta and (" · " .. K.Dur(eta)) or ""),
            }
        end
        return { label = "Navigating", title = frac .. " · " .. destName, text = "Arrive in " .. K.Dur((it.arrive or t) - t) .. tail }
    end
    return { label = "Navigating", title = destName, text = "Arrive in " .. K.Dur((it.arrive or t) - t) .. tail }
end
