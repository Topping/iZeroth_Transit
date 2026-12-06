-------------------------------------------------------------------------------
--  Transit Core/NavEngine.lua - clean-room walking router (MIT).
--  Hierarchical A* (HPA*) over our own packed continent grids, published as
--  WS.NavEngine with the four calls Core/Terrain.lua makes:
--    Available(map) -> boolean
--    Find(map, from, to, callback(points|nil, cost|reason, job), opts) -> job
--    FindMany(map, point, targets, callback(costs|nil, reason, job), opts, reverse) -> job
--    Cancel(job)
--  Plain Lua 5.1 (no goto, no integer division, no bitwise operators).
--  WS.Nav stays Core/Main.lua's; this file owns WS.NavEngine only.
-------------------------------------------------------------------------------
--
--  PACK REGISTRY (Contract 3B). Each continent sub-addon (LoadOnDemand:
--  iZeroth_Transit_Nav_EK / _Kalimdor / _Zephras) registers:
--
--    TransitNavPacks[mapId] = {
--      schema = 1, build = "1.60.1.x", map = mapId,
--      encoding = "b64zlib",     -- "b64zlib" | "b64deflate" | "raw" (raw = binary strings, tools/tests only)
--      clusterSize = 533.33333,  -- yards per cluster side
--      cellSize = 4.0,           -- requested fine cell size; N = round(clusterSize / cellSize)
--                                -- cells per cluster side, effective cell = clusterSize / N
--      originX = -17066.66656,   -- optional: world x of cluster (0,0)'s low corner (default -32 * 533.33333)
--      originY = -17066.66656,   -- optional: likewise for y
--      waterCost = 4,            -- optional: cost multiplier for stepping onto water (default 4)
--      climbCost = 1,            -- optional: extra cost per yard climbed (default 1)
--      coarse = { portals = "<enc>", edges = "<enc>" },
--      regions = { ["cx:cy"] = "<enc>", ... },   -- missing key: cluster has no walkable cell
--    }
--
--  Coordinates are UnitPosition's frame. World (x, y) -> global cell
--    gi = floor((x - originX) / cell), gj = floor((y - originY) / cell)
--  cluster cx = floor(gi / N), local i = gi - cx * N (same for y / cy / j).
--  Cell centre: x = originX + (gi + 0.5) * cell.
--
--  All integers are little-endian. "q" = quarter yards (value * 4, rounded).
--  Byte offsets below are 0-based.
--
--  FINE REGION  regions["cx:cy"] (decoded):
--    0  u8   version = 1
--    1  u16  N (cells per side; must equal the pack's N)
--    3  u8   max layers in any column (informational, <= 15)
--    4  u24  S = span count
--    7  u8   reserved (0)
--    8  column table, N*N entries of 4 bytes, index (j * N + i):
--         u24 first span index (0-based), u8 layer count (0 = blocked column)
--    8 + 4*N*N  span table, S records of 8 bytes:
--         +0 i16 z (q)            floor height of this walkable layer
--         +2 u8  surface          0 = blocked, 1 = ground, 2 = water, 3 = reserved (treated as ground)
--         +3 u8  reserved (0)     (future: faction / profile flags)
--         +4 4 bytes of links     one nibble per direction d = 0..7, byte 4 + floor(d / 2),
--                                 low nibble for even d, high nibble for odd d:
--                                 0 = no step that way, k = 1..15 -> layer k - 1 of the neighbour column
--    Layers of a column are 0..count-1; layer 0 is the default floor used when a
--    query gives no z (the packer puts the main outdoor surface first).
--    Directions: 0 E(+1,0) 1 NE(+1,+1) 2 N(0,+1) 3 NW(-1,+1) 4 W(-1,0) 5 SW(-1,-1) 6 S(0,-1) 7 SE(+1,-1)
--    Links are directed (one-way drops have no link back). The packer only sets a
--    diagonal link when the corner is clear. Border cells link into the
--    neighbouring cluster's column (the same layer numbering applies there).
--
--  STEP COST from span a to span b in direction d (h = cell or cell * sqrt(2)):
--    dz = zb - za, len = sqrt(h^2 + dz^2)
--    cost = len * (surface(b) == water and waterMul or 1) + max(dz, 0) * climbCost
--    yards += len;  waterMul = waterCost, or 1 with opts.waterWalking.
--
--  COARSE PORTALS  coarse.portals (decoded):
--    0  u8 version = 1,  1  u24 P = portal count
--    4  P records of 9 bytes: i16 cx, i16 cy, u16 i, u16 j, u8 layer
--    A portal is a border span that is the source or target of a link into
--    another cluster. Portal ids are 0-based record indices.
--
--  COARSE EDGES  coarse.edges (decoded):
--    0  u8 version = 1,  1  u24 E = edge count
--    4  E records of 19 bytes:
--         u24 from portal, u24 to portal,
--         u24 cost (q), u24 costWaterWalking (q),
--         u24 yards (q), u24 yardsWaterWalking (q),   -- walked yards of that cheapest path
--         u8  flags: bit 0 = inter-cluster (a single link step), else intra-cluster
--    Intra edges: cheapest path between two portals of one cluster that stays
--    inside it (cost model above). Inter edges: one link across a border.
--
--  ENCODING: "b64zlib" -> C_EncodingUtil.DecodeBase64 then
--  C_EncodingUtil.DecompressString(raw, Enum.CompressionMethod.Zlib) (Deflate tried
--  on failure; "b64deflate" is the reverse order).
--
--  MEMORY: decoded fine regions stay flat strings read with string.byte (no
--  per-cell tables), in an LRU cache of at most config.maxCachedRegions (24).
--
--  SCHEDULING: searches run in this file's own time-sliced coroutine queue,
--  stepped once a frame (an OnUpdate driver in game, NavEngine.Step() in
--  tests) for at most sliceMs (Jobs.sliceMs, capped at 2 ms), timed with
--  debugprofilestop. Core/Jobs.lua runs one coroutine per frame and its plan
--  job waits (yields) on Terrain.Costs, so the searches cannot be Jobs jobs
--  themselves without stalling that wait. Callbacks run outside the coroutine.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local E = {}
WS.NavEngine = E

local floor, sqrt, abs = math.floor, math.sqrt, math.abs
local byte = string.byte
local HUGE = math.huge
local SQRT2 = sqrt(2)
local DIAG = SQRT2 - 1

E.config = {
    maxCachedRegions = 24,   -- LRU ceiling on decoded fine regions (all maps)
    sliceMs = nil,           -- per-frame budget; nil -> Jobs.sliceMs or 1.5, never above 2
    checkEvery = 16,         -- inner-loop iterations between clock reads
    snapCells = 6,           -- search radius (cells) for the nearest walkable cell
    maxLook = 64,            -- string-pull lookahead (raw cells)
    progressCells = 192,     -- emit opts.onProgress again after this many new raw cells
}
local cfg = E.config

E.packAddOns = { [0] = "iZeroth_Transit_Nav_EK", [1] = "iZeroth_Transit_Nav_Kalimdor", [2991] = "iZeroth_Transit_Nav_Zephras" }

local DX = { [0] = 1, 1, 0, -1, -1, -1, 0, 1 }
local DY = { [0] = 0, 1, 1, 1, 0, -1, -1, -1 }
local DBYTE = { [0] = 4, 4, 5, 5, 6, 6, 7, 7 }
local DODD = { [0] = false, true, false, true, false, true, false, true }
local DIR = { [0] = 5, 4, 3, 6, nil, 2, 7, 0, 1 }     -- (mx + 1) * 3 + (my + 1) -> d

-------------------------------------------------------------------------------
--  Clock, heap
-------------------------------------------------------------------------------
local function now()
    local f = debugprofilestop
    if f then return f() end
    return 0
end

local fallbackHeap
local function Heap()
    if WS.Heap and WS.Heap.New then return WS.Heap end
    if not fallbackHeap then
        local H = {}
        function H.New() return { c = {}, n = {}, size = 0 } end
        function H.Push(h, cost, node)
            local c, n = h.c, h.n
            local i = h.size + 1
            h.size = i
            while i > 1 do
                local p = floor(i / 2)
                if c[p] <= cost then break end
                c[i] = c[p]; n[i] = n[p]; i = p
            end
            c[i] = cost; n[i] = node
        end
        function H.Pop(h)
            local c, n = h.c, h.n
            local size = h.size
            local rc, rn = c[1], n[1]
            local lc, ln = c[size], n[size]
            c[size] = nil; n[size] = nil
            size = size - 1
            h.size = size
            if size > 0 then
                local i = 1
                while true do
                    local ch = 2 * i
                    if ch > size then break end
                    if ch + 1 <= size and c[ch + 1] < c[ch] then ch = ch + 1 end
                    if c[ch] >= lc then break end
                    c[i] = c[ch]; n[i] = n[ch]; i = ch
                end
                c[i] = lc; n[i] = ln
            end
            return rc, rn
        end
        fallbackHeap = H
    end
    return fallbackHeap
end

-------------------------------------------------------------------------------
--  Time slicing
-------------------------------------------------------------------------------
local sliceStart, sliceBudget, counter = 0, 1.5, 0

local function budget()
    local b = cfg.sliceMs or (WS.Jobs and WS.Jobs.sliceMs) or 1.5
    if b > 2 then b = 2 end
    if b <= 0 then b = 0.1 end
    return b
end

local function inCoroutine()
    local co, isMain = coroutine.running()
    return co ~= nil and not isMain
end

-- called from the inner loops: yields once this frame's slice is spent
local function check()
    counter = counter + 1
    if counter < cfg.checkEvery then return end
    counter = 0
    if now() - sliceStart > sliceBudget and inCoroutine() then coroutine.yield() end
end

-------------------------------------------------------------------------------
--  Byte readers
-------------------------------------------------------------------------------
local function u16(s, o) local a, b = byte(s, o, o + 1); return a + b * 256 end
local function i16(s, o)
    local a, b = byte(s, o, o + 1)
    local v = a + b * 256
    if v >= 32768 then v = v - 65536 end
    return v
end
local function u24(s, o) local a, b, c = byte(s, o, o + 2); return a + b * 256 + c * 65536 end
local function nibble(s, o, d)
    local b = byte(s, o + DBYTE[d])
    if DODD[d] then return floor(b / 16) end
    return b % 16
end

-------------------------------------------------------------------------------
--  Decoding
-------------------------------------------------------------------------------
local function decoderReady(enc)
    if enc == "raw" then return true end
    local C = C_EncodingUtil
    return type(C) == "table" and type(C.DecodeBase64) == "function" and type(C.DecompressString) == "function"
end

local function method(name)
    local M = Enum and Enum.CompressionMethod
    if name == "deflate" then return (M and M.Deflate) or 0 end
    return (M and M.Zlib) or 1
end

local function decode(enc, str)
    if type(str) ~= "string" then return nil end
    if enc == "raw" then return str end
    local C = C_EncodingUtil
    local ok, bin = pcall(C.DecodeBase64, str)
    if not ok or type(bin) ~= "string" then return nil end
    local first, second = "zlib", "deflate"
    if enc == "b64deflate" then first, second = "deflate", "zlib" end
    local ok2, out = pcall(C.DecompressString, bin, method(first))
    if ok2 and type(out) == "string" and #out > 0 then return out end
    ok2, out = pcall(C.DecompressString, bin, method(second))
    if ok2 and type(out) == "string" and #out > 0 then return out end
    return nil
end

-------------------------------------------------------------------------------
--  Packs: registry, LoadOnDemand, coarse graph
-------------------------------------------------------------------------------
local packs = {}          -- map -> decoded pack state
local loadTried = {}      -- map -> true once LoadAddOn was attempted

local function registered(map)
    local t = TransitNavPacks
    local p = type(t) == "table" and t[map] or nil
    if type(p) == "table" and p.schema == 1 and type(p.coarse) == "table" and type(p.regions) == "table" then return p end
    return nil
end

local function addonLoadable(name)
    local CA = C_AddOns
    local isLoaded = (CA and CA.IsAddOnLoaded) or IsAddOnLoaded
    if isLoaded then
        local ok, r = pcall(isLoaded, name)
        if ok and r then return false end          -- loaded, yet no pack registered
    end
    local info = (CA and CA.GetAddOnInfo) or GetAddOnInfo
    if not info then return false end
    local ok, _, _, _, loadable, reason = pcall(info, name)
    if not ok then return false end
    if loadable then return true end
    return reason == "DEMAND_LOADED"
end

function E.Available(map)
    local p = registered(map)
    if p then return decoderReady(p.encoding) end
    if not decoderReady("b64zlib") then return false end
    local name = E.packAddOns[map]
    if not name or loadTried[map] then return false end
    return addonLoadable(name) and true or false
end

local function clusterKey(cx, cy) return (cx + 32768) * 65536 + (cy + 32768) end

local function buildPack(map, raw)
    local enc = raw.encoding or "b64zlib"
    local size = tonumber(raw.clusterSize)
    local want = tonumber(raw.cellSize)
    if not size or size <= 0 or not want or want <= 0 then return nil, "bad pack header" end
    local n = floor(size / want + 0.5)
    if n < 1 then n = 1 end
    local ps = decode(enc, raw.coarse.portals)
    local es = decode(enc, raw.coarse.edges)
    if not ps or not es then return nil, "coarse layer did not decode" end
    if byte(ps, 1) ~= 1 or byte(es, 1) ~= 1 then return nil, "coarse layer version" end
    local np, ne = u24(ps, 2), u24(es, 2)
    if #ps < 4 + np * 9 or #es < 4 + ne * 19 then return nil, "coarse layer truncated" end
    local defOrigin = -32 * 533.33333
    local P = {
        map = map, raw = raw, enc = enc, n = n, size = size, cs = size / n,
        ox = tonumber(raw.originX) or defOrigin, oy = tonumber(raw.originY) or defOrigin,
        waterCost = tonumber(raw.waterCost) or 4, climbCost = tonumber(raw.climbCost) or 1,
        live = {}, none = {},
        pCx = {}, pCy = {}, pLid = {}, pKey = {}, pX = {}, pY = {},
        cports = {}, clid = {},
        eFrom = {}, eTo = {}, eCost = {}, eCostW = {}, eYd = {}, eYdW = {}, eInter = {},
        fStart = {}, fList = {}, rStart = {}, rList = {},
    }
    local cs, ox, oy = P.cs, P.ox, P.oy
    for k = 1, np do
        local o = 5 + (k - 1) * 9
        local cx, cy = i16(ps, o), i16(ps, o + 2)
        local i, j, l = u16(ps, o + 4), u16(ps, o + 6), byte(ps, o + 8)
        local key = clusterKey(cx, cy)
        local lid = (j * n + i) * 16 + l
        P.pCx[k], P.pCy[k], P.pLid[k], P.pKey[k] = cx, cy, lid, key
        P.pX[k] = ox + (cx * n + i + 0.5) * cs
        P.pY[k] = oy + (cy * n + j + 0.5) * cs
        local list = P.cports[key]
        if not list then list = {}; P.cports[key] = list; P.clid[key] = {} end
        list[#list + 1] = k
        P.clid[key][lid] = k
        check()
    end
    local outDeg, inDeg = {}, {}
    for k = 1, np + 1 do outDeg[k] = 0; inDeg[k] = 0 end
    for e = 1, ne do
        local o = 5 + (e - 1) * 19
        local f, t = u24(es, o) + 1, u24(es, o + 3) + 1
        if f > np or t > np then return nil, "coarse edge out of range" end
        P.eFrom[e], P.eTo[e] = f, t
        P.eCost[e], P.eCostW[e] = u24(es, o + 6) / 4, u24(es, o + 9) / 4
        P.eYd[e], P.eYdW[e] = u24(es, o + 12) / 4, u24(es, o + 15) / 4
        P.eInter[e] = (byte(es, o + 18) % 2) == 1
        outDeg[f] = outDeg[f] + 1
        inDeg[t] = inDeg[t] + 1
        check()
    end
    -- compressed sparse rows, forward (by from) and reverse (by to)
    local fs, rs = P.fStart, P.rStart
    fs[1], rs[1] = 1, 1
    for k = 1, np do fs[k + 1] = fs[k] + outDeg[k]; rs[k + 1] = rs[k] + inDeg[k] end
    local fFill, rFill = {}, {}
    for k = 1, np do fFill[k] = fs[k]; rFill[k] = rs[k] end
    for e = 1, ne do
        local f, t = P.eFrom[e], P.eTo[e]
        P.fList[fFill[f]] = e; fFill[f] = fFill[f] + 1
        P.rList[rFill[t]] = e; rFill[t] = rFill[t] + 1
    end
    P.np, P.ne = np, ne
    return P
end

local stats = { decodes = 0, evictions = 0, hits = 0, misses = 0, peak = 0, packBuilds = 0 }

local function ensurePack(map)
    local p = registered(map)
    if not p then
        local name = E.packAddOns[map]
        if name and not loadTried[map] then
            loadTried[map] = true
            local load = (C_AddOns and C_AddOns.LoadAddOn) or LoadAddOn
            if load then pcall(load, name) end
            p = registered(map)
        end
        if not p then return nil, "no nav pack for map " .. tostring(map) end
    end
    local P = packs[map]
    if P and P.raw == p then return P end
    if not decoderReady(p.encoding or "b64zlib") then return nil, "C_EncodingUtil unavailable" end
    local err
    P, err = buildPack(map, p)
    if not P then return nil, err end
    if packs[map] then E.ClearCache(map) end
    packs[map] = P
    stats.packBuilds = stats.packBuilds + 1
    return P
end

-------------------------------------------------------------------------------
--  Fine regions: lazy decode, LRU
-------------------------------------------------------------------------------
local cacheCount, tick = 0, 0

local function dropEntry(P, key)
    if P.live[key] then
        P.live[key] = nil
        cacheCount = cacheCount - 1
        if P.lastKey == key then P.lastKey, P.lastR = nil, nil end
    end
end

local function evictOne()
    local oldP, oldK, oldT
    for _, P in pairs(packs) do
        for k, r in pairs(P.live) do
            if not oldT or r.t < oldT then oldP, oldK, oldT = P, k, r.t end
        end
    end
    if oldP then dropEntry(oldP, oldK); stats.evictions = stats.evictions + 1; return true end
    return false
end

local function getRegion(P, cx, cy)
    local key = clusterKey(cx, cy)
    tick = tick + 1
    if P.lastKey == key then P.lastR.t = tick; stats.hits = stats.hits + 1; return P.lastR end
    local r = P.live[key]
    if r then
        r.t = tick
        P.lastKey, P.lastR = key, r
        stats.hits = stats.hits + 1
        return r
    end
    if P.none[key] then return nil end
    stats.misses = stats.misses + 1
    local s = decode(P.enc, P.raw.regions[cx .. ":" .. cy])
    local n = P.n
    if not s or #s < 8 or byte(s, 1) ~= 1 or u16(s, 2) ~= n then P.none[key] = true; return nil end
    local base = 9 + n * n * 4
    if #s < base - 1 + u24(s, 5) * 8 then P.none[key] = true; return nil end
    stats.decodes = stats.decodes + 1
    local cap = cfg.maxCachedRegions
    if cap < 1 then cap = 1 end
    while cacheCount >= cap and evictOne() do end
    r = { s = s, n = n, base = base, t = tick }
    P.live[key] = r
    cacheCount = cacheCount + 1
    if cacheCount > stats.peak then stats.peak = cacheCount end
    P.lastKey, P.lastR = key, r
    return r
end

-- span of global cell (gi, gj) at layer l -> region string, 1-based span offset
local function spanAt(P, gi, gj, l)
    local n = P.n
    local cx, cy = floor(gi / n), floor(gj / n)
    local r = getRegion(P, cx, cy)
    if not r then return nil end
    local s = r.s
    local co = 9 + ((gj - cy * n) * n + (gi - cx * n)) * 4
    local a, b, c, cnt = byte(s, co, co + 3)
    if l >= cnt then return nil end
    return s, r.base + (a + b * 256 + c * 65536 + l) * 8
end

-------------------------------------------------------------------------------
--  Snapping a point to a walkable span
-------------------------------------------------------------------------------
local function pickLayer(s, base, co, z)
    local a, b, c, cnt = byte(s, co, co + 3)
    if cnt == 0 then return nil end
    local first = a + b * 256 + c * 65536
    local bestL, bestD, bestZ
    for l = 0, cnt - 1 do
        local o = base + (first + l) * 8
        if byte(s, o + 2) ~= 0 then
            local sz = i16(s, o) / 4
            if z == nil then return l, sz end
            local d = abs(sz - z)
            if not bestD or d < bestD then bestL, bestD, bestZ = l, d, sz end
        end
    end
    return bestL, bestZ
end

local function snap(P, pt)
    if type(pt) ~= "table" or type(pt.x) ~= "number" or type(pt.y) ~= "number" then return nil end
    local n, cs = P.n, P.cs
    local z = type(pt.z) == "number" and pt.z or nil
    local gi0, gj0 = floor((pt.x - P.ox) / cs), floor((pt.y - P.oy) / cs)
    -- rings widen until no farther ring can beat the best score (ring rad + 1 scores >= (rad + 1)^2),
    -- so a floor at the query's z one cell away wins over a roof or an underpass in the query's own cell
    local best, bestD
    for rad = 0, cfg.snapCells do
        for di = -rad, rad do
            for dj = -rad, rad do
                if abs(di) == rad or abs(dj) == rad then
                    local gi, gj = gi0 + di, gj0 + dj
                    local cx, cy = floor(gi / n), floor(gj / n)
                    local r = getRegion(P, cx, cy)
                    if r then
                        local i, j = gi - cx * n, gj - cy * n
                        local l, sz = pickLayer(r.s, r.base, 9 + (j * n + i) * 4, z)
                        if l then
                            local d = di * di + dj * dj
                            if z then local dz = (sz - z) / cs; d = d + dz * dz end
                            if not bestD or d < bestD then
                                bestD = d
                                best = { gi = gi, gj = gj, l = l, z = sz, cx = cx, cy = cy,
                                         key = clusterKey(cx, cy), id = (j * n + i) * 16 + l }
                            end
                        end
                    end
                end
            end
        end
        if best and bestD <= (rad + 1) * (rad + 1) then return best end
    end
    return best
end

-------------------------------------------------------------------------------
--  Fine search inside one cluster (A* with goalId, else Dijkstra until every
--  id in `want` is settled). reverse = follow links backwards (costs to the seeds).
--  -> dist, yards, parent (forward: previous id; reverse: next id toward the seeds)
-------------------------------------------------------------------------------
local function fineSearch(P, cx, cy, seedId, seedCost, seedYards, reverse, goalId, want, wantCount, waterMul)
    local r = getRegion(P, cx, cy)
    local dist, yd, par = {}, {}, {}
    if not r then return dist, yd, par end
    local s, n, base, cs, climb = r.s, r.n, r.base, P.cs, P.climbCost
    local HP = Heap()
    local push, pop = HP.Push, HP.Pop
    local h = HP.New()
    local closed = {}
    local gi, gj
    if goalId then
        local c = floor(goalId / 16)
        gi = c % n; gj = floor(c / n)
    end
    local function heur(id)
        if not goalId then return 0 end
        local c = floor(id / 16)
        local di, dj = abs(c % n - gi), abs(floor(c / n) - gj)
        if di < dj then di, dj = dj, di end
        return (di + DIAG * dj) * cs
    end
    for k = 1, #seedId do
        local id, c = seedId[k], seedCost[k]
        if dist[id] == nil or c < dist[id] then
            dist[id] = c; yd[id] = seedYards[k]; par[id] = false
            push(h, c + heur(id), id)
        end
    end
    local settled = 0
    while h.size > 0 do
        local _, id = pop(h)
        if not closed[id] then
            closed[id] = true
            check()
            if id == goalId then break end
            if want and want[id] then
                settled = settled + 1
                if settled >= wantCount then break end
            end
            local l = id % 16
            local c = (id - l) / 16
            local i = c % n
            local j = (c - i) / n
            local g, y = dist[id], yd[id]
            local co = 9 + c * 4
            local a, b, cc = byte(s, co, co + 2)
            local o = base + (a + b * 256 + cc * 65536 + l) * 8
            local z = i16(s, o) / 4
            if not reverse then
                for d = 0, 7 do
                    local nb = nibble(s, o, d)
                    if nb > 0 then
                        local ni, nj = i + DX[d], j + DY[d]
                        if ni >= 0 and ni < n and nj >= 0 and nj < n then
                            local nc = nj * n + ni
                            local co2 = 9 + nc * 4
                            local a2, b2, c2, cnt = byte(s, co2, co2 + 3)
                            local nl = nb - 1
                            if nl < cnt then
                                local o2 = base + (a2 + b2 * 256 + c2 * 65536 + nl) * 8
                                local surf = byte(s, o2 + 2)
                                if surf ~= 0 then
                                    local nid = nc * 16 + nl
                                    if not closed[nid] then
                                        local hz = DODD[d] and cs * SQRT2 or cs
                                        local dz = i16(s, o2) / 4 - z
                                        local len = sqrt(hz * hz + dz * dz)
                                        local cost = len
                                        if surf == 2 then cost = len * waterMul end
                                        if dz > 0 then cost = cost + dz * climb end
                                        local ng = g + cost
                                        local old = dist[nid]
                                        if old == nil or ng < old then
                                            dist[nid] = ng; yd[nid] = y + len; par[nid] = id
                                            push(h, ng + heur(nid), nid)
                                        end
                                    end
                                end
                            end
                        end
                    end
                end
            else
                local surfV = byte(s, o + 2)
                local mul = (surfV == 2) and waterMul or 1
                for d = 0, 7 do
                    local ui, uj = i - DX[d], j - DY[d]
                    if ui >= 0 and ui < n and uj >= 0 and uj < n then
                        local uc = uj * n + ui
                        local co2 = 9 + uc * 4
                        local a2, b2, c2, cnt = byte(s, co2, co2 + 3)
                        local first = a2 + b2 * 256 + c2 * 65536
                        for k = 0, cnt - 1 do
                            local ou = base + (first + k) * 8
                            if byte(s, ou + 2) ~= 0 and nibble(s, ou, d) == l + 1 then
                                local uid = uc * 16 + k
                                if not closed[uid] then
                                    local hz = DODD[d] and cs * SQRT2 or cs
                                    local dz = z - i16(s, ou) / 4
                                    local len = sqrt(hz * hz + dz * dz)
                                    local cost = len * mul
                                    if dz > 0 then cost = cost + dz * climb end
                                    local ng = g + cost
                                    local old = dist[uid]
                                    if old == nil or ng < old then
                                        dist[uid] = ng; yd[uid] = y + len; par[uid] = id
                                        push(h, ng + heur(uid), uid)
                                    end
                                end
                            end
                        end
                    end
                end
            end
        end
    end
    return dist, yd, par
end

-------------------------------------------------------------------------------
--  Coarse search over portals. seeds: portal ids with cost/yards.
--  Find: goalCost[p] = cost from p to the goal; stops once nothing can beat
--  `best` (A*, heuristic = straight distance to (gx, gy)).
--  FindMany: want[p] settles, no heuristic.
-------------------------------------------------------------------------------
local function coarseSearch(P, seeds, seedCost, seedYards, reverse, ww, goalCost, best, gx, gy, want, wantCount)
    local HP = Heap()
    local push, pop = HP.Push, HP.Pop
    local h = HP.New()
    local dist, yd, parE, closed = {}, {}, {}, {}
    local eCost, eYd = ww and P.eCostW or P.eCost, ww and P.eYdW or P.eYd
    local starts, list = reverse and P.rStart or P.fStart, reverse and P.rList or P.fList
    local ends = reverse and P.eFrom or P.eTo
    local pX, pY = P.pX, P.pY
    local function heur(p)
        if not gx then return 0 end
        local dx, dy = pX[p] - gx, pY[p] - gy
        return sqrt(dx * dx + dy * dy)
    end
    for k = 1, #seeds do
        local p, c = seeds[k], seedCost[k]
        if dist[p] == nil or c < dist[p] then
            dist[p] = c; yd[p] = seedYards[k]; parE[p] = false
            push(h, c + heur(p), p)
        end
    end
    local bestP, settled = nil, 0
    best = best or HUGE
    while h.size > 0 do
        local f, p = pop(h)
        if goalCost and f >= best then break end
        if not closed[p] then
            closed[p] = true
            check()
            local g = dist[p]
            if goalCost and goalCost[p] and g + goalCost[p] < best then best = g + goalCost[p]; bestP = p end
            if want and want[p] then
                settled = settled + 1
                if settled >= wantCount then break end
            end
            for k = starts[p], starts[p + 1] - 1 do
                local e = list[k]
                local q = ends[e]
                if not closed[q] then
                    local ng = g + eCost[e]
                    if dist[q] == nil or ng < dist[q] then
                        dist[q] = ng; yd[q] = yd[p] + eYd[e]; parE[q] = e
                        push(h, ng + heur(q), q)
                    end
                end
            end
        end
    end
    return dist, yd, parE, bestP, best
end

-------------------------------------------------------------------------------
--  Raw cell paths, string pulling
-------------------------------------------------------------------------------
local function rawNew() return { gi = {}, gj = {}, l = {}, m = 0 } end
local function rawPush(raw, gi, gj, l)
    local m = raw.m
    if m > 0 and raw.gi[m] == gi and raw.gj[m] == gj and raw.l[m] == l then return end
    m = m + 1
    raw.gi[m], raw.gj[m], raw.l[m], raw.m = gi, gj, l, m
end
local function rawPushLocal(raw, P, cx, cy, id)
    local n = P.n
    local l = id % 16
    local c = (id - l) / 16
    local i = c % n
    rawPush(raw, cx * n + i, cy * n + (c - i) / n, l)
end

-- walks the grid line from raw cell a to raw cell b along links
-- -> cost, 3D length, 2D length (nil when blocked, off-layer or above maxCost)
local function lineWalk(P, raw, a, b, waterMul, maxCost)
    local x, y, l = raw.gi[a], raw.gj[a], raw.l[a]
    local bx, by = raw.gi[b], raw.gj[b]
    local s, o = spanAt(P, x, y, l)
    if not s then return nil end
    local z = i16(s, o) / 4
    local dx, dy = abs(bx - x), abs(by - y)
    local sx, sy = (bx > x) and 1 or -1, (by > y) and 1 or -1
    local err = dx - dy
    local cs, climb = P.cs, P.climbCost
    local cost, len3, len2 = 0, 0, 0
    while x ~= bx or y ~= by do
        local e2 = 2 * err
        local mx, my = 0, 0
        if e2 > -dy then err = err - dy; mx = sx end
        if e2 < dx then err = err + dx; my = sy end
        local d = DIR[(mx + 1) * 3 + (my + 1)]
        local nb = nibble(s, o, d)
        if nb == 0 then return nil end
        local s2, o2 = spanAt(P, x + mx, y + my, nb - 1)
        if not s2 then return nil end
        local surf = byte(s2, o2 + 2)
        if surf == 0 then return nil end
        local z2 = i16(s2, o2) / 4
        local hz = DODD[d] and cs * SQRT2 or cs
        local dz = z2 - z
        local len = sqrt(hz * hz + dz * dz)
        local c = len
        if surf == 2 then c = len * waterMul end
        if dz > 0 then c = c + dz * climb end
        cost = cost + c
        if cost > maxCost then return nil end
        len3 = len3 + len; len2 = len2 + hz
        x, y, l, s, o, z = x + mx, y + my, nb - 1, s2, o2, z2
        check()
    end
    if l ~= raw.l[b] then return nil end
    return cost, len3, len2
end

-- smoothed points of raw[1..m] (first / last replaced by `from` / `to` when given) and yards
local function smooth(P, raw, waterMul, from, to)
    local m = raw.m
    local cs, ox, oy = P.cs, P.ox, P.oy
    local zs, cum = {}, {}
    cum[1] = 0
    for k = 1, m do
        local s, o = spanAt(P, raw.gi[k], raw.gj[k], raw.l[k])
        zs[k] = s and i16(s, o) / 4 or 0
        if k > 1 then
            local c = lineWalk(P, raw, k - 1, k, waterMul, HUGE)
            cum[k] = cum[k - 1] + (c or 0)
        end
    end
    local anchors, ratio = { 1 }, {}
    local i = 1
    while i < m do
        local bestJ = i + 1
        local _, l3, l2 = lineWalk(P, raw, i, i + 1, waterMul, HUGE)
        local bestR = (l3 and l2 and l2 > 0) and l3 / l2 or 1
        local last = i + cfg.maxLook
        if last > m then last = m end
        for j = i + 2, last do
            local allowed = (cum[j] - cum[i]) * (1 + 1e-9) + 1e-6
            local c, a3, a2 = lineWalk(P, raw, i, j, waterMul, allowed)
            if not c then break end
            bestJ = j
            bestR = (a2 > 0) and a3 / a2 or 1
        end
        anchors[#anchors + 1] = bestJ
        ratio[#anchors] = bestR
        i = bestJ
    end
    local pts, yards = {}, 0
    for k = 1, #anchors do
        local a = anchors[k]
        local p = { x = ox + (raw.gi[a] + 0.5) * cs, y = oy + (raw.gj[a] + 0.5) * cs, z = zs[a] }
        if k == 1 and from then
            p.x, p.y = from.x, from.y
            if type(from.z) == "number" then p.z = from.z end
        end
        if k == #anchors and to and k > 1 then
            p.x, p.y = to.x, to.y
            if type(to.z) == "number" then p.z = to.z end
        end
        pts[k] = p
        if k > 1 then
            local q = pts[k - 1]
            local dx, dy = p.x - q.x, p.y - q.y
            yards = yards + sqrt(dx * dx + dy * dy) * (ratio[k] or 1)
        end
    end
    if #anchors == 1 and to then
        local p = { x = to.x, y = to.y, z = type(to.z) == "number" and to.z or zs[1] }
        local q = pts[1]
        local dx, dy = p.x - q.x, p.y - q.y
        yards = sqrt(dx * dx + dy * dy)
        pts[2] = p
    end
    return pts, yards
end

-------------------------------------------------------------------------------
--  Find
-------------------------------------------------------------------------------
local function chainBack(par, id)
    local out = {}
    while id do
        out[#out + 1] = id
        id = par[id]
    end
    local k, m = 1, #out
    while k < m do out[k], out[m] = out[m], out[k]; k = k + 1; m = m - 1 end
    return out
end

local function progress(job, P, raw, wm)
    if not job.onProgress then return end
    local pts = smooth(P, raw, wm, job.from, nil)
    job._progress = pts
    if inCoroutine() then coroutine.yield() end
end

local function doFind(job)
    local P, why = ensurePack(job.map)
    if not P then return nil, why end
    local s = snap(P, job.from)
    if not s then return nil, "start is off the walkable ground" end
    local g = snap(P, job.to)
    if not g then return nil, "destination is off the walkable ground" end
    local ww = job.opts.waterWalking and true or false
    local wm = ww and 1 or P.waterCost
    local same = s.key == g.key
    job.stats = { clusters = 0, portals = 0 }

    -- start cluster: from s to its portals (and to g when it is there too)
    local sPorts, gPorts = P.cports[s.key], P.cports[g.key]
    local want, cnt = {}, 0
    if sPorts then for _, p in ipairs(sPorts) do want[P.pLid[p]] = true; cnt = cnt + 1 end end
    if same and not want[g.id] then want[g.id] = true; cnt = cnt + 1 end
    local fd, _, fp = fineSearch(P, s.cx, s.cy, { s.id }, { 0 }, { 0 }, false, nil, want, cnt, wm)
    local best = same and fd[g.id] or nil

    -- goal cluster: from its portals to g
    local goalCost, rp = {}, nil
    if gPorts and sPorts then
        want, cnt = {}, 0
        for _, p in ipairs(gPorts) do want[P.pLid[p]] = true; cnt = cnt + 1 end
        local rd
        rd, _, rp = fineSearch(P, g.cx, g.cy, { g.id }, { 0 }, { 0 }, true, nil, want, cnt, wm)
        for _, p in ipairs(gPorts) do
            local c = rd[P.pLid[p]]
            if c then goalCost[p] = c end
        end
    end

    -- portal graph
    local bestP, parE
    if sPorts and gPorts then
        local seeds, sc, sy = {}, {}, {}
        for _, p in ipairs(sPorts) do
            local c = fd[P.pLid[p]]
            if c then seeds[#seeds + 1] = p; sc[#seeds] = c; sy[#seeds] = 0 end
        end
        local gx, gy = P.ox + (g.gi + 0.5) * P.cs, P.oy + (g.gj + 0.5) * P.cs
        local _, _, pe, bp, b = coarseSearch(P, seeds, sc, sy, false, ww, goalCost, best, gx, gy)
        if bp then bestP, parE, best = bp, pe, b end
    end
    if not best then return nil, "no path" end

    -- refine into cells
    local raw = rawNew()
    if not bestP then
        local chain = chainBack(fp, g.id)
        for k = 1, #chain do rawPushLocal(raw, P, s.cx, s.cy, chain[k]) end
    else
        local ports = {}
        local p = bestP
        while p do
            ports[#ports + 1] = p
            local e = parE[p]
            p = e and P.eFrom[e] or nil
        end
        local k, m = 1, #ports
        while k < m do ports[k], ports[m] = ports[m], ports[k]; k = k + 1; m = m - 1 end
        job.stats.portals = #ports
        local chain = chainBack(fp, P.pLid[ports[1]])
        for q = 1, #chain do rawPushLocal(raw, P, s.cx, s.cy, chain[q]) end
        local sinceProgress = raw.m
        progress(job, P, raw, wm)
        for q = 2, #ports do
            local a, b = ports[q - 1], ports[q]
            local e = parE[b]
            if P.eInter[e] then
                rawPushLocal(raw, P, P.pCx[b], P.pCy[b], P.pLid[b])
            else
                if P.pKey[a] ~= P.pKey[b] then return nil, "nav pack inconsistent (intra edge across clusters)" end
                local _, _, par = fineSearch(P, P.pCx[a], P.pCy[a], { P.pLid[a] }, { 0 }, { 0 }, false, P.pLid[b], nil, 0, wm)
                if par[P.pLid[b]] == nil then return nil, "nav pack inconsistent (intra edge has no path)" end
                local seg = chainBack(par, P.pLid[b])
                for t = 2, #seg do rawPushLocal(raw, P, P.pCx[a], P.pCy[a], seg[t]) end
                job.stats.clusters = job.stats.clusters + 1
            end
            if raw.m - sinceProgress >= cfg.progressCells then
                sinceProgress = raw.m
                progress(job, P, raw, wm)
            end
        end
        local id = P.pLid[ports[#ports]]
        while id do
            rawPushLocal(raw, P, g.cx, g.cy, id)
            id = rp[id]
        end
    end
    job.cells = raw.m
    local pts, yards = smooth(P, raw, wm, job.from, job.to)
    job.yards = yards
    return pts, best
end

-------------------------------------------------------------------------------
--  FindMany
-------------------------------------------------------------------------------
local function doFindMany(job)
    local P, why = ensurePack(job.map)
    if not P then return nil, why end
    local s = snap(P, job.point)
    if not s then return nil, "point is off the walkable ground" end
    local rev = job.reverse
    local ww = job.opts.waterWalking and true or false
    local wm = ww and 1 or P.waterCost
    local targets = job.targets
    local costs, yards = {}, {}
    job.yards = yards

    -- snap targets, group by cluster
    local groups, order = {}, {}
    for k = 1, #targets do
        local t = snap(P, targets[k])
        if t then
            local gr = groups[t.key]
            if not gr then gr = { cx = t.cx, cy = t.cy, key = t.key, idx = {}, ids = {} }; groups[t.key] = gr; order[#order + 1] = gr end
            gr.idx[#gr.idx + 1] = k
            gr.ids[#gr.ids + 1] = t.id
        end
    end

    -- start cluster -> its portals
    local sPorts = P.cports[s.key]
    local cd, cy = {}, {}
    if sPorts then
        local want, cnt = {}, 0
        for _, p in ipairs(sPorts) do want[P.pLid[p]] = true; cnt = cnt + 1 end
        local fd, fy = fineSearch(P, s.cx, s.cy, { s.id }, { 0 }, { 0 }, rev, nil, want, cnt, wm)
        local seeds, sc, sy = {}, {}, {}
        for _, p in ipairs(sPorts) do
            local lid = P.pLid[p]
            if fd[lid] then seeds[#seeds + 1] = p; sc[#seeds] = fd[lid]; sy[#seeds] = fy[lid] end
        end
        -- portal graph until every portal of every target cluster is settled
        local wantP, wc = {}, 0
        for _, gr in ipairs(order) do
            local list = P.cports[gr.key]
            if list then for _, p in ipairs(list) do if not wantP[p] then wantP[p] = true; wc = wc + 1 end end end
        end
        if #seeds > 0 and wc > 0 then
            cd, cy = coarseSearch(P, seeds, sc, sy, rev, ww, nil, nil, nil, nil, wantP, wc)
        end
    end

    -- each target cluster: from its portals (and the point itself when it is there)
    for _, gr in ipairs(order) do
        local ids, cst, yds = {}, {}, {}
        if gr.key == s.key then ids[1] = s.id; cst[1] = 0; yds[1] = 0 end
        local list = P.cports[gr.key]
        if list then
            for _, p in ipairs(list) do
                if cd[p] then ids[#ids + 1] = P.pLid[p]; cst[#ids] = cd[p]; yds[#ids] = cy[p] end
            end
        end
        if #ids > 0 then
            local want, cnt = {}, 0
            for _, id in ipairs(gr.ids) do if not want[id] then want[id] = true; cnt = cnt + 1 end end
            local dist, yd = fineSearch(P, gr.cx, gr.cy, ids, cst, yds, rev, nil, want, cnt, wm)
            for q = 1, #gr.idx do
                local k, id = gr.idx[q], gr.ids[q]
                if dist[id] then costs[k] = dist[id]; yards[k] = yd[id] end
            end
        end
    end
    return costs, nil
end

-------------------------------------------------------------------------------
--  Job queue
-------------------------------------------------------------------------------
local queue = {}
local driver
local serial = 0

local function wake()
    if driver then driver:Show(); return end
    if type(CreateFrame) == "function" then
        local ok, f = pcall(CreateFrame, "Frame")
        if ok and f then
            driver = f
            f:SetScript("OnUpdate", function() E.Step() end)
            f:Show()
        end
    end
end

local function newJob(kind, map, callback, opts)
    serial = serial + 1
    local job = { id = serial, kind = kind, map = map, callback = callback, opts = type(opts) == "table" and opts or {},
                  status = "queued", frames = 0, ms = 0, maxSliceMs = 0 }
    job.onProgress = type(job.opts.onProgress) == "function" and job.opts.onProgress or nil
    return job
end

local function enqueue(job)
    queue[#queue + 1] = job
    wake()
    return job
end

local function removeJob(job)
    for i = 1, #queue do
        if queue[i] == job then table.remove(queue, i); return end
    end
end

local function runJob(job)
    if job.kind == "find" then
        job._a, job._b = doFind(job)
    else
        job._a, job._b = doFindMany(job)
    end
end

local function finish(job, a, b)
    removeJob(job)
    job.co = nil
    job.status = a and "done" or "failed"
    if not a then job.reason = b end
    if type(job.callback) == "function" then
        local ok, err = pcall(job.callback, a, b, job)
        if not ok then job.callbackError = tostring(err) end
    end
end

-- Runs queued searches for at most the slice budget. -> true while work remains.
function E.Step(budgetMs)
    sliceBudget = budgetMs or budget()
    sliceStart = now()
    while queue[1] do
        local job = queue[1]
        if not job.co then job.co = coroutine.create(runJob); job.status = "running" end
        counter = 0
        local t0 = now()
        local ok, err = coroutine.resume(job.co, job)
        local spent = now() - t0
        job.frames = job.frames + 1
        job.ms = job.ms + spent
        if spent > job.maxSliceMs then job.maxSliceMs = spent end
        if not job.cancelled then
            if job._progress then
                local pts = job._progress
                job._progress = nil
                local okP, errP = pcall(job.onProgress, pts, job)
                if not okP then job.callbackError = tostring(errP) end
            end
        end
        if not job.cancelled then
            if not ok then
                finish(job, nil, "error: " .. tostring(err))
            elseif coroutine.status(job.co) == "dead" then
                local a, b = job._a, job._b
                job._a, job._b = nil, nil
                if a then finish(job, a, b) else finish(job, nil, b or "no path") end
            else
                break                          -- yielded: slice spent (or progress handed out)
            end
        end
        if now() - sliceStart >= sliceBudget then break end
    end
    if driver and not queue[1] then driver:Hide() end
    return queue[1] ~= nil
end

function E.Find(map, from, to, callback, opts)
    local job = newJob("find", map, callback, opts)
    job.from = type(from) == "table" and { x = from.x, y = from.y, z = from.z } or nil
    job.to = type(to) == "table" and { x = to.x, y = to.y, z = to.z } or nil
    return enqueue(job)
end

function E.FindMany(map, point, targets, callback, opts, reverse)
    local job = newJob("many", map, callback, opts)
    job.point = type(point) == "table" and { x = point.x, y = point.y, z = point.z } or nil
    local list = {}
    if type(targets) == "table" then
        for i = 1, #targets do
            local t = targets[i]
            list[i] = type(t) == "table" and { x = t.x, y = t.y, z = t.z } or false
        end
    end
    job.targets = list
    job.reverse = reverse and true or false
    return enqueue(job)
end

function E.Cancel(job)
    if type(job) ~= "table" or job.status == "done" or job.status == "failed" or job.cancelled then return false end
    job.cancelled = true
    job.status = "cancelled"
    job.co = nil
    job._progress = nil
    removeJob(job)
    return true
end

-------------------------------------------------------------------------------
--  Cache control, diagnostics
-------------------------------------------------------------------------------
function E.ClearCache(map)
    for m, P in pairs(packs) do
        if map == nil or m == map then
            for k in pairs(P.live) do dropEntry(P, k) end
            P.none = {}
        end
    end
end

-- drops least-recently-used regions until at most `keep` stay (rest-time trimming)
function E.Trim(keep)
    keep = keep or 0
    while cacheCount > keep and evictOne() do end
end

function E.Configure(t)
    if type(t) ~= "table" then return end
    for k, v in pairs(t) do cfg[k] = v end
    local cap = cfg.maxCachedRegions
    if cap < 1 then cap = 1 end
    E.Trim(cap)
end

function E.Stats()
    local np = 0
    for _ in pairs(packs) do np = np + 1 end
    return {
        cachedRegions = cacheCount, maxCachedRegions = cfg.maxCachedRegions, peakCachedRegions = stats.peak,
        decodes = stats.decodes, evictions = stats.evictions, hits = stats.hits, misses = stats.misses,
        packs = np, packBuilds = stats.packBuilds, queued = #queue,
    }
end

-- forget every decoded pack, cached region, queued search and load attempt (tests, /reload-free resets)
function E.Reset()
    for i = #queue, 1, -1 do E.Cancel(queue[i]) end
    E.ClearCache()
    packs = {}
    loadTried = {}
    cacheCount = 0
    for k in pairs(stats) do stats[k] = 0 end
end
