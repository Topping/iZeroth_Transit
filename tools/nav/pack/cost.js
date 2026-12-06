'use strict';
// cost.js - Core/NavEngine.lua's STEP COST model (schema 1 and 2) for the packer and the reference search.
// A profile mirrors profileOf(): per span class (surface * 256 + flags) multipliers, climb multipliers,
// the indoor test, drop-landing flags, dismount penalty and the allowDrops switch.

const F = { ROAD: 1, INDOORS: 2, HOSTILE_A: 4, HOSTILE_H: 8, OFFMESH: 16, DROP_LAND: 32 };
const EF = { INTER: 1, HOSTILE_A: 2, HOSTILE_H: 4, INDOORS: 8, ROAD: 16, ELEVATOR: 32, DROP: 64 };
const DROP_MIN = 1.1;

// pk: pack header { schema, waterCost, climbCost, roadDiscount, maxStepDown }
// opts: Find opts { profile, ghost, mountSpeed, footSpeed, swimSpeed, waterWalking, preferRoads, allowDrops,
//                   dismountPenalty, hostilePenalty }
function makeProfile(pk, opts = {}) {
  const pos = (v) => (typeof v === 'number' && v > 0 ? v : null);
  const m = pos(opts.mountSpeed) || 1, f = pos(opts.footSpeed) || 1;
  const ww = !!opts.waterWalking;
  const flagsOn = pk.schema === 2;
  const roads = flagsOn && opts.preferRoads !== false;
  const drops = opts.allowDrops !== false;
  let hostBit = 0;
  if (flagsOn && !opts.ghost) hostBit = opts.profile === 'Alliance' ? F.HOSTILE_A : opts.profile === 'Horde' ? F.HOSTILE_H : 0;
  const hp = pos(opts.hostilePenalty) || 6;
  let dp = 0;
  if (flagsOn && m > f) { dp = typeof opts.dismountPenalty === 'number' ? opts.dismountPenalty : 10.5; if (dp < 0) dp = 0; }
  const waterCost = pk.waterCost ?? (flagsOn ? 1 : 4);
  const climbCost = pk.climbCost ?? 1;
  const rd = pk.roadDiscount ?? 0.9;
  const swim = pos(opts.swimSpeed);
  const swimMul = swim ? (flagsOn ? waterCost : 1) / swim : flagsOn ? waterCost / 0.67 : waterCost;
  const mul = new Float64Array(4 * 256), cmul = new Float64Array(4 * 256);
  const ind = new Uint8Array(4 * 256), dl = new Uint8Array(4 * 256);
  let hmul = Infinity;
  for (let surf = 1; surf <= 3; surf++) {
    for (let fl = 0; fl < 256; fl++) {
      const cls = surf * 256 + fl, gfl = flagsOn ? fl : 0;
      const indoor = surf !== 2 && (gfl & F.INDOORS) !== 0;
      let base;
      if (surf === 2) base = ww ? 1 / m : swimMul;
      else {
        base = indoor ? 1 / f : 1 / m;
        if (roads && !indoor && (gfl & F.ROAD)) base *= rd;
      }
      if (hostBit && (gfl & hostBit)) base *= hp;
      mul[cls] = base;
      cmul[cls] = climbCost * (indoor ? 1 / f : 1 / m);
      ind[cls] = indoor ? 1 : 0;
      dl[cls] = (gfl & F.DROP_LAND) ? 1 : 0;
      if (base < hmul) hmul = base;
    }
  }
  return { mul, cmul, ind, dl, dp, noDrops: !drops, maxDown: pk.maxStepDown ?? 6, hmul, hostBit, hp, m, f, ww, flagsOn };
}

const cls = (surf, fl) => (surf > 3 ? 1 : surf) * 256 + fl;

// engine drop rule for a step onto span t with height change dz (yards)
function isDrop(pk, flT, dz) {
  return dz < -(pk.maxStepDown ?? 6) || (pk.schema === 2 && (flT & F.DROP_LAND) !== 0 && dz < -DROP_MIN);
}

// step cost from span s to span t of grid g, horizontal length h -> cost (Infinity = blocked); out.len = 3D length
function stepCost(pf, g, s, t, h, out) {
  const surfT = g.surf[t];
  if (!surfT) return Infinity;
  const ct = cls(surfT, g.flags[t]);
  const dz = (g.zq[t] - g.zq[s]) / 4;
  if (pf.noDrops && (dz < -pf.maxDown || (pf.dl[ct] && dz < -DROP_MIN))) return Infinity;
  const len = Math.sqrt(h * h + dz * dz);
  let c = len * pf.mul[ct];
  if (dz > 0) c += dz * pf.cmul[ct];
  if (pf.dp > 0 && pf.ind[ct] && !pf.ind[cls(g.surf[s], g.flags[s])]) c += pf.dp;
  if (out) out.len = len;
  return c;
}

// coarse edge flag bits contributed by stepping onto span t (hostile / indoors / drop; road counted by yards)
function stepFlags(pk, g, s, t) {
  const fl = g.flags[t];
  let e = 0;
  if (fl & F.HOSTILE_A) e |= EF.HOSTILE_A;
  if (fl & F.HOSTILE_H) e |= EF.HOSTILE_H;
  if (g.surf[t] !== 2 && (fl & F.INDOORS)) e |= EF.INDOORS;
  if (isDrop(pk, fl, (g.zq[t] - g.zq[s]) / 4)) e |= EF.DROP;
  return e;
}
const isRoadSpan = (g, t) => g.surf[t] !== 2 && (g.flags[t] & (F.ROAD | F.INDOORS)) === F.ROAD;

module.exports = { F, EF, DROP_MIN, makeProfile, stepCost, stepFlags, isDrop, isRoadSpan };
