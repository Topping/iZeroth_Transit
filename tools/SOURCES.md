# Transit data sources and provenance

iZeroth: Transit is built from one authoritative game-data source, the Blizzard **World of Warcraft Forever**
client (`wowf`), pinned to build **`1.60.1.71309`**, plus our own clean-room offline pipeline. No third-party
addon code or addon data is used as an input.

## 1. Blizzard DB2 tables (`wowf` 1.60.1.71309)

Eleven DB2 tables are fetched as CSV with the `wago-tools` MCP (`wago_fetch_db2`, pinned to the exact
`wowf` build above; never downloaded by hand or with `curl`/`wget`) into the gitignored directory
`tools/data/db2/`. `tools/build-data.js` reads that directory (override with `WOW_DB2_DIR`).

| Table | Used for |
|---|---|
| `TaxiNodes` | flight-master id, name, position, faction bits (`Flags & 3`); `hubs` of kind `fp` (`tools/lib/flights.js`, `tools/build-data.js`) |
| `TaxiPath` | direct flight hops and boat routes (`tools/lib/flights.js`, `tools/lib/transports.js`) |
| `TaxiPathNode` | path points: 3D yards per flight hop; boat stop nodes (`Delay > 0`) in loop order (`tools/lib/flights.js`, `tools/lib/transports.js`) |
| `TransportAnimation` | Deeprun Tram keyframes: period, dwell and car offsets (`tools/lib/transports.js`) |
| `AreaTrigger` | places the tram track ends in the map-369 frame (`tools/lib/transports.js`) |
| `UiMap` | UI map rectangles in world yards (`tools/lib/zones.js`) |
| `UiMapAssignment` | UI map to world-instance assignment and zone rectangles (`tools/lib/zones.js`, `tools/build-data.js`) |
| `Map` | map layout for the TrinityCore navmesh extractor (`tools/nav/extract/`, via the `Map.db2` patch) |
| `AreaTable` | area reference data fetched with the set; no JS compiler in this tree reads it |
| `SpellName` | names of the teleport and portal spells (`tools/build-data.js`) |
| `SpellLevels` | level requirements of the teleport spells (`tools/build-data.js`) |

## 2. Static factual tables (`tools/data/*.json`)

Hand-written facts that are not in the DB2 tables. Each file carries `db2Build: "1.60.1.71309"` where it
refers to game data.

| File | Contents |
|---|---|
| `tools/data/world-facts.json` | ground regions (`regions`), portal and inn hubs, and the world-facts used to place them |
| `tools/data/teleports.json` | class teleport and portal spells (spell id, class, faction, level, cast time) and their landing points; a row marked `approx: true` (today only the Dalaran dock fallback) has an unverified landing point, and only those rows carry `approx` into `Data/Graph.lua` |
| `tools/data/transport-ids.json` | ids that select the boat, zeppelin and tram entries from the DB2 tables (`tools/lib/transports.js`) |
| `tools/data/flight-times.json` | own flight-time measurements, keyed per direct hop; empty by default, so every hop uses the DB2 yards estimate |

## 3. Clean-room compilers

| Path | Role |
|---|---|
| `tools/build-data.js` | the build: reads `tools/data/db2/` and `tools/data/*.json`, writes `Data/Graph.lua`, `Data/Routes.lua`, `Data/Zones.lua`, `Data/SelfTest.lua`, and the intermediate `tools/out/graph.json`, `tools/out/walknet.json` (zone rectangles only; there is no baked walk net) |
| `tools/lib/transports.js` | boats, zeppelins and the Deeprun Tram from `TaxiPath`, `TaxiPathNode`, `TransportAnimation`, `AreaTrigger` (writes `Data/Routes.lua`) |
| `tools/lib/flights.js` | direct flight hops from `TaxiNodes`, `TaxiPath`, `TaxiPathNode` (writes `Data/FlightPaths.lua`) |
| `tools/lib/zones.js` | zone rectangles from `UiMap` and `UiMapAssignment` (writes `Data/Zones.lua`) |

Supporting modules in `tools/lib/` (`db2.js`, `heap.js`, `ground.js`, `router.js`, `lua-emit.js`,
`luasv.js`, `selftest-cases.js`) are our own code and contain no external data. `tools/lib/router.js` +
`ground.js` are the JS reference planner: a differential oracle for `Core/Router.lua` + `Core/Ground.lua`
(same rules, `ctx.bans`, split tickets and `noAlternatives`; `tools/test/router.test.js` and `lua-run.test.js`
hold them to the same answers) and the generator of `Data/SelfTest.lua`. `tools/lib/heap.js` is the one JS
binary heap (planner and nav tools; `popNode()` pops without allocating).

## 4. Clean-room navmesh pipeline

Walking paths are terrain-true. The navmesh is generated from the `wowf` client by our own tooling and
packed into our own format; the shipped data is our output, not a third-party dump.

| Path | Role |
|---|---|
| `tools/nav/bake.sh` | the reproducible bake, end to end: `check extract vmaps roads mmaps pack` for maps `0`, `1`, `2991`. Environment only, no machine paths: `WOW` (client), `TC_BIN` (TrinityCore tools), `TRANSIT_EXTRACT_OUT` (scratch output outside the repo), optional `TRANSIT_ROADS`, `TC_SRC` (verifies the patch is applied), `WOW_DB2_DIR`. |
| `tools/nav/extract/` | extraction from the client with TrinityCore (master `358d514239ff`) extractors and `mmaps_generator`, built with `trinitycore-wowf.patch` (the `Map.db2` layout fix, agent height / radius / climb 2.0 / 0.6 / 1.0 yd and the indoor area `12`). `config.json` records the effective values and the command line. `probe.py` (`probe.py indoors`) and `roads/probe-roads.py` are extract-level checks. `roads/` builds and runs the `.road` mask extractor (road textures of the client terrain; WDT ids from `Map.csv`). Extracted output lives outside the repository and is never committed. |
| `tools/nav/pack/` | our offline packer: converts the `.mmtile` navmesh into schema 2 `b64zlib` HPA* packs for Maps `0` (Eastern Kingdoms), `1` (Kalimdor) and `2991` (Zephras Isle) - adaptive per-cluster `clusterN` around `cellSize = 5` yd, `clusterSize = 1066.66666` yd (`--preset continent`), span flags (road, indoors, hostile, drop landing), off-mesh lifts from `tools/data/nav-zones.json`, coarse edges v2. `--schema 2` refuses to run without road tiles (`--roads <dir>`, or `--roads none`); a road directory that cannot be opened is an error. The packs ship as the LoadOnDemand addons `iZeroth_Transit_Nav_EK`, `iZeroth_Transit_Nav_Kalimdor` and `iZeroth_Transit_Nav_Zephras` (MIT). `pack/cost.js` mirrors `Core/NavEngine.lua` `profileOf` (checked class by class in `tools/test/nav-pack.test.js`); `pack/reader.js` reads emitted packs back for the tools. |
| `tools/nav/hub-matrix.js` | terrain-true hub-to-hub walking yards from the packs (read with `pack/reader.js`), written to `tools/out/hub-walk.json`; used by `tools/build-data.js` for the walk matrix of maps `0`, `1` and `2991` |

## 5. Derived values (no external source)

- Estimated flight seconds: hop yards / 30 yd/s, plus the node delays from `TaxiPathNode`; replaced by the
  learned or measured values in `tools/data/flight-times.json` where those exist.
- `walk` yards: the terrain-true hub-matrix value where a nav pack covers the map; otherwise straight-line
  distance x 1.3 (`walkDetour`). Routes longer than 6000 yd are not walkable (`walkMaxYards`).
- Dalaran teleport landing: the Dalaran zeppelin dock (no separate landing point is known).

## 6. Generated outputs

`Data/Graph.lua`, `Data/Routes.lua`, `Data/Zones.lua`, `Data/FlightPaths.lua` and `Data/SelfTest.lua` are
generated; do not edit them by hand. `tools/out/` and `tools/data/db2/` are gitignored build artifacts.
`Data/SelfTest.lua` holds no input data: it records the JS planner's answers on the fixed cases in
`tools/lib/selftest-cases.js`, for `/transit selftest`.

## 7. Rebuilding

Dev dependencies live in the root `package.json` (`npm ci` installs `fengari` into `./node_modules`).

```bash
npm run build:data             # rebuild Data/*.lua from tools/data/db2/ and tools/data/*.json
WOW=... TC_BIN=... TRANSIT_EXTRACT_OUT=... tools/nav/bake.sh   # re-bake the three nav packs from the client
node tools/nav/hub-matrix.js   # refresh tools/out/hub-walk.json from the nav packs
npm run build:data             # again, to fold the terrain-true walk matrix into Data/Graph.lua
```
