-------------------------------------------------------------------------------
--  Transit Core/Adapters/QuestiePOI.lua - Optional read-only POI provider
--  adapter for Questie. Lazily inspects QuestieLoader._modules under pcall,
--  mutates zero globals or external tables, and requires zero TOC OptionalDeps.
--  Supports: rest (Innkeeper), mail (Mailbox), bank (Banker),
--  auction (Auctioneer), trainer (Class Trainer, class-filtered), repair.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS

local sqrt, floor = math.sqrt, math.floor
local YIELD_EVERY = 50
local OBJ_DEDUP_YARDS = 10
local HUB_FACTION_RADIUS = 350

local CAT_SPEC = {
    { key = "rest",    list = "Innkeeper",  kind = "npc",    fallback = "Rest area" },
    { key = "mail",    list = "Mailbox",    kind = "object", fallback = "Mailbox" },
    { key = "bank",    list = "Banker",     kind = "npc",    fallback = "Bank" },
    { key = "auction", list = "Auctioneer", kind = "npc",    fallback = "Auction house" },
    { key = "trainer", list = "Class Trainer", kind = "npc", class = true, fallback = "Class trainer" },
    { key = "repair",  list = "Repair",     kind = "npc",    fallback = "Repair" },
}
local SPEC_BY_KEY = {}
for _, s in ipairs(CAT_SPEC) do SPEC_BY_KEY[s.key] = s end

local function hyp(ax, ay, bx, by)
    local dx, dy = ax - bx, ay - by
    return sqrt(dx * dx + dy * dy)
end

local num = WS.Num                 -- finite plain numbers only (Core/State.lua)
local quiet = WS.Quiet

-- Lazily resolve QuestieLoader._modules strictly read-only via rawget (zero writes).
local function getModulesImpl()
    local L = rawget(_G, "QuestieLoader")
    if type(L) ~= "table" then return nil end
    local mods = rawget(L, "_modules")
    if type(mods) ~= "table" then return nil end
    local T = rawget(mods, "Townsfolk")
    local DB = rawget(mods, "QuestieDB")
    local Z = rawget(mods, "ZoneDB")
    if type(T) ~= "table" or type(DB) ~= "table" or type(Z) ~= "table" then return nil end
    if type(DB.QueryNPCSingle) ~= "function" or type(Z.GetUiMapIdByAreaId) ~= "function" then return nil end
    return T, DB, Z
end

local function getModules()
    local ok, T, DB, Z = pcall(getModulesImpl)
    if not ok or not T then return nil end
    return T, DB, Z
end

local function hasIds(t)
    if type(t) ~= "table" then return false end
    return next(t) ~= nil
end

local function idsForSpecImpl(T, DB, spec, cls)
    if not (T and DB and spec) then return nil end
    if spec.kind == "object" and type(DB.QueryObjectSingle) ~= "function" then return nil end
    local ids
    if spec.class then
        if type(cls) ~= "string" or cls == "" then return nil end
        local byClass = rawget(T, "classSpecificTownsfolk")
        local c = type(byClass) == "table" and rawget(byClass, cls)
        ids = type(c) == "table" and rawget(c, spec.list)
    else
        local tf = rawget(T, "townsfolk")
        ids = type(tf) == "table" and rawget(tf, spec.list)
    end
    if hasIds(ids) then return ids end
    return nil
end

local function idsForSpec(T, DB, spec, cls)
    local ok, ids = pcall(idsForSpecImpl, T, DB, spec, cls)
    if not ok then return nil end
    return ids
end

local function collectIdListImpl(ids)
    if type(ids) ~= "table" then return {} end
    local out = {}
    if #ids > 0 then
        for i = 1, #ids do
            local id = ids[i]
            if num(id) then out[#out + 1] = id end
        end
    else
        for k, v in pairs(ids) do
            if num(k) and v then out[#out + 1] = k end
        end
        table.sort(out)
    end
    return out
end

local function collectIdList(ids)
    local ok, out = pcall(collectIdListImpl, ids)
    if ok and type(out) == "table" then return out end
    return {}
end

-- Cached C_Map.GetWorldPosFromMapPos corners per UiMapID.
local corners = {}
local function mapCorners(uiMapId)
    local c = corners[uiMapId]
    if c ~= nil then return c or nil end
    c = false
    if C_Map and C_Map.GetWorldPosFromMapPos and CreateVector2D then
        local ok0, cont, w0 = quiet("GetWorldPosFromMapPos", C_Map.GetWorldPosFromMapPos, uiMapId, CreateVector2D(0, 0))
        local ok1, _, w1 = quiet("GetWorldPosFromMapPos", C_Map.GetWorldPosFromMapPos, uiMapId, CreateVector2D(1, 1))
        if ok0 and ok1 and w0 and w1 and num(cont) and num(w0.x) and num(w0.y) and num(w1.x) and num(w1.y) then
            c = { cont = cont, x0 = w0.x, y0 = w0.y, x1 = w1.x, y1 = w1.y }
        end
    end
    corners[uiMapId] = c
    return c or nil
end

-- Map Questie friendlyToFaction string to numeric faction code:
-- "A" -> 1 (Alliance), "H" -> 2 (Horde), "AH" or nil -> 3 (both), other (e.g. "") -> 0 (hostile/unsafe)
local function parseFriendly(fr)
    if fr == nil or fr == "AH" then return 3 end
    if fr == "A" then return 1 end
    if fr == "H" then return 2 end
    return 0
end

local function factionMatches(fac, side)
    if fac == 3 then return true end
    if fac == 1 or fac == 2 then return side == fac end
    return false
end

-- Infer town faction for unflagged object spawns (e.g. mailboxes without friendlyToFaction)
-- using nearby TransitGraph hubs when TransitGraph is loaded.
local function inferHubFaction(map, x, y)
    local g = rawget(_G, "TransitGraph")
    local hubs = type(g) == "table" and g.hubs
    if type(hubs) ~= "table" then return 3 end
    local hasA, hasH = false, false
    for _, h in ipairs(hubs) do
        if type(h) == "table" and h.map == map and num(h.x) and num(h.y) and hyp(x, y, h.x, h.y) <= HUB_FACTION_RADIUS then
            if h.faction == 1 or h.faction == 3 then hasA = true end
            if h.faction == 2 or h.faction == 3 then hasH = true end
            if hasA and hasH then return 3 end
        end
    end
    if hasA and not hasH then return 1 end
    if hasH and not hasA then return 2 end
    return 3
end

local function isAvailable()
    return getModules() ~= nil
end

local function categories(cls)
    local T, DB = getModules()
    if not T then return {} end
    local out = {}
    for _, spec in ipairs(CAT_SPEC) do
        if idsForSpec(T, DB, spec, cls) then
            out[#out + 1] = spec.key
        end
    end
    return out
end

-- Projected spawns { id, x, y, faction } of one category on one continent, every faction
-- (filtered per query), cached per QuestieDB table and (catKey, continent, class): the
-- Questie scan runs once per session per key, names stay lazy (limit winners only).
local spawnCache = setmetatable({}, { __mode = "k" })

local function projectOneId(id, isObj, queryFn, Z, map, uiOf, list)
    local fac, needInfer = 3, false
    local okF, fr = pcall(queryFn, id, "friendlyToFaction")
    if isObj then
        if okF and type(fr) == "string" then
            fac = parseFriendly(fr)
        else
            needInfer = true
        end
    else
        fac = okF and parseFriendly(fr) or 0
    end

    if not (needInfer or fac ~= 0) then return end
    local okS, spawns = pcall(queryFn, id, "spawns")
    if not (okS and type(spawns) == "table") then return end

    for area, pts in pairs(spawns) do
        local ui = uiOf[area]
        if ui == nil then
            local okU, u = pcall(Z.GetUiMapIdByAreaId, Z, area)
            ui = (okU and num(u)) or false
            uiOf[area] = ui
        end
        local c = ui and mapCorners(ui)
        if c and c.cont == map and type(pts) == "table" then
            for _, p in ipairs(pts) do
                if type(p) == "table" and num(p[1]) and num(p[2]) then
                    local wx = num(c.x0 + p[2] / 100 * (c.x1 - c.x0))
                    local wy = num(c.y0 + p[1] / 100 * (c.y1 - c.y0))
                    if wx and wy then
                        local sf = needInfer and inferHubFaction(map, wx, wy) or fac
                        if sf ~= 0 then
                            list[#list + 1] = { id = id, x = wx, y = wy, faction = sf }
                        end
                    end
                end
            end
        end
    end
end

local function projectSpawns(spec, DB, Z, map, rawIds)
    local isObj = spec.kind == "object"
    local okQ, queryFn = pcall(function() return isObj and DB.QueryObjectSingle or DB.QueryNPCSingle end)
    if not okQ or type(queryFn) ~= "function" then return {} end
    local ids = collectIdList(rawIds)
    local HP = WS.Heap
    local t0 = (HP and type(HP.Clock) == "function") and HP.Clock() or 0
    local list, uiOf = {}, {}

    for i = 1, #ids do
        -- Per-ID projection runs under pcall BEFORE yielding (Lua 5.1 forbids yielding across pcall).
        pcall(projectOneId, ids[i], isObj, queryFn, Z, map, uiOf, list)

        if i % YIELD_EVERY == 0 and HP and type(HP.CanYield) == "function" and HP.CanYield() then
            HP.Slice(t0)
        end
    end
    return list
end

local function cachedSpawns(spec, catKey, T, DB, Z, map, cls)
    local rawIds = idsForSpec(T, DB, spec, cls)
    if not rawIds then return nil end
    local byDb = spawnCache[DB]
    if not byDb then byDb = {}; spawnCache[DB] = byDb end
    local key = catKey .. ":" .. tostring(map) .. ":" .. (spec.class and tostring(cls) or "")
    local list = byDb[key]
    if not list then
        list = projectSpawns(spec, DB, Z, map, rawIds)
        byDb[key] = list               -- stored only once complete (a dropped coroutine leaves no partial list)
    end
    return list
end

local function selectNearest(spec, DB, spawns, map, px, py, side, limit, catKey)
    local isObj = spec.kind == "object"
    local queryFn = isObj and DB.QueryObjectSingle or DB.QueryNPCSingle
    if type(queryFn) ~= "function" then return {} end
    local list = {}
    for i = 1, #spawns do
        local sp = spawns[i]
        if factionMatches(sp.faction, side) and num(sp.x) and num(sp.y) then
            local d = num(hyp(px, py, sp.x, sp.y))
            if d then
                list[#list + 1] = { id = sp.id, x = sp.x, y = sp.y, faction = sp.faction, d = d }
            end
        end
    end

    table.sort(list, function(a, b)
        if a.d ~= b.d then return a.d < b.d end
        return a.id < b.id
    end)

    local maxN = num(limit) or 5
    local out, seenNpc, nameCache = {}, {}, {}
    for _, c in ipairs(list) do
        if #out >= maxN then break end
        local skip = false
        if isObj then
            for _, prev in ipairs(out) do
                if hyp(prev.x, prev.y, c.x, c.y) <= OBJ_DEDUP_YARDS then
                    skip = true
                    break
                end
            end
        else
            if seenNpc[c.id] then skip = true end
        end
        if not skip then
            if not isObj then seenNpc[c.id] = true end
            local nm = nameCache[c.id]
            if nm == nil then
                local okN, raw = pcall(queryFn, c.id, "name")
                nm = (okN and type(raw) == "string" and not WS.IsSecret(raw) and raw ~= "") and raw or spec.fallback
                nameCache[c.id] = nm
            end
            local key = isObj
                and ("obj:" .. tostring(c.id) .. ":" .. tostring(floor(c.x + 0.5)) .. ":" .. tostring(floor(c.y + 0.5)))
                or ("npc:" .. tostring(c.id))
            out[#out + 1] = {
                key = key,
                name = nm,
                map = map,
                x = c.x,
                y = c.y,
                category = catKey,
                dist = c.d,
                faction = c.faction,
            }
        end
    end
    return out
end

local function findNearest(catKey, map, px, py, side, cls, limit)
    local spec = SPEC_BY_KEY[catKey]
    if not spec or not (num(map) and num(px) and num(py)) then return {} end
    local T, DB, Z = getModules()
    if not T then return {} end
    local spawns = cachedSpawns(spec, catKey, T, DB, Z, map, cls)
    if not spawns then return {} end

    local ok, out = pcall(selectNearest, spec, DB, spawns, map, px, py, side, limit, catKey)
    if ok and type(out) == "table" then return out end
    return {}
end

local provider = {
    id = "questie",
    priority = 10,
    IsAvailable = isAvailable,
    Categories = categories,
    FindNearest = findNearest,
}

if WS.POI and type(WS.POI.RegisterProvider) == "function" then
    WS.POI.RegisterProvider(provider)
end
