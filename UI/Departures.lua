-------------------------------------------------------------------------------
--  Transit UI/Departures.lua - the departures board: a live list of boats,
--  zeppelins and trams from WS.Clock.Board(State.Now()) (Core/Clock.lua).
--  Rows: icon, "From -> To", vessel and how the time is known (learned from a
--  ride, shared, estimate, with +-N s), a countdown that ticks every second
--  ("boarding" while docked). Filters: Nearby (this continent, nearest first)
--  and All; only docks of the player's faction. Clicking a row plans a route
--  to that dock. Without a timetable: "No timetable yet".
--
--  Two places (UI/Surface.lua), one renderer: a draggable floating window
--  (standalone: /transit departures, the palette's Departures chip; Esc
--  closes it) and the iZeroth phone's Departures app (UI/PhoneApps.lua). Each
--  is its own View with its own widgets; the board data and filter are shared.
--
--  D.Open() / D.Close() / D.Toggle() / D.IsShown()   whichever place is live
--  D.OnShow(fn)   fn(view) each time the board is shown (e.g. a clock-sync query)
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local D = {}
WS.Departures = D
WS.PhoneApps = WS.PhoneApps or {}
local K, State, Cat = WS.Kit, WS.State, WS.Catalog
local C, SIZE = K.C, K.SIZE
local floor, max, min, sqrt = math.floor, math.max, math.min, math.sqrt

local ROW_H, MAX_ROWS, REFETCH = 58, 30, 10
local FLOAT_POS = { "CENTER", UIParent, "CENTER", 300, 40 }
local function hex(s) return { tonumber(string.sub(s, 1, 2), 16) / 255, tonumber(string.sub(s, 3, 4), 16) / 255, tonumber(string.sub(s, 5, 6), 16) / 255 } end
local KIND = {
    boat = { icon = "boat", tile = hex("4C8DF6"), ink = C.white, word = "Boat" },
    zeppelin = { icon = "zeppelin", tile = C.amber, ink = hex("3A2404"), word = "Zeppelin" },
    tram = { icon = "tram", tile = hex("9B7BF0"), ink = C.white, word = "Tram" },
}
local TAG = { ride = { "learned", C.teal }, peer = { "shared", hex("7FB2FF") }, twin = { "twin", C.teal }, share = { "shared", hex("7FB2FF") } }

local st = { filter = "nearby", rows = nil, at = 0, dirty = true, listening = false }
local showHooks = {}

-------------------------------------------------------------------------------
--  Data
-------------------------------------------------------------------------------
local function fetch()
    st.dirty = false
    st.at = State.Now()
    local Clk = WS.Clock
    if not (Clk and type(Clk.Board) == "function") then st.rows = nil; return end
    if not st.listening and type(Clk.On) == "function" then
        st.listening = true
        pcall(Clk.On, function() st.dirty = true end)
    end
    local ok, rows = pcall(Clk.Board, st.at)
    if not ok then WS.failures["Clock.Board"] = tostring(rows); st.rows = nil; return end
    st.rows = (type(rows) == "table" and #rows > 0) and rows or nil
end
local function stale() return st.dirty or State.Now() - st.at >= REFETCH end

-- seconds until row r leaves (from the fetch time), never negative
local function leftOf(r) return max(0, (WS.Num(r.departsIn) or 0) - (State.Now() - st.at)) end
D.LeftOf = leftOf

-- the rows to show: the player's faction; nearby = this continent, nearest first
function D.Rows(filter)
    if stale() then fetch() end
    local out = {}
    if not st.rows then return out end
    local side = WS.Router and WS.Router.SideOf(State.Faction())
    local map, px, py = State.PlayerPos()
    for _, r in ipairs(st.rows) do
        local f = WS.Num(r.faction)
        if not side or not f or f == 3 or f == side then
            local near = map and r.map == map
            if filter ~= "nearby" or near then
                local d = (near and WS.Num(r.x) and WS.Num(r.y)) and sqrt((r.x - px) ^ 2 + (r.y - py) ^ 2) or 1e9
                out[#out + 1] = { r = r, d = d, i = #out + 1 }
            end
        end
    end
    if filter == "nearby" then table.sort(out, function(a, b) if a.d ~= b.d then return a.d < b.d end return a.i < b.i end) end
    for i, o in ipairs(out) do out[i] = o.r end
    return out
end

-- the soonest departure for the home screen widget (nearby first)
function D.Next()
    local rows = D.Rows("nearby")
    if #rows == 0 then rows = D.Rows("all") end
    local best, bl
    for _, r in ipairs(rows) do
        local l = r.docked and 0 or leftOf(r)
        if not best or l < bl then best, bl = r, l end
    end
    if not best then return nil end
    return { from = best.from, to = best.to, kind = best.kind, docked = best.docked, left = bl }
end

local function tagOf(r)
    local t = TAG[r.src]
    local text, col
    if t and not r.estimated then text, col = t[1], t[2] else text, col = "estimate", C.text2 end
    local acc = WS.Num(r.acc)
    if acc then text = text .. " ±" .. floor(acc + 0.5) .. "s" end
    return text, col
end
D.TagOf = tagOf
local function countdown(r)
    if r.docked then return "boarding", C.amber end
    local l = leftOf(r)
    return K.Dur(l), l < 60 and C.amber or C.teal
end

-------------------------------------------------------------------------------
--  Plan to a dock
-------------------------------------------------------------------------------
function D.PlanTo(r)
    local entry
    if r.fromHub and Cat and Cat.Entries then
        local ok, list = pcall(Cat.Entries)
        if ok then for _, e in ipairs(list) do if e.key == r.fromHub then entry = e; break end end end
    end
    if not entry then
        local k = KIND[r.kind] or KIND.boat
        entry = { key = "dock:" .. tostring(r.fromHub or r.from), name = tostring(r.from or "Dock") .. " " .. string.lower(k.word), kind = k.word,
            icon = k.icon, map = r.map, x = r.x, y = r.y, zone = Cat and Cat.ZoneName and Cat.ZoneName(r.map, r.x, r.y) or "", transient = true }
    end
    if not (entry.map and entry.x and entry.y) then return end
    WS.RouteSheet.PlanTo(entry, nil)
end

-------------------------------------------------------------------------------
--  Views: one per place (floating window, phone app). v.frame holds the
--  title, the Nearby/All chips, a scrolled list (v.content) and the empty state.
-------------------------------------------------------------------------------
local View = {}
View.__index = View
local function newView(host, spec)
    return setmetatable({ W = host and host.width or spec.W, H = spec and spec.H, rows = {} }, View)
end
local surf = WS.Surface.New("departures", { newView = newView, floating = { W = 340, H = 440 } })
D.Surface = surf

local function rowClick(self)
    if not self.data then return end
    local v = self.view
    if v and not v.host and v.frame then K.FadeOut(v.frame) end   -- the floating board makes way for the route sheet
    D.PlanTo(self.data)
end

function View:row(i)
    local r = self.rows[i]
    if r then return r end
    local w = self.W - 16
    r = CreateFrame("Button", nil, self.content)
    r.view = self
    r:SetSize(w, ROW_H)
    r.hover = K.Slice(r, "rr8", "BACKGROUND", 1); r.hover:SetVertexColor(1, 1, 1, 1); r.hover:SetAlpha(0)
    K.Hover(r, r.hover, 0, 0.05)
    r.tile = K.Tex(r, "squircle", "ARTWORK", 0)
    r.tile:SetSize(34, 34); r.tile:SetPoint("LEFT", r, "LEFT", 8, 0)
    r.icon = K.Icon(r, "boat", 20, C.white, 1, "OVERLAY")
    r.icon:SetPoint("CENTER", r.tile, "CENTER")
    r.title = K.Text(r, SIZE.body, C.text, "medium")
    r.title:SetPoint("TOPLEFT", r, "TOPLEFT", 52, -12)
    r.title:SetWidth(w - 52 - 72)
    r.sub = K.Text(r, SIZE.label, C.text2, "regular")
    r.sub:SetPoint("TOPLEFT", r, "TOPLEFT", 52, -31)
    r.sub:SetWidth(w - 52 - 72)
    r.time = K.Text(r, 15, C.teal, "medium", { justify = "RIGHT" })
    r.time:SetPoint("TOPRIGHT", r, "TOPRIGHT", -10, -11)
    r.tagFrame = CreateFrame("Frame", nil, r)
    r.tagFrame:SetSize(60, 16)
    r.tagFrame:SetPoint("TOPRIGHT", r, "TOPRIGHT", -8, -31)
    r.tagBg = K.PillShape(r.tagFrame, 16, "ARTWORK", 0)
    r.tag = K.Text(r.tagFrame, 10, C.text2, "medium", { justify = "CENTER" })
    r.tag:SetPoint("CENTER", 0, 0)
    r.div = K.Divider(r)
    r.div:SetPoint("BOTTOMLEFT", r, "BOTTOMLEFT", 52, 0); r.div:SetPoint("BOTTOMRIGHT", r, "BOTTOMRIGHT", -8, 0)
    r:SetScript("OnClick", rowClick)
    self.rows[i] = r
    return r
end

function View:paintTimes()
    for _, r in ipairs(self.rows) do
        if r:IsShown() and r.data then
            local text, col = countdown(r.data)
            r.time:SetText(text); K.Color(r.time, col)
        end
    end
end

function View:render()
    if not self.content then return end
    local list = D.Rows(st.filter)
    self.shown = list
    for _, r in ipairs(self.rows) do r:Hide() end
    self.nearby:SetSelected(st.filter == "nearby"); self.all:SetSelected(st.filter == "all")
    local y = -4
    local none = #list == 0
    self.empty:SetShown(none)
    if none then
        self.emptyTitle:SetText(st.rows and (st.filter == "nearby" and "Nothing nearby" or "No departures") or "No timetable yet")
        self.emptySub:SetText(st.rows and (st.filter == "nearby" and "No boat, zeppelin or tram leaves from this continent for you. Try All." or "")
            or "Ride a boat, zeppelin or tram once and Transit learns when it leaves.")
    end
    for i, d in ipairs(list) do
        if i > MAX_ROWS then break end
        local r = self:row(i)
        r.data = d
        local k = KIND[d.kind] or KIND.boat
        K.Tint(r.tile, k.tile, 1)
        K.SetIcon(r.icon, k.icon); K.Tint(r.icon, k.ink, 1)
        r.title:SetText(tostring(d.from or "?") .. "  →  " .. tostring(d.to or "?"))
        r.sub:SetText(d.vessel and tostring(d.vessel) or k.word)
        local tag, col = tagOf(d)
        r.tag:SetText(tag); K.Color(r.tag, col)
        r.tagBg:SetVertexColor(col[1], col[2], col[3], 0.14)
        r.tagFrame:SetWidth(floor(K.TextWidth(r.tag, 10) + 14 + 0.5))
        r.div:SetShown(i < #list)
        r:ClearAllPoints(); r:SetPoint("TOPLEFT", self.content, "TOPLEFT", 8, y)
        r:Show()
        y = y - ROW_H
    end
    self.content.SetContentHeight(-y + 8)
    self:paintTimes()
end

-- once a second while shown: re-fetch when stale, else tick the countdowns
function View:tick(dt)
    self.acc = (self.acc or 0) + (dt or 0)
    if self.acc < 1 then return end
    self.acc = 0
    if stale() then self:render() else self:paintTimes() end
end

function View:setFilter(f)
    st.filter = f
    if self.content then self.content.Reset() end
    self:render()
end

-- a clipped, wheel-scrolled list for the floating window (the phone brings its own Scroller)
local function floatingScroller(frame, W, top, bottom)
    local sf = CreateFrame("ScrollFrame", nil, frame)
    sf:SetPoint("TOPLEFT", frame, "TOPLEFT", 0, top)
    sf:SetPoint("BOTTOMRIGHT", frame, "BOTTOMRIGHT", 0, bottom)
    WS.Quiet("SetClipsChildren", sf.SetClipsChildren, sf, true)
    WS.Quiet("EnableMouseWheel", sf.EnableMouseWheel, sf, true)
    local content = CreateFrame("Frame", nil, sf)
    content:SetSize(W, 10)
    WS.Quiet("SetScrollChild", sf.SetScrollChild, sf, content)
    local offset, height = 0, 0
    local function scroll(to)
        local okH, vh = WS.Quiet("departures GetHeight", sf.GetHeight, sf)
        vh = okH and WS.Num(vh) or 0
        offset = max(0, min(max(0, height - vh), to))
        WS.Quiet("SetVerticalScroll", sf.SetVerticalScroll, sf, offset)
    end
    function content.SetContentHeight(h) height = h or 0; content:SetHeight(max(10, height)); scroll(offset) end
    function content.Reset() scroll(0) end
    sf:SetScript("OnMouseWheel", function(_, delta) scroll(offset - (delta or 0) * 48) end)
    return sf, content
end

function View:buildFrame()
    local host, W = self.host, self.W
    local frame, y
    if host then
        -- the phone's Departures page: fill the app body, use the phone's title and Scroller
        frame = CreateFrame("Frame", nil, host.parent)
        frame:SetAllPoints(host.parent)
        local _, ty = WS.Phone.Title(frame, "Departures")
        y = ty
        local _, content = WS.Phone.Scroller(frame, y - 34, 0)
        self.content = content
    else
        frame = CreateFrame("Frame", "TransitDeparturesFrame", UIParent)
        frame:SetSize(W, self.H or 440)
        frame:SetFrameStrata("DIALOG")
        frame:EnableMouse(true)
        frame:Hide()
        K.Panel(frame)
        if type(UISpecialFrames) == "table" then table.insert(UISpecialFrames, "TransitDeparturesFrame") end
        K.Place(frame, "departures", FLOAT_POS)
        K.Draggable(frame, "departures")
        local title = K.Text(frame, SIZE.headline, C.text, "medium")
        title:SetPoint("TOPLEFT", frame, "TOPLEFT", 18, -16)
        title:SetText("Departures")
        self.closeBtn = K.Button(frame, nil, "ghost", { icon = "close", height = 26, onClick = function() D.Close() end })
        self.closeBtn:SetWidth(26)
        self.closeBtn:SetPoint("TOPRIGHT", frame, "TOPRIGHT", -12, -14)
        y = -54
        local _, content = floatingScroller(frame, W, y - 34, 10)
        self.content = content
        frame:SetScript("OnUpdate", function(_, dt) self:tick(dt) end)
    end
    self.frame = frame
    return y
end

function View:build()
    if self.frame then return self end
    local y = self:buildFrame()
    local frame, W = self.frame, self.W
    self.nearby = K.Chip(frame, "Nearby", { height = 26 })
    self.nearby:SetPoint("TOPLEFT", frame, "TOPLEFT", 16, y)
    self.all = K.Chip(frame, "All", { height = 26 })
    self.all:SetPoint("LEFT", self.nearby, "RIGHT", 6, 0)
    self.nearby:SetScript("OnClick", function() self:setFilter("nearby") end)
    self.all:SetScript("OnClick", function() self:setFilter("all") end)
    self.empty = CreateFrame("Frame", nil, frame)
    self.empty:SetSize(W - 40, 140)
    self.empty:SetPoint("TOP", frame, "TOP", 0, y - 90)
    local ic = K.Icon(self.empty, "clock", 40, C.text2, 0.6)
    ic:SetPoint("TOP", self.empty, "TOP", 0, 0)
    self.emptyTitle = K.Text(self.empty, 15, C.text, "medium", { justify = "CENTER" })
    self.emptyTitle:SetPoint("TOP", ic, "BOTTOM", 0, -12)
    self.emptySub = K.Text(self.empty, SIZE.small, C.text2, "regular", { justify = "CENTER", wrap = true, width = W - 60 })
    self.emptySub:SetPoint("TOP", self.emptyTitle, "BOTTOM", 0, -6)
    self.empty:Hide()
    return self
end

-- the board just came up in view v: fresh data, then the OnShow hooks
local function onShow(v)
    st.dirty = true
    v.acc = 0
    v:render()
    for _, fn in ipairs(showHooks) do
        local ok, err = pcall(fn, v)
        if not ok then WS.failures["Departures OnShow"] = tostring(err) end
    end
end

-------------------------------------------------------------------------------
--  Open, close
-------------------------------------------------------------------------------
local function phoneOn() return WS.Phone and WS.Phone.ModeOn() and true or false end

function D.OnShow(fn) if type(fn) == "function" then showHooks[#showHooks + 1] = fn end end

-- the board opens: ask the group and the guild about the routes it can only estimate
-- (Core/ClockSync.lua: clock-share setting, combat deferral and per-scope cooldowns apply)
D.OnShow(function()
    local CS = WS.ClockSync
    if not (CS and CS.QueryUncalibrated) then return end
    CS.QueryUncalibrated("group")
    CS.QueryUncalibrated("guild")
end)

function D.Open()
    if phoneOn() then WS.Phone.Open("departures"); return end
    local v = surf:Sync():build()
    local f = v.frame
    if v.host then f:Show(); onShow(v); return end
    if not f:IsShown() or f.__closing then
        K.Place(f, "departures", FLOAT_POS)
        K.FadeIn(f)
    end
    onShow(v)
end

function D.IsShown()
    local v = surf:Sync()
    if v.host then
        local Ph = WS.Phone
        return (Ph.IsShown() and Ph.App() == "departures") and true or false
    end
    return surf:IsShown()
end

function D.Close()
    local v = surf:Sync()
    if v.host then
        if D.IsShown() then WS.Phone.Home() end
        return
    end
    if v.frame then K.FadeOut(v.frame) end
end

function D.Toggle() if D.IsShown() then D.Close() else D.Open() end end
function D.Render() local v = surf:Sync(); if v.frame then v:render() end end
function D.Sync() surf:Sync() end
WS.UI.ToggleDepartures = D.Toggle
WS.UI.OpenDepartures = D.Open

-- the phone's Departures app (registered by UI/PhoneApps.lua): installs the hosted place on first build
WS.PhoneApps.departures = {
    Build = function(page, body)
        local Ph = WS.Phone
        surf:Host({ parent = body, width = Ph.SW, active = Ph.ModeOn })
        local v = surf:Sync():build()
        page:HookScript("OnUpdate", function(_, dt)
            if page:IsShown() and v == surf.cur then v:tick(dt) end
        end)
    end,
    -- the hosted frame may have been hidden by a trip through standalone (Surface:Sync); show it again
    OnShow = function() local v = surf:Sync(); if v.host and v.frame then v.frame:Show(); onShow(v) end end,
}

-- for tests
function D.State()
    local v = surf:Sync()
    local out = { filter = st.filter, rows = {}, empty = v.empty and v.empty:IsShown() or false, emptyTitle = v.emptyTitle and v.emptyTitle:GetText(),
        hosted = v.host ~= nil, shown = D.IsShown() }
    for _, r in ipairs(v.rows) do
        if r:IsShown() then out.rows[#out.rows + 1] = { title = r.title:GetText(), sub = r.sub:GetText(), time = r.time:GetText(), tag = r.tag:GetText() } end
    end
    return out
end
function D.Row(i) return surf:Sync().rows[i] end
function D.Chip(which) return surf:Sync()[which] end
function D.Frame() return surf:Sync().frame end
