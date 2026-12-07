#!/usr/bin/env bash
# WP-5.1: extract the .road masks of maps 0, 1 and 2991 from the client's CASC (tools/nav/bake.sh runs this).
#   env: WOW (client dir), TC_BIN (dir with roads_extractor, see build.sh),
#        TRANSIT_EXTRACT_OUT (output root; masks go to $TRANSIT_ROADS, default $TRANSIT_EXTRACT_OUT/roads),
#        WOW_DB2_DIR (wago.tools CSVs; default tools/data/db2) for the WDT FileDataIDs (Map.csv WdtFileDataID),
#        PRODUCT (default wowf), MAPS (default "0 1 2991").
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
: "${WOW:?set WOW to the WoW client directory}"
: "${TC_BIN:?set TC_BIN to the directory holding roads_extractor (build.sh)}"
: "${TRANSIT_EXTRACT_OUT:?set TRANSIT_EXTRACT_OUT to the extract output root}"
ROADS="${TRANSIT_ROADS:-$TRANSIT_EXTRACT_OUT/roads}"
DB2="${WOW_DB2_DIR:-$HERE/../../../data/db2}"
MAPS="${MAPS:-0 1 2991}"
[ -f "$DB2/Map.csv" ] || { echo "run.sh: $DB2/Map.csv missing (set WOW_DB2_DIR or fetch Map from wago.tools)" >&2; exit 1; }
# "map:wdtFileDataID" for every requested map, straight from Map.csv
wdts="$(python3 -I - "$DB2/Map.csv" $MAPS <<'PY'
import csv, sys
want = sys.argv[2:]
rows = {r['ID']: r['WdtFileDataID'] for r in csv.DictReader(open(sys.argv[1], newline=''))}
missing = [m for m in want if not rows.get(m) or rows[m] == '0']
if missing: sys.exit('run.sh: no WdtFileDataID in Map.csv for map(s) ' + ' '.join(missing))
print(' '.join('%s:%s' % (m, rows[m]) for m in want))
PY
)"
mkdir -p "$ROADS"
# shellcheck disable=SC2086
"$TC_BIN/roads_extractor" "$WOW" "${PRODUCT:-wowf}" "$ROADS" \
  "$HERE/roadtex.txt" "$TRANSIT_EXTRACT_OUT/roads-texture-stats.tsv" $wdts
