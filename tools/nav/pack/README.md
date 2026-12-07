# WP-3C / WP-5.5: offline nav packer (`tools/nav/pack`)

Clean-room Node packer (zlib + Buffer only) from TrinityCore `MMAP_VERSION 16` `.mmtile` navmesh tiles
to `TransitNavPacks[mapId]` in `Core/NavEngine.lua`'s **schema 2** (default) or schema 1 (`--schema 1`), `b64zlib`.

```
node tools/nav/pack/pack.js --mmaps "$TRANSIT_EXTRACT_OUT/mmaps" --map 0 --roads "$TRANSIT_EXTRACT_OUT/roads" \
  --out tools/out/Map0.spike.lua --stats tools/out/Map0.spike.stats.json
```

| stage | file | what |
| --- | --- | --- |
| A | `mmtile.js` | tile parser (dtLink = 16 bytes, DT_POLYREF64), Detour `(y, z, x)` -> world `(x, y, z)`, areas 9 water / 11 ground / 12 WMO indoor ground, polygon adjacency incl. tile borders (CSR option) |
| A2 | `adaptive.js` | per-cluster cell size (`clusterN`): dense 3.5 yd (capital footprints, >= 900 indoor or >= 7000 polys per tile), sparse 7.5 yd (< 1500 polys, or < 18 % of the ground steeper than tan 0.8 with < 100 indoor polys), else 5 yd |
| B | `raster.js` | per-cluster-N grid, streamed one cluster row at a time: 5 samples/cell -> multi-floor spans (z, ground/water, indoors), polygon-adjacency links (CrossCell across mixed-N borders), small-component pruning, layer order; `addDrops` one-way safe drops; `stampFlags` span flags; `snapPoint` |
| B2 | `features.js` | `.road` masks (WP-5.1, lazy per tile), `nav-zones.json` hostile circles + off-mesh links, capital footprints |
| C | `encode.js` | fine regions (flags byte, identical column blocks shared), border entrances both ways -> portals, intra-cluster Dijkstra for the three reference profiles (+ hostile / drop avoiding variants), risk-aware greedy t-spanner, coarse edges v1 (19 B) / v2 (28 B) |
| D | `pack.js` | CLI, Lua emitter (`schema`, `maxStepDown`, `roadDiscount`, `refMountSpeed`, `clusterN`, `offmesh`), JSON stats |
| - | `grid.js`, `cost.js` | mixed-N grid geometry and the engine's step-cost model (both schemas) |
| - | `refsearch.js`, `meshindex.js` | reference Dijkstra + engine-equivalent snap on the packed grid; raw-mesh index (tests) |
| - | `bench.js` | whole-continent measurement -> `tools/out/wp55-full-<map>.json` (size, coarse KB, peak RSS) |

Schema 2 span flags: `F_ROAD` (outdoor dry span whose cell centre, or 2 of a 3 x 3 pattern, hits a road
sample), `F_INDOORS` (area 12), `F_HOSTILE_A` / `F_HOSTILE_H` (cell centre in a `hostileZones` circle),
`F_OFFMESH` (off-mesh endpoint), `F_DROP_LAND` (landing of a drop no deeper than `maxStepDown`).
Drops: an outdoor span with no mesh link in an orthogonal direction gets a one-way link onto the highest span
1.1..18 yd below in that neighbour column when nothing blocks head height, the landing is outdoors and it
cannot be walked to within 12 link steps. Off-mesh links (`offmesh[map]`, `costSec` x 7 yd/s) snap both
endpoints onto spans, which become coarse portals with intra edges.

Defaults (spikes): `--schema 2 --adaptive on --cell-size 5 --cluster-size 533.33333 --z-quant 0.5 --max-run 40
--spanner 1.2 --gap 3 --reach 6 --min-component 12 --min-portal-component 1000 --water-cost 1 --max-step-down 6
--road-discount 0.9 --ref-mount-speed 2`; `--roads` defaults to `$TRANSIT_ROADS`, else `$TRANSIT_EXTRACT_OUT/roads`,
and `--zones` to `tools/data/nav-zones.json` when present (`none` disables either). On the command line `--schema 2`
refuses to pack without road tiles (pass `--roads <dir>` or `--roads none`); a road directory that cannot be opened is
always an error, while an existing one may hold no tile for the map (Zephras Isle has none).
Continent bakes (the shipped packs): `--preset continent` = `--cluster-size 1066.66666 --spanner 1.3 --max-run 60`
(coarse < 500 KB); `bench.js` and `tools/nav/bake.sh` use it. Whole Kalimdor packs in ~4 min at < 1 GB RSS.
Outputs go to gitignored `tools/out/`; never commit generated packs.

## LoadOnDemand sub-addon output
`node pack.js --mmaps <dir> --map <id> --addon-dir <dir> [--addon-name iZeroth_Transit_Nav_<EK|Kalimdor|Zephras>] [--title "<title>"] [--chunk-kb 1200]` emits `<name>.toc` (with `## Version: @project-version@`), `Map<id>.lua` (header + coarse layer, empty `regions`) and `Regions_<nn>.lua` chunks (sorted cluster keys; stale chunks of an earlier bake are removed). Name and title default to the shipped pack of the map. `--out` single-file mode is unchanged and may be combined. `reader.js` reads either form back (fengari, no regexes): `readPackLua(text)`, `readPackDir(dir, map)`, `decodeCoarse(pack)`.

Full reproducible bake of the three shipped packs from a client: `tools/nav/bake.sh` (see its header).
