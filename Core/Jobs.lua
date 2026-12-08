-------------------------------------------------------------------------------
--  Transit Core/Jobs.lua - time-sliced coroutines, one per frame.
--  One foreground job (a plan the user asked for, a trip's re-plan) and a queue
--  of background jobs (travel-time estimates, map polylines). Each frame one
--  coroutine runs for at most sliceMs (long searches yield through
--  Heap.Slice). A background job never runs while a foreground job exists, and
--  a new foreground job sends a background job in flight back to the start of
--  the queue (it restarts from scratch later): two searches never interleave,
--  since the planner's per-map state is not re-entrant.
--
--  Every job ends exactly once: job.status is then "done" (ran to the end),
--  "cancelled" (replaced, dropped, or restarted too often) or "error", and its
--  onEnd(status, err) callbacks run (J.OnEnd adds one). J.WhenIdle(fn) runs fn
--  once no foreground job is left (checked after each Step).
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local J = {}
WS.Jobs = J
local HP = WS.Heap

J.sliceMs = 2                 -- re-plans, estimates, map lines: barely felt
J.askedMs = 6                 -- a plan the user is waiting for
J.maxRestarts = 16            -- a background job pre-empted this often is dropped ("cancelled")
local fg                      -- { name, fn, co, frames }
local queue = {}              -- background jobs in order: { name, fn, co, tag, key }
local idle = {}               -- J.WhenIdle callbacks

local function finish(j, status, err)
    if j.status then return end
    j.status, j.err, j.co = status, err, nil
    local ends = j.ends
    j.ends = nil
    if not ends then return end
    for i = 1, #ends do
        local ok, e = pcall(ends[i], status, err)
        if not ok then WS.failures = WS.failures or {}; WS.failures["Jobs.onEnd"] = WS.failures["Jobs.onEnd"] or tostring(e) end
    end
end

-- fn(status, err) once job j ends (at once when it already has)
function J.OnEnd(j, fn)
    if type(j) ~= "table" or type(fn) ~= "function" then return end
    if j.status then
        local ok, e = pcall(fn, j.status, j.err)
        if not ok then WS.failures = WS.failures or {}; WS.failures["Jobs.onEnd"] = WS.failures["Jobs.onEnd"] or tostring(e) end
        return
    end
    j.ends = j.ends or {}
    j.ends[#j.ends + 1] = fn
end
function J.Ended(j) return type(j) == "table" and j.status ~= nil end

-- fn() after the next Step that leaves no foreground job
function J.WhenIdle(fn)
    if type(fn) == "function" then idle[#idle + 1] = fn end
end

local function removeQueued(b)
    for i = 1, #queue do if queue[i] == b then table.remove(queue, i); return end end
end

local function abortBackgroundInFlight()
    local b = queue[1]
    if b and b.co then
        b.co = nil
        b.restarts = (b.restarts or 0) + 1
        if b.restarts > J.maxRestarts then
            removeQueued(b)
            finish(b, "cancelled", "restarted too often")
        end
    end
end

-- Replaces the foreground job (the old one is dropped where it stands: "cancelled").
function J.Foreground(name, fn, onEnd)
    abortBackgroundInFlight()
    local old = fg
    fg = { name = name, fn = fn, frames = 0, slice = (name == "plan") and J.askedMs or nil }
    local j = fg
    if old then finish(old, "cancelled") end
    J.OnEnd(j, onEnd)
    return j
end
function J.CancelForeground()
    local old = fg
    fg = nil
    if old then finish(old, "cancelled") end
end
function J.ForegroundBusy() return fg ~= nil end
function J.ForegroundName() return fg and fg.name or nil end
function J.IsForeground(j) return j ~= nil and fg == j end

-- Queues a background job; a job with the same key already queued is kept (not queued twice).
function J.Background(name, fn, tag, key, onEnd)
    if key then
        for _, b in ipairs(queue) do
            if b.key == key then J.OnEnd(b, onEnd); return b end
        end
    end
    local b = { name = name, fn = fn, tag = tag, key = key, frames = 0 }
    queue[#queue + 1] = b
    J.OnEnd(b, onEnd)
    return b
end
-- Drops queued background jobs with this tag (keep(job) -> true keeps one).
function J.CancelBackground(tag, keep)
    local dropped
    for i = #queue, 1, -1 do
        local b = queue[i]
        if (tag == nil or b.tag == tag) and not (keep and keep(b)) then
            table.remove(queue, i)
            dropped = dropped or {}
            dropped[#dropped + 1] = b
        end
    end
    if dropped then for i = #dropped, 1, -1 do finish(dropped[i], "cancelled") end end
end
function J.BackgroundCount(tag)
    local n = 0
    for _, b in ipairs(queue) do if tag == nil or b.tag == tag then n = n + 1 end end
    return n
end

local lastStepMs, lastStepFrame = 0, nil

local function clock()
    if HP and HP.Clock then return HP.Clock() end
    if debugprofilestop then return debugprofilestop() end
    return 0
end

-- ms spent by J.Step() on the current frame (0 once GetTime() advances to a later frame)
function J.LastStepMs()
    if type(GetTime) == "function" and lastStepFrame ~= GetTime() then return 0 end
    return lastStepMs
end

-- one slice of job j -> nil while it runs on, else "done" / "error", err
local function run(j, spentMs)
    if not j.co then j.co = coroutine.create(j.fn) end
    local co = j.co                     -- j.co may be reset while it runs (a foreground job started from inside)
    local slice = j.slice or J.sliceMs
    if spentMs and spentMs > 0 then
        local minSlice = slice < 0.25 and slice or 0.25
        slice = slice - spentMs
        if slice < minSlice then slice = minSlice end
    end
    HP.sliceMs = slice
    HP.BeginSlice()
    local t0 = clock()
    local ok, err = coroutine.resume(co)
    local dt = clock() - t0
    lastStepMs = dt > 0 and dt or 0
    lastStepFrame = type(GetTime) == "function" and GetTime() or nil
    HP.sliceMs = nil
    j.frames = j.frames + 1
    if not ok then
        WS.Print("|cffff6060error|r in " .. j.name .. ": " .. tostring(err))
        return "error", err
    end
    if coroutine.status(co) == "dead" then return "done" end
    return nil
end

local function flushIdle()
    if fg or #idle == 0 then return end
    local list = idle
    idle = {}
    for i = 1, #list do
        local ok, e = pcall(list[i])
        if not ok then WS.failures = WS.failures or {}; WS.failures["Jobs.WhenIdle"] = WS.failures["Jobs.WhenIdle"] or tostring(e) end
    end
end

-- called every frame by Main (optional spentMs subtracts time already used on this frame, e.g. by NavEngine.Step)
function J.Step(spentMs)
    lastStepMs = 0
    lastStepFrame = type(GetTime) == "function" and GetTime() or nil
    local spent = type(spentMs) == "number" and spentMs or nil
    if spent == nil then
        local ne = WS.NavEngine
        if ne and type(ne.LastStepMs) == "function" and lastStepFrame ~= nil then
            spent = ne.LastStepMs()
        end
    end
    if fg then
        local j = fg
        local status, err = run(j, spent)
        if status then
            if fg == j then fg = nil end
            finish(j, status, err)       -- a no-op when j was replaced from inside (already "cancelled")
        end
        flushIdle()
        return
    end
    flushIdle()
    local b = queue[1]
    if not b then return end
    if b.status then removeQueued(b); return end
    local status, err = run(b, spent)
    if status then
        removeQueued(b)
        finish(b, status, err)
    end
end
