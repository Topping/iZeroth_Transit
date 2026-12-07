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
local ACTIVE_RESERVE = 180
local hooked, overlay, button
local lines, dots, pins = {}, {}, {}
local sig = ""
M.stats = { lines = 0, dots = 0, pins = 0, map = nil }

local function wm() return (type(WorldMapFrame) == "table") and WorldMapFrame or nil end
local function mapID()
    local f = wm()
    if not f then return nil end
    local ok, id = Quiet("WorldMapFrame:GetMapID", f.GetMapID, f)
    return ok and Num(id) or nil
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
local R = { nl = 0, nd = 0, s = 1, thick = 3, dashLen = 9, gapLen = 6 }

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

-- pts: flat { x1, y1, x2, y2, ... } in overlay pixels
local function polyline(pts, dashed, alpha, stroke, cap)
    local dashLen, gapLen = R.dashLen, R.gapLen
    local phase = 0                        -- distance into the current dash+gap period
    for i = 1, #pts - 3, 2 do
        local x1, y1, x2, y2 = pts[i], pts[i + 1], pts[i + 2], pts[i + 3]
        local len = sqrt((x2 - x1) ^ 2 + (y2 - y1) ^ 2)
        if not dashed then seg(x1, y1, x2, y2, alpha, stroke, cap)
        elseif len > 0 then
            local at = 0
            while at < len do
                local inDash = phase < dashLen
                local step = math.min(len - at, inDash and (dashLen - phase) or (dashLen + gapLen - phase))
                if inDash then
                    local f0, f1 = at / len, (at + step) / len
                    seg(x1 + (x2 - x1) * f0, y1 + (y2 - y1) * f0, x1 + (x2 - x1) * f1, y1 + (y2 - y1) * f1, alpha, stroke, cap)
                end
                at = at + step
                phase = (phase + step) % (dashLen + gapLen)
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

function M.Redraw()
    if not overlay then return end
    for _, l in ipairs(lines) do if l then l:Hide() end end
    for _, d in ipairs(dots) do d:Hide() end
    for _, p in pairs(pins) do p:Hide() end
    M.stats.lines, M.stats.dots, M.stats.pins = 0, 0, 0
    local trip = Nav.Trip()
    local f = wm()
    if not (trip and f and f:IsShown()) then return end
    local id = mapID()
    local c = id and Cat.MapCorners(id)
    local W, H = overlay:GetWidth(), overlay:GetHeight()
    if not (c and Num(W) and Num(H) and W > 0 and H > 0) then return end
    M.stats.map = id
    local okS, es = Quiet("overlay GetEffectiveScale", overlay.GetEffectiveScale, overlay)
    local s = (okS and Num(es) or 1) / (UIParent:GetEffectiveScale() or 1)
    if s <= 0 then s = 1 end
    R.s, R.thick, R.dashLen, R.gapLen, R.nl, R.nd = s, 3 / s, 9 / s, 6 / s, 0, 0
    local thick = R.thick
    local strokes = RG.Strokes(trip, c, { maxLines = MAX_LINES, reserve = ACTIVE_RESERVE, sx = W, sy = H, minStepSq = (1.5 / s) ^ 2 })
    if not strokes.multi then
        for i = 1, strokes.n do
            local k = strokes[i]
            polyline(k.pts, k.ground, nil, nil, k.cap)
        end
        for _, m in ipairs(strokes.marks) do dot(m[1], m[2], 7) end
        local last = strokes.last
        if last then
            dot(last[1], last[2], 18, 0.25)
            dot(last[1], last[2], 9)
        end
        M.stats.lines, M.stats.dots = R.nl, R.nd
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
        polyline(k.pts, k.ground, r[1], thick * r[2], k.cap)
    end
    for _, m in ipairs(strokes.marks) do
        if not m.jump then dot(m[1], m[2], 6, ROLE[m.role][1], dotCap) end
    end
    M.stats.lines, M.stats.dots, M.stats.pins = R.nl, R.nd + np, np
end

local function signature()
    local trip = Nav.Trip()
    local f = wm()
    local W, H = overlay:GetWidth() or 0, overlay:GetHeight() or 0
    local _, es = Quiet("overlay GetEffectiveScale", overlay.GetEffectiveScale, overlay)
    return table.concat({
        tostring(f and f:IsShown()),
        tostring(mapID()), floor(W), floor(H), string.format("%.3f", Num(es) or 1),
        tostring(trip), tostring(trip and trip.res), tostring(trip and trip.polys),
        tostring(trip and trip._rev), tostring(trip and trip.stopIdx),
        tostring(trip and trip.pausedAtStop),
        tostring(trip and trip.stops and #trip.stops),
        tostring(trip and trip.polysByStop),
    }, "|")
end

-------------------------------------------------------------------------------
--  Alt+click and the Directions button
-------------------------------------------------------------------------------
local function onMapClick(sc, btn)
    if btn ~= "LeftButton" then return end
    local okA, alt = Quiet("IsAltKeyDown", IsAltKeyDown)
    if not (okA and alt == true) then return end
    local okC, x, y = Quiet("GetNormalizedCursorPosition", sc.GetNormalizedCursorPosition, sc)
    local id = mapID()
    if not (okC and Num(x) and Num(y) and id and CreateVector2D) then return end
    local okW, cont, world = Quiet("GetWorldPosFromMapPos", C_Map.GetWorldPosFromMapPos, id, CreateVector2D(x, y))
    if not (okW and Num(cont) and world and Num(world.x)) then return end
    local entry = { key = string.format("pt:%d:%d:%d", cont, floor(world.x), floor(world.y)), name = "Map point", zone = Cat.ZoneName(cont, world.x, world.y),
        kind = "Map point", icon = "pin", map = cont, x = world.x, y = world.y, transient = true }
    M.lastClick = entry
    local shift = false
    if type(IsShiftKeyDown) == "function" then
        local okS, s = Quiet("IsShiftKeyDown", IsShiftKeyDown)
        shift = okS and s == true
    end
    if shift and WS.RouteSheet and type(WS.RouteSheet.AddStop) == "function" then
        WS.RouteSheet.AddStop(entry, nil)
    else
        WS.RouteSheet.PlanTo(entry, nil)
    end
end
M.OnMapClick = onMapClick

function M.Hook()
    local f = wm()
    if hooked or not f then return hooked end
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
        local acc = 0
        overlay:SetScript("OnUpdate", function(_, dt)
            acc = acc + (dt or 0)
            if acc < 0.2 then return end
            acc = 0
            local s = signature()
            if s ~= sig then sig = s; M.Redraw() end
        end)
    end
    if type(hooksecurefunc) == "function" and type(f.OnMapChanged) == "function" then
        Quiet("hooksecurefunc OnMapChanged", hooksecurefunc, f, "OnMapChanged", function() sig = ""; M.Redraw() end)
    end
    -- Directions
    button = CreateFrame("Button", nil, sc)
    button:SetSize(108, 26)
    button:SetPoint("BOTTOMRIGHT", sc, "BOTTOMRIGHT", -10, 10)
    local okL, lvl = Quiet("ScrollContainer GetFrameLevel", sc.GetFrameLevel, sc)
    if okL and Num(lvl) then Quiet("button SetFrameLevel", button.SetFrameLevel, button, lvl + 60) end
    local edge = K.PillShape(button, 26, "BACKGROUND", 0)
    local e = K.Mix(C.panel, C.white, K.A.border)
    edge:SetVertexColor(e[1], e[2], e[3], K.A.panel)
    local fill = K.PillShape(button, 26, "BACKGROUND", 1, button, 1)
    fill:SetVertexColor(C.panel[1], C.panel[2], C.panel[3], 1)
    local hl = K.PillShape(button, 26, "BACKGROUND", 2)
    hl:SetVertexColor(1, 1, 1, 1)
    K.Hover(button, hl, 0, 0.06)
    local ic = K.Icon(button, "spirit", 14, C.teal)
    ic:SetPoint("LEFT", button, "LEFT", 11, 0)
    local tx = K.Text(button, K.SIZE.small, C.text, "medium")
    tx:SetPoint("LEFT", ic, "RIGHT", 6, 0)
    tx:SetText("Directions")
    button:SetWidth(floor(K.TextWidth(tx, K.SIZE.small) + 11 + 14 + 6 + 12 + 0.5))
    button:SetScript("OnClick", function() WS.Palette.Open() end)
    button:SetScript("OnEnter", function(self)
        if GameTooltip and GameTooltip.SetOwner then
            GameTooltip:SetOwner(self, "ANCHOR_TOP")
            GameTooltip:AddLine("Directions")
            GameTooltip:AddLine("Alt+click the map for a route to that point", 0.55, 0.58, 0.62)
            GameTooltip:Show()
        end
    end)
    button:SetScript("OnLeave", function() if GameTooltip and GameTooltip.Hide then GameTooltip:Hide() end end)
    return true
end
function M.IsHooked() return hooked end
function M.Button() return button end
function M.State()
    return { hooked = hooked and true or false, lines = M.stats.lines, dots = M.stats.dots, pins = M.stats.pins, map = M.stats.map }
end

Nav.On(function(ev)
    if ev == "start" or ev == "replan" or ev == "polys" or ev == "stop" or ev == "arrived"
        or ev == "pause" or ev == "step" or ev == "refresh" then
        sig = ""; M.Redraw()
    end
end)
local ev = CreateFrame("Frame")
ev:RegisterEvent("PLAYER_LOGIN")
ev:RegisterEvent("ADDON_LOADED")
ev:SetScript("OnEvent", function(_, e, name)
    if e == "PLAYER_LOGIN" or name == "Blizzard_WorldMap" then
        local ok, err = pcall(M.Hook)
        if not ok then WS.failures["world map hook"] = tostring(err) end
    end
end)
