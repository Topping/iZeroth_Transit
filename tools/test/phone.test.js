'use strict';
// Phone mode end to end in fengari against the mock WoW API: /phone mode -> /phone -> Transit app -> "gadg" ->
// first result -> route -> Start -> Departures (stubbed WS.Clock.Board) -> Map (stubbed map art) -> Esc home -> put away.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { newState, ROOT } = require('./lua-harness');

const TOC = fs.readFileSync(path.join(ROOT, 'iZeroth_Transit.toc'), 'utf8').split(/\r?\n/).filter(l => l && !l.startsWith('#')).map(l => l.trim());

test('phone mode: transit, departures, map, home, put away, without Lua errors', () => {
  const h = newState();
  h.file('tools\\test\\wow-mock.lua');
  h.exec('__mock.knowGadgetzan = true');
  for (const f of ['Base.lua', 'Kit.lua', 'Phone.lua', 'Apps.lua']) h.file('..\\iZeroth\\' + f);
  for (const f of TOC) h.file(f);
  h.exec(`
    local function ticks(n) for i = 1, n do __tick(0.05) end end
    __fire("ADDON_LOADED", "iZeroth_Transit")
    __fire("PLAYER_LOGIN")
    __fire("PLAYER_ENTERING_WORLD")
    ticks(80)
    Transit.Jobs.sliceMs = 250
    local P = iZeroth
    __out = {}
    P.SetMode(false); P.SetMode(true); ticks(10)
    __out.on = P.State()
    SlashCmdList.IZEROTH(""); ticks(10)
    __out.away = P.State()
    SlashCmdList.IZEROTH(""); ticks(10)
    __out.back = P.State()
    __script(P.AppButton("transit"), "OnClick"); ticks(6)
    __out.palette = Transit.Palette.State()
    __out.hosted = Transit.Palette.Hosted()
    __out.phoneStrata = iZerothPhone and iZerothPhone:GetFrameStrata()
    __out.pillStrata = iZerothPill and iZerothPill:GetFrameStrata()
    __script(Transit.Palette.FriendButton(), "OnClick"); ticks(4)
    __out.friendsFromBtn = Transit.FriendsUI.State()
    P.Escape(); ticks(4)
    local eb = Transit.Palette.Edit()
    eb:SetText("gadg"); __script(eb, "OnTextChanged", true)
    __out.typed = Transit.Palette.State()
    __script(eb, "OnEnterPressed")
    for i = 1, 6000 do __tick(0.05); local s = Transit.RouteSheet.State(); if s.shown and not s.loading then break end end
    __out.sheet = Transit.RouteSheet.State()
    __out.sheetHosted = Transit.RouteSheet.Hosted()
    __script(Transit.RouteSheet.FollowButton(), "OnClick"); ticks(10)
    __out.following = Transit.RouteSheet.State()
    __out.banner = P.State()
    __out.app1 = P.App()
    Transit.Clock = Transit.Clock or {}
    Transit.Clock.Board = function(t) return {
      { route = "OG_UC", kind = "zeppelin", vessel = "The Iron Eagle", from = "Orgrimmar", to = "Undercity", fromHub = "nope", map = 1, x = 1320, y = -4650, departsIn = 95, docked = false, period = 300, acc = 4, src = "ride", estimated = false, faction = 2 },
      { route = "OG_GG", kind = "zeppelin", vessel = "The Purple Princess", from = "Orgrimmar", to = "Grom'gol", map = 1, x = 1360, y = -4620, departsIn = 0, docked = true, period = 300, src = "seed", estimated = true, faction = 2 },
      { route = "MEN", kind = "boat", from = "Menethil", to = "Theramore", map = 0, x = -3700, y = -600, departsIn = 30, docked = false, faction = 1 },
    } end
    P.Escape(); ticks(6)
    __script(P.AppButton("departures"), "OnClick"); ticks(25)
    __out.dep = Transit.Departures.State()
    __script(Transit.Departures.Chip("all"), "OnClick")
    __out.depAll = Transit.Departures.State()
    C_Map.GetMapArtLayers = function(id) return { { layerWidth = 1002, layerHeight = 668, tileWidth = 256, tileHeight = 256, minScale = 1, maxScale = 1, additionalZoomSteps = 0 } } end
    C_Map.GetMapArtLayerTextures = function(id, i) local t = {}; for k = 1, 12 do t[k] = 100000 + k end; return t end
    P.Escape(); ticks(6)
    __script(P.AppButton("map"), "OnClick"); ticks(10)
    __out.map = Transit.PhoneMap.State()
    Transit.PhoneMap.ZoomBy(2)
    __out.mapZoomed = Transit.PhoneMap.State()
    P.Escape(); ticks(6)
    __out.home = P.State()
    P.Escape(); ticks(10)
    __out.put = P.State()
    local fails = {}
    for k, v in pairs(Transit.failures or {}) do if string.find(k, "phone") then fails[#fails + 1] = k .. ": " .. tostring(v) end end
    for k, v in pairs(iZeroth.failures or {}) do if string.find(k, "app ") or k == "phone" then fails[#fails + 1] = k .. ": " .. tostring(v) end end
    local zused = {}
    for k in pairs(iZeroth.Kit.used) do zused[#zused + 1] = k end
    __out.zused = zused
    __out.fails = fails
    local used = {}
    for k in pairs(Transit.Kit.used) do used[#used + 1] = k end
    __out.used = used
    __out.log = __mock.log
  `);
  const o = h.json('__out');
  const log = o.log.join('\n');
  console.log(`# status: ${o.on.time}, battery ${o.on.battery}%; sheet: ${o.sheet.headline} ${o.sheet.subtitle}; banner: ${o.banner.banner && o.banner.banner.title} / ${o.banner.banner && o.banner.banner.body}`);
  for (const r of o.dep.rows) console.log(`#   ${r.title}  ${r.sub}  ${r.time}  [${r.tag}]`);
  console.log(`# map: ${o.map.tiles} tiles, player ${o.map.player}, route lines ${o.map.lines}, dest ${o.map.dest}, zoom ${o.map.zoom} -> ${o.mapZoomed.zoom}`);
  assert.ok(!/error/i.test(log), 'a Lua error was printed:\n' + log);
  assert.deepEqual(o.fails, [], 'phone failures');
  assert.ok(o.on.mode && o.on.shown && o.on.app === 'home', '/phone mode turns it on and shows the home screen');
  assert.equal(o.on.time, '14:05');
  assert.equal(o.on.battery, 40, 'battery = average durability');
  assert.ok(!o.away.shown && o.back.shown, '/phone puts it away and pulls it out');
  assert.ok(o.hosted && o.palette.shown && !o.palette.focus, 'the Transit app hosts the palette without stealing keyboard focus');
  assert.equal(o.phoneStrata, 'MEDIUM', 'phone uses MEDIUM strata so it sits behind the World Map and system dialogs');
  assert.equal(o.pillStrata, 'MEDIUM', 'collapsed pill uses MEDIUM strata so it sits behind the World Map and system dialogs');
  assert.deepEqual(o.palette.nearby, ['Flight'], 'Nearby shows only the flight tile (POI categories stay hidden without a provider such as Questie), no capitals or Find a friend');
  assert.ok(o.palette.shortcuts.some(s => /^Home/.test(s)), 'Home shortcut stays visible');
  assert.ok(!o.palette.chips.some(c => /Thunder Bluff|Undercity|Find a friend/.test(c)), 'no capitals or Find a friend in quick chips');
  assert.equal(o.friendsFromBtn.shown, true, 'tapping header Find a friend icon opens FriendsUI');
  assert.equal(o.typed.items[0].name, 'Gadgetzan');
  assert.ok(o.sheetHosted && o.sheet.shown && !o.sheet.err, 'the route shows in the phone: ' + o.sheet.err);
  assert.equal(o.sheet.stops[o.sheet.stops.length - 1].place, 'Gadgetzan');
  assert.equal(o.following.follow, 'Navigating');
  assert.equal(o.app1, 'transit');
  assert.ok(o.banner.banner && /Gadgetzan/.test(o.banner.banner.title), 'a banner announces the trip');
  assert.equal(o.dep.rows.length, 2, 'nearby: two Horde zeppelins on Kalimdor');
  assert.equal(o.dep.rows[0].title, 'Orgrimmar  →  Undercity', 'nearest first');
  assert.equal(o.dep.rows[1].time, 'boarding');
  assert.ok(o.dep.rows.some(r => /learned ±4s/.test(r.tag)) && o.dep.rows.some(r => r.tag === 'estimate'));
  assert.equal(o.depAll.rows.length, 2, 'all: still only the player faction');
  assert.ok(o.map.art && !o.map.placeholder && o.map.tiles > 0 && o.map.player, 'the map draws tiles and the player');
  assert.ok(o.mapZoomed.zoom > o.map.zoom);
  assert.equal(o.home.app, 'home');
  assert.ok(!o.put.shown, 'Esc on the home screen puts the phone away');
  for (const name of o.used) assert.ok(fs.existsSync(path.join(ROOT, '..', 'iZeroth', 'Media', name + '.tga')), 'missing iZeroth Media\\' + name + '.tga');
  for (const name of o.zused) assert.ok(fs.existsSync(path.join(ROOT, '..', 'iZeroth', 'Media', name + '.tga')), 'missing iZeroth Media\\' + name + '.tga');
});
