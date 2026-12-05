-------------------------------------------------------------------------------
--  Transit Core/Ground.lua - walking yards and polylines between two points on
--  one map: port of tools/lib/ground.js (same rules, in the same order), on top
--  of Core/WalkNet.lua. anchor "from" runs the walk-net field at the start
--  point, "to" at the end point (see WalkNet.lua).
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local GR = {}
WS.Ground = GR
local WN = WS.WalkNet

local sqrt, huge = math.sqrt, math.huge
local function fac(f, side) return f == 3 or (f ~= nil and f == side) end
local function hyp(ax, ay, bx, by) local dx, dy = ax - bx, ay - by; return sqrt(dx * dx + dy * dy) end

-------------------------------------------------------------------------------
--  Polyline of the net way between two points: {{x=, y=}, ...} from p to t,
--  or nil when there is no net way (the caller then draws a straight line).
-------------------------------------------------------------------------------
function GR.Path(net, side, px, py, tx, ty, anchor, wide)
    anchor = anchor == "from" and "from" or "to"
    local nw = WN.NetWay(net, side, px, py, tx, ty, wide and true or false, anchor)
    if not nw and not wide then nw = WN.NetWay(net, side, px, py, tx, ty, true, anchor) end
    if not nw then return nil end
    local fld, X, Y = nw.fld, net.X, net.Y
    local nodes, n, guard = {}, nw.endNode, 0
    while n and n ~= 0 and guard <= net.nodeCount do
        nodes[#nodes + 1] = n
        n = fld.nx[n]
        guard = guard + 1
    end
    local seedNode = nodes[#nodes]
    local seedJoin = seedNode and fld.joins[fld.seedJ[seedNode]]
    local pts = { { x = px, y = py } }
    local function add(x, y)
        local l = pts[#pts]
        if hyp(l.x, l.y, x, y) > 0.05 then pts[#pts + 1] = { x = x, y = y } end
    end
    if anchor == "to" then
        -- p -> p's join -> end node -> ... (towards t) -> seed node -> t's join -> t
        add(nw.endJoin.x, nw.endJoin.y)
        for i = 1, #nodes do add(X[nodes[i]], Y[nodes[i]]) end
        if seedJoin then add(seedJoin.x, seedJoin.y) end
    else
        -- p -> p's join (seed) -> seed node -> ... -> end node -> t's join -> t
        if seedJoin then add(seedJoin.x, seedJoin.y) end
        for i = #nodes, 1, -1 do add(X[nodes[i]], Y[nodes[i]]) end
        add(nw.endJoin.x, nw.endJoin.y)
    end
    add(tx, ty)
    return pts
end

-------------------------------------------------------------------------------
--  Ground (ground.js): walking yards between two points on one map
-------------------------------------------------------------------------------
local OFFNET_JOIN, OFFNET_SHORT_SLACK, OFFNET_HUB_JOIN = 150, 600, 200
local joinMemo, joinMemoCount = {}, 0

local function netOf(map) if WN.Has(map) then return WN.Get(map) end return nil end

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
    local function joinDist(side, p)
        local k = side .. "|" .. p.map .. "|" .. tostring(p.x) .. "|" .. tostring(p.y)
        local d = joinMemo[k]
        if d == nil then
            local net = netOf(p.map)
            d = net and WN.JoinDist(net, side, p.x, p.y) or huge
            if joinMemoCount > 4000 then joinMemo, joinMemoCount = {}, 0 end
            joinMemo[k] = d
            joinMemoCount = joinMemoCount + 1
        end
        return d
    end
    G.joinDist = joinDist
    -- anchor: "from" = one field at a (a is a start/landing point), "to" = one field at b
    function G.yards(side, a, b, anchor)
        if a.map ~= b.map then return nil end
        local ra, rb = regionOf(side, a), regionOf(side, b)
        if (ra and ra.id) ~= (rb and rb.id) then return nil end
        local straight = hyp(a.x, a.y, b.x, b.y)
        -- walking yards over real terrain, where the caller has them (Core/Terrain.lua)
        if params.terrain then
            local ty = params.terrain(a, b)
            if ty then return { yards = ty, how = "terrain", straight = straight } end
        end
        local net = netOf(a.map)
        if not net or (ra and ra.noNet) then return { yards = straight * detour, how = "nonet", straight = straight } end
        local r = WN.Route(net, side, a.x, a.y, b.x, b.y, anchor)
        if r.reason == "no-net-way" then return { yards = straight * detour, how = "offnet", straight = straight } end
        -- FDJ's 'netsane' suits an arrow, not a travel time: the net way is kept (see ground.js)
        local useNet = r.useNet or r.reason == "netsane"
        local netYards = r.useNet and r.yards or r.netYards
        if useNet and straight * detour < netYards then
            local ja, jb = joinDist(side, a), joinDist(side, b)
            if (ja > jb and ja or jb) > OFFNET_JOIN and straight <= ja + jb + OFFNET_SHORT_SLACK then
                return { yards = straight * detour, how = "offnet-short", straight = straight, netYards = netYards }
            end
        end
        if useNet then return { yards = netYards, how = r.useNet and "net" or "net-long", straight = straight, wide = r.wideAttach } end
        return { yards = r.yards, how = r.reason, straight = straight }
    end
    function G.hubLinkOk(side, a, b, g, aHub, bHub)
        if not g or g.how == "nonet" or g.how == "terrain" then return true end
        local ja, jb = joinDist(side, a), joinDist(side, b)
        local off = (aHub and ja > OFFNET_HUB_JOIN) or (bHub and jb > OFFNET_HUB_JOIN)
        return (not off) or g.straight <= ja + jb + OFFNET_SHORT_SLACK
    end
    -- polyline {{x,y},...} a -> b following the same choice as yards()
    function G.path(side, a, b, anchor)
        local g = G.yards(side, a, b, anchor)
        -- The spirit keeps to the walk net whenever a net way exists, also where
        -- the time estimate took the straight line ("openahead", "samezone",
        -- "offnet-short"): a straight line may cross a mountain, the net cannot.
        local net = netOf(a.map)
        if net and g and g.how ~= "nonet" and g.how ~= "near" and g.how ~= "offnet" then
            local pts = GR.Path(net, side, a.x, a.y, b.x, b.y, anchor, g.wide)
            if pts then return pts end
        end
        return { { x = a.x, y = a.y }, { x = b.x, y = b.y } }
    end
    return G
end
GR.Make = makeGround
