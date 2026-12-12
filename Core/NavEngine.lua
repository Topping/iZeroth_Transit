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
--      schema = 2, build = "1.60.1.x", map = mapId,   -- any other schema is not registered
--      encoding = "b64zlib",     -- "b64zlib" | "b64deflate" | "raw" (raw = binary strings, tools/tests only)
--      clusterSize = 533.33333,  -- yards per cluster side
--      cellSize = 4.0,           -- requested fine cell size; default N = round(clusterSize / cellSize)
--                                -- cells per cluster side, effective cell = clusterSize / N
--      originX = -17066.66656,   -- optional: world x of cluster (0,0)'s low corner (default -32 * 533.33333)
--      originY = -17066.66656,   -- optional: likewise for y
--      waterCost = 1,            -- optional: swim penalty factor (default 1), see STEP COST
--      climbCost = 1,            -- optional: extra cost per yard climbed (default 1)
--      coarse = { portals = "<enc>", edges = "<enc>" },
--      regions = { ["cx:cy"] = "<enc>", ... },   -- missing key: cluster has no walkable cell
--      -- all optional:
--      clusterN = { ["cx:cy"] = N, ... },   -- per-cluster N where it differs from the default N
--                                           -- (packers SHOULD emit it; the engine self-heals on decode)
--      maxStepDown = 6,          -- yards; a link step with dz < -maxStepDown is a one-way drop
--      roadDiscount = 0.90,      -- per-yard multiplier on outdoor dry F_ROAD cells (opts.preferRoads)
--      refMountSpeed = 2.0,      -- mount speed the coarse v2 costMounted column was computed with
--      offmesh = { link, ... },  -- off-mesh links (elevators, drops), see OFF-MESH LINKS
--    }
--
--  Coordinates are UnitPosition's frame. World (x, y) -> cluster
--    cx = floor((x - originX) / clusterSize), cy likewise,
--  and inside cluster (cx, cy), whose own grid is N x N (N from its region header):
--    cell = clusterSize / N, i = floor((x - originX - cx * clusterSize) / cell), j likewise.
--  Clusters with equal N share one global grid gi = cx * N + i (cell centre
--  x = originX + (gi + 0.5) * cell).
--
--  All integers are little-endian. "q" = quarter yards (value * 4, rounded).
--  Byte offsets below are 0-based.
--
--  FINE REGION  regions["cx:cy"] (decoded):
--    0  u8   version = 1
--    1  u16  N (cells per side of THIS cluster; packs may vary it per cluster)
--    3  u8   max layers in any column (informational, <= 15)
--    4  u24  S = span count
--    7  u8   reserved (0)
--    8  column table, N*N entries of 4 bytes, index (j * N + i):
--         u24 first span index (0-based), u8 layer count (0 = blocked column)
--    8 + 4*N*N  span table, S records of 8 bytes:
--         +0 i16 z (q)            floor height of this walkable layer
--         +2 u8  surface          0 = blocked, 1 = ground, 2 = water, 3 = reserved (treated as ground)
--         +3 u8  flags            bit set below (0 = plain outdoor ground)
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
--  SPAN FLAGS (span +3):
--    bit 0 (1)  F_ROAD       paved / dirt road: outdoor dry step cost * roadDiscount (opts.preferRoads)
--    bit 1 (2)  F_INDOORS    WMO indoor surface: moves at opts.footSpeed (mounts dismount)
--    bit 2 (4)  F_HOSTILE_A  hostile to Alliance: cost * opts.hostilePenalty for profile "Alliance"
--    bit 3 (8)  F_HOSTILE_H  hostile to Horde:    cost * opts.hostilePenalty for profile "Horde"
--    bit 4 (16) F_OFFMESH    span is an endpoint of an off-mesh link (hint; the engine indexes links itself)
--    bit 5 (32) F_DROP_LAND  landing cell of a one-way safe drop: a step into it with dz < -1.1
--                            is a drop (blocked by opts.allowDrops = false)
--    bits 6-7   reserved (0)
--
--  MIXED N ACROSS A BORDER: a border link in direction d from cell
--  (i, j) of cluster A (N_a) into neighbour cluster B (N_b) lands, per axis, on
--    the far edge (0 or N_b - 1) for the axis that leaves A, and on
--    clamp(floor((c + 0.5) * N_b / N_a), 0, N_b - 1) for an axis that stays inside
--  (c = i or j + that axis' step). With N_a == N_b this is the ordinary neighbour.
--  E.CrossCell(N_a, N_b, i + DX[d], j + DY[d]) returns that (i', j').
--  Horizontal step length h: cell or cell * sqrt(2) inside one grid, else the
--  distance between the two cell centres.
--
--  STEP COST from span a to span b (dz = zb - za, len = sqrt(h^2 + dz^2)):
--    cost = len * mul(b) + max(dz, 0) * climbCost * groundMul(b) [+ dismountPenalty]
--    mul(b):  water   -> waterWalking and 1 / mountSpeed or swimMul
--             indoors -> 1 / footSpeed;  else 1 / mountSpeed (* roadDiscount on F_ROAD when preferRoads)
--             then * hostilePenalty when b carries the profile's F_HOSTILE_* bit and not ghost
--    swimMul: waterCost / (opts.swimSpeed or 0.67)
--    groundMul(b) = 1 / footSpeed indoors, else 1 / mountSpeed
--    dismountPenalty is added on an outdoor -> indoor step when mountSpeed > footSpeed.
--    With opts.allowDrops == false a step with dz < -maxStepDown (or into F_DROP_LAND with
--    dz < -1.1) is blocked, and so are kind-2 off-mesh links.
--    yards += len (physical yards, never speed scaled). Costs are travel-time equivalents in
--    "yards at base run speed"; heuristics use the cheapest per-yard multiplier so A* stays optimal.
--
--  COARSE PORTALS  coarse.portals (decoded):
--    0  u8 version = 1,  1  u24 P = portal count
--    4  P records of 9 bytes: i16 cx, i16 cy, u16 i, u16 j, u8 layer
--    i, j are in the portal's own cluster grid (its own N).
--    A portal is a border span that is the source or target of a link into
--    another cluster, or an off-mesh link endpoint. Portal ids are 0-based record indices.
--
--  COARSE EDGES  coarse.edges (decoded), version 2 (any other version is refused).
--    Intra edges: cheapest path between two portals of one cluster that stays
--    inside it (cost model above). Inter edges: one link across a border.
--
--    0  u8 version = 2,  1  u24 E = edge count
--    4  E records of 28 bytes:
--         +0  u24 from portal       +3  u24 to portal
--         +6  u24 costFoot (q)      reference FOOT profile: mountSpeed = footSpeed = 1, swimSpeed 0.67,
--                                   preferRoads, no faction, drops allowed
--         +9  u24 costMounted (q)   reference MOUNTED profile: FOOT with mountSpeed = refMountSpeed
--                                   (default dismountPenalty 10.5 included)
--         +12 u24 costWaterWalk (q) reference FOOT profile with waterWalking
--         +15 u24 yardsFoot (q)     walked yards of each of those three cheapest paths
--         +18 u24 yardsMounted (q)
--         +21 u24 yardsWaterWalk (q)
--         +24 u24 hostileFoot (q)   part of costFoot spent stepping onto F_HOSTILE_A / F_HOSTILE_H spans
--         +27 u8  flags  bit 0 inter-cluster (one link step)   bit 1 path touches F_HOSTILE_A
--                        bit 2 touches F_HOSTILE_H             bit 3 touches F_INDOORS
--                        bit 4 road-heavy (>= half its yards on F_ROAD)
--                        bit 5 uses an off-mesh elevator       bit 6 uses a one-way drop
--    Runtime edge cost: waterWalking -> costWaterWalk / mountSpeed; mountSpeed >= refMountSpeed (and
--    > footSpeed) -> costMounted * refMountSpeed / mountSpeed; 1 < mountSpeed < refMountSpeed ->
--    costFoot + (costMounted - costFoot) * t, t = (1 - 1 / mountSpeed) / (1 - 1 / refMountSpeed)
--    (linear in pace); else costFoot / mountSpeed; / roadDiscount for bit 4 without preferRoads;
--    + hostileFoot * (hostilePenalty - 1) / mountSpeed when the profile's hostile bit (1 Alliance /
--    2 Horde) is set and not ghost; the edge is skipped for bit 6 without allowDrops.
--    VARIANT EDGES: when the cheapest path of a portal pair touches F_HOSTILE_A, F_HOSTILE_H or a
--    drop and another path avoiding it exists, packers SHOULD also emit that avoiding path as an
--    extra edge (same from / to, own costs and flags); the coarse search keeps the cheapest.
--    Off-mesh links need NOT appear in coarse.edges (the engine adds them as edges itself), but
--    both endpoints MUST be listed in coarse.portals with intra edges to their cluster's portals.
--    Find refines the chosen portal chain with exact fine searches and reports the exact cost
--    of the returned path.
--
--  OFF-MESH LINKS  TransitNavPacks[map].offmesh = array of links, each a flat array
--    { cx1, cy1, i1, j1, l1, x1, y1, z1,  cx2, cy2, i2, j2, l2, x2, y2, z2,  cost, yards, bidir, kind, label }
--      endpoint 1 -> endpoint 2: cluster, cell (own grid), layer and exact world x, y, z
--      cost  = travel-time-equivalent cost (wait + ride, or fall), NOT speed scaled (default yards)
--      yards = physical yards reported for the hop (default: 3D distance of the endpoints)
--      bidir = true: usable both ways (elevators); false: 1 -> 2 only (drops)
--      kind  = 1 elevator / lift, 2 one-way drop (blocked by allowDrops = false)
--      label = optional string ("Thunder Bluff Lift")
--    The named form { from = { cx, cy, i, j, l, x, y, z }, to = { ... }, cost = n (or costSec),
--    yards = n, bidir = b, kind = k, label = s } is accepted too. Paths are never string-pulled
--    across a link: both endpoints stay waypoints, tagged { kind = "elevator" | "drop", label = s }
--    (the arrival point also carries arrive = true).
--
--  OPTS (Find / FindMany, all optional):
--    profile = "Alliance" | "Horde", ghost (ignore F_HOSTILE_*), mountSpeed (1), footSpeed (1),
--    swimSpeed (0.67), waterWalking, preferRoads (true), allowDrops (true), dismountPenalty (10.5 yards),
--    hostilePenalty (6), lane = "background" | priority = "low" (see SCHEDULING).
--
--  ENCODING: "b64zlib" -> C_EncodingUtil.DecodeBase64 then
--  C_EncodingUtil.DecompressString(raw, Enum.CompressionMethod.Zlib) (Deflate tried
--  on failure; "b64deflate" is the reverse order).
--
--  MEMORY: decoded fine regions stay flat strings read with string.byte (no
--  per-cell tables), in an LRU cache of at most config.maxCachedRegions (24).
--  Cost profiles are 4 small lookup tables per distinct opts set, cached per pack.
--  Fine searches reuse generation-stamped scratch tables (one bundle of 3 per lane,
--  see SCRATCH) instead of allocating dist / yards / parent / via / closed per search.
--
--  SCHEDULING: searches run in this file's own time-sliced coroutine queue,
--  stepped once a frame (an OnUpdate driver in game, NavEngine.Step() in
--  tests) for at most sliceMs (Jobs.sliceMs, capped at 2 ms), timed with
--  debugprofilestop. Core/Jobs.lua runs one coroutine per frame and its plan
--  job waits (yields) on Terrain.Costs, so the searches cannot be Jobs jobs
--  themselves without stalling that wait. Callbacks run outside the coroutine.
--  Two lanes (opts.lane = "background" / opts.priority = "low"): background
--  searches (polylines) only run while no foreground search (plan, lead) waits.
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
    leadSliceMs = 4,         -- per-frame budget while an active lead path waits (when sliceMs is nil)
    planSliceMs = 5,         -- per-frame budget while a foreground plan job waits on Terrain.Costs (when sliceMs is nil)
    checkEvery = 16,         -- inner-loop iterations between clock reads
    snapCells = 6,           -- search radius (cells) for the nearest walkable cell
    maxLook = 64,            -- string-pull lookahead (raw cells)
}
local cfg = E.config

E.packAddOns = { [0] = "iZeroth_Transit_Nav_EK", [1] = "iZeroth_Transit_Nav_Kalimdor", [2991] = "iZeroth_Transit_Nav_Zephras" }

local F_ROAD, F_INDOORS, F_HOSTILE_A, F_HOSTILE_H, F_OFFMESH, F_DROP_LAND = 1, 2, 4, 8, 16, 32
E.FLAGS = { ROAD = F_ROAD, INDOORS = F_INDOORS, HOSTILE_A = F_HOSTILE_A, HOSTILE_H = F_HOSTILE_H,
            OFFMESH = F_OFFMESH, DROP_LAND = F_DROP_LAND }
local EF_INTER, EF_HOSTILE_A, EF_HOSTILE_H, EF_INDOORS, EF_ROAD, EF_ELEVATOR, EF_DROP = 1, 2, 4, 8, 16, 32, 64
E.EDGE_FLAGS = { INTER = EF_INTER, HOSTILE_A = EF_HOSTILE_A, HOSTILE_H = EF_HOSTILE_H, INDOORS = EF_INDOORS,
                 ROAD = EF_ROAD, ELEVATOR = EF_ELEVATOR, DROP = EF_DROP }
local DROP_MIN = 1.1
local OMKIND = { [1] = "elevator", [2] = "drop" }

local DBYTE = { [0] = 4, 4, 5, 5, 6, 6, 7, 7 }
local DODD = { [0] = false, true, false, true, false, true, false, true }
local DX1 = { 1, 1, 0, -1, -1, -1, 0, 1 }
local DY1 = { 0, 1, 1, 1, 0, -1, -1, -1 }
local DBYTE1 = { 4, 4, 5, 5, 6, 6, 7, 7 }
local DODD1 = { false, true, false, true, false, true, false, true }
local DIR = { [0] = 5, 4, 3, 6, nil, 2, 7, 0, 1 }     -- (mx + 1) * 3 + (my + 1) -> d

local function hasBit(v, b) return floor(v / b) % 2 == 1 end

-- one axis of a border crossing from a grid of n cells into one of nb cells
local function crossAxis(c, n, nb)
    if c < 0 then return nb - 1 end
    if c >= n then return 0 end
    if n == nb then return c end
    local v = floor((c + 0.5) * nb / n)
    if v < 0 then v = 0 elseif v > nb - 1 then v = nb - 1 end
    return v
end
-- (ui, uj) = cell + direction step in the source grid (may leave [0, n)) -> cell in the neighbour grid
function E.CrossCell(n, nb, ui, uj) return crossAxis(ui, n, nb), crossAxis(uj, n, nb) end

-------------------------------------------------------------------------------
--  Clock, heap
-------------------------------------------------------------------------------
local function now()
    local f = debugprofilestop
    if f then return f() end
    return 0
end

-- Core/Heap.lua loads first (TOC order; every test harness loads it before this file)
local HP = WS.Heap
local heapNew, heapPush, heapPop = HP.New, HP.Push, HP.Pop

-------------------------------------------------------------------------------
--  Time slicing
-------------------------------------------------------------------------------
local sliceStart, sliceBudget, counter = 0, 1.5, 0

local function budget(hasLead, hasFg)
    if not cfg.sliceMs then
        if hasLead then
            local lb = tonumber(cfg.leadSliceMs) or 4
            if lb > 5 then lb = 5 end
            if lb <= 0 then lb = 0.5 end
            return lb
        end
        if hasFg then
            local J = WS.Jobs
            if J and type(J.ForegroundBusy) == "function" and J.ForegroundBusy() then
                local pb = tonumber(cfg.planSliceMs) or 5
                if pb > 6 then pb = 6 end
                if pb <= 0 then pb = 0.5 end
                return pb
            end
        end
    end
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

-- immediate budget check after expensive native calls (LoadAddOn, zlib inflate)
local function checkNow()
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
local loadTried = {}      -- map -> true once LoadAddOn permanently failed or registered nothing
WS._navRetained = WS._navRetained or setmetatable({}, { __mode = "k" })
local retained = WS._navRetained   -- raw pack -> decoded P across E.Reset() / reload after p.coarse = true
local PERMANENT_LOAD_FAIL = {
    MISSING = true, DISABLED = true, INCOMPATIBLE = true, CORRUPT = true,
    BANNED = true, DEP_MISSING = true, DEP_DISABLED = true, DEP_INCOMPATIBLE = true,
}

local function registered(map)
    local t = TransitNavPacks
    local p = type(t) == "table" and t[map] or nil
    if type(p) == "table" and p.schema == 2 and (p.coarse == true or type(p.coarse) == "table") and type(p.regions) == "table" then return p end
    return nil
end

local function addonLoadable(name)
    local CA = C_AddOns
    local isLoaded = (CA and CA.IsAddOnLoaded) or IsAddOnLoaded
    if isLoaded then
        local ok, r = pcall(isLoaded, name)
        if ok and r then return false end          -- loaded, yet no pack registered
    end
    if CA and type(CA.IsAddOnLoadable) == "function" then
        local okL, can = pcall(CA.IsAddOnLoadable, name)
        if okL and can then return true end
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
    if type(InCombatLockdown) == "function" and InCombatLockdown() then return false end
    if not decoderReady("b64zlib") then return false end
    local name = E.packAddOns[map]
    if not name or loadTried[map] then return false end
    return addonLoadable(name) and true or false
end

local CONT_NAMES = { [0] = "EK", [1] = "Kalimdor", [2991] = "Zephras" }
-- one-line pack / decoder status for a map (diagnostics)
function E.Status(map)
    local label = CONT_NAMES[map] or tostring(map)
    local p = registered(map)
    if p then
        if not decoderReady(p.encoding) then return label .. " pack present, C_EncodingUtil unavailable" end
        return label .. " v" .. tostring(p.schema) .. " loaded"
    end
    local name = E.packAddOns[map]
    if not name then return "no pack" end
    if not decoderReady("b64zlib") then return "C_EncodingUtil unavailable" end
    if loadTried[map] then return label .. " pack load attempted, not registered" end
    if addonLoadable(name) then return label .. " ready (LoadOnDemand)" end
    return "no pack"
end

local function clusterKey(cx, cy) return (cx + 32768) * 65536 + (cy + 32768) end

-- best known N of cluster (cx, cy) before its region is decoded
local function nGuess(P, cx, cy, key)
    local n = P.cN[key or clusterKey(cx, cy)]
    if n then return n end
    local hint = P.raw.clusterN
    n = type(hint) == "table" and tonumber(hint[cx .. ":" .. cy]) or nil
    if n and n >= 1 then return floor(n) end
    return P.n
end

local function addPortal(P, cx, cy, i, j, l)
    local k = #P.pCx + 1
    local key = clusterKey(cx, cy)
    P.pCx[k], P.pCy[k], P.pI[k], P.pJ[k], P.pL[k], P.pKey[k] = cx, cy, i, j, l, key
    local list = P.cports[key]
    if not list then list = {}; P.cports[key] = list; P.cpos[key] = {} end
    list[#list + 1] = k
    P.cpos[key][(j * 65536 + i) * 16 + l] = k
    return k
end

-- (re)computes local ids, positions and the off-mesh index of one cluster for grid size n
local function indexCluster(P, key, n)
    P.cN[key] = n
    local list = P.cports[key]
    if not list then return end
    local cs, ox, oy = P.size / n, P.ox, P.oy
    for q = 1, #list do
        local k = list[q]
        local i, j = P.pI[k], P.pJ[k]
        P.pLid[k] = (j * n + i) * 16 + P.pL[k]
        P.pX[k] = ox + (P.pCx[k] * n + i + 0.5) * cs
        P.pY[k] = oy + (P.pCy[k] * n + j + 0.5) * cs
    end
    local arcs = P.carcs[key]
    if not arcs then return end
    local out, inn = {}, {}
    for q = 1, #arcs do
        local a = arcs[q]
        local f, t = P.aFrom[a], P.aTo[a]
        if P.pKey[f] == key then
            local lid = P.pLid[f]
            local l = out[lid]
            if not l then l = {}; out[lid] = l end
            l[#l + 1] = a
        end
        if P.pKey[t] == key then
            local lid = P.pLid[t]
            local l = inn[lid]
            if not l then l = {}; inn[lid] = l end
            l[#l + 1] = a
            if P.pKey[f] == key then
                local di, dj = abs(P.pI[t] - P.pI[f]), abs(P.pJ[t] - P.pJ[f])
                if di < dj then di, dj = dj, di end
                local od = (di + DIAG * dj) * cs
                if od > 0.5 and P.aCost[a] / od < P.omRatio then
                    P.omRatio = P.aCost[a] / od
                    P.prof, P.nprof = {}, 0
                end
            end
        end
    end
    P.omOut[key], P.omIn[key] = out, inn
end

local function num(v) return type(v) == "number" and v or tonumber(v) end

-- off-mesh link record -> endpoint fields, or nil when malformed
local function parseLink(L)
    if type(L) ~= "table" then return nil end
    local A, B, ai, bi, cost, yards, bidir, kind, label
    if type(L.from) == "table" and type(L.to) == "table" then
        A, B, ai, bi = L.from, L.to, 0, 0
        cost, yards, bidir, kind, label = num(L.cost or L.costSec), num(L.yards), L.bidir, num(L.kind), L.label
    else
        A, B, ai, bi = L, L, 0, 8
        cost, yards, bidir, kind, label = num(L[17]), num(L[18]), L[19], num(L[20]), L[21]
    end
    local e = {}
    for q = 1, 8 do
        e[q] = num(A[ai + q]); e[q + 8] = num(B[bi + q])
        if not e[q] or not e[q + 8] then return nil end
    end
    for _, q in ipairs({ 1, 2, 3, 4, 5, 9, 10, 11, 12, 13 }) do
        if e[q] % 1 ~= 0 or (q % 8 >= 3 and q % 8 <= 5 and e[q] < 0) then return nil end
    end
    if e[5] > 15 or e[13] > 15 then return nil end
    local dx, dy, dz = e[14] - e[6], e[15] - e[7], e[16] - e[8]
    yards = yards or sqrt(dx * dx + dy * dy + dz * dz)
    cost = cost or yards
    if cost < 0 or yards < 0 then return nil end
    return e, cost, yards, bidir and true or false, kind or 1, type(label) == "string" and label or nil
end

local function buildPack(map, raw)
    local enc = raw.encoding or "b64zlib"
    local size = tonumber(raw.clusterSize)
    local want = tonumber(raw.cellSize)
    if not size or size <= 0 or not want or want <= 0 then return nil, "bad pack header" end
    if type(raw.coarse) ~= "table" then return nil, "coarse layer did not decode" end
    local n = floor(size / want + 0.5)
    if n < 1 then n = 1 end
    local ps = decode(enc, raw.coarse.portals)
    checkNow()
    local es = decode(enc, raw.coarse.edges)
    checkNow()
    if not ps or not es then return nil, "coarse layer did not decode" end
    local ev = byte(es, 1)
    if byte(ps, 1) ~= 1 or ev ~= 2 then return nil, "coarse layer version" end
    local rec = 28
    local np, ne = u24(ps, 2), u24(es, 2)
    if #ps < 4 + np * 9 or #es < 4 + ne * rec then return nil, "coarse layer truncated" end
    local defOrigin = -32 * 533.33333
    local P = {
        map = map, raw = raw, enc = enc, n = n, size = size, cs = size / n, schema = 2,
        ox = tonumber(raw.originX) or defOrigin, oy = tonumber(raw.originY) or defOrigin,
        waterCost = tonumber(raw.waterCost) or 1, climbCost = tonumber(raw.climbCost) or 1,
        maxDown = tonumber(raw.maxStepDown) or 6, roadDiscount = tonumber(raw.roadDiscount) or 0.9,
        refMount = tonumber(raw.refMountSpeed) or 2,
        live = {}, none = {}, cN = {}, cOk = {}, prof = {}, nprof = 0,
        pCx = {}, pCy = {}, pI = {}, pJ = {}, pL = {}, pLid = {}, pKey = {}, pX = {}, pY = {},
        cports = {}, cpos = {},
        eFrom = {}, eTo = {}, eCost = {}, eCostM = {}, eCostW = {}, eYd = {}, eYdM = {}, eYdW = {},
        eFl = {}, eHost = {}, eInter = {}, eArc = {},
        aFrom = {}, aTo = {}, aCost = {}, aYd = {}, aKind = {}, aLabel = {},
        aFx = {}, aFy = {}, aFz = {}, aTx = {}, aTy = {}, aTz = {}, carcs = {}, omOut = {}, omIn = {},
        omRatio = HUGE,
        fStart = {}, fList = {}, rStart = {}, rList = {},
    }
    for k = 1, np do
        local o = 5 + (k - 1) * 9
        addPortal(P, i16(ps, o), i16(ps, o + 2), u16(ps, o + 4), u16(ps, o + 6), byte(ps, o + 8))
        check()
    end
    for e = 1, ne do
        local o = 5 + (e - 1) * rec
        local f, t = u24(es, o) + 1, u24(es, o + 3) + 1
        if f > np or t > np then return nil, "coarse edge out of range" end
        P.eFrom[e], P.eTo[e] = f, t
        P.eCost[e], P.eCostM[e], P.eCostW[e] = u24(es, o + 6) / 4, u24(es, o + 9) / 4, u24(es, o + 12) / 4
        P.eYd[e], P.eYdM[e], P.eYdW[e] = u24(es, o + 15) / 4, u24(es, o + 18) / 4, u24(es, o + 21) / 4
        P.eHost[e] = u24(es, o + 24) / 4
        P.eFl[e] = byte(es, o + 27)
        P.eInter[e] = (P.eFl[e] % 2) == 1
        check()
    end
    -- off-mesh links: endpoints become portals, each direction an arc + a coarse edge
    if type(raw.offmesh) == "table" then
        for q = 1, #raw.offmesh do
            local ep, cost, yards, bidir, kind, label = parseLink(raw.offmesh[q])
            if ep then
                local ends = {}
                for side = 0, 1 do
                    local b = side * 8
                    local cx, cy, i, j, l = ep[b + 1], ep[b + 2], ep[b + 3], ep[b + 4], ep[b + 5]
                    local key = clusterKey(cx, cy)
                    local k = P.cpos[key] and P.cpos[key][(j * 65536 + i) * 16 + l]
                    ends[side + 1] = k or addPortal(P, cx, cy, i, j, l)
                end
                for dir = 1, bidir and 2 or 1 do
                    local fk, tk, fb, tb = ends[1], ends[2], 0, 8
                    if dir == 2 then fk, tk, fb, tb = ends[2], ends[1], 8, 0 end
                    local a = #P.aFrom + 1
                    P.aFrom[a], P.aTo[a], P.aCost[a], P.aYd[a], P.aKind[a], P.aLabel[a] = fk, tk, cost, yards, kind, label
                    P.aFx[a], P.aFy[a], P.aFz[a] = ep[fb + 6], ep[fb + 7], ep[fb + 8]
                    P.aTx[a], P.aTy[a], P.aTz[a] = ep[tb + 6], ep[tb + 7], ep[tb + 8]
                    for _, key in ipairs({ P.pKey[fk], P.pKey[tk] }) do
                        local l = P.carcs[key]
                        if not l then l = {}; P.carcs[key] = l end
                        if l[#l] ~= a then l[#l + 1] = a end
                    end
                    local hd = sqrt((P.aTx[a] - P.aFx[a]) ^ 2 + (P.aTy[a] - P.aFy[a]) ^ 2)
                    if hd > 0.5 and cost / hd < P.omRatio then P.omRatio = cost / hd end
                    ne = ne + 1
                    P.eFrom[ne], P.eTo[ne], P.eArc[ne] = fk, tk, a
                    P.eCost[ne], P.eCostM[ne], P.eCostW[ne] = cost, cost, cost
                    P.eYd[ne], P.eYdM[ne], P.eYdW[ne] = yards, yards, yards
                    P.eHost[ne] = 0
                    local inter = P.pKey[fk] ~= P.pKey[tk]
                    P.eFl[ne] = (kind == 2 and EF_DROP or EF_ELEVATOR) + (inter and EF_INTER or 0)
                    P.eInter[ne] = inter
                end
            end
            check()
        end
    end
    np = #P.pCx
    local hint = type(raw.clusterN) == "table" and raw.clusterN or nil
    for key, list in pairs(P.cports) do
        local cx, cy = P.pCx[list[1]], P.pCy[list[1]]
        local cn = hint and tonumber(hint[cx .. ":" .. cy]) or nil
        if cn and cn >= 1 then
            cn = floor(cn)
            P.cOk[key] = true
        else
            cn = P.n
            if hint then P.cOk[key] = true end
        end
        indexCluster(P, key, cn)
        check()
    end
    local outDeg, inDeg = {}, {}
    for k = 1, np + 1 do outDeg[k] = 0; inDeg[k] = 0 end
    for e = 1, ne do
        outDeg[P.eFrom[e]] = outDeg[P.eFrom[e]] + 1
        inDeg[P.eTo[e]] = inDeg[P.eTo[e]] + 1
        check()
    end
    -- compressed sparse rows, forward (by from) and reverse (by to)
    local fs, rs = P.fStart, P.rStart
    fs[1], rs[1] = 1, 1
    for k = 1, np do
        fs[k + 1] = fs[k] + outDeg[k]
        rs[k + 1] = rs[k] + inDeg[k]
        check()
    end
    local fFill, rFill = {}, {}
    for k = 1, np do fFill[k] = fs[k]; rFill[k] = rs[k] end
    for e = 1, ne do
        local f, t = P.eFrom[e], P.eTo[e]
        P.fList[fFill[f]] = e; fFill[f] = fFill[f] + 1
        P.rList[rFill[t]] = e; rFill[t] = rFill[t] + 1
        check()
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
            if type(InCombatLockdown) == "function" and InCombatLockdown() then
                return nil, "deferred during combat"
            end
            local load = (C_AddOns and C_AddOns.LoadAddOn) or LoadAddOn
            if not load then
                loadTried[map] = true
            else
                local ok, loaded, reason = pcall(load, name)
                checkNow()
                p = registered(map)
                if not p and ((ok and loaded) or (type(reason) == "string" and PERMANENT_LOAD_FAIL[reason])) then
                    loadTried[map] = true
                end
            end
        end
        if not p then return nil, "no nav pack for map " .. tostring(map) end
    end
    local P = packs[map]
    if P and P.raw == p then return P end
    if not decoderReady(p.encoding or "b64zlib") then return nil, "C_EncodingUtil unavailable" end
    if p.coarse == true and retained[p] then
        P = retained[p]
        P.map = map
        P.live, P.none, P.prof, P.nprof, P.lastKey, P.lastR = {}, {}, {}, 0, nil, nil
    else
        local err
        P, err = buildPack(map, p)
        if not P then return nil, err end
    end
    if packs[map] then E.ClearCache(map) end
    packs[map] = P
    retained[p] = P
    p.coarse = true
    stats.packBuilds = stats.packBuilds + 1
    return P
end

-------------------------------------------------------------------------------
--  ProfileKey(opts) -> string: the one cache key for every option that changes a
--  path or its cost (callers such as Core/Terrain.lua key their caches on it).
--  Defaults are filled in the way profileOf reads them, so {} and the explicit
--  defaults share a key. Speeds are bucketed to 0.05 (pace jitter from
--  GetUnitSpeed does not split caches); swimSpeed keeps 0.01 so the default
--  0.67 swim stays distinct from 0.65 / 0.70, and an unset swimSpeed stays its
--  own token (it resolves to the 0.67 default, but callers that never set it keep their key).
-------------------------------------------------------------------------------
local function bucket(v, def, step)
    v = num(v)
    if not v or v <= 0 then v = def end
    return string.format("%.2f", floor(v / step + 0.5) * step)
end

function E.ProfileKey(opts)
    if type(opts) ~= "table" then opts = {} end
    local prof = opts.profile
    if prof ~= "Alliance" and prof ~= "Horde" then prof = "-" end
    local swim = num(opts.swimSpeed)
    local hp = num(opts.hostilePenalty); if not hp or hp <= 0 then hp = 6 end
    local dp = num(opts.dismountPenalty) or 10.5; if dp < 0 then dp = 0 end
    return table.concat({
        prof,
        opts.ghost and "g" or "l",
        bucket(opts.mountSpeed, 1, 0.05),
        bucket(opts.footSpeed, 1, 0.05),
        (swim and swim > 0) and bucket(swim, 0, 0.01) or "s-",
        opts.waterWalking and "w" or "nw",
        opts.preferRoads ~= false and "r" or "nr",
        opts.allowDrops ~= false and "d" or "nd",
        string.format("%.2f", hp),
        string.format("%.2f", dp),
    }, ",")
end

-------------------------------------------------------------------------------
--  Cost profiles (one per distinct opts set, cached per pack)
--  mul / cmul / ind / dl are indexed by class = surface * 256 + flags
-------------------------------------------------------------------------------
local function profileOf(P, opts)
    local m = num(opts.mountSpeed); if not m or m <= 0 then m = 1 end
    local f = num(opts.footSpeed); if not f or f <= 0 then f = 1 end
    local ww = opts.waterWalking and true or false
    local roads = opts.preferRoads ~= false
    local drops = opts.allowDrops ~= false
    local hostBit = 0
    if not opts.ghost then
        if opts.profile == "Alliance" then hostBit = F_HOSTILE_A elseif opts.profile == "Horde" then hostBit = F_HOSTILE_H end
    end
    local hp = num(opts.hostilePenalty); if not hp or hp <= 0 then hp = 6 end
    local dp = 0
    if m > f then dp = num(opts.dismountPenalty) or 10.5; if dp < 0 then dp = 0 end end
    local swim = num(opts.swimSpeed)
    if not swim or swim <= 0 then swim = 0.67 end
    local swimMul = P.waterCost / swim
    local sig = table.concat({ m, f, tostring(ww), swimMul, tostring(roads), tostring(drops), hostBit, hp, dp }, "|")
    local pf = P.prof[sig]
    if pf then return pf end

    local outMul, inMul = 1 / m, 1 / f
    local mul, cmul, ind, dl = {}, {}, {}, {}
    local hmul = HUGE
    for surf = 1, 3 do
        for fl = 0, 255 do
            local cls = surf * 256 + fl
            local indoor = surf ~= 2 and hasBit(fl, F_INDOORS)
            local base
            if surf == 2 then
                base = ww and outMul or swimMul
            else
                base = indoor and inMul or outMul
                if roads and not indoor and hasBit(fl, F_ROAD) then base = base * P.roadDiscount end
            end
            if hostBit > 0 and hasBit(fl, hostBit) then base = base * hp end
            mul[cls] = base
            cmul[cls] = P.climbCost * (indoor and inMul or outMul)
            ind[cls] = indoor
            dl[cls] = hasBit(fl, F_DROP_LAND)
            if base < hmul then hmul = base end
        end
    end
    if P.omRatio < hmul then hmul = P.omRatio end

    -- coarse edge column, scale and per-flag multiplier (nil = edge unusable)
    -- edge cost = (cArr[e] * w1 + cArr2[e] * w2) * fmul[flags]
    local cArr, cArr2, yArr, w1, w2
    local R = P.refMount
    if ww then cArr, yArr, w1 = P.eCostW, P.eYdW, outMul
    elseif m > f and m > 1 then
        if m >= R or R <= 1 then
            cArr, yArr, w1 = P.eCostM, P.eYdM, R / m
        else
            -- between foot (pace 1) and the reference mount (pace 1 / R): interpolate in pace
            local t = (1 - 1 / m) / (1 - 1 / R)
            cArr, cArr2, w1, w2 = P.eCost, P.eCostM, 1 - t, t
            yArr = (t < 0.5) and P.eYd or P.eYdM
        end
    else cArr, yArr, w1 = P.eCost, P.eYd, outMul end
    cArr2, w2 = cArr2 or cArr, w2 or 0
    local fmul, hx = {}, {}
    for fl = 0, 255 do
        hx[fl] = (hostBit == F_HOSTILE_A and hasBit(fl, EF_HOSTILE_A)) or (hostBit == F_HOSTILE_H and hasBit(fl, EF_HOSTILE_H))
        if drops or not hasBit(fl, EF_DROP) then fmul[fl] = 1 end   -- nil = edge unusable
    end

    pf = { mul = mul, cmul = cmul, ind = ind, dl = dl, dp = dp, noDrops = not drops, hmul = hmul,
           cArr = cArr, cArr2 = cArr2, yArr = yArr, w1 = w1, w2 = w2, fmul = fmul, hx = hx, hxs = (hp - 1) / m,
           noRoadFloor = (not roads) and outMul or 0 }
    if P.nprof >= 8 then P.prof = {}; P.nprof = 0 end
    P.prof[sig] = pf
    P.nprof = P.nprof + 1
    return pf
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
    if not s or #s < 8 or byte(s, 1) ~= 1 then P.none[key] = true; return nil end
    local n = u16(s, 2)
    local base = 9 + n * n * 4
    if n < 1 or #s < base - 1 + u24(s, 5) * 8 then P.none[key] = true; return nil end
    stats.decodes = stats.decodes + 1
    if not P.cOk[key] or P.cN[key] ~= n then
        P.cOk[key] = true
        if P.cN[key] ~= n then indexCluster(P, key, n) end
    end
    local cap = cfg.maxCachedRegions
    if cap < 1 then cap = 1 end
    while cacheCount >= cap and evictOne() do end
    r = { s = s, n = n, cs = P.size / n, base = base, t = tick }
    P.live[key] = r
    cacheCount = cacheCount + 1
    if cacheCount > stats.peak then stats.peak = cacheCount end
    P.lastKey, P.lastR = key, r
    checkNow()
    return r
end

-- local id of portal k in its own cluster grid (verifies that cluster's N first)
local function lidOf(P, k)
    if not P.cOk[P.pKey[k]] then getRegion(P, P.pCx[k], P.pCy[k]) end
    return P.pLid[k]
end

-- span of global cell (gi, gj) in the n-grid at layer l -> region string, 1-based span offset
local function spanAt(P, n, gi, gj, l)
    local cx, cy = floor(gi / n), floor(gj / n)
    local r = getRegion(P, cx, cy)
    if not r or r.n ~= n then return nil end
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
    local ox, oy, size = P.ox, P.oy, P.size
    local z = type(pt.z) == "number" and pt.z or nil
    -- the search grid is the query cluster's own grid; candidates map into their cluster's grid
    local qcx, qcy = floor((pt.x - ox) / size), floor((pt.y - oy) / size)
    local qr = getRegion(P, qcx, qcy)
    local n = qr and qr.n or nGuess(P, qcx, qcy)
    local cs = size / n
    local gi0, gj0 = floor((pt.x - ox) / cs), floor((pt.y - oy) / cs)
    -- rings widen until no farther ring can beat the best score (ring rad + 1 scores >= (rad + 1)^2),
    -- so a floor at the query's z one cell away wins over a roof or an underpass in the query's own cell
    local best, bestD
    for rad = 0, cfg.snapCells do
        for di = -rad, rad do
            for dj = -rad, rad do
                if abs(di) == rad or abs(dj) == rad then
                    check()
                    local gi, gj = gi0 + di, gj0 + dj
                    local cx, cy = floor(gi / n), floor(gj / n)
                    local r = getRegion(P, cx, cy)
                    if r then
                        local rn = r.n
                        local i, j = gi - cx * n, gj - cy * n
                        if rn ~= n then i, j = crossAxis(i, n, rn), crossAxis(j, n, rn) end
                        local l, sz = pickLayer(r.s, r.base, 9 + (j * rn + i) * 4, z)
                        if l then
                            local d = di * di + dj * dj
                            if z then local dz = (sz - z) / cs; d = d + dz * dz end
                            if not bestD or d < bestD then
                                bestD = d
                                best = { i = i, j = j, n = rn, l = l, z = sz, cx = cx, cy = cy,
                                         key = clusterKey(cx, cy), id = (j * rn + i) * 16 + l }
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
--  SCRATCH: fine searches keep their state in reused tables instead of five
--  fresh sparse tables (+ a heap and a heuristic closure) per call. A set is
--    { g = generation, st = stamp, dist, yd, par, via, h = heap }
--  and each search bumps g by 2: st[id] == g means reached (open) in this
--  search, g + 1 settled (closed); anything lower is a previous search's
--  leftover and reads as unreached. Every reach writes dist / yd / par AND via
--  (false for a plain step or a seed, the arc for an off-mesh hop), so a stale
--  off-mesh pointer never survives into a later search.
--  A Find holds three sets at once (start cluster, goal cluster, the intra edge
--  being refined); FindMany two. Each lane owns one bundle of three: a lane only
--  ever runs its head job, and a parked background search keeps its bundle while
--  a foreground search runs on the other one.
-------------------------------------------------------------------------------
local function newScratch()
    return { g = 0, runs = 0, st = {}, dist = {}, yd = {}, par = {}, via = {}, cidOf = {}, ml = {}, mlKeys = {}, mlN = 0, mlTop = 0, h = heapNew() }
end
local scratch = {}       -- lane -> { set1, set2, set3 }

local function scratchFor(lane)
    local b = scratch[lane]
    if not b then b = { newScratch(), newScratch(), newScratch() }; scratch[lane] = b end
    return b
end

-- local id (c * 16 + l) -> 1-based contiguous cell-layer index (1..n*n for l == 0, n*n+1..M for l > 0) in scratch S, or nil
local function sidxOf(S, r, lid)
    if not lid then return nil end
    local l = lid % 16
    local c = (lid - l) * 0.0625
    local n = r.n
    if c < 0 or c >= n * n then return nil end
    local co = 9 + c * 4
    local cnt = byte(r.s, co + 3)
    if l >= cnt then return nil end
    if l == 0 then return c + 1 end
    local idx = S.ml[lid]
    if not idx then
        idx = S.mlTop + 1
        S.mlTop = idx
        S.ml[lid] = idx
        local mn = S.mlN + 1
        S.mlN = mn
        S.mlKeys[mn] = lid
    end
    return idx
end

-- cost to dense cell-layer index sidx in the set's last search, or nil when it was not reached
local function reached(S, sidx)
    if not sidx then return nil end
    local t = S.st[sidx]
    if t and t >= S.g then return S.dist[sidx] end
    return nil
end

-------------------------------------------------------------------------------
--  Fine search inside one cluster (A* with goalId, else Dijkstra until every
--  id in `want` is settled). reverse = follow links backwards (costs to the seeds).
--  Scratch arrays st, dist, yd, par, via, cidOf are indexed by dense 1-based
--  cell-layer index sidx (c + 1 for ground layer l == 0, n*n + 1..M for l > 0)
--  so Lua 5.1 stores them in contiguous array slots while keeping deduplicated
--  span columns distinct; cidOf[sidx] = (j * n + i) * 16 + l recovers coordinates in O(1).
-------------------------------------------------------------------------------
local function fineSearch(S, P, cx, cy, seedId, seedCost, seedYards, reverse, goalId, want, wantCount, pf, maxCost)
    local lbyte, lsqrt = byte, sqrt
    local lDX, lDY, lDB, lODD = DX1, DY1, DBYTE1, DODD1
    local lDIAG, lDROP = DIAG, DROP_MIN
    local go
    if S.g >= 128 then
        S.st, S.dist, S.yd, S.par, S.via, S.cidOf, S.ml, S.mlKeys = {}, {}, {}, {}, {}, {}, {}, {}
        S.mlN = 0
        go = 2
    else
        local ml0, mlk0 = S.ml, S.mlKeys
        for k = 1, S.mlN do ml0[mlk0[k]] = nil end
        S.mlN = 0
        go = S.g + 2
    end
    S.g = go
    S.runs = S.runs + 1
    local gc = go + 1
    local st, dist, yd, par, via, cidOf, ml, mlKeys, h = S.st, S.dist, S.yd, S.par, S.via, S.cidOf, S.ml, S.mlKeys, S.h
    h.size = 0
    local r = getRegion(P, cx, cy)
    if not r then return S, nil end
    local s, n, base, cs = r.s, r.n, r.base, r.cs
    S.mlTop = n * n
    local nm1 = n - 1
    local dcol = { 1, n + 1, n, n - 1, -1, -n - 1, -n, -n + 1 }
    local csD = cs * SQRT2
    local hcs = cs * pf.hmul
    local mul, cmul, ind, dl, dp = pf.mul, pf.cmul, pf.ind, pf.dl, pf.dp
    local noDrops, maxDown = pf.noDrops, -P.maxDown
    local flatOk = not (noDrops and maxDown >= 0)
    local key = clusterKey(cx, cy)
    local omT = reverse and P.omIn[key] or P.omOut[key]
    local aOther = reverse and P.aFrom or P.aTo
    local aCost, aYd, aKind, pKey, pLid = P.aCost, P.aYd, P.aKind, P.pKey, P.pLid
    local push, pop = heapPush, heapPop
    local goalSidx, gi, gj
    if goalId then
        goalSidx = sidxOf(S, r, goalId)
        if not goalSidx then return S, r end
        local gcCol = (goalId - goalId % 16) * 0.0625
        gi = gcCol % n; gj = (gcCol - gi) / n
    end
    local wantSidx, wCnt
    if want and wantCount and wantCount > 0 then
        wantSidx, wCnt = {}, 0
        for lid in pairs(want) do
            local ws = sidxOf(S, r, lid)
            if ws and not wantSidx[ws] then
                wantSidx[ws] = true
                wCnt = wCnt + 1
            end
        end
    end
    for k = 1, #seedId do
        local lid, c = seedId[k], seedCost[k]
        local sidx = sidxOf(S, r, lid)
        if sidx and (not maxCost or c < maxCost) and (st[sidx] ~= go or c < dist[sidx]) then
            local hval = 0
            if goalSidx then
                local col = (lid - lid % 16) * 0.0625
                local si = col % n
                local di, dj = si - gi, (col - si) / n - gj
                if di < 0 then di = -di end
                if dj < 0 then dj = -dj end
                if di < dj then di, dj = dj, di end
                hval = (di + lDIAG * dj) * hcs
            end
            local nf = c + hval
            if not maxCost or nf < maxCost then
                st[sidx] = go; dist[sidx] = c; yd[sidx] = seedYards[k]
                par[sidx] = false; via[sidx] = false; cidOf[sidx] = lid
                push(h, nf, sidx)
            end
        end
    end
    local mlTop, mlN = S.mlTop, S.mlN
    local nbs = { 0, 0, 0, 0, 0, 0, 0, 0 }
    local checkStep = cfg.checkEvery
    local rem = checkStep
    local settled = 0
    while h.size > 0 do
        local fPop, sidx = pop(h)
        if maxCost and fPop >= maxCost then break end
        if st[sidx] ~= gc then
            st[sidx] = gc
            rem = rem - 1
            if rem <= 0 then
                counter = 0
                if now() - sliceStart > sliceBudget and inCoroutine() then coroutine.yield() end
                checkStep = cfg.checkEvery
                rem = checkStep
            end
            if sidx == goalSidx then break end
            if wantSidx and wantSidx[sidx] then
                settled = settled + 1
                if settled >= wCnt then break end
            end
            local cid = cidOf[sidx]
            local l = cid % 16
            local c = (cid - l) * 0.0625
            local i = c % n
            local j = (c - i) / n
            local interior = i > 0 and i < nm1 and j > 0 and j < nm1
            local g, y = dist[sidx], yd[sidx]
            local co = 9 + c * 4
            local a0, b0, c0 = lbyte(s, co, co + 2)
            local o = base + (a0 + b0 * 256 + c0 * 65536 + l) * 8
            if not reverse then
                local zLo, zHi, surfA, flA, b01, b23, b45, b67 = lbyte(s, o, o + 7)
                local zq = zLo + zHi * 256
                if zq >= 32768 then zq = zq - 65536 end
                local checkDp = false
                if dp > 0 then
                    if surfA > 3 then surfA = 1 end
                    checkDp = not ind[surfA * 256 + flA]
                end
                local nb0 = b01 % 16; nbs[1] = nb0; nbs[2] = (b01 - nb0) * 0.0625
                local nb2 = b23 % 16; nbs[3] = nb2; nbs[4] = (b23 - nb2) * 0.0625
                local nb4 = b45 % 16; nbs[5] = nb4; nbs[6] = (b45 - nb4) * 0.0625
                local nb6 = b67 % 16; nbs[7] = nb6; nbs[8] = (b67 - nb6) * 0.0625
                for d = 1, 8 do
                    local nb = nbs[d]
                    if nb > 0 then
                        local nc
                        if interior then
                            nc = c + dcol[d]
                        else
                            local ni, nj = i + lDX[d], j + lDY[d]
                            if ni >= 0 and ni < n and nj >= 0 and nj < n then nc = nj * n + ni end
                        end
                        if nc then
                            local co2 = 9 + nc * 4
                            local a2, b2, c2, cnt = lbyte(s, co2, co2 + 3)
                            local nl = nb - 1
                            if nl < cnt then
                                local ncid = nc * 16 + nl
                                local nsidx
                                if nl == 0 then
                                    nsidx = nc + 1
                                else
                                    nsidx = ml[ncid]
                                    if not nsidx then
                                        mlTop = mlTop + 1
                                        nsidx = mlTop
                                        ml[ncid] = nsidx
                                        mlN = mlN + 1
                                        mlKeys[mlN] = ncid
                                    end
                                end
                                local sn = st[nsidx]
                                if sn ~= gc then
                                    local o2 = base + (a2 + b2 * 256 + c2 * 65536 + nl) * 8
                                    local z2Lo, z2Hi, surf, fl = lbyte(s, o2, o2 + 3)
                                    if surf ~= 0 then
                                        if surf > 3 then surf = 1 end
                                        local cls = surf * 256 + fl
                                        local z2q = z2Lo + z2Hi * 256
                                        if z2q >= 32768 then z2q = z2q - 65536 end
                                        local hz = lODD[d] and csD or cs
                                        local len, cost
                                        if z2q == zq and flatOk then
                                            len = hz
                                            cost = hz * mul[cls]
                                            if checkDp and ind[cls] then cost = cost + dp end
                                        else
                                            local dz = (z2q - zq) * 0.25
                                            if not (noDrops and (dz < maxDown or (dl[cls] and dz < -lDROP))) then
                                                len = lsqrt(hz * hz + dz * dz)
                                                cost = len * mul[cls]
                                                if dz > 0 then cost = cost + dz * cmul[cls] end
                                                if checkDp and ind[cls] then cost = cost + dp end
                                            end
                                        end
                                        if cost then
                                            local ng = g + cost
                                            if (not maxCost or ng < maxCost) and (sn ~= go or ng < dist[nsidx]) then
                                                local hval = 0
                                                if goalSidx then
                                                    local di, dj = (i + lDX[d]) - gi, (j + lDY[d]) - gj
                                                    if di < 0 then di = -di end
                                                    if dj < 0 then dj = -dj end
                                                    if di < dj then di, dj = dj, di end
                                                    hval = (di + lDIAG * dj) * hcs
                                                end
                                                local nf = ng + hval
                                                if not maxCost or nf < maxCost then
                                                    st[nsidx] = go; dist[nsidx] = ng; yd[nsidx] = y + len
                                                    par[nsidx] = sidx; via[nsidx] = false; cidOf[nsidx] = ncid
                                                    push(h, nf, nsidx)
                                                end
                                            end
                                        end
                                    end
                                end
                            end
                        end
                    end
                end
            else
                local zLo, zHi, surfA, flA = lbyte(s, o, o + 3)
                local zq = zLo + zHi * 256
                if zq >= 32768 then zq = zq - 65536 end
                if surfA > 3 then surfA = 1 end
                local clsA = surfA * 256 + flA
                local m, cm, dlB = mul[clsA], cmul[clsA], dl[clsA]
                local checkDp = dp > 0 and ind[clsA]
                local lp1 = l + 1
                for d = 1, 8 do
                    local uc
                    if interior then
                        uc = c - dcol[d]
                    else
                        local ui, uj = i - lDX[d], j - lDY[d]
                        if ui >= 0 and ui < n and uj >= 0 and uj < n then uc = uj * n + ui end
                    end
                    if uc then
                        local co2 = 9 + uc * 4
                        local a2, b2, c2, cnt = lbyte(s, co2, co2 + 3)
                        if cnt > 0 then
                            local first = a2 + b2 * 256 + c2 * 65536
                            local baseDb, odd = base + lDB[d], lODD[d]
                            local hz = odd and csD or cs
                            for k = 0, cnt - 1 do
                                local ucid = uc * 16 + k
                                local usidx
                                if k == 0 then
                                    usidx = uc + 1
                                else
                                    usidx = ml[ucid]
                                    if not usidx then
                                        mlTop = mlTop + 1
                                        usidx = mlTop
                                        ml[ucid] = usidx
                                        mlN = mlN + 1
                                        mlKeys[mlN] = ucid
                                    end
                                end
                                local sn = st[usidx]
                                if sn ~= gc then
                                    local fk8 = (first + k) * 8
                                    local lb = lbyte(s, baseDb + fk8)
                                    if lb > 0 then
                                        local nb = odd and (lb - lb % 16) * 0.0625 or (lb % 16)
                                        if nb == lp1 then
                                            local ou = base + fk8
                                            local zuLo, zuHi, su, fu = lbyte(s, ou, ou + 3)
                                            if su ~= 0 then
                                                local zuq = zuLo + zuHi * 256
                                                if zuq >= 32768 then zuq = zuq - 65536 end
                                                local len, cost
                                                if zuq == zq and flatOk then
                                                    len = hz
                                                    cost = hz * m
                                                    if checkDp then
                                                        if su > 3 then su = 1 end
                                                        if not ind[su * 256 + fu] then cost = cost + dp end
                                                    end
                                                else
                                                    local dz = (zq - zuq) * 0.25
                                                    if not (noDrops and (dz < maxDown or (dlB and dz < -lDROP))) then
                                                        len = lsqrt(hz * hz + dz * dz)
                                                        cost = len * m
                                                        if dz > 0 then cost = cost + dz * cm end
                                                        if checkDp then
                                                            if su > 3 then su = 1 end
                                                            if not ind[su * 256 + fu] then cost = cost + dp end
                                                        end
                                                    end
                                                end
                                                if cost then
                                                    local ng = g + cost
                                                    if (not maxCost or ng < maxCost) and (sn ~= go or ng < dist[usidx]) then
                                                        local hval = 0
                                                        if goalSidx then
                                                            local di, dj = (i - lDX[d]) - gi, (j - lDY[d]) - gj
                                                            if di < 0 then di = -di end
                                                            if dj < 0 then dj = -dj end
                                                            if di < dj then di, dj = dj, di end
                                                            hval = (di + lDIAG * dj) * hcs
                                                        end
                                                        local nf = ng + hval
                                                        if not maxCost or nf < maxCost then
                                                            st[usidx] = go; dist[usidx] = ng; yd[usidx] = y + len
                                                            par[usidx] = sidx; via[usidx] = false; cidOf[usidx] = ucid
                                                            push(h, nf, usidx)
                                                        end
                                                    end
                                                end
                                            end
                                        end
                                    end
                                end
                            end
                        end
                    end
                end
            end
            -- off-mesh links that stay inside this cluster (cross-cluster ones are coarse edges)
            local arcs = omT and omT[cid]
            if arcs then
                S.mlTop, S.mlN = mlTop, mlN
                for q = 1, #arcs do
                    local arc = arcs[q]
                    local other = aOther[arc]
                    if pKey[other] == key and not (noDrops and aKind[arc] == 2) then
                        local ncid = pLid[other]
                        local nsidx = sidxOf(S, r, ncid)
                        if nsidx then
                            local sn = st[nsidx]
                            if sn ~= gc then
                                local ng = g + aCost[arc]
                                if (not maxCost or ng < maxCost) and (sn ~= go or ng < dist[nsidx]) then
                                    local hval = 0
                                    if goalSidx then
                                        local col = (ncid - ncid % 16) * 0.0625
                                        local ni = col % n
                                        local di, dj = ni - gi, (col - ni) / n - gj
                                        if di < 0 then di = -di end
                                        if dj < 0 then dj = -dj end
                                        if di < dj then di, dj = dj, di end
                                        hval = (di + lDIAG * dj) * hcs
                                    end
                                    local nf = ng + hval
                                    if not maxCost or nf < maxCost then
                                        st[nsidx] = go; dist[nsidx] = ng; yd[nsidx] = y + aYd[arc]
                                        par[nsidx] = sidx; via[nsidx] = arc; cidOf[nsidx] = ncid
                                        push(h, nf, nsidx)
                                    end
                                end
                            end
                        end
                    end
                end
                mlTop, mlN = S.mlTop, S.mlN
            end
        end
    end
    S.mlTop, S.mlN = mlTop, mlN
    return S, r
end

-------------------------------------------------------------------------------
--  Coarse search over portals. seeds: portal ids with cost/yards.
--  Find: goalCost[p] = cost from p to the goal; stops once nothing can beat
--  `best` (A*, heuristic = straight distance to (gx, gy) * cheapest per-yard cost).
--  FindMany: want[p] settles, no heuristic.
-------------------------------------------------------------------------------
local function coarseSearch(P, seeds, seedCost, seedYards, reverse, pf, goalCost, best, gx, gy, want, wantCount)
    local push, pop = heapPush, heapPop
    local h = heapNew()
    local dist, yd, parE, closed = {}, {}, {}, {}
    local cArr, cArr2, yArr, w1, w2, fmul = pf.cArr, pf.cArr2, pf.yArr, pf.w1, pf.w2, pf.fmul
    local eFl, eArc, aCost, aYd, aKind = P.eFl, P.eArc, P.aCost, P.aYd, P.aKind
    local hx, hxs, eHost = pf.hx, pf.hxs, P.eHost
    local noDrops, noRoadFloor = pf.noDrops, pf.noRoadFloor or 0
    local starts, list = reverse and P.rStart or P.fStart, reverse and P.rList or P.fList
    local ends = reverse and P.eFrom or P.eTo
    local pX, pY = P.pX, P.pY
    local hm = pf.hmul
    local function heur(p)
        if not gx then return 0 end
        local dx, dy = pX[p] - gx, pY[p] - gy
        return sqrt(dx * dx + dy * dy) * hm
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
        if (goalCost or best < HUGE) and f >= best then break end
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
                    local c, ey
                    local arc = eArc[e]
                    if arc then
                        if not (noDrops and aKind[arc] == 2) then c = aCost[arc]; ey = aYd[arc] end
                    else
                        local fl = eFl[e]
                        local fm = fmul[fl]
                        if fm then
                            ey = yArr[e]
                            c = (cArr[e] * w1 + cArr2[e] * w2) * fm
                            if noRoadFloor > 0 then
                                local flr = ey * noRoadFloor
                                if flr > c then c = flr end
                            end
                            if hx[fl] then c = c + eHost[e] * hxs end
                        end
                    end
                    if c then
                        local ng = g + c
                        if dist[q] == nil or ng < dist[q] then
                            dist[q] = ng; yd[q] = yd[p] + ey; parE[q] = e
                            push(h, ng + heur(q), q)
                        end
                    end
                end
            end
        end
    end
    return dist, yd, parE, bestP, best
end

-------------------------------------------------------------------------------
--  Raw cell paths (cluster, local id, off-mesh arc into the cell), string pulling
-------------------------------------------------------------------------------
local function rawNew() return { cx = {}, cy = {}, id = {}, om = {}, m = 0 } end
local function rawPush(raw, cx, cy, id, arc)
    local m = raw.m
    if m > 0 and raw.id[m] == id and raw.cx[m] == cx and raw.cy[m] == cy then return end
    m = m + 1
    raw.cx[m], raw.cy[m], raw.id[m], raw.m = cx, cy, id, m
    raw.om[m] = arc or nil
end

-- raw entry k -> span string, offset (nil when missing), grid n, global gi, gj (n-grid), layer, cell
local function rawSpan(P, raw, k)
    local cx, cy, id = raw.cx[k], raw.cy[k], raw.id[k]
    local r = getRegion(P, cx, cy)
    local n = r and r.n or nGuess(P, cx, cy)
    local l = id % 16
    local c = (id - l) / 16
    local i = c % n
    local j = (c - i) / n
    local gi, gj, cs = cx * n + i, cy * n + j, P.size / n
    if not r then return nil, nil, n, gi, gj, l, cs end
    local s = r.s
    local co = 9 + c * 4
    local a, b, cc, cnt = byte(s, co, co + 3)
    if l >= cnt then return nil, nil, n, gi, gj, l, cs end
    return s, r.base + (a + b * 256 + cc * 65536 + l) * 8, n, gi, gj, l, cs
end

-- cost of one step from span (sA, oA) onto span (sB, oB), h yards apart -> cost, 3D length (nil = blocked)
local function spanStep(P, pf, sA, oA, sB, oB, hz)
    local surf, fl = byte(sB, oB + 2, oB + 3)
    if surf == 0 then return nil end
    if surf > 3 then surf = 1 end
    local cls = surf * 256 + fl
    local dz = i16(sB, oB) / 4 - i16(sA, oA) / 4
    if pf.noDrops and (dz < -P.maxDown or (pf.dl[cls] and dz < -DROP_MIN)) then return nil end
    local len = sqrt(hz * hz + dz * dz)
    local c = len * pf.mul[cls]
    if dz > 0 then c = c + dz * pf.cmul[cls] end
    if pf.dp > 0 and pf.ind[cls] then
        local sa, fa = byte(sA, oA + 2, oA + 3)
        if sa > 3 then sa = 1 end
        if not pf.ind[sa * 256 + fa] then c = c + pf.dp end
    end
    return c, len
end

-- consecutive raw entries k - 1 -> k -> cost, 3D length, 2D length
local function rawStep(P, raw, k, pf)
    local arc = raw.om[k]
    if arc then
        local dx, dy = P.aTx[arc] - P.aFx[arc], P.aTy[arc] - P.aFy[arc]
        return P.aCost[arc], P.aYd[arc], sqrt(dx * dx + dy * dy)
    end
    local sA, oA, nA, giA, gjA, _, csA = rawSpan(P, raw, k - 1)
    local sB, oB, nB, giB, gjB, _, csB = rawSpan(P, raw, k)
    if not sA or not sB then return nil end
    local hz
    local di, dj = abs(giB - giA), abs(gjB - gjA)
    if nA == nB and di <= 1 and dj <= 1 then
        hz = (di == 1 and dj == 1) and csA * SQRT2 or csA
    else
        local dx = (giB + 0.5) * csB - (giA + 0.5) * csA
        local dy = (gjB + 0.5) * csB - (gjA + 0.5) * csA
        hz = sqrt(dx * dx + dy * dy)
    end
    local c, len = spanStep(P, pf, sA, oA, sB, oB, hz)
    return c, len, hz
end

-- walks the grid line from raw cell a to raw cell b along links (restarting the line in the
-- neighbour's grid where a border joins clusters of different N)
-- -> cost, 3D length, 2D length (nil when blocked, off-layer or above maxCost)
local function lineWalk(P, raw, a, b, pf, maxCost)
    local s, o, n, x, y, l, cs = rawSpan(P, raw, a)
    if not s then return nil end
    local sb, _, nB, bgi, bgj, bl, csB = rawSpan(P, raw, b)
    if not sb then return nil end
    local ox, oy, size = P.ox, P.oy, P.size
    local bwx, bwy = ox + (bgi + 0.5) * csB, oy + (bgj + 0.5) * csB
    local cx, cy = floor(x / n), floor(y / n)
    local bx, by = bgi, bgj
    if n ~= nB then bx, by = floor((bwx - ox) / cs), floor((bwy - oy) / cs) end
    local dx, dy = abs(bx - x), abs(by - y)
    local sx, sy = (bx > x) and 1 or -1, (by > y) and 1 or -1
    local err = dx - dy
    local guard, restarts = 16 + 4 * (dx + dy), 0
    local cost, len3, len2 = 0, 0, 0
    while x ~= bx or y ~= by or n ~= nB do
        guard = guard - 1
        if guard < 0 then return nil end
        local e2 = 2 * err
        local mx, my = 0, 0
        if e2 > -dy then err = err - dy; mx = sx end
        if e2 < dx then err = err + dx; my = sy end
        local d = DIR[(mx + 1) * 3 + (my + 1)]
        if not d then return nil end
        local nb = nibble(s, o, d)
        if nb == 0 then return nil end
        local gx2, gy2 = x + mx, y + my
        local ncx, ncy = floor(gx2 / n), floor(gy2 / n)
        local s2, o2, hz
        local n2 = n
        if ncx ~= cx or ncy ~= cy then
            local r2 = getRegion(P, ncx, ncy)
            if not r2 then return nil end
            n2 = r2.n
        end
        if n2 == n then
            s2, o2 = spanAt(P, n, gx2, gy2, nb - 1)
            hz = DODD[d] and cs * SQRT2 or cs
        else
            local mi, mj = E.CrossCell(n, n2, gx2 - cx * n, gy2 - cy * n)
            local cs2 = size / n2
            local ngx, ngy = ncx * n2 + mi, ncy * n2 + mj
            s2, o2 = spanAt(P, n2, ngx, ngy, nb - 1)
            local hx, hy = (ngx + 0.5) * cs2 - (x + 0.5) * cs, (ngy + 0.5) * cs2 - (y + 0.5) * cs
            hz = sqrt(hx * hx + hy * hy)
            gx2, gy2 = ngx, ngy
        end
        if not s2 then return nil end
        local c, len = spanStep(P, pf, s, o, s2, o2, hz)
        if not c then return nil end
        cost = cost + c
        if cost > maxCost then return nil end
        len3 = len3 + len; len2 = len2 + hz
        x, y, l, s, o = gx2, gy2, nb - 1, s2, o2
        cx, cy = ncx, ncy
        if n2 ~= n then
            -- restart the line in the new grid
            restarts = restarts + 1
            if restarts > 8 then return nil end
            n, cs = n2, size / n2
            if n == nB then bx, by = bgi, bgj else bx, by = floor((bwx - ox) / cs), floor((bwy - oy) / cs) end
            dx, dy = abs(bx - x), abs(by - y)
            sx, sy = (bx > x) and 1 or -1, (by > y) and 1 or -1
            err = dx - dy
            guard = 16 + 4 * (dx + dy)
        end
        check()
    end
    if l ~= bl then return nil end
    return cost, len3, len2
end

-- smoothed points of raw[1..m] (first / last replaced by `from` / `to` when given), yards, exact cost
local function smooth(P, raw, pf, from, to)
    local m = raw.m
    local ox, oy = P.ox, P.oy
    local zs, cum, X, Y = {}, {}, {}, {}
    cum[1] = 0
    for k = 1, m do
        local s, o, _, gi, gj, _, cs = rawSpan(P, raw, k)
        zs[k] = s and i16(s, o) / 4 or 0
        X[k], Y[k] = ox + (gi + 0.5) * cs, oy + (gj + 0.5) * cs
        if k > 1 then
            local c = rawStep(P, raw, k, pf)
            cum[k] = cum[k - 1] + (c or 0)
        end
    end
    local anchors, ratio, omA = { 1 }, {}, {}
    local i = 1
    while i < m do
        local bestJ = i + 1
        local _, l3, l2 = rawStep(P, raw, i + 1, pf)
        local bestR = (l3 and l2 and l2 > 0) and l3 / l2 or 1
        if not raw.om[i + 1] then
            local last = i + cfg.maxLook
            if last > m then last = m end
            for j = i + 2, last do
                if raw.om[j] then break end          -- never pull across an off-mesh hop
                local allowed = (cum[j] - cum[i]) * (1 + 1e-9) + 1e-6
                local c, a3, a2 = lineWalk(P, raw, i, j, pf, allowed)
                if not c then break end
                bestJ = j
                bestR = (a2 > 0) and a3 / a2 or 1
            end
        end
        anchors[#anchors + 1] = bestJ
        ratio[#anchors] = bestR
        omA[#anchors] = raw.om[bestJ]
        i = bestJ
    end
    local pts = {}
    for k = 1, #anchors do
        local a = anchors[k]
        local p = { x = X[a], y = Y[a], z = zs[a] }
        pts[k] = p
        local arc = omA[k]
        if arc then
            local q = pts[k - 1]
            local kind, label = OMKIND[P.aKind[arc]] or "offmesh", P.aLabel[arc]
            q.x, q.y, q.z, q.kind, q.label = P.aFx[arc], P.aFy[arc], P.aFz[arc], kind, label
            p.x, p.y, p.z, p.kind, p.label, p.arrive = P.aTx[arc], P.aTy[arc], P.aTz[arc], kind, label, true
        end
    end
    local np = #pts
    if from then
        local p = pts[1]
        p.x, p.y = from.x, from.y
        if type(from.z) == "number" then p.z = from.z end
    end
    if to and np > 1 then
        local p = pts[np]
        p.x, p.y = to.x, to.y
        if type(to.z) == "number" then p.z = to.z end
    end
    local yards = 0
    for k = 2, np do
        local arc = omA[k]
        if arc then
            yards = yards + P.aYd[arc]
        else
            local p, q = pts[k], pts[k - 1]
            local dx, dy = p.x - q.x, p.y - q.y
            yards = yards + sqrt(dx * dx + dy * dy) * (ratio[k] or 1)
        end
    end
    if np == 1 and to then
        local p = { x = to.x, y = to.y, z = type(to.z) == "number" and to.z or zs[1] }
        local q = pts[1]
        local dx, dy = p.x - q.x, p.y - q.y
        yards = sqrt(dx * dx + dy * dy)
        pts[2] = p
    end
    return pts, yards, cum[m] or 0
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

local function doFind(job)
    local P, why = ensurePack(job.map)
    if not P then return nil, why end
    local s = snap(P, job.from)
    if not s then return nil, "start is off the walkable ground" end
    local g = snap(P, job.to)
    if not g then return nil, "destination is off the walkable ground" end
    local pf = profileOf(P, job.opts)
    local same = s.key == g.key
    job.stats = { clusters = 0, portals = 0 }
    local sc = scratchFor(job.lane)
    local SA, SB, SC = sc[1], sc[2], sc[3]      -- start cluster, goal cluster, intra edge

    local sPorts, gPorts = P.cports[s.key], P.cports[g.key]
    local gx, gy = P.ox + (g.cx * g.n + g.i + 0.5) * (P.size / g.n), P.oy + (g.cy * g.n + g.j + 0.5) * (P.size / g.n)
    local intraS, gSidxA = SA, nil
    local best

    -- same cluster: focused A* finds the intra-cluster optimum first so dense 305x305 city walks
    -- bound (or skip) full-cluster portal Dijkstras whenever leaving the cluster cannot beat `best`
    if same then
        local _, rI = fineSearch(SC, P, s.cx, s.cy, { s.id }, { 0 }, { 0 }, false, g.id, nil, 0, pf)
        if rI then
            gSidxA = sidxOf(SC, rI, g.id)
            best = reached(SC, gSidxA)
            if best then intraS = SC end
        end
    end

    -- start cluster -> its portals (bounded by `best - min_p heur(p, g)` when `best` is known)
    local sPortSidx = {}
    local seeds, seedC, seedY, minSeedC = {}, {}, {}, HUGE
    if sPorts and (not same or gPorts) then
        local saMax
        if best then
            local minPortH = HUGE
            for _, p in ipairs(sPorts) do
                local dx, dy = P.pX[p] - gx, P.pY[p] - gy
                local h = sqrt(dx * dx + dy * dy) * pf.hmul
                if h < minPortH then minPortH = h end
            end
            saMax = best - minPortH
        end
        if not saMax or saMax > 0 then
            local want, cnt = {}, 0
            for _, p in ipairs(sPorts) do want[lidOf(P, p)] = true; cnt = cnt + 1 end
            local _, rA = fineSearch(SA, P, s.cx, s.cy, { s.id }, { 0 }, { 0 }, false, nil, want, cnt, pf, saMax)
            if rA then
                for _, p in ipairs(sPorts) do
                    local psidx = sidxOf(SA, rA, lidOf(P, p))
                    sPortSidx[p] = psidx
                    local c = reached(SA, psidx)
                    if c then
                        local keep = true
                        if best then
                            local dx, dy = P.pX[p] - gx, P.pY[p] - gy
                            keep = (c + sqrt(dx * dx + dy * dy) * pf.hmul) < best
                        end
                        if keep then
                            seeds[#seeds + 1] = p; seedC[#seeds] = c; seedY[#seeds] = 0
                            if c < minSeedC then minSeedC = c end
                        end
                    end
                end
            end
        end
    end

    -- goal cluster: from its portals to g (when `best` is already known, probe the tiny coarse
    -- portal graph first so `SB` only runs on portals actually reachable from `seeds` below `best`)
    local goalCost, gPortSidx = {}, {}
    local bestP, parE
    if gPorts and #seeds > 0 then
        if best then
            local cd, _, pe = coarseSearch(P, seeds, seedC, seedY, false, pf, nil, best, gx, gy)
            local candP, minCoarse = {}, HUGE
            local want, cnt = {}, 0
            local sKey = s.key
            for _, p in ipairs(gPorts) do
                local cp = cd[p]
                if cp and pe[p] then
                    local left, curP = false, p
                    while curP do
                        if P.pKey[curP] ~= sKey then left = true; break end
                        local e = pe[curP]
                        curP = e and P.eFrom[e] or nil
                    end
                    local dx, dy = P.pX[p] - gx, P.pY[p] - gy
                    if left and cp + sqrt(dx * dx + dy * dy) * pf.hmul < best then
                        candP[#candP + 1] = p
                        if cp < minCoarse then minCoarse = cp end
                        local lid = lidOf(P, p)
                        if not want[lid] then want[lid] = true; cnt = cnt + 1 end
                    end
                end
            end
            local sbMax = best - minCoarse
            if #candP > 0 and sbMax > 0 then
                local _, rB = fineSearch(SB, P, g.cx, g.cy, { g.id }, { 0 }, { 0 }, true, nil, want, cnt, pf, sbMax)
                if rB then
                    for _, p in ipairs(candP) do
                        local sidx = sidxOf(SB, rB, lidOf(P, p))
                        if sidx then
                            gPortSidx[p] = sidx
                            local c = reached(SB, sidx)
                            if c and cd[p] + c < best then
                                best = cd[p] + c
                                bestP = p
                                parE = pe
                            end
                        end
                    end
                end
            end
        else
            local want, cnt = {}, 0
            for _, p in ipairs(gPorts) do want[lidOf(P, p)] = true; cnt = cnt + 1 end
            local _, rB = fineSearch(SB, P, g.cx, g.cy, { g.id }, { 0 }, { 0 }, true, nil, want, cnt, pf)
            if rB then
                for _, p in ipairs(gPorts) do
                    local sidx = sidxOf(SB, rB, lidOf(P, p))
                    if sidx then
                        gPortSidx[p] = sidx
                        local c = reached(SB, sidx)
                        if c then goalCost[p] = c end
                    end
                end
            end
            local _, _, pe, bp, b = coarseSearch(P, seeds, seedC, seedY, false, pf, goalCost, best, gx, gy)
            if bp then bestP, parE, best = bp, pe, b end
        end
    end
    if not best then return nil, "no path" end

    -- refine into cells
    local raw = rawNew()
    if not bestP then
        local chain = chainBack(intraS.par, gSidxA)
        for k = 1, #chain do
            local x = chain[k]
            rawPush(raw, s.cx, s.cy, intraS.cidOf[x], intraS.via[x])
        end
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
        local chain = chainBack(SA.par, sPortSidx[ports[1]])
        for q = 1, #chain do
            local x = chain[q]
            rawPush(raw, s.cx, s.cy, SA.cidOf[x], SA.via[x])
        end
        for q = 2, #ports do
            local a, b = ports[q - 1], ports[q]
            local e = parE[b]
            if P.eArc[e] then
                rawPush(raw, P.pCx[b], P.pCy[b], lidOf(P, b), P.eArc[e])
            elseif P.eInter[e] then
                rawPush(raw, P.pCx[b], P.pCy[b], lidOf(P, b))
            else
                if P.pKey[a] ~= P.pKey[b] then return nil, "nav pack inconsistent (intra edge across clusters)" end
                local la, lb = lidOf(P, a), lidOf(P, b)
                local _, rC = fineSearch(SC, P, P.pCx[a], P.pCy[a], { la }, { 0 }, { 0 }, false, lb, nil, 0, pf)
                local sb = rC and sidxOf(SC, rC, lb)
                if reached(SC, sb) == nil then return nil, "nav pack inconsistent (intra edge has no path)" end
                local seg = chainBack(SC.par, sb)
                for t = 2, #seg do
                    local x = seg[t]
                    rawPush(raw, P.pCx[a], P.pCy[a], SC.cidOf[x], SC.via[x])
                end
                job.stats.clusters = job.stats.clusters + 1
            end
        end
        local sidx, arcIn = gPortSidx[ports[#ports]], nil
        while sidx do
            rawPush(raw, g.cx, g.cy, SB.cidOf[sidx], arcIn)
            arcIn = SB.via[sidx]
            sidx = SB.par[sidx]
        end
    end
    job.cells = raw.m
    local pts, yards, exact = smooth(P, raw, pf, job.from, job.to)
    job.yards = yards
    return pts, exact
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
    local pf = profileOf(P, job.opts)
    local targets = job.targets
    local costs, yards = {}, {}
    job.yards = yards
    local sc = scratchFor(job.lane)
    local SA, ST = sc[1], sc[3]                 -- start cluster, the target cluster being settled

    -- snap targets, group by cluster
    local groups, order = {}, {}
    for k = 1, #targets do
        check()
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
        for _, p in ipairs(sPorts) do want[lidOf(P, p)] = true; cnt = cnt + 1 end
        local seeds, seedC, seedY = {}, {}, {}
        do
            local _, rA = fineSearch(SA, P, s.cx, s.cy, { s.id }, { 0 }, { 0 }, rev, nil, want, cnt, pf)
            if rA then
                for _, p in ipairs(sPorts) do
                    local sidx = sidxOf(SA, rA, lidOf(P, p))
                    local c = reached(SA, sidx)
                    if c then seeds[#seeds + 1] = p; seedC[#seeds] = c; seedY[#seeds] = SA.yd[sidx] end
                end
            end
        end
        -- portal graph until every portal of every target cluster is settled
        local wantP, wc = {}, 0
        for _, gr in ipairs(order) do
            local list = P.cports[gr.key]
            if list then for _, p in ipairs(list) do if not wantP[p] then wantP[p] = true; wc = wc + 1 end end end
        end
        if #seeds > 0 and wc > 0 then
            cd, cy = coarseSearch(P, seeds, seedC, seedY, rev, pf, nil, nil, nil, nil, wantP, wc)
        end
    end

    -- settle clusters still cached in P.live first to avoid double-zlib thrashing when #order > maxCachedRegions
    local ordered, cold = {}, {}
    for i = 1, #order do
        local gr = order[i]
        if P.live[gr.key] then ordered[#ordered + 1] = gr else cold[#cold + 1] = gr end
    end
    for i = 1, #cold do ordered[#ordered + 1] = cold[i] end

    -- each target cluster: from its portals (and the point itself when it is there)
    for _, gr in ipairs(ordered) do
        local ids, cst, yds = {}, {}, {}
        if gr.key == s.key then ids[1] = s.id; cst[1] = 0; yds[1] = 0 end
        local list = P.cports[gr.key]
        if list then
            for _, p in ipairs(list) do
                if cd[p] then ids[#ids + 1] = lidOf(P, p); cst[#ids] = cd[p]; yds[#ids] = cy[p] end
            end
        end
        if #ids > 0 then
            local want, cnt = {}, 0
            for _, id in ipairs(gr.ids) do if not want[id] then want[id] = true; cnt = cnt + 1 end end
            local _, rT = fineSearch(ST, P, gr.cx, gr.cy, ids, cst, yds, rev, nil, want, cnt, pf)
            if rT then
                for q = 1, #gr.idx do
                    local k, sidx = gr.idx[q], sidxOf(ST, rT, gr.ids[q])
                    local c = reached(ST, sidx)
                    if c then costs[k] = c; yards[k] = ST.yd[sidx] end
                end
            end
        end
    end
    return costs, nil
end

-------------------------------------------------------------------------------
--  Job queue
-------------------------------------------------------------------------------
-- Three lanes: lead (active Spirit guidance path the player is walking right now),
-- foreground (Plan / planner batches someone is actively waiting on) and
-- background (PathAsync polylines, estimates, timed-out planner batches).
-- Higher lanes pre-empt lower ones cleanly because each lane owns its own
-- scratch bundle (`scratch[lane]`), leaving parked coroutines intact.
local lead, fg, bg = {}, {}, {}
local LANE_RANK = { background = 1, foreground = 2, lead = 3 }
local driver
local serial = 0

local function laneOf(opts)
    if opts.lane == "lead" or opts.priority == "high" then return "lead" end
    if opts.lane == "background" or opts.priority == "low" then return "background" end
    return "foreground"
end

local function queueOf(lane)
    if lane == "lead" then return lead end
    if lane == "background" then return bg end
    return fg
end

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
    job.lane = laneOf(job.opts)
    return job
end

local function removeFrom(q, job)
    for i = 1, #q do
        if q[i] == job then table.remove(q, i); return true end
    end
    return false
end

local function removeJob(job)
    if not removeFrom(lead, job) and not removeFrom(fg, job) then removeFrom(bg, job) end
end

local function parkDemotedHead()
    local head = fg[1]
    if head and head.demoted then
        table.remove(fg, 1)
        head.demoted = nil
        head.co = nil
        head.status = "queued"
        head.lane = "background"
        table.insert(bg, 1, head)
    end
end

local function enqueue(job)
    if job.lane == "foreground" then parkDemotedHead() end
    local q = queueOf(job.lane)
    q[#q + 1] = job
    wake()
    return job
end

local function nextJob() return lead[1] or fg[1] or bg[1] end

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

local lastStepMs, lastStepFrame = 0, nil

-- ms spent by E.Step() on the current frame (0 once GetTime() advances to a later frame)
function E.LastStepMs()
    if type(GetTime) == "function" and lastStepFrame ~= GetTime() then return 0 end
    return lastStepMs
end

-- Runs queued searches for at most the slice budget. -> true while work remains.
function E.Step(budgetMs)
    local b = budgetMs
    if not b then
        b = budget(lead[1] ~= nil, fg[1] ~= nil)
        local J = WS.Jobs
        if J and type(J.LastStepMs) == "function" and type(GetTime) == "function" then
            local jSpent = J.LastStepMs()
            if jSpent > 0 then
                local minB = b < 0.25 and b or 0.25
                b = b - jSpent
                if b < minB then b = minB end
            end
        end
    end
    sliceBudget = b
    sliceStart = now()
    while nextJob() do
        local job = nextJob()
        if not job.co then job.co = coroutine.create(runJob); job.status = "running" end
        counter = 0
        local t0 = now()
        local ok, err = coroutine.resume(job.co, job)
        local spent = now() - t0
        job.frames = job.frames + 1
        job.ms = job.ms + spent
        if spent > job.maxSliceMs then job.maxSliceMs = spent end
        if not job.cancelled then
            if not ok then
                finish(job, nil, "error: " .. tostring(err))
            elseif coroutine.status(job.co) == "dead" then
                local a, bOut = job._a, job._b
                job._a, job._b = nil, nil
                if a then finish(job, a, bOut) else finish(job, nil, bOut or "no path") end
            else
                break                          -- yielded: slice spent
            end
        end
        if now() - sliceStart >= sliceBudget then break end
    end
    local total = now() - sliceStart
    lastStepMs = total > 0 and total or 0
    lastStepFrame = type(GetTime) == "function" and GetTime() or nil
    local more = nextJob() ~= nil
    if driver and not more then driver:Hide() end
    return more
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
    job.demoted = nil
    removeJob(job)
    return true
end

-- Move an open job up to a higher-priority lane ("foreground" or "lead").
function E.Promote(job, targetLane)
    if type(job) ~= "table" or job.status == "done" or job.status == "failed" or job.cancelled then return false end
    targetLane = (targetLane == "lead") and "lead" or "foreground"
    if job.lane == targetLane then
        job.demoted = nil
        return true
    end
    if (LANE_RANK[targetLane] or 0) <= (LANE_RANK[job.lane] or 0) then return false end
    removeJob(job)
    if job.co then
        job.co = nil
        job.status = "queued"
    end
    job.demoted = nil
    job.lane = targetLane
    if targetLane == "foreground" then parkDemotedHead() end
    local q = queueOf(targetLane)
    q[#q + 1] = job
    wake()
    return true
end

-- Yield a foreground job once its caller stops blocking on it: unstarted jobs move to background
-- immediately; an in-flight head finishes unless a fresh foreground job arrives to pre-empt it.
function E.Demote(job)
    if type(job) ~= "table" or job.status == "done" or job.status == "failed" or job.cancelled then return false end
    if job.lane ~= "foreground" then return false end
    if not job.co then
        removeFrom(fg, job)
        job.demoted = nil
        job.lane = "background"
        bg[#bg + 1] = job
        return true
    end
    job.demoted = true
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
-- (Trim(0) with no search queued or parked also frees the fine-search scratch tables)
function E.Trim(keep)
    keep = keep or 0
    while cacheCount > keep and evictOne() do end
    if keep <= 0 and #lead == 0 and #fg == 0 and #bg == 0 then scratch = {} end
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
    local lanes, searches = 0, 0
    for _, b in pairs(scratch) do
        lanes = lanes + 1
        for q = 1, #b do searches = searches + b[q].runs end
    end
    local nLead, nFg, nBg = #lead, #fg, #bg
    return {
        scratchLanes = lanes, scratchSearches = searches,
        cachedRegions = cacheCount, maxCachedRegions = cfg.maxCachedRegions, peakCachedRegions = stats.peak,
        decodes = stats.decodes, evictions = stats.evictions, hits = stats.hits, misses = stats.misses,
        packs = np, packBuilds = stats.packBuilds,
        queued = nLead + nFg + nBg, lead = nLead, foreground = nLead + nFg, background = nBg,
    }
end

-- forget every decoded pack, cached region, queued search and load attempt (tests, /reload-free resets)
function E.Reset()
    for i = #lead, 1, -1 do E.Cancel(lead[i]) end
    for i = #fg, 1, -1 do E.Cancel(fg[i]) end
    for i = #bg, 1, -1 do E.Cancel(bg[i]) end
    E.ClearCache()
    for _, P in pairs(packs) do
        if type(P.raw) == "table" and P.raw.coarse == true then
            P.prof, P.nprof = {}, 0
            retained[P.raw] = P
        end
    end
    packs = {}
    loadTried = {}
    scratch = {}
    cacheCount = 0
    lastStepMs, lastStepFrame = 0, nil
    for k in pairs(stats) do stats[k] = 0 end
end
