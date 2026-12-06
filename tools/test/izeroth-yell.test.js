'use strict';
// iZeroth alone (no Transit) with the Yell app: chat events become posts, repeats count up, filters work,
// the badge counts unread posts, and the app opens without Lua errors.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { newState, ROOT } = require('./lua-harness');

const YELL = path.join(ROOT, '..', 'iZeroth_Yell', 'Yell.lua');
// The Yell app lives in its own sibling repo; skip when it is not checked out next to this one.
test('iZeroth + Yell: chat becomes a feed', { skip: !fs.existsSync(YELL) && 'sibling repo ../iZeroth_Yell not present' }, () => {
  const h = newState();
  h.file('tools\\test\\wow-mock.lua');
  for (const f of ['Base.lua', 'Kit.lua', 'Phone.lua', 'Apps.lua']) h.file('..\\iZeroth\\' + f);
  h.file('..\\iZeroth_Yell\\Yell.lua');
  h.exec(`
    local function ticks(n) for i = 1, n do __tick(0.05) end end
    __fire("PLAYER_LOGIN")
    ticks(5)
    local Z, Y = iZeroth, iZerothYell
    __out = {}
    __fire("CHAT_MSG_CHANNEL", "WTS [Arcanite Bar] 40g", "Goldie-Realm", "", "2. Trade - City", "", "", 0, 2, "Trade - City", 0, 1, "Player-1")
    __fire("CHAT_MSG_CHANNEL", "WTS [Arcanite Bar] 40g", "Goldie-Realm", "", "2. Trade - City", "", "", 0, 2, "Trade - City", 0, 2, "Player-1")
    __fire("CHAT_MSG_GUILD", "anyone for UBRS?", "Tanky", "", "", "", "", 0, 0, "", 0, 3, "Player-2")
    __fire("CHAT_MSG_MONSTER_YELL", "You are not prepared!", "Illidan", "", "", "", "", 0, 0, "", 0, 4)
    __fire("CHAT_MSG_WHISPER", "secret", "Spy", "", "", "", "", 0, 0, "", 0, 5, "Player-3")
    __out.before = Y.State()
    Z.SetMode(true); ticks(10)
    __out.apps = {}
    for i, a in ipairs(Z.Apps()) do __out.apps[i] = a.id end
    __script(Z.AppButton("yell"), "OnClick"); ticks(10)
    __out.open = Y.State()
    __out.app = Z.App()
    Y.SetFilter("guild")
    __out.guild = Y.State()
    Y.SetFilter("all")
    Z.Open("settings"); ticks(10)
    __out.settings = Z.App()
    -- gestures: drag the Yell feed up, then swipe up from the home bar
    for i = 1, 40 do __fire("CHAT_MSG_GUILD", "post number " .. i .. " with enough words to take some room in the feed", "Tanky", "", "", "", "", 0, 0, "", 0, 10 + i, "Player-2") end
    Z.Open("yell"); ticks(12)
    local sc = Z.scrollers[1]            -- Yell was built first
    local cx, cy, downNow = 500, 400, false
    function GetCursorPosition() return cx, cy end
    function IsMouseButtonDown() return downNow end
    local hot = { [sc.view] = true, [Z.Screen()] = true }
    local function point(set) hot = set end
    local mt = getmetatable(sc.view)
    local index = mt.__index
    mt.__index = function(t, k)
      if k == "IsMouseOver" then return function(self) return hot[self] or false end end
      if k == "IsVisible" then return function() return true end end
      if k == "GetLeft" then return function() return 100 end end
      return index(t, k)
    end
    downNow = true; ticks(1)
    for i = 1, 6 do cy = cy + 20; ticks(1) end
    __out.dragged = sc.content.offset
    downNow = false; ticks(1)
    ticks(10)
    __out.coasted = sc.content.offset
    point({ [Z.HomeButton()] = true, [Z.Screen()] = true })
    cy = 100; downNow = true; ticks(1)
    for i = 1, 4 do cy = cy + 15; ticks(1) end
    downNow = false; ticks(8)
    __out.swipedHome = Z.App()
    __out.gestureFail = Z.failures["gestures"]
    local fails = {}
    for k, v in pairs(Z.failures or {}) do if string.find(k, "app ") or k == "phone" then fails[#fails + 1] = k .. ": " .. tostring(v) end end
    __out.fails = fails
    local used = {}
    for k in pairs(Z.Kit.used) do used[#used + 1] = k end
    __out.used = used
    __out.log = __mock.log
  `);
  const o = h.json('__out');
  const log = o.log.join('\n');
  assert.ok(!/error/i.test(log), 'a Lua error was printed:\n' + log);
  assert.deepEqual(o.fails, [], 'app failures');
  assert.equal(o.before.posts, 3, 'three posts: the repeat counts up, the whisper is ignored');
  assert.equal(o.before.unread, 3);
  assert.deepEqual(o.apps, ['yell', 'settings'], 'iZeroth works without Transit');
  assert.equal(o.app, 'yell');
  assert.equal(o.open.shown, 3);
  assert.equal(o.open.rows[0].who, 'Illidan', 'newest first');
  assert.match(o.open.rows[2].meta, /Trade .*×2/, 'trade spam counts up: ' + o.open.rows[2].meta);
  assert.equal(o.open.rows[2].who, 'Goldie', 'realm stripped');
  assert.equal(o.open.unread, 0, 'opening clears unread');
  assert.equal(o.guild.shown, 1);
  assert.equal(o.settings, 'settings');
  assert.equal(o.gestureFail, undefined, 'gesture error: ' + o.gestureFail);
  assert.ok(o.dragged > 100, 'a drag scrolls the feed: ' + o.dragged);
  assert.ok(o.coasted > o.dragged, 'and it coasts after release: ' + o.coasted);
  assert.equal(o.swipedHome, 'home', 'swiping up from the home bar goes home');
  for (const name of o.used) assert.ok(fs.existsSync(path.join(ROOT, '..', 'iZeroth', 'Media', name + '.tga')), 'missing iZeroth Media\\' + name + '.tga');
});
