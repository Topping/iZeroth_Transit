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
local GROUND = { walk = true, ride = true }
local JUMP = { hearth = true, teleport = true }
local hooked, overlay, button
local lines, dots = {}, {}
local sig = ""
M.stats = { lines = 0, dots = 0, map = nil }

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
        if l then l:SetColorTexture(C.teal[1], C.teal[2], C.teal[3], 0.95) end
        lines[i] = l
    end
    return l or nil
end
local function dotAt(i)
    local d = dots[i]
    if not d then d = K.Tex(overlay, "circle", "OVERLAY", 2); dots[i] = d end
    return d
end

function M.Redraw()
    if not overlay then return end
    for _, l in ipairs(lines) do if l then l:Hide() end end
    for _, d in ipairs(dots) do d:Hide() end
    M.stats.lines, M.stats.dots = 0, 0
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
    local function seg(x1, y1, x2, y2)
        if nl >= MAX_LINES then return end
        nl = nl + 1
        local l = lineAt(nl)
        if not l then return end
        l:SetStartPoint("TOPLEFT", overlay, x1, -y1)
        l:SetEndPoint("TOPLEFT", overlay, x2, -y2)
        l:SetThickness(thick)
        l:Show()
    end
    local function polyline(pts, dashed)
        local phase = 0                        -- distance into the current dash+gap period
        for i = 1, #pts - 1 do
            local x1, y1, x2, y2 = pts[i][1], pts[i][2], pts[i + 1][1], pts[i + 1][2]
            local len = sqrt((x2 - x1) ^ 2 + (y2 - y1) ^ 2)
            if not dashed then seg(x1, y1, x2, y2)
            elseif len > 0 then
                local at = 0
                while at < len do
                    local inDash = phase < dashLen
                    local step = math.min(len - at, inDash and (dashLen - phase) or (dashLen + gapLen - phase))
                    if inDash then
                        local f0, f1 = at / len, (at + step) / len
                        seg(x1 + (x2 - x1) * f0, y1 + (y2 - y1) * f0, x1 + (x2 - x1) * f1, y1 + (y2 - y1) * f1)
                    end
                    at = at + step
                    phase = (phase + step) % (dashLen + gapLen)
                end
            end
        end
    end
    local function dot(x, y, size, alpha)
        if nd >= MAX_DOTS then return end
        nd = nd + 1
        local d = dotAt(nd)
        d:SetSize(size / s, size / s)
        d:ClearAllPoints()
        d:SetPoint("CENTER", overlay, "TOPLEFT", x, -y)
        K.Tint(d, C.teal, alpha or 1)
        d:Show()
    end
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
end

local function signature()
    local trip = Nav.Trip()
    local W, H = overlay:GetWidth() or 0, overlay:GetHeight() or 0
    local _, es = Quiet("overlay GetEffectiveScale", overlay.GetEffectiveScale, overlay)
    return table.concat({ tostring(mapID()), floor(W), floor(H), string.format("%.3f", Num(es) or 1), tostring(trip), tostring(trip and trip.res),
        tostring(trip and trip.polys) }, "|")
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
    WS.RouteSheet.PlanTo(entry, nil)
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

Nav.On(function(ev)
    if ev == "start" or ev == "replan" or ev == "polys" or ev == "stop" or ev == "arrived" then sig = ""; M.Redraw() end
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
