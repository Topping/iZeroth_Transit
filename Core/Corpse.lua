-------------------------------------------------------------------------------
--  Transit Core/Corpse.lua - the way back to your corpse.
--  When you release as a ghost a walk-only trip to the corpse starts by itself
--  (setting "Route to corpse when dead"); the trip you were on is put aside
--  and picked up again once you are alive.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local C = {}
WS.Corpse = C

local State, Nav = WS.State, WS.Nav
local IsSecret, Quiet, Num = WS.IsSecret, WS.Quiet, WS.Num

local resume          -- the destination that was being followed when you died
local pending = false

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
C.Point = corpsePoint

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
    if trip and trip.dest then resume = trip.dest end
    Nav.Plan(dest, function(res, ctx)
        if not res or not isGhost() then return end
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
            Nav.Plan(back, function(res, ctx)
                if res then Nav.Follow(back, res, 1, ctx) end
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
