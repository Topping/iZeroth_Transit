#!/usr/bin/env bash
# tools/nav/bake.sh - reproducible nav bake: WoW client -> TrinityCore extract -> .mmtile -> the three shipped
# LoadOnDemand nav sub-addons (iZeroth_Transit_Nav_EK / _Kalimdor / _Zephras, schema 2).
#
#   WOW=<client dir> TC_BIN=<TrinityCore tools bin> TRANSIT_EXTRACT_OUT=<scratch dir> tools/nav/bake.sh [stage...]
#
# Required env (no defaults - nothing here knows your machine):
#   WOW                  WoW Forever client directory (CASC; product wowf 1.60.1.71309)
#   TC_BIN               directory with mapextractor, vmap4extractor, vmap4assembler, mmaps_generator
#                        (TrinityCore master 358d514239ff + tools/nav/extract/trinitycore-wowf.patch) and
#                        roads_extractor (tools/nav/extract/roads/build.sh)
#   TRANSIT_EXTRACT_OUT  scratch output root (maps/, vmaps/, mmaps/, roads/, logs, stats). Outside the repo; never commit it.
# Optional env:
#   TRANSIT_ROADS        road tiles (default $TRANSIT_EXTRACT_OUT/roads)
#   TC_SRC               TrinityCore checkout: when set, the patch is verified as applied (git apply --check -R)
#   WOW_DB2_DIR          wago.tools DB2 CSVs for Map.csv (default tools/data/db2)
#   PRODUCT (wowf)  MAX_ANGLE (50, extract/config.json)  JOBS (nproc)  NODE (node)  FORCE=1 (redo finished stages)
#   MAPS ("0 1 2991")    maps to mesh and pack
#
# Stages (default: all, in order): check extract vmaps roads mmaps pack
#   check    tools present, patch applied (TC_SRC), env sane
#   extract  mapextractor (all maps, < 1 min)                       -> maps/ dbc/
#   vmaps    vmap4extractor + vmap4assembler                        -> Buildings/ vmaps/
#   roads    roads_extractor via extract/roads/run.sh                -> $TRANSIT_ROADS/*.road
#   mmaps    mmaps_generator per map, all tiles                      -> mmaps/<map4>_<x>_<y>.mmtile
#   pack     tools/nav/pack/pack.js --schema 2 --preset continent --addon-dir <repo>/<pack> -> Map<id>.lua, Regions_*.lua, .toc
# Finished stages are skipped when their outputs exist (FORCE=1 redoes them). Then: node tools/nav/hub-matrix.js
# and npm run build:data refresh the terrain-true hub walk matrix in Data/Graph.lua.
set -euo pipefail

: "${WOW:?set WOW to the WoW client directory}"
: "${TC_BIN:?set TC_BIN to the TrinityCore tools bin directory}"
: "${TRANSIT_EXTRACT_OUT:?set TRANSIT_EXTRACT_OUT to a scratch output directory outside the repo}"
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
OUT="$TRANSIT_EXTRACT_OUT"
export TRANSIT_EXTRACT_OUT
export TRANSIT_ROADS="${TRANSIT_ROADS:-$OUT/roads}"
PRODUCT="${PRODUCT:-wowf}"
MAX_ANGLE="${MAX_ANGLE:-50}"
JOBS="${JOBS:-$(nproc 2>/dev/null || echo 4)}"
NODE="${NODE:-node}"
MAPS="${MAPS:-0 1 2991}"
FORCE="${FORCE:-0}"
PATCH="$HERE/extract/trinitycore-wowf.patch"
STAGES=("$@")
[ "${#STAGES[@]}" -gt 0 ] || STAGES=(check extract vmaps roads mmaps pack)

log() { printf '[bake %s] %s\n' "$(date +%H:%M:%S)" "$*"; }
die() { printf 'bake.sh: %s\n' "$*" >&2; exit 1; }
done_or_force() { [ "$FORCE" != 1 ] && [ -e "$1" ]; }
case "$OUT" in "$REPO"|"$REPO"/*) die "TRANSIT_EXTRACT_OUT must be outside the repository ($REPO)";; esac

stage_check() {
  [ -d "$WOW" ] || die "WOW=$WOW is not a directory"
  for t in mapextractor vmap4extractor vmap4assembler mmaps_generator roads_extractor; do
    [ -x "$TC_BIN/$t" ] || die "$TC_BIN/$t missing (build TrinityCore tools with $PATCH; roads_extractor: extract/roads/build.sh)"
  done
  if [ -n "${TC_SRC:-}" ]; then
    git -C "$TC_SRC" apply --check -R "$PATCH" 2>/dev/null || die "$PATCH is not applied in TC_SRC=$TC_SRC (git -C \"\$TC_SRC\" apply $PATCH, then rebuild the tools)"
    log "patch applied in $TC_SRC"
  else
    log "TC_SRC not set: cannot verify that $TC_BIN was built with $(basename "$PATCH")"
  fi
  command -v "$NODE" >/dev/null || die "node not found (NODE=$NODE)"
  mkdir -p "$OUT"
}

stage_extract() {
  if done_or_force "$OUT/maps/0000.tilelist"; then log "extract: done (maps/0000.tilelist)"; return; fi
  log "extract: mapextractor (all maps)"
  (cd "$OUT" && "$TC_BIN/mapextractor" -i "$WOW" -o "$OUT" -p "$PRODUCT" -e 3 </dev/null > mapextractor.log 2>&1)
}

stage_vmaps() {
  if done_or_force "$OUT/vmaps/0000.vmtree"; then log "vmaps: done (vmaps/0000.vmtree)"; return; fi
  log "vmaps: vmap4extractor + vmap4assembler"
  mkdir -p "$OUT/Buildings" "$OUT/vmaps"
  (cd "$OUT" && "$TC_BIN/vmap4extractor" -d "$WOW" -p "$PRODUCT" -s </dev/null > vmap4extractor.log 2>&1)
  (cd "$OUT" && "$TC_BIN/vmap4assembler" Buildings vmaps </dev/null > vmap4assembler.log 2>&1)
}

stage_roads() {
  if done_or_force "$OUT/roads-texture-stats.tsv"; then log "roads: done ($TRANSIT_ROADS)"; return; fi
  log "roads: roads_extractor -> $TRANSIT_ROADS"
  WOW="$WOW" TC_BIN="$TC_BIN" MAPS="$MAPS" PRODUCT="$PRODUCT" "$HERE/extract/roads/run.sh"
}

stage_mmaps() {
  mkdir -p "$OUT/mmaps"
  for m in $MAPS; do
    local m4; m4="$(printf '%04d' "$m")"
    if [ "$FORCE" != 1 ] && compgen -G "$OUT/mmaps/${m4}_*.mmtile" >/dev/null; then log "mmaps: map $m done"; continue; fi
    log "mmaps: map $m (all tiles, $JOBS threads)"
    (cd "$OUT" && "$TC_BIN/mmaps_generator" "$m" --maxAngle "$MAX_ANGLE" --threads "$JOBS" --input "$OUT" --output "$OUT" --silent \
      </dev/null > "mmaps-$m.log" 2>&1)
  done
}

stage_pack() {
  [ -d "$TRANSIT_ROADS" ] || die "road tiles $TRANSIT_ROADS missing (run the roads stage)"
  for m in $MAPS; do
    local name
    name="$("$NODE" -e "const s = require('$REPO/tools/nav/pack/pack.js').SHIPPED[$m]; if (!s) process.exit(1); console.log(s.addonName)")" \
      || die "map $m has no shipped nav pack (pack.js SHIPPED)"
    log "pack: map $m -> $name"
    "$NODE" --max-old-space-size=4096 "$REPO/tools/nav/pack/pack.js" --mmaps "$OUT/mmaps" --map "$m" --schema 2 --preset continent \
      --roads "$TRANSIT_ROADS" --zones "$REPO/tools/data/nav-zones.json" \
      --addon-dir "$REPO/$name" --addon-name "$name" --stats "$OUT/bake-$m-stats.json" > "$OUT/pack-$m.log"
    if command -v luac5.1 >/dev/null; then for f in "$REPO/$name"/*.lua; do luac5.1 -p "$f"; done; fi
  done
  log "pack: done. Next: $NODE tools/nav/hub-matrix.js && npm run build:data"
}

for s in "${STAGES[@]}"; do
  case "$s" in
    check|extract|vmaps|roads|mmaps|pack) "stage_$s" ;;
    *) die "unknown stage '$s' (check extract vmaps roads mmaps pack)" ;;
  esac
done
