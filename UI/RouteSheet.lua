-------------------------------------------------------------------------------
--  Transit UI/RouteSheet.lua - the route sheet: total time and destination,
--  alternatives as chips, a timeline (clock offsets, a rail of ring dots joined
--  by a teal line - dashed on foot, solid on vehicles - places, and each leg's
--  "icon + description + duration"), live departure badges, "Follow the
--  spirit" and a settings popover. Draggable; the position is remembered.
--
--  What it shows (and every command) lives in UI/RouteModel.lua; this file only
--  draws it. Each place it can appear - the floating window or hosted in the
--  iZeroth phone - is its own View instance (UI/Surface.lua) holding its own
--  widgets (self.frame, self.body, self.chips, ...).
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local S = {}
WS.RouteSheet = S
local K, Cat, Nav, State, M = WS.Kit, WS.Catalog, WS.Nav, WS.State, WS.RouteModel
local C, A, SIZE = K.C, K.A, K.SIZE
local floor = math.floor

local STOP_H, HEADER_H, FOOTER_H = 50, 60, 76
local MAX_STOPS = M.MAX_STOPS
S.MODE = { walk = "Walk", ride = "Ride", fly = "Flight", boat = "Boat", zeppelin = "Zeppelin", tram = "Tram", portal = "Portal", hearth = "Hearthstone", teleport = "Teleport" }
S.ICON = { walk = "walk", ride = "mount", fly = "flight", boat = "boat", zeppelin = "zeppelin", tram = "tram", portal = "portal", hearth = "hearth", teleport = "teleport" }
S.TRANSPORT = { boat = true, zeppelin = true, tram = true }
local GROUND = { walk = true, ride = true }
local PLACE_WORD = { zeppelin = "tower", boat = "dock", tram = "station" }

-------------------------------------------------------------------------------
--  Views: one per place (floating window, phone host)
-------------------------------------------------------------------------------
local View = {}
View.__index = View

local function newView(host, spec)
    local v = setmetatable({ chips = {}, stops = {}, stopRows = {}, stopHeaders = {}, scrollY = 0 }, View)
    if host then v.W, v.RAIL_X, v.PLACE_X = host.width, 58, 74
    else v.W, v.RAIL_X, v.PLACE_X = spec.W, spec.RAIL_X, spec.PLACE_X end
    return v
end
local surf = WS.Surface.New("sheet", { newView = newView, floating = { W = 360, RAIL_X = 70, PLACE_X = 88 } })
S.Surface = surf

-- host = { parent, width, active, onShow, onBack, onLayout } or nil (UI/Surface.lua)
function S.Host(host) surf:Host(host) end
function S.Hosted() return surf:View().host ~= nil end
function S.NavOptChips() return surf:View().navOpt end
function S.Sync() surf:Sync() end
function S.ContentHeight() local f = surf:View().frame; return f and f.__contentH or 0 end
function S.Render() surf:View():render() end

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
-- the first town only this itinerary's vehicles reach ("Via Grom'gol")
local function uniqueTown(its, i)
    for _, l in ipairs(its[i].legs) do
        if not GROUND[l.mode] then
            local tn, shared = town(l.to), false
            for j, o in ipairs(its) do
                if j ~= i then for _, ol in ipairs(o.legs) do if not GROUND[ol.mode] and town(ol.to) == tn then shared = true end end end
            end
            if not shared then return "Via " .. tn end
        end
    end
end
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
            if unique then label = S.MODE[f.mode] or f.mode else label = uniqueTown(its, i) end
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

-------------------------------------------------------------------------------
--  Smart Nav option chips (Roads / Safe drops): live toggles shown while
--  planning, in both floating and phone mode. A tap flips the setting, which
--  forgets the terrain path and re-plans (Nav.SettingsChanged).
-------------------------------------------------------------------------------
local NAV_OPTS = {
    { key = "roads", label = "Roads", setting = "preferRoads", tip = "Prefer Azeroth's roads to avoid mobs" },
    { key = "drops", label = "Safe drops", setting = "allowDropShortcuts", tip = "Allow safe one-way ledge shortcuts" },
}
local function navOptClick(self)
    local st = Nav.Settings()
    st[self.navSetting] = not (st[self.navSetting] ~= false)
    self:SetSelected(st[self.navSetting] ~= false)
    Nav.SettingsChanged()
end
local function navOptEnter(self)
    if GameTooltip and GameTooltip.SetOwner then
        GameTooltip:SetOwner(self, "ANCHOR_TOP"); GameTooltip:SetText(self.navTip); GameTooltip:Show()
    end
end
local function tipHide() if GameTooltip and GameTooltip.Hide then GameTooltip:Hide() end end

function View:navOptChips()
    if self.navOpt then return self.navOpt end
    local list = {}
    for _, o in ipairs(NAV_OPTS) do
        local c = K.Chip(self.body, o.label, { height = 22 })
        c.navKey, c.navSetting, c.navTip = o.key, o.setting, o.tip
        c:SetScript("OnClick", navOptClick)
        c:SetScript("OnEnter", navOptEnter)
        c:SetScript("OnLeave", tipHide)
        c:Hide()
        list[#list + 1] = c
    end
    self.navOpt = list
    return list
end
-- lays the chips out on one row at y; returns the y below it
function View:placeNavOpts(y)
    local x = 20
    for _, c in ipairs(self:navOptChips()) do
        c:SetSelected(Nav.Settings()[c.navSetting] ~= false)
        c:ClearAllPoints(); c:SetPoint("TOPLEFT", self.body, "TOPLEFT", x, y)
        c:Show()
        x = x + (c:GetWidth() or 60) + 6
    end
    return y - 28
end
function View:hideNavOpts()
    if self.navOpt then for _, c in ipairs(self.navOpt) do c:Hide() end end
end

-------------------------------------------------------------------------------
--  Timeline pieces
-------------------------------------------------------------------------------
function View:stopRow(i)
    local s = self.stops[i]
    if s then return s end
    local parent = self.body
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
    self.stops[i] = s
    return s
end
local STOP_PARTS = { "clock", "dot", "place", "badgeFrame", "icon", "line", "solid", "dash" }
local function hideStop(s)
    s.__leg = nil
    for _, k in ipairs(STOP_PARTS) do s[k]:Hide() end
end

function View:stopHeader(i)
    local h = self.stopHeaders[i]
    if h then return h end
    h = K.Text(self.body, SIZE.small, C.text, "medium")
    self.stopHeaders[i] = h
    return h
end

local function pinEnter(self)
    local r = self.row
    if not r.__isPinned and self:IsEnabled() then self.fill:SetVertexColor(1, 1, 1, A.hover); K.Tint(self.icon, C.text, 0.95) end
end
local function pinLeave(self)
    local r = self.row
    if not r.__isPinned then
        self.fill:SetVertexColor(1, 1, 1, r.__isLast and 0.06 or 0)
        K.Tint(self.icon, C.text2, 0.75)
    end
end
local function rowEnter(r) if r.__canHoverPin then r.pinBtn:Show() end end
local function rowLeave(r)
    if r.__canHoverPin and not (r.pinBtn.IsMouseOver and r.pinBtn:IsMouseOver()) then r.pinBtn:Hide() end
end

local function rowButton(r, icon, onClick)
    local b = K.Button(r, nil, "ghost", { icon = icon, height = 20, onClick = onClick })
    b:SetWidth(20)
    return b
end

function View:stopListItem(i)
    local r = self.stopRows[i]
    if r then return r end
    local idx = i
    r = CreateFrame("Frame", nil, self.body)
    r:SetSize(self.W - 40, 28)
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
    r.removeBtn = rowButton(r, "close", function() S.RemoveStop(idx) end)
    r.removeBtn:SetPoint("RIGHT", r, "RIGHT", -4, 0)
    r.downBtn = rowButton(r, "chevron-down", function() S.MoveStop(idx, 1) end)
    r.downBtn:SetPoint("RIGHT", r.removeBtn, "LEFT", -3, 0)
    r.upBtn = rowButton(r, "chevron-up", function() S.MoveStop(idx, -1) end)
    r.upBtn:SetPoint("RIGHT", r.downBtn, "LEFT", -3, 0)
    local pin = CreateFrame("Button", nil, r)
    pin.row = r
    pin:SetSize(20, 20)
    pin.fill = K.Slice(pin, "rr8", "BACKGROUND", 0)
    pin.fill:SetVertexColor(1, 1, 1, 0)
    pin.icon = K.Icon(pin, "pin", 12, C.text2)
    pin.icon:SetPoint("CENTER")
    pin.text = K.Text(pin, SIZE.label, C.text2, "regular")
    pin.text:Hide()
    pin:SetScript("OnClick", function() M.PinStopAt(idx) end)
    pin:SetScript("OnEnter", pinEnter)
    pin:SetScript("OnLeave", pinLeave)
    r.pinBtn = pin
    r:SetScript("OnEnter", rowEnter)
    r:SetScript("OnLeave", rowLeave)
    self.stopRows[i] = r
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

local function showEnabled(b, on, offAlpha)
    if on then b:Enable(); b:SetAlpha(1) else b:Disable(); b:SetAlpha(offAlpha) end
end

-------------------------------------------------------------------------------
--  Render
-------------------------------------------------------------------------------
function View:updateScrollBounds(bodyH, winH)
    local sf = self.scrollFrame
    if self.host or not sf then return end
    local W = self.W
    local viewH = math.max(40, winH - HEADER_H - FOOTER_H)
    sf:SetSize(W, viewH)
    self.scrollChild:SetSize(W, math.max(1, bodyH))
    local maxScroll = math.max(0, bodyH - viewH)
    if self.scrollY < 0 then self.scrollY = 0 elseif self.scrollY > maxScroll then self.scrollY = maxScroll end
    WS.Quiet("SetVerticalScroll", sf.SetVerticalScroll, sf, self.scrollY)
    WS.Quiet("UpdateScrollChildRect", sf.UpdateScrollChildRect, sf)
end

-- one stop of the timeline (and, with a leg l, the leg after it) at y -> the y below it
function View:timelineRow(rowIdx, y, l, clockText, placeText, t, alpha)
    local parent, RAIL_X, PLACE_X, W = self.body, self.RAIL_X, self.PLACE_X, self.W
    local s = self:stopRow(rowIdx)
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
    if not l then return y - 26 end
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

function View:hideAll()
    for _, c in ipairs(self.chips) do c:Hide() end
    for _, s in ipairs(self.stops) do hideStop(s) end
    for _, r in ipairs(self.stopRows) do r:Hide() end
    for _, h in ipairs(self.stopHeaders) do h:Hide() end
    if self.segTrack then self.segTrack:Hide() end
    if self.addStopBtn then self.addStopBtn:Hide() end
    self:hideNavOpts()
    if self.suggestBtn then self.suggestBtn:Hide(); self.suggestBtn:Disable() end
    if self.suggestBar then self.suggestBar:Hide() end
end

-- "no route yet" (loading / error) under the controls -> the y below it
function View:renderStatus(head, text, y, dy)
    self.headline:SetText(head)
    local st = self.status
    st:SetText(text)
    st:ClearAllPoints(); st:SetPoint("TOPLEFT", self.body, "TOPLEFT", 20, y - dy); st:Show()
    self.followBtn:Disable(); self.followBtn:SetAlpha(0.4)
    return y - 40
end

-- the "+ Add stop" ghost row
function View:placeAddStop(y, width, enabled)
    local b = self.addStopBtn
    b.text:SetText("+ Add stop")
    b:SetWidth(width)
    b:ClearAllPoints(); b:SetPoint("TOPLEFT", self.body, "TOPLEFT", 20, y)
    showEnabled(b, enabled, 0.4)
    b:Show()
end

-- Row 1: 2-option Segmented Control ([ Fastest | Ordered ])
function View:renderSegment(y, mode)
    local track, pill, fast, ord = self.segTrack, self.segPill, self.segFastestBtn, self.segOrderedBtn
    local trackW = self.W - 40
    local segW = floor((trackW - 6) / 2)
    track:SetWidth(trackW)
    track:ClearAllPoints(); track:SetPoint("TOPLEFT", self.body, "TOPLEFT", 20, y)
    fast:SetWidth(segW)
    ord:SetWidth(trackW - 6 - segW)
    pill:SetWidth(mode == "fastest" and segW or (trackW - 6 - segW))
    pill:ClearAllPoints()
    if mode == "fastest" then
        pill:SetPoint("LEFT", track, "LEFT", 3, 0)
        K.Color(fast.text, C.text, 1)
        K.Color(ord.text, C.text2, 0.85)
    else
        pill:SetPoint("RIGHT", track, "RIGHT", -3, 0)
        K.Color(fast.text, C.text2, 0.85)
        K.Color(ord.text, C.text, 1)
    end
    track:Show()
    return y - 34
end

-- Row 2 (Ordered mode only): single contextual Suggest / Save / Undo strip
function View:renderSuggest(mv, y)
    local W, btn, bar = self.W, self.suggestBtn, self.suggestBar
    local sug = mv.suggest
    if not sug then
        bar:Hide()
        btn.text:SetText(mv.suggestLoading and "Checking…" or "Suggest order")
        btn:SetWidth(W - 40)
        btn:ClearAllPoints(); btn:SetPoint("TOPLEFT", self.body, "TOPLEFT", 20, y)
        if mv.loading or mv.suggestLoading then btn:Disable(); btn:SetAlpha(0.5) else btn:Enable(); btn:SetAlpha(1) end
        btn:Show()
        return y - 32
    end
    btn:Hide()
    btn:Disable()
    bar:SetWidth(W - 40)
    bar:ClearAllPoints(); bar:SetPoint("TOPLEFT", self.body, "TOPLEFT", 20, y)
    local txt
    if sug.fixesUnreachable then
        txt = mv.suggestApplied and "Order updated" or "Fixes unreachable"
    else
        local dur = K.Dur(sug.savedSeconds or 0)
        txt = mv.suggestApplied and ("Saved " .. dur) or ("Save " .. dur)
    end
    self.suggestText:SetText(txt)
    local apply, revert = self.applySuggestBtn, self.revertSuggestBtn
    if mv.suggestApplied then
        apply:Disable(); apply:Hide()
        revert.text:SetText("Undo")
        revert:Enable(); revert:SetAlpha(1); revert:Show()
        self.suggestText:SetWidth(W - 40 - 70)
    else
        revert:Disable(); revert:Hide()
        apply:Enable(); apply:SetAlpha(1); apply:Show()
        self.suggestText:SetWidth(W - 40 - 72)
    end
    bar:Show()
    return y - 34
end

-- hovering [Apply] previews where each stop moves: [i] = new position
local function rankMapOf(mv, mode)
    local sug = mv.suggest
    if not (mode == "ordered" and sug and not mv.suggestApplied and mv.suggestHover and sug.orderedStops) then return nil end
    local rankMap, used = {}, {}
    for i = 1, #mv.stops do
        local stp = mv.stops[i]
        for newPos = 1, #sug.orderedStops do
            local cand = sug.orderedStops[newPos]
            if not used[newPos] and cand and stp and (cand == stp or (cand.key and stp.key and cand.key == stp.key)) then
                used[newPos] = true
                rankMap[i] = newPos
                break
            end
        end
    end
    return rankMap
end

-- the inline endpoint pin of a stop row
local function paintPin(r, i, stp, isLast, isPinned)
    local pin = r.pinBtn
    if isLast then
        pin:Show()
        pin:Enable()
        pin.text:SetText(isPinned and ("End at " .. tostring(stp and stp.name or ("Stop " .. i))) or "End anywhere")
        if isPinned then
            pin.fill:SetVertexColor(C.teal[1], C.teal[2], C.teal[3], 1)
            K.Tint(pin.icon, C.onTeal, 1)
        else
            pin.fill:SetVertexColor(1, 1, 1, 0.06)
            K.Tint(pin.icon, C.text2, 0.75)
        end
    else
        pin.text:SetText("End at " .. tostring(stp and stp.name or ("Stop " .. i)))
        pin.fill:SetVertexColor(1, 1, 1, 0)
        K.Tint(pin.icon, C.text2, 0.75)
        if r.__canHoverPin then pin:Enable() else pin:Disable() end
        pin:Hide()
    end
end

-- stop list rows (1..N) with inline endpoint pin -> the y below them
function View:renderStopList(mv, y, trip, mode)
    local W, n = self.W, #mv.stops
    local rankMap = rankMapOf(mv, mode)
    local activeIdx = trip and (trip.stopIdx or 1) or nil
    local paused = trip and trip.pausedAtStop
    local completedCutoff = M.PrefixEnd(trip)
    local minMoveIdx = M.MinMoveIdx(trip)
    local ordered = mode == "ordered"
    for i = 1, n do
        local r = self:stopListItem(i)
        local stp = mv.stops[i]
        local isDone = activeIdx and (i < activeIdx or (i == activeIdx and paused))
        local isCur = activeIdx and i == activeIdx and not paused
        local isLast = (i == n)
        local isPinned = isLast and mv.fixedEnd
        r.__isLast = isLast
        r.__isPinned = isPinned
        r.__canHoverPin = (not isLast) and (i >= minMoveIdx) and (not isDone)
        r:SetWidth(W - 40)
        r:ClearAllPoints(); r:SetPoint("TOPLEFT", self.body, "TOPLEFT", 20, y)
        r.num:SetText(i .. ".")
        K.Color(r.num, (isCur or isPinned) and C.teal or C.text2, isDone and 0.45 or 1)
        r.pinBorder:SetShown(isPinned)

        local nameLeft = (rankMap and rankMap[i] ~= nil) and 52 or 26
        if nameLeft == 52 then r.rankText:SetText(">" .. tostring(rankMap[i])); r.rankFrame:Show() else r.rankFrame:Hide() end
        r.name:ClearAllPoints(); r.name:SetPoint("LEFT", r, "LEFT", nameLeft, 0)

        r.upBtn:SetShown(ordered); r.downBtn:SetShown(ordered)
        r.pinBtn:ClearAllPoints()
        if ordered then
            showEnabled(r.upBtn, i > minMoveIdx, 0.35)
            showEnabled(r.downBtn, i >= minMoveIdx and i < n, 0.35)
            r.pinBtn:SetPoint("RIGHT", r.upBtn, "LEFT", -4, 0)
        else
            r.pinBtn:SetPoint("RIGHT", r.removeBtn, "LEFT", -4, 0)
        end
        paintPin(r, i, stp, isLast, isPinned)

        local btnReserve = ordered and (isLast and 98 or 76) or (isLast and 52 or 30)
        r.name:SetWidth(math.max(40, (W - 40) - nameLeft - btnReserve))
        r.name:SetText(stp and stp.name or "?")
        K.Color(r.name, isCur and C.teal or C.text, isDone and 0.45 or 1)

        local allowRemove = (i > completedCutoff) and not ((not mv.err) and trip and not paused and completedCutoff >= 1 and n <= completedCutoff + 1)
        showEnabled(r.removeBtn, allowRemove, 0.35)
        r:Show()
        y = y - 30
    end
    return y
end

-- where a multi-stop leg's j-th row stands
local function multiPlace(mv, k, j, it, stp)
    local l, prev = it.legs[j], it.legs[j - 1]
    if j == 1 then
        if l and l.from then return S.PlaceName(l.from)
        elseif k == 1 then return "Your location"
        elseif mv.stops[k - 1] then return mv.stops[k - 1].name end
        return stp and stp.name or "?"
    elseif l then
        return S.PlaceName(prev.to, l)
    end
    return (stp and stp.name) or (prev and S.PlaceName(prev.to)) or "?"
end

-- every stop's header and the legs to it -> the y below them
function View:renderMultiTimeline(mv, y, trip, mp)
    local activeIdx = trip and (trip.stopIdx or 1) or nil
    local paused = trip and trip.pausedAtStop
    local t0 = mp.depart or (mp.legs[1] and mp.legs[1].depart) or State.Now()
    local t = State.Now()
    local rowIdx = 0
    for k = 1, #mp.legs do
        local legRec = mp.legs[k]
        local it = legRec and legRec.it
        local stp = mv.stops[k]
        local isDone = activeIdx and (k < activeIdx or (k == activeIdx and paused))
        local isCur = activeIdx and k == activeIdx and not paused
        local alpha = isDone and 0.45 or 1

        local hdr = self:stopHeader(k)
        hdr:ClearAllPoints(); hdr:SetPoint("TOPLEFT", self.body, "TOPLEFT", 20, y)
        hdr:SetWidth(self.W - 40)
        hdr:SetText(k .. ". " .. tostring(stp and stp.name or "?"))
        K.Color(hdr, isCur and C.teal or (isDone and C.text2 or C.text), alpha)
        hdr:Show()
        y = y - 20

        if it and it.legs then
            for j = 1, #it.legs + 1 do
                rowIdx = rowIdx + 1
                local l = it.legs[j]
                local clk = (k == 1 and j == 1) and "now" or K.Dur(math.max(0, (l and l.depart or it.arrive or legRec.arrive or t0) - t0))
                y = self:timelineRow(rowIdx, y, l, clk, multiPlace(mv, k, j, it, stp), t, alpha)
            end
        end
    end
    return y
end

function View:renderMulti(mv, y, trip)
    local n = #mv.stops
    local mode = mv.mode or "ordered"
    local mp = mv.multiPlan
    self.subtitle:SetText(n .. " stops")
    y = self:renderSegment(y, mode)
    if mode == "ordered" then
        y = self:renderSuggest(mv, y)
    else
        self.suggestBtn:Hide()
        self.suggestBtn:Disable()
        self.suggestBar:Hide()
    end
    y = self:renderStopList(mv, y, trip, mode)
    self:placeAddStop(y, self.W - 40, n < MAX_STOPS)
    if self.addStopBorder then self.addStopBorder:Show() end
    y = self:placeNavOpts(y - 34)

    if mv.loading or mv.err or not mp or not mp.complete then
        y = self:renderStatus(mv.loading and "…" or "No route", mv.loading and "Planning multi-stop route" or tostring(mv.err or "No way found"), y, 4)
    else
        self.status:Hide()
        local fb = self.followBtn
        if mv.suggestLoading then fb:Disable(); fb:SetAlpha(0.5) else fb:Enable(); fb:SetAlpha(1) end
        self.headline:SetText(K.Dur(mp.totalSeconds))
        y = self:renderMultiTimeline(mv, y, trip, mp)
    end
    mv.rendered = nil
    return y
end

-- the alternatives as chips, wrapping onto more rows when they do not fit -> the y below them
function View:renderChips(mv, its, y)
    local chips, parent, W = self.chips, self.body, self.W
    local x = 20
    for i, lab in ipairs(S.ChipLabels(its)) do
        local c = chips[i]
        if not c then
            c = K.Chip(parent, "", {})
            local idx = i
            c:SetScript("OnClick", function() S.Select(idx) end)
            chips[i] = c
        end
        c:SetLabel(lab)
        c:SetSelected(i == (mv.sel or 1))
        local cw = floor(K.TextWidth(c.text, SIZE.small) + 24 + 0.5)
        if x > 20 and x + cw > W - 16 then x = 20; y = y - 32 end
        c:ClearAllPoints(); c:SetPoint("TOPLEFT", parent, "TOPLEFT", x, y)
        c:Show()
        x = x + cw + 6
    end
    return y - 26 - 18
end

function View:renderSingle(mv, y)
    local its = itineraries(mv)
    local it = its[mv.sel or 1] or its[1]
    self.subtitle:SetText("to " .. (mv.title or "?"))
    if not mv.demo and not mv.loading and not mv.err and (mv.entry or mv.dest) then
        self:placeAddStop(y, self.host and 104 or 116, true)
        y = self:placeNavOpts(y - 30)
    end
    if mv.loading or mv.err or not it then
        y = self:renderStatus(mv.loading and "…" or "No route", mv.loading and "Finding the fastest way" or tostring(mv.err or "No way found"), y, 6)
    else
        self.status:Hide()
        self.followBtn:Enable(); self.followBtn:SetAlpha(1)
        self.headline:SetText(K.Dur(it.seconds))
        if #its > 1 then y = self:renderChips(mv, its, y) else y = y - 6 end
        -- timeline
        local legs, t0, t = it.legs, it.legs[1] and it.legs[1].depart or 0, State.Now()
        if mv.demo and mv.t0 then t0 = mv.t0 end
        for i = 1, #legs + 1 do
            local l, prev = legs[i], legs[i - 1]
            local clk = i == 1 and "now" or K.Dur((l and l.depart or it.arrive) - t0)
            local pl = i == 1 and S.PlaceName(l and l.from) or (l and S.PlaceName(prev.to, l)) or (mv.title or S.PlaceName(prev.to))
            y = self:timelineRow(i, y, l, clk, pl, t, 1)
        end
    end
    mv.rendered = it
    return y
end

-- bottom footer & sizing
function View:renderFooter(mv, y, bodyTop, following)
    local frame, followBtn, settingsBtn, host = self.frame, self.followBtn, self.settingsBtn, self.host
    followBtn.text:SetText(following and "Navigating" or "Start")
    if not host then
        local bodyH = bodyTop - y
        local idealH = HEADER_H + bodyH + FOOTER_H
        local winH = math.min(idealH, floor((UIParent:GetHeight() or 768) * 0.85))
        frame:SetHeight(winH)
        frame.__contentH = idealH
        self:updateScrollBounds(bodyH, winH)
        return
    end
    y = y - 8
    frame.div:ClearAllPoints()
    frame.div:SetPoint("TOPLEFT", frame, "TOPLEFT", 1, y); frame.div:SetPoint("TOPRIGHT", frame, "TOPRIGHT", -1, y)
    y = y - 14
    followBtn:ClearAllPoints(); followBtn:SetPoint("TOPLEFT", frame, "TOPLEFT", 20, y)
    settingsBtn:ClearAllPoints(); settingsBtn:SetPoint("TOPRIGHT", frame, "TOPRIGHT", -20, y)
    settingsBtn:SetShown(following and true or false)
    followBtn:SetWidth(following and (self.W - 40 - 44) or (self.W - 40))
    local totalH = -(y - 36 - 18)
    frame:SetHeight(totalH)
    frame.__contentH = totalH
    if host.onLayout then host.onLayout(totalH) end
end

function View:render()
    local mv = M.View()
    if not (self.frame and mv) then return end
    local bodyTop = self.host and -HEADER_H or 0
    self:hideAll()
    local trip = M.ActiveTrip()
    local isMulti = mv.multi and mv.stops and #mv.stops >= 2
    local y
    if isMulti then y = self:renderMulti(mv, bodyTop, trip) else y = self:renderSingle(mv, bodyTop) end
    mv.renderedRes = trip and trip.res or nil
    mv.renderedTripRev = trip and trip._rev or nil
    local following = trip ~= nil and (isMulti and (trip.stops ~= nil) or (not isMulti and trip.sel == mv.sel))
    self:renderFooter(mv, y, bodyTop, following)
end

-------------------------------------------------------------------------------
--  Settings popover (one, shared; opened from the floating sheet)
-------------------------------------------------------------------------------
local popover

local function buildPopover()
    local pw = 252
    local p = CreateFrame("Frame", nil, UIParent)
    popover = p
    p:SetFrameStrata("FULLSCREEN_DIALOG")
    p:SetSize(pw, 300)
    p:EnableMouse(true)
    p:Hide()
    K.Panel(p)
    local y = -16
    local l = K.Text(p, SIZE.label, C.text2, "medium")
    l:SetPoint("TOPLEFT", p, "TOPLEFT", 16, y); l:SetText("Route")
    y = y - 18
    -- every switch comes from Nav.SETTINGS (shared with the iZeroth phone Settings page)
    p.toggles = {}
    for _, d in ipairs(Nav.SETTINGS) do
        local key = d.key
        p.toggles[#p.toggles + 1] = K.Toggle(p, d.label,
            function() return Nav.Settings()[key] end, function(v) Nav.SetSetting(key, v) end, pw - 32)
    end
    p.toggles[#p.toggles + 1] = K.Toggle(p, "Phone (iZeroth)", function() return WS.Phone ~= nil and WS.Phone.ModeOn() end, function(v)
        p:Hide()
        if WS.Phone then WS.Phone.SetMode(v) end
    end, pw - 32)
    for _, t in ipairs(p.toggles) do t:SetPoint("TOPLEFT", p, "TOPLEFT", 16, y); y = y - 32 end
    y = y - 8
    p.stop = K.Button(p, "Stop navigation", "ghost", { height = 32, onClick = function() Nav.Stop(); p:Hide() end })
    p.stop:SetPoint("TOPLEFT", p, "TOPLEFT", 16, y)
    p.stop:SetWidth(pw - 32)
    p.baseY = y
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
    popover:SetPoint("BOTTOMRIGHT", surf:View().settingsBtn, "TOPRIGHT", 0, 8)
    S.RefreshPopover()
    K.FadeIn(popover)
end

-------------------------------------------------------------------------------
--  Build
-------------------------------------------------------------------------------
local show      -- forward

-- the floating sheet's top-left, for the next panel to open in the same place
local function floatingAnchor()
    local v = surf:View()
    local frame = v.frame
    if not frame or v.host then return nil end
    local okL, l = pcall(frame.GetLeft, frame)
    local okT, t = pcall(frame.GetTop, frame)
    if okL and okT and WS.Num(l) and WS.Num(t) then return { x = l, y = t - (UIParent:GetHeight() or 768) } end
    return nil
end

local function openAddStopPicker()
    local mv = M.View()
    if mv and mv.multi and mv.stops and #mv.stops >= MAX_STOPS then return end
    local at = floatingAnchor()
    if not (WS.Palette and WS.Palette.OpenPick) then return end
    WS.Palette.OpenPick({
        placeholder = "Add stop…",
        onPick = function(entry) S.AddStop(entry, at, true) end,
        onCancel = function() if M.View() then show(at) end end,
    })
end

function View:buildHosted()
    local frame = CreateFrame("Frame", nil, self.host.parent)
    frame:SetSize(self.W, 300)
    frame:EnableMouse(true)
    frame:Hide()
    self.frame, self.body = frame, frame
end

function View:buildFloating()
    local W = self.W
    local frame = CreateFrame("Frame", "TransitRouteSheet", UIParent)
    frame:SetFrameStrata("DIALOG")
    frame:SetSize(W, 300)
    frame:EnableMouse(true)
    frame:Hide()
    K.Panel(frame)
    if type(UISpecialFrames) == "table" then table.insert(UISpecialFrames, "TransitRouteSheet") end
    K.Draggable(frame, "sheet")
    local sf = CreateFrame("ScrollFrame", nil, frame)
    sf:SetPoint("TOPLEFT", frame, "TOPLEFT", 0, -HEADER_H)
    sf:SetPoint("BOTTOMRIGHT", frame, "BOTTOMRIGHT", 0, FOOTER_H)
    WS.Quiet("SetClipsChildren", sf.SetClipsChildren, sf, true)
    WS.Quiet("EnableMouseWheel", sf.EnableMouseWheel, sf, true)
    local child = CreateFrame("Frame", nil, sf)
    child:SetSize(W, 100)
    WS.Quiet("SetScrollChild", sf.SetScrollChild, sf, child)
    sf:SetScript("OnMouseWheel", function(_, delta)
        if not M.View() or self.host then return end
        local maxScroll = math.max(0, (child:GetHeight() or 0) - (sf:GetHeight() or 100))
        self.scrollY = math.max(0, math.min(maxScroll, self.scrollY - (delta or 0) * 36))
        WS.Quiet("SetVerticalScroll", sf.SetVerticalScroll, sf, self.scrollY)
    end)
    self.frame, self.scrollFrame, self.scrollChild, self.body = frame, sf, child, child
end

function View:buildHeader()
    local frame, host = self.frame, self.host
    self.headline = K.Text(frame, SIZE.headline, C.text, "medium")
    self.headline:SetPoint("TOPLEFT", frame, "TOPLEFT", 20, -18)
    self.subtitle = K.Text(frame, SIZE.small, C.text2, "regular")
    self.subtitle:SetPoint("BOTTOMLEFT", self.headline, "BOTTOMRIGHT", 8, 3)
    self.subtitle:SetWidth(self.W - (host and 130 or 150))
    local close = K.Button(frame, nil, "ghost", { icon = host and "chevron-down" or "close", height = 24, onClick = function()
        local h = self.host
        if not h then S.Close() elseif h.onBack then h.onBack() end
    end })
    close:SetWidth(24)
    close.fill:SetAlpha(0)
    close:SetPoint("TOPRIGHT", frame, "TOPRIGHT", -14, -14)
    self.status = K.Text(self.body, SIZE.body, C.text2, "regular", { width = self.W - 40, wrap = true })
end

local function segButton(track, label, color, point, x, mode)
    local b = CreateFrame("Button", nil, track)
    b:SetHeight(24)
    b:SetPoint(point, track, point, x, 0)
    b.text = K.Text(b, SIZE.small, color, "medium", { justify = "CENTER" })
    b.text:SetPoint("CENTER")
    b.text:SetText(label)
    b:SetScript("OnClick", function() M.SetMode(mode) end)
    return b
end

-- 2-option Segmented Control ([ Fastest | Ordered ])
function View:buildSegment()
    local track = CreateFrame("Frame", nil, self.body)
    track:SetSize(self.W - 40, 28)
    K.Slice(track, "rr8", "BACKGROUND", 0):SetVertexColor(1, 1, 1, A.soft)
    K.Slice(track, "rr8b", "BACKGROUND", 1):SetVertexColor(1, 1, 1, A.border)
    local pill = CreateFrame("Frame", nil, track)
    pill:SetHeight(22)
    K.Slice(pill, "rr8", "ARTWORK", 0):SetVertexColor(1, 1, 1, A.selected)
    K.Slice(pill, "rr8b", "ARTWORK", 1):SetVertexColor(1, 1, 1, 0.14)
    self.segFastestBtn = segButton(track, "Fastest", C.text2, "LEFT", 3, "fastest")
    self.segOrderedBtn = segButton(track, "Ordered", C.text, "RIGHT", -3, "ordered")
    track:Hide()
    self.segTrack, self.segPill = track, pill
end

-- "+ Add stop", "Suggest order" and the Save / Undo strip
function View:buildMultiControls()
    local body, W = self.body, self.W
    local add = K.Button(body, "+ Add stop", "ghost", { height = 26, onClick = function() openAddStopPicker() end })
    self.addStopBorder = K.Slice(add, "rr8b", "BACKGROUND", 1)
    self.addStopBorder:SetVertexColor(1, 1, 1, 0.14)
    add:Hide()
    self.addStopBtn = add
    self.suggestBtn = K.Button(body, "Suggest order", "ghost", { height = 26, onClick = function() M.RunSuggest() end })
    self.suggestBtn:Hide()

    local bar = CreateFrame("Frame", nil, body)
    bar:SetSize(W - 40, 28)
    K.Slice(bar, "rr8", "BACKGROUND", 0):SetVertexColor(C.teal[1], C.teal[2], C.teal[3], 0.14)
    self.suggestBarBorder = K.Slice(bar, "rr8b", "BACKGROUND", 1)
    self.suggestBarBorder:SetVertexColor(C.teal[1], C.teal[2], C.teal[3], 0.55)
    self.suggestText = K.Text(bar, SIZE.small, C.teal, "medium")
    self.suggestText:SetPoint("LEFT", bar, "LEFT", 10, 0)
    self.suggestText:SetWidth(W - 40 - 72)
    local revert = K.Button(bar, "Undo", "ghost", { height = 22, onClick = function() M.Revert() end })
    revert:SetWidth(52)
    revert:SetPoint("RIGHT", bar, "RIGHT", -4, 0)
    revert:Hide()
    local apply = K.Button(bar, "Apply", "primary", { height = 22, onClick = function() M.Apply() end })
    apply:SetWidth(54)
    apply:SetPoint("RIGHT", bar, "RIGHT", -4, 0)
    apply:SetScript("OnEnter", function() M.SetSuggestHover(true) end)
    apply:SetScript("OnLeave", function() M.SetSuggestHover(false) end)
    bar:Hide()
    self.suggestBar, self.revertSuggestBtn, self.applySuggestBtn = bar, revert, apply
end

function View:buildFooter()
    local frame, host = self.frame, self.host
    frame.div = K.Divider(frame)
    local follow = K.Button(frame, "Start", "primary", { height = 36, onClick = function() S.Follow() end })
    follow:SetWidth(self.W - 40 - 44)
    local settings
    if host then
        settings = K.Button(frame, nil, "ghost", { icon = "stop", height = 36, onClick = function() Nav.Stop() end })
    else
        settings = K.Button(frame, nil, "ghost", { icon = "settings", height = 36, onClick = function() S.ToggleSettings() end })
        frame.div:SetPoint("BOTTOMLEFT", frame, "BOTTOMLEFT", 1, 68)
        frame.div:SetPoint("BOTTOMRIGHT", frame, "BOTTOMRIGHT", -1, 68)
        follow:SetPoint("BOTTOMLEFT", frame, "BOTTOMLEFT", 20, 18)
        settings:SetPoint("BOTTOMRIGHT", frame, "BOTTOMRIGHT", -20, 18)
    end
    settings:SetWidth(36)
    self.followBtn, self.settingsBtn = follow, settings
end

-- a quarter-second poll while shown: keep up with the trip, repaint the live badges
function View:watch()
    local acc = 0
    self.frame:SetScript("OnHide", function() if popover then popover:Hide() end end)
    self.frame:SetScript("OnUpdate", function(_, dt)
        acc = acc + (dt or 0)
        if acc < 0.25 or not M.View() or surf.cur ~= self then return end
        acc = 0
        if M.Poll() then return end
        local t = State.Now()
        for _, s in ipairs(self.stops) do
            if s.place:IsShown() and s.__leg then paintBadge(s, s.__leg, t) end
        end
    end)
end

function View:build()
    if self.frame then return end
    if self.host then self:buildHosted() else self:buildFloating() end
    self:buildHeader()
    self:buildSegment()
    self:buildMultiControls()
    for i = 1, MAX_STOPS do self:stopListItem(i):Hide() end
    self:buildFooter()
    self:watch()
    M.Listen()
end

-------------------------------------------------------------------------------
--  Show, close, and the commands (UI/RouteModel.lua)
-------------------------------------------------------------------------------
show = function(at)
    local v = surf:Sync()
    v:build()
    if WS.Palette and WS.Palette.IsShown and WS.Palette.IsShown() then WS.Palette.Close(true) end
    M.Reconcile(Nav.Trip())
    local frame, host = v.frame, v.host
    if not frame:IsShown() or frame.__closing then
        local saved = K.DB().pos and K.DB().pos.sheet
        if host then K.Place(frame, nil, { "TOPLEFT", host.parent, "TOPLEFT", 0, 0 })
        elseif saved or not at then K.Place(frame, "sheet", { "TOP", UIParent, "TOP", 0, -floor((UIParent:GetHeight() or 768) * 0.2) })
        else K.Place(frame, nil, { "TOPLEFT", UIParent, "TOPLEFT", at.x, at.y }) end
        v:render()
        K.FadeIn(frame)
    else
        v:render()
    end
    if host and host.onShow then host.onShow() end
    M.RecoverDroppedJob()
end

function S.IsShown() return surf:IsShown() end
function S.Close()
    local f = surf:View().frame
    if f then K.FadeOut(f) end
end

M.Bind({
    show = show,
    isShown = S.IsShown,
    resetScroll = function() surf:Each(function(v) v.scrollY = 0 end) end,
})
M.OnChanged(function(reason)
    if reason == "start" then
        if popover and popover:IsShown() then S.RefreshPopover() end
        return
    end
    surf:View():render()
end)

S.PlanTo = M.PlanTo
S.PlanFastest = M.PlanFastest
S.AddStop = M.AddStop
S.RemoveStop = M.RemoveStop
S.MoveStop = M.MoveStop
S.Replan = M.Replan
S.Select = M.Select

function S.Clear()
    M.Clear()
    surf:Each(function(v)
        v.scrollY = 0
        local sf = v.scrollFrame
        if sf and sf.SetVerticalScroll then WS.Quiet("SetVerticalScroll", sf.SetVerticalScroll, sf, 0) end
        if v.suggestBar then v.suggestBar:Hide() end
    end)
end

function S.ShowTrip()
    local trip = Nav.Trip()
    if not trip then return false end
    M.Hydrate(trip)
    show(nil)
    return true
end

function S.Follow()
    if not M.Follow() then return end
    local v = surf:View()
    if v.host then v:render() else S.Close() end      -- the phone keeps the route on screen ("Navigating")
end

function S.Demo(mv, point, rel, relPoint, x, y)
    local v = surf:Floating()
    v:build()
    M.SetDemo(mv)
    v.frame.__anchor = { point, rel, relPoint, x, y }
    v.frame:ClearAllPoints(); v.frame:SetPoint(point, rel, relPoint, x, y)
    v:render()
    K.FadeIn(v.frame)
end

-------------------------------------------------------------------------------
--  For tests: what the sheet shows, and its controls
-------------------------------------------------------------------------------
local function multiState(out, mv)
    out.mode = mv.mode or "ordered"
    out.fixedEnd = mv.fixedEnd and true or false
    out.stopKeys = {}
    for i, stp in ipairs(mv.stops) do out.stopKeys[i] = stp.key end
    if mv.suggest and (mv.mode or "ordered") == "ordered" then
        out.suggest = {
            savedSeconds = mv.suggest.savedSeconds,
            fixesUnreachable = mv.suggest.fixesUnreachable and true or false,
            applied = mv.suggestApplied and true or false,
        }
    end
    local mp = mv.multiPlan
    if mp and mp.complete and not mv.err then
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
end

function S.State()
    local mv, v = M.View(), surf:View()
    local isMulti = (mv and mv.multi and mv.stops and #mv.stops >= 2) and true or false
    local trip = M.ActiveTrip()
    local out = {
        shown = S.IsShown(),
        loading = (mv and (mv.loading or mv.suggestLoading)) and true or false,
        err = mv and mv.err,
        sel = mv and mv.sel,
        headline = v.headline and v.headline:GetText(),
        subtitle = v.subtitle and v.subtitle:GetText(),
        chips = {},
        stops = {},
        follow = v.followBtn and v.followBtn.text:GetText(),
        multi = isMulti,
        stopCount = isMulti and #mv.stops or ((mv and (mv.entry or mv.dest)) and 1 or 0),
        stopIdx = (isMulti and trip) and trip.stopIdx or nil,
    }
    for _, c in ipairs(v.chips) do if c:IsShown() then out.chips[#out.chips + 1] = { label = c.text:GetText(), selected = c.selected } end end
    for _, s in ipairs(v.stops) do
        if s.place:IsShown() then
            out.stops[#out.stops + 1] = { clock = s.clock:GetText(), place = s.place:GetText(), line = s.line:IsShown() and s.line:GetText() or nil,
                badge = s.badgeFrame:IsShown() and s.badgeText or nil, dashed = s.dash:IsShown() }
        end
    end
    if isMulti then
        multiState(out, mv)
    else
        local it = mv and mv.rendered
        if it then out.legs = {}; for i, l in ipairs(it.legs) do out.legs[i] = { mode = l.mode, to = l.to.name } end; out.seconds = it.seconds end
    end
    return out
end

local function live() local v = surf:Sync(); v:build(); return v end
local function rowPart(i, part) local r = live().stopRows[i]; return r and r[part] end
function S.Chip(i) return surf:View().chips[i] end
function S.FollowButton() return live().followBtn end
function S.StopButton() return live().settingsBtn end
function S.ModeButton()
    local v, mv = live(), M.View()
    return (mv and (mv.mode or "ordered") == "fastest") and v.segOrderedBtn or v.segFastestBtn
end
function S.FastestButton() return live().segFastestBtn end
function S.OrderedButton() return live().segOrderedBtn end
function S.PinButton()
    local v, mv = live(), M.View()
    local n = (mv and mv.multi and mv.stops and #mv.stops >= 1) and #mv.stops or 1
    return (v.stopRows[n] and v.stopRows[n].pinBtn) or (v.stopRows[1] and v.stopRows[1].pinBtn)
end
function S.StopPinButton(i) return rowPart(i, "pinBtn") end
function S.AddStopButton() return live().addStopBtn end
function S.SuggestButton() return live().suggestBtn end
function S.ApplySuggestButton() return live().applySuggestBtn end
function S.RevertSuggestButton() return live().revertSuggestBtn end
function S.MoveUpButton(i) return rowPart(i, "upBtn") end
function S.MoveDownButton(i) return rowPart(i, "downBtn") end
function S.RemoveStopButton(i) return rowPart(i, "removeBtn") end
function S.HasView() local mv = M.View(); return mv ~= nil and not mv.demo end

-- read-only: does the sheet hold the trip (Nav.Claim(trip, "sheet") by UI/RouteModel.lua)?
WS.UI = WS.UI or {}
WS.UI.SheetOwnsTrip = M.Owns
