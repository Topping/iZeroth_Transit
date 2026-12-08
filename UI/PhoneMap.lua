-------------------------------------------------------------------------------
--  Transit UI/PhoneMap.lua - the map: a zone (or its continent) drawn from the
--  game's map art tiles (C_Map.GetMapArtLayers / GetMapArtLayerTextures, layer 1,
--  tiles row-major). Two surfaces share one engine:
--    * the phone's Map app (280 x 600, full-bleed, only with the iZeroth phone), and
--    * the standalone window TransitMapFrame (760 x 520, /transit map): header with
--      Search, Departures, Locate, zoom and the continent chips.
--  Drag pans, the wheel zooms about the cursor; the player as a dot with a facing
--  cone (GetPlayerFacing), the active route (or the itinerary being previewed in the
--  route sheet) as teal strokes - boats and zeppelins along their DB2 trajectory -,
--  the destination pin, known flight masters as dots when zoomed in, and the live
--  boats and zeppelins as small moving markers.
--  Alt+click plans a route to that point (Shift+Alt adds a stop, Ctrl+Alt plans and
--  starts at once); on the window a click on a flight master plans to it, and
--  the phone also plans on press-and-hold (0.4 s). With no art API, a friendly placeholder.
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

local HOLD, MAX_ZOOM = 0.4, 5
local CULL = 64           -- off-view margin (px) laid out so a drag can slide the canvas before relaying
local DRAG_RELAYOUT = 48  -- drag offset (px) after which the tiles and marks are laid out again
local CONTINENT_OF_INSTANCE = RG.CONTINENT_OF_INSTANCE
-- the window: 760 x 520 with a 38 px header; the map fills the rest less an 8 px frame
local WIN_W, WIN_H, HEADER = 760, 520, 38
local WIN_PAD = 8
local VIEW_W, VIEW_H = WIN_W - 2 * WIN_PAD, WIN_H - HEADER - WIN_PAD
local CONTINENTS = {   -- the window's quick switch: label, continent uiMap
    { "Eastern Kingdoms", 1415 }, { "Kalimdor", 1414 }, { "Zephras Isle", 2521 },
}
local FLOAT_POS = { "CENTER", UIParent, "CENTER", 0, 0 }

-- one context per surface: its view state, frames, caches and budgets. The functions below read
-- the active one through the upvalues st / ui / stats / ctx (use() switches; every entry point
-- starts with it), so the hosted phone map is byte-for-byte the map it always was.
local function newCtx(floating)
    return {
        floating = floating,
        maxLines = floating and 600 or 320, reserve = floating and 180 or 96, maxFp = floating and 200 or 120,
        st = { kind = floating and "continent" or "zone", id = nil, art = nil, z = nil, cx = 0.5, cy = 0.5, follow = true, dirty = true },
        ui = { tiles = {}, lines = {}, fps = {}, pins = {}, fpX = {}, fpY = {}, fpE = {} },
        cache = {},
        stats = { tiles = 0, lines = 0, fps = 0, player = false, dest = false, pins = 0 },
    }
end
local HOST, FLOAT = newCtx(false), newCtx(true)
local CTXS = { HOST, FLOAT }
local ctx, st, ui, stats = HOST, HOST.st, HOST.ui, HOST.stats
local pub = HOST            -- the surface M.State / M.Load / M.Clip ... speak for: the one shown last
local preview               -- { dest, res, which, polys, stops, multi } the route sheet is showing, or nil
M.stats = HOST.stats

local function use(c) ctx, st, ui, stats = c, c.st, c.ui, c.stats end
-- the public functions speak for `pub`; a surface never built hands over to the other
local function pubUse()
    if not pub.ui.clip then
        local other = (pub == HOST) and FLOAT or HOST
        if other.ui.clip then pub = other end
    end
    use(pub)
    return pub.ui.clip ~= nil
end

local function now() return GetTime and GetTime() or 0 end

-- the trip drawn: the itinerary previewed in the route sheet, else the followed trip
local function drawTrip()
    if preview then
        local t = RG.PreviewTrip(preview)
        if t then return t end
    end
    return Nav.Trip()
end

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
        if info.mapType == 2 or cur == 2521 then return cur end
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
    if ctx.floating then return VIEW_W, VIEW_H end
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
M.WorldToMap = function(inst, x, y) pubUse(); return worldToMap(inst, x, y) end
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
    stats.tiles = n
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
local function routeGeometry(trip, c)
    local k = ctx.cache
    if k.trip == trip and k.rev == trip._rev and k.res == trip.res and k.polys == trip.polys
        and k.polysByStop == trip.polysByStop and k.id == st.id and k.idx == trip.stopIdx
        and k.multi == trip.multi and k.nStops == (trip.stops and #trip.stops) and k.c == c then
        return k.strokes, k.pins
    end
    k.trip, k.rev, k.res, k.polys, k.polysByStop, k.id, k.idx, k.multi, k.nStops, k.c =
        trip, trip._rev, trip.res, trip.polys, trip.polysByStop, st.id, trip.stopIdx, trip.multi, trip.stops and #trip.stops, c
    k.strokes = RG.Strokes(trip, c, { maxLines = ctx.maxLines, reserve = ctx.reserve })
    k.pins = RG.Pins(trip, c)
    return k.strokes, k.pins
end
M.ClearCache = function() HOST.cache = {}; FLOAT.cache = {} end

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
-- one dash of a vessel's trajectory (true once the line budget is spent)
local function emitDash(x1, y1, x2, y2, alpha, thick, cap)
    seg(x1, y1, x2, y2, alpha, thick, cap)
    return nl >= cap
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
        local phase, stop = 0, false
        for j = 3, #pts - 1, 2 do
            local x, y = ox + pts[j] * ax, oy + pts[j + 1] * ay
            if (x - px) ^ 2 + (y - py) ^ 2 >= 4 then
                if k.vessel then      -- boats and zeppelins: dashed along their DB2 trajectory
                    phase, stop = RG.DashSegment(px, py, x, y, phase, 7, 5, -CULL, -CULL, vw + CULL, vh + CULL, emitDash, alpha, thick, cap)
                else
                    seg(px, py, x, y, alpha, thick, cap)
                end
                px, py = x, y
                if stop then break end
            end
        end
    end
end

local function drawRoute()
    nl = 0
    vw, vh = viewSize()
    local trip = drawTrip()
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
        stats.lines = nl
        if hasDest then
            ui.pin:ClearAllPoints(); ui.pin:SetPoint("BOTTOM", ui.marks, "TOPLEFT", dx, -dy - 2); ui.pin:Show()
            ui.pinGlow:ClearAllPoints(); ui.pinGlow:SetPoint("CENTER", ui.marks, "TOPLEFT", dx, -dy); ui.pinGlow:Show()
        else ui.pin:Hide(); ui.pinGlow:Hide() end
        stats.dest = hasDest
        stats.pins = 0
        return
    end
    ui.pin:Hide(); ui.pinGlow:Hide()
    if not c then
        for i = 1, #ui.lines do if ui.lines[i] then ui.lines[i]:Hide() end end
        stats.lines = 0; stats.dest = false; stats.pins = 0
        return
    end
    local strokes, pins = routeGeometry(trip, c)
    drawStrokes(strokes)
    for i = nl + 1, #ui.lines do if ui.lines[i] then ui.lines[i]:Hide() end end
    stats.lines = nl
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
    stats.pins = np
    stats.dest = np > 0
end

-- flight masters of a continent (world x, y flat; .e = their catalog entries), cached per
-- continent until the catalog changes (faction / class) or a flight map opens or closes
local fpCache, fpList = {}, nil
local function flightMastersOf(cont)
    local ok, list = pcall(Cat.Entries)
    if not ok or type(list) ~= "table" then return nil end
    if list ~= fpList then fpCache, fpList = {}, list end
    local pts = fpCache[cont]
    if pts then return pts end
    pts = { e = {} }
    for _, e in ipairs(list) do
        if e.icon == "feather" and e.map == cont and Num(e.x) and Num(e.y) then
            pts[#pts + 1] = e.x; pts[#pts + 1] = e.y
            pts.e[#pts / 2] = e
        end
    end
    fpCache[cont] = pts
    return pts
end
function M.ClearFlightMasters() fpCache, fpList = {}, nil end

local function drawFlightMasters()
    local n = 0
    local _, cover = zoomRange()
    local c = st.id and Cat.MapCorners(st.id)
    if c and st.z >= cover * (ctx.floating and 1.2 or 1.6) then
        local w, h = viewSize()
        local pts = flightMastersOf(c.cont)
        for j = 1, pts and #pts - 1 or 0, 2 do
            if n >= ctx.maxFp then break end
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
                    ui.fpX[n], ui.fpY[n], ui.fpE[n] = x, y, pts.e and pts.e[(j + 1) / 2]
                end
            end
        end
    end
    for i = n + 1, #ui.fps do ui.fps[i]:Hide() end
    stats.fps = n
end

-- the flight master dot within 9 px of view offsets (lx, ly) -> its catalog entry (the window only)
local function flightMasterAt(lx, ly)
    local best, bestD = nil, 81
    for i = 1, stats.fps do
        local dx, dy = (ui.fpX[i] or -1e9) - lx, (ui.fpY[i] or -1e9) - ly
        local d = dx * dx + dy * dy
        if d <= bestD and ui.fpE[i] then best, bestD = ui.fpE[i], d end
    end
    return best
end

local function drawPlayer()
    local inst, x, y = State.PlayerPos()
    local mx, my = worldToMap(inst, x, y)
    if not (mx and st.art) then ui.me:Hide(); stats.player = false; return nil end
    local px, py = proj(mx, my)
    px, py = px - (st.ox or 0), py - (st.oy or 0)          -- marks may be slid mid-drag
    ui.me:ClearAllPoints(); ui.me:SetPoint("CENTER", ui.marks, "TOPLEFT", px, -py); ui.me:Show()
    local okF, f = Quiet("GetPlayerFacing", GetPlayerFacing)
    if okF and Num(f) then ui.cone:Show(); Quiet("cone SetRotation", ui.cone.SetRotation, ui.cone, f) else ui.cone:Hide() end
    stats.player = true
    return mx, my
end

-- the live boats and zeppelins of the shown continent
local vc, vW, vH, vox, voy
local function projectVessel(wx, wy)
    local u, v = RG.WorldToMap(vc, wx, wy)
    if not u then return nil end
    local x, y = proj(u, v)
    x, y = x - vox, y - voy
    if x < -12 or y < -12 or x > vW + 12 or y > vH + 12 then return nil end
    return x, y
end
local function drawVessels()
    local pool = ui.vessels
    if not pool then return end
    local c = st.art and st.id and Cat.MapCorners(st.id)
    local ML = WS.MapLayer
    local list = c and ML and ML.LiveVessels and ML.LiveVessels(c.cont)
    if not list then pool:Hide(); return end
    vc = c
    vW, vH = viewSize()
    vox, voy = st.ox or 0, st.oy or 0
    pool:Update(list, projectVessel, 1)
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
        if ui.vessels then ui.vessels:Hide() end
        ui.me:Hide(); ui.pin:Hide(); ui.pinGlow:Hide()
        stats.lines = 0; stats.fps = 0; stats.player = false; stats.dest = false; stats.pins = 0
        return
    end
    clampView()
    setOffset(0, 0)
    layoutTiles()
    drawRoute()
    drawFlightMasters()
    drawPlayer()
    drawVessels()
    st.lay = st.lay or {}
    st.lay.cx, st.lay.cy, st.lay.z = st.cx, st.cy, st.z
    st.dirty = false
end
function M.Redraw() if not pubUse() then return end; ctx.cache = {}; redraw() end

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

-- the window's continent chips follow the map shown
local function syncChips()
    if not ui.chips then return end
    for i, chip in ipairs(ui.chips) do chip:SetSelected(st.id == CONTINENTS[i][2]) end
end

local function load(kind)
    if kind then st.forceId = nil end
    st.kind = kind or st.kind
    local zone = playerZone()
    local id = zone
    if st.kind == "continent" then id = continentOf(zone) end
    if st.forceId then id = st.forceId end
    st.id = id
    st.art = artOf(id)
    if ui.segZone then ui.segZone:SetSelected(st.kind == "zone"); ui.segCont:SetSelected(st.kind == "continent") end
    syncChips()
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
    st.z = st.kind == "zone" and cover * 1.3 or cover * (ctx.floating and 1.15 or 1.6)
    st.follow = centreOnPlayer()
    if not st.follow then st.cx, st.cy = 0.5, 0.5 end
    redraw()
    return true
end
function M.Load(kind) if not pubUse() then return false end; return load(kind) end

-- show one specific map (a continent uiMap) - the window's chips
function M.LoadMap(id)
    if not pubUse() then return false end
    st.forceId = id
    st.kind = "continent"
    return load()
end

local function recentre()
    st.follow = centreOnPlayer()
    if not st.follow and ctx.floating then
        -- the player is on another continent: show theirs
        st.forceId = nil
        load("continent")
        return
    end
    redraw()
end
function M.Recentre() if not pubUse() then return end; recentre() end

-- plan a route to the map point under view offsets lx, ly (addStop: Shift+Alt, go: Ctrl+Alt)
function M.PlanAt(lx, ly, addStop, go)
    if not pubUse() or not st.art then return false end
    local mx, my = unproj(lx, ly)
    local c = st.id and Cat.MapCorners(st.id)
    if not c or mx < 0 or mx > 1 or my < 0 or my > 1 then return false end
    local wx, wy = RG.MapToWorld(c, mx, my)
    local entry = RG.PointEntry(c.cont, wx, wy, mx, my)
    M.lastPlan = entry
    RG.RouteTo(entry, addStop and true or false, go and true or false)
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
function M.ZoomBy(f, lx, ly) if not pubUse() then return end; zoomBy(f, lx, ly) end

-------------------------------------------------------------------------------
--  Preview: the itinerary the route sheet is showing, drawn before Start
-------------------------------------------------------------------------------
local function redrawShown()
    for _, c in ipairs(CTXS) do
        if c.ui.clip then
            use(c)
            c.cache = {}
            st.dirty = true
            local page = ui.page
            if page and page:IsShown() and (not page.IsVisible or page:IsVisible() ~= false) then redraw() end
        end
    end
end

-- preview = { dest, res, which, polys, stops, multi } or nil to clear
function M.SetPreview(p)
    preview = (type(p) == "table") and p or nil
    redrawShown()
end
function M.GetPreview() return preview end
-- Preview(dest, res, which, polys) or Preview(previewTable): itinerary `which` (1 = best, 2.. = alternatives)
-- of plan `res` to dest, on this map and on the world map; Preview() clears
function M.Preview(dest, res, which, polys)
    local p
    if type(dest) == "table" and res == nil and which == nil and polys == nil and (dest.res or dest.which or dest.multi or dest.stops) then
        p = dest
    elseif dest or res then
        p = { dest = dest, res = res, which = which, polys = polys }
    end
    M.SetPreview(p)
    if WS.MapLayer and WS.MapLayer.SetPreview then WS.MapLayer.SetPreview(p) end
end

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

-- the map surface itself: sea, tile canvas, marks (route, pins, player, vessels) in a clipping frame
local function buildSurface(c, parent, anchor)
    local clip = CreateFrame("Frame", nil, parent)
    anchor(clip)
    Quiet("SetClipsChildren", clip.SetClipsChildren, clip, true)
    clip:EnableMouse(true)
    Quiet("EnableMouseWheel", clip.EnableMouseWheel, clip, true)
    c.ui.clip = clip
    local sea = K.Solid(clip, "BACKGROUND", { 0.04, 0.06, 0.08 }, 1, -8)
    sea:SetAllPoints()
    local u = c.ui
    u.canvas = CreateFrame("Frame", nil, clip)
    u.canvas:SetAllPoints(clip)
    u.marks = CreateFrame("Frame", nil, clip)
    u.marks:SetAllPoints(clip)
    -- player: facing cone, white ring, teal dot
    u.me = CreateFrame("Frame", nil, u.marks)
    u.me:SetSize(16, 16)
    u.cone = K.Tex(u.me, "wedge", "ARTWORK", 0)
    u.cone:SetSize(64, 64); u.cone:SetPoint("CENTER"); K.Tint(u.cone, C.teal, 0.55)
    local halo = K.Tex(u.me, "glow", "ARTWORK", 1); halo:SetSize(34, 34); halo:SetPoint("CENTER"); K.Tint(halo, C.teal, 0.5)
    local ring = K.Tex(u.me, "circle", "OVERLAY", 0); ring:SetSize(16, 16); ring:SetPoint("CENTER"); ring:SetVertexColor(1, 1, 1, 1)
    local dot = K.Tex(u.me, "circle", "OVERLAY", 1); dot:SetSize(11, 11); dot:SetPoint("CENTER"); K.Tint(dot, C.teal, 1)
    u.me:Hide()
    u.pinGlow = K.Tex(u.marks, "glow", "OVERLAY", 0); u.pinGlow:SetSize(30, 30); K.Tint(u.pinGlow, C.teal, 0.6)
    u.pin = K.Icon(u.marks, "pin", 26, C.teal, 1, "OVERLAY")
    u.pin:Hide(); u.pinGlow:Hide()
    if WS.MapLayer and WS.MapLayer.NewVesselPool then u.vessels = WS.MapLayer.NewVesselPool(u.marks) end
    return clip
end

-- input: drag pans, the wheel zooms; Alt+click plans (Shift: add stop, Ctrl: and start); the phone
-- also plans on hold, the window on a flight master click. `shownFrame` gates the 10 Hz update.
local function installInput(c, clip, shownFrame)
    local drag
    clip:SetScript("OnMouseDown", function(_, btn)
        use(c)
        if btn ~= "LeftButton" then return end
        local x, y = cursor()
        drag = { x = x, y = y, cx = st.cx, cy = st.cy, at = now(), moved = false }
    end)
    clip:SetScript("OnMouseUp", function(_, btn)
        use(c)
        local d = drag
        drag = nil
        if d and d.moved and st.art then redraw() end      -- settle a slid canvas
        if btn ~= "LeftButton" or not d or d.moved or d.held then return end
        local alt, shift, ctrl = RG.Mods()
        if alt and d.x then
            M.PlanAt(d.x, d.y, shift, ctrl and not shift)
        elseif c.floating and d.x and st.art then
            local e = flightMasterAt(d.x, d.y)
            if e then RG.RouteTo(e, shift, ctrl and not shift) end
        end
    end)
    clip:SetScript("OnMouseWheel", function(_, delta)
        use(c)
        local x, y = cursor()
        zoomBy((delta or 0) > 0 and 1.25 or 1 / 1.25, x, y)
    end)
    clip:HookScript("OnHide", function()
        drag = nil
        use(c)
        if (st.ox and st.ox ~= 0) or (st.oy and st.oy ~= 0) then
            setOffset(0, 0)
            st.dirty = true
        end
    end)
    local acc, vacc = 0, 0
    local function step(dt)
        use(c)
        if drag and st.art then
            local x, y = cursor()
            if x and drag.x then
                local dx, dy = x - drag.x, y - drag.y
                if not drag.moved and dx * dx + dy * dy > 16 then drag.moved = true; st.follow = false end
                if drag.moved then
                    st.cx = drag.cx - dx / (st.art.w * st.z)
                    st.cy = drag.cy - dy / (st.art.h * st.z)
                    panTo()
                elseif not c.floating and not drag.held and now() - drag.at >= HOLD then
                    drag.held = true
                    M.PlanAt(drag.x, drag.y)
                end
            end
        end
        acc = acc + (dt or 0)
        vacc = vacc + (dt or 0)
        if acc < 0.1 or not shownFrame:IsShown() then return end
        acc = 0
        if st.follow and not drag and followMoved() then redraw(); vacc = 0
        elseif st.dirty then redraw(); vacc = 0
        elseif st.art then
            drawPlayer()
            if vacc >= 0.25 then vacc = 0; drawVessels() end      -- the vessels glide at 4 Hz
        end
    end
    clip:SetScript("OnUpdate", function(_, dt)
        local ok, err = pcall(step, dt)
        if not ok and WS.failures and not WS.failures["PhoneMap OnUpdate"] then
            WS.failures["PhoneMap OnUpdate"] = tostring(err)
        end
    end)
end

local function buildPlaceholder(u, parent, w, point)
    u.placeholder = CreateFrame("Frame", nil, parent)
    u.placeholder:SetSize(w - 40, 160)
    point(u.placeholder)
    local pic = K.Icon(u.placeholder, "map", 44, C.text2, 0.7)
    pic:SetPoint("TOP", u.placeholder, "TOP", 0, 0)
    local pt = K.Text(u.placeholder, 15, C.text, "medium", { justify = "CENTER" })
    pt:SetPoint("TOP", pic, "BOTTOM", 0, -12); pt:SetText("No map here")
    local ps = K.Text(u.placeholder, SIZE.small, C.text2, "regular", { justify = "CENTER", wrap = true, width = w - 60 })
    ps:SetPoint("TOP", pt, "BOTTOM", 0, -6); ps:SetText("The game has no map art for this place. Step outside and try again.")
    u.placeholder:Hide()
end

-- the phone's Map app
WS.PhoneApps.map = {
    Build = function(p)
        local Ph = WS.Phone
        use(HOST)
        ui.page = p
        local clip = buildSurface(HOST, p, function(f) f:SetAllPoints(p) end)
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
        ui.segZone:SetScript("OnClick", function() use(HOST); load("zone") end)
        ui.segCont:SetScript("OnClick", function() use(HOST); load("continent") end)
        -- bottom: name, zoom, recentre
        local nameBox = CreateFrame("Frame", nil, hud)
        nameBox:SetSize(Ph.SW - 80, 30)
        nameBox:SetPoint("BOTTOMLEFT", p, "BOTTOMLEFT", 14, Ph.BOTTOM + 10)
        local nb = K.PillShape(nameBox, 30, "BACKGROUND", 0); nb:SetVertexColor(0.07, 0.09, 0.11, 0.88)
        ui.title = K.Text(nameBox, SIZE.small, C.text, "medium")
        ui.title:SetPoint("LEFT", nameBox, "LEFT", 14, 0)
        ui.title:SetWidth(Ph.SW - 108)
        ui.recentre = roundButton(hud, "locate", function() use(HOST); recentre() end)
        ui.recentre:SetPoint("BOTTOMRIGHT", p, "BOTTOMRIGHT", -14, Ph.BOTTOM + 6)
        ui.zoomOut = roundButton(hud, "minus", function() use(HOST); zoomBy(1 / 1.5) end)
        ui.zoomOut:SetPoint("BOTTOM", ui.recentre, "TOP", 0, 10)
        ui.zoomIn = roundButton(hud, "plus", function() use(HOST); zoomBy(1.5) end)
        ui.zoomIn:SetPoint("BOTTOM", ui.zoomOut, "TOP", 0, 6)
        ui.hint = K.Text(hud, SIZE.label, C.text, "medium", { justify = "CENTER", alpha = 0.7 })
        ui.hint:SetPoint("TOP", top, "BOTTOM", 0, -4)
        ui.hint:SetText("Hold or Alt+click to go there")
        buildPlaceholder(ui, hud, Ph.SW, function(f) f:SetPoint("CENTER", p, "CENTER", 0, 20) end)
        installInput(HOST, clip, p)
    end,
    OnShow = function()
        use(HOST)
        pub = HOST
        local zone = playerZone()
        if not st.art or st.zone ~= zone then st.zone = zone; load(st.kind) else redraw() end
    end,
}

-------------------------------------------------------------------------------
--  The standalone window: TransitMapFrame
-------------------------------------------------------------------------------
local function headerButton(parent, icon, tip, onClick)
    local b = K.Button(parent, nil, "ghost", { icon = icon, height = 24, onClick = onClick })
    b:SetWidth(24)
    b:SetScript("OnEnter", function(self)
        if GameTooltip and GameTooltip.SetOwner then
            GameTooltip:SetOwner(self, "ANCHOR_BOTTOM")
            GameTooltip:AddLine(tip)
            GameTooltip:Show()
        end
    end)
    b:SetScript("OnLeave", function() if GameTooltip and GameTooltip.Hide then GameTooltip:Hide() end end)
    return b
end

local function buildWindow()
    if FLOAT.ui.frame then return FLOAT.ui.frame end
    use(FLOAT)
    local frame = CreateFrame("Frame", "TransitMapFrame", UIParent)
    frame:SetSize(WIN_W, WIN_H)
    frame:SetFrameStrata("DIALOG")
    frame:EnableMouse(true)
    frame:Hide()
    K.Panel(frame)
    K.SpecialFrame("TransitMapFrame")
    K.Scale(frame)
    K.Place(frame, "map", FLOAT_POS)
    ui.frame, ui.page = frame, frame
    -- header: the drag handle, the title, the continent chips, then the buttons from the right
    local header = CreateFrame("Frame", nil, frame)
    header:SetPoint("TOPLEFT", frame, "TOPLEFT", 0, 0)
    header:SetPoint("TOPRIGHT", frame, "TOPRIGHT", 0, 0)
    header:SetHeight(HEADER)
    K.Draggable(frame, "map", header)
    local title = K.Text(header, 15, C.text, "medium")
    title:SetPoint("LEFT", header, "LEFT", 16, 0)
    title:SetText("Azeroth Map")
    ui.chips = {}
    local prev
    for i, cont in ipairs(CONTINENTS) do
        local chip = K.Chip(header, cont[1], { height = 24 })
        if prev then chip:SetPoint("LEFT", prev, "RIGHT", 4, 0) else chip:SetPoint("LEFT", header, "LEFT", 112, 0) end
        chip:SetScript("OnClick", function() use(FLOAT); pub = FLOAT; M.LoadMap(cont[2]) end)
        ui.chips[i] = chip
        prev = chip
    end
    local close = headerButton(header, "close", "Close", function() M.Close() end)
    close:SetPoint("RIGHT", header, "RIGHT", -10, 0)
    ui.zoomOut = headerButton(header, "minus", "Zoom out", function() use(FLOAT); zoomBy(1 / 1.5) end)
    ui.zoomOut:SetPoint("RIGHT", close, "LEFT", -4, 0)
    ui.zoomIn = headerButton(header, "plus", "Zoom in", function() use(FLOAT); zoomBy(1.5) end)
    ui.zoomIn:SetPoint("RIGHT", ui.zoomOut, "LEFT", -4, 0)
    ui.recentre = headerButton(header, "locate", "Locate: centre on you", function() use(FLOAT); recentre() end)
    ui.recentre:SetPoint("RIGHT", ui.zoomIn, "LEFT", -4, 0)
    ui.departures = K.Chip(header, "Departures", { height = 24, icon = "board" })
    ui.departures:SetPoint("RIGHT", ui.recentre, "LEFT", -8, 0)
    ui.departures:SetScript("OnClick", function() if WS.UI and WS.UI.ToggleDepartures then WS.UI.ToggleDepartures() end end)
    ui.search = K.Chip(header, "Search", { height = 24, icon = "search" })
    ui.search:SetPoint("RIGHT", ui.departures, "LEFT", -4, 0)
    ui.search:SetScript("OnClick", function() if WS.UI and WS.UI.TogglePalette then WS.UI.TogglePalette() end end)
    local rule = K.Divider(frame)
    rule:SetPoint("TOPLEFT", frame, "TOPLEFT", WIN_PAD, -HEADER)
    rule:SetPoint("TOPRIGHT", frame, "TOPRIGHT", -WIN_PAD, -HEADER)
    -- the map under the header
    local clip = buildSurface(FLOAT, frame, function(f)
        f:SetPoint("TOPLEFT", frame, "TOPLEFT", WIN_PAD, -HEADER)
        f:SetPoint("BOTTOMRIGHT", frame, "BOTTOMRIGHT", -WIN_PAD, WIN_PAD)
    end)
    local hud = CreateFrame("Frame", nil, frame)
    hud:SetAllPoints(clip)
    local okL, lvl = Quiet("map GetFrameLevel", clip.GetFrameLevel, clip)
    Quiet("hud SetFrameLevel", hud.SetFrameLevel, hud, (okL and Num(lvl) or 1) + 20)
    local nameBox = CreateFrame("Frame", nil, hud)
    nameBox:SetSize(200, 26)
    nameBox:SetPoint("BOTTOMLEFT", hud, "BOTTOMLEFT", 10, 10)
    local nb = K.PillShape(nameBox, 26, "BACKGROUND", 0); nb:SetVertexColor(0.07, 0.09, 0.11, 0.88)
    ui.title = K.Text(nameBox, SIZE.small, C.text, "medium")
    ui.title:SetPoint("LEFT", nameBox, "LEFT", 12, 0)
    ui.title:SetWidth(180)
    ui.hint = K.Text(hud, SIZE.label, C.text, "medium", { justify = "RIGHT", alpha = 0.7 })
    ui.hint:SetPoint("BOTTOMRIGHT", hud, "BOTTOMRIGHT", -12, 14)
    ui.hint:SetText("Alt+click: route here  \194\183  Shift+Alt: add a stop  \194\183  Ctrl+Alt: go now")
    buildPlaceholder(ui, hud, WIN_W, function(f) f:SetPoint("CENTER", hud, "CENTER", 0, 10) end)
    installInput(FLOAT, clip, frame)
    return frame
end

-- the window came up: load (or refresh) the map
local function windowShown(o)
    use(FLOAT)
    pub = FLOAT
    local zone = playerZone()
    if o and o.mapID then st.forceId = o.mapID; st.kind = "continent"; st.zone = zone; load()
    elseif not st.art or st.zone ~= zone then st.zone = zone; st.forceId = nil; load("continent")
    else redraw() end
    if o and o.focus and st.art then
        local mx, my = worldToMap(o.focus.map, o.focus.x, o.focus.y)
        if mx then st.cx, st.cy, st.follow = mx, my, false; redraw() end
    end
end

local function phoneOn() return WS.Phone and WS.Phone.ModeOn and WS.Phone.ModeOn() and true or false end
local function phoneHasMap()
    local Ph = WS.Phone
    return (Ph and Ph.IsShown and Ph.IsShown() and Ph.App and Ph.App() == "map") and true or false
end

-- opts: floating = true (the window even with the phone on), mapID (a continent uiMap to show),
-- focus = { map, x, y } (centre there), preview = (see SetPreview)
function M.Open(opts)
    opts = opts or {}
    if opts.preview then
        M.SetPreview(opts.preview)
        if WS.MapLayer and WS.MapLayer.SetPreview then WS.MapLayer.SetPreview(opts.preview) end
    end
    if phoneOn() and not opts.floating then
        WS.Phone.Open("map")
        return
    end
    local frame = buildWindow()
    K.Scale(frame)
    if not frame:IsShown() or frame.__closing then
        K.Place(frame, "map", opts.defaultPos or FLOAT_POS)
        K.FadeIn(frame)
    end
    windowShown(opts)
end

function M.IsShown()
    if phoneOn() and phoneHasMap() then return true end
    local f = FLOAT.ui.frame
    return (f and f:IsShown() and not f.__closing) and true or false
end

function M.Close()
    if phoneOn() and phoneHasMap() then WS.Phone.Home(); return end
    local f = FLOAT.ui.frame
    if f then K.FadeOut(f) end
    if GameTooltip and GameTooltip.Hide then GameTooltip:Hide() end
end

function M.Toggle(opts)
    if M.IsShown() then M.Close() else M.Open(type(opts) == "table" and opts or nil) end
end
WS.UI = WS.UI or {}
WS.UI.ToggleMap = M.Toggle
WS.UI.OpenMap = M.Open

-- the window's frame and header parts (tests)
function M.Frame() return FLOAT.ui.frame end
function M.Chip(i) return FLOAT.ui.chips and FLOAT.ui.chips[i] end
function M.SearchButton() return FLOAT.ui.search end
function M.DeparturesButton() return FLOAT.ui.departures end
function M.LocateButton() return FLOAT.ui.recentre end
function M.ZoomInButton() return FLOAT.ui.zoomIn end
function M.ZoomOutButton() return FLOAT.ui.zoomOut end

-------------------------------------------------------------------------------
--  Events
-------------------------------------------------------------------------------
-- flight masters: a flight map opening or closing may change what is known
local taxiEv = CreateFrame("Frame")
taxiEv:RegisterEvent("TAXIMAP_OPENED")
taxiEv:RegisterEvent("TAXIMAP_CLOSED")
taxiEv:SetScript("OnEvent", function() M.ClearFlightMasters(); HOST.st.dirty = true; FLOAT.st.dirty = true end)

Nav.On(function(ev)
    if ev == "start" or ev == "stop" or ev == "arrived" then preview = nil end      -- Follow begins or ends: clear preview
    if ev == "start" or ev == "replan" or ev == "polys" or ev == "stop" or ev == "arrived"
        or ev == "pause" or ev == "step" or ev == "refresh" then
        redrawShown()
    end
end)

-- for tests
function M.State()
    pubUse()
    return { kind = st.kind, id = st.id, art = st.art ~= nil, zoom = st.z, cx = st.cx, cy = st.cy, follow = st.follow,
        placeholder = ui.placeholder and ui.placeholder:IsShown() or false, title = ui.title and ui.title:GetText(),
        tiles = stats.tiles, lines = stats.lines, fps = stats.fps, player = stats.player, dest = stats.dest, pins = stats.pins,
        floating = ctx.floating, vessels = ui.vessels and ui.vessels:Count() or 0, preview = preview ~= nil }
end
function M.Clip() pubUse(); return ui.clip end
