-------------------------------------------------------------------------------
--  Transit UI/Catalog.lua - the places the search knows: flight masters,
--  docks, portals and inns from the graph (the player's faction only), quick
--  destinations (home, nearest flight master, map pin, capitals), recents, and
--  services from active POI providers via WS.POI (Core/POI.lua).
--  Entry: { key, name, zone, kind, icon, map, x, y, rank }
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local Cat = {}
WS.Catalog = Cat
local State, Router, Jobs, HP = WS.State, WS.Router, WS.Jobs, WS.Heap
local Quiet, Num = WS.Quiet, WS.Num

local floor, sqrt = math.floor, math.sqrt
local CONTINENT = { [0] = "Eastern Kingdoms", [1] = "Kalimdor", [369] = "Deeprun Tram", [2991] = "Zephras Isle" }
local CAPITAL_SIDE = { Orgrimmar = 2, ["Thunder Bluff"] = 2, Undercity = 2, Stormwind = 1, Ironforge = 1, Darnassus = 1 }
local KIND_ICON = { boat = "boat", zeppelin = "zeppelin", tram = "tram" }
local RECENT_MAX = 6

local function hyp(ax, ay, bx, by) local dx, dy = ax - bx, ay - by; return sqrt(dx * dx + dy * dy) end
local function trim(s) return (string.gsub(s or "", "^%s*(.-)%s*$", "%1")) end
local function cap(s) return string.upper(string.sub(s, 1, 1)) .. string.sub(s, 2) end
-- the part before " (" and before ", "
function Cat.Town(name) return trim(string.match(name or "", "^[^,(]*") or name) end

local zoneCache = {}
function Cat.ZoneName(map, x, y)
    local id = WS.Ground and WS.Ground.ZoneAt(map, x, y)
    if id then
        local n = zoneCache[id]
        if n == nil then
            local ok, info = Quiet("C_Map.GetMapInfo", C_Map and C_Map.GetMapInfo, id)
            n = (ok and type(info) == "table" and type(info.name) == "string" and not WS.IsSecret(info.name)) and info.name or false
            zoneCache[id] = n
        end
        if n then return n end
    end
    return CONTINENT[map] or "Unknown"
end

local function side() return Router.SideOf(State.Faction()) end

-------------------------------------------------------------------------------
--  Entries
-------------------------------------------------------------------------------
local built = {}     -- [side .. class] = list
function Cat.Entries()
    local s, cls = side() or 0, State.Class() or "-"
    local k = s .. cls
    if built[k] then return built[k] end
    local list = {}
    for _, h in ipairs(TransitGraph.hubs) do
        if (h.faction == 3 or h.faction == s) and (not h.class or h.class == cls) then
            local e = { key = h.id, map = h.map, x = h.x, y = h.y }
            if h.kind == "fp" then
                e.name, e.kind, e.icon, e.rank = Cat.Town(h.name), "Flight master", "feather", 0
                e.zone = trim(string.match(h.name, ",%s*(.+)$") or "") ~= "" and trim(string.match(h.name, ",%s*(.+)$")) or Cat.ZoneName(h.map, h.x, h.y)
            elseif h.kind == "dock" then
                local town, mode, to = string.match(h.name, "^(.-)%s*%((%a+) to (.-)%)")
                e.name = town and (town .. " to " .. to) or h.name
                e.kind, e.icon, e.rank = mode and cap(mode) or "Dock", KIND_ICON[mode or ""] or "boat", 2
                e.zone = Cat.ZoneName(h.map, h.x, h.y)
            else
                e.name, e.kind, e.icon, e.rank = trim(string.gsub(h.name, "%s*%(.-%)", "")), "Portal", "portal", 3
                e.zone = Cat.ZoneName(h.map, h.x, h.y)
            end
            list[#list + 1] = e
        end
    end
    for _, inn in ipairs(TransitGraph.inns) do
        local town = Cat.Town(inn.name)
        local cs = CAPITAL_SIDE[town]
        if not cs or cs == s then
            list[#list + 1] = { key = "inn:" .. inn.name, name = town, zone = string.match(inn.name, "%((.-)%)") or Cat.ZoneName(inn.map, inn.x, inn.y),
                kind = "Inn", icon = "inn", rank = 1, map = inn.map, x = inn.x, y = inn.y, capital = cs and true or nil }
        end
    end
    for _, e in ipairs(list) do
        e.lname, e.lzone = string.lower(e.name), string.lower(e.zone or "")
        e.words = {}
        local initials = {}
        for w in string.gmatch(e.lname, "[%w']+") do e.words[#e.words + 1] = w; initials[#initials + 1] = string.sub(w, 1, 1) end
        e.initials = table.concat(initials)
    end
    built[k] = list
    return list
end

-------------------------------------------------------------------------------
--  Fuzzy search: exact, prefix and word-start matches first, then substrings,
--  then letters in order. Several words must each match.
-------------------------------------------------------------------------------
local function wordStart(e, q)
    for _, w in ipairs(e.words) do if string.sub(w, 1, #q) == q then return true end end
    return false
end
local function subsequence(s, q)
    local pos, gaps = 0, 0
    for i = 1, #q do
        local c = string.sub(q, i, i)
        local at = string.find(s, c, pos + 1, true)
        if not at then return nil end
        if at > pos + 1 and i > 1 then gaps = gaps + 1 end
        pos = at
    end
    return gaps
end
local function score(e, q)
    if e.lname == q then return 100 end
    if string.sub(e.lname, 1, #q) == q then return 90 end
    if wordStart(e, q) then return 80 end
    local initials = e.initials
    if not initials then
        initials = ""
        for _, w in ipairs(e.words) do initials = initials .. string.sub(w, 1, 1) end
    end
    if #q >= 2 and string.sub(initials, 1, #q) == q then return 70 end
    if string.find(e.lname, q, 1, true) then return 60 end
    if string.sub(e.lzone, 1, #q) == q then return 50 end
    if #q >= 3 then
        local g = subsequence(e.lname, q)
        if g and string.sub(e.lname, 1, 1) == string.sub(q, 1, 1) then return 40 - math.min(20, g * 3) end
    end
    return nil
end
local function bySearchOrder(a, b)
    if a.s ~= b.s then return a.s > b.s end
    if a.e.rank ~= b.e.rank then return a.e.rank < b.e.rank end
    if #a.e.name ~= #b.e.name then return #a.e.name < #b.e.name end
    return a.e.name < b.e.name
end
function Cat.Search(text, limit)
    local q = string.lower(trim(text or ""))
    q = string.gsub(q, "%s+", " ")
    local out = {}
    if q == "" then return out end
    local toks = {}
    for t in string.gmatch(q, "%S+") do toks[#toks + 1] = t end
    for _, e in ipairs(Cat.Entries()) do
        local s
        if #toks == 1 then s = score(e, q)
        else
            s = 100
            for _, t in ipairs(toks) do
                local v = score(e, t) or (string.find(e.lzone, t, 1, true) and 45) or nil
                if not v then s = nil; break end
                if v < s then s = v end
            end
        end
        if s then out[#out + 1] = { e = e, s = s } end
    end
    table.sort(out, bySearchOrder)
    local res = {}
    for i = 1, math.min(#out, limit or 6) do res[i] = out[i].e end
    return res
end

-------------------------------------------------------------------------------
--  Quick destinations
-------------------------------------------------------------------------------
local function byName(a, b) return a.name < b.name end
local function byDist(a, b) return a.d < b.d end
function Cat.Capitals()
    local out = {}
    for _, e in ipairs(Cat.Entries()) do if e.capital then out[#out + 1] = e end end
    table.sort(out, byName)
    return out
end

function Cat.Home()
    local h = State.Hearth(State.Now())
    if not h then return nil end
    local town = Cat.Town(h.name)
    return { key = "home", name = town ~= "" and town or "Home", label = "Home" .. (town ~= "" and (" · " .. town) or ""), zone = "Hearthstone",
        kind = "Inn", icon = "home", map = h.map, x = h.x, y = h.y }
end

function Cat.MapPin()
    if not (WS.Nav and WS.Nav.PinDest) then return nil end
    local d = WS.Nav.PinDest()
    if not d then return nil end
    return { key = string.format("pin:%d:%d:%d", d.map, floor(d.x), floor(d.y)), name = "Map pin", zone = Cat.ZoneName(d.map, d.x, d.y), kind = "Pin",
        icon = "pin", map = d.map, x = d.x, y = d.y }
end

-- hub id -> hub, rebuilt only when the graph's hub list changes
local hubIdx, hubIdxOf
local function hubIndex()
    local hubs = TransitGraph.hubs
    if hubIdxOf ~= hubs then
        hubIdx, hubIdxOf = {}, hubs
        for _, h in ipairs(hubs) do hubIdx[h.id] = h end
    end
    return hubIdx
end

-- nearest usable flight masters by straight line (known ones on this continent when any are recorded)
function Cat.NearestFlightMasters(n)
    local map, x, y = State.PlayerPos()
    if not map then return {} end
    local known = State.KnownTaxi()
    local hubById = hubIndex()
    local l, any = {}, {}
    for _, e in ipairs(Cat.Entries()) do
        local h = hubById[e.key]
        if h and h.kind == "fp" and e.map == map then
            local item = { e = e, d = hyp(x, y, e.x, e.y) }
            any[#any + 1] = item
            if known == "all" or known[h.taxiNode] then l[#l + 1] = item end
        end
    end
    if #l == 0 then l = any end
    table.sort(l, byDist)
    local out = {}
    for i = 1, math.min(n or 3, #l) do out[i] = l[i].e end
    return out
end

-- nearest faction-safe POIs via the optional POI provider layer (Core/POI.lua)
local function poi()
    local p = WS.POI
    if p and p.SetZoneResolver then p.SetZoneResolver(Cat.ZoneName) end
    return p
end

function Cat.NearestPOI(catKey, n)
    local p = poi()
    if not (p and p.FindNearest) then return {} end
    local map, x, y = State.PlayerPos()
    if not map then return {} end
    return p.FindNearest(catKey, map, x, y, side(), State.Class(), n or 5)
end

function Cat.NearestRestAreas(n)
    return Cat.NearestPOI("rest", n or 5)
end

function Cat.NearestMailboxes(n)
    return Cat.NearestPOI("mail", n or 5)
end

-------------------------------------------------------------------------------
--  Recents (TransitDB.ui.recent, newest first)
-------------------------------------------------------------------------------
function Cat.Recent()
    local s = WS.Nav.Settings()
    if type(s.recent) ~= "table" then s.recent = {} end
    return s.recent
end
function Cat.PushRecent(e)
    if not e or e.transient then return end
    local r = Cat.Recent()
    for i = #r, 1, -1 do if r[i].key == e.key then table.remove(r, i) end end
    table.insert(r, 1, { key = e.key, name = e.name, zone = e.zone, kind = e.kind, icon = e.icon, map = e.map, x = e.x, y = e.y })
    while #r > RECENT_MAX do table.remove(r) end
end

-------------------------------------------------------------------------------
--  POI categories & map corners (delegated to Core/POI.lua)
-------------------------------------------------------------------------------
-- active POI categories (empty when no provider is available)
function Cat.Services()
    local p = poi()
    if not (p and p.Categories) then return {} end
    return p.Categories(State.Class())
end

local corners = {}
local function mapCorners(id)
    local c = corners[id]
    if c ~= nil then return c or nil end
    c = false
    if C_Map and C_Map.GetWorldPosFromMapPos and CreateVector2D then
        local ok0, cont, w0 = Quiet("GetWorldPosFromMapPos", C_Map.GetWorldPosFromMapPos, id, CreateVector2D(0, 0))
        local ok1, _, w1 = Quiet("GetWorldPosFromMapPos", C_Map.GetWorldPosFromMapPos, id, CreateVector2D(1, 1))
        if ok0 and ok1 and w0 and w1 and Num(cont) and Num(w0.x) and Num(w1.x) then c = { cont = cont, x0 = w0.x, y0 = w0.y, x1 = w1.x, y1 = w1.y } end
    end
    corners[id] = c
    return c or nil
end
Cat.MapCorners = mapCorners

-- the n nearest spawns (straight line, player's continent) of a POI category; yields inside a job
function Cat.ServiceCandidates(svc, n)
    local key = type(svc) == "table" and svc.key or svc
    if type(key) ~= "string" then return {} end
    return Cat.NearestPOI(key, n or 3)
end

-------------------------------------------------------------------------------
--  The fastest of several destinations, then a full plan to it (foreground job).
--  cands() runs inside the job (it may yield); cb(res, ctx, info, entry) or cb(nil, reason)
-------------------------------------------------------------------------------
function Cat.PlanFastest(cands, cb)
    return Jobs.Foreground("fastest", function()
        local list = cands()
        if #list == 0 then cb(nil, "nothing found nearby"); return end
        local best, bestS
        if #list == 1 then best = list[1] else
            for _, e in ipairs(list) do
                local ctx = WS.Nav.PlanCtx(e, { bans = WS.Nav.SettingBans() or false, noAlternatives = true })
                if not ctx then cb(nil, "no position here (inside an instance?)"); return end
                local r = Router.Plan(TransitGraph, ctx)
                if r.best and (not bestS or r.best.seconds < bestS) then best, bestS = e, r.best.seconds end
            end
        end
        if not best then cb(nil, "no way found"); return end
        -- the plan the user follows: walking yards over terrain, as Nav.Plan
        local ctx, info = WS.Nav.PlanCtx(best, { bans = WS.Nav.SettingBans() or false, terrain = 2.0 })
        if not ctx then cb(nil, info); return end
        local res = Router.Plan(TransitGraph, ctx)
        if not res.best then cb(nil, "no way found"); return end
        cb(res, ctx, info, best)
    end)
end

WS.UI = WS.UI or {}
WS.UI.SearchPlaces = Cat.Search
WS.UI.TownOf = Cat.Town
WS.UI.HomePlace = Cat.Home
