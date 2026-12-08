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

-- legs sailed / flown along a DB2 trace (Core/Clock.lua SegmentPolyline): drawn as a curved
-- vessel trajectory on every continent the leg touches, not as a line between the docks
RG.VESSEL = { boat = true, zeppelin = true }

-- Liang-Barsky: the part of (x1,y1)-(x2,y2) inside [x0,x1] x [y0,y1] -> ta, tb (fractions of the
-- segment) or nil when wholly outside / not finite. Callers clip before dashing, so a
-- 1e16-pixel segment can never spin a dash loop.
local ct0, ct1 = 0, 1              -- Liang-Barsky state (hoisted: no closure per segment)
local function clipEdge(p, q)
    if p == 0 then return q >= 0 end
    local t = q / p
    if p < 0 then
        if t > ct1 then return false elseif t > ct0 then ct0 = t end
    else
        if t < ct0 then return false elseif t < ct1 then ct1 = t end
    end
    return true
end
function RG.ClipT(ax, ay, bx, by, minX, minY, maxX, maxY)
    local dx, dy = bx - ax, by - ay
    if not (dx - dx == 0 and dy - dy == 0) then return nil end   -- NaN or infinite
    ct0, ct1 = 0, 1
    if clipEdge(-dx, ax - minX) and clipEdge(dx, maxX - ax) and clipEdge(-dy, ay - minY) and clipEdge(dy, maxY - ay) then return ct0, ct1 end
    return nil
end

-- DashSegment: dashes of segment (x1,y1)-(x2,y2) clipped to [minX,maxX] x [minY,maxY], the dash /
-- gap pattern continuing from `phase` (distance into the period). Each dash calls
-- emit(sx, sy, ex, ey, a, b, c); emit returning true stops. -> new phase, stopped.
-- Bounded whatever the coordinates: clipped length is at most the box diagonal, every step is
-- >= 1e-3 and the loop has an iteration guard (a 1e16 px segment never spins).
function RG.DashSegment(x1, y1, x2, y2, phase, dashLen, gapLen, minX, minY, maxX, maxY, emit, a, b, c)
    local period = dashLen + gapLen
    local len = math.sqrt((x2 - x1) ^ 2 + (y2 - y1) ^ 2)
    if not (len == len and len < math.huge) or not (period > 0) then return phase, false end
    local ta, tb = RG.ClipT(x1, y1, x2, y2, minX, minY, maxX, maxY)
    if not ta then return (phase + len) % period, false end
    local cx1, cy1 = x1 + (x2 - x1) * ta, y1 + (y2 - y1) * ta
    local cx2, cy2 = x1 + (x2 - x1) * tb, y1 + (y2 - y1) * tb
    local clen = (tb - ta) * len
    phase = (phase + ta * len) % period
    local at, guard = 0, 0
    while at < clen and guard < 4096 do
        guard = guard + 1
        local inDash = phase < dashLen
        local step = math.min(clen - at, inDash and (dashLen - phase) or (period - phase))
        if step < 1e-3 then step = 1e-3 end
        if inDash then
            local f0, f1 = at / clen, math.min(1, (at + step) / clen)
            if emit(cx1 + (cx2 - cx1) * f0, cy1 + (cy2 - cy1) * f0, cx1 + (cx2 - cx1) * f1, cy1 + (cy2 - cy1) * f1, a, b, c) then
                return phase, true
            end
        end
        at = at + step
        phase = (phase + step) % period
    end
    return (phase + (1 - tb) * len) % period, false
end

-- sub-polylines of a vessel leg on continent cont: the trip's own (polys.transport[li][cont],
-- computed by Core/Main.lua) else the clock's trace directly (an un-followed plan), cached per leg
local traceCache = setmetatable({}, { __mode = "k" })
local function vesselSubs(l, cont, li, polys)
    if not (RG.VESSEL[l.mode] and l.route and l.from and l.to) then return nil end
    local byMap = polys and polys.transport and li and polys.transport[li]
    local subs = byMap and byMap[cont]
    if type(subs) == "table" and #subs > 0 then return subs end
    if not (l.from.map == cont or l.to.map == cont) then return nil end
    local C = WS.Clock
    if not (C and C.SegmentPolyline) then return nil end
    local per = traceCache[l]
    if not per then per = {}; traceCache[l] = per end
    local hit = per[cont]
    if hit == nil then
        local ok, res = pcall(C.SegmentPolyline, l.route, cont, l.from, l.to)
        hit = (ok and type(res) == "table" and #res > 0) and res or false
        per[cont] = hit
    end
    return hit or nil
end
RG.VesselSubs = vesselSubs

-- is leg l (number li of its itinerary) drawn on continent cont
local function drawable(l, cont, li, polys)
    if RG.JUMP[l.mode] then return false end
    if l.from.map == cont and l.to.map == cont then return true end
    if RG.VESSEL[l.mode] and l.route and (l.from.map == cont or l.to.map == cont) then
        return vesselSubs(l, cont, li, polys) ~= nil
    end
    return false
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

local function addStroke(out, c, l, poly, role, cap, sx, sy, minStepSq, vessel)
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
    out[out.n] = { pts = pts, ground = RG.GROUND[l.mode] or false, role = role, cap = cap, vessel = vessel or false }
end

-- the stroke(s) of leg li: a vessel's DB2 trajectory pieces, else the ground / flight polyline,
-- else the straight line between its ends (same continent only)
local function addLeg(out, c, l, li, polys, role, cap, sx, sy, minStepSq)
    if not drawable(l, c.cont, li, polys) then return end
    local subs = RG.VESSEL[l.mode] and vesselSubs(l, c.cont, li, polys)
    if subs then
        for _, sub in ipairs(subs) do addStroke(out, c, l, sub, role, cap, sx, sy, minStepSq, true) end
        return
    end
    if l.from.map == c.cont and l.to.map == c.cont then
        addStroke(out, c, l, polys and polys[li], role, cap, sx, sy, minStepSq)
    end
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
            addLeg(out, c, l, i, trip.polys, "single", maxLines, sx, sy, minStepSq)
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
        for li, l in ipairs(activeIt.legs) do
            if drawable(l, cont, li, trip.polys) then hasActive = true; break end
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
            addLeg(out, c, l, i, legPolys, role, cap, sx, sy, minStepSq)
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

-- PointEntry: the transient destination for a map click at world (wx north, wy west) on
-- continent cont; u, v (0..1 on the shown uiMap, optional) feed the readable coordinates.
-- Named after the nearest faction-usable hub within 85 yd, else the dungeon entrance within
-- 100 yd, else "<zone> (52.4, 28.1)"; every name keeps the "Map point" lead the planner and
-- the pill show, and a click with no zone metadata is plain "Map point".
local HUB_NEAR, DUNGEON_NEAR = 85, 100
local zoneRectById
local function zoneCoords(zoneId, cont, wx, wy)
    if not zoneId then return nil end
    local Cat = WS.Catalog
    local zc = Cat and Cat.MapCorners and Cat.MapCorners(zoneId)
    if zc and zc.cont == cont then
        local zu, zv = RG.WorldToMap(zc, wx, wy)
        if zu and zv and zu >= 0 and zu <= 1 and zv >= 0 and zv <= 1 then return zu, zv end
    end
    if not zoneRectById and type(TransitZones) == "table" then
        zoneRectById = {}
        for i = 1, #TransitZones do
            local z = TransitZones[i]
            if z and z[1] then zoneRectById[z[1]] = z end
        end
    end
    local r = zoneRectById and zoneRectById[zoneId]
    if r and r[2] == cont and r[4] > r[3] and r[6] > r[5] then
        return (r[6] - wy) / (r[6] - r[5]), (r[4] - wx) / (r[4] - r[3])
    end
    return nil
end

function RG.PointEntry(cont, wx, wy, u, v)
    local Cat = WS.Catalog
    local name = "Map point"
    local zone
    if Cat and Cat.ZoneName then
        local okZ, z = pcall(Cat.ZoneName, cont, wx, wy)
        if okZ and type(z) == "string" then zone = z end
    end
    local bestD, bestName = HUB_NEAR * HUB_NEAR, nil
    if Cat and Cat.Entries then
        local okE, list = pcall(Cat.Entries)
        if okE and type(list) == "table" then
            for _, e in ipairs(list) do
                if e.map == cont and type(e.x) == "number" and type(e.y) == "number" then
                    local d = (e.x - wx) ^ 2 + (e.y - wy) ^ 2
                    if d <= bestD then
                        bestD = d
                        bestName = (e.kind == "Flight master" or e.kind == "Inn" or e.dungeon or not Cat.Town) and e.name or Cat.Town(e.name)
                    end
                end
            end
        end
    end
    if not bestName and type(TransitGraph) == "table" and type(TransitGraph.dungeons) == "table" then
        bestD = DUNGEON_NEAR * DUNGEON_NEAR
        for _, dg in ipairs(TransitGraph.dungeons) do
            if dg.map == cont and type(dg.x) == "number" and type(dg.y) == "number" then
                local d = (dg.x - wx) ^ 2 + (dg.y - wy) ^ 2
                if d <= bestD then bestD, bestName = d, dg.name end
            end
        end
    end
    local zoneId = WS.Ground and WS.Ground.ZoneAt and WS.Ground.ZoneAt(cont, wx, wy)
    if bestName and bestName ~= "" then
        name = "Map point near " .. bestName
    elseif zone and zone ~= "" and zone ~= "Unknown" and zoneId then
        local zu, zv = zoneCoords(zoneId, cont, wx, wy)
        zu, zv = zu or u, zv or v
        if zu and zv then
            name = string.format("Map point \194\183 %s (%.1f, %.1f)", zone, zu * 100, zv * 100)
        end
    end
    return { key = string.format("pt:%d:%d:%d", cont, floor(wx), floor(wy)), name = name, zone = zone,
        kind = "Map point", icon = "pin", map = cont, x = wx, y = wy, transient = true }
end

-------------------------------------------------------------------------------
--  Shared by the world map and the standalone / phone map
-------------------------------------------------------------------------------
-- the modifier keys held now (each false when the API is absent or errors)
function RG.Mods()
    local function down(fn)
        if type(fn) ~= "function" then return false end
        local ok, v = pcall(fn)
        return ok and v == true
    end
    return down(IsAltKeyDown), down(IsShiftKeyDown), down(IsControlKeyDown)
end

-- what a map click does with the point entry: Shift adds it as a stop (when the sheet can),
-- Ctrl (without Shift) plans and starts following at once, else the route sheet opens
function RG.RouteTo(entry, shift, ctrl)
    local RS, Nav = WS.RouteSheet, WS.Nav
    if shift and RS and type(RS.AddStop) == "function" then
        RS.AddStop(entry, nil)
    elseif ctrl and not shift and Nav and type(Nav.Plan) == "function" and type(Nav.Follow) == "function" then
        if RS and RS.IsShown and RS.IsShown() and RS.Close then RS.Close() end
        Nav.Plan(entry, function(res, ctx, why)
            if not res then
                if WS.Print then WS.Print("no route there: " .. tostring(ctx or why or "no way found")) end
                return
            end
            Nav.Follow(entry, res, 1, ctx, {})
        end)
    elseif RS and type(RS.PlanTo) == "function" then
        RS.PlanTo(entry, nil)
    end
end

-- Itinerary preview: preview = { dest, res, which, polys, stops, multi } -> a frame-free
-- stand-in for a trip (cached on the preview) that Strokes / Pins draw like the followed one.
-- which = 1-based index into { res.best, res.alternatives... } (or an itinerary table).
function RG.PreviewTrip(p)
    if type(p) ~= "table" then return nil end
    local it
    local which, res = p.which, p.res
    if type(which) == "table" and which.legs then it = which
    elseif type(res) == "table" then
        if type(which) == "number" and which > 1 and res.alternatives and res.alternatives[which - 1] then it = res.alternatives[which - 1]
        else it = res.best end
    elseif type(p.multi) == "table" and type(p.multi.legs) == "table" then
        local l1 = p.multi.legs[1]
        it = l1 and (l1.it or (l1.res and l1.res.best)) or nil
    end
    if not (it and it.legs) then p._trip = nil; return nil end
    local t = p._trip
    if t and t._it == it and t._polys == p.polys and t._dest == p.dest and t._stops == p.stops and t._multi == p.multi and t._pbs == p.polysByStop then return t end
    t = { res = { best = it, alternatives = {} }, dest = p.dest or (type(p.stops) == "table" and p.stops[1]) or nil, polys = p.polys,
        preview = true, _rev = 1, stopIdx = 1,
        _it = it, _polys = p.polys, _dest = p.dest, _stops = p.stops, _multi = p.multi, _pbs = p.polysByStop }
    if type(p.stops) == "table" and #p.stops >= 2 and type(p.multi) == "table" and p.multi.legs then
        t.stops, t.multi, t.polysByStop = p.stops, p.multi, p.polysByStop or {}
    end
    p._trip = t
    return t
end
