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
- **DB2 data via `wago-tools` MCP:** Never `curl`/`wget` or ask the user to download DB2 CSVs manually; pin an exact `wowf` `1.60.1.*` build, store CSVs in gitignored `tools/data/db2/`, and query large tables via `wago_query_db2`.
- **Clean-room boundary:** Zero third-party addon code or baked data dumps. Runtime interop with external addons is permitted **only** inside isolated read-only adapters under `Core/Adapters/` (`QuestiePOI.lua`, `TripviewClockSync.lua`), with zero `OptionalDeps`.
- **Lua 5.1 compatibility:** All addon `.lua` files must parse cleanly with `luac5.1 -p` and preserve `WS.Nav` ownership in `Core/Main.lua` (navmesh router is `Core/NavEngine.lua` / `WS.NavEngine`).

## 4. Verification Gate Discipline

- **Worker inner loop (required before returning):**
  - Lua syntax check on touched files: `luac5.1 -p <touched .lua files>`
  - Targeted unit test(s): `node --test tools/test/<spec>.test.js`
- **Wave convergence only (never inside individual feature workers):**
  - Full data rebuild & test suite: `npm run build:data && npm test` (includes `tools/test/e2e/tier1..5`)
  - Clean-room `grep` hygiene check across runtime code, TOCs, and `README.md`.
