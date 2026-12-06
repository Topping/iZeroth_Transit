#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="${OUT:-/home/nikolai/dev/trinity-extract-out}"
mkdir -p "$OUT/roads"
"${BIN:-/home/nikolai/dev/trinity-tools/bin}/roads_extractor" "${WOW:-/mnt/f/blizzard/World of Warcraft}" wowf "$OUT/roads" \
  "$HERE/roadtex.txt" "$OUT/roads-texture-stats.tsv" 0:775971 1:782779 2991:7198644
