-------------------------------------------------------------------------------
--  Transit UI/MapLayer.lua - the world map: Alt+click plans to that point
--  (ScrollContainer:HookScript, Blizzard's handlers stay), a "Directions" pill
--  that opens the search, and the trip drawn as a teal line (dashed on foot,
--  solid on vehicles) with a dot per stop, on a plain frame laid over the map
--  canvas and redrawn on map, zoom and route changes.
--  WorldMapFrame, ScrollContainer, GetCanvas, GetMapID, OnMapChanged and
--  GetNormalizedCursorPosition are Blizzard UI code (not in the API docs):
--  every use is guarded, and nothing here is verified in game yet.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local M = {}
WS.MapLayer = M
local K, Nav, Cat, RG = WS.Kit, WS.Nav, WS.Catalog, WS.RouteGeometry
local C = K.C
local Quiet, Num = WS.Quiet, WS.Num
local sqrt, floor = math.sqrt, math.floor

local MAX_LINES, MAX_DOTS = 600, 40
local MAX_VESSELS = 12
local EDGE = 64                       -- strokes are clipped this far (px) outside the canvas before dashing
local ACTIVE_RESERVE = 180
local hooked, overlay, button, pinButton, pendingHook
local lines, dots, pins = {}, {}, {}
local shownLines, shownDots, shownPins = 0, 0, 0   -- high-water marks: only 1..shown are ever hidden again
local preview                                       -- { dest, res, which, polys, stops } shown before Start
local vesselPool
M.stats = { lines = 0, dots = 0, pins = 0, map = nil }

local function wm() return (type(WorldMapFrame) == "table") and WorldMapFrame or nil end
local function mapID()
    local f = wm()
    if not f then return nil end
    local ok, id = Quiet("WorldMapFrame:GetMapID", f.GetMapID, f)
    return ok and Num(id) or nil
end

-- the trip drawn: the itinerary being previewed in the route sheet, else the followed trip
local function drawTrip()
    if preview then
        local t = RG.PreviewTrip(preview)
        if t then return t end
    end
    return Nav.Trip()
end

-------------------------------------------------------------------------------
--  Vessels: pooled markers of the live boats and zeppelins (shared with UI/PhoneMap.lua)
-------------------------------------------------------------------------------
local function mmss(sec)
    sec = Num(sec) or 0
    if sec < 0 then sec = 0 end
    sec = floor(sec + 0.5)
    return string.format("%d:%02d", floor(sec / 60), sec % 60)
end
local function showVesselTip(b)
    if not (GameTooltip and GameTooltip.SetOwner) then return end
    GameTooltip:SetOwner(b, "ANCHOR_RIGHT")
    GameTooltip:AddLine(b.vname or "Vessel")
    local status = b.vdocked and ("Docked \194\183 departs in " .. mmss(b.vdeparts))
        or ("In transit \194\183 next dock departs in " .. mmss(b.vdeparts))
    GameTooltip:AddLine(status, 0.55, 0.58, 0.62)
    if b.vcal then GameTooltip:AddLine("Live synced", C.teal[1], C.teal[2], C.teal[3])
    else GameTooltip:AddLine("Schedule estimate", C.amber[1], C.amber[2], C.amber[3]) end
    GameTooltip:AddLine("Click for departures", 0.55, 0.58, 0.62)
    GameTooltip:Show()
end

-- NewVesselPool(parent): up to MAX_VESSELS markers on `parent`. pool:Update(list, project, s)
-- places each vessel of LiveVessels at project(x, y) -> px, py (TOPLEFT offsets), scaled 1/s.
function M.NewVesselPool(parent)
    local pool, items, shown = {}, {}, 0
    local function marker(i)
        local b = items[i]
        if b then return b end
        b = CreateFrame("Button", nil, parent)
        b:SetSize(18, 18)
        local okL, lvl = Quiet("vessel parent GetFrameLevel", parent.GetFrameLevel, parent)
        if okL and Num(lvl) then Quiet("vessel SetFrameLevel", b.SetFrameLevel, b, lvl + 6) end
        b.bg = K.Tex(b, "circle", "ARTWORK", 1)
        b.bg:SetAllPoints()
        b.bg:SetVertexColor(0.05, 0.06, 0.08, 0.85)
        b.icon = K.Icon(b, "boat", 12, C.teal, 1, "OVERLAY")
        b.icon:SetPoint("CENTER")
        b:SetScript("OnEnter", showVesselTip)
        b:SetScript("OnLeave", function() if GameTooltip and GameTooltip.Hide then GameTooltip:Hide() end end)
        b:SetScript("OnClick", function()
            if WS.UI and type(WS.UI.OpenDepartures) == "function" then WS.UI.OpenDepartures() end
        end)
        items[i] = b
        return b
    end
    local function hideMarker(b)
        if not b then return end
        if GameTooltip and GameTooltip.IsOwned and GameTooltip:IsOwned(b) and GameTooltip.Hide then GameTooltip:Hide() end
        b:Hide()
    end
    function pool:Update(list, project, s)
        local n = 0
        s = s or 1
        for i = 1, list and #list or 0 do
            if n >= MAX_VESSELS then break end
            local v = list[i]
            local x, y = project(v.x, v.y)
            if x and y then
                n = n + 1
                local b = marker(n)
                local icon = (v.mode == "zeppelin" or v.mode == "tram") and v.mode or "boat"
                if b.vmode ~= icon then b.vmode = icon; K.SetIcon(b.icon, icon) end
                b.vname = v.vessel or v.label
                b.vdocked, b.vdeparts, b.vcal = v.docked, v.departsIn, v.calibrated
                local col = v.calibrated and C.teal or C.amber
                K.Tint(b.icon, col, v.calibrated and 1 or 0.85)
                b:SetSize(18 / s, 18 / s)
                b.icon:SetSize(12 / s, 12 / s)
                b:ClearAllPoints()
                b:SetPoint("CENTER", parent, "TOPLEFT", x, -y)
                b:Show()
                if GameTooltip and GameTooltip.IsOwned and GameTooltip:IsOwned(b) then showVesselTip(b) end
            end
        end
        for i = n + 1, shown do hideMarker(items[i]) end
        shown = n
        return n
    end
    function pool:Hide() for i = 1, shown do hideMarker(items[i]) end; shown = 0 end
    function pool:Count() return shown end
    function pool:Item(i) return items[i] end
    return pool
end

-- live vessels of continent cont now -> list (or nil without the clock)
function M.LiveVessels(cont)
    local C2 = WS.Clock
    if not (C2 and C2.LiveVessels and cont) then return nil end
    local ok, list = pcall(C2.LiveVessels, WS.State.Now(), cont)
    return ok and type(list) == "table" and list or nil
end

-------------------------------------------------------------------------------
--  Drawing
-------------------------------------------------------------------------------
local function lineAt(i)
    local l = lines[i]
    if l == nil then
        local ok, obj = Quiet("CreateLine", overlay.CreateLine, overlay, nil, "OVERLAY")
        l = (ok and obj) or false
        if l then l:SetColorTexture(C.teal[1], C.teal[2], C.teal[3], 1) end
        lines[i] = l
    end
    return l or nil
end
local function dotAt(i)
    local d = dots[i]
    if not d then d = K.Tex(overlay, "circle", "OVERLAY", 2); dots[i] = d end
    return d
end
local function pinAt(i)
    local p = pins[i]
    if not p then
        p = CreateFrame("Frame", nil, overlay)
        local okL, lvl = Quiet("overlay GetFrameLevel", overlay.GetFrameLevel, overlay)
        if okL and Num(lvl) then Quiet("pin SetFrameLevel", p.SetFrameLevel, p, lvl + 4) end
        p.glow = K.Tex(p, "glow", "ARTWORK", 1)
        p.glow:SetPoint("CENTER")
        p.ring = K.Tex(p, "circle", "ARTWORK", 2)
        p.ring:SetAllPoints()
        p.fill = K.Tex(p, "circle", "ARTWORK", 3)
        p.fill:SetPoint("CENTER")
        p.text = K.Text(p, K.SIZE.label, C.onTeal, "medium", { justify = "CENTER" })
        p.text:SetPoint("CENTER", p, "CENTER", 0, 0)
        pins[i] = p
    end
    return p
end

local ROLE = {   -- alpha, thickness factor of each stroke role
    single = { 0.95, 1 }, done = { 0.30, 0.85 }, next = { 0.55, 0.9 }, active = { 0.95, 1.15 },
}

-- per-redraw state the hoisted helpers read (no closures built per redraw)
local R = { nl = 0, nd = 0, s = 1, thick = 3, dashLen = 9, gapLen = 6, W = 0, H = 0 }

local function seg(x1, y1, x2, y2, alpha, stroke, cap)
    if R.nl >= (cap or MAX_LINES) then return end
    R.nl = R.nl + 1
    local l = lineAt(R.nl)
    if not l then return end
    l:SetStartPoint("TOPLEFT", overlay, x1, -y1)
    l:SetEndPoint("TOPLEFT", overlay, x2, -y2)
    l:SetThickness(stroke or R.thick)
    l:SetAlpha(alpha or 0.95)
    l:Show()
end

-- pts: flat { x1, y1, x2, y2, ... } in overlay pixels. Every segment is clipped to the canvas
-- (+EDGE) before it is drawn or dashed, so coordinates of any size end in a bounded loop.
local clipT, dashSeg = RG.ClipT, RG.DashSegment
local function emitDash(x1, y1, x2, y2, alpha, stroke, cap)     -- true: the line budget is spent
    seg(x1, y1, x2, y2, alpha, stroke, cap)
    return R.nl >= (cap or MAX_LINES)
end
local function polyline(pts, dashed, alpha, stroke, cap)
    local lim = cap or MAX_LINES
    local minX, minY, maxX, maxY = -EDGE, -EDGE, R.W + EDGE, R.H + EDGE
    local phase, stop = 0, false
    for i = 1, #pts - 3, 2 do
        if R.nl >= lim then return end
        local x1, y1, x2, y2 = pts[i], pts[i + 1], pts[i + 2], pts[i + 3]
        if dashed then
            phase, stop = dashSeg(x1, y1, x2, y2, phase, R.dashLen, R.gapLen, minX, minY, maxX, maxY, emitDash, alpha, stroke, cap)
            if stop then return end
        else
            local ta, tb = clipT(x1, y1, x2, y2, minX, minY, maxX, maxY)
            if ta then
                seg(x1 + (x2 - x1) * ta, y1 + (y2 - y1) * ta, x1 + (x2 - x1) * tb, y1 + (y2 - y1) * tb, alpha, stroke, cap)
            end
        end
    end
end

local function dot(x, y, size, alpha, cap)
    if R.nd >= (cap or MAX_DOTS) then return end
    R.nd = R.nd + 1
    local d = dotAt(R.nd)
    d:SetSize(size / R.s, size / R.s)
    d:ClearAllPoints()
    d:SetPoint("CENTER", overlay, "TOPLEFT", x, -y)
    K.Tint(d, C.teal, alpha or 1)
    d:Show()
end

-- hide what the last draw showed beyond this one's counts; remember this one's
local function settle(nl, nd, np)
    for i = nl + 1, shownLines do local l = lines[i]; if l then l:Hide() end end
    for i = nd + 1, shownDots do local d = dots[i]; if d then d:Hide() end end
    for i = np + 1, shownPins do local p = pins[i]; if p then p:Hide() end end
    shownLines, shownDots, shownPins = nl, nd, np
end

-- the dirty fields of the last draw (compared as scalars each 0.2 s: no table, no string built)
local dirty = { force = true }
local function isDirty()
    local trip = drawTrip()
    local f = wm()
    local shown = (f and f:IsShown()) and true or false
    local id = mapID()
    local W, H = floor(Num(overlay:GetWidth()) or 0), floor(Num(overlay:GetHeight()) or 0)
    local okS, es = pcall(overlay.GetEffectiveScale, overlay)
    es = floor((okS and Num(es) or 1) * 1000 + 0.5)
    local res, polys = trip and trip.res, trip and trip.polys
    local rev, idx, paused = trip and trip._rev, trip and trip.stopIdx, trip and trip.pausedAtStop
    local nst, pbs = trip and trip.stops and #trip.stops, trip and trip.polysByStop
    local d = dirty
    if d.force or d.shown ~= shown or d.id ~= id or d.W ~= W or d.H ~= H or d.es ~= es or d.trip ~= trip or d.res ~= res
        or d.polys ~= polys or d.rev ~= rev or d.idx ~= idx or d.paused ~= paused or d.nst ~= nst or d.pbs ~= pbs then
        d.force = false
        d.shown, d.id, d.W, d.H, d.es, d.trip, d.res, d.polys = shown, id, W, H, es, trip, res, polys
        d.rev, d.idx, d.paused, d.nst, d.pbs = rev, idx, paused, nst, pbs
        return true
    end
    return false
end

local function overlayScale()
    local okO, es = Quiet("overlay GetEffectiveScale", overlay.GetEffectiveScale, overlay)
    local okU, us = Quiet("UIParent GetEffectiveScale", UIParent.GetEffectiveScale, UIParent)
    us = (okU and Num(us) and us > 0) and us or 1
    local s = (okO and Num(es) or 1) / us
    return s > 0 and s or 1
end

function M.Redraw()
    if not overlay then return end
    M.stats.lines, M.stats.dots, M.stats.pins = 0, 0, 0
    local trip = drawTrip()
    local f = wm()
    if not (trip and f and f:IsShown()) then settle(0, 0, 0); isDirty(); return end
    local id = mapID()
    local c = id and Cat.MapCorners(id)
    local W, H = Num(overlay:GetWidth()) or 0, Num(overlay:GetHeight()) or 0
    if not (c and W > 0 and H > 0) then settle(0, 0, 0); isDirty(); return end
    M.stats.map = id
    local s = overlayScale()
    R.s, R.thick, R.dashLen, R.gapLen, R.nl, R.nd, R.W, R.H = s, 3 / s, 9 / s, 6 / s, 0, 0, W, H
    local thick = R.thick
    local strokes = RG.Strokes(trip, c, { maxLines = MAX_LINES, reserve = ACTIVE_RESERVE, sx = W, sy = H, minStepSq = (1.5 / s) ^ 2 })
    if not strokes.multi then
        for i = 1, strokes.n do
            local k = strokes[i]
            polyline(k.pts, k.ground or k.vessel, nil, nil, k.cap)
        end
        for _, m in ipairs(strokes.marks) do dot(m[1], m[2], 7) end
        local last = strokes.last
        if last then
            dot(last[1], last[2], 18, 0.25)
            dot(last[1], last[2], 9)
        end
        M.stats.lines, M.stats.dots = R.nl, R.nd
        settle(R.nl, R.nd, 0)
        isDirty()
        return
    end
    local np = 0
    for _, pin in ipairs(RG.Pins(trip, c, W, H)) do
        local x, y = pin[1], pin[2]
        if x >= -12 and x <= W + 12 and y >= -12 and y <= H + 12 then
            np = np + 1
            local p = pinAt(np)
            local sty = RG.PinStyle(pin.state)
            local sz = (pin.state == "active" and 20 or 18) / s
            p:SetSize(sz, sz)
            p.fill:SetSize(sz - 4 / s, sz - 4 / s)
            p.glow:SetSize(sz * 1.7, sz * 1.7)
            p.text:SetText(tostring(pin.k))
            if sty.glow then p.glow:Show(); K.Tint(p.glow, C.teal, 0.75) else p.glow:Hide() end
            K.Tint(p.ring, C[sty.ring], sty.ringA)
            K.Tint(p.fill, C[sty.fill], sty.fillA)
            K.Color(p.text, C[sty.text], 1)
            p:SetAlpha(sty.alpha)
            p:ClearAllPoints()
            p:SetPoint("CENTER", overlay, "TOPLEFT", x, -y)
            p:Show()
        end
    end
    local dotCap = MAX_DOTS - np
    if dotCap < 0 then dotCap = 0 end
    for i = 1, strokes.n do
        local k = strokes[i]
        local r = ROLE[k.role]
        polyline(k.pts, k.ground or k.vessel, r[1], thick * r[2], k.cap)
    end
    for _, m in ipairs(strokes.marks) do
        if not m.jump then dot(m[1], m[2], 6, ROLE[m.role][1], dotCap) end
    end
    M.stats.lines, M.stats.dots, M.stats.pins = R.nl, R.nd + np, np
    settle(R.nl, R.nd, np)
    isDirty()
end

-- the live boats and zeppelins of the shown continent (5 Hz while the map is up)
local vc, vW, vH
local function projectVessel(x, y)
    local u, v = RG.WorldToMap(vc, x, y)
    if not u or u < -0.02 or u > 1.02 or v < -0.02 or v > 1.02 then return nil end
    return u * vW, v * vH
end
local function updateVessels()
    if not vesselPool then return end
    local f = wm()
    local id = mapID()
    local c = (f and f:IsShown() and id) and Cat.MapCorners(id)
    local W, H = Num(overlay:GetWidth()) or 0, Num(overlay:GetHeight()) or 0
    if not (c and W > 0 and H > 0) then vesselPool:Hide(); return end
    local list = M.LiveVessels(c.cont)
    if not list then vesselPool:Hide(); return end
    vc, vW, vH = c, W, H
    vesselPool:Update(list, projectVessel, overlayScale())
end
M.UpdateVessels = updateVessels
function M.VesselCount() return vesselPool and vesselPool:Count() or 0 end
function M.VesselPool() return vesselPool end

-- preview = { dest, res, which, polys, stops } (nil clears): the itinerary drawn before Start
function M.SetPreview(p)
    preview = (type(p) == "table") and p or nil
    dirty.force = true
    M.Redraw()
end
function M.GetPreview() return preview end

-------------------------------------------------------------------------------
--  Alt+click and the Directions / Route to Pin buttons
-------------------------------------------------------------------------------
--  Alt+click plans to that point, Shift+Alt+click adds it as a stop,
--  Ctrl+Alt+click plans and starts following at once.
local function onMapClick(sc, btn)
    if btn ~= "LeftButton" then return end
    local alt, shift, ctrl = RG.Mods()
    if not alt then return end
    local okC, x, y = Quiet("GetNormalizedCursorPosition", sc.GetNormalizedCursorPosition, sc)
    local id = mapID()
    if not (okC and Num(x) and Num(y) and id and CreateVector2D) then return end
    local okW, cont, world = Quiet("GetWorldPosFromMapPos", C_Map.GetWorldPosFromMapPos, id, CreateVector2D(x, y))
    if not (okW and Num(cont) and world and Num(world.x)) then return end
    local entry = RG.PointEntry(cont, world.x, world.y, x, y)
    M.lastClick = entry
    RG.RouteTo(entry, shift, ctrl)
end
M.OnMapClick = onMapClick

-- the map pin the player placed -> a route to it (/transit pin)
function M.RouteToPin()
    local d, why = WS.Nav.PinDest()
    if not d then
        if WS.Print then WS.Print(why) end
        return false
    end
    local e = Cat.MapPin and Cat.MapPin()
    if e and WS.RouteSheet and WS.RouteSheet.PlanTo then WS.RouteSheet.PlanTo(e, nil); return true end
    return false
end

local function hasPin()
    if not (C_Map and type(C_Map.HasUserWaypoint) == "function") then return false end
    local ok, v = pcall(C_Map.HasUserWaypoint)
    return ok and v == true
end
-- the "Route to Pin" pill shows while a user waypoint exists
function M.UpdatePinButton()
    if pinButton then Quiet("pinButton SetShown", pinButton.SetShown, pinButton, hasPin()) end
end
function M.PinButton() return pinButton end

local function makePill(sc, icon, label, tip)
    local b = CreateFrame("Button", nil, sc)
    b:SetSize(108, 26)
    local okL, lvl = Quiet("ScrollContainer GetFrameLevel", sc.GetFrameLevel, sc)
    if okL and Num(lvl) then Quiet("button SetFrameLevel", b.SetFrameLevel, b, lvl + 60) end
    local edge = K.PillShape(b, 26, "BACKGROUND", 0)
    local e = K.Mix(C.panel, C.white, K.A.border)
    edge:SetVertexColor(e[1], e[2], e[3], K.A.panel)
    local fill = K.PillShape(b, 26, "BACKGROUND", 1, b, 1)
    fill:SetVertexColor(C.panel[1], C.panel[2], C.panel[3], 1)
    local hl = K.PillShape(b, 26, "BACKGROUND", 2)
    hl:SetVertexColor(1, 1, 1, 1)
    K.Hover(b, hl, 0, 0.06)
    local ic = K.Icon(b, icon, 14, C.teal)
    ic:SetPoint("LEFT", b, "LEFT", 11, 0)
    local tx = K.Text(b, K.SIZE.small, C.text, "medium")
    tx:SetPoint("LEFT", ic, "RIGHT", 6, 0)
    tx:SetText(label)
    b:SetWidth(floor(K.TextWidth(tx, K.SIZE.small) + 11 + 14 + 6 + 12 + 0.5))
    b:SetScript("OnEnter", function(self)
        if GameTooltip and GameTooltip.SetOwner then
            GameTooltip:SetOwner(self, "ANCHOR_TOP")
            GameTooltip:AddLine(label)
            for _, line in ipairs(tip) do GameTooltip:AddLine(line, 0.55, 0.58, 0.62) end
            GameTooltip:Show()
        end
    end)
    b:SetScript("OnLeave", function() if GameTooltip and GameTooltip.Hide then GameTooltip:Hide() end end)
    return b
end

function M.Hook()
    local f = wm()
    if hooked or not f then return hooked end
    -- Blizzard_WorldMap loaded mid-fight: build on PLAYER_REGEN_ENABLED (no taint, no protected-frame work)
    if type(InCombatLockdown) == "function" and InCombatLockdown() then pendingHook = true; return false end
    local sc = f.ScrollContainer
    local okC, canvas = Quiet("WorldMapFrame:GetCanvas", f.GetCanvas, f)
    if not okC or type(canvas) ~= "table" then canvas = sc and sc.Child end
    if type(sc) ~= "table" or type(sc.HookScript) ~= "function" then return false end
    hooked = true
    Quiet("ScrollContainer:HookScript", sc.HookScript, sc, "OnMouseUp", onMapClick)
    if type(canvas) == "table" then
        overlay = CreateFrame("Frame", nil, canvas)
        overlay:SetAllPoints(canvas)
        local okL, lvl = Quiet("canvas GetFrameLevel", canvas.GetFrameLevel, canvas)
        if okL and Num(lvl) then Quiet("overlay SetFrameLevel", overlay.SetFrameLevel, overlay, lvl + 50) end
        overlay:EnableMouse(false)
        vesselPool = M.NewVesselPool(overlay)
        local acc = 0
        local function tickOverlay()
            local wf = wm()
            if not (wf and wf:IsShown()) and not dirty.shown and not dirty.force then return end
            if isDirty() then M.Redraw() end
            updateVessels()
        end
        overlay:SetScript("OnUpdate", function(_, dt)
            acc = acc + (dt or 0)
            if acc < 0.2 then return end
            acc = 0
            local ok, err = pcall(tickOverlay)
            if not ok and WS.failures and not WS.failures["MapLayer OnUpdate"] then
                WS.failures["MapLayer OnUpdate"] = tostring(err)
            end
        end)
    end
    if type(hooksecurefunc) == "function" and type(f.OnMapChanged) == "function" then
        Quiet("hooksecurefunc OnMapChanged", hooksecurefunc, f, "OnMapChanged", function() dirty.force = true; M.Redraw(); updateVessels() end)
    end
    -- Directions, and Route to Pin beside it while a map pin is set
    button = makePill(sc, "spirit", "Directions", { "Alt+click the map for a route to that point", "Shift+Alt adds a stop, Ctrl+Alt starts at once" })
    button:SetPoint("BOTTOMRIGHT", sc, "BOTTOMRIGHT", -10, 10)
    button:SetScript("OnClick", function() WS.Palette.Open() end)
    pinButton = makePill(sc, "pin", "Route to Pin", { "Plan a route to your map pin" })
    pinButton:SetPoint("RIGHT", button, "LEFT", -6, 0)
    pinButton:SetScript("OnClick", function() M.RouteToPin() end)
    M.UpdatePinButton()
    return true
end
function M.IsHooked() return hooked end
function M.Button() return button end
function M.State()
    return { hooked = hooked and true or false, lines = M.stats.lines, dots = M.stats.dots, pins = M.stats.pins, map = M.stats.map,
        vessels = vesselPool and vesselPool:Count() or 0, preview = preview ~= nil, pinButton = pinButton and pinButton:IsShown() or false }
end

Nav.On(function(ev)
    if ev == "start" or ev == "stop" or ev == "arrived" then preview = nil end      -- Follow begins or ends: clear preview
    if ev == "start" or ev == "replan" or ev == "polys" or ev == "stop" or ev == "arrived"
        or ev == "pause" or ev == "step" or ev == "refresh" then
        dirty.force = true; M.Redraw()
    end
end)
local ev = CreateFrame("Frame")
ev:RegisterEvent("PLAYER_LOGIN")
ev:RegisterEvent("ADDON_LOADED")
ev:RegisterEvent("PLAYER_REGEN_ENABLED")
ev:RegisterEvent("USER_WAYPOINT_UPDATED")
ev:SetScript("OnEvent", function(_, e, name)
    if e == "USER_WAYPOINT_UPDATED" then M.UpdatePinButton(); return end
    if e == "PLAYER_REGEN_ENABLED" then
        if not pendingHook then return end
        pendingHook = nil
    elseif not (e == "PLAYER_LOGIN" or name == "Blizzard_WorldMap") then return end
    local ok, err = pcall(M.Hook)
    if not ok then WS.failures["world map hook"] = tostring(err) end
end)
