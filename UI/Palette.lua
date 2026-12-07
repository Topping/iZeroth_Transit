-------------------------------------------------------------------------------
--  Transit UI/Palette.lua - the search palette (centre of the screen).
--  Search field, then "Places" (fuzzy results with live travel times),
--  "Quick" (chips) and "Recent". Up/Down move the selection, Enter plans and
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

local W, ROW_H, MAX_ROWS = 420, 44, 6
local EST_TTL, EST_MOVE, DEBOUNCE = 30, 30, 0.15
local frame, edit, placeholder, hlAnchor, hl, empty, friendBtn, friendBadge
local rows, chips, tiles, labels = {}, {}, {}, {}
local st = { query = "", items = {}, sel = 1, demo = false, guard = 0, estimateAt = nil, pick = nil }
local est = {}       -- [key] = { s = seconds | false, at, map, x, y }

local function now() return GetTime and GetTime() or 0 end

-- Two contexts: the floating palette (default) and one hosted in a parent (phone mode, UI/Phone.lua).
-- Only one is live at a time; swap() moves the widget locals in and out of the context tables.
local floating = { W = 420, rows = rows, chips = chips, tiles = tiles, labels = labels }
local hosted = nil                     -- { W, host = { parent, width, onShow, onEscape, onToggle, active } }
local ctx = floating
local function swap(to)
    if to == ctx then return end
    ctx.frame, ctx.edit, ctx.placeholder, ctx.hlAnchor, ctx.hl, ctx.empty, ctx.friendBtn, ctx.friendBadge =
        frame, edit, placeholder, hlAnchor, hl, empty, friendBtn, friendBadge
    ctx = to
    frame, edit, placeholder, hlAnchor, hl, empty, friendBtn, friendBadge =
        to.frame, to.edit, to.placeholder, to.hlAnchor, to.hl, to.empty, to.friendBtn, to.friendBadge
    rows, chips, tiles, labels, W = to.rows, to.chips, to.tiles, to.labels, to.W
end
local function sync()
    local want = (hosted and hosted.host.active()) and hosted or floating
    if want ~= ctx then
        if frame and frame:IsShown() then frame:Hide() end
        swap(want)
    end
end
-- host = { parent, width, onShow(), onEscape(), onToggle(), active() -> bool } or nil
function P.Host(host)
    if not host then if ctx == hosted then swap(floating) end; hosted = nil; return end
    if hosted then hosted.host = host; return end
    hosted = { W = host.width, rows = {}, chips = {}, tiles = {}, labels = {}, host = host }
end
function P.Hosted() return ctx.host ~= nil end
P.Sync = sync
function P.ContentHeight() return frame and frame.__contentH or 0 end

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
    for _, r in ipairs(rows) do if r:IsShown() and r.entry then r.right:SetText(timeText(r.entry)) end end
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
                if frame and frame:IsShown() then paintTimes() end
            end)
        end
    end
end

-------------------------------------------------------------------------------
--  Layout
-------------------------------------------------------------------------------
local function label(i, text, y)
    local l = labels[i]
    if not l then l = K.Text(frame, SIZE.label, C.text2, "medium"); labels[i] = l end
    l:ClearAllPoints()
    l:SetPoint("TOPLEFT", frame, "TOPLEFT", 18, y)
    l:SetText(text)
    l:Show()
    return y - 20
end

local function moveHighlight(animate)
    local r = rows[st.sel]
    if not (r and r:IsShown()) then hl:Hide(); return end
    hl:Show()
    for i, row in ipairs(rows) do if row:IsShown() then row:SetSelected(i == st.sel) end end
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
    moveHighlight(animate)
end
P.Select = selectRow

local activate   -- forward

local function updateFriendBadge()
    if not friendBtn then return end
    local n = (WS.Friends and WS.Friends.PendingCount) and WS.Friends.PendingCount() or 0
    if friendBadge then friendBadge:SetShown(n > 0) end
    if friendBtn.icon then K.Tint(friendBtn.icon, n > 0 and C.teal or C.text2) end
end

local function shortcutChips()
    local out = {}
    local home = Cat.Home()
    if home then out[#out + 1] = { label = home.label, icon = "home", entry = home } end
    local pin = Cat.MapPin()
    if pin then out[#out + 1] = { label = "Map pin", icon = "pin", entry = pin } end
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
        if placeholder then placeholder:SetText("Search places") end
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
    b:SetScript("OnEnter", function(self)
        K.Tween(self.hl, "hover", nil, 0.08, K.MOTION.hover, function(v) self.hl:SetAlpha(v) end)
        K.Tint(self.icon, C.text)
        K.Color(self.text, C.text)
        if GameTooltip and GameTooltip.SetOwner and self.action then
            GameTooltip:SetOwner(self, "ANCHOR_TOP")
            GameTooltip:AddLine(self.action.full or self.action.label)
            GameTooltip:Show()
        end
    end)
    b:SetScript("OnLeave", function(self)
        K.Tween(self.hl, "hover", nil, 0, K.MOTION.hover, function(v) self.hl:SetAlpha(v) end)
        K.Tint(self.icon, C.text2)
        K.Color(self.text, C.text2)
        if GameTooltip and GameTooltip.Hide then GameTooltip:Hide() end
    end)
    b:SetScript("OnClick", function(self) chooseAction(self.action) end)
    return b
end

local function layout()
    local y = -58
    local nl = 0
    for _, l in ipairs(labels) do l:Hide() end
    for _, r in ipairs(rows) do r:Hide() end
    for _, c in ipairs(chips) do c:Hide() end
    for _, t in ipairs(tiles) do t:Hide() end
    empty:Hide()
    updateFriendBadge()
    local function placeRows(list, timeFn)
        for i, e in ipairs(list) do
            local r = rows[i]
            if not r then
                r = K.Row(frame, W - 12)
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
    end
    if st.query ~= "" then
        nl = nl + 1; y = label(nl, "Places", y)
        if #st.items == 0 then
            empty:ClearAllPoints(); empty:SetPoint("TOPLEFT", frame, "TOPLEFT", 18, y - 4); empty:Show()
            y = y - 28
        else
            placeRows(st.items, timeText)
        end
        y = y - 8
    end
    local shorts = shortcutChips()
    if #shorts > 0 then
        local x, rowTop = 12, y
        for i, q in ipairs(shorts) do
            local c = chips[i]
            if not c then
                c = K.Chip(frame, "", { icon = q.icon })
                chips[i] = c
            end
            c.quick = q
            c:SetScript("OnClick", function(self) chooseAction(self.quick) end)
            c:SetLabel(q.label)
            if c.icon then K.SetIcon(c.icon, q.icon) end
            local w = c:GetWidth() or 80
            if x + w > W - 12 and x > 12 then x = 12; rowTop = rowTop - 32 end
            c:ClearAllPoints()
            c:SetPoint("TOPLEFT", frame, "TOPLEFT", x, rowTop)
            c:Show()
            x = x + w + 6
        end
        y = rowTop - 26 - 14
    end
    nl = nl + 1; y = label(nl, "Nearby", y)
    local near = nearbyActions()
    local cols = ctx.host and 4 or 7
    local pad = ctx.host and 12 or 14
    local gap = ctx.host and 8 or 7
    local tw = math.floor((W - pad * 2 - gap * (cols - 1)) / cols)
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
    local numRows = math.max(1, math.ceil(#near / cols))
    y = y - numRows * 68 - 4
    if st.query == "" then
        local rec = Cat.Recent()
        if #rec > 0 then
            nl = nl + 1; y = label(nl, "Recent", y)
            placeRows(st.items, timeText)
        end
    end
    frame:SetHeight(-y + 6)
    frame.__contentH = -y + 6
    if st.sel > #st.items then st.sel = 1 end
    moveHighlight(false)
end

function P.Refresh()
    st.query = edit:GetText() or ""
    if st.query ~= "" then st.items = Cat.Search(st.query, MAX_ROWS)
    else
        st.items = {}
        for i, e in ipairs(Cat.Recent()) do if i <= MAX_ROWS then st.items[i] = e end end
    end
    st.sel = 1
    placeholder:SetShown(st.query == "")
    layout()
    st.estimateAt = now() + DEBOUNCE
end

-------------------------------------------------------------------------------
--  Build
-------------------------------------------------------------------------------
local function cancelPick()
    local pick = st.pick
    if not pick then return false end
    st.pick = nil
    if placeholder then placeholder:SetText("Search places") end
    if pick.onCancel then pick.onCancel() end
    return true
end

local function build()
    if frame then return end
    local my = ctx
    local host = my.host
    if host then
        frame = CreateFrame("Frame", nil, host.parent)
        frame:SetSize(W, 120)
        frame:EnableMouse(true)
        frame:Hide()
        -- the search field sits in a soft rounded well beside the Find-a-friend icon button
        local well = CreateFrame("Frame", nil, frame)
        well:SetPoint("TOPLEFT", frame, "TOPLEFT", 8, -8)
        well:SetPoint("BOTTOMRIGHT", frame, "TOPRIGHT", -52, -46)
        well:EnableMouse(true)
        well:SetScript("OnMouseDown", function() if edit then edit:SetFocus() end end)
        local wb = K.Slice(well, "rr8", "BACKGROUND", 0)
        wb:SetVertexColor(1, 1, 1, A.soft + 0.02)

        friendBtn = K.Button(frame, nil, "ghost", { icon = "locate", height = 38, onClick = function()
            if not st.demo and WS.FriendsUI then
                st.pick = nil
                if placeholder then placeholder:SetText("Search places") end
                WS.FriendsUI.Open()
            end
        end })
        friendBtn:SetWidth(38)
        friendBtn.fill:SetVertexColor(1, 1, 1, A.soft + 0.02)
        friendBtn:SetPoint("TOPRIGHT", frame, "TOPRIGHT", -8, -8)
    else
        frame = CreateFrame("Frame", "TransitPaletteFrame", UIParent)
        frame:SetFrameStrata("DIALOG")
        frame:SetSize(W, 120)
        frame:EnableMouse(true)
        frame:Hide()
        K.Panel(frame)
        if type(UISpecialFrames) == "table" then table.insert(UISpecialFrames, "TransitPaletteFrame") end

        friendBtn = K.Button(frame, nil, "ghost", { icon = "locate", height = 26, onClick = function()
            if not st.demo and WS.FriendsUI then
                st.pick = nil
                if placeholder then placeholder:SetText("Search places") end
                WS.FriendsUI.Open()
            end
        end })
        friendBtn:SetWidth(26)
        friendBtn:SetPoint("TOPRIGHT", frame, "TOPRIGHT", -54, -13)
    end

    friendBadge = K.Tex(friendBtn, "circle", "OVERLAY", 2)
    friendBadge:SetSize(7, 7)
    friendBadge:SetPoint("TOPRIGHT", friendBtn, "TOPRIGHT", -4, -4)
    K.Tint(friendBadge, C.teal, 1)
    friendBadge:Hide()
    friendBtn:HookScript("OnEnter", function(self)
        if GameTooltip and GameTooltip.SetOwner then
            local n = (WS.Friends and WS.Friends.PendingCount) and WS.Friends.PendingCount() or 0
            GameTooltip:SetOwner(self, "ANCHOR_TOP")
            GameTooltip:AddLine("Find a friend")
            if n > 0 then GameTooltip:AddLine(n .. (n == 1 and " pending request" or " pending requests"), C.teal[1], C.teal[2], C.teal[3])
            else GameTooltip:AddLine("Share locations and route to a friend", 0.55, 0.58, 0.62) end
            GameTooltip:Show()
        end
    end)
    friendBtn:HookScript("OnLeave", function() if GameTooltip and GameTooltip.Hide then GameTooltip:Hide() end end)

    local icon = K.Icon(frame, "search", 18, C.text2)
    icon:SetPoint("TOPLEFT", frame, "TOPLEFT", 18, -17)
    edit = CreateFrame("EditBox", nil, frame)
    edit:SetAutoFocus(false)
    edit:SetSize(W - 46 - (host and 58 or 92), 26)
    edit:SetPoint("TOPLEFT", frame, "TOPLEFT", 46, -13)
    K.SetFont(edit, SIZE.input, "regular")
    edit:SetTextColor(C.text[1], C.text[2], C.text[3], 1)
    WS.Quiet("SetTextInsets", edit.SetTextInsets, edit, 0, 0, 0, 0)
    WS.Quiet("SetMaxLetters", edit.SetMaxLetters, edit, 48)
    placeholder = K.Text(frame, SIZE.input, C.text2, "regular")
    placeholder:SetPoint("LEFT", edit, "LEFT", 0, 0)
    placeholder:SetText("Search places")

    if not host then
        local esc = CreateFrame("Button", nil, frame)
        esc:SetSize(32, 20)
        esc:SetPoint("TOPRIGHT", frame, "TOPRIGHT", -16, -16)
        local escBg = K.PillShape(esc, 20, "ARTWORK", 0)
        escBg:SetVertexColor(1, 1, 1, A.soft)
        local escText = K.Text(esc, SIZE.label, C.text2, "medium", { justify = "CENTER" })
        escText:SetPoint("CENTER")
        escText:SetText("esc")
        esc:SetScript("OnClick", function() P.Close() end)

        local div = K.Divider(frame)
        div:SetPoint("TOPLEFT", frame, "TOPLEFT", 1, -52)
        div:SetPoint("TOPRIGHT", frame, "TOPRIGHT", -1, -52)
    end

    hlAnchor = CreateFrame("Frame", nil, frame)
    hlAnchor:SetSize(W - 12, ROW_H)
    hlAnchor:SetPoint("TOPLEFT", frame, "TOPLEFT", 6, -80)
    hl = K.Slice(frame, "rr8", "BACKGROUND", 0, 0, hlAnchor)
    hl:SetVertexColor(1, 1, 1, A.soft)
    empty = K.Text(frame, SIZE.body, C.text2, "regular")
    empty:SetText("No places match")

    edit:SetScript("OnTextChanged", function(self, user)
        if st.guard > 0 and user then st.guard = 0; self:SetText(""); return end   -- the key that opened us
        P.Refresh()
    end)
    edit:SetScript("OnEscapePressed", function(self)
        if my.host then
            self:ClearFocus()
            if P.IsPickMode() then P.CancelPick() else my.host.onEscape() end
        else
            P.Close()
        end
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
    frame:SetScript("OnHide", function()
        edit:ClearFocus()
        Jobs.CancelBackground("estimate")
        st.demo = false
        if st.pick then
            if my.host and (not my.host.active() or (WS.Phone and (not WS.Phone.IsShown() or WS.Phone.App() ~= "transit"))) then
                st.pick = nil
                if placeholder then placeholder:SetText("Search places") end
                return
            end
            cancelPick()
        end
    end)
    frame:SetScript("OnUpdate", function()
        if st.guard > 0 then st.guard = st.guard - 1 end
        if st.estimateAt and now() >= st.estimateAt then queueEstimates() end
    end)
    if not P.listeningFriends and WS.Friends and WS.Friends.On then
        P.listeningFriends = true
        WS.Friends.On(function(fev)
            if fev == "request" or fev == "handled" or fev == "expired" then updateFriendBadge() end
        end)
    end
end

-------------------------------------------------------------------------------
--  Combat: one module-level watcher (not one per build). Entering combat drops
--  keyboard focus from every palette search field, floating or hosted, so
--  movement and keybinds are never trapped, and hides the floating palette.
-------------------------------------------------------------------------------
local function dropFocus(eb)
    if eb and eb.ClearFocus then pcall(eb.ClearFocus, eb) end
end
local combatWatch = CreateFrame("Frame")
pcall(combatWatch.RegisterEvent, combatWatch, "PLAYER_REGEN_DISABLED")
combatWatch:SetScript("OnEvent", function()
    dropFocus(edit)
    dropFocus(floating.edit)
    dropFocus(hosted and hosted.edit)
    if ctx == floating and frame and frame:IsShown() and not st.demo then P.Close() end
end)

-------------------------------------------------------------------------------
--  Open, close, activate
-------------------------------------------------------------------------------
function P.Anchor()
    if not frame or ctx.host then return nil end
    local okL, l = pcall(frame.GetLeft, frame)
    local okT, t = pcall(frame.GetTop, frame)
    if okL and okT and WS.Num(l) and WS.Num(t) then return { x = l + (W - 360) / 2, y = t - (UIParent:GetHeight() or 768) } end
    return nil
end

function P.Open(text, opts)
    if type(text) == "table" and opts == nil then
        opts = text
        text = opts.text
    end
    sync()
    build()
    st.pick = (opts and (opts.onPick or opts.onCancel or opts.placeholder)) and opts or nil
    if placeholder then placeholder:SetText((st.pick and st.pick.placeholder) or "Search places") end
    if WS.RouteSheet and WS.RouteSheet.IsShown() then WS.RouteSheet.Close() end
    if WS.FriendsUI and WS.FriendsUI.IsShown() then WS.FriendsUI.Close() end
    st.demo = false
    if ctx.host then K.Place(frame, nil, { "TOPLEFT", ctx.host.parent, "TOPLEFT", 0, 0 })
    else K.Place(frame, nil, { "TOP", UIParent, "TOP", 0, -math.floor((UIParent:GetHeight() or 768) * 0.2) }) end
    edit:SetText(text or "")
    P.Refresh()
    K.FadeIn(frame)
    if ctx.host then ctx.host.onShow() end
    if not ctx.host or (text and text ~= "") then
        st.guard = 2
        edit:SetFocus()
    else
        st.guard = 0
        edit:ClearFocus()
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
    if not frame then
        if silent then st.pick = nil else cancelPick() end
        return
    end
    edit:ClearFocus()
    Jobs.CancelBackground("estimate")
    if silent then
        st.pick = nil
        if placeholder then placeholder:SetText("Search places") end
    end
    K.FadeOut(frame)
    if not silent then cancelPick() end
end
function P.IsShown() return frame and frame:IsShown() and not frame.__closing or false end
function P.Toggle()
    sync()
    if ctx.host then ctx.host.onToggle(); return end
    if P.IsShown() then P.Close() else P.Open() end
end
WS.UI.TogglePalette = P.Toggle
WS.UI.OpenPalette = P.Open
WS.UI.PlanNearest = function(kind)
    sync()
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
    if placeholder then placeholder:SetText("Search places") end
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
    if ctx ~= floating then if frame then frame:Hide() end; swap(floating) end
    build()
    edit:SetText(text or "")
    st.demo = true
    for k, s in pairs(times or {}) do est[k] = { s = s, demo = true } end
    P.Refresh()
    st.demo = true
    frame.__anchor = { point, rel, relPoint, x, y }
    frame:ClearAllPoints(); frame:SetPoint(point, rel, relPoint, x, y)
    K.FadeIn(frame)
end

-- for tests: what the palette shows
function P.State()
    local items = {}
    for i, e in ipairs(st.items) do items[i] = { name = e.name, key = e.key, zone = e.zone, kind = e.kind, time = rows[i] and rows[i].right:GetText() } end
    local shortcuts, nearby, q = {}, {}, {}
    for _, c in ipairs(chips) do
        if c:IsShown() then
            local t = c.text:GetText()
            shortcuts[#shortcuts + 1] = t
            q[#q + 1] = t
        end
    end
    for _, tl in ipairs(tiles) do
        if tl:IsShown() then
            local t = tl.text:GetText()
            nearby[#nearby + 1] = t
            q[#q + 1] = t
        end
    end
    return {
        shown = P.IsShown(), query = st.query, sel = st.sel, items = items,
        chips = q, shortcuts = shortcuts, nearby = nearby,
        friendBadge = friendBadge and friendBadge:IsShown() or false,
        focus = edit and edit.__focus,
        picking = st.pick ~= nil,
        pickMode = st.pick ~= nil,
        placeholder = placeholder and placeholder:GetText() or nil,
    }
end
P.Edit = function() sync(); build(); return edit end
P.FriendButton = function() sync(); build(); return friendBtn end
P.NearbyTile = function(i) sync(); build(); return tiles[i] end
