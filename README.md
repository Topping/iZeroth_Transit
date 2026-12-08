# iZeroth: Transit

**Transit** is a route planner, live departures board, and interactive map. It runs on its own with floating panels, and moves onto the **[iZeroth](https://github.com/Topping/iZeroth)** phone as apps when the phone is installed. It plans the fastest way anywhere across Azeroth — walking, flight masters, boats, zeppelins, the Deeprun Tram, hearthstone, portals, and class teleports — and guides you in-world with a waypoint, a navigation pill, and a minimap route line.

## Dependencies

* **Required:** nothing. `iZeroth_Transit` runs standalone and ships its own media.
* **Optional:** [iZeroth](https://github.com/Topping/iZeroth) (`## OptionalDeps: iZeroth`, the only optional dependency). With the phone installed, Transit, Departures and Map become phone apps; without it the same screens open as floating panels.
* **Bundled nav packs (LoadOnDemand, MIT):** `iZeroth_Transit_Nav_EK` (Eastern Kingdoms), `iZeroth_Transit_Nav_Kalimdor`, and `iZeroth_Transit_Nav_Zephras` (Zephras Isle). They ship with Transit and load only when needed; `Core/NavEngine.lua` reads them for terrain-true walking paths.
* **Optional runtime POI adapter:** if Questie is loaded at runtime, Transit's nearest-POI chips appear for Rest, Mail, Bank, Auction, Trainer, and Repair. If it is not loaded, those chips are hidden. Nothing about Transit depends on it.

## Standalone and phone mode

* **Standalone (no iZeroth):** `/transit` (or the minimap button, or the **Open Transit** key binding) opens the search palette as a floating window. Itineraries open in a floating route sheet, the Departures board is its own floating panel (`/transit departures`), and alerts appear as small toasts under the navigation pill.
* **Phone mode (iZeroth installed and on):** the same screens are hosted inside the phone as apps, alerts go to the phone's notifications, and the minimap button and key binding open the phone on Transit.

### Apps on iZeroth

* **Transit** (`/phone transit`) — Search any flight master, dock, portal, inn, or map pin and compare itineraries side by side.
* **Departures** (`/phone departures`) — Live boat and zeppelin departure board, with timings calibrated from what the game shows and shared with other players running Transit.
* **Map** (`/phone map`) — Interactive pan/zoom map right on the phone, with flight curves drawn as they fly on the world map.

## Features

* **Multi-modal route planning.** Walking, flight masters, boats, zeppelins, the Deeprun Tram, portals, the hearthstone, and mage, druid, and shaman teleports are all considered, and you can ban any mode per trip.
* **Terrain-true walking.** Walking legs use a navmesh (HPA\* over the bundled nav packs), so the walk you see follows the ground, not a straight line. See **Smart Nav** below.
* **Blizzard-faithful flights.** Flight masters and their single-click routes follow the game's own flight-path data (Blizzard's `TaxiPathGraph`). When a one-click flight is slower than landing at an intermediate flight master and booking again, the route offers a **"Land & re-book"** split ticket and shows the time saved.
* **Self-learning flight durations.** Transit measures how long each flight actually takes and refines its estimates, so the planner's times converge on your server.
* **Crooked flight curves.** Flight paths on the map follow the curved routes the game draws, not straight lines.
* **Ad-hoc flight countdown.** When you take a flight that was not planned, a countdown pill shows the time to arrival and re-anchors to your real position.
* **Boats, zeppelins, and the Deeprun Tram.** Schedules come from the game's own transport data. While you are aboard, Transit calibrates the timing against where the vessel really is, and peers running Transit share clock sync on the `iZTransit` addon channel so the departure board stays accurate for everyone nearby.
* **Hearthstone and teleports.** Hearthstone is a route option (it can be switched off in settings). Mage, druid, and shaman teleports and portals are planned like any other leg.
* **Waypoint and navigation.** The waypoint follows the route, with a navigation pill and a minimap route line.
* **Optional runtime POI adapter.** Described under Dependencies above: zero-dependency, read-only, and cleanly hidden when no POI provider is loaded.

## Standalone desktop

* **Azeroth Map** (`/transit map`). A standalone interactive map with pan and zoom and a tab for each continent, Zephras Isle included. Pick a destination and the route previews live on the map before you click Start. Sea and air vessels follow the curved paths from the game's own data, and boats and zeppelins move on the map as they sail.
* **Spotlight search palette.** Type what you would say in chat: nicknames and acronyms (`sw`, `if`, `uc`, `xr`, `gg`, `zg`, `brm`, and more), the 25 dungeon and raid entrances (physical entrances, from DB2), and services such as `bank`, `ah`, `mail`, and `repair`. Star a place (`★`) to keep it in **Favorites**. `Ctrl+Enter` plans and goes, `Shift+Enter` adds the place as a stop, and `Alt+1`..`Alt+9` pick a result.
* **In-world guidance.** The navigation pill carries a terrain-lookahead compass arrow, redrawn every frame. Elevators prompt you automatically, and a missed boat or a cross-continent voyage is tracked and re-planned without any input. Optional, subtle sound cues can be switched on in settings, and the floating panels scale from 80% to 140%.
* **Minimap button.** Click for search, Shift-click for Departures. Right-click opens the current route, or the map when no trip is running. Shift-right-click opens the map, Ctrl-right-click stops the trip, and you can drag the button around the rim.

## Smart Nav (v0.4.0)

Transit owns its whole offline geometry and DB2 pipeline, so the navmesh understands how the game actually plays, not just raw distance. Costs are in seconds, driven by your live movement state:

* **Road-hugging auto-run.** Roads are read from client terrain texture layers. Routes prefer cobblestone and dirt roads and only cut cross-country when it genuinely saves time (toggle: "Prefer roads").
* **True travel-time routing (mount, indoors, swim).** Knows which buildings, caves, and archways force a dismount, and optimizes real seconds using your live mount speed, Travel or Aquatic Form, Ghost Wolf, or Water Walking.
* **Faction-safe detours and ghost corpse-run bypass.** Alliance routes skirt Horde towns and guard footprints, and Horde routes skirt Alliance ones. When you are a ghost, the avoidance turns off for the shortest run back to your corpse.
* **Off-mesh elevators.** Moving lifts that static navmeshes miss are bridged: Thunder Bluff, Undercity, and The Great Lift.
* **One-way safe cliff drop-offs.** Non-lethal ledge drops are used as shortcuts going down, never going up (toggle: "Allow drop shortcuts").
* **Adaptive HD city resolution.** Per-cluster cell size gives fine precision inside capital cities while keeping open plains compact: sharper city navigation in a smaller download.

The nav packs for Eastern Kingdoms, Kalimdor, and Zephras Isle total about 22.8 MB zipped, loaded on demand. Custom Forever content such as Zephras Isle is re-baked directly from client builds.

## Commands

| Command | What it does |
|---|---|
| `/transit` | Open the search palette (same as the minimap button and the **Open Transit** key binding). |
| `/transit help` | List the commands in chat. |
| `/transit <place>` | Plan to a flight master, dock, portal or inn by name (`inn:<name>` for inns only). When several places match, a numbered list is printed; `/transit #<n>` picks one. |
| `/transit pin` | Plan to your own world-map pin (place it before; Transit then takes over the waypoint). |
| `/transit rest` / `/transit mail` (`/transit mailbox`) | Route to the nearest faction-safe rest area or mailbox (needs the optional POI adapter). |
| `/transit friend [name]` | Find a friend: opens the picker, or requests the location from `<name>`. |
| `/transit departures` (`/transit board`) | Show or hide the live board of boats, zeppelins and trams (Esc closes it). |
| `/transit map` | Show or hide the Azeroth Map. |
| `/transit home` | Plan to your hearthstone bind inn. |
| `/transit bank` / `ah` / `repair` / `trainer` | Route to the nearest bank, auction house, repair vendor, or class trainer (needs the optional POI adapter). |
| `/transit minimap` | Show or hide the minimap button. |
| `/transit stop` | Stop the trip and clear the waypoint. |
| `/transit status` | Learned speeds, known flight masters, hearthstone, teleports, transport timings, search timings, failed API calls. |
| `/transit selftest` | Run the Lua planner on the fixed cases in `Data/SelfTest.lua` and compare with the JS planner's answers. |
| `/transit ui` | Show the component gallery with a canned plan. |

**Key bindings** (*Options > Key Bindings > AddOns > Transit*):

* **Open Transit** toggles the search palette.
* **Map** toggles the Azeroth Map.
* **Departures** toggles the live board.
* **Route sheet** toggles the route of the trip you are following.
* **Pin** plans to your world-map pin.
* **Next stop** skips ahead to the next stop of the trip.
* **Stop** ends the trip and clears the waypoint.

## Development

Dev tooling lives in the root `package.json` (dev dependency: `fengari`, a Lua VM for Node). Nothing of it is packaged.

```bash
npm ci                   # install fengari into ./node_modules
npm test                 # every test in tools/test (hosted-phone tests need a sibling ../iZeroth checkout, else they skip)
npm run test:ci          # the standalone suite CI runs (no iZeroth needed)
npm run build:data       # rebuild Data/Graph.lua, Data/Routes.lua, Data/Zones.lua, Data/SelfTest.lua
npm run build:media      # regenerate the Media/*.tga icons
```

CI runs the Lua 5.1 syntax and TOC check, the clean-room gate, `npm run test:ci` standalone, and the hosted-phone tests next to an iZeroth checkout.

The build reads the Blizzard DB2 tables that `tools/SOURCES.md` lists (pinned `wowf` build `1.60.1.71309`) from the gitignored `tools/data/db2/`. Inputs, the clean-room navmesh pipeline, and the generated files are documented in [`tools/SOURCES.md`](tools/SOURCES.md). `tools/route.js` prints an itinerary from the command line. The nav packs are rebuilt from a game client with `tools/nav/bake.sh` (environment: `WOW`, `TC_BIN`, `TRANSIT_EXTRACT_OUT`, optional `TRANSIT_ROADS`).

## License

* `iZeroth_Transit` is released under the [MIT License](LICENSE), Copyright (c) 2026 Topping.
* The bundled nav packs (`iZeroth_Transit_Nav_EK`, `iZeroth_Transit_Nav_Kalimdor`, `iZeroth_Transit_Nav_Zephras`) are clean-room and MIT-licensed. They are generated from the game client by our own pipeline (see [`tools/SOURCES.md`](tools/SOURCES.md)).
