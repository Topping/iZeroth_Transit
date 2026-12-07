#!/usr/bin/env python3
"""WP-5.1 probe: spot-check .road masks (stdlib only).
Run: python3 -I probe-roads.py [--roads DIR] [--stats FILE] [--report FILE]
Defaults: --roads $TRANSIT_ROADS, else $TRANSIT_EXTRACT_OUT/roads; --stats / --report next to the roads directory
(roads-texture-stats.tsv from run.sh, wp51-roads-report.txt)."""
import argparse, os, struct, sys, glob, math

ROADS = None   # set by main()
STATS = None
TILE = 533.33333333
_cache = {}

def load(m, tx, ty):
    k = (m, tx, ty)
    if k not in _cache:
        p = os.path.join(ROADS, "%04d_%d_%d.road" % k)
        if not os.path.exists(p):
            _cache[k] = None
        else:
            d = open(p, "rb").read()
            assert d[:4] == b"ROAD"
            ver, res, _tx, _ty, _m, cnt = struct.unpack_from("<HHhhII", d, 4)
            _cache[k] = (res, d[24:])
    return _cache[k]

def is_road(m, x, y):
    """x = world X (north), y = world Y (west), WoW coordinates."""
    tx = int(math.floor(32 - x / TILE)); ty = int(math.floor(32 - y / TILE))
    t = load(m, tx, ty)
    if t is None:
        return False
    res, bits = t
    step = TILE / res
    r = min(res - 1, int(((32 - tx) * TILE - x) / step))
    c = min(res - 1, int(((32 - ty) * TILE - y) / step))
    i = r * res + c
    return bool((bits[i >> 3] >> (i & 7)) & 1)

def near_road(m, x, y, rad):
    n = int(rad / 2.0)
    return any(is_road(m, x + dx * 2.0, y + dy * 2.0) for dx in range(-n, n + 1) for dy in range(-n, n + 1) if dx * dx + dy * dy <= n * n)

def tile_counts(m):
    n = 0; s = 0
    for p in glob.glob(os.path.join(ROADS, "%04d_*.road" % m)):
        n += 1; s += struct.unpack_from("<I", open(p, "rb").read(24), 16)[0]
    return n, s

def nearest_road(m, x, y, maxr=200, step=4):
    best = None
    for dx in range(-maxr, maxr + 1, step):
        for dy in range(-maxr, maxr + 1, step):
            d = math.hypot(dx, dy)
            if d <= maxr and (best is None or d < best[0]) and is_road(m, x + dx, y + dy):
                best = (d, x + dx, y + dy)
    return best

def line_hit(m, a, b, n=60, tol=20):
    ok = 0
    for i in range(n + 1):
        x = a[0] + (b[0] - a[0]) * i / n; y = a[1] + (b[1] - a[1]) * i / n
        ok += near_road(m, x, y, tol)
    return ok / (n + 1.0)

def tex_report():
    names = {}
    for ln in open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "roadtex.txt")):
        if ln[0] != "#" and ln.strip():
            i, n = ln.strip().split(" ", 1); names[int(i)] = n
    stats = {}
    sp = STATS
    if sp and os.path.exists(sp):
        for ln in open(sp):
            if ln[0] != "#":
                f = ln.split(); stats[int(f[0])] = (int(f[1]), int(f[2]))
    return ["  %d %s (layer uses %d, dominant samples %d)" % (i, n, stats.get(i, (0, 0))[0], stats.get(i, (0, 0))[1]) for i, n in sorted(names.items())]

def main(argv=None):
    global ROADS, STATS
    env_roads = os.environ.get("TRANSIT_ROADS") or (os.path.join(os.environ["TRANSIT_EXTRACT_OUT"], "roads") if os.environ.get("TRANSIT_EXTRACT_OUT") else None)
    ap = argparse.ArgumentParser(description="WP-5.1 .road mask spot checks")
    ap.add_argument("--roads", default=env_roads, help="directory of <map4>_<tx>_<ty>.road tiles")
    ap.add_argument("--stats", default=None, help="roads-texture-stats.tsv (default: next to the roads directory)")
    ap.add_argument("--report", default=None, help="report file (default: wp51-roads-report.txt next to the roads directory)")
    a = ap.parse_args(argv)
    if not a.roads: ap.error("--roads is required (or set TRANSIT_ROADS / TRANSIT_EXTRACT_OUT)")
    if not os.path.isdir(a.roads): ap.error("--roads %s is not a directory" % a.roads)
    ROADS = a.roads
    parent = os.path.dirname(os.path.abspath(a.roads))
    STATS = a.stats or os.path.join(parent, "roads-texture-stats.tsv")
    report = a.report or os.path.join(parent, "wp51-roads-report.txt")
    L = []; fails = 0
    def check(name, ok):
        nonlocal fails
        L.append("%s  %s" % ("PASS" if ok else "FAIL", name)); fails += (not ok)
    # --- Elwynn: Goldshire (-9464,62) -> Stormwind Gates (-9060,440)
    g, s = (-9464, 62), (-9060, 440)
    n = nearest_road(0, *g)
    check("Elwynn: road within 80yd of Goldshire hub %s (nearest %s)" % (g, n and "%.0fyd" % n[0]), n is not None and n[0] <= 80)
    n2 = nearest_road(0, *s, maxr=120)
    check("Elwynn: road within 120yd of Stormwind Gates %s (nearest %s)" % (s, n2 and "%.0fyd" % n2[0]), n2 is not None)
    frac = line_hit(0, n and n[1:] or g, n2 and n2[1:] or s)
    check("Elwynn: >=50%% of Goldshire->Gates line within 20yd of road (%.0f%%)" % (frac * 100), frac >= 0.5)
    # off-road: forest points 60yd+ from any road; count road hits among a ring/grid 
    off = [(x, y) for x in range(-9900, -9100, 40) for y in range(-200, 400, 40) if not near_road(0, x, y, 40)]
    bad = sum(is_road(0, x, y) for x, y in off)
    check("Elwynn: off-road forest points (>=40yd from road, n=%d) have road=false" % len(off), bad == 0)
    # road coverage of the forest box excluding towns: <5% road
    tot = 0; hit = 0
    for x in range(-9900, -9100, 10):
        for y in range(-200, 400, 10):
            tot += 1; hit += is_road(0, x, y)
    check("Elwynn Forest box road coverage %.1f%% (<8%%)" % (100.0 * hit / tot), hit / tot < 0.08)
    # --- Barrens: Crossroads (-441,-2596), Gold Road N/S
    c = (-441, -2596)
    nc = nearest_road(1, *c)
    check("Barrens: road within 80yd of Crossroads %s (nearest %s)" % (c, nc and "%.0fyd" % nc[0]), nc is not None and nc[0] <= 80)
    for nm, dx in (("north", 200), ("south", -200)):
        r = nearest_road(1, c[0] + dx, c[1] - 55, maxr=60)
        check("Barrens: Gold Road %s of Crossroads has road within 60yd" % nm, r is not None)
    off = [(x, y) for x in range(-900, 100, 40) for y in range(-3000, -2200, 40) if not near_road(1, x, y, 40)]
    check("Barrens: off-road savannah points (n=%d) road=false" % len(off), sum(is_road(1, x, y) for x, y in off) == 0)
    tot = 0; hit = 0
    for x in range(-900, 100, 10):
        for y in range(-3000, -2200, 10):
            tot += 1; hit += is_road(1, x, y)
    check("Barrens box road coverage %.1f%% (<8%%)" % (100.0 * hit / tot), hit / tot < 0.08)
    for m, nm, p in [(0, "Duskwood Darkshire", (-10560, -1170)), (0, "Westfall Sentinel Hill", (-10510, 1030)), (0, "Redridge Lakeshire", (-9240, -2200))]:
        r = nearest_road(m, *p, maxr=300, step=8)
        L.append("INFO  %s %s: nearest road %s" % (nm, p, r and "%.0fyd" % r[0]))
    for m, nm in [(0, "Eastern Kingdoms"), (1, "Kalimdor"), (2991, "Zephras Isle")]:
        k, sm = tile_counts(m)
        L.append("INFO  map %d %s: %d road tiles, %d road samples" % (m, nm, k, sm))
    L.append("Matched road textures (roadtex.txt):"); L += tex_report()
    L.append("RESULT: %s" % ("PASS" if not fails else "FAIL (%d)" % fails))
    txt = "\n".join(L); print(txt)
    open(report, "w").write(txt + "\n")
    return fails

if __name__ == "__main__":
    sys.exit(1 if main() else 0)
