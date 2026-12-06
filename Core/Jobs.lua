-------------------------------------------------------------------------------
--  Transit Core/Jobs.lua - time-sliced coroutines, one per frame.
--  One foreground job (a plan the user asked for, a trip's re-plan) and a queue
--  of background jobs (travel-time estimates, map polylines). Each frame one
--  coroutine runs for at most sliceMs (the walk-net searches yield through
--  Heap.Slice). A background job never runs while a foreground job exists, and
--  a new foreground job sends a background job in flight back to the start of
--  the queue (it restarts from scratch later): two searches never interleave,
--  since a map's first-use parse in WalkNet is not re-entrant.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local J = {}
WS.Jobs = J
local HP = WS.Heap

J.sliceMs = 2                 -- re-plans, estimates, map lines: barely felt
J.askedMs = 6                 -- a plan the user is waiting for
local fg                      -- { name, fn, co, frames }
local queue = {}              -- background jobs in order: { name, fn, co, tag, key }

local function abortBackgroundInFlight()
    local b = queue[1]
    if b and b.co then b.co = nil; b.restarts = (b.restarts or 0) + 1 end
end

-- Replaces the foreground job (the old one is dropped where it stands).
function J.Foreground(name, fn)
    abortBackgroundInFlight()
    fg = { name = name, fn = fn, frames = 0, slice = (name == "plan") and J.askedMs or nil }
    return fg
end
function J.CancelForeground() fg = nil end
function J.ForegroundBusy() return fg ~= nil end
function J.ForegroundName() return fg and fg.name or nil end
function J.IsForeground(j) return j ~= nil and fg == j end

-- Queues a background job; a job with the same key already queued is kept (not queued twice).
function J.Background(name, fn, tag, key)
    if key then
        for _, b in ipairs(queue) do if b.key == key then return b end end
    end
    local b = { name = name, fn = fn, tag = tag, key = key, frames = 0 }
    queue[#queue + 1] = b
    return b
end
-- Drops queued background jobs with this tag (keep(job) -> true keeps one).
function J.CancelBackground(tag, keep)
    for i = #queue, 1, -1 do
        local b = queue[i]
        if (tag == nil or b.tag == tag) and not (keep and keep(b)) then table.remove(queue, i) end
    end
end
function J.BackgroundCount(tag)
    local n = 0
    for _, b in ipairs(queue) do if tag == nil or b.tag == tag then n = n + 1 end end
    return n
end

local function run(j)
    if not j.co then j.co = coroutine.create(j.fn) end
    local co = j.co                     -- j.co may be reset while it runs (a foreground job started from inside)
    HP.sliceMs = j.slice or J.sliceMs
    HP.BeginSlice()
    local ok, err = coroutine.resume(co)
    HP.sliceMs = nil
    j.frames = j.frames + 1
    if not ok then
        WS.Print("|cffff6060error|r in " .. j.name .. ": " .. tostring(err))
        return true
    end
    return coroutine.status(co) == "dead"
end

-- called every frame by Main
function J.Step()
    if fg then
        local j = fg
        if run(j) and fg == j then fg = nil end
        return
    end
    local b = queue[1]
    if not b then return end
    if run(b) then
        for i = 1, #queue do if queue[i] == b then table.remove(queue, i); break end end
    end
end
