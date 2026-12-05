-------------------------------------------------------------------------------
--  Transit Core/Terrain.lua - terrain-true ground paths from Polestar.
--  Polestar_Nav (github.com/fitzforge/polestar, GPL-3.0-or-later; router
--  started from Shortest Path Forever) carries the client's navigation grid
--  and a walking router, published as the global Polestar_NavEngine:
--    Find(map, {x,y,z}, {x,y,z}, callback(points|nil, cost|reason, job), opts)
--    Available(map), Cancel(job)
--  with points in UnitPosition's frame, as ours are. When it is installed the
--  spirit walks its path (round cliffs and water); without it the walk net's.
--  Nothing of Polestar is copied here: it is only called.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local T = {}
WS.Terrain = T

local engine, tried
local job, token           -- the search in flight and its validity token
local led                  -- { map, tx, ty, pts } the path the spirit was last given
local pending              -- { map, tx, ty } the target being searched
T.lastReason = nil         -- why the last search gave no path
T.lastYards = nil

local function Engine()
    if engine then return engine end
    if type(Polestar_NavEngine) ~= "table" and not tried then
        tried = true
        -- With Polestar itself running, its own Polestar_Nav is used. Otherwise
        -- iZeroth_Transit_Nav: the same router and maps, repackaged to load alone.
        -- Never both: they share global names.
        local load = (C_AddOns and C_AddOns.LoadAddOn) or LoadAddOn
        local loaded = (C_AddOns and C_AddOns.IsAddOnLoaded) or IsAddOnLoaded
        local hasPolestar = false
        if loaded then
            local ok, r = pcall(loaded, "Polestar")
            hasPolestar = ok and r and true or false
        end
        if load then
            if hasPolestar then
                pcall(load, "Polestar_Nav")
            else
                pcall(load, "iZeroth_Transit_Nav")
            end
        end
    end
    if type(Polestar_NavEngine) == "table" and type(Polestar_NavEngine.Find) == "function" then
        engine = Polestar_NavEngine
    end
    return engine
end

function T.Available(map)
    local e = Engine()
    if not e then return false end
    local has = e.Available or e.HasData
    if not has then return true end
    local ok, r = pcall(has, map)
    return ok and r and true or false
end

function T.Status()
    if not Engine() then return "no walking router found (walk net paths)" end
    return "terrain router" .. (T.lastReason and (", last search: " .. T.lastReason) or "")
        .. (T.lastYards and string.format(", last path %d yd", T.lastYards) or "")
end

local function same(a, map, tx, ty)
    return a and a.map == map and math.abs(a.tx - tx) < 5 and math.abs(a.ty - ty) < 5
end

function T.Cancel()
    if job and engine and engine.Cancel then pcall(engine.Cancel, job) end
    job, token, pending = nil, nil, nil
end

function T.Forget()
    T.Cancel()
    led = nil
    if T.DropSearches then T.DropSearches() end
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

local function side()
    local s = UnitFactionGroup and UnitFactionGroup("player") or nil
    if s == "Alliance" or s == "Horde" then return s end
    return nil
end

local function toPoints(points)
    local pts = {}
    for i = 1, #points do
        local p = points[i]
        if type(p) == "table" and type(p.x) == "number" and type(p.y) == "number" then
            pts[#pts + 1] = { x = p.x, y = p.y }
        end
    end
    return pts
end

-------------------------------------------------------------------------------
--  Paths between fixed points (the world map's line): found once, kept
-------------------------------------------------------------------------------
local pathCache, pathOrder = {}, {}
local floor = math.floor
local function r4(v) return floor(v / 4 + 0.5) end

-- cb(points) now when cached, later when found; nothing when there is no walk.
function T.PathAsync(map, fx, fy, tx, ty, cb)
    if not T.Available(map) then return false end
    local key = map .. "|" .. r4(fx) .. "|" .. r4(fy) .. "|" .. r4(tx) .. "|" .. r4(ty)
    local c = pathCache[key]
    if c then
        if c.pts then cb(c.pts) elseif c.waiting then c.waiting[#c.waiting + 1] = cb end
        return true
    end
    c = { waiting = { cb } }
    pathCache[key] = c
    pathOrder[#pathOrder + 1] = key
    if #pathOrder > 40 then pathCache[table.remove(pathOrder, 1)] = nil end
    local ok = pcall(engine.Find, map, { x = fx, y = fy }, { x = tx, y = ty }, function(points)
        local waiting = c.waiting
        c.waiting = nil
        if type(points) ~= "table" or #points < 2 then return end
        local pts = toPoints(points)
        if #pts < 2 then return end
        c.pts = pts
        for _, fn in ipairs(waiting or {}) do pcall(fn, pts) end
    end, { waterWalking = false, profile = side() })
    if not ok then pathCache[key] = nil end
    return ok
end

-------------------------------------------------------------------------------
--  Walking yards for the planner: one batch from the start to the hubs round
--  it, one from the hubs round the destination to it (FindMany, reverse).
--  Kept by place (15 yd), so a re-plan a few steps on reuses them.
-------------------------------------------------------------------------------
local batches, batchOrder = {}, {}
local REACH = 4000             -- yards, straight: hubs further off keep the walk net's estimate
local function r15(v) return floor(v / 40 + 0.5) end      -- 40 yd: a re-plan nearby reuses the batch
local openFrom = {}            -- batches from the player's spot still searching

local function dropBatch(key)
    local b = batches[key]
    if not b then return end
    if engine and engine.Cancel then
        for _, j in ipairs(b.jobs) do pcall(engine.Cancel, j) end
    end
    batches[key] = nil
end

-- searches nobody waits for any more: the trip ended, or the player moved on
function T.DropSearches(onlyFrom)
    if onlyFrom then
        for key in pairs(openFrom) do
            if key ~= onlyFrom then
                local b = batches[key]
                if b and b.open > 0 then dropBatch(key) end
                openFrom[key] = nil
            end
        end
        return
    end
    for key, b in pairs(batches) do if b.open > 0 then dropBatch(key) end end
    openFrom = {}
end
local function tkey(p) return r4(p.x) .. ":" .. r4(p.y) end

local function batch(map, point, targets, reverse)
    local key = map .. "|" .. r15(point.x) .. "|" .. r15(point.y) .. (reverse and "|to" or "|from")
    local b = batches[key]
    if b then
        -- targets this batch never asked for (the destination changes) go in a second one
        local missing
        for _, t in ipairs(targets) do
            if b.asked[tkey(t)] == nil then missing = missing or {}; missing[#missing + 1] = t end
        end
        if not missing then return b end
        targets = missing
    else
        b = { yards = {}, asked = {}, open = 0, jobs = {} }
        batches[key] = b
        if not reverse then T.DropSearches(key); openFrom[key] = true end
        batchOrder[#batchOrder + 1] = key
        if #batchOrder > 16 then batches[table.remove(batchOrder, 1)] = nil end
    end
    if #targets == 0 then return b end
    local list = {}
    for i, t in ipairs(targets) do
        list[i] = { x = t.x, y = t.y }
        b.asked[tkey(t)] = true
    end
    b.open = b.open + 1
    local ok, started = pcall(engine.FindMany, map, { x = point.x, y = point.y }, list, function(costs, _, job)
        b.open = b.open - 1
        local yards = type(job) == "table" and job.yards or nil
        if type(costs) ~= "table" then return end
        for i, t in ipairs(list) do
            local y = type(yards) == "table" and yards[i] or nil
            if costs[i] and type(y) == "number" and y >= 0 then b.yards[tkey(t)] = y end
        end
    end, { waterWalking = false, profile = side() }, reverse and true or false)
    if not ok then b.open = b.open - 1
    elseif type(started) == "table" then b.jobs[#b.jobs + 1] = started end
    return b
end

local function hubsNear(graph, p)
    local out = {}
    for _, h in ipairs(graph.hubs or {}) do
        if h.map == p.map then
            local dx, dy = h.x - p.x, h.y - p.y
            if dx * dx + dy * dy <= REACH * REACH then out[#out + 1] = h end
        end
    end
    return out
end

-- Starts (or finds) the batches for this trip. -> lookup(a, b) -> yards | nil,
-- and pending() -> true while a batch is still searching.
function T.Costs(graph, ctx)
    local o, d = ctx.origin, ctx.dest
    if not (o and d) then return nil end
    local ob, dbt
    if T.Available(o.map) then
        local targets = hubsNear(graph, o)
        if d.map == o.map then targets[#targets + 1] = d end
        ob = batch(o.map, o, targets, false)
    end
    if T.Available(d.map) then
        dbt = batch(d.map, d, hubsNear(graph, d), true)
    end
    if not ob and not dbt then return nil end
    local function at(p, q) return p.map == q.map and math.abs(p.x - q.x) < 0.01 and math.abs(p.y - q.y) < 0.01 end
    local function lookup(a, b)
        if a.map ~= b.map then return nil end
        if ob and at(a, o) then
            local y = ob.yards[tkey(b)]
            if y then return y end
        end
        if dbt and at(b, d) then
            local y = dbt.yards[tkey(a)]
            if y then return y end
        end
        return nil
    end
    local function pending(which)
        if which == "origin" then return ob ~= nil and ob.open > 0 end
        return (ob ~= nil and ob.open > 0) or (dbt ~= nil and dbt.open > 0)
    end
    return lookup, pending
end

-- Ask for the walk from (fx, fy) to (tx, ty); cb(points {{x=,y=},...}) once found.
-- Returns true when a search was started.
function T.Lead(map, fx, fy, tx, ty, cb)
    if not T.Available(map) then return false end
    T.Cancel()
    local mine = {}
    token = mine
    pending = { map = map, tx = tx, ty = ty }
    local side = UnitFactionGroup and UnitFactionGroup("player") or nil
    if side ~= "Alliance" and side ~= "Horde" then side = nil end
    local ok, j = pcall(engine.Find, map, { x = fx, y = fy }, { x = tx, y = ty }, function(points, cost, jb)
        if token ~= mine then return end
        job, token, pending = nil, nil, nil
        if type(points) ~= "table" or #points < 2 then
            T.lastReason = tostring(cost)
            return
        end
        local pts = {}
        for i = 1, #points do
            local p = points[i]
            if type(p) == "table" and type(p.x) == "number" and type(p.y) == "number" then
                pts[#pts + 1] = { x = p.x, y = p.y }
            end
        end
        if #pts < 2 then T.lastReason = "empty path"; return end
        T.lastReason = nil
        T.lastYards = type(jb) == "table" and type(jb.yards) == "number" and jb.yards or nil
        led = { map = map, tx = tx, ty = ty, pts = pts }
        local okCb, err = pcall(cb, pts)
        if not okCb then T.lastReason = "callback: " .. tostring(err) end
    end, { waterWalking = false, profile = side })
    if not ok then
        T.lastReason = "Find failed: " .. tostring(j)
        token, pending = nil, nil
        return false
    end
    job = j
    return true
end
