-------------------------------------------------------------------------------
--  Transit UI/Surface.lua - one UI module, two places to show it: a floating
--  window (standalone) and a view hosted inside a parent frame (the iZeroth
--  phone's Transit app). Each place gets its own View instance (its own frame
--  and widgets, kept on the instance: v.frame, v.edit, v.chips, ...); nothing
--  is swapped in and out of file-level upvalues.
--
--  local surf = WS.Surface.New("sheet", { newView = function(host, spec) return {...} end,
--                                         floating = { W = 360, ... } })
--  surf:Host(host)   install (or with nil remove) the hosted place
--  surf:Active()     the host whose place is live right now, or nil (floating)
--  surf:Sync()       switch to the place that should be live (hiding the other); -> view
--  surf:View()       the current view (no switching once one is current; the first call Syncs)
--  surf:IsShown()    the current view's frame is up (and not fading out)
--
--  The host contract (one typed table, every callback optional unless noted):
--  { parent = Frame, width = number, active = fn() -> bool (required),
--    onShow = fn(), onBack = fn(), onEscape = fn(), onLayout = fn(h), onToggle = fn() }
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local Surface = {}
WS.Surface = Surface

local Proto = {}
Proto.__index = Proto

-------------------------------------------------------------------------------
--  UI scale (TransitDB.ui.scale, 0.80 .. 1.40, default 1.0). Applied to the FLOATING
--  windows only (self.floating.frame); a view hosted in the iZeroth phone is never
--  scaled, the phone owns its own scale.
-------------------------------------------------------------------------------
local SCALE_MIN, SCALE_MAX = 0.80, 1.40
local all = {}      -- every surface created, in creation order

local function uiTable()
    if WS.State and WS.State.UI then return WS.State.UI() end
    if type(TransitDB) ~= "table" then return nil end
    if type(TransitDB.ui) ~= "table" then TransitDB.ui = {} end
    return TransitDB.ui
end
local function clampScale(s)
    if WS.Num then
        s = WS.Num(s)
    elseif (WS.IsSecret and WS.IsSecret(s)) or type(s) ~= "number" or s ~= s or s == math.huge or s == -math.huge then
        s = nil
    end
    if not s then return 1 end
    return math.max(SCALE_MIN, math.min(SCALE_MAX, s))
end

function Surface.Scale()
    local ui = uiTable()
    return clampScale(ui and ui.scale)
end

-- apply the scale to this surface's floating frame (a no-op while it is already applied)
local function applyScale(self, s)
    local v = self.floating
    local f = v and v.frame
    if not f or type(f.SetScale) ~= "function" then return end
    s = s or Surface.Scale()
    if f.__uiScale == s then return end
    if pcall(f.SetScale, f, s) then f.__uiScale = s end
end
Proto.ApplyScale = applyScale

function Surface.SetScale(s)
    local oldS = Surface.Scale()
    s = clampScale(s)
    local ui = uiTable()
    if ui then
        if type(ui.pos) == "table" and oldS > 0 and s > 0 and math.abs(oldS - s) > 1e-6 then
            local ratio = oldS / s
            for _, p in pairs(ui.pos) do
                local px = type(p) == "table" and (WS.Num and WS.Num(p.x) or (type(p.x) == "number" and p.x == p.x and p.x)) or nil
                local py = type(p) == "table" and (WS.Num and WS.Num(p.y) or (type(p.y) == "number" and p.y == p.y and p.y)) or nil
                if px and py then
                    p.x, p.y = px * ratio, py * ratio
                end
            end
        end
        ui.scale = s
    end
    for _, surf in ipairs(all) do applyScale(surf, s) end
    local K = WS.Kit
    if K and K.ScaledFrames then
        for f in pairs(K.ScaledFrames) do
            K.Scale(f, s)
            local key = f.__posKey
            if key and f:IsShown() and ui and type(ui.pos) == "table" and ui.pos[key] then
                K.Place(f, key, f.__defaultAnchor or f.__anchor)
            end
        end
    end
    if WS.RouteSheet and WS.RouteSheet.IsShown and WS.RouteSheet.IsShown() and not WS.RouteSheet.Hosted() then
        WS.RouteSheet.Render()
    end
    return s
end

-- newView(host, spec) -> a plain table (the View). host is nil for the floating place;
-- spec is opts.floating for the floating place and nil for the hosted one.
function Surface.New(name, opts)
    opts = opts or {}
    assert(type(opts.newView) == "function", "Surface.New: newView is required")
    local self = setmetatable({ name = name, newView = opts.newView, spec = opts.floating or {} }, Proto)
    all[#all + 1] = self
    return self
end

local function hide(v)
    local f = v and v.frame
    if f and f:IsShown() then f:Hide() end
end

local function make(self, host)
    local v = self.newView(host, (not host) and self.spec or nil) or {}
    v.host = host
    v.surface = self
    return v
end

-- the floating view (made on first use)
function Proto:FloatingView()
    local v = self.floating
    if not v then v = make(self, nil); self.floating = v end
    return v
end

-- the hosted view, if a host is installed (made on first use)
function Proto:HostedView()
    if not self.host then return nil end
    local v = self.hosted
    if not v then v = make(self, self.host); self.hosted = v end
    return v
end

function Proto:Host(host)
    if not host then
        local h = self.hosted
        if h and self.cur == h then hide(h); self.cur = self:FloatingView() end
        self.host, self.hosted = nil, nil
        return
    end
    self.host = host
    if self.hosted then self.hosted.host = host end
end

function Proto:Active()
    local h = self.host
    if h and h.active and h.active() then return h end
    return nil
end

function Proto:View()
    applyScale(self)
    return self.cur or self:Sync()
end

function Proto:Sync()
    local want = self:Active() and self:HostedView() or self:FloatingView()
    local cur = self.cur
    if cur ~= want then
        hide(cur)
        self.cur = want
    end
    applyScale(self)
    return want
end

-- make the floating place current whatever the host says (the gallery's demos)
function Proto:Floating()
    local f = self:FloatingView()
    if self.cur ~= f then hide(self.cur); self.cur = f end
    applyScale(self)
    return f
end

function Proto:IsShown()
    local f = self.cur and self.cur.frame
    return (f ~= nil and f:IsShown() and not f.__closing) and true or false
end

-- every view made so far (floating first)
function Proto:Each(fn)
    if self.floating then fn(self.floating) end
    if self.hosted then fn(self.hosted) end
end
