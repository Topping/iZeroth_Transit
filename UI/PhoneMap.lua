-------------------------------------------------------------------------------
--  Transit UI/PhoneMap.lua - the phone's Map app: the zone (or its continent)
--  drawn from the game's map art tiles (C_Map.GetMapArtLayers /
--  GetMapArtLayerTextures, layer 1, tiles row-major), full-bleed on the phone
--  screen. Drag pans, the wheel zooms about the cursor; the player as a dot
--  with a facing cone (GetPlayerFacing), the active route as a teal line,
--  the destination pin, known flight masters as dots when zoomed in.
--  Alt+click or press-and-hold (0.4 s) plans a route to that point.
--  If the art API gives nothing, a friendly placeholder instead.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local M = {}
WS.PhoneMap = M
WS.PhoneApps = WS.PhoneApps or {}
local K, Nav, State, Cat, RG = WS.Kit, WS.Nav, WS.State, WS.Catalog, WS.RouteGeometry
local C, SIZE = K.C, K.SIZE
local Quiet, Num = WS.Quiet, WS.Num
local floor, max, min, sqrt, ceil = math.floor, math.max, math.min, math.sqrt, math.ceil

local HOLD, MAX_LINES, MAX_FP, MAX_ZOOM = 0.4, 320, 120, 5
local ACTIVE_RESERVE = 96
local CULL = 64           -- off-view margin (px) laid out so a drag can slide the canvas before relaying
local DRAG_RELAYOUT = 48  -- drag offset (px) after which the tiles and marks are laid out again
local CONTINENT_OF_INSTANCE = RG.CONTINENT_OF_INSTANCE
local st = { kind = "zone", id = nil, art = nil, z = nil, cx = 0.5, cy = 0.5, follow = true, dirty = true }
local ui = { tiles = {}, lines = {}, fps = {}, pins = {} }
M.stats = { tiles = 0, lines = 0, fps = 0, player = false, dest = false, pins = 0 }

local function now() return GetTime and GetTime() or 0 end

-------------------------------------------------------------------------------
--  Maps and art
-------------------------------------------------------------------------------
local function playerZone()
    local ok, id = Quiet("C_Map.GetBestMapForUnit", C_Map and C_Map.GetBestMapForUnit, "player")
    return ok and Num(id) or nil
end
local function mapInfo(id)
    local ok, info = Quiet("C_Map.GetMapInfo", C_Map and C_Map.GetMapInfo, id)
    return (ok and type(info) == "table") and info or nil
end
-- the continent (mapType 2) above a uiMap, else the player's continent by instance
local function continentOf(id)
    local cur = id
    for _ = 1, 8 do
        local info = cur and mapInfo(cur)
        if not info then break end
        if info.mapType == 2 then return cur end
        local p = Num(info.parentMapID)
        if not p or p == 0 or p == cur then break end
        cur = p
    end
    return CONTINENT_OF_INSTANCE[(State.PlayerPos())]
end
-- layer 1 of a uiMap's art -> { w, h, tw, th, cols, rows, tex = { fileIDs row-major } } or nil
local function artOf(id)
    if not id then return nil end
    local ok, layers = Quiet("C_Map.GetMapArtLayers", C_Map and C_Map.GetMapArtLayers, id)
    local L = ok and type(layers) == "table" and layers[1]
    if type(L) ~= "table" then return nil end
    local w, h, tw, th = Num(L.layerWidth), Num(L.layerHeight), Num(L.tileWidth), Num(L.tileHeight)
    if not (w and h and tw and th and w > 0 and h > 0 and tw > 0 and th > 0) then return nil end
    local okT, tex = Quiet("C_Map.GetMapArtLayerTextures", C_Map.GetMapArtLayerTextures, id, 1)
    if not okT or type(tex) ~= "table" or #tex == 0 then return nil end
    return { w = w, h = h, tw = tw, th = th, cols = ceil(w / tw), rows = ceil(h / th), tex = tex }
end
M.ArtOf = artOf

-------------------------------------------------------------------------------
--  Geometry: view size, zoom, projection
-------------------------------------------------------------------------------
local function viewSize()
    local okW, w = Quiet("map GetWidth", ui.clip.GetWidth, ui.clip)
    local okH, h = Quiet("map GetHeight", ui.clip.GetHeight, ui.clip)
    w, h = okW and Num(w) or WS.Phone.SW, okH and Num(h) or WS.Phone.SH
    if w > WS.Phone.SW + 1 or w <= 0 then w = WS.Phone.SW end     -- the test mock answers 1024 for every frame
    if h > WS.Phone.SH + 1 or h <= 0 then h = WS.Phone.SH end
    return w, h
end
local function zoomRange()
    local a = st.art
    local vw, vh = viewSize()
    local fit, cover = min(vw / a.w, vh / a.h), max(vw / a.w, vh / a.h)
    return fit, cover, cover * MAX_ZOOM
end
-- map coords (0..1) -> view offsets from the TOPLEFT (y down)
local function proj(mx, my)
    local a, vw, vh = st.art, viewSize()
    return vw / 2 + (mx - st.cx) * a.w * st.z, vh / 2 + (my - st.cy) * a.h * st.z
end
local function unproj(lx, ly)
    local a, vw, vh = st.art, viewSize()
    return st.cx + (lx - vw / 2) / (a.w * st.z), st.cy + (ly - vh / 2) / (a.h * st.z)
end
-- world (instance, x north, y west) -> map coords on the current uiMap
local function worldToMap(inst, x, y)
    local c = st.id and Cat.MapCorners(st.id)
    if not (c and inst == c.cont and Num(x) and Num(y)) then return nil end
    return RG.WorldToMap(c, x, y)
end
M.WorldToMap = function(inst, x, y) return worldToMap(inst, x, y) end
-- the cursor in view offsets (nil when unknown)
local function cursor()
    local ok, x, y = Quiet("GetCursorPosition", GetCursorPosition)
    local okS, s = Quiet("map GetEffectiveScale", ui.clip.GetEffectiveScale, ui.clip)
    local okL, l = Quiet("map GetLeft", ui.clip.GetLeft, ui.clip)
    local okT, t = Quiet("map GetTop", ui.clip.GetTop, ui.clip)
    s = okS and Num(s) or 1
    if not (ok and Num(x) and Num(y) and okL and Num(l) and okT and Num(t) and s > 0) then return nil end
    return x / s - l, t - y / s
end

-------------------------------------------------------------------------------
--  Drawing
-------------------------------------------------------------------------------
local function clampView()
    st.cx = max(0, min(1, st.cx)); st.cy = max(0, min(1, st.cy))
    local lo, _, hi = zoomRange()
    st.z = max(lo, min(hi, st.z))
end

local function layoutTiles()
    local a = st.art
    local n = 0
    if a then
        local ox, oy = proj(0, 0)
        local vw, vh = viewSize()
        local tw, th = a.tw * st.z, a.th * st.z
        for r = 0, a.rows - 1 do
            for c = 0, a.cols - 1 do
                local id = a.tex[r * a.cols + c + 1]
                local x, y = ox + c * tw, oy + r * th
                if id and x < vw + CULL and y < vh + CULL and x + tw > -CULL and y + th > -CULL then
                    n = n + 1
                    local t = ui.tiles[n]
                    if not t then t = ui.canvas:CreateTexture(nil, "BACKGROUND", nil, 0); ui.tiles[n] = t end
                    if t.__id ~= id then Quiet("tile SetTexture", t.SetTexture, t, id); t.__id = id end
                    t:SetSize(tw + 0.5, th + 0.5)
                    t:ClearAllPoints()
                    t:SetPoint("TOPLEFT", ui.canvas, "TOPLEFT", x, -y)
                    t:Show()
                end
            end
        end
    end
    for i = n + 1, #ui.tiles do ui.tiles[i]:Hide() end
    M.stats.tiles = n
end

local function lineAt(i)
    local l = ui.lines[i]
    if l == nil then
        local ok, obj = Quiet("CreateLine", ui.marks.CreateLine, ui.marks, nil, "ARTWORK")
        l = (ok and obj) or false
        if l then Quiet("SetColorTexture", l.SetColorTexture, l, C.teal[1], C.teal[2], C.teal[3], 1) end
        ui.lines[i] = l
    end
    return l or nil
end

local function pinAt(i)
    local f = ui.pins[i]
    if not f then
        f = CreateFrame("Frame", nil, ui.marks)
        f:SetSize(18, 18)
        local okL, lvl = Quiet("marks GetFrameLevel", ui.marks.GetFrameLevel, ui.marks)
        if okL and Num(lvl) then Quiet("pin SetFrameLevel", f.SetFrameLevel, f, lvl + 4) end
        f.ring = K.Tex(f, "circle", "ARTWORK", 4)
        f.ring:SetAllPoints()
        f.bg = K.Tex(f, "circle", "ARTWORK", 5)
        f.bg:SetSize(14, 14)
        f.bg:SetPoint("CENTER")
        f.num = K.Text(f, SIZE.label, C.onTeal, "medium", { justify = "CENTER" })
        f.num:SetPoint("CENTER", f, "CENTER", 0, 0)
        ui.pins[i] = f
    end
    return f
end

-- Map-space strokes of the trip, cached until the trip, its plan, its polylines,
-- its active stop or the shown uiMap change: pan and zoom only re-project.
local cache = {}
local function routeGeometry(trip, c)
    local k = cache
    if k.trip == trip and k.rev == trip._rev and k.res == trip.res and k.polys == trip.polys
        and k.polysByStop == trip.polysByStop and k.id == st.id and k.idx == trip.stopIdx
        and k.multi == trip.multi and k.nStops == (trip.stops and #trip.stops) and k.c == c then
        return k.strokes, k.pins
    end
    k.trip, k.rev, k.res, k.polys, k.polysByStop, k.id, k.idx, k.multi, k.nStops, k.c =
        trip, trip._rev, trip.res, trip.polys, trip.polysByStop, st.id, trip.stopIdx, trip.multi, trip.stops and #trip.stops, c
    k.strokes = RG.Strokes(trip, c, { maxLines = MAX_LINES, reserve = ACTIVE_RESERVE })
    k.pins = RG.Pins(trip, c)
    return k.strokes, k.pins
end
M.ClearCache = function() cache = {} end

-- per-role stroke style: alpha, thickness (ground, then vehicle)
local STYLE = {
    single = { 0.85, 1, 3, 4 }, active = { 0.90, 1.0, 3, 4 },
    done = { 0.30, 0.30, 2, 3 }, next = { 0.60, 0.60, 2, 3 },
}

local nl, vw, vh = 0, 0, 0   -- per-draw state of seg() (hoisted: no closure per redraw)
local function seg(x1, y1, x2, y2, alpha, thick, cap)
    if nl >= cap then return end
    if (x1 < -CULL and x2 < -CULL) or (x1 > vw + CULL and x2 > vw + CULL) or (y1 < -CULL and y2 < -CULL) or (y1 > vh + CULL and y2 > vh + CULL) then return end
    nl = nl + 1
    local l = lineAt(nl)
    if not l then return end
    l:SetStartPoint("TOPLEFT", ui.marks, x1, -y1)
    l:SetEndPoint("TOPLEFT", ui.marks, x2, -y2)
    Quiet("SetThickness", l.SetThickness, l, thick)
    l:SetAlpha(alpha)
    l:Show()
end

local function drawStrokes(strokes)
    local a, z, cx, cy = st.art, st.z, st.cx, st.cy
    local ax, ay = a.w * z, a.h * z
    local ox, oy = vw / 2 - cx * ax, vh / 2 - cy * ay
    for i = 1, strokes.n do
        local k = strokes[i]
        local sty = STYLE[k.role]
        local alpha, thick = k.ground and sty[1] or sty[2], k.ground and sty[3] or sty[4]
        local pts, cap = k.pts, k.cap
        local px, py = ox + pts[1] * ax, oy + pts[2] * ay
        for j = 3, #pts - 1, 2 do
            local x, y = ox + pts[j] * ax, oy + pts[j + 1] * ay
            if (x - px) ^ 2 + (y - py) ^ 2 >= 4 then seg(px, py, x, y, alpha, thick, cap); px, py = x, y end
        end
    end
end

local function drawRoute()
    nl = 0
    vw, vh = viewSize()
    local trip = Nav.Trip()
    local c = st.id and Cat.MapCorners(st.id)
    for _, p in pairs(ui.pins) do p:Hide() end
    if not RG.IsMulti(trip) then
        local hasDest, dx, dy = false, 0, 0
        if trip and c and trip.res and trip.res.best then
            drawStrokes((routeGeometry(trip, c)))
            local d = trip.dest
            local mx, my
            if d then mx, my = worldToMap(d.map, d.x, d.y) end
            if mx and my then hasDest = true; dx, dy = proj(mx, my) end
        end
        for i = nl + 1, #ui.lines do if ui.lines[i] then ui.lines[i]:Hide() end end
        M.stats.lines = nl
        if hasDest then
            ui.pin:ClearAllPoints(); ui.pin:SetPoint("BOTTOM", ui.marks, "TOPLEFT", dx, -dy - 2); ui.pin:Show()
            ui.pinGlow:ClearAllPoints(); ui.pinGlow:SetPoint("CENTER", ui.marks, "TOPLEFT", dx, -dy); ui.pinGlow:Show()
        else ui.pin:Hide(); ui.pinGlow:Hide() end
        M.stats.dest = hasDest
        M.stats.pins = 0
        return
    end
    ui.pin:Hide(); ui.pinGlow:Hide()
    if not c then
        for i = 1, #ui.lines do if ui.lines[i] then ui.lines[i]:Hide() end end
        M.stats.lines = 0; M.stats.dest = false; M.stats.pins = 0
        return
    end
    local strokes, pins = routeGeometry(trip, c)
    drawStrokes(strokes)
    for i = nl + 1, #ui.lines do if ui.lines[i] then ui.lines[i]:Hide() end end
    M.stats.lines = nl
    local np = 0
    for _, pn in ipairs(pins) do
        local mx, my = pn[1], pn[2]
        if mx >= -0.05 and mx <= 1.05 and my >= -0.05 and my <= 1.05 then
            local px, py = proj(mx, my)
            np = np + 1
            local pin = pinAt(np)
            local sty = RG.PinStyle(pn.state)
            pin.num:SetText(tostring(pn.k))
            pin:SetAlpha(sty.alpha)
            K.Tint(pin.ring, C[sty.ring], sty.ringA)
            K.Tint(pin.bg, C[sty.fill], sty.fillA)
            K.Color(pin.num, C[sty.text], 1)
            if sty.glow then
                ui.pinGlow:ClearAllPoints()
                ui.pinGlow:SetPoint("CENTER", ui.marks, "TOPLEFT", px, -py)
                ui.pinGlow:Show()
            end
            pin:ClearAllPoints()
            pin:SetPoint("CENTER", ui.marks, "TOPLEFT", px, -py)
            pin:Show()
        end
    end
    M.stats.pins = np
    M.stats.dest = np > 0
end

-- flight masters of a continent (world x, y flat), cached per continent until the
-- catalog changes (faction / class) or a flight map opens or closes
local fpCache, fpList = {}, nil
local function flightMastersOf(cont)
    local ok, list = pcall(Cat.Entries)
    if not ok or type(list) ~= "table" then return nil end
    if list ~= fpList then fpCache, fpList = {}, list end
    local pts = fpCache[cont]
    if pts then return pts end
    pts = {}
    for _, e in ipairs(list) do
        if e.icon == "feather" and e.map == cont and Num(e.x) and Num(e.y) then pts[#pts + 1] = e.x; pts[#pts + 1] = e.y end
    end
    fpCache[cont] = pts
    return pts
end
function M.ClearFlightMasters() fpCache, fpList = {}, nil end

local function drawFlightMasters()
    local n = 0
    local _, cover = zoomRange()
    local c = st.id and Cat.MapCorners(st.id)
    if c and st.z >= cover * 1.6 then
        local w, h = viewSize()
        local pts = flightMastersOf(c.cont)
        for j = 1, pts and #pts - 1 or 0, 2 do
            if n >= MAX_FP then break end
            local mx, my = RG.WorldToMap(c, pts[j], pts[j + 1])
            if mx then
                local x, y = proj(mx, my)
                if x > -6 and y > -6 and x < w + 6 and y < h + 6 then
                    n = n + 1
                    local d = ui.fps[n]
                    if not d then
                        d = CreateFrame("Frame", nil, ui.marks)
                        d:SetSize(9, 9)
                        local o = K.Tex(d, "circle", "ARTWORK", 0); o:SetAllPoints(); o:SetVertexColor(0.05, 0.06, 0.08, 0.9)
                        local i = K.Tex(d, "circle", "ARTWORK", 1); i:SetSize(5, 5); i:SetPoint("CENTER"); i:SetVertexColor(1, 1, 1, 0.9)
                        ui.fps[n] = d
                    end
                    d:ClearAllPoints(); d:SetPoint("CENTER", ui.marks, "TOPLEFT", x, -y); d:Show()
                end
            end
        end
    end
    for i = n + 1, #ui.fps do ui.fps[i]:Hide() end
    M.stats.fps = n
end

local function drawPlayer()
    local inst, x, y = State.PlayerPos()
    local mx, my = worldToMap(inst, x, y)
    if not (mx and st.art) then ui.me:Hide(); M.stats.player = false; return nil end
    local px, py = proj(mx, my)
    px, py = px - (st.ox or 0), py - (st.oy or 0)          -- marks may be slid mid-drag
    ui.me:ClearAllPoints(); ui.me:SetPoint("CENTER", ui.marks, "TOPLEFT", px, -py); ui.me:Show()
    local okF, f = Quiet("GetPlayerFacing", GetPlayerFacing)
    if okF and Num(f) then ui.cone:Show(); Quiet("cone SetRotation", ui.cone.SetRotation, ui.cone, f) else ui.cone:Hide() end
    M.stats.player = true
    return mx, my
end

-- slide the laid-out canvas and marks by (ox, oy) px (a drag between relayouts)
local function setOffset(ox, oy)
    if st.ox == ox and st.oy == oy then return end
    st.ox, st.oy = ox, oy
    local f = ui.canvas
    for _ = 1, 2 do
        f:ClearAllPoints()
        f:SetPoint("TOPLEFT", ui.clip, "TOPLEFT", ox, -oy)
        f:SetPoint("BOTTOMRIGHT", ui.clip, "BOTTOMRIGHT", ox, -oy)
        f = ui.marks
    end
end

local function redraw()
    if not ui.clip then return end
    if not st.art then
        layoutTiles()
        for _, l in ipairs(ui.lines) do if l then l:Hide() end end
        for _, d in ipairs(ui.fps) do d:Hide() end
        for _, p in pairs(ui.pins) do p:Hide() end
        ui.me:Hide(); ui.pin:Hide(); ui.pinGlow:Hide()
        M.stats.lines = 0; M.stats.fps = 0; M.stats.player = false; M.stats.dest = false; M.stats.pins = 0
        return
    end
    clampView()
    setOffset(0, 0)
    layoutTiles()
    drawRoute()
    drawFlightMasters()
    drawPlayer()
    st.lay = st.lay or {}
    st.lay.cx, st.lay.cy, st.lay.z = st.cx, st.cy, st.z
    st.dirty = false
end
function M.Redraw() cache = {}; redraw() end

-- pan without relaying when the view only moved a little since the last layout
local function panTo()
    local lay, a = st.lay, st.art
    if lay and lay.z == st.z and st.cx >= 0 and st.cx <= 1 and st.cy >= 0 and st.cy <= 1 then
        local ox, oy = (lay.cx - st.cx) * a.w * st.z, (lay.cy - st.cy) * a.h * st.z
        if ox > -DRAG_RELAYOUT and ox < DRAG_RELAYOUT and oy > -DRAG_RELAYOUT and oy < DRAG_RELAYOUT then
            setOffset(ox, oy)
            return
        end
    end
    redraw()
end

-------------------------------------------------------------------------------
--  Loading a map, recentring, planning
-------------------------------------------------------------------------------
local function centreOnPlayer()
    local inst, x, y = State.PlayerPos()
    local mx, my = worldToMap(inst, x, y)
    if mx then st.cx, st.cy = mx, my; return true end
    return false
end

-- follow mode: recentre on the player; false when they moved under half a pixel
local function followMoved()
    local inst, x, y = State.PlayerPos()
    local mx, my = worldToMap(inst, x, y)
    if not (mx and st.art) then return false end
    local dx, dy = (mx - st.cx) * st.art.w * st.z, (my - st.cy) * st.art.h * st.z
    if dx * dx + dy * dy < 0.25 then return false end
    st.cx, st.cy = mx, my
    return true
end

function M.Load(kind)
    st.kind = kind or st.kind
    local zone = playerZone()
    local id = zone
    if st.kind == "continent" then id = continentOf(zone) end
    st.id = id
    st.art = artOf(id)
    ui.segZone:SetSelected(st.kind == "zone"); ui.segCont:SetSelected(st.kind == "continent")
    if not st.art then
        ui.placeholder:Show()
        ui.title:SetText("")
        redraw()
        return false
    end
    ui.placeholder:Hide()
    local info = mapInfo(id)
    ui.title:SetText(info and type(info.name) == "string" and not WS.IsSecret(info.name) and info.name or "")
    local _, cover = zoomRange()
    st.z = st.kind == "zone" and cover * 1.3 or cover * 1.6
    st.follow = centreOnPlayer()
    if not st.follow then st.cx, st.cy = 0.5, 0.5 end
    redraw()
    return true
end

function M.Recentre()
    st.follow = centreOnPlayer()
    redraw()
end

-- plan a route to the map point under view offsets lx, ly
function M.PlanAt(lx, ly, addStop)
    if not st.art then return false end
    local mx, my = unproj(lx, ly)
    local c = st.id and Cat.MapCorners(st.id)
    if not c or mx < 0 or mx > 1 or my < 0 or my > 1 then return false end
    local wx, wy = c.x0 + my * (c.x1 - c.x0), c.y0 + mx * (c.y1 - c.y0)
    local entry = { key = string.format("pt:%d:%d:%d", c.cont, floor(wx), floor(wy)), name = "Map point", zone = Cat.ZoneName(c.cont, wx, wy),
        kind = "Map point", icon = "pin", map = c.cont, x = wx, y = wy, transient = true }
    M.lastPlan = entry
    if addStop and WS.RouteSheet and type(WS.RouteSheet.AddStop) == "function" then
        WS.RouteSheet.AddStop(entry, nil)
    else
        WS.RouteSheet.PlanTo(entry, nil)
    end
    return true
end

local function zoomBy(f, lx, ly)
    if not st.art then return end
    local vw, vh = viewSize()
    lx, ly = lx or vw / 2, ly or vh / 2
    local mx, my = unproj(lx, ly)
    st.z = st.z * f
    clampView()
    -- keep the point under the cursor where it was
    st.cx = mx - (lx - vw / 2) / (st.art.w * st.z)
    st.cy = my - (ly - vh / 2) / (st.art.h * st.z)
    st.follow = false
    redraw()
end
M.ZoomBy = zoomBy

-------------------------------------------------------------------------------
--  Build
-------------------------------------------------------------------------------
local function roundButton(parent, icon, onClick)
    local b = CreateFrame("Button", nil, parent)
    b:SetSize(38, 38)
    local bg = K.Tex(b, "circle", "BACKGROUND", 0); bg:SetAllPoints(); bg:SetVertexColor(0.09, 0.11, 0.14, 0.92)
    local hl = K.Tex(b, "circle", "BACKGROUND", 1); hl:SetAllPoints(); hl:SetVertexColor(1, 1, 1, 1)
    K.Hover(b, hl, 0, 0.08)
    b.icon = K.Icon(b, icon, 18, C.text, 1)
    b.icon:SetPoint("CENTER")
    b:SetScript("OnClick", onClick)
    return b
end

WS.PhoneApps.map = {
    Build = function(p)
        local Ph = WS.Phone
        ui.page = p
        local clip = CreateFrame("Frame", nil, p)
        clip:SetAllPoints(p)
        Quiet("SetClipsChildren", clip.SetClipsChildren, clip, true)
        clip:EnableMouse(true)
        Quiet("EnableMouseWheel", clip.EnableMouseWheel, clip, true)
        ui.clip = clip
        local sea = K.Solid(clip, "BACKGROUND", { 0.04, 0.06, 0.08 }, 1, -8)
        sea:SetAllPoints()
        ui.canvas = CreateFrame("Frame", nil, clip)
        ui.canvas:SetAllPoints(clip)
        ui.marks = CreateFrame("Frame", nil, clip)
        ui.marks:SetAllPoints(clip)
        -- player: facing cone, white ring, teal dot
        ui.me = CreateFrame("Frame", nil, ui.marks)
        ui.me:SetSize(16, 16)
        ui.cone = K.Tex(ui.me, "wedge", "ARTWORK", 0)
        ui.cone:SetSize(64, 64); ui.cone:SetPoint("CENTER"); K.Tint(ui.cone, C.teal, 0.55)
        local halo = K.Tex(ui.me, "glow", "ARTWORK", 1); halo:SetSize(34, 34); halo:SetPoint("CENTER"); K.Tint(halo, C.teal, 0.5)
        local ring = K.Tex(ui.me, "circle", "OVERLAY", 0); ring:SetSize(16, 16); ring:SetPoint("CENTER"); ring:SetVertexColor(1, 1, 1, 1)
        local dot = K.Tex(ui.me, "circle", "OVERLAY", 1); dot:SetSize(11, 11); dot:SetPoint("CENTER"); K.Tint(dot, C.teal, 1)
        ui.me:Hide()
        ui.pinGlow = K.Tex(ui.marks, "glow", "OVERLAY", 0); ui.pinGlow:SetSize(30, 30); K.Tint(ui.pinGlow, C.teal, 0.6)
        ui.pin = K.Icon(ui.marks, "pin", 26, C.teal, 1, "OVERLAY")
        ui.pin:Hide(); ui.pinGlow:Hide()
        -- controls float over the map on their own level
        local hud = CreateFrame("Frame", nil, p)
        hud:SetAllPoints(p)
        local okL, lvl = Quiet("map GetFrameLevel", clip.GetFrameLevel, clip)
        Quiet("hud SetFrameLevel", hud.SetFrameLevel, hud, (okL and Num(lvl) or 1) + 20)
        -- top: zone | continent
        local top = CreateFrame("Frame", nil, hud)
        top:SetSize(Ph.SW, 40)
        top:SetPoint("TOP", p, "TOP", 0, -Ph.TOP)
        ui.segZone = K.Chip(top, "Zone", { height = 26 })
        ui.segCont = K.Chip(top, "Continent", { height = 26 })
        ui.segZone:SetPoint("TOPLEFT", top, "TOPLEFT", 14, 0)
        ui.segCont:SetPoint("LEFT", ui.segZone, "RIGHT", 6, 0)
        for _, chip in ipairs({ ui.segZone, ui.segCont }) do
            local back = K.PillShape(chip, 26, "BACKGROUND", 0); back:SetVertexColor(0.07, 0.09, 0.11, 0.9)
        end
        ui.segZone:SetScript("OnClick", function() M.Load("zone") end)
        ui.segCont:SetScript("OnClick", function() M.Load("continent") end)
        -- bottom: name, zoom, recentre
        local nameBox = CreateFrame("Frame", nil, hud)
        nameBox:SetSize(Ph.SW - 80, 30)
        nameBox:SetPoint("BOTTOMLEFT", p, "BOTTOMLEFT", 14, Ph.BOTTOM + 10)
        local nb = K.PillShape(nameBox, 30, "BACKGROUND", 0); nb:SetVertexColor(0.07, 0.09, 0.11, 0.88)
        ui.title = K.Text(nameBox, SIZE.small, C.text, "medium")
        ui.title:SetPoint("LEFT", nameBox, "LEFT", 14, 0)
        ui.title:SetWidth(Ph.SW - 108)
        ui.recentre = roundButton(hud, "locate", function() M.Recentre() end)
        ui.recentre:SetPoint("BOTTOMRIGHT", p, "BOTTOMRIGHT", -14, Ph.BOTTOM + 6)
        ui.zoomOut = roundButton(hud, "minus", function() zoomBy(1 / 1.5) end)
        ui.zoomOut:SetPoint("BOTTOM", ui.recentre, "TOP", 0, 10)
        ui.zoomIn = roundButton(hud, "plus", function() zoomBy(1.5) end)
        ui.zoomIn:SetPoint("BOTTOM", ui.zoomOut, "TOP", 0, 6)
        ui.hint = K.Text(hud, SIZE.label, C.text, "medium", { justify = "CENTER", alpha = 0.7 })
        ui.hint:SetPoint("TOP", top, "BOTTOM", 0, -4)
        ui.hint:SetText("Hold or Alt+click to go there")
        -- placeholder
        ui.placeholder = CreateFrame("Frame", nil, hud)
        ui.placeholder:SetSize(Ph.SW - 40, 160)
        ui.placeholder:SetPoint("CENTER", p, "CENTER", 0, 20)
        local pic = K.Icon(ui.placeholder, "map", 44, C.text2, 0.7)
        pic:SetPoint("TOP", ui.placeholder, "TOP", 0, 0)
        local pt = K.Text(ui.placeholder, 15, C.text, "medium", { justify = "CENTER" })
        pt:SetPoint("TOP", pic, "BOTTOM", 0, -12); pt:SetText("No map here")
        local ps = K.Text(ui.placeholder, SIZE.small, C.text2, "regular", { justify = "CENTER", wrap = true, width = Ph.SW - 60 })
        ps:SetPoint("TOP", pt, "BOTTOM", 0, -6); ps:SetText("The game has no map art for this place. Step outside and try again.")
        ui.placeholder:Hide()

        -- input: drag pans, wheel zooms, hold or Alt+click plans
        local drag
        clip:SetScript("OnMouseDown", function(_, btn)
            if btn ~= "LeftButton" then return end
            local x, y = cursor()
            drag = { x = x, y = y, cx = st.cx, cy = st.cy, at = now(), moved = false }
        end)
        clip:SetScript("OnMouseUp", function(_, btn)
            local d = drag
            drag = nil
            if d and d.moved and st.art then redraw() end      -- settle a slid canvas
            if btn ~= "LeftButton" or not d or d.moved or d.held then return end
            local okA, alt = Quiet("IsAltKeyDown", IsAltKeyDown)
            if okA and alt == true and d.x then
                local shift = false
                if type(IsShiftKeyDown) == "function" then
                    local okS, s = Quiet("IsShiftKeyDown", IsShiftKeyDown)
                    shift = okS and s == true
                end
                M.PlanAt(d.x, d.y, shift)
            end
        end)
        clip:SetScript("OnMouseWheel", function(_, delta)
            local x, y = cursor()
            zoomBy((delta or 0) > 0 and 1.25 or 1 / 1.25, x, y)
        end)
        local acc = 0
        clip:SetScript("OnUpdate", function(_, dt)
            if drag and st.art then
                local x, y = cursor()
                if x and drag.x then
                    local dx, dy = x - drag.x, y - drag.y
                    if not drag.moved and dx * dx + dy * dy > 16 then drag.moved = true; st.follow = false end
                    if drag.moved then
                        st.cx = drag.cx - dx / (st.art.w * st.z)
                        st.cy = drag.cy - dy / (st.art.h * st.z)
                        panTo()
                    elseif not drag.held and now() - drag.at >= HOLD then
                        drag.held = true
                        M.PlanAt(drag.x, drag.y)
                    end
                end
            end
            acc = acc + (dt or 0)
            if acc < 0.1 or not p:IsShown() then return end
            acc = 0
            if st.follow and not drag and followMoved() then redraw()
            elseif st.dirty then redraw()
            elseif st.art then drawPlayer() end
        end)
    end,
    OnShow = function()
        local zone = playerZone()
        if not st.art or st.zone ~= zone then st.zone = zone; M.Load(st.kind) else redraw() end
    end,
}

-- flight masters: a flight map opening or closing may change what is known
local taxiEv = CreateFrame("Frame")
taxiEv:RegisterEvent("TAXIMAP_OPENED")
taxiEv:RegisterEvent("TAXIMAP_CLOSED")
taxiEv:SetScript("OnEvent", function() M.ClearFlightMasters(); st.dirty = true end)

Nav.On(function(ev)
    if ev == "start" or ev == "replan" or ev == "polys" or ev == "stop" or ev == "arrived"
        or ev == "pause" or ev == "step" or ev == "refresh" then
        cache = {}
        st.dirty = true
        if ui.page and ui.page:IsShown() and (not ui.page.IsVisible or ui.page:IsVisible() ~= false) then
            redraw()
        end
    end
end)

-- for tests
function M.State()
    return { kind = st.kind, id = st.id, art = st.art ~= nil, zoom = st.z, cx = st.cx, cy = st.cy, follow = st.follow,
        placeholder = ui.placeholder and ui.placeholder:IsShown() or false, title = ui.title and ui.title:GetText(),
        tiles = M.stats.tiles, lines = M.stats.lines, fps = M.stats.fps, player = M.stats.player, dest = M.stats.dest, pins = M.stats.pins }
end
function M.Clip() return ui.clip end
