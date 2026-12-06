-------------------------------------------------------------------------------
--  Transit Core/POI.lua - Anti-corruption layer for optional Point-of-Interest
--  providers (rest areas, mailboxes, banks, auction houses, class trainers,
--  repair vendors). UI and Core modules query WS.POI and never depend on any
--  third-party addon directly.
-------------------------------------------------------------------------------
local WS = Transit or {}
Transit = WS
local POI = {}
WS.POI = POI

local sqrt = math.sqrt
local DEDUP_YARDS = 10
local CONTINENT = { [0] = "Eastern Kingdoms", [1] = "Kalimdor", [369] = "Deeprun Tram", [2991] = "Zephras Isle" }

-- Standard categories in display order (Contract 1)
local CATEGORIES = {
    { key = "rest",    label = "Rest area",     short = "Rest",    icon = "inn" },
    { key = "mail",    label = "Mailbox",       short = "Mail",    icon = "mail" },
    { key = "bank",    label = "Bank",          short = "Bank",    icon = "coins" },
    { key = "auction", label = "Auction house", short = "Auction", icon = "gavel" },
    { key = "trainer", label = "Class trainer", short = "Trainer", icon = "book" },
    { key = "repair",  label = "Repair",        short = "Repair",  icon = "anvil" },
}
POI.CATEGORIES = CATEGORIES

local BY_KEY = {}
for _, c in ipairs(CATEGORIES) do BY_KEY[c.key] = c end

local providers = {}
local nextOrder = 0
local zoneResolver = nil

local function num(v)
    if WS.Num then return WS.Num(v) end
    if type(v) ~= "number" or v ~= v then return nil end
    return v
end

local function hyp(ax, ay, bx, by)
    local dx, dy = ax - bx, ay - by
    return sqrt(dx * dx + dy * dy)
end

local function defaultClass(cls)
    if cls ~= nil then return cls end
    local st = WS.State
    if st and type(st.Class) == "function" then return st.Class() end
    return nil
end

local function resolveZone(map, x, y)
    if zoneResolver then
        local ok, name = pcall(zoneResolver, map, x, y)
        if ok and type(name) == "string" and name ~= "" then return name end
    end
    return CONTINENT[map] or "Unknown"
end

local function sortProviders()
    table.sort(providers, function(a, b)
        local pa, pb = a.priority or 0, b.priority or 0
        if pa ~= pb then return pa > pb end
        return a._order < b._order
    end)
end

local function providerAvailable(p)
    if type(p.IsAvailable) ~= "function" then return false end
    local ok, avail = pcall(p.IsAvailable)
    return ok and avail and true or false
end

local function providerCategories(p, cls)
    if type(p.Categories) ~= "function" then return nil end
    local ok, cats = pcall(p.Categories, cls)
    if not (ok and type(cats) == "table") then return nil end
    return cats
end

local function providerSupports(p, catKey, cls)
    local cats = providerCategories(p, cls)
    if not cats then return false end
    for _, k in ipairs(cats) do
        if k == catKey then return true end
    end
    return false
end

function POI.SetZoneResolver(fn)
    zoneResolver = type(fn) == "function" and fn or nil
end

function POI.Category(catKey)
    return BY_KEY[catKey]
end

function POI.RegisterProvider(provider)
    if type(provider) ~= "table" or type(provider.id) ~= "string" or provider.id == "" then return false end
    if type(provider.IsAvailable) ~= "function" or type(provider.Categories) ~= "function" or type(provider.FindNearest) ~= "function" then
        return false
    end
    for i, existing in ipairs(providers) do
        if existing.id == provider.id then
            providers[i] = {
                id = provider.id,
                priority = num(provider.priority) or 0,
                IsAvailable = provider.IsAvailable,
                Categories = provider.Categories,
                FindNearest = provider.FindNearest,
                _order = existing._order,
            }
            sortProviders()
            return true
        end
    end
    nextOrder = nextOrder + 1
    providers[#providers + 1] = {
        id = provider.id,
        priority = num(provider.priority) or 0,
        IsAvailable = provider.IsAvailable,
        Categories = provider.Categories,
        FindNearest = provider.FindNearest,
        _order = nextOrder,
    }
    sortProviders()
    return true
end

function POI.UnregisterProvider(id)
    for i = #providers, 1, -1 do
        if providers[i].id == id then
            table.remove(providers, i)
            return true
        end
    end
    return false
end

-- Active categories in standard display order; empty table when no provider is available.
function POI.Categories(cls)
    cls = defaultClass(cls)
    local active = {}
    for _, p in ipairs(providers) do
        if providerAvailable(p) then
            local cats = providerCategories(p, cls)
            if cats then
                for _, k in ipairs(cats) do
                    if BY_KEY[k] then active[k] = true end
                end
            end
        end
    end
    local out = {}
    for _, c in ipairs(CATEGORIES) do
        if active[c.key] then
            out[#out + 1] = { key = c.key, label = c.label, short = c.short, icon = c.icon }
        end
    end
    return out
end

function POI.HasCategory(catKey, cls)
    if type(catKey) ~= "string" or not BY_KEY[catKey] then return false end
    cls = defaultClass(cls)
    for _, p in ipairs(providers) do
        if providerAvailable(p) and providerSupports(p, catKey, cls) then
            return true
        end
    end
    return false
end

local function factionAllowed(fac, side)
    if fac == nil then return true end
    if fac == 3 then return true end
    if fac == 1 or fac == 2 then return side == fac end
    return false
end

-- Query active providers, merge & dedupe within 10 yd (higher provider priority wins),
-- sort by distance, and return up to `limit` normalized entries.
-- Coroutine-yield safe: does not wrap provider.FindNearest in pcall while yielding is active
-- (Lua 5.1 forbids yielding across a pcall C-call boundary).
function POI.FindNearest(catKey, map, x, y, side, cls, limit)
    local cat = BY_KEY[catKey]
    if not cat then return {} end
    if not (num(map) and num(x) and num(y)) then return {} end
    if type(cls) == "number" and limit == nil then
        limit, cls = cls, nil
    end
    cls = defaultClass(cls)
    limit = num(limit) or 5
    if limit <= 0 then return {} end

    local HP = WS.Heap
    local canYield = HP and type(HP.CanYield) == "function" and HP.CanYield() or false
    local kept = {}

    for _, p in ipairs(providers) do
        if providerAvailable(p) and providerSupports(p, catKey, cls) then
            local items
            if canYield then
                items = p.FindNearest(catKey, map, x, y, side, cls, limit)
            else
                local ok, res = pcall(p.FindNearest, catKey, map, x, y, side, cls, limit)
                if ok then items = res end
            end
            if type(items) == "table" then
                -- Sort this provider's hits by distance so closer spawns win within the same priority tier
                local batch = {}
                for idx, e in ipairs(items) do
                    if type(e) == "table" and num(e.map) == map and num(e.x) and num(e.y) and factionAllowed(e.faction, side) then
                        local d = num(e.dist) or hyp(x, y, e.x, e.y)
                        batch[#batch + 1] = { e = e, d = d, idx = idx }
                    end
                end
                table.sort(batch, function(a, b)
                    if a.d ~= b.d then return a.d < b.d end
                    return a.idx < b.idx
                end)
                for _, item in ipairs(batch) do
                    local e = item.e
                    local dup = false
                    for _, k in ipairs(kept) do
                        if k.map == e.map and hyp(k.x, k.y, e.x, e.y) <= DEDUP_YARDS then
                            dup = true
                            break
                        end
                    end
                    if not dup then
                        local z = (type(e.zone) == "string" and e.zone ~= "") and e.zone or resolveZone(e.map, e.x, e.y)
                        kept[#kept + 1] = {
                            key = (type(e.key) == "string" and e.key ~= "") and e.key or (catKey .. ":" .. p.id .. ":" .. (#kept + 1)),
                            name = (type(e.name) == "string" and e.name ~= "") and e.name or cat.label,
                            zone = z,
                            kind = (type(e.kind) == "string" and e.kind ~= "") and e.kind or cat.label,
                            icon = (type(e.icon) == "string" and e.icon ~= "") and e.icon or cat.icon,
                            map = e.map,
                            x = e.x,
                            y = e.y,
                            category = catKey,
                            dist = item.d,
                            faction = e.faction,
                            transient = true,
                            _prio = p.priority,
                        }
                    end
                end
            end
        end
    end

    table.sort(kept, function(a, b)
        if a.dist ~= b.dist then return a.dist < b.dist end
        if a._prio ~= b._prio then return a._prio > b._prio end
        return a.name < b.name
    end)

    local out = {}
    local n = #kept < limit and #kept or limit
    for i = 1, n do
        local k = kept[i]
        k._prio = nil
        out[i] = k
    end
    return out
end
