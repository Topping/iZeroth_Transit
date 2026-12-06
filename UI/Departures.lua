-------------------------------------------------------------------------------
--  Transit UI/Departures.lua - the phone's Departures app: a live board of
--  boats, zeppelins and trams from WS.Clock.Board(State.Now()) (Core/Clock.lua).
--  Rows: icon, "From -> To", vessel and how the time is known (learned from a
--  ride, shared, estimate, with +-N s), a countdown that ticks every second
--  ("boarding" while docked). Filters: Nearby (this continent, nearest first)
--  and All; only docks of the player's faction. Tapping a row plans a route to
--  that dock in the Transit app. Without a timetable: "No timetable yet".
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local D = {}
WS.Departures = D
WS.PhoneApps = WS.PhoneApps or {}
local K, State, Cat = WS.Kit, WS.State, WS.Catalog
local C, A, SIZE = K.C, K.A, K.SIZE
local floor, max, sqrt = math.floor, math.max, math.sqrt

local ROW_H, MAX_ROWS, REFETCH = 58, 30, 10
local function hex(s) return { tonumber(string.sub(s, 1, 2), 16) / 255, tonumber(string.sub(s, 3, 4), 16) / 255, tonumber(string.sub(s, 5, 6), 16) / 255 } end
local KIND = {
    boat = { icon = "boat", tile = hex("4C8DF6"), ink = C.white, word = "Boat" },
    zeppelin = { icon = "zeppelin", tile = C.amber, ink = hex("3A2404"), word = "Zeppelin" },
    tram = { icon = "tram", tile = hex("9B7BF0"), ink = C.white, word = "Tram" },
}
local TAG = { ride = { "learned", C.teal }, peer = { "shared", hex("7FB2FF") }, twin = { "twin", C.teal }, share = { "shared", hex("7FB2FF") } }

local st = { filter = "nearby", rows = nil, at = 0, dirty = true, listening = false }
local ui = {}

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
--  Rows
-------------------------------------------------------------------------------
local function row(i)
    local r = ui.rows[i]
    if r then return r end
    local w = WS.Phone.SW - 16
    r = CreateFrame("Button", nil, ui.content)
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
    r:SetScript("OnClick", function(self) if self.data then D.PlanTo(self.data) end end)
    ui.rows[i] = r
    return r
end

local function paintTimes()
    for _, r in ipairs(ui.rows) do
        if r:IsShown() and r.data then
            local text, col = countdown(r.data)
            r.time:SetText(text); K.Color(r.time, col)
        end
    end
end

local function render()
    if not ui.content then return end
    local list = D.Rows(st.filter)
    ui.shown = list
    for _, r in ipairs(ui.rows) do r:Hide() end
    ui.nearby:SetSelected(st.filter == "nearby"); ui.all:SetSelected(st.filter == "all")
    local y = -4
    local none = #list == 0
    ui.empty:SetShown(none)
    if none then
        ui.emptyTitle:SetText(st.rows and (st.filter == "nearby" and "Nothing nearby" or "No departures") or "No timetable yet")
        ui.emptySub:SetText(st.rows and (st.filter == "nearby" and "No boat, zeppelin or tram leaves from this continent for you. Try All." or "")
            or "Ride a boat, zeppelin or tram once and Transit learns when it leaves.")
    end
    for i, d in ipairs(list) do
        if i > MAX_ROWS then break end
        local r = row(i)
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
        r:ClearAllPoints(); r:SetPoint("TOPLEFT", ui.content, "TOPLEFT", 8, y)
        r:Show()
        y = y - ROW_H
    end
    ui.content.SetContentHeight(-y + 8)
    paintTimes()
end
D.Render = render

WS.PhoneApps.departures = {
    Build = function(p, body)
        ui.rows = {}
        local _, y = WS.Phone.Title(body, "Departures")
        ui.nearby = K.Chip(body, "Nearby", { height = 26 })
        ui.nearby:SetPoint("TOPLEFT", body, "TOPLEFT", 16, y)
        ui.all = K.Chip(body, "All", { height = 26 })
        ui.all:SetPoint("LEFT", ui.nearby, "RIGHT", 6, 0)
        ui.nearby:SetScript("OnClick", function() st.filter = "nearby"; if ui.content then ui.content.Reset() end; render() end)
        ui.all:SetScript("OnClick", function() st.filter = "all"; if ui.content then ui.content.Reset() end; render() end)
        local _, content = WS.Phone.Scroller(body, y - 34, 0)
        ui.content = content
        ui.empty = CreateFrame("Frame", nil, body)
        ui.empty:SetSize(WS.Phone.SW - 40, 140)
        ui.empty:SetPoint("TOP", body, "TOP", 0, y - 90)
        local ic = K.Icon(ui.empty, "clock", 40, C.text2, 0.6)
        ic:SetPoint("TOP", ui.empty, "TOP", 0, 0)
        ui.emptyTitle = K.Text(ui.empty, 15, C.text, "medium", { justify = "CENTER" })
        ui.emptyTitle:SetPoint("TOP", ic, "BOTTOM", 0, -12)
        ui.emptySub = K.Text(ui.empty, SIZE.small, C.text2, "regular", { justify = "CENTER", wrap = true, width = WS.Phone.SW - 60 })
        ui.emptySub:SetPoint("TOP", ui.emptyTitle, "BOTTOM", 0, -6)
        ui.empty:Hide()
        local acc = 0
        p:HookScript("OnUpdate", function(_, dt)
            acc = acc + (dt or 0)
            if acc < 1 or not p:IsShown() then return end
            acc = 0
            if stale() then render() else paintTimes() end
        end)
    end,
    OnShow = function() st.dirty = true; render() end,
}

-- for tests
function D.State()
    local out = { filter = st.filter, rows = {}, empty = ui.empty and ui.empty:IsShown() or false, emptyTitle = ui.emptyTitle and ui.emptyTitle:GetText() }
    for _, r in ipairs(ui.rows or {}) do
        if r:IsShown() then out.rows[#out.rows + 1] = { title = r.title:GetText(), sub = r.sub:GetText(), time = r.time:GetText(), tag = r.tag:GetText() } end
    end
    return out
end
function D.Row(i) return ui.rows and ui.rows[i] end
function D.Chip(which) return ui[which] end
