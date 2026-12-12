-------------------------------------------------------------------------------
--  Transit UI/Catalog.lua - the places the search knows: flight masters,
--  docks, portals and inns from the graph (the player's faction only), quick
--  destinations (home, nearest flight master, map pin, capitals), recents,
--  favourites, the 25 dungeon and raid entrances, and services from active POI
--  providers via WS.POI (Core/POI.lua).
--  Entry: { key, name, zone, kind, icon, map, x, y, rank [, sub] }; an entry with
--  `action = "fastest:<id>"` is a service row ("Nearest Bank"), not a place.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local Cat = {}
WS.Catalog = Cat
local State, Router, Jobs = WS.State, WS.Router, WS.Jobs
local Quiet, Num = WS.Quiet, WS.Num

local floor, sqrt = math.floor, math.sqrt
local CONTINENT = { [0] = "Eastern Kingdoms", [1] = "Kalimdor", [369] = "Deeprun Tram", [2991] = "Zephras Isle" }
local CAPITAL_SIDE = { Orgrimmar = 2, ["Thunder Bluff"] = 2, Undercity = 2, Stormwind = 1, Ironforge = 1, Darnassus = 1 }
local KIND_ICON = { boat = "boat", zeppelin = "zeppelin", tram = "tram" }
local RECENT_MAX = 6
local FAVORITE_MAX = 12

local function hyp(ax, ay, bx, by) local dx, dy = ax - bx, ay - by; return sqrt(dx * dx + dy * dy) end
local function trim(s) return (string.gsub(s or "", "^%s*(.-)%s*$", "%1")) end
local function stripParens(s)
    s = string.gsub(s, "%s*%b()", "")
    if string.find(s, "[()]") then s = string.gsub((string.gsub(s, "[()]+", " ")), "%s+", " ") end
    return trim(s)
end
local function cap(s) return string.upper(string.sub(s, 1, 1)) .. string.sub(s, 2) end
-- the part before " (", ")" and ", "
function Cat.Town(name)
    if WS.IsSecret(name) or type(name) ~= "string" then return "" end
    local t = trim(string.match(name, "^[^,()]*") or "")
    if t ~= "" then return t end
    return trim(string.match(stripParens(name), "^[^,()]*") or "")
end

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
--  Tokens and aliases
-------------------------------------------------------------------------------
-- "grom'gol" -> words { grom, gol }, joined { gromgol }; "light's hope" -> { light, hope }, { lights }.
-- A lone letter after an apostrophe (the possessive s) is not a word. Input is lower case.
local function tokens(str)
    local words, joined = {}, {}
    for raw in string.gmatch(str or "", "[%w']+") do
        local whole = string.gsub(raw, "'", "")
        if whole ~= raw and whole ~= "" then joined[#joined + 1] = whole end
        for part in string.gmatch(raw, "[%w]+") do
            if not (#part == 1 and #words > 0 and string.find(raw, "'" .. part .. "$")) then words[#words + 1] = part end
        end
    end
    return words, joined
end
local function initialsOf(words)
    local t = {}
    for i, w in ipairs(words) do t[i] = string.sub(w, 1, 1) end
    return table.concat(t)
end

-- Clean-room WoW Forever (1.60.1) abbreviations. alias -> the town (or dungeon) names it points at, first = primary.
local TOWN_ALIAS = {
    sw = { "stormwind" }, ["if"] = { "ironforge" }, darn = { "darnassus" }, org = { "orgrimmar" }, og = { "orgrimmar" },
    tb = { "thunder bluff" }, uc = { "undercity" }, shatt = { "dalaran" }, dal = { "dalaran" },
    val = { "zephras isle" }, zep = { "zephras isle" }, zephras = { "zephras isle" },
    xr = { "crossroads" }, ss = { "southshore" }, tm = { "tarren mill" }, gg = { "grom'gol" }, bb = { "booty bay" },
    mh = { "menethil harbor" }, gadz = { "gadgetzan" }, gad = { "gadgetzan" }, rat = { "ratchet" }, aub = { "auberdine" },
    ther = { "theramore" }, lhc = { "light's hope chapel" }, tp = { "thorium point" }, karg = { "kargath" },
    ch = { "cenarion hold" }, mr = { "marshal's refuge", "moonglade", "nighthaven" }, moon = { "moonglade", "nighthaven" },
    ever = { "everlook" }, ston = { "stonard" }, neth = { "nethergarde keep" },
}
local DUNGEON_ALIAS = {
    zg = { "zul'gurub" }, mc = { "molten core" }, bwl = { "blackwing lair" }, brd = { "blackrock depths" },
    lbrs = { "blackrock spire" }, ubrs = { "blackrock spire" }, brm = { "blackrock spire", "blackrock depths" },
    ony = { "onyxia's lair" }, aq20 = { "ruins of ahn'qiraj" }, aq40 = { "ahn'qiraj temple" },
    aq = { "ahn'qiraj temple", "ruins of ahn'qiraj" }, naxx = { "naxxramas" }, strat = { "stratholme" },
    scholo = { "scholomance" }, sm = { "scarlet monastery" }, dm = { "dire maul" }, vc = { "deadmines" },
    deadmines = { "deadmines" }, wc = { "wailing caverns" }, sfk = { "shadowfang keep" }, bfd = { "blackfathom deeps" },
    gnomer = { "gnomeregan" }, rfk = { "razorfen kraul" }, rfd = { "razorfen downs" }, uld = { "uldaman" },
    zf = { "zul'farrak" }, mara = { "maraudon" }, st = { "sunken temple" }, rfc = { "ragefire chasm" },
    stock = { "stormwind stockade" }, stocks = { "stormwind stockade" },
}
-- names the client calls a dungeon by that differ from the data's
local ALT_NAMES = { deadmines = "the deadmines", ["stormwind stockade"] = "the stockade" }
-- zone abbreviations: alias -> text found in the zone name
local ZONE_ALIAS = { stv = "stranglethorn", wpl = "western plaguelands", epl = "eastern plaguelands" }

-- target name -> { { alias, score }, ... }; 2 letter aliases score highest (96), then 95, 94, 93; a second target is 1 less
local aliasByTarget = {}
do
    for _, map in ipairs({ TOWN_ALIAS, DUNGEON_ALIAS }) do
        for alias, targets in pairs(map) do
            local base = #alias <= 2 and 96 or #alias == 3 and 95 or #alias == 4 and 94 or 93
            for i, target in ipairs(targets) do
                local l = aliasByTarget[target]
                if not l then l = {}; aliasByTarget[target] = l end
                l[#l + 1] = { alias, i == 1 and base or base - 1 }
            end
        end
    end
end

-- the words, initials and joined (apostrophe-less) form of an entry's name and zone, and its aliases
local function index(e, ltown)
    e.lname, e.lzone = string.lower(e.name), string.lower(e.zone or "")
    local words = tokens(e.lname)
    local alt = ALT_NAMES[e.lname]
    if alt then for _, w in ipairs((tokens(alt))) do words[#words + 1] = w end end
    e.words, e.initials = words, initialsOf(tokens(e.lname))
    e.joined = (string.gsub(e.lname, "[' ]", ""))
    local zwords, zjoined = tokens(e.lzone)
    for _, j in ipairs(zjoined) do zwords[#zwords + 1] = j end        -- "ungoro" next to "un" "goro"
    e.zwords, e.zinitials = zwords, initialsOf((tokens(e.lzone)))
    e.zjoined = (string.gsub(e.lzone, "[' ]", ""))
    ltown = ltown or string.lower(Cat.Town(e.name))
    e.ltown = ltown
    local list = aliasByTarget[ltown]
    if list then
        e.aliases = {}
        for _, a in ipairs(list) do if not e.aliases[a[1]] or e.aliases[a[1]] < a[2] then e.aliases[a[1]] = a[2] end end
    end
end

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
                local town, mode, to = string.match(h.name, "^(.-)%s*%((%a+) to (.+)%)%s*$")
                e.name = town and (town .. " to " .. to) or h.name
                e.kind, e.icon, e.rank = mode and cap(mode) or "Dock", KIND_ICON[mode or ""] or "boat", 2
                e.zone = Cat.ZoneName(h.map, h.x, h.y)
            else
                e.name, e.kind, e.icon, e.rank = stripParens(h.name), "Portal", "portal", 3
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
    -- the 5-man dungeon and raid entrances (DB2 Map.csv, both factions)
    if type(TransitGraph.dungeons) == "table" then
        for _, d in ipairs(TransitGraph.dungeons) do
            if type(d.name) == "string" and Num(d.map) and Num(d.x) and Num(d.y) then
                local raid = d.kind == "raid"
                list[#list + 1] = { key = d.id or ("dg:" .. d.name), name = d.name, zone = d.zone or Cat.ZoneName(d.map, d.x, d.y),
                    kind = raid and "raid" or "dungeon", icon = "castle", rank = 4, map = d.map, x = d.x, y = d.y,
                    sub = (d.zone or Cat.ZoneName(d.map, d.x, d.y)) .. (raid and " · Raid" or " · Dungeon"), dungeon = true }
            end
        end
    end
    for _, e in ipairs(list) do index(e, e.dungeon and string.lower(e.name) or nil) end
    built[k] = list
    return list
end

-------------------------------------------------------------------------------
--  Fuzzy search: exact, alias, prefix and word-start matches first, then
--  substrings, zone words, then letters in order. Several words must each match.
-------------------------------------------------------------------------------
local function wordStart(words, q)
    for _, w in ipairs(words) do if string.sub(w, 1, #q) == q then return true end end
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
    local alias = e.aliases and e.aliases[q]
    if alias then return alias end
    if string.sub(e.lname, 1, #q) == q or (e.joined and #q >= 3 and string.sub(e.joined, 1, #q) == q) then return 90 end
    if wordStart(e.words, q) then return 80 end
    if #q >= 2 and string.sub(e.initials, 1, #q) == q then return 70 end
    if string.find(e.lname, q, 1, true) then return 60 end
    local za = ZONE_ALIAS[q]
    if za and string.find(e.lzone, za, 1, true) then return 52 end
    if string.sub(e.lzone, 1, #q) == q or (#q >= 3 and string.sub(e.zjoined, 1, #q) == q) or wordStart(e.zwords, q) then return 50 end
    if #q >= 2 and string.sub(e.zinitials, 1, #q) == q then return 46 end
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

-------------------------------------------------------------------------------
--  Services as search rows: "flight", "fp" always; "bank", "ah", "mail", ... when a POI provider is
--  active. The row is an action (fastest of the nearest), never a coordinate entry.
-------------------------------------------------------------------------------
local SERVICES = {
    { id = "flight",  name = "Nearest Flight Master", icon = "feather", always = true, words = { "flight", "fp", "flight master", "flightmaster", "flight path", "flightpath" } },
    { id = "rest",    name = "Nearest Rest Area",     words = { "rest", "inn", "innkeeper" } },
    { id = "mail",    name = "Nearest Mailbox",       words = { "mail", "mailbox" } },
    { id = "bank",    name = "Nearest Bank",          words = { "bank" } },
    { id = "auction", name = "Nearest Auction House", words = { "auction", "ah", "auction house" } },
    { id = "trainer", name = "Nearest Class Trainer", words = { "trainer", "class trainer" } },
    { id = "repair",  name = "Nearest Repair",        words = { "repair", "anvil" } },
}
local function poiAvailable()
    local p = WS.POI
    if p and type(p.Available) == "function" then local ok, v = pcall(p.Available); return ok and v and true or false end
    return #Cat.Services() > 0
end
local function serviceMatches(svc, q)
    for _, w in ipairs(svc.words) do
        if w == q or (#q >= 4 and string.sub(w, 1, #q) == q) then return true end
    end
    return false
end
local function serviceRows(q)
    local rows, active = {}, nil
    for _, svc in ipairs(SERVICES) do
        if serviceMatches(svc, q) then
            local cat
            if not svc.always then
                if not poiAvailable() then break end
                if not active then
                    active = {}
                    for _, c in ipairs(Cat.Services()) do active[c.key] = c end
                end
                cat = active[svc.id]
            end
            if svc.always or cat then
                rows[#rows + 1] = { key = "svc:" .. svc.id, name = svc.name, zone = "", kind = "Nearby", icon = svc.icon or (cat and cat.icon) or "pin",
                    sub = "Plans the fastest of the nearest", rank = -1, lname = string.lower(svc.name), action = "fastest:" .. svc.id }
            end
        end
    end
    return rows
end
Cat.ServiceRows = serviceRows

-- opts.places: coordinate entries only (no service rows)
function Cat.Search(text, limit, opts)
    local q = string.lower(trim(text or ""))
    q = string.gsub(q, "%s+", " ")
    local out = {}
    if q == "" then return out end
    limit = limit or 6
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
    local res = (opts and opts.places) and {} or serviceRows(q)
    for i = 1, #out do
        if #res >= limit then break end
        res[#res + 1] = out[i].e
    end
    while #res > limit do table.remove(res) end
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
--  Recents (TransitDB.ui.recent) and favourites (TransitDB.ui.favorites), newest first. Both come
--  out of saved variables, so every entry is checked: a table with a string key and name and finite
--  map / x / y. Bad entries are dropped in place (the list's identity does not change).
-------------------------------------------------------------------------------
local function plainString(v) return type(v) == "string" and not WS.IsSecret(v) and v ~= "" end
local function cleanEntry(e)
    if type(e) ~= "table" or not plainString(e.key) or not plainString(e.name) then return nil end
    local map, x, y = Num(e.map), Num(e.x), Num(e.y)
    if not (map and x and y) then return nil end
    return { key = e.key, name = e.name, zone = plainString(e.zone) and e.zone or nil, kind = plainString(e.kind) and e.kind or nil,
        icon = plainString(e.icon) and e.icon or nil, sub = plainString(e.sub) and e.sub or nil, map = map, x = x, y = y }
end
-- keep the valid entries of list (cleaned copies written back in place), at most max of them
local function sanitize(list, max)
    local n = #list
    local kept, seen = {}, {}
    for i = 1, n do
        local c = cleanEntry(list[i])
        if c and not seen[c.key] and #kept < max then seen[c.key] = true; kept[#kept + 1] = c end
    end
    -- anything past #list (a hole in the middle) is cleared too
    local top = n
    for k in pairs(list) do if type(k) == "number" and k > top then top = k end end
    for i = 1, top do list[i] = kept[i] end
    return list
end
local function savedList(field, max)
    local s = WS.Nav.Settings()
    if type(s[field]) ~= "table" then s[field] = {} end
    return sanitize(s[field], max)
end

function Cat.Recent() return savedList("recent", RECENT_MAX) end
function Cat.PushRecent(e)
    if type(e) ~= "table" or e.transient or e.action then return end
    local c = cleanEntry(e)
    if not c then return end
    local r = Cat.Recent()
    for i = #r, 1, -1 do if r[i].key == c.key then table.remove(r, i) end end
    table.insert(r, 1, c)
    while #r > RECENT_MAX do table.remove(r) end
end

function Cat.Favorites()
    local s = WS.Nav.Settings()
    if type(s.favorites) ~= "table" then return {} end            -- not created until something is starred
    return sanitize(s.favorites, FAVORITE_MAX)
end
function Cat.IsFavorite(key)
    if type(key) ~= "string" then return false end
    for _, f in ipairs(Cat.Favorites()) do if f.key == key then return true end end
    return false
end
-- star or unstar an entry -> true when it is now a favourite (false for unstarred or an entry that cannot be saved)
function Cat.ToggleFavorite(e)
    if type(e) ~= "table" or e.transient or e.action then return false end
    local c = cleanEntry(e)
    if not c then return false end
    local s = WS.Nav.Settings()
    if type(s.favorites) ~= "table" then s.favorites = {} end
    local f = sanitize(s.favorites, FAVORITE_MAX)
    for i = #f, 1, -1 do
        if f[i].key == c.key then table.remove(f, i); return false end
    end
    table.insert(f, 1, c)
    while #f > FAVORITE_MAX do table.remove(f) end
    return true
end

-- a flight master that is known NOT to be discovered yet (some are recorded, this one is not)
function Cat.IsUndiscovered(e)
    if type(e) ~= "table" or e.kind ~= "Flight master" then return false end
    local h = hubIndex()[e.key]
    if not (h and h.kind == "fp" and h.taxiNode) then return false end
    local ok, known, n = pcall(State.KnownTaxi, true)
    if not ok or type(known) ~= "table" or not Num(n) or n <= 0 then return false end
    return not known[h.taxiNode]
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
                local ctx = WS.Nav.PlanCtx(e, { bans = WS.Nav.SettingBans() or false, noAlternatives = true, terrain = true, which = "origin" })
                if not ctx then cb(nil, "no position here (inside an instance?)"); return end
                local r = Router.Plan(TransitGraph, ctx)
                if r.best and (not bestS or r.best.seconds < bestS) then best, bestS = e, r.best.seconds end
            end
        end
        if not best then cb(nil, "no way found"); return end
        -- the plan the user follows: walking yards over terrain, as Nav.Plan
        local ctx, info = WS.Nav.PlanCtx(best, { bans = WS.Nav.SettingBans() or false, terrain = true })
        if not ctx then cb(nil, info); return end
        local res = Router.Plan(TransitGraph, ctx)
        if not res.best then cb(nil, "no way found"); return end
        cb(res, ctx, info, best)
    end)
end

WS.UI = WS.UI or {}
-- /transit <place> and Core/Commands.lua take coordinate entries only: no service rows
WS.UI.SearchPlaces = function(text, limit) return Cat.Search(text, limit, { places = true }) end
WS.UI.TownOf = Cat.Town
WS.UI.HomePlace = Cat.Home
