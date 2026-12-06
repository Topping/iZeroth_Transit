# iZeroth: Transit

**Transit** is a route planner, live departures board, and interactive map for the **[iZeroth](https://github.com/Topping/iZeroth)** phone. It plans the fastest way anywhere across Azeroth — walking, flight masters, boats, zeppelins, the Deeprun Tram, hearthstone, portals, and class teleports — and guides you in-world with a spirit waypoint, a navigation pill, and a minimap route line.

## Dependencies

* **Required:** [iZeroth](https://github.com/Topping/iZeroth) (smartphone shell, shared media, and UI kit) and `iZeroth_Transit` itself. That is all.
* **Zero `OptionalDeps`.** Transit declares no optional addons, and nothing in it is needed at load time beyond iZeroth.
* **Bundled nav packs (LoadOnDemand, MIT):** `iZeroth_Transit_Nav_EK` (Eastern Kingdoms), `iZeroth_Transit_Nav_Kalimdor`, and `iZeroth_Transit_Nav_Zephras` (Zephras Isle). They ship with Transit and load only when needed; `Core/NavEngine.lua` reads them for terrain-true walking paths.
* **Optional runtime POI adapter:** if Questie is loaded at runtime, Transit's nearest-POI chips appear for Rest, Mail, Bank, Auction, Trainer, and Repair. If it is not loaded, those chips are hidden. Nothing about Transit depends on it.

## Apps on iZeroth

* **Transit** (`/phone transit`) — Search any flight master, dock, portal, inn, or map pin and compare itineraries side by side.
* **Departures** (`/phone departures`) — Live boat and zeppelin departure board, with timings calibrated from what the game shows and shared with other players running Transit.
* **Map** (`/phone map`) — Interactive pan/zoom map right on the phone, with flight curves drawn as they fly on the world map.

## Features

* **Multi-modal route planning.** Walking, flight masters, boats, zeppelins, the Deeprun Tram, portals, the hearthstone, and mage, druid, and shaman teleports are all considered, and you can ban any mode per trip.
* **Terrain-true walking.** Walking legs use a navmesh (HPA\* over the bundled nav packs), so the walk you see follows the ground, not a straight line.
* **Blizzard-faithful flights.** Flight masters and their single-click routes follow the game's own flight-path data (Blizzard's `TaxiPathGraph`). When a one-click flight is slower than landing at an intermediate flight master and booking again, the route offers a **"Land & re-book"** split ticket and shows the time saved.
* **Self-learning flight durations.** Transit measures how long each flight actually takes and refines its estimates, so the planner's times converge on your server.
* **Crooked flight curves.** Flight paths on the map follow the curved routes the game draws, not straight lines.
* **Ad-hoc flight countdown.** When you take a flight that was not planned, a countdown pill shows the time to arrival and re-anchors to your real position.
* **Boats, zeppelins, and the Deeprun Tram.** Schedules come from the game's own transport data. While you are aboard, Transit calibrates the timing against where the vessel really is, and peers running Transit share clock sync on the `iZTransit` addon channel so the departure board stays accurate for everyone nearby.
* **Hearthstone and teleports.** Hearthstone is a route option (it can be switched off in settings). Mage, druid, and shaman teleports and portals are planned like any other leg.
* **Spirit waypoint and navigation.** The spirit guides you across the route, with a navigation pill and a minimap route line.
* **Optional runtime POI adapter.** Described under Dependencies above: zero-dependency, read-only, and cleanly hidden when no POI provider is loaded.

## Commands

| Command | What it does |
|---|---|
| `/transit <place>` | Plan to a flight master, dock, portal or inn by name (`inn:<name>` for inns only). When several places match, a numbered list is printed; `/transit #<n>` picks one. |
| `/transit pin` | Plan to your own world-map pin (place it before; the spirit then takes over the waypoint). |
| `/transit rest` / `/transit mail` | Route to the nearest faction-safe rest area or mailbox (needs the optional POI adapter). |
| `/transit friend [name]` | Find a friend: opens the picker, or requests the location from `<name>`. |
| `/transit stop` | Stop and clear the spirit's waypoint. |
| `/transit status` | Learned speeds, known flight masters, hearthstone, teleports, transport timings, search timings, failed API calls. |
| `/transit selftest` | Run the Lua planner on the fixed cases in `Data/SelfTest.lua` and compare with the JS planner's answers. |
| `/transit spirit <displayID\|me>` | The spirit's model. Default ghost wolf 2446; others known to exist in this client's data: wisp 10045, ghostly owl 146375, faerie dragon 1267, spirit healer 5233. `me` shows your own character. |
| `/transit flip` | Turn the model's facing the other way (`TransitDB.spiritFacingSign`). |
| `/transit ahead <yards>` | How far ahead the spirit walks (default 28, at least 14). |
| `/transit ui` | Show the component gallery with a canned plan. |

## Development

Tests run in Node against sibling checkouts of `../iZeroth` (and `../iZeroth_Yell`) using fengari in `tools/node_modules`:

```bash
npm test                 # data checks, JS router tests, Lua static checks, Lua runs in fengari
npm run build:data       # rebuild Data/Graph.lua, Data/Routes.lua, Data/Zones.lua, Data/SelfTest.lua
```

The build reads the Blizzard DB2 tables that `tools/SOURCES.md` lists (pinned `wowf` build `1.60.1.71309`) from the gitignored `tools/data/db2/`. Inputs, the clean-room navmesh pipeline, and the generated files are documented in [`tools/SOURCES.md`](tools/SOURCES.md). `tools/route.js` prints an itinerary from the command line.

## License

* `iZeroth_Transit` is released under the [MIT License](LICENSE), Copyright (c) 2026 Topping.
* The bundled nav packs (`iZeroth_Transit_Nav_EK`, `iZeroth_Transit_Nav_Kalimdor`, `iZeroth_Transit_Nav_Zephras`) are clean-room and MIT-licensed. They are generated from the game client by our own pipeline (see [`tools/SOURCES.md`](tools/SOURCES.md)).
