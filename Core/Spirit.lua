-------------------------------------------------------------------------------
--  Transit Core/Spirit.lua - the path being followed.
--  (The 3D guide that once lived here is gone; the name stays for the callers.)
--  Holds the polyline of the current ground leg and, ten times a second, where
--  the player is on it: yards along, yards off it, yards left. The minimap
--  route (UI/MinimapRoute.lua) draws it; Main re-plans from offPath/remaining.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local SP = {}
WS.Spirit = SP

local sqrt = math.sqrt

local poly, cum, total, polyMap      -- the path, cumulative yards, its length, its map
local active = false
local lastStep = 0
SP.offPath = 0                        -- yards from the player to the path
SP.remaining = nil                    -- yards left along the path
SP.along = 0                          -- yards walked along the path
SP.segment = 1                        -- index of the segment the player is on
SP.hint = nil                         -- "Take <lift>" near an elevator waypoint
SP.serial = 0                         -- goes up each time the path changes

local function hyp(ax, ay, bx, by) local dx, dy = ax - bx, ay - by; return sqrt(dx * dx + dy * dy) end

-- best projection of (a, b) on segments i0..i1 -> along (yards), off (yards) or nil, segment index
local function scan(a, b, i0, i1)
    local bestD, bestS, bestI = nil, 0, i0
    for i = i0, i1 do
        local p, q = poly[i], poly[i + 1]
        local dx, dy = q.x - p.x, q.y - p.y
        local len2 = dx * dx + dy * dy
        local t = 0
        if len2 > 0 then
            t = ((a - p.x) * dx + (b - p.y) * dy) / len2
            if t < 0 then t = 0 elseif t > 1 then t = 1 end
        end
        local d = hyp(a, b, p.x + t * dx, p.y + t * dy)
        if bestD == nil or d < bestD then bestD, bestS, bestI = d, cum[i] + t * sqrt(len2), i end
    end
    return bestS, bestD, bestI
end

-- projection of (a, b) on the path -> along (yards), off (yards), segment index.
-- The segments round SP.segment win while the player is near them, so a path that
-- crosses itself, spirals up a ramp or stacks floors (2D-equal points of a lift)
-- does not snap to a far stretch that merely passes close by; else the whole path.
local NEAR_BACK, NEAR_AHEAD, NEAR_YARDS = 1, 3, 12
local function projectOnPath(a, b)
    local last = #poly - 1
    local seg = SP.segment or 1
    local i0, i1 = seg - NEAR_BACK, seg + NEAR_AHEAD
    if i0 < 1 then i0 = 1 end
    if i1 > last then i1 = last end
    if i0 <= i1 then
        local s, d, i = scan(a, b, i0, i1)
        if d and d <= NEAR_YARDS then return s, d, i end
    end
    local s, d, i = scan(a, b, 1, last)
    return s, d or 0, i
end

function SP.Start(points, map)
    if type(points) ~= "table" or #points < 2 then SP.Stop(); return false end
    poly, polyMap, cum = points, map, { 0 }
    for i = 2, #poly do cum[i] = cum[i - 1] + hyp(poly[i - 1].x, poly[i - 1].y, poly[i].x, poly[i].y) end
    total = cum[#poly]
    active, lastStep = true, 0
    SP.along, SP.segment, SP.offPath, SP.remaining, SP.hint = 0, 1, 0, total, nil
    SP.serial = SP.serial + 1
    return true
end

function SP.Stop()
    active, poly, cum = false, nil, nil
    SP.offPath, SP.remaining, SP.along, SP.segment, SP.hint = 0, nil, 0, 1, nil
    SP.serial = SP.serial + 1
end

function SP.IsActive() return active end
function SP.Map() return polyMap end

-- the path: points {{x=, y=}, ...} (x north, y west), its map, cumulative yards
function SP.Path()
    if not active or not poly then return nil end
    return poly, polyMap, cum
end

-- "Take <label>" while the player is within 40 yards (along the path) of an off-mesh elevator
-- boarding waypoint, else nil. Waypoints carry kind = "elevator" and label from Core/NavEngine.lua;
-- the far end of the ride also carries arrive = true and is skipped (already off the lift).
local HINT_YARDS = 40
function SP.Hint()
    if not active or not poly then return nil end
    for i = 1, #poly do
        local p = poly[i]
        if p.kind == "elevator" and p.label and not p.arrive and cum[i] >= SP.along - 5 and cum[i] - SP.along <= HINT_YARDS then
            return "Take " .. p.label, i
        end
    end
    return nil
end

-- Terrain-true aim point: the spot `ahead` yards (default 28) further along the path than the
-- player, clamped to its end -> x, y, map (plain numbers, nothing allocated), or nil with no
-- active path. The path is the navmesh route (roads, ramps, bridges, detours round cliffs), so a
-- compass pointed at it steers round obstacles instead of at them.
function SP.Lookahead(ahead)
    if not active or not poly or not cum or #poly < 2 then return nil end
    local want = (SP.along or 0) + (tonumber(ahead) or 28)
    if want > total then want = total elseif want < 0 then want = 0 end
    local last = #poly - 1
    local i = SP.segment or 1
    if i > last then i = last elseif i < 1 then i = 1 end
    while i > 1 and cum[i] > want do i = i - 1 end
    while i < last and cum[i + 1] < want do i = i + 1 end
    local p, q = poly[i], poly[i + 1]
    local len = cum[i + 1] - cum[i]
    local f = len > 0 and (want - cum[i]) / len or 1
    if f < 0 then f = 0 elseif f > 1 then f = 1 end
    return p.x + (q.x - p.x) * f, p.y + (q.y - p.y) * f, polyMap
end

-- called every frame by Main
function SP.OnUpdate(now)
    if not active or not poly then return end
    if now - lastStep < 0.1 then return end
    lastStep = now
    local map, pa, pb = WS.State.PlayerPos()
    if not map or map ~= polyMap then return end
    local along, off, seg = projectOnPath(pa, pb)
    SP.along, SP.offPath, SP.segment = along, off, seg
    SP.remaining = total - along
    SP.hint = SP.Hint()
end
