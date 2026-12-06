-------------------------------------------------------------------------------
--  Transit UI/Catalog.lua - the places the search knows: flight masters,
--  docks, portals and inns from the graph (the player's faction only), quick
--  destinations (home, nearest flight master, map pin, capitals), recents, and
--  services from Questie's townsfolk lists when Questie is loaded (read only:
--  QuestieLoader._modules, never a write, everything under pcall).
--  Entry: { key, name, zone, kind, icon, map, x, y, rank }
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local Cat = {}
WS.Catalog = Cat
local State, Router, WN, Jobs, HP = WS.State, WS.Router, WS.WalkNet, WS.Jobs, WS.Heap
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
    local id = WN.ZoneAt and WN.ZoneAt(map, x, y)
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
        for w in string.gmatch(e.lname, "[%w']+") do e.words[#e.words + 1] = w end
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
    local initials = ""
    for _, w in ipairs(e.words) do initials = initials .. string.sub(w, 1, 1) end
    if #q >= 2 and string.sub(initials, 1, #q) == q then return 70 end
    if string.find(e.lname, q, 1, true) then return 60 end
    if string.sub(e.lzone, 1, #q) == q then return 50 end
    if #q >= 3 then
        local g = subsequence(e.lname, q)
        if g and string.sub(e.lname, 1, 1) == string.sub(q, 1, 1) then return 40 - math.min(20, g * 3) end
    end
    return nil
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
                local v = score(e, t) or ((string.find(e.lzone, t, 1, true) or wordStart({ words = { e.lzone } }, t)) and 45) or nil
                if not v then s = nil; break end
                if v < s then s = v end
            end
        end
        if s then out[#out + 1] = { e = e, s = s } end
    end
    table.sort(out, function(a, b)
        if a.s ~= b.s then return a.s > b.s end
        if a.e.rank ~= b.e.rank then return a.e.rank < b.e.rank end
        if #a.e.name ~= #b.e.name then return #a.e.name < #b.e.name end
        return a.e.name < b.e.name
    end)
    local res = {}
    for i = 1, math.min(#out, limit or 6) do res[i] = out[i].e end
    return res
end

-------------------------------------------------------------------------------
--  Quick destinations
-------------------------------------------------------------------------------
function Cat.Capitals()
    local out = {}
    for _, e in ipairs(Cat.Entries()) do if e.capital then out[#out + 1] = e end end
    table.sort(out, function(a, b) return a.name < b.name end)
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

-- nearest usable flight masters by straight line (known ones on this continent when any are recorded)
function Cat.NearestFlightMasters(n)
    local map, x, y = State.PlayerPos()
    if not map then return {} end
    local known = State.KnownTaxi()
    local hubById = {}
    for _, h in ipairs(TransitGraph.hubs) do hubById[h.id] = h end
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
    table.sort(l, function(a, b) return a.d < b.d end)
    local out = {}
    for i = 1, math.min(n or 3, #l) do out[i] = l[i].e end
    return out
end

-- nearest faction-safe POIs on the player's continent (faction 3 = Neutral, or player's side)
local function nearestFrom(source, kind, icon, keyPrefix, n)
    local map, x, y = State.PlayerPos()
    if not (map and type(source) == "table") then return {} end
    local s = side()
    local l = {}
    for i, p in ipairs(source) do
        if p.map == map and (p.faction == 3 or (s and p.faction == s)) then
            l[#l + 1] = { p = p, i = i, d = hyp(x, y, p.x, p.y) }
        end
    end
    table.sort(l, function(a, b) return a.d < b.d end)
    local out = {}
    for i = 1, math.min(n or 5, #l) do
        local p = l[i].p
        out[i] = {
            key = keyPrefix .. ":" .. l[i].i,
            name = p.name,
            zone = Cat.ZoneName(p.map, p.x, p.y),
            kind = kind,
            icon = icon,
            map = p.map,
            x = p.x,
            y = p.y,
            faction = p.faction,
            transient = true,
        }
    end
    return out
end

function Cat.NearestRestAreas(n)
    return nearestFrom(TransitGraph.restAreas, "Rest area", "inn", "rest", n)
end

function Cat.NearestMailboxes(n)
    return nearestFrom(TransitGraph.mailboxes, "Mailbox", "mail", "mail", n)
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
--  Questie townsfolk (bank, auction house, class trainer, repair)
-------------------------------------------------------------------------------
Cat.SERVICES = {
    { key = "bank", label = "Bank", short = "Bank", icon = "coins", list = "Banker" },
    { key = "auction", label = "Auction house", short = "Auction", icon = "gavel", list = "Auctioneer" },
    { key = "trainer", label = "Class trainer", short = "Trainer", icon = "book", class = true },
    { key = "repair", label = "Repair", short = "Repair", icon = "anvil", list = "Repair" },
}
local function questie()
    local L = QuestieLoader
    local mods = type(L) == "table" and rawget(L, "_modules")
    if type(mods) ~= "table" then return nil end
    local T, DB, Z = mods.Townsfolk, mods.QuestieDB, mods.ZoneDB
    if type(T) ~= "table" or type(DB) ~= "table" or type(Z) ~= "table" then return nil end
    if type(DB.QueryNPCSingle) ~= "function" or type(Z.GetUiMapIdByAreaId) ~= "function" then return nil end
    return T, DB, Z
end
local function serviceIds(svc)
    local T = questie()
    if not T then return nil end
    local ids
    if svc.class then
        local c = type(T.classSpecificTownsfolk) == "table" and T.classSpecificTownsfolk[State.Class() or ""]
        ids = type(c) == "table" and c["Class Trainer"]
    else
        ids = type(T.townsfolk) == "table" and T.townsfolk[svc.list]
    end
    if type(ids) == "table" and #ids > 0 then return ids end
    return nil
end
-- services that have data right now (empty when Questie is absent)
function Cat.Services()
    local out = {}
    for _, s in ipairs(Cat.SERVICES) do if serviceIds(s) then out[#out + 1] = s end end
    return out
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

-- the n nearest spawns (straight line, player's continent) of a service; yields inside a job
function Cat.ServiceCandidates(svc, n)
    local ids = serviceIds(svc)
    local _, DB, Z = questie()
    local map, px, py = State.PlayerPos()
    if not (ids and DB and map) then return {} end
    local s = side()
    local list, uiOf = {}, {}
    local t0 = HP.Clock()
    for i, id in ipairs(ids) do
        local okF, fr = pcall(DB.QueryNPCSingle, id, "friendlyToFaction")
        fr = okF and fr or nil
        if fr == nil or fr == "AH" or (fr == "A" and s == 1) or (fr == "H" and s == 2) then
            local okS, spawns = pcall(DB.QueryNPCSingle, id, "spawns")
            if okS and type(spawns) == "table" then
                for area, pts in pairs(spawns) do
                    local ui = uiOf[area]
                    if ui == nil then
                        local okU, u = pcall(Z.GetUiMapIdByAreaId, Z, area)
                        ui = (okU and Num(u)) or false
                        uiOf[area] = ui
                    end
                    local c = ui and mapCorners(ui)
                    if c and c.cont == map and type(pts) == "table" then
                        for _, p in ipairs(pts) do
                            if type(p) == "table" and Num(p[1]) and Num(p[2]) then
                                local wx, wy = c.x0 + p[2] / 100 * (c.x1 - c.x0), c.y0 + p[1] / 100 * (c.y1 - c.y0)
                                list[#list + 1] = { id = id, x = wx, y = wy, d = hyp(px, py, wx, wy) }
                            end
                        end
                    end
                end
            end
        end
        if i % 50 == 0 and HP.CanYield() then HP.Slice(t0) end
    end
    table.sort(list, function(a, b) return a.d < b.d end)
    local out, seen = {}, {}
    for _, c in ipairs(list) do
        if #out >= (n or 3) then break end
        if not seen[c.id] then
            seen[c.id] = true
            local okN, name = pcall(DB.QueryNPCSingle, c.id, "name")
            local nm = (okN and type(name) == "string") and name or svc.label
            out[#out + 1] = { key = "npc:" .. c.id, name = nm, zone = Cat.ZoneName(map, c.x, c.y), kind = svc.label, icon = svc.icon,
                map = map, x = c.x, y = c.y, transient = true }
        end
    end
    return out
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
                local ctx = State.BuildCtx(e)
                if not ctx then cb(nil, "no position here (inside an instance?)"); return end
                ctx.bans, ctx.noAlternatives = WS.Nav.SettingBans(), true
                local r = Router.Plan(TransitGraph, ctx)
                if r.best and (not bestS or r.best.seconds < bestS) then best, bestS = e, r.best.seconds end
            end
        end
        if not best then cb(nil, "no way found"); return end
        local ctx, info = State.BuildCtx(best)
        if not ctx then cb(nil, info); return end
        ctx.bans = WS.Nav.SettingBans()
        local res = Router.Plan(TransitGraph, ctx)
        if not res.best then cb(nil, "no way found"); return end
        cb(res, ctx, info, best)
    end)
end
