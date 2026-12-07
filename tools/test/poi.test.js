'use strict';
// Unit tests for Core/POI.lua (WS.POI anti-corruption layer) and
// Core/Adapters/QuestiePOI.lua (optional read-only Questie adapter).

const test = require('node:test');
const assert = require('node:assert/strict');
const { newState } = require('./lua-harness');

function makeBaseState(opts = {}) {
  const h = newState();
  h.file('Core/State.lua');          // WS.Num / WS.Quiet (POI and the Questie adapter keep no fallbacks)
  h.file('Core/Heap.lua');
  h.file('Core/Jobs.lua');
  if (opts.withStateMock) {
    h.exec(`
      Transit.State = {
        Class = function() return ${JSON.stringify(opts.cls || 'WARRIOR')} end,
      }
      function Transit.Print(m) __prints = __prints or {}; __prints[#__prints + 1] = m end
    `);
  } else {
    h.exec(`function Transit.Print(m) __prints = __prints or {}; __prints[#__prints + 1] = m end`);
  }
  h.file('Core/POI.lua');
  if (opts.loadQuestie !== false) h.file('Core/Adapters/QuestiePOI.lua');
  return h;
}

const MOCK_CMAP = `
  __mapCalls = 0
  function CreateVector2D(x, y) return { x = x, y = y } end
  -- Simple linear map rects: [uiMapID] = { cont, x0, x1, y0, y1 }
  -- wx = x0 + (uy/100) * (x1 - x0), wy = y0 + (ux/100) * (y1 - y0)
  local RECTS = {
    [1415] = { 0, 1000, 0, 1000, 0 },      -- Eastern Kingdoms test area: 0..1000 x 0..1000
    [1414] = { 1, 1000, 0, 1000, 0 },      -- Kalimdor test area: 0..1000 x 0..1000
  }
  C_Map = {
    GetWorldPosFromMapPos = function(id, v)
      __mapCalls = __mapCalls + 1
      local r = RECTS[id]
      if not r then return nil end
      return r[1], CreateVector2D(r[2] + v.y * (r[3] - r[2]), r[4] + v.x * (r[5] - r[4]))
    end,
  }
`;

test('no-provider state returns empty categories, false HasCategory, and empty FindNearest', () => {
  const h = makeBaseState({ withStateMock: true, cls: 'MAGE' });
  h.exec(`
    __out = {
      cats = Transit.POI.Categories(),
      catsExplicit = Transit.POI.Categories("MAGE"),
      hasRest = Transit.POI.HasCategory("rest"),
      hasMail = Transit.POI.HasCategory("mail"),
      hasBank = Transit.POI.HasCategory("bank"),
      hasAuction = Transit.POI.HasCategory("auction"),
      hasTrainer = Transit.POI.HasCategory("trainer"),
      hasRepair = Transit.POI.HasCategory("repair"),
      hasUnknown = Transit.POI.HasCategory("nonexistent"),
      nearest = Transit.POI.FindNearest("rest", 0, 500, 500, 1, "MAGE", 5),
      hasQuestieGlobal = rawget(_G, "QuestieLoader") ~= nil,
    }
  `);
  const o = h.json('__out');
  assert.deepEqual(o.cats, []);
  assert.deepEqual(o.catsExplicit, []);
  assert.equal(o.hasRest, false);
  assert.equal(o.hasMail, false);
  assert.equal(o.hasBank, false);
  assert.equal(o.hasAuction, false);
  assert.equal(o.hasTrainer, false);
  assert.equal(o.hasRepair, false);
  assert.equal(o.hasUnknown, false);
  assert.deepEqual(o.nearest, []);
  assert.equal(o.hasQuestieGlobal, false);
});

test('Questie adapter supports all 6 categories, class-filtered trainers, read-only access, and corner caching', () => {
  const h = makeBaseState({ withStateMock: true, cls: 'MAGE' });
  h.exec(MOCK_CMAP);
  h.exec(`
    local npcs = {
      -- Innkeepers (rest)
      [101] = { name = "Innkeeper Farley",  friendlyToFaction = "A",  spawns = { [12] = { { 40, 40 } } } }, -- (600, 600)
      [102] = { name = "Innkeeper Gryshka", friendlyToFaction = "H",  spawns = { [12] = { { 45, 45 } } } }, -- (550, 550)
      [103] = { name = "Innkeeper Skindle", friendlyToFaction = "AH", spawns = { [12] = { { 10, 10 } } } }, -- (900, 900)
      -- Bankers (bank)
      [201] = { name = "Olivia Burnside",   friendlyToFaction = "A",  spawns = { [12] = { { 50, 50 } } } }, -- (500, 500)
      -- Auctioneers (auction)
      [301] = { name = "Auctioneer Fitch",  friendlyToFaction = "A",  spawns = { [12] = { { 52, 50 } } } }, -- (500, 480)
      -- Class trainers (trainer)
      [401] = { name = "Zaldimar Wefhellt", friendlyToFaction = "A",  spawns = { [12] = { { 48, 50 } } } }, -- (500, 520) Mage
      [402] = { name = "Lyria Du Lac",      friendlyToFaction = "A",  spawns = { [12] = { { 49, 50 } } } }, -- (500, 510) Warrior
      -- Repair vendors (repair)
      [501] = { name = "Brother Danil",     friendlyToFaction = "A",  spawns = { [12] = { { 47, 49 } } } }, -- (510, 530)
      -- Different continent (Kalimdor, area 14 -> uiMap 1414 -> cont 1)
      [502] = { name = "Kalimdor Smith",    friendlyToFaction = "AH", spawns = { [14] = { { 50, 50 } } } },
    }
    local objs = {
      -- Single object ID with spawns in multiple towns (like real WoW mailboxes)
      [901] = { name = "Mailbox", friendlyToFaction = "AH", spawns = { [12] = { { 49, 49 }, { 20, 20 } } } }, -- (510,510) & (800,800)
    }

    local Townsfolk = {
      townsfolk = {
        Innkeeper  = { 101, 102, 103 },
        Mailbox    = { 901 },
        Banker     = { 201 },
        Auctioneer = { 301 },
        Repair     = { 501, 502 },
      },
      classSpecificTownsfolk = {
        MAGE    = { ["Class Trainer"] = { 401 } },
        WARRIOR = { ["Class Trainer"] = { 402 } },
      },
    }
    local QuestieDB = {
      QueryNPCSingle = function(id, field)
        if id == 999 then error("corrupt npc") end
        return npcs[id] and npcs[id][field]
      end,
      QueryObjectSingle = function(id, field)
        return objs[id] and objs[id][field]
      end,
    }
    local ZoneDB = {
      GetUiMapIdByAreaId = function(self, area)
        if area == 12 then return 1415 end
        if area == 14 then return 1414 end
        return nil
      end,
    }

    -- Trap any write to QuestieLoader or _modules to verify strictly read-only access
    QuestieLoader = setmetatable({
      _modules = setmetatable({
        Townsfolk = Townsfolk,
        QuestieDB = QuestieDB,
        ZoneDB = ZoneDB,
      }, { __newindex = function() error("mutated _modules!") end }),
    }, { __newindex = function() error("mutated QuestieLoader!") end })

    Transit.POI.SetZoneResolver(function(map, x, y) return "TestZone:" .. tostring(map) end)

    __out = {
      catsMage = Transit.POI.Categories("MAGE"),
      catsPaladin = Transit.POI.Categories("PALADIN"),
      hasTrainerMage = Transit.POI.HasCategory("trainer", "MAGE"),
      hasTrainerPaladin = Transit.POI.HasCategory("trainer", "PALADIN"),
      restA = Transit.POI.FindNearest("rest", 0, 500, 500, 1, "MAGE", 5),
      mailA = Transit.POI.FindNearest("mail", 0, 500, 500, 1, "MAGE", 5),
      bankA = Transit.POI.FindNearest("bank", 0, 500, 500, 1, "MAGE", 5),
      auctionA = Transit.POI.FindNearest("auction", 0, 500, 500, 1, "MAGE", 5),
      trainerMage = Transit.POI.FindNearest("trainer", 0, 500, 500, 1, "MAGE", 5),
      trainerWarrior = Transit.POI.FindNearest("trainer", 0, 500, 500, 1, "WARRIOR", 5),
      repairA = Transit.POI.FindNearest("repair", 0, 500, 500, 1, "MAGE", 5),
      mapCallsFirst = __mapCalls,
    }
    -- Query again to prove C_Map.GetWorldPosFromMapPos corners are cached
    local again = Transit.POI.FindNearest("rest", 0, 500, 500, 1, "MAGE", 5)
    __out.mapCallsSecond = __mapCalls
    __out.againCount = #again
  `);

  const o = h.json('__out');
  assert.deepEqual(
    o.catsMage.map(c => c.key),
    ['rest', 'mail', 'bank', 'auction', 'trainer', 'repair'],
    'all 6 categories in Contract 1 display order'
  );
  assert.deepEqual(
    o.catsMage.map(c => ({ short: c.short, icon: c.icon })),
    [
      { short: 'Rest', icon: 'inn' },
      { short: 'Mail', icon: 'mail' },
      { short: 'Bank', icon: 'coins' },
      { short: 'Auction', icon: 'gavel' },
      { short: 'Trainer', icon: 'book' },
      { short: 'Repair', icon: 'anvil' },
    ]
  );
  assert.deepEqual(o.catsPaladin.map(c => c.key), ['rest', 'mail', 'bank', 'auction', 'repair']);
  assert.equal(o.hasTrainerMage, true);
  assert.equal(o.hasTrainerPaladin, false);

  // Rest: Alliance gets Innkeeper Farley (101) and Neutral Innkeeper Skindle (103), NOT Horde Innkeeper Gryshka (102)
  assert.deepEqual(o.restA.map(e => e.name), ['Innkeeper Farley', 'Innkeeper Skindle']);
  assert.equal(o.restA[0].kind, 'Rest area');
  assert.equal(o.restA[0].icon, 'inn');
  assert.equal(o.restA[0].category, 'rest');
  assert.equal(o.restA[0].zone, 'TestZone:0');
  assert.equal(o.restA[0].transient, true);
  assert.ok(o.restA[0].dist < o.restA[1].dist);

  // Mail: both spawns of object ID 901 returned, sorted by distance
  assert.equal(o.mailA.length, 2);
  assert.equal(o.mailA[0].kind, 'Mailbox');
  assert.equal(o.mailA[0].icon, 'mail');
  assert.ok(o.mailA[0].dist < o.mailA[1].dist);
  assert.notEqual(o.mailA[0].key, o.mailA[1].key);

  // Bank, Auction, Repair (Kalimdor smith excluded on map 0)
  assert.deepEqual(o.bankA.map(e => e.name), ['Olivia Burnside']);
  assert.deepEqual(o.auctionA.map(e => e.name), ['Auctioneer Fitch']);
  assert.deepEqual(o.repairA.map(e => e.name), ['Brother Danil']);

  // Trainers class-filtered
  assert.deepEqual(o.trainerMage.map(e => e.name), ['Zaldimar Wefhellt']);
  assert.deepEqual(o.trainerWarrior.map(e => e.name), ['Lyria Du Lac']);

  // Corner cache: 2 calls per uiMapID (1415 and 1414 = 4 total), zero new calls on repeat query
  assert.equal(o.mapCallsFirst, 4);
  assert.equal(o.mapCallsSecond, 4);
  assert.equal(o.againCount, 2);
});

test('Questie adapter enforces faction safety for friendlyToFaction and unflagged mailboxes + pcall error resilience', () => {
  const h = makeBaseState({ withStateMock: true, cls: 'WARRIOR' });
  h.exec(MOCK_CMAP);
  h.exec(`
    -- Minimal TransitGraph with an Alliance-only hub near (600, 600) and a Horde-only hub near (200, 200)
    TransitGraph = {
      hubs = {
        { id = "fp1", name = "Ally Town", map = 0, x = 600, y = 600, faction = 1 },
        { id = "fp2", name = "Horde Town", map = 0, x = 200, y = 200, faction = 2 },
      },
    }
    local npcs = {
      [1] = { name = "Ally Inn",    friendlyToFaction = "A",  spawns = { [12] = { { 40, 40 } } } }, -- (600, 600)
      [2] = { name = "Horde Inn",   friendlyToFaction = "H",  spawns = { [12] = { { 80, 80 } } } }, -- (200, 200)
      [3] = { name = "Neutral Inn", friendlyToFaction = "AH", spawns = { [12] = { { 50, 50 } } } }, -- (500, 500)
      [4] = { name = "NilFac Inn",  friendlyToFaction = nil,  spawns = { [12] = { { 55, 55 } } } }, -- (450, 450)
      [5] = { name = "Hostile Inn", friendlyToFaction = "",   spawns = { [12] = { { 41, 41 } } } }, -- (590, 590)
    }
    local objs = {
      [10] = { name = "Ally Mail",    friendlyToFaction = "A", spawns = { [12] = { { 40, 40 } } } }, -- (600, 600)
      [11] = { name = "Horde Mail",   friendlyToFaction = "H", spawns = { [12] = { { 80, 80 } } } }, -- (200, 200)
      -- Unflagged mailbox (friendlyToFaction = nil) with spawns in Ally Town (600,600) and Horde Town (200,200)
      [12] = { name = "Unflagged Mail", friendlyToFaction = nil, spawns = { [12] = { { 38, 38 }, { 78, 78 } } } }, -- (620,620) & (220,220)
    }
    QuestieLoader = {
      _modules = {
        Townsfolk = {
          townsfolk = {
            Innkeeper = { 999, 1, 2, 3, 4, 5 }, -- 999 throws in QueryNPCSingle
            Mailbox = { 10, 11, 12 },
          },
        },
        QuestieDB = {
          QueryNPCSingle = function(id, field)
            if id == 999 then error("boom") end
            return npcs[id] and npcs[id][field]
          end,
          QueryObjectSingle = function(id, field)
            return objs[id] and objs[id][field]
          end,
        },
        ZoneDB = {
          GetUiMapIdByAreaId = function(self, area) return area == 12 and 1415 or nil end,
        },
      },
    }
    __out = {
      restAlliance = Transit.POI.FindNearest("rest", 0, 600, 600, 1, "WARRIOR", 10),
      restHorde    = Transit.POI.FindNearest("rest", 0, 600, 600, 2, "WARRIOR", 10),
      mailAlliance = Transit.POI.FindNearest("mail", 0, 600, 600, 1, "WARRIOR", 10),
      mailHorde    = Transit.POI.FindNearest("mail", 0, 600, 600, 2, "WARRIOR", 10),
    }
  `);

  const o = h.json('__out');
  assert.deepEqual(o.restAlliance.map(e => e.name), ['Ally Inn', 'Neutral Inn', 'NilFac Inn']);
  assert.deepEqual(o.restHorde.map(e => e.name), ['Neutral Inn', 'NilFac Inn', 'Horde Inn']);
  // Hostile Inn ("") is excluded from both factions
  assert.ok(!o.restAlliance.some(e => e.name === 'Hostile Inn'));
  assert.ok(!o.restHorde.some(e => e.name === 'Hostile Inn'));

  // Mailboxes: Alliance gets Ally Mail (600,600) + Ally-side unflagged mailbox (620,620), NOT Horde Town's
  assert.equal(o.mailAlliance.length, 2);
  assert.ok(o.mailAlliance.every(e => e.x >= 500), 'Alliance only gets Alliance-side mailboxes');
  // Horde standing in Alliance Town gets ONLY Horde Town's mailboxes (200,200 & 220,220), NEVER Alliance Town's!
  assert.equal(o.mailHorde.length, 2);
  assert.ok(o.mailHorde.every(e => e.x <= 300), 'Horde never gets Alliance-side mailboxes');
});

test('WS.POI deduplicates within 10 yd with higher-priority provider winning', () => {
  const h = makeBaseState({ loadQuestie: false });
  h.exec(`
    Transit.POI.RegisterProvider({
      id = "low",
      priority = 5,
      IsAvailable = function() return true end,
      Categories = function() return { "rest" } end,
      FindNearest = function()
        return {
          -- Closer to player (95, 100) than high's (106, 100), but within 10 yd of high (6 yd apart)
          { key = "low:1", name = "Low Closer", map = 0, x = 100, y = 100, category = "rest" },
          -- Within 10 yd of high (106, 100) -> 9 yd apart -> deduped
          { key = "low:2", name = "Low Near High", map = 0, x = 115, y = 100, category = "rest" },
          -- 14 yd from high (106, 100) -> distinct -> kept!
          { key = "low:3", name = "Low Distinct", map = 0, x = 120, y = 100, category = "rest" },
        }
      end,
    })
    Transit.POI.RegisterProvider({
      id = "high",
      priority = 20,
      IsAvailable = function() return true end,
      Categories = function() return { "rest" } end,
      FindNearest = function()
        return {
          { key = "high:1", name = "High Winner", map = 0, x = 106, y = 100, category = "rest" },
          -- Same-provider duplicate 4 yd away -> deduped
          { key = "high:2", name = "High Dup", map = 0, x = 110, y = 100, category = "rest" },
        }
      end,
    })
    __out = Transit.POI.FindNearest("rest", 0, 95, 100, 1, "WARRIOR", 5)
  `);
  const o = h.json('__out');
  assert.deepEqual(o.map(e => e.name), ['High Winner', 'Low Distinct']);
  assert.equal(o[0].key, 'high:1');
  assert.equal(o[1].key, 'low:3');
  assert.equal(o[0].transient, true);
});

test('Questie adapter yields every 50 records inside a Core/Jobs coroutine without Lua 5.1 pcall yield failure', () => {
  const h = makeBaseState({ withStateMock: true, cls: 'WARRIOR' });
  h.exec(MOCK_CMAP);
  h.exec(`
    __fakeMs = 0
    local ids, npcs = {}, {}
    for i = 1, 160 do
      ids[i] = i
      -- Place NPC 160 closest to player at (500, 500)
      local ux = i == 160 and 50 or (10 + (i % 80))
      local uy = i == 160 and 50 or (10 + (math.floor(i / 2) % 80))
      npcs[i] = { name = "Inn " .. i, friendlyToFaction = "AH", spawns = { [12] = { { ux, uy } } } }
    end
    local queryCount = 0
    QuestieLoader = {
      _modules = {
        Townsfolk = { townsfolk = { Innkeeper = ids } },
        QuestieDB = {
          QueryNPCSingle = function(id, field)
            if field == "friendlyToFaction" then
              queryCount = queryCount + 1
              -- Spend 0.1 ms per record -> 5 ms per 50 records (> sliceMs = 2)
              __fakeMs = __fakeMs + 0.1
            end
            return npcs[id] and npcs[id][field]
          end,
        },
        ZoneDB = {
          GetUiMapIdByAreaId = function(self, area) return area == 12 and 1415 or nil end,
        },
      },
    }

    Transit.Jobs.sliceMs = 2
    local res, done = nil, false
    local job = Transit.Jobs.Foreground("poi-slice", function()
      res = Transit.POI.FindNearest("rest", 0, 500, 500, 1, "WARRIOR", 3)
      done = true
    end)
    local frames = 0
    while not done and frames < 50 do
      frames = frames + 1
      Transit.Jobs.Step()
    end
    __out = {
      done = done,
      frames = frames,
      jobFrames = job.frames,
      queryCount = queryCount,
      top = res and res[1] and res[1].name or nil,
      count = res and #res or 0,
      prints = __prints or {},
    }
  `);

  const o = h.json('__out');
  assert.equal(o.done, true, 'coroutine finished cleanly');
  assert.deepEqual(o.prints, [], 'zero coroutine errors printed');
  assert.ok(o.frames >= 3, `expected >= 3 frames due to 50-record yield slicing, got ${o.frames}`);
  assert.equal(o.queryCount, 160, 'scanned all 160 NPCs');
  assert.equal(o.count, 3);
  assert.equal(o.top, 'Inn 160', 'found closest NPC even at end of scan');
});

test('Questie adapter caches projected spawns per (category, continent, class); names stay lazy for the limit winners', () => {
  const h = makeBaseState({ withStateMock: true, cls: 'WARRIOR' });
  h.exec(MOCK_CMAP);
  h.exec(`
    local ids, npcs = {}, {}
    for i = 1, 40 do
      ids[i] = i
      npcs[i] = { name = "Inn " .. i, friendlyToFaction = (i % 2 == 0) and "A" or "H", spawns = { [12] = { { 10 + i, 10 + i } } } }
    end
    __q = { friendlyToFaction = 0, spawns = 0, name = 0 }
    QuestieLoader = { _modules = {
      Townsfolk = { townsfolk = { Innkeeper = ids } },
      QuestieDB = { QueryNPCSingle = function(id, field)
        __q[field] = (__q[field] or 0) + 1
        return npcs[id] and npcs[id][field]
      end },
      ZoneDB = { GetUiMapIdByAreaId = function(self, area) return area == 12 and 1415 or nil end },
    } }
    local a = Transit.POI.FindNearest("rest", 0, 500, 500, 1, "WARRIOR", 3)
    __first = { friendly = __q.friendlyToFaction, spawns = __q.spawns, name = __q.name }
    local b = Transit.POI.FindNearest("rest", 0, 800, 800, 2, "WARRIOR", 2)
    local k = Transit.POI.FindNearest("rest", 1, 500, 500, 1, "WARRIOR", 3)
    __out = { first = __first, after = __q, a = #a, b = #b, k = #k,
      aFac = a[1] and a[1].faction, bFac = b[1] and b[1].faction, bName = b[1] and b[1].name }
  `);
  const o = h.json('__out');
  assert.deepEqual(o.first, { friendly: 40, spawns: 40, name: 3 }, 'one scan; names only for the 3 winners');
  assert.equal(o.a, 3);
  assert.equal(o.b, 2);
  assert.equal(o.aFac, 1);
  assert.equal(o.bFac, 2, 'faction filtered per query from the shared cache');
  assert.match(o.bName, /^Inn \d+$/);
  // same continent and category again (other side, other spot): zero new scan queries, 2 new names;
  // another continent: a new scan
  assert.equal(o.after.name, 5);
  assert.equal(o.after.friendlyToFaction, 80);
  assert.equal(o.k, 0);
});

test('Core/Jobs: onEnd reports done / cancelled / error once; WhenIdle waits for the foreground; runaway background restarts are capped', () => {
  const h = makeBaseState({ withStateMock: true });
  h.exec(`
    local J = Transit.Jobs
    local log = {}
    local function rec(tag) return function(status, err) log[#log + 1] = tag .. ":" .. status .. (err and ":err" or "") end end
    local a = J.Foreground("a", function() coroutine.yield() end, rec("a"))
    local b = J.Foreground("b", function() end, rec("b"))        -- replaces a
    J.OnEnd(a, rec("a2"))                                          -- already ended: called at once
    local idle = 0
    J.WhenIdle(function() idle = idle + 1 end)
    J.Step()                                                       -- b runs to the end
    local c = J.Foreground("c", function() error("boom") end, rec("c"))
    J.Step()
    local bg = J.Background("bg", function() coroutine.yield() end, "t", "k1", rec("bg"))
    local dup = J.Background("bg", function() end, "t", "k1", rec("dup"))
    J.CancelBackground("t")
    -- a background job pre-empted by foreground jobs again and again is dropped
    J.maxRestarts = 3
    local r = J.Background("runaway", function() coroutine.yield(); coroutine.yield() end, "r", nil, rec("r"))
    for i = 1, 5 do
      J.Step()                                                     -- r starts (yields)
      J.Foreground("fg" .. i, function() end)                      -- r goes back to the start
      J.Step()                                                     -- fg runs
    end
    __out = { log = log, idle = idle, aStatus = a.status, bStatus = b.status, cStatus = c.status, same = bg == dup,
      bgLeft = J.BackgroundCount(), rStatus = r.status, rErr = r.err, prints = __prints or {} }
  `);
  const o = h.json('__out');
  assert.deepEqual(o.log.slice(0, 4), ['a:cancelled', 'a2:cancelled', 'b:done', 'c:error:err']);
  assert.deepEqual(o.log.slice(4, 6), ['bg:cancelled', 'dup:cancelled'], 'a keyed duplicate shares the queued job and its end');
  assert.deepEqual(o.log.slice(6), ['r:cancelled:err']);
  assert.equal(o.idle, 1);
  assert.equal(o.aStatus, 'cancelled');
  assert.equal(o.bStatus, 'done');
  assert.equal(o.cStatus, 'error');
  assert.equal(o.same, true);
  assert.equal(o.bgLeft, 0);
  assert.equal(o.rStatus, 'cancelled');
  assert.equal(o.rErr, 'restarted too often');
  assert.equal(o.prints.length, 1, 'the error was printed once');
});
