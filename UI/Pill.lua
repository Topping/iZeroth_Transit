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

local W, H, ARRIVED_FOR = 380, 50, 4
local frame, ring, line1, line2, arriveTime, arriveLabel, divider, chevron, closeBtn, check, nextBtn
local src            -- what the pill shows: a trip (Nav.Trip()) or the gallery's canned one
local arrivedAt, arrivedName
local view = {}      -- the last painted state (tests)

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
        if trip and trip.res and trip.res.best and trip.res.best.legs[1] == l and Spirit.IsActive() and Spirit.remaining then yards = Spirit.remaining end
        local second = (m == "ride" and "Ride " or "Run ") .. Copy.Yards(yards) .. " yd"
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

local function updateChevron()
    if not (chevron and chevron.icon) then return end
    K.SetIcon(chevron.icon, sheetVisible() and "chevron-up" or "chevron-down")
end

local function paint()
    if not frame then return end
    updateChevron()
    local t = State.Now()
    if arrivedAt then
        if nextBtn then nextBtn:Hide() end
        arriveTime:Show(); arriveLabel:Show()
        ring:SetCountdown(0, 1, "")
        check:Show()
        line1:SetText("You have arrived")
        line2:SetText(arrivedName or "")
        arriveTime:SetText(""); arriveLabel:SetText("")
        view = { line1 = "You have arrived", line2 = arrivedName, arrived = true }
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
        view = {
            line1 = l1,
            line2 = l2,
            ringLeft = 0,
            ringTotal = 1,
            ringText = "",
            frac = 0,
            arrive = "",
            stopIdx = idx,
            stopCount = n,
            pausedAtStop = true,
            nextText = nText,
        }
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
        view = { line1 = l1, line2 = l2, ringLeft = fl.remaining or 0, ringTotal = fl.totalSeconds or 1, ringText = ring.text:GetText(),
            frac = ring.frac, arrive = arriveTime:GetText(), adHocFlight = true }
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
        view = { line1 = l1, line2 = l2, ringLeft = 0, ringTotal = 1, ringText = "", frac = 0, arrive = "" }
        if isMulti then
            view.stopIdx = idx
            view.stopCount = nStops
            view.pausedAtStop = false
        end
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
    view = { line1 = a, line2 = b, ringLeft = left, ringTotal = total, ringText = ring.text:GetText(), frac = ring.frac, arrive = arriveTime:GetText() }
    if isMulti then
        view.stopIdx = idx
        view.stopCount = nStops
        view.pausedAtStop = false
    end
end

local function build()
    if frame then return end
    frame = CreateFrame("Frame", "TransitPill", UIParent)
    frame:SetFrameStrata("MEDIUM")
    frame:SetSize(W, H)
    frame:EnableMouse(true)
    frame:Hide()
    K.Panel(frame, { pill = H, shadow = 0.45 })
    K.Draggable(frame, "pill")
    ring = K.Ring(frame, 34)
    ring:SetPoint("LEFT", frame, "LEFT", 8, 0)
    check = K.Icon(ring, "check", 16, C.teal)
    check:SetPoint("CENTER")
    check:Hide()
    line1 = K.Text(frame, SIZE.body, C.text, "medium", { width = W - 52 - 120 })
    line1:SetPoint("TOPLEFT", frame, "TOPLEFT", 52, -9)
    line2 = K.Text(frame, SIZE.small, C.text2, "regular", { width = W - 52 - 120 })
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
    frame:SetScript("OnUpdate", function(_, dt)
        local over = (frame.IsMouseOver and frame:IsMouseOver(8, -8, -8, 8)) and true or false
        if over ~= hovered then
            hovered = over
            K.Tween(closeBtn, "a", nil, over and 1 or 0, K.MOTION.hover, function(v) closeBtn:SetAlpha(v) end)
        end
        acc = acc + (dt or 0)
        if acc < 0.1 then return end
        acc = 0
        if arrivedAt and now() - arrivedAt >= ARRIVED_FOR then
            arrivedAt = nil
            src = nil
            K.FadeOut(frame)
            return
        end
        paint()
    end)
end

function PL.Show(trip)
    build()
    src, arrivedAt = trip, nil
    if not frame:IsShown() or frame.__closing then
        K.Place(frame, "pill", { "TOP", UIParent, "TOP", 0, -64 })
        paint()
        K.FadeIn(frame)
    else
        paint()
    end
end
function PL.Hide() if frame then src = nil; arrivedAt = nil; view = {}; if nextBtn then nextBtn:Hide() end; K.FadeOut(frame) end end
function PL.Arrived(name)
    build()
    arrivedAt, arrivedName = now(), name
    if not frame:IsShown() or frame.__closing then K.Place(frame, "pill", { "TOP", UIParent, "TOP", 0, -64 }); K.FadeIn(frame) end
    paint()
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
function PL.Paint() paint() end
-- gallery: follow a canned view
function PL.Demo(v, point, rel, relPoint, x, y)
    build()
    src, arrivedAt = { demo = true, dest = { name = v.title }, res = { best = RS.Itineraries(v)[v.sel or 1] } }, nil
    if point then frame.__anchor = { point, rel, relPoint, x, y }; frame:ClearAllPoints(); frame:SetPoint(point, rel, relPoint, x, y)
    else K.Place(frame, "pill", { "TOP", UIParent, "TOP", 0, -64 }) end
    paint()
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
        if src == trip then paint() elseif not src and trip == Nav.Trip() then PL.Show(trip) end
    elseif ev == "stop" then if src == trip then PL.Hide() end
    elseif ev == "arrived" then PL.Arrived(trip.dest and trip.dest.name) end
end)
