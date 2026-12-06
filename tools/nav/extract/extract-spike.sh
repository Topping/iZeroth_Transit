#!/usr/bin/env bash
# WP-3A reproducible spike extraction (TrinityCore tools vs WoW Forever `wowf` 1.60.1.71309).
# Binary artifacts go OUTSIDE the repo ($OUT). Never commit them.
# Prereq: TrinityCore tools rebuilt with trinitycore-wowf-mapdb2.patch applied, installed to $TC_BIN.
set -euo pipefail
WOW="${WOW:-/mnt/f/blizzard/World of Warcraft}"
OUT="${OUT:-/home/nikolai/dev/trinity-extract-out}"
TC_BIN="${TC_BIN:-/home/nikolai/dev/trinity-tools/bin}"
PRODUCT="${PRODUCT:-wowf}"
MAX_ANGLE="${MAX_ANGLE:-50}"       # config.json: maxSlopeDeg
JOBS="${JOBS:-12}"
HERE="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$OUT"/{maps,vmaps,mmaps,Buildings} && cd "$OUT"

if [ ! -f maps/0000.tilelist ]; then       # mapextractor has no map filter; all 76 maps take <1 min
  "$TC_BIN/mapextractor" -i "$WOW" -o "$OUT" -p "$PRODUCT" -e 3 </dev/null > mapextractor.log 2>&1
fi
if [ ! -d Buildings ] || [ -z "$(ls -A Buildings)" ]; then
  "$TC_BIN/vmap4extractor" -d "$WOW" -p "$PRODUCT" -s </dev/null > vmap4extractor.log 2>&1
fi
[ -f vmaps/0000.vmtree ] || "$TC_BIN/vmap4assembler" Buildings vmaps </dev/null > vmap4assembler.log 2>&1

gen() { "$TC_BIN/mmaps_generator" "$@" --maxAngle "$MAX_ANGLE" --input "$OUT" --output "$OUT" --silent </dev/null >> mmaps_generator.log 2>&1; }
export -f gen; export TC_BIN MAX_ANGLE OUT

# Map 0: tile x = floor(32 - worldX/533.3333), y = floor(32 - worldY/533.3333)
#   Stormwind (-8868,673) -> 48,30 ; Goldshire (-9464,62) -> 49,31. Spike block x 47..50, y 30..32.
for x in 47 48 49 50; do for y in 30 31 32; do echo "0 --tile $x,$y"; done; done \
  | xargs -P "$JOBS" -I{} bash -c 'gen {}'
# Map 2991 (Zephras Isle): all tiles (map id explicit => bypasses junk-map filter)
gen 2991
ls mmaps | wc -l
