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
| `tools/data/teleports.json` | class teleport and portal spells (spell id, class, faction, level, cast time) and their landing points; landing points marked `approx: true` are unverified and should be replaced with in-game readings |
| `tools/data/transport-ids.json` | ids that select the boat, zeppelin and tram entries from the DB2 tables (`tools/lib/transports.js`) |
| `tools/data/flight-times.json` | own flight-time measurements, keyed per direct hop; empty by default, so every hop uses the DB2 yards estimate |

## 3. Clean-room compilers

| Path | Role |
|---|---|
| `tools/build-data.js` | the build: reads `tools/data/db2/` and `tools/data/*.json`, writes `Data/Graph.lua`, `Data/Routes.lua`, `Data/Zones.lua`, `Data/SelfTest.lua`, and the intermediate `tools/out/graph.json`, `tools/out/walknet.json` |
| `tools/lib/transports.js` | boats, zeppelins and the Deeprun Tram from `TaxiPath`, `TaxiPathNode`, `TransportAnimation`, `AreaTrigger` (writes `Data/Routes.lua`) |
| `tools/lib/flights.js` | direct flight hops from `TaxiNodes`, `TaxiPath`, `TaxiPathNode` (writes `Data/FlightPaths.lua`) |
| `tools/lib/zones.js` | zone rectangles from `UiMap` and `UiMapAssignment` (writes `Data/Zones.lua`) |

Supporting modules in `tools/lib/` (`db2.js`, `heap.js`, `ground.js`, `router.js`, `lua-emit.js`,
`luasv.js`, `selftest-cases.js`) are our own code and contain no external data.

## 4. Clean-room navmesh pipeline

Walking paths are terrain-true. The navmesh is generated from the `wowf` client by our own tooling and
packed into our own format; the shipped data is our output, not a third-party dump.

| Path | Role |
|---|---|
| `tools/nav/extract/` | extraction from the client with TrinityCore's extractors and `mmaps_generator`, built with `trinitycore-wowf.patch` (the `Map.db2` layout fix and the agent-size settings for this client). `config.json` records the effective values and the command line. Extracted output lives outside the repository and is never committed. |
| `tools/nav/pack/` | our offline packer (`cellSize = 5.0 yd`): converts the `.mmtile` navmesh into `b64zlib` HPA* packs for Maps `0` (Eastern Kingdoms), `1` (Kalimdor) and `2991` (Zephras Isle). The packs ship as the LoadOnDemand addons `iZeroth_Transit_Nav_EK`, `iZeroth_Transit_Nav_Kalimdor` and `iZeroth_Transit_Nav_Zephras` (MIT). |
| `tools/nav/hub-matrix.js` | terrain-true hub-to-hub walking yards from the packs, written to `tools/out/hub-walk.json`; used by `tools/build-data.js` for the walk matrix of maps `0`, `1` and `2991` |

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

```bash
npm run build:data       # rebuild Data/*.lua from tools/data/db2/ and tools/data/*.json
node tools/nav/hub-matrix.js   # refresh tools/out/hub-walk.json from the nav packs
```
