-------------------------------------------------------------------------------
--  Transit Core/Heap.lua - the binary heap used by the router (same comparisons
--  as the JS Heap in tools/lib/heap.js, so equal
--  costs pop alike), and time slicing for searches run inside a coroutine.
--  Plain Lua 5.1; no WoW API except debugprofilestop (optional).
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local H = {}
WS.Heap = H

H.sliceMs = nil                                   -- set by Main while a plan runs in a coroutine

local function clock()
    if debugprofilestop then return debugprofilestop() end
    return 0
end
H.Clock = clock

-------------------------------------------------------------------------------
--  Time slicing: inside a coroutine (and only when Main asks for it) long
--  loops yield once they used more than H.sliceMs of this frame.
-------------------------------------------------------------------------------
local sliceStart = 0
function H.BeginSlice() sliceStart = clock() end
local function canYield()
    if not H.sliceMs then return false end
    local co, isMain = coroutine.running()
    return co ~= nil and not isMain
end
H.CanYield = canYield
-- Yields when the slice is used up; returns the ms spent before the yield (0 if none).
local function slice(segStart)
    local ms = H.sliceMs
    if ms == nil then return 0, false end
    local now = clock()
    if now - sliceStart > ms then
        coroutine.yield()
        return now - segStart, true
    end
    return 0, false
end
H.Slice = slice
-- Yields once this frame's slice is used up; a no-op outside a sliced job coroutine
-- (plain calls, tests, the self-test outside Jobs). Returns true when it yielded.
-- Never call it under pcall/xpcall: Lua 5.1 cannot yield across a C call.
function H.MaybeYield()
    -- the cheap clock test first: coroutine.running() only when the slice is really used up
    if H.sliceMs == nil or clock() - sliceStart <= H.sliceMs then return false end
    if not canYield() then return false end
    coroutine.yield()
    return true
end

-------------------------------------------------------------------------------
--  Binary heap (same comparisons as the JS Heap, so equal costs pop alike)
-------------------------------------------------------------------------------
local function heapNew() return { c = {}, n = {}, size = 0 } end
local function heapPush(h, cost, node)
    local c, n = h.c, h.n
    local i = h.size + 1
    h.size = i
    while i > 1 do
        local p = (i - i % 2) * 0.5               -- floor(i / 2) without a call
        if c[p] <= cost then break end
        c[i] = c[p]; n[i] = n[p]; i = p
    end
    c[i] = cost; n[i] = node
end
local function heapPop(h)
    local c, n = h.c, h.n
    local size = h.size
    local rc, rn = c[1], n[1]
    local lc, ln = c[size], n[size]
    c[size] = nil; n[size] = nil
    size = size - 1
    h.size = size
    if size > 0 then
        local i = 1
        while true do
            local ch = 2 * i
            if ch > size then break end
            if ch + 1 <= size and c[ch + 1] < c[ch] then ch = ch + 1 end
            if c[ch] >= lc then break end
            c[i] = c[ch]; n[i] = n[ch]; i = ch
        end
        c[i] = lc; n[i] = ln
    end
    return rc, rn
end
H.New, H.Push, H.Pop = heapNew, heapPush, heapPop
