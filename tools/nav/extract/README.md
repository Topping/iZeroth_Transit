# TrinityCore navmesh extraction (wowf 1.60.1.71309)

Artifacts live OUTSIDE the repo, under `$TRANSIT_EXTRACT_OUT` (maps/, vmaps/, mmaps/, roads/, dbc/, Buildings/). Never commit them.

## Usage
1. Apply `trinitycore-wowf.patch` to TrinityCore master `358d514239ff` (`MapLoadInfo`: added `OceanLiquidTypeID` int after `WdtFileDataID`, 26 file fields, layout hash `0xD43AFAC3`; agent 2.0 / 0.6 / 1.0 yd; indoor area 12); rebuild/install the tools into `$TC_BIN`. Build `roads/roads_extractor` with `roads/build.sh` (env `TC_SRC`, `TC_BIN`).
2. `WOW=<client> TC_BIN=<bin> TRANSIT_EXTRACT_OUT=<dir> ../bake.sh` - extract, vmaps, roads, mmaps for maps 0, 1, 2991, then packs the three shipped nav sub-addons (stages can be run one by one: `../bake.sh mmaps`).
3. `python3 -I probe.py` / `python3 -I probe.py indoors` -> prints + writes `$TRANSIT_EXTRACT_OUT/wp3a-probe-report.txt` / `wp52-indoors-report.txt` (stdlib only; `--mmaps`, `--report`, `--db2` override). `config.json` records the effective Recast values.

## Facts for WP-3C
- Only `Map.db2` needed patching; the other 5 extractor tables load verbatim. mapextractor extracts all 76 maps in <1 min (no map filter); vmap4extractor+assembler run for the whole client.
- mmaps_generator has NO config.json; Recast params are compiled in. Effective values in `config.json`: with `trinitycore-wowf.patch` agent h/r/climb = 2.13/0.53/1.07 yd (2.0/0.6/1.0 quantized to 0.2667 yd voxels; the WP-3A spike used the unpatched 1.6/0.533/1.6), `--maxAngle 50`.
- Tile index: `x = floor(32 - worldX/533.3333)`, `y = floor(32 - worldY/533.3333)`; file `0000_<x>_<y>.mmtile` (mmap v16, Detour v7). Detour coords are (worldY, worldZ, worldX).
- Map 0 spike block x 47..50, y 30..32 (Stormwind (-8868,673) = 48,30; Goldshire (-9464,62) = 49,31). 12 tiles, 66,920 polys, 111,673 verts, 12.7 MB. Areas: ground(11) + water(9, flag 0x04); no steep polys at 50deg since not-steep limit is 55.
- Map 2991: tiles x 23..29, y 26..31 (33 meshed tiles), 72,362 polys, 121,495 verts, 13.9 MB; 5,120 water polys.

## Findings
- Map 0: all probe points walkable; Goldshire -> Trade District A* path exists (181 polys, 1140 yd vs 864 straight, max hop 22 yd, no wall jumps); 1,210 canal water polys in Stormwind.
- Map 2991: TC extracts and meshes the custom continent cleanly. Largest walkable component holds 50% of polys (island fragmented by cliffs/water). Only 1 TaxiNode and 1 TaxiPath start exist on 2991; the node (3014,135,1161) sits on a walkable poly (171-poly component, not the main island). Flight path nodes are airborne so most do not land on polys.
- Verdict Option A (TrinityCore extraction): Map 0 PASS, Map 2991 PASS.

## WP-3D prep: agent dimensions + patches
- `trinitycore-wowf.patch` = full `git diff` of TrinityCore: the `MapLoadInfo` change plus a `TileBuilder.cpp` edit setting agent height/radius/climb to 2.0/0.6/1.0 yd (the former DB2-only `trinitycore-wowf-mapdb2.patch` was a verbatim subset and is gone).
- TrinityCore expresses these as voxel counts of `BASE_UNIT_DIM` (0.2667 yd): height ceil(2.0/cs)=8 (2.13 yd), radius round(0.6/cs)=2 (0.53 yd), climb round(1.0/cs)=4 (1.07 yd). Voxel quantization is unavoidable; `--maxAngle 50` still works.
- Re-run mmaps_generator after this patch: old tiles were built with 1.6/0.533/1.6 yd.
- `probe.py` now skips 16-byte `dtLink` entries (was 12).

## WP-5.2: WMO indoor area (`NAV_AREA_GROUND_INDOORS = 12`)
- `iMogpFlags` is already stored in every `.vmo` `GroupModel` (0x8 outdoor, 0x2000 indoor), so existing `vmaps/` are reused; no vmap4extractor re-run.
- `trinitycore-wowf.patch` (cumulative) adds `NAV_AREA_GROUND_INDOORS = 12` (`MMapDefines.h`), records indoor WMO triangle ranges (`indoorTriRanges`, group flag `0x2000 && !0x8`, non-M2) in `TerrainBuilder::loadVMapModel`, and `TileBuilder` promotes walkable non-steep (area 11) triangles of those groups to 12. Poly flag for area 12 is `NAV_GROUND`, so 11 and 12 polys share one query filter and connect at doorways. Steep (10), water (9) and terrain are unchanged.
- Validate non-destructively: build into `trinity-extract-out/spike-indoors/` (symlinked `maps`, `vmaps`, `dbc`; own `mmaps/`), run `mmaps_generator 0 --tile X,Y` per tile (sequentially: parallel runs race on `0000.mmap`), then `python3 -I probe.py indoors` (writes `wp52-indoors-report.txt`).
- Spike result (Map 0, 16 tiles): ground 70,766, indoors 14,565, water 4,348; 1,285 same-tile 11<->12 doorway edges. Note an indoor poly can lie above/below an outdoor one at the same x,y (rooftops, upper floors). Full re-bake is Wave 5C.
