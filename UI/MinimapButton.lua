-------------------------------------------------------------------------------
--  Transit UI/MinimapButton.lua - a round button with the teal spirit glyph
--  on the minimap rim (K.PlaceOnMinimap: square-minimap aware; drag it around,
--  the angle is remembered, 195 by default), and an entry in the addon
--  compartment when this client has one (guarded: it is Blizzard UI code, not
--  in the API docs). Left click: the search; right click: the route sheet of
--  the trip being followed. A small amber badge counts pending friend
--  location requests (MB.SetBadge, from UI/Alerts.lua).
--
--  Launchers (D2-B): standalone, TransitMinimapButton is Transit's launcher
--  and shows unless the player hid it (ui.minimapHide, /transit minimap).
--  With the iZeroth phone switched on, the phone's own minimap button (220)
--  opens Transit's apps, so this one steps aside; it comes back when the phone
--  is switched off (WS.Phone.OnModeChange). The two never show together.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local MB = {}
WS.MinimapButton = MB
local K, Nav = WS.Kit, WS.Nav
local C = K.C
local Quiet, Num = WS.Quiet, WS.Num

local SIZE, DEFAULT_ANGLE = 32, 195   -- 195: clear of iZeroth's own minimap button at 220
local BADGE_INK = { 0.227, 0.141, 0.016 }
local button
local badgeN = 0

local function angle() local a = K.DB().minimapAngle; return Num(a) or DEFAULT_ANGLE end

local function place()
    if button then K.PlaceOnMinimap(button, angle()) end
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

local function paintBadge()
    local b = button and button.badge
    if not b then return end
    if badgeN > 0 then
        b.text:SetText(badgeN > 9 and "9+" or tostring(badgeN))
        b:Show()
    else
        b:Hide()
    end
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
    -- the pending badge: an amber dot with a count, top right
    local badge = CreateFrame("Frame", nil, button)
    badge:SetSize(14, 14)
    badge:SetPoint("CENTER", button, "TOPRIGHT", -4, -4)
    Quiet("SetFrameLevel", badge.SetFrameLevel, badge, 10)
    local dot = K.Tex(badge, "circle", "OVERLAY", 0)
    dot:SetAllPoints()
    K.Tint(dot, C.amber, 1)
    badge.text = K.Text(badge, 9, BADGE_INK, "medium", { justify = "CENTER", layer = "OVERLAY" })
    badge.text:SetPoint("CENTER", 0, 0)
    badge:Hide()
    button.badge = badge
    button:RegisterForClicks("LeftButtonUp", "RightButtonUp")
    button:RegisterForDrag("LeftButton")
    button:SetScript("OnDragStart", function(self) self:SetScript("OnUpdate", onDragUpdate) end)
    button:SetScript("OnDragStop", function(self) self:SetScript("OnUpdate", nil) end)
    button:HookScript("OnHide", function(self) self:SetScript("OnUpdate", nil) end)
    button:SetScript("OnClick", function(_, which)
        local shift = IsShiftKeyDown and IsShiftKeyDown()
        local ctrl = IsControlKeyDown and IsControlKeyDown()
        if which == "RightButton" then
            if ctrl then
                if Nav.Trip() then Nav.Stop() end
            elseif shift then
                if WS.UI and WS.UI.ToggleMap then WS.UI.ToggleMap() end
            elseif Nav.Trip() then WS.RouteSheet.ShowTrip()
            elseif WS.UI and WS.UI.ToggleMap then WS.UI.ToggleMap() end
        elseif shift then
            if WS.UI and WS.UI.ToggleDepartures then WS.UI.ToggleDepartures() end
        elseif badgeN > 0 and WS.FriendsUI then WS.FriendsUI.Open()
        else WS.Palette.Toggle() end
    end)
    button:HookScript("OnEnter", function(self)
        if GameTooltip and GameTooltip.SetOwner then
            GameTooltip:SetOwner(self, "ANCHOR_LEFT")
            GameTooltip:AddLine("Transit")
            local trip = Nav.Trip()
            if trip then
                local dest = type(trip.dest) == "table" and trip.dest.name or nil
                local st = WS.Pill and WS.Pill.State and WS.Pill.State()
                local what = st and (st.line1 or st.ringText)
                local line = "Going to " .. tostring(dest or "your destination")
                if type(what) == "string" and what ~= "" then line = line .. ": " .. what end
                GameTooltip:AddLine(line, C.teal[1], C.teal[2], C.teal[3])
            end
            if badgeN > 0 then
                GameTooltip:AddLine(badgeN == 1 and "1 friend wants to find you: click to answer." or (badgeN .. " friends want to find you: click to answer."), 0.94, 0.62, 0.15)
            end
            GameTooltip:AddLine("Click: Search places \194\183 Shift-click: Departures", 0.55, 0.58, 0.62)
            if trip then
                GameTooltip:AddLine("Right-click: Current route \194\183 Shift-right-click: Map \194\183 Ctrl-right-click: Stop", 0.55, 0.58, 0.62)
            else
                GameTooltip:AddLine("Right-click: Azeroth Map \194\183 Drag: Move", 0.55, 0.58, 0.62)
            end
            GameTooltip:Show()
        end
    end)
    button:HookScript("OnLeave", function() if GameTooltip and GameTooltip.Hide then GameTooltip:Hide() end end)
    place()
    paintBadge()
    return button
end

-- the count of pending friend requests (0 or nil hides the badge)
function MB.SetBadge(n)
    badgeN = math.max(0, math.floor(Num(n) or 0))
    paintBadge()
end
function MB.Badge() return badgeN end

local function phoneOn() return WS.Phone and WS.Phone.ModeOn() and true or false end

-- should the button be on the minimap: standalone and not hidden by the player
function MB.Wanted() return not phoneOn() and not K.DB().minimapHide end

-- show or hide the button to match the phone mode and the player's choice
function MB.Sync()
    if not MB.Wanted() then
        if button then button:Hide() end
        return
    end
    MB.Build()
    if button then place(); button:Show() end
end

-- /transit minimap: hide (true) or show (false) the button while standalone
function MB.SetHidden(v)
    K.DB().minimapHide = v and true or nil
    MB.Sync()
end
function MB.IsHidden() return K.DB().minimapHide and true or false end
WS.UI.ToggleMinimapButton = function()
    MB.SetHidden(not MB.IsHidden())
    if phoneOn() then WS.Print("the phone's own minimap button opens Transit while the phone is on.")
    else WS.Print(MB.IsHidden() and "minimap button hidden (/transit minimap shows it)." or "minimap button shown.") end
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
    local ok, err = pcall(MB.Sync)
    if not ok then WS.failures["minimap button"] = tostring(err) end
    ok, err = pcall(MB.Compartment)
    if not ok then WS.failures["addon compartment"] = tostring(err) end
    local Ph = WS.Phone
    if Ph and Ph.OnModeChange then Ph.OnModeChange(function() MB.Sync() end) end
end)
function MB.Button() return button end
