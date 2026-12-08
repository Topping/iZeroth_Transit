-------------------------------------------------------------------------------
--  Transit UI/Gallery.lua - /transit ui: every icon and kit component on one
--  panel, plus the palette, route sheet and pill with a canned plan, so the
--  look can be judged from one screenshot.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local G = {}
WS.Gallery = G
local K, State = WS.Kit, WS.State
local C, SIZE = K.C, K.SIZE

local frame

-- Orgrimmar to Tarren Mill: by the Undercity zeppelin (10:56) or via Grom'gol (14:27)
function G.CannedView()
    local t0 = State.Now()
    local og = { name = "Orgrimmar (zeppelin to Undercity)", map = 1, x = 1320, y = -4650 }
    local uc = { name = "Undercity (zeppelin to Orgrimmar)", map = 0, x = 2060, y = 290 }
    local ucfp = { name = "Undercity, Tirisfal", map = 0, x = 1570, y = 270 }
    local tm = { name = "Tarren Mill, Hillsbrad", map = 0, x = -10, y = -860 }
    local gg = { name = "Grom'gol (zeppelin to Orgrimmar)", map = 0, x = -12400, y = 210 }
    local best = { seconds = 656, arrive = t0 + 656, legs = {
        { mode = "walk", from = { name = "You", map = 1, x = 1500, y = -4400 }, to = og, depart = t0, arrive = t0 + 112, yards = 781 },
        { mode = "zeppelin", from = og, to = uc, depart = t0 + 112, wait = 102, arrive = t0 + 424, vessel = "The Thundercaller" },
        { mode = "walk", from = uc, to = ucfp, depart = t0 + 424, arrive = t0 + 470, yards = 210 },
        { mode = "fly", from = ucfp, to = tm, depart = t0 + 470, arrive = t0 + 656, via = {} } } }
    local alt = { seconds = 867, arrive = t0 + 867, banned = { "route@OG_UC" }, legs = {
        { mode = "walk", from = { name = "You", map = 1, x = 1500, y = -4400 }, to = og, depart = t0, arrive = t0 + 40, yards = 140 },
        { mode = "zeppelin", from = og, to = gg, depart = t0 + 40, wait = 60, estimatedWait = true, arrive = t0 + 340 },
        { mode = "fly", from = gg, to = tm, depart = t0 + 340, arrive = t0 + 867, via = { "Kargath" } } } }
    return { title = "Tarren Mill", res = { best = best, alternatives = { alt } }, sel = 1, t0 = t0 }
end

local function build()
    frame = CreateFrame("Frame", "TransitGallery", UIParent)
    frame:SetFrameStrata("DIALOG")
    frame:SetSize(520, 600)
    frame:SetPoint("TOPLEFT", UIParent, "TOPLEFT", 16, -40)
    frame:EnableMouse(true)
    K.Panel(frame)
    frame.__anchor = { "TOPLEFT", UIParent, "TOPLEFT", 16, -40 }
    local t = K.Text(frame, SIZE.headline, C.text, "medium"); t:SetPoint("TOPLEFT", 20, -18); t:SetText("Transit components")
    local close = K.Button(frame, nil, "ghost", { icon = "close", height = 24, onClick = function() G.Toggle() end })
    close:SetWidth(24); close:SetPoint("TOPRIGHT", -14, -14)
    local function lab(s, y) local l = K.Text(frame, SIZE.label, C.text2, "medium"); l:SetPoint("TOPLEFT", 20, y); l:SetText(s) end
    lab("Icons", -56)
    for i, name in ipairs(K.ICONS) do
        local col, row = (i - 1) % 10, math.floor((i - 1) / 10)
        local ic = K.Icon(frame, name, 20, i % 3 == 0 and C.teal or C.text)
        ic:SetPoint("TOPLEFT", 20 + col * 48, -76 - row * 35)
        local n = K.Text(frame, 9, C.text2, "regular", { width = 46 }); n:SetPoint("TOP", ic, "BOTTOM", 0, -2); n:SetText(name)
    end
    lab("Type", -220)
    local y = -236
    for _, s in ipairs({ { SIZE.headline, "10:56 headline", "medium" }, { SIZE.input, "Search input 15", "regular" }, { SIZE.body, "Body 13 primary", "medium" },
        { SIZE.small, "Secondary 12", "regular" }, { SIZE.label, "Section label 11", "medium" } }) do
        local f = K.Text(frame, s[1], s[1] == SIZE.small and C.text2 or C.text, s[3]); f:SetPoint("TOPLEFT", 20, y); f:SetText(s[2]); y = y - s[1] - 8
    end
    lab("Controls", -350)
    local c1 = K.Chip(frame, "Zeppelin · 10:56"); c1:SetPoint("TOPLEFT", 20, -370); c1:SetSelected(true)
    local c2 = K.Chip(frame, "Via Grom'gol · 14:27"); c2:SetPoint("LEFT", c1, "RIGHT", 6, 0)
    local c3 = K.Chip(frame, "Home · Orgrimmar", { icon = "home" }); c3:SetPoint("LEFT", c2, "RIGHT", 6, 0)
    local b1 = K.Button(frame, "Start", "primary"); b1:SetSize(200, 36); b1:SetPoint("TOPLEFT", 20, -408)
    local b2 = K.Button(frame, "Stop navigation", "ghost"); b2:SetSize(150, 36); b2:SetPoint("LEFT", b1, "RIGHT", 8, 0)
    local b3 = K.Button(frame, nil, "ghost", { icon = "settings" }); b3:SetSize(36, 36); b3:SetPoint("LEFT", b2, "RIGHT", 8, 0)
    local on, off = true, false
    local t1 = K.Toggle(frame, "Use hearthstone", function() return on end, function(v) on = v end, 220); t1:SetPoint("TOPLEFT", 20, -454)
    local t2 = K.Toggle(frame, "Use class teleports", function() return off end, function(v) off = v end, 220); t2:SetPoint("TOPLEFT", 20, -486)
    local ring = K.Ring(frame, 34); ring:SetPoint("TOPLEFT", 270, -454); ring:SetCountdown(42, 64)
    local row = K.Row(frame, 480); row:SetPoint("TOPLEFT", 14, -530)
    row.name:SetText("Gadgetzan"); row.sub:SetText("Tanaris · Flight master"); row.right:SetText("10:56"); K.SetIcon(row.icon, "feather"); row:SetSelected(true)
end

function G.Toggle()
    if frame and frame:IsShown() then
        frame:Hide()
        WS.Palette.Close(); WS.RouteSheet.Close(); WS.Pill.Hide()
        return
    end
    if not frame then build() end
    K.FadeIn(frame)
    local v = G.CannedView()
    WS.Palette.Demo("TOPLEFT", frame, "TOPRIGHT", 20, 0, "gadg", { fp40 = 656, fp39 = 700 })
    WS.RouteSheet.Demo(v, "TOPLEFT", frame, "TOPRIGHT", 460, 0)
    WS.Pill.Demo(v, "TOPLEFT", frame, "TOPRIGHT", 20, -330)
end
WS.UI.ToggleGallery = G.Toggle
