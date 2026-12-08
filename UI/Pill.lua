-------------------------------------------------------------------------------
--  Transit UI/Pill.lua - the navigation pill (top centre by default,
--  draggable, remembered): a 34 px countdown ring (to the departure on a
--  transport leg, otherwise the time left on the current leg), the current
--  instruction and a secondary line, the time to arrival, a chevron that
--  reopens the route sheet and, on hover, a close button that stops. On
--  arrival: "You have arrived" for 4 s, then it fades.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local PL = {}
WS.Pill = PL
local K, Nav, State, Spirit, RS, Copy = WS.Kit, WS.Nav, WS.State, WS.Spirit, WS.RouteSheet, WS.Copy
local C, A, SIZE = K.C, K.A, K.SIZE
local floor = math.floor

local W, H, ARRIVED_FOR = 430, 50, 4
local frame, ring, line1, line2, arriveTime, arriveLabel, divider, chevron, closeBtn, check, nextBtn
local src            -- what the pill shows: a trip (Nav.Trip()) or the gallery's canned one
local arrivedAt, arrivedName
local view = {}      -- the last painted state (tests), mutated in place

local function now() return GetTime and GetTime() or 0 end
local function spare(s)
    s = floor(s + 0.5)
    if s < 60 then return s .. " s" end
    return K.Dur(s)
end

local function destName(trip) return trip and trip.dest and trip.dest.name or "" end
local function townOfName(n) return string.match(tostring(n or ""), "^[^,]+") or tostring(n or "") end
local function mmss(s)
    s = math.max(0, floor((s or 0) + 0.5))
    return string.format("%d:%02d", floor(s / 60), s % 60)
end
local function liveFlight(t)
    local F = WS.Flight
    return F and F.Active and F.Active(t) or nil
end

-- what to say for leg l at time t -> line1, line2, ring remaining, ring total, ring colour
function PL.Describe(it, t, trip)
    local l, nxt = Nav.CurrentLeg(it, t)
    if not l then return "Almost there", destName(trip), 0, 1, C.teal end
    local m, town, M = l.mode, Copy.TownOf(l.to), Copy.MODE[l.mode]
    local dur = math.max(1, l.arrive - l.depart)
    if m == "walk" or m == "ride" then
        local yards = l.yards and l.yards * math.max(0, l.arrive - t) / dur or 0
        local spiritLeg = false
        if trip and trip.res and trip.res.best and trip.res.best.legs[1] == l and Spirit.IsActive() and Spirit.remaining then
            yards, spiritLeg = Spirit.remaining, true
        end
        local second = (m == "ride" and "Ride " or "Run ") .. Copy.Yards(yards) .. " yd"
        -- near a lift on the followed path: "Take The Great Lift · 142 yd"
        local hint = spiritLeg and Spirit.hint
        if type(hint) == "string" and hint ~= "" then second = hint .. " · " .. Copy.Yards(yards) .. " yd" end
        if nxt and Copy.TRANSPORT[nxt.mode] then
            second = second .. " · " .. (nxt.tight and "tight" or (spare(nxt.wait or 0) .. " to spare"))
        end
        return "Head to " .. Copy.PlaceName(l.to, nxt), second, l.arrive - t, dur, C.teal
    elseif Copy.TRANSPORT[m] then
        local dep = l.depart + (l.wait or 0)
        local word = ({ zeppelin = "tower", boat = "dock", tram = "platform" })[m]
        if t < dep then
            local s = l.estimatedWait and ("about " .. K.Dur(dep - t)) or (spare(dep - t) .. " to spare")
            if l.tight then s = "tight · " .. spare(dep - t) end
            return M .. " to " .. town, "Board at the " .. word .. " · " .. s, dep - t, math.max(1, l.wait or 1), l.tight and C.amber or C.teal
        end
        -- a live trip whose vessel left without the player: say so instead of "On board"
        if trip and Nav.Trip and trip == Nav.Trip() and Nav.IsAboardVessel and not Nav.IsAboardVessel(l, nil, t) then
            if l.estimatedWait then
                return M .. " to " .. town, "Board at the " .. word .. " · schedule estimate", 0, 1, C.teal
            end
            local map, px, py = State.PlayerPos()
            local fx, fy = l.from and (l.from.px or l.from.x), l.from and (l.from.py or l.from.y)
            local nearDock = l.from and map == l.from.map and px and fx and ((px - fx) ^ 2 + (py - fy) ^ 2 <= 75 * 75)
            if nearDock and t < dep + 8 then
                return M .. " to " .. town, "Board at the " .. word .. " · departing", 0, 1, C.teal
            end
            return M .. " to " .. town, "Missed departure · replanning", 0, 1, C.amber
        end
        return M .. " to " .. town, "On board · " .. K.Dur(l.arrive - t) .. " to go", l.arrive - t, math.max(1, l.arrive - dep), C.teal
    elseif m == "fly" then
        local fl = liveFlight(t)
        if fl and fl.remaining then
            -- re-anchored on the live flight: the countdown follows the real position, not the stale plan
            local dest = fl.destName and townOfName(fl.destName) or town
            local second = "In flight · " .. mmss(fl.remaining) .. " left"
            if l.splitFlight and l.splitRebookAt then second = second .. " · land & re-book" end
            return "Fly to " .. dest, second, fl.remaining, math.max(1, fl.totalSeconds or dur), C.teal, fl.remaining + math.max(0, it.arrive - l.arrive)
        end
        local second = "Talk to the flight master"
        if l.splitFlight and l.splitRebookAt and (nxt and nxt.mode == "fly") then
            second = "Click " .. townOfName(l.splitRebookAt) .. " · land & re-book"
        end
        return "Fly to " .. town, second, l.arrive - t, dur, C.teal
    elseif m == "hearth" or m == "teleport" then
        local ready = l.depart + (l.wait or 0)
        local first = m == "hearth" and "Use your hearthstone" or ("Cast " .. Copy.LegText(l))
        if t < ready then return first, "Ready in " .. K.Dur(ready - t), ready - t, math.max(1, l.wait), C.teal end
        return first, "To " .. town, l.arrive - t, dur, C.teal
    elseif m == "portal" then
        return "Take the portal", "To " .. town, l.arrive - t, dur, C.teal
    end
    return m, town, l.arrive - t, dur, C.teal
end


local function nextLegPreview(trip, t)
    local idx = trip.stopIdx or 1
    local n = trip.stops and #trip.stops or 0
    local nxtStop = trip.stops and trip.stops[idx + 1]
    local legPlan = trip.multi and trip.multi.legs and trip.multi.legs[idx + 1]
    local it = legPlan and legPlan.it
    local eta = (legPlan and legPlan.seconds) or (it and it.seconds)
    local primary
    if it and it.legs then
        for _, l in ipairs(it.legs) do
            if l.mode ~= "walk" and l.mode ~= "ride" then primary = l; break end
        end
        primary = primary or it.legs[1]
    end
    local badge, col
    if primary then badge, col = Copy.Badge(primary, t) end
    local modeStr
    if primary then
        if Copy.TRANSPORT[primary.mode] or primary.mode == "fly" or primary.mode == "portal" or primary.mode == "hearth" or primary.mode == "teleport" then
            modeStr = Copy.MODE[primary.mode] or primary.mode
        else
            modeStr = Copy.LegText(primary)
        end
    else
        modeStr = "Right here"
    end
    local parts = {}
    if eta then parts[#parts + 1] = K.Dur(eta) end
    if modeStr then parts[#parts + 1] = modeStr end
    if badge then parts[#parts + 1] = badge end
    local nxtName = (nxtStop and nxtStop.name) or "?"
    local title = string.format("%d/%d · Next: %s", idx, n, nxtName)
    local sub = table.concat(parts, " · ")
    local nextText = "Next: " .. nxtName .. (eta and (" · " .. K.Dur(eta)) or "")
    return title, sub, nextText, (col == C.amber) and C.amber or C.teal, idx, n
end

local function sheetVisible()
    if not (RS and RS.IsShown and RS.IsShown()) then return false end
    if RS.Hosted and RS.Hosted() then
        return (WS.Phone and WS.Phone.IsShown and WS.Phone.IsShown() and WS.Phone.App and WS.Phone.App() == "transit") and true or false
    end
    return true
end

local function toggleSheet()
    if sheetVisible() then
        if RS.Hosted and RS.Hosted() and WS.Phone and WS.Phone.Hide then
            WS.Phone.Hide()
        else
            RS.Close()
        end
    else
        RS.ShowTrip()
    end
end

local chevronIcon     -- the icon name last set on the chevron
local function updateChevron()
    if not (chevron and chevron.icon) then return end
    local want = sheetVisible() and "chevron-up" or "chevron-down"
    if want ~= chevronIcon then chevronIcon = want; K.SetIcon(chevron.icon, want) end
end

-------------------------------------------------------------------------------
--  Audio cues (TransitDB.ui.sounds ~= false): subtle, optional, never logged when absent
-------------------------------------------------------------------------------
local function cue(id)
    if K.DB().sounds == false then return end
    if type(PlaySound) == "function" then pcall(PlaySound, id) end
end
local function arrivedSound() return (SOUNDKIT and SOUNDKIT.IG_QUEST_LIST_COMPLETE) or 878 end
local function dockSound() return (SOUNDKIT and SOUNDKIT.UI_BNET_TOAST) or 18019 end

-------------------------------------------------------------------------------
--  What the pill is aiming at (10 Hz) and the compass arrow (every frame)
-------------------------------------------------------------------------------
local TRANSPORT = { boat = true, zeppelin = true, tram = true }
local LOOKAHEAD, ARROW_MIN_YARDS, DOCK_CUE_SECONDS, DOCK_CUE_YARDS = 28, 3, 20, 250
local TWO_PI = 2 * math.pi
local aimOK, aimMap, aimX, aimY = false, nil, 0, 0        -- the fallback target (set by sense)
local sLegIdx, sAboard, sFlight = 0, 0, 0                 -- sensed: leg index, 0/1 aboard/2 not aboard, flight seconds left
local dockCueRoute, dockCueDep = nil, -1e9                -- the vessel run the dock cue already fired for
local badge, arrow                                        -- the compass badge and its arrow texture
local arrowShown, lastAngle, usedLookahead, arrowTx, arrowTy = false, 0, false, nil, nil
local arrowTone                                           -- 0 aligned (teal) / 1 turning (text) / 2 facing away (amber)
local badgeOn = false                                     -- the badge takes the space left of the text

local function onTaxi()
    if type(UnitOnTaxi) ~= "function" then return false end
    local ok, v = pcall(UnitOnTaxi, "player")
    return ok and not WS.IsSecret(v) and v and true or false
end

local function playerFacing()
    if type(GetPlayerFacing) ~= "function" then return nil end
    local ok, f = pcall(GetPlayerFacing)
    return ok and WS.Num(f) or nil
end

-- 10 Hz: the leg in play, whether the player rides it, and the point the arrow falls back to
local function sense(t)
    aimOK, sLegIdx, sAboard, sFlight = false, 0, 0, -2
    if not src or arrivedAt then return end
    if src.adHocFlight then
        local fl = liveFlight(t)
        sFlight = fl and (fl.remaining and floor(fl.remaining + 0.5) or -1) or -2
        return
    end
    if src.demo or (src.pausedAtStop and (src.stopIdx or 1) < (src.stops and #src.stops or 0)) then return end
    local it = src.res and src.res.best
    local l, _, idx = nil, nil, 0
    if it then l, _, idx = Nav.CurrentLeg(it, t) end
    sLegIdx = idx or 0
    local tgt
    if l then
        local m = l.mode
        if m == "walk" or m == "ride" then
            tgt = l.to
        elseif TRANSPORT[m] then
            if Nav.IsAboardVessel(l, nil, t) then sAboard = 1; return end
            sAboard = 2
            tgt = l.from
        else
            if m == "fly" then
                local fl = liveFlight(t)
                sFlight = fl and (fl.remaining and floor(fl.remaining + 0.5) or -1) or -2
            end
            return
        end
    else
        tgt = src.dest
    end
    if onTaxi() or type(tgt) ~= "table" then return end
    local tx, ty = tgt.px or tgt.x, tgt.py or tgt.y
    tx, ty = WS.Num(tx), WS.Num(ty)
    if not (tgt.map and tx and ty) then return end
    aimOK, aimMap, aimX, aimY = true, tgt.map, tx, ty
    -- a calibrated vessel about to leave and the player close to the dock: one gentle cue per run
    if sAboard == 2 and not l.estimatedWait then
        local dep = l.depart + (l.wait or 0)
        if t < dep and dep - t < DOCK_CUE_SECONDS and not (dockCueRoute == l.route and math.abs(dep - dockCueDep) <= 45) then
            local map, px, py = State.PlayerPos()
            if map == aimMap then
                local dx, dy = px - tx, py - ty
                if dx * dx + dy * dy <= DOCK_CUE_YARDS * DOCK_CUE_YARDS then
                    dockCueRoute, dockCueDep = l.route, dep
                    cue(dockSound())
                end
            end
        end
    end
end

local TEXT_LEFT, BADGE_LEFT = 52, 84
local function layoutText(withBadge)
    if withBadge == badgeOn or not line1 then return end
    badgeOn = withBadge
    local left = withBadge and BADGE_LEFT or TEXT_LEFT
    line1:ClearAllPoints()
    line1:SetPoint("TOPLEFT", frame, "TOPLEFT", left, -9)
    line1:SetWidth(W - left - 120)
    line2:SetWidth(W - left - 120)
    if badge then badge:SetShown(withBadge) end
end

local function hideArrow()
    layoutText(false)
    if arrowShown then arrowShown = false; arrow:Hide() end
    usedLookahead, arrowTx, arrowTy = false, nil, nil
end

-- every frame: no allocation, only scalar maths
local function aim()
    if not aimOK or not arrow then return hideArrow() end
    local map, px, py = State.PlayerPos()
    if map ~= aimMap then return hideArrow() end
    local tx, ty, look = aimX, aimY, false
    if (sLegIdx == 1 or (sLegIdx == 2 and sAboard == 2)) and Spirit and Spirit.IsActive() and Spirit.Lookahead and Spirit.Map() == map then
        local lx, ly, lm = Spirit.Lookahead(LOOKAHEAD)
        if lx and lm == map then tx, ty, look = lx, ly, true end
    end
    usedLookahead, arrowTx, arrowTy = look, tx, ty
    local dx, dy = tx - px, ty - py
    local facing = playerFacing()
    if not facing or dx * dx + dy * dy < ARROW_MIN_YARDS * ARROW_MIN_YARDS then
        layoutText(false)
        if arrowShown then arrowShown = false; arrow:Hide() end
        return
    end
    layoutText(true)
    -- x = north, y = west; facing 0 = north, counter-clockwise: the same frame as SetRotation
    local rel = (math.atan2(dy, dx) - facing + math.pi) % TWO_PI - math.pi
    if rel ~= lastAngle then lastAngle = rel; arrow:SetRotation(rel) end
    local a = rel < 0 and -rel or rel
    local tone = (a <= 0.45) and 0 or ((a > 2.2) and 2 or 1)
    if tone ~= arrowTone then
        arrowTone = tone
        local c = tone == 0 and C.teal or (tone == 2 and C.amber or C.text)
        K.Tint(arrow, c, 1)
    end
    if not arrowShown then arrowShown = true; arrow:Show() end
end

-------------------------------------------------------------------------------
--  Painting (10 Hz tick, but text / icons only when something visible changed)
-------------------------------------------------------------------------------
local function setView(l1, l2, left, total, text, frac, arrive)
    view.line1, view.line2 = l1, l2
    view.ringLeft, view.ringTotal, view.ringText, view.frac, view.arrive = left, total, text, frac, arrive
    view.arrived, view.adHocFlight = nil, nil
    view.stopIdx, view.stopCount, view.pausedAtStop, view.nextText = nil, nil, nil, nil
end
local function clearView() setView(nil, nil, nil, nil, nil, nil, nil) end

-- the last painted inputs (quantized): equal -> nothing visible would change
local kSrc, kRes, kLeg, kT, kYards, kPaused, kFlight, kHint, kAboard, kStop, kStops, kRev, kReplan, kArrived, kDirty
local function unchanged(t)
    local spiritOn = Spirit and Spirit.IsActive()
    local yards = (spiritOn and Spirit.remaining) and floor(Spirit.remaining + 0.5) or 0
    local hint = spiritOn and Spirit.hint or nil
    local res = src and src.res
    local ft = floor(t * 2)
    local paused = src and src.pausedAtStop or false
    local stop = src and src.stopIdx or 0
    local nStops = src and src.stops and #src.stops or 0
    local rev = src and src._rev or 0
    local replan = src and src._needsReplan or false
    local arrived = arrivedAt ~= nil
    local same = not kDirty and kSrc == src and kRes == res and kLeg == sLegIdx and kT == ft and kYards == yards
        and kPaused == paused and kFlight == sFlight and kHint == hint and kAboard == sAboard and kStop == stop
        and kStops == nStops and kRev == rev and kReplan == replan and kArrived == arrived
    kDirty = false
    kSrc, kRes, kLeg, kT, kYards, kPaused, kFlight, kHint, kAboard, kStop, kStops, kRev, kReplan, kArrived =
        src, res, sLegIdx, ft, yards, paused, sFlight, hint, sAboard, stop, nStops, rev, replan, arrived
    return same
end

local function paint(force)
    if not frame then return end
    updateChevron()
    local t = State.Now()
    sense(t)
    if force then kDirty = true end
    if unchanged(t) then return end
    if arrivedAt then
        if nextBtn then nextBtn:Hide() end
        arriveTime:Show(); arriveLabel:Show()
        ring:SetCountdown(0, 1, "")
        check:Show()
        line1:SetText("You have arrived")
        line2:SetText(arrivedName or "")
        arriveTime:SetText(""); arriveLabel:SetText("")
        clearView()
        view.line1, view.line2, view.arrived = "You have arrived", arrivedName, true
        return
    end
    local nStops = src and src.stops and #src.stops or 0
    local isMulti = nStops >= 2
    if isMulti and src.pausedAtStop and (src.stopIdx or 1) < nStops then
        local l1, l2, nText, col, idx, n = nextLegPreview(src, t)
        ring:SetColor(col)
        ring:SetCountdown(0, 1, "")
        check:Show()
        line1:SetText(l1)
        line2:SetText(l2)
        arriveTime:SetText(""); arriveLabel:SetText("")
        arriveTime:Hide(); arriveLabel:Hide()
        if nextBtn then nextBtn:Show() end
        setView(l1, l2, 0, 1, "", 0, "")
        view.stopIdx, view.stopCount, view.pausedAtStop, view.nextText = idx, n, true, nText
        return
    end
    check:Hide()
    if nextBtn then nextBtn:Hide() end
    arriveTime:Show(); arriveLabel:Show()
    if not src then return end
    if src.adHocFlight then
        local fl = liveFlight(t)
        if not fl then return end
        local l1 = fl.destName and ("Fly to " .. townOfName(fl.destName)) or "In flight"
        local l2 = fl.remaining and ("In flight · " .. mmss(fl.remaining) .. " left") or "In flight"
        ring:SetColor(C.teal)
        ring:SetCountdown(fl.remaining or 0, math.max(1, fl.totalSeconds or 1))
        line1:SetText(l1); line2:SetText(l2)
        arriveTime:SetText(K.Dur(fl.remaining or 0)); arriveLabel:SetText("arrive")
        setView(l1, l2, fl.remaining or 0, fl.totalSeconds or 1, ring.text:GetText(), ring.frac, arriveTime:GetText())
        view.adHocFlight = true
        return
    end
    if not (src.res and src.res.best) then
        local idx = isMulti and (src.stopIdx or 1) or nil
        local l1 = isMulti and string.format("%d/%d · %s", idx, nStops, destName(src)) or destName(src)
        local l2 = src._needsReplan and "Planning route…" or "No route"
        line1:SetText(l1); line2:SetText(l2)
        ring:SetColor(C.teal)
        ring:SetCountdown(0, 1, "")
        arriveTime:SetText(""); arriveLabel:SetText("")
        setView(l1, l2, 0, 1, "", 0, "")
        if isMulti then view.stopIdx, view.stopCount, view.pausedAtStop = idx, nStops, false end
        return
    end
    local it = src.res.best
    local a, b, left, total, col, arriveIn = PL.Describe(it, t, src)
    local idx
    if isMulti then
        idx = src.stopIdx or 1
        a = string.format("%d/%d · %s", idx, nStops, a)
    end
    line1:SetText(a); line2:SetText(b)
    ring:SetColor(col)
    ring:SetCountdown(left, total)
    arriveTime:SetText(K.Dur(arriveIn or (it.arrive - t))); arriveLabel:SetText("arrive")
    setView(a, b, left, total, ring.text:GetText(), ring.frac, arriveTime:GetText())
    if isMulti then view.stopIdx, view.stopCount, view.pausedAtStop = idx, nStops, false end
end

local function build()
    if frame then return end
    frame = CreateFrame("Frame", "TransitPill", UIParent)
    frame:SetFrameStrata("MEDIUM")
    frame:SetSize(W, H)
    K.Scale(frame)
    frame:EnableMouse(true)
    frame:Hide()
    K.Panel(frame, { pill = H, shadow = 0.45 })
    K.Draggable(frame, "pill")
    ring = K.Ring(frame, 34)
    ring:SetPoint("LEFT", frame, "LEFT", 8, 0)
    check = K.Icon(ring, "check", 16, C.teal)
    check:SetPoint("CENTER")
    check:Hide()
    -- the compass: a subtle round badge beside the ring with an arrow that turns to the target
    badge = K.Tex(frame, "circle", "ARTWORK", 1)
    badge:SetSize(28, 28)
    badge:SetPoint("LEFT", frame, "LEFT", 48, 0)
    K.Tint(badge, K.Mix(C.panel, C.white, 0.12), 1)
    badge:Hide()
    arrow = K.Icon(frame, "arrow", 22, C.text, 1, "OVERLAY")
    arrow:SetPoint("CENTER", badge, "CENTER", 0, 0)
    arrow:Hide()
    line1 = K.Text(frame, SIZE.body, C.text, "medium", { width = W - TEXT_LEFT - 120 })
    line1:SetPoint("TOPLEFT", frame, "TOPLEFT", TEXT_LEFT, -9)
    line2 = K.Text(frame, SIZE.small, C.text2, "regular", { width = W - TEXT_LEFT - 120 })
    line2:SetPoint("TOPLEFT", line1, "BOTTOMLEFT", 0, -3)
    chevron = K.Button(frame, nil, "ghost", { icon = "chevron-down", height = 28, onClick = function() toggleSheet(); updateChevron() end })
    chevron:SetWidth(28)
    chevron.fill:SetAlpha(0)
    chevron:SetPoint("RIGHT", frame, "RIGHT", -12, 0)
    divider = K.Solid(frame, "ARTWORK", C.white, A.divider)
    divider:SetSize(1, 26)
    divider:SetPoint("RIGHT", frame, "RIGHT", -104, 0)
    arriveTime = K.Text(frame, SIZE.body, C.text, "medium", { justify = "CENTER", width = 56 })
    arriveTime:SetPoint("CENTER", frame, "RIGHT", -72, 7)
    arriveLabel = K.Text(frame, SIZE.label, C.text2, "regular", { justify = "CENTER", width = 56 })
    arriveLabel:SetPoint("CENTER", frame, "RIGHT", -72, -8)
    nextBtn = K.Button(frame, "Next ->", "primary", { height = 28, onClick = function(_, btn)
        if not btn or btn == "LeftButton" or btn == "LeftButtonUp" then Nav.NextStop() end
    end })
    nextBtn:SetWidth(56)
    nextBtn:SetPoint("CENTER", frame, "RIGHT", -72, 0)
    nextBtn:Hide()
    closeBtn = CreateFrame("Button", nil, frame)
    closeBtn:SetSize(20, 20)
    closeBtn:SetPoint("CENTER", frame, "TOPLEFT", 10, -4)
    local cb = K.Tex(closeBtn, "circle", "ARTWORK", 0); cb:SetAllPoints(); K.Tint(cb, K.Mix(C.panel, C.white, 0.14), 1)
    local ci = K.Icon(closeBtn, "close", 12, C.text); ci:SetPoint("CENTER")
    closeBtn:SetAlpha(0)
    closeBtn:SetScript("OnClick", function() if src and (src.demo or src.adHocFlight) then PL.Hide() else Nav.Stop() end end)
    local acc, hovered = 0, false
    local function step(dt)
        local over = (frame.IsMouseOver and frame:IsMouseOver(8, -8, -8, 8)) and true or false
        if over ~= hovered then
            hovered = over
            K.Tween(closeBtn, "a", nil, over and 1 or 0, K.MOTION.hover, function(v) closeBtn:SetAlpha(v) end)
        end
        aim()
        acc = acc + (dt or 0)
        if acc < 0.1 then return end
        acc = 0
        if arrivedAt and now() - arrivedAt >= ARRIVED_FOR then
            arrivedAt = nil
            src = nil
            hideArrow()
            K.FadeOut(frame)
            return
        end
        paint()
    end
    frame:SetScript("OnUpdate", function(_, dt)
        if not frame:IsShown() then return end
        local ok, err = pcall(step, dt)
        if not ok and WS.failures and not WS.failures["Pill.OnUpdate"] then WS.failures["Pill.OnUpdate"] = tostring(err) end
    end)
end

function PL.Show(trip)
    build()
    src, arrivedAt = trip, nil
    if not frame:IsShown() or frame.__closing then
        K.Place(frame, "pill", { "TOP", UIParent, "TOP", 0, -64 })
        paint(true)
        K.FadeIn(frame)
    else
        paint(true)
    end
end
function PL.Hide()
    if frame then
        src = nil; arrivedAt = nil
        clearView()
        kDirty = true
        aimOK = false
        hideArrow()
        if nextBtn then nextBtn:Hide() end
        K.FadeOut(frame)
    end
end
function PL.Arrived(name)
    build()
    local first = arrivedAt == nil
    arrivedAt, arrivedName = now(), name
    if not frame:IsShown() or frame.__closing then K.Place(frame, "pill", { "TOP", UIParent, "TOP", 0, -64 }); K.FadeIn(frame) end
    paint(true)
    if first then cue(arrivedSound()) end
end
function PL.IsShown() return frame ~= nil and frame:IsShown() and not frame.__closing end
function PL.NextButton() build(); return nextBtn end
function PL.CloseButton() build(); return closeBtn end      -- tests: the hover close (x)
function PL.ExpandButton() build(); return chevron end      -- tests: the chevron that toggles the route sheet
function PL.Frame() return frame end   -- UI/Alerts.lua stacks its toasts under it
function PL.State()
    local o = {}
    for k, v in pairs(view) do o[k] = v end
    o.shown = PL.IsShown()
    return o
end
-- tests: the compass arrow (angle in radians, counter-clockwise from straight up)
function PL.Arrow()
    return { shown = arrowShown, angle = lastAngle, lookahead = usedLookahead, targetX = arrowTx, targetY = arrowTy }
end
function PL.Paint() paint(true) end
-- gallery: follow a canned view
function PL.Demo(v, point, rel, relPoint, x, y)
    build()
    src, arrivedAt = { demo = true, dest = { name = v.title }, res = { best = RS.Itineraries(v)[v.sel or 1] } }, nil
    if point then frame.__anchor = { point, rel, relPoint, x, y }; frame:ClearAllPoints(); frame:SetPoint(point, rel, relPoint, x, y)
    else K.Place(frame, "pill", { "TOP", UIParent, "TOP", 0, -64 }) end
    paint(true)
    K.FadeIn(frame)
end

-- an unplanned flight (no trip): an ad-hoc pill with the live countdown; gone on landing
local function onFlight(fev, fl)
    if fev == "takeoff" then
        if Nav.Trip() or Nav.Settings().adHocFlightPill == false then return end
        PL.Show({ adHocFlight = true, dest = { name = fl and fl.destName or "" } })
    elseif fev == "land" then
        if src and src.adHocFlight then PL.Hide() end
    end
end
PL.OnFlight = onFlight

Nav.On(function(ev, trip, extra)
    if ev == "flight" then onFlight(trip, extra)
    elseif ev == "start" then PL.Show(trip)
    elseif ev == "replan" or ev == "replan_failed" or ev == "polys" or ev == "pause" or ev == "step" or ev == "refresh" then
        if src == trip then paint(true) elseif not src and trip == Nav.Trip() then PL.Show(trip) end
    elseif ev == "stop" then if src == trip then PL.Hide() end
    elseif ev == "arrived" then PL.Arrived(trip.dest and trip.dest.name) end
end)
