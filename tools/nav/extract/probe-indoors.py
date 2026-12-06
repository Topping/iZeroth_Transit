#!/usr/bin/env python3
"""WP-5.2 indoor-area probe (stdlib only). Reads .mmtile files built with NAV_AREA_GROUND_INDOORS=12 and reports
per-tile area histograms, point queries (all polys covering a world x,y at any height), and the 11<->12 doorway
adjacency (same-tile poly neighbours + cross-tile links).
Usage: python3 -I probe-indoors.py [--mmaps DIR] [--report FILE]
Detour verts are (x=worldY, y=worldZ up, z=worldX); tile x=floor(32-worldX/533.333), y=floor(32-worldY/533.333)."""
import argparse, re, collections, importlib.util, os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location('probe', os.path.join(HERE, 'probe.py'))
probe = importlib.util.module_from_spec(spec); spec.loader.exec_module(probe)

NAME = {8: 'magma_slime', 9: 'water', 10: 'ground_steep', 11: 'ground', 12: 'ground_indoors'}
G = 533.3333333
# (label, worldX, worldY, expected-area-or-None). Interior coords are approximate; report is honest about what is found.
POINTS = [
    ('Stormwind Trade District street', -8868, 673, 11),
    ('Goldshire outdoor road', -9464, 62, 11),
    ('Lion\'s Pride Inn (Goldshire)', -9459, 42, 12),
    ('Stormwind Cathedral interior', -8520, 850, 12),
    ('Stormwind Keep interior', -8445, 335, 12),
    ('Deeprun Tram entrance', -8365, 523, 12),
    ('Ironforge The Commons', -4841, -860, None),
    ('Ironforge entrance tunnel', -5030, -830, None),
]

def tile_of(x, y): return int(((32 - x / G) // 1)), int(((32 - y / G) // 1))

def polys_at(t, wx, wy):
    out = []
    for i, p in enumerate(t['polys']):
        vs = [t['verts'][k] for k in p['verts']]
        if probe.pip(vs, wy, wx):
            h = probe.poly_height_at(t, i, wy, wx)
            out.append((p['area'], h))
    return sorted(out, key=lambda a: -(a[1] or 0))

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--mmaps', default='/home/nikolai/dev/trinity-extract-out/spike-indoors/mmaps')
    ap.add_argument('--report', default='/home/nikolai/dev/trinity-extract-out/wp52-indoors-report.txt')
    a = ap.parse_args()
    lines = []
    def out(s=''): print(s); lines.append(s)
    tiles = {}
    for f in probe.tile_list(a.mmaps, 0):
        t = probe.parse_tile(f); m = re.search(r'_(\d+)_(\d+)\.mmtile$', f); tiles[(int(m.group(1)), int(m.group(2)))] = t  # key by file name (header tx/ty are Detour grid coords)
    out('WP-5.2 indoor probe: %d tiles from %s' % (len(tiles), a.mmaps))
    tot = collections.Counter(); door = 0; i2i = 0; g2g = 0; walk_flag_bad = 0
    for k, t in sorted(tiles.items()):
        c = collections.Counter(p['area'] for p in t['polys']); tot.update(c)
        for i, p in enumerate(t['polys']):
            if p['area'] in (11, 12) and not (p['flags'] & 1): walk_flag_bad += 1
            for n in p['neis']:
                if n == 0 or n & EXT: continue
                q = t['polys'][n - 1]
                if p['area'] == 11 and q['area'] == 12: door += 1
                elif p['area'] == 12 and q['area'] == 12: i2i += 1
                elif p['area'] == 11 and q['area'] == 11: g2g += 1
        out('tile %d,%d polys=%d %s' % (k[0], k[1], len(t['polys']), {NAME.get(x, x): n for x, n in sorted(c.items())}))
    out('TOTAL areas: %s' % {NAME.get(x, x): n for x, n in sorted(tot.items())})
    out('same-tile poly edges: 11-12 doorway=%d, 12-12=%d, 11-11=%d; indoor/ground polys lacking NAV_GROUND flag: %d' % (door, i2i, g2g, walk_flag_bad))
    out('\nPoint queries (all polys covering x,y, high->low; area@height):')
    for label, x, y, exp in POINTS:
        k = tile_of(x, y); t = tiles.get(k)
        if not t: out('  %-34s (%d,%d) tile %s NOT BUILT' % (label, x, y, k)); continue
        r = polys_at(t, x, y)
        s = ', '.join('%d(%s)@%.1f' % (ar, NAME.get(ar, '?'), h) for ar, h in r) or 'no poly (unwalkable/eroded here)'
        verdict = '' if exp is None else (' PASS' if any(ar == exp for ar, _ in r) else ' MISS(expected %d)' % exp)
        out('  %-34s (%d,%d) tile %s: %s%s' % (label, x, y, k, s, verdict))
    # Doorway sample: first few 11-12 adjacencies in world coords
    out('\nDoorway sample (11<->12 shared edges, world x,y,z):')
    n = 0
    for k, t in sorted(tiles.items()):
        for p in t['polys']:
            if p['area'] != 11: continue
            for e, nb in enumerate(p['neis']):
                if nb == 0 or nb & EXT: continue
                if t['polys'][nb - 1]['area'] == 12 and n < 8:
                    v = t['verts'][p['verts'][e]]; out('  tile %d,%d edge at world (%.1f, %.1f, %.1f)' % (k[0], k[1], v[2], v[0], v[1])); n += 1
    open(a.report, 'w').write('\n'.join(lines) + '\n')

EXT = 0x8000
if __name__ == '__main__': main()
