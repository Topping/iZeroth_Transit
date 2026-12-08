-------------------------------------------------------------------------------
--  Transit Core/Clock.lua - clean-room transport timing & schedule engine.
--
--  Consumes Contract 2A TransitRoutes (schema == 2) joined with
--  TransitGraph.transports / hubs. Estimates per-route loop epochs via 3 layers:
--    Layer 1: Aboard detection via bounding-box-filtered UnitPosition sliding
--             window (position + velocity fit), persisted in
--             TransitDB.clocks[realm][routeKey], plus twin route derivation.
--    Layer 2: Peer synchronization delegated to Core/ClockSync.lua ACL.
--    Layer 3: Unobserved fallback (estimated = true, P / 2 expected wait).
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local C = {}
WS.Clock = C

local State = WS.State
local floor, abs, sqrt, max, min, huge = math.floor, math.abs, math.sqrt, math.max, math.min, math.huge

-------------------------------------------------------------------------------
--  Constants
-------------------------------------------------------------------------------
local DRIFT_PER_LOOP = 0.0005      -- uncertainty growth (s) per elapsed loop
local MAX_AGE = 7 * 86400          -- expire observations older than 7 days
local FUTURE_SKEW_MAX = 60         -- reject observations > 60 s in the future
local RIDE_GRACE_SEC = 3600        -- local ride outranks peer for at least 1 h

-- Layer 1 aboard-detection parameters
local SAMPLE_INTERVAL = 1.0        -- seconds between UnitPosition samples
local BBOX_PAD = 45                -- yards padding around route bounding boxes
local WIN_MAX = 12                 -- max samples in sliding window
local WIN_MIN_SAMPLES = 5          -- min samples before fitting
local WIN_MIN_SPAN = 4.0           -- min time span (s) across window
local WIN_MIN_MOVE = 15.0          -- min same-map displacement (yd) across window
local WIN_MIN_MOVING_PAIRS = 3     -- min consecutive moving sample pairs
local WIN_MAX_GAP = 30.0           -- reset window if sample gap exceeds this
local MAX_DECK_RADIUS = 50.0       -- coarse pre-filter radius around vessel center
local FIT_MAX_POS_RMS = 40.0       -- max position RMS (yd) for valid aboard fit
local FIT_MAX_VEL_RMS = 6.0        -- max velocity RMS (yd/s)
local FIT_MAX_REL_RMS = 15.0       -- max relative-offset RMS (yd)
local FIT_MIN_VESSEL_SPEED = 2.0   -- vessel must be moving (not docked)
local FIT_MIN_COSINE = 0.7         -- player velocity must align with vessel velocity
local FIT_VEL_WEIGHT = 3.0         -- velocity residual weight in fit cost
local FIT_REL_WEIGHT = 2.0         -- offset-consistency weight in fit cost
local RIDE_REFIT_MIN_GAP = 10.0    -- throttle redundant identical ride commits

local DOCK_NEAR = 60.0             -- yd: standing at a dock (ask peers about its uncalibrated routes)

-- Accuracy floors (s), the one table for every source. Stored sources: ride (our own),
-- peer (heard from another player), twin (derived from the twin route). Heard on the wire,
-- by the sender's own source char: R (their ride), P (a peer reading relayed), T (their twin),
-- X (an external read-only feed, phase-mapped).
local MIN_ACC = {
    ride = 0.2, peer = 1.0, twin = 1.5,
    R = 1.0, P = 1.2, T = 1.5, X = 1.5,
}
local DEFAULT_WIRE_MIN_ACC = 1.2

-- accuracy floor (s) for a source name or wire source char
function C.MinAcc(src)
    return MIN_ACC[src] or DEFAULT_WIRE_MIN_ACC
end

-------------------------------------------------------------------------------
--  Math & helpers
-------------------------------------------------------------------------------
local num = WS.Num                 -- finite plain numbers only (Core/State.lua)

local function isFinite(v)
    return num(v) ~= nil
end

local function nowSec()
    if State and State.Now then return State.Now() end
    return GetTime and GetTime() or 0
end

local function wrapPhase(a, p)
    local r = a % p
    if r < 0 then r = r + p end
    if r >= p then r = 0 end
    return r
end

local function signedPhaseDiff(a, b, p)
    local d = wrapPhase(a - b + p * 0.5, p) - p * 0.5
    return d
end

local function round2(v)
    return floor(v * 100 + 0.5) / 100
end

local function cleanPlaceName(s)
    if type(s) ~= "string" then return "?" end
    local head = string.match(s, "^([^%(]+)")
    if head then
        head = string.gsub(head, "^%s*(.-)%s*$", "%1")
        if head ~= "" then return head end
    end
    return s
end

local function shortDockName(s)
    local cleaned = cleanPlaceName(s)
    local head = string.match(cleaned, "^([^,]+)")
    if head then
        head = string.gsub(head, "^%s*(.-)%s*$", "%1")
        if head ~= "" then return head end
    end
    return cleaned
end

local function buildRouteLabel(docks, fallback)
    if type(docks) == "table" and #docks >= 2 then
        local parts = {}
        for i = 1, #docks do
            parts[i] = shortDockName(docks[i].place)
        end
        return table.concat(parts, " - ")
    end
    return tostring(fallback or "?")
end

local function normalizeSource(src)
    if src == "ride" then return "ride" end
    if src == "twin" then return "twin" end
    if src == "peer" or src == "share" then return "peer" end
    return "peer"
end

local function realmKey()
    local ok, r = WS.Quiet("GetRealmName", GetRealmName)
    if ok and type(r) == "string" and not WS.IsSecret(r) and r ~= "" then return r end
    return "default"
end

local function clockStore()
    local db = State.DB()
    if type(db.clocks) ~= "table" then db.clocks = {} end
    local rk = realmKey()
    if type(db.clocks[rk]) ~= "table" then db.clocks[rk] = {} end
    return db.clocks[rk]
end

local function effAcc(entry, route, now)
    local age = now - (entry.at or now)
    if age < 0 then age = 0 end
    return (entry.acc or 0) + (age / route.period) * DRIFT_PER_LOOP
end

local function isEntryValid(entry, route, now)
    if type(entry) ~= "table" then return false end
    if not isFinite(entry.epoch) or not isFinite(entry.acc) or not isFinite(entry.at) then return false end
    if entry.at > now + FUTURE_SKEW_MAX then return false end
    if now - entry.at > MAX_AGE then return false end
    local a = effAcc(entry, route, now)
    if a >= route.period * 0.25 then return false end
    return true, a
end

-------------------------------------------------------------------------------
--  Listeners
-------------------------------------------------------------------------------
local listeners = {}

function C.On(fn)
    if type(fn) ~= "function" then return end
    listeners[#listeners + 1] = fn
end

local function notifyListeners(routeKey)
    for i = 1, #listeners do
        local ok, err = pcall(listeners[i], routeKey)
        if not ok and WS.failures then
            WS.failures["Clock.Listener"] = WS.failures["Clock.Listener"] or tostring(err)
        end
    end
end

-------------------------------------------------------------------------------
--  Route catalog & lazy trajectory decoding (Contract 2A)
-------------------------------------------------------------------------------
local catalog = nil
local srcRoutesRef = nil
local srcGraphRef = nil
local lastDockMap, lastDockX, lastDockY, lastDockT
local nearDockSig = ""

local function decodeDeltas(str, expectedCount)
    if type(str) ~= "string" then return nil end
    local out = {}
    local acc = 0
    local n = 0
    for token in string.gmatch(str, "[^,]+") do
        local d = tonumber(token)
        if not d then return nil end
        acc = acc + d
        n = n + 1
        out[n] = acc * 0.1
    end
    if expectedCount and n ~= expectedCount then return nil end
    return out, n
end

local function decodeRouteTrace(route)
    if route._decoded then return route._traceOk end
    route._decoded = true
    local raw = route._raw
    if type(raw) ~= "table" or type(raw.dx) ~= "string" or type(raw.dy) ~= "string" then
        route._traceOk = false
        return false
    end
    local count = num(raw.count)
    local xs, nx = decodeDeltas(raw.dx, count)
    local ys, ny = decodeDeltas(raw.dy, count)
    if not xs or not ys or nx < 2 or nx ~= ny then
        route._traceOk = false
        return false
    end
    count = nx
    -- Expand mapRuns: alternating { startSample0Based, continentMapId, ... }
    local maps = {}
    local runs = raw.mapRuns
    if type(runs) == "table" and #runs >= 2 then
        local runIdx = 1
        local curMap = runs[2]
        local nextStart = runs[3]
        for s = 0, count - 1 do
            while nextStart ~= nil and s >= nextStart do
                runIdx = runIdx + 2
                curMap = runs[runIdx + 1]
                nextStart = runs[runIdx + 2]
            end
            maps[s + 1] = curMap
        end
    else
        local fallbackMap = (route.docks[1] and route.docks[1].map) or 0
        for i = 1, count do maps[i] = fallbackMap end
    end
    -- Build 1-based jump set from 0-based jumps array
    local jumpSet = {}
    if type(raw.jumps) == "table" then
        for i = 1, #raw.jumps do
            local s0 = num(raw.jumps[i])
            if s0 and s0 >= 0 and s0 < count then
                jumpSet[s0 + 1] = true
            end
        end
    end
    route.xs = xs
    route.ys = ys
    route.maps = maps
    route.jumpSet = jumpSet
    route.count = count
    route.step = num(raw.step) or 1
    route._traceOk = true
    return true
end

local function buildCatalog()
    local tr = TransitRoutes
    local tg = TransitGraph
    if catalog and srcRoutesRef == tr and srcGraphRef == tg then
        return catalog
    end
    srcRoutesRef = tr
    srcGraphRef = tg
    lastDockMap, lastDockX, lastDockY, lastDockT = nil, nil, nil, nil
    nearDockSig = ""

    local byKey = {}
    local ordered = {}

    -- Index TransitGraph hubs & transports if available
    local hubsById = {}
    local graphTransports = {}
    if type(tg) == "table" then
        if type(tg.hubs) == "table" then
            for i = 1, #tg.hubs do
                local h = tg.hubs[i]
                if h and h.id then hubsById[h.id] = h end
            end
        end
        if type(tg.transports) == "table" then
            for i = 1, #tg.transports do
                local t = tg.transports[i]
                if t and t.key then graphTransports[t.key] = t end
            end
        end
    end

    local hasSchema2 = type(tr) == "table" and tr.schema == 2 and type(tr.routes) == "table"

    local function registerRoute(key, rawRoute, gTr)
        local period = (rawRoute and num(rawRoute.period)) or (gTr and num(gTr.period))
        if not period or period <= 0 then return end

        local rawDocks = (rawRoute and type(rawRoute.docks) == "table") and rawRoute.docks or nil
        local gDocks = (gTr and type(gTr.docks) == "table") and gTr.docks or nil
        local dockCount = max(rawDocks and #rawDocks or 0, gDocks and #gDocks or 0)
        local docks = {}
        for i = 1, dockCount do
            local rd = rawDocks and rawDocks[i] or nil
            local gd = gDocks and gDocks[i] or nil
            local hubId = (gd and gd.hub) or (rd and rd.hub) or nil
            local hub = hubId and hubsById[hubId] or nil
            local place = (rd and rd.place) or (hub and cleanPlaceName(hub.name)) or ("Dock " .. i)
            local map = (rd and num(rd.map)) or (hub and num(hub.map)) or nil
            local x = (rd and num(rd.x)) or (hub and num(hub.x)) or nil
            local y = (rd and num(rd.y)) or (hub and num(hub.y)) or nil
            local arrive = (rd and num(rd.arrive)) or (gd and num(gd.arrive)) or 0
            local depart = (rd and num(rd.depart)) or (gd and num(gd.depart)) or 0
            docks[i] = {
                place = place,
                hub = hubId,
                map = map,
                x = x,
                y = y,
                arrive = arrive,
                depart = depart,
            }
        end

        local bounds = nil
        if rawRoute and type(rawRoute.bounds) == "table" then
            bounds = {}
            for mKey, box in pairs(rawRoute.bounds) do
                local mId = tonumber(mKey) or mKey
                if type(box) == "table" and isFinite(box[1]) and isFinite(box[2]) and isFinite(box[3]) and isFinite(box[4]) then
                    bounds[mId] = { box[1], box[2], box[3], box[4] }
                end
            end
        end

        local rawKind = (gTr and gTr.kind) or (rawRoute and (rawRoute.mode or rawRoute.kind)) or "boat"
        local kind = (rawKind == "zep") and "zeppelin" or rawKind
        local vessel = (gTr and gTr.vessel) or (rawRoute and rawRoute.vessel) or key
        local label = (gTr and gTr.label) or (rawRoute and rawRoute.label) or buildRouteLabel(docks, vessel)
        local scheduledEpoch = (rawRoute and num(rawRoute.epoch)) or (gTr and num(gTr.epoch)) or nil

        local route = {
            key = key,
            kind = kind,
            mode = kind,
            label = label,
            faction = (gTr and num(gTr.faction)) or (rawRoute and num(rawRoute.faction)) or 3,
            vessel = vessel,
            twin = (gTr and gTr.twin) or (rawRoute and rawRoute.twin) or nil,
            twinOffset = (rawRoute and num(rawRoute.twinOffset)) or (gTr and num(gTr.twinOffset)) or 0,
            scheduledEpoch = scheduledEpoch,
            period = period,
            docks = docks,
            bounds = bounds,
            _raw = rawRoute,
            _decoded = false,
            _traceOk = false,
        }
        byKey[key] = route
        ordered[#ordered + 1] = route
    end

    local seen = {}
    -- Prefer TransitGraph transport ordering if present
    if type(tg) == "table" and type(tg.transports) == "table" then
        for i = 1, #tg.transports do
            local gTr = tg.transports[i]
            if gTr and gTr.key and not seen[gTr.key] then
                seen[gTr.key] = true
                local rawRoute = hasSchema2 and tr.routes[gTr.key] or nil
                registerRoute(gTr.key, rawRoute, gTr)
            end
        end
    end
    -- Include any schema==2 routes not listed in TransitGraph
    if hasSchema2 then
        local extraKeys = {}
        for k in pairs(tr.routes) do
            if not seen[k] then extraKeys[#extraKeys + 1] = k end
        end
        table.sort(extraKeys)
        for i = 1, #extraKeys do
            local k = extraKeys[i]
            seen[k] = true
            registerRoute(k, tr.routes[k], graphTransports[k])
        end
    end

    catalog = { byKey = byKey, ordered = ordered }
    return catalog
end

local function getRoute(routeKey)
    local cat = buildCatalog()
    return cat.byKey[routeKey]
end

-- True iff routeKey is a known route in TransitRoutes / Clock's catalog
function C.HasRoute(routeKey)
    if type(routeKey) ~= "string" or WS.IsSecret(routeKey) or routeKey == "" then return false end
    return getRoute(routeKey) ~= nil
end

-------------------------------------------------------------------------------
--  Trajectory evaluation: PosAt & velocity
-------------------------------------------------------------------------------
local function samplePosVel(route, t)
    if not decodeRouteTrace(route) then return nil end
    local period = route.period
    local count = route.count
    local step = route.step
    local phase = wrapPhase(t, period)

    local s0 = floor(phase / step)
    if s0 < 0 then s0 = 0 end
    if s0 >= count then s0 = count - 1 end

    local i0 = s0 + 1
    local i1, dt, f
    if i0 < count then
        i1 = i0 + 1
        dt = step
        f = (phase - s0 * step) / dt
    else
        i1 = 1
        dt = period - (count - 1) * step
        if dt > 1e-6 then
            f = (phase - (count - 1) * step) / dt
        else
            dt = step
            f = 0
        end
    end
    if f < 0 then f = 0 elseif f > 1 then f = 1 end

    local maps, xs, ys, jumpSet = route.maps, route.xs, route.ys, route.jumpSet
    local m0, m1 = maps[i0], maps[i1]
    if jumpSet[i0] or m0 ~= m1 then
        -- Do not linearly interpolate across a continent/teleport jump.
        local vx, vy = 0, 0
        if i0 > 1 and not jumpSet[i0 - 1] and maps[i0 - 1] == m0 then
            vx = (xs[i0] - xs[i0 - 1]) / step
            vy = (ys[i0] - ys[i0 - 1]) / step
        end
        local spd = sqrt(vx * vx + vy * vy)
        local hx, hy = 0, 0
        if spd > 1e-4 then hx, hy = vx / spd, vy / spd end
        return m0, xs[i0], ys[i0], hx, hy, vx, vy
    end

    local x0, y0 = xs[i0], ys[i0]
    local dx = xs[i1] - x0
    local dy = ys[i1] - y0
    local x = x0 + dx * f
    local y = y0 + dy * f
    local vx = dx / dt
    local vy = dy / dt
    local spd = sqrt(vx * vx + vy * vy)
    local hx, hy = 0, 0
    if spd > 1e-4 then hx, hy = vx / spd, vy / spd end
    return m0, x, y, hx, hy, vx, vy
end

-- Contract 2B: Interpolated vessel position at loop phase `t` seconds: map, x, y, hx, hy
function C.PosAt(routeKey, t)
    local route = getRoute(routeKey)
    if not route or not isFinite(t) then return nil end
    local m, x, y, hx, hy = samplePosVel(route, t)
    if not m then return nil end
    return m, x, y, hx, hy
end

-------------------------------------------------------------------------------
--  Map Trajectory Polylines & Live Vessels (Wave 3 MapLayer / PhoneMap APIs)
-------------------------------------------------------------------------------
local MAX_STEP_JUMP_SQ = 150 * 150
local DOCK_MATCH_RADIUS_SQ = 800 * 800
local MIN_POLY_PT_SQ = 0.25 * 0.25

local function matchDockIndex(route, pos)
    if pos == nil then return nil end
    local docks = route.docks
    local nDocks = #docks
    if nDocks == 0 then return nil end
    if type(pos) == "number" then
        if pos >= 1 and pos <= nDocks and floor(pos) == pos then return pos end
        return nil
    end
    if type(pos) == "string" then
        if WS.IsSecret(pos) or pos == "" then return nil end
        local low = string.lower(pos)
        for i = 1, nDocks do
            local d = docks[i]
            if d.hub == pos or string.lower(d.place or "") == low or string.lower(shortDockName(d.place)) == low then
                return i
            end
        end
        return nil
    end
    if type(pos) ~= "table" then return nil end
    local dIdx = num(pos.dock)
    if dIdx and dIdx >= 1 and dIdx <= nDocks and floor(dIdx) == dIdx then return dIdx end
    if type(pos.hub) == "string" and not WS.IsSecret(pos.hub) and pos.hub ~= "" then
        for i = 1, nDocks do
            if docks[i].hub == pos.hub then return i end
        end
    end
    local px = num(pos.px) or num(pos.x)
    local py = num(pos.py) or num(pos.y)
    local pm = num(pos.map)
    if px and py then
        local bestIdx, bestD2 = nil, DOCK_MATCH_RADIUS_SQ
        for i = 1, nDocks do
            local d = docks[i]
            if d.x and d.y and (not pm or not d.map or d.map == pm) then
                local dx, dy = d.x - px, d.y - py
                local d2 = dx * dx + dy * dy
                if d2 <= bestD2 then
                    bestIdx, bestD2 = i, d2
                end
            end
        end
        if bestIdx then return bestIdx end
    end
    if type(pos.name) == "string" and not WS.IsSecret(pos.name) and pos.name ~= "" then
        local low = string.lower(shortDockName(pos.name))
        for i = 1, nDocks do
            if string.lower(shortDockName(docks[i].place)) == low then return i end
        end
    end
    return nil
end

local function appendPolyPt(poly, x, y, forceEnd)
    local n = #poly
    if n == 0 then
        poly[1] = { x = x, y = y }
        return
    end
    local prev = poly[n]
    local dx, dy = x - prev.x, y - prev.y
    local d2 = dx * dx + dy * dy
    if d2 >= MIN_POLY_PT_SQ then
        poly[n + 1] = { x = x, y = y }
    elseif forceEnd and n == 1 and d2 > 1e-6 then
        poly[2] = { x = x, y = y }
    elseif forceEnd and n >= 2 then
        prev.x, prev.y = x, y
    end
end

local function flushSubPoly(polys, curPoly)
    if curPoly and #curPoly >= 2 then
        polys[#polys + 1] = curPoly
    end
end

local function isStepJump(route, i, nextI)
    if route.jumpSet[i] or route.maps[i] ~= route.maps[nextI] then return true end
    local dx = route.xs[nextI] - route.xs[i]
    local dy = route.ys[nextI] - route.ys[i]
    return (dx * dx + dy * dy) > MAX_STEP_JUMP_SQ
end

-- Sub-polylines { { { x = x1, y = y1 }, ... }, ... } on continent `cont` for `routeKey`.
-- Splits cleanly on continent jumps, mid-route teleports, and loop boundaries; trims and
-- orients to the active dock-to-dock voyage when `fromPos`/`toPos` identify the docks.
function C.SegmentPolyline(routeKey, cont, fromPos, toPos)
    if type(routeKey) ~= "string" or WS.IsSecret(routeKey) or routeKey == "" then return nil end
    cont = num(cont)
    if not cont then return nil end
    local route = getRoute(routeKey)
    if not route or not decodeRouteTrace(route) then return nil end
    if route.bounds and not route.bounds[cont] then return {} end

    local docks = route.docks
    local fromIdx = matchDockIndex(route, fromPos)
    local toIdx = matchDockIndex(route, toPos)
    if #docks == 2 then
        if fromIdx and not toIdx then toIdx = 3 - fromIdx
        elseif toIdx and not fromIdx then fromIdx = 3 - toIdx end
    end

    local polys = {}
    local xs, ys, maps = route.xs, route.ys, route.maps
    local count, step, P = route.count, route.step, route.period

    if fromIdx and toIdx and fromIdx ~= toIdx then
        local tStart = wrapPhase(docks[fromIdx].depart, P)
        local tEnd = wrapPhase(docks[toIdx].arrive, P)
        local dur = wrapPhase(tEnd - tStart, P)
        if dur <= 1e-6 then dur = P end

        local s0 = floor(tStart / step)
        if s0 < 0 then s0 = 0 elseif s0 >= count then s0 = count - 1 end
        local i = s0 + 1
        local off = tStart - s0 * step
        if off < 0 then off = 0 end
        local rem = dur

        local m0, x0, y0 = samplePosVel(route, tStart)
        local curPoly = (m0 == cont) and { { x = x0, y = y0 } } or nil

        local guard = 0
        while rem > 1e-6 and guard <= count + 2 do
            guard = guard + 1
            local dt = (i < count) and step or (P - (count - 1) * step)
            if dt <= 1e-6 then dt = step end
            local avail = dt - off
            if avail < 0 then avail = 0 end
            local nextI = (i < count) and (i + 1) or 1
            local jumped = isStepJump(route, i, nextI)

            if rem <= avail + 1e-6 then
                if not jumped and maps[i] == cont then
                    local mEnd, xEnd, yEnd = samplePosVel(route, tEnd)
                    if mEnd == cont and xEnd and yEnd then
                        if not curPoly then curPoly = { { x = xs[i], y = ys[i] } } end
                        appendPolyPt(curPoly, xEnd, yEnd, true)
                    end
                elseif jumped and curPoly and maps[i] == cont then
                    appendPolyPt(curPoly, xs[i], ys[i], true)
                end
                break
            end

            if jumped then
                if curPoly and maps[i] == cont then
                    appendPolyPt(curPoly, xs[i], ys[i], true)
                end
                flushSubPoly(polys, curPoly)
                curPoly = nil
                if maps[nextI] == cont then
                    curPoly = { { x = xs[nextI], y = ys[nextI] } }
                end
            else
                if maps[nextI] == cont then
                    if not curPoly then curPoly = { { x = xs[i], y = ys[i] } } end
                    appendPolyPt(curPoly, xs[nextI], ys[nextI], false)
                else
                    flushSubPoly(polys, curPoly)
                    curPoly = nil
                end
            end

            rem = rem - avail
            i = nextI
            off = 0
        end
        flushSubPoly(polys, curPoly)
        return polys
    end

    -- Full continent trace fallback (splits at continent changes, jumps, and period P)
    local curPoly = nil
    for i = 1, count do
        if maps[i] == cont then
            if not curPoly then
                curPoly = { { x = xs[i], y = ys[i] } }
            else
                local isLastOfRun = (i == count) or isStepJump(route, i, i + 1)
                appendPolyPt(curPoly, xs[i], ys[i], isLastOfRun)
            end
            if i < count and isStepJump(route, i, i + 1) then
                flushSubPoly(polys, curPoly)
                curPoly = nil
            end
        elseif curPoly then
            flushSubPoly(polys, curPoly)
            curPoly = nil
        end
    end
    if curPoly and count >= 2 and maps[count] == cont and maps[1] == cont and not isStepJump(route, count, 1) then
        appendPolyPt(curPoly, xs[1], ys[1], true)
    end
    flushSubPoly(polys, curPoly)
    return polys
end

-------------------------------------------------------------------------------
--  Calibration & Freshness Arbitration (Contract 2B)
-------------------------------------------------------------------------------
function C.GetEntry(routeKey)
    local store = clockStore()
    return store[routeKey]
end

local function shouldAccept(cur, curEff, newSrc, newAcc, newEff, newAt, delta)
    if not cur then return true end
    local curSrc = cur.src

    if newSrc == "ride" then
        -- Local ride always outranks peer and twin observations
        if curSrc ~= "ride" then return true end
        -- Newer ride observation
        if newAt > cur.at then return true end
        -- Same-time or slightly earlier ride only if strictly more accurate
        if newAt >= cur.at - 10 and newEff < curEff - 0.05 then return true end
        if abs(delta) > max(curEff, newAcc) and newAt >= cur.at - 5 then return true end
        return false
    end

    if newSrc == "peer" then
        -- Local ride outranks peer unless the local ride is stale (> RIDE_GRACE_SEC older)
        if curSrc == "ride" then
            if newAt > cur.at + RIDE_GRACE_SEC and newEff <= curEff + 1.0 then
                return true
            end
            return false
        end
        if curSrc == "twin" then
            -- Direct peer observation outranks a derived twin
            if newEff <= curEff + 0.5 or newAt > cur.at then return true end
            return false
        end
        -- Both peer: accept strictly better accuracy or meaningfully fresher reading
        if newEff < curEff - 0.1 and newAt >= cur.at - 300 then return true end
        if newAt > cur.at + 60 and newEff <= curEff + 0.5 then return true end
        if newAt > cur.at + 300 then return true end
        return false
    end

    -- newSrc == "twin"
    if curSrc == "ride" then return false end
    if curSrc == "peer" then
        if newAt > cur.at + RIDE_GRACE_SEC and newEff < curEff then return true end
        return false
    end
    -- Both twin
    if newAt > cur.at or newEff < curEff - 0.1 then return true end
    return false
end

local function applyCalibration(routeKey, epoch, accuracy, source, sender, observedAt, fromTwin)
    local route = getRoute(routeKey)
    if not route then return false, nil end
    if not isFinite(epoch) then return false, nil end

    local now = nowSec()
    local at = isFinite(observedAt) and observedAt or now
    if at > now + FUTURE_SKEW_MAX then return false, nil end
    if now - at > MAX_AGE then return false, nil end

    local src = normalizeSource(source)
    local minAcc = C.MinAcc(src)
    local acc = isFinite(accuracy) and accuracy or (src == "ride" and 1.0 or 2.0)
    if acc < minAcc then acc = minAcc end
    if acc >= route.period * 0.25 then return false, nil end

    local P = route.period
    local canonEpoch = at - wrapPhase(at - epoch, P)

    local store = clockStore()
    local cur = store[routeKey]
    local curValid, curEff = isEntryValid(cur, route, now)
    local delta = nil
    if curValid then
        delta = signedPhaseDiff(canonEpoch, cur.epoch, P)
    else
        cur = nil
        curEff = huge
    end

    local newEff = effAcc({ acc = acc, at = at }, route, now)
    if not shouldAccept(cur, curEff, src, acc, newEff, at, delta or 0) then
        return false, delta
    end

    local entry = {
        epoch = round2(canonEpoch),
        acc = round2(acc),
        at = floor(at + 0.5),
        src = src,
        by = type(sender) == "string" and sender ~= "" and sender or nil,
    }
    store[routeKey] = entry
    notifyListeners(routeKey)

    -- Twin derivation (e.g. Deeprun Tram north/south tracks)
    if not fromTwin and route.twin and src ~= "twin" then
        local twinRoute = getRoute(route.twin)
        if twinRoute then
            local twinEpoch = canonEpoch + (route.twinOffset or 0)
            local twinAcc = max(C.MinAcc("twin"), acc + 0.5)
            applyCalibration(route.twin, twinEpoch, twinAcc, "twin", routeKey, at, true)
        end
    end

    -- Notify ClockSync on fresh local ride calibration
    if src == "ride" and WS.ClockSync and type(WS.ClockSync.OnLocalCalibration) == "function" then
        pcall(WS.ClockSync.OnLocalCalibration, routeKey, entry)
    end

    return true, delta
end

-- Contract 2B: Submit a timing observation -> accepted (boolean), deltaSeconds (number|nil)
function C.Calibrate(routeKey, epoch, accuracy, source, sender, observedAt)
    return applyCalibration(routeKey, epoch, accuracy, source, sender, observedAt, false)
end

-------------------------------------------------------------------------------
--  Public Read APIs: Epochs, Board, Status (Contract 2B)
-------------------------------------------------------------------------------
function C.Epochs(now)
    local t = isFinite(now) and now or nowSec()
    local cat = buildCatalog()
    local store = clockStore()
    local out = {}
    local count = 0
    local bySrc = { ride = 0, peer = 0, twin = 0 }

    for i = 1, #cat.ordered do
        local r = cat.ordered[i]
        local entry = store[r.key]
        local ok, a = isEntryValid(entry, r, t)
        if ok then
            out[r.key] = { e = entry.epoch, acc = round2(a), src = entry.src }
            count = count + 1
            bySrc[entry.src] = (bySrc[entry.src] or 0) + 1
        end
    end

    local note
    if count == 0 then
        note = "no observations yet (ride a boat, zeppelin or tram)"
    else
        local parts = {}
        if bySrc.ride > 0 then parts[#parts + 1] = "ride " .. bySrc.ride end
        if bySrc.peer > 0 then parts[#parts + 1] = "peer " .. bySrc.peer end
        if bySrc.twin > 0 then parts[#parts + 1] = "twin " .. bySrc.twin end
        note = string.format("%d %s (%s)", count, count == 1 and "route" or "routes", table.concat(parts, ", "))
    end
    return out, count, note
end

-- route keys without a usable epoch (catalog order); side (1 / 2) keeps routes open to that faction
function C.Uncalibrated(now, side)
    local t = isFinite(now) and now or nowSec()
    local cat = buildCatalog()
    local store = clockStore()
    local out = {}
    for i = 1, #cat.ordered do
        local r = cat.ordered[i]
        if not side or r.faction == 3 or r.faction == side then
            if not isEntryValid(store[r.key], r, t) then out[#out + 1] = r.key end
        end
    end
    return out
end

function C.Board(now)
    local t = isFinite(now) and now or nowSec()
    local cat = buildCatalog()
    local epochs = C.Epochs(t)
    local rows = {}

    for i = 1, #cat.ordered do
        local r = cat.ordered[i]
        local docks = r.docks
        local nDocks = #docks
        if nDocks >= 2 then
            local ep = epochs[r.key]
            local P = r.period
            for dIdx = 1, nDocks do
                local d = docks[dIdx]
                local nextD = docks[(dIdx % nDocks) + 1]
                local departsIn, docked, estimated, acc, src
                if ep then
                    local phase = wrapPhase(t - ep.e, P)
                    if d.depart >= d.arrive then
                        docked = (phase >= d.arrive and phase <= d.depart)
                    else
                        docked = (phase >= d.arrive or phase <= d.depart)
                    end
                    departsIn = wrapPhase(d.depart - phase, P)
                    estimated = false
                    acc = ep.acc
                    src = ep.src
                else
                    docked = false
                    departsIn = P * 0.5
                    estimated = true
                    acc = nil
                    src = nil
                end

                rows[#rows + 1] = {
                    route = r.key,
                    kind = r.kind,
                    vessel = r.vessel,
                    from = d.place,
                    to = nextD.place,
                    fromHub = d.hub,
                    map = d.map,
                    x = d.x,
                    y = d.y,
                    departsIn = departsIn,
                    docked = docked,
                    period = P,
                    acc = acc,
                    src = src,
                    estimated = estimated,
                    faction = r.faction,
                }
            end
        end
    end

    table.sort(rows, function(a, b)
        if a.estimated ~= b.estimated then return not a.estimated end
        if a.docked ~= b.docked then return a.docked end
        if a.departsIn ~= b.departsIn then return a.departsIn < b.departsIn end
        if a.route ~= b.route then return a.route < b.route end
        return tostring(a.from) < tostring(b.from)
    end)

    return rows
end

function C.Status()
    local cat = buildCatalog()
    local _, count, note = C.Epochs(nowSec())
    local total = #cat.ordered
    local s = string.format("%d/%d calibrated (%s)", count, total, note)
    if WS.ClockSync and type(WS.ClockSync.Status) == "function" then
        local ok, syncStr = pcall(WS.ClockSync.Status)
        if ok and type(syncStr) == "string" and syncStr ~= "" then
            s = s .. "; sync: " .. syncStr
        end
    end
    return s
end

-- Active vessels on continent `cont` at time `t` for routes with a known/scheduled epoch.
function C.LiveVessels(t, cont)
    local now = isFinite(t) and t or nowSec()
    local wantCont = num(cont)
    local out = {}
    if not wantCont then return out end

    local cat = buildCatalog()
    local store = clockStore()
    for i = 1, #cat.ordered do
        local r = cat.ordered[i]
        if not r.bounds or r.bounds[wantCont] then
            local epoch, calibrated = nil, false
            local entry = store[r.key]
            if isEntryValid(entry, r, now) then
                epoch, calibrated = entry.epoch, true
            elseif r.twin then
                local twinRoute = cat.byKey[r.twin]
                local twinEntry = twinRoute and store[r.twin]
                if twinRoute and isEntryValid(twinEntry, twinRoute, now) then
                    local off = (twinRoute.twinOffset ~= nil and twinRoute.twinOffset ~= 0) and twinRoute.twinOffset or -(r.twinOffset or 0)
                    epoch, calibrated = twinEntry.epoch + off, true
                end
            end
            if epoch == nil and r.scheduledEpoch ~= nil then
                epoch, calibrated = r.scheduledEpoch, false
            end
            if epoch ~= nil then
                local P = r.period
                local phase = wrapPhase(now - epoch, P)
                local m, x, y, hx, hy = samplePosVel(r, phase)
                if m == wantCont and x and y then
                    local docked = false
                    local departsIn = nil
                    local docks = r.docks
                    for dIdx = 1, #docks do
                        local d = docks[dIdx]
                        local atDock
                        if d.depart >= d.arrive then
                            atDock = (phase >= d.arrive and phase <= d.depart)
                        else
                            atDock = (phase >= d.arrive or phase <= d.depart)
                        end
                        local dep = wrapPhase(d.depart - phase, P)
                        if atDock then
                            docked = true
                            departsIn = dep
                            break
                        end
                        if not departsIn or dep < departsIn then
                            departsIn = dep
                        end
                    end
                    out[#out + 1] = {
                        key = r.key,
                        mode = r.mode,
                        label = r.label,
                        vessel = r.vessel,
                        x = x,
                        y = y,
                        hx = hx,
                        hy = hy,
                        map = m,
                        docked = docked,
                        departsIn = departsIn or 0,
                        calibrated = calibrated,
                        faction = r.faction,
                    }
                end
            end
        end
    end
    return out
end

-------------------------------------------------------------------------------
--  Layer 1: Aboard Detection & Sliding-Window Position + Velocity Fit
-------------------------------------------------------------------------------
local rider = {
    samples = {},          -- { t, map, x, y }
    lastCommitAt = {},     -- [routeKey] = t
    lastCommitAcc = {},    -- [routeKey] = acc
    lastCommitEpoch = {},  -- [routeKey] = epoch
}

local function clearSamples()
    local s = rider.samples
    for i = #s, 1, -1 do s[i] = nil end
end

function C.ResetRider()
    clearSamples()
    rider.lastCommitAt = {}
    rider.lastCommitAcc = {}
    rider.lastCommitEpoch = {}
    lastDockMap, lastDockX, lastDockY, lastDockT = nil, nil, nil, nil
    nearDockSig = ""
end

local function inBox(box, x, y, pad)
    return x >= box[1] - pad and x <= box[2] + pad and y >= box[3] - pad and y <= box[4] + pad
end

local function candidateRoutesAt(map, x, y)
    local cat = buildCatalog()
    local out = nil
    for i = 1, #cat.ordered do
        local r = cat.ordered[i]
        local box = r.bounds and r.bounds[map]
        if box and inBox(box, x, y, BBOX_PAD) and decodeRouteTrace(r) then
            if not out then out = {} end
            out[#out + 1] = r
        end
    end
    return out
end

local function windowHasMotion(samples)
    local n = #samples
    if n < WIN_MIN_SAMPLES then return false end
    if samples[n].t - samples[1].t < WIN_MIN_SPAN then return false end

    local totalDisp = 0
    local movingPairs = 0
    for i = 2, n do
        local a, b = samples[i - 1], samples[i]
        if a.map == b.map then
            local dt = b.t - a.t
            if dt > 0.2 and dt < 5.0 then
                local dx, dy = b.x - a.x, b.y - a.y
                local dist = sqrt(dx * dx + dy * dy)
                totalDisp = totalDisp + dist
                if dist / dt >= FIT_MIN_VESSEL_SPEED then
                    movingPairs = movingPairs + 1
                end
            end
        end
    end
    return totalDisp >= WIN_MIN_MOVE and movingPairs >= WIN_MIN_MOVING_PAIRS
end

-- Evaluate position + velocity + relative-offset consistency for a candidate epoch
local function scoreEpoch(route, samples, epoch)
    local n = #samples
    local oxs, oys = {}, {}
    local sumOx, sumOy = 0, 0
    local sumPos2 = 0
    local sumVel2 = 0
    local velCount = 0
    local sumVesselSpd = 0
    local sumCos = 0
    local cosCount = 0

    local prevM, prevVx, prevVy
    for i = 1, n do
        local s = samples[i]
        local m, rx, ry, _, _, vx, vy = samplePosVel(route, s.t - epoch)
        if not m or m ~= s.map then return nil end

        local ox = s.x - rx
        local oy = s.y - ry
        oxs[i], oys[i] = ox, oy
        sumOx = sumOx + ox
        sumOy = sumOy + oy
        sumPos2 = sumPos2 + ox * ox + oy * oy

        if i > 1 then
            local prev = samples[i - 1]
            local dt = s.t - prev.t
            if prev.map == s.map and dt > 0.2 and dt < 5.0 and prevM == m then
                local pvx = (s.x - prev.x) / dt
                local pvy = (s.y - prev.y) / dt
                local mvx = (prevVx + vx) * 0.5
                local mvy = (prevVy + vy) * 0.5
                local dvx = pvx - mvx
                local dvy = pvy - mvy
                sumVel2 = sumVel2 + dvx * dvx + dvy * dvy
                velCount = velCount + 1

                local vSpd = sqrt(mvx * mvx + mvy * mvy)
                local pSpd = sqrt(pvx * pvx + pvy * pvy)
                sumVesselSpd = sumVesselSpd + vSpd
                if vSpd > 1.0 and pSpd > 1.0 then
                    sumCos = sumCos + (pvx * mvx + pvy * mvy) / (pSpd * vSpd)
                    cosCount = cosCount + 1
                end
            end
        end
        prevM, prevVx, prevVy = m, vx, vy
    end

    if velCount < WIN_MIN_MOVING_PAIRS then return nil end
    local meanVesselSpd = sumVesselSpd / velCount
    if meanVesselSpd < FIT_MIN_VESSEL_SPEED then return nil end
    if cosCount == 0 or (sumCos / cosCount) < FIT_MIN_COSINE then return nil end

    local meanOx, meanOy = sumOx / n, sumOy / n
    local sumRel2 = 0
    for i = 1, n do
        local dx = oxs[i] - meanOx
        local dy = oys[i] - meanOy
        sumRel2 = sumRel2 + dx * dx + dy * dy
    end

    local posRMS = sqrt(sumPos2 / n)
    local velRMS = sqrt(sumVel2 / velCount)
    local relRMS = sqrt(sumRel2 / n)

    if posRMS > FIT_MAX_POS_RMS or velRMS > FIT_MAX_VEL_RMS or relRMS > FIT_MAX_REL_RMS then
        return nil
    end

    local cost = posRMS * posRMS
        + (FIT_VEL_WEIGHT * velRMS) * (FIT_VEL_WEIGHT * velRMS)
        + (FIT_REL_WEIGHT * relRMS) * (FIT_REL_WEIGHT * relRMS)
    return cost, posRMS, velRMS, meanVesselSpd
end

local function fitRoute(route, samples)
    local last = samples[#samples]
    local xs, ys, maps = route.xs, route.ys, route.maps
    local count, step, P = route.count, route.step, route.period
    local r2Max = MAX_DECK_RADIUS * MAX_DECK_RADIUS

    -- Coarse scan at sample resolution (1 s), keeping up to 2 well-separated minima
    local best1Cost, best1Phase = huge, nil
    local best2Cost, best2Phase = huge, nil

    for i = 1, count do
        if maps[i] == last.map then
            local dx = last.x - xs[i]
            local dy = last.y - ys[i]
            if dx * dx + dy * dy <= r2Max then
                local phase = (i - 1) * step
                local cost = scoreEpoch(route, samples, last.t - phase)
                if cost then
                    if cost < best1Cost then
                        if best1Phase and abs(signedPhaseDiff(phase, best1Phase, P)) > 3.0 then
                            best2Cost, best2Phase = best1Cost, best1Phase
                        end
                        best1Cost, best1Phase = cost, phase
                    elseif cost < best2Cost and best1Phase and abs(signedPhaseDiff(phase, best1Phase, P)) > 3.0 then
                        best2Cost, best2Phase = cost, phase
                    end
                end
            end
        end
    end

    if not best1Phase then return nil end

    -- Two-stage local refinement around the top candidate(s): +/-1.5 s at 0.2 s, then +/-0.24 s at 0.02 s
    local function refine(centerPhase)
        local bCost, bPhase, bPos, bVel, bSpd = huge, centerPhase, huge, huge, 0
        for k = -8, 8 do
            local ph = wrapPhase(centerPhase + k * 0.2, P)
            local c, pR, vR, spd = scoreEpoch(route, samples, last.t - ph)
            if c and c < bCost then
                bCost, bPhase, bPos, bVel, bSpd = c, ph, pR, vR, spd
            end
        end
        local c2 = bPhase
        for k = -12, 12 do
            local ph = wrapPhase(c2 + k * 0.02, P)
            local c, pR, vR, spd = scoreEpoch(route, samples, last.t - ph)
            if c and c < bCost then
                bCost, bPhase, bPos, bVel, bSpd = c, ph, pR, vR, spd
            end
        end
        if bCost == huge then return nil end
        return bCost, bPhase, bPos, bVel, bSpd
    end

    local cost, phase, posRMS, velRMS, meanSpd = refine(best1Phase)
    if best2Phase then
        local c2, ph2, p2, v2, s2 = refine(best2Phase)
        if c2 and (not cost or c2 < cost) then
            cost, phase, posRMS, velRMS, meanSpd = c2, ph2, p2, v2, s2
        end
    end
    if not cost then return nil end

    local epoch = last.t - phase
    local acc = 0.3 + (posRMS / max(meanSpd, 8.0)) * 0.25 + velRMS * 0.15
    if acc < 0.3 then acc = 0.3 elseif acc > 4.0 then acc = 4.0 end
    return {
        route = route,
        epoch = epoch,
        cost = cost,
        acc = acc,
        posRMS = posRMS,
        velRMS = velRMS,
    }
end

local function onTaxi()
    if not UnitOnTaxi then return false end
    local ok, v = WS.Quiet("UnitOnTaxi", UnitOnTaxi, "player")
    if not ok or WS.IsSecret(v) then return false end
    return v and true or false
end

-- Dock proximity: stepping up to a dock whose routes are not calibrated asks nearby
-- players (dock YELL scope, ClockSync's own cooldowns apply). Edge-triggered: once per arrival.
local function playerSide()
    local R = WS.Router
    if R and type(R.SideOf) == "function" and State.Faction then return R.SideOf(State.Faction()) end
    return nil
end
local function dockCheck(map, x, y, t)
    if map == lastDockMap and lastDockT and t >= lastDockT and (t - lastDockT) < 15.0 then
        local mx, my = x - lastDockX, y - lastDockY
        if mx * mx + my * my < 25.0 then return end
    end
    lastDockMap, lastDockX, lastDockY, lastDockT = map, x, y, t

    local cat = buildCatalog()
    local store = nil
    local near, uncal = nil, nil
    local side
    for i = 1, #cat.ordered do
        local r = cat.ordered[i]
        for j = 1, #r.docks do
            local d = r.docks[j]
            if d.map == map and d.x and d.y then
                local dx, dy = d.x - x, d.y - y
                if dx * dx + dy * dy <= DOCK_NEAR * DOCK_NEAR then
                    if not near then near = {} end
                    near[#near + 1] = r.key
                    if side == nil then side = playerSide() or false end
                    if not store then store = clockStore() end
                    if (not side or r.faction == 3 or r.faction == side) and not isEntryValid(store[r.key], r, t) then
                        if not uncal then uncal = {} end
                        uncal[#uncal + 1] = r.key
                    end
                    break
                end
            end
        end
    end
    local sig = near and table.concat(near, ",") or ""
    if sig == nearDockSig then return end
    nearDockSig = sig
    local CS = WS.ClockSync
    if uncal and #uncal > 0 and CS and type(CS.Query) == "function" then CS.Query(uncal, "dock") end
end

function C.Sample(now)
    local t = isFinite(now) and now or nowSec()
    if not (State and State.PlayerPos) then return nil end
    if onTaxi() then
        clearSamples()
        return nil
    end

    local map, x, y = State.PlayerPos()
    if not map or not isFinite(x) or not isFinite(y) then
        clearSamples()
        return nil
    end
    dockCheck(map, x, y, t)

    local cands = candidateRoutesAt(map, x, y)
    if not cands then
        clearSamples()
        return nil
    end

    local samples = rider.samples
    local prev = samples[#samples]
    if prev then
        local dt = t - prev.t
        if dt < 0.4 then return nil end
        if dt > WIN_MAX_GAP then
            clearSamples()
        end
    end

    samples[#samples + 1] = { t = t, map = map, x = x, y = y }
    while #samples > WIN_MAX do
        table.remove(samples, 1)
    end

    if not windowHasMotion(samples) then return nil end

    local best, secondCost = nil, huge
    for i = 1, #cands do
        local fit = fitRoute(cands[i], samples)
        if fit then
            if not best or fit.cost < best.cost then
                if best then secondCost = min(secondCost, best.cost) end
                best = fit
            else
                secondCost = min(secondCost, fit.cost)
            end
        end
    end

    if not best then return nil end
    -- Reject ambiguous matches when two distinct routes score similarly
    if secondCost < huge and best.cost >= secondCost * 0.5 then
        return nil
    end

    local key = best.route.key
    local lastT = rider.lastCommitAt[key]
    local lastAcc = rider.lastCommitAcc[key]
    local lastEp = rider.lastCommitEpoch[key]
    if lastT and (t - lastT) < RIDE_REFIT_MIN_GAP then
        local shift = lastEp and abs(signedPhaseDiff(best.epoch, lastEp, best.route.period)) or huge
        if shift < 0.25 and lastAcc and best.acc >= lastAcc - 0.1 then
            return nil
        end
    end

    local ok, delta = C.Calibrate(key, best.epoch, best.acc, "ride", nil, t)
    if ok then
        rider.lastCommitAt[key] = t
        rider.lastCommitAcc[key] = best.acc
        rider.lastCommitEpoch[key] = best.epoch
    end
    return ok and key or nil, delta
end

-------------------------------------------------------------------------------
--  Driver: one sample a second (WS.Every, Core/State.lua)
-------------------------------------------------------------------------------
WS.Every(SAMPLE_INTERVAL, "Clock.Sample", function() C.Sample() end)
