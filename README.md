# iZeroth: Transit

**Transit** is a route planner, live departures board, and interactive map app for the **[iZeroth](https://github.com/Topping/iZeroth)** phone. It plans the fastest way anywhere across Azeroth — walking, riding, flight masters, boats, zeppelins, trams, portals, hearthstone, and class teleports — and guides you in-world with a spirit waypoint, navigation pill, and minimap route line.

## Apps on iZeroth

* **Transit** (`/phone transit`) — Search any flight master, dock, portal, inn, or map pin and compare itineraries.
* **Departures** (`/phone departures`) — Live boat and zeppelin departure board (powered by [AzerothTripview](https://github.com/Topping/AzerothTripview) timings when installed).
* **Map** (`/phone map`) — Interactive pan/zoom map right on the phone.

## Requirements

* **[iZeroth](https://github.com/Topping/iZeroth)** (smartphone shell, shared media, and UI kit)
* Optional: **AzerothTripview** for live transport timings; **Questie** for quest destinations; **Polestar** (or the bundled LoadOnDemand `iZeroth_Transit_Nav*` addons) for terrain-true walking paths.

## Commands

| Command | What it does |
|---|---|
| `/transit <place>` | Plan to a flight master, dock, portal or inn by name (`inn:<name>` for inns only). When several places match, a numbered list is printed; `/transit #<n>` picks one. |
| `/transit pin` | Plan to your own world-map pin (place it before; the spirit then takes over the waypoint). |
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
npm run build:data       # rebuild Data/Graph.lua, Data/WalkNet.lua, Data/SelfTest.lua
```

Inputs and data sources are documented in `tools/SOURCES.md`. `tools/route.js` prints an itinerary from the command line.

## License

* `iZeroth_Transit` code is released under the [MIT License](LICENSE).
* Bundled LoadOnDemand terrain-routing addons (`iZeroth_Transit_Nav`, `iZeroth_Transit_Nav_EK`, `iZeroth_Transit_Nav_Kalimdor`) are repackaged from [Polestar](https://github.com/fitzforge/polestar) / Shortest Path Forever / Leffe's navigation maps and remain licensed under **GPL-3.0-or-later** (see `iZeroth_Transit_Nav/LICENSE` and `iZeroth_Transit_Nav/CREDITS.md`).
