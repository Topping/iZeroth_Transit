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
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
WS.PhoneApps = WS.PhoneApps or {}
local SDK_MIN = 2
local Z = (type(iZeroth) == "table" and (tonumber(iZeroth.SDK) or 0) >= SDK_MIN
    and type(iZeroth.RegisterApp) == "function") and iZeroth or nil
local Ph = {}
WS.Phone = Ph
local K, Nav, State = WS.Kit, WS.Nav, WS.State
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
    return
end

-- hosted: explicit forwarders, looked up on iZeroth at call time; a call iZeroth lacks is a no-op
for k, v in pairs(PHONE_CONST) do
    local zv = Z[k]
    if type(v) == "number" then Ph[k] = tonumber(zv) or v else Ph[k] = (type(zv) == type(v)) and zv or v end
end
for _, name in ipairs(PHONE_API) do
    Ph[name] = function(...)
        local f = Z[name]
        if type(f) == "function" then return f(...) end
    end
end
function Ph.Available() return true end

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
    Widget = function()
        local trip = Nav.Trip()
        if not (trip and trip.res and trip.res.best) then return nil end
        local it, t = trip.res.best, State.Now()
        local l = Nav.CurrentLeg(it, t)
        local badge = l and WS.RouteSheet.Badge(l, t)
        if trip.stops and #trip.stops >= 2 then
            local idx, n = trip.stopIdx or 1, #trip.stops
            local frac = string.format("%d/%d", idx, n)
            if trip.pausedAtStop and idx < n then
                local nxt = trip.stops[idx + 1]
                local legPlan = trip.multi and trip.multi.legs and trip.multi.legs[idx + 1]
                local eta = (legPlan and legPlan.seconds) or (legPlan and legPlan.it and legPlan.it.seconds)
                return {
                    label = "Waiting · " .. frac,
                    title = "Next: " .. tostring(nxt and nxt.name or "?"),
                    text = "Tap Next in pill" .. (eta and (" · " .. K.Dur(eta)) or ""),
                }
            end
            return {
                label = "Navigating",
                title = frac .. " · " .. tostring(trip.dest and trip.dest.name or "?"),
                text = "Arrive in " .. K.Dur((it.arrive or t) - t) .. (l and (" · " .. WS.RouteSheet.LegText(l)) or "") .. (badge and (" · " .. badge) or ""),
            }
        end
        return { label = "Navigating", title = tostring(trip.dest and trip.dest.name or "?"),
            text = "Arrive in " .. K.Dur((it.arrive or t) - t) .. (l and (" · " .. WS.RouteSheet.LegText(l)) or "") .. (badge and (" · " .. badge) or "") }
    end,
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
        return { label = "Next departure", icon = WS.RouteSheet.ICON[n.kind] or "boat",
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
--  Notifications: trip started, arrival time changed, arrived, departures
-------------------------------------------------------------------------------
local tripMemo = {}              -- notifications already sent for the current trip
local function notify(title, text, glyph, payload) Ph.Notify("transit", title, text, glyph, payload) end
local function arriveIn(trip)
    local it = trip and trip.res and trip.res.best
    if not it then return nil end
    return (it.arrive or State.Now()) - State.Now(), it.arrive
end
Nav.On(function(ev, trip)
    if not Ph.ModeOn() then return end
    local name = trip and trip.dest and trip.dest.name or "your destination"
    local isMulti = trip and trip.stops and #trip.stops >= 2
    local frac = isMulti and string.format("%d/%d · ", trip.stopIdx or 1, #trip.stops) or ""
    if ev == "start" then
        tripMemo = { trip = trip }
        local left, at = arriveIn(trip)
        tripMemo.arrive = at
        notify("Navigating to " .. frac .. name, left and ("Arrive in " .. K.Dur(left)) or "", "route")
    elseif ev == "pause" then
        if isMulti and (trip.stopIdx or 1) < #trip.stops then
            local idx, n = trip.stopIdx or 1, #trip.stops
            local nxt = trip.stops[idx + 1]
            local nxtName = nxt and nxt.name or "next stop"
            notify("Arrived at " .. name, "Next: " .. nxtName .. " (" .. idx .. "/" .. n .. ")", "check")
        end
    elseif ev == "step" then
        local left, at = arriveIn(trip)
        tripMemo = { trip = trip, arrive = at }
        notify("Next stop " .. frac .. name, left and ("Arrive in " .. K.Dur(left)) or "", "route")
    elseif ev == "replan" then
        local left, at = arriveIn(trip)
        if at and tripMemo.trip == trip and tripMemo.arrive and math.abs(at - tripMemo.arrive) > 60 then
            notify("Route updated", "New arrival " .. K.Dur(left) .. " · to " .. name, "clock")
        end
        if tripMemo.trip == trip then tripMemo.arrive = at end
    elseif ev == "arrived" then
        notify("You have arrived", name, "check")
    end
end)
-- transport legs about to leave and tight catches (looked at once a second)
local function watchLegs()
    local trip = Nav.Trip()
    if not (trip and trip.res and trip.res.best) or trip.pausedAtStop then return end
    if tripMemo.trip ~= trip then tripMemo = { trip = trip, arrive = select(2, arriveIn(trip)) } end
    local t = State.Now()
    for _, l in ipairs(trip.res.best.legs) do
        if WS.RouteSheet.TRANSPORT[l.mode] then
            local key = l.mode .. ":" .. tostring(l.from and l.from.name)
            local left = l.depart + (l.wait or 0) - t
            local what = (WS.RouteSheet.MODE[l.mode] or l.mode) .. " to " .. WS.RouteSheet.TownOf(l.to)
            if l.tight and left > 0 and not tripMemo["tight" .. key] then
                tripMemo["tight" .. key] = true
                notify("Tight connection", what .. " leaves in " .. K.Dur(left), WS.RouteSheet.ICON[l.mode])
            elseif left > 0 and left <= 60 and not tripMemo["soon" .. key] then
                tripMemo["soon" .. key] = true
                notify(what, "Departs in " .. K.Dur(left), WS.RouteSheet.ICON[l.mode])
            end
        end
    end
end

-------------------------------------------------------------------------------
--  Phone on or off: the search and the route move in or out of the phone
-------------------------------------------------------------------------------
Ph.OnMode(function(on)
    if on then Ph.EnsureApp("transit") end
    WS.Palette.Surface:Sync(); WS.RouteSheet.Surface:Sync()
    if WS.FriendsUI then WS.FriendsUI.Surface:Sync() end
end)

-- Friend location request notifications, Dynamic Island pill, and badge
if WS.Friends then
    local function syncFriendBadge()
        local n = WS.Friends.PendingCount()
        Ph.SetBadge("transit", n > 0 and n or nil)
        if n == 0 then Ph.ClearIsland("transit_friend") end
    end
    WS.Friends.On(function(ev, a)
        if not Ph.ModeOn() then return end
        if ev == "request" and a then
            syncFriendBadge()
            local payload = { friendReq = a.id }
            notify(a.short .. " wants to find you", "Tap to share your location", "locate", payload)
            Ph.SetIsland("transit_friend", {
                text = a.short .. " wants to find you",
                icon = "locate",
                color = C.teal,
                duration = 0,
                app = "transit",
                payload = payload,
            })
        elseif ev == "handled" or ev == "expired" then
            syncFriendBadge()
        elseif ev == "located" and a then
            if not (Ph.IsShown() and Ph.App() == "transit") then
                notify("Found " .. a.name, "Route calculated", "locate")
            end
        elseif (ev == "denied" or ev == "instance" or ev == "timeout") and a then
            if not (Ph.IsShown() and Ph.App() == "transit") then
                notify("Find a friend", a.message or "", "locate")
            end
        end
    end)
end

local driver = CreateFrame("Frame")
local acc = 0
driver:SetScript("OnUpdate", function(_, dt)
    acc = acc + (dt or 0)
    if acc < 1 then return end
    acc = 0
    if Ph.ModeOn() then watchLegs() end
end)
driver:RegisterEvent("PLAYER_LOGIN")
driver:SetScript("OnEvent", function()
    -- the palette and the route sheet need their home in the phone before they are first opened
    local ok, err = pcall(Ph.EnsureApp, "transit")
    if not ok then WS.failures["phone transit"] = tostring(err) end
end)
