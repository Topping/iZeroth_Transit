'use strict';
// The interface end to end in fengari against the mock WoW API (wow-mock.lua):
// /transit opens the palette -> type "gadg" -> Gadgetzan first -> Enter -> the route sheet shows the plan's legs ->
// alternative 2 -> "Follow the spirit" -> the pill counts down -> arrival. Also: /transit ui (gallery) runs,
// every media name the Lua asked for exists in Media\, every TGA has a valid header and power-of-two size.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ROOT } = require('./lua-harness');
const { createSession, assertClean, NO_IZEROTH } = require('./session');

// Transit's own textures (UI/Kit.lua K.MEDIA = Interface\AddOns\iZeroth_Transit\Media): no ../iZeroth needed.
const MEDIA = path.join(ROOT, 'Media');

test('palette -> route sheet -> follow -> pill -> arrival, without Lua errors', () => {
  const h = createSession({ pre: '__mock.knowGadgetzan = true', bootTicks: 80, sliceMs: 250, askedMs: false });
  h.exec(`
    SlashCmdList.TRANSIT("")
    __out = { opened = Transit.Palette.State() }
    for i = 1, 3 do __tick(0.05) end
    local eb = Transit.Palette.Edit()
    eb:SetText("gadg"); __script(eb, "OnTextChanged", true)
    __out.typed = Transit.Palette.State()
    __script(eb, "OnKeyDown", "DOWN"); __script(eb, "OnKeyDown", "UP")
    __script(eb, "OnEnterPressed")
    local n = 0
    for i = 1, 6000 do __tick(0.05); n = i; local s = Transit.RouteSheet.State(); if s.shown and not s.loading then break end end
    __out.planTicks = n
    __out.sheet = Transit.RouteSheet.State()
    local c2 = Transit.RouteSheet.Chip(2)
    if c2 and c2:IsShown() then __script(c2, "OnClick") end
    __out.sheet2 = Transit.RouteSheet.State()
    __script(Transit.RouteSheet.FollowButton(), "OnClick")
    for i = 1, 40 do __tick(0.05) end
    __out.pill1 = Transit.Pill.State()
    for i = 1, 40 do __tick(0.05) end
    __out.pill2 = Transit.Pill.State()
    __out.trip = Transit.Nav.Trip() and Transit.Nav.Trip().sel
    local d = Transit.Nav.Trip().dest
    __mock.px, __mock.py, __mock.inst = d.x, d.y, d.map
    for i = 1, 10 do __tick(0.05) end
    __out.arrived = Transit.Pill.State()
    for i = 1, 100 do __tick(0.05) end
    __out.after = Transit.Pill.State()
    SlashCmdList.TRANSIT("ui")
    for i = 1, 20 do __tick(0.05) end
    __out.gallerySheet = Transit.RouteSheet.State()
    __out.galleryPill = Transit.Pill.State()
    SlashCmdList.TRANSIT("ui")
    for i = 1, 10 do __tick(0.05) end
    local used = {}
    for k in pairs(Transit.Kit.used) do used[#used + 1] = k end
    __out.used = used
    __out.log = __mock.log
  `);
  const o = h.json('__out');
  const log = o.log.join('\n');
  console.log(`# palette results for "gadg": ${o.typed.items.map(i => i.name + ' (' + i.kind + ')').join(', ')}; quick: ${o.typed.chips.join(', ')}`);
  console.log(`# plan took ${o.planTicks} frames; sheet: ${o.sheet.headline} ${o.sheet.subtitle}; chips: ${o.sheet.chips.map(c => c.label).join(' | ')}`);
  for (const s of o.sheet2.stops) console.log(`#   ${s.clock.padStart(5)}  ${s.place}${s.badge ? ' [' + s.badge + ']' : ''}${s.line ? '\n#          ' + s.line : ''}`);
  console.log(`# pill: ${o.pill1.line1} / ${o.pill1.line2} / ring ${o.pill1.ringText} -> ${o.pill2.ringText}; arrive ${o.pill1.arrive}; then "${o.arrived.line1}"`);
  assert.ok(!/error/i.test(log), 'a Lua error was printed:\n' + log);
  assert.ok(o.opened.shown && o.opened.focus, '/transit opens the palette with the edit box focused');
  assert.deepEqual(o.opened.nearby, ['Flight'], 'POI tiles stay hidden when no POI provider is loaded');
  assert.equal(o.typed.items[0].name, 'Gadgetzan', 'Gadgetzan ranks first');
  assert.ok(o.sheet.shown && !o.sheet.err, 'the route sheet shows a plan: ' + o.sheet.err);
  assert.equal(o.sheet.stops.length, o.sheet.legs.length + 1, 'one stop per leg plus the destination');
  o.sheet.legs.forEach((l, i) => assert.ok(o.sheet.stops[i].line, 'leg line ' + i));
  assert.equal(o.sheet.stops[o.sheet.stops.length - 1].place, 'Gadgetzan');
  if (o.sheet.chips.length > 1) {
    assert.equal(o.sheet2.sel, 2, 'alternative 2 selected');
    assert.ok(o.sheet2.chips[1].selected && !o.sheet2.chips[0].selected);
    assert.notDeepEqual(o.sheet2.legs, o.sheet.legs, 'the timeline changed');
    assert.equal(o.trip, 2, 'the followed trip is alternative 2');
  } else console.log('# note: only one itinerary, alternative step skipped');
  assert.ok(o.pill1.shown && o.pill1.line1 && o.pill1.line2, 'the pill shows the first instruction');
  assert.ok(o.pill2.ringLeft < o.pill1.ringLeft, 'the ring counts down');
  assert.equal(o.arrived.line1, 'You have arrived');
  assert.ok(!o.after.shown, 'the pill fades after arrival');
  assert.ok(o.gallerySheet.shown && o.galleryPill.shown, '/transit ui shows the surfaces');
  for (const name of o.used) assert.ok(fs.existsSync(path.join(MEDIA, name + '.tga')), 'missing Media/' + name + '.tga');
});

test('static: icon names used in UI Lua exist; every TGA has a valid header and power-of-two size', () => {
  const ui = fs.readdirSync(path.join(ROOT, 'UI')).map(f => fs.readFileSync(path.join(ROOT, 'UI', f), 'utf8')).join('\n');
  const names = new Set();
  for (const m of ui.matchAll(/icon\s*=\s*"([a-z0-9-]+)"/g)) names.add('i-' + m[1]);
  for (const m of ui.matchAll(/K\.(?:Icon|SetIcon)\([^,]+,\s*"([a-z0-9-]+)"/g)) names.add('i-' + m[1]);
  for (const m of ui.matchAll(/K\.(?:Tex|Media)\([^)]*?"([a-z0-9-]+)"/g)) names.add(m[1]);
  const kit = fs.readFileSync(path.join(ROOT, 'UI', 'Kit.lua'), 'utf8');
  for (const m of /K\.ICONS = \{([^}]*)\}/.exec(kit)[1].matchAll(/"([a-z0-9-]+)"/g)) names.add('i-' + m[1]);
  names.delete('i-');      // K.Tex(parent, "i-" .. name): the name part is checked above
  for (const n of names) assert.ok(fs.existsSync(path.join(MEDIA, n + '.tga')), 'missing Media/' + n + '.tga');
  const tgas = fs.readdirSync(MEDIA).filter(f => f.endsWith('.tga'));
  assert.ok(tgas.length >= 30);
  for (const f of tgas) {
    const b = fs.readFileSync(path.join(MEDIA, f));
    const w = b.readUInt16LE(12), hgt = b.readUInt16LE(14);
    assert.equal(b[2], 2, f + ': uncompressed true-colour');
    assert.equal(b[16], 32, f + ': 32 bpp');
    assert.ok(w > 0 && (w & (w - 1)) === 0 && hgt > 0 && (hgt & (hgt - 1)) === 0, f + ': power-of-two size');
    assert.ok(b.length >= 18 + w * hgt * 4, f + ': pixel data');
  }
  console.log(`# ${names.size} media names referenced, ${tgas.length} TGA files checked`);
});

test('POI ACL: hides chips & degrades gracefully without provider, and respects faction with Questie adapter', () => {
  const MOCK_QUESTIE_EK = `
    -- Extend C_Map.GetWorldPosFromMapPos with an Eastern Kingdoms rect (uiMapID 1415, cont 0)
    -- so Questie area coords map cleanly onto exact world coordinates.
    local origWorldPos = C_Map.GetWorldPosFromMapPos
    C_Map.GetWorldPosFromMapPos = function(id, v)
      if id == 1415 then
        return 0, CreateVector2D(4000 - v.y * 20000, 4000 - v.x * 8000)
      end
      return origWorldPos(id, v)
    end
    local function toPct(wx, wy)
      return { (4000 - wy) / 8000 * 100, (4000 - wx) / 20000 * 100 }
    end
    local npcs = {
      [1001] = { name = "Southshore Innkeeper", friendlyToFaction = "A",  spawns = { [267] = { toPct(-840, -560) } } },
      [1002] = { name = "Tarren Mill Innkeeper", friendlyToFaction = "H", spawns = { [267] = { toPct(-10, -930) } } },
      [1003] = { name = "Dalaran Innkeeper",    friendlyToFaction = "A",  spawns = { [267] = { toPct(260, 280) } } },
      [1004] = { name = "Booty Bay",            friendlyToFaction = "AH", spawns = { [33]  = { toPct(-14450, 500) } } },
      [2001] = { name = "Booty Bay Banker",     friendlyToFaction = "AH", spawns = { [33]  = { toPct(-14440, 510) } } },
      [3001] = { name = "Booty Bay Auctioneer", friendlyToFaction = "AH", spawns = { [33]  = { toPct(-14430, 520) } } },
      [4001] = { name = "Warrior Trainer",      friendlyToFaction = "AH", spawns = { [33]  = { toPct(-14420, 530) } } },
      [5001] = { name = "Booty Bay Smith",      friendlyToFaction = "AH", spawns = { [33]  = { toPct(-14410, 540) } } },
    }
    local objs = {
      [9001] = { name = "Southshore Mailbox",  friendlyToFaction = "A",  spawns = { [267] = { toPct(-835, -555) } } },
      [9002] = { name = "Tarren Mill Mailbox", friendlyToFaction = "H",  spawns = { [267] = { toPct(-15, -925) } } },
      [9003] = { name = "Dalaran Mailbox",     friendlyToFaction = "A",  spawns = { [267] = { toPct(255, 275) } } },
      [9004] = { name = "Booty Bay Mailbox",   friendlyToFaction = "AH", spawns = { [33]  = { toPct(-14445, 505) } } },
    }
    QuestieLoader = {
      _modules = {
        Townsfolk = {
          townsfolk = {
            Innkeeper  = { 1001, 1002, 1003, 1004 },
            Mailbox    = { 9001, 9002, 9003, 9004 },
            Banker     = { 2001 },
            Auctioneer = { 3001 },
            Repair     = { 5001 },
          },
          classSpecificTownsfolk = {
            WARRIOR = { ["Class Trainer"] = { 4001 } },
          },
        },
        QuestieDB = {
          QueryNPCSingle = function(id, field) return npcs[id] and npcs[id][field] end,
          QueryObjectSingle = function(id, field) return objs[id] and objs[id][field] end,
        },
        ZoneDB = {
          GetUiMapIdByAreaId = function(self, area)
            if area == 267 or area == 33 then return 1415 end
            return nil
          end,
        },
      },
    }
  `;

  function runSession(faction, script) {
    const h = createSession({ faction, bootTicks: 0, sliceMs: 250, askedMs: false });
    h.exec(`
      local function runSlash(cmd)
        SlashCmdList.TRANSIT(cmd)
        for i = 1, 2000 do
          __tick(0.05)
          local s = Transit.RouteSheet.State()
          if s.shown and not s.loading then return s end
        end
        return Transit.RouteSheet.State()
      end
      __out = {}
      ${script}
      __out.log = __mock.log
    `);
    const o = h.json('__out');
    assert.ok(!/error/i.test(o.log.join('\n')), 'Lua error:\n' + o.log.join('\n'));
    return o;
  }

  // 0. No POI provider loaded: palette hides all 6 POI tiles; /transit rest & /transit mail print friendly notice
  const noProvider = runSession('Horde', `
    SlashCmdList.TRANSIT("")
    __out.palette = Transit.Palette.State()
    Transit.Palette.Close()
    SlashCmdList.TRANSIT("rest")
    SlashCmdList.TRANSIT("mail")
    __out.sheet = Transit.RouteSheet.State()
  `);
  assert.deepEqual(noProvider.palette.nearby, ['Flight']);
  assert.equal(noProvider.sheet.shown, false);
  assert.ok(noProvider.log.some(l => /rest area/i.test(l) && /POI provider/i.test(l)), 'friendly notice for /transit rest');
  assert.ok(noProvider.log.some(l => /mailbox/i.test(l) && /POI provider/i.test(l)), 'friendly notice for /transit mail');

  // 1. Horde player standing right inside Southshore (Alliance town): must route to Tarren Mill, NEVER Southshore
  //    Also check Dalaran (Alliance city), Booty Bay (Neutral), and dynamic 6-category palette chips.
  const horde = runSession('Horde', `
    ${MOCK_QUESTIE_EK}
    SlashCmdList.TRANSIT("")
    __out.palette = Transit.Palette.State()
    Transit.Palette.Close()
    __mock.inst, __mock.px, __mock.py = 0, -840, -560
    __out.nearSSRest = Transit.Catalog.NearestRestAreas(5)
    __out.nearSSMail = Transit.Catalog.NearestMailboxes(5)
    __out.restSheet = runSlash("rest")
    __out.mailSheet = runSlash("mail")
    __mock.inst, __mock.px, __mock.py = 0, 260, 280
    __out.nearDalRest = Transit.Catalog.NearestRestAreas(5)
    __out.nearDalMail = Transit.Catalog.NearestMailboxes(5)
    __mock.inst, __mock.px, __mock.py = 0, -14450, 500
    __out.bb = Transit.Catalog.NearestRestAreas(1)[1]
  `);

  assert.deepEqual(horde.palette.nearby, ['Flight', 'Rest', 'Mail', 'Bank', 'Auction', 'Trainer', 'Repair']);
  for (const e of [...horde.nearSSRest, ...horde.nearSSMail]) {
    assert.ok(e.faction === 2 || e.faction === 3, 'Horde got Alliance POI: ' + e.name);
    assert.ok(!/Southshore/i.test(e.name), 'Horde should never get Southshore: ' + e.name);
  }
  assert.ok(horde.restSheet.shown && !horde.restSheet.err, horde.restSheet.err);
  assert.match(horde.restSheet.subtitle, /Tarren Mill/i);
  assert.ok(horde.mailSheet.shown && !horde.mailSheet.err, horde.mailSheet.err);
  assert.match(horde.mailSheet.subtitle, /Tarren Mill/i);
  for (const e of [...horde.nearDalRest, ...horde.nearDalMail]) {
    assert.ok(e.faction === 2 || e.faction === 3, 'Horde near Dalaran got Alliance POI: ' + e.name);
    assert.ok(!/Dalaran|Amisi|Isirami|Afsaneh/i.test(e.name), 'Horde should never get Dalaran: ' + e.name);
  }
  assert.equal(horde.bb.name, 'Booty Bay');

  // 2. Alliance player standing right inside Tarren Mill (Horde town): must route to Southshore, NEVER Tarren Mill
  const ally = runSession('Alliance', `
    ${MOCK_QUESTIE_EK}
    __mock.inst, __mock.px, __mock.py = 0, -10, -930
    __out.nearTMRest = Transit.Catalog.NearestRestAreas(5)
    __out.nearTMMail = Transit.Catalog.NearestMailboxes(5)
    __out.restSheet = runSlash("rest")
    __out.mailSheet = runSlash("mail")
    __mock.inst, __mock.px, __mock.py = 0, -14450, 500
    __out.bb = Transit.Catalog.NearestRestAreas(1)[1]
  `);

  for (const e of [...ally.nearTMRest, ...ally.nearTMMail]) {
    assert.ok(e.faction === 1 || e.faction === 3, 'Alliance got Horde POI: ' + e.name);
    assert.ok(!/Tarren Mill/i.test(e.name), 'Alliance should never get Tarren Mill: ' + e.name);
  }
  assert.ok(ally.restSheet.shown && !ally.restSheet.err, ally.restSheet.err);
  assert.match(ally.restSheet.subtitle, /Southshore|Dalaran/i);
  assert.ok(ally.mailSheet.shown && !ally.mailSheet.err, ally.mailSheet.err);
  assert.match(ally.mailSheet.subtitle, /Southshore|Dalaran/i);
  assert.equal(ally.bb.name, 'Booty Bay');
});

// ---------------------------------------------------------------------------
//  WP-C0.3: combat focus trap & one Nav.SETTINGS list for every settings surface
// ---------------------------------------------------------------------------

test('PLAYER_REGEN_DISABLED clears focus on floating and hosted palette edit boxes (one module-level watcher)', () => {
  const h = createSession();
  h.exec(`
    local P = Transit.Palette
    local out = {}
    -- floating: open, focus, enter combat -> unfocused and closed
    P.Open()
    for i = 1, 3 do __tick(0.05) end
    local fe = P.Edit(); fe:SetFocus()
    out.floatBefore = { shown = P.IsShown(), focus = fe.__focus }
    __fire("PLAYER_REGEN_DISABLED")
    for i = 1, 20 do __tick(0.05) end
    out.floatAfter = { shown = P.IsShown(), focus = fe.__focus }
    -- hosted (phone mode): focus the hosted edit box, enter combat -> unfocused
    local parent = CreateFrame("Frame", nil, UIParent)
    P.Host({ parent = parent, width = 360, active = function() return true end,
      onShow = function() end, onEscape = function() end, onToggle = function() end })
    local he = P.Edit()
    out.distinct = he ~= fe
    out.hosted = P.Hosted()
    he:SetFocus()
    out.hostedBefore = he.__focus
    __fire("PLAYER_REGEN_DISABLED")
    out.hostedAfter = he.__focus
    out.log = __mock.log
    __out = out
  `);
  const o = h.json('__out');
  assert.ok(!/error/i.test((o.log || []).join('\n')), (o.log || []).join('\n'));
  assert.deepEqual(o.floatBefore, { shown: true, focus: true });
  assert.deepEqual(o.floatAfter, { shown: false, focus: false });
  assert.equal(o.hosted, true);
  assert.equal(o.distinct, true);
  assert.equal(o.hostedBefore, true);
  assert.equal(o.hostedAfter, false, 'hosted EditBox loses focus on combat entry');
  const src = fs.readFileSync(path.join(ROOT, 'UI', 'Palette.lua'), 'utf8');
  const buildSrc = src.slice(src.indexOf('local function build()'), src.indexOf('--  Combat: one module-level watcher'));
  assert.ok(!buildSrc.includes('PLAYER_REGEN_DISABLED'), 'build() no longer creates a combat frame per context');
});

test('Nav.SETTINGS drives defaults and the RouteSheet popover (incl. allowFriendLoc); replan switches call SettingsChanged', () => {
  const h = createSession();
  h.exec(`
    local Nav = Transit.Nav
    local out = { keys = {}, labels = {}, defaults = {}, groups = {}, replan = {} }
    for i, d in ipairs(Nav.SETTINGS) do
      out.keys[i], out.labels[i], out.groups[i] = d.key, d.label, d.group
      out.defaults[i] = Nav.Settings()[d.key] == d.default
      out.replan[d.key] = d.replan == true
    end
    Transit.RouteSheet.ToggleSettings()
    local pop = Transit.RouteSheet.Popover()
    out.popLabels = {}
    for i, t in ipairs(pop.toggles) do out.popLabels[i] = t.text:GetText() end
    local changed = 0
    local orig = Nav.SettingsChanged
    Nav.SettingsChanged = function(...) changed = changed + 1; return orig(...) end
    out.changes = {}
    for i, d in ipairs(Nav.SETTINGS) do
      local before = changed
      __script(pop.toggles[i], "OnClick")
      out.changes[d.key] = { flipped = Nav.Settings()[d.key] == not d.default, replanned = changed > before }
    end
    Nav.SettingsChanged = orig
    out.friendLocOff = TransitDB.ui.allowFriendLoc
    out.log = __mock.log
    __out = out
  `);
  const o = h.json('__out');
  assert.ok(!/error/i.test((o.log || []).join('\n')), (o.log || []).join('\n'));
  for (const k of ['useHearth', 'useTeleports', 'minimapRoute', 'corpseRoute', 'allowFriendLoc',
    'preferRoads', 'allowDropShortcuts', 'allowSplitFlights', 'adHocFlightPill']) {
    assert.ok(o.keys.includes(k), 'Nav.SETTINGS has ' + k);
  }
  assert.equal(o.keys[0], 'useHearth', 'phone settings[1] stays "Use hearthstone"');
  assert.ok(o.defaults.every(Boolean), 'Nav.Settings() applies every default');
  assert.ok(o.groups.every(g => typeof g === 'string' && g.length > 0));
  assert.deepEqual(o.popLabels, [...o.labels, 'Phone (iZeroth)'], 'popover lists Nav.SETTINGS in order');
  assert.ok(o.popLabels.includes('Allow friend location requests'), 'standalone popover gains allowFriendLoc');
  for (const k of o.keys) {
    assert.equal(o.changes[k].flipped, true, k + ' toggles');
    assert.equal(o.changes[k].replanned, o.replan[k], k + ' replan flag honoured');
  }
  assert.equal(o.friendLocOff, false);
});

test('Nav.SETTINGS parity: iZeroth phone Settings registers exactly the same switches', { skip: NO_IZEROTH }, () => {
  // the phone's files are loaded (no phone mode): only its Settings registration is compared
  const h = createSession({ loadIZeroth: true, boot: 'login', bootTicks: 0 });
  h.exec(`
    local list = iZeroth.GetApp("transit").settings
    local out = { phone = {}, nav = {} }
    for i, s in ipairs(list) do out.phone[i] = s[1] end
    for i, d in ipairs(Transit.Nav.SETTINGS) do out.nav[i] = d.label end
    local before = Transit.Nav.Settings().allowFriendLoc
    for i, s in ipairs(list) do if s[1] == "Allow friend location requests" then s[3](false) end end
    out.friend = { before, TransitDB.ui.allowFriendLoc }
    __out = out
  `);
  const o = h.json('__out');
  assert.deepEqual(o.phone, o.nav);
  assert.deepEqual(o.friend, [true, false]);
});

// ---------------------------------------------------------------------------
//  WP-C3.3: standalone UI coverage - floating Departures, Alerts toasts, MinimapButton, MinimapRoute.
//  Every test below runs with ZERO ../iZeroth (createSession() standalone); the hosted handoffs skip without it.
// ---------------------------------------------------------------------------

// A fixed timetable for WS.Clock.Board: two Horde zeppelins on Kalimdor (one docked) and an Alliance boat on Eastern Kingdoms.
const BOARD_LUA = `
  Transit.Clock = Transit.Clock or {}
  Transit.Clock.Board = function() return {
    { route = "OG_UC", kind = "zeppelin", vessel = "The Iron Eagle", from = "Orgrimmar", to = "Undercity", fromHub = "nope", map = 1, x = 1320, y = -4650,
      departsIn = 95, docked = false, period = 300, acc = 4, src = "ride", estimated = false, faction = 2 },
    { route = "OG_GG", kind = "zeppelin", vessel = "The Purple Princess", from = "Orgrimmar", to = "Grom'gol", map = 1, x = 1360, y = -4620,
      departsIn = 0, docked = true, period = 300, src = "seed", estimated = true, faction = 2 },
    { route = "MH_TH", kind = "boat", from = "Menethil", to = "Theramore", map = 0, x = -3700, y = -600, departsIn = 30, docked = false, faction = 1 },
  } end`;
const lastLuaError = (log) => (log || []).filter(l => /error/i.test(String(l))).join('\n');

test('standalone Departures: /transit departures, Palette chip, Esc, row click plans + closes, OnShow queries ClockSync', () => {
  const h = createSession({ faction: 'Horde', pos: { map: 1, x: 1320, y: -4650 }, sliceMs: 250, askedMs: false });
  h.exec(BOARD_LUA);
  h.exec(`
    local out = {}
    out.clockSyncQueries = {}
    local CS = Transit.ClockSync
    local orig = CS.QueryUncalibrated
    CS.QueryUncalibrated = function(scope, ...) out.clockSyncQueries[#out.clockSyncQueries + 1] = scope; return orig(scope, ...) end
    out.boardHooks = 0
    Transit.Departures.OnShow(function() out.boardHooks = out.boardHooks + 1 end)
    -- /transit departures opens the floating board (standalone), a second call toggles it shut
    SlashCmdList.TRANSIT("departures"); for i = 1, 10 do __tick(0.05) end
    out.open = Transit.Departures.State()
    out.frameName = (_G.TransitDeparturesFrame == Transit.Departures.Frame()) and 'TransitDeparturesFrame' or nil
    local esc = false
    for _, n in ipairs(UISpecialFrames) do if n == "TransitDeparturesFrame" then esc = true end end
    out.escRegistered = esc
    out.queriesAfterOpen = #out.clockSyncQueries
    SlashCmdList.TRANSIT("departures"); for i = 1, 10 do __tick(0.05) end
    out.toggledShut = Transit.Departures.State().shown
    -- the "All" chip lists every dock of the player's faction only
    Transit.Departures.Open(); for i = 1, 10 do __tick(0.05) end
    __script(Transit.Departures.Chip("all"), "OnClick")
    out.all = Transit.Departures.State()
    Transit.Departures.Close(); for i = 1, 10 do __tick(0.05) end
    -- the Palette's "Departures" quick chip opens it and closes the palette
    Transit.Palette.Open(""); for i = 1, 6 do __tick(0.05) end
    out.palShortcuts = Transit.Palette.State().shortcuts
    for _, c in ipairs(__mock.frames) do
      if c.quick and c.text and c.text.GetText and c.text:GetText() == "Departures" and c:IsShown() then __script(c, "OnClick"); break end
    end
    for i = 1, 10 do __tick(0.05) end
    out.afterChip = { palette = Transit.Palette.IsShown(), board = Transit.Departures.State().shown }
    out.hooks = out.boardHooks
    -- Esc closes the floating board (the UISpecialFrames entry is what the client hides on Escape)
    Transit.Departures.Frame():Hide()
    for i = 1, 10 do __tick(0.05) end
    out.afterEsc = Transit.Departures.IsShown()
    -- a row click plans a route to that dock and the board makes way for the route sheet
    Transit.Departures.Open(); for i = 1, 10 do __tick(0.05) end
    __script(Transit.Departures.Row(1), "OnClick")
    out.rowClicked = true
    out.log = __mock.log
    __out = out
  `);
  const sheet = h.waitForSheet();
  h.advance(0.6);
  const o = h.json('__out');
  o.boardShownAfterRow = h.json('Transit.Departures.IsShown()');
  assert.equal(lastLuaError(o.log), '', 'no Lua error');
  assert.equal(o.open.shown, true);
  assert.equal(o.open.hosted, false, 'standalone board is the floating window');
  assert.equal(o.frameName, 'TransitDeparturesFrame');
  assert.equal(o.escRegistered, true, 'Esc closes the floating board');
  assert.deepEqual(o.open.rows.map(r => r.title), ['Orgrimmar  →  Undercity', "Orgrimmar  →  Grom'gol"], 'Nearby: the player\'s faction on this continent, nearest first');
  assert.equal(o.open.rows[1].time, 'boarding');
  assert.ok(/learned ±4s/.test(o.open.rows[0].tag) && o.open.rows[1].tag === 'estimate', 'tags say how the time is known');
  assert.ok(o.queriesAfterOpen >= 2 && o.clockSyncQueries.slice(0, 2).join() === 'group,guild', 'D.OnShow asks group and guild: ' + o.clockSyncQueries);
  assert.equal(o.toggledShut, false, 'a second /transit departures closes it');
  assert.equal(o.all.rows.length, 2, 'All: still only the player\'s faction (no Alliance boat)');
  assert.ok(o.palShortcuts.includes('Departures'), 'Palette quick chip: ' + o.palShortcuts);
  assert.deepEqual(o.afterChip, { palette: false, board: true }, 'the chip closes the palette and opens the board');
  assert.ok(o.hooks >= 1, 'OnShow hooks fire when the board opens');
  assert.equal(o.afterEsc, false, 'Hide (Esc) closes it');
  assert.ok(sheet.shown && !sheet.err && !sheet.loading, 'row click plans a route: ' + JSON.stringify(sheet.err));
  assert.match(sheet.subtitle || '', /Orgrimmar/, 'the route goes to the dock row (' + sheet.subtitle + ')');
  assert.equal(o.boardShownAfterRow, false, 'the board makes way for the route sheet');
  assertClean(h);
});

// Standalone friend request toast: a second player (Arthas) asks, Baine answers from the toast.
function bnetRequestFrom(name, id) {
  const asker = createSession({ faction: 'Horde', pos: { map: 1, x: 1630, y: -4430 }, bootTicks: 0, pre: `__mock.playerName = "${name}"` });
  asker.exec(`
    __mock.bnetFriends = { { accountName = "BaineTag", gameAccountInfo = { isOnline = true, clientProgram = "WoW", gameAccountID = 42, characterName = "Baine", areaName = "The Barrens", factionName = "Horde" } } }
    Transit.Friends.Request(Transit.Friends.List()[1])
  `);
  return { msg: asker.json('__mock.sentBnet[1].msg'), id };
}
function bootBaine() {
  return createSession({
    faction: 'Horde', pos: { map: 1, x: -440, y: -2596 }, bootTicks: 20, sliceMs: 250, askedMs: false,
    pre: `__mock.playerName = "Baine"
      __mock.bnetFriends = { { accountName = "ArthasTag", gameAccountInfo = { isOnline = true, clientProgram = "WoW", gameAccountID = 77, characterName = "Arthas", areaName = "Orgrimmar", factionName = "Horde" } } }`,
  });
}

test('standalone Alerts: friend-request toast Accept / Decline + MinimapButton badge count', () => {
  const req = bnetRequestFrom('Arthas', 77);
  for (const action of ['accept', 'decline']) {
    const b = bootBaine();
    b.exec(`
      local out = {}
      out.badge0 = Transit.MinimapButton.Badge()
      __fire("BN_CHAT_MSG_ADDON", "iZTransitLoc", ${JSON.stringify(req.msg)}, "WHISPER", ${req.id})
      for i = 1, 4 do __tick(0.05) end
      out.al = Transit.Alerts.State()
      out.badge = { n = Transit.MinimapButton.Badge(), shown = Transit.MinimapButton.Button().badge:IsShown(), text = Transit.MinimapButton.Button().badge.text:GetText() }
      out.toastKind = { accept = Transit.Alerts.Toasts()[1].frame.accept:IsShown(), decline = Transit.Alerts.Toasts()[1].frame.decline:IsShown(), top = Transit.Alerts.Toasts()[1].frame.__points[1] }
      local f = Transit.Alerts.Toasts()[1].frame
      __script(${action === 'accept' ? 'f.accept' : 'f.decline'}, "OnClick")
      for i = 1, 10 do __tick(0.05) end
      out.after = Transit.Alerts.State()
      out.badgeAfter = Transit.MinimapButton.Badge()
      out.sent = __mock.sentBnet
      out.log = __mock.log
      __out = out
    `);
    const o = b.json('__out');
    assert.equal(lastLuaError(o.log), '', 'no Lua error (' + action + ')');
    assert.equal(o.badge0, 0);
    assert.equal(o.al.toasts.length, 1, 'one toast for the incoming request');
    assert.equal(o.al.toasts[0].ask, true);
    assert.match(o.al.toasts[0].title, /Arthas wants to find you/);
    assert.deepEqual(o.badge, { n: 1, shown: true, text: '1' }, 'pending request badges the minimap button');
    assert.deepEqual([o.toastKind.accept, o.toastKind.decline], [true, true], 'Accept and Decline are on the toast itself');
    assert.equal(o.toastKind.top.point, 'TOP', 'toast hangs from its TOP (under the pill, else top centre)');
    assert.equal(o.after.toasts.length, 0, 'toast gone after ' + action);
    assert.equal(o.badgeAfter, 0, 'badge cleared after ' + action);
    if (action === 'accept') {
      assert.equal(o.sent.length, 1, 'accept sends the location back');
      assert.match(o.sent[0].msg, /^LOC\|/);
    } else {
      assert.ok(o.sent.every(s => !/^LOC\|/.test(s.msg)), 'decline shares no location');
    }
  }
});

test('standalone Alerts: trip toasts stack under TransitPill, click opens the sheet, close themselves; capped at 3', () => {
  const h = createSession({ faction: 'Horde', pos: { map: 1, x: 1630, y: -4430 }, pre: '__mock.knowGadgetzan = true', sliceMs: 250, askedMs: false });
  const o0 = h.json(`(function()
    SlashCmdList.TRANSIT("gadgetzan")
    return { toastsBefore = #Transit.Alerts.State().toasts }
  end)()`);
  assert.equal(o0.toastsBefore, 0);
  h.waitForSheet();
  h.followSheet();
  h.advance(0.5);
  assert.equal(h.json('Transit.Pill.IsShown()'), true, 'the pill is up while following');
  const o = h.json(`(function()
    local out = {}
    -- with the pill up, a toast hangs 8px under it; the first toast replaces nothing
    Transit.Alerts.Notify("Route updated", "New arrival 5:00 · to Gadgetzan", "clock")
    for i = 1, 2 do __tick(0.05) end
    local first = Transit.Alerts.Toasts()[1].frame
    out.underPill = first.__points[1]
    out.one = Transit.Alerts.State()
    -- same key replaces; three more distinct keys cap at MAX_TOASTS (3)
    Transit.Alerts.Notify("Route updated", "again", "clock")
    out.sameKey = #Transit.Alerts.State().toasts
    for _, k in ipairs({ "a", "b", "c" }) do Transit.Alerts.Toast({ key = "t:" .. k, title = k, text = k, duration = 6 }) end
    out.capped = #Transit.Alerts.State().toasts
    out.stackGap = Transit.Alerts.Toasts()[2].frame.__points[1].point .. ">" .. Transit.Alerts.Toasts()[1].frame.__points[1].point
    Transit.Alerts.Clear()
    for i = 1, 4 do __tick(0.05) end
    -- clicking a trip toast opens the route sheet of the followed trip
    Transit.RouteSheet.Close(); for i = 1, 4 do __tick(0.05) end
    out.sheetClosed = Transit.RouteSheet.IsShown()
    Transit.Alerts.Notify("Route updated", "x", "clock")
    __script(Transit.Alerts.Toasts()[1].frame, "OnClick")
    for i = 1, 6 do __tick(0.05) end
    out.sheetAfterClick = Transit.RouteSheet.IsShown()
    out.toastsAfterClick = #Transit.Alerts.State().toasts
    -- a trip toast closes itself after its duration
    Transit.Alerts.Notify("Route updated", "y", "clock")
    out.live = #Transit.Alerts.State().toasts
    out.log = __mock.log
    return out
  end)()`);
  h.advance(8);
  const after = h.json('#Transit.Alerts.State().toasts');
  assert.equal(lastLuaError(o.log), '', 'no Lua error');
  assert.equal(o.underPill.point, 'TOP');
  assert.equal(o.underPill.y, -8, 'toast sits 8px under TransitPill while the pill is up');
  assert.equal(o.one.toasts.length, 1);
  assert.equal(o.sameKey, 1, 'same key replaces the toast');
  assert.equal(o.capped, 3, 'at most MAX_TOASTS (3) on screen');
  assert.equal(o.sheetClosed, false);
  assert.equal(o.sheetAfterClick, true, 'clicking a trip toast opens the route sheet');
  assert.equal(o.toastsAfterClick, 0, 'the clicked toast is dismissed');
  assert.equal(o.live, 1);
  assert.equal(after, 0, 'trip toast closes itself');
  // pill gone (trip stopped): the toast hangs from the top centre instead
  h.exec('Transit.Nav.Stop()'); h.advance(0.5);
  h.exec('Transit.Alerts.Notify("Route updated", "z", "clock")');
  assert.equal(h.json('Transit.Alerts.Toasts()[1].frame.__points[1].y'), -64, 'without the pill: top centre');
  assertClean(h);
});

test('MinimapButton: 195° on the rim (round + square minimap), default angle, badge, /transit minimap toggle', () => {
  const h = createSession();
  const expectOffset = (shape, deg) => {
    const rad = deg * Math.PI / 180, x = Math.cos(rad), y = Math.sin(rad), w = 140 / 2 + 6;
    if (shape === 'ROUND') return { x: x * w, y: y * w };
    const dw = Math.sqrt(2 * w * w) - 10;
    return { x: Math.max(-w, Math.min(x * dw, w)), y: Math.max(-w, Math.min(y * dw, w)) };
  };
  const place = (shape) => h.json(`(function()
    Minimap:SetSize(140, 140)
    function GetMinimapShape() return ${JSON.stringify(shape)} end
    Transit.MinimapButton.Place()
    local pts = Transit.MinimapButton.Button().__points
    local p = pts[#pts]
    return { point = p.point, relPoint = p.relPoint, x = p.x, y = p.y }
  end)()`);
  const state0 = h.json(`{ built = Transit.MinimapButton.Button() ~= nil, shown = Transit.MinimapButton.Button():IsShown(), badge = Transit.MinimapButton.Badge(),
    angle = Transit.MinimapButton.Wanted(), size = Transit.MinimapButton.Button():GetWidth(), name = (_G.TransitMinimapButton == Transit.MinimapButton.Button()) and 'TransitMinimapButton' or nil }`);
  assert.equal(state0.built, true);
  assert.equal(state0.shown, true, 'standalone: the launcher is on the minimap');
  assert.equal(state0.name, 'TransitMinimapButton');
  assert.equal(state0.size, 32);
  for (const shape of ['ROUND', 'SQUARE']) {
    const got = place(shape), want = expectOffset(shape, 195);
    assert.equal(got.point, 'CENTER'); assert.equal(got.relPoint, 'CENTER');
    assert.ok(Math.abs(got.x - want.x) < 1e-6 && Math.abs(got.y - want.y) < 1e-6, `${shape}: 195° offset ${JSON.stringify(got)} vs ${JSON.stringify(want)}`);
  }
  const sq = expectOffset('SQUARE', 195), rd = expectOffset('ROUND', 195);
  assert.ok(sq.x < rd.x - 1, 'the square minimap clamps the button to the square edge (x -76 vs -73.4)');
  // a stored angle (dragged) wins over the default; K.PlaceOnMinimap normalises it
  h.exec('TransitDB.ui.minimapAngle = 90; Transit.MinimapButton.Place()');
  const top = h.json('(function() local p = Transit.MinimapButton.Button().__points; return p[#p] end)()');
  assert.ok(Math.abs(top.x) < 1e-6 && Math.abs(top.y - 76) < 1e-6, 'angle 90 is the top of the round minimap: ' + JSON.stringify(top));
  // badge count: 0 hides, 1..9 shows the number, more shows 9+
  const badges = h.json(`(function()
    local MB, out = Transit.MinimapButton, {}
    for _, n in ipairs({ 0, 3, 12 }) do MB.SetBadge(n); out[#out + 1] = { n = MB.Badge(), shown = MB.Button().badge:IsShown(), text = MB.Button().badge.text:GetText() } end
    MB.SetBadge(0)
    return out
  end)()`);
  assert.deepEqual(badges.map(b => b.shown), [false, true, true]);
  assert.deepEqual(badges.slice(1).map(b => b.text), ['3', '9+']);
  // /transit minimap hides and shows it again; the choice persists in the DB
  h.exec('SlashCmdList.TRANSIT("minimap")');
  assert.deepEqual(h.json('{ hidden = Transit.MinimapButton.IsHidden(), shown = Transit.MinimapButton.Button():IsShown(), db = TransitDB.ui.minimapHide }'), { hidden: true, shown: false, db: true });
  h.exec('SlashCmdList.TRANSIT("minimap")');
  assert.deepEqual(h.json('{ hidden = Transit.MinimapButton.IsHidden(), shown = Transit.MinimapButton.Button():IsShown() }'), { hidden: false, shown: true });
  // left click opens the search; right click with a trip opens the sheet (no trip: still the search)
  h.exec('__script(Transit.MinimapButton.Button(), "OnClick", "LeftButton"); for i = 1, 4 do __tick(0.05) end');
  assert.equal(h.json('Transit.Palette.IsShown()'), true, 'left click toggles the palette');
  assertClean(h);
});

test('MinimapButton hosted handoff: the iZeroth phone mode hides the Transit launcher, switching it off brings it back', { skip: NO_IZEROTH }, () => {
  const h = createSession({ mode: 'phone', faction: 'Horde', pos: { map: 1, x: 1630, y: -4430 } });
  const on = h.json('{ wanted = Transit.MinimapButton.Wanted(), shown = Transit.MinimapButton.Button() ~= nil and Transit.MinimapButton.Button():IsShown() or false }');
  assert.deepEqual(on, { wanted: false, shown: false }, 'phone mode: the phone\'s own minimap button opens Transit, ours steps aside');
  h.exec('iZeroth.SetMode(false); for i = 1, 6 do __tick(0.05) end');
  assert.deepEqual(h.json('{ wanted = Transit.MinimapButton.Wanted(), shown = Transit.MinimapButton.Button():IsShown() }'), { wanted: true, shown: true });
  h.exec('iZeroth.SetMode(true); for i = 1, 6 do __tick(0.05) end');
  assert.deepEqual(h.json('{ wanted = Transit.MinimapButton.Wanted(), shown = Transit.MinimapButton.Button():IsShown() }'), { wanted: false, shown: false });
  assertClean(h);
});

test('MinimapRoute: the OnUpdate driver is hidden when idle, runs on an active trip, hides + clears its lines on Nav.Stop', () => {
  const h = createSession({ faction: 'Horde', pos: { map: 1, x: 1630, y: -4430 }, pre: '__mock.knowGadgetzan = true', sliceMs: 250, askedMs: false });
  h.exec('Minimap:SetSize(140, 140); Minimap:Show(); __mock.minimapRadius = 400');
  const visLines = () => h.json(`(function()
    local n = 0
    for _, l in ipairs(__mock.lines) do
      local p, inMini = l, false
      for _ = 1, 8 do p = p and p.__parent; if p == Minimap then inMini = true; break end end
      if inMini and l.__shown ~= false then n = n + 1 end
    end
    return n
  end)()`);
  assert.equal(h.json('Transit.MinimapRoute.Driver:IsShown()'), false, 'idle: no per-frame driver (zero idle cost)');
  h.advance(1);
  assert.equal(visLines(), 0, 'idle: nothing drawn on the minimap');
  h.exec('SlashCmdList.TRANSIT("gadgetzan")');
  h.waitForSheet();
  h.followSheet();
  h.advance(1.5);
  assert.equal(h.json('Transit.Nav.Trip() ~= nil'), true);
  assert.equal(h.json('Transit.MinimapRoute.Driver:IsShown()'), true, 'a trip starts the driver');
  const drawn = visLines();
  assert.ok(drawn > 0, 'the route ahead is drawn on the minimap (' + drawn + ' lines)');
  // minimapRoute = false hides the drawing without stopping the trip
  h.exec('Transit.Nav.Settings().minimapRoute = false'); h.advance(0.5);
  assert.equal(visLines(), 0, 'the Minimap route switch off clears the drawing');
  h.exec('Transit.Nav.Settings().minimapRoute = true'); h.advance(1.5);
  assert.ok(visLines() > 0, 'switching it back on redraws');
  h.exec('Transit.Nav.Stop()'); h.advance(0.3);
  assert.equal(h.json('Transit.MinimapRoute.Driver:IsShown()'), false, 'Nav.Stop hides the driver');
  assert.equal(visLines(), 0, 'Nav.Stop clears every line');
  assertClean(h);
});

test('hosted phone smoke (Transit app + Departures app): palette without focus, route sheet, follow banner, Departures tile', { skip: NO_IZEROTH }, () => {
  const h = createSession({ mode: 'phone', faction: 'Horde', pos: { map: 1, x: 1630, y: -4430 }, pre: '__mock.knowGadgetzan = true',
    phoneBoot: 'iZeroth.SetMode(false); iZeroth.SetMode(true); for i = 1, 10 do __tick(0.05) end', bootTicks: 80, sliceMs: 250, askedMs: false });
  h.exec(BOARD_LUA);
  h.exec(`
    local P, out = iZeroth, {}
    __script(P.AppButton("transit"), "OnClick"); for i = 1, 6 do __tick(0.05) end
    out.palette = Transit.Palette.State(); out.hosted = Transit.Palette.Hosted()
    __script(Transit.Palette.FriendButton(), "OnClick"); for i = 1, 4 do __tick(0.05) end
    out.friends = Transit.FriendsUI.State()
    P.Escape(); for i = 1, 4 do __tick(0.05) end
    local eb = Transit.Palette.Edit()
    eb:SetText("gadg"); __script(eb, "OnTextChanged", true)
    out.typed = Transit.Palette.State()
    __script(eb, "OnEnterPressed")
    for i = 1, 6000 do __tick(0.05); local s = Transit.RouteSheet.State(); if s.shown and not s.loading then break end end
    out.sheet = Transit.RouteSheet.State(); out.sheetHosted = Transit.RouteSheet.Hosted()
    __script(Transit.RouteSheet.FollowButton(), "OnClick"); for i = 1, 10 do __tick(0.05) end
    out.following = Transit.RouteSheet.State(); out.banner = P.State(); out.app = P.App()
    P.Escape(); for i = 1, 6 do __tick(0.05) end
    __script(P.AppButton("departures"), "OnClick"); for i = 1, 25 do __tick(0.05) end
    out.dep = Transit.Departures.State()
    __script(Transit.Departures.Chip("all"), "OnClick")
    out.depAll = Transit.Departures.State()
    P.Escape(); for i = 1, 6 do __tick(0.05) end
    out.home = P.State()
    out.log = __mock.log
    __out = out
  `);
  const o = h.json('__out');
  assert.equal(lastLuaError(o.log), '', 'no Lua error');
  assert.ok(o.hosted && o.palette.shown && !o.palette.focus, 'the Transit app hosts the palette without stealing keyboard focus');
  assert.deepEqual(o.palette.nearby, ['Flight'], 'Nearby shows only the flight tile without a POI provider');
  assert.ok(o.palette.shortcuts.some(s => /^Home/.test(s)) && !o.palette.chips.some(c => /Thunder Bluff|Undercity|Find a friend/.test(c)));
  assert.equal(o.friends.shown, true, 'the header Find a friend icon opens FriendsUI');
  assert.equal(o.typed.items[0].name, 'Gadgetzan');
  assert.ok(o.sheetHosted && o.sheet.shown && !o.sheet.err, 'the route shows in the phone: ' + o.sheet.err);
  assert.equal(o.sheet.stops[o.sheet.stops.length - 1].place, 'Gadgetzan');
  assert.equal(o.following.follow, 'Navigating');
  assert.equal(o.app, 'transit');
  assert.ok(o.banner.banner && /Gadgetzan/.test(o.banner.banner.title), 'a banner announces the trip');
  assert.equal(o.dep.hosted, true, 'the phone Departures app is the hosted board');
  assert.equal(o.dep.rows.length, 2, 'nearby: two Horde zeppelins on Kalimdor');
  assert.ok(o.dep.rows.some(r => r.time === 'boarding'), 'the docked zeppelin boards');
  assert.ok(o.dep.rows.some(r => /learned ±4s/.test(r.tag)) && o.dep.rows.some(r => r.tag === 'estimate'));
  assert.equal(o.depAll.rows.length, 2, 'all: still only the player faction');
  assert.equal(o.home.app, 'home');
  assertClean(h);
});
