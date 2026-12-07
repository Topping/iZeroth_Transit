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
local K, Cat, Nav, State, Jobs = WS.Kit, WS.Catalog, WS.Nav, WS.State, WS.Jobs
local C, A, SIZE = K.C, K.A, K.SIZE
local floor = math.floor

local W, RAIL_X, PLACE_X, STOP_H = 360, 70, 88, 50
local HEADER_H, FOOTER_H = 60, 76
local MAX_STOPS = (WS.MultiRoute and WS.MultiRoute.MAX_STOPS) or 6
S.MODE = { walk = "Walk", ride = "Ride", fly = "Flight", boat = "Boat", zeppelin = "Zeppelin", tram = "Tram", portal = "Portal", hearth = "Hearthstone", teleport = "Teleport" }
S.ICON = { walk = "walk", ride = "mount", fly = "flight", boat = "boat", zeppelin = "zeppelin", tram = "tram", portal = "portal", hearth = "hearth", teleport = "teleport" }
S.TRANSPORT = { boat = true, zeppelin = true, tram = true }
local GROUND = { walk = true, ride = true }
local PLACE_WORD = { zeppelin = "tower", boat = "dock", tram = "station" }

local frame, headline, subtitle, status, followBtn, settingsBtn, popover
local scrollFrame, scrollChild, bodyParent
local segTrack, segPill, segFastestBtn, segOrderedBtn
local addStopBtn, addStopBorder, suggestBtn
local suggestBar, suggestBarBorder, suggestText, applySuggestBtn, revertSuggestBtn
local chips, stops, stopRows, stopHeaders = {}, {}, {}, {}
local scrollY = 0
local revSeq = 0
local view                      -- { title, entry, dest, res, ctx, sel, loading, err, demo, trip, multi, stops, mode, fixedEnd, multiPlan, suggest, suggestOrig, suggestApplied, suggestLoading, suggestHover, rev }

-- Two contexts, as in UI/Palette.lua: the floating sheet and one hosted in a parent (phone mode).
local floating = { W = W, RAIL_X = RAIL_X, PLACE_X = PLACE_X, chips = chips, stops = stops, stopRows = stopRows, stopHeaders = stopHeaders, scrollY = 0 }
local hosted = nil
local cx = floating
local function swap(to)
    if to == cx then return end
    cx.frame, cx.headline, cx.subtitle, cx.status, cx.followBtn, cx.settingsBtn = frame, headline, subtitle, status, followBtn, settingsBtn
    cx.scrollFrame, cx.scrollChild, cx.bodyParent = scrollFrame, scrollChild, bodyParent
    cx.segTrack, cx.segPill, cx.segFastestBtn, cx.segOrderedBtn = segTrack, segPill, segFastestBtn, segOrderedBtn
    cx.addStopBtn, cx.addStopBorder, cx.suggestBtn = addStopBtn, addStopBorder, suggestBtn
    cx.suggestBar, cx.suggestBarBorder, cx.suggestText, cx.applySuggestBtn, cx.revertSuggestBtn = suggestBar, suggestBarBorder, suggestText, applySuggestBtn, revertSuggestBtn
    cx.scrollY = scrollY
    cx = to
    frame, headline, subtitle, status, followBtn, settingsBtn = to.frame, to.headline, to.subtitle, to.status, to.followBtn, to.settingsBtn
    scrollFrame, scrollChild, bodyParent = to.scrollFrame, to.scrollChild, to.bodyParent
    segTrack, segPill, segFastestBtn, segOrderedBtn = to.segTrack, to.segPill, to.segFastestBtn, to.segOrderedBtn
    addStopBtn, addStopBorder, suggestBtn = to.addStopBtn, to.addStopBorder, to.suggestBtn
    suggestBar, suggestBarBorder, suggestText, applySuggestBtn, revertSuggestBtn = to.suggestBar, to.suggestBarBorder, to.suggestText, to.applySuggestBtn, to.revertSuggestBtn
    chips, stops, stopRows, stopHeaders, W, RAIL_X, PLACE_X = to.chips, to.stops, to.stopRows, to.stopHeaders, to.W, to.RAIL_X, to.PLACE_X
    scrollY = to.scrollY or 0
end

-- Smart Nav option chips (Roads / Safe drops): live toggles shown while planning, in both floating and phone mode
local NAV_OPTS = {
    { key = "roads", label = "Roads", setting = "preferRoads", tip = "Prefer Azeroth's roads to avoid mobs" },
    { key = "drops", label = "Safe drops", setting = "allowDropShortcuts", tip = "Allow safe one-way ledge shortcuts" },
}
local function navOptChips()
    if cx.navOpt then return cx.navOpt end
    local list = {}
    for _, o in ipairs(NAV_OPTS) do
        local c = K.Chip(bodyParent, o.label, { height = 22 })
        c.navKey, c.navSetting = o.key, o.setting
        c:SetScript("OnClick", function(self)
            local st = Nav.Settings()
            st[o.setting] = not (st[o.setting] ~= false)
            self:SetSelected(st[o.setting] ~= false)
            Nav.SettingsChanged()
        end)
        c:SetScript("OnEnter", function(self)
            if GameTooltip and GameTooltip.SetOwner then
                GameTooltip:SetOwner(self, "ANCHOR_TOP"); GameTooltip:SetText(o.tip); GameTooltip:Show()
            end
        end)
        c:SetScript("OnLeave", function() if GameTooltip and GameTooltip.Hide then GameTooltip:Hide() end end)
        c:Hide()
        list[#list + 1] = c
    end
    cx.navOpt = list
    return list
end
-- lays the chips out on one row at y; returns the y below it
local function placeNavOpts(parent, y)
    local x = 20
    for _, c in ipairs(navOptChips()) do
        c:SetSelected(Nav.Settings()[c.navSetting] ~= false)
        c:ClearAllPoints(); c:SetPoint("TOPLEFT", parent, "TOPLEFT", x, y)
        c:Show()
        x = x + (c:GetWidth() or 60) + 6
    end
    return y - 28
end
local function hideNavOpts()
    if cx.navOpt then for _, c in ipairs(cx.navOpt) do c:Hide() end end
end

local function sync()
    local want = (hosted and hosted.host.active()) and hosted or floating
    if want ~= cx then
        if frame and frame:IsShown() then frame:Hide() end
        swap(want)
    end
end
-- host = { parent, width, onShow(), onBack(), onLayout(h), active() -> bool } or nil
function S.Host(host)
    if not host then if cx == hosted then swap(floating) end; hosted = nil; return end
    if hosted then hosted.host = host; return end
    hosted = { W = host.width, RAIL_X = 58, PLACE_X = 74, chips = {}, stops = {}, stopRows = {}, stopHeaders = {}, scrollY = 0, host = host }
end
function S.Hosted() return cx.host ~= nil end
function S.NavOptChips() return cx.navOpt end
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
    elseif l.mode == "fly" and l.splitFlight and l.splitRebookAt and l.to and l.to.name == l.splitRebookAt then
        -- a land-and-rebook split that beats the one-click flight (Core/Router.lua)
        return "Land & re-book · saves " .. floor((l.savedSeconds or 0) + 0.5) .. "s", C.teal
    end
    return nil
end

local function firstVehicle(it) for _, l in ipairs(it.legs) do if not GROUND[l.mode] then return l end end end
-- chip labels: the distinguishing leg + total ("Zeppelin · 10:56", "Via Grom'gol · 14:27")
function S.ChipLabels(its)
    local out = {}
    for i, it in ipairs(its) do
        local f, label = firstVehicle(it), nil
        if it.splitAlternative == "direct" then label = "Direct"
        elseif it.splitAlternative == "split" then
            for _, l in ipairs(it.legs) do
                if l.splitFlight and l.splitRebookAt then label = "Split via " .. (string.match(l.splitRebookAt, "^[^,]+") or l.splitRebookAt); break end
            end
        end
        if label then -- a split-ticket pair keeps its own wording
        elseif not f then label = (it.legs[1] and it.legs[1].mode == "ride") and "Ride" or "Walk"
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
    if trip and trip == Nav.Trip() and trip.res and trip.res.best and its[trip.sel] then its[trip.sel] = trip.res.best end
    return its
end
S.Itineraries = itineraries

local function nextRev() revSeq = revSeq + 1; return revSeq end
local function copyArray(arr)
    local out = {}
    if arr then for i = 1, #arr do out[i] = arr[i] end end
    return out
end
local function cloneStop(e)
    if not e then return nil end
    local k = e.key
    if not k and e.map ~= nil and e.x ~= nil and e.y ~= nil then
        k = string.format("pt:%s:%.1f:%.1f", tostring(e.map), e.x, e.y)
    end
    return {
        key = k,
        name = e.name or "Stop",
        zone = e.zone,
        kind = e.kind,
        icon = e.icon,
        map = e.map,
        x = e.x,
        y = e.y,
        transient = e.transient,
    }
end
local function cloneMultiPlan(mp)
    if not mp then return nil end
    local out = {}
    for k, val in pairs(mp) do out[k] = val end
    if mp.stops then out.stops = copyArray(mp.stops) end
    if mp.orderedStops then out.orderedStops = copyArray(mp.orderedStops) end
    if mp.order then out.order = copyArray(mp.order) end
    if mp.legs then
        local legs = {}
        for i = 1, #mp.legs do
            local l = mp.legs[i]
            if type(l) == "table" then
                local lc = {}
                for lk, lv in pairs(l) do lc[lk] = lv end
                legs[i] = lc
            else
                legs[i] = l
            end
        end
        out.legs = legs
    end
    return out
end
local function activeTrip()
    local t = Nav.Trip()
    if view and view.trip and t and view.trip == t then return t end
    return nil
end
local function clearSuggest(v)
    if not v then return end
    v.suggest = nil
    v.suggestOrig = nil
    v.suggestApplied = false
    v.suggestHover = false
    v.suggestPrefixEnd = nil
    v.suggestTrip = nil
    v.suggestRefreshSeq = nil
    v.suggestSettingsSeq = nil
    v.suggestLoading = false
    v.suggestFgJob = nil
end
local function syncOwnedDowngrade(trip)
    if not (view and trip) then return end
    view.seenDowngradeSeq = trip._downgradeSeq or 0
    view.multi = false
    view.stops = nil
    view.inputStops = nil
    view.multiPlan = nil
    clearSuggest(view)
    view.dest = trip.dest
    view.entry = trip.dest
    view.title = trip.dest and trip.dest.name or view.title
    view.res = trip.res or trip.plan
    view.ctx = trip.ctx
    view.sel = trip.sel or 1
    view.loading = false
    view.fgJob = nil
    view.awaitingSingleReplan = nil
    view.err = nil
    view.rev = nextRev()
end
local function syncOwnedUpgrade(trip)
    if not (view and trip and trip.stops and #trip.stops >= 2) then return end
    view.seenDowngradeSeq = trip._downgradeSeq or 0
    view.multi = true
    view.stops = copyArray(trip.stops)
    view.inputStops = copyArray(trip.stops)
    view.mode = trip.mode or "ordered"
    view.fixedEnd = trip.fixedEnd and true or false
    view.multiPlan = trip.multi
    view.dest = nil
    view.entry = nil
    view.res = nil
    view.ctx = nil
    view.sel = nil
    clearSuggest(view)
    view.loading = false
    view.fgJob = nil
    view.awaitingSingleReplan = nil
    view.err = nil
    view.rev = nextRev()
end

-------------------------------------------------------------------------------
--  Timeline pieces
-------------------------------------------------------------------------------
local function stopRow(i)
    local s = stops[i]
    if s then return s end
    local parent = bodyParent or frame
    s = {}
    s.clock = K.Text(parent, SIZE.small, C.text2, "medium", { justify = "RIGHT", width = 46 })
    s.dot = K.Tex(parent, "ring-sm", "ARTWORK", 2)
    s.dot:SetSize(11, 11)
    s.place = K.Text(parent, SIZE.body, C.text, "medium")
    s.badgeFrame = CreateFrame("Frame", nil, parent)
    s.badgeFrame:SetHeight(18)
    s.badgeBg = K.PillShape(s.badgeFrame, 18, "ARTWORK", 0)
    s.badge = K.Text(s.badgeFrame, SIZE.label, C.teal, "medium", { justify = "CENTER" })
    s.badge:SetPoint("CENTER")
    s.icon = K.Icon(parent, "walk", 14, C.text2)
    s.line = K.Text(parent, SIZE.small, C.text2, "regular")
    s.solid = K.Solid(parent, "ARTWORK", C.teal, 1, 1)
    s.solid:SetWidth(2)
    s.dash = parent:CreateTexture(nil, "ARTWORK", nil, 1)
    s.dash:SetTexture(K.Media("dash"), "REPEAT", "REPEAT")
    s.dash:SetWidth(8)
    K.Tint(s.dash, C.teal, 1)
    stops[i] = s
    return s
end
local function hideStop(s)
    s.__leg = nil
    for _, k in ipairs({ "clock", "dot", "place", "badgeFrame", "icon", "line", "solid", "dash" }) do s[k]:Hide() end
end

local function stopHeader(i)
    local h = stopHeaders[i]
    if h then return h end
    local parent = bodyParent or frame
    h = K.Text(parent, SIZE.small, C.text, "medium")
    stopHeaders[i] = h
    return h
end

local pinStopAt     -- forward

local function stopListItem(i)
    local r = stopRows[i]
    if r then return r end
    local parent = bodyParent or frame
    local idx = i
    r = CreateFrame("Frame", nil, parent)
    r:SetSize(W - 40, 28)
    r:EnableMouse(true)
    r.bg = K.Slice(r, "rr8", "BACKGROUND", 0)
    r.bg:SetVertexColor(1, 1, 1, A.soft)
    r.pinBorder = K.Slice(r, "rr8b", "BACKGROUND", 1)
    r.pinBorder:SetVertexColor(C.teal[1], C.teal[2], C.teal[3], 0.7)
    r.pinBorder:Hide()
    r.num = K.Text(r, SIZE.small, C.text2, "medium", { width = 18 })
    r.num:SetPoint("LEFT", r, "LEFT", 8, 0)
    r.rankFrame = CreateFrame("Frame", nil, r)
    r.rankFrame:SetSize(24, 16)
    r.rankFrame:SetPoint("LEFT", r, "LEFT", 24, 0)
    r.rankBg = K.Slice(r.rankFrame, "rr8", "ARTWORK", 0)
    r.rankBg:SetVertexColor(C.teal[1], C.teal[2], C.teal[3], 0.22)
    r.rankText = K.Text(r.rankFrame, SIZE.label, C.teal, "medium", { justify = "CENTER", width = 24 })
    r.rankText:SetPoint("CENTER")
    r.rankFrame:Hide()
    r.name = K.Text(r, SIZE.small, C.text, "medium")
    r.name:SetPoint("LEFT", r, "LEFT", 26, 0)
    r.removeBtn = K.Button(r, nil, "ghost", { icon = "close", height = 20, onClick = function() S.RemoveStop(idx) end })
    r.removeBtn:SetWidth(20)
    r.removeBtn:SetPoint("RIGHT", r, "RIGHT", -4, 0)
    r.downBtn = K.Button(r, nil, "ghost", { icon = "chevron-down", height = 20, onClick = function() S.MoveStop(idx, 1) end })
    r.downBtn:SetWidth(20)
    r.downBtn:SetPoint("RIGHT", r.removeBtn, "LEFT", -3, 0)
    r.upBtn = K.Button(r, nil, "ghost", { icon = "chevron-up", height = 20, onClick = function() S.MoveStop(idx, -1) end })
    r.upBtn:SetWidth(20)
    r.upBtn:SetPoint("RIGHT", r.downBtn, "LEFT", -3, 0)
    r.pinBtn = CreateFrame("Button", nil, r)
    r.pinBtn:SetSize(20, 20)
    r.pinBtn.fill = K.Slice(r.pinBtn, "rr8", "BACKGROUND", 0)
    r.pinBtn.fill:SetVertexColor(1, 1, 1, 0)
    r.pinBtn.icon = K.Icon(r.pinBtn, "pin", 12, C.text2)
    r.pinBtn.icon:SetPoint("CENTER")
    r.pinBtn.text = K.Text(r.pinBtn, SIZE.label, C.text2, "regular")
    r.pinBtn.text:Hide()
    r.pinBtn:SetScript("OnClick", function() pinStopAt(idx) end)
    r.pinBtn:SetScript("OnEnter", function()
        if not r.__isPinned and r.pinBtn:IsEnabled() then r.pinBtn.fill:SetVertexColor(1, 1, 1, A.hover); K.Tint(r.pinBtn.icon, C.text, 0.95) end
    end)
    r.pinBtn:SetScript("OnLeave", function()
        if not r.__isPinned then
            r.pinBtn.fill:SetVertexColor(1, 1, 1, r.__isLast and 0.06 or 0)
            K.Tint(r.pinBtn.icon, C.text2, 0.75)
        end
    end)
    r:SetScript("OnEnter", function()
        if r.__canHoverPin then r.pinBtn:Show() end
    end)
    r:SetScript("OnLeave", function()
        if r.__canHoverPin and not (r.pinBtn.IsMouseOver and r.pinBtn:IsMouseOver()) then r.pinBtn:Hide() end
    end)
    stopRows[i] = r
    return r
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
local function updateScrollBounds(bodyH, winH)
    if cx.host or not scrollFrame then return end
    local viewH = math.max(40, winH - HEADER_H - FOOTER_H)
    scrollFrame:SetSize(W, viewH)
    scrollChild:SetSize(W, math.max(1, bodyH))
    local maxScroll = math.max(0, bodyH - viewH)
    if scrollY < 0 then scrollY = 0 elseif scrollY > maxScroll then scrollY = maxScroll end
    WS.Quiet("SetVerticalScroll", scrollFrame.SetVerticalScroll, scrollFrame, scrollY)
    WS.Quiet("UpdateScrollChildRect", scrollFrame.UpdateScrollChildRect, scrollFrame)
end

local function renderTimelineRow(rowIdx, y, l, prev, clockText, placeText, t, alpha)
    local parent = bodyParent or frame
    local s = stopRow(rowIdx)
    s.__leg = l
    s.clock:ClearAllPoints(); s.clock:SetPoint("TOPRIGHT", parent, "TOPLEFT", RAIL_X - 14, y - 1)
    s.clock:SetText(clockText)
    s.dot:ClearAllPoints(); s.dot:SetPoint("CENTER", parent, "TOPLEFT", RAIL_X, y - 8)
    K.Tint(s.dot, C.teal, alpha or 1)
    s.place:ClearAllPoints(); s.place:SetPoint("TOPLEFT", parent, "TOPLEFT", PLACE_X, y)
    s.place:SetWidth(W - PLACE_X - 20 - ((l and S.Badge(l, t)) and ((l.mode == "fly") and 168 or 96) or 0))
    s.place:SetText(placeText)
    K.Color(s.place, C.text, alpha or 1)
    s.badgeFrame:ClearAllPoints(); s.badgeFrame:SetPoint("TOPRIGHT", parent, "TOPRIGHT", -20, y + 1)
    paintBadge(s, l, t)
    s.clock:Show(); s.dot:Show(); s.place:Show()
    if l then
        K.SetIcon(s.icon, S.ICON[l.mode] or "walk")
        s.icon:SetAlpha(alpha or 1)
        s.icon:ClearAllPoints(); s.icon:SetPoint("TOPLEFT", parent, "TOPLEFT", PLACE_X, y - 20)
        s.line:ClearAllPoints(); s.line:SetPoint("TOPLEFT", parent, "TOPLEFT", PLACE_X + 20, y - 21)
        s.line:SetWidth(W - PLACE_X - 40)
        s.line:SetText(S.LegText(l) .. " · " .. K.Dur(l.arrive - l.depart))
        K.Color(s.line, C.text2, alpha or 1)
        s.icon:Show(); s.line:Show()
        local seg = GROUND[l.mode] and s.dash or s.solid
        local top, h = y - 8 - 8, STOP_H - 16
        seg:ClearAllPoints()
        seg:SetPoint("TOP", parent, "TOPLEFT", RAIL_X, top)
        seg:SetHeight(h)
        K.Tint(seg, C.teal, alpha or 1)
        if seg == s.dash then s.dash:SetTexCoord(0, 1, 0, h / 16) end
        seg:Show()
        return y - STOP_H
    end
    return y - 26
end

local function render()
    if not (frame and view) then return end
    local parent = bodyParent or frame
    local bodyTop = cx.host and -HEADER_H or 0
    for _, c in ipairs(chips) do c:Hide() end
    for _, s in ipairs(stops) do hideStop(s) end
    for _, r in ipairs(stopRows) do r:Hide() end
    for _, h in ipairs(stopHeaders) do h:Hide() end
    if segTrack then segTrack:Hide() end
    if addStopBtn then addStopBtn:Hide() end
    hideNavOpts()
    if suggestBtn then suggestBtn:Hide(); suggestBtn:Disable() end
    if suggestBar then suggestBar:Hide() end

    local y = bodyTop
    local trip = activeTrip()
    local isMulti = view.multi and view.stops and #view.stops >= 2

    if isMulti then
        local n = #view.stops
        local mode = view.mode or "ordered"
        local fixedEnd = view.fixedEnd and true or false
        local mp = view.multiPlan
        subtitle:SetText(n .. " stops")

        -- Row 1: 2-option Segmented Control ([ Fastest | Ordered ])
        local trackW = W - 40
        local segW = floor((trackW - 6) / 2)
        segTrack:SetWidth(trackW)
        segTrack:ClearAllPoints(); segTrack:SetPoint("TOPLEFT", parent, "TOPLEFT", 20, y)
        segFastestBtn:SetWidth(segW)
        segOrderedBtn:SetWidth(trackW - 6 - segW)
        segPill:SetWidth(mode == "fastest" and segW or (trackW - 6 - segW))
        segPill:ClearAllPoints()
        if mode == "fastest" then
            segPill:SetPoint("LEFT", segTrack, "LEFT", 3, 0)
            K.Color(segFastestBtn.text, C.text, 1)
            K.Color(segOrderedBtn.text, C.text2, 0.85)
        else
            segPill:SetPoint("RIGHT", segTrack, "RIGHT", -3, 0)
            K.Color(segFastestBtn.text, C.text2, 0.85)
            K.Color(segOrderedBtn.text, C.text, 1)
        end
        segTrack:Show()
        y = y - 34

        -- Row 2 (Ordered mode only): single contextual Suggest / Save / Undo strip
        if mode == "ordered" then
            if view.suggest then
                suggestBtn:Hide()
                suggestBtn:Disable()
                suggestBar:SetWidth(W - 40)
                suggestBar:ClearAllPoints(); suggestBar:SetPoint("TOPLEFT", parent, "TOPLEFT", 20, y)
                local sug = view.suggest
                local txt
                if sug.fixesUnreachable then
                    txt = view.suggestApplied and "Order updated" or "Fixes unreachable"
                else
                    local dur = K.Dur(sug.savedSeconds or 0)
                    txt = view.suggestApplied and ("Saved " .. dur) or ("Save " .. dur)
                end
                suggestText:SetText(txt)
                if view.suggestApplied then
                    applySuggestBtn:Disable(); applySuggestBtn:Hide()
                    revertSuggestBtn.text:SetText("Undo")
                    revertSuggestBtn:Enable(); revertSuggestBtn:SetAlpha(1); revertSuggestBtn:Show()
                    suggestText:SetWidth(W - 40 - 70)
                else
                    revertSuggestBtn:Disable(); revertSuggestBtn:Hide()
                    applySuggestBtn:Enable(); applySuggestBtn:SetAlpha(1); applySuggestBtn:Show()
                    suggestText:SetWidth(W - 40 - 72)
                end
                suggestBar:Show()
                y = y - 34
            else
                suggestBar:Hide()
                suggestBtn.text:SetText(view.suggestLoading and "Checking…" or "Suggest order")
                suggestBtn:SetWidth(W - 40)
                suggestBtn:ClearAllPoints(); suggestBtn:SetPoint("TOPLEFT", parent, "TOPLEFT", 20, y)
                if view.loading or view.suggestLoading then suggestBtn:Disable(); suggestBtn:SetAlpha(0.5) else suggestBtn:Enable(); suggestBtn:SetAlpha(1) end
                suggestBtn:Show()
                y = y - 32
            end
        else
            suggestBtn:Hide()
            suggestBtn:Disable()
            suggestBar:Hide()
        end

        -- Compute inline rank-change preview map when hovering [Apply]
        local rankMap = nil
        if mode == "ordered" and view.suggest and not view.suggestApplied and view.suggestHover and view.suggest.orderedStops then
            rankMap = {}
            local used = {}
            for i = 1, n do
                local stp = view.stops[i]
                for newPos = 1, #view.suggest.orderedStops do
                    local cand = view.suggest.orderedStops[newPos]
                    if not used[newPos] and cand and stp and (cand == stp or (cand.key and stp.key and cand.key == stp.key)) then
                        used[newPos] = true
                        rankMap[i] = newPos
                        break
                    end
                end
            end
        end

        -- Stop list rows (1..N) with inline endpoint pin
        local activeIdx = trip and (trip.stopIdx or 1) or nil
        local completedCutoff = trip and ((trip.pausedAtStop and activeIdx) or (activeIdx - 1)) or 0
        local minMoveIdx = trip and ((trip.pausedAtStop and (activeIdx + 1)) or activeIdx) or 1
        for i = 1, n do
            local r = stopListItem(i)
            local stp = view.stops[i]
            local isDone = activeIdx and (i < activeIdx or (i == activeIdx and trip.pausedAtStop))
            local isCur = activeIdx and i == activeIdx and not trip.pausedAtStop
            local isLast = (i == n)
            local isPinned = isLast and fixedEnd
            r.__isLast = isLast
            r.__isPinned = isPinned
            r.__canHoverPin = (not isLast) and (i >= minMoveIdx) and (not isDone)
            r:SetWidth(W - 40)
            r:ClearAllPoints(); r:SetPoint("TOPLEFT", parent, "TOPLEFT", 20, y)
            r.num:SetText(i .. ".")
            K.Color(r.num, (isCur or isPinned) and C.teal or C.text2, isDone and 0.45 or 1)
            r.pinBorder:SetShown(isPinned)

            local showRank = rankMap and rankMap[i] ~= nil
            if showRank then
                r.rankText:SetText(">" .. tostring(rankMap[i]))
                r.rankFrame:Show()
                r.name:ClearAllPoints(); r.name:SetPoint("LEFT", r, "LEFT", 52, 0)
            else
                r.rankFrame:Hide()
                r.name:ClearAllPoints(); r.name:SetPoint("LEFT", r, "LEFT", 26, 0)
            end

            if mode == "ordered" then
                r.upBtn:Show(); r.downBtn:Show()
                if i > minMoveIdx then r.upBtn:Enable(); r.upBtn:SetAlpha(1) else r.upBtn:Disable(); r.upBtn:SetAlpha(0.35) end
                if i >= minMoveIdx and i < n then r.downBtn:Enable(); r.downBtn:SetAlpha(1) else r.downBtn:Disable(); r.downBtn:SetAlpha(0.35) end
                r.pinBtn:ClearAllPoints(); r.pinBtn:SetPoint("RIGHT", r.upBtn, "LEFT", -4, 0)
            else
                r.upBtn:Hide(); r.downBtn:Hide()
                r.pinBtn:ClearAllPoints(); r.pinBtn:SetPoint("RIGHT", r.removeBtn, "LEFT", -4, 0)
            end

            if isLast then
                r.pinBtn:Show()
                r.pinBtn:Enable()
                r.pinBtn.text:SetText(isPinned and ("End at " .. tostring(stp and stp.name or ("Stop " .. i))) or "End anywhere")
                if isPinned then
                    r.pinBtn.fill:SetVertexColor(C.teal[1], C.teal[2], C.teal[3], 1)
                    K.Tint(r.pinBtn.icon, C.onTeal, 1)
                else
                    r.pinBtn.fill:SetVertexColor(1, 1, 1, 0.06)
                    K.Tint(r.pinBtn.icon, C.text2, 0.75)
                end
            else
                r.pinBtn.text:SetText("End at " .. tostring(stp and stp.name or ("Stop " .. i)))
                r.pinBtn.fill:SetVertexColor(1, 1, 1, 0)
                K.Tint(r.pinBtn.icon, C.text2, 0.75)
                if r.__canHoverPin then r.pinBtn:Enable() else r.pinBtn:Disable() end
                r.pinBtn:Hide()
            end

            local btnReserve = (mode == "ordered") and (isLast and 98 or 76) or (isLast and 52 or 30)
            local nameLeft = showRank and 52 or 26
            r.name:SetWidth(math.max(40, (W - 40) - nameLeft - btnReserve))
            r.name:SetText(stp and stp.name or "?")
            K.Color(r.name, isCur and C.teal or C.text, isDone and 0.45 or 1)

            local allowRemove = (i > completedCutoff) and not ((not view.err) and trip and not trip.pausedAtStop and completedCutoff >= 1 and n <= completedCutoff + 1)
            if allowRemove then r.removeBtn:Enable(); r.removeBtn:SetAlpha(1) else r.removeBtn:Disable(); r.removeBtn:SetAlpha(0.35) end
            r:Show()
            y = y - 30
        end

        -- Bottom ghost row: + Add stop
        addStopBtn.text:SetText("+ Add stop")
        addStopBtn:SetWidth(W - 40)
        addStopBtn:ClearAllPoints(); addStopBtn:SetPoint("TOPLEFT", parent, "TOPLEFT", 20, y)
        if addStopBorder then addStopBorder:Show() end
        if n >= MAX_STOPS then addStopBtn:Disable(); addStopBtn:SetAlpha(0.4) else addStopBtn:Enable(); addStopBtn:SetAlpha(1) end
        addStopBtn:Show()
        y = y - 34
        y = placeNavOpts(parent, y)

        if view.loading or view.err or not mp or not mp.complete then
            headline:SetText(view.loading and "…" or "No route")
            status:SetText(view.loading and "Planning multi-stop route" or tostring(view.err or "No way found"))
            status:ClearAllPoints(); status:SetPoint("TOPLEFT", parent, "TOPLEFT", 20, y - 4); status:Show()
            y = y - 40
            followBtn:Disable(); followBtn:SetAlpha(0.4)
        else
            status:Hide()
            if view.suggestLoading then followBtn:Disable(); followBtn:SetAlpha(0.5) else followBtn:Enable(); followBtn:SetAlpha(1) end
            headline:SetText(K.Dur(mp.totalSeconds))
            local t0 = mp.depart or (mp.legs[1] and mp.legs[1].depart) or State.Now()
            local t = State.Now()
            local rowIdx = 0
            for k = 1, #mp.legs do
                local legRec = mp.legs[k]
                local it = legRec and legRec.it
                local stp = view.stops[k]
                local isDone = activeIdx and (k < activeIdx or (k == activeIdx and trip.pausedAtStop))
                local isCur = activeIdx and k == activeIdx and not trip.pausedAtStop
                local alpha = isDone and 0.45 or 1

                local hdr = stopHeader(k)
                hdr:ClearAllPoints(); hdr:SetPoint("TOPLEFT", parent, "TOPLEFT", 20, y)
                hdr:SetWidth(W - 40)
                hdr:SetText(k .. ". " .. tostring(stp and stp.name or "?"))
                K.Color(hdr, isCur and C.teal or (isDone and C.text2 or C.text), alpha)
                hdr:Show()
                y = y - 20

                if it and it.legs then
                    local nLegs = #it.legs
                    for j = 1, nLegs + 1 do
                        rowIdx = rowIdx + 1
                        local l, prev = it.legs[j], it.legs[j - 1]
                        local clk = (k == 1 and j == 1) and "now" or K.Dur(math.max(0, (l and l.depart or it.arrive or legRec.arrive or t0) - t0))
                        local pl
                        if j == 1 then
                            if l and l.from then pl = S.PlaceName(l.from)
                            elseif k == 1 then pl = "Your location"
                            elseif view.stops[k - 1] then pl = view.stops[k - 1].name
                            else pl = stp and stp.name or "?" end
                        elseif l then
                            pl = S.PlaceName(prev.to, l)
                        else
                            pl = (stp and stp.name) or (prev and S.PlaceName(prev.to)) or "?"
                        end
                        y = renderTimelineRow(rowIdx, y, l, prev, clk, pl, t, alpha)
                    end
                end
            end
        end
        view.rendered = nil
        view.renderedRes = trip and trip.res or nil
        view.renderedTripRev = trip and trip._rev or nil
    else
        local its = itineraries(view)
        local it = its[view.sel or 1] or its[1]
        subtitle:SetText("to " .. (view.title or "?"))
        if not view.demo and not view.loading and not view.err and (view.entry or view.dest) then
            addStopBtn.text:SetText("+ Add stop")
            addStopBtn:SetWidth(cx.host and 104 or 116)
            addStopBtn:ClearAllPoints(); addStopBtn:SetPoint("TOPLEFT", parent, "TOPLEFT", 20, y)
            addStopBtn:Enable(); addStopBtn:SetAlpha(1)
            addStopBtn:Show()
            y = y - 30
            y = placeNavOpts(parent, y)
        end
        if view.loading or view.err or not it then
            headline:SetText(view.loading and "…" or "No route")
            status:SetText(view.loading and "Finding the fastest way" or tostring(view.err or "No way found"))
            status:ClearAllPoints(); status:SetPoint("TOPLEFT", parent, "TOPLEFT", 20, y - 6); status:Show()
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
                        c = K.Chip(parent, "", {})
                        local idx = i
                        c:SetScript("OnClick", function() S.Select(idx) end)
                        chips[i] = c
                    end
                    c:SetLabel(lab)
                    c:SetSelected(i == (view.sel or 1))
                    local cw = wrap and floor(K.TextWidth(c.text, SIZE.small) + 24 + 0.5) or nil
                    if wrap and x > 20 and x + cw > W - 16 then x = 20; y = y - 32 end
                    c:ClearAllPoints(); c:SetPoint("TOPLEFT", parent, "TOPLEFT", x, y)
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
                local l, prev = legs[i], legs[i - 1]
                local clk = i == 1 and "now" or K.Dur((l and l.depart or it.arrive) - t0)
                local pl = i == 1 and S.PlaceName(l and l.from) or (l and S.PlaceName(prev.to, l)) or (view.title or S.PlaceName(prev.to))
                y = renderTimelineRow(i, y, l, prev, clk, pl, t, 1)
            end
        end
        view.rendered = it
        view.renderedRes = trip and trip.res or nil
        view.renderedTripRev = trip and trip._rev or nil
    end

    -- bottom footer & sizing
    local following = trip ~= nil and (isMulti and (trip.stops ~= nil) or (not isMulti and trip.sel == view.sel))
    followBtn.text:SetText(following and "Navigating" or "Start")
    if cx.host then
        y = y - 8
        frame.div:ClearAllPoints()
        frame.div:SetPoint("TOPLEFT", frame, "TOPLEFT", 1, y); frame.div:SetPoint("TOPRIGHT", frame, "TOPRIGHT", -1, y)
        y = y - 14
        followBtn:ClearAllPoints(); followBtn:SetPoint("TOPLEFT", frame, "TOPLEFT", 20, y)
        settingsBtn:ClearAllPoints(); settingsBtn:SetPoint("TOPRIGHT", frame, "TOPRIGHT", -20, y)
        settingsBtn:SetShown(following and true or false)
        followBtn:SetWidth(following and (W - 40 - 44) or (W - 40))
        local totalH = -(y - 36 - 18)
        frame:SetHeight(totalH)
        frame.__contentH = totalH
        if cx.host.onLayout then cx.host.onLayout(totalH) end
    else
        local bodyH = bodyTop - y
        local idealH = HEADER_H + bodyH + FOOTER_H
        local maxH = floor((UIParent:GetHeight() or 768) * 0.85)
        local winH = math.min(idealH, maxH)
        frame:SetHeight(winH)
        frame.__contentH = idealH
        updateScrollBounds(bodyH, winH)
    end
end
S.Render = render

-------------------------------------------------------------------------------
--  Settings popover
-------------------------------------------------------------------------------
local replanMulti     -- forward

local function settingsChanged()
    Nav.SettingsChanged()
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
        K.Toggle(popover, "Suggest land & re-book flights", function() return Nav.Settings().allowSplitFlights end, function(v) Nav.Settings().allowSplitFlights = v; settingsChanged() end, pw - 32),
        K.Toggle(popover, "Prefer roads", function() return Nav.Settings().preferRoads end, function(v) Nav.Settings().preferRoads = v; settingsChanged() end, pw - 32),
        K.Toggle(popover, "Safe ledge shortcuts", function() return Nav.Settings().allowDropShortcuts end, function(v) Nav.Settings().allowDropShortcuts = v; settingsChanged() end, pw - 32),
        K.Toggle(popover, "Flight pill outside a trip", function() return Nav.Settings().adHocFlightPill end, function(v) Nav.Settings().adHocFlightPill = v end, pw - 32),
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
function S.Popover() return popover end      -- the settings popover (tests)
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
local show, runSuggest, applySuggest, revertSuggest, toggleMode, setMode, togglePin, recoverDroppedJob

local function floatingAnchor()
    if not frame or cx.host then return nil end
    local okL, l = pcall(frame.GetLeft, frame)
    local okT, t = pcall(frame.GetTop, frame)
    if okL and okT and WS.Num(l) and WS.Num(t) then return { x = l, y = t - (UIParent:GetHeight() or 768) } end
    return nil
end

local function openAddStopPicker()
    if view and view.multi and view.stops and #view.stops >= MAX_STOPS then return end
    local at = floatingAnchor()
    if not (WS.Palette and WS.Palette.OpenPick) then return end
    WS.Palette.OpenPick({
        placeholder = "Add stop…",
        onPick = function(entry) S.AddStop(entry, at, true) end,
        onCancel = function() if view then show(at) end end,
    })
end

local function build()
    if frame then return end
    local my = cx
    local host = my.host
    if host then
        frame = CreateFrame("Frame", nil, host.parent)
        frame:SetSize(W, 300)
        frame:EnableMouse(true)
        frame:Hide()
        bodyParent = frame
    else
        frame = CreateFrame("Frame", "TransitRouteSheet", UIParent)
        frame:SetFrameStrata("DIALOG")
        frame:SetSize(W, 300)
        frame:EnableMouse(true)
        frame:Hide()
        K.Panel(frame)
        if type(UISpecialFrames) == "table" then table.insert(UISpecialFrames, "TransitRouteSheet") end
        K.Draggable(frame, "sheet")
        scrollFrame = CreateFrame("ScrollFrame", nil, frame)
        scrollFrame:SetPoint("TOPLEFT", frame, "TOPLEFT", 0, -HEADER_H)
        scrollFrame:SetPoint("BOTTOMRIGHT", frame, "BOTTOMRIGHT", 0, FOOTER_H)
        WS.Quiet("SetClipsChildren", scrollFrame.SetClipsChildren, scrollFrame, true)
        WS.Quiet("EnableMouseWheel", scrollFrame.EnableMouseWheel, scrollFrame, true)
        scrollChild = CreateFrame("Frame", nil, scrollFrame)
        scrollChild:SetSize(W, 100)
        WS.Quiet("SetScrollChild", scrollFrame.SetScrollChild, scrollFrame, scrollChild)
        scrollFrame:SetScript("OnMouseWheel", function(_, delta)
            if not view or my.host then return end
            local bodyH = scrollChild:GetHeight() or 0
            local viewH = scrollFrame:GetHeight() or 100
            local maxScroll = math.max(0, bodyH - viewH)
            scrollY = math.max(0, math.min(maxScroll, scrollY - (delta or 0) * 36))
            WS.Quiet("SetVerticalScroll", scrollFrame.SetVerticalScroll, scrollFrame, scrollY)
        end)
        bodyParent = scrollChild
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
    status = K.Text(bodyParent, SIZE.body, C.text2, "regular", { width = W - 40, wrap = true })

    -- 2-option Segmented Control ([ Fastest | Ordered ])
    segTrack = CreateFrame("Frame", nil, bodyParent)
    segTrack:SetSize(W - 40, 28)
    local segBg = K.Slice(segTrack, "rr8", "BACKGROUND", 0)
    segBg:SetVertexColor(1, 1, 1, A.soft)
    local segBorder = K.Slice(segTrack, "rr8b", "BACKGROUND", 1)
    segBorder:SetVertexColor(1, 1, 1, A.border)
    segPill = CreateFrame("Frame", nil, segTrack)
    segPill:SetHeight(22)
    local pillFill = K.Slice(segPill, "rr8", "ARTWORK", 0)
    pillFill:SetVertexColor(1, 1, 1, A.selected)
    local pillBorder = K.Slice(segPill, "rr8b", "ARTWORK", 1)
    pillBorder:SetVertexColor(1, 1, 1, 0.14)
    segFastestBtn = CreateFrame("Button", nil, segTrack)
    segFastestBtn:SetHeight(24)
    segFastestBtn:SetPoint("LEFT", segTrack, "LEFT", 3, 0)
    segFastestBtn.text = K.Text(segFastestBtn, SIZE.small, C.text2, "medium", { justify = "CENTER" })
    segFastestBtn.text:SetPoint("CENTER")
    segFastestBtn.text:SetText("Fastest")
    segFastestBtn:SetScript("OnClick", function() setMode("fastest") end)
    segOrderedBtn = CreateFrame("Button", nil, segTrack)
    segOrderedBtn:SetHeight(24)
    segOrderedBtn:SetPoint("RIGHT", segTrack, "RIGHT", -3, 0)
    segOrderedBtn.text = K.Text(segOrderedBtn, SIZE.small, C.text, "medium", { justify = "CENTER" })
    segOrderedBtn.text:SetPoint("CENTER")
    segOrderedBtn.text:SetText("Ordered")
    segOrderedBtn:SetScript("OnClick", function() setMode("ordered") end)
    segTrack:Hide()

    addStopBtn = K.Button(bodyParent, "+ Add stop", "ghost", { height = 26, onClick = function() openAddStopPicker() end })
    addStopBorder = K.Slice(addStopBtn, "rr8b", "BACKGROUND", 1)
    addStopBorder:SetVertexColor(1, 1, 1, 0.14)
    addStopBtn:Hide()
    suggestBtn = K.Button(bodyParent, "Suggest order", "ghost", { height = 26, onClick = function() runSuggest() end })
    suggestBtn:Hide()

    suggestBar = CreateFrame("Frame", nil, bodyParent)
    suggestBar:SetSize(W - 40, 28)
    local sbg = K.Slice(suggestBar, "rr8", "BACKGROUND", 0)
    sbg:SetVertexColor(C.teal[1], C.teal[2], C.teal[3], 0.14)
    suggestBarBorder = K.Slice(suggestBar, "rr8b", "BACKGROUND", 1)
    suggestBarBorder:SetVertexColor(C.teal[1], C.teal[2], C.teal[3], 0.55)
    suggestText = K.Text(suggestBar, SIZE.small, C.teal, "medium")
    suggestText:SetPoint("LEFT", suggestBar, "LEFT", 10, 0)
    suggestText:SetWidth(W - 40 - 72)
    revertSuggestBtn = K.Button(suggestBar, "Undo", "ghost", { height = 22, onClick = function() revertSuggest() end })
    revertSuggestBtn:SetWidth(52)
    revertSuggestBtn:SetPoint("RIGHT", suggestBar, "RIGHT", -4, 0)
    revertSuggestBtn:Hide()
    applySuggestBtn = K.Button(suggestBar, "Apply", "primary", { height = 22, onClick = function() applySuggest() end })
    applySuggestBtn:SetWidth(54)
    applySuggestBtn:SetPoint("RIGHT", suggestBar, "RIGHT", -4, 0)
    applySuggestBtn:SetScript("OnEnter", function()
        if view and view.multi and view.suggest and not view.suggestApplied and not view.suggestHover then
            view.suggestHover = true
            render()
        end
    end)
    applySuggestBtn:SetScript("OnLeave", function()
        if view and view.suggestHover then
            view.suggestHover = false
            render()
        end
    end)
    suggestBar:Hide()

    for i = 1, MAX_STOPS do
        local r = stopListItem(i)
        r:Hide()
    end

    frame.div = K.Divider(frame)
    followBtn = K.Button(frame, "Start", "primary", { height = 36, onClick = function() S.Follow() end })
    followBtn:SetWidth(W - 40 - 44)
    if host then
        settingsBtn = K.Button(frame, nil, "ghost", { icon = "stop", height = 36, onClick = function() Nav.Stop() end })
    else
        settingsBtn = K.Button(frame, nil, "ghost", { icon = "settings", height = 36, onClick = function() S.ToggleSettings() end })
        frame.div:SetPoint("BOTTOMLEFT", frame, "BOTTOMLEFT", 1, 68)
        frame.div:SetPoint("BOTTOMRIGHT", frame, "BOTTOMRIGHT", -1, 68)
        followBtn:SetPoint("BOTTOMLEFT", frame, "BOTTOMLEFT", 20, 18)
        settingsBtn:SetPoint("BOTTOMRIGHT", frame, "BOTTOMRIGHT", -20, 18)
    end
    settingsBtn:SetWidth(36)
    frame:SetScript("OnHide", function() if popover then popover:Hide() end end)
    local acc = 0
    frame:SetScript("OnUpdate", function(_, dt)
        acc = acc + (dt or 0)
        if acc < 0.25 or not view or cx ~= my then return end
        acc = 0
        if recoverDroppedJob() then return end
        if view.trip and view.trip == Nav.Trip() and not view.demo and view.multi and view.trip.stops == nil and (view.trip._downgradeSeq or 0) > (view.seenDowngradeSeq or 0) and not Jobs.ForegroundBusy() then
            syncOwnedDowngrade(view.trip)
            render()
            return
        end
        if view.trip and view.trip == Nav.Trip() and not view.demo and not view.multi and view.trip.stops and #view.trip.stops >= 2 and not Jobs.ForegroundBusy() then
            syncOwnedUpgrade(view.trip)
            render()
            return
        end
        if view.trip and (view.trip.res ~= view.renderedRes or view.trip._rev ~= view.renderedTripRev) then render(); return end
        local t = State.Now()
        for _, s in ipairs(stops) do
            if s.place:IsShown() and s.__leg then paintBadge(s, s.__leg, t) end
        end
    end)
    if S.listening then return end
    S.listening = true
    Nav.On(function(ev, trip)
        if not view then return end
        if (ev == "stop" or ev == "arrived") and view.trip == trip then
            local wasAwaiting = view.awaitingSingleReplan
            view.trip = nil
            view.seenDowngradeSeq = nil
            view.awaitingSingleReplan = nil
            local wasKilled = view.loading and ((view.fgJob and not Jobs.IsForeground(view.fgJob)) or wasAwaiting)
            if wasKilled then
                view.loading = false
                view.fgJob = nil
                view.rev = nextRev()
            end
            local hasPartial = (view.suggest and view.suggest.plan and view.suggest.plan.stops and view.stops and #view.suggest.plan.stops ~= #view.stops)
                or (view.suggestOrig and view.suggestOrig.plan and view.suggestOrig.plan.stops and view.stops and #view.suggestOrig.plan.stops ~= #view.stops)
            if view.suggestTrip ~= nil or view.suggestPrefixEnd ~= nil or view.suggestLoading or hasPartial then
                clearSuggest(view)
                view.rev = nextRev()
            end
            if wasKilled and not Jobs.ForegroundBusy() and not view.demo then
                if (view.multi and view.stops and #view.stops >= 2) or (not view.multi and view.dest) then
                    S.Replan()
                    return
                end
            end
            render()
        elseif ev == "settings" then
            if not view.demo then
                if view.multi and view.stops then
                    S.Replan()
                elseif (not view.trip or view.trip ~= Nav.Trip()) and view.dest then
                    S.Replan()
                end
            end
        elseif (ev == "replan" or ev == "replan_failed" or ev == "pause" or ev == "step" or ev == "refresh") and view.trip == trip then
            if view.multi and trip.stops and #trip.stops >= 2 then
                if view.loading and view.fgJob and (ev == "step" or not Jobs.IsForeground(view.fgJob)) then
                    view.loading = false
                    view.fgJob = nil
                    view.rev = nextRev()
                end
                if view.suggestLoading and view.suggestFgJob and (ev == "step" or not Jobs.IsForeground(view.suggestFgJob)) then
                    clearSuggest(view)
                    view.rev = nextRev()
                end
                local prevErr = view.err
                local prevLen = view.stops and #view.stops or 0
                local newPrefixEnd = trip.pausedAtStop and (trip.stopIdx or 1) or ((trip.stopIdx or 1) - 1)
                if (view.suggest or view.suggestLoading or view.suggestOrig)
                    and (view.suggestTrip ~= trip
                        or (view.suggestPrefixEnd or 0) ~= newPrefixEnd
                        or (trip._autoRefreshSeq or 0) ~= (view.suggestRefreshSeq or 0)
                        or (trip._settingsSeq or 0) ~= (view.suggestSettingsSeq or 0)) then
                    clearSuggest(view)
                    view.rev = nextRev()
                end
                view.stops = copyArray(trip.stops)
                view.mode = trip.mode or view.mode
                view.fixedEnd = trip.fixedEnd and true or false
                view.multiPlan = trip.multi
                if not view.loading and trip.multi and trip.multi.complete then
                    view.err = nil
                end
                if prevErr or prevLen ~= #trip.stops then
                    view.inputStops = copyArray(trip.stops)
                    clearSuggest(view)
                end
            elseif not view.multi and not view.demo and trip.stops and #trip.stops >= 2 then
                syncOwnedUpgrade(trip)
                if ev == "replan_failed" then
                    view.err = "No way found"
                end
            elseif trip.stops == nil and ((not view.multi and (view.awaitingSingleReplan or (ev == "replan" and trip.res and trip.res.best)))
                or (view.multi and (trip._downgradeSeq or 0) > (view.seenDowngradeSeq or 0) and (ev == "replan" or ev == "replan_failed"))) then
                if view.multi then
                    syncOwnedDowngrade(trip)
                    if ev == "replan_failed" then
                        view.res = nil
                        view.err = "No way found"
                    end
                else
                    view.seenDowngradeSeq = trip._downgradeSeq or 0
                    view.multi = false
                    view.stops = nil
                    view.inputStops = nil
                    view.multiPlan = nil
                    clearSuggest(view)
                    view.dest = trip.dest
                    view.entry = trip.dest
                    view.title = trip.dest and trip.dest.name or view.title
                    if view.awaitingSingleReplan or view.err or not (view.res and view.res.best) then
                        view.res = trip.res or trip.plan
                    end
                    view.ctx = trip.ctx
                    view.sel = trip.sel or 1
                    if ev == "replan_failed" then
                        view.loading = false
                        view.fgJob = nil
                        view.awaitingSingleReplan = nil
                        view.res = nil
                        view.err = "No way found"
                    elseif trip.res and trip.res.best then
                        view.loading = false
                        view.fgJob = nil
                        view.awaitingSingleReplan = nil
                        view.err = nil
                    elseif not view.loading then
                        view.err = nil
                    end
                end
            elseif view.loading and ((view.fgJob and not Jobs.IsForeground(view.fgJob)) or (view.awaitingSingleReplan and (view.multi or trip.stops ~= nil))) and not Jobs.ForegroundBusy() and not view.demo then
                view.loading = false
                view.fgJob = nil
                view.awaitingSingleReplan = nil
                view.rev = nextRev()
                if (view.multi and view.stops and #view.stops >= 2) or (not view.multi and view.dest) then
                    S.Replan()
                    return
                end
            end
            render()
        elseif (ev == "stop" or ev == "arrived" or ev == "pause" or ev == "step" or ev == "refresh" or ev == "replan" or ev == "replan_failed") and not view.demo then
            if ev == "step" and view.suggestLoading and view.suggestFgJob then
                clearSuggest(view)
                view.rev = nextRev()
                if recoverDroppedJob() then return end
                render()
                return
            end
            if recoverDroppedJob() then return end
        end
        if ev == "start" and popover and popover:IsShown() then S.RefreshPopover() end
    end)
end

recoverDroppedJob = function()
    if not view or view.demo then return false end
    local awaitingDropped = view.awaitingSingleReplan
    if view.loading and ((view.fgJob and not Jobs.IsForeground(view.fgJob)) or awaitingDropped) and not Jobs.ForegroundBusy() then
        view.loading = false
        view.fgJob = nil
        view.awaitingSingleReplan = nil
        view.rev = nextRev()
        if (view.multi and view.stops and #view.stops >= 2) or (not view.multi and view.dest) then
            S.Replan()
        else
            view.err = view.err or "No way found"
            render()
        end
        return true
    end
    if view.suggestLoading and view.suggestFgJob and not Jobs.IsForeground(view.suggestFgJob) then
        clearSuggest(view)
        view.rev = nextRev()
        render()
        return true
    end
    return false
end

show = function(at)
    sync()
    build()
    if WS.Palette and WS.Palette.IsShown and WS.Palette.IsShown() then WS.Palette.Close(true) end
    local curTrip = Nav.Trip()
    if view and not view.demo and curTrip and view.trip == curTrip and view.multi and curTrip.stops == nil and (curTrip._downgradeSeq or 0) > (view.seenDowngradeSeq or 0) then
        syncOwnedDowngrade(curTrip)
    elseif view and not view.demo and curTrip and view.trip == curTrip and not view.multi and curTrip.stops and #curTrip.stops >= 2 then
        syncOwnedUpgrade(curTrip)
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
    if cx.host then
        cx.host.onShow()
    end
    recoverDroppedJob()
end

local function hydrateFromTrip(trip)
    if not trip then return nil end
    if trip.stops and #trip.stops >= 2 then
        view = {
            multi = true,
            stops = copyArray(trip.stops),
            inputStops = copyArray(trip.stops),
            mode = trip.mode or "ordered",
            fixedEnd = trip.fixedEnd and true or false,
            multiPlan = trip.multi,
            trip = trip,
            seenDowngradeSeq = trip._downgradeSeq or 0,
            rev = nextRev(),
        }
    else
        view = {
            title = trip.dest and trip.dest.name or "?",
            entry = trip.dest,
            dest = trip.dest,
            res = trip.plan or trip.res,
            ctx = trip.ctx,
            sel = trip.sel or 1,
            trip = trip,
            seenDowngradeSeq = trip._downgradeSeq or 0,
            rev = nextRev(),
        }
    end
    return view
end

replanMulti = function()
    if not (view and view.multi and view.stops and #view.stops >= 2) then return end
    local v = view
    v.rev = nextRev()
    local rev = v.rev
    v.loading = true
    v.fgJob = nil
    clearSuggest(v)
    v.err = nil
    render()

    local trip = activeTrip()
    local prefixEnd = 0
    local prefix, rem = {}, copyArray(v.stops)
    if trip then
        prefixEnd = trip.pausedAtStop and (trip.stopIdx or 1) or ((trip.stopIdx or 1) - 1)
        if prefixEnd > 0 then
            rem = {}
            for k = 1, prefixEnd do prefix[k] = v.stops[k] end
            for k = prefixEnd + 1, #v.stops do rem[#rem + 1] = v.stops[k] end
        end
    end

    if trip and #rem == 0 then
        v.loading = false
        v.fgJob = nil
        local ut = Nav.UpdateMultiStops(v.stops, v.mode, v.fixedEnd, nil)
        v.trip = ut
        v.seenDowngradeSeq = ut and ut._downgradeSeq or 0
        if ut and ut.multi then
            v.multiPlan = ut.multi
            v.stops = copyArray(ut.stops or v.stops)
        elseif ut then
            v.multi = false
            v.stops = nil
            v.dest = ut.dest
            v.entry = ut.dest
            v.title = ut.dest and ut.dest.name or v.title
            v.res = ut.res or ut.plan
            v.sel = ut.sel or 1
        elseif v.multiPlan then
            local mp = cloneMultiPlan(v.multiPlan)
            mp.stops = copyArray(v.stops)
            if mp.legs then
                for k = #v.stops + 1, #mp.legs do mp.legs[k] = nil end
                local firstLeg = mp.legs[1]
                local lastLeg = mp.legs[#v.stops]
                if lastLeg and lastLeg.arrive then
                    mp.arrive = lastLeg.arrive
                    local dep = (firstLeg and firstLeg.depart) or mp.depart or State.Now()
                    mp.totalSeconds = lastLeg.arrive - dep
                end
            end
            v.multiPlan = mp
        end
        render()
        return
    end

    local done = false
    local job = WS.MultiRoute.PlanAsync(rem, { mode = v.mode or "ordered", fixedEnd = v.fixedEnd and true or false }, function(plan, err)
        done = true
        if view ~= v or v.rev ~= rev or not v.multi then return end
        v.fgJob = nil
        v.loading = false
        if not plan or not plan.complete then
            if not trip then v.multiPlan = plan end
            v.err = err or (plan and plan.failedAt and ("Stop " .. tostring(prefixEnd + plan.failedAt) .. " unreachable")) or "No way found"
            render()
            return
        end
        local orderedRem = (v.mode == "fastest" and plan.orderedStops and #plan.orderedStops == #rem) and plan.orderedStops or rem
        if prefixEnd > 0 then
            local combined = copyArray(prefix)
            for _, s in ipairs(orderedRem) do combined[#combined + 1] = s end
            v.stops = combined
        else
            v.stops = copyArray(orderedRem)
        end
        v.err = nil
        if trip then
            local ut = Nav.UpdateMultiStops(v.stops, v.mode, v.fixedEnd, plan)
            v.trip = ut
            v.seenDowngradeSeq = ut and ut._downgradeSeq or 0
            if ut and ut.multi then
                v.multiPlan = ut.multi
                v.stops = copyArray(ut.stops or v.stops)
            else
                v.multiPlan = plan
            end
        else
            v.multiPlan = plan
        end
        render()
    end)
    if not done and view == v and v.rev == rev and v.loading then
        v.fgJob = job
    end
end

toggleMode = function()
    if not (view and view.multi and view.stops and #view.stops >= 2) then return end
    if view.loading or view.suggestLoading then return end
    clearSuggest(view)
    if (view.mode or "ordered") == "ordered" then
        view.mode = "fastest"
        if not view.inputStops then view.inputStops = copyArray(view.stops) end
        replanMulti()
    else
        view.mode = "ordered"
        view.inputStops = copyArray(view.stops)
        local validPlan = not view.err and view.multiPlan and view.multiPlan.complete and view.multiPlan.legs and #view.multiPlan.legs == #view.stops
        if validPlan then view.multiPlan.mode = "ordered" end
        local trip = activeTrip()
        if trip and validPlan then
            local ut = Nav.UpdateMultiStops(view.stops, "ordered", view.fixedEnd, view.multiPlan)
            view.trip = ut
            view.seenDowngradeSeq = ut and ut._downgradeSeq or 0
        end
        render()
    end
end

setMode = function(targetMode)
    if not (view and view.multi and view.stops and #view.stops >= 2) then return end
    if (view.mode or "ordered") == targetMode then return end
    toggleMode()
end

pinStopAt = function(idx)
    if not (view and view.multi and view.stops and #view.stops >= 2) then return end
    if view.loading or view.suggestLoading then return end
    local n = #view.stops
    if not idx or idx < 1 or idx > n then return end
    if idx == n then
        togglePin()
        return
    end
    local trip = activeTrip()
    local minMoveIdx = trip and ((trip.pausedAtStop and ((trip.stopIdx or 1) + 1)) or (trip.stopIdx or 1)) or 1
    if idx < minMoveIdx then return end
    local stp = table.remove(view.stops, idx)
    view.stops[#view.stops + 1] = stp
    view.inputStops = copyArray(view.stops)
    view.fixedEnd = true
    clearSuggest(view)
    replanMulti()
end

togglePin = function()
    if not (view and view.multi and view.stops and #view.stops >= 2) then return end
    if view.loading or view.suggestLoading then return end
    view.fixedEnd = not view.fixedEnd
    clearSuggest(view)
    if view.mode == "fastest" then
        if view.fixedEnd and view.inputStops and #view.inputStops == #view.stops then
            local want = view.inputStops[#view.inputStops]
            local trip = activeTrip()
            local prefixEnd = trip and (trip.pausedAtStop and (trip.stopIdx or 1) or ((trip.stopIdx or 1) - 1)) or 0
            local idx
            for k = #view.stops, prefixEnd + 1, -1 do
                if view.stops[k] and want and view.stops[k].key == want.key then idx = k; break end
            end
            if idx and idx < #view.stops then
                local stp = table.remove(view.stops, idx)
                view.stops[#view.stops + 1] = stp
            end
        end
        replanMulti()
    else
        local validPlan = not view.err and view.multiPlan and view.multiPlan.complete and view.multiPlan.legs and #view.multiPlan.legs == #view.stops
        if validPlan then view.multiPlan.fixedEnd = view.fixedEnd end
        local trip = activeTrip()
        if trip and validPlan then
            local ut = Nav.UpdateMultiStops(view.stops, view.mode, view.fixedEnd, view.multiPlan)
            view.trip = ut
            view.seenDowngradeSeq = ut and ut._downgradeSeq or 0
        end
        render()
    end
end

runSuggest = function()
    if not (view and view.multi and view.stops and #view.stops >= 2 and (view.mode or "ordered") == "ordered") then return end
    if view.loading or view.suggestLoading then return end
    local v = view
    v.rev = nextRev()
    local rev = v.rev

    local trip = activeTrip()
    local prefixEnd = 0
    local prefix, planStops = {}, v.stops
    if trip then
        prefixEnd = trip.pausedAtStop and (trip.stopIdx or 1) or ((trip.stopIdx or 1) - 1)
        if prefixEnd > 0 then
            planStops = {}
            for k = 1, prefixEnd do prefix[k] = v.stops[k] end
            for k = prefixEnd + 1, #v.stops do planStops[#planStops + 1] = v.stops[k] end
        end
    end
    if #planStops < 2 then
        clearSuggest(v)
        render()
        return
    end
    v.suggestLoading = true
    v.suggestFgJob = nil
    v.suggestTrip = trip
    v.suggestPrefixEnd = prefixEnd
    v.suggestRefreshSeq = trip and (trip._autoRefreshSeq or 0) or 0
    v.suggestSettingsSeq = trip and (trip._settingsSeq or 0) or 0
    render()

    local sugDone = false
    local sugJob = WS.MultiRoute.PlanAsync(planStops, { mode = "ordered", fixedEnd = v.fixedEnd and true or false, suggest = true, compareWithCurrent = true }, function(plan)
        sugDone = true
        if view ~= v or v.rev ~= rev or not v.multi then return end
        v.suggestFgJob = nil
        local curTrip = activeTrip()
        local curPrefix = curTrip and (curTrip.pausedAtStop and (curTrip.stopIdx or 1) or ((curTrip.stopIdx or 1) - 1)) or 0
        if curTrip ~= trip or curPrefix ~= prefixEnd
            or (curTrip and ((curTrip._autoRefreshSeq or 0) ~= (v.suggestRefreshSeq or 0) or (curTrip._settingsSeq or 0) ~= (v.suggestSettingsSeq or 0))) then
            clearSuggest(v)
            render()
            return
        end
        v.suggestLoading = false
        local sug = plan and plan.suggest
        if sug and (sug.fixesUnreachable or ((sug.savedSeconds or 0) > 1e-6 and sug.plan and sug.plan.complete)) then
            if prefixEnd > 0 and sug.orderedStops then
                local combined = copyArray(prefix)
                for _, s in ipairs(sug.orderedStops) do combined[#combined + 1] = s end
                sug.orderedStops = combined
            end
            v.suggest = sug
            v.suggestOrig = { stops = copyArray(v.stops), plan = cloneMultiPlan(v.multiPlan), err = v.err }
            v.suggestApplied = false
            v.suggestTrip = trip
            v.suggestPrefixEnd = prefixEnd
            v.suggestRefreshSeq = trip and (trip._autoRefreshSeq or 0) or 0
            v.suggestSettingsSeq = trip and (trip._settingsSeq or 0) or 0
        else
            clearSuggest(v)
        end
        render()
    end)
    if not sugDone and view == v and v.rev == rev and v.suggestLoading then
        v.suggestFgJob = sugJob
    end
end

applySuggest = function()
    if not (view and view.multi and (view.mode or "ordered") == "ordered" and view.suggest and view.suggest.orderedStops and view.suggest.plan) then return end
    if view.suggestApplied then return end
    local trip = activeTrip()
    if not trip and ((view.suggestPrefixEnd or 0) > 0 or (view.suggest.plan.stops and #view.suggest.plan.stops ~= #view.stops)) then
        clearSuggest(view)
        replanMulti()
        return
    end
    view.stops = copyArray(view.suggest.orderedStops)
    view.inputStops = copyArray(view.stops)
    view.err = nil
    view.suggestHover = false
    view.suggestApplied = true
    if trip then
        local ut = Nav.UpdateMultiStops(view.stops, view.mode, view.fixedEnd, cloneMultiPlan(view.suggest.plan))
        view.trip = ut
        view.seenDowngradeSeq = ut and ut._downgradeSeq or 0
        view.multiPlan = (ut and ut.multi) or cloneMultiPlan(view.suggest.plan)
    else
        view.multiPlan = cloneMultiPlan(view.suggest.plan)
    end
    render()
end

revertSuggest = function()
    if not (view and view.multi and (view.mode or "ordered") == "ordered" and view.suggestOrig) then return end
    if not view.suggestApplied then return end
    local trip = activeTrip()
    if not trip and view.suggestOrig.plan and view.suggestOrig.plan.stops and #view.suggestOrig.plan.stops ~= #view.stops then
        view.stops = copyArray(view.suggestOrig.stops)
        view.inputStops = copyArray(view.stops)
        clearSuggest(view)
        replanMulti()
        return
    end
    view.stops = copyArray(view.suggestOrig.stops)
    view.inputStops = copyArray(view.stops)
    view.suggestApplied = false
    local origPlan = cloneMultiPlan(view.suggestOrig.plan)
    local origValid = origPlan and origPlan.complete and origPlan.legs and #origPlan.legs == #view.stops
    if origValid then
        view.err = nil
    else
        view.err = view.suggestOrig.err or (origPlan and not origPlan.complete and origPlan.failedAt and ("Stop " .. tostring(origPlan.failedAt) .. " unreachable")) or "No way found"
    end
    if trip and origValid then
        local ut = Nav.UpdateMultiStops(view.stops, view.mode, view.fixedEnd, origPlan)
        view.trip = ut
        view.seenDowngradeSeq = ut and ut._downgradeSeq or 0
        view.multiPlan = (ut and ut.multi) or origPlan
    else
        view.multiPlan = origValid and origPlan or nil
    end
    render()
end

local function receive(v, rev)
    return function(res, ctx, info, entry)
        if view ~= v or v.multi or v.rev ~= rev then return end
        v.fgJob = nil
        v.loading = false
        if not res then v.err = (ctx == "no way found") and "No way found" or ("Cannot plan: " .. tostring(ctx))
        else
            v.res, v.ctx, v.info, v.sel, v.err = res, ctx, info, 1, nil
            if entry then v.entry, v.title = entry, entry.name; v.dest = { name = entry.name, map = entry.map, x = entry.x, y = entry.y }; Cat.PushRecent(entry) end
        end
        render()
    end
end

function S.Clear()
    if view then
        view.loading = false
        view.fgJob = nil
        view.awaitingSingleReplan = nil
        clearSuggest(view)
        view.rev = nextRev()
    end
    view = nil
    scrollY = 0
    if floating then floating.scrollY = 0 end
    if hosted then hosted.scrollY = 0 end
    if scrollFrame and scrollFrame.SetVerticalScroll then
        WS.Quiet("SetVerticalScroll", scrollFrame.SetVerticalScroll, scrollFrame, 0)
    end
    if suggestBar then suggestBar:Hide() end
end

function S.PlanTo(entry, at)
    local rev = nextRev()
    local v = { title = entry.name, entry = entry, dest = { name = entry.name, map = entry.map, x = entry.x, y = entry.y }, loading = true, multi = false, rev = rev }
    view = v
    scrollY = 0
    show(at)
    local job = Nav.Plan(v.dest, receive(v, rev))
    if view == v and v.rev == rev and v.loading then
        v.fgJob = job
    end
end
function S.PlanFastest(label, cands, at)
    local rev = nextRev()
    local v = { title = string.lower(label), loading = true, multi = false, rev = rev }
    view = v
    scrollY = 0
    show(at)
    local job = Cat.PlanFastest(cands, receive(v, rev))
    if view == v and v.rev == rev and v.loading then
        v.fgJob = job
    end
end
function S.AddStop(entry, at, keepView)
    if type(entry) ~= "table" or entry.map == nil or entry.x == nil or entry.y == nil then return false end
    local curTrip = Nav.Trip()
    if curTrip and (not view or view.demo or (not keepView and not S.IsShown() and (view.trip ~= curTrip or (view.multi and not curTrip.stops) or (not view.multi and curTrip.stops and #curTrip.stops >= 2)))) then
        hydrateFromTrip(curTrip)
    elseif curTrip and view and not view.demo and view.trip == curTrip and view.multi and curTrip.stops == nil and (curTrip._downgradeSeq or 0) > (view.seenDowngradeSeq or 0) then
        syncOwnedDowngrade(curTrip)
    elseif curTrip and view and not view.demo and view.trip == curTrip and not view.multi and curTrip.stops and #curTrip.stops >= 2 then
        syncOwnedUpgrade(curTrip)
    end
    if not view or view.demo or (not view.multi and not view.entry and not view.dest) then
        S.PlanTo(entry, at)
        return true
    end
    view.awaitingSingleReplan = nil
    view.fgJob = nil
    if not view.multi then
        local first = cloneStop(view.entry or view.dest)
        local second = cloneStop(entry)
        view.multi = true
        view.stops = { first, second }
        view.inputStops = { first, second }
        view.mode = view.mode or "ordered"
        view.fixedEnd = view.fixedEnd and true or false
        view.multiPlan = nil
        clearSuggest(view)
    else
        if #view.stops >= MAX_STOPS then return false end
        local added = cloneStop(entry)
        view.stops[#view.stops + 1] = added
        view.inputStops = view.inputStops or copyArray(view.stops)
        if #view.inputStops < #view.stops then view.inputStops[#view.inputStops + 1] = added end
        clearSuggest(view)
    end
    if not entry.transient and Cat and Cat.PushRecent then Cat.PushRecent(entry) end
    show(at)
    replanMulti()
    return true
end
function S.RemoveStop(i)
    if not (view and view.multi and view.stops and i and i >= 1 and i <= #view.stops) then return false end
    local trip = activeTrip()
    if trip then
        local cutoff = trip.pausedAtStop and (trip.stopIdx or 1) or ((trip.stopIdx or 1) - 1)
        if i <= cutoff then return false end
        if (not view.err) and not trip.pausedAtStop and cutoff >= 1 and #view.stops <= cutoff + 1 then return false end
    end
    local removed = table.remove(view.stops, i)
    if view.inputStops and removed then
        for k = #view.inputStops, 1, -1 do
            if view.inputStops[k] == removed or (removed.key and view.inputStops[k] and view.inputStops[k].key == removed.key) then
                table.remove(view.inputStops, k)
                break
            end
        end
    end
    clearSuggest(view)
    if #view.stops == 1 then
        local rem = view.stops[1]
        if trip then
            if (trip.stopIdx or 1) >= 2 then
                hydrateFromTrip(trip)
                render()
                return true
            end
            local prevLeg = view.multiPlan and view.multiPlan.legs and view.multiPlan.legs[1]
            local prevRes = (prevLeg and (prevLeg.res or (prevLeg.it and { best = prevLeg.it, alternatives = {} }))) or trip.plan or trip.res
            local prevCtx = (prevLeg and prevLeg.ctx) or trip.ctx
            local sameTarget = (trip.dest == rem) or ((trip.dest and rem) and ((trip.dest.key and rem.key and trip.dest.key == rem.key) or (trip.dest.map == rem.map and trip.dest.x == rem.x and trip.dest.y == rem.y and trip.dest.name == rem.name))) and true or false
            view.rev = nextRev()
            view.loading = not sameTarget
            view.fgJob = nil
            view.awaitingSingleReplan = (not sameTarget) and true or nil
            view.multi = false
            view.stops = nil
            view.inputStops = nil
            view.multiPlan = nil
            view.entry = rem
            view.dest = rem
            view.title = rem.name
            view.err = nil
            local ut = Nav.UpdateMultiStops({ rem }, nil, nil, nil)
            view.trip = ut
            view.seenDowngradeSeq = ut and ut._downgradeSeq or 0
            if ut then
                if sameTarget then
                    view.res = ut.res or ut.plan
                    view.sel = ut.sel or 1
                    view.ctx = ut.ctx
                    view.loading = false
                    view.awaitingSingleReplan = nil
                else
                    view.res = nil
                    view.sel = 1
                    view.ctx = nil
                end
            else
                view.loading = false
                view.awaitingSingleReplan = nil
                view.res = prevRes
                view.sel = 1
                view.ctx = prevCtx
            end
            render()
        else
            S.PlanTo(rem)
        end
        return true
    end
    view.fgJob = nil
    replanMulti()
    return true
end
function S.MoveStop(i, dir)
    if not (view and view.multi and view.stops and (view.mode or "ordered") == "ordered") then return false end
    if view.loading or view.suggestLoading then return false end
    local trip = activeTrip()
    local minIdx = trip and (trip.pausedAtStop and ((trip.stopIdx or 1) + 1) or (trip.stopIdx or 1)) or 1
    local j = i + (dir or 0)
    if i < minIdx or j < minIdx or i > #view.stops or j > #view.stops or i == j then return false end
    view.stops[i], view.stops[j] = view.stops[j], view.stops[i]
    view.inputStops = copyArray(view.stops)
    clearSuggest(view)
    replanMulti()
    return true
end
function S.Replan()
    if not view or view.demo then return end
    view.awaitingSingleReplan = nil
    if view.multi and view.stops then
        clearSuggest(view)
        replanMulti()
        return
    end
    if not view.dest then return end
    local v = view
    v.rev = nextRev()
    local rev = v.rev
    v.loading, v.err, v.fgJob = true, nil, nil
    clearSuggest(v)
    render()
    local job = Nav.Plan(v.dest, receive(v, rev))
    if view == v and v.rev == rev and v.loading then
        v.fgJob = job
    end
end
function S.ShowTrip()
    local trip = Nav.Trip()
    if not trip then return false end
    hydrateFromTrip(trip)
    show(nil)
    return true
end
function S.Select(i)
    if not view or view.multi then return end
    view.sel = i
    render()
end
function S.Follow()
    if not view or view.loading or view.suggestLoading or view.err then return end
    if view.multi then
        if not (view.multiPlan and view.multiPlan.complete) then return end
        local trip = Nav.Trip()
        if not (view.trip and trip == view.trip and trip.stops ~= nil) then
            view.trip = Nav.FollowMulti(view.multiPlan, { mode = view.mode, fixedEnd = view.fixedEnd })
            view.seenDowngradeSeq = view.trip and view.trip._downgradeSeq or 0
        end
        if cx.host then render() else S.Close() end
        return
    end
    if not view.res then return end
    if view.demo then if WS.Pill.Demo then WS.Pill.Demo(view) end; return end
    local trip = Nav.Trip()
    if not (view.trip and trip == view.trip and trip.sel == view.sel) then
        view.trip = Nav.Follow(view.dest, view.res, view.sel, view.ctx)
        view.seenDowngradeSeq = view.trip and view.trip._downgradeSeq or 0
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
    local isMulti = (view and view.multi and view.stops and #view.stops >= 2) and true or false
    local trip = activeTrip()
    local out = {
        shown = S.IsShown(),
        loading = (view and (view.loading or view.suggestLoading)) and true or false,
        err = view and view.err,
        sel = view and view.sel,
        headline = headline and headline:GetText(),
        subtitle = subtitle and subtitle:GetText(),
        chips = {},
        stops = {},
        follow = followBtn and followBtn.text:GetText(),
        multi = isMulti,
        stopCount = isMulti and #view.stops or ((view and (view.entry or view.dest)) and 1 or 0),
        stopIdx = (isMulti and trip) and trip.stopIdx or nil,
    }
    if isMulti then
        out.mode = view.mode or "ordered"
        out.fixedEnd = view.fixedEnd and true or false
    end
    for _, c in ipairs(chips) do if c:IsShown() then out.chips[#out.chips + 1] = { label = c.text:GetText(), selected = c.selected } end end
    for _, s in ipairs(stops) do
        if s.place:IsShown() then
            out.stops[#out.stops + 1] = { clock = s.clock:GetText(), place = s.place:GetText(), line = s.line:IsShown() and s.line:GetText() or nil,
                badge = s.badgeFrame:IsShown() and s.badgeText or nil, dashed = s.dash:IsShown() }
        end
    end
    if isMulti then
        out.stopKeys = {}
        for i, stp in ipairs(view.stops) do out.stopKeys[i] = stp.key end
        if view.suggest and (view.mode or "ordered") == "ordered" then
            out.suggest = {
                savedSeconds = view.suggest.savedSeconds,
                fixesUnreachable = view.suggest.fixesUnreachable and true or false,
                applied = view.suggestApplied and true or false,
            }
        end
        local mp = view.multiPlan
        if mp and mp.complete and not view.err then
            out.seconds = mp.totalSeconds
            out.legs = {}
            for _, legRec in ipairs(mp.legs or {}) do
                if legRec.it and legRec.it.legs then
                    for _, l in ipairs(legRec.it.legs) do
                        out.legs[#out.legs + 1] = { mode = l.mode, to = l.to and l.to.name or "?" }
                    end
                end
            end
        end
    else
        local it = view and view.rendered
        if it then out.legs = {}; for i, l in ipairs(it.legs) do out.legs[i] = { mode = l.mode, to = l.to.name } end; out.seconds = it.seconds end
    end
    return out
end
function S.Chip(i) return chips[i] end
function S.FollowButton() sync(); build(); return followBtn end
function S.StopButton() sync(); build(); return settingsBtn end
function S.ModeButton()
    sync(); build()
    return (view and (view.mode or "ordered") == "fastest") and segOrderedBtn or segFastestBtn
end
function S.FastestButton() sync(); build(); return segFastestBtn end
function S.OrderedButton() sync(); build(); return segOrderedBtn end
function S.PinButton()
    sync(); build()
    local n = (view and view.multi and view.stops and #view.stops >= 1) and #view.stops or 1
    return (stopRows[n] and stopRows[n].pinBtn) or (stopRows[1] and stopRows[1].pinBtn)
end
function S.StopPinButton(i) sync(); build(); return stopRows[i] and stopRows[i].pinBtn end
function S.AddStopButton() sync(); build(); return addStopBtn end
function S.SuggestButton() sync(); build(); return suggestBtn end
function S.ApplySuggestButton() sync(); build(); return applySuggestBtn end
function S.RevertSuggestButton() sync(); build(); return revertSuggestBtn end
function S.MoveUpButton(i) sync(); build(); return stopRows[i] and stopRows[i].upBtn end
function S.MoveDownButton(i) sync(); build(); return stopRows[i] and stopRows[i].downBtn end
function S.RemoveStopButton(i) sync(); build(); return stopRows[i] and stopRows[i].removeBtn end
function S.HasView() return view ~= nil and not view.demo end
WS.UI = WS.UI or {}
WS.UI.SheetOwnsTrip = function(trip)
    return trip ~= nil and view ~= nil and not view.demo and view.multi and view.stops ~= nil and view.trip == trip
end
