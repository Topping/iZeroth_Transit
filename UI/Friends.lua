-------------------------------------------------------------------------------
--  Transit UI/Friends.lua - "Find a friend" picker and incoming location
--  request prompt. Dual-context (floating panel or hosted inside the iZeroth
--  phone's Transit app), matching UI/Palette.lua and UI/RouteSheet.lua.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local FUI = {}
WS.FriendsUI = FUI

local K, Friends = WS.Kit, WS.Friends
local C, A, SIZE = K.C, K.A, K.SIZE
local floor, max = math.floor, math.max

local W, ROW_H = 360, 44
local frame, titleText, backBtn, closeBtn, statusCard, statusText, statusBtn, emptyText, hintText
local reqCards, friendRows, labels = {}, {}, {}

local floating = { W = W, reqCards = reqCards, friendRows = friendRows, labels = labels }
local hosted = nil
local cx = floating

local function now() return GetTime and GetTime() or 0 end

local function swap(to)
    if to == cx then return end
    cx.frame, cx.titleText, cx.backBtn, cx.closeBtn = frame, titleText, backBtn, closeBtn
    cx.statusCard, cx.statusText, cx.statusBtn, cx.emptyText, cx.hintText = statusCard, statusText, statusBtn, emptyText, hintText
    cx = to
    frame, titleText, backBtn, closeBtn = to.frame, to.titleText, to.backBtn, to.closeBtn
    statusCard, statusText, statusBtn, emptyText, hintText = to.statusCard, to.statusText, to.statusBtn, to.emptyText, to.hintText
    reqCards, friendRows, labels, W = to.reqCards, to.friendRows, to.labels, to.W
end

local function sync()
    local want = (hosted and hosted.host.active()) and hosted or floating
    if want ~= cx then
        if frame and frame:IsShown() then frame:Hide() end
        swap(want)
    end
end

function FUI.Host(host)
    if not host then if cx == hosted then swap(floating) end; hosted = nil; return end
    if hosted then hosted.host = host; return end
    hosted = { W = host.width, reqCards = {}, friendRows = {}, labels = {}, host = host }
end
function FUI.Hosted() return cx.host ~= nil end
FUI.Sync = sync
function FUI.ContentHeight() return frame and frame.__contentH or 0 end
function FUI.IsShown() sync(); return frame and frame:IsShown() and not frame.__closing or false end

local function label(i, text, y)
    local l = labels[i]
    if not l then l = K.Text(frame, SIZE.label, C.text2, "medium"); labels[i] = l end
    l:ClearAllPoints()
    l:SetPoint("TOPLEFT", frame, "TOPLEFT", 16, y)
    l:SetText(text)
    l:Show()
    return y - 20
end

local function makeReqCard()
    local c = CreateFrame("Frame", nil, frame)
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

local function build()
    if frame then return end
    local my = cx
    local host = my.host
    if host then
        frame = CreateFrame("Frame", nil, host.parent)
        frame:SetSize(W, 200)
        frame:SetPoint("TOPLEFT", host.parent, "TOPLEFT", 0, 0)
        frame:EnableMouse(true)
    else
        frame = CreateFrame("Frame", "TransitFriendsFrame", UIParent)
        frame:SetSize(W, 240)
        K.Panel(frame)
        frame:SetFrameStrata("DIALOG")
        frame:EnableMouse(true)
        K.Place(frame, "friends", { "CENTER", UIParent, "CENTER", 0, 60 })
        K.Draggable(frame, "friends")
        table.insert(UISpecialFrames, "TransitFriendsFrame")
        closeBtn = K.Button(frame, nil, "ghost", { icon = "close", height = 26, onClick = function() FUI.Close() end })
        closeBtn:SetWidth(26)
        closeBtn:SetPoint("TOPRIGHT", frame, "TOPRIGHT", -12, -12)
    end
    frame:Hide()

    backBtn = K.Button(frame, "< Back", "ghost", { height = 26, onClick = function()
        if my.host and my.host.onBack then my.host.onBack()
        else FUI.Close(); WS.Palette.Open() end
    end })
    backBtn:SetWidth(64)
    backBtn:SetPoint("TOPLEFT", frame, "TOPLEFT", 12, -12)

    titleText = K.Text(frame, SIZE.body, C.text, "medium")
    titleText:SetPoint("LEFT", backBtn, "RIGHT", 10, 0)
    titleText:SetText("Find a friend")

    local div = K.Divider(frame)
    div:SetPoint("TOPLEFT", frame, "TOPLEFT", 12, -46)
    div:SetPoint("TOPRIGHT", frame, "TOPRIGHT", -12, -46)

    statusCard = CreateFrame("Frame", nil, frame)
    statusCard:SetSize(W - 24, 52)
    statusCard.bg = K.Slice(statusCard, "rr8", "BACKGROUND", 0)
    statusCard.bg:SetVertexColor(1, 1, 1, A.soft)
    statusText = K.Text(statusCard, SIZE.small, C.text, "regular", { wrap = true, width = W - 110 })
    statusText:SetPoint("LEFT", statusCard, "LEFT", 12, 0)
    statusBtn = K.Button(statusCard, "Cancel", "ghost", { height = 26, onClick = function() Friends.CancelOutgoing() end })
    statusBtn:SetWidth(64)
    statusBtn:SetPoint("RIGHT", statusCard, "RIGHT", -10, 0)
    statusCard:Hide()

    emptyText = K.Text(frame, SIZE.body, C.text2, "regular", { wrap = true, width = W - 36 })
    emptyText:SetText("No online friends right now")
    emptyText:Hide()

    hintText = K.Text(frame, SIZE.label, C.text2, "regular", { wrap = true, width = W - 36 })
    hintText:SetText("Tip: /transit friend <name> requests anyone on your realm.")
    hintText:Hide()

    local acc = 0
    frame:SetScript("OnUpdate", function(_, dt)
        acc = acc + (dt or 0)
        if acc < 1 then return end
        acc = 0
        if FUI.IsShown() and #Friends.Incoming() > 0 then FUI.Refresh() end
    end)
end

function FUI.Refresh()
    sync()
    if not frame then return end
    for _, l in ipairs(labels) do l:Hide() end
    for _, c in ipairs(reqCards) do c:Hide() end
    for _, r in ipairs(friendRows) do r:Hide() end
    statusCard:Hide(); emptyText:Hide(); hintText:Hide()

    local y, nl, t = -56, 0, now()

    -- 1. Incoming requests
    local inc = Friends.Incoming()
    if #inc > 0 then
        nl = nl + 1; y = label(nl, "Location requests", y)
        for i, req in ipairs(inc) do
            local c = reqCards[i]
            if not c then c = makeReqCard(); reqCards[i] = c end
            c.reqId = req.id
            c.title:SetText(req.short .. " wants to find you")
            local left = max(0, floor((req.expiresAt or t) - t + 0.5))
            c.sub:SetText("Share your current location? · " .. left .. "s left")
            c:ClearAllPoints()
            c:SetPoint("TOPLEFT", frame, "TOPLEFT", 12, y)
            c:Show()
            y = y - 96
        end
        y = y - 4
    end

    -- 2. Outgoing status
    local out = Friends.Outgoing()
    if out and out.state ~= "located" then
        statusCard:ClearAllPoints()
        statusCard:SetPoint("TOPLEFT", frame, "TOPLEFT", 12, y)
        statusText:SetText(out.message or "")
        statusBtn.text:SetText(out.state == "waiting" and "Cancel" or "Dismiss")
        statusCard:Show()
        y = y - 62
    end

    -- 3. Online friends
    nl = nl + 1; y = label(nl, "Online friends", y)
    local list = Friends.List()
    if #list == 0 then
        emptyText:ClearAllPoints()
        emptyText:SetPoint("TOPLEFT", frame, "TOPLEFT", 18, y - 4)
        emptyText:Show()
        y = y - 28
    else
        for i, f in ipairs(list) do
            local r = friendRows[i]
            if not r then r = K.Row(frame, W - 12); friendRows[i] = r end
            local friend = f
            r:ClearAllPoints()
            r:SetPoint("TOPLEFT", frame, "TOPLEFT", 6, y)
            K.SetIcon(r.icon, "locate")
            r.name:SetText(friend.display)
            local sub = friend.area ~= "" and friend.area or (friend.transport == "bnet" and "Battle.net" or "Online")
            r.sub:SetText(sub)
            r.right:SetText("Find")
            r:SetScript("OnClick", function() Friends.Request(friend) end)
            r:Show()
            y = y - ROW_H
        end
    end

    y = y - 8
    hintText:ClearAllPoints()
    hintText:SetPoint("TOPLEFT", frame, "TOPLEFT", 18, y)
    hintText:Show()
    y = y - 34

    frame:SetHeight(-y + 10)
    frame.__contentH = -y + 10
end

function FUI.Open()
    sync(); build()
    if WS.Palette and WS.Palette.IsShown and WS.Palette.IsShown() then WS.Palette.Close() end
    if WS.RouteSheet and WS.RouteSheet.IsShown and WS.RouteSheet.IsShown() then WS.RouteSheet.Close() end
    FUI.Refresh()
    if cx.host then
        frame.__closing = nil; frame:SetAlpha(1); frame:Show()
        if cx.host.onShow then cx.host.onShow() end
    else
        K.FadeIn(frame)
    end
end

function FUI.Close()
    sync()
    if not frame then return end
    if cx.host then frame.__closing = nil; frame:Hide(); return end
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
    for _, r in ipairs(friendRows) do if r:IsShown() then rows[#rows + 1] = r.name:GetText() end end
    local out = Friends.Outgoing()
    return {
        shown = FUI.IsShown(),
        incoming = inc,
        outgoing = out and { state = out.state, message = out.message, friend = out.friend and out.friend.name } or nil,
        friends = rows,
    }
end
