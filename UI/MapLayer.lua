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
local K, Nav, Cat = WS.Kit, WS.Nav, WS.Catalog
local C = K.C
local Quiet, Num = WS.Quiet, WS.Num
local sqrt, floor = math.sqrt, math.floor

local MAX_LINES, MAX_DOTS = 600, 40
local ACTIVE_RESERVE = 180
local GROUND = { walk = true, ride = true }
local JUMP = { hearth = true, teleport = true }
local hooked, overlay, button
local lines, dots, pins = {}, {}, {}
local sig = ""
M.stats = { lines = 0, dots = 0, pins = 0, map = nil }

local function sameDest(a, b)
    if a == b then return true end
    if not a or not b then return false end
    if a.key and b.key then return a.key == b.key end
    return a.map == b.map and a.x == b.x and a.y == b.y and a.name == b.name
end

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
    local thick, dashLen, gapLen = 3 / s, 9 / s, 6 / s
    local nl, nd = 0, 0
    local function proj(a, b) return (b - c.y0) / (c.y1 - c.y0) * W, (a - c.x0) / (c.x1 - c.x0) * H end
    local function seg(x1, y1, x2, y2, alpha, stroke, cap)
        if nl >= (cap or MAX_LINES) then return end
        nl = nl + 1
        local l = lineAt(nl)
        if not l then return end
        l:SetStartPoint("TOPLEFT", overlay, x1, -y1)
        l:SetEndPoint("TOPLEFT", overlay, x2, -y2)
        l:SetThickness(stroke or thick)
        l:SetAlpha(alpha or 0.95)
        l:Show()
    end
    local function polyline(pts, dashed, alpha, stroke, cap)
        local phase = 0                        -- distance into the current dash+gap period
        for i = 1, #pts - 1 do
            local x1, y1, x2, y2 = pts[i][1], pts[i][2], pts[i + 1][1], pts[i + 1][2]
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
        if nd >= (cap or MAX_DOTS) then return end
        nd = nd + 1
        local d = dotAt(nd)
        d:SetSize(size / s, size / s)
        d:ClearAllPoints()
        d:SetPoint("CENTER", overlay, "TOPLEFT", x, -y)
        K.Tint(d, C.teal, alpha or 1)
        d:Show()
    end
    local isMulti = trip.stops and type(trip.stops) == "table" and #trip.stops >= 2 and trip.multi and trip.multi.legs
    if not isMulti then
        if not (trip.res and trip.res.best) then return end
        local legs = trip.res.best.legs
        for i, l in ipairs(legs) do
            if l.from.map == c.cont and l.to.map == c.cont and not JUMP[l.mode] then
                local pts = {}
                local poly = trip.polys and trip.polys[i]
                if poly and #poly >= 2 then
                    for _, p in ipairs(poly) do local x, y = proj(p.x, p.y); pts[#pts + 1] = { x, y } end
                else
                    local ax, ay = proj(l.from.px or l.from.x, l.from.py or l.from.y)
                    local bx, by = proj(l.to.px or l.to.x, l.to.py or l.to.y)
                    pts = { { ax, ay }, { bx, by } }
                end
                polyline(pts, GROUND[l.mode])
            end
            if l.from.map == c.cont then local x, y = proj(l.from.px or l.from.x, l.from.py or l.from.y); dot(x, y, 7) end
        end
        local last = legs[#legs]
        if last and last.to.map == c.cont then
            local x, y = proj(last.to.px or last.to.x, last.to.py or last.to.y)
            dot(x, y, 18, 0.25)
            dot(x, y, 9)
        end
        M.stats.lines, M.stats.dots = nl, nd
        return
    end
    local idx = trip.stopIdx or 1
    local nStops = #trip.stops
    local np = 0
    for k = 1, nStops do
        local stop = trip.stops[k]
        if stop and stop.map == c.cont then
            local x, y = proj(stop.x, stop.y)
            if x >= -12 and x <= W + 12 and y >= -12 and y <= H + 12 then
                np = np + 1
                local p = pinAt(np)
                local sz = (k == idx and 20 or 18) / s
                p:SetSize(sz, sz)
                p.fill:SetSize(sz - 4 / s, sz - 4 / s)
                p.glow:SetSize(sz * 1.7, sz * 1.7)
                p.text:SetText(tostring(k))
                if k < idx then
                    p.glow:Hide()
                    K.Tint(p.ring, C.black, 0.9)
                    K.Tint(p.fill, C.text2, 1)
                    K.Color(p.text, C.panel, 1)
                    p:SetAlpha(0.32)
                elseif k == idx then
                    p.glow:Show()
                    K.Tint(p.glow, C.teal, 0.75)
                    K.Tint(p.ring, C.white, 0.95)
                    K.Tint(p.fill, C.teal, 1)
                    K.Color(p.text, C.onTeal, 1)
                    p:SetAlpha(1)
                else
                    p.glow:Hide()
                    K.Tint(p.ring, C.teal, 0.9)
                    K.Tint(p.fill, C.panel, 0.95)
                    K.Color(p.text, C.teal, 1)
                    p:SetAlpha(0.78)
                end
                p:ClearAllPoints()
                p:SetPoint("CENTER", overlay, "TOPLEFT", x, -y)
                p:Show()
            end
        end
    end
    local dotCap = MAX_DOTS - np
    if dotCap < 0 then dotCap = 0 end
    local function legIt(k)
        if k == idx and trip.res and trip.res.best then return trip.res.best end
        local mleg = trip.multi.legs[k]
        if not (mleg and sameDest(mleg.dest, trip.stops[k])) then return nil end
        return mleg.it or (mleg.res and mleg.res.best) or nil
    end
    local hasActiveDrawable = false
    local activeIt = legIt(idx)
    if activeIt and activeIt.legs then
        for _, l in ipairs(activeIt.legs) do
            if l.from.map == c.cont and l.to.map == c.cont and not JUMP[l.mode] then
                hasActiveDrawable = true
                break
            end
        end
    end
    local nonActiveCap = hasActiveDrawable and (MAX_LINES - ACTIVE_RESERVE) or MAX_LINES
    local completedCap = (idx > 1 and idx < nStops) and floor(nonActiveCap * 0.5) or nonActiveCap
    local minStepSq = (1.5 / s) ^ 2
    local function drawLeg(k, alpha, stroke, cap)
        local it = legIt(k)
        if not (it and it.legs) then return end
        local legPolys = (k == idx and trip.polys) or (trip.polysByStop and trip.polysByStop[k])
        for i, l in ipairs(it.legs) do
            if l.from.map == c.cont and l.to.map == c.cont and not JUMP[l.mode] then
                local pts = {}
                local poly = legPolys and legPolys[i]
                if poly and #poly >= 2 then
                    local lx, ly
                    for pi, p in ipairs(poly) do
                        local x, y = proj(p.x, p.y)
                        if pi == 1 or pi == #poly or ((x - lx) ^ 2 + (y - ly) ^ 2 >= minStepSq) then
                            if not (pi == #poly and lx and x == lx and y == ly) then
                                pts[#pts + 1] = { x, y }
                                lx, ly = x, y
                            end
                        end
                    end
                else
                    local ax, ay = proj(l.from.px or l.from.x, l.from.py or l.from.y)
                    local bx, by = proj(l.to.px or l.to.x, l.to.py or l.to.y)
                    pts = { { ax, ay }, { bx, by } }
                end
                if #pts >= 2 then polyline(pts, GROUND[l.mode], alpha, stroke, cap) end
            end
            if l.from.map == c.cont and not JUMP[l.mode] then
                local x, y = proj(l.from.px or l.from.x, l.from.py or l.from.y)
                dot(x, y, 6, alpha, dotCap)
            end
        end
    end
    for k = 1, idx - 1 do drawLeg(k, 0.30, thick * 0.85, completedCap) end
    for k = idx + 1, nStops do drawLeg(k, 0.55, thick * 0.9, nonActiveCap) end
    drawLeg(idx, 0.95, thick * 1.15, MAX_LINES)
    M.stats.lines, M.stats.dots, M.stats.pins = nl, nd + np, np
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
