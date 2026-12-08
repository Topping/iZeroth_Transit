-------------------------------------------------------------------------------
--  Transit UI/PhoneApps.lua - Transit's apps on the iZeroth phone.
--  iZeroth (a separate, optional addon: ## OptionalDeps: iZeroth) is the phone;
--  when it is loaded with app SDK 2 or later Transit adds three apps to it:
--  Transit (the search and the route, hosted from UI/Palette.lua and
--  UI/RouteSheet.lua), Departures (UI/Departures.lua) and Map (UI/PhoneMap.lua).
--  Without iZeroth Transit runs standalone with its floating panels.
--  WS.Phone is what the rest of Transit talks to. It is a strict, explicit
--  adapter: only the iZeroth SDK calls listed in PHONE_API / PHONE_CONST below
--  are reachable (no wildcard forwarding to the iZeroth table). Standalone,
--  every one of them is a no-op stub (ModeOn/Available/IsShown answer false).
--  Ph.OnModeChange(fn) is Transit-side: fn(on) after the surfaces have moved
--  in or out of the phone (UI/Alerts.lua, UI/MinimapButton.lua listen).
--  Alerts (trip and friend notifications) live in UI/Alerts.lua.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
WS.PhoneApps = WS.PhoneApps or {}
local SDK_MIN = 2
local Z
if type(iZeroth) == "table" then
    local okZ, validZ = pcall(function()
        return (tonumber(iZeroth.SDK) or 0) >= SDK_MIN and type(iZeroth.RegisterApp) == "function"
    end)
    if okZ and validZ then Z = iZeroth end
end
local Ph = {}
WS.Phone = Ph
local K, Nav, State, Copy = WS.Kit, WS.Nav, WS.State, WS.Copy
local C = K.C

-- every iZeroth function Transit calls (SDK.md "Phone functions" / "Parts to build with"), and nothing else
local PHONE_API = { "ModeOn", "OnMode", "IsShown", "App", "Show", "Hide", "Home", "Toggle", "Open", "Back", "SyncBack",
    "SetMode", "EnsureApp", "RegisterApp", "Notify", "SetBadge", "SetIsland", "ClearIsland", "Title", "Scroller", "Rgb" }
-- layout constants (iZeroth's values when hosted; the same numbers standalone)
local PHONE_CONST = { SW = 280, SH = 600, TOP = 46, BOTTOM = 24, BLUE = { 0.298, 0.553, 0.965 } }

if not Z then
    -- standalone: no phone. Sizes for code that reads them, every call a harmless no-op.
    for k, v in pairs(PHONE_CONST) do Ph[k] = v end
    for _, name in ipairs(PHONE_API) do Ph[name] = function() end end
    function Ph.Available() return false end
    function Ph.ModeOn() return false end
    function Ph.IsShown() return false end
    function Ph.App() return nil end
    function Ph.Rgb() return { 1, 1, 1 } end
    function Ph.SetMode() WS.Print("the phone needs the iZeroth addon (app SDK " .. SDK_MIN .. " or later).") end
    function Ph.Toggle() Ph.SetMode() end
    function Ph.OnModeChange() end         -- the phone never switches on without iZeroth
    return
end

-- hosted: explicit forwarders, looked up on iZeroth at call time; a call iZeroth lacks is a no-op
for k, v in pairs(PHONE_CONST) do
    local okC, zv = pcall(function() return Z[k] end)
    if not okC then zv = nil end
    if type(v) == "number" then Ph[k] = WS.Num(tonumber(zv)) or v else Ph[k] = (type(zv) == type(v)) and zv or v end
end
local PHONE_BOOL = { ModeOn = true, IsShown = true }
for _, name in ipairs(PHONE_API) do
    local label = "Phone." .. name
    local isBool = PHONE_BOOL[name]
    Ph[name] = function(...)
        local okF, f = pcall(function() return Z[name] end)
        if okF and type(f) == "function" then
            local ok, a, b, c, d, e = WS.Quiet(label, f, ...)
            if not ok then
                if isBool then return false end
                if name == "Rgb" then return { 1, 1, 1 } end
                return nil
            end
            if isBool then return not WS.IsSecret(a) and a and true or false end
            return a, b, c, d, e
        end
        if isBool then return false end
        if name == "Rgb" then return { 1, 1, 1 } end
    end
end
function Ph.Available() return true end
local modeListeners = {}
function Ph.OnModeChange(fn) if type(fn) == "function" then modeListeners[#modeListeners + 1] = fn end end

-------------------------------------------------------------------------------
--  Transit: hosts the palette and the route sheet
-------------------------------------------------------------------------------
local transit = {}
local function transitHeight()
    if WS.FriendsUI and WS.FriendsUI.IsShown() then return WS.FriendsUI.ContentHeight() end
    if WS.RouteSheet.IsShown() then return WS.RouteSheet.ContentHeight() end
    return WS.Palette.ContentHeight()
end
-- the phone Settings page lists every switch in Nav.SETTINGS (same list as the RouteSheet popover)
local function navSwitch(d)
    local key = d.key
    return { d.label, function() return Nav.Settings()[key] end, function(v) Nav.SetSetting(key, v) end }
end
local function navSettings()
    local list = {}
    for i, d in ipairs(Nav.SETTINGS) do list[i] = navSwitch(d) end
    return list
end

Ph.RegisterApp({
    id = "transit", name = "Transit", glyph = "route", color = C.teal, ink = C.onTeal, order = 10,
    Build = function(page, body)
        local _, content = Ph.Scroller(body, 0, 0)
        if type(content) ~= "table" then return end
        content.measure = transitHeight
        content.SetContentHeight(Ph.SH)
        transit.content = content
        -- the search, the route and Find a friend share one page: each surface (UI/Surface.lua)
        -- gets the same typed host contract { parent, width, active, onShow, onBack, onEscape, onLayout, onToggle }
        local function host(h)
            h.parent, h.width, h.active = content, Ph.SW, Ph.ModeOn
            return h
        end
        local function backToSearch(close)
            return function()
                close()
                WS.Palette.Open()
                content.Reset()
            end
        end
        WS.Palette.Surface:Host(host({
            onShow = function() Ph.Show("transit"); Ph.SyncBack() end,
            onEscape = function() Ph.Home() end,
            onToggle = function()
                if Ph.IsShown() and Ph.App() == "transit" then Ph.Hide() else Ph.Open("transit") end
            end }))
        WS.RouteSheet.Surface:Host(host({
            onShow = function() Ph.Show("transit"); Ph.SyncBack() end,
            onLayout = function(h)
                content.SetContentHeight(h)
                content.Scroll(0)
            end,
            onBack = backToSearch(function() WS.RouteSheet.Close() end) }))
        if WS.FriendsUI then
            WS.FriendsUI.Surface:Host(host({
                onShow = function() Ph.Show("transit") end,
                onBack = backToSearch(function() WS.FriendsUI.Close() end) }))
        end
    end,
    OnShow = function() if transit.content then transit.content.Reset() end end,
    OnOpen = function(payload)
        if type(payload) == "table" and payload.friendReq and WS.FriendsUI then
            WS.FriendsUI.Open()
            return
        end
        if WS.Friends and WS.Friends.PendingCount() > 0 and WS.FriendsUI and not WS.RouteSheet.IsShown() then
            WS.FriendsUI.Open()
            return
        end
        if not (WS.Palette.IsShown() or WS.RouteSheet.IsShown() or (WS.FriendsUI and WS.FriendsUI.IsShown())) then
            if Nav.Trip() then WS.RouteSheet.ShowTrip() else WS.Palette.Open() end
        end
    end,
    CanBack = function()
        return (WS.FriendsUI and WS.FriendsUI.IsShown())
            or WS.RouteSheet.IsShown()
            or (WS.Palette.IsPickMode and WS.Palette.IsPickMode())
    end,
    OnBack = function()
        if WS.FriendsUI and WS.FriendsUI.IsShown() then
            WS.FriendsUI.Close(); WS.Palette.Open()
            if transit.content then transit.content.Reset() end
            return true
        end
        if WS.Palette.IsPickMode and WS.Palette.IsPickMode() then
            WS.Palette.CancelPick()
            if transit.content then transit.content.Reset() end
            return true
        end
        if WS.RouteSheet.IsShown() then
            WS.RouteSheet.Close(); WS.Palette.Open()
            if transit.content then transit.content.Reset() end
            return true
        end
        return false
    end,
    OnHide = function()
        local ok, eb = pcall(WS.Palette.Edit)
        if ok and eb then eb:ClearFocus() end
        if WS.Palette.IsPickMode and WS.Palette.IsPickMode() and Ph.App() ~= "transit" then
            WS.Palette.Close(true)
        end
    end,
    Widget = function() return Copy.TripSummary(Nav.Trip(), State.Now()) end,
    settings = navSettings(),
})

-------------------------------------------------------------------------------
--  Departures and Map: built in their own files, registered here
-------------------------------------------------------------------------------
local dep = WS.PhoneApps.departures or {}
Ph.RegisterApp({
    id = "departures", name = "Departures", glyph = "board", color = C.amber, ink = Ph.Rgb("3A2404"), order = 11,
    Build = dep.Build, OnShow = dep.OnShow, OnHide = dep.OnHide,
    Widget = function()
        local n = WS.Departures and WS.Departures.Next and WS.Departures.Next()
        if not n then return nil end
        return { label = "Next departure", icon = Copy.ICON[n.kind] or "boat",
            title = tostring(n.from or "?") .. "  →  " .. tostring(n.to or "?"),
            text = n.docked and "Boarding now" or ("Departs in " .. K.Dur(n.left or 0)) }
    end,
})
local map = WS.PhoneApps.map or {}
Ph.RegisterApp({
    id = "map", name = "Map", glyph = "map", color = Ph.BLUE, order = 12,
    Build = map.Build, OnShow = map.OnShow, OnHide = map.OnHide,
})

-------------------------------------------------------------------------------
--  Phone on or off: the search and the route move in or out of the phone
-------------------------------------------------------------------------------
Ph.OnMode(function(on)
    if on then Ph.EnsureApp("transit") end
    WS.Palette.Surface:Sync(); WS.RouteSheet.Surface:Sync()
    if WS.FriendsUI then WS.FriendsUI.Surface:Sync() end
    if WS.Departures then WS.Departures.Sync() end
    for _, fn in ipairs(modeListeners) do
        local ok, err = pcall(fn, on and true or false)
        if not ok then WS.failures["phone mode listener"] = tostring(err) end
    end
end)

local driver = CreateFrame("Frame")
driver:RegisterEvent("PLAYER_LOGIN")
driver:SetScript("OnEvent", function()
    -- the palette and the route sheet need their home in the phone before they are first opened
    local ok, err = pcall(Ph.EnsureApp, "transit")
    if not ok then WS.failures["phone transit"] = tostring(err) end
end)
