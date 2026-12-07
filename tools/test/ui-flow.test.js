'use strict';
// The interface end to end in fengari against the mock WoW API (wow-mock.lua):
// /transit opens the palette -> type "gadg" -> Gadgetzan first -> Enter -> the route sheet shows the plan's legs ->
// alternative 2 -> "Follow the spirit" -> the pill counts down -> arrival. Also: /transit ui (gallery) runs,
// every media name the Lua asked for exists in Media\, every TGA has a valid header and power-of-two size.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { newState, ROOT } = require('./lua-harness');

const TOC = fs.readFileSync(path.join(ROOT, 'iZeroth_Transit.toc'), 'utf8').split(/\r?\n/).filter(l => l && !l.startsWith('#')).map(l => l.trim());

function loadAddon(h) {
  for (const f of TOC) h.file(f);
}

test('palette -> route sheet -> follow -> pill -> arrival, without Lua errors', () => {
  const h = newState();
  h.file('tools\\test\\wow-mock.lua');
  h.exec('__mock.knowGadgetzan = true');
  loadAddon(h);
  h.exec(`
    __fire("ADDON_LOADED", "iZeroth_Transit")
    __fire("PLAYER_LOGIN")
    __fire("PLAYER_ENTERING_WORLD")
    for i = 1, 80 do __tick(0.05) end
    Transit.Jobs.sliceMs = 250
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
  const MEDIA = path.join(ROOT, '..', 'iZeroth', 'Media');
  for (const name of o.used) assert.ok(fs.existsSync(path.join(MEDIA, name + '.tga')), 'missing iZeroth Media\\' + name + '.tga');
});

test('static: icon names used in UI Lua exist; every TGA has a valid header and power-of-two size', () => {
  const MEDIA = path.join(ROOT, '..', 'iZeroth', 'Media');
  const ui = fs.readdirSync(path.join(ROOT, 'UI')).map(f => fs.readFileSync(path.join(ROOT, 'UI', f), 'utf8')).join('\n');
  const names = new Set();
  for (const m of ui.matchAll(/icon\s*=\s*"([a-z0-9-]+)"/g)) names.add('i-' + m[1]);
  for (const m of ui.matchAll(/K\.(?:Icon|SetIcon)\([^,]+,\s*"([a-z0-9-]+)"/g)) names.add('i-' + m[1]);
  for (const m of ui.matchAll(/K\.(?:Tex|Media)\([^)]*?"([a-z0-9-]+)"/g)) names.add(m[1]);
  const kit = fs.readFileSync(path.join(ROOT, 'UI', 'Kit.lua'), 'utf8');
  for (const m of /K\.ICONS = \{([^}]*)\}/.exec(kit)[1].matchAll(/"([a-z0-9-]+)"/g)) names.add('i-' + m[1]);
  names.delete('i-');      // K.Tex(parent, "i-" .. name): the name part is checked above
  for (const n of names) assert.ok(fs.existsSync(path.join(MEDIA, n + '.tga')), 'missing iZeroth Media\\' + n + '.tga');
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
    const h = newState();
    h.file('tools\\test\\wow-mock.lua');
    h.exec(`__mock.faction = "${faction}"`);
    loadAddon(h);
    h.exec(`
      __fire("ADDON_LOADED", "iZeroth_Transit")
      __fire("PLAYER_LOGIN")
      __fire("PLAYER_ENTERING_WORLD")
      Transit.Jobs.sliceMs = 250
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
const IZEROTH_DIR = path.resolve(ROOT, process.env.IZEROTH_DIR || path.join('..', 'iZeroth'));
const IZEROTH_FILES = ['Base.lua', 'Kit.lua', 'Phone.lua', 'Apps.lua'];
const NO_IZEROTH = IZEROTH_FILES.every(f => fs.existsSync(path.join(IZEROTH_DIR, f)))
  ? false : `iZeroth host addon not found at ${IZEROTH_DIR} (set IZEROTH_DIR)`;

test('PLAYER_REGEN_DISABLED clears focus on floating and hosted palette edit boxes (one module-level watcher)', () => {
  const h = newState();
  h.file('tools\\test\\wow-mock.lua');
  loadAddon(h);
  h.exec(`
    __fire("ADDON_LOADED", "iZeroth_Transit")
    __fire("PLAYER_LOGIN")
    __fire("PLAYER_ENTERING_WORLD")
    for i = 1, 20 do __tick(0.05) end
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
  const h = newState();
  h.file('tools\\test\\wow-mock.lua');
  loadAddon(h);
  h.exec(`
    __fire("ADDON_LOADED", "iZeroth_Transit")
    __fire("PLAYER_LOGIN")
    __fire("PLAYER_ENTERING_WORLD")
    for i = 1, 20 do __tick(0.05) end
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
  const h = newState();
  h.file('tools\\test\\wow-mock.lua');
  for (const f of IZEROTH_FILES) h.file(path.join(IZEROTH_DIR, f));
  loadAddon(h);
  h.exec(`
    __fire("ADDON_LOADED", "iZeroth_Transit")
    __fire("PLAYER_LOGIN")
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
