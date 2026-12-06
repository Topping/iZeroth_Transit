#!/usr/bin/env python3
"""WP-3A .mmtile probe (stdlib only). Parses TrinityCore MmapTileHeader + Detour dtMeshHeader/polys/detail
meshes straight from .mmtile files, then runs walkability / water / connectivity checks.
Usage: python3 -I probe.py [--mmaps DIR] [--db2 DIR] [--report FILE]
Coordinates: Detour verts are (x=worldY, y=worldZ(up), z=worldX)."""
import argparse, collections, csv, heapq, math, os, re, struct, sys

NAV_AREA = {8: 'magma_slime', 9: 'water', 10: 'ground_steep', 11: 'ground'}
WALK = (10, 11)
EXT = 0x8000

def parse_tile(path):
    b = open(path, 'rb').read()
    magic, dtver, mmver, size, uses = struct.unpack_from('<IIII B', b, 0)
    o = 20
    hdr = struct.unpack_from('<6i 9i 3f 3f 3f f', b, o)
    (dmagic, dver, tx, ty, layer, uid, pc, vc, mlc, dmc, dvc, dtc, bvn, omc, omb) = hdr[:15]
    wh, wr, wc = hdr[15:18]; bmin = hdr[18:21]; bmax = hdr[21:24]
    o += 100
    verts = [struct.unpack_from('<3f', b, o + 12 * i) for i in range(vc)]; o += 12 * vc
    polys = []
    for i in range(pc):
        f = struct.unpack_from('<I 6H 6H H B B', b, o + 32 * i)
        polys.append(dict(verts=list(f[1:7]), neis=list(f[7:13]), flags=f[13], nv=f[14], area=f[15] & 0x3f, type=f[15] >> 6))
    # struct: firstLink(I) verts[6] neis[6] flags(H) vertCount(B) areaAndtype(B) -> f idx: 0,1-6,7-12,13,14,15
    for p in polys:
        p['verts'] = p['verts'][:p['nv']]
        p['neis'] = p['neis'][:p['nv']]
    o += 32 * pc + 16 * mlc   # dtLink is 16 bytes (DT_POLYREF64: u64 ref, u32 next, u8 edge, side, bmin, bmax)
    dm = [struct.unpack_from('<IIBBxx', b, o + 12 * i) for i in range(dmc)]; o += 12 * dmc
    dv = [struct.unpack_from('<3f', b, o + 12 * i) for i in range(dvc)]; o += 12 * dvc
    dt = [struct.unpack_from('<4B', b, o + 4 * i) for i in range(dtc)]
    return dict(path=path, bytes=len(b), usesLiquids=uses, mmver=mmver, dtver=dver, tx=tx, ty=ty, layer=layer,
                verts=verts, polys=polys, dmesh=dm, dverts=dv, dtris=dt, bmin=bmin, bmax=bmax,
                walkH=wh, walkR=wr, walkC=wc, offmesh=omc, magic_ok=(magic == 0x4d4d4150), size=size)

def tile_list(d, mapid):
    pat = re.compile(r'^%04d_(\d+)_(\d+)\.mmtile$' % mapid)
    return sorted(os.path.join(d, f) for f in os.listdir(d) if pat.match(f))

def poly_height_at(t, pi, x, z):
    """Height of poly pi's surface at (x,z) using detail triangles; None if (x,z) not inside."""
    p = t['polys'][pi]; vs = [t['verts'][i] for i in p['verts']]
    if not pip(vs, x, z): return None
    dm = t['dmesh'][pi]; vbase, tbase, vcount, tcount = dm
    best = None
    for k in range(tcount):
        tri = t['dtris'][tbase + k]
        pts = []
        for idx in tri[:3]:
            pts.append(vs[idx] if idx < p['nv'] else t['dverts'][vbase + idx - p['nv']])
        h = bary(pts, x, z)
        if h is not None: best = h if best is None else max(best, h)
    if best is None: best = sum(v[1] for v in vs) / len(vs)
    return best

def pip(vs, x, z):
    c = False; n = len(vs)
    for i in range(n):
        a = vs[i]; b = vs[(i + 1) % n]
        if (a[2] > z) != (b[2] > z) and x < (b[0] - a[0]) * (z - a[2]) / (b[2] - a[2]) + a[0]: c = not c
    return c

def bary(p, x, z, eps=1e-3):
    (ax, ay, az), (bx, by, bz), (cx, cy, cz) = p
    d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz)
    if abs(d) < 1e-9: return None
    l1 = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / d
    l2 = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / d
    l3 = 1 - l1 - l2
    if min(l1, l2, l3) < -eps: return None
    return l1 * ay + l2 * by + l3 * cy

class Mesh:
    def __init__(self, tiles):
        self.tiles = tiles
        self.id = {}      # (ti,pi)->node
        self.adj = collections.defaultdict(list)
        ext = collections.defaultdict(list)
        for ti, t in enumerate(tiles):
            for pi, p in enumerate(t['polys']):
                n = p['nv']
                for j in range(n):
                    nei = p['neis'][j]
                    if nei == 0: continue
                    if nei & EXT:
                        a = t['verts'][p['verts'][j]]; b = t['verts'][p['verts'][(j + 1) % n]]
                        side = nei & 0xf
                        if side in (0, 4): key = (0, round(a[0], 1)); lo, hi = sorted((a[2], b[2]))
                        else: key = (1, round(a[2], 1)); lo, hi = sorted((a[0], b[0]))
                        ext[(key, side)].append((ti, pi, lo, hi, (a[1] + b[1]) / 2))
                    else:
                        self.adj[(ti, pi)].append(((ti, nei - 1), 'int'))
        self.cross = 0
        for (key, side), lst in ext.items():
            for (ti, pi, lo, hi, y) in lst:
                for (tj, pj, lo2, hi2, y2) in ext.get((key, (side + 4) % 8), []):
                    if tj != ti and min(hi, hi2) - max(lo, lo2) > 0.05 and abs(y - y2) < 4.0:
                        self.adj[(ti, pi)].append(((tj, pj), 'x')); self.cross += 1
    def pick(self, wx, wy, hint_z=None):
        """Poly nodes whose footprint contains world (wx,wy): list of (node, area, height)."""
        x, z = wy, wx; out = []
        for ti, t in enumerate(self.tiles):
            if not (t['bmin'][0] <= x <= t['bmax'][0] and t['bmin'][2] <= z <= t['bmax'][2]): continue
            for pi in range(len(t['polys'])):
                h = poly_height_at(t, pi, x, z)
                if h is not None: out.append(((ti, pi), t['polys'][pi]['area'], h))
        out.sort(key=lambda r: abs(r[2] - hint_z) if hint_z is not None else -r[2])
        return out
    def centroid(self, n):
        t = self.tiles[n[0]]; p = t['polys'][n[1]]; vs = [t['verts'][i] for i in p['verts']]
        return (sum(v[0] for v in vs) / len(vs), sum(v[1] for v in vs) / len(vs), sum(v[2] for v in vs) / len(vs))
    def allowed(self, n, areas):
        return self.tiles[n[0]]['polys'][n[1]]['area'] in areas
    def components(self, areas):
        seen = {}; comps = []
        for ti, t in enumerate(self.tiles):
            for pi, p in enumerate(t['polys']):
                n = (ti, pi)
                if n in seen or p['area'] not in areas: continue
                cid = len(comps); seen[n] = cid; q = [n]; cnt = 0
                while q:
                    c = q.pop(); cnt += 1
                    for m, _ in self.adj[c]:
                        if m not in seen and self.allowed(m, areas): seen[m] = cid; q.append(m)
                comps.append(cnt)
        return seen, comps
    def astar(self, s, g, areas):
        gc = self.centroid(g)
        def h(n):
            c = self.centroid(n); return math.dist(c, gc)
        pq = [(h(s), 0.0, s)]; best = {s: 0.0}; prev = {}
        while pq:
            f, d, n = heapq.heappop(pq)
            if n == g:
                path = [n]
                while path[-1] in prev: path.append(prev[path[-1]])
                return d, path[::-1]
            if d > best.get(n, 1e18): continue
            cn = self.centroid(n)
            for m, _ in self.adj[n]:
                if not self.allowed(m, areas): continue
                nd = d + math.dist(cn, self.centroid(m))
                if nd < best.get(m, 1e18): best[m] = nd; prev[m] = n; heapq.heappush(pq, (nd + h(m), nd, m))
        return None, None

def summarize(tiles):
    areas = collections.Counter()
    for t in tiles:
        for p in t['polys']: areas[p['area']] += 1
    return dict(tiles=len(tiles), verts=sum(len(t['verts']) for t in tiles), polys=sum(len(t['polys']) for t in tiles),
                bytes=sum(t['bytes'] for t in tiles), areas={NAV_AREA.get(k, k): v for k, v in sorted(areas.items())},
                detail_tris=sum(len(t['dtris']) for t in tiles), offmesh=sum(t['offmesh'] for t in tiles))

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--mmaps', default='/home/nikolai/dev/trinity-extract-out/mmaps')
    here = os.path.dirname(os.path.abspath(__file__))
    d1 = os.path.join(here, '..', '..', 'data', 'db2')          # gitignored; may only exist in the main checkout
    ap.add_argument('--db2', default=d1 if os.path.isdir(d1) else '/home/nikolai/dev/iZeroth_Transit/tools/data/db2')
    ap.add_argument('--report', default='/home/nikolai/dev/trinity-extract-out/wp3a-probe-report.txt')
    a = ap.parse_args()
    L = []
    def out(s=''): print(s); L.append(s)
    verdicts = {}

    # ---------------- Map 0 ----------------
    t0 = [parse_tile(p) for p in tile_list(a.mmaps, 0)]
    out('== MAP 0 (Elwynn + Stormwind) ==')
    s = summarize(t0); out('summary: %s' % s)
    out('tile header: mmapVersion=%d dtVersion=%d usesLiquids=%d magic_ok=%s walkH=%.2f walkR=%.2f walkC=%.2f' %
        (t0[0]['mmver'], t0[0]['dtver'], t0[0]['usesLiquids'], t0[0]['magic_ok'], t0[0]['walkH'], t0[0]['walkR'], t0[0]['walkC']))
    m0 = Mesh(t0); out('cross-tile links: %d' % m0.cross)
    pts = [('Stormwind Trade District', -8868, 673, 94), ('Stormwind front gate (approx)', -8913, 554, 93),
           ('Valley of Heroes bridge/area (approx)', -8770, 410, 98), ('Goldshire', -9464, 62, 56)]
    nodes = {}; ok_all = True
    for name, x, y, hz in pts:
        r = m0.pick(x, y, hz)
        w = [q for q in r if q[1] in WALK]
        if w: nodes[name] = w[0][0]
        out('  %-40s (%d,%d): %d polys cover, walkable=%s%s' % (name, x, y, len(r), bool(w),
            (' -> area=%s z=%.1f' % (NAV_AREA.get(w[0][1]), w[0][2])) if w else ''))
        ok_all &= bool(w)
    verdicts['map0_points_walkable'] = ok_all
    wp = [(ti, pi) for ti, t in enumerate(t0) for pi, p in enumerate(t['polys']) if p['area'] == 9]
    wy = [m0.centroid(n) for n in wp]
    sw = [c for c in wy if -9100 < c[2] < -8300 and 300 < c[0] < 900]
    out('water polys (area 9): total=%d, in Stormwind box (x -9100..-8300,y 300..900)=%d' % (len(wp), len(sw)))
    if sw:
        out('  sample canal water centroid (worldX,worldY,z): (%.0f,%.0f,%.1f)' % (sw[0][2], sw[0][0], sw[0][1]))
    flags = collections.Counter(p['flags'] for t in t0 for p in t['polys'] if p['area'] == 9)
    out('water poly flags seen: %s' % dict(flags))
    verdicts['map0_water_polys'] = len(sw) > 0
    seen, comps = m0.components(WALK); big = max(comps)
    out('walkable components (ground+steep): %d, largest=%d polys (%.1f%%)' % (len(comps), big, 100.0 * big / max(1, sum(comps))))
    g, tdn = nodes.get('Goldshire'), nodes.get('Stormwind Trade District')
    if g and tdn:
        out('Goldshire comp=%s, TradeDistrict comp=%s' % (seen.get(g), seen.get(tdn)))
        d, path = m0.astar(g, tdn, WALK)
        if path:
            straight = math.dist(m0.centroid(g), m0.centroid(tdn))
            # wall-teleport sanity: max centroid hop between consecutive polys
            hop = max(math.dist(m0.centroid(path[i]), m0.centroid(path[i + 1])) for i in range(len(path) - 1))
            out('A* Goldshire->Trade District: path_polys=%d length=%.0fy straight=%.0fy ratio=%.2f max_hop=%.1fy' %
                (len(path), d, straight, d / straight, hop))
            verdicts['map0_goldshire_to_trade'] = hop < 80 and d / straight < 3.0
        else:
            out('A*: NO PATH'); verdicts['map0_goldshire_to_trade'] = False
        d2, p2 = m0.astar(g, tdn, WALK + (9,))
        out('A* incl. water: %s' % ('%.0fy/%d polys' % (d2, len(p2)) if p2 else 'no path'))
    for k in ('Stormwind front gate (approx)', 'Valley of Heroes bridge/area (approx)'):
        if k in nodes and tdn:
            out('  connected to Trade District: %-40s %s' % (k, seen.get(nodes[k]) == seen.get(tdn)))

    # ---------------- Map 2991 ----------------
    out(); out('== MAP 2991 (Zephras Isle) ==')
    t1 = [parse_tile(p) for p in tile_list(a.mmaps, 2991)]
    s1 = summarize(t1); out('summary: %s' % s1)
    m1 = Mesh(t1); out('cross-tile links: %d' % m1.cross)
    seen1, comps1 = m1.components(WALK); tot = sum(comps1)
    top = sorted(comps1, reverse=True)[:5]
    out('walkable components: %d, top sizes=%s, largest share=%.1f%%' % (len(comps1), top, 100.0 * top[0] / max(1, tot)))
    rows = []
    with open(os.path.join(a.db2, 'TaxiNodes.csv'), newline='') as f:
        for r in csv.DictReader(f):
            if r['ContinentID'] == '2991': rows.append(('TaxiNode %s %s' % (r['ID'], r['Name_lang'][:40]), float(r['Pos_0']), float(r['Pos_1']), float(r['Pos_2'])))
    with open(os.path.join(a.db2, 'TaxiPathNode.csv'), newline='') as f:
        for r in csv.DictReader(f):
            if r['ContinentID'] == '2991' and r['NodeIndex'] in ('0',): rows.append(('PathNode %s path %s idx0' % (r['ID'], r['PathID']), float(r['Loc_0']), float(r['Loc_1']), float(r['Loc_2'])))
    out('DB2 points on map 2991 (TaxiNodes + first node of each TaxiPath; flight nodes are airborne so gap is informational):')
    land = 0; comp_of = collections.Counter()
    for name, x, y, z in rows:
        r = m1.pick(x, y, z); w = [q for q in r if q[1] in WALK]
        if w:
            land += 1; comp_of[seen1.get((w[0][0]))] += 1
            out('  %-52s (%.0f,%.0f,%.0f) walkable poly below/at: z=%.1f gap=%.1f comp=%s (size %d polys)' % (name, x, y, z, w[0][2], z - w[0][2], seen1.get(w[0][0]), comps1[seen1.get(w[0][0])]))
        else:
            out('  %-52s (%.0f,%.0f,%.0f) no walkable poly under point (covered polys=%d)' % (name, x, y, z, len(r)))
    out('points with walkable poly under them: %d/%d; distinct components hit: %s' % (land, len(rows), dict(comp_of)))
    verdicts['map2991_has_mesh'] = s1['polys'] > 0 and s1['tiles'] > 0
    verdicts['map2991_large_connected_region'] = top[0] / max(1, tot) > 0.5
    out(); out('VERDICT: ' + ', '.join('%s=%s' % kv for kv in verdicts.items()))
    out('OPTION_A (TrinityCore extraction viable): map0=%s map2991=%s' %
        ('PASS' if all(v for k, v in verdicts.items() if k.startswith('map0')) else 'FAIL',
         'PASS' if all(v for k, v in verdicts.items() if k.startswith('map2991')) else 'FAIL'))
    open(a.report, 'w').write('\n'.join(L) + '\n')

if __name__ == '__main__':
    main()
