#!/usr/bin/env bash
# Builds roads_extractor against TrinityCore's prebuilt libcasc.a (read-only use).
#   env: TC_SRC (TrinityCore checkout with a build/ tree), TC_BIN (install dir for the binary)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
: "${TC_SRC:?set TC_SRC to the TrinityCore source checkout (with build/dep/CascLib/libcasc.a)}"
: "${TC_BIN:?set TC_BIN to the directory to install roads_extractor into}"
mkdir -p "$TC_BIN"
g++ -std=c++17 -O2 -Wall -o "$TC_BIN/roads_extractor" "$HERE/roads_extractor.cpp" \
  -I"$TC_SRC/dep/CascLib/src" "$TC_SRC/build/dep/CascLib/libcasc.a" -lz -lpthread
echo "built $TC_BIN/roads_extractor"
