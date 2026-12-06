# WP-3C: offline nav packer (`tools/nav/pack`)

Clean-room Node packer (zlib + Buffer only) from TrinityCore `MMAP_VERSION 16` `.mmtile` navmesh tiles
to `TransitNavPacks[mapId]` in `Core/NavEngine.lua`'s schema 1 (`b64zlib`).

```
node tools/nav/pack/pack.js --mmaps /home/nikolai/dev/trinity-extract-out/mmaps --map 0 \
  --out tools/out/Map0.spike.lua --stats tools/out/Map0.spike.stats.json
```

| stage | file | what |
| --- | --- | --- |
| A | `mmtile.js` | tile parser (dtLink = 16 bytes, DT_POLYREF64), Detour `(y, z, x)` -> world `(x, y, z)`, polygon adjacency incl. tile borders |
| B | `raster.js` | 5 samples/cell over detail triangles -> multi-floor spans (z, ground/water), polygon-adjacency links, small-component pruning, layer order |
| C | `encode.js` | fine regions (identical column blocks shared), border entrances -> portals, intra-cluster Dijkstra (dry + water walking), greedy t-spanner |
| D | `pack.js` | CLI, Lua emitter, JSON stats with EK / Kalimdor / Zephras extrapolation |
| - | `refsearch.js`, `meshindex.js` | reference Dijkstra + engine-equivalent snap on the packed grid; raw-mesh index (tests / bench) |

Defaults (tuned on the map 0 / 2991 spike, see `tools/test/nav-pack.test.js` and its report):
`--cell-size 5 --z-quant 0.5 --max-run 40 --spanner 1.2 --gap 3 --reach 6 --min-component 12 --min-portal-component 1000`.
Outputs go to gitignored `tools/out/`; never commit generated packs.

## LoadOnDemand sub-addon output
`node pack.js --mmaps <dir> --map <id> --addon-dir <dir> --addon-name iZeroth_Transit_Nav_<EK|Kalimdor|Zephras> --title "<title>" [--chunk-kb 1200]` emits `<name>.toc`, `Map<id>.lua` (header + coarse layer, empty `regions`) and `Regions_<nn>.lua` chunks (sorted cluster keys). `--out` single-file mode is unchanged and may be combined.
