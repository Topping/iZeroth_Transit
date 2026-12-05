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

test('palette -> route sheet -> follow -> pill -> arrival, without Lua errors', () => {
  const h = newState();
  h.file('tools\\test\\wow-mock.lua');
  h.exec('__mock.knowGadgetzan = true');
  for (const f of TOC) h.file(f);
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

test('nearest rest area and mailbox respect Alliance/Horde/Neutral and plan safely', () => {
  function runSession(faction, script) {
    const h = newState();
    h.file('tools\\test\\wow-mock.lua');
    h.exec(`__mock.faction = "${faction}"`);
    for (const f of TOC) h.file(f);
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

  // 1. Horde player standing right inside Southshore (Alliance town): must route to Tarren Mill, NEVER Southshore
  //    Also check WoW Forever Dalaran (Alliance city) and Booty Bay (Neutral).
  const horde = runSession('Horde', `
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
  assert.match(ally.restSheet.subtitle, /Southshore|Dalaran|Amisi/i);
  assert.ok(ally.mailSheet.shown && !ally.mailSheet.err, ally.mailSheet.err);
  assert.match(ally.mailSheet.subtitle, /Southshore|Dalaran|Amisi/i);
  assert.equal(ally.bb.name, 'Booty Bay');
});
