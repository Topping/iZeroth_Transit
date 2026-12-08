-------------------------------------------------------------------------------
--  Transit UI/Friends.lua - "Find a friend" picker and incoming location
--  request prompt. Two places (UI/Surface.lua): a floating panel, or hosted
--  inside the iZeroth phone's Transit app - each its own View with its own
--  widgets, matching UI/Palette.lua and UI/RouteSheet.lua.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local FUI = {}
WS.FriendsUI = FUI

local K, Friends = WS.Kit, WS.Friends
local C, A, SIZE = K.C, K.A, K.SIZE
local floor, max, min = math.floor, math.max, math.min

local ROW_H, HEAD_H, MAX_FLOAT_H = 44, 50, 480

local function now() return GetTime and GetTime() or 0 end

local View = {}
View.__index = View
local function newView(host, spec)
    return setmetatable({ W = host and host.width or spec.W, reqCards = {}, friendRows = {}, labels = {} }, View)
end
local surf = WS.Surface.New("friends", { newView = newView, floating = { W = 400 } })
FUI.Surface = surf

-- host = { parent, width, onShow(), onBack(), active() -> bool } or nil
function FUI.Host(host) surf:Host(host) end
function FUI.Hosted() return surf:View().host ~= nil end
function FUI.Sync() surf:Sync() end
function FUI.ContentHeight() local f = surf:View().frame; return f and f.__contentH or 0 end
function FUI.IsShown() surf:Sync(); return surf:IsShown() end

function View:label(i, text, y)
    local l = self.labels[i]
    if not l then l = K.Text(self.body, SIZE.label, C.text2, "medium"); self.labels[i] = l end
    l:ClearAllPoints()
    l:SetPoint("TOPLEFT", self.body, "TOPLEFT", 16, y)
    l:SetText(text)
    l:Show()
    return y - 20
end

function View:makeReqCard()
    local W = self.W
    local c = CreateFrame("Frame", nil, self.body)
    c:SetSize(W - 24, 88)
    c.bg = K.Slice(c, "rr8", "BACKGROUND", 0)
    c.bg:SetVertexColor(1, 1, 1, A.soft)
    c.border = K.Slice(c, "rr8b", "BACKGROUND", 1)
    c.border:SetVertexColor(C.teal[1], C.teal[2], C.teal[3], 0.35)
    c.icon = K.Icon(c, "locate", 16, C.teal)
    c.icon:SetPoint("TOPLEFT", c, "TOPLEFT", 12, -12)
    c.title = K.Text(c, SIZE.body, C.text, "medium", { width = W - 64 })
    c.title:SetPoint("LEFT", c.icon, "RIGHT", 8, 0)
    c.sub = K.Text(c, SIZE.small, C.text2, "regular", { width = W - 48 })
    c.sub:SetPoint("TOPLEFT", c, "TOPLEFT", 12, -32)
    local bw = floor((W - 24 - 24 - 8) / 2)
    c.accept = K.Button(c, "Share location", "primary", { height = 28, onClick = function()
        if c.reqId then Friends.Accept(c.reqId) end
    end })
    c.accept:SetWidth(bw)
    c.accept:SetPoint("BOTTOMLEFT", c, "BOTTOMLEFT", 12, 10)
    c.decline = K.Button(c, "Decline", "ghost", { height = 28, onClick = function()
        if c.reqId then Friends.Decline(c.reqId) end
    end })
    c.decline:SetWidth(bw)
    c.decline:SetPoint("BOTTOMRIGHT", c, "BOTTOMRIGHT", -12, 10)
    return c
end

function View:buildFrame()
    local host = self.host
    local frame
    if host then
        frame = CreateFrame("Frame", nil, host.parent)
        frame:SetSize(self.W, 200)
        frame:SetPoint("TOPLEFT", host.parent, "TOPLEFT", 0, 0)
        frame:EnableMouse(true)
    else
        frame = CreateFrame("Frame", "TransitFriendsFrame", UIParent)
        frame:SetSize(self.W, 240)
        K.Panel(frame)
        frame:SetFrameStrata("DIALOG")
        frame:EnableMouse(true)
        K.SpecialFrame("TransitFriendsFrame")
        K.Scale(frame)
        K.Place(frame, "friends", { "CENTER", UIParent, "CENTER", 0, 60 })
        K.Draggable(frame, "friends")
        self.closeBtn = K.Button(frame, nil, "ghost", { icon = "close", height = 26, onClick = function() FUI.Close() end })
        self.closeBtn:SetWidth(26)
        self.closeBtn:SetPoint("TOPRIGHT", frame, "TOPRIGHT", -12, -12)
    end
    frame:Hide()
    self.frame = frame
end

-- where the cards, labels and rows live: the hosted frame itself, or (floating) a clipped,
-- mouse-wheel-scrolled content frame under the header so 30 online friends never outgrow the screen
function View:buildBody()
    if self.host then self.body = self.frame; self.top = -56; return end
    local sf = CreateFrame("ScrollFrame", nil, self.frame)
    sf:SetPoint("TOPLEFT", self.frame, "TOPLEFT", 0, -HEAD_H)
    sf:SetPoint("BOTTOMRIGHT", self.frame, "BOTTOMRIGHT", 0, 8)
    WS.Quiet("SetClipsChildren", sf.SetClipsChildren, sf, true)
    WS.Quiet("EnableMouseWheel", sf.EnableMouseWheel, sf, true)
    local content = CreateFrame("Frame", nil, sf)
    content:SetSize(self.W, 10)
    WS.Quiet("SetScrollChild", sf.SetScrollChild, sf, content)
    self.scroll, self.body, self.top, self.offset, self.height = sf, content, -6, 0, 0
    sf:SetScript("OnMouseWheel", function(_, delta) self:scrollTo(self.offset - (delta or 0) * 48) end)
end

function View:scrollTo(to)
    local sf = self.scroll
    if not sf then return end
    local okH, vh = WS.Quiet("friends GetHeight", sf.GetHeight, sf)
    vh = okH and WS.Num(vh) or 0
    self.offset = max(0, min(max(0, (self.height or 0) - vh), to))
    WS.Quiet("SetVerticalScroll", sf.SetVerticalScroll, sf, self.offset)
end

function View:build()
    if self.frame then return end
    self:buildFrame()
    local frame, W = self.frame, self.W
    self:buildBody()

    self.backBtn = K.Button(frame, "< Back", "ghost", { height = 26, onClick = function()
        local h = self.host
        if h and h.onBack then h.onBack()
        else FUI.Close(); WS.Palette.Open() end
    end })
    self.backBtn:SetWidth(64)
    self.backBtn:SetPoint("TOPLEFT", frame, "TOPLEFT", 12, -12)

    self.titleText = K.Text(frame, SIZE.body, C.text, "medium")
    self.titleText:SetPoint("LEFT", self.backBtn, "RIGHT", 10, 0)
    self.titleText:SetText("Find a friend")

    local div = K.Divider(frame)
    div:SetPoint("TOPLEFT", frame, "TOPLEFT", 12, -46)
    div:SetPoint("TOPRIGHT", frame, "TOPRIGHT", -12, -46)

    local card = CreateFrame("Frame", nil, self.body)
    card:SetSize(W - 24, 52)
    card.bg = K.Slice(card, "rr8", "BACKGROUND", 0)
    card.bg:SetVertexColor(1, 1, 1, A.soft)
    self.statusText = K.Text(card, SIZE.small, C.text, "regular", { wrap = true, width = W - 118 })
    self.statusText:SetPoint("LEFT", card, "LEFT", 12, 0)
    self.statusBtn = K.Button(card, "Cancel", "ghost", { height = 26, onClick = function() Friends.CancelOutgoing() end })
    self.statusBtn:SetWidth(64)
    self.statusBtn:SetPoint("RIGHT", card, "RIGHT", -10, 0)
    card:Hide()
    self.statusCard = card

    self.emptyText = K.Text(self.body, SIZE.body, C.text2, "regular", { wrap = true, width = W - 36 })
    self.emptyText:SetText("No online friends right now")
    self.emptyText:Hide()

    self.hintText = K.Text(self.body, SIZE.label, C.text2, "regular", { wrap = true, width = W - 36 })
    self.hintText:SetText("Tip: /transit friend <name> requests anyone on your realm.")
    self.hintText:Hide()

    -- once a second while shown, only the "Ns left" text of the request cards changes: update those
    -- FontStrings in place. The full Battle.net + WoW friend list is rebuilt on Friends events only
    -- (a new request, an expiry, an answer), never on this tick.
    local acc = 0
    frame:SetScript("OnUpdate", function(_, dt)
        acc = acc + (dt or 0)
        if acc < 1 then return end
        acc = 0
        if frame:IsShown() then self:tickRequests() end
    end)
end

function View:tickRequests()
    local t = now()
    for _, c in ipairs(self.reqCards) do
        if c:IsShown() and c.expiresAt then
            local left = max(0, floor(c.expiresAt - t + 0.5))
            if left ~= c.leftShown then
                c.leftShown = left
                c.sub:SetText("Share your current location? · " .. left .. "s left")
            end
        end
    end
end

-- 1. incoming requests -> the y below them
function View:placeRequests(y, nl)
    local inc = Friends.Incoming()
    if #inc == 0 then return y, nl end
    local t = now()
    nl = nl + 1; y = self:label(nl, "Location requests", y)
    for i, req in ipairs(inc) do
        local c = self.reqCards[i]
        if not c then c = self:makeReqCard(); self.reqCards[i] = c end
        c.reqId = req.id
        c.title:SetText(req.short .. " wants to find you")
        c.expiresAt = req.expiresAt or t
        c.leftShown = nil
        c:ClearAllPoints()
        c:SetPoint("TOPLEFT", self.body, "TOPLEFT", 12, y)
        c:Show()
        y = y - 96
    end
    self:tickRequests()
    return y - 4, nl
end

local function friendRowClick(self)
    if self.friend then Friends.Request(self.friend) end
end

-- 3. online friends -> the y below them
function View:placeFriends(y)
    local list = Friends.List()
    if #list == 0 then
        self.emptyText:ClearAllPoints()
        self.emptyText:SetPoint("TOPLEFT", self.body, "TOPLEFT", 18, y - 4)
        self.emptyText:Show()
        return y - 28
    end
    for i, f in ipairs(list) do
        local r = self.friendRows[i]
        if not r then
            r = K.Row(self.body, self.W - 12)
            r:SetScript("OnClick", friendRowClick)
            self.friendRows[i] = r
        end
        r.friend = f
        r:ClearAllPoints()
        r:SetPoint("TOPLEFT", self.body, "TOPLEFT", 6, y)
        K.SetIcon(r.icon, "locate")
        r.name:SetText(f.display)
        local sub = f.area ~= "" and f.area or (f.transport == "bnet" and "Battle.net" or "Online")
        r.sub:SetText(sub)
        r.right:SetText("Find")
        r:Show()
        y = y - ROW_H
    end
    return y
end

function View:refresh()
    local frame = self.frame
    for _, l in ipairs(self.labels) do l:Hide() end
    for _, c in ipairs(self.reqCards) do c:Hide() end
    for _, r in ipairs(self.friendRows) do r:Hide() end
    self.statusCard:Hide(); self.emptyText:Hide(); self.hintText:Hide()

    local y, nl = self:placeRequests(self.top, 0)

    -- 2. Outgoing status
    local out = Friends.Outgoing()
    if out and out.state ~= "located" then
        self.statusCard:ClearAllPoints()
        self.statusCard:SetPoint("TOPLEFT", self.body, "TOPLEFT", 12, y)
        self.statusText:SetText(out.message or "")
        self.statusBtn.text:SetText(out.state == "waiting" and "Cancel" or "Dismiss")
        self.statusCard:Show()
        y = y - 62
    end

    nl = nl + 1; y = self:label(nl, "Online friends", y)
    y = self:placeFriends(y) - 8
    self.hintText:ClearAllPoints()
    self.hintText:SetPoint("TOPLEFT", self.body, "TOPLEFT", 18, y)
    self.hintText:Show()
    y = y - 34

    local h = -y + 10
    if self.host then
        frame:SetHeight(h)
    else
        -- the window grows with its list up to a cap (480, or 78% of the screen), then the list scrolls
        local cap = MAX_FLOAT_H
        local okU, uh = WS.Quiet("UIParent GetHeight", UIParent.GetHeight, UIParent)
        uh = okU and WS.Num(uh)
        local fs = (WS.Num(frame.__uiScale) and frame.__uiScale > 0) and frame.__uiScale or 1
        if uh and uh > 200 then cap = min(cap, floor((uh / fs) * 0.78)) end
        self.height = h
        self.body:SetHeight(max(10, h))
        frame:SetHeight(min(h + HEAD_H + 8, cap))
        self:scrollTo(self.offset)
    end
    frame.__contentH = h
end

function FUI.Refresh()
    local v = surf:Sync()
    if v.frame then v:refresh() end
end

function FUI.Open()
    local v = surf:Sync()
    v:build()
    if WS.Palette and WS.Palette.IsShown and WS.Palette.IsShown() then WS.Palette.Close() end
    if WS.RouteSheet and WS.RouteSheet.IsShown and WS.RouteSheet.IsShown() then WS.RouteSheet.Close() end
    FUI.Refresh()
    local frame, host = v.frame, v.host
    if host then
        frame.__closing = nil; frame:SetAlpha(1); frame:Show()
        if host.onShow then host.onShow() end
    else
        if not frame:IsShown() or frame.__closing then
            K.Scale(frame)
            K.Place(frame, "friends", { "CENTER", UIParent, "CENTER", 0, 60 })
        end
        K.FadeIn(frame)
    end
end

function FUI.Close()
    local v = surf:Sync()
    local frame = v.frame
    if not frame then return end
    if v.host then frame.__closing = nil; frame:Hide(); return end
    K.FadeOut(frame)
end

-- React to Friends protocol events
Friends.On(function(ev, a)
    if ev == "located" and a then
        if FUI.IsShown() then FUI.Close() end
        WS.RouteSheet.PlanTo(a)
    elseif FUI.IsShown() then
        FUI.Refresh()
    end
end)

WS.UI.OpenFriends = function(arg)
    if arg and arg ~= "" then
        Friends.Request(arg)
    end
    FUI.Open()
end

-- For tests
function FUI.State()
    local inc, rows = {}, {}
    for _, r in ipairs(Friends.Incoming()) do inc[#inc + 1] = { id = r.id, short = r.short, transport = r.transport } end
    for _, r in ipairs(surf:View().friendRows) do if r:IsShown() then rows[#rows + 1] = r.name:GetText() end end
    local out = Friends.Outgoing()
    return {
        shown = FUI.IsShown(),
        incoming = inc,
        outgoing = out and { state = out.state, message = out.message, friend = out.friend and out.friend.name } or nil,
        friends = rows,
    }
end
