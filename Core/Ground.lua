-------------------------------------------------------------------------------
--  Transit Core/Ground.lua - walking yards and polylines between two points on
--  one map: port of tools/lib/ground.js (same rules, in the same order).
--  No baked walk net: real terrain costs (params.terrain, Core/Terrain.lua)
--  where available, none where the terrain search proved the pair unreachable,
--  else straight line x detour.
--  Also WS.Ground.ZoneAt(map, x, y): the zone/city rectangle (TransitZones,
--  Data/Zones.lua, from Blizzard UiMap + UiMapAssignment) a point lies in.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local GR = {}
WS.Ground = GR

local sqrt = math.sqrt
local function fac(f, side) return f == 3 or (f ~= nil and f == side) end
local function hyp(ax, ay, bx, by) local dx, dy = ax - bx, ay - by; return sqrt(dx * dx + dy * dy) end

-------------------------------------------------------------------------------
--  ZoneAt: uiMapID of the smallest zone rectangle on the instance containing
--  the point (UnitPosition frame), or nil. Rows: {uiMapID, instance, minX, maxX, minY, maxY}.
-------------------------------------------------------------------------------
local zonesByMap
local function zoneIndex()
    if zonesByMap then return zonesByMap end
    zonesByMap = {}
    local rows = TransitZones
    if rows then
        for i = 1, #rows do
            local z = rows[i]
            local list = zonesByMap[z[2]]
            if not list then list = {}; zonesByMap[z[2]] = list end
            list[#list + 1] = { id = z[1], minX = z[3], maxX = z[4], minY = z[5], maxY = z[6], area = (z[4] - z[3]) * (z[6] - z[5]) }
        end
    end
    return zonesByMap
end
function GR.ZoneAt(map, x, y)
    local list = zoneIndex()[map]
    if not list then return nil end
    local best
    for i = 1, #list do
        local r = list[i]
        if x >= r.minX and x <= r.maxX and y >= r.minY and y <= r.maxY and (not best or r.area < best.area) then best = r end
    end
    return best and best.id or nil
end

-------------------------------------------------------------------------------
--  Ground (ground.js): walking yards between two points on one map
-------------------------------------------------------------------------------
local function makeGround(graph, params)
    local detour = params.detour or 1.3
    local regions = graph.regions or {}
    local G = {}
    local function regionOf(side, p)
        for i = 1, #regions do
            local r = regions[i]
            if r.map == p.map and (not r.faction or fac(r.faction, side))
                and p.x >= r.x0 and p.x <= r.x1 and p.y >= r.y0 and p.y <= r.y1 then return r end
        end
        return nil
    end
    G.regionOf = regionOf
    function G.region(side, p) local r = regionOf(side, p); if r then return "r" .. r.id end; return "m" .. p.map end
    -- the optional anchor argument is accepted for the router's call sites and ignored
    function G.yards(side, a, b)
        if a.map ~= b.map then return nil end
        local ra, rb = regionOf(side, a), regionOf(side, b)
        if (ra and ra.id) ~= (rb and rb.id) then return nil end
        local straight = hyp(a.x, a.y, b.x, b.y)
        -- walking costs over real terrain, where the caller has them (Core/Terrain.lua
        -- lookup): number = time-equivalent yards (the router's weight) + physical
        -- yards; false = the search settled and b is UNREACHABLE on foot -> no ground
        -- link (never the optimistic straight x detour); nil = not known yet -> estimate.
        if params.terrain then
            local ty, phys = params.terrain(a, b)
            if ty == false then return nil end
            if type(ty) == "number" then
                return { yards = ty, physical = type(phys) == "number" and phys or ty, how = "terrain", straight = straight }
            end
        end
        return { yards = straight * detour, how = "nonet", straight = straight }
    end
    -- no net, so no hub is "off the net": every ground link is kept
    function G.hubLinkOk() return true end
    -- polyline {{x,y},...} a -> b
    function G.path(side, a, b)
        return { { x = a.x, y = a.y }, { x = b.x, y = b.y } }
    end
    return G
end
GR.Make = makeGround
