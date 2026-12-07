-------------------------------------------------------------------------------
--  Transit UI/RouteGeometry.lua - frame-free route geometry shared by the
--  world map (UI/MapLayer.lua) and the phone's Map app (UI/PhoneMap.lua):
--  which legs of a (single- or multi-stop) trip are drawn, in what order and
--  role, under which line budget, as flat map-space polylines.
--  Map space: u = across (0..1 west->east on the uiMap), v = down (0..1 north->
--  south), the convention of C_Map.GetWorldPosFromMapPos corners
--  { cont, x0, y0, x1, y1 } (UI/Catalog.lua Cat.MapCorners). Pure Lua 5.1.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local RG = {}
WS.RouteGeometry = RG

local floor = math.floor

-- the continent uiMap of an instance (when the map hierarchy gives nothing)
RG.CONTINENT_OF_INSTANCE = { [0] = 1415, [1] = 1414, [2991] = 2521 }
-- legs that jump rather than travel: no line between their ends
RG.JUMP = { hearth = true, teleport = true, portal = true }
-- legs drawn dashed (on foot / mounted on the ground)
RG.GROUND = { walk = true, ride = true }

function RG.SameDest(a, b)
    if a == b then return true end
    if not a or not b then return false end
    if a.key and b.key then return a.key == b.key end
    return a.map == b.map and a.x == b.x and a.y == b.y and a.name == b.name
end

-- world (x north, y west) -> map space (u, v) on corners c; nil when degenerate
function RG.WorldToMap(c, x, y)
    if not c or c.y1 == c.y0 or c.x1 == c.x0 or type(x) ~= "number" or type(y) ~= "number" then return nil end
    return (y - c.y0) / (c.y1 - c.y0), (x - c.x0) / (c.x1 - c.x0)
end
-- map space (u, v) -> world (x north, y west) on corners c
function RG.MapToWorld(c, u, v)
    if not c then return nil end
    return c.x0 + v * (c.x1 - c.x0), c.y0 + u * (c.y1 - c.y0)
end

function RG.IsMulti(trip)
    return (trip and type(trip.stops) == "table" and #trip.stops >= 2 and trip.multi and trip.multi.legs) and true or false
end

-- the itinerary of stop k of a multi-stop trip (the live plan for the active stop)
local function legIt(trip, k)
    local idx = trip.stopIdx or 1
    if k == idx and trip.res and trip.res.best then return trip.res.best end
    local mleg = trip.multi.legs[k]
    if not (mleg and RG.SameDest(mleg.dest, trip.stops[k])) then return nil end
    return mleg.it or (mleg.res and mleg.res.best) or nil
end
RG.LegIt = legIt

local function drawable(l, cont)
    return l.from.map == cont and l.to.map == cont and not RG.JUMP[l.mode]
end

-- Strokes: the drawable legs of trip on continent cont, in draw order (completed
-- stops, upcoming stops, then the active stop last so it is never starved).
--   opts.maxLines  line budget (required)
--   opts.reserve   lines kept back for the active stop when it has something to draw
--   opts.sx, sy    map space scale (default 1): MapLayer passes its canvas size
--   opts.minStepSq thinning: drop interior points closer than this (scaled units)
-- -> out = { n = strokes, multi = bool, [i] = { pts = { u1, v1, u2, v2, ... },
--      ground = dashed?, role = "single"|"done"|"next"|"active", cap = line budget },
--    marks = { { u, v, role, jump }, ... } (leg starts on this continent),
--    last = { u, v } or nil (single-stop destination on this continent) }
local function project(c, sx, sy, x, y)
    local u, v = RG.WorldToMap(c, x, y)
    if not u then return nil end
    return u * sx, v * sy
end

local function addStroke(out, c, l, poly, role, cap, sx, sy, minStepSq)
    local pts = {}
    local n = 0
    if poly and #poly >= 2 then
        local np, lx, ly = #poly, nil, nil
        for pi = 1, np do
            local p = poly[pi]
            local x, y = project(c, sx, sy, p.x, p.y)
            if x then
                local keep = lx == nil or pi == np or ((x - lx) ^ 2 + (y - ly) ^ 2 >= minStepSq)
                if keep and not (pi == np and lx and x == lx and y == ly) then
                    pts[n + 1], pts[n + 2] = x, y
                    n = n + 2
                    lx, ly = x, y
                end
            end
        end
    else
        local ax, ay = project(c, sx, sy, l.from.px or l.from.x, l.from.py or l.from.y)
        local bx, by = project(c, sx, sy, l.to.px or l.to.x, l.to.py or l.to.y)
        if ax and bx then pts[1], pts[2], pts[3], pts[4] = ax, ay, bx, by; n = 4 end
    end
    if n < 4 then return end
    out.n = out.n + 1
    out[out.n] = { pts = pts, ground = RG.GROUND[l.mode] or false, role = role, cap = cap }
end

local function addMark(out, c, l, role, sx, sy)
    local x, y = project(c, sx, sy, l.from.px or l.from.x, l.from.py or l.from.y)
    if x then out.marks[#out.marks + 1] = { x, y, role = role, jump = RG.JUMP[l.mode] or false } end
end

function RG.Strokes(trip, c, opts)
    opts = opts or {}
    local out = { n = 0, marks = {}, multi = false }
    if not (trip and c) then return out end
    local cont = c.cont
    local maxLines = opts.maxLines or 600
    local sx, sy, minStepSq = opts.sx or 1, opts.sy or 1, opts.minStepSq or 0
    if not RG.IsMulti(trip) then
        if not (trip.res and trip.res.best and trip.res.best.legs) then return out end
        local legs = trip.res.best.legs
        for i, l in ipairs(legs) do
            if drawable(l, cont) then addStroke(out, c, l, trip.polys and trip.polys[i], "single", maxLines, sx, sy, minStepSq) end
            if l.from.map == cont then addMark(out, c, l, "single", sx, sy) end
        end
        local last = legs[#legs]
        if last and last.to.map == cont then
            local x, y = project(c, sx, sy, last.to.px or last.to.x, last.to.py or last.to.y)
            if x then out.last = { x, y } end
        end
        return out
    end
    out.multi = true
    local idx = trip.stopIdx or 1
    local nStops = #trip.stops
    local hasActive = false
    local activeIt = legIt(trip, idx)
    if activeIt and activeIt.legs then
        for _, l in ipairs(activeIt.legs) do
            if drawable(l, cont) then hasActive = true; break end
        end
    end
    local bgCap = hasActive and (maxLines - (opts.reserve or 0)) or maxLines
    local doneCap = (idx > 1 and idx < nStops) and floor(bgCap * 0.5) or bgCap
    out.hasActive = hasActive
    local function stop(k, role, cap)
        local it = legIt(trip, k)
        if not (it and it.legs) then return end
        local legPolys = (k == idx and trip.polys) or (trip.polysByStop and trip.polysByStop[k])
        for i, l in ipairs(it.legs) do
            if drawable(l, cont) then addStroke(out, c, l, legPolys and legPolys[i], role, cap, sx, sy, minStepSq) end
            if l.from.map == cont then addMark(out, c, l, role, sx, sy) end
        end
    end
    for k = 1, idx - 1 do stop(k, "done", doneCap) end
    for k = idx + 1, nStops do stop(k, "next", bgCap) end
    stop(idx, "active", maxLines)
    return out
end

-- Pins: the numbered stops of a multi-stop trip on continent c ->
-- { { u, v, k = stop number, state = "done"|"active"|"next" }, ... }
function RG.Pins(trip, c, sx, sy)
    local out = {}
    if not (c and RG.IsMulti(trip)) then return out end
    sx, sy = sx or 1, sy or 1
    local idx = trip.stopIdx or 1
    for k = 1, #trip.stops do
        local s = trip.stops[k]
        if s and s.map == c.cont then
            local x, y = project(c, sx, sy, s.x, s.y)
            if x then out[#out + 1] = { x, y, k = k, state = (k < idx and "done") or (k == idx and "active") or "next" } end
        end
    end
    return out
end

-- PinStyle: colours (kit colour names) and alpha of a numbered stop pin
local PIN_STYLE = {
    done = { ring = "black", ringA = 0.9, fill = "text2", fillA = 1, text = "panel", alpha = 0.32, glow = false },
    active = { ring = "white", ringA = 0.95, fill = "teal", fillA = 1, text = "onTeal", alpha = 1, glow = true },
    next = { ring = "teal", ringA = 0.9, fill = "panel", fillA = 0.95, text = "teal", alpha = 0.78, glow = false },
}
function RG.PinStyle(state) return PIN_STYLE[state] or PIN_STYLE.next end
