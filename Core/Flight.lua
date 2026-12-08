-------------------------------------------------------------------------------
--  Transit Core/Flight.lua - live flight tracker, flight-time learner, crooked flight curves.
--  Contract 2D (06-contracts.md). Read-only WoW hooks: TakeTaxiNode (which node, which hops) and
--  TaxiRequestEarlyLanding (aborted flights are never learned).
--
--    WS.Flight.Active(now)      -> state while UnitOnTaxi("player"), else nil
--    WS.Flight.Polyline(ids)    -> { {x, y}, ... } of the direct TaxiPaths `ids` (TransitFlightPaths), or nil
--    WS.Flight.LearnedTimes()   -> { ["fpA>fpB"] = seconds, ["fpA>fpM>fpB"] = seconds }
--                                  (learned only from chains the client confirmed hop by hop)
--    WS.Flight.On(fn)           -> fn(event, state): "takeoff", "update", "land"
--
--  SavedVariables: TransitDB.flightTimes[key] = { sec, n, at };  key = "fp<a>>fp<b>[>fp<c>...]".
--  Data/FlightPaths.lua (TransitFlightPaths) is optional: without it progress follows the clock.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local F = {}
WS.Flight = F

local floor, min, max = math.floor, math.min, math.max

local TICK = 0.25            -- s between UnitOnTaxi polls
local UPDATE_EVERY = 1       -- s between "update" events
local CALIBRATE_AFTER = 6    -- s airborne before the live speed is trusted
local PENDING_TTL = 120      -- s a TakeTaxiNode capture stays valid
local MAX_GAP = 10           -- s without a tick = frozen client / disconnect: do not learn this flight
local MIN_LEARN, MAX_LEARN = 5, 1800
local MAX_FLIGHT_KEYS = 1500
local WEIGHT_CAP = 8         -- learned time = running mean over at most the last 8 flights

local listeners = {}
local active                 -- the flight in progress
local pending                -- TakeTaxiNode capture waiting for the takeoff
local slotNode               -- [slotIndex] = { id, current }, from the open taxi map
local sawGround = false
local hooked = {}
local lastTick, lastBeat = nil, 0

local function now() return (WS.State and WS.State.Now()) or (GetTime and GetTime() or 0) end
local function num(v) return WS.Num and WS.Num(v) or nil end

local function db(createFT)
    local store = (WS.State and WS.State.DB()) or TransitDB
    if type(store) ~= "table" then TransitDB = {}; store = TransitDB end
    if createFT and type(store.flightTimes) ~= "table" then store.flightTimes = {} end
    return store
end

local function emit(event, state)
    for i = 1, #listeners do pcall(listeners[i], event, state) end
end
function F.On(fn) if type(fn) == "function" then listeners[#listeners + 1] = fn end end

-------------------------------------------------------------------------------
--  Decoded polylines (TransitFlightPaths): vertices { x, y, f } with f = 3D arc-length fraction 0..1
-------------------------------------------------------------------------------
local decoded = {}
local function ints(s)
    local out = {}
    if type(s) ~= "string" then return out end
    for v in string.gmatch(s, "-?%d+") do out[#out + 1] = tonumber(v) end
    return out
end
local function decode(pathId)
    local c = decoded[pathId]
    if c ~= nil then return c or nil end
    local p = TransitFlightPaths and TransitFlightPaths.paths and TransitFlightPaths.paths[pathId]
    if not p then decoded[pathId] = false; return nil end
    local dx, dy, ds = ints(p.dx), ints(p.dy), ints(p.ds)
    local n = min(#dx, #dy)
    if n < 2 then decoded[pathId] = false; return nil end
    local pts, x, y, s = {}, 0, 0, 0
    for i = 1, n do
        x, y, s = x + dx[i], y + dy[i], s + (ds[i] or 0)
        pts[i] = { x = x / 10, y = y / 10, f = s / 1000 }
    end
    c = { pts = pts, yards = p.yards or 0, map = p.map }
    decoded[pathId] = c
    return c
end

function F.Polyline(pathIds)
    if type(pathIds) ~= "table" or #pathIds == 0 then return nil end
    local out = {}
    for _, id in ipairs(pathIds) do
        local d = decode(id)
        if not d then return nil end
        for i, p in ipairs(d.pts) do
            local l = out[#out]
            if not (i == 1 and l and math.abs(l.x - p.x) < 1 and math.abs(l.y - p.y) < 1) then out[#out + 1] = { x = p.x, y = p.y } end
        end
    end
    if #out < 2 then return nil end
    return out
end

-- concatenated track of several paths with cumulative 3D yards: { { x, y, d }, ... }, total
local function track(pathIds)
    local out, off = {}, 0
    for _, id in ipairs(pathIds or {}) do
        local d = decode(id)
        if not d then return nil end
        for i, p in ipairs(d.pts) do
            local pt = { x = p.x, y = p.y, d = off + p.f * d.yards }
            local l = out[#out]
            if not (i == 1 and l) then out[#out + 1] = pt end
        end
        off = off + d.yards
    end
    if #out < 2 or off <= 0 then return nil end
    return out, off
end

-- project (x, y) onto the track from segment `from` on; -> yards flown along the 3D path, segment index
local function project(tr, x, y, from)
    local bestD, bestAt, bestSeg = nil, 0, from
    for i = from, #tr - 1 do
        local a, b = tr[i], tr[i + 1]
        local sx, sy = b.x - a.x, b.y - a.y
        local len2 = sx * sx + sy * sy
        local t = 0
        if len2 > 0 then t = ((x - a.x) * sx + (y - a.y) * sy) / len2; t = max(0, min(1, t)) end
        local px, py = a.x + t * sx, a.y + t * sy
        local d2 = (x - px) ^ 2 + (y - py) ^ 2
        if not bestD or d2 < bestD then bestD, bestAt, bestSeg = d2, a.d + t * (b.d - a.d), i end
    end
    return bestAt, bestSeg
end

-------------------------------------------------------------------------------
--  Learned times (cached flat { [key] = sec } table, zero-alloc on BuildCtx)
-------------------------------------------------------------------------------
local learnedCache, learnedSrcDB, learnedSrcFT, learnedSchema, learnedCount = nil, nil, nil, nil, 0

local function validSec(v)
    local s = num(v)
    if s and s >= MIN_LEARN and s <= MAX_LEARN then return s end
    return nil
end

function F.InvalidateCache()
    learnedCache, learnedSrcDB, learnedSrcFT, learnedSchema, learnedCount = nil, nil, nil, nil, 0
end

local function rebuildLearned(store, ft)
    local total = 0
    for _ in pairs(ft) do total = total + 1 end
    if total > MAX_FLIGHT_KEYS then
        local validList = {}
        for k, v in pairs(ft) do
            if type(k) == "string" and not WS.IsSecret(k) and type(v) == "table" and validSec(v.sec) then
                validList[#validList + 1] = { key = k, at = num(v.at) or 0 }
            else
                ft[k] = nil
            end
        end
        if #validList > MAX_FLIGHT_KEYS then
            table.sort(validList, function(a, b)
                if a.at ~= b.at then return a.at < b.at end
                return a.key < b.key
            end)
            local dropCount = #validList - MAX_FLIGHT_KEYS
            for i = 1, dropCount do
                ft[validList[i].key] = nil
            end
        end
    end

    local out = learnedCache or {}
    for k in pairs(out) do out[k] = nil end
    local count = 0
    for k, v in pairs(ft) do
        if type(k) == "string" and not WS.IsSecret(k) and type(v) == "table" then
            local s = validSec(v.sec)
            if s then out[k] = s; count = count + 1 end
        end
    end
    learnedCache = out
    learnedSrcDB = store
    learnedSrcFT = ft
    learnedSchema = store.schema
    learnedCount = count
    return out
end

function F.LearnedTimes()
    local store = db(false)
    local ft = type(store.flightTimes) == "table" and store.flightTimes or nil
    if not ft then
        if not learnedCache then
            learnedCache = {}
        elseif learnedCount > 0 or next(learnedCache) ~= nil then
            for k in pairs(learnedCache) do learnedCache[k] = nil end
        end
        learnedCount = 0
        learnedSrcDB, learnedSrcFT, learnedSchema = store, nil, store.schema
        return learnedCache
    end
    if learnedCache and learnedSrcDB == store and learnedSrcFT == ft and learnedSchema == store.schema then
        local total, valid, ok = 0, 0, true
        for k, v in pairs(ft) do
            total = total + 1
            if total > MAX_FLIGHT_KEYS then ok = false; break end
            if type(k) == "string" and not WS.IsSecret(k) and type(v) == "table" then
                local s = validSec(v.sec)
                if s then
                    valid = valid + 1
                    if learnedCache[k] ~= s then ok = false; break end
                end
            end
        end
        if ok and valid == learnedCount then
            local cCount = 0
            for _ in pairs(learnedCache) do
                cCount = cCount + 1
                if cCount > valid then ok = false; break end
            end
            if ok and cCount == valid then return learnedCache end
        end
    end
    return rebuildLearned(store, ft)
end

local function learn(key, sec)
    sec = validSec(sec)
    if not sec or type(key) ~= "string" or WS.IsSecret(key) or key == "" then return end
    local store = db(true)
    local lt = F.LearnedTimes()
    local ft = store.flightTimes
    local hadPrev = lt[key] ~= nil
    local e = ft[key]
    local prevSec = type(e) == "table" and validSec(e.sec) or nil
    local prevN = type(e) == "table" and num(e.n) or 0
    if not prevSec or prevN < 0 then
        e = { sec = sec, n = 0 }
        ft[key] = e
        prevN = 0
    end
    local n = floor(prevN) + 1
    e.sec = e.sec + (sec - e.sec) / min(n, WEIGHT_CAP)
    e.sec = floor(e.sec * 10 + 0.5) / 10
    e.n = n
    local tNow = (WS.State and num(WS.State.Now())) or nil
    e.at = tNow and floor(tNow) or 0
    local cleanSec = validSec(e.sec)
    if cleanSec then
        lt[key] = cleanSec
        if not hadPrev then
            learnedCount = learnedCount + 1
            if learnedCount > MAX_FLIGHT_KEYS then rebuildLearned(store, ft) end
        end
    else
        ft[key] = nil
        if hadPrev then lt[key] = nil; learnedCount = learnedCount - 1 end
    end
end

-------------------------------------------------------------------------------
--  Capture: TAXIMAP_OPENED (slot -> node) and the TakeTaxiNode / TaxiRequestEarlyLanding hooks
-------------------------------------------------------------------------------
local flightIndex            -- "fpA>fpB" -> direct flight in TransitGraph.flights
local function flightOf(a, b)
    if not flightIndex then
        flightIndex = {}
        for _, f in ipairs((TransitGraph and TransitGraph.flights) or {}) do
            local k = f.from .. ">" .. f.to
            if not flightIndex[k] then flightIndex[k] = f end
        end
    end
    return flightIndex[a .. ">" .. b]
end
local function hubOfNode(id)
    for _, h in ipairs((TransitGraph and TransitGraph.hubs) or {}) do
        if h.kind == "fp" and h.taxiNode == id then return h end
    end
end
local function nodeName(id)
    local h = hubOfNode(id)
    return h and h.name or ("flight path " .. tostring(id))
end

function F.CaptureMap()
    slotNode = {}
    if not (C_TaxiMap and C_TaxiMap.GetAllTaxiNodes) then return end
    local taxiMap
    if GetTaxiMapID then
        local ok, id = WS.Quiet("GetTaxiMapID", GetTaxiMapID)
        if ok and num(id) then taxiMap = id end
    end
    if not taxiMap then return end
    local ok, nodes = WS.Quiet("C_TaxiMap.GetAllTaxiNodes", C_TaxiMap.GetAllTaxiNodes, taxiMap)
    if not (ok and type(nodes) == "table") then return end
    local curState = Enum and Enum.FlightPathState and Enum.FlightPathState.Current
    for _, n in ipairs(nodes) do
        local id, slot = num(n.nodeID), num(n.slotIndex)
        if id then
            if slot then slotNode[slot] = id end
            if n.state ~= nil and n.state == curState then slotNode.current = id end
        end
    end
end

-- Blizzard's chain for the clicked slot: { originNode, hop1 node, ..., destNode }, confirmed.
-- confirmed: the hops came from GetNumRoutes / TaxiGetNodeSlot. Otherwise the chain is a bare
-- { origin, dest } guess that may hide stopovers: it is shown, never learned.
local function chainFor(slot)
    local dest = slotNode and slotNode[slot]
    local origin = slotNode and slotNode.current
    if not dest then return nil end
    local chain, confirmed = {}, false
    if type(GetNumRoutes) == "function" and type(TaxiGetNodeSlot) == "function" then
        local ok, n = WS.Quiet("GetNumRoutes", GetNumRoutes, slot)
        n = ok and num(n) or 0
        for i = 1, n do
            local okS, s = WS.Quiet("TaxiGetNodeSlot", TaxiGetNodeSlot, slot, i, true)
            local okD, d = WS.Quiet("TaxiGetNodeSlot", TaxiGetNodeSlot, slot, i, false)
            local sId, dId = okS and slotNode[s], okD and slotNode[d]
            if not (sId and dId) then chain = {}; break end
            if i == 1 then chain[1] = sId end
            chain[#chain + 1] = dId
        end
        confirmed = #chain >= 2
    end
    if #chain < 2 then chain, confirmed = { origin, dest }, false end
    if not chain[1] or chain[#chain] ~= dest then return nil end
    return chain, confirmed
end

-- seconds of a chain of nodes: the learned chain time, else the sum of per hop learned / DB2
-- times (nil when any hop has neither), learned, pathIds
local function plannedSeconds(chain)
    local ids = {}
    for i, n in ipairs(chain) do ids[i] = "fp" .. n end
    local lt = F.LearnedTimes()
    local total, pathIds = 0, {}
    for i = 1, #ids - 1 do
        local f = flightOf(ids[i], ids[i + 1])
        local lSec = lt[ids[i] .. ">" .. ids[i + 1]]
        local fSec = f and num(f.seconds) or nil
        if lSec then total = total + lSec
        elseif fSec and fSec > 0 then total = total + fSec
        else total = nil end
        pathIds[i] = f and f.pathId or false
        if not total then break end
    end
    if pathIds and #pathIds < #ids - 1 then pathIds = nil end
    if pathIds then for i = 1, #pathIds do if not pathIds[i] then pathIds = nil; break end end end
    local wholeSec = lt[table.concat(ids, ">")]
    if wholeSec then return wholeSec, true, pathIds end
    if not total or total <= 0 then return nil, false, pathIds end
    return total, false, pathIds
end

function F.OnTakeTaxiNode(slot)
    slot = num(slot)
    if not slot then return end
    local chain, confirmed = chainFor(slot)
    if not chain then pending = nil; return end
    local secs, learned, pathIds = plannedSeconds(chain)
    pending = { chain = chain, confirmed = confirmed, at = now(), seconds = secs, learned = learned, hops = pathIds }
end
function F.OnEarlyLanding()
    if active then active.aborted = true end
    if pending then pending.aborted = true end
end

local function installHooks()
    if not hooksecurefunc then return end
    if not hooked.take and type(TakeTaxiNode) == "function" then
        hooked.take = pcall(hooksecurefunc, "TakeTaxiNode", function(slot) F.OnTakeTaxiNode(slot) end)
    end
    if not hooked.early and type(TaxiRequestEarlyLanding) == "function" then
        hooked.early = pcall(hooksecurefunc, "TaxiRequestEarlyLanding", function() F.OnEarlyLanding() end)
    end
end

-------------------------------------------------------------------------------
--  The flight in progress
-------------------------------------------------------------------------------
local function onTaxi()
    if type(UnitOnTaxi) ~= "function" then return false end
    local ok, v = WS.Quiet("UnitOnTaxi", UnitOnTaxi, "player")
    if not ok or WS.IsSecret(v) then return nil end
    return v and true or false
end

local function newFlight(t, valid)
    local p = pending
    pending = nil
    if p and (t - p.at > PENDING_TTL or p.aborted) then p = nil end
    local f = { startedAt = t, calibrated = false, tracked = valid and p ~= nil, aborted = false }
    if p then
        f.chain = p.chain
        f.confirmed = p.confirmed and true or false
        f.originNode, f.destNode = p.chain[1], p.chain[#p.chain]
        f.originName, f.destName = nodeName(f.originNode), nodeName(f.destNode)
        f.hops = p.hops
        f.plannedSeconds = p.seconds
        f.learnedPlan = p.learned
        if p.hops then f.track, f.totalYards = track(p.hops) end
    end
    f.totalSeconds = f.plannedSeconds
    return f
end

local function position()
    if not UnitPosition then return nil end
    local x, y = UnitPosition("player")
    x, y = num(x), num(y)
    return x, y
end

local function refresh(f, t)
    f.elapsed = t - f.startedAt
    local planned = f.plannedSeconds
    local x, y = position()
    if f.track and x then
        local d, seg = project(f.track, x, y, f.seg or 1)
        d = max(d, f.flown or 0)
        f.seg, f.flown = seg, d
        if not f.anchor then f.anchor = { d = d, t = f.elapsed } end
        f.progress = min(1, d / f.totalYards)
        if f.elapsed >= CALIBRATE_AFTER and f.elapsed - f.anchor.t >= CALIBRATE_AFTER - 2 then
            local v = (d - f.anchor.d) / (f.elapsed - f.anchor.t)
            if v > 1 then f.liveSpeed, f.calibrated = v, true end
        end
    end
    if f.liveSpeed and f.totalYards then
        f.remaining = max(0, (f.totalYards - (f.flown or 0)) / f.liveSpeed)
        f.totalSeconds = f.elapsed + f.remaining
    elseif planned then
        f.totalSeconds = planned
        f.remaining = max(0, planned - f.elapsed)
        if not f.progress then f.progress = min(1, f.elapsed / planned) end
    end
end

function F.Active(t)
    if not active then return nil end
    t = t or now()
    refresh(active, t)
    return active
end

local function finish(t)
    local f = active
    active = nil
    refresh(f, t)
    local sec = num(t - f.startedAt) or 0
    f.landedAt, f.duration = t, sec
    local ok = f.tracked and f.chain and f.confirmed and not f.aborted and not f.tainted and validSec(sec) ~= nil
    if ok then
        local ids = {}
        for i, n in ipairs(f.chain) do ids[i] = "fp" .. n end
        learn(table.concat(ids, ">"), sec)
        f.learned = true
    end
    f.remaining, f.progress = 0, 1
    emit("land", f)
end

-- one poll of UnitOnTaxi (driver, and tests)
function F.Tick(t)
    t = t or now()
    if lastTick and t - lastTick > MAX_GAP and active then active.tainted = true end
    lastTick = t
    local on = onTaxi()
    if on == nil then return end
    if on and not active then
        active = newFlight(t, sawGround)
        refresh(active, t)
        lastBeat = t
        emit("takeoff", active)
    elseif active and not on then
        finish(t)
    elseif active and on then
        refresh(active, t)
        if t - lastBeat >= UPDATE_EVERY then lastBeat = t; emit("update", active) end
    end
    if not on then sawGround = true end
end

-- reloads, loading screens and disconnects: the measured time is no longer the real flight time
function F.Taint() if active then active.tainted = true end; sawGround = false end

-------------------------------------------------------------------------------
--  Driver: events, and a UnitOnTaxi poll every TICK (WS.Every, Core/State.lua)
-------------------------------------------------------------------------------
local frame = CreateFrame and CreateFrame("Frame")
if frame then
    for _, e in ipairs({ "PLAYER_LOGIN", "TAXIMAP_OPENED", "PLAYER_ENTERING_WORLD" }) do pcall(frame.RegisterEvent, frame, e) end
    frame:SetScript("OnEvent", function(_, event)
        if event == "TAXIMAP_OPENED" then
            F.CaptureMap()
            installHooks()
        elseif event == "PLAYER_LOGIN" then
            installHooks()
        elseif event == "PLAYER_ENTERING_WORLD" then
            F.Taint()
        end
    end)
end
if WS.Every then WS.Every(TICK, "Flight.Tick", function() F.Tick() end) end
