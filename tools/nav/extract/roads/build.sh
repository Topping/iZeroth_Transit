#!/usr/bin/env bash
# Builds roads_extractor against TrinityCore's prebuilt libcasc.a (read-only use).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
TC="${TC:-/home/nikolai/dev/TrinityCore}"
OUT="${OUT_BIN:-/home/nikolai/dev/trinity-tools/bin}"
mkdir -p "$OUT"
g++ -std=c++17 -O2 -Wall -o "$OUT/roads_extractor" "$HERE/roads_extractor.cpp" \
  -I"$TC/dep/CascLib/src" "$TC/build/dep/CascLib/libcasc.a" -lz -lpthread
echo "built $OUT/roads_extractor"
