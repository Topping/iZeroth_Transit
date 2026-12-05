# Transit data sources and provenance

Everything in `Data/Graph.lua`, `Data/WalkNet.lua` (the walk net below in compact strings),
`tools/out/graph.json` and `tools/out/walknet.json` is compiled by
`tools/build-data.js` from the local files below (paths relative to `Interface/AddOns`). Nothing is
downloaded. Input paths are set in `CONFIG` at the top of `build-data.js`.

**Before publishing:** the graph mixes GPL-3.0 data (AzerothTripview), CC BY-NC-SA 4.0 data (RestedXP
flight times and one waypoint) and data with no stated licence (ForeverDungeonJournal). A published
addon carrying `Graph.lua` as built today would need permission from the ForeverDungeonJournal author and
would be bound by GPL-3.0 and BY-NC-SA terms, which conflict with each other (NC and SA versus GPL). The
`src` field on flights and the per-section notes below say which records come from where, so the
affected parts can be dropped or rebuilt from the game's own tables.

| Input | Taken | Used for | Licence |
|---|---|---|---|
| `Reroute/tools/data/db2/TaxiNodes.csv`, `TaxiPath.csv`, `TaxiPathNode.csv` | flight-master id, name, position, faction bits (Flags & 3); flight-path rows; path points (3D length of each hop) | `hubs` (kind fp), `flights` (from/to, `yards`, estimated seconds) | Blizzard game data (DB2 build 1.60.1.71139, exported by wago.tools; fetched earlier for Reroute) |
| `Reroute/tools/data/db2/UiMap.csv`, `UiMapAssignment.csv` | zone/city rectangles in world yards | uiMap -> world conversion (FDJ portals, inns, regions), zone rectangles in `walknet.json` | Blizzard game data, as above |
| `Reroute/tools/lib/travel-data.js`, `luasv.js` | code: `parseCsv`, `readTable`, `buildTaxi`, `buildUiMap`, `makeZoneLocator`, `buildWalknet`, `Heap`, `createWalkNet` (copied with small changes, see file headers); `luasv.js` copied unchanged | `tools/lib/db2.js`, `tools/lib/walknet.js`, `tools/lib/luasv.js` | the project owner's own code |
| `AzerothTripview/AzerothTripviewData.lua` | `ns.routes`: key, kind, faction, vessel, period, twin, docks {place, map, x, y, arrive, depart} (14 routes, client build 1.60.1.70790) | `transports`, dock `hubs` | GPL-3.0 (AzerothTripview by Cloverdev; its TOC credits Blizzard TaxiPathNode/TransportAnimation data, NauticusClassicResurrected (MIT) round-trip measurements, CMaNGOS (GPL-3.0) tram spawns) |
| `AzerothTripview/AzerothTripviewData.lua` (again) | per route: `x[]`/`y[]` (ship position every `step` = 1 s), `maps` runs, `jumps`, `clockq`, dock `place` names and raw dock spots | `Data/Routes.lua` (`TransitRoutes`, written by `build-data.js`; full 1-s rate kept, tenths of a yard, delta-encoded strings; per-map bounding boxes precomputed) | GPL-3.0 |
| `AzerothTripview/AzerothTripview.lua` (1.16.1, code, not data) | the timing model, ported to `Core/Clock.lua`: `Calibrate` (source preference), `SEED.Twins`, `CLOCK` (server millisecond counter: wrap 4294967.296 s, lag 1 s, tol 2.5 s; also emitted as `TransitRoutes.clock`), `SEED.Solve`/`SEED.Run`, `RIDE` (sampling, `FillWindow`, `Misfit`, `FitStretch`, `Evaluate` and their thresholds), `COMM` (prefix `AzTripview`, `S|`/`Q|` messages, channels, rate limits, staleness), `StateAt`, `PosAt`, the heading derivation | `Core/Clock.lua` | GPL-3.0 |
| `AzerothTripview/AzerothTripviewPiers.lua` | pier point per dock | dock hub position (where the player stands) | GPL-3.0 |
| `AzerothTripview/AzerothTripviewFlightTimes.lua` | measured whole-trip flight seconds per faction, `from>to` | `flights` with `src: "measured"` (direct hops only); multi-hop check in `build-report.json` | the file states it is InFlight's Classic Era times with WoW Forever corrections, MIT (InFlight, (c) 2009-2024 TotalPackage, 2022 Deranjata, 2025-2026 LudiusMaximus); shipped inside a GPL-3.0 addon |
| `AzerothTripview/AzerothTripviewFlights.lua` | yards per flight path | cross-check only (DB2 hop yards agree within 0.08 %); nothing copied | GPL-3.0 |
| `RXPGuides/DB/forever/flightData.lua` | `addon.FPDB[faction][from][to]` seconds | `flights` with `src: "rxp"` (8 direct hops with no measured time) | CC BY-NC-SA 4.0 (RestedXP) |
| `RXPGuides/Guides/forever/Alliance-1-13_Human.lua` | one waypoint: "Enter the Deeprun Tram", `.goto 1453/0,522.000,-8352.101` | position of hub `pt:tram-sw` | CC BY-NC-SA 4.0 (RestedXP) |
| `ForeverDungeonJournal/Data/WalkNet.lua` | `FDJ.WALKNET` (nodes, edges "a b yards cost flags"), `FDJ.WALKNET_AVOID` | `tools/out/walknet.json`; all `walk` yards; router ground legs | **no licence stated** (ForeverDungeonJournal by Exehn) |
| `ForeverDungeonJournal/Systems/MapMarkers.lua` (`local Way`, `local RIDES`, ~lines 2658-2770) | `Way.ISLANDS`, `Way.SHORE`, `Way.BOXES` (ground regions); `Way.INNS` (capital innkeepers); `RIDES` portals (Darnassus <-> Rut'theran) | `regions`, `inns`, portal hubs `pt:darnassus`/`pt:ruttheran`; boat/zeppelin RIDES used only to cross-check dock positions (`build-report.json` `ridesVsDocks`) | **no licence stated** |
| `WhatsTraining/Classes/Mage.lua`, `Druid.lua`, `Shaman.lua` | spell id, name, level, faction of Teleport: * and Astral Recall | `teleports` (spell, class, faction, level) | MIT (What's Training? 9.3.1; Forever rewrite by Zerka) |
| `QuestieDB/QuestieDB_Forever.toc`, `support/Forever/Zones/areaIdToUiMapId.lua`, `support/Forever/FactionTemplates/factionTemplateClassic.lua`, `Reroute/tools/data/db2/AreaTable.csv` | Innkeeper NPCs (`npcFlags & 128`) and Mailbox objects (name matches `Mailbox`) with spawns and faction masks; missing Forever faction IDs inferred via AreaTable, WalkNet avoid zones, and nearest hub/innkeeper (`tools/lib/questiedb.js`) | `restAreas`, `mailboxes` (all faction-tagged `1`/`2`/`3`) | GPL-3.0 (QuestieDB Forever) + Blizzard DB2 (`AreaTable.csv`, build 1.60.1.71139) |
| general knowledge (no file) | teleport landing points of 3561, 3562, 3563, 3565, 3566, 3567, 18960 (Classic server `spell_target_position` values, from memory); Deeprun Tram Ironforge entrance and both tunnel-side points | `teleports[].to` (all `approx: true`), hubs `pt:tram-if`, `pt:tram-sw-in`, `pt:tram-if-in` (`approx: true`) | facts, unverified; replace with in-game readings |

`Data/SelfTest.lua` holds no input data: it is the JS planner's answers on the fixed cases of
`tools/lib/selftest-cases.js`, for `/ws selftest`.

Derived values (no external source): estimated flight seconds = hop yards / 29.981 yd/s (least-squares fit
over the 266 direct hops that have a measured time); `walk` yards = the walk net's route (FDJ cost, reported
in yards) or straight line x 1.3 where there is no net; the Dalaran teleport landing = the Dalaran zeppelin
dock (no landing point known).
