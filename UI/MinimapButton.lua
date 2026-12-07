-------------------------------------------------------------------------------
--  Transit UI/MinimapButton.lua - a round button with the teal spirit glyph
--  on the minimap rim (drag it around; the angle is remembered), and an entry
--  in the addon compartment when this client has one (guarded: it is
--  Blizzard UI code, not in the API docs). Left click: the search; right
--  click: the route sheet of the trip being followed.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local MB = {}
WS.MinimapButton = MB
local K, Nav = WS.Kit, WS.Nav
local C = K.C
local Quiet, Num = WS.Quiet, WS.Num

local SIZE, DEFAULT_ANGLE = 32, 195   -- 195: clear of iZeroth's own minimap button at 220
local button

local function angle() local a = K.DB().minimapAngle; return Num(a) or DEFAULT_ANGLE end

local function place()
    local mm = Minimap
    if not (button and type(mm) == "table") then return end
    local w = (mm.GetWidth and mm:GetWidth()) or 140
    local r = w / 2 + 6
    local a = math.rad(angle())
    local x, y = math.cos(a), math.sin(a)
    local shape = "ROUND"
    if type(GetMinimapShape) == "function" then
        local ok, s = pcall(GetMinimapShape)
        if ok and type(s) == "string" then shape = s end
    end
    if shape ~= "ROUND" then
        -- square-ish minimaps: push the point out to the square's edge
        local m = math.max(math.abs(x), math.abs(y))
        if m > 0 then x, y = x / m, y / m end
        r = w / 2 + 2
    end
    button:ClearAllPoints()
    button:SetPoint("CENTER", mm, "CENTER", x * r, y * r)
end
MB.Place = place

local function onDragUpdate()
    local mm = Minimap
    local okC, mx, my = Quiet("Minimap GetCenter", mm.GetCenter, mm)
    local okP, cx, cy = Quiet("GetCursorPosition", GetCursorPosition)
    local okS, s = Quiet("Minimap GetEffectiveScale", mm.GetEffectiveScale, mm)
    if not (okC and okP and okS and Num(mx) and Num(cx) and Num(s) and s > 0) then return end
    cx, cy = cx / s, cy / s
    local a = math.deg((math.atan2 or math.atan)(cy - my, cx - mx))
    K.DB().minimapAngle = a % 360
    place()
end

function MB.Build()
    if button or type(Minimap) ~= "table" then return button end
    button = CreateFrame("Button", "TransitMinimapButton", Minimap)
    button:SetSize(SIZE, SIZE)
    button:SetFrameStrata("MEDIUM")
    Quiet("SetFrameLevel", button.SetFrameLevel, button, 8)
    local edge = K.Tex(button, "circle", "BACKGROUND", 0)
    edge:SetAllPoints()
    local e = K.Mix(C.panel, C.white, 0.16)
    edge:SetVertexColor(e[1], e[2], e[3], 1)
    local fill = K.Tex(button, "circle", "BACKGROUND", 1)
    fill:SetPoint("TOPLEFT", button, "TOPLEFT", 1, -1)
    fill:SetPoint("BOTTOMRIGHT", button, "BOTTOMRIGHT", -1, 1)
    fill:SetVertexColor(C.panel[1], C.panel[2], C.panel[3], 1)
    local hl = K.Tex(button, "circle", "ARTWORK", 0)
    hl:SetAllPoints(fill)
    hl:SetVertexColor(C.teal[1], C.teal[2], C.teal[3], 1)
    K.Hover(button, hl, 0, 0.14)
    button.icon = K.Icon(button, "spirit", 18, C.teal, 1, "OVERLAY")
    button.icon:SetPoint("CENTER")
    button:RegisterForClicks("LeftButtonUp", "RightButtonUp")
    button:RegisterForDrag("LeftButton")
    button:SetScript("OnDragStart", function(self) self:SetScript("OnUpdate", onDragUpdate) end)
    button:SetScript("OnDragStop", function(self) self:SetScript("OnUpdate", nil) end)
    button:SetScript("OnClick", function(_, which)
        if which == "RightButton" and Nav.Trip() then WS.RouteSheet.ShowTrip() else WS.Palette.Toggle() end
    end)
    button:HookScript("OnEnter", function(self)
        if GameTooltip and GameTooltip.SetOwner then
            GameTooltip:SetOwner(self, "ANCHOR_LEFT")
            GameTooltip:AddLine("Transit")
            GameTooltip:AddLine("Click to search places. Drag to move.", 0.55, 0.58, 0.62)
            if Nav.Trip() then GameTooltip:AddLine("Right-click for the route.", 0.55, 0.58, 0.62) end
            GameTooltip:Show()
        end
    end)
    button:HookScript("OnLeave", function() if GameTooltip and GameTooltip.Hide then GameTooltip:Hide() end end)
    place()
    if type(Minimap.HookScript) == "function" then Quiet("Minimap HookScript", Minimap.HookScript, Minimap, "OnSizeChanged", place) end
    return button
end

-- the addon compartment (the dropdown of addon buttons by the minimap), if this client has it
function MB.Compartment()
    local acf = AddonCompartmentFrame
    if MB.registered or type(acf) ~= "table" or type(acf.RegisterAddon) ~= "function" then return false end
    local ok = Quiet("AddonCompartmentFrame:RegisterAddon", acf.RegisterAddon, acf, {
        text = "Transit", icon = K.Media("i-spirit"), notCheckable = true, registerForAnyClick = true,
        func = function() WS.Palette.Toggle() end,
    })
    MB.registered = ok and true or false
    return MB.registered
end

local ev = CreateFrame("Frame")
ev:RegisterEvent("PLAYER_LOGIN")
ev:SetScript("OnEvent", function()
    local ok, err = pcall(MB.Build)
    if not ok then WS.failures["minimap button"] = tostring(err) end
    ok, err = pcall(MB.Compartment)
    if not ok then WS.failures["addon compartment"] = tostring(err) end
end)
function MB.Button() return button end
