-------------------------------------------------------------------------------
--  Transit Core/Corpse.lua - the way back to your corpse.
--  When you release as a ghost a walk-only trip to the corpse starts by itself
--  (setting "Route to corpse when dead"); the trip you were on is put aside
--  and picked up again once you are alive.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS

local State, Nav, MR = WS.State, WS.Nav, WS.MultiRoute
local IsSecret, Quiet, Num = WS.IsSecret, WS.Quiet, WS.Num

local resume          -- the destination (or multi-stop context) that was being followed when you died
local pending = false

local function copyArray(arr)
    local o = {}
    if not arr then return o end
    for i = 1, #arr do o[i] = arr[i] end
    return o
end

local function isGhost()
    local ok, g = Quiet("UnitIsGhost", UnitIsGhost, "player")
    return ok and not IsSecret(g) and g and true or false
end

-- where the corpse lies: world point on the player's continent, or nil
local function corpsePoint()
    if not (C_DeathInfo and C_DeathInfo.GetCorpseMapPosition and C_Map and C_Map.GetWorldPosFromMapPos) then return nil end
    local tried = {}
    local okB, best = Quiet("GetBestMapForUnit", C_Map.GetBestMapForUnit, "player")
    if okB and Num(best) then tried[#tried + 1] = best end
    tried[#tried + 1] = 1414
    tried[#tried + 1] = 1415
    tried[#tried + 1] = 2521
    for _, mapID in ipairs(tried) do
        local ok, pos = Quiet("GetCorpseMapPosition", C_DeathInfo.GetCorpseMapPosition, mapID)
        if ok and pos and not IsSecret(pos) then
            local okW, cont, world = Quiet("GetWorldPosFromMapPos", C_Map.GetWorldPosFromMapPos, mapID, pos)
            if okW and world and Num(cont) and Num(world.x) and Num(world.y) then
                return { name = "your corpse", map = cont, x = world.x, y = world.y, corpse = true }
            end
        end
    end
    return nil
end

-- what to pick up again once alive: the trip the corpse route replaces (nil for none)
local function resumeOf(trip)
    if trip and trip.stops then
        return {
            multi = true,
            stops = copyArray(trip.stops),
            stopIdx = trip.stopIdx or 1,
            mode = trip.mode or "ordered",
            fixedEnd = trip.fixedEnd and true or false,
            pausedAtStop = trip.pausedAtStop and true or false,
            prevMulti = trip.multi,
            fromCommand = trip.fromCommand,
        }
    elseif trip and trip.dest then
        return { multi = false, dest = trip.dest }
    end
    return nil
end

local function start()
    pending = false
    if not isGhost() then return end
    if not Nav.Settings().corpseRoute then return end
    local trip = Nav.Trip()
    if trip and trip.dest and trip.dest.corpse then return end
    local dest = corpsePoint()
    if not dest then return end
    local map = State.PlayerPos()
    if not map or map ~= dest.map then return end      -- another continent or an instance: nothing to draw
    Nav.Plan(dest, function(res, ctx)
        if not res or not isGhost() then return end
        -- latched only now that the corpse route really replaces a trip (a failed or
        -- superseded plan leaves the trip being followed, and nothing to resume)
        local replaced = Nav.Trip()
        if replaced and replaced.dest and replaced.dest.corpse then return end
        resume = resumeOf(replaced)
        Nav.Follow(dest, res, 1, ctx, { corpse = true })
    end)
end

local function alive()
    local trip = Nav.Trip()
    if trip and trip.dest and trip.dest.corpse then Nav.Stop() end
    local back = resume
    resume = nil
    if back and C_Timer and C_Timer.After then
        C_Timer.After(1.5, function()
            if Nav.Trip() or isGhost() then return end
            if not back.multi then
                Nav.Plan(back.dest, function(res, ctx)
                    if res then Nav.Follow(back.dest, res, 1, ctx) end
                end)
                return
            end
            local n = back.stops and #back.stops or 0
            if n == 0 then return end
            local idx = back.stopIdx or 1
            if idx < 1 then idx = 1 elseif idx > n then idx = n end
            local keepPaused = back.pausedAtStop == true and idx < n
            local pinCount = keepPaused and idx or (idx - 1)
            local remStart = keepPaused and (idx + 1) or idx
            local rem = {}
            for k = remStart, n do rem[#rem + 1] = back.stops[k] end
            if #rem == 0 then return end
            MR.PlanAsync(rem, { mode = back.mode, fixedEnd = back.fixedEnd }, function(plan)
                if not plan or not plan.complete or Nav.Trip() or isGhost() then return end
                -- the stops already done (and the one paused at) keep their legs; the re-plan follows
                local fullMulti = MR.Splice({
                    stops = back.stops,
                    legs = back.prevMulti and back.prevMulti.legs,
                    mode = back.mode,
                    fixedEnd = back.fixedEnd,
                }, pinCount + 1, plan)
                local fullStops, fullLegs = fullMulti.stops, fullMulti.legs
                if #fullStops == 1 then
                    local curLeg = fullLegs[1]
                    local curRes = MR.LegRes(curLeg)
                    if curRes then Nav.Follow(fullStops[1], curRes, 1, curLeg.ctx, { fromCommand = back.fromCommand }) end
                    return
                end
                local curLeg = fullLegs[idx]
                local curRes = MR.LegRes(curLeg)
                if not curRes then
                    local nxtLeg = fullLegs[idx + 1]
                    curRes = MR.LegRes(nxtLeg)
                    curLeg = curLeg or nxtLeg
                end
                if not curRes then return end
                Nav.Follow(fullStops[idx], curRes, 1, curLeg and curLeg.ctx, {
                    multi = fullMulti,
                    stops = fullStops,
                    mode = back.mode,
                    fixedEnd = back.fixedEnd,
                    stopIdx = idx,
                    pausedAtStop = keepPaused,
                    fromCommand = back.fromCommand,
                })
            end)
        end)
    end
end

local function soon()
    if pending then return end
    pending = true
    if C_Timer and C_Timer.After then C_Timer.After(1.2, start) else start() end
end

local f = CreateFrame("Frame")
for _, e in ipairs({ "PLAYER_ALIVE", "PLAYER_UNGHOST", "PLAYER_ENTERING_WORLD" }) do pcall(f.RegisterEvent, f, e) end
f:SetScript("OnEvent", function(_, event)
    if event == "PLAYER_UNGHOST" then
        alive()
    elseif isGhost() then
        soon()                       -- released (PLAYER_ALIVE as a ghost) or logged in dead
    elseif event == "PLAYER_ALIVE" then
        alive()                      -- resurrected where you fell, without having released
    end
end)
