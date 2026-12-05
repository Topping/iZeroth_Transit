-------------------------------------------------------------------------------
--  Transit UI/RouteSheet.lua - the route sheet: total time and destination,
--  alternatives as chips, a timeline (clock offsets, a rail of ring dots joined
--  by a teal line - dashed on foot, solid on vehicles - places, and each leg's
--  "icon + description + duration"), live departure badges, "Follow the
--  spirit" and a settings popover. Draggable; the position is remembered.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local S = {}
WS.RouteSheet = S
local K, Cat, Nav, State = WS.Kit, WS.Catalog, WS.Nav, WS.State
local C, A, SIZE = K.C, K.A, K.SIZE
local floor = math.floor

local W, RAIL_X, PLACE_X, STOP_H = 360, 70, 88, 50
S.MODE = { walk = "Walk", ride = "Ride", fly = "Flight", boat = "Boat", zeppelin = "Zeppelin", tram = "Tram", portal = "Portal", hearth = "Hearthstone", teleport = "Teleport" }
S.ICON = { walk = "walk", ride = "mount", fly = "flight", boat = "boat", zeppelin = "zeppelin", tram = "tram", portal = "portal", hearth = "hearth", teleport = "teleport" }
S.TRANSPORT = { boat = true, zeppelin = true, tram = true }
local GROUND = { walk = true, ride = true }
local PLACE_WORD = { zeppelin = "tower", boat = "dock", tram = "station" }

local frame, headline, subtitle, status, followBtn, settingsBtn, popover
local chips, stops = {}, {}
local view                      -- { title, entry, dest, res, ctx, sel, loading, err, demo, trip }

-- Two contexts, as in UI/Palette.lua: the floating sheet and one hosted in a parent (phone mode).
local floating = { W = W, RAIL_X = RAIL_X, PLACE_X = PLACE_X, chips = chips, stops = stops }
local hosted = nil
local cx = floating
local function swap(to)
    if to == cx then return end
    cx.frame, cx.headline, cx.subtitle, cx.status, cx.followBtn, cx.settingsBtn = frame, headline, subtitle, status, followBtn, settingsBtn
    cx = to
    frame, headline, subtitle, status, followBtn, settingsBtn = to.frame, to.headline, to.subtitle, to.status, to.followBtn, to.settingsBtn
    chips, stops, W, RAIL_X, PLACE_X = to.chips, to.stops, to.W, to.RAIL_X, to.PLACE_X
end
local function sync()
    local want = (hosted and hosted.host.active()) and hosted or floating
    if want ~= cx then
        if frame and frame:IsShown() then frame:Hide() end
        swap(want)
    end
end
-- host = { parent, width, onShow(), onBack(), active() -> bool } or nil
function S.Host(host)
    if not host then if cx == hosted then swap(floating) end; hosted = nil; return end
    if hosted then hosted.host = host; return end
    hosted = { W = host.width, RAIL_X = 58, PLACE_X = 74, chips = {}, stops = {}, host = host }
end
function S.Hosted() return cx.host ~= nil end
S.Sync = sync
function S.ContentHeight() return frame and frame.__contentH or 0 end

-------------------------------------------------------------------------------
--  Words
-------------------------------------------------------------------------------
local function yd(n)
    n = floor((n or 0) + 0.5)
    if n >= 1000 then return string.format("%d,%03d", floor(n / 1000), n % 1000) end
    return tostring(n)
end
S.Yards = yd
function S.PlaceName(p, nextLeg)
    local n = p and p.name or "?"
    if n == "You" or n == "Start" then return "Your location" end
    n = string.gsub(n, "^Hearthstone: ", "")
    n = string.gsub(n, "%s*%(.-%)", "")
    local w = nextLeg and PLACE_WORD[nextLeg.mode]
    if w and not string.find(string.lower(n), w, 1, true) then n = n .. " " .. (nextLeg.mode == "zeppelin" and "zeppelin tower" or w) end
    return n
end
local function town(p) return Cat.Town(string.gsub(p and p.name or "?", "^Hearthstone: ", "")) end
S.TownOf = town
function S.LegText(l)
    local m = l.mode
    if m == "walk" then return "Walk " .. yd(l.yards) .. " yd"
    elseif m == "ride" then return "Ride " .. yd(l.yards) .. " yd"
    elseif m == "fly" then return "Fly to " .. town(l.to) .. ((l.via and #l.via > 0) and (" · " .. #l.via .. (#l.via == 1 and " stop" or " stops")) or "")
    elseif S.TRANSPORT[m] then return S.MODE[m] .. " to " .. town(l.to)
    elseif m == "portal" then return "Portal to " .. town(l.to)
    elseif m == "hearth" then return "Hearthstone to " .. town(l.to)
    elseif m == "teleport" then return string.match(l.to.name or "", "^(.*): ") or string.gsub(l.to.name or "Teleport", "%s*%(.-%)", "") end
    return m
end
-- the live badge of a leg (departures, cooldowns) -> text, colour
function S.Badge(l, t)
    if S.TRANSPORT[l.mode] then
        local left = l.depart + (l.wait or 0) - t
        if left < 0 then return "departed", C.text2 end
        local s = "departs " .. (l.estimatedWait and "about " or "") .. K.Dur(left)
        if l.tight then return "tight · " .. s, C.amber end
        return s, C.teal
    elseif (l.mode == "hearth" or l.mode == "teleport") and (l.wait or 0) > 0.5 then
        local left = l.depart + l.wait - t
        if left > 0 then return "ready " .. K.Dur(left), C.teal end
    end
    return nil
end

local function firstVehicle(it) for _, l in ipairs(it.legs) do if not GROUND[l.mode] then return l end end end
-- chip labels: the distinguishing leg + total ("Zeppelin · 10:56", "Via Grom'gol · 14:27")
function S.ChipLabels(its)
    local out = {}
    for i, it in ipairs(its) do
        local f, label = firstVehicle(it), nil
        if not f then label = (it.legs[1] and it.legs[1].mode == "ride") and "Ride" or "Walk"
        else
            local unique = true
            for j, o in ipairs(its) do local g = j ~= i and firstVehicle(o); if g and g.mode == f.mode then unique = false end end
            if unique then label = S.MODE[f.mode] or f.mode
            else
                for _, l in ipairs(it.legs) do
                    if not GROUND[l.mode] then
                        local tn, shared = town(l.to), false
                        for j, o in ipairs(its) do
                            if j ~= i then for _, ol in ipairs(o.legs) do if not GROUND[ol.mode] and town(ol.to) == tn then shared = true end end end
                        end
                        if not shared then label = "Via " .. tn; break end
                    end
                end
            end
        end
        out[i] = (label or ("Option " .. i)) .. " · " .. K.Dur(it.seconds)
    end
    return out
end

-- the itineraries of a view (the followed one replaced by the trip's latest re-plan)
local function itineraries(v)
    local its = {}
    if not (v and v.res and v.res.best) then return its end
    its[1] = v.res.best
    for i, a in ipairs(v.res.alternatives or {}) do its[i + 1] = a end
    local trip = v.trip
    if trip and trip == Nav.Trip() and its[trip.sel] then its[trip.sel] = trip.res.best end
    return its
end
S.Itineraries = itineraries

-------------------------------------------------------------------------------
--  Timeline pieces
-------------------------------------------------------------------------------
local function stopRow(i)
    local s = stops[i]
    if s then return s end
    s = {}
    s.clock = K.Text(frame, SIZE.small, C.text2, "medium", { justify = "RIGHT", width = 46 })
    s.dot = K.Tex(frame, "ring-sm", "ARTWORK", 2)
    s.dot:SetSize(11, 11)
    s.place = K.Text(frame, SIZE.body, C.text, "medium")
    s.badgeFrame = CreateFrame("Frame", nil, frame)
    s.badgeFrame:SetHeight(18)
    s.badgeBg = K.PillShape(s.badgeFrame, 18, "ARTWORK", 0)
    s.badge = K.Text(s.badgeFrame, SIZE.label, C.teal, "medium", { justify = "CENTER" })
    s.badge:SetPoint("CENTER")
    s.icon = K.Icon(frame, "walk", 14, C.text2)
    s.line = K.Text(frame, SIZE.small, C.text2, "regular")
    s.solid = K.Solid(frame, "ARTWORK", C.teal, 1, 1)
    s.solid:SetWidth(2)
    s.dash = frame:CreateTexture(nil, "ARTWORK", nil, 1)
    s.dash:SetTexture(K.Media("dash"), "REPEAT", "REPEAT")
    s.dash:SetWidth(8)
    K.Tint(s.dash, C.teal, 1)
    stops[i] = s
    return s
end
local function hideStop(s)
    for _, k in ipairs({ "clock", "dot", "place", "badgeFrame", "icon", "line", "solid", "dash" }) do s[k]:Hide() end
end

local function paintBadge(s, l, t)
    local text, col = nil, nil
    if l then text, col = S.Badge(l, t) end
    if not text then s.badgeFrame:Hide(); s.badgeText = nil; return end
    s.badge:SetText(text)
    K.Color(s.badge, col)
    s.badgeBg:SetVertexColor(col[1], col[2], col[3], col == C.text2 and 0.10 or 0.16)
    s.badgeFrame:SetWidth(floor(K.TextWidth(s.badge, SIZE.label) + 16 + 0.5))
    s.badgeFrame:Show()
    s.badgeText = text
end

-------------------------------------------------------------------------------
--  Render
-------------------------------------------------------------------------------
local function render()
    if not (frame and view) then return end
    local its = itineraries(view)
    local it = its[view.sel or 1] or its[1]
    for _, c in ipairs(chips) do c:Hide() end
    for _, s in ipairs(stops) do hideStop(s) end
    subtitle:SetText("to " .. (view.title or "?"))
    local y = -60
    if view.loading or view.err or not it then
        headline:SetText(view.loading and "…" or "No route")
        status:SetText(view.loading and "Finding the fastest way" or tostring(view.err or "No way found"))
        status:ClearAllPoints(); status:SetPoint("TOPLEFT", frame, "TOPLEFT", 20, y - 6); status:Show()
        y = y - 40
        followBtn:Disable(); followBtn:SetAlpha(0.4)
    else
        status:Hide()
        followBtn:Enable(); followBtn:SetAlpha(1)
        headline:SetText(K.Dur(it.seconds))
        -- chips
        if #its > 1 then
            local labels, x = S.ChipLabels(its), 20
            local wrap = cx.host ~= nil          -- the phone is narrow: chips wrap to more rows
            for i, lab in ipairs(labels) do
                local c = chips[i]
                if not c then
                    c = K.Chip(frame, "", {})
                    local idx = i
                    c:SetScript("OnClick", function() S.Select(idx) end)
                    chips[i] = c
                end
                c:SetLabel(lab)
                c:SetSelected(i == (view.sel or 1))
                local cw = wrap and floor(K.TextWidth(c.text, SIZE.small) + 24 + 0.5) or nil
                if wrap and x > 20 and x + cw > W - 16 then x = 20; y = y - 32 end
                c:ClearAllPoints(); c:SetPoint("TOPLEFT", frame, "TOPLEFT", x, y)
                c:Show()
                x = x + (cw or c:GetWidth() or 100) + 6
            end
            y = y - 26 - 18
        else
            y = y - 6
        end
        -- timeline
        local legs, t0, t = it.legs, it.legs[1] and it.legs[1].depart or 0, State.Now()
        if view.demo and view.t0 then t0 = view.t0 end
        for i = 1, #legs + 1 do
            local s, l, prev = stopRow(i), legs[i], legs[i - 1]
            s.clock:ClearAllPoints(); s.clock:SetPoint("TOPRIGHT", frame, "TOPLEFT", RAIL_X - 14, y - 1)
            s.clock:SetText(i == 1 and "now" or K.Dur((l and l.depart or it.arrive) - t0))
            s.dot:ClearAllPoints(); s.dot:SetPoint("CENTER", frame, "TOPLEFT", RAIL_X, y - 8)
            K.Tint(s.dot, C.teal, 1)
            s.place:ClearAllPoints(); s.place:SetPoint("TOPLEFT", frame, "TOPLEFT", PLACE_X, y)
            s.place:SetWidth(W - PLACE_X - 20 - ((l and S.Badge(l, t)) and 96 or 0))
            s.place:SetText(i == 1 and S.PlaceName(l and l.from) or (l and S.PlaceName(prev.to, l)) or (view.title or S.PlaceName(prev.to)))
            K.Color(s.place, C.text)
            s.badgeFrame:ClearAllPoints(); s.badgeFrame:SetPoint("TOPRIGHT", frame, "TOPRIGHT", -20, y + 1)
            paintBadge(s, l, t)
            s.clock:Show(); s.dot:Show(); s.place:Show()
            if l then
                K.SetIcon(s.icon, S.ICON[l.mode] or "walk")
                s.icon:ClearAllPoints(); s.icon:SetPoint("TOPLEFT", frame, "TOPLEFT", PLACE_X, y - 20)
                s.line:ClearAllPoints(); s.line:SetPoint("TOPLEFT", frame, "TOPLEFT", PLACE_X + 20, y - 21)
                s.line:SetWidth(W - PLACE_X - 40)
                s.line:SetText(S.LegText(l) .. " · " .. K.Dur(l.arrive - l.depart))
                s.icon:Show(); s.line:Show()
                local seg = GROUND[l.mode] and s.dash or s.solid
                local top, h = y - 8 - 8, STOP_H - 16
                seg:ClearAllPoints()
                seg:SetPoint("TOP", frame, "TOPLEFT", RAIL_X, top)
                seg:SetHeight(h)
                if seg == s.dash then s.dash:SetTexCoord(0, 1, 0, h / 16) end
                seg:Show()
                y = y - STOP_H
            else
                y = y - 26
            end
        end
    end
    -- bottom
    y = y - 8
    frame.div:ClearAllPoints()
    frame.div:SetPoint("TOPLEFT", frame, "TOPLEFT", 1, y); frame.div:SetPoint("TOPRIGHT", frame, "TOPRIGHT", -1, y)
    y = y - 14
    followBtn:ClearAllPoints(); followBtn:SetPoint("TOPLEFT", frame, "TOPLEFT", 20, y)
    settingsBtn:ClearAllPoints(); settingsBtn:SetPoint("TOPRIGHT", frame, "TOPRIGHT", -20, y)
    local following = view.trip and view.trip == Nav.Trip() and view.trip.sel == view.sel
    followBtn.text:SetText(following and "Navigating" or "Start")
    if cx.host then
        -- phone: Start fills the row; while navigating a square stop button sits beside it
        settingsBtn:SetShown(following and true or false)
        followBtn:SetWidth(following and (W - 40 - 44) or (W - 40))
    end
    frame:SetHeight(-(y - 36 - 18))
    frame.__contentH = -(y - 36 - 18)
    view.rendered = it
    view.renderedRes = view.trip and view.trip.res or nil
end
S.Render = render

-------------------------------------------------------------------------------
--  Settings popover
-------------------------------------------------------------------------------
local function settingsChanged()
    Nav.SettingsChanged()
    if view and not view.trip and not view.demo and view.dest then S.Replan() end
end
local function buildPopover()
    local pw = 252
    popover = CreateFrame("Frame", nil, UIParent)
    popover:SetFrameStrata("FULLSCREEN_DIALOG")
    popover:SetSize(pw, 300)
    popover:EnableMouse(true)
    popover:Hide()
    K.Panel(popover)
    local y = -16
    local function lab(text)
        local l = K.Text(popover, SIZE.label, C.text2, "medium")
        l:SetPoint("TOPLEFT", popover, "TOPLEFT", 16, y); l:SetText(text)
        y = y - 18
    end
    lab("Route")
    popover.toggles = {
        K.Toggle(popover, "Use hearthstone", function() return Nav.Settings().useHearth end, function(v) Nav.Settings().useHearth = v; settingsChanged() end, pw - 32),
        K.Toggle(popover, "Use class teleports", function() return Nav.Settings().useTeleports end, function(v) Nav.Settings().useTeleports = v; settingsChanged() end, pw - 32),
        K.Toggle(popover, "Route on the minimap", function() return Nav.Settings().minimapRoute end, function(v) Nav.Settings().minimapRoute = v end, pw - 32),
        K.Toggle(popover, "Route to corpse when dead", function() return Nav.Settings().corpseRoute end, function(v) Nav.Settings().corpseRoute = v end, pw - 32),
        K.Toggle(popover, "Phone (iZeroth)", function() return WS.Phone ~= nil and WS.Phone.ModeOn() end, function(v)
            popover:Hide()
            if WS.Phone then WS.Phone.SetMode(v) end
        end, pw - 32),
    }
    for _, t in ipairs(popover.toggles) do t:SetPoint("TOPLEFT", popover, "TOPLEFT", 16, y); y = y - 32 end
    y = y - 8
    popover.stop = K.Button(popover, "Stop navigation", "ghost", { height = 32, onClick = function() Nav.Stop(); popover:Hide() end })
    popover.stop:SetPoint("TOPLEFT", popover, "TOPLEFT", 16, y)
    popover.stop:SetWidth(pw - 32)
    popover.baseY = y
end
function S.RefreshPopover()
    if not popover then return end
    for _, t in ipairs(popover.toggles) do t.Refresh() end
    local active = Nav.Trip() ~= nil
    popover.stop:SetShown(active)
    popover:SetHeight(-(popover.baseY - (active and 32 + 16 or 0)) + 8)
end
function S.ToggleSettings()
    if not popover then buildPopover() end
    if popover:IsShown() then popover:Hide(); return end
    popover:ClearAllPoints()
    popover:SetPoint("BOTTOMRIGHT", settingsBtn, "TOPRIGHT", 0, 8)
    S.RefreshPopover()
    K.FadeIn(popover)
end

-------------------------------------------------------------------------------
--  Build, show, close
-------------------------------------------------------------------------------
local function build()
    if frame then return end
    local my = cx
    local host = my.host
    if host then
        frame = CreateFrame("Frame", nil, host.parent)
        frame:SetSize(W, 300)
        frame:EnableMouse(true)
        frame:Hide()
    else
        frame = CreateFrame("Frame", "TransitRouteSheet", UIParent)
        frame:SetFrameStrata("DIALOG")
        frame:SetSize(W, 300)
        frame:EnableMouse(true)
        frame:Hide()
        K.Panel(frame)
        if type(UISpecialFrames) == "table" then table.insert(UISpecialFrames, "TransitRouteSheet") end
        K.Draggable(frame, "sheet")
    end
    headline = K.Text(frame, SIZE.headline, C.text, "medium")
    headline:SetPoint("TOPLEFT", frame, "TOPLEFT", 20, -18)
    subtitle = K.Text(frame, SIZE.small, C.text2, "regular")
    subtitle:SetPoint("BOTTOMLEFT", headline, "BOTTOMRIGHT", 8, 3)
    subtitle:SetWidth(W - (host and 130 or 150))
    local close = K.Button(frame, nil, "ghost", { icon = host and "chevron-down" or "close", height = 24, onClick = function()
        if my.host then my.host.onBack() else S.Close() end
    end })
    close:SetWidth(24)
    close.fill:SetAlpha(0)
    close:SetPoint("TOPRIGHT", frame, "TOPRIGHT", -14, -14)
    status = K.Text(frame, SIZE.body, C.text2, "regular", { width = W - 40, wrap = true })
    frame.div = K.Divider(frame)
    followBtn = K.Button(frame, "Start", "primary", { height = 36, onClick = function() S.Follow() end })
    followBtn:SetWidth(W - 40 - 44)
    if host then
        settingsBtn = K.Button(frame, nil, "ghost", { icon = "stop", height = 36, onClick = function() Nav.Stop() end })
    else
        settingsBtn = K.Button(frame, nil, "ghost", { icon = "settings", height = 36, onClick = function() S.ToggleSettings() end })
    end
    settingsBtn:SetWidth(36)
    frame:SetScript("OnHide", function() if popover then popover:Hide() end end)
    local acc = 0
    frame:SetScript("OnUpdate", function(_, dt)
        acc = acc + (dt or 0)
        if acc < 0.25 or not view or cx ~= my then return end
        acc = 0
        if view.trip and view.trip.res ~= view.renderedRes then render(); return end
        local it, t = view.rendered, State.Now()
        if it then for i, l in ipairs(it.legs) do if stops[i] then paintBadge(stops[i], l, t) end end end
    end)
    if S.listening then return end
    S.listening = true
    Nav.On(function(ev, trip)
        if not view then return end
        if (ev == "stop" or ev == "arrived") and view.trip == trip then view.trip = nil; render() end
        if ev == "start" and popover and popover:IsShown() then S.RefreshPopover() end
    end)
end

local function show(at)
    sync()
    build()
    if cx.host then
        cx.host.onShow()
        if WS.Palette and WS.Palette.IsShown() then WS.Palette.Close() end
    end
    if not frame:IsShown() or frame.__closing then
        local saved = K.DB().pos and K.DB().pos.sheet
        if cx.host then K.Place(frame, nil, { "TOPLEFT", cx.host.parent, "TOPLEFT", 0, 0 })
        elseif saved or not at then K.Place(frame, "sheet", { "TOP", UIParent, "TOP", 0, -floor((UIParent:GetHeight() or 768) * 0.2) })
        else K.Place(frame, nil, { "TOPLEFT", UIParent, "TOPLEFT", at.x, at.y }) end
        render()
        K.FadeIn(frame)
    else
        render()
    end
end

local function receive(v)
    return function(res, ctx, info, entry)
        if view ~= v then return end
        v.loading = false
        if not res then v.err = (ctx == "no way found") and "No way found" or ("Cannot plan: " .. tostring(ctx))
        else
            v.res, v.ctx, v.info, v.sel, v.err = res, ctx, info, 1, nil
            if entry then v.entry, v.title = entry, entry.name; v.dest = { name = entry.name, map = entry.map, x = entry.x, y = entry.y }; Cat.PushRecent(entry) end
        end
        render()
    end
end

function S.PlanTo(entry, at)
    view = { title = entry.name, entry = entry, dest = { name = entry.name, map = entry.map, x = entry.x, y = entry.y }, loading = true }
    show(at)
    Nav.Plan(view.dest, receive(view))
end
function S.PlanFastest(label, cands, at)
    view = { title = string.lower(label), loading = true }
    show(at)
    Cat.PlanFastest(cands, receive(view))
end
function S.Replan()
    if not (view and view.dest) then return end
    view.loading, view.err = true, nil
    render()
    Nav.Plan(view.dest, receive(view))
end
function S.ShowTrip()
    local trip = Nav.Trip()
    if not trip then return false end
    view = { title = trip.dest.name, dest = trip.dest, res = trip.plan, ctx = trip.ctx, sel = trip.sel, trip = trip }
    show(nil)
    return true
end
function S.Select(i)
    if not view then return end
    view.sel = i
    render()
end
function S.Follow()
    if not view or view.loading or not view.res then return end
    if view.demo then if WS.Pill.Demo then WS.Pill.Demo(view) end; return end
    local trip = Nav.Trip()
    if not (view.trip and trip == view.trip and trip.sel == view.sel) then
        view.trip = Nav.Follow(view.dest, view.res, view.sel, view.ctx)
    end
    if cx.host then render() else S.Close() end      -- the phone keeps the route on screen ("Navigating")
end
function S.Close() if frame then K.FadeOut(frame) end end
function S.IsShown() return frame ~= nil and frame:IsShown() and not frame.__closing end
function S.Demo(v, point, rel, relPoint, x, y)
    if cx ~= floating then if frame then frame:Hide() end; swap(floating) end
    build()
    view = v
    view.demo = true
    frame.__anchor = { point, rel, relPoint, x, y }
    frame:ClearAllPoints(); frame:SetPoint(point, rel, relPoint, x, y)
    render()
    K.FadeIn(frame)
end

-- for tests: what the sheet shows
function S.State()
    local out = { shown = S.IsShown(), loading = view and view.loading, err = view and view.err, sel = view and view.sel,
        headline = headline and headline:GetText(), subtitle = subtitle and subtitle:GetText(), chips = {}, stops = {}, follow = followBtn and followBtn.text:GetText() }
    for _, c in ipairs(chips) do if c:IsShown() then out.chips[#out.chips + 1] = { label = c.text:GetText(), selected = c.selected } end end
    for _, s in ipairs(stops) do
        if s.place:IsShown() then
            out.stops[#out.stops + 1] = { clock = s.clock:GetText(), place = s.place:GetText(), line = s.line:IsShown() and s.line:GetText() or nil,
                badge = s.badgeFrame:IsShown() and s.badgeText or nil, dashed = s.dash:IsShown() }
        end
    end
    local it = view and view.rendered
    if it then out.legs = {}; for i, l in ipairs(it.legs) do out.legs[i] = { mode = l.mode, to = l.to.name } end; out.seconds = it.seconds end
    return out
end
function S.Chip(i) return chips[i] end
function S.FollowButton() sync(); build(); return followBtn end
function S.StopButton() sync(); build(); return settingsBtn end
function S.HasView() return view ~= nil and not view.demo end
