-------------------------------------------------------------------------------
--  Transit Core/WalkNet.lua - the walking net: lazy parse, spatial buckets,
--  joins, Dijkstra "fields" (heap: Core/Heap.lua), the FDJ route rules.
--  Port of tools/lib/walknet.js (same constants and rules). One difference by
--  design: a field can run either way.
--    dir "to"   cost from every node TO a point   (the JS field)
--    dir "from" cost FROM a point to every node   (honours one-way bits the
--               other way round), so one search from the origin serves every
--               hub, where the JS runs one field per hub.
--  Route(..., anchor) uses the field at the target ("to", like the JS) or at
--  the start ("from"); both give the same minimum over the same join pairs.
--  Plain Lua 5.1; no WoW API except debugprofilestop (optional).
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local WN = {}
WS.WalkNet = WN

local floor, sqrt, huge = math.floor, math.sqrt, math.huge
local tonumber, tostring, type = tonumber, tostring, type
local gmatch, tsort = string.gmatch, table.sort

local OFF, NEAR, FAR, BUCKET, ONROAD, LONGER, CORRIDOR = 1.5, 300, 900, 250, 12, 1.35, 30
local FIELD_CACHE = 8
local ROUTE_MEMO_MAX = 3000

WN.last = { ms = 0, kind = "-", nodes = 0 }      -- the last field search
WN.stats = { fields = 0, fieldMs = 0, parseMs = {} }

local H = WS.Heap
local clock, canYield, slice = H.Clock, H.CanYield, H.Slice
local heapNew, heapPush, heapPop = H.New, H.Push, H.Pop

-------------------------------------------------------------------------------
--  Zones: the smallest zone/city rectangle holding a point (db2.js makeZoneLocator)
-------------------------------------------------------------------------------
local zoneLists
local function zoneAt(map, x, y)
    if not zoneLists then
        zoneLists = {}
        local src = TransitWalkNet and TransitWalkNet.zones
        if type(src) == "table" then
            for i = 1, #src do
                local z = src[i]
                local l = zoneLists[z[2]]
                if not l then l = {}; zoneLists[z[2]] = l end
                l[#l + 1] = { id = z[1], minX = z[3], maxX = z[4], minY = z[5], maxY = z[6], area = (z[4] - z[3]) * (z[6] - z[5]) }
            end
        end
    end
    local list = zoneLists[map]
    if not list then return nil end
    local best
    for i = 1, #list do
        local r = list[i]
        if x >= r.minX and x <= r.maxX and y >= r.minY and y <= r.maxY and (not best or r.area < best.area) then best = r end
    end
    return best and best.id or nil
end
WN.ZoneAt = zoneAt

-------------------------------------------------------------------------------
--  Parse (first use of a map), then the source strings are released
-------------------------------------------------------------------------------
local nets = {}

local function bk(bx, by) return (bx + 1024) * 4096 + (by + 1024) end

local function parse(map)
    local src = TransitWalkNet and TransitWalkNet[map]
    if type(src) ~= "table" or type(src.nodes) ~= "table" or type(src.edges) ~= "table" then return nil end
    local t0, spent, segStart = clock(), 0, clock()
    local yieldable = canYield()
    local X, Y, n = {}, {}, 0
    for ci = 1, #src.nodes do
        for a, b in gmatch(src.nodes[ci], "(%-?%d+) (%-?%d+) ") do
            n = n + 1; X[n] = tonumber(a); Y[n] = tonumber(b)
        end
        if yieldable then local s, y = slice(segStart); if y then spent = spent + s; segStart = clock() end end
    end
    local A, B, L, C, SM, AB, BA, CO = {}, {}, {}, {}, {}, {}, {}, {}
    local m, dropped = 0, 0
    for ci = 1, #src.edges do
        for sa, sb, l, c, sf in gmatch(src.edges[ci], "(%d+) (%d+) (%d+) (%d+) (%d+) ") do
            local a, b, f = tonumber(sa), tonumber(sb), tonumber(sf)
            if a < 1 or b < 1 or a > n or b > n then
                dropped = dropped + 1
            else
                m = m + 1
                A[m], B[m], L[m], C[m] = a, b, tonumber(l), tonumber(c)
                SM[m] = f % 4
                AB[m] = floor(f / 4) % 2 == 1
                BA[m] = floor(f / 8) % 2 == 1
                CO[m] = floor(f / 16) % 2 == 1
            end
        end
        if yieldable then local s, y = slice(segStart); if y then spent = spent + s; segStart = clock() end end
    end
    -- adjacency (CSR), edges of a node in ascending edge order like the JS at[]
    local deg = {}
    for i = 1, n + 1 do deg[i] = 0 end
    for e = 1, m do deg[A[e]] = deg[A[e]] + 1; deg[B[e]] = deg[B[e]] + 1 end
    local first, fill = {}, {}
    local pos = 1
    for i = 1, n do first[i] = pos; fill[i] = pos; pos = pos + deg[i] end
    first[n + 1] = pos
    local adj = {}
    for e = 1, m do
        local a, b = A[e], B[e]
        adj[fill[a]] = e; fill[a] = fill[a] + 1
        adj[fill[b]] = e; fill[b] = fill[b] + 1
    end
    -- buckets
    local buckets = {}
    for e = 1, m do
        local xa, xb, ya, yb = X[A[e]], X[B[e]], Y[A[e]], Y[B[e]]
        local x0, x1 = floor((xa < xb and xa or xb) / BUCKET), floor((xa < xb and xb or xa) / BUCKET)
        local y0, y1 = floor((ya < yb and ya or yb) / BUCKET), floor((ya < yb and yb or ya) / BUCKET)
        for bx = x0, x1 do
            for by = y0, y1 do
                local k = bk(bx, by)
                local l = buckets[k]
                if not l then l = {}; buckets[k] = l end
                l[#l + 1] = e
            end
        end
    end
    -- avoid camps
    local camps = {}
    if type(src.avoid) == "table" then
        for i = 1, #src.avoid do
            local a = src.avoid[i]
            local cx, cy = {}, {}
            if type(a.points) == "table" then
                for pi = 1, #a.points do
                    for px, py in gmatch(a.points[pi], "(%-?%d+) (%-?%d+) ") do cx[#cx + 1] = tonumber(px); cy[#cy + 1] = tonumber(py) end
                end
            end
            camps[#camps + 1] = { side = a.side, r = a.r or 90, x = cx, y = cy }
        end
    end
    local net = {
        map = map, nodeCount = n, edgeCount = m, dropped = dropped,
        X = X, Y = Y, A = A, B = B, L = L, C = C, SM = SM, AB = AB, BA = BA, CO = CO,
        first = first, adj = adj, buckets = buckets, camps = camps,
        fieldCache = {}, fieldOrder = {}, memo = {}, memoCount = 0,
    }
    src.nodes, src.edges, src.avoid = nil, nil, nil   -- release the strings
    src.parsed = true
    WN.stats.parseMs[map] = spent + (clock() - segStart)
    WN.stats.parseWall = clock() - t0
    return net
end

function WN.Has(map)
    if nets[map] then return true end
    local src = TransitWalkNet and TransitWalkNet[map]
    return type(src) == "table" and type(src.nodes) == "table"
end

function WN.Get(map)
    local net = nets[map]
    if net == nil then
        net = parse(map) or false
        nets[map] = net
    end
    return net or nil
end

-------------------------------------------------------------------------------
--  Geometry and joins
-------------------------------------------------------------------------------
local function sideOk(net, e, side)
    local s = net.SM[e]
    return side == 3 or s == 3 or s == side
end

local function project(net, e, x, y)
    local X, Y = net.X, net.Y
    local ax, ay = X[net.A[e]], Y[net.A[e]]
    local dx, dy = X[net.B[e]] - ax, Y[net.B[e]] - ay
    local len2 = dx * dx + dy * dy
    local t = 0
    if len2 > 0 then
        t = ((x - ax) * dx + (y - ay) * dy) / len2
        if t < 0 then t = 0 elseif t > 1 then t = 1 end
    end
    return t, ax + t * dx, ay + t * dy
end

local function hyp(ax, ay, bx, by) local dx, dy = ax - bx, ay - by; return sqrt(dx * dx + dy * dy) end
WN.Hyp = hyp

local function joinOrder(p, q)
    if p.d ~= q.d then return p.d < q.d end
    return p.e < q.e
end

local function joins(net, side, x, y, reach, zone, wide)
    local found, seen = {}, {}
    local buckets = net.buckets
    for bx = floor((x - reach) / BUCKET), floor((x + reach) / BUCKET) do
        for by = floor((y - reach) / BUCKET), floor((y + reach) / BUCKET) do
            local l = buckets[bk(bx, by)]
            if l then
                for i = 1, #l do
                    local e = l[i]
                    if not seen[e] then
                        seen[e] = true
                        if sideOk(net, e, side) then
                            local t, qx, qy = project(net, e, x, y)
                            local d = hyp(x, y, qx, qy)
                            if d <= reach then found[#found + 1] = { d = d, e = e, t = t, x = qx, y = qy } end
                        end
                    end
                end
            end
        end
    end
    tsort(found, joinOrder)
    local out, limit = {}, nil
    local cap = wide and 40 or 12
    for i = 1, #found do
        local j = found[i]
        if limit and j.d > limit then break end
        if zone == nil or zoneAt(net.map, j.x, j.y) == zone then
            if limit == nil and not wide then limit = j.d * 1.3 + 40 end
            out[#out + 1] = j
            if #out >= cap then break end
        end
    end
    return out
end

local function joinsFor(net, side, x, y, zone, wide)
    if wide then return joins(net, side, x, y, FAR, zone, true) end
    local j = joins(net, side, x, y, NEAR, zone, false)
    if #j == 0 then j = joins(net, side, x, y, FAR, zone, false) end
    return j
end

-- Distance from (x, y) to the nearest stretch of the net the side may walk (huge: none within FAR).
function WN.JoinDist(net, side, x, y)
    local j = joins(net, side, x, y, FAR, nil, true)
    return j[1] and j[1].d or huge
end

-------------------------------------------------------------------------------
--  Fields
-------------------------------------------------------------------------------
local function fieldRaw(net, side, x, y, plain, zone, wide, dir)
    local j = joinsFor(net, side, x, y, zone, wide)
    local f = { dist = {}, walk = {}, nx = {}, seedJ = {}, joins = j, none = (#j == 0), dir = dir }
    if f.none then return f end
    local t0 = clock()
    local spent, segStart = 0, t0
    local yieldable = canYield()
    local dist, walk, nx, seedJ = f.dist, f.walk, f.nx, f.seedJ
    local A, B, L, AB, BA, SM = net.A, net.B, net.L, net.AB, net.BA, net.SM
    local Cc = plain and net.L or net.C
    local off = plain and 1 or OFF
    local first, adj = net.first, net.adj
    local toPoint = (dir ~= "from")
    local h = heapNew()
    for qi = 1, #j do
        local q = j[qi]
        local e = q.e
        -- "to": node A reaches the point walking a->b (bit 4), node B walking b->a (bit 8); "from" the reverse
        local okA, okB
        if toPoint then okA, okB = AB[e], BA[e] else okA, okB = BA[e], AB[e] end
        if okA then
            local cost, a = off * q.d + q.t * Cc[e], A[e]
            if dist[a] == nil or cost < dist[a] then
                dist[a] = cost; walk[a] = q.d + q.t * L[e]; nx[a] = 0; seedJ[a] = qi; heapPush(h, cost, a)
            end
        end
        if okB then
            local cost, b = off * q.d + (1 - q.t) * Cc[e], B[e]
            if dist[b] == nil or cost < dist[b] then
                dist[b] = cost; walk[b] = q.d + (1 - q.t) * L[e]; nx[b] = 0; seedJ[b] = qi; heapPush(h, cost, b)
            end
        end
    end
    local pops, settled = 0, 0
    while h.size > 0 do
        local cost, u = heapPop(h)
        if cost <= dist[u] then
            settled = settled + 1
            for k = first[u], first[u + 1] - 1 do
                local e = adj[k]
                local s = SM[e]
                if side == 3 or s == 3 or s == side then
                    local v, open
                    if toPoint then
                        if B[e] == u then v = A[e]; open = AB[e] else v = B[e]; open = BA[e] end
                    else
                        if A[e] == u then v = B[e]; open = AB[e] else v = A[e]; open = BA[e] end
                    end
                    if open then
                        local to = cost + Cc[e]
                        local dv = dist[v]
                        if dv == nil or to < dv then
                            dist[v] = to; walk[v] = walk[u] + L[e]; nx[v] = u; heapPush(h, to, v)
                        end
                    end
                end
            end
        end
        pops = pops + 1
        if yieldable and pops % 512 == 0 then
            local s, y = slice(segStart)
            if y then spent = spent + s; segStart = clock() end
        end
    end
    local ms = spent + (clock() - segStart)
    f.ms, f.settled = ms, settled
    WN.last = { ms = ms, kind = (plain and "plain " or "") .. (dir or "to"), nodes = settled, map = net.map }
    WN.stats.fields = WN.stats.fields + 1
    WN.stats.fieldMs = WN.stats.fieldMs + ms
    return f
end

local function field(net, side, x, y, plain, zone, wide, dir)
    local key = side .. "|" .. tostring(x) .. "|" .. tostring(y) .. "|" .. (plain and 1 or 0) .. "|" .. tostring(zone) .. "|" .. (wide and 1 or 0) .. "|" .. (dir or "to")
    local cache, order = net.fieldCache, net.fieldOrder
    local hit = cache[key]
    if hit then
        for i = 1, #order do if order[i] == key then table.remove(order, i); break end end
        order[#order + 1] = key
        return hit
    end
    local f = fieldRaw(net, side, x, y, plain, zone, wide, dir)
    cache[key] = f
    order[#order + 1] = key
    if #order > FIELD_CACHE then cache[table.remove(order, 1)] = nil end
    return f
end
WN.Field = field

-------------------------------------------------------------------------------
--  Camps, corridors (walknet.js crosses / inCorridor)
-------------------------------------------------------------------------------
local function crosses(net, side, px, py, tx, ty)
    if side ~= 1 and side ~= 2 then return false end
    local dx, dy = tx - px, ty - py
    local len2 = dx * dx + dy * dy
    for ci = 1, #net.camps do
        local c = net.camps[ci]
        if c.side == side or c.side == 3 then
            for i = 1, #c.x do
                local t = 0
                if len2 > 0 then
                    t = ((c.x[i] - px) * dx + (c.y[i] - py) * dy) / len2
                    if t < 0 then t = 0 elseif t > 1 then t = 1 end
                end
                if hyp(c.x[i], c.y[i], px + t * dx, py + t * dy) <= c.r then return true end
            end
        end
    end
    return false
end

local function inCorridor(net, side, x, y)
    for bx = floor((x - CORRIDOR) / BUCKET), floor((x + CORRIDOR) / BUCKET) do
        for by = floor((y - CORRIDOR) / BUCKET), floor((y + CORRIDOR) / BUCKET) do
            local l = net.buckets[bk(bx, by)]
            if l then
                for i = 1, #l do
                    local e = l[i]
                    if net.CO[e] and sideOk(net, e, side) then
                        local _, qx, qy = project(net, e, x, y)
                        if hyp(x, y, qx, qy) <= CORRIDOR then return true end
                    end
                end
            end
        end
    end
    return false
end

-------------------------------------------------------------------------------
--  Net way: the best join pair through one field
-------------------------------------------------------------------------------
local function seedOf(fld, n, limit)
    local nx, guard = fld.nx, 0
    while nx[n] and nx[n] ~= 0 and guard < limit do n = nx[n]; guard = guard + 1 end
    return n
end

local function netWay(net, side, px, py, tx, ty, wide, anchor)
    local zT, zP = zoneAt(net.map, tx, ty), zoneAt(net.map, px, py)
    local A, B, L, C, AB, BA = net.A, net.B, net.L, net.C, net.AB, net.BA
    local fld, j
    if anchor == "from" then
        fld = field(net, side, px, py, false, zP, wide, "from")
        if fld.none then return nil end
        j = joinsFor(net, side, tx, ty, zT, wide)
    else
        fld = field(net, side, tx, ty, false, zT, wide, "to")
        if fld.none then return nil end
        j = joinsFor(net, side, px, py, zP, wide)
    end
    local dist, walk = fld.dist, fld.walk
    local best, way, pick, endNode
    for qi = 1, #j do
        local q = j[qi]
        local e = q.e
        -- "to": from p's join walk to A (b->a, bit 8) or to B (a->b, bit 4), then the field;
        -- "from": the field to A, then walk a->b (bit 4) to t's join; or to B, then b->a (bit 8)
        local okA, okB
        if anchor == "from" then okA, okB = AB[e], BA[e] else okA, okB = BA[e], AB[e] end
        if okA and dist[A[e]] then
            local cost = OFF * q.d + q.t * C[e] + dist[A[e]]
            if best == nil or cost < best then best = cost; way = q.d + q.t * L[e] + walk[A[e]]; pick = q; endNode = A[e] end
        end
        if okB and dist[B[e]] then
            local cost = OFF * q.d + (1 - q.t) * C[e] + dist[B[e]]
            if best == nil or cost < best then best = cost; way = q.d + (1 - q.t) * L[e] + walk[B[e]]; pick = q; endNode = B[e] end
        end
    end
    if best == nil then return nil end
    local nw = { yards = way, cost = best, zoneFrom = zP, zoneTo = zT, fld = fld, endNode = endNode, endJoin = pick }
    if anchor == "from" then
        -- the start-side join is the one that seeded the path's first node
        local s = seedOf(fld, endNode, net.nodeCount)
        nw.pick = fld.joins[fld.seedJ[s]] or pick
    else
        nw.pick = pick
    end
    return nw
end

-------------------------------------------------------------------------------
--  Route (walknet.js routeRaw): yards and the reason
-------------------------------------------------------------------------------
local function routeRaw(net, side, px, py, tx, ty, anchor)
    local straight = hyp(px, py, tx, ty)
    local res = { straight = straight, yards = straight, cost = straight, useNet = false, reason = "straight" }
    if straight < 40 then res.reason = "near"; return res end
    local nw, wide = netWay(net, side, px, py, tx, ty, false, anchor), false
    if not nw then nw = netWay(net, side, px, py, tx, ty, true, anchor); wide = true end
    if not nw then res.reason = "no-net-way"; return res end
    res.wideAttach = wide
    res.netYards, res.netCost = nw.yards, nw.cost
    local sameZone = nw.zoneFrom ~= nil and nw.zoneFrom == nw.zoneTo
    local cross = crosses(net, side, px, py, tx, ty) or inCorridor(net, side, px, py)
    if sameZone and not cross then
        local L, AB, BA, A, B = net.L, net.AB, net.BA, net.A, net.B
        local plain, j
        if anchor == "from" then
            plain = field(net, side, px, py, true, nw.zoneFrom, false, "from")
            j = (not plain.none) and joinsFor(net, side, tx, ty, nw.zoneTo, false) or nil
        else
            plain = field(net, side, tx, ty, true, nw.zoneTo, false, "to")
            j = (not plain.none) and joinsFor(net, side, px, py, nw.zoneFrom, false) or nil
        end
        if j then
            local pw, short = plain.walk, nil
            for qi = 1, #j do
                local q = j[qi]
                local e = q.e
                local okA, okB
                if anchor == "from" then okA, okB = AB[e], BA[e] else okA, okB = BA[e], AB[e] end
                if okA and pw[A[e]] then local w = q.d + q.t * L[e] + pw[A[e]]; if short == nil or w < short then short = w end end
                if okB and pw[B[e]] then local w = q.d + (1 - q.t) * L[e] + pw[B[e]]; if short == nil or w < short then short = w end end
            end
            if short ~= nil and short < straight * 1.2 + 60 then res.reason = "openahead"; return res end
        end
    end
    if nw.yards > straight * 6 + 600 then res.reason = "netsane"; return res end
    local pk = nw.pick
    local onRoad = pk and pk.d <= ONROAD and net.L[pk.e] > 0 and net.C[pk.e] / net.L[pk.e] <= 0.9
    if sameZone and not onRoad and not cross and nw.yards < straight * LONGER + 60 then res.reason = "samezone"; return res end
    res.yards, res.cost, res.useNet, res.reason = nw.yards, nw.cost, true, "net"
    return res
end

WN.NetWay = netWay

function WN.Route(net, side, px, py, tx, ty, anchor)
    anchor = anchor == "from" and "from" or "to"
    local key = side .. "|" .. tostring(px) .. "|" .. tostring(py) .. "|" .. tostring(tx) .. "|" .. tostring(ty) .. "|" .. anchor
    local r = net.memo[key]
    if not r then
        r = routeRaw(net, side, px, py, tx, ty, anchor)
        if net.memoCount >= ROUTE_MEMO_MAX then net.memo = {}; net.memoCount = 0 end
        net.memo[key] = r
        net.memoCount = net.memoCount + 1
    end
    return r
end

function WN.Reset()
    for _, net in pairs(nets) do
        if net then net.fieldCache, net.fieldOrder, net.memo, net.memoCount = {}, {}, {}, 0 end
    end
end
