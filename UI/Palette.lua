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
local frame, edit, placeholder, hlAnchor, hl, empty
local rows, chips, labels = {}, {}, {}
local st = { query = "", items = {}, sel = 1, demo = false, guard = 0, estimateAt = nil }
local est = {}       -- [key] = { s = seconds | false, at, map, x, y }

local function now() return GetTime and GetTime() or 0 end

-- Two contexts: the floating palette (default) and one hosted in a parent (phone mode, UI/Phone.lua).
-- Only one is live at a time; swap() moves the widget locals in and out of the context tables.
local floating = { W = 420, rows = rows, chips = chips, labels = labels }
local hosted = nil                     -- { W, host = { parent, width, onShow, onEscape, onToggle, active } }
local ctx = floating
local function swap(to)
    if to == ctx then return end
    ctx.frame, ctx.edit, ctx.placeholder, ctx.hlAnchor, ctx.hl, ctx.empty = frame, edit, placeholder, hlAnchor, hl, empty
    ctx = to
    frame, edit, placeholder, hlAnchor, hl, empty = to.frame, to.edit, to.placeholder, to.hlAnchor, to.hl, to.empty
    rows, chips, labels, W = to.rows, to.chips, to.labels, to.W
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
    hosted = { W = host.width, rows = {}, chips = {}, labels = {}, host = host }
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

local function quickChips()
    local out = {}
    local home = Cat.Home()
    if home then out[#out + 1] = { label = home.label, icon = "home", entry = home } end
    out[#out + 1] = { label = "Nearest flight master", icon = "feather", fastest = function() return Cat.NearestFlightMasters(3) end }
    out[#out + 1] = { label = "Nearest rest area", icon = "inn", fastest = function() return Cat.NearestRestAreas(5) end }
    out[#out + 1] = { label = "Nearest mailbox", icon = "mail", fastest = function() return Cat.NearestMailboxes(5) end }
    out[#out + 1] = { label = "Find a friend", icon = "locate", action = function() WS.FriendsUI.Open() end }
    local pin = Cat.MapPin()
    if pin then out[#out + 1] = { label = "Map pin", icon = "pin", entry = pin } end
    for _, e in ipairs(Cat.Capitals()) do out[#out + 1] = { label = e.name, icon = "castle", entry = e } end
    for _, s in ipairs(Cat.Services()) do
        local svc = s
        out[#out + 1] = { label = s.label, icon = s.icon, fastest = function() return Cat.ServiceCandidates(svc, 3) end }
    end
    return out
end

local function chooseChip(q)
    if st.demo then return end
    if q.action then q.action()
    elseif q.entry then activate(q.entry)
    else
        local at = P.Anchor()
        P.Close()
        WS.RouteSheet.PlanFastest(q.label, q.fastest, at)
    end
end

local function layout()
    local y = -60
    local nl = 0
    for _, l in ipairs(labels) do l:Hide() end
    for _, r in ipairs(rows) do r:Hide() end
    for _, c in ipairs(chips) do c:Hide() end
    empty:Hide()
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
    nl = nl + 1; y = label(nl, "Quick", y)
    local x, rowTop = 14, y
    for i, q in ipairs(quickChips()) do
        local c = chips[i]
        if not c then
            c = K.Chip(frame, "", {})
            chips[i] = c
        end
        c.quick = q
        c:SetScript("OnClick", function(self) chooseChip(self.quick) end)
        c:SetLabel(q.label)
        if c.icon then K.SetIcon(c.icon, q.icon) end
        local w = c:GetWidth() or 80
        if x + w > W - 14 and x > 14 then x = 14; rowTop = rowTop - 32 end
        c:ClearAllPoints()
        c:SetPoint("TOPLEFT", frame, "TOPLEFT", x, rowTop)
        c:Show()
        x = x + w + 6
    end
    y = rowTop - 26 - 12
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
local function build()
    if frame then return end
    local my = ctx
    local host = my.host
    if host then
        frame = CreateFrame("Frame", nil, host.parent)
        frame:SetSize(W, 120)
        frame:EnableMouse(true)
        frame:Hide()
        -- the search field sits in a soft rounded well instead of on a panel
        local well = CreateFrame("Frame", nil, frame)
        well:SetPoint("TOPLEFT", frame, "TOPLEFT", 8, -8)
        well:SetPoint("BOTTOMRIGHT", frame, "TOPRIGHT", -8, -46)
        local wb = K.Slice(well, "rr8", "BACKGROUND", 0)
        wb:SetVertexColor(1, 1, 1, A.soft + 0.02)
    else
        frame = CreateFrame("Frame", "TransitPaletteFrame", UIParent)
        frame:SetFrameStrata("DIALOG")
        frame:SetSize(W, 120)
        frame:EnableMouse(true)
        frame:Hide()
        K.Panel(frame)
        if type(UISpecialFrames) == "table" then table.insert(UISpecialFrames, "TransitPaletteFrame") end
    end

    local icon = K.Icon(frame, "search", 18, C.text2)
    icon:SetPoint("TOPLEFT", frame, "TOPLEFT", 18, -17)
    edit = CreateFrame("EditBox", nil, frame)
    edit:SetAutoFocus(false)
    edit:SetSize(W - 46 - (host and 20 or 64), 26)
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
        if my.host then self:ClearFocus(); my.host.onEscape() else P.Close() end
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
    end)
    frame:SetScript("OnUpdate", function()
        if st.guard > 0 then st.guard = st.guard - 1 end
        if st.estimateAt and now() >= st.estimateAt then queueEstimates() end
    end)
    local ev = CreateFrame("Frame")
    ev:RegisterEvent("PLAYER_REGEN_DISABLED")
    ev:SetScript("OnEvent", function() if not my.host and ctx == my and frame:IsShown() and not st.demo then P.Close() end end)
end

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

function P.Open(text)
    sync()
    build()
    if ctx.host then ctx.host.onShow() end
    if WS.RouteSheet and WS.RouteSheet.IsShown() then WS.RouteSheet.Close() end
    if WS.FriendsUI and WS.FriendsUI.IsShown() then WS.FriendsUI.Close() end
    st.demo = false
    if ctx.host then K.Place(frame, nil, { "TOPLEFT", ctx.host.parent, "TOPLEFT", 0, 0 })
    else K.Place(frame, nil, { "TOP", UIParent, "TOP", 0, -math.floor((UIParent:GetHeight() or 768) * 0.2) }) end
    edit:SetText(text or "")
    P.Refresh()
    st.guard = 2
    K.FadeIn(frame)
    edit:SetFocus()
end
function P.Close()
    if not frame then return end
    edit:ClearFocus()
    Jobs.CancelBackground("estimate")
    K.FadeOut(frame)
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
    if kind == "rest" then
        WS.RouteSheet.PlanFastest("Nearest rest area", function() return Cat.NearestRestAreas(5) end, at)
    elseif kind == "mail" then
        WS.RouteSheet.PlanFastest("Nearest mailbox", function() return Cat.NearestMailboxes(5) end, at)
    end
end

activate = function(e)
    if not e or st.demo then return end
    local at = P.Anchor()
    Cat.PushRecent(e)
    P.Close()
    WS.RouteSheet.PlanTo(e, at)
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
    local q = {}
    for _, c in ipairs(chips) do if c:IsShown() then q[#q + 1] = c.text:GetText() end end
    return { shown = P.IsShown(), query = st.query, sel = st.sel, items = items, chips = q, focus = edit and edit.__focus }
end
P.Edit = function() sync(); build(); return edit end
