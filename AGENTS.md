# iZeroth: Transit — Workspace Agent Rules

## 1. Thin Orchestrator & Narrow Main Context

- **Keep the orchestrator thin.** The orchestrator (high-reasoning Gemini or Claude) owns only wave scheduling, contract arbitration (`../iZeroth_Transit_Plan/06-contracts.md`), branch/merge order, wave-gate sign-off, and user escalations. Never load raw DB2 CSVs, full E2E logs, large file dumps, or multi-file explorations into the orchestrator's context.
- **Push inner loops down (no star-topology bounces).** Each work-package owner runs the full `read → implement → targeted tests + luac5.1 -p → nested review/fix → commit to branch → return summary` loop before reporting back.
- **Strict 5-line return contract.** Every worker subagent must reply to the orchestrator with only:
  1. `Status`: PASS / BLOCKED
  2. `Branch / Files`: branch name + commit hash (if worktree) and modified/created paths
  3. `Verification`: exact command(s) run + one-line verdict
  4. `Artifact`: path to any detailed log/report on disk (or `none`)
  5. `Blockers / Decisions`: `none`, or concrete items needing orchestrator/user input
- **One bounded slice per dispatch.** Delegate disjoint work packages from `../iZeroth_Transit_Plan/05-execution-breakdown.md`; never bundle unrelated subsystems or wave-boundary merges into a single worker run.

## 2. Model Tiering & Cross-Provider Dispatch

- **Orchestrator (top reasoning tier):** Wave planning, contract/conflict resolution, merge sequencing, and final gate sign-off.
- **Fast tier (`haiku` / `flash`):** Bounded mechanical work — `wago_builds` / `wago_fetch_db2` / `wago_query_db2` pulls, static JSON seeding (`tools/data/*.json`), TOC/README/license/CI hygiene, small focused unit tests.
- **Standard tier (`sonnet` / `inherit` AGY subagent + optional nested reviewer):** Self-contained feature subsystems (`Core/POI.lua`, `Core/Adapters/*`, WalkNet strip, `Core/Clock.lua`, `Core/ClockSync.lua`, flight-time learner, nav packer prototype, per-continent bakes).
- **Deep tier (`opus` / `pro` subagent — only when warranted):** Hard algorithmic or cross-cutting slices — DB2 kinematic spline verification (`tools/lib/transports.js`), `Core/NavEngine.lua` HPA* + `FindMany` Lua 5.1 memory/GC tuning, or complex E2E parity debugging.
- **Isolation & quota balancing:** Use isolated git worktrees (`claude-bridge` `workspace_mode: "worktree"` or AGY `Workspace: "branch"`/`"share"`) for all editing tasks. Check `rate_limit` via `claude_list`; when Claude 5-hour utilization ≥ 0.8 or non-allowed, shift parallel tracks to Antigravity subagents until `resets_at`.

## 3. Shared-File Lockout & Clean-Room Hygiene

- **Wave-boundary files (do not edit mid-wave across parallel workers):** `iZeroth_Transit.toc`, generated `Data/*.lua` (`Graph.lua`, `Routes.lua`, `Zones.lua`, `SelfTest.lua`), and shared integration glue in `tools/build-data.js`. Keep new offline compilers modular in `tools/lib/*.js` and `tools/nav/*`, converging only at wave joins (`WP-1/2-INT`, `WP-3E`, `WP-3F`).
- **DB2 data via `wago-tools` MCP:** Never `curl`/`wget` or ask the user to download DB2 CSVs manually; pin the exact `wowf` build `1.60.1.71309` (every `Data/*.lua` and nav pack header carries it), store CSVs in gitignored `tools/data/db2/` (or point `WOW_DB2_DIR` at them), and query large tables via `wago_query_db2`.
- **Clean-room boundary:** Zero third-party addon code or baked data dumps. Runtime interop with external addons is permitted **only** inside isolated read-only adapters under `Core/Adapters/` (`QuestiePOI.lua`, `TripviewClockSync.lua`). No third-party addon names in runtime code, TOCs or `README.md` (CI clean-room gate).
- **Standalone first (D1-B):** Transit runs without iZeroth (floating panels, own `Media/`). The only `OptionalDeps` is the first-party `iZeroth` phone; the only hard dependency is `iZeroth_Transit`, and only from the `iZeroth_Transit_Nav_*` pack TOCs (CI enforces this ACL).
- **Lua 5.1 compatibility:** All addon `.lua` files must parse cleanly with `luac5.1 -p` and preserve `WS.Nav` ownership in `Core/Main.lua` (navmesh router is `Core/NavEngine.lua` / `WS.NavEngine`).
- **Nav packs are schema 2 only:** `Core/NavEngine.lua` registers schema 2 packs (adaptive `clusterN`, span flags, off-mesh, coarse edges v2); the packer's `--schema 1` output is refused. Re-bake with `tools/nav/bake.sh` (env `WOW`, `TC_BIN`, `TRANSIT_EXTRACT_OUT`, optional `TRANSIT_ROADS`); never hardcode machine paths in `tools/` (`grep -rn '/home/' tools/` must stay empty).
- **JS oracle (D6-A):** keep `tools/lib/router.js` (+ `ground.js`, `heap.js`) in lockstep with `Core/Router.lua` / `Core/Ground.lua` - it is the differential oracle and the `Data/SelfTest.lua` generator. A Lua planner change lands with the matching JS change and a parity case in `tools/test/router.test.js`. Likewise `tools/nav/pack/cost.js` `makeProfile` mirrors NavEngine `profileOf` (parity test in `nav-pack.test.js`).

## 4. Verification Gate Discipline

- **Dev setup:** one root `package.json` + `package-lock.json` (dev dependency `fengari`); `npm ci` at the repo root. Scripts: `test` (all of `tools/test`), `test:ci` (the standalone CI list), `build:data`, `build:media`. `package.json`, `package-lock.json`, `node_modules`, `tools/` and the docs are excluded from the release by `.pkgmeta`.
- **CI jobs (`.github/workflows/ci.yml`):** `lint-lua` (TOC entries + `luac5.1 -p`), `clean-room` (names, adapter isolation, TOC dependency ACL), `node-tests-standalone` (`npm ci` + `npm run test:ci`, no iZeroth reachable), `node-tests-izeroth-integration` (hosted-phone tests next to an `iZeroth` checkout).
- **Worker inner loop (required before returning):**
  - Lua syntax check on touched files: `luac5.1 -p <touched .lua files>`
  - Targeted unit test(s): `node --test tools/test/<spec>.test.js`
- **Wave convergence only (never inside individual feature workers):**
  - Full data rebuild & test suite: `npm run build:data && npm test` (includes `tools/test/e2e/tier4-scenarios.test.js` and `tier5-adversarial.test.js`)
  - Clean-room `grep` hygiene check across runtime code, TOCs, and `README.md`.
