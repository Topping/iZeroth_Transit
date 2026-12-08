-------------------------------------------------------------------------------
--  Transit UI/Alerts.lua - trip and Find-a-friend alerts, whatever the surface.
--  What to say: trip started / next stop / route updated / arrived (Nav.On),
--  transport legs about to leave and tight catches (looked at once a second),
--  and incoming friend location requests (WS.Friends.On).
--  Where to say it:
--    phone mode (WS.Phone.ModeOn())   the iZeroth phone, through the WS.Phone
--                                     adapter only: Notify / SetBadge / SetIsland
--    standalone                       a small toast stacked under TransitPill
--                                     (top centre when the pill is hidden):
--                                     trip toasts open the route sheet when
--                                     clicked, friend toasts carry Accept and
--                                     Decline; pending requests also badge
--                                     TransitMinimapButton (MinimapButton.SetBadge)
--  Toasts never take the keyboard and close themselves; nothing here is secure.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local AL = {}
WS.Alerts = AL
local K, Nav, State, Copy = WS.Kit, WS.Nav, WS.State, WS.Copy
local C, SIZE = K.C, K.SIZE

local TOAST_W, TOAST_H, TOAST_H_ASK, GAP, MAX_TOASTS = 320, 58, 94, 6, 3
local TRIP_FOR = 6           -- seconds a trip toast stays up
local INK = { 0.016, 0.204, 0.173 }

local function now() return GetTime and GetTime() or 0 end
-- the phone adapter when the phone is on, else nil (standalone, or iZeroth switched off)
local function phone()
    local Ph = WS.Phone
    if Ph and Ph.ModeOn() then return Ph end
    return nil
end

-------------------------------------------------------------------------------
--  Toasts (standalone)
-------------------------------------------------------------------------------
local toasts = {}            -- the alerts on screen, top first: { key, title, text, glyph, ask, onClick, onAccept, onDecline, untilT, frame }
local pool = {}              -- toast frames not in use
local pillWas                -- was the pill up at the last layout
local driver = CreateFrame("Frame")
local acc = 0

local function syncDriver()
    if #toasts > 0 or (Nav and Nav.Trip and Nav.Trip() ~= nil) then
        driver:Show()
    else
        acc = 0
        driver:Hide()
    end
end

local function dismissAt(i)
    local a = table.remove(toasts, i)
    if not a then return end
    local f = a.frame
    a.frame, f.alert = nil, nil
    K.FadeOut(f, function() if not f.alert then pool[#pool + 1] = f end end)
end
local function indexOf(key) for i, a in ipairs(toasts) do if a.key == key then return i end end end

local function toastClick(self)
    local a = self.alert
    if not a then return end
    local i = indexOf(a.key)
    if i then dismissAt(i) end
    AL.Layout()
    syncDriver()
    if a.onClick then a.onClick() end
end
local function closeClick(self)
    local a = self.toast.alert
    local i = a and indexOf(a.key)
    if i then dismissAt(i); AL.Layout(); syncDriver() end
end
local function acceptClick(self) local a = self.toast.alert; if a and a.onAccept then a.onAccept() end end
local function declineClick(self) local a = self.toast.alert; if a and a.onDecline then a.onDecline() end end

local function makeToast()
    local f = CreateFrame("Button", nil, UIParent)
    f:SetSize(TOAST_W, TOAST_H)
    f:SetFrameStrata("HIGH")
    f:Hide()
    K.Panel(f, { shadow = 0.45 })
    f.tile = K.Tex(f, "squircle", "ARTWORK", 0)
    f.tile:SetSize(32, 32); f.tile:SetPoint("TOPLEFT", f, "TOPLEFT", 12, -13)
    f.icon = K.Icon(f, "route", 18, INK, 1, "OVERLAY")
    f.icon:SetPoint("CENTER", f.tile, "CENTER")
    f.title = K.Text(f, SIZE.body, C.text, "medium", { width = TOAST_W - 56 - 36 })
    f.title:SetPoint("TOPLEFT", f, "TOPLEFT", 56, -13)
    f.text = K.Text(f, SIZE.small, C.text2, "regular", { width = TOAST_W - 56 - 36 })
    f.text:SetPoint("TOPLEFT", f.title, "BOTTOMLEFT", 0, -4)
    f.close = K.Button(f, nil, "ghost", { icon = "close", height = 22, onClick = closeClick })
    f.close:SetWidth(22); f.close.fill:SetAlpha(0)
    f.close:SetPoint("TOPRIGHT", f, "TOPRIGHT", -8, -8)
    f.accept = K.Button(f, "Accept", "primary", { height = 26, onClick = acceptClick })
    f.accept:SetWidth(100); f.accept:SetPoint("BOTTOMLEFT", f, "BOTTOMLEFT", 56, 12)
    f.decline = K.Button(f, "Decline", "ghost", { height = 26, onClick = declineClick })
    f.decline:SetWidth(100); f.decline:SetPoint("LEFT", f.accept, "RIGHT", 8, 0)
    f.close.toast, f.accept.toast, f.decline.toast = f, f, f
    WS.Quiet("RegisterForClicks", f.RegisterForClicks, f, "LeftButtonUp")
    f:SetScript("OnClick", toastClick)
    return f
end

local function paint(f, a)
    f.alert = a
    f:SetHeight(a.ask and TOAST_H_ASK or TOAST_H)
    K.SetIcon(f.icon, a.glyph or "route")
    K.Tint(f.tile, a.color or C.teal, 1)
    f.title:SetText(a.title or "")
    f.text:SetText(a.text or "")
    f.accept:SetShown(a.ask and true or false)
    f.decline:SetShown(a.ask and true or false)
end

-- stack the toasts under the pill (top centre without it), first toast on top
function AL.Layout()
    local P = WS.Pill
    local pill = P and P.IsShown() and P.Frame and P.Frame()
    pillWas = pill and true or false
    local prev
    for _, a in ipairs(toasts) do
        local f = a.frame
        f:ClearAllPoints()
        if prev then f:SetPoint("TOP", prev, "BOTTOM", 0, -GAP)
        elseif pill then f:SetPoint("TOP", pill, "BOTTOM", 0, -8)
        else f:SetPoint("TOP", UIParent, "TOP", 0, -64) end
        prev = f
    end
end

-- show (or update, same key) a toast: { key, title, text, glyph, color, ask, duration, onClick, onAccept, onDecline }
function AL.Toast(a)
    local i = indexOf(a.key)
    if i then
        a.frame = toasts[i].frame
        toasts[i] = a
    else
        -- at most MAX_TOASTS: the oldest that is not a question makes room
        while #toasts >= MAX_TOASTS do
            local drop = 1
            for j, o in ipairs(toasts) do if not o.ask then drop = j; break end end
            dismissAt(drop)
        end
        a.frame = table.remove(pool) or makeToast()
        toasts[#toasts + 1] = a
    end
    a.untilT = a.duration and (now() + a.duration) or nil
    paint(a.frame, a)
    AL.Layout()
    if not a.frame:IsShown() or a.frame.__closing then K.FadeIn(a.frame) end
    syncDriver()
    return a
end

function AL.Dismiss(key)
    local i = indexOf(key)
    if i then dismissAt(i); AL.Layout(); syncDriver() end
end
-- drop every toast whose key starts with prefix (all with nil)
function AL.Clear(prefix)
    for i = #toasts, 1, -1 do
        if not prefix or string.sub(toasts[i].key, 1, #prefix) == prefix then dismissAt(i) end
    end
    AL.Layout()
    syncDriver()
end

-------------------------------------------------------------------------------
--  Saying it: the phone when it is on, else a toast
-------------------------------------------------------------------------------
-- opts.standalone = false: phone only (the pill already says it standalone); opts.key: replaces an earlier toast
local function notify(title, text, glyph, payload, opts)
    local Ph = phone()
    if Ph then Ph.Notify("transit", title, text, glyph, payload); return end
    opts = opts or {}
    if opts.standalone == false then return end
    AL.Toast({ key = opts.key or ("trip:" .. title), title = title, text = text, glyph = glyph, duration = opts.duration or TRIP_FOR,
        color = opts.color, onClick = opts.onClick or function() if Nav.Trip() then WS.RouteSheet.ShowTrip() end end })
end
AL.Notify = notify

-------------------------------------------------------------------------------
--  Trip: started, next stop, route updated, arrived, legs about to leave
-------------------------------------------------------------------------------
local tripMemo = {}          -- alerts already given for the current trip
local function arriveIn(trip)
    local it = trip and trip.res and trip.res.best
    if not it then return nil end
    return (it.arrive or State.Now()) - State.Now(), it.arrive
end
local PILL_SAYS = { standalone = false }   -- start / step / pause: the pill shows these standalone

Nav.On(function(ev, trip)
    local name = trip and trip.dest and trip.dest.name or "your destination"
    local isMulti = trip and trip.stops and #trip.stops >= 2
    local frac = isMulti and string.format("%d/%d · ", trip.stopIdx or 1, #trip.stops) or ""
    if ev == "start" then
        AL.Clear("trip:")
        tripMemo = { trip = trip }
        local left, at = arriveIn(trip)
        tripMemo.arrive = at
        notify("Navigating to " .. frac .. name, left and ("Arrive in " .. K.Dur(left)) or "", "route", nil, PILL_SAYS)
    elseif ev == "pause" then
        if isMulti and (trip.stopIdx or 1) < #trip.stops then
            local idx, n = trip.stopIdx or 1, #trip.stops
            local nxt = trip.stops[idx + 1]
            local nxtName = nxt and nxt.name or "next stop"
            notify("Arrived at " .. name, "Next: " .. nxtName .. " (" .. idx .. "/" .. n .. ")", "check", nil, PILL_SAYS)
        end
    elseif ev == "step" then
        local left, at = arriveIn(trip)
        tripMemo = { trip = trip, arrive = at }
        notify("Next stop " .. frac .. name, left and ("Arrive in " .. K.Dur(left)) or "", "route", nil, PILL_SAYS)
    elseif ev == "replan" then
        local left, at = arriveIn(trip)
        if at and tripMemo.trip == trip and tripMemo.arrive and math.abs(at - tripMemo.arrive) > 60 then
            notify("Route updated", "New arrival " .. K.Dur(left) .. " · to " .. name, "clock", nil, { key = "trip:replan" })
        end
        if tripMemo.trip == trip then tripMemo.arrive = at end
    elseif ev == "arrived" then
        AL.Clear("trip:")
        notify("You have arrived", name, "check", nil, { key = "trip:arrived", onClick = function() end })
    elseif ev == "stop" then
        AL.Clear("trip:")
    end
    syncDriver()
end)

-- transport legs about to leave and tight catches (looked at once a second)
local function watchLegs()
    local trip = Nav.Trip()
    if not (trip and trip.res and trip.res.best) or trip.pausedAtStop then return end
    if tripMemo.trip ~= trip then tripMemo = { trip = trip, arrive = select(2, arriveIn(trip)) } end
    local t = State.Now()
    for _, l in ipairs(trip.res.best.legs) do
        if Copy.TRANSPORT[l.mode] then
            local key = l.mode .. ":" .. tostring(l.from and l.from.name)
            local left = l.depart + (l.wait or 0) - t
            local what = (Copy.MODE[l.mode] or l.mode) .. " to " .. Copy.TownOf(l.to)
            if l.tight and left > 0 and not tripMemo["tight" .. key] then
                tripMemo["tight" .. key] = true
                notify("Tight connection", what .. " leaves in " .. K.Dur(left), Copy.ICON[l.mode], nil, { key = "trip:leg:" .. key, color = C.amber })
            elseif left > 0 and left <= 60 and not tripMemo["soon" .. key] then
                tripMemo["soon" .. key] = true
                notify(what, "Departs in " .. K.Dur(left), Copy.ICON[l.mode], nil, { key = "trip:leg:" .. key })
            end
        end
    end
end
AL.WatchLegs = watchLegs

-------------------------------------------------------------------------------
--  Find a friend: incoming requests, answers to ours
-------------------------------------------------------------------------------
local function pending() return (WS.Friends and WS.Friends.PendingCount()) or 0 end

-- the pending count on the launcher that is live: the phone's Transit icon, else the minimap button
local function syncBadge()
    local n = pending()
    local Ph = phone()
    if Ph then
        Ph.SetBadge("transit", n > 0 and n or nil)
        if n == 0 then Ph.ClearIsland("transit_friend") end
    end
    local MB = WS.MinimapButton
    if MB and MB.SetBadge then MB.SetBadge(n) end
end
AL.SyncBadge = syncBadge

local function friendsOpen() return WS.FriendsUI and WS.FriendsUI.IsShown() end

local function friendToast(req)
    local id = req.id
    AL.Toast({ key = "friend:" .. tostring(id), title = req.short .. " wants to find you", text = "Share your location?", glyph = "locate", ask = true,
        onAccept = function() WS.Friends.Accept(id) end,
        onDecline = function() WS.Friends.Decline(id) end,
        onClick = function() if WS.FriendsUI then WS.FriendsUI.Open() end end })
end

if WS.Friends then
    WS.Friends.On(function(ev, a)
        local Ph = phone()
        if ev == "request" and a then
            syncBadge()
            if Ph then
                local payload = { friendReq = a.id }
                Ph.Notify("transit", a.short .. " wants to find you", "Tap to share your location", "locate", payload)
                Ph.SetIsland("transit_friend", {
                    text = a.short .. " wants to find you",
                    icon = "locate",
                    color = C.teal,
                    duration = 0,
                    app = "transit",
                    payload = payload,
                })
            else
                friendToast(a)
            end
        elseif ev == "handled" or ev == "expired" then
            if a then AL.Dismiss("friend:" .. tostring(a.id)) end
            syncBadge()
        elseif ev == "located" and a then
            if Ph and not (Ph.IsShown() and Ph.App() == "transit") then
                Ph.Notify("transit", "Found " .. a.name, "Route calculated", "locate")
            end
        elseif (ev == "denied" or ev == "instance" or ev == "timeout") and a then
            if Ph then
                if not (Ph.IsShown() and Ph.App() == "transit") then Ph.Notify("transit", "Find a friend", a.message or "", "locate") end
            elseif not friendsOpen() then
                notify("Find a friend", a.message or "", "locate", nil, { key = "friend:out", onClick = function() if WS.FriendsUI then WS.FriendsUI.Open() end end })
            end
        end
    end)
end

-------------------------------------------------------------------------------
--  The phone switched on or off: toasts give way to the phone, badges follow
-------------------------------------------------------------------------------
function AL.Sync()
    if phone() then
        AL.Clear()
    else
        -- back to standalone: requests still waiting get their toast again
        for _, req in ipairs(WS.Friends and WS.Friends.Incoming() or {}) do
            if not indexOf("friend:" .. tostring(req.id)) then friendToast(req) end
        end
    end
    syncBadge()
end

local function onUpdate(dt)
    acc = acc + (dt or 0)
    if acc < 0.25 then return end
    local full = acc >= 1
    if #toasts > 0 then
        local P = WS.Pill
        if (P and P.IsShown() and true or false) ~= pillWas then AL.Layout() end
    end
    if not full then return end
    acc = 0
    local t, gone = now(), false
    for i = #toasts, 1, -1 do
        local u = toasts[i].untilT
        if u and t >= u then dismissAt(i); gone = true end
    end
    if gone then AL.Layout() end
    watchLegs()
    syncDriver()
end

local function safeUpdate(_, dt)
    if not driver:IsShown() then return end
    local ok, err = pcall(onUpdate, dt)
    if not ok and WS.failures and not WS.failures["alerts"] then
        WS.failures["alerts"] = tostring(err)
        if WS.Print then WS.Print("|cffff6060error|r in alerts: " .. tostring(err)) end
    end
end

driver:SetScript("OnUpdate", safeUpdate)
driver:RegisterEvent("PLAYER_LOGIN")
driver:SetScript("OnEvent", function()
    local Ph = WS.Phone
    if Ph and Ph.OnModeChange then Ph.OnModeChange(AL.Sync) end
    syncBadge()
end)
syncDriver()
AL.Driver = driver

-- for tests
function AL.State()
    local out = { toasts = {}, pending = pending() }
    for i, a in ipairs(toasts) do
        local f = a.frame
        out.toasts[i] = { key = a.key, title = f.title:GetText(), text = f.text:GetText(), ask = a.ask and true or false, shown = f:IsShown() }
    end
    return out
end
function AL.Toasts() return toasts end
