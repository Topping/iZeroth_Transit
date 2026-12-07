-------------------------------------------------------------------------------
--  Transit UI/Palette.lua - the search palette (centre of the screen).
--  Search field, then "Places" (fuzzy results with live travel times),
--  "Quick" (chips: home, map pin, the Departures board) and "Recent". Up/Down move the selection, Enter plans and
--  opens the route sheet, Esc closes; hover selects, click plans. Travel times
--  come from background planner jobs (Core/Jobs.lua) that are cancelled when
--  the rows they were for are no longer shown.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local P = {}
WS.Palette = P
local K, Cat, Nav, Jobs, State = WS.Kit, WS.Catalog, WS.Nav, WS.Jobs, WS.State
local C, A, SIZE = K.C, K.A, K.SIZE

BINDING_HEADER_TRANSIT = "Transit"
BINDING_NAME_TRANSIT_OPEN = "Open Transit"

local ROW_H, MAX_ROWS = 44, 6
local EST_TTL, EST_MOVE, DEBOUNCE = 30, 30, 0.15
local st = { query = "", items = {}, sel = 1, demo = false, guard = 0, estimateAt = nil, pick = nil }
local est = {}       -- [key] = { s = seconds | false, at, map, x, y }

local function now() return GetTime and GetTime() or 0 end

-- Two places (UI/Surface.lua): the floating palette (default) and one hosted in a parent
-- (phone mode, UI/PhoneApps.lua). Each is its own View with its own widgets; the search
-- state above (st, est) is shared by both.
local View = {}
View.__index = View
local function newView(host, spec)
    return setmetatable({ W = host and host.width or spec.W, rows = {}, chips = {}, tiles = {}, labels = {} }, View)
end
local surf = WS.Surface.New("palette", { newView = newView, floating = { W = 420 } })
P.Surface = surf

-- host = { parent, width, onShow(), onEscape(), onToggle(), active() -> bool } or nil
function P.Host(host) surf:Host(host) end
function P.Hosted() return surf:View().host ~= nil end
function P.Sync() surf:Sync() end
function P.ContentHeight() local f = surf:View().frame; return f and f.__contentH or 0 end

local function setPlaceholder(text)
    local ph = surf:View().placeholder
    if ph then ph:SetText(text) end
end

-------------------------------------------------------------------------------
--  Estimates
-------------------------------------------------------------------------------
local function cached(e)
    local c = est[e.key]
    if not c then return nil end
    if c.demo then return c end
    local map, x, y = State.PlayerPos()
    if now() - c.at > EST_TTL or not map or map ~= c.map or math.sqrt((x - c.x) ^ 2 + (y - c.y) ^ 2) > EST_MOVE then return nil end
    return c
end
local function timeText(e)
    local c = cached(e)
    if not c then return "…" end
    return c.s and K.Dur(c.s) or "–"
end
local function paintTimes()
    for _, r in ipairs(surf:View().rows) do if r:IsShown() and r.entry then r.right:SetText(timeText(r.entry)) end end
end
local function queueEstimates()
    st.estimateAt = nil
    local want = {}
    for _, e in ipairs(st.items) do want[e.key] = e end
    Jobs.CancelBackground("estimate", function(j) return want[j.key] ~= nil end)
    if st.demo then return end
    for _, e in ipairs(st.items) do
        if not cached(e) then
            local key = e.key
            Nav.Estimate(e, key, function(s)
                local map, x, y = State.PlayerPos()
                est[key] = { s = s, at = now(), map = map, x = x or 0, y = y or 0 }
                local f = surf:View().frame
                if f and f:IsShown() then paintTimes() end
            end)
        end
    end
end

-------------------------------------------------------------------------------
--  Layout
-------------------------------------------------------------------------------
function View:label(i, text, y)
    local l = self.labels[i]
    if not l then l = K.Text(self.frame, SIZE.label, C.text2, "medium"); self.labels[i] = l end
    l:ClearAllPoints()
    l:SetPoint("TOPLEFT", self.frame, "TOPLEFT", 18, y)
    l:SetText(text)
    l:Show()
    return y - 20
end

function View:moveHighlight(animate)
    local r, hl, hlAnchor, frame = self.rows[st.sel], self.hl, self.hlAnchor, self.frame
    if not (r and r:IsShown()) then hl:Hide(); return end
    hl:Show()
    for i, row in ipairs(self.rows) do if row:IsShown() then row:SetSelected(i == st.sel) end end
    local y = r.__y
    K.Tween(hlAnchor, "y", animate and hlAnchor.__y or y, y, animate and K.MOTION.glide or 0, function(v)
        hlAnchor.__y = v
        hlAnchor:ClearAllPoints()
        hlAnchor:SetPoint("TOPLEFT", frame, "TOPLEFT", 6, v)
    end)
end

local function selectRow(i, animate)
    if #st.items == 0 then return end
    if i < 1 then i = #st.items elseif i > #st.items then i = 1 end
    st.sel = i
    surf:View():moveHighlight(animate)
end
P.Select = selectRow

local activate   -- forward

function View:updateFriendBadge()
    local btn = self.friendBtn
    if not btn then return end
    local n = (WS.Friends and WS.Friends.PendingCount) and WS.Friends.PendingCount() or 0
    if self.friendBadge then self.friendBadge:SetShown(n > 0) end
    if btn.icon then K.Tint(btn.icon, n > 0 and C.teal or C.text2) end
end

-- the Departures board (UI/Departures.lua): floating standalone, the phone's app in phone mode
local function openDepartures()
    P.Close(true)
    if WS.Departures then WS.Departures.Open() end
end

local function shortcutChips()
    local out = {}
    local home = Cat.Home()
    if home then out[#out + 1] = { label = home.label, icon = "home", entry = home } end
    local pin = Cat.MapPin()
    if pin then out[#out + 1] = { label = "Map pin", icon = "pin", entry = pin } end
    -- not while picking a stop: the board is not a place
    if not st.pick and WS.Departures then out[#out + 1] = { label = "Departures", icon = "board", action = openDepartures } end
    return out
end

local function nearbyActions()
    local out = {
        { label = "Flight", full = "Nearest flight master", icon = "feather", fastest = function() return Cat.NearestFlightMasters(3) end },
    }
    local cats = (WS.POI and WS.POI.Categories) and WS.POI.Categories(State.Class()) or Cat.Services()
    for _, s in ipairs(cats) do
        local key = s.key
        local limit = (key == "rest" or key == "mail") and 5 or 3
        out[#out + 1] = {
            label = s.short or s.label,
            full = "Nearest " .. string.lower(s.label),
            icon = s.icon,
            fastest = function() return Cat.NearestPOI(key, limit) end,
        }
    end
    return out
end

local function chooseAction(q)
    if st.demo or not q then return end
    if q.action then q.action()
    elseif q.entry then activate(q.entry)
    else
        local at = P.Anchor()
        local pick = st.pick
        st.pick = nil
        setPlaceholder("Search places")
        P.Close(true)
        if pick and pick.onPick then
            Cat.PlanFastest(q.fastest, function(_, _, _, entry)
                if entry then pick.onPick(entry, at)
                elseif pick.onCancel then pick.onCancel() end
            end)
        else
            WS.RouteSheet.PlanFastest(q.full or q.label, q.fastest, at)
        end
    end
end

local function tileEnter(self)
    K.Tween(self.hl, "hover", nil, 0.08, K.MOTION.hover, function(v) self.hl:SetAlpha(v) end)
    K.Tint(self.icon, C.text)
    K.Color(self.text, C.text)
    if GameTooltip and GameTooltip.SetOwner and self.action then
        GameTooltip:SetOwner(self, "ANCHOR_TOP")
        GameTooltip:AddLine(self.action.full or self.action.label)
        GameTooltip:Show()
    end
end
local function tileLeave(self)
    K.Tween(self.hl, "hover", nil, 0, K.MOTION.hover, function(v) self.hl:SetAlpha(v) end)
    K.Tint(self.icon, C.text2)
    K.Color(self.text, C.text2)
    if GameTooltip and GameTooltip.Hide then GameTooltip:Hide() end
end

local function makeTile(parent, tw)
    local b = CreateFrame("Button", nil, parent)
    b:SetSize(tw, 58)
    b.box = CreateFrame("Frame", nil, b)
    b.box:SetSize(40, 40)
    b.box:SetPoint("TOP", b, "TOP", 0, 0)
    b.fill = K.Slice(b.box, "rr8", "BACKGROUND", 1)
    b.fill:SetVertexColor(1, 1, 1, A.soft)
    b.hl = K.Slice(b.box, "rr8", "BACKGROUND", 2)
    b.hl:SetVertexColor(1, 1, 1, 1)
    b.hl:SetAlpha(0)
    b.icon = K.Icon(b.box, "pin", 18, C.text2)
    b.icon:SetPoint("CENTER", b.box, "CENTER", 0, 0)
    b.text = K.Text(b, SIZE.label, C.text2, "regular", { justify = "CENTER", width = tw })
    b.text:SetPoint("TOP", b.box, "BOTTOM", 0, -4)
    b:SetScript("OnEnter", tileEnter)
    b:SetScript("OnLeave", tileLeave)
    b:SetScript("OnClick", function(self) chooseAction(self.action) end)
    return b
end

-- place rows at y -> the y below them
function View:placeRows(list, timeFn, y)
    local rows, frame = self.rows, self.frame
    for i, e in ipairs(list) do
        local r = rows[i]
        if not r then
            r = K.Row(frame, self.W - 12)
            local idx = i
            r.onHover = function() selectRow(idx, true) end
            r:SetScript("OnClick", function() selectRow(idx, false); activate(st.items[idx]) end)
            rows[i] = r
        end
        r.entry = e
        r.__y = y
        r:ClearAllPoints()
        r:SetPoint("TOPLEFT", frame, "TOPLEFT", 6, y)
        K.SetIcon(r.icon, e.icon or "pin")
        r.name:SetText(e.name)
        r.sub:SetText((e.zone and e.zone ~= "" and (e.zone .. " · ") or "") .. (e.kind or ""))
        r.right:SetText(timeFn(e))
        r:Show()
        y = y - ROW_H
    end
    return y
end

local function quickClick(self) chooseAction(self.quick) end

-- the shortcut chips (home, map pin), wrapping -> the y below them
function View:placeShortcuts(y)
    local shorts = shortcutChips()
    if #shorts == 0 then return y end
    local chips, frame, W = self.chips, self.frame, self.W
    local x, rowTop = 12, y
    for i, q in ipairs(shorts) do
        local c = chips[i]
        if not c then
            c = K.Chip(frame, "", { icon = q.icon })
            chips[i] = c
        end
        c.quick = q
        c:SetScript("OnClick", quickClick)
        c:SetLabel(q.label)
        if c.icon then K.SetIcon(c.icon, q.icon) end
        local w = c:GetWidth() or 80
        if x + w > W - 12 and x > 12 then x = 12; rowTop = rowTop - 32 end
        c:ClearAllPoints()
        c:SetPoint("TOPLEFT", frame, "TOPLEFT", x, rowTop)
        c:Show()
        x = x + w + 6
    end
    return rowTop - 26 - 14
end

-- the "Nearby" tiles in a grid -> the y below them
function View:placeTiles(y)
    local near = nearbyActions()
    local tiles, frame, hosted = self.tiles, self.frame, self.host ~= nil
    local cols = hosted and 4 or 7
    local pad = hosted and 12 or 14
    local gap = hosted and 8 or 7
    local tw = math.floor((self.W - pad * 2 - gap * (cols - 1)) / cols)
    for i, a in ipairs(near) do
        local t = tiles[i]
        if not t then
            t = makeTile(frame, tw)
            tiles[i] = t
        end
        t.action = a
        t:SetSize(tw, 58)
        t.text:SetWidth(tw)
        K.SetIcon(t.icon, a.icon)
        t.text:SetText(a.label)
        local col, row = (i - 1) % cols, math.floor((i - 1) / cols)
        t:ClearAllPoints()
        t:SetPoint("TOPLEFT", frame, "TOPLEFT", pad + col * (tw + gap), y - row * 68)
        t:Show()
    end
    return y - math.max(1, math.ceil(#near / cols)) * 68 - 4
end

function View:layout()
    local y, nl = -58, 0
    for _, l in ipairs(self.labels) do l:Hide() end
    for _, r in ipairs(self.rows) do r:Hide() end
    for _, c in ipairs(self.chips) do c:Hide() end
    for _, t in ipairs(self.tiles) do t:Hide() end
    self.empty:Hide()
    self:updateFriendBadge()
    if st.query ~= "" then
        nl = nl + 1; y = self:label(nl, "Places", y)
        if #st.items == 0 then
            self.empty:ClearAllPoints(); self.empty:SetPoint("TOPLEFT", self.frame, "TOPLEFT", 18, y - 4); self.empty:Show()
            y = y - 28
        else
            y = self:placeRows(st.items, timeText, y)
        end
        y = y - 8
    end
    y = self:placeShortcuts(y)
    nl = nl + 1; y = self:label(nl, "Nearby", y)
    y = self:placeTiles(y)
    if st.query == "" and #Cat.Recent() > 0 then
        nl = nl + 1; y = self:label(nl, "Recent", y)
        y = self:placeRows(st.items, timeText, y)
    end
    self.frame:SetHeight(-y + 6)
    self.frame.__contentH = -y + 6
    if st.sel > #st.items then st.sel = 1 end
    self:moveHighlight(false)
end

function P.Refresh()
    local v = surf:View()
    st.query = v.edit:GetText() or ""
    if st.query ~= "" then st.items = Cat.Search(st.query, MAX_ROWS)
    else
        st.items = {}
        for i, e in ipairs(Cat.Recent()) do if i <= MAX_ROWS then st.items[i] = e end end
    end
    st.sel = 1
    v.placeholder:SetShown(st.query == "")
    v:layout()
    st.estimateAt = now() + DEBOUNCE
end

-------------------------------------------------------------------------------
--  Build
-------------------------------------------------------------------------------
local function cancelPick()
    local pick = st.pick
    if not pick then return false end
    st.pick = nil
    setPlaceholder("Search places")
    if pick.onCancel then pick.onCancel() end
    return true
end

-- the live view (the place that should show now), built
local function build()
    local v = surf:Sync()
    v:build()
    return v
end

local function openFriends()
    if not st.demo and WS.FriendsUI then
        st.pick = nil
        setPlaceholder("Search places")
        WS.FriendsUI.Open()
    end
end

function View:buildHostedTop()
    local frame = CreateFrame("Frame", nil, self.host.parent)
    frame:SetSize(self.W, 120)
    frame:EnableMouse(true)
    frame:Hide()
    self.frame = frame
    -- the search field sits in a soft rounded well beside the Find-a-friend icon button
    local well = CreateFrame("Frame", nil, frame)
    well:SetPoint("TOPLEFT", frame, "TOPLEFT", 8, -8)
    well:SetPoint("BOTTOMRIGHT", frame, "TOPRIGHT", -52, -46)
    well:EnableMouse(true)
    well:SetScript("OnMouseDown", function() if self.edit then self.edit:SetFocus() end end)
    local wb = K.Slice(well, "rr8", "BACKGROUND", 0)
    wb:SetVertexColor(1, 1, 1, A.soft + 0.02)

    local fb = K.Button(frame, nil, "ghost", { icon = "locate", height = 38, onClick = openFriends })
    fb:SetWidth(38)
    fb.fill:SetVertexColor(1, 1, 1, A.soft + 0.02)
    fb:SetPoint("TOPRIGHT", frame, "TOPRIGHT", -8, -8)
    self.friendBtn = fb
end

function View:buildFloatingTop()
    local frame = CreateFrame("Frame", "TransitPaletteFrame", UIParent)
    frame:SetFrameStrata("DIALOG")
    frame:SetSize(self.W, 120)
    frame:EnableMouse(true)
    frame:Hide()
    K.Panel(frame)
    if type(UISpecialFrames) == "table" then table.insert(UISpecialFrames, "TransitPaletteFrame") end
    self.frame = frame

    local fb = K.Button(frame, nil, "ghost", { icon = "locate", height = 26, onClick = openFriends })
    fb:SetWidth(26)
    fb:SetPoint("TOPRIGHT", frame, "TOPRIGHT", -54, -13)
    self.friendBtn = fb
end

local function friendEnter(self)
    if GameTooltip and GameTooltip.SetOwner then
        local n = (WS.Friends and WS.Friends.PendingCount) and WS.Friends.PendingCount() or 0
        GameTooltip:SetOwner(self, "ANCHOR_TOP")
        GameTooltip:AddLine("Find a friend")
        if n > 0 then GameTooltip:AddLine(n .. (n == 1 and " pending request" or " pending requests"), C.teal[1], C.teal[2], C.teal[3])
        else GameTooltip:AddLine("Share locations and route to a friend", 0.55, 0.58, 0.62) end
        GameTooltip:Show()
    end
end

function View:buildFriendBadge()
    local fb = self.friendBtn
    local badge = K.Tex(fb, "circle", "OVERLAY", 2)
    badge:SetSize(7, 7)
    badge:SetPoint("TOPRIGHT", fb, "TOPRIGHT", -4, -4)
    K.Tint(badge, C.teal, 1)
    badge:Hide()
    self.friendBadge = badge
    fb:HookScript("OnEnter", friendEnter)
    fb:HookScript("OnLeave", function() if GameTooltip and GameTooltip.Hide then GameTooltip:Hide() end end)
end

-- the floating palette's "esc" pill and the divider under the search field
function View:buildEscape()
    local frame = self.frame
    local esc = CreateFrame("Button", nil, frame)
    esc:SetSize(32, 20)
    esc:SetPoint("TOPRIGHT", frame, "TOPRIGHT", -16, -16)
    local escBg = K.PillShape(esc, 20, "ARTWORK", 0)
    escBg:SetVertexColor(1, 1, 1, A.soft)
    local escText = K.Text(esc, SIZE.label, C.text2, "medium", { justify = "CENTER" })
    escText:SetPoint("CENTER")
    escText:SetText("esc")
    esc:SetScript("OnClick", function() P.Close() end)
    self.escBtn = esc

    local div = K.Divider(frame)
    div:SetPoint("TOPLEFT", frame, "TOPLEFT", 1, -52)
    div:SetPoint("TOPRIGHT", frame, "TOPRIGHT", -1, -52)
end

function View:buildSearch()
    local frame, W = self.frame, self.W
    local icon = K.Icon(frame, "search", 18, C.text2)
    icon:SetPoint("TOPLEFT", frame, "TOPLEFT", 18, -17)
    local edit = CreateFrame("EditBox", nil, frame)
    edit:SetAutoFocus(false)
    edit:SetSize(W - 46 - (self.host and 58 or 92), 26)
    edit:SetPoint("TOPLEFT", frame, "TOPLEFT", 46, -13)
    K.SetFont(edit, SIZE.input, "regular")
    edit:SetTextColor(C.text[1], C.text[2], C.text[3], 1)
    WS.Quiet("SetTextInsets", edit.SetTextInsets, edit, 0, 0, 0, 0)
    WS.Quiet("SetMaxLetters", edit.SetMaxLetters, edit, 48)
    self.edit = edit
    self.placeholder = K.Text(frame, SIZE.input, C.text2, "regular")
    self.placeholder:SetPoint("LEFT", edit, "LEFT", 0, 0)
    self.placeholder:SetText("Search places")
    if not self.host then self:buildEscape() end

    self.hlAnchor = CreateFrame("Frame", nil, frame)
    self.hlAnchor:SetSize(W - 12, ROW_H)
    self.hlAnchor:SetPoint("TOPLEFT", frame, "TOPLEFT", 6, -80)
    self.hl = K.Slice(frame, "rr8", "BACKGROUND", 0, 0, self.hlAnchor)
    self.hl:SetVertexColor(1, 1, 1, A.soft)
    self.empty = K.Text(frame, SIZE.body, C.text2, "regular")
    self.empty:SetText("No places match")
end

function View:buildKeys()
    local edit = self.edit
    edit:SetScript("OnTextChanged", function(eb, user)
        if st.guard > 0 and user then st.guard = 0; eb:SetText(""); return end   -- the key that opened us
        P.Refresh()
    end)
    edit:SetScript("OnEscapePressed", function(eb)
        local h = self.host
        if not h then P.Close(); return end
        eb:ClearFocus()
        if P.IsPickMode() then P.CancelPick() elseif h.onEscape then h.onEscape() end
    end)
    edit:SetScript("OnEnterPressed", function() if st.items[st.sel] then activate(st.items[st.sel]) end end)
    local lastKeyAt, lastKey
    local function arrow(key)
        local t = now()
        if lastKey == key and lastKeyAt == t then return end         -- OnKeyDown and OnArrowPressed both fired
        lastKey, lastKeyAt = key, t
        if key == "UP" then selectRow(st.sel - 1, true) elseif key == "DOWN" or key == "TAB" then selectRow(st.sel + 1, true) end
    end
    edit:SetScript("OnArrowPressed", function(_, key) arrow(key) end)
    edit:SetScript("OnKeyDown", function(_, key) if key == "UP" or key == "DOWN" then arrow(key) end end)
    edit:SetScript("OnTabPressed", function() arrow("TAB") end)
end

function View:buildScripts()
    self.frame:SetScript("OnHide", function()
        self.edit:ClearFocus()
        Jobs.CancelBackground("estimate")
        st.demo = false
        if not st.pick then return end
        local h = self.host
        if h and (not h.active() or (WS.Phone and (not WS.Phone.IsShown() or WS.Phone.App() ~= "transit"))) then
            st.pick = nil
            setPlaceholder("Search places")
            return
        end
        cancelPick()
    end)
    self.frame:SetScript("OnUpdate", function()
        if st.guard > 0 then st.guard = st.guard - 1 end
        if st.estimateAt and now() >= st.estimateAt then queueEstimates() end
    end)
end

function View:build()
    if self.frame then return end
    if self.host then self:buildHostedTop() else self:buildFloatingTop() end
    self:buildFriendBadge()
    self:buildSearch()
    self:buildKeys()
    self:buildScripts()
    if not P.listeningFriends and WS.Friends and WS.Friends.On then
        P.listeningFriends = true
        WS.Friends.On(function(fev)
            if fev == "request" or fev == "handled" or fev == "expired" then surf:View():updateFriendBadge() end
        end)
    end
end

-------------------------------------------------------------------------------
--  Combat: one module-level watcher (not one per build). Entering combat drops
--  keyboard focus from every palette search field, floating or hosted, so
--  movement and keybinds are never trapped, and hides the floating palette.
-------------------------------------------------------------------------------
local function dropFocus(v)
    local eb = v.edit
    if eb and eb.ClearFocus then pcall(eb.ClearFocus, eb) end
end
local combatWatch = CreateFrame("Frame")
pcall(combatWatch.RegisterEvent, combatWatch, "PLAYER_REGEN_DISABLED")
combatWatch:SetScript("OnEvent", function()
    surf:Each(dropFocus)
    local v = surf.cur
    if v and not v.host and v.frame and v.frame:IsShown() and not st.demo then P.Close() end
end)

-------------------------------------------------------------------------------
--  Open, close, activate
-------------------------------------------------------------------------------
function P.Anchor()
    local v = surf:View()
    local frame = v.frame
    if not frame or v.host then return nil end
    local okL, l = pcall(frame.GetLeft, frame)
    local okT, t = pcall(frame.GetTop, frame)
    if okL and okT and WS.Num(l) and WS.Num(t) then return { x = l + (v.W - 360) / 2, y = t - (UIParent:GetHeight() or 768) } end
    return nil
end

function P.Open(text, opts)
    if type(text) == "table" and opts == nil then
        opts = text
        text = opts.text
    end
    local v = build()
    st.pick = (opts and (opts.onPick or opts.onCancel or opts.placeholder)) and opts or nil
    v.placeholder:SetText((st.pick and st.pick.placeholder) or "Search places")
    if WS.RouteSheet and WS.RouteSheet.IsShown() then WS.RouteSheet.Close() end
    if WS.FriendsUI and WS.FriendsUI.IsShown() then WS.FriendsUI.Close() end
    st.demo = false
    local host = v.host
    if host then K.Place(v.frame, nil, { "TOPLEFT", host.parent, "TOPLEFT", 0, 0 })
    else K.Place(v.frame, nil, { "TOP", UIParent, "TOP", 0, -math.floor((UIParent:GetHeight() or 768) * 0.2) }) end
    v.edit:SetText(text or "")
    P.Refresh()
    K.FadeIn(v.frame)
    if host and host.onShow then host.onShow() end
    if not host or (text and text ~= "") then
        st.guard = 2
        v.edit:SetFocus()
    else
        st.guard = 0
        v.edit:ClearFocus()
    end
end
function P.OpenPick(opts)
    P.Open(opts and opts.text, opts)
end
function P.IsPickMode()
    return st.pick ~= nil and P.IsShown()
end
function P.CancelPick()
    if not st.pick then return false end
    P.Close(false)
    return true
end
function P.Close(silent)
    local v = surf:View()
    if not v.frame then
        if silent then st.pick = nil else cancelPick() end
        return
    end
    v.edit:ClearFocus()
    Jobs.CancelBackground("estimate")
    if silent then
        st.pick = nil
        v.placeholder:SetText("Search places")
    end
    K.FadeOut(v.frame)
    if not silent then cancelPick() end
end
function P.IsShown() return surf:IsShown() end
function P.Toggle()
    local h = surf:Sync().host
    if h then if h.onToggle then h.onToggle() end; return end
    if P.IsShown() then P.Close() else P.Open() end
end
WS.UI.TogglePalette = P.Toggle
WS.UI.OpenPalette = P.Open
WS.UI.PlanNearest = function(kind)
    surf:Sync()
    local at = P.Anchor()
    P.Close()
    local cat = WS.POI and WS.POI.Category and WS.POI.Category(kind)
    if not cat then return end
    local limit = (kind == "rest" or kind == "mail") and 5 or 3
    WS.RouteSheet.PlanFastest("Nearest " .. string.lower(cat.label), function() return Cat.NearestPOI(kind, limit) end, at)
end

activate = function(e)
    if not e or st.demo then return end
    local at = P.Anchor()
    local pick = st.pick
    st.pick = nil
    setPlaceholder("Search places")
    Cat.PushRecent(e)
    P.Close(true)
    if pick and pick.onPick then
        pick.onPick(e, at)
    else
        WS.RouteSheet.PlanTo(e, at)
    end
end

-- gallery: canned times, no planning
function P.Demo(point, rel, relPoint, x, y, text, times)
    local v = surf:Floating()
    v:build()
    v.edit:SetText(text or "")
    st.demo = true
    for k, s in pairs(times or {}) do est[k] = { s = s, demo = true } end
    P.Refresh()
    st.demo = true
    v.frame.__anchor = { point, rel, relPoint, x, y }
    v.frame:ClearAllPoints(); v.frame:SetPoint(point, rel, relPoint, x, y)
    K.FadeIn(v.frame)
end

-- for tests: what the palette shows
function P.State()
    local v = surf:View()
    local items = {}
    for i, e in ipairs(st.items) do items[i] = { name = e.name, key = e.key, zone = e.zone, kind = e.kind, time = v.rows[i] and v.rows[i].right:GetText() } end
    local shortcuts, nearby, q = {}, {}, {}
    for _, c in ipairs(v.chips) do
        if c:IsShown() then
            local t = c.text:GetText()
            shortcuts[#shortcuts + 1] = t
            q[#q + 1] = t
        end
    end
    for _, tl in ipairs(v.tiles) do
        if tl:IsShown() then
            local t = tl.text:GetText()
            nearby[#nearby + 1] = t
            q[#q + 1] = t
        end
    end
    return {
        shown = P.IsShown(), query = st.query, sel = st.sel, items = items,
        chips = q, shortcuts = shortcuts, nearby = nearby,
        friendBadge = v.friendBadge and v.friendBadge:IsShown() or false,
        focus = v.edit and v.edit.__focus,
        picking = st.pick ~= nil,
        pickMode = st.pick ~= nil,
        placeholder = v.placeholder and v.placeholder:GetText() or nil,
    }
end
P.Edit = function() return build().edit end
P.FriendButton = function() return build().friendBtn end
P.NearbyTile = function(i) return build().tiles[i] end
P.EscButton = function() return build().escBtn end    -- floating palette only (nil when hosted)
-- the shown "Home" shortcut chip, if the character has a hearthstone bind (tests)
P.HomeChip = function()
    for _, c in ipairs(build().chips) do
        if c.quick and c.quick.icon == "home" and c:IsShown() then return c end
    end
end
