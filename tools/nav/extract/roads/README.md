# WP-5.1: CASC ADT road-mask extractor (wowf 1.60.1.71309)

Reads the split-ADT texture files (`*_tex0.adt`) of Maps 0, 1, 2991 straight from CASC and writes one bit-packed road mask per tile to `$TRANSIT_ROADS` (default `$TRANSIT_EXTRACT_OUT/roads/`; outside git, never commit `.road` files).

## Usage
```
TC_SRC=<TrinityCore> TC_BIN=<bin> ./build.sh        # -> $TC_BIN/roads_extractor (links TrinityCore's prebuilt libcasc.a read-only)
WOW=<client> TC_BIN=<bin> TRANSIT_EXTRACT_OUT=<dir> ./run.sh   # maps 0, 1, 2991 (+ texture stats); WDT ids from Map.csv
python3 -I probe-roads.py [--roads DIR]           # spot checks -> wp51-roads-report.txt next to the roads dir
```

## How it works
- WDT FileDataIDs read by `run.sh` from `Map.csv` (`WdtFileDataID`; build 71309: 0 -> 775971, 1 -> 782779, 2991 -> 7198644; `WOW_DB2_DIR` or `tools/data/db2`). The WDT `MAID` chunk (32 bytes/tile) holds the `tex0` FileDataID at +12.
- `tex0.adt` has `MDID` (diffuse FileDataIDs; not `MTEX` strings) and 256 `MCNK` containing `MCLY` (16-byte layers: textureId, flags, alphaOfs, effectId) and `MCAL`. Alpha: flag `0x200` = RLE, else 8-bit (layer span >= 4096) or 4-bit low-nibble-first. Layer 0 is opaque.
- FileDataIDs in `MDID` point at the `_s` file of each texture pair. Names come from `wago_search_files`; `roadtex.txt` lists the road/cobblestone IDs (ID + name). Edit it to change what counts as road (then re-run).
- Compositing: layer weight = alpha_l * prod_{j>l}(1 - alpha_j); a 256x256 sample (4x4 alpha texels) is road when summed road weight >= 0.5.
- Known limitation: only textures *named* road/cobblestone count. Zones whose roads are plain dirt textures (e.g. Redridge, much of Westfall) show no road.

## Output format `<map4>_<tx>_<ty>.road` (little endian), only written for tiles with >=1 road sample
Tile indices match mmtile: `tx = floor(32 - worldX/533.3333)`, `ty = floor(32 - worldY/533.3333)` (worldX north, worldY west; WDT row = tx, col = ty).

| offset | type | field |
|---|---|---|
| 0 | char[4] | `ROAD` |
| 4 | u16 | version = 1 |
| 6 | u16 | res = 256 (samples per side, 2.083 yd each) |
| 8 | i16 | tx |
| 10 | i16 | ty |
| 12 | u32 | mapId |
| 16 | u32 | number of road samples |
| 20 | u32 | reserved (0) |
| 24 | u8[8192] | bitmap, row-major, bit `i = r*256 + c` is `(data[i>>3] >> (i&7)) & 1` |

Sample lookup: `r = floor(((32-tx)*533.3333 - worldX) / (533.3333/256))`, `c = floor(((32-ty)*533.3333 - worldY) / (533.3333/256))`. Row 0 is the north edge, column 0 the west edge. Missing file = no road in tile.
