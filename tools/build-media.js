'use strict';
// build-media.js - renders Transit's UI textures into ../Media as 32-bit uncompressed TGA files and writes
// tools/out/media-preview.html (every texture as a PNG data URI on the panel colour). No dependencies.
//
//   node tools\build-media.js
//
// Everything is white on transparent (the Lua side tints with SetVertexColor). Edges are anti-aliased with
// signed distances: coverage = clamp(0.5 - d) for fills, clamp(halfWidth - d + 0.5) for strokes (d in pixels).
// 9-slice textures: 1 texel = 1 UI unit, so the slice margins in UI/Kit.lua (K.SLICE) are the numbers below.
// Icons: 2-unit round-capped strokes on a 24-unit grid, rendered at 64x64.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');
const MEDIA = path.join(ROOT, 'Media');
const OUT = path.join(__dirname, 'out');

const clamp01 = v => (v < 0 ? 0 : v > 1 ? 1 : v);
const isPow2 = n => n > 0 && (n & (n - 1)) === 0;

// ------------------------------------------------------------------ images
const images = [];
function image(name, w, h, group, note, alphaAt) {
  if (!isPow2(w) || !isPow2(h)) throw new Error(name + ': size must be a power of two');
  const a = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) a[y * w + x] = clamp01(alphaAt(x + 0.5, y + 0.5));
  images.push({ name, w, h, a, group, note });
}

// ------------------------------------------------------------------ distances (pixel units)
function sdRoundRect(px, py, x0, y0, x1, y1, r) {
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  const hx = (x1 - x0) / 2 - r, hy = (y1 - y0) / 2 - r;
  const qx = Math.abs(px - cx) - hx, qy = Math.abs(py - cy) - hy;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}
function sdSeg(px, py, ax, ay, bx, by) {
  const pax = px - ax, pay = py - ay, bax = bx - ax, bay = by - ay;
  const l2 = bax * bax + bay * bay;
  const h = l2 > 0 ? clamp01((pax * bax + pay * bay) / l2) : 0;
  return Math.hypot(pax - bax * h, pay - bay * h);
}
const fill = d => clamp01(0.5 - d);
const band = (d, inner) => clamp01(0.5 - d) - clamp01(0.5 - (d + inner)); // 'inner' px wide band inside the edge

// ------------------------------------------------------------------ surfaces
// rounded rectangles (fill and 1 px border) for 9-slice: [name, size, radius, slice margin]
const SLICES = [['rr14', 64, 14, 16], ['rr8', 32, 8, 10]];
for (const [name, size, r] of SLICES) {
  image(name, size, size, 'surface', `fill, radius ${r}, 9-slice`, (x, y) => fill(sdRoundRect(x, y, 0, 0, size, size, r)));
  image(name + 'b', size, size, 'surface', `1 px border, radius ${r}, 9-slice`, (x, y) => band(sdRoundRect(x, y, 0, 0, size, size, r), 1));
}
// soft shadow: a radius-14 rectangle inset 40 px, gaussian falloff (sigma 11); 9-slice margin 56, drawn 40 outside
image('shadow', 128, 128, 'surface', 'soft shadow, 9-slice margin 56, outset 40', (x, y) => {
  const d = sdRoundRect(x, y, 40, 40, 88, 88, 14);
  return d <= 0 ? 1 : Math.exp(-(d * d) / (2 * 11 * 11));
});
image('circle', 64, 64, 'surface', 'circle fill (pill halves, dots, knobs)', (x, y) => fill(Math.hypot(x - 32, y - 32) - 31.5));
const ring = (cx, r, w) => (x, y) => { const d = Math.hypot(x - cx, y - cx); return clamp01(w / 2 - Math.abs(d - (r - w / 2)) + 0.5); };
image('ring', 64, 64, 'surface', 'ring, 6 texel stroke (34 px HUD ring track)', ring(32, 31.5, 6));
image('swipe', 64, 64, 'surface', 'countdown swipe texture (Cooldown:SetSwipeTexture)', ring(32, 31.5, 6));
image('ring-sm', 32, 32, 'surface', 'small ring for timeline stops', ring(16, 15.5, 5.5));
image('glow', 64, 64, 'surface', 'soft glow dot', (x, y) => { const d = Math.hypot(x - 32, y - 32) / 32; return d >= 1 ? 0 : Math.pow(1 - d, 2.4); });
// dashed rail tile 8x16: a 2 px line (x 3..5), a 7 px dash with round ends, then a gap (tiled vertically)
image('dash', 8, 16, 'surface', 'dashed rail tile (vertical repeat)', (x, y) => clamp01(1.0 - sdSeg(x, y, 4, 3, 4, 8) + 0.5));

// ------------------------------------------------------------------ phone mode (UI/Phone.lua)
// colour images: rgbaAt(x, y) -> [r, g, b, a] in 0..1 (written as is, not tinted)
function imageRGBA(name, w, h, group, note, rgbaAt) {
  if (!isPow2(w) || !isPow2(h)) throw new Error(name + ': size must be a power of two');
  const a = new Float32Array(w * h), rgb = new Float32Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const c = rgbaAt(x + 0.5, y + 0.5), i = y * w + x;
    rgb[i * 3] = clamp01(c[0]); rgb[i * 3 + 1] = clamp01(c[1]); rgb[i * 3 + 2] = clamp01(c[2]); a[i] = clamp01(c[3]);
  }
  images.push({ name, w, h, a, rgb, group, note });
}
// device bezel: radius 44 in a 128 texture, 9-slice margin 48 (fill and 1 px border)
image('rr44', 128, 128, 'phone', 'phone bezel fill, radius 44, 9-slice 48', (x, y) => fill(sdRoundRect(x, y, 0, 0, 128, 128, 44)));
image('rr44b', 128, 128, 'phone', 'phone bezel 1 px rim, radius 44, 9-slice 48', (x, y) => band(sdRoundRect(x, y, 0, 0, 128, 128, 44), 1.5));
// screen corner: opaque outside a quarter circle (top-left corner, radius = texture size); flipped per corner
image('corner', 64, 64, 'phone', 'screen corner cover (outside a quarter circle), top-left', (x, y) => clamp01(Math.hypot(x - 64, y - 64) - 64 + 0.5));
// app tile: a superellipse ("squircle", n = 5) and a top sheen inside it
const squircle = (x, y, s) => { const u = Math.abs((x - s / 2) / (s / 2 - 1)), v = Math.abs((y - s / 2) / (s / 2 - 1)); return Math.pow(Math.pow(u, 5) + Math.pow(v, 5), 1 / 5); };
image('squircle', 128, 128, 'phone', 'app icon tile (superellipse n=5)', (x, y) => clamp01((1 - squircle(x, y, 128)) * 63 + 0.5));
image('squircle-sheen', 128, 128, 'phone', 'app tile sheen: top-to-bottom fade inside the tile', (x, y) => clamp01((1 - squircle(x, y, 128)) * 63 + 0.5) * Math.pow(1 - y / 128, 1.6));
// facing wedge: a 70-degree cone pointing up from the centre, fading outwards
image('wedge', 64, 64, 'phone', 'facing cone for the map dot (points up, rotate with SetRotation)', (x, y) => {
  const dx = x - 32, dy = 32 - y, d = Math.hypot(dx, dy);
  if (d < 1 || dy <= 0) return 0;
  const ang = Math.abs(Math.atan2(dx, dy)) * 180 / Math.PI;
  return clamp01((35 - ang) / 6) * clamp01(1 - d / 31) * 0.95;
});
// battery outline 32x16 display units (2x): body x 1..27, y 2..14, radius 3.5; nub 28.5..30.5 x 6..10
image('battery', 64, 32, 'phone', 'battery outline (fill drawn inside: x 3..25, y 4..12 of 32x16)', (x, y) => {
  const body = band(sdRoundRect(x, y, 2, 4, 54, 28, 7), 2.2);
  const nub = fill(sdRoundRect(x, y, 57, 12, 61, 20, 1.5));
  return Math.max(body * 0.9, nub * 0.9);
});
// wallpaper: deep teal to ink, a soft teal glow upper left and a faint blue one lower right, dithered
(() => {
  let seed = 1234567;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const lerp = (a, b, t) => a + (b - a) * t;
  const hex = s => [parseInt(s.slice(0, 2), 16) / 255, parseInt(s.slice(2, 4), 16) / 255, parseInt(s.slice(4, 6), 16) / 255];
  const top = hex('0F3A3B'), mid = hex('0B1F2A'), bot = hex('06080C'), teal = hex('5DCAA5'), blue = hex('3E6FB0');
  imageRGBA('wallpaper', 256, 512, 'phone', 'home screen wallpaper (colour)', (x, y) => {
    const t = y / 512;
    const c = t < 0.45 ? top.map((v, i) => lerp(v, mid[i], t / 0.45)) : mid.map((v, i) => lerp(v, bot[i], (t - 0.45) / 0.55));
    const g1 = Math.exp(-(((x - 70) / 150) ** 2 + ((y - 120) / 170) ** 2)) * 0.30;
    const g2 = Math.exp(-(((x - 230) / 130) ** 2 + ((y - 410) / 140) ** 2)) * 0.16;
    const n = (rnd() - 0.5) / 255;
    return [0, 1, 2].map(i => c[i] + (teal[i] - c[i]) * g1 + (blue[i] - c[i]) * g2 + n).concat([1]);
  });
})();

// ------------------------------------------------------------------ icons (24-unit grid)
const U = 64 / 24;            // pixels per grid unit
const HW = 1.0;               // half stroke width in grid units (2-unit strokes)
const rad = a => (a * Math.PI) / 180;
function arc(cx, cy, r, a0, a1, step = 3) {
  const pts = [], n = Math.max(2, Math.ceil(Math.abs(a1 - a0) / step));
  for (let i = 0; i <= n; i++) { const a = rad(a0 + ((a1 - a0) * i) / n); pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]); }
  return pts;
}
function ellipse(cx, cy, rx, ry, a0 = 0, a1 = 360) {
  const pts = [], n = Math.ceil(Math.abs(a1 - a0) / 3);
  for (let i = 0; i <= n; i++) { const a = rad(a0 + ((a1 - a0) * i) / n); pts.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]); }
  return pts;
}
function cubic(p0, p1, p2, p3, n = 28) {
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n, u = 1 - t;
    pts.push([u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
              u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1]]);
  }
  return pts;
}
function quad(p0, p1, p2, n = 22) {
  const pts = [];
  for (let i = 0; i <= n; i++) { const t = i / n, u = 1 - t; pts.push([u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0], u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1]]); }
  return pts;
}
function rrect(x0, y0, x1, y1, r) {
  return [].concat([[x0 + r, y0], [x1 - r, y0]], arc(x1 - r, y0 + r, r, -90, 0), [[x1, y1 - r]], arc(x1 - r, y1 - r, r, 0, 90),
    [[x0 + r, y1]], arc(x0 + r, y1 - r, r, 90, 180), [[x0, y0 + r]], arc(x0 + r, y0 + r, r, 180, 270));
}
const at = (cx, cy, r, a) => [cx + r * Math.cos(rad(a)), cy + r * Math.sin(rad(a))];

const ICONS = {
  search: { strokes: [arc(10.5, 10.5, 6.5, 0, 360), [[15.4, 15.4], [20.5, 20.5]]] },
  pin: (() => {
    const c = [12, 9.5], r = 6.5, tip = [12, 21.5];
    const phi = (Math.acos(r / (tip[1] - c[1])) * 180) / Math.PI;
    return { strokes: [[tip].concat(arc(c[0], c[1], r, 90 + phi, 450 - phi), [tip]), arc(12, 9.5, 2.3, 0, 360)] };
  })(),
  inn: { strokes: [[[3, 5.5], [3, 19.5]], [[3, 15], [21, 15], [21, 19.5]], [[10.5, 11.2], [17.5, 11.2]].concat(quad([17.5, 11.2], [21, 11.2], [21, 15]))],
         dots: [[6.6, 11.6, 2.3]] },
  home: { strokes: [[[3, 11], [12, 3.5], [21, 11]], [[5.5, 9.2], [5.5, 20], [18.5, 20], [18.5, 9.2]], [[10, 20], [10, 14.5], [14, 14.5], [14, 20]]] },
  walk: { strokes: [[[12.6, 8.2], [11, 14]], [[8.3, 11.8], [10.6, 8.9], [12.6, 8.2], [14.6, 10.6], [17.2, 11.6]],
                    [[7.4, 20.6], [9.4, 16.6], [11, 14]], [[11, 14], [13.6, 16.6], [14.6, 21]]], dots: [[13.7, 4.2, 2.1]] },
  mount: (() => {
    const e1 = at(12, 10.5, 7, 205), e2 = at(12, 10.5, 7, -25);
    // a horseshoe open at the top: from the upper left, round the bottom, to the upper right
    return { strokes: [[[e1[0] + 0.7, 3.5]].concat(arc(12, 10.5, 7, 205, -25), [[e2[0] - 0.7, 3.5]])] };
  })(),
  flight: { strokes: [cubic([3.5, 19.5], [5, 9.5], [12, 4.8], [21, 4]),
                      [[21, 4], [18.6, 8.6], [14, 9.6], [15.6, 12.6], [10, 14.2], [11, 17.4], [3.5, 19.5]]] },
  boat: { strokes: [[[3, 13.5], [21, 13.5], [18, 19], [6, 19], [3, 13.5]], [[12, 13.5], [12, 3]], [[12, 4.2], [18.5, 11], [12, 11]]] },
  zeppelin: { strokes: [ellipse(12.8, 8.8, 8.4, 4.3), [[4.6, 7], [2.5, 4.6], [2.5, 13], [4.6, 10.6]], rrect(9.6, 15.4, 15.6, 18.6, 1.2),
                        [[10.8, 12.9], [11.2, 15.4]], [[14.8, 12.9], [14.2, 15.4]]] },
  tram: { strokes: [rrect(6, 3, 18, 17, 3), [[6.5, 9.5], [17.5, 9.5]], [[8.6, 17], [6.6, 21]], [[15.4, 17], [17.4, 21]]],
          dots: [[9.6, 13.3, 1.3], [14.4, 13.3, 1.3]] },
  portal: (() => {
    const pts = [];
    for (let i = 0; i <= 160; i++) { const t = (i / 160) * 3 * Math.PI; const r = 1.1 + 0.86 * t; pts.push([12 + r * Math.cos(-t + 1.2), 12 + r * Math.sin(-t + 1.2)]); }
    return { strokes: [pts] };
  })(),
  hearth: { strokes: [cubic([12, 2.6], [13, 7.2], [18.6, 9], [18.6, 14.6]).concat(arc(12, 14.6, 6.6, 0, 180), cubic([5.4, 14.6], [5.4, 10.2], [9.4, 8.6], [12, 2.6])),
                      cubic([12, 11.6], [13, 13.6], [14.6, 14.6], [14.6, 17.2]).concat(arc(12, 17.2, 2.6, 0, 180), cubic([9.4, 17.2], [9.4, 15.2], [11, 13.6], [12, 11.6]))] },
  teleport: { strokes: [quad([12, 3], [13.4, 10.6], [21, 12]).concat(quad([21, 12], [13.4, 13.4], [12, 21]), quad([12, 21], [10.6, 13.4], [3, 12]), quad([3, 12], [10.6, 10.6], [12, 3])),
                        [[19.2, 2.6], [19.2, 6.4]], [[17.3, 4.5], [21.1, 4.5]]] },
  clock: (() => {
    const e = at(12, 12, 8.5, 200);
    return { strokes: [arc(12, 12, 8.5, -125, 200), [[e[0] - 0.6, e[1] - 4.4], e, [e[0] + 4.2, e[1] - 0.8]], [[12, 7.5], [12, 12], [15.2, 14]]] };
  })(),
  'chevron-down': { strokes: [[[6.5, 9.5], [12, 15], [17.5, 9.5]]] },
  'chevron-up': { strokes: [[[6.5, 14.5], [12, 9], [17.5, 14.5]]] },
  close: { strokes: [[[6.5, 6.5], [17.5, 17.5]], [[17.5, 6.5], [6.5, 17.5]]] },
  settings: { strokes: [[[4, 6], [20, 6]], [[15, 3.4], [15, 8.6]], [[4, 12], [20, 12]], [[8.5, 9.4], [8.5, 14.6]], [[4, 18], [20, 18]], [[13, 15.4], [13, 20.6]]] },
  feather: { strokes: [cubic([20.5, 3.5], [12, 3.5], [7, 8.5], [7, 17]), [[7, 17], [13.5, 17]], cubic([13.5, 17], [17.5, 15], [20.5, 10.5], [20.5, 3.5]), [[3.5, 20.5], [16.2, 7.8]]] },
  // a small ghost: dome, wavy hem, two eyes
  spirit: { strokes: [[[5.5, 20.5], [5.5, 11]].concat(arc(12, 11, 6.5, 180, 360), [[18.5, 20.5], [16.3, 18.6], [14.2, 20.5], [12, 18.6], [9.8, 20.5], [7.7, 18.6], [5.5, 20.5]])],
            dots: [[9.7, 11.4, 1.35], [14.3, 11.4, 1.35]] },
  coins: { strokes: [ellipse(12, 6.5, 7.5, 3), [[4.5, 6.5], [4.5, 17.5]], [[19.5, 6.5], [19.5, 17.5]], ellipse(12, 17.5, 7.5, 3, 0, 180), ellipse(12, 12, 7.5, 3, 0, 180)] },
  gavel: (() => {
    const c = [15.2, 8.8], hw = 4.6, hh = 2.4, a = rad(45);
    const rot = ([x, y]) => [c[0] + x * Math.cos(a) - y * Math.sin(a), c[1] + x * Math.sin(a) + y * Math.cos(a)];
    const box = [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh], [-hw, -hh]].map(rot);
    return { strokes: [box, [[4.5, 19.5], [12.6, 11.4]], [[12.5, 21], [20.5, 21]]] };
  })(),
  book: { strokes: [[[12, 6.5], [8, 4.8], [3, 5], [3, 18.5], [8, 18], [12, 19.5], [16, 18], [21, 18.5], [21, 5], [16, 4.8], [12, 6.5], [12, 19.5]]] },
  // repair: an anvil with its horn to the left
  anvil: { strokes: [[[8.5, 7.5], [20.5, 7.5], [20.5, 9.5], [17, 12.5], [15.5, 12.5], [15.5, 16], [18.5, 19.5], [6.5, 19.5], [9.5, 16], [9.5, 12.5]]
                      .concat(quad([9.5, 12.5], [4.5, 12.5], [3, 8]), [[8.5, 7.5]])] },
  castle: { strokes: [[[5, 21], [5, 7], [8, 7], [8, 9.6], [10.5, 9.6], [10.5, 7], [13.5, 7], [13.5, 9.6], [16, 9.6], [16, 7], [19, 7], [19, 21], [5, 21]],
                      [[10, 21], [10, 17.2]].concat(arc(12, 17.2, 2, 180, 360), [[14, 21]])] },
  check: { strokes: [[[5.5, 12.5], [10, 17], [18.5, 7.5]]] },
  // phone mode app glyphs and controls
  route: { strokes: [[[6, 18]].concat(cubic([6, 18], [6, 11], [18, 13], [18, 6]))], dots: [[6, 18.5, 2.6], [18, 5.5, 2.6]] },
  board: { strokes: [rrect(3, 4, 21, 20, 2.5), [[3, 9], [21, 9]], [[6.5, 13], [12, 13]], [[15, 13], [17.5, 13]], [[6.5, 16.5], [12, 16.5]], [[15, 16.5], [17.5, 16.5]]] },
  map: { strokes: [[[3, 6], [9, 3.5], [15, 6], [21, 3.5], [21, 18], [15, 20.5], [9, 18], [3, 20.5], [3, 6]], [[9, 3.5], [9, 18]], [[15, 6], [15, 20.5]]] },
  gear: (() => {
    const pts = [];
    for (let i = 0; i <= 8 * 24; i++) {
      const a = (i / (8 * 24)) * 360, k = (a % 45) / 45;
      const r = (k < 0.18 || k > 0.82) ? 8.6 : (k > 0.32 && k < 0.68) ? 6.6 : (k <= 0.32 ? 8.6 - (k - 0.18) / 0.14 * 2 : 6.6 + (k - 0.68) / 0.14 * 2);
      pts.push(at(12, 12, r, a));
    }
    return { strokes: [pts, arc(12, 12, 2.8, 0, 360)] };
  })(),
  locate: { strokes: [arc(12, 12, 6.5, 0, 360), [[12, 2.5], [12, 5.5]], [[12, 18.5], [12, 21.5]], [[2.5, 12], [5.5, 12]], [[18.5, 12], [21.5, 12]]], dots: [[12, 12, 2.4]] },
  layers: { strokes: [[[12, 4], [21, 8.5], [12, 13], [3, 8.5], [12, 4]], [[3, 12.5], [12, 17], [21, 12.5]], [[3, 16.5], [12, 21], [21, 16.5]]] },
  plus: { strokes: [[[12, 5.5], [12, 18.5]], [[5.5, 12], [18.5, 12]]] },
  minus: { strokes: [[[5.5, 12], [18.5, 12]]] },
  phone: { strokes: [rrect(6.5, 2.5, 17.5, 21.5, 3), [[10.5, 18.5], [13.5, 18.5]]] },
  stop: { strokes: [rrect(6.5, 6.5, 17.5, 17.5, 2)] },
  // iZeroth feed app
  heart: { strokes: [cubic([12, 20.2], [4, 14.5], [3, 11], [3, 8.5]).concat(arc(7.5, 8.5, 4.5, 180, 360), arc(16.5, 8.5, 4.5, 180, 360), cubic([21, 8.5], [21, 11], [20, 14.5], [12, 20.2]))] },
  reply: { strokes: [rrect(3, 4, 21, 16.5, 3).concat([[6, 4]]), [[8, 16.5], [8, 20.5], [12.5, 16.5]]] },
  megaphone: { strokes: [[[4, 10], [9, 10], [19, 5], [19, 19], [9, 14], [4, 14], [4, 10]], [[7, 14], [8.5, 19.5], [11, 19.5], [10, 14.3]]] },
  'arrow-up': { strokes: [[[12, 19], [12, 5.5]], [[6.5, 11], [12, 5.5], [17.5, 11]]] },
  mail: { strokes: [rrect(3, 5.5, 21, 18.5, 2), [[3.5, 6.5], [12, 13], [20.5, 6.5]]] },
};
function renderIcon(name, def) {
  const segs = [];
  for (const pl of def.strokes || []) for (let i = 0; i + 1 < pl.length; i++) segs.push([pl[i][0], pl[i][1], pl[i + 1][0], pl[i + 1][1]]);
  const dots = (def.dots || []).filter(d => d[2] > 0);
  image('i-' + name, 64, 64, 'icon', name, (px, py) => {
    const gx = px / U, gy = py / U;
    let d = Infinity;
    for (const s of segs) { const v = sdSeg(gx, gy, s[0], s[1], s[2], s[3]); if (v < d) d = v; }
    let c = clamp01(HW * U - d * U + 0.5);
    for (const [cx, cy, r] of dots) c = Math.max(c, fill((Math.hypot(gx - cx, gy - cy) - r) * U));
    return c;
  });
}
for (const [name, def] of Object.entries(ICONS)) renderIcon(name, def);

// ------------------------------------------------------------------ TGA
function tga(img) {
  const h = Buffer.alloc(18);
  h[2] = 2;                          // uncompressed true-colour
  h.writeUInt16LE(img.w, 12);
  h.writeUInt16LE(img.h, 14);
  h[16] = 32;                        // bits per pixel
  h[17] = 0x28;                      // 8 alpha bits, top-left origin
  const px = Buffer.alloc(img.w * img.h * 4);
  for (let i = 0; i < img.w * img.h; i++) {
    if (img.rgb) {                                                       // colour image: BGR
      px[i * 4] = Math.round(img.rgb[i * 3 + 2] * 255); px[i * 4 + 1] = Math.round(img.rgb[i * 3 + 1] * 255); px[i * 4 + 2] = Math.round(img.rgb[i * 3] * 255);
    } else { px[i * 4] = 255; px[i * 4 + 1] = 255; px[i * 4 + 2] = 255; } // BGR white
    px[i * 4 + 3] = Math.round(img.a[i] * 255);
  }
  const footer = Buffer.concat([Buffer.alloc(8), Buffer.from('TRUEVISION-XFILE.\0', 'binary')]);
  return Buffer.concat([h, px, footer]);
}

// ------------------------------------------------------------------ PNG (RGBA, filter 0, zlib from Node)
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}
// rgba: Buffer w*h*4
function png(w, h, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4); }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
// decoder for the encoder's own output (used by the tests as a logic check)
function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let p = 8, w, h; const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString('ascii', p + 4, p + 8), data = buf.slice(p + 8, p + 8 + len);
    if (crc32(buf.slice(p + 4, p + 8 + len)) !== buf.readUInt32BE(p + 8 + len)) throw new Error('bad CRC in ' + type);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); if (data[8] !== 8 || data[9] !== 6) throw new Error('not RGBA8'); }
    if (type === 'IDAT') idat.push(data);
    p += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat)), out = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) { if (raw[y * (w * 4 + 1)] !== 0) throw new Error('unsupported filter'); raw.copy(out, y * w * 4, y * (w * 4 + 1) + 1, (y + 1) * (w * 4 + 1)); }
  return { w, h, rgba: out };
}
// the image tinted with a colour, straight alpha
function rgbaOf(img, rgb) {
  const b = Buffer.alloc(img.w * img.h * 4);
  for (let i = 0; i < img.w * img.h; i++) {
    if (img.rgb) { b[i * 4] = Math.round(img.rgb[i * 3] * 255); b[i * 4 + 1] = Math.round(img.rgb[i * 3 + 1] * 255); b[i * 4 + 2] = Math.round(img.rgb[i * 3 + 2] * 255); }
    else { b[i * 4] = rgb[0]; b[i * 4 + 1] = rgb[1]; b[i * 4 + 2] = rgb[2]; }
    b[i * 4 + 3] = Math.round(img.a[i] * 255);
  }
  return b;
}

// ------------------------------------------------------------------ write
function build() {
  fs.mkdirSync(MEDIA, { recursive: true });
  fs.mkdirSync(path.join(MEDIA, 'Fonts'), { recursive: true });
  fs.mkdirSync(OUT, { recursive: true });
  for (const img of images) fs.writeFileSync(path.join(MEDIA, img.name + '.tga'), tga(img));
  const uri = (img, rgb) => 'data:image/png;base64,' + png(img.w, img.h, rgbaOf(img, rgb)).toString('base64');
  const WHITE = [233, 236, 239], TEAL = [93, 202, 165], SEC = [139, 147, 158];
  const cell = (img, rgb, scale) => `<img src="${uri(img, rgb)}" width="${img.w * scale}" height="${img.h * scale}" alt="${img.name}">`;
  const surfaces = images.filter(i => i.group === 'surface').map(i =>
    `<figure>${cell(i, WHITE, i.w <= 32 ? 3 : i.w >= 128 ? 1 : 2)}<figcaption><b>${i.name}</b> ${i.w}x${i.h}<br>${i.note}</figcaption></figure>`).join('\n');
  const phone = images.filter(i => i.group === 'phone').map(i =>
    `<figure>${cell(i, WHITE, i.w >= 256 ? 0.5 : 1)}<figcaption><b>${i.name}</b> ${i.w}x${i.h}<br>${i.note}</figcaption></figure>`).join('\n');
  const icons = images.filter(i => i.group === 'icon').map(i =>
    `<figure class="ic">${cell(i, WHITE, 1)}<span class="s20">${cell(i, TEAL, 20 / 64)}</span><span class="s16">${cell(i, SEC, 16 / 64)}</span><figcaption>${i.note}</figcaption></figure>`).join('\n');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Transit media</title>
<style>
:root{--panel:#171B21;--text:#E9ECEF;--sec:#8B939E;--teal:#5DCAA5}
body{margin:0;background:#0d1014;color:var(--text);font:13px/1.4 system-ui,sans-serif;padding:24px}
h1{font-size:22px;font-weight:500;margin:0 0 4px}h2{font-size:11px;font-weight:500;color:var(--sec);margin:24px 0 8px;letter-spacing:.02em}
p{color:var(--sec);margin:0 0 12px}
.grid{display:flex;flex-wrap:wrap;gap:12px;background:var(--panel);border:1px solid rgba(255,255,255,.1);border-radius:14px;padding:16px}
figure{margin:0;display:flex;flex-direction:column;align-items:center;gap:6px;min-width:96px}
figure img{image-rendering:auto;background:repeating-conic-gradient(#1d222a 0 25%,#171B21 0 50%) 0 0/16px 16px}
figcaption{font-size:11px;color:var(--sec);text-align:center;max-width:150px}
.ic span img{background:none}.ic{min-width:80px}
</style></head><body>
<h1>Transit media</h1><p>${images.length} textures generated by tools/build-media.js, shown on the panel colour. Icons: 64 px, 20 px in teal, 16 px in secondary.</p>
<h2>Surfaces</h2><div class="grid">${surfaces}</div>
<h2>Phone mode</h2><div class="grid">${phone}</div>
<h2>Icons</h2><div class="grid">${icons}</div>
</body></html>`;
  fs.writeFileSync(path.join(OUT, 'media-preview.html'), html);
  return images;
}

module.exports = { build, images, png, decodePng, rgbaOf, ICONS, SLICES };

if (require.main === module) {
  build();
  let total = 0;
  for (const img of images) { const s = fs.statSync(path.join(MEDIA, img.name + '.tga')).size; total += s; console.log(img.name.padEnd(16), `${img.w}x${img.h}`.padEnd(8), s); }
  console.log(`${images.length} textures, ${total} bytes; preview: ${path.join(OUT, 'media-preview.html')}`);
}
