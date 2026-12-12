-------------------------------------------------------------------------------
--  Transit Core/Terrain.lua - terrain-true ground paths from WS.NavEngine.
--  Core/NavEngine.lua (our clean-room HPA* router over the iZeroth_Transit_Nav_*
--  continent packs) is called through:
--    Find(map, {x,y,z}, {x,y,z}, callback(points|nil, cost|reason, job), opts)
--    FindMany(map, point, targets, callback(costs|nil, reason, job), opts, reverse)
--    Available(map), Cancel(job), ProfileKey(opts)
--  opts.lane = "background" for polylines nobody is blocked on.
--  with points in UnitPosition's frame, as ours are. Where a pack covers the
--  map the spirit walks its path (round cliffs and water); elsewhere the walk net's.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local T = {}
WS.Terrain = T

local engine
local job, token           -- the search in flight and its validity token
local led                  -- { map, tx, ty, pts } the path the spirit was last given
local pending              -- { map, tx, ty } the target being searched
T.lastReason = nil         -- why the last search gave no path
T.lastYards = nil

local function Engine()
    if engine then return engine end
    local ne = WS.NavEngine
    if type(ne) == "table" and type(ne.Find) == "function" then engine = ne end
    return engine
end

function T.Available(map)
    local e = Engine()
    if not e then return false end
    local ok, r = pcall(e.Available, map)
    return ok and r and true or false
end

function T.Status(map)
    if not Engine() then return "no walking router found (walk net paths)" end
    if map == nil and type(GetInstanceInfo) == "function" then
        -- continent of the player's current map, via the instance map id
        local okI, _, _, _, _, _, _, _, instID = pcall(GetInstanceInfo or function() end)
        if okI then map = instID end
    end
    local pack = ""
    if engine and type(engine.Status) == "function" then
        local ok, s = pcall(engine.Status, map)
        if ok and s then pack = " [" .. tostring(s) .. "]" end
    end
    return "terrain router" .. pack .. (T.lastReason and (", last search: " .. T.lastReason) or "")
        .. (T.lastYards and string.format(", last path %d yd", math.floor(T.lastYards + 0.5)) or "")
end

local function same(a, map, tx, ty)
    return a and a.map == map and math.abs(a.tx - tx) < 5 and math.abs(a.ty - ty) < 5
end

function T.Cancel()
    if job and engine and engine.Cancel then pcall(engine.Cancel, job) end
    job, token, pending = nil, nil, nil
end

-- the trip is over: the spirit's search, every open planner batch and every
-- polyline search still running are cancelled (finished paths stay cached)
function T.Forget()
    T.Cancel()
    led = nil
    if T.DropSearches then T.DropSearches() end
    if T.DropPathSearches then T.DropPathSearches() end
end

-- Is the spirit already on (or about to get) a terrain path to this target?
-- offPath: yards from the player to the path the spirit follows.
function T.Fits(map, tx, ty, offPath)
    if same(pending, map, tx, ty) then return true end
    return same(led, map, tx, ty) and (offPath or 0) < 45
end

function T.LedPath(map, tx, ty)
    if same(led, map, tx, ty) then return led.pts end
    return nil
end

-- the live movement / settings options for the router (Core/State.lua NavOpts)
local function navOpts(extra)
    local S = WS.State
    if S and S.NavOpts then
        local ok, o = pcall(S.NavOpts, extra)
        if ok and type(o) == "table" then return o end
    end
    local s = UnitFactionGroup and UnitFactionGroup("player") or nil
    if s ~= "Alliance" and s ~= "Horde" then s = nil end
    local o = { waterWalking = false, profile = s }
    if type(extra) == "table" then for k, v in pairs(extra) do o[k] = v end end
    return o
end

-- cache key of the options that change a path: WS.NavEngine.ProfileKey (the one
-- normaliser); the fallback only serves a missing engine, where nothing is searched
local function profileKey(o)
    local e = Engine()
    if e and type(e.ProfileKey) == "function" then
        local ok, k = pcall(e.ProfileKey, o)
        if ok and type(k) == "string" then return k end
    end
    return tostring(o.profile) .. (o.ghost and ",g" or ",l")
end

local function copy(o, extra)
    local t = {}
    for k, v in pairs(o) do t[k] = v end
    if extra then for k, v in pairs(extra) do t[k] = v end end
    return t
end

local function clock()
    if type(GetTime) == "function" then
        local ok, t = pcall(GetTime)
        if ok and type(t) == "number" then return t end
    end
    return nil
end

local function toPoints(points)
    local pts = {}
    for i = 1, #points do
        local p = points[i]
        if type(p) == "table" and type(p.x) == "number" and type(p.y) == "number" then
            -- arrive marks the far end of an off-mesh hop (Spirit's lift hint skips it)
            pts[#pts + 1] = { x = p.x, y = p.y, kind = p.kind, label = p.label, arrive = p.arrive }
        end
    end
    return pts
end

-------------------------------------------------------------------------------
--  Paths between fixed points (the world map's line): found once, kept.
--  Entries: { waiting = {cb...}, job = handle } while searching, { pts } once
--  found, { failedUntil = t } for NEG_TTL seconds after a failed search (no
--  clock: dropped at once), so a failure is retried instead of wedging the key.
--  Searches go on the engine's background lane: they never hold up a plan.
-------------------------------------------------------------------------------
local pathCache, pathOrder = {}, {}
local PATH_MAX, NEG_TTL = 40, 20
local floor = math.floor
local function r4(v) return floor(v / 4 + 0.5) end

local function cancelJob(j)
    if j and engine and engine.Cancel then pcall(engine.Cancel, j) end
end

local function dropPath(key)
    local c = pathCache[key]
    if c then cancelJob(c.job); c.job = nil; c.waiting = nil end
    pathCache[key] = nil
    for i = #pathOrder, 1, -1 do
        if pathOrder[i] == key then table.remove(pathOrder, i) end
    end
end

-- cancels every polyline search still running (their entries go, so a later ask restarts)
local function dropPathSearches()
    for key, c in pairs(pathCache) do
        if c.waiting then dropPath(key) end
    end
end

T.DropPathSearches = dropPathSearches

-- cb(points) now when cached, later when found; nothing when there is no walk.
function T.PathAsync(map, fx, fy, tx, ty, cb)
    if not T.Available(map) then return false end
    local o = navOpts()
    local key = profileKey(o) .. "|" .. map .. "|" .. r4(fx) .. "|" .. r4(fy) .. "|" .. r4(tx) .. "|" .. r4(ty)
    local c = pathCache[key]
    if c and c.failedUntil then
        local t = clock()
        if t and t < c.failedUntil then return true end
        dropPath(key)
        c = nil
    end
    if c then
        if c.pts then cb(c.pts) elseif c.waiting then c.waiting[#c.waiting + 1] = cb end
        return true
    end
    c = { waiting = { cb } }
    pathCache[key] = c
    pathOrder[#pathOrder + 1] = key
    while #pathOrder > PATH_MAX do dropPath(pathOrder[1]) end
    local function failed()
        local t = clock()
        if t then c.failedUntil = t + NEG_TTL else dropPath(key) end
    end
    local ok, j = pcall(engine.Find, map, { x = fx, y = fy }, { x = tx, y = ty }, function(points)
        if pathCache[key] ~= c then return end
        local waiting = c.waiting
        c.waiting, c.job = nil, nil
        local pts = type(points) == "table" and #points >= 2 and toPoints(points) or nil
        if not pts or #pts < 2 then failed(); return end
        c.pts = pts
        for _, fn in ipairs(waiting or {}) do pcall(fn, pts) end
    end, copy(o, { lane = "background" }))
    if not ok then dropPath(key); return false end
    if pathCache[key] == c and c.waiting then c.job = j end
    return true
end

-------------------------------------------------------------------------------
--  Walking costs for the planner: one batch from the start to the hubs round
--  it, one from the hubs round the destination to it (FindMany, reverse).
--  Kept by place (40 yd), so a re-plan a few steps on reuses them.
--  Per target (tkey): b.yards = physical yards (display), b.costs = time-
--  equivalent yards (the engine's cost x the outdoor pace: road / hostile /
--  indoor / swim weighting, in yards at the walk-or-ride speed the router
--  divides by) or false = UNREACHABLE (the search settled without reaching it).
--  nil = not asked / not settled yet.
-------------------------------------------------------------------------------
local batches, batchOrder = {}, {}
local BATCH_MAX = 16
local REACH = 4000             -- yards, straight: hubs further off keep the straight-line estimate
local function r15(v) return floor(v / 40 + 0.5) end      -- 40 yd: a re-plan nearby reuses the batch
local openFrom = {}            -- batches from the player's spot still searching

-- the one way a batch goes: its searches cancelled, its key out of every index
local function evictBatch(key)
    local b = batches[key]
    if b then
        for _, j in ipairs(b.jobs) do cancelJob(j) end
        b.jobs = {}
        b.open = 0             -- anyone still polling pending() stops waiting
        b.dead = true
        batches[key] = nil
    end
    for i = #batchOrder, 1, -1 do
        if batchOrder[i] == key then table.remove(batchOrder, i) end
    end
    openFrom[key] = nil
end
local dropBatch = evictBatch

-- searches nobody waits for any more: the trip ended, or the player moved on
function T.DropSearches(onlyFrom)
    if onlyFrom then
        for key in pairs(openFrom) do
            if key ~= onlyFrom then
                local b = batches[key]
                if b and b.open > 0 then dropBatch(key) else openFrom[key] = nil end
            end
        end
        return
    end
    local open = {}
    for key, b in pairs(batches) do if b.open > 0 then open[#open + 1] = key end end
    for _, key in ipairs(open) do dropBatch(key) end
    openFrom = {}
end
-- Yield open foreground planner batches once nobody is actively waiting on them
function T.YieldSearches()
    if not (engine and type(engine.Demote) == "function") then return end
    for _, b in pairs(batches) do
        if b.open > 0 then
            for i = 1, #b.jobs do pcall(engine.Demote, b.jobs[i]) end
        end
    end
end
local function tkey(p) return r4(p.x) .. ":" .. r4(p.y) end

local function touch(key)
    for i = #batchOrder, 1, -1 do
        if batchOrder[i] == key then table.remove(batchOrder, i) end
    end
    batchOrder[#batchOrder + 1] = key
end

-- secondary: a batch beside the origin's (hearth / teleport landings): it never drops the origin's open searches
local function batch(map, point, targets, reverse, lane, secondary, optsOverride)
    local o = navOpts(optsOverride)
    local wantLane = lane or "foreground"
    local key = profileKey(o) .. "|" .. map .. "|" .. r15(point.x) .. "|" .. r15(point.y) .. (reverse and "|to" or "|from")
    local b = batches[key]
    if b then
        touch(key)
        if wantLane ~= "background" and b.open > 0 and engine and type(engine.Promote) == "function" then
            for i = 1, #b.jobs do pcall(engine.Promote, b.jobs[i], wantLane) end
        end
        -- targets this batch never asked for (the destination changes) go in a second one
        local missing
        for _, t in ipairs(targets) do
            if b.asked[tkey(t)] == nil then missing = missing or {}; missing[#missing + 1] = t end
        end
        if not missing then return b end
        targets = missing
    else
        b = { yards = {}, costs = {}, asked = {}, open = 0, jobs = {} }
        if not reverse and not secondary then
            T.DropSearches(key)
            openFrom[key] = true
        end
        batches[key] = b
        touch(key)
        while #batchOrder > BATCH_MAX do evictBatch(batchOrder[1]) end
    end
    if #targets == 0 then return b end
    local list = {}
    for i, t in ipairs(targets) do
        list[i] = { x = t.x, y = t.y }
        b.asked[tkey(t)] = true
    end
    local pace = tonumber(o.mountSpeed)
    if not pace or pace <= 0 then pace = 1 end
    local started
    b.open = b.open + 1
    local ok, j = pcall(engine.FindMany, map, { x = point.x, y = point.y }, list, function(costs, reason, job)
        if b.dead then return end
        b.open = b.open - 1
        for i = #b.jobs, 1, -1 do if b.jobs[i] == job or b.jobs[i] == started then table.remove(b.jobs, i) end end
        if type(costs) ~= "table" then
            if reason == "deferred during combat" then
                for _, t in ipairs(list) do
                    local k = tkey(t)
                    if b.costs[k] == nil then b.asked[k] = nil end
                end
                if b.open == 0 and next(b.asked) == nil then evictBatch(key) end
            end
            return
        end
        local yards = type(job) == "table" and job.yards or nil
        for i, t in ipairs(list) do
            local k = tkey(t)
            local c, y = costs[i], type(yards) == "table" and yards[i] or nil
            if type(c) == "number" and c >= 0 then
                b.costs[k] = c * pace
                b.yards[k] = (type(y) == "number" and y >= 0) and y or c * pace
            elseif b.costs[k] == nil then
                b.costs[k] = false                         -- settled, not reached
            end
        end
    end, copy(o, { lane = wantLane }), reverse and true or false)
    if not ok then b.open = b.open - 1
    elseif type(j) == "table" then started = j; if b.open > 0 and not b.dead then b.jobs[#b.jobs + 1] = j end end
    return b
end

local function sideOf(f)
    if f == 1 or f == 2 then return f end
    local s = string.lower(tostring(f or ""))
    local c = string.sub(s, 1, 1)
    if c == "a" then return 1 elseif c == "h" then return 2 end
    return nil
end

local function fac(f, side) return f == 3 or (f ~= nil and f == side) end

function T.EngineIdle()
    local e = Engine()
    if not e or type(e.Stats) ~= "function" then return false end
    local ok, st = pcall(e.Stats)
    return ok and type(st) == "table" and (tonumber(st.queued) or 0) == 0
end

local function hubsNear(graph, p, ctx, includeAttach)
    local out, seen = {}, {}
    local side = ctx and sideOf(ctx.faction)
    if not side then
        for _, h in ipairs(graph.hubs or {}) do
            if h.map == p.map then
                local dx, dy = h.x - p.x, h.y - p.y
                if dx * dx + dy * dy <= REACH * REACH then
                    seen[h] = true
                    out[#out + 1] = h
                end
            end
        end
        return out
    end
    local cls = ctx.class and string.upper(tostring(ctx.class)) or nil
    local known = nil
    if ctx.knownTaxi ~= "all" then
        known = {}
        for k, v in pairs(ctx.knownTaxi or {}) do
            if v == true then known[k] = true elseif type(v) == "number" then known[v] = true end
        end
    end
    local banMode = (ctx.bans and ctx.bans.modes) or {}
    local banKey = (ctx.bans and ctx.bans.keys) or {}
    local hasTransports = type(graph.transports) == "table"
    local routeByKey, portalsFrom = {}, {}
    for _, t in ipairs(graph.transports or {}) do routeByKey[t.key] = t end
    for _, pt in ipairs(graph.portals or {}) do
        local l = portalsFrom[pt.from]
        if not l then l = {}; portalsFrom[pt.from] = l end
        l[#l + 1] = pt
    end
    local makeGr = WS.Ground and WS.Ground.Make
    local gr = makeGr and makeGr(graph, ctx.params or {}) or nil
    local reg = gr and gr.region(side, p) or nil
    -- Usable for this player across any ban variant (ignores banMode / banKey so one cached batch
    -- serves both the primary plan and alternative ban passes without opposite-faction or unknown-FP noise).
    local function usable(h)
        if not (h and h.kind and fac(h.faction, side) and (not h.class or h.class == cls)) then return false end
        if gr and gr.region(side, h) ~= reg then return false end
        if h.kind == "fp" then return not known or known[h.taxiNode] == true end
        if h.kind == "dock" then
            if not hasTransports then return true end
            local r = routeByKey[h.route]
            return r ~= nil and fac(r.faction, side)
        end
        for _, pt in ipairs(portalsFrom[h.id] or {}) do if fac(pt.faction, side) then return true end end
        return false
    end
    local function active(h)
        if not usable(h) then return false end
        if h.kind == "dock" and hasTransports then
            local r = routeByKey[h.route]
            return r ~= nil and not banMode[r.kind] and not banKey["route@" .. r.key]
        end
        return true
    end
    for _, h in ipairs(graph.hubs or {}) do
        if h.map == p.map and usable(h) then
            local dx, dy = h.x - p.x, h.y - p.y
            if dx * dx + dy * dy <= REACH * REACH then
                seen[h] = true
                out[#out + 1] = h
            end
        end
    end
    if not includeAttach then return out end
    -- For full route plans, also cover all nearest active hubs that Router's attachHubs (15)
    -- attaches to beyond REACH, so distant attached hubs never fall back to optimistic nonet.
    local cand = {}
    for _, h in ipairs(graph.hubs or {}) do
        if h.map == p.map and active(h) then
            local dx, dy = h.x - p.x, h.y - p.y
            cand[#cand + 1] = { h = h, d2 = dx * dx + dy * dy }
        end
    end
    table.sort(cand, function(a, b)
        if a.d2 ~= b.d2 then return a.d2 < b.d2 end
        return tostring(a.h.id) < tostring(b.h.id)
    end)
    local attachHubs = (ctx.params and tonumber(ctx.params.attachHubs)) or 15
    for i = 1, math.min(#cand, attachHubs) do
        local h = cand[i].h
        if not seen[h] then
            seen[h] = true
            out[#out + 1] = h
        end
    end
    return out
end

-- Where the trip can land by magic on the origin's or the destination's map (those packs are the ones
-- already in use; a landing elsewhere keeps the straight-line estimate): the hearthstone's bind point and the
-- known teleports' destinations. -> { {map, x, y}, ... } (one per place)
local function landings(graph, ctx, o, d)
    local out, seen = {}, {}
    local function add(p)
        if type(p) ~= "table" or type(p.x) ~= "number" or type(p.y) ~= "number" or p.map == nil then return end
        if p.map ~= d.map and p.map ~= o.map then return end
        local k = p.map .. ":" .. r4(p.x) .. ":" .. r4(p.y)
        if seen[k] or not T.Available(p.map) then return end
        seen[k] = true
        out[#out + 1] = { map = p.map, x = p.x, y = p.y }
    end
    local bm = ctx.bans and ctx.bans.modes
    local bk = ctx.bans and ctx.bans.keys
    local hearth = ctx.hearth
    if not (bm and bm.hearth) and not (bk and bk.hearth) and type(hearth) == "table" and not hearth.astralOnly and (hearth.readyAt or 0) < math.huge then
        add(hearth)
    end
    if not (bm and bm.teleport) and type(ctx.teleports) == "table" and #ctx.teleports > 0 then
        local bySpell = {}
        for _, tp in ipairs(graph.teleports or {}) do bySpell[tp.spell] = tp end
        for _, t in ipairs(ctx.teleports) do
            local spell = tonumber(t.spell)
            local tp = spell and bySpell[spell]
            if tp and not (bk and bk["teleport@" .. spell]) and (t.readyAt or 0) < math.huge then
                add(tp.hearth and hearth or tp.to)
            end
        end
    end
    return out
end

-- Starts (or finds) the batches for this trip. -> lookup(a, b), pending(which).
-- lookup(a, b) -> cost, yards:
--   number, number  time-equivalent yards (weight), physical yards (display)
--   false           UNREACHABLE: the walking search settled without reaching b
--   nil             not searched / not settled: the caller keeps its own estimate
-- pending(which) -> true while a batch is still searching.
-- Pairs covered: origin -> hubs (and the destination), hubs -> destination, and from every hearth / teleport
-- landing on the origin's or the destination's map -> the hubs round it (and the destination).
-- ctx.lane = "background" puts the batches on the engine's background lane.
function T.Costs(graph, ctx)
    local o, d = ctx.origin, ctx.dest
    if not (o and d) then return nil end
    local originOnly = ctx.terrainWhich == "origin"
    local includeAttach = not originOnly
    local optsOverride = nil
    local mspd = ctx.speeds and tonumber(ctx.speeds.mounted)
    if mspd and mspd > 7.5 then
        local curOpts = navOpts()
        local wantMount = mspd / 7.0
        if not curOpts.ghost and (tonumber(curOpts.mountSpeed) or 1) < wantMount - 0.02 then
            optsOverride = { mountSpeed = wantMount, footSpeed = 1.0 }
        end
    end
    local ob, dbt
    if T.Available(o.map) then
        local targets = hubsNear(graph, o, ctx, includeAttach)
        if d.map == o.map then targets[#targets + 1] = d end
        ob = batch(o.map, o, targets, false, ctx.lane, false, optsOverride)
    end
    if not originOnly and T.Available(d.map) then
        dbt = batch(d.map, d, hubsNear(graph, d, ctx, includeAttach), true, ctx.lane, false, optsOverride)
    end
    if not ob and not dbt then return nil end
    local srcs
    if not originOnly then
        for _, L in ipairs(landings(graph, ctx, o, d)) do
            local targets = hubsNear(graph, L, ctx, includeAttach)
            if d.map == L.map then targets[#targets + 1] = d end
            srcs = srcs or {}
            srcs[#srcs + 1] = { pt = L, b = batch(L.map, L, targets, false, ctx.lane, true, optsOverride) }
        end
    end
    local function at(p, q) return p.map == q.map and math.abs(p.x - q.x) < 0.01 and math.abs(p.y - q.y) < 0.01 end
    local function lookup(a, b)
        if a.map ~= b.map then return nil end
        local unreachable = false
        if ob and at(a, o) then
            local k = tkey(b)
            local c = ob.costs[k]
            if c then return c, ob.yards[k] end
            if c == false then unreachable = true end
        end
        if dbt and at(b, d) then
            local k = tkey(a)
            local c = dbt.costs[k]
            if c then return c, dbt.yards[k] end
            if c == false then unreachable = true end
        end
        if srcs then
            for i = 1, #srcs do
                local src = srcs[i]
                if at(a, src.pt) then
                    local k = tkey(b)
                    local c = src.b.costs[k]
                    if c then return c, src.b.yards[k] end
                    if c == false then unreachable = true end
                end
            end
        end
        if unreachable then return false end
        return nil
    end
    local function pending(which)
        if which == "origin" then return ob ~= nil and ob.open > 0 end
        if (ob ~= nil and ob.open > 0) or (dbt ~= nil and dbt.open > 0) then return true end
        if srcs then
            for i = 1, #srcs do if srcs[i].b.open > 0 then return true end end
        end
        return false
    end
    return lookup, pending
end

-- cache diagnostics (tests, /transit status): sizes of every index, duplicates in the orders
function T.Stats()
    local function count(t) local n = 0; for _ in pairs(t) do n = n + 1 end; return n end
    local function dups(list) local seen, d = {}, 0; for _, k in ipairs(list) do if seen[k] then d = d + 1 end; seen[k] = true end; return d end
    local searching, jobs = 0, 0
    for _, c in pairs(pathCache) do if c.waiting then searching = searching + 1 end end
    for _, b in pairs(batches) do jobs = jobs + #b.jobs end
    return { batches = count(batches), batchOrder = #batchOrder, batchDups = dups(batchOrder), openFrom = count(openFrom),
             batchJobs = jobs, paths = count(pathCache), pathOrder = #pathOrder, pathDups = dups(pathOrder), pathSearching = searching }
end

-- Ask for the walk from (fx, fy) to (tx, ty); cb(points {{x=,y=},...}) once found.
-- Returns true when a search was started.
function T.Lead(map, fx, fy, tx, ty, cb, opts)
    if not T.Available(map) then return false end
    T.Cancel()
    local mine = {}
    token = mine
    pending = { map = map, tx = tx, ty = ty }
    local ok, j = pcall(engine.Find, map, { x = fx, y = fy }, { x = tx, y = ty }, function(points, cost, jb)
        if token ~= mine then return end
        job, token, pending = nil, nil, nil
        if type(points) ~= "table" or #points < 2 then
            T.lastReason = tostring(cost)
            return
        end
        local pts = toPoints(points)
        if #pts < 2 then T.lastReason = "empty path"; return end
        T.lastReason = nil
        T.lastYards = type(jb) == "table" and type(jb.yards) == "number" and jb.yards or nil
        led = { map = map, tx = tx, ty = ty, pts = pts }
        local okCb, err = pcall(cb, pts)
        if not okCb then T.lastReason = "callback: " .. tostring(err) end
    end, copy(navOpts(opts), { lane = "lead" }))
    if not ok then
        T.lastReason = "Find failed: " .. tostring(j)
        token, pending = nil, nil
        return false
    end
    job = j
    return true
end
