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

-- projection of (a, b) on the path -> along (yards), off (yards), segment index
local function projectOnPath(a, b)
    local bestD, bestS, bestI = nil, 0, 1
    for i = 1, #poly - 1 do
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
    return bestS, bestD or 0, bestI
end

function SP.Start(points, map)
    if type(points) ~= "table" or #points < 2 then SP.Stop(); return false end
    poly, polyMap, cum = points, map, { 0 }
    for i = 2, #poly do cum[i] = cum[i - 1] + hyp(poly[i - 1].x, poly[i - 1].y, poly[i].x, poly[i].y) end
    total = cum[#poly]
    active, lastStep = true, 0
    SP.along, SP.segment, SP.offPath, SP.remaining = 0, 1, 0, total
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
-- waypoint, else nil. Waypoints carry kind = "elevator" and label from Core/NavEngine.lua.
local HINT_YARDS = 40
function SP.Hint()
    if not active or not poly then return nil end
    for i = 1, #poly do
        local p = poly[i]
        if p.kind == "elevator" and p.label and cum[i] >= SP.along - 5 and cum[i] - SP.along <= HINT_YARDS then
            return "Take " .. p.label, i
        end
    end
    return nil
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
