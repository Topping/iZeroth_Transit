#!/usr/bin/env lua5.1
-------------------------------------------------------------------------------
--  Transit tools/bench-lua51.lua - deterministic native C Lua 5.1 CPU & RAM
--  benchmark on real bundled data (Nav packs EK / Kalimdor / Zephras,
--  Data/Graph.lua, Data/Routes.lua, Data/FlightPaths.lua, Data/SelfTest.lua).
--
--  Usage:
--    lua5.1 tools/bench-lua51.lua
--    lua5.1 tools/bench-lua51.lua --core-dir /tmp/head_core
-------------------------------------------------------------------------------

local floor, sqrt, max, min = math.floor, math.sqrt, math.max, math.min
local clock = os.clock

-------------------------------------------------------------------------------
--  CLI flags & relative root resolution (zero hardcoded absolute paths)
-------------------------------------------------------------------------------
local coreRoot = nil
local label = "working-tree"
do
    local i = 1
    while arg and i <= #arg do
        if arg[i] == "--core-dir" and arg[i + 1] then
            coreRoot = arg[i + 1]
            i = i + 2
        elseif arg[i] == "--label" and arg[i + 1] then
            label = arg[i + 1]
            i = i + 2
        else
            i = i + 1
        end
    end
end

local function detectRoot()
    local f = io.open("iZeroth_Transit.toc", "r")
    if f then f:close(); return "." end
    local script = arg and arg[0] or ""
    local dir = string.match(script, "^(.*)[/\\][^/\\]+$")
    if dir and dir ~= "" then
        local cand = dir .. "/.."
        local f2 = io.open(cand .. "/iZeroth_Transit.toc", "r")
        if f2 then f2:close(); return cand end
    end
    error("Run from the iZeroth_Transit repository root: lua5.1 tools/bench-lua51.lua")
end

local ROOT = detectRoot()
local CORE_DIR = coreRoot or ROOT

local function corePath(rel)
    return CORE_DIR .. "/" .. rel
end
local function dataPath(rel)
    return ROOT .. "/" .. rel
end

-------------------------------------------------------------------------------
--  Pre-index zlib blobs from bundled nav packs into a temporary binary file
--  so C_EncodingUtil.DecompressString reads raw inflated bytes via fseek/fread
--  with zero uncompressed Lua heap residency before NavEngine requests them.
-------------------------------------------------------------------------------
local tmpPrefix = string.format("/tmp/izt_lua51_bench_%d_%d", os.time(), floor(clock() * 1e6))
local tmpBin = tmpPrefix .. ".bin"
local tmpIdx = tmpPrefix .. ".idx"

local function buildZlibCache()
    local py = [[
import base64, glob, os, re, sys, zlib
root, out_bin, out_idx = sys.argv[1], sys.argv[2], sys.argv[3]
pat = re.compile(rb'"([A-Za-z0-9+/=]{20,})"')
seen = {}
with open(out_bin, "wb") as bf, open(out_idx, "w") as ix:
    off = 0
    for sub in ("iZeroth_Transit_Nav_EK", "iZeroth_Transit_Nav_Kalimdor", "iZeroth_Transit_Nav_Zephras"):
        for path in sorted(glob.glob(os.path.join(root, sub, "*.lua"))):
            data = open(path, "rb").read()
            for m in pat.finditer(data):
                s = m.group(1)
                key = f"{len(s)}:{s[:16].decode('ascii')}:{s[-16:].decode('ascii')}"
                if key in seen:
                    continue
                try:
                    raw = base64.b64decode(s)
                    try:
                        inf = zlib.decompress(raw)
                    except zlib.error:
                        inf = zlib.decompress(raw, -15)
                except Exception:
                    continue
                seen[key] = True
                bf.write(inf)
                ix.write(f"{key}\t{off}\t{len(inf)}\n")
                off += len(inf)
]]
    local pyFile = tmpPrefix .. ".py"
    local pf = assert(io.open(pyFile, "w"))
    pf:write(py)
    pf:close()
    local cmd = string.format("python3 %q %q %q %q", pyFile, ROOT, tmpBin, tmpIdx)
    local rc = os.execute(cmd)
    os.remove(pyFile)
    assert(rc == 0 or rc == true, "python3 zlib pre-decode helper failed")

    local index = {}
    local count = 0
    local idxF = assert(io.open(tmpIdx, "r"))
    for line in idxF:lines() do
        local k, o, l = string.match(line, "^([^\t]+)\t(%d+)\t(%d+)$")
        if k then
            count = count + 1
            index[k] = { tonumber(o), tonumber(l) }
        end
    end
    idxF:close()
    os.remove(tmpIdx)
    local binF = assert(io.open(tmpBin, "rb"))
    os.remove(tmpBin) -- POSIX unlink-while-open: kernel frees inode automatically on close/exit
    return binF, index, count
end

local cacheFp, zlibIndex, indexedBlobs = buildZlibCache()

local function cleanup()
    if cacheFp then cacheFp:close(); cacheFp = nil end
    os.remove(tmpBin)
    os.remove(tmpIdx)
end

-------------------------------------------------------------------------------
--  Lightweight WoW + C_EncodingUtil runtime shim
-------------------------------------------------------------------------------
local mockTime = 1000.0
local mockServerBase = 1700000000
local mockMap, mockPx, mockPy = 1, 1633.1, -4439.4
local mockTaxi = false

function issecretvalue() return false end
function GetTime() return mockTime end
function GetServerTime() return mockServerBase + floor(mockTime) end
function debugprofilestop() return clock() * 1000 end
function UnitPosition(u)
    if u ~= "player" or not mockMap then return nil end
    return mockPx, mockPy, 0, mockMap
end
function UnitFactionGroup() return "Horde", "Horde" end
function UnitClass() return "Warrior", "WARRIOR", 1 end
function UnitName() return "Benchmarker" end
function GetRealmName() return "BenchRealm" end
function UnitIsGhost() return false end
function UnitOnTaxi() return mockTaxi end
function IsMounted() return false end
function IsSwimming() return false end
function IsFlying() return false end
function IsOutdoors() return true end
function InCombatLockdown() return false end
function GetShapeshiftForm() return 0 end
function GetUnitSpeed() return 0, 7, 4.5, 4.7 end
function GetBindLocation() return "Orgrimmar" end
function GetItemCount() return 1 end
function hooksecurefunc() end

local noop = function() end
local frameMeta = {
    __index = function(_, k)
        if k == "IsShown" then return function(s) return s.__shown ~= false end end
        if k == "Show" then return function(s) s.__shown = true end end
        if k == "Hide" then return function(s) s.__shown = false end end
        if k == "SetShown" then return function(s, v) s.__shown = v and true or false end end
        return noop
    end
}
function CreateFrame()
    return setmetatable({ __shown = true }, frameMeta)
end
UIParent = CreateFrame()
DEFAULT_CHAT_FRAME = { AddMessage = noop }
SlashCmdList = {}

Enum = {
    CompressionMethod = { Deflate = 0, Zlib = 1 },
    FlightPathState = { Current = 0, Reachable = 1, Unreachable = 2 },
}

C_ChatInfo = {
    RegisterAddonMessagePrefix = function() return true end,
    SendAddonMessage = function() return 0 end,
}

C_EncodingUtil = {
    DecodeBase64 = function(str)
        if type(str) ~= "string" then return nil end
        local key = #str .. ":" .. string.sub(str, 1, 16) .. ":" .. string.sub(str, -16)
        if zlibIndex[key] then
            return "__ZIDX__:" .. key
        end
        return nil
    end,
    DecompressString = function(bin)
        if type(bin) ~= "string" then return nil end
        local key = string.match(bin, "^__ZIDX__:(.+)$")
        local entry = key and zlibIndex[key]
        if not entry then return nil end
        cacheFp:seek("set", entry[1])
        return cacheFp:read(entry[2])
    end,
}

-------------------------------------------------------------------------------
--  Statistics helpers
-------------------------------------------------------------------------------
local function fullGC()
    collectgarbage("collect")
    collectgarbage("collect")
    return collectgarbage("count")
end

local function percentile(sorted, p)
    local n = #sorted
    if n == 0 then return 0 end
    local idx = floor((n - 1) * p + 1.5)
    if idx < 1 then idx = 1 elseif idx > n then idx = n end
    return sorted[idx]
end

local function summarizeMs(samples)
    local cp = {}
    local sum = 0
    for i = 1, #samples do
        cp[i] = samples[i]
        sum = sum + samples[i]
    end
    table.sort(cp)
    return {
        n = #cp,
        total = sum,
        mean = (#cp > 0) and (sum / #cp) or 0,
        p50 = percentile(cp, 0.50),
        p95 = percentile(cp, 0.95),
        max = cp[#cp] or 0,
    }
end

local function readTocFiles(dir, tocName)
    local out = {}
    local f = assert(io.open(dir .. "/" .. tocName, "r"))
    for line in f:lines() do
        line = string.gsub(line, "\r$", "")
        line = string.gsub(line, "^%s*(.-)%s*$", "%1")
        if line ~= "" and string.sub(line, 1, 1) ~= "#" then
            line = string.gsub(line, "\\", "/")
            if string.match(line, "%.lua$") then
                out[#out + 1] = dir .. "/" .. line
            end
        end
    end
    f:close()
    return out
end

-------------------------------------------------------------------------------
--  Load Core + Data modules
-------------------------------------------------------------------------------
Transit = {}
TransitDB = {}
TransitNavPacks = {}

local memBaseKB = fullGC()

dofile(dataPath("Data/Graph.lua"))
dofile(dataPath("Data/Zones.lua"))
dofile(dataPath("Data/SelfTest.lua"))
dofile(dataPath("Data/Routes.lua"))
dofile(dataPath("Data/FlightPaths.lua"))

dofile(corePath("Core/Heap.lua"))
dofile(corePath("Core/Ground.lua"))
dofile(corePath("Core/Router.lua"))
dofile(corePath("Core/State.lua"))
dofile(corePath("Core/ClockSync.lua"))
dofile(corePath("Core/Clock.lua"))
dofile(corePath("Core/NavEngine.lua"))
dofile(corePath("Core/Terrain.lua"))
dofile(corePath("Core/Jobs.lua"))
dofile(corePath("Core/Flight.lua"))

local memCoreDataKB = fullGC()

-- Load all three bundled nav packs (EK, Kalimdor, Zephras)
local packLoadT0 = clock()
for _, sub in ipairs({
    { dir = dataPath("iZeroth_Transit_Nav_EK"),       toc = "iZeroth_Transit_Nav_EK.toc" },
    { dir = dataPath("iZeroth_Transit_Nav_Kalimdor"), toc = "iZeroth_Transit_Nav_Kalimdor.toc" },
    { dir = dataPath("iZeroth_Transit_Nav_Zephras"),  toc = "iZeroth_Transit_Nav_Zephras.toc" },
}) do
    local files = readTocFiles(sub.dir, sub.toc)
    for i = 1, #files do dofile(files[i]) end
end
local packLoadMs = (clock() - packLoadT0) * 1000
local memPacksRawKB = fullGC()

local NE = Transit.NavEngine
local Router = Transit.Router
local Clock = Transit.Clock

-------------------------------------------------------------------------------
--  Helper runners for synchronous NavEngine execution
-------------------------------------------------------------------------------
local function runNavFind(map, a, b, opts)
    local gotPts, gotCost, gotYards
    local t0 = clock()
    NE.Find(map, a, b, function(pts, cost, job)
        gotPts, gotCost, gotYards = pts, cost, job and job.yards
    end, opts)
    while NE.Step(1e6) do end
    local ms = (clock() - t0) * 1000
    assert(type(gotPts) == "table" and #gotPts >= 2,
        string.format("NavEngine.Find failed on map %d: %s", map, tostring(gotCost)))
    return ms, gotCost, gotYards, #gotPts
end

local function runNavFindMany(map, pt, targets, opts, rev)
    local gotCosts, gotReason, gotYards
    local t0 = clock()
    NE.FindMany(map, pt, targets, function(costs, reason, job)
        gotCosts, gotReason, gotYards = costs, reason, job and job.yards
    end, opts, rev)
    while NE.Step(1e6) do end
    local ms = (clock() - t0) * 1000
    assert(type(gotCosts) == "table",
        string.format("NavEngine.FindMany failed on map %d: %s", map, tostring(gotReason)))
    local reached = 0
    for i = 1, #targets do
        if gotCosts[i] then reached = reached + 1 end
    end
    return ms, reached, gotCosts, gotYards
end

-------------------------------------------------------------------------------
--  Build 30-target 4000-yd radius sets on EK (map 0) & Kalimdor (map 1)
-------------------------------------------------------------------------------
local function build30Targets(map, cx, cy, radius)
    local cands = {}
    local r2 = radius * radius
    local function addPt(x, y, tag)
        local dx, dy = x - cx, y - cy
        local d2 = dx * dx + dy * dy
        if d2 <= r2 then
            for i = 1, #cands do
                local p = cands[i]
                if (p.x - x) ^ 2 + (p.y - y) ^ 2 < 2500 then return end
            end
            cands[#cands + 1] = { x = x, y = y, d2 = d2, tag = tag }
        end
    end
    for _, h in ipairs(TransitGraph.hubs) do
        if h.map == map then addPt(h.x, h.y, h.id) end
    end
    for _, inn in ipairs(TransitGraph.inns or {}) do
        if inn.map == map then addPt(inn.x, inn.y, inn.name) end
    end
    for _, tp in ipairs(TransitGraph.teleports or {}) do
        if tp.to and tp.to.map == map then addPt(tp.to.x, tp.to.y, tp.name) end
    end
    table.sort(cands, function(a, b) return a.d2 < b.d2 end)

    -- Deterministically expand around real hubs within 4000 yd to reach exact 30 targets
    -- spread across multiple clusters in the 4000-yd radius
    local offsets = {
        { 420, 0 }, { -420, 0 }, { 0, 420 }, { 0, -420 },
        { 750, 550 }, { -750, 550 }, { 750, -550 }, { -750, -550 },
    }
    local baseN = #cands
    for oi = 1, #offsets do
        if #cands >= 30 then break end
        local ox, oy = offsets[oi][1], offsets[oi][2]
        for bi = 1, baseN do
            if #cands >= 30 then break end
            addPt(cands[bi].x + ox, cands[bi].y + oy, cands[bi].tag .. "+")
        end
    end
    while #cands > 30 do table.remove(cands) end
    assert(#cands == 30, "expected 30 targets on map " .. tostring(map) .. ", got " .. tostring(#cands))
    return cands
end

local EK_CENTER  = { x = -8868.1, y = 673.5 }    -- Stormwind Trade District
local KAL_CENTER = { x = -441.8,  y = -2596.1 }  -- Crossroads
local ekTargets30  = build30Targets(0, EK_CENTER.x, EK_CENTER.y, 4000)
local kalTargets30 = build30Targets(1, KAL_CENTER.x, KAL_CENTER.y, 4000)

-------------------------------------------------------------------------------
--  Benchmark A0: Coarse Pack Build (EK + Kalimdor + Zephras) & p.coarse RAM
-------------------------------------------------------------------------------
local coarseBuildT0 = clock()
runNavFind(0,    { x = -8868.1, y = 673.5 },   { x = -8832.8, y = 478.6 },   { profile = "Alliance" })
runNavFind(1,    { x = 1633.1,  y = -4439.4 }, { x = 1677.6,  y = -4315.7 }, { profile = "Horde" })
runNavFind(2991, { x = 1848.3,  y = 569.1 },   { x = 1952.1,  y = 1017.1 },  { profile = "Alliance" })
local coarseInitMs = (clock() - coarseBuildT0) * 1000
NE.ClearCache()
NE.Trim(0)
local memAfterPackBuildTrimKB = fullGC()

-------------------------------------------------------------------------------
--  Benchmark A1: NavEngine HPA* Find across 8 representative routes
-------------------------------------------------------------------------------
local ROUTES_8 = {
    { name = "1. Stormwind city walk",      map = 0,    a = { x = -8868.1, y = 673.5 },   b = { x = -8346.5, y = 514.0 },   opts = { profile = "Alliance" } },
    { name = "2. Elwynn -> Westfall",       map = 0,    a = { x = -9464.0, y = 62.0 },    b = { x = -10628.0, y = 1037.0 }, opts = { profile = "Alliance", mountSpeed = 1.6 } },
    { name = "3. Ironforge -> Menethil",    map = 0,    a = { x = -4841.0, y = -860.0 },  b = { x = -3793.0, y = -782.0 },  opts = { profile = "Alliance", mountSpeed = 2.0 } },
    { name = "4. Undercity -> Brill (lift)",map = 0,    a = { x = 1633.4,  y = 226.6 },   b = { x = 2248.0,  y = 240.0 },   opts = { profile = "Horde" } },
    { name = "5. Orgrimmar city walk",      map = 1,    a = { x = 1633.1,  y = -4439.4 }, b = { x = 1318.1,  y = -4658.0 }, opts = { profile = "Horde" } },
    { name = "6. Crossroads -> Ratchet",    map = 1,    a = { x = -441.8,  y = -2596.1 }, b = { x = -996.0,  y = -3826.0 }, opts = { profile = "Horde", mountSpeed = 1.6 } },
    { name = "7. Thunder Bluff lift walk",  map = 1,    a = { x = -1295.3, y = 39.7 },    b = { x = -2340.0, y = -350.0 },  opts = { profile = "Horde" } },
    { name = "8. Zephras Isle walk",        map = 2991, a = { x = 1848.3,  y = 569.1 },   b = { x = 3825.0,  y = 1468.0 },  opts = { profile = "Alliance", mountSpeed = 2.0 } },
}

-- Cold-cache 8-route pass (fresh region decodes + HPA* search)
NE.ClearCache()
NE.Trim(0)
local memBeforeFindColdKB = fullGC()
local findColdMs = {}
local findResults = {}
local findPeakKB = memBeforeFindColdKB

for i = 1, #ROUTES_8 do
    local r = ROUTES_8[i]
    local ms, cost, yards, npts = runNavFind(r.map, r.a, r.b, r.opts)
    findColdMs[i] = ms
    findResults[i] = { name = r.name, ms = ms, cost = cost, yards = yards, pts = npts }
    local curKB = collectgarbage("count")
    if curKB > findPeakKB then findPeakKB = curKB end
end
local memAfterFindColdPostGCKB = fullGC()

-- Warm-cache 8-route pass (measures steady-state HPA* CPU & GC-stopped allocation delta)
local findWarmMs = {}
local findWarmPassAllocKB = 0
do
    fullGC()
    collectgarbage("stop")
    local m0 = collectgarbage("count")
    for i = 1, #ROUTES_8 do
        local r = ROUTES_8[i]
        local ms = runNavFind(r.map, r.a, r.b, r.opts)
        findWarmMs[#findWarmMs + 1] = ms
    end
    findWarmPassAllocKB = collectgarbage("count") - m0
    local curKB = collectgarbage("count")
    if curKB > findPeakKB then findPeakKB = curKB end
    collectgarbage("restart")
end
local memAfterFindWarmPostGCKB = fullGC()

-------------------------------------------------------------------------------
--  Benchmark A2: NavEngine FindMany (30-hub 4000-yd radius scan in EK & Kal)
-------------------------------------------------------------------------------
local MANY_SCANS = {
    { name = "EK 30-hub 4000yd scan",  map = 0, pt = EK_CENTER,  targets = ekTargets30,  opts = { profile = "Alliance", mountSpeed = 2.0 }, rev = false },
    { name = "Kal 30-hub 4000yd scan", map = 1, pt = KAL_CENTER, targets = kalTargets30, opts = { profile = "Horde",    mountSpeed = 2.0 }, rev = false },
}

NE.ClearCache()
NE.Trim(0)
local memBeforeManyColdKB = fullGC()
local statsBeforeMany = NE.Stats()
local manyColdMs = {}
local manyColdDetails = {}
local manyPeakKB = memBeforeManyColdKB

for i = 1, #MANY_SCANS do
    local sc = MANY_SCANS[i]
    local st0 = NE.Stats()
    local ms, reached, costs = runNavFindMany(sc.map, sc.pt, sc.targets, sc.opts, sc.rev)
    local st1 = NE.Stats()
    manyColdMs[i] = ms
    local sumCost = 0
    for k = 1, #sc.targets do sumCost = sumCost + (costs[k] or 0) end
    manyColdDetails[i] = {
        name = sc.name, ms = ms, reached = reached, sumCost = sumCost,
        decodes = st1.decodes - st0.decodes, evictions = st1.evictions - st0.evictions,
    }
    local curKB = collectgarbage("count")
    if curKB > manyPeakKB then manyPeakKB = curKB end
end
    local statsAfterManyCold = NE.Stats()
    local memAfterManyColdPostGCKB = fullGC()
    NE.Trim(0)
    local memAfterNavTrim0KB = fullGC()

-------------------------------------------------------------------------------
--  Benchmark B: Router.Plan across all Data/SelfTest.lua cases x 20 iterations
-------------------------------------------------------------------------------
assert(type(TransitSelfTest) == "table" and #TransitSelfTest > 0, "Data/SelfTest.lua missing")

-- Warmup + verify parity on all SelfTest cases
for _, c in ipairs(TransitSelfTest) do
    local res = Router.Plan(TransitGraph, c.ctx)
    local b, e = res.best, c.expect
    local modes = b and Router.ModeSeq(b.legs) or "none"
    assert(b and math.abs(b.seconds - e.seconds) <= 1.0 and modes == e.modes,
        string.format("SelfTest %s mismatch: got %s %.3f vs %s %.3f",
            tostring(c.id), modes, b and b.seconds or -1, e.modes, e.seconds))
end

-- Exact allocated KB for 1 full SelfTest pass (collectgarbage("stop") delta)
fullGC()
collectgarbage("stop")
local rMem0 = collectgarbage("count")
for i = 1, #TransitSelfTest do
    Router.Plan(TransitGraph, TransitSelfTest[i].ctx)
end
local routerAllocPerPassKB = collectgarbage("count") - rMem0
collectgarbage("restart")
fullGC()

-- 20 timed passes over all SelfTest cases
local ROUTER_ITERS = 20
local routerPassMs = {}
local routerCaseMs = {}
for iter = 1, ROUTER_ITERS do
    local p0 = clock()
    for i = 1, #TransitSelfTest do
        local c0 = clock()
        Router.Plan(TransitGraph, TransitSelfTest[i].ctx)
        routerCaseMs[#routerCaseMs + 1] = (clock() - c0) * 1000
    end
    routerPassMs[iter] = (clock() - p0) * 1000
end

-------------------------------------------------------------------------------
--  Benchmark C: Clock.Sample 1,000 stationary ticks (collectgarbage("stop") delta)
-------------------------------------------------------------------------------
-- C1: Stationary inland (Orgrimmar Valley of Strength)
Clock.ResetRider()
mockMap, mockPx, mockPy = 1, 1633.1, -4439.4
mockTime = 2000.0
Clock.Sample(mockTime) -- initial settle tick

fullGC()
collectgarbage("stop")
local clkMem0 = collectgarbage("count")
local clkT0 = clock()
for i = 1, 1000 do
    mockTime = 2000.0 + i * 0.5
    Clock.Sample(mockTime)
end
local clockInlandMs = (clock() - clkT0) * 1000
local clockInlandAllocKB = collectgarbage("count") - clkMem0
collectgarbage("restart")

-- C2: Stationary near an uncalibrated dock (Ratchet dock, map 1)
Clock.ResetRider()
mockMap, mockPx, mockPy = 1, -996.0, -3826.0
mockTime = 4000.0
Clock.Sample(mockTime) -- initial arrival tick

fullGC()
collectgarbage("stop")
local clkDockMem0 = collectgarbage("count")
local clkDockT0 = clock()
for i = 1, 1000 do
    mockTime = 4000.0 + i * 0.5
    Clock.Sample(mockTime)
end
local clockDockMs = (clock() - clkDockT0) * 1000
local clockDockAllocKB = collectgarbage("count") - clkDockMem0
collectgarbage("restart")
fullGC()

cleanup()

-------------------------------------------------------------------------------
--  Report
-------------------------------------------------------------------------------
local findColdStat = summarizeMs(findColdMs)
local findWarmStat = summarizeMs(findWarmMs)
local manyColdStat = summarizeMs(manyColdMs)
local rPassStat    = summarizeMs(routerPassMs)
local rCaseStat    = summarizeMs(routerCaseMs)

print(string.format("=== iZeroth_Transit Native Lua 5.1 Benchmark [%s] ===", label))
print(string.format("Indexed zlib blobs: %d | Nav pack Lua load: %.2f ms", indexedBlobs, packLoadMs))
print("")
print("-- Memory Footprint (collectgarbage('count') post-GC) --")
print(string.format("  Empty VM + shim:                  %8.1f KB (%5.2f MB)", memBaseKB, memBaseKB / 1024))
print(string.format("  + Data/* + Core/* loaded:         %8.1f KB (%5.2f MB)", memCoreDataKB, memCoreDataKB / 1024))
print(string.format("  + EK + Kal + Zep raw packs:       %8.1f KB (%5.2f MB)", memPacksRawKB, memPacksRawKB / 1024))
print(string.format("  + All 3 coarse built + Trim(0):   %8.1f KB (%5.2f MB)  [init %.2f ms, delta vs raw: %+.1f KB]",
    memAfterPackBuildTrimKB, memAfterPackBuildTrimKB / 1024, coarseInitMs, memAfterPackBuildTrimKB - memPacksRawKB))
print("")
print("-- (a1) NavEngine.Find (8 representative routes across EK, Kalimdor, Zephras) --")
for i = 1, #findResults do
    local r = findResults[i]
    print(string.format("  %-30s  cold %6.2f ms | cost %7.1f | %6.1f yd | %3d pts",
        r.name, r.ms, r.cost, r.yards, r.pts))
end
print(string.format("  Cold (8 routes):   mean %6.2f ms | p95 %6.2f ms | total %6.2f ms | peak %8.1f KB | post-GC %8.1f KB",
    findColdStat.mean, findColdStat.p95, findColdStat.total, findPeakKB, memAfterFindColdPostGCKB))
print(string.format("  Warm (8 routes):   mean %6.2f ms | p95 %6.2f ms | total %6.2f ms | alloc/8-pass %6.1f KB | post-GC %8.1f KB",
    findWarmStat.mean, findWarmStat.p95, findWarmStat.total, findWarmPassAllocKB, memAfterFindWarmPostGCKB))
print("")
print("-- (a2) NavEngine.FindMany (30-hub 4000-yd radius scan in EK & Kalimdor) --")
for i = 1, #manyColdDetails do
    local d = manyColdDetails[i]
    print(string.format("  %-30s  cold %6.2f ms | reached %2d/30 | decodes %2d | evictions %2d | sumCost %.1f",
        d.name, d.ms, d.reached, d.decodes, d.evictions, d.sumCost))
end
print(string.format("  Cold (2 scans):    mean %6.2f ms | p95 %6.2f ms | total %6.2f ms | peak %8.1f KB | post-GC %8.1f KB | post-Trim(0) %8.1f KB (decodes %d, evict %d)",
    manyColdStat.mean, manyColdStat.p95, manyColdStat.total, manyPeakKB, memAfterManyColdPostGCKB, memAfterNavTrim0KB,
    statsAfterManyCold.decodes - statsBeforeMany.decodes, statsAfterManyCold.evictions - statsBeforeMany.evictions))
print("")
print(string.format("-- (b) Router.Plan (%d Data/SelfTest.lua cases x %d iterations = %d plans) --",
    #TransitSelfTest, ROUTER_ITERS, #TransitSelfTest * ROUTER_ITERS))
print(string.format("  Per pass (%d cases): mean %6.2f ms | p95 %6.2f ms | total %6.2f ms | alloc/pass (GC-stopped) %7.1f KB",
    #TransitSelfTest, rPassStat.mean, rPassStat.p95, rPassStat.total, routerAllocPerPassKB))
print(string.format("  Per case:            mean %6.3f ms | p95 %6.3f ms", rCaseStat.mean, rCaseStat.p95))
print("")
print("-- (c) Clock.Sample (1,000 stationary ticks, GC-stopped allocation delta) --")
print(string.format("  Inland (Orgrimmar, 1000 ticks):   CPU %6.2f ms | allocated %7.2f KB (%.1f B/tick)",
    clockInlandMs, clockInlandAllocKB, clockInlandAllocKB * 1024 / 1000))
print(string.format("  At dock (Ratchet, 1000 ticks):    CPU %6.2f ms | allocated %7.2f KB (%.1f B/tick)",
    clockDockMs, clockDockAllocKB, clockDockAllocKB * 1024 / 1000))
