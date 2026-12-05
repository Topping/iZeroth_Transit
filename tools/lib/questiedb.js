'use strict';
// questiedb.js - offline extractor for WoW Forever Innkeepers (rest areas) and Mailboxes
// from QuestieDB (GPL-3.0, baked CBOR TOC store) + DB2 AreaTable/UiMap.
// Used by tools/build-data.js to populate TransitGraph.restAreas and TransitGraph.mailboxes.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { uiToWorld, readTable, round } = require('./db2');

const r1 = v => round(v, 1);
const INNKEEPER_FLAG = 128; // Classic / Forever npcFlags.INNKEEPER (0x80)
const VALID_MAPS = new Set([0, 1, 2991]); // Eastern Kingdoms, Kalimdor, Zephras Isle

// Minimal RFC 8949 CBOR decoder for QuestieDB baked TOC payloads.
function decodeCbor(buf) {
  let pos = 0;
  function readUint(ai) {
    if (ai < 24) return ai;
    if (ai === 24) return buf[pos++];
    if (ai === 25) { const v = buf.readUInt16BE(pos); pos += 2; return v; }
    if (ai === 26) { const v = buf.readUInt32BE(pos); pos += 4; return v; }
    if (ai === 27) {
      const hi = buf.readUInt32BE(pos), lo = buf.readUInt32BE(pos + 4);
      pos += 8;
      return hi * 4294967296 + lo;
    }
    throw new Error('unsupported CBOR additional info: ' + ai);
  }
  function dec() {
    const b = buf[pos++];
    const major = b >> 5, ai = b & 31;
    if (major === 0) return readUint(ai);
    if (major === 1) return -1 - readUint(ai);
    if (major === 2 || major === 3) {
      const len = readUint(ai);
      const s = buf.toString('utf8', pos, pos + len);
      pos += len;
      return s;
    }
    if (major === 4) {
      const len = readUint(ai);
      const a = [];
      for (let i = 0; i < len; i++) a.push(dec());
      return a;
    }
    if (major === 5) {
      const len = readUint(ai);
      const o = {};
      for (let i = 0; i < len; i++) { const k = dec(); o[k] = dec(); }
      return o;
    }
    if (major === 6) { readUint(ai); return dec(); }
    if (major === 7) {
      if (ai === 20) return false;
      if (ai === 21) return true;
      if (ai === 22 || ai === 23) return null;
      if (ai === 25) {
        const h = buf.readUInt16BE(pos); pos += 2;
        const s = (h >> 15) ? -1 : 1, e = (h >> 10) & 31, f = h & 1023;
        if (e === 0) return s * Math.pow(2, -14) * (f / 1024);
        if (e === 31) return f ? NaN : s * Infinity;
        return s * Math.pow(2, e - 15) * (1 + f / 1024);
      }
      if (ai === 26) { const v = buf.readFloatBE(pos); pos += 4; return v; }
      if (ai === 27) { const v = buf.readDoubleBE(pos); pos += 8; return v; }
    }
    throw new Error('unsupported CBOR token ' + major + '/' + ai);
  }
  return dec();
}

// Lua CBOR encodes { [1] = pts } (Dun Morogh AreaID 1) as a 1-element CBOR array.
function spawnEntries(spawns) {
  if (!spawns) return [];
  if (Array.isArray(spawns)) {
    const out = [];
    for (let i = 0; i < spawns.length; i++) if (spawns[i]) out.push([i + 1, spawns[i]]);
    return out;
  }
  return Object.entries(spawns).map(([k, v]) => [Number(k), v]);
}

function townOf(name) {
  const m = /^[^,(]*/.exec(name || '');
  return (m ? m[0] : name || '').trim();
}

function extractRestAndMailboxes({ questieDbDir, db2Dir, uimap, hubs, walknet }) {
  const tocPath = path.join(questieDbDir, 'QuestieDB_Forever.toc');
  const toc = fs.readFileSync(tocPath, 'utf8');
  const meta = new Map();
  for (const line of toc.split(/\r?\n/)) {
    if (!line.startsWith('## X-')) continue;
    const idx = line.indexOf(': ');
    if (idx > 0) meta.set(line.slice(3, idx), line.slice(idx + 2));
  }
  const getStored = key => {
    const v = meta.get(key);
    if (!v) return null;
    const m = /^~(\d+)~$/.exec(v);
    if (!m) return v;
    let out = '';
    for (let i = 1; i <= Number(m[1]); i++) out += meta.get(key + '-' + i) || '';
    return out;
  };

  // AreaTable FactionGroupMask: 2 = Alliance, 4 = Horde, 0 = contested/neutral
  const areaById = new Map();
  for (const r of readTable(db2Dir, 'AreaTable')) {
    const mask = Number(r.FactionGroupMask);
    areaById.set(Number(r.ID), {
      name: r.AreaName_lang,
      faction: mask === 2 ? 1 : mask === 4 ? 2 : 0,
    });
  }

  // QuestieDB AreaID -> UiMapID
  const areaMapText = fs.readFileSync(path.join(questieDbDir, 'support', 'Forever', 'Zones', 'areaIdToUiMapId.lua'), 'utf8');
  const areaToUi = new Map();
  for (const m of areaMapText.matchAll(/\[(\d+)\]\s*=\s*(\d+)/g)) {
    const k = Number(m[1]);
    if (!areaToUi.has(k)) areaToUi.set(k, Number(m[2]));
  }

  // QuestieDB FactionTemplate ID -> EnemyGroup bitmask (2 = hostile to Alliance, 4 = hostile to Horde)
  const ftText = fs.readFileSync(path.join(questieDbDir, 'support', 'Forever', 'FactionTemplates', 'factionTemplateClassic.lua'), 'utf8');
  const ft = new Map();
  for (const m of ftText.matchAll(/\[(\d+)\]\s*=\s*(\d+)/g)) ft.set(Number(m[1]), Number(m[2]));
  const factionFromTemplate = fid => {
    if (!fid || !ft.has(fid)) return 0;
    const eg = ft.get(fid);
    const okA = (eg & 2) === 0;
    const okH = (eg & 4) === 0;
    return (okA ? 1 : 0) | (okH ? 2 : 0);
  };

  // WalkNet avoid circles: side=1 means Alliance avoids (-> Horde), side=2 means Horde avoids (-> Alliance)
  const avoidFaction = (map, x, y) => {
    const net = walknet && walknet.nets && walknet.nets[String(map)];
    if (!net || !net.avoid) return 0;
    let aAvoid = false, hAvoid = false;
    for (const av of net.avoid) {
      const r = (av.r || 90) + 40;
      for (const p of av.points) {
        if (Math.hypot(x - p[0], y - p[1]) <= r) {
          if (av.side === 1) aAvoid = true;
          if (av.side === 2) hAvoid = true;
        }
      }
    }
    if (aAvoid && !hAvoid) return 2;
    if (hAvoid && !aAvoid) return 1;
    return 0;
  };

  const nearestIn = (list, map, x, y, maxDist) => {
    let best = null;
    for (const item of list) {
      if (item.map !== map) continue;
      const d = Math.hypot(item.x - x, item.y - y);
      if (d <= maxDist && (!best || d < best.d)) best = { item, d };
    }
    return best;
  };

  // ------------------------------------------------------------------ 1. Rest Areas (Innkeepers)
  const npcIds = decodeCbor(zlib.inflateSync(Buffer.from(getStored('X-Npc-IDS'), 'base64')));
  const restAreas = [];
  const droppedRest = [];

  for (const id of npcIds) {
    const raw = getStored(`X-Npc-${id}-S`);
    if (!raw) continue;
    const row = decodeCbor(Buffer.from(raw, 'base64'));
    if (((row[15] || 0) & INNKEEPER_FLAG) !== INNKEEPER_FLAG) continue;
    const spawnsRaw = getStored(`X-Npc-${id}-7`);
    const spawns = spawnsRaw ? decodeCbor(Buffer.from(spawnsRaw, 'base64')) : null;
    if (!spawns) { droppedRest.push({ id, name: row[1], why: 'no spawns' }); continue; }

    let fac = row[13] === 'A' ? 1 : row[13] === 'H' ? 2 : row[13] === 'AH' ? 3 : 0;
    for (const [areaId, pts] of spawnEntries(spawns)) {
      const ui = areaToUi.get(areaId);
      const p = pts && pts[0];
      const w = (ui && p) ? uiToWorld(uimap, ui, p[0] / 100, p[1] / 100) : null;
      if (!w || !VALID_MAPS.has(w.map)) {
        droppedRest.push({ id, name: row[1], why: `unmapped area ${areaId}` });
        continue;
      }
      let f = fac;
      if (!f) {
        // Infer missing friendlyToFaction (e.g. Farholde Keep Barracks Master Harlan) from AreaTable / avoid / nearest hub
        const area = areaById.get(areaId);
        const av = avoidFaction(w.map, w.x, w.y);
        const nh = nearestIn(hubs, w.map, w.x, w.y, 450);
        f = (area && area.faction) || av || (nh && nh.item.faction) || 0;
      }
      if (!f) {
        droppedRest.push({ id, name: row[1], why: 'unknown faction' });
        continue;
      }
      // Safety check: if inside an enemy avoid zone, never allow the avoided faction
      const av = avoidFaction(w.map, w.x, w.y);
      if (av && (f & av) === av && f === 3) f = av;

      const fpHubs = hubs.filter(h => h.kind === 'fp');
      const nh = nearestIn(fpHubs, w.map, w.x, w.y, 260) || nearestIn(hubs, w.map, w.x, w.y, 160);
      const cap = areaById.get(areaId);
      const isCap = cap && /^(Stormwind City|Ironforge|Darnassus|Orgrimmar|Thunder Bluff|Undercity)$/.test(cap.name);
      const label = isCap ? cap.name.replace(' City', '') : (nh ? townOf(nh.item.name) : row[1]);
      restAreas.push({
        name: label,
        map: w.map,
        x: r1(w.x),
        y: r1(w.y),
        faction: f,
      });
    }
  }

  // Deduplicate rest areas within 60 yd on the same map & faction (e.g. multiple innkeepers in Dalaran)
  const dedupedRest = [];
  for (const r of restAreas) {
    const dup = dedupedRest.find(o => o.map === r.map && o.faction === r.faction && Math.hypot(o.x - r.x, o.y - r.y) < 60);
    if (!dup) dedupedRest.push(r);
  }
  dedupedRest.sort((a, b) => a.map - b.map || (a.name < b.name ? -1 : a.name > b.name ? 1 : a.x - b.x || a.y - b.y));

  // ------------------------------------------------------------------ 2. Mailboxes
  const objIds = decodeCbor(zlib.inflateSync(Buffer.from(getStored('X-Object-IDS'), 'base64')));
  const rawMailboxes = [];
  const droppedMail = [];

  for (const id of objIds) {
    const raw = getStored(`X-Object-${id}-S`);
    if (!raw) continue;
    const row = decodeCbor(Buffer.from(raw, 'base64'));
    if (!/mailbox/i.test(row[1] || '')) continue;
    const spawnsRaw = getStored(`X-Object-${id}-4`);
    const spawns = spawnsRaw ? decodeCbor(Buffer.from(spawnsRaw, 'base64')) : null;
    if (!spawns) continue;

    const ftFac = factionFromTemplate(row[6]);
    for (const [areaId, pts] of spawnEntries(spawns)) {
      const ui = areaToUi.get(areaId);
      const area = areaById.get(areaId);
      for (const p of pts) {
        const w = (ui && p) ? uiToWorld(uimap, ui, p[0] / 100, p[1] / 100) : null;
        if (!w || !VALID_MAPS.has(w.map)) {
          droppedMail.push({ id, areaId, why: 'unmapped/instance' });
          continue;
        }
        let f = ftFac;
        if (!f) {
          // WoW Forever custom mailboxes omit factionID: infer strictly from AreaTable -> avoid -> closest anchor (hub or rest area)
          const areaFac = area && area.faction;
          const av = avoidFaction(w.map, w.x, w.y);
          if (areaFac) {
            f = areaFac;
          } else if (av) {
            f = av;
          } else {
            const ni = nearestIn(dedupedRest, w.map, w.x, w.y, 450);
            const nh = nearestIn(hubs, w.map, w.x, w.y, 450);
            // Neutral towns (Booty Bay, Light's Hope, etc.) have separate A/H flight masters near a neutral inn
            if (ni && ni.item.faction === 3 && ni.d <= 80) f = 3;
            else if (ni && nh) f = ni.d <= nh.d ? ni.item.faction : nh.item.faction;
            else if (ni) f = ni.item.faction;
            else if (nh) f = nh.item.faction;
          }
        }
        if (!f) {
          droppedMail.push({ id, areaId, why: 'unknown faction' });
          continue;
        }
        const av = avoidFaction(w.map, w.x, w.y);
        if (av && f === 3) f = av;

        const nh = nearestIn(hubs, w.map, w.x, w.y, 350);
        const ni = !nh ? nearestIn(dedupedRest, w.map, w.x, w.y, 120) : null;
        const town = nh ? townOf(nh.item.name) : (ni ? ni.item.name : (area && area.name));
        rawMailboxes.push({
          name: town ? `${town} mailbox` : 'Mailbox',
          map: w.map,
          x: r1(w.x),
          y: r1(w.y),
          faction: f,
        });
      }
    }
  }

  // Deduplicate mailboxes within 15 yd on the same map & faction
  const mailboxes = [];
  for (const m of rawMailboxes) {
    const dup = mailboxes.find(o => o.map === m.map && o.faction === m.faction && Math.hypot(o.x - m.x, o.y - m.y) < 15);
    if (!dup) mailboxes.push(m);
  }
  mailboxes.sort((a, b) => a.map - b.map || (a.name < b.name ? -1 : a.name > b.name ? 1 : a.x - b.x || a.y - b.y));

  return {
    restAreas: dedupedRest,
    mailboxes,
    report: {
      restAreas: dedupedRest.length,
      restByFaction: {
        Alliance: dedupedRest.filter(r => r.faction === 1).length,
        Horde: dedupedRest.filter(r => r.faction === 2).length,
        Neutral: dedupedRest.filter(r => r.faction === 3).length,
      },
      droppedRest,
      mailboxes: mailboxes.length,
      mailboxesRaw: rawMailboxes.length,
      mailByFaction: {
        Alliance: mailboxes.filter(m => m.faction === 1).length,
        Horde: mailboxes.filter(m => m.faction === 2).length,
        Neutral: mailboxes.filter(m => m.faction === 3).length,
      },
      droppedMail,
    },
  };
}

module.exports = { extractRestAndMailboxes };
