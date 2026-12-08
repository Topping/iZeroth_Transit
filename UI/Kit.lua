-------------------------------------------------------------------------------
--  Transit UI/Kit.lua - theme tokens and widgets for the interface.
--  Every surface is drawn from the white masks in Transit's own Media
--  (Interface\AddOns\iZeroth_Transit\Media, tools/build-media.js),
--  tinted here; no Blizzard templates. One place for colours, radii, sizes,
--  fonts and motion. Motion is a tiny tween (alpha, offsets, glides) run by
--  one OnUpdate; nothing here is secure, so all of it is safe in combat.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local K = {}
WS.Kit = K
WS.UI = WS.UI or {}

local floor, max, min = math.floor, math.max, math.min
local Quiet = WS.Quiet

-------------------------------------------------------------------------------
--  Tokens
-------------------------------------------------------------------------------
local function hex(s) return { tonumber(string.sub(s, 1, 2), 16) / 255, tonumber(string.sub(s, 3, 4), 16) / 255, tonumber(string.sub(s, 5, 6), 16) / 255 } end
K.MEDIA = "Interface\\AddOns\\iZeroth_Transit\\Media\\"
K.WHITE = "Interface\\Buttons\\WHITE8X8"
K.C = {
    panel = hex("171B21"), text = hex("E9ECEF"), text2 = hex("8B939E"), teal = hex("5DCAA5"), onTeal = hex("04342C"),
    amber = hex("EF9F27"), white = { 1, 1, 1 }, black = { 0, 0, 0 },
}
K.A = { panel = 0.96, border = 0.10, soft = 0.06, hover = 0.10, selected = 0.16, divider = 0.07, shadow = 0.55 }
K.R = { panel = 14, row = 8 }
K.SIZE = { headline = 22, input = 15, body = 13, small = 12, label = 11 }
K.MOTION = { inDur = 0.18, outDur = 0.12, rise = 8, glide = 0.09, hover = 0.08 }
-- Fonts: Inter Regular/Medium ship in Transit's own Media\Fonts; TransitDB.font = "builtin" or "friz" picks a
-- built-in face instead (see README). A font that fails to load falls back to the built-in one.
K.FONTS = {
    builtin = { regular = "Fonts\\ARIALN.TTF", medium = "Fonts\\ARIALN.TTF", scale = 1.08 },
    friz = { regular = "Fonts\\FRIZQT__.TTF", medium = "Fonts\\FRIZQT__.TTF", scale = 0.94 },
    inter = { regular = K.MEDIA .. "Fonts\\Inter-Regular.ttf", medium = K.MEDIA .. "Fonts\\Inter-Medium.ttf", scale = 1 },
}
K.FONT = "inter"      -- Inter 4.1 (SIL Open Font License, Media\Fonts\LICENSE.txt); TransitDB.font = "builtin" switches back
-- 9-slice textures: name -> { texture size, slice margin } (1 texel = 1 UI unit)
K.SLICE = { rr14 = { 64, 16 }, rr14b = { 64, 16 }, rr8 = { 32, 10 }, rr8b = { 32, 10 }, shadow = { 128, 56 } }
K.SHADOW_OUTSET = 40
K.ICONS = { "search", "pin", "inn", "home", "walk", "mount", "flight", "boat", "zeppelin", "tram", "portal", "hearth", "teleport",
    "clock", "chevron-down", "chevron-up", "close", "settings", "feather", "spirit", "coins", "gavel", "book", "anvil", "castle", "check",
    "route", "board", "map", "locate", "plus", "minus", "stop", "mail", "arrow", "star", "star-fill", "chevron-left" }   -- exactly the i-*.tga in Media (tools/build-media.js)
K.used = {}       -- every media name requested (the tests check each exists)

local function db() return (type(TransitDB) == "table") and TransitDB or {} end
local function uidb()
    local d = WS.State and WS.State.DB() or db()
    if type(d.ui) ~= "table" then d.ui = {} end
    return d.ui
end
K.DB = uidb

function K.Media(name) K.used[name] = true; return K.MEDIA .. name end
function K.Rgb(c) return c[1], c[2], c[3] end
function K.Mix(a, b, t) return { a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, a[3] + (b[3] - a[3]) * t } end
function K.Hex(c) return string.format("|cff%02x%02x%02x", floor(c[1] * 255 + 0.5), floor(c[2] * 255 + 0.5), floor(c[3] * 255 + 0.5)) end

-- m:ss, h:mm:ss (no leading zero): "1:52", "10:56", "1:02:03"
function K.Dur(s)
    s = floor(max(0, WS.Num(s) or 0) + 0.5)
    local h, m, se = floor(s / 3600), floor((s % 3600) / 60), s % 60
    if h > 0 then return string.format("%d:%02d:%02d", h, m, se) end
    return string.format("%d:%02d", m, se)
end

-------------------------------------------------------------------------------
--  Pixels
-------------------------------------------------------------------------------
-- one physical pixel in UIParent units
function K.Pixel()
    local _, ph = select(2, Quiet("GetPhysicalScreenSize", GetPhysicalScreenSize))
    ph = WS.Num(ph)
    local okS, scale = Quiet("UIParent GetEffectiveScale", UIParent.GetEffectiveScale, UIParent)
    scale = okS and WS.Num(scale) or 1
    if not ph or ph <= 0 or scale <= 0 then return 1 end
    return 768 / ph / scale
end
function K.Snap(v) local p = K.Pixel(); return floor(v / p + 0.5) * p end

-------------------------------------------------------------------------------
--  Fonts and text
-------------------------------------------------------------------------------
function K.SetFont(fs, size, weight)
    local set = K.FONTS[db().font or K.FONT] or K.FONTS.builtin
    local path = set[weight == "medium" and "medium" or "regular"]
    local px = floor(size * (set.scale or 1) + 0.5)
    local ok, res = pcall(fs.SetFont, fs, path, px, "")
    if not ok or res == false or not fs:GetFont() then
        local b = K.FONTS.builtin
        ok, res = pcall(fs.SetFont, fs, b.regular, floor(size * b.scale + 0.5), "")
        if not ok or res == false or not fs:GetFont() then
            ok, res = pcall(fs.SetFont, fs, STANDARD_TEXT_FONT or "Fonts\\FRIZQT__.TTF", size, "")
            if (not ok or res == false or not fs:GetFont()) and GameFontHighlight then fs:SetFontObject(GameFontHighlight) end
        end
    end
end

-- opts: layer, justify, wrap, width
function K.Text(parent, size, color, weight, opts)
    opts = opts or {}
    local fs = parent:CreateFontString(nil, opts.layer or "OVERLAY")
    K.SetFont(fs, size, weight)
    color = color or K.C.text
    fs:SetTextColor(color[1], color[2], color[3], opts.alpha or 1)
    fs:SetJustifyH(opts.justify or "LEFT")
    fs:SetJustifyV("MIDDLE")
    fs:SetWordWrap(opts.wrap and true or false)
    if not opts.wrap then Quiet("SetMaxLines", fs.SetMaxLines, fs, 1) end
    if opts.width then fs:SetWidth(opts.width) end
    fs:SetShadowOffset(0, 0)
    return fs
end
function K.Color(fs, c, a) fs:SetTextColor(c[1], c[2], c[3], a or 1) end
-- string width with a fallback for clients/mocks that return nothing or secret values
function K.TextWidth(fs, size)
    local ok, w = pcall(fs.GetStringWidth, fs)
    w = ok and WS.Num(w)
    if w and w > 0 then return w end
    local okT, txt = pcall(fs.GetText, fs)
    local len = (okT and type(txt) == "string" and not WS.IsSecret(txt)) and #txt or 0
    return len * (WS.Num(size) or 12) * 0.5
end

-------------------------------------------------------------------------------
--  Textures
-------------------------------------------------------------------------------
local function smooth(t)
    Quiet("SetSnapToPixelGrid", t.SetSnapToPixelGrid, t, false)
    Quiet("SetTexelSnappingBias", t.SetTexelSnappingBias, t, 0)
end
function K.Tex(parent, name, layer, sub)
    local t = parent:CreateTexture(nil, layer or "ARTWORK", nil, sub or 0)
    t:SetTexture(K.Media(name))
    smooth(t)
    return t
end
function K.Solid(parent, layer, c, a, sub)
    local t = parent:CreateTexture(nil, layer or "ARTWORK", nil, sub or 0)
    t:SetTexture(K.WHITE)
    c = c or K.C.white
    t:SetVertexColor(c[1], c[2], c[3], a or 1)
    return t
end
function K.Icon(parent, name, size, color, alpha, layer)
    local t = K.Tex(parent, "i-" .. name, layer or "OVERLAY", 1)
    t:SetSize(size or 16, size or 16)
    color = color or K.C.text2
    t:SetVertexColor(color[1], color[2], color[3], alpha or 1)
    return t
end
function K.SetIcon(t, name) t:SetTexture(K.Media("i-" .. name)) end
function K.Tint(obj, c, a) if obj then obj:SetVertexColor(c[1], c[2], c[3], a or 1) end end

-- A group of textures that act as one (a 9-slice or a pill).
local Group = {}
Group.__index = Group
function Group:SetVertexColor(r, g, b, a) for i = 1, #self do self[i]:SetVertexColor(r, g, b, a) end; self.c = { r, g, b, a } end
function Group:SetAlpha(a) for i = 1, #self do self[i]:SetAlpha(a) end end
function Group:SetShown(v) for i = 1, #self do self[i]:SetShown(v) end end
function Group:Show() self:SetShown(true) end
function Group:Hide() self:SetShown(false) end

local PIECES = { { 0, "f", 0, "f" }, { "f", "g", 0, "f" }, { "g", 1, 0, "f" }, { 0, "f", "f", "g" }, { "f", "g", "f", "g" },
    { "g", 1, "f", "g" }, { 0, "f", "g", 1 }, { "f", "g", "g", 1 }, { "g", 1, "g", 1 } }

-- 9-slice box covering rel (default parent), grown by outset. kind: rr14, rr14b, rr8, rr8b, shadow.
-- Texture:SetTextureSliceMargins (documented on this client) unless TransitDB.ui.slices == "manual";
-- otherwise nine textures with SetTexCoord.
function K.Slice(parent, kind, layer, sub, outset, rel)
    local spec = K.SLICE[kind]
    local size, m = spec[1], spec[2]
    local o = outset or 0
    rel = rel or parent
    layer, sub = layer or "BACKGROUND", sub or 0
    local box = setmetatable({}, Group)
    local path = K.Media(kind)
    local t = parent:CreateTexture(nil, layer, nil, sub)
    if uidb().slices ~= "manual" and t.SetTextureSliceMargins then
        t:SetTexture(path)
        smooth(t)
        if Quiet("SetTextureSliceMargins", t.SetTextureSliceMargins, t, m, m, m, m) then
            t:SetPoint("TOPLEFT", rel, "TOPLEFT", -o, o)
            t:SetPoint("BOTTOMRIGHT", rel, "BOTTOMRIGHT", o, -o)
            box[1] = t
            return box
        end
    end
    local f, g = m / size, 1 - m / size
    local function v(x) if x == "f" then return f elseif x == "g" then return g end return x end
    local border = string.sub(kind, -1) == "b"
    local p = {}
    for i = 1, 9 do
        local piece = (i == 1) and t or parent:CreateTexture(nil, layer, nil, sub)
        piece:SetTexture(path)
        smooth(piece)
        local c = PIECES[i]
        piece:SetTexCoord(v(c[1]), v(c[2]), v(c[3]), v(c[4]))
        p[i] = piece
    end
    for _, i in ipairs({ 1, 3, 7, 9 }) do p[i]:SetSize(m, m) end
    p[1]:SetPoint("TOPLEFT", rel, "TOPLEFT", -o, o)
    p[3]:SetPoint("TOPRIGHT", rel, "TOPRIGHT", o, o)
    p[7]:SetPoint("BOTTOMLEFT", rel, "BOTTOMLEFT", -o, -o)
    p[9]:SetPoint("BOTTOMRIGHT", rel, "BOTTOMRIGHT", o, -o)
    p[2]:SetPoint("TOPLEFT", p[1], "TOPRIGHT"); p[2]:SetPoint("BOTTOMRIGHT", p[3], "BOTTOMLEFT")
    p[8]:SetPoint("TOPLEFT", p[7], "TOPRIGHT"); p[8]:SetPoint("BOTTOMRIGHT", p[9], "BOTTOMLEFT")
    p[4]:SetPoint("TOPLEFT", p[1], "BOTTOMLEFT"); p[4]:SetPoint("BOTTOMRIGHT", p[7], "TOPRIGHT")
    p[6]:SetPoint("TOPLEFT", p[3], "BOTTOMLEFT"); p[6]:SetPoint("BOTTOMRIGHT", p[9], "TOPRIGHT")
    p[5]:SetPoint("TOPLEFT", p[1], "BOTTOMRIGHT"); p[5]:SetPoint("BOTTOMRIGHT", p[9], "TOPLEFT")
    if border then p[5]:Hide() end
    for i = 1, 9 do if not (border and i == 5) then box[#box + 1] = p[i] end end
    return box
end

-- Full pill (two half circles and a middle) covering rel, inset by `inset`; height = rel's height - 2 * inset.
function K.PillShape(parent, height, layer, sub, rel, inset)
    rel, inset = rel or parent, inset or 0
    layer, sub = layer or "BACKGROUND", sub or 0
    local h = height - 2 * inset
    local a, b, mid = K.Tex(parent, "circle", layer, sub), K.Tex(parent, "circle", layer, sub), K.Solid(parent, layer, nil, 1, sub)
    a:SetTexCoord(0, 0.5, 0, 1); b:SetTexCoord(0.5, 1, 0, 1)
    a:SetWidth(h / 2); b:SetWidth(h / 2)
    a:SetPoint("TOPLEFT", rel, "TOPLEFT", inset, -inset); a:SetPoint("BOTTOMLEFT", rel, "BOTTOMLEFT", inset, inset)
    b:SetPoint("TOPRIGHT", rel, "TOPRIGHT", -inset, -inset); b:SetPoint("BOTTOMRIGHT", rel, "BOTTOMRIGHT", -inset, inset)
    mid:SetPoint("TOPLEFT", a, "TOPRIGHT"); mid:SetPoint("BOTTOMRIGHT", b, "BOTTOMLEFT")
    return setmetatable({ a, b, mid }, Group)
end

-- Floating panel: soft shadow, fill and hairline border (radius 14), or a pill (opts.pill = height).
function K.Panel(frame, opts)
    opts = opts or {}
    local C, A = K.C, K.A
    local bg = {}
    -- the shadow's rectangle sits 2 px inside the panel and 4 px lower (a drop shadow)
    local sh = CreateFrame("Frame", nil, frame)
    sh:SetPoint("TOPLEFT", frame, "TOPLEFT", 0, -4)
    sh:SetPoint("BOTTOMRIGHT", frame, "BOTTOMRIGHT", 0, -4)
    bg.shadow = K.Slice(frame, "shadow", "BACKGROUND", -8, K.SHADOW_OUTSET - 2, sh)
    bg.shadow:SetVertexColor(0, 0, 0, opts.shadow or A.shadow)
    if opts.pill then
        local edge = K.Mix(C.panel, C.white, A.border)
        bg.border = K.PillShape(frame, opts.pill, "BACKGROUND", -6)
        bg.border:SetVertexColor(edge[1], edge[2], edge[3], A.panel)
        bg.fill = K.PillShape(frame, opts.pill, "BACKGROUND", -5, frame, 1)
        bg.fill:SetVertexColor(C.panel[1], C.panel[2], C.panel[3], 1)
    else
        bg.fill = K.Slice(frame, "rr14", "BACKGROUND", -6)
        bg.fill:SetVertexColor(C.panel[1], C.panel[2], C.panel[3], A.panel)
        bg.border = K.Slice(frame, "rr14b", "BACKGROUND", -5)
        bg.border:SetVertexColor(1, 1, 1, A.border)
        local okP, par = pcall(frame.GetParent, frame)
        if not okP or par == nil or par == UIParent then
            Quiet("SetToplevel", frame.SetToplevel, frame, true)
        end
    end
    frame.bg = bg
    return frame
end

function K.Divider(parent, layer)
    local t = K.Solid(parent, layer or "ARTWORK", K.C.white, K.A.divider)
    t:SetHeight(1)
    return t
end

-------------------------------------------------------------------------------
--  Tween: one driver, ease-out cubic. K.Tween(obj, key, from, to, dur, apply, done)
--  The driver frame is shown only while a tween runs. Tweens started while the
--  driver walks the table (from apply()) wait in `pending` and are merged after
--  the walk; done() callbacks run after the walk too, so a chained K.Tween never
--  inserts into a table that pairs() is traversing (undefined in Lua 5.1).
-------------------------------------------------------------------------------
local tweens = {}          -- [obj] = { [key] = { from, to, t0, dur, apply, done } }
local pending = {}         -- same shape: tweens started during the driver's walk
local finished = {}        -- scratch: done() callbacks to run once the walk ends
local walking = false
local driver = CreateFrame("Frame")
driver:Hide()
local function easeOut(p) local q = 1 - p; return 1 - q * q * q end
local function nowT() return GetTime and GetTime() or 0 end
local function find(obj, key)
    local p = pending[obj] and pending[obj][key]
    if p then return p end
    return tweens[obj] and tweens[obj][key]
end
local function unset(obj, key)
    if pending[obj] then pending[obj][key] = nil; if next(pending[obj]) == nil then pending[obj] = nil end end
    local byObj = tweens[obj]
    if byObj then
        byObj[key] = nil                                -- clearing an existing key is safe during pairs()
        if not walking and next(byObj) == nil then tweens[obj] = nil end
    end
end
function K.Tween(obj, key, from, to, dur, apply, done)
    local old = find(obj, key)
    if from == nil then from = old and old.value or to end
    if not dur or dur <= 0 then
        unset(obj, key)
        apply(to)
        if done then done() end
        return
    end
    local tw = { from = from, to = to, t0 = nowT(), dur = dur, apply = apply, done = done, value = from }
    if walking then
        if tweens[obj] and tweens[obj][key] then tweens[obj][key] = nil end
        local p = pending[obj]
        if not p then p = {}; pending[obj] = p end
        p[key] = tw
    else
        local byObj = tweens[obj]
        if not byObj then byObj = {}; tweens[obj] = byObj end
        byObj[key] = tw
        driver:Show()
    end
    apply(from)
end
function K.StopTween(obj, key) unset(obj, key) end
function K.TweenValue(obj, key) local t = find(obj, key); return t and t.value end
local function report(err)
    local h = type(geterrorhandler) == "function" and geterrorhandler()
    if type(h) == "function" then pcall(h, err) end
end
driver:SetScript("OnUpdate", function()
    if not driver:IsShown() then return end
    local t = nowT()
    local n = 0
    walking = true
    for obj, byObj in pairs(tweens) do
        for key, tw in pairs(byObj) do
            local p = (t - tw.t0) / tw.dur
            if p >= 1 then
                byObj[key] = nil
                tw.value = tw.to
                tw.apply(tw.to)
                if tw.done then n = n + 1; finished[n] = tw.done end
            else
                tw.value = tw.from + (tw.to - tw.from) * easeOut(p)
                tw.apply(tw.value)
            end
        end
    end
    walking = false
    -- drop emptied objects (collected first: no removal-while-walking either)
    local empty
    for obj, byObj in pairs(tweens) do
        if next(byObj) == nil then empty = empty or {}; empty[#empty + 1] = obj end
    end
    if empty then for i = 1, #empty do tweens[empty[i]] = nil end end
    -- merge tweens started during the walk
    if next(pending) ~= nil then
        local moved = pending
        pending = {}
        for obj, keys in pairs(moved) do
            local byObj = tweens[obj]
            if not byObj then byObj = {}; tweens[obj] = byObj end
            for key, tw in pairs(keys) do byObj[key] = tw end
        end
    end
    -- completion callbacks last; any K.Tween they start goes straight into `tweens`
    for i = 1, n do
        local fn = finished[i]
        finished[i] = nil
        local ok, err = pcall(fn)
        if not ok then report(err) end
    end
    if next(tweens) == nil then driver:Hide() end
end)

-------------------------------------------------------------------------------
--  Placement: saved UIParent-relative TOPLEFT offsets, clamped to the screen
-------------------------------------------------------------------------------
local function anchorTo(frame, a, dy)
    frame:ClearAllPoints()
    frame:SetPoint(a[1], a[2] or UIParent, a[3] or a[1], a[4] or 0, (a[5] or 0) + (dy or 0))
end
local function frameScale(frame)
    local ok, s = pcall(frame.GetScale, frame)
    s = ok and WS.Num(s) or 1
    return s > 0 and s or 1
end
-- default = { point, relativeFrame, relativePoint, x, y }
function K.Place(frame, key, default)
    if key then
        frame.__posKey = key
        frame.__defaultAnchor = default
    end
    local p = key and uidb().pos and uidb().pos[key]
    local a = default
    if p and WS.Num(p.x) and WS.Num(p.y) then
        local okUW, uw = pcall(UIParent.GetWidth, UIParent)
        local okUH, uh = pcall(UIParent.GetHeight, UIParent)
        local okFW, fw = pcall(frame.GetWidth, frame)
        local okFH, fh = pcall(frame.GetHeight, frame)
        local fs = frameScale(frame)
        local W, H = ((okUW and WS.Num(uw)) or 1024) / fs, ((okUH and WS.Num(uh)) or 768) / fs
        local w, h = (okFW and WS.Num(fw)) or 0, (okFH and WS.Num(fh)) or 0
        local x = min(max(p.x, 0), max(0, W - w))
        local y = max(min(p.y, 0), -max(0, H - h))
        a = { "TOPLEFT", UIParent, "TOPLEFT", K.Snap(x), K.Snap(y) }
    end
    frame.__anchor = a
    frame.__riseAnchor = nil
    anchorTo(frame, a)
end
function K.SavePos(frame, key)
    local okL, l = pcall(frame.GetLeft, frame)
    local okT, t = pcall(frame.GetTop, frame)
    if not (okL and okT and WS.Num(l) and WS.Num(t)) then return end
    local okUH, uh = pcall(UIParent.GetHeight, UIParent)
    local H = ((okUH and WS.Num(uh)) or 768) / frameScale(frame)
    local s = uidb()
    s.pos = s.pos or {}
    s.pos[key] = { x = l, y = t - H }
    K.Place(frame, key, frame.__anchor)
end
function K.Draggable(frame, key, handle)
    handle = handle or frame
    if key then frame.__posKey = key end
    frame:SetMovable(true)
    Quiet("SetClampedToScreen", frame.SetClampedToScreen, frame, true)
    handle:EnableMouse(true)
    handle:RegisterForDrag("LeftButton")
    handle:SetScript("OnDragStart", function() frame.__dragging = true; frame.__riseAnchor = nil; frame:StartMoving() end)
    handle:SetScript("OnDragStop", function()
        frame:StopMovingOrSizing()
        frame.__dragging = nil
        K.SavePos(frame, key)
    end)
    local function resetDrag()
        if frame.__dragging then
            Quiet("StopMovingOrSizing", frame.StopMovingOrSizing, frame)
            frame.__dragging = nil
        end
    end
    frame:HookScript("OnHide", resetDrag)
    local dragWatch = CreateFrame("Frame", nil, frame)
    dragWatch:SetScript("OnHide", resetDrag)
end

-- Register a frame name with the client's Escape handling: once, and never an error when the table is missing.
function K.SpecialFrame(name)
    if type(UISpecialFrames) ~= "table" or type(name) ~= "string" then return false end
    for _, n in ipairs(UISpecialFrames) do if n == name then return true end end
    table.insert(UISpecialFrames, name)
    return true
end

-- Apply the floating-window scale (Surface.Scale, TransitDB.ui.scale) to a standalone frame (e.g. TransitMapFrame).
-- Never use it on a hosted view: the phone owns its own scale.
local scaledFrames = setmetatable({}, { __mode = "k" })
K.ScaledFrames = scaledFrames
function K.Scale(frame, s)
    if type(frame) ~= "table" or type(frame.SetScale) ~= "function" then return end
    scaledFrames[frame] = true
    local S = WS.Surface
    s = s or (S and S.Scale and S.Scale()) or 1
    if frame.__uiScale ~= s then
        if pcall(frame.SetScale, frame, s) then frame.__uiScale = s end
    end
end

local function syncDialogStrata(frame)
    local okS, cur = pcall(frame.GetFrameStrata, frame)
    cur = okS and not WS.IsSecret(cur) and cur or nil
    if cur == "DIALOG" or frame.__baseStrata == "DIALOG" then
        frame.__baseStrata = "DIALOG"
        local wm = type(WorldMapFrame) == "table" and WorldMapFrame or nil
        local okShown, wmShown = false, false
        if wm and type(wm.IsShown) == "function" then okShown, wmShown = pcall(wm.IsShown, wm) end
        local okWS, wmStrata = false, nil
        if okShown and wmShown and type(wm.GetFrameStrata) == "function" then okWS, wmStrata = pcall(wm.GetFrameStrata, wm) end
        local want = (okShown and wmShown and okWS and not WS.IsSecret(wmStrata) and (wmStrata == "FULLSCREEN" or wmStrata == "FULLSCREEN_DIALOG"))
            and "FULLSCREEN_DIALOG" or "DIALOG"
        if cur ~= want then Quiet("SetFrameStrata", frame.SetFrameStrata, frame, want) end
    end
    Quiet("Raise", frame.Raise, frame)
end

-- Fade in and rise 8 px (180 ms); fade out (120 ms) then hide.
function K.FadeIn(frame)
    frame.__riseAnchor = frame.__anchor
    frame:SetAlpha(0)
    syncDialogStrata(frame)
    frame:Show()
    frame.__closing = nil
    K.Tween(frame, "intro", 0, 1, K.MOTION.inDur, function(v)
        frame:SetAlpha(v)
        local a = frame.__riseAnchor
        if a and not frame.__dragging then anchorTo(frame, a, -K.MOTION.rise * (1 - v)) end
    end, function()
        frame.__riseAnchor = nil
    end)
end
function K.FadeOut(frame, done)
    frame.__riseAnchor = nil
    if not frame:IsShown() then if done then done() end; return end
    frame.__closing = true
    local okA, curA = pcall(frame.GetAlpha, frame)
    local from = K.TweenValue(frame, "intro") or (okA and WS.Num(curA)) or 1
    K.Tween(frame, "intro", from, 0, K.MOTION.outDur, function(v) frame:SetAlpha(v) end, function()
        if frame.__closing then frame:Hide(); frame:SetAlpha(1); frame.__closing = nil end
        if done then done() end
    end)
end

-------------------------------------------------------------------------------
--  Widgets
-------------------------------------------------------------------------------
-- hover fade on a texture group / texture: alpha a0 -> a1
local function hover(btn, target, a0, a1)
    btn:HookScript("OnEnter", function() K.Tween(target, "hover", nil, a1, K.MOTION.hover, function(v) target:SetAlpha(v) end) end)
    btn:HookScript("OnLeave", function() K.Tween(target, "hover", nil, a0, K.MOTION.hover, function(v) target:SetAlpha(v) end) end)
    target:SetAlpha(a0)
end
K.Hover = hover

-- Chip: a pill with a label (and an optional icon). chip:SetSelected(bool) outlines it in teal.
function K.Chip(parent, label, opts)
    opts = opts or {}
    local C, A = K.C, K.A
    local h = opts.height or 26
    local b = CreateFrame("Button", nil, parent)
    b:SetHeight(h)
    b.outline = K.PillShape(b, h, "BACKGROUND", 1)
    b.outline:SetVertexColor(C.teal[1], C.teal[2], C.teal[3], 1)
    b.fill = K.PillShape(b, h, "BACKGROUND", 2, b, 0)
    b.fill:SetVertexColor(1, 1, 1, A.soft)
    b.inner = K.PillShape(b, h, "BACKGROUND", 3, b, 1)
    local tint = K.Mix(C.panel, C.teal, 0.16)
    b.inner:SetVertexColor(tint[1], tint[2], tint[3], 1)
    b.hl = K.PillShape(b, h, "BACKGROUND", 4)
    b.hl:SetVertexColor(1, 1, 1, 1)
    hover(b, b.hl, 0, 0.05)
    local x = 12
    if opts.icon then
        b.icon = K.Icon(b, opts.icon, 14, C.text2)
        b.icon:SetPoint("LEFT", b, "LEFT", 10, 0)
        x = 28
    end
    b.text = K.Text(b, K.SIZE.small, C.text, "regular")
    b.text:SetPoint("LEFT", b, "LEFT", x, 0)
    function b:SetLabel(s)
        self.text:SetText(s)
        self:SetWidth(floor(K.TextWidth(self.text, K.SIZE.small) + x + 12 + 0.5))
    end
    function b:SetSelected(v)
        self.selected = v and true or false
        self.outline:SetShown(self.selected); self.inner:SetShown(self.selected); self.fill:SetShown(not self.selected)
        K.Color(self.text, self.selected and C.teal or C.text)
        if self.icon then K.Tint(self.icon, self.selected and C.teal or C.text2) end
    end
    b:SetLabel(label or "")
    b:SetSelected(false)
    if opts.onClick then b:SetScript("OnClick", opts.onClick) end
    return b
end

-- Button: "primary" (teal fill) or "ghost" (soft fill); opts.icon for an icon-only square button.
function K.Button(parent, label, kind, opts)
    opts = opts or {}
    local C, A = K.C, K.A
    local b = CreateFrame("Button", nil, parent)
    b:SetHeight(opts.height or 36)
    b.fill = K.Slice(b, "rr8", "BACKGROUND", 1)
    b.hl = K.Slice(b, "rr8", "BACKGROUND", 2)
    b.hl:SetVertexColor(1, 1, 1, 1)
    if kind == "primary" then
        b.fill:SetVertexColor(C.teal[1], C.teal[2], C.teal[3], 1)
        hover(b, b.hl, 0, 0.12)
    else
        b.fill:SetVertexColor(1, 1, 1, A.soft)
        hover(b, b.hl, 0, 0.05)
    end
    if opts.icon then
        b.icon = K.Icon(b, opts.icon, 16, kind == "primary" and C.onTeal or C.text2)
        b.icon:SetPoint("CENTER")
    end
    if label then
        b.text = K.Text(b, K.SIZE.body, kind == "primary" and C.onTeal or C.text, "medium", { justify = "CENTER" })
        b.text:SetPoint("CENTER")
        b.text:SetText(label)
    end
    if opts.onClick then b:SetScript("OnClick", opts.onClick) end
    return b
end

-- Toggle: label on the left, a switch on the right. get() -> bool, set(bool)
function K.Toggle(parent, label, get, set, width)
    local C = K.C
    local row = CreateFrame("Button", nil, parent)
    row:SetSize(width or 240, 30)
    row.text = K.Text(row, K.SIZE.body, C.text, "regular")
    row.text:SetPoint("LEFT", row, "LEFT", 0, 0)
    row.text:SetText(label)
    local track = CreateFrame("Frame", nil, row)
    track:SetSize(30, 18)
    track:SetPoint("RIGHT", row, "RIGHT", 0, 0)
    row.track = K.PillShape(track, 18, "ARTWORK", 0)
    row.knob = K.Tex(track, "circle", "ARTWORK", 2)
    row.knob:SetSize(14, 14)
    local function paint(animate)
        local on = get() and true or false
        row.on = on
        if on then row.track:SetVertexColor(C.teal[1], C.teal[2], C.teal[3], 1) else row.track:SetVertexColor(1, 1, 1, 0.14) end
        K.Tint(row.knob, on and C.onTeal or C.text, 1)
        K.Tween(row, "knob", nil, on and 14 or 2, animate and K.MOTION.hover * 1.5 or 0, function(v)
            row.knob:ClearAllPoints(); row.knob:SetPoint("LEFT", track, "LEFT", v, 0)
        end)
    end
    row:SetScript("OnClick", function() set(not get()); paint(true) end)
    row.Refresh = function() paint(false) end
    paint(false)
    return row
end

-- Ring: a countdown ring (track + teal swipe that empties) with a label in the middle.
-- Cooldown + SetSwipeTexture/SetUseCircularEdge are documented here; if any call fails (when
-- built, or later in SetCooldown) the swipe is hidden and the ring falls back to 32 dots that
-- go out one by one, in the ring's current colour.
local function ringDots(r)
    if r.dots then return end
    local C = K.C
    local c = r.color or C.teal
    r.dots = {}
    local n, rad = 32, r.size / 2 - 2
    for i = 1, n do
        local a = math.pi / 2 - (i - 1) / n * 2 * math.pi
        local d = K.Tex(r, "circle", "ARTWORK", 1)
        d:SetSize(3, 3)
        d:SetPoint("CENTER", r, "CENTER", math.cos(a) * rad, math.sin(a) * rad)
        K.Tint(d, c, 1)
        d:Show()
        r.dots[i] = d
    end
end
local function ringFallback(r)
    if r.cd then Quiet("Cooldown:Hide", r.cd.Hide, r.cd); r.cd = nil end
    uidb().ring = "dots"
    ringDots(r)
end
function K.Ring(parent, size)
    local C = K.C
    local r = CreateFrame("Frame", nil, parent)
    r:SetSize(size, size)
    r.size = size
    r.track = K.Tex(r, "ring", "ARTWORK", 0)
    r.track:SetAllPoints()
    r.track:SetVertexColor(1, 1, 1, 0.12)
    r.track:Show()
    r.text = K.Text(r, K.SIZE.label, C.text, "medium", { justify = "CENTER" })
    r.text:SetPoint("CENTER", r, "CENTER", 0, 0)
    if uidb().ring ~= "dots" then
        local ok, cd = Quiet("CreateFrame Cooldown", CreateFrame, "Cooldown", nil, r)
        if ok and cd then
            Quiet("Cooldown:SetAllPoints", cd.SetAllPoints, cd)
            local fine = Quiet("Cooldown:SetSwipeTexture", cd.SetSwipeTexture, cd, K.Media("swipe"), C.teal[1], C.teal[2], C.teal[3], 1)
            fine = fine and Quiet("Cooldown:SetSwipeColor", cd.SetSwipeColor, cd, C.teal[1], C.teal[2], C.teal[3], 1)
            Quiet("Cooldown:SetUseCircularEdge", cd.SetUseCircularEdge, cd, true)
            Quiet("Cooldown:SetDrawEdge", cd.SetDrawEdge, cd, false)
            Quiet("Cooldown:SetDrawBling", cd.SetDrawBling, cd, false)
            Quiet("Cooldown:SetHideCountdownNumbers", cd.SetHideCountdownNumbers, cd, true)
            Quiet("Cooldown:SetReverse", cd.SetReverse, cd, false)
            if fine then r.cd = cd; Quiet("Cooldown:Show", cd.Show, cd) else Quiet("Cooldown:Hide", cd.Hide, cd) end
        end
    end
    if not r.cd then ringDots(r) end
    r.frac = 0
    -- remaining and total seconds; frac = remaining / total
    function r:SetCountdown(remaining, total, label)
        total = WS.Num(total)
        total = (total and total > 0) and total or 1
        remaining = max(0, min(WS.Num(remaining) or 0, total))
        self.frac = remaining / total
        self.text:SetText(label or (remaining >= 60 and K.Dur(remaining) or tostring(floor(remaining + 0.5))))
        if self.cd then
            local finish = (GetTime and GetTime() or 0) + remaining
            if not self.finish or math.abs(self.finish - finish) > 0.25 or self.total ~= total then
                self.finish, self.total = finish, total
                if Quiet("Cooldown:SetCooldown", self.cd.SetCooldown, self.cd, finish - total, total) then
                    Quiet("Cooldown:Show", self.cd.Show, self.cd)
                else
                    ringFallback(self)
                end
            end
        end
        if self.dots then
            local lit = floor(self.frac * #self.dots + 0.5)
            for i, d in ipairs(self.dots) do d:SetShown(i <= lit) end
        end
    end
    function r:SetColor(c)
        self.color = c
        if self.cd and not Quiet("Cooldown:SetSwipeColor", self.cd.SetSwipeColor, self.cd, c[1], c[2], c[3], 1) then ringFallback(self) end
        if self.dots then for _, d in ipairs(self.dots) do K.Tint(d, c, 1) end end
    end
    return r
end

-- Row: a 44 px list row: 28 px rounded icon tile, name, "zone · kind", a right-aligned value.
function K.Row(parent, width)
    local C, A = K.C, K.A
    local row = CreateFrame("Button", nil, parent)
    row:SetSize(width, 44)
    row.hover = K.Slice(row, "rr8", "BACKGROUND", 1)
    row.hover:SetVertexColor(1, 1, 1, 1)
    row.hover:SetAlpha(0)
    row.tile = CreateFrame("Frame", nil, row)
    row.tile:SetSize(28, 28)
    row.tile:SetPoint("LEFT", row, "LEFT", 8, 0)
    row.tileBg = K.Slice(row.tile, "rr8", "ARTWORK", 0)
    row.tileBg:SetVertexColor(1, 1, 1, A.soft)
    row.icon = K.Icon(row.tile, "pin", 16, C.text2)
    row.icon:SetPoint("CENTER", row.tile, "CENTER")
    row.right = K.Text(row, K.SIZE.small, C.text2, "medium", { justify = "RIGHT" })
    row.right:SetPoint("RIGHT", row, "RIGHT", -12, 0)
    row.name = K.Text(row, K.SIZE.body, C.text, "medium")
    row.name:SetPoint("TOPLEFT", row.tile, "TOPRIGHT", 10, 1)
    row.name:SetPoint("RIGHT", row, "RIGHT", -72, 0)
    row.sub = K.Text(row, K.SIZE.small, C.text2, "regular")
    row.sub:SetPoint("BOTTOMLEFT", row.tile, "BOTTOMRIGHT", 10, -1)
    row.sub:SetPoint("RIGHT", row, "RIGHT", -72, 0)
    row:SetScript("OnEnter", function(self) K.Tween(self.hover, "a", nil, 0.04, K.MOTION.hover, function(v) self.hover:SetAlpha(v) end); if self.onHover then self.onHover(self) end end)
    row:SetScript("OnLeave", function(self) K.Tween(self.hover, "a", nil, 0, K.MOTION.hover, function(v) self.hover:SetAlpha(v) end) end)
    function row:SetSelected(v)
        self.selected = v and true or false
        local tint = v and C.teal or C.white
        self.tileBg:SetVertexColor(tint[1], tint[2], tint[3], v and A.selected or A.soft)
        K.Tint(self.icon, v and C.teal or C.text2)
        K.Color(self.right, v and C.teal or C.text2)
    end
    return row
end


-------------------------------------------------------------------------------
--  Minimap buttons: K.PlaceOnMinimap(button, angleDeg) puts `button` on the
--  minimap's edge at angleDeg (0 = east, counter-clockwise). Square minimaps
--  (GetMinimapShape(): SQUARE, CORNER-*, SIDE-*, TRICORNER-*) clamp the button
--  to the square edge in their square quadrants. Placed buttons follow the
--  minimap when it is resized.
-------------------------------------------------------------------------------
-- per shape: is quadrant q round? q = 1 (+x,-y), 2 (-x,-y), 3 (+x,+y), 4 (-x,+y)
local MINIMAP_SHAPES = {
    ["ROUND"] = { true, true, true, true },
    ["SQUARE"] = { false, false, false, false },
    ["CORNER-TOPLEFT"] = { false, false, false, true },
    ["CORNER-TOPRIGHT"] = { false, false, true, false },
    ["CORNER-BOTTOMLEFT"] = { false, true, false, false },
    ["CORNER-BOTTOMRIGHT"] = { true, false, false, false },
    ["SIDE-LEFT"] = { false, true, false, true },
    ["SIDE-RIGHT"] = { true, false, true, false },
    ["SIDE-TOP"] = { false, false, true, true },
    ["SIDE-BOTTOM"] = { true, true, false, false },
    ["TRICORNER-TOPLEFT"] = { false, true, true, true },
    ["TRICORNER-TOPRIGHT"] = { true, false, true, true },
    ["TRICORNER-BOTTOMLEFT"] = { true, true, false, true },
    ["TRICORNER-BOTTOMRIGHT"] = { true, true, true, false },
}
K.MINIMAP_SHAPES = MINIMAP_SHAPES
local onMinimap = setmetatable({}, { __mode = "k" })   -- button -> angle in degrees
local minimapHooked = false

local function minimapOffset(deg)
    local rad = math.rad(deg or 0)
    local x, y = math.cos(rad), math.sin(rad)
    local okW, mw = Quiet("Minimap GetWidth", Minimap.GetWidth, Minimap)
    local okH, mh = Quiet("Minimap GetHeight", Minimap.GetHeight, Minimap)
    mw = okW and WS.Num(mw) or 140
    mh = okH and WS.Num(mh) or mw
    local w, h = mw / 2 + 6, mh / 2 + 6
    local shape = "ROUND"
    if type(GetMinimapShape) == "function" then
        local ok, s = pcall(GetMinimapShape)
        if ok and type(s) == "string" and not WS.IsSecret(s) and MINIMAP_SHAPES[s] then shape = s end
    end
    local q = 1
    if x < 0 then q = q + 1 end
    if y > 0 then q = q + 2 end
    if MINIMAP_SHAPES[shape][q] then return x * w, y * h end
    -- square quadrant: push out along the diagonal, then clamp to the square's edge
    local dw, dh = math.sqrt(2 * w * w) - 10, math.sqrt(2 * h * h) - 10
    return max(-w, min(x * dw, w)), max(-h, min(y * dh, h))
end
K.MinimapOffset = minimapOffset

local function placeOne(button, deg)
    local ox, oy = minimapOffset(deg)
    Quiet("minimap button ClearAllPoints", button.ClearAllPoints, button)
    Quiet("minimap button SetPoint", button.SetPoint, button, "CENTER", Minimap, "CENTER", ox, oy)
end

function K.PlaceOnMinimap(button, angleDeg)
    if type(button) ~= "table" or type(Minimap) ~= "table" then return false end
    local deg = WS.Num(angleDeg) or onMinimap[button] or 195
    deg = deg % 360
    onMinimap[button] = deg
    placeOne(button, deg)
    if not minimapHooked and type(Minimap.HookScript) == "function" then
        minimapHooked = pcall(Minimap.HookScript, Minimap, "OnSizeChanged", function()
            for b, d in pairs(onMinimap) do placeOne(b, d) end
        end) and true or false
    end
    return true
end
