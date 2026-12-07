'use strict';
// End-to-end tests for "Find a friend" (Core/Friends.lua, UI/Friends.lua, UI/PhoneApps.lua):
// 1. Two-player phone flow over Battle.net (BNSendGameData -> BN_CHAT_MSG_ADDON):
//    Player A requests -> Player B gets iZeroth notification + badge -> accepts ->
//    Player B's location is sent back -> Player A's RouteSheet calculates & loads the route.
// 2. Same-realm WHISPER flow: decline, friend inside an instance, ignored sender, privacy toggle, timeout.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { newState, ROOT, readToc } = require('./lua-harness');

// Optional host phone addon: IZEROTH_DIR, else the sibling checkout ../iZeroth. Standalone tests never touch it;
// the hosted-phone variant runs when it is present and skips with a clear message when it is not.
const IZEROTH_ROOT = path.resolve(ROOT, process.env.IZEROTH_DIR || path.join('..', 'iZeroth'));
const HAVE_IZEROTH = fs.existsSync(path.join(IZEROTH_ROOT, 'iZeroth.toc'));
const NO_IZEROTH = HAVE_IZEROTH ? false : `iZeroth host addon not found at ${IZEROTH_ROOT} (set IZEROTH_DIR or check out ../iZeroth)`;
const IZEROTH_TOC = HAVE_IZEROTH ? readToc(IZEROTH_ROOT, 'iZeroth.toc') : [];
const TRANSIT_TOC = readToc('iZeroth_Transit.toc');

function bootPlayer({ name, faction, map, x, y, subzone, zone, inInstance, instanceName, withPhone }) {
  const h = newState();
  h.file('tools/test/wow-mock.lua');
  h.exec(`
    __mock.faction = "${faction || 'Horde'}"
    __mock.playerName = "${name}"
    __mock.inst = ${map === null ? 'nil' : map}
    __mock.px = ${x === null ? 'nil' : x}
    __mock.py = ${y === null ? 'nil' : y}
    __mock.sentWhisper = {}
    __mock.sentBnet = {}
    __mock.ignored = {}
    __mock.bnetFriends = {}
    __mock.wowFriends = {}
    BNET_CLIENT_WOW = "WoW"
    function UnitName() return __mock.playerName end
    function GetRealZoneText() return "${zone || 'The Barrens'}" end
    function GetSubZoneText() return "${subzone || ''}" end
    function GetInstanceInfo() return "${instanceName || 'Deadmines'}" end
    C_ChatInfo = C_ChatInfo or { RegisterAddonMessagePrefix = function() return true end }
    local origSend = C_ChatInfo.SendAddonMessage
    function C_ChatInfo.SendAddonMessage(prefix, msg, chan, target)
      if chan == "WHISPER" then
        __mock.sentWhisper[#__mock.sentWhisper + 1] = { prefix = prefix, msg = msg, target = target }
        return true
      end
      return origSend and origSend(prefix, msg, chan, target) or true
    end
    function BNSendGameData(gameAccountID, prefix, msg)
      __mock.sentBnet[#__mock.sentBnet + 1] = { id = gameAccountID, prefix = prefix, msg = msg }
    end
    function BNGetNumFriends() return #__mock.bnetFriends end
    C_BattleNet = {
      GetFriendAccountInfo = function(i) return __mock.bnetFriends[i] end,
    }
    C_FriendList = {
      GetNumFriends = function() return #__mock.wowFriends end,
      GetFriendInfoByIndex = function(i) return __mock.wowFriends[i] end,
      IsIgnored = function(n) return __mock.ignored[n] == true end,
    }
    ${inInstance ? 'function UnitPosition() return nil end' : ''}
  `);
  if (withPhone) {
    for (const f of IZEROTH_TOC) h.file(path.join(IZEROTH_ROOT, f));
  }
  for (const f of TRANSIT_TOC) h.file(f);
  h.exec(`
    ${withPhone ? '__fire("ADDON_LOADED", "iZeroth")' : ''}
    __fire("ADDON_LOADED", "iZeroth_Transit")
    __fire("PLAYER_LOGIN")
    __fire("PLAYER_ENTERING_WORLD")
    Transit.Jobs.sliceMs = 250
    ${withPhone ? 'iZeroth.SetMode(true); iZeroth.EnsureApp("transit")' : ''}
  `);
  return h;
}

function twoPlayerBnet(withPhone) {
  // Player A in Orgrimmar, Player B at Crossroads
  const A = bootPlayer({ name: 'Arthas', faction: 'Horde', map: 1, x: 1630, y: -4430, zone: 'Orgrimmar', withPhone });
  const B = bootPlayer({ name: 'Baine', faction: 'Horde', map: 1, x: -440, y: -2596, zone: 'The Barrens', subzone: 'Crossroads', withPhone });

  // Player A has Baine as an online Battle.net friend (gameAccountID 42)
  A.exec(`
    __mock.bnetFriends = {
      { accountName = "BaineTag", gameAccountInfo = { isOnline = true, clientProgram = "WoW", gameAccountID = 42, characterName = "Baine", areaName = "The Barrens", factionName = "Horde" } }
    }
    Transit.FriendsUI.Open()
    local list = Transit.Friends.List()
    Transit.Friends.Request(list[1])
    __out = { sent = __mock.sentBnet, ui = Transit.FriendsUI.State(), log = __mock.log }
  `);
  const aStep1 = A.json('__out');
  assert.ok(!/error/i.test(aStep1.log.join('\n')), aStep1.log.join('\n'));
  assert.equal(aStep1.sent.length, 1, 'Player A sent 1 BNet location request');
  assert.equal(aStep1.sent[0].id, 42);
  assert.equal(aStep1.ui.outgoing.state, 'waiting');

  // Deliver REQ to Player B via BN_CHAT_MSG_ADDON (sender gameAccountID = 77, Arthas on B's BNet list)
  const reqMsg = aStep1.sent[0].msg;
  B.exec(`
    __mock.bnetFriends = {
      { accountName = "ArthasTag", gameAccountInfo = { isOnline = true, clientProgram = "WoW", gameAccountID = 77, characterName = "Arthas", areaName = "Orgrimmar", factionName = "Horde" } }
    }
    __fire("BN_CHAT_MSG_ADDON", "iZTransitLoc", ${JSON.stringify(reqMsg)}, "WHISPER", 77)
    local inc = Transit.Friends.Incoming()
    local reqId = inc[1] and inc[1].id
    -- hosted: tapping the phone notification opens transit with { friendReq = reqId }; standalone: the Friends window
    ${withPhone ? 'iZeroth.Open("transit", { friendReq = reqId })' : 'Transit.FriendsUI.Open()'}
    local beforeAccept = Transit.FriendsUI.State()
    Transit.Friends.Accept(reqId)
    __out = {
      reqCount = #inc,
      beforeAccept = beforeAccept,
      afterAccept = Transit.FriendsUI.State(),
      sent = __mock.sentBnet,
      log = __mock.log,
    }
  `);
  const bStep = B.json('__out');
  assert.ok(!/error/i.test(bStep.log.join('\n')), bStep.log.join('\n'));
  assert.equal(bStep.beforeAccept.shown, true, withPhone ? 'tapping notification opens FriendsUI' : 'FriendsUI opens');
  assert.equal(bStep.beforeAccept.incoming.length, 1);
  assert.equal(bStep.beforeAccept.incoming[0].short, 'Arthas');
  assert.equal(bStep.afterAccept.incoming.length, 0, 'incoming request cleared after accept');
  assert.equal(bStep.sent.length, 1, 'Player B sent LOC reply');
  assert.equal(bStep.sent[0].id, 77);
  assert.match(bStep.sent[0].msg, /^LOC\|/);

  // Deliver LOC back to Player A -> RouteSheet automatically calculates and loads the route to Baine
  const locMsg = bStep.sent[0].msg;
  A.exec(`
    __fire("BN_CHAT_MSG_ADDON", "iZTransitLoc", ${JSON.stringify(locMsg)}, "WHISPER", 42)
    for i = 1, 2000 do
      __tick(0.05)
      local s = Transit.RouteSheet.State()
      if s.shown and not s.loading then break end
    end
    __out = { sheet = Transit.RouteSheet.State(), friendsShown = Transit.FriendsUI.IsShown(), log = __mock.log }
  `);
  const aStep2 = A.json('__out');
  assert.ok(!/error/i.test(aStep2.log.join('\n')), aStep2.log.join('\n'));
  assert.equal(aStep2.friendsShown, false, 'FriendsUI closes once route loads');
  assert.ok(aStep2.sheet.shown && !aStep2.sheet.err, 'RouteSheet planned route to friend: ' + aStep2.sheet.err);
  assert.match(aStep2.sheet.subtitle, /Baine/, 'RouteSheet destination is Baine');
  assert.ok(aStep2.sheet.legs.length >= 1, 'route has at least 1 leg');
}

test('two-player Find a Friend over Battle.net and route planning (standalone, no phone)', () => twoPlayerBnet(false));

test('two-player Find a Friend over Battle.net with iZeroth phone notifications and route planning (hosted)', { skip: NO_IZEROTH }, () => twoPlayerBnet(true));

test('WHISPER flow: decline, inside instance, ignored sender, privacy toggle, and timeout', () => {
  const A = bootPlayer({ name: 'Arthas', faction: 'Horde', map: 1, x: 1630, y: -4430, withPhone: false });
  const B = bootPlayer({ name: 'Sylvanas', faction: 'Horde', map: null, x: null, y: null, inInstance: true, instanceName: 'Deadmines', withPhone: false });

  // 1. Instance reply via WHISPER
  A.exec(`
    SlashCmdList.TRANSIT("friend Sylvanas")
    __out = { sent = __mock.sentWhisper, ui = Transit.FriendsUI.State() }
  `);
  const req1 = A.json('__out').sent[0].msg;
  B.exec(`
    __fire("CHAT_MSG_ADDON", "iZTransitLoc", ${JSON.stringify(req1)}, "WHISPER", "Arthas")
    Transit.Friends.Accept(Transit.Friends.Incoming()[1].id)
    __out = { sent = __mock.sentWhisper }
  `);
  const instMsg = B.json('__out').sent[0].msg;
  assert.match(instMsg, /^INST\|.*\|Deadmines$/);
  A.exec(`
    __fire("CHAT_MSG_ADDON", "iZTransitLoc", ${JSON.stringify(instMsg)}, "WHISPER", "Sylvanas")
    __out = Transit.Friends.Outgoing()
  `);
  const outInst = A.json('__out');
  assert.equal(outInst.state, 'instance');
  assert.match(outInst.message, /Deadmines/);

  // 2. Decline reply via WHISPER (advance clock past rate limit)
  A.exec(`
    __tick(20)
    Transit.Friends.Request("Sylvanas")
    __out = __mock.sentWhisper[#__mock.sentWhisper].msg
  `);
  const req2 = A.json('__out');
  B.exec(`
    __tick(20)
    __fire("CHAT_MSG_ADDON", "iZTransitLoc", ${JSON.stringify(req2)}, "WHISPER", "Arthas")
    Transit.Friends.Decline(Transit.Friends.Incoming()[1].id)
    __out = __mock.sentWhisper[#__mock.sentWhisper].msg
  `);
  const denyMsg = B.json('__out');
  A.exec(`
    __fire("CHAT_MSG_ADDON", "iZTransitLoc", ${JSON.stringify(denyMsg)}, "WHISPER", "Sylvanas")
    __out = Transit.Friends.Outgoing()
  `);
  assert.equal(A.json('__out').state, 'denied');

  // 3. Ignored sender & privacy setting block incoming requests
  B.exec(`
    __tick(20)
    __mock.ignored["Spammer"] = true
    __fire("CHAT_MSG_ADDON", "iZTransitLoc", "REQ|r99|Spammer|Horde", "WHISPER", "Spammer")
    local nIgnored = Transit.Friends.PendingCount()
    Transit.Nav.Settings().allowFriendLoc = false
    __fire("CHAT_MSG_ADDON", "iZTransitLoc", "REQ|r100|Friendly|Horde", "WHISPER", "Friendly")
    local nDisabled = Transit.Friends.PendingCount()
    __out = { nIgnored = nIgnored, nDisabled = nDisabled }
  `);
  const priv = B.json('__out');
  assert.equal(priv.nIgnored, 0);
  assert.equal(priv.nDisabled, 0);

  // 4. Outgoing timeout
  A.exec(`
    Transit.Friends.Request("OfflineGuy")
    __tick(35)
    Transit.Friends.Tick()
    __out = Transit.Friends.Outgoing()
  `);
  assert.equal(A.json('__out').state, 'timeout');
});

test('spoofing (D7-A): identity, display and rate limits come from the verified sender, never p[3]', () => {
  const B = bootPlayer({ name: 'Baine', faction: 'Horde', map: 1, x: -440, y: -2596, withPhone: false });
  B.exec(`
    __mock.ignored["Spammer"] = true
    __mock.bnetFriends = {
      { accountName = "ThrallTag", gameAccountInfo = { isOnline = true, clientProgram = "WoW", gameAccountID = 5, characterName = "Thrall" } }
    }
    local F = Transit.Friends
    local out = {}
    -- 1. whisper from Mallory claiming to be "Jaina": shown as Mallory
    __fire("CHAT_MSG_ADDON", "iZTransitLoc", "REQ|s1|Jaina|Alliance", "WHISPER", "Mallory-Realm")
    out.w = { short = F.Incoming()[1].short, sender = F.Incoming()[1].sender, key = F.Incoming()[1].senderKey, target = F.Incoming()[1].target }
    -- 2. same sender, new forged name: still rate-limited on the verified sender
    __fire("CHAT_MSG_ADDON", "iZTransitLoc", "REQ|s2|Someone|Horde", "WHISPER", "Mallory-Realm")
    out.afterRate = F.PendingCount()
    -- 3. ignored player cannot get through by forging a friendly name
    __fire("CHAT_MSG_ADDON", "iZTransitLoc", "REQ|s3|Friendly|Horde", "WHISPER", "Spammer")
    out.afterIgnored = F.PendingCount()
    -- 4. BNet: name from the friend list by gameAccountID, not the payload
    __fire("BN_CHAT_MSG_ADDON", "iZTransitLoc", "REQ|s4|Spammer|Horde", "WHISPER", 5)
    out.b = { short = F.Incoming()[1].short, key = F.Incoming()[1].senderKey, bnetId = F.Incoming()[1].bnetId }
    -- 5. BNet account we cannot resolve -> dropped
    __fire("BN_CHAT_MSG_ADDON", "iZTransitLoc", "REQ|s5|Thrall|Horde", "WHISPER", 999)
    out.afterUnknown = F.PendingCount()
    -- 6. no event sender at all -> dropped even with a payload name
    F.OnMessage(F.PREFIX, "REQ|s6|Thrall|Horde", "whisper", nil, nil)
    out.afterNoSender = F.PendingCount()
    -- 7. a flood of distinct senders: incoming stays bounded
    __tick(20)
    for i = 1, 40 do __fire("CHAT_MSG_ADDON", "iZTransitLoc", "REQ|f" .. i .. "|X|Horde", "WHISPER", "Flood" .. i) end
    out.flood = F.PendingCount()
    for i = 1, 30 do __tick(5); F.Tick() end
    out.afterExpire = F.PendingCount()
    __out = out
  `);
  const o = B.json('__out');
  assert.deepEqual(o.w, { short: 'Mallory', sender: 'Mallory-Realm', key: 'w:mallory-realm', target: 'Mallory-Realm' });
  assert.equal(o.afterRate, 1, 'forged name does not reset the rate limit');
  assert.equal(o.afterIgnored, 1, 'ignored sender rejected despite forged name');
  assert.deepEqual(o.b, { short: 'Thrall', key: 'bnet:5', bnetId: 5 });
  assert.equal(o.afterUnknown, 2, 'unresolvable BNet account rejected');
  assert.equal(o.afterNoSender, 2, 'request without verified sender rejected');
  assert.ok(o.flood <= 8, 'incoming bounded under a flood: ' + o.flood);
  assert.equal(o.afterExpire, 0);
});

test('unsolicited or forged LOC / INST / DENY replies are rejected', () => {
  const A = bootPlayer({ name: 'Arthas', faction: 'Horde', map: 1, x: 1630, y: -4430, withPhone: false });
  A.exec(`
    local F = Transit.Friends
    local out = {}
    -- no request pending: replies are ignored
    __fire("CHAT_MSG_ADDON", "iZTransitLoc", "LOC|x1|1|0|0|Horde|Nowhere", "WHISPER", "Mallory")
    out.none = F.Outgoing() == nil
    F.Request("Sylvanas")
    local id = F.Outgoing().id
    -- right id, wrong sender (a third party who learned or guessed the id)
    __fire("CHAT_MSG_ADDON", "iZTransitLoc", "LOC|" .. id .. "|1|0|0|Horde|Trap", "WHISPER", "Mallory")
    __fire("CHAT_MSG_ADDON", "iZTransitLoc", "INST|" .. id .. "|Trap", "WHISPER", "Mallory")
    __fire("CHAT_MSG_ADDON", "iZTransitLoc", "DENY|" .. id, "WHISPER", "Mallory")
    -- right id, right name, wrong transport (BNet spoof of a whisper request)
    __fire("BN_CHAT_MSG_ADDON", "iZTransitLoc", "DENY|" .. id, "WHISPER", 42)
    out.afterForged = F.Outgoing().state
    -- right sender, wrong id
    __fire("CHAT_MSG_ADDON", "iZTransitLoc", "DENY|nope", "WHISPER", "Sylvanas")
    out.afterWrongId = F.Outgoing().state
    -- the friend we asked (realm-qualified sender still matches)
    __fire("CHAT_MSG_ADDON", "iZTransitLoc", "DENY|" .. id, "WHISPER", "Sylvanas-Realm")
    out.final = F.Outgoing().state

    -- BNet request: only the asked gameAccountID may answer
    __mock.bnetFriends = {
      { accountName = "BaineTag", gameAccountInfo = { isOnline = true, clientProgram = "WoW", gameAccountID = 42, characterName = "Baine" } }
    }
    __tick(20)
    F.Request(F.List()[1])
    local bid = F.Outgoing().id
    __fire("BN_CHAT_MSG_ADDON", "iZTransitLoc", "INST|" .. bid .. "|Trap", "WHISPER", 43)
    __fire("CHAT_MSG_ADDON", "iZTransitLoc", "INST|" .. bid .. "|Trap", "WHISPER", "Baine")
    out.bnetForged = F.Outgoing().state
    __fire("BN_CHAT_MSG_ADDON", "iZTransitLoc", "INST|" .. bid .. "|Deadmines", "WHISPER", 42)
    out.bnetReal = F.Outgoing().state
    out.bnetMsg = F.Outgoing().message
    __out = out
  `);
  const o = A.json('__out');
  assert.equal(o.none, true);
  assert.equal(o.afterForged, 'waiting', 'replies from anyone but the asked friend are ignored');
  assert.equal(o.afterWrongId, 'waiting');
  assert.equal(o.final, 'denied');
  assert.equal(o.bnetForged, 'waiting');
  assert.equal(o.bnetReal, 'instance');
  assert.match(o.bnetMsg, /Deadmines/);
});
