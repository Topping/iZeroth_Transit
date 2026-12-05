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
local K, Nav, State, Spirit, RS = WS.Kit, WS.Nav, WS.State, WS.Spirit, WS.RouteSheet
local C, A, SIZE = K.C, K.A, K.SIZE
local floor = math.floor

local W, H, ARRIVED_FOR = 380, 50, 4
local frame, ring, line1, line2, arriveTime, arriveLabel, divider, chevron, closeBtn, check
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

-- what to say for leg l at time t -> line1, line2, ring remaining, ring total, ring colour
function PL.Describe(it, t, trip)
    local l, nxt = Nav.CurrentLeg(it, t)
    if not l then return "Almost there", destName(trip), 0, 1, C.teal end
    local m, town, M = l.mode, RS.TownOf(l.to), RS.MODE[l.mode]
    local dur = math.max(1, l.arrive - l.depart)
    if m == "walk" or m == "ride" then
        local yards = l.yards and l.yards * math.max(0, l.arrive - t) / dur or 0
        if trip and trip.res and trip.res.best and trip.res.best.legs[1] == l and Spirit.IsActive() and Spirit.remaining then yards = Spirit.remaining end
        local second = (m == "ride" and "Ride " or "Run ") .. RS.Yards(yards) .. " yd"
        if nxt and RS.TRANSPORT[nxt.mode] then
            second = second .. " · " .. (nxt.tight and "tight" or (spare(nxt.wait or 0) .. " to spare"))
        end
        return "Head to " .. RS.PlaceName(l.to, nxt), second, l.arrive - t, dur, C.teal
    elseif RS.TRANSPORT[m] then
        local dep = l.depart + (l.wait or 0)
        local word = ({ zeppelin = "tower", boat = "dock", tram = "platform" })[m]
        if t < dep then
            local s = l.estimatedWait and ("about " .. K.Dur(dep - t)) or (spare(dep - t) .. " to spare")
            if l.tight then s = "tight · " .. spare(dep - t) end
            return M .. " to " .. town, "Board at the " .. word .. " · " .. s, dep - t, math.max(1, l.wait or 1), l.tight and C.amber or C.teal
        end
        return M .. " to " .. town, "On board · " .. K.Dur(l.arrive - t) .. " to go", l.arrive - t, math.max(1, l.arrive - dep), C.teal
    elseif m == "fly" then
        local onTaxi = select(2, WS.Quiet("UnitOnTaxi", UnitOnTaxi, "player"))
        return "Fly to " .. town, (onTaxi == true) and "In flight" or "Talk to the flight master", l.arrive - t, dur, C.teal
    elseif m == "hearth" or m == "teleport" then
        local ready = l.depart + (l.wait or 0)
        local first = m == "hearth" and "Use your hearthstone" or ("Cast " .. RS.LegText(l))
        if t < ready then return first, "Ready in " .. K.Dur(ready - t), ready - t, math.max(1, l.wait), C.teal end
        return first, "To " .. town, l.arrive - t, dur, C.teal
    elseif m == "portal" then
        return "Take the portal", "To " .. town, l.arrive - t, dur, C.teal
    end
    return m, town, l.arrive - t, dur, C.teal
end


local function paint()
    if not frame then return end
    local t = State.Now()
    if arrivedAt then
        ring:SetCountdown(0, 1, "")
        check:Show()
        line1:SetText("You have arrived")
        line2:SetText(arrivedName or "")
        arriveTime:SetText(""); arriveLabel:SetText("")
        view = { line1 = "You have arrived", line2 = arrivedName, arrived = true }
        return
    end
    check:Hide()
    if not (src and src.res and src.res.best) then return end
    local it = src.res.best
    local a, b, left, total, col = PL.Describe(it, t, src)
    line1:SetText(a); line2:SetText(b)
    ring:SetColor(col)
    ring:SetCountdown(left, total)
    arriveTime:SetText(K.Dur(it.arrive - t)); arriveLabel:SetText("arrive")
    view = { line1 = a, line2 = b, ringLeft = left, ringTotal = total, ringText = ring.text:GetText(), frac = ring.frac, arrive = arriveTime:GetText() }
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
    chevron = K.Button(frame, nil, "ghost", { icon = "chevron-down", height = 28, onClick = function() RS.ShowTrip() end })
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
    closeBtn = CreateFrame("Button", nil, frame)
    closeBtn:SetSize(20, 20)
    closeBtn:SetPoint("CENTER", frame, "TOPLEFT", 10, -4)
    local cb = K.Tex(closeBtn, "circle", "ARTWORK", 0); cb:SetAllPoints(); K.Tint(cb, K.Mix(C.panel, C.white, 0.14), 1)
    local ci = K.Icon(closeBtn, "close", 12, C.text); ci:SetPoint("CENTER")
    closeBtn:SetAlpha(0)
    closeBtn:SetScript("OnClick", function() if src and src.demo then PL.Hide() else Nav.Stop() end end)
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
function PL.Hide() if frame then src = nil; arrivedAt = nil; K.FadeOut(frame) end end
function PL.Arrived(name)
    build()
    arrivedAt, arrivedName = now(), name
    if not frame:IsShown() or frame.__closing then K.Place(frame, "pill", { "TOP", UIParent, "TOP", 0, -64 }); K.FadeIn(frame) end
    paint()
end
function PL.IsShown() return frame ~= nil and frame:IsShown() and not frame.__closing end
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

Nav.On(function(ev, trip)
    if ev == "start" then PL.Show(trip)
    elseif ev == "replan" then if src == trip then paint() end
    elseif ev == "stop" then if src == trip then PL.Hide() end
    elseif ev == "arrived" then PL.Arrived(trip.dest and trip.dest.name) end
end)
