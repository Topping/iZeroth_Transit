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
    elseif m == "teleport" then return string.match(l.to.name or "", "^(.*): ") or string.gsub(l.to.name or "Teleport", "%s*%(.-%)", "") end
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
-- chip labels: the distinguishing leg + total ("Zeppelin · 10:56", "Via Grom'gol · 14:27")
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
        end
        out[i] = (label or ("Option " .. i)) .. " · " .. K.Dur(it.seconds)
    end
    return out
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
