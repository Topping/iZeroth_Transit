-------------------------------------------------------------------------------
--  Transit UI/MinimapRoute.lua - the route ahead, drawn on the minimap.
--  Every frame the path being followed (Core/Spirit.lua) is turned into
--  minimap pixels around the player, from where the player is on it onward,
--  and clipped to the minimap's shape. Handles the rotating minimap and round
--  or square minimaps (GetMinimapShape, the convention minimap addons follow).
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local MR = {}
WS.MinimapRoute = MR

local sqrt, cos, sin = math.sqrt, math.cos, math.sin
local State, Path = WS.State, WS.Spirit
local IsSecret = WS.IsSecret or function(v) return issecretvalue ~= nil and issecretvalue(v) end

local R, G, B = 0.365, 0.792, 0.647      -- the kit's teal
local THICK = 3
local MAX_LINES = 60
local overlay, lines, endDot, glow
local shownLines = 0

local function build()
    if overlay or not Minimap then return end
    overlay = CreateFrame("Frame", nil, Minimap)
    overlay:SetAllPoints(Minimap)
    overlay:SetFrameLevel(Minimap:GetFrameLevel() + 3)
    lines = {}
    endDot = overlay:CreateTexture(nil, "OVERLAY")
    endDot:SetTexture("Interface\\AddOns\\iZeroth_Transit\\Media\\circle")
    endDot:SetVertexColor(R, G, B, 1)
    endDot:SetSize(9, 9)
    endDot:Hide()
end

local function line(i)
    local l = lines[i]
    if not l then
        -- a dark underlay keeps the line readable on bright ground
        local under = overlay:CreateLine(nil, "ARTWORK")
        under:SetColorTexture(0, 0, 0, 0.55)
        under:SetThickness(THICK + 2)
        l = overlay:CreateLine(nil, "OVERLAY")
        l:SetColorTexture(R, G, B, 0.95)
        l:SetThickness(THICK)
        l.under = under
        lines[i] = l
    end
    return l
end

local function hideFrom(i)
    for k = i, shownLines do
        local l = lines[k]
        if l then l:Hide(); l.under:Hide() end
    end
    shownLines = i - 1
end

local last = {}                -- what the drawing on screen was made from
local function hideAll()
    if not overlay then return end
    last.poly = nil
    hideFrom(1)
    endDot:Hide()
end

-- the part of segment (x1,y1)-(x2,y2) inside the minimap: a circle of radius r,
-- or a square of half-size r -> clipped ends, or nil when wholly outside
-- Liang-Barsky clip state (hoisted: no closure per segment)
local t0, t1 = 0, 1
local function edge(p, q)
    if p == 0 then return q >= 0 end
    local t = q / p
    if p < 0 then if t > t1 then return false elseif t > t0 then t0 = t end
    else if t < t0 then return false elseif t < t1 then t1 = t end end
    return true
end

local function clip(x1, y1, x2, y2, r, square)
    local dx, dy = x2 - x1, y2 - y1
    t0, t1 = 0, 1
    if square then
        if not (edge(-dx, x1 + r) and edge(dx, r - x1) and edge(-dy, y1 + r) and edge(dy, r - y1)) then return nil end
    else
        local a = dx * dx + dy * dy
        if a < 1e-9 then
            if x1 * x1 + y1 * y1 > r * r then return nil end
            return x1, y1, x2, y2, false
        end
        local b = 2 * (x1 * dx + y1 * dy)
        local c = x1 * x1 + y1 * y1 - r * r
        local disc = b * b - 4 * a * c
        if disc < 0 then return nil end
        local s = sqrt(disc)
        local ta, tb = (-b - s) / (2 * a), (-b + s) / (2 * a)
        if ta > t0 then t0 = ta end
        if tb < t1 then t1 = tb end
        if t0 > t1 then return nil end
    end
    return x1 + t0 * dx, y1 + t0 * dy, x1 + t1 * dx, y1 + t1 * dy, t1 < 1
end

local function viewRadius()
    if C_Minimap and C_Minimap.GetViewRadius then
        local ok, v = pcall(C_Minimap.GetViewRadius)
        if ok and type(v) == "number" and not IsSecret(v) and v > 0 then return v end
    end
    return nil
end

-- world (a north, b west) -> minimap pixels (x right, y up), about the player at
-- (pa, pb); the frame's parameters are hoisted upvalues set once per update
local pa, pb, scale, rotate, cf, sf = 0, 0, 1, false, 1, 0
local function px(a, b)
    local north, east = a - pa, -(b - pb)
    if rotate then return (north * sf + east * cf) * scale, (north * cf - east * sf) * scale end
    return east * scale, north * scale
end

local function update()
    if not overlay then build() end
    if not overlay then return end
    local ui = WS.Nav and WS.Nav.Settings and WS.Nav.Settings()
    local poly, polyMap, cum = Path.Path()
    if not poly or (ui and ui.minimapRoute == false) or not Minimap:IsVisible() then hideAll(); return end
    local map
    map, pa, pb = State.PlayerPos()
    local view = viewRadius()
    if not map or map ~= polyMap or not view then hideAll(); return end

    local half = Minimap:GetWidth() / 2
    scale = half / view                          -- pixels per yard
    local tick = GetTime and GetTime() or 0
    if not last.at or tick - last.at >= 1 then          -- settings that rarely change: once a second
        last.at = tick
        last.square = type(GetMinimapShape) == "function" and GetMinimapShape() ~= "ROUND"
        last.rotate = GetCVar and GetCVar("rotateMinimap") == "1"
    end
    local square = last.square
    rotate = last.rotate
    local rim = half - 2
    local facing = 0
    cf, sf = 1, 0
    if rotate then
        local f = GetPlayerFacing and GetPlayerFacing()
        if type(f) == "number" and not IsSecret(f) then facing = f; cf, sf = cos(f), sin(f) end
    end
    -- nothing moved since the last drawing: keep it
    local dpa, dpb = pa - (last.pa or 1e9), pb - (last.pb or 1e9)
    if last.poly == poly and last.serial == Path.serial and last.view == view and last.half == half
        and last.facing == facing and last.sq == square and (dpa * dpa + dpb * dpb) * scale * scale < 0.16 then return end
    last.poly, last.serial, last.view, last.half, last.facing, last.sq, last.pa, last.pb =
        poly, Path.serial, view, half, facing, square, pa, pb
    -- start where the player is on the path: the foot of the perpendicular on the current segment
    local seg = Path.segment or 1
    if seg > #poly - 1 then seg = #poly - 1 end
    local p, q = poly[seg], poly[seg + 1]
    local segLen = cum[seg + 1] - cum[seg]
    local t = segLen > 0 and ((Path.along or 0) - cum[seg]) / segLen or 0
    if t < 0 then t = 0 elseif t > 1 then t = 1 end
    local x1, y1 = px(p.x + t * (q.x - p.x), p.y + t * (q.y - p.y))

    local n, ended = 0, false
    local reach = view * 1.6                            -- yards of path worth walking through
    local startAlong = Path.along or 0
    for i = seg + 1, #poly do
        local x2, y2 = px(poly[i].x, poly[i].y)
        local dx, dy = x2 - x1, y2 - y1
        if dx * dx + dy * dy >= 1 or i == #poly then    -- skip sub-pixel steps
            local ax, ay, bx, by, cut = clip(x1, y1, x2, y2, rim, square)
            if ax and n < MAX_LINES then
                n = n + 1
                local l = line(n)
                l:SetStartPoint("CENTER", overlay, ax, ay); l:SetEndPoint("CENTER", overlay, bx, by)
                l.under:SetStartPoint("CENTER", overlay, ax, ay); l.under:SetEndPoint("CENTER", overlay, bx, by)
                l:Show(); l.under:Show()
                if i == #poly and not cut then
                    endDot:ClearAllPoints(); endDot:SetPoint("CENTER", overlay, "CENTER", bx, by)
                    ended = true
                end
            end
            x1, y1 = x2, y2
        end
        if cum[i] - startAlong > reach and n > 0 then break end
    end
    local was = shownLines
    shownLines = n > was and n or was
    hideFrom(n + 1)
    endDot:SetShown(ended)
end

local function safeUpdate()
    local ok, err = pcall(update)
    if not ok and WS.failures and not WS.failures["minimap route"] then
        WS.failures["minimap route"] = tostring(err)
        if WS.Print then WS.Print("|cffff6060error|r in the minimap route: " .. tostring(err)) end
    end
end

-- the per-frame driver only runs while a trip is on (zero idle cost)
local driver = CreateFrame("Frame")
driver:SetScript("OnUpdate", safeUpdate)
driver:Hide()
MR.Driver = driver

local function gate()
    local trip = WS.Nav and WS.Nav.Trip and WS.Nav.Trip()
    if trip then
        driver:Show()
    else
        driver:Hide()
        pcall(hideAll)
    end
end
MR.Gate = gate
if WS.Nav and WS.Nav.On then WS.Nav.On(function() gate() end) end
