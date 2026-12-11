-------------------------------------------------------------------------------
--  Transit Core/Router.lua - time-dependent earliest-arrival planner.
--  Faithful port of tools/lib/router.js (ground.js: Core/Ground.lua; same params,
--  states, relax order and tie-breaks). Differences, all deliberate:
--    * ground legs carry `parts` (from, to) so the map can draw the leg's
--      polyline (R.LegPolyline);
--    * ctx.noAlternatives skips the alternative searches (periodic re-plans);
--    * flights follow Blizzard's TaxiPathGraph: one click = the Dijkstra route (weight straightYards, tie-break
--      cost, hop count) over the known direct hops, landing at the destination; a second flight from there is a
--      re-book (never merged, 'split ticket'). ctx.allowSplitFlights == false or the "nosplit" ban suppresses it.
--      ctx.flightTimes = { ["fpA>fpB"] = s, ["fpA>fpM>fpB"] = s } overrides hop / chain durations.
--  ctx = { faction = "Alliance"|"Horde"|1|2, now, origin = {map,x,y,name?},
--          dest = {...}, speeds = {run, mounted, form}, knownTaxi = "all" | {ids} | {[id]=true},
--          hearth = {map,x,y,readyAt,name?} | nil, teleports = {{spell, readyAt}},
--          epochs = {[routeKey] = {e, acc}}, class = "MAGE"|..., params = {...},
--          flightTimes = {...}, allowSplitFlights = true|false }
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local R = {}
WS.Router = R
local HP = WS.Heap
local makeGround = WS.Ground.Make

local floor, sqrt, fmod, huge = math.floor, math.sqrt, math.fmod, math.huge

R.LONG_WAIT = 45             -- s: a transport wait longer than this earns an alternative without that route
R.DEFAULT_PARAMS = {
    fmInteract = 8, flightStop = 0, mountUp = 3, mountUpMinYards = 60, loading = 8,
    hearthCast = 10, teleportCast = 10, detour = 1.3, longDetourStart = 2500, longDetourExtra = 0.45,
    attachHubs = 15, flightSplitMinSave = 20, rebookWalkYards = 1200,
}
local NON_GROUND = { "fly", "boat", "zeppelin", "tram", "portal", "hearth", "teleport" }
local IS_NON_GROUND = {}
for i = 1, #NON_GROUND do IS_NON_GROUND[NON_GROUND[i]] = true end

-- floored modulo with an exact remainder (JS: r = a % p; r < 0 ? r + p : r)
local function mod(a, p) local r = fmod(a, p); if r < 0 then r = r + p end; return r end
R.Mod = mod
-- faction masks are 1 Alliance, 2 Horde, 3 both (graph.meta.factions); side is 1 or 2
local function fac(f, side) return f == 3 or (f ~= nil and f == side) end
local function hyp(ax, ay, bx, by) local dx, dy = ax - bx, ay - by; return sqrt(dx * dx + dy * dy) end
local function truthy(v) if v and v ~= 0 then return v end return nil end
local function round(v, m) return floor(v * m + 0.5) / m end

function R.SideOf(f)
    if f == 1 or f == 2 then return f end
    local s = string.lower(tostring(f or ""))
    if string.sub(s, 1, 1) == "a" then return 1 end
    if string.sub(s, 1, 1) == "h" then return 2 end
    return nil
end

-------------------------------------------------------------------------------
--  Graph indexes
-------------------------------------------------------------------------------
local prepCache = setmetatable({}, { __mode = "k" })
local function prepare(graph)
    local P = prepCache[graph]
    if P then return P end
    P = { hubById = {}, hubsByMap = {}, walkAdj = { [1] = {}, [2] = {} }, flightsFrom = {}, routeByKey = {},
          portalsFrom = {}, teleportBySpell = {}, netMaps = {}, clickTopos = {}, clickTopoCount = 0 }
    for _, h in ipairs(graph.hubs) do
        P.hubById[h.id] = h
        local l = P.hubsByMap[h.map]
        if not l then l = {}; P.hubsByMap[h.map] = l end
        l[#l + 1] = h
    end
    for map, rows in pairs(graph.walk or {}) do
        P.netMaps[tonumber(map) or map] = true
        for _, row in ipairs(rows) do
            for s = 1, 2 do
                local y = row[2 + s]
                if y >= 0 then
                    local l = P.walkAdj[s][row[1]]
                    if not l then l = {}; P.walkAdj[s][row[1]] = l end
                    l[#l + 1] = { to = row[2], yards = y }
                end
            end
        end
    end
    for _, f in ipairs(graph.flights) do
        local l = P.flightsFrom[f.from]
        if not l then l = {}; P.flightsFrom[f.from] = l end
        l[#l + 1] = f
    end
    for _, t in ipairs(graph.transports) do P.routeByKey[t.key] = t end
    for _, p in ipairs(graph.portals) do
        local l = P.portalsFrom[p.from]
        if not l then l = {}; P.portalsFrom[p.from] = l end
        l[#l + 1] = p
    end
    for _, t in ipairs(graph.teleports) do P.teleportBySpell[t.spell] = t end
    prepCache[graph] = P
    return P
end

-------------------------------------------------------------------------------
--  Transports
-------------------------------------------------------------------------------
-- Next departure of `route` from its dock i (1-based) at time t.
--   epochs[key] = { e, acc, buffer? }: calibrated loop start, its uncertainty and the gangplank buffer (s) -
--   the boat is only caught when it leaves at least acc + buffer seconds after you arrive. `buffer` also comes
--   as the 5th argument (ctx.boardingBuffer for the search); the epoch's own value wins; absent = 0.
--   -> { dep, docked?, tight?, margin?, missed?, estimatedWait? }
--     missed: the departure inside the margin is given up and the NEXT cycle is taken (margin = the seconds it left after you)
--     tight:  a calibrated departure is caught, but with little to spare (wait < max(15, acc + 10))
function R.NextDeparture(route, i, t, epochs, buffer)
    local P, d = route.period, route.docks[i]
    local ep = epochs and (epochs[route.key] or (route.twin and epochs[route.twin]))
    local e = ep and ep.e
    if type(e) ~= "number" or e ~= e or e == huge or e == -huge then return { dep = t + P / 2, estimatedWait = true } end
    local acc = ep.acc or 0
    local buf = ep.buffer or buffer or 0
    local c = mod(t - e, P)
    local dep0 = t + mod(d.depart - c, P)
    local docked
    if d.depart >= d.arrive then docked = (c >= d.arrive and c <= d.depart) else docked = (c >= d.arrive or c <= d.depart) end
    local margin = dep0 - t
    if margin < acc + buf then return { dep = dep0 + P, missed = true, margin = margin } end
    if margin < math.max(15, acc + 10) then return { dep = dep0, docked = docked or nil, tight = true, margin = margin } end
    return { dep = dep0, docked = docked or nil }
end
function R.RideSeconds(route, i, j)
    local r = mod(route.docks[j].arrive - route.docks[i].depart, route.period)
    if r > 0 then return r end
    return route.period
end

-------------------------------------------------------------------------------
--  Blizzard TaxiPathGraph: single-click flight routes
-------------------------------------------------------------------------------
local function hopWeight(f, P)
    if type(f.straightYards) == "number" then return f.straightYards end
    if type(f.yards) == "number" then return f.yards end
    local a, b = P.hubById[f.from], P.hubById[f.to]
    if a and b then return hyp(a.x, a.y, b.x, b.y) end
    return 0
end
-- A learned time (flightTimes) replaces the DB2 one only when it is believable: a corrupted outlier
-- (< 0.35 x or > 3 x the DB2 seconds) is ignored.
local LEARN_LO, LEARN_HI = 0.35, 3.0
local function believable(v, db2)
    return type(v) == "number" and (not (db2 > 0) or (v >= LEARN_LO * db2 and v <= LEARN_HI * db2))
end
local function chainSeconds(hops, params, flightTimes)
    local n = #hops
    local db2 = 0
    for i = 1, n do
        db2 = db2 + hops[i].seconds
        if i > 1 then db2 = db2 + params.flightStop end
    end
    -- no learned times at all (the common case): the DB2 sum, no key strings built
    if not flightTimes or next(flightTimes) == nil then return db2, false end
    local parts = { hops[1].from }
    for i = 1, n do parts[#parts + 1] = hops[i].to end
    local learned = flightTimes[table.concat(parts, ">")]
    if believable(learned, db2) then return learned, true end
    local s, any = 0, false
    for i = 1, n do
        local v = flightTimes[hops[i].from .. ">" .. hops[i].to]
        local ok = believable(v, hops[i].seconds)
        if ok then any = true end
        s = s + (ok and v or hops[i].seconds)
        if i > 1 then s = s + params.flightStop end
    end
    return s, any
end
local function betterKey(w, c, n, b)
    if w < b.w - 1e-9 then return true end
    if math.abs(w - b.w) >= 1e-9 then return false end
    if c ~= b.c then return c < b.c end
    return n < b.n
end
-- The click topology (which hops one click flies) depends only on side, class and the known
-- flight masters, so it is kept on the prepared graph across searches. Durations are not:
-- learned flight times (ctx.flightTimes) and params.flightStop are applied per search.
local CLICK_TOPOLOGIES = 8           -- distinct side|class|knownTaxi keys kept per graph
local function knownKey(known)
    if not known then return "all" end
    local ids = {}
    for k in pairs(known) do ids[#ids + 1] = tostring(k) end
    table.sort(ids)
    return table.concat(ids, ",")
end
-- topology(src) -> { { to, hops = {flight...} }, ... } sorted by destination id
local function makeTopology(P, side, cls, fpOk)
    local cache = {}
    local function edges(h)
        local out = {}
        for _, f in ipairs(P.flightsFrom[h] or {}) do
            if fac(f.faction, side) and not (f.class and f.class ~= cls) and fpOk(P.hubById[f.to]) then out[#out + 1] = f end
        end
        return out
    end
    return function(src)
        local out = cache[src]
        if out then return out end
        local best = { [src] = { w = 0, c = 0, n = 0 } }
        local done = {}
        while true do
            local u, ub
            for id, b in pairs(best) do
                if not done[id] then
                    if not ub or b.w < ub.w - 1e-9
                        or (math.abs(b.w - ub.w) < 1e-9 and (b.c < ub.c or (b.c == ub.c and (b.n < ub.n or (b.n == ub.n and id < u))))) then
                        u, ub = id, b
                    end
                end
            end
            if not u then break end
            done[u] = true
            for _, f in ipairs(edges(u)) do
                if not done[f.to] then
                    local w, c, n = ub.w + hopWeight(f, P), ub.c + (f.cost or 0), ub.n + 1
                    local cur = best[f.to]
                    if not cur or betterKey(w, c, n, cur) then best[f.to] = { w = w, c = c, n = n, prev = u, hop = f } end
                end
            end
        end
        out = {}
        for id, b in pairs(best) do
            if id ~= src then
                local hops, x = {}, b
                while x.prev do hops[#hops + 1] = x.hop; x = best[x.prev] end
                local n = #hops
                for i = 1, floor(n / 2) do hops[i], hops[n + 1 - i] = hops[n + 1 - i], hops[i] end
                out[#out + 1] = { to = id, hops = hops }
            end
        end
        table.sort(out, function(a, b) return a.to < b.to end)
        cache[src] = out
        return out
    end
end
-- clicksFrom(src) -> { { to, hops = {flight...}, seconds }, ... } sorted by destination id:
-- the cached topology with this search's durations (cached per search)
local function makeClicks(P, side, cls, known, fpOk, params, flightTimes)
    local key = side .. "|" .. (cls or "") .. "|" .. knownKey(known)
    local topos = P.clickTopos
    local topo = topos[key]
    if not topo then
        if P.clickTopoCount >= CLICK_TOPOLOGIES then
            topos = {}
            P.clickTopos, P.clickTopoCount = topos, 0
        end
        topo = makeTopology(P, side, cls, fpOk)
        topos[key] = topo
        P.clickTopoCount = P.clickTopoCount + 1
    end
    local cache = {}
    return function(src)
        local out = cache[src]
        if out then return out end
        out = {}
        for i, c in ipairs(topo(src)) do
            local sec, lrn = chainSeconds(c.hops, params, flightTimes)
            out[i] = { to = c.to, hops = c.hops, seconds = sec, learned = lrn }
        end
        cache[src] = out
        return out
    end
end

-------------------------------------------------------------------------------
--  One search
-------------------------------------------------------------------------------
local function copy(t, extra)
    local o = {}
    for k, v in pairs(t) do o[k] = v end
    if extra then for k, v in pairs(extra) do o[k] = v end end
    return o
end

local clicksOf = setmetatable({}, { __mode = "k" })  -- search result -> its single-click route table

local function search(graph, ctx, params, bans)
    local P = prepare(graph)
    local side = R.SideOf(ctx.faction)
    if not side then error("faction must be Alliance or Horde, got " .. tostring(ctx.faction)) end
    local cls = ctx.class and string.upper(tostring(ctx.class)) or nil
    local ground = makeGround(graph, params)
    local yardsFast = ground.yardsFast
    local sp = ctx.speeds or {}
    local run = truthy(sp.form) or truthy(sp.run) or 7.0
    local mountSpeed = truthy(sp.mounted)
    local now = ctx.now or 0
    local known = nil
    if ctx.knownTaxi ~= "all" then
        known = {}
        for k, v in pairs(ctx.knownTaxi or {}) do
            if v == true then known[k] = true elseif type(v) == "number" then known[v] = true end
        end
    end
    local banMode = (bans and bans.modes) or {}
    local banKey = (bans and bans.keys) or {}
    local epochs = ctx.epochs or {}
    -- gangplank buffer (s): a number for every transport, or { boat = 5, zeppelin = 5, tram = 2 }; absent = 0
    local bb = ctx.boardingBuffer
    local function boardBuf(kind)
        if type(bb) == "table" then return tonumber(bb[kind]) or 0 end
        return tonumber(bb) or 0
    end
    local hubById = P.hubById

    local function usable(h) return h ~= nil and fac(h.faction, side) and (not h.class or h.class == cls) end
    local function fpOk(h) return h ~= nil and h.kind == "fp" and usable(h) and (not known or known[h.taxiNode] == true) end
    local function routeOk(r) return r ~= nil and fac(r.faction, side) and not banMode[r.kind] and not banKey["route@" .. r.key] end
    local function active(h)
        if not usable(h) then return false end
        if h.kind == "fp" then return fpOk(h) end
        if h.kind == "dock" then return routeOk(P.routeByKey[h.route]) end
        for _, p in ipairs(P.portalsFrom[h.id] or {}) do if fac(p.faction, side) then return true end end
        return false
    end

    local noSplit = ctx.allowSplitFlights == false or banKey.nosplit == true
    local pureGroundBan = banKey.pureground == true
    local flightTimes = ctx.flightTimes or {}
    local clicks = makeClicks(P, side, cls, known, fpOk, params, flightTimes)

    local origin = copy({ name = "Start" }, ctx.origin)
    local dest = copy({ name = "Destination" }, ctx.dest)
    local pos = { O = origin, D = dest }
    local function posOf(st) return pos[st] or hubById[string.sub(st, 3)] end

    local function nearestHubs(p, filter)
        local reg = ground.region(side, p)
        local list = {}
        for _, h in ipairs(P.hubsByMap[p.map] or {}) do
            if filter(h) and ground.region(side, h) == reg then list[#list + 1] = { h = h, d = hyp(h.x, h.y, p.x, p.y) } end
        end
        table.sort(list, function(a, b) if a.d ~= b.d then return a.d < b.d end; return a.h.id < b.h.id end)
        local out = {}
        for i = 1, math.min(#list, params.attachHubs) do out[i] = list[i].h end
        return out
    end
    -- destination attachments: hub id -> yards.
    -- g.yards weighs the search (time-equivalent over terrain); g.physical is what legs show.
    local toDest, toDestPhys, toDestHow = {}, {}, {}
    for _, h in ipairs(nearestHubs(dest, active)) do
        local gy, gp, gh = yardsFast(side, h, dest)
        if gy then toDest[h.id] = gy; toDestPhys[h.id] = gp; toDestHow[h.id] = gh end
    end
    -- start, hearth and teleport landings
    local attachCache = {}
    local function attach(st)
        local a = attachCache[st]
        if a then return a end
        local p = pos[st]
        a = {}
        for _, h in ipairs(nearestHubs(p, active)) do
            local gy, gp, gh = yardsFast(side, p, h)
            if gy then a[#a + 1] = { to = h.id, yards = gy, phys = gp, how = gh } end
        end
        local dy, dp, dh = yardsFast(side, p, dest)
        if dy then a[#a + 1] = { to = "D", yards = dy, phys = dp, how = dh } end
        attachCache[st] = a
        return a
    end
    local noNetCache = {}
    local function hubWalks(h)
        if P.netMaps[h.map] then return P.walkAdj[side][h.id] or {} end
        local l = noNetCache[h.id]
        if not l then
            l = {}
            for _, o in ipairs(P.hubsByMap[h.map] or {}) do
                if o ~= h and usable(o) then
                    local gy, gp, gh = yardsFast(side, h, o)
                    if gy then l[#l + 1] = { to = o.id, yards = gy, phys = gp, how = gh } end
                end
            end
            noNetCache[h.id] = l
        end
        return l
    end

    local dist, prev, closed = {}, {}, {}
    local heap = HP.New()
    local seq = 0
    local function relax(from, to, arrive, leg)
        if closed[to] then return end
        local cur = dist[to]
        if cur ~= nil and cur <= arrive + 1e-9 then return end
        dist[to] = arrive
        prev[to] = { from = from, leg = leg }
        HP.Push(heap, arrive + seq * 1e-12, to)   -- tiny tie-break keeps pops deterministic
        seq = seq + 1
    end
    dist.O = now
    HP.Push(heap, now, "O")

    local hearth = nil
    if ctx.hearth and not ctx.hearth.astralOnly and (ctx.hearth.readyAt or 0) < math.huge and not banMode.hearth and not banKey.hearth then hearth = ctx.hearth end
    if hearth then pos["X:H"] = copy({ name = "Hearthstone: " .. (hearth.name or "inn") }, hearth) end
    local tps = {}
    for _, t in ipairs(ctx.teleports or {}) do
        local tp = P.teleportBySpell[tonumber(t.spell)]
        if tp and fac(tp.faction, side) and not banMode.teleport and not banKey["teleport@" .. tp.spell]
            and not (cls and tp.class ~= cls) then
            local to = tp.hearth and ctx.hearth or tp.to
            if to then
                local st = "X:T" .. tp.spell
                pos[st] = copy(to, { name = tp.name .. (tp.hearth and " (to the hearth point)" or (": " .. tostring(to.name))) })
                tps[#tps + 1] = { tp = tp, st = st, readyAt = t.readyAt or 0 }
            end
        end
    end

    -- yards weighs the leg (time-equivalent over terrain); phys (physical yards) is shown on the leg
    local function groundLeg(from, fromPos, mountedNow, to, toPos, yards, t, phys, how)
        local k = string.sub(from, 1, 1)
        local preTransit = pureGroundBan and (k == "O" or k == "p" or k == "q")
        if preTransit and to == "D" then return end
        local useMount = mountSpeed ~= nil and (mountedNow or yards > params.mountUpMinYards)
        local extra = (useMount and not mountedNow) and params.mountUp or 0
        local arr = t + extra + yards / (useMount and mountSpeed or run)
        local target
        if preTransit then
            target = (useMount and "q:" or "p:") .. to
        else
            local nofly = noSplit and (k == "f" or k == "v") and yards <= params.rebookWalkYards
            target = (to == "D") and "D" or ((nofly and (useMount and "v:" or "f:") or (useMount and "w:" or "g:")) .. to)
        end
        -- the leg table is built only for an edge that improves its target (most do not)
        if closed[target] then return end
        local cur = dist[target]
        if cur ~= nil and cur <= arr + 1e-9 then return end
        relax(from, target, arr, { mode = useMount and "ride" or "walk", from = fromPos, to = toPos, depart = t, arrive = arr, yards = phys or yards, how = how })
    end

    local pops = 0
    while heap.size > 0 do
        -- long searches give the frame back (inside a sliced job only; search state is all local)
        pops = pops + 1
        if pops % 64 == 0 then HP.MaybeYield() end
        local _, st = HP.Pop(heap)
        if not closed[st] then
            closed[st] = true
            local t = dist[st]
            if st == "D" then break end
            local p = posOf(st)
            local kind = string.sub(st, 1, 1)
            do
                -- every other state is on the ground
                local mountedNow = kind == "w" or kind == "v" or kind == "q"
                if kind == "O" or kind == "X" then
                    for _, a in ipairs(attach(st)) do
                        groundLeg(st, p, mountedNow, a.to, a.to == "D" and dest or hubById[a.to], a.yards, t, a.phys, a.how)
                    end
                else
                    local hid = string.sub(st, 3)
                    local h = hubById[hid]
                    for _, w in ipairs(hubWalks(h)) do
                        local o = hubById[w.to]
                        if usable(o) then groundLeg(st, h, mountedNow, w.to, o, w.yards, t, w.phys, w.how) end
                    end
                    if toDest[hid] then groundLeg(st, h, mountedNow, "D", dest, toDest[hid], t, toDestPhys[hid], toDestHow[hid]) end
                    -- flights: one click = Blizzard's route to any known destination; landing ends the flight
                    if kind ~= "f" and kind ~= "v" and fpOk(h) and not banMode.fly and not banKey["fly@" .. hid] then
                        for _, c in ipairs(clicks(hid)) do
                            local arr = t + params.fmInteract + c.seconds
                            local target = (noSplit and "f:" or "g:") .. c.to
                            if not closed[target] then
                                local cur = dist[target]
                                if cur == nil or cur > arr + 1e-9 then
                                    relax(st, target, arr, { mode = "fly", from = h, to = hubById[c.to], depart = t, arrive = arr, click = c, key = "fly@" .. hid })
                                end
                            end
                        end
                    end
                    -- boats, zeppelins, trams
                    if h.kind == "dock" then
                        local r = P.routeByKey[h.route]
                        if routeOk(r) then
                            local i = h.dock
                            local nd = R.NextDeparture(r, i, t, epochs, boardBuf(r.kind))
                            for j = 1, #r.docks do
                                if j ~= i then
                                    local to = hubById[r.docks[j].hub]
                                    local arr = nd.dep + R.RideSeconds(r, i, j)
                                    local target = "g:" .. to.id
                                    if not closed[target] then
                                        local cur = dist[target]
                                        if cur == nil or cur > arr + 1e-9 then
                                            local leg = { mode = r.kind, from = h, to = to, depart = t, arrive = arr, wait = nd.dep - t, route = r.key, vessel = r.vessel, key = "route@" .. r.key }
                                            if nd.tight then leg.tight = true; leg.margin = nd.margin end
                                            if nd.estimatedWait then leg.estimatedWait = true end
                                            if nd.docked then leg.docked = true end
                                            relax(st, target, arr, leg)
                                        end
                                    end
                                end
                            end
                        end
                    end
                    -- portals
                    if not banMode.portal then
                        for _, pt in ipairs(P.portalsFrom[hid] or {}) do
                            if fac(pt.faction, side) and not banKey["portal@" .. pt.from] then
                                local to = hubById[pt.to]
                                if usable(to) then
                                    local arr = t + pt.seconds + ((to.map ~= h.map) and params.loading or 0)
                                    local target = "g:" .. to.id
                                    if not closed[target] then
                                        local cur = dist[target]
                                        if cur == nil or cur > arr + 1e-9 then
                                            relax(st, target, arr, { mode = "portal", from = h, to = to, depart = t, arrive = arr, key = "portal@" .. pt.from })
                                        end
                                    end
                                end
                            end
                        end
                    end
                end
                -- hearthstone and teleports from any ground state
                if hearth then
                    local hp = pos["X:H"]
                    local leave = math.max(t, hearth.readyAt or 0)
                    local arr = leave + params.hearthCast + ((hp.map ~= p.map) and params.loading or 0)
                    if not closed["X:H"] then
                        local cur = dist["X:H"]
                        if cur == nil or cur > arr + 1e-9 then
                            relax(st, "X:H", arr, { mode = "hearth", from = p, to = hp, depart = t, arrive = arr, wait = leave - t, key = "hearth" })
                        end
                    end
                end
                for _, e in ipairs(tps) do
                    local tpos = pos[e.st]
                    local leave = math.max(t, e.readyAt)
                    local cast = params.teleportCast
                    if cast == nil then cast = e.tp.cast end
                    local arr = leave + cast + ((tpos.map ~= p.map) and params.loading or 0)
                    if not closed[e.st] then
                        local cur = dist[e.st]
                        if cur == nil or cur > arr + 1e-9 then
                            relax(st, e.st, arr, { mode = "teleport", from = p, to = tpos, depart = t, arrive = arr, wait = leave - t, spell = e.tp.spell, key = "teleport@" .. e.tp.spell })
                        end
                    end
                end
            end
        end
    end

    if dist.D == nil then return nil end
    local raw = {}
    local s = "D"
    while s ~= "O" do
        local pr = prev[s]
        raw[#raw + 1] = pr.leg
        s = pr.from
    end
    local n = #raw
    for i = 1, floor(n / 2) do raw[i], raw[n + 1 - i] = raw[n + 1 - i], raw[i] end
    local res = { arrive = dist.D, seconds = dist.D - now, legs = R.FinishLegs(raw, function(id) local h = hubById[id]; return h and h.name end), side = side }
    clicksOf[res] = clicks
    return res
end

-------------------------------------------------------------------------------
--  Legs
-------------------------------------------------------------------------------
local function placeOf(p)
    local o = { name = p.name, map = p.map, x = round(p.x, 10), y = round(p.y, 10), px = p.x, py = p.y }
    if p.id and p.kind then o.hub = p.id end
    return o
end

-- Merge flight hops into one 'fly' leg (with via), drop landings and empty ground legs, merge ground legs.
function R.FinishLegs(raw, hubName)
    local out = {}
    for _, l in ipairs(raw) do
        local last = out[#out]
        local isGround = l.mode == "walk" or l.mode == "ride"
        if isGround and l.yards < 0.5 and l.arrive - l.depart < 1e-9 then
            -- nothing: an empty ground leg
        elseif isGround and last and last.mode == l.mode then
            last.via = last.via or {}
            last.via[#last.via + 1] = last.to.name
            last.to = placeOf(l.to); last.arrive = l.arrive; last.yards = last.yards + l.yards
            if last.how ~= l.how then last.how = nil end
            last.parts[#last.parts + 1] = { from = l.from, to = l.to }
        else
            local o = { mode = l.mode, from = placeOf(l.from), to = placeOf(l.to), depart = l.depart, arrive = l.arrive }
            if l.yards ~= nil then o.yards = l.yards end
            if l.how ~= nil then o.how = l.how end
            if l.wait ~= nil then o.wait = l.wait end
            if l.tight then o.tight = true; o.margin = l.margin end
            if l.estimatedWait then o.estimatedWait = true end
            if l.docked then o.docked = true end
            if l.route then o.route = l.route; o.vessel = l.vessel end
            if l.spell then o.spell = l.spell end
            if l.mode == "fly" then
                local hops = l.click.hops
                o.via = {}
                local ok, est, cost = true, false, 0
                for k, f in ipairs(hops) do
                    if k < #hops then o.via[#o.via + 1] = hubName and hubName(f.to) or f.to end
                    if type(f.pathId) ~= "number" then ok = false end
                    if f.src == "estimated" then est = true end
                    cost = cost + (tonumber(f.cost) or 0)
                end
                if cost > 0 then o.cost = cost end
                if l.click.learned then o.learned = true end
                if ok then o.hops = {}; for k, f in ipairs(hops) do o.hops[k] = f.pathId end end
                if est then o.estimatedTime = true end
            end
            if isGround then o.parts = { { from = l.from, to = l.to } } end
            o._key = l.key
            out[#out + 1] = o
        end
    end
    for _, o in ipairs(out) do
        if o.yards ~= nil then o.yards = floor(o.yards + 0.5) end
    end
    return out
end

function R.ModeSeq(legs)
    local s = {}
    for _, l in ipairs(legs) do
        local m = (l.mode == "ride") and "walk" or l.mode
        if s[#s] ~= m then s[#s + 1] = m end
    end
    return table.concat(s, ">")
end
-- What makes an alternative a different itinerary: the mode sequence plus the transport routes ridden
-- ("walk>boat>walk|SW_AU": the Stormwind and the Menethil boat are two choices, two walk>boat>walk are not).
local function altKey(legs)
    local k = R.ModeSeq(legs)
    local routes
    for _, l in ipairs(legs) do
        if l.route then routes = routes and (routes .. "," .. l.route) or l.route end
    end
    if routes then k = k .. "|" .. routes end
    return k
end
R.AltKey = altKey

-------------------------------------------------------------------------------
--  Plan: best itinerary and up to 2 alternatives with other mode sequences
-------------------------------------------------------------------------------
-- bans { modes = {[mode]=true}, keys = {[key]=true} }: base (may be nil) plus lists of modes and keys
local function mergeBans(base, modes, keys)
    local out = { modes = {}, keys = {} }
    if base then
        for k, v in pairs(base.modes or {}) do out.modes[k] = v end
        for k, v in pairs(base.keys or {}) do out.keys[k] = v end
    end
    for _, m in ipairs(modes or {}) do out.modes[m] = true end
    for _, k in ipairs(keys or {}) do out.keys[k] = true end
    return out
end
R.MergeBans = mergeBans
-- an alternative's `banned` list (modes and keys mixed) as bans, on top of base
function R.BansOf(banned, base)
    local modes, keys = {}, {}
    for _, b in ipairs(banned or {}) do
        if IS_NON_GROUND[b] then modes[#modes + 1] = b else keys[#keys + 1] = b end
    end
    return mergeBans(base, modes, keys)
end

-- Runs of consecutive fly legs (land & re-book) and the time they save against the one-click flight:
-- { { i, j, directSeconds, splitSeconds, saved }, ... } (only where the one-click route exists)
local function splitRuns(res, params)
    local runs, legs = {}, res.legs
    local i = 1
    while i <= #legs do
        if legs[i].mode == "fly" then
            local j = i
            while j + 1 <= #legs and legs[j + 1].mode == "fly" do j = j + 1 end
            if j > i then
                local a, b = legs[i].from.hub, legs[j].to.hub
                local c
                if a and b then
                    for _, x in ipairs(clicksOf[res](a)) do if x.to == b then c = x break end end
                end
                if c then
                    local splitSeconds = legs[j].arrive - legs[i].depart - params.fmInteract
                    runs[#runs + 1] = { i = i, j = j, directSeconds = c.seconds, splitSeconds = splitSeconds, saved = c.seconds - splitSeconds }
                end
            end
            i = j
        end
        i = i + 1
    end
    return runs
end
local function r1(v) return floor(v * 10 + 0.5) / 10 end
local function tagSplits(res, params, runs)
    for _, r in ipairs(runs) do
        if r.saved >= params.flightSplitMinSave - 1e-9 then
            for k = r.i, r.j do
                local l = res.legs[k]
                l.splitFlight = true; l.splitRebookAt = res.legs[r.i].to.name
                l.directSeconds = r1(r.directSeconds); l.savedSeconds = r1(r.saved)
            end
        end
    end
end
-- bans for "the same trip without the land-and-rebook": no consecutive flights, and no boarding at the rebook hubs
-- (otherwise a short walk away and back would count as a one-click flight)
local function directBans(res, runs, base)
    local keys = { "nosplit" }
    for _, r in ipairs(runs) do
        for k = r.i, r.j - 1 do
            local h = res.legs[k].to.hub
            if h then keys[#keys + 1] = "fly@" .. h end
        end
    end
    return R.MergeBans(base, nil, keys), keys
end
local function hasFly(res) for _, l in ipairs(res.legs) do if l.mode == "fly" then return true end end return false end
local function anySplit(res) for _, l in ipairs(res.legs) do if l.splitFlight then return true end end return false end
local function walkYardsOf(legs)
    local y = 0
    for _, l in ipairs(legs) do if not IS_NON_GROUND[l.mode] then y = y + (l.yards or 0) end end
    return y
end

-- ctx.bans (optional) applies to the best and to every alternative (user settings, a followed alternative)
function R.Plan(graph, ctx)
    local params = {}
    for k, v in pairs(R.DEFAULT_PARAMS) do params[k] = v end
    for k, v in pairs(ctx.params or {}) do params[k] = v end
    local o, d = ctx.origin, ctx.dest
    local now = ctx.now or 0
    if o.map == d.map and hyp(o.x, o.y, d.x, d.y) < 1 then
        return { best = { arrive = now, seconds = 0, legs = {} }, alternatives = {} }
    end
    local best = search(graph, ctx, params, ctx.bans)
    if not best then return { best = nil, alternatives = {} } end
    -- split tickets: keep a land-and-rebook only where it beats the one-click flight by flightSplitMinSave
    local directAlt
    if ctx.allowSplitFlights ~= false then
        local runs = splitRuns(best, params)
        local small, big = {}, {}
        for _, r in ipairs(runs) do
            if r.saved < params.flightSplitMinSave - 1e-9 then small[#small + 1] = r else big[#big + 1] = r end
        end
        if #small > 0 then
            HP.MaybeYield()
            local ns = search(graph, ctx, params, (directBans(best, small, ctx.bans)))
            if ns and ns.arrive - best.arrive < params.flightSplitMinSave then best = ns; runs, big = {}, {} end
        end
        tagSplits(best, params, runs)
        if not ctx.noAlternatives and anySplit(best) then
            local bans, keys = directBans(best, big, ctx.bans)
            HP.MaybeYield()
            local d = search(graph, ctx, params, bans)
            if d and hasFly(d) then d.banned = keys; d.splitAlternative = "direct"; directAlt = d; best.splitAlternative = "split" end
        end
    end
    local alternatives = {}
    if ctx.noAlternatives then return { best = best, alternatives = alternatives } end
    if directAlt then alternatives[1] = directAlt end
    local seen = { [altKey(best.legs)] = true }
    local nonGround = {}
    for _, l in ipairs(best.legs) do if IS_NON_GROUND[l.mode] then nonGround[#nonGround + 1] = l end end
    local cands = {}
    if #nonGround > 0 then
        local first = nonGround[1]
        -- a calibrated transport the player would wait a long time for: first the trip without that very route
        -- (another harbor, a flight, a portal), so a 4 minute wait at a pier always has a rival
        local banned = {}
        for _, l in ipairs(nonGround) do
            if l.route and l._key and (l.wait or 0) > R.LONG_WAIT and not l.estimatedWait and not banned[l._key] then
                banned[l._key] = true
                cands[#cands + 1] = { modes = {}, keys = { l._key } }
            end
        end
        cands[#cands + 1] = { modes = { first.mode }, keys = {} }
        if first._key and not banned[first._key] then cands[#cands + 1] = { modes = {}, keys = { first._key } } end
        for i = 2, #nonGround do
            if nonGround[i].mode ~= first.mode then cands[#cands + 1] = { modes = { nonGround[i].mode }, keys = {} } end
        end
        local allModes, has = {}, {}
        for _, l in ipairs(nonGround) do if not has[l.mode] then has[l.mode] = true; allModes[#allModes + 1] = l.mode end end
        if #allModes > 1 then cands[#cands + 1] = { modes = allModes, keys = {} } end
        cands[#cands + 1] = { modes = NON_GROUND, keys = {} }
    else
        -- best is pure ground: surface the fastest hands-free / transit alternatives (flights, boats, hearth, portals)
        cands[#cands + 1] = { modes = {}, keys = { "pureground" } }
    end
    local bestWalk = (#nonGround == 0) and walkYardsOf(best.legs) or 0
    local maxPureSec = (#nonGround == 0) and math.max(best.seconds * 1.75, best.seconds + 240) or 0
    local pureSkips = 0
    local ci = 1
    while ci <= #cands do
        local b = cands[ci]
        ci = ci + 1
        if #alternatives >= 2 then break end
        HP.MaybeYield()
        local alt = search(graph, ctx, params, mergeBans(ctx.bans, b.modes, b.keys))
        if alt then
            local firstVeh
            for _, l in ipairs(alt.legs) do if IS_NON_GROUND[l.mode] then firstVeh = l; break end end
            local reject = false
            if #nonGround == 0 then
                local tooMuchWalk = walkYardsOf(alt.legs) >= bestWalk * 0.8 - 1e-9
                local tooSlow = alt.seconds > maxPureSec + 1e-9
                if tooMuchWalk or tooSlow then
                    reject = true
                    if tooMuchWalk and firstVeh and firstVeh._key and pureSkips < 3 then
                        local hasKey = false
                        local nextKeys = {}
                        for _, ek in ipairs(b.keys) do
                            nextKeys[#nextKeys + 1] = ek
                            if ek == firstVeh._key then hasKey = true end
                        end
                        if not hasKey then
                            pureSkips = pureSkips + 1
                            nextKeys[#nextKeys + 1] = firstVeh._key
                            cands[#cands + 1] = { modes = b.modes, keys = nextKeys }
                        end
                    end
                end
            end
            if not reject then
                if ctx.allowSplitFlights ~= false then tagSplits(alt, params, splitRuns(alt, params)) end
                local k = altKey(alt.legs)
                if not seen[k] then
                    seen[k] = true
                    local banned = {}
                    for _, m in ipairs(b.modes) do banned[#banned + 1] = m end
                    for _, m in ipairs(b.keys) do banned[#banned + 1] = m end
                    alt.banned = banned
                    alternatives[#alternatives + 1] = alt
                    if #nonGround == 0 and #alternatives == 1 and firstVeh then
                        cands[#cands + 1] = { modes = { firstVeh.mode }, keys = { "pureground" } }
                        if firstVeh._key then cands[#cands + 1] = { modes = {}, keys = { "pureground", firstVeh._key } } end
                    end
                end
            end
        end
    end
    if #alternatives == 2 and not directAlt and alternatives[2].arrive < alternatives[1].arrive then
        alternatives[1], alternatives[2] = alternatives[2], alternatives[1]
    end
    return { best = best, alternatives = alternatives }
end

-- Polyline {{x,y},...} of a ground leg (all its merged parts, straight segments), on the leg's map.
-- graph and side are unused (no baked walk net) and kept for the callers' signature.
function R.LegPolyline(graph, side, leg)
    local out = {}
    for _, part in ipairs(leg.parts or {}) do
        local a, b = part.from, part.to
        local l = out[#out]
        if not (l and hyp(l.x, l.y, a.x, a.y) < 0.05) then out[#out + 1] = { x = a.x, y = a.y } end
        out[#out + 1] = { x = b.x, y = b.y }
    end
    return out
end
