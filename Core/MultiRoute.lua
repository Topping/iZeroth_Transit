-------------------------------------------------------------------------------
--  Transit Core/MultiRoute.lua - multi-stop planner (N <= 6 stops):
--    * CloneCtxForLeg: pure ctx clone with updated origin, dest, now, cooldowns
--    * Chain: sequential time-dependent Router.Plan propagating arrive & CDs
--    * BuildMatrix: <= 42 noAlternatives Router.Plan searches inside coroutine
--    * SolveOrder: pure Lua 5.1 arithmetic Held-Karp DP with hearth & fixedEnd
--    * SolveAndChain / OptimizeAndPlan / PlanAsync: ordered & fastest modes
--    * LegRes / LegRecord / Splice: the one way a trip's multi-stop record is
--      read, rebuilt for one re-planned leg, and spliced with a partial plan
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local MR = {}
WS.MultiRoute = MR

local R, S, J, HP = WS.Router, WS.State, WS.Jobs, WS.Heap
local floor, max, huge = math.floor, math.max, math.huge

MR.MAX_STOPS = 6
MR.HEARTH_COOLDOWN = 3600
MR.ASTRAL_RECALL_SPELL = 556
MR.ASTRAL_COOLDOWN = 900

local POW2 = { 1, 2, 4, 8, 16, 32, 64 }

-------------------------------------------------------------------------------
--  Helpers
-------------------------------------------------------------------------------
local function inCoroutine()
    local co, isMain = coroutine.running()
    return co ~= nil and not isMain
end

local function maybeYield()
    if HP and HP.CanYield and HP.CanYield() then
        HP.Slice(HP.Clock())
        return
    end
    if inCoroutine() then
        coroutine.yield()
    end
end

local function shallowCopy(t)
    if type(t) ~= "table" then return t end
    local o = {}
    for k, v in pairs(t) do o[k] = v end
    return o
end

local function copyArray(arr)
    local o = {}
    if not arr then return o end
    for i = 1, #arr do o[i] = arr[i] end
    return o
end

local function cloneBans(bans)
    if not bans then return nil end
    local out = { modes = {}, keys = {} }
    if bans.modes then
        for k, v in pairs(bans.modes) do out.modes[k] = v end
    end
    if bans.keys then
        for k, v in pairs(bans.keys) do out.keys[k] = v end
    end
    return out
end

local function mergeBanTables(a, b)
    if not a then return cloneBans(b) end
    if not b then return cloneBans(a) end
    local out = cloneBans(a)
    for k, v in pairs(b.modes or {}) do if v then out.modes[k] = true end end
    for k, v in pairs(b.keys or {}) do if v then out.keys[k] = true end end
    return out
end

local function fac(f, side)
    return f == 3 or (f ~= nil and f == side)
end

local function identityOrder(n)
    local o = {}
    for i = 1, n do o[i] = i end
    return o
end

local function sameOrder(order)
    if not order then return true end
    for i = 1, #order do
        if order[i] ~= i then return false end
    end
    return true
end

-------------------------------------------------------------------------------
--  CloneCtxForLeg
-------------------------------------------------------------------------------
function MR.CloneCtxForLeg(baseCtx, origin, dest, now, usedCooldowns)
    local src = baseCtx or {}
    local ctx = {}
    for k, v in pairs(src) do ctx[k] = v end

    ctx.origin = shallowCopy(origin or src.origin)
    ctx.dest = shallowCopy(dest or src.dest)
    ctx.now = (now ~= nil) and now or (src.now or 0)
    ctx.noAlternatives = true

    if src.params then ctx.params = shallowCopy(src.params) end
    if src.speeds then ctx.speeds = shallowCopy(src.speeds) end
    if type(src.knownTaxi) == "table" then ctx.knownTaxi = shallowCopy(src.knownTaxi) end
    if src.epochs then ctx.epochs = shallowCopy(src.epochs) end
    if src.bans then ctx.bans = cloneBans(src.bans) end

    if src.hearth then
        local h = shallowCopy(src.hearth)
        local hr = h.readyAt or 0
        if usedCooldowns and usedCooldowns.hearthReadyAt and usedCooldowns.hearthReadyAt > hr then
            hr = usedCooldowns.hearthReadyAt
        end
        h.readyAt = hr
        ctx.hearth = h
    end

    if src.teleports then
        local tps = {}
        local tpUsed = usedCooldowns and usedCooldowns.teleports
        for i = 1, #src.teleports do
            local t = shallowCopy(src.teleports[i])
            local sp = tonumber(t.spell) or t.spell
            local tr = t.readyAt or 0
            if tpUsed then
                local u = tpUsed[sp] or tpUsed[t.spell]
                if u and u > tr then tr = u end
            end
            t.readyAt = tr
            tps[i] = t
        end
        ctx.teleports = tps
    end

    return ctx
end

-------------------------------------------------------------------------------
--  Leg records
-------------------------------------------------------------------------------
-- the plan of one multi-stop leg as a Router.Plan result (nil when the leg has no route)
function MR.LegRes(leg)
    if not leg then return nil end
    if leg.res then return leg.res end
    if leg.it then return { best = leg.it, alternatives = {} } end
    return nil
end

-- what an itinerary spends: hearthstone, Astral Recall, teleport spells ({[spell] = true})
local function legUsage(it)
    local usedHearth, usedAstral, usedTeleports = false, false, {}
    for _, l in ipairs((it and it.legs) or {}) do
        if l.mode == "hearth" then
            usedHearth = true
        elseif l.mode == "teleport" and l.spell then
            local sp = tonumber(l.spell) or l.spell
            usedTeleports[sp] = true
            if sp == MR.ASTRAL_RECALL_SPELL then usedAstral = true end
        end
    end
    return usedHearth, usedAstral, usedTeleports
end

-- A multi-stop leg record for stop `idx` planned with ctx -> res. The used-cooldown flags
-- always describe res.best (a re-plan that drops the hearthstone no longer claims it).
function MR.LegRecord(idx, ctx, dest, res)
    local it = res.best
    local depart = ctx.now or 0
    local arrive = it.arrive or (depart + (it.seconds or 0))
    local usedHearth, usedAstral, usedTeleports = legUsage(it)
    return {
        index = idx,
        origin = ctx.origin,
        dest = dest,
        res = res,
        it = it,
        ctx = ctx,
        depart = depart,
        arrive = arrive,
        seconds = it.seconds or (arrive - depart),
        usedHearth = usedHearth,
        usedAstral = usedAstral,
        usedTeleports = usedTeleports,
    }
end

-- Splices a partial plan (MR.Chain / SolveAndChain over the stops from `at` on) into a
-- multi-stop record: legs 1..at-1 are kept (a placeholder where one is missing), the
-- plan's legs land at at.., re-indexed; arrive / totalSeconds / complete follow the plan.
-- stops (optional) is the full stop list to keep; else prefix stops + plan.stops.
-- multi is updated in place (its old arrays are never mutated); nil starts a new record.
function MR.Splice(multi, at, plan, stops)
    multi = multi or {}
    plan = plan or {}
    local oldLegs, oldStops = multi.legs or {}, multi.stops or {}
    local newStops, newLegs = {}, {}
    if stops then
        newStops = copyArray(stops)
    else
        for k = 1, at - 1 do newStops[k] = oldStops[k] end
        for j, s in ipairs(plan.stops or {}) do newStops[at + j - 1] = s end
    end
    for k = 1, at - 1 do newLegs[k] = oldLegs[k] or { index = k, dest = newStops[k] } end
    for j, leg in ipairs(plan.legs or {}) do
        leg.index = at + j - 1
        newLegs[at + j - 1] = leg
    end
    multi.stops, multi.legs = newStops, newLegs
    local last = newLegs[#newStops]
    multi.arrive = plan.arrive or (last and last.arrive)
    local dep = (newLegs[1] and newLegs[1].depart) or multi.depart or plan.depart
        or (S and S.Now and S.Now()) or 0
    if multi.depart == nil then multi.depart = dep end
    multi.totalSeconds = (multi.arrive or dep) - dep
    multi.complete = plan.complete
    return multi
end

-------------------------------------------------------------------------------
--  Chain: sequential time-dependent Router.Plan across stops[1..N]
-------------------------------------------------------------------------------
local function cloneCooldowns(cd, baseCtx)
    local out = {
        hearthReadyAt = (baseCtx and baseCtx.hearth and baseCtx.hearth.readyAt) or nil,
        teleports = {},
    }
    if cd then
        if cd.hearthReadyAt and (not out.hearthReadyAt or cd.hearthReadyAt > out.hearthReadyAt) then
            out.hearthReadyAt = cd.hearthReadyAt
        end
        if cd.teleports then
            for k, v in pairs(cd.teleports) do
                out.teleports[k] = v
            end
        end
    end
    return out
end

function MR.Chain(graph, baseCtx, stops, opts)
    opts = opts or {}
    stops = stops or {}
    local startNow = (opts.startNow ~= nil) and opts.startNow or ((baseCtx and baseCtx.now) or 0)
    local curNow = startNow
    local curOrigin = opts.startOrigin or (baseCtx and baseCtx.origin)
    local usedCooldowns = cloneCooldowns(opts.initialCooldowns, baseCtx)

    local n = #stops
    if n == 0 then
        return {
            stops = {},
            legs = {},
            depart = startNow,
            arrive = startNow,
            totalSeconds = 0,
            complete = true,
            usedCooldowns = usedCooldowns,
        }
    end

    local legs = {}
    local outStops = copyArray(stops)
    local tpCDs = opts.teleportCooldowns
    local tpCastBySpell = {}
    if graph and graph.teleports then
        for _, gtp in ipairs(graph.teleports) do
            local sp = tonumber(gtp.spell) or gtp.spell
            if sp ~= nil and gtp.cast ~= nil then
                tpCastBySpell[sp] = gtp.cast
            end
        end
    end

    for i = 1, n do
        if i > 1 then maybeYield() end
        local stop = stops[i]
        local legCtx = MR.CloneCtxForLeg(baseCtx, curOrigin, stop, curNow, usedCooldowns)
        if opts.noAlternatives == false then legCtx.noAlternatives = false end
        if opts.prepareLegCtx then opts.prepareLegCtx(legCtx, i, stop) end

        local res = R.Plan(graph, legCtx)
        if not res or not res.best then
            return {
                stops = outStops,
                legs = legs,
                depart = startNow,
                arrive = nil,
                totalSeconds = huge,
                complete = false,
                failedAt = i,
                usedCooldowns = usedCooldowns,
            }
        end

        local it = res.best
        local params = legCtx.params or R.DEFAULT_PARAMS
        local hCast = (params.hearthCast ~= nil) and params.hearthCast or R.DEFAULT_PARAMS.hearthCast

        for _, l in ipairs(it.legs or {}) do
            if l.mode == "hearth" then
                local castEnd = (l.depart or curNow) + (l.wait or 0) + hCast
                local readyAt = castEnd + MR.HEARTH_COOLDOWN
                if not usedCooldowns.hearthReadyAt or readyAt > usedCooldowns.hearthReadyAt then
                    usedCooldowns.hearthReadyAt = readyAt
                end
            elseif l.mode == "teleport" and l.spell then
                local sp = tonumber(l.spell) or l.spell
                local cd = nil
                if tpCDs and tpCDs[sp] ~= nil then
                    cd = tpCDs[sp]
                elseif sp == MR.ASTRAL_RECALL_SPELL then
                    cd = MR.ASTRAL_COOLDOWN
                end
                if cd and cd > 0 then
                    local tpCast = params.teleportCast
                    if tpCast == nil then tpCast = tpCastBySpell[sp] end
                    if tpCast == nil then tpCast = R.DEFAULT_PARAMS.teleportCast end
                    local castEnd = (l.depart or curNow) + (l.wait or 0) + tpCast
                    local readyAt = castEnd + cd
                    if not usedCooldowns.teleports[sp] or readyAt > usedCooldowns.teleports[sp] then
                        usedCooldowns.teleports[sp] = readyAt
                    end
                end
            end
        end

        legs[i] = MR.LegRecord(i, legCtx, shallowCopy(stop), res)
        curNow = legs[i].arrive
        curOrigin = stop
    end

    return {
        stops = outStops,
        legs = legs,
        depart = startNow,
        arrive = curNow,
        totalSeconds = curNow - startNow,
        complete = true,
        usedCooldowns = usedCooldowns,
    }
end

-------------------------------------------------------------------------------
--  BuildMatrix: <= N*(N+1) <= 42 noAlternatives searches without terrain
-------------------------------------------------------------------------------
local function detectCooldownOptions(graph, baseCtx)
    local bans = baseCtx and baseCtx.bans
    local banModes = (bans and bans.modes) or {}
    local banKeys = (bans and bans.keys) or {}
    local hObj = baseCtx and baseCtx.hearth
    local hasHearth = (hObj ~= nil) and not hObj.astralOnly and ((hObj.readyAt or 0) < huge) and (not banModes.hearth) and (not banKeys.hearth)

    local side = baseCtx and R.SideOf(baseCtx.faction)
    local graphHasAstral = false
    local astralGraphCast = nil
    if graph and graph.teleports then
        for _, gtp in ipairs(graph.teleports) do
            if tonumber(gtp.spell) == MR.ASTRAL_RECALL_SPELL and fac(gtp.faction, side) then
                graphHasAstral = true
                astralGraphCast = gtp.cast
                break
            end
        end
    end

    local hasAstral = false
    local astralReadyAt = 0
    local cls = baseCtx and baseCtx.class and string.upper(tostring(baseCtx.class)) or nil
    local astralBanned = banModes.teleport or banKeys["teleport@" .. MR.ASTRAL_RECALL_SPELL]
    if hObj ~= nil and graphHasAstral and not astralBanned and (cls == nil or cls == "SHAMAN") and baseCtx and baseCtx.teleports then
        for _, tp in ipairs(baseCtx.teleports) do
            if tonumber(tp.spell) == MR.ASTRAL_RECALL_SPELL then
                hasAstral = true
                astralReadyAt = tp.readyAt or 0
                break
            end
        end
    end

    return {
        bans = bans,
        hObj = hObj,
        hasHearth = hasHearth,
        hasAstral = hasAstral,
        hearthReadyAt = hObj and (hObj.readyAt or 0) or nil,
        astralReadyAt = astralReadyAt,
        astralGraphCast = astralGraphCast,
    }
end

function MR.BuildMatrix(graph, baseCtx, stops)
    stops = stops or {}
    local n = #stops
    if n > MR.MAX_STOPS then
        error("MultiRoute: at most " .. MR.MAX_STOPS .. " stops")
    end

    local now0 = (baseCtx and baseCtx.now) or 0
    local params = (baseCtx and baseCtx.params) or {}
    local hearthCast = (params.hearthCast ~= nil) and params.hearthCast or R.DEFAULT_PARAMS.hearthCast
    local loading = (params.loading ~= nil) and params.loading or R.DEFAULT_PARAMS.loading

    local cdOpts = detectCooldownOptions(graph, baseCtx)
    local bans = cdOpts.bans
    local hObj = cdOpts.hObj
    local hasHearth = cdOpts.hasHearth
    local hasAstral = cdOpts.hasAstral
    local hearthReadyAt = cdOpts.hearthReadyAt
    local astralReadyAt = cdOpts.astralReadyAt

    local teleportCast = params.teleportCast
    if teleportCast == nil then teleportCast = cdOpts.astralGraphCast end
    if teleportCast == nil then teleportCast = R.DEFAULT_PARAMS.teleportCast end

    if n == 0 then
        return {
            n = 0,
            now = now0,
            noHearth = {},
            hToStop = {},
            hearth = {},
            astral = {},
            hasHearth = hasHearth,
            hasAstral = hasAstral,
            hearthReadyAt = hearthReadyAt,
            hearthCast = hearthCast,
            astralReadyAt = hasAstral and astralReadyAt or nil,
            astralCast = teleportCast,
            loading = loading,
            hearthLoad = {},
            searches = 0,
        }
    end

    -- Never clear ctx.hearth; ban hearth and Astral Recall via MergeBans so
    -- non-hearth edges stay clean while hearth origin remains coherent.
    local matrixBans = R.MergeBans(bans, { "hearth" }, { "teleport@" .. MR.ASTRAL_RECALL_SPELL })
    local searches = 0

    local function runPlan(origin, dest, t)
        if searches > 0 then maybeYield() end
        local ctx = MR.CloneCtxForLeg(baseCtx, origin, dest, t, nil)
        ctx.noAlternatives = true
        ctx.bans = cloneBans(matrixBans)
        if ctx.params then ctx.params.terrain = nil end
        searches = searches + 1
        local res = R.Plan(graph, ctx)
        if res and res.best then return res.best.seconds end
        return huge
    end

    local noHearth = {}
    for u = 0, n do
        noHearth[u] = {}
        local uPos = (u == 0) and baseCtx.origin or stops[u]
        for j = 1, n do
            if u == j then
                noHearth[u][j] = 0
            else
                noHearth[u][j] = runPlan(uPos, stops[j], now0)
            end
        end
    end

    local hToStop = nil
    local hearthLoad = {}
    local hearthMat = {}
    local astralMat = {}

    if hasHearth or hasAstral then
        hToStop = {}
        for j = 1, n do
            hToStop[j] = runPlan(hObj, stops[j], now0 + hearthCast)
        end
        for u = 0, n do
            local uPos = (u == 0) and baseCtx.origin or stops[u]
            local load = (uPos and hObj and uPos.map ~= hObj.map) and loading or 0
            hearthLoad[u] = load
            hearthMat[u] = {}
            astralMat[u] = {}
            local estAtU = (u == 0) and 0 or (noHearth[0][u] or huge)
            local tEst = (estAtU < huge) and (now0 + estAtU) or now0
            for j = 1, n do
                if u == j or hToStop[j] >= huge then
                    hearthMat[u][j] = huge
                    astralMat[u][j] = huge
                else
                    if hasHearth then
                        local waitH = max(0, (hearthReadyAt or 0) - tEst)
                        hearthMat[u][j] = waitH + hearthCast + load + hToStop[j]
                    else
                        hearthMat[u][j] = huge
                    end
                    if hasAstral then
                        local waitA = max(0, astralReadyAt - tEst)
                        astralMat[u][j] = waitA + teleportCast + load + hToStop[j]
                    else
                        astralMat[u][j] = huge
                    end
                end
            end
        end
    end

    return {
        n = n,
        now = now0,
        noHearth = noHearth,
        hToStop = hToStop,
        hearth = hearthMat,
        astral = astralMat,
        hasHearth = hasHearth,
        hasAstral = hasAstral,
        hearthReadyAt = hearthReadyAt,
        hearthCast = hearthCast,
        astralReadyAt = hasAstral and astralReadyAt or nil,
        astralCast = teleportCast,
        loading = loading,
        hearthLoad = hearthLoad,
        searches = searches,
    }
end

-------------------------------------------------------------------------------
--  SolveOrder: pure Lua 5.1 arithmetic Held-Karp DP (N <= 6)
-------------------------------------------------------------------------------
function MR.SolveOrder(matrix, stops, opts)
    opts = opts or {}
    stops = stops or {}
    local n = #stops
    if n == 0 and matrix and matrix.n then n = matrix.n end
    if n > MR.MAX_STOPS then
        error("MultiRoute: at most " .. MR.MAX_STOPS .. " stops")
    end
    if n == 0 then
        return { order = {}, orderedStops = {}, estSeconds = 0 }
    end

    local now0 = (matrix and matrix.now) or 0
    local noHearth = (matrix and matrix.noHearth) or {}
    local hToStop = matrix and matrix.hToStop
    local synHearth = matrix and matrix.hearth
    local synAstral = matrix and matrix.astral

    local hasHearth = false
    if matrix then
        if matrix.hasHearth ~= nil then
            hasHearth = matrix.hasHearth and true or false
        elseif hToStop ~= nil or (synHearth ~= nil and next(synHearth) ~= nil) then
            hasHearth = true
        end
    end
    local hasAstral = (matrix and matrix.hasAstral) and true or false

    local hearthReadyAt = (matrix and matrix.hearthReadyAt) or 0
    local hearthCast = (matrix and matrix.hearthCast) or R.DEFAULT_PARAMS.hearthCast
    local hearthLoad = (matrix and matrix.hearthLoad) or {}

    local astralReadyAt = (matrix and matrix.astralReadyAt) or 0
    local astralCast = (matrix and matrix.astralCast) or R.DEFAULT_PARAMS.teleportCast

    local function costNoHearth(u, j)
        local row = noHearth[u]
        local v = row and row[j]
        if v == nil then return huge end
        return v
    end

    local function costHearth(u, j, elapsed)
        if not hasHearth then return huge end
        local wait = max(0, hearthReadyAt - (now0 + elapsed))
        if hToStop then
            local hs = hToStop[j]
            if not hs or hs >= huge then return huge end
            return wait + hearthCast + (hearthLoad[u] or 0) + hs
        elseif synHearth then
            local row = synHearth[u]
            local v = row and row[j]
            if not v or v >= huge then return huge end
            return wait + v
        end
        return huge
    end

    local function costAstral(u, j, elapsed)
        if not hasAstral then return huge end
        local wait = max(0, astralReadyAt - (now0 + elapsed))
        if hToStop then
            local hs = hToStop[j]
            if not hs or hs >= huge then return huge end
            return wait + astralCast + (hearthLoad[u] or 0) + hs
        elseif synAstral then
            local row = synAstral[u]
            local v = row and row[j]
            if not v or v >= huge then return huge end
            return wait + v
        end
        return huge
    end

    if n == 1 then
        local bestCost = costNoHearth(0, 1)
        local hearthLeg, astralLeg = nil, nil
        local cH = costHearth(0, 1, 0)
        if cH < bestCost - 1e-9 then
            bestCost = cH
            hearthLeg = 1
            astralLeg = nil
        end
        local cA = costAstral(0, 1, 0)
        if cA < bestCost - 1e-9 then
            bestCost = cA
            hearthLeg = nil
            astralLeg = 1
        end
        if bestCost >= huge then return nil, "unreachable" end
        return {
            order = { 1 },
            orderedStops = { stops[1] },
            estSeconds = bestCost,
            hearthLeg = hearthLeg,
            astralLeg = astralLeg,
        }
    end

    local fixedEnd = opts.fixedEnd and n >= 2
    local fullMask = POW2[n + 1] - 1
    local initH = (hasHearth and 1 or 0) + (hasAstral and 2 or 0)

    local dp = {}
    local prevLast = {}
    local prevH = {}
    for mask = 1, fullMask do
        dp[mask] = {}
        prevLast[mask] = {}
        prevH[mask] = {}
        for i = 1, n do
            dp[mask][i] = {}
            prevLast[mask][i] = {}
            prevH[mask][i] = {}
        end
    end

    local function relaxDP(mask, last, h, cost, pLast, pH)
        if cost >= huge then return end
        local cur = dp[mask][last][h]
        if cur == nil or cost < cur - 1e-9 then
            dp[mask][last][h] = cost
            prevLast[mask][last][h] = pLast
            prevH[mask][last][h] = pH
        end
    end

    for i = 1, n do
        if not (fixedEnd and i == n) then
            local m = POW2[i]
            relaxDP(m, i, initH, costNoHearth(0, i), 0, initH)
            if initH % 2 == 1 then
                relaxDP(m, i, initH - 1, costHearth(0, i, 0), 0, initH)
            end
            if floor(initH / 2) % 2 == 1 then
                relaxDP(m, i, initH - 2, costAstral(0, i, 0), 0, initH)
            end
        end
    end

    for mask = 1, fullMask - 1 do
        for last = 1, n do
            if floor(mask / POW2[last]) % 2 == 1 then
                local dpRow = dp[mask][last]
                for h = initH, 0, -1 do
                    local cur = dpRow[h]
                    if cur ~= nil and cur < huge then
                        local canH = (h % 2 == 1)
                        local canA = (floor(h / 2) % 2 == 1)
                        for nx = 1, n do
                            if floor(mask / POW2[nx]) % 2 == 0 then
                                local nmask = mask + POW2[nx]
                                if not (fixedEnd and nx == n and nmask ~= fullMask) then
                                    local cNo = costNoHearth(last, nx)
                                    if cNo < huge then
                                        relaxDP(nmask, nx, h, cur + cNo, last, h)
                                    end
                                    if canH then
                                        local cH = costHearth(last, nx, cur)
                                        if cH < huge then
                                            relaxDP(nmask, nx, h - 1, cur + cH, last, h)
                                        end
                                    end
                                    if canA then
                                        local cA = costAstral(last, nx, cur)
                                        if cA < huge then
                                            relaxDP(nmask, nx, h - 2, cur + cA, last, h)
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

    local bestCost = huge
    local bestLast = nil
    local bestH = nil
    local lastStart = fixedEnd and n or 1
    local lastEnd = fixedEnd and n or n
    for h = initH, 0, -1 do
        for last = lastStart, lastEnd do
            local c = dp[fullMask][last][h]
            if c ~= nil and c < huge and (bestLast == nil or c < bestCost - 1e-9) then
                bestCost = c
                bestLast = last
                bestH = h
            end
        end
    end

    if not bestLast or bestCost >= huge then
        return nil, "unreachable"
    end

    local order = {}
    local hearthLeg = nil
    local astralLeg = nil
    local curMask = fullMask
    local curLast = bestLast
    local curH = bestH
    for idx = n, 1, -1 do
        order[idx] = curLast
        local pLast = prevLast[curMask][curLast][curH]
        local pH = prevH[curMask][curLast][curH]
        if pH ~= nil and curH ~= nil then
            if (pH % 2 == 1) and (curH % 2 == 0) then
                hearthLeg = idx
            end
            if (floor(pH / 2) % 2 == 1) and (floor(curH / 2) % 2 == 0) then
                astralLeg = idx
            end
        end
        curMask = curMask - POW2[curLast]
        curLast = pLast
        curH = pH
    end

    local orderedStops = {}
    for i = 1, n do
        orderedStops[i] = stops[order[i]]
    end

    return {
        order = order,
        orderedStops = orderedStops,
        estSeconds = bestCost,
        hearthLeg = hearthLeg,
        astralLeg = astralLeg,
    }
end

-------------------------------------------------------------------------------
--  SolveAndChain / OptimizeAndPlan / PlanAsync
--    * In "ordered" Suggest mode, if reordering turns an unreachable route
--      into a reachable one, suggest.savedSeconds = math.huge and
--      suggest.fixesUnreachable = true.
--    * Never wrap yielding calls in pcall (Lua 5.1 forbids yielding across C).
-------------------------------------------------------------------------------
local function buildReservedChainOpts(opts, solved)
    local banHearthBefore = solved and solved.hearthLeg or nil
    local banAstralBefore = solved and solved.astralLeg or nil

    if (not banHearthBefore or banHearthBefore <= 1) and (not banAstralBefore or banAstralBefore <= 1) then
        return opts
    end

    local chainOpts = shallowCopy(opts or {})
    local userPrepare = opts and opts.prepareLegCtx
    local astralKey = "teleport@" .. MR.ASTRAL_RECALL_SPELL
    chainOpts.prepareLegCtx = function(legCtx, i, stop)
        if userPrepare then
            userPrepare(legCtx, i, stop)
        end
        local modesToBan = nil
        local keysToBan = nil
        if banHearthBefore and i < banHearthBefore then
            modesToBan = { "hearth" }
        end
        if banAstralBefore and i < banAstralBefore then
            keysToBan = { astralKey }
        end
        if modesToBan or keysToBan then
            legCtx.bans = R.MergeBans(legCtx.bans, modesToBan, keysToBan)
        end
    end
    return chainOpts
end

local function validatePlanInputs(graph, baseCtx, stops)
    if stops ~= nil and type(stops) ~= "table" then
        return "stops must be a table"
    end
    if stops and #stops > MR.MAX_STOPS then
        return "at most " .. MR.MAX_STOPS .. " stops"
    end
    if not graph then
        return "missing graph"
    end
    if not baseCtx or type(baseCtx.origin) ~= "table"
        or baseCtx.origin.map == nil or baseCtx.origin.x == nil or baseCtx.origin.y == nil then
        return "missing origin"
    end
    if not R.SideOf(baseCtx.faction) then
        return "faction must be Alliance or Horde, got " .. tostring(baseCtx.faction)
    end
    if stops then
        for i = 1, #stops do
            local s = stops[i]
            if type(s) ~= "table" or s.map == nil or s.x == nil or s.y == nil then
                return "invalid stop at index " .. i
            end
        end
    end
    return nil
end

function MR.SolveAndChain(graph, baseCtx, stops, opts)
    opts = opts or {}
    stops = stops or {}
    local n = #stops
    if n > MR.MAX_STOPS then
        error("MultiRoute: at most " .. MR.MAX_STOPS .. " stops")
    end

    local mode = opts.mode or "fastest"
    local fixedEnd = opts.fixedEnd and true or false

    if mode == "ordered" then
        local current = MR.Chain(graph, baseCtx, stops, opts)
        current.mode = "ordered"
        current.fixedEnd = fixedEnd
        current.order = identityOrder(n)
        current.orderedStops = copyArray(stops)

        if opts.compareWithCurrent or opts.suggest then
            if n <= 1 or (n == 2 and fixedEnd) then
                current.matrixSearches = 0
                current.suggest = {
                    order = identityOrder(n),
                    orderedStops = copyArray(stops),
                    plan = current,
                    totalSeconds = current.totalSeconds,
                    savedSeconds = 0,
                }
            else
                local matrix = MR.BuildMatrix(graph, baseCtx, stops)
                current.matrixSearches = matrix.searches
                local solved = MR.SolveOrder(matrix, stops, { fixedEnd = fixedEnd })
                if not solved or sameOrder(solved.order) then
                    current.suggest = {
                        order = identityOrder(n),
                        orderedStops = copyArray(stops),
                        plan = current,
                        totalSeconds = current.totalSeconds,
                        savedSeconds = 0,
                    }
                else
                    local sugOpts = buildReservedChainOpts(opts, solved)
                    local suggested = MR.Chain(graph, baseCtx, solved.orderedStops, sugOpts)
                    suggested.mode = "ordered"
                    suggested.fixedEnd = fixedEnd
                    suggested.order = solved.order
                    suggested.orderedStops = solved.orderedStops
                    suggested.estSeconds = solved.estSeconds
                    suggested.hearthLeg = solved.hearthLeg
                    suggested.astralLeg = solved.astralLeg

                    local saved = 0
                    local fixesUnreachable = false
                    if suggested.complete then
                        if not current.complete then
                            saved = huge
                            fixesUnreachable = true
                        elseif current.totalSeconds - suggested.totalSeconds > 1e-6 then
                            saved = max(0, current.totalSeconds - suggested.totalSeconds)
                        end
                    end

                    if saved <= 0 then
                        current.suggest = {
                            order = identityOrder(n),
                            orderedStops = copyArray(stops),
                            plan = current,
                            totalSeconds = current.totalSeconds,
                            savedSeconds = 0,
                        }
                    else
                        current.suggest = {
                            order = solved.order,
                            orderedStops = solved.orderedStops,
                            plan = suggested,
                            totalSeconds = suggested.totalSeconds,
                            savedSeconds = saved,
                            fixesUnreachable = fixesUnreachable or nil,
                            estSeconds = solved.estSeconds,
                            hearthLeg = solved.hearthLeg,
                            astralLeg = solved.astralLeg,
                        }
                    end
                end
            end
        end

        return current
    end

    -- Mode 2: "fastest"
    local cdOpts = (n == 2 and fixedEnd) and detectCooldownOptions(graph, baseCtx) or nil
    if n <= 1 or (n == 2 and fixedEnd and not cdOpts.hasHearth and not cdOpts.hasAstral) then
        local plan = MR.Chain(graph, baseCtx, stops, opts)
        plan.mode = "fastest"
        plan.fixedEnd = fixedEnd
        plan.order = identityOrder(n)
        plan.orderedStops = copyArray(stops)
        plan.estSeconds = plan.totalSeconds
        plan.matrixSearches = 0
        return plan
    end

    local matrix = MR.BuildMatrix(graph, baseCtx, stops)
    local solved = MR.SolveOrder(matrix, stops, { fixedEnd = fixedEnd })
    if not solved then
        local plan = MR.Chain(graph, baseCtx, stops, opts)
        plan.mode = "fastest"
        plan.fixedEnd = fixedEnd
        plan.order = identityOrder(n)
        plan.orderedStops = copyArray(stops)
        plan.estSeconds = huge
        plan.matrixSearches = matrix.searches
        return plan
    end

    local chainOpts = buildReservedChainOpts(opts, solved)
    local plan = MR.Chain(graph, baseCtx, solved.orderedStops, chainOpts)
    plan.mode = "fastest"
    plan.fixedEnd = fixedEnd
    plan.order = solved.order
    plan.orderedStops = solved.orderedStops
    plan.estSeconds = solved.estSeconds
    plan.hearthLeg = solved.hearthLeg
    plan.astralLeg = solved.astralLeg
    plan.matrixSearches = matrix.searches
    return plan
end

function MR.OptimizeAndPlan(graph, baseCtx, stops, opts, cb)
    local function run()
        local err = validatePlanInputs(graph, baseCtx, stops)
        if err then
            if cb then cb(nil, err, baseCtx) end
            return
        end
        local plan = MR.SolveAndChain(graph, baseCtx, stops, opts)
        if not plan then
            if cb then cb(nil, "no way found", baseCtx) end
            return
        end
        if cb then cb(plan, nil, baseCtx) end
    end
    if inCoroutine() or not J or not J.Foreground then
        run()
        return
    end
    return J.Foreground("plan", run)
end

function MR.PlanAsync(stops, opts, cb)
    local function run()
        if stops ~= nil and type(stops) ~= "table" then
            if cb then cb(nil, "stops must be a table") end
            return
        end
        if stops and #stops > MR.MAX_STOPS then
            if cb then cb(nil, "at most " .. MR.MAX_STOPS .. " stops") end
            return
        end
        local first = stops and stops[1] or nil
        -- Nav.PlanCtx (Core/Main.lua) builds every planner ctx; without Main (unit tests that
        -- load this file alone) fall back to State.BuildCtx + the settings' bans. The matrix
        -- never waits on terrain, so neither does this ctx.
        local nav = WS.Nav
        local ctx, info
        if nav and nav.PlanCtx then
            ctx, info = nav.PlanCtx(first, { bans = nav.SettingBans and nav.SettingBans() or false, terrain = false })
        else
            ctx, info = S.BuildCtx(first)
            if ctx and nav and nav.SettingBans then ctx.bans = nav.SettingBans() end
        end
        if not ctx then
            if cb then cb(nil, info, nil, info) end
            return
        end
        if opts and opts.bans then
            ctx.bans = mergeBanTables(ctx.bans, opts.bans)
        end
        local err = validatePlanInputs(TransitGraph, ctx, stops)
        if err then
            if cb then cb(nil, err, ctx, info) end
            return
        end
        local plan = MR.SolveAndChain(TransitGraph, ctx, stops or {}, opts)
        if not plan then
            if cb then cb(nil, "no way found", ctx, info) end
            return
        end
        if cb then cb(plan, nil, ctx, info) end
    end
    if inCoroutine() or not J or not J.Foreground then
        run()
        return
    end
    return J.Foreground("plan", run)
end
