// WP-5.1: standalone road-mask extractor for WoW Forever (wowf 1.60.1.x) split ADTs.
// Reads WDT MAID -> per-tile *_tex0.adt FileDataIDs straight from CASC, decodes
// MDID/MCLY/MCAL, composites layers and writes one bit-packed 256x256 road mask per tile.
// Links only against TrinityCore's prebuilt libcasc.a + zlib (read-only use). Format: see README.md.
#include <CascLib.h>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <map>
#include <set>
#include <string>
#include <vector>

typedef std::vector<uint8_t> Buf;

static bool ReadFileId(HANDLE st, uint32_t id, Buf& out)
{
    HANDLE f = nullptr;
    if (!CascOpenFile(st, CASC_FILE_DATA_ID(id), CASC_LOCALE_ALL_WOW, CASC_OPEN_BY_FILEID, &f))
        return false;
    DWORD hi = 0;
    DWORD sz = CascGetFileSize(f, &hi);
    out.assign(sz, 0);
    DWORD got = 0, total = 0;
    while (total < sz && CascReadFile(f, out.data() + total, sz - total, &got) && got)
        total += got;
    CascCloseFile(f);
    out.resize(total);
    return total == sz;
}

struct Chunk { char tag[5]; uint32_t size; size_t data; };
// Chunk tags are stored reversed on disk ("REVM" for MVER); reverse back to readable.
static bool NextChunk(const Buf& b, size_t& pos, size_t end, Chunk& c)
{
    if (pos + 8 > end) return false;
    c.tag[0] = b[pos + 3]; c.tag[1] = b[pos + 2]; c.tag[2] = b[pos + 1]; c.tag[3] = b[pos]; c.tag[4] = 0;
    memcpy(&c.size, &b[pos + 4], 4);
    c.data = pos + 8;
    if (c.data + c.size > end) return false;
    pos = c.data + c.size;
    return true;
}

static const int RES = 256;                 // samples per tile side
static const int CS = RES / 16;             // samples per chunk side

struct Layer { uint32_t tex; uint32_t flags; uint32_t ofs; };

static void DecodeAlpha(const uint8_t* mcal, size_t mcalLen, const Layer& L, size_t len, uint8_t* out)
{
    if (L.ofs >= mcalLen) { memset(out, 255, 4096); return; }
    const uint8_t* p = mcal + L.ofs;
    size_t avail = mcalLen - L.ofs;
    if (L.flags & 0x200) {              // RLE
        size_t o = 0, i = 0;
        while (o < 4096 && i < avail) {
            uint8_t cmd = p[i++];
            int n = cmd & 0x7f;
            if (cmd & 0x80) { if (i >= avail) break; uint8_t v = p[i++]; for (int k = 0; k < n && o < 4096; k++) out[o++] = v; }
            else { for (int k = 0; k < n && o < 4096 && i < avail; k++) out[o++] = p[i++]; }
        }
        while (o < 4096) out[o++] = 0;
    } else if (len >= 4096 && avail >= 4096) {   // 8-bit
        memcpy(out, p, 4096);
    } else {                                      // 4-bit, low nibble first
        for (int i = 0; i < 2048; i++) {
            uint8_t v = i < (int)avail ? p[i] : 0;
            out[i * 2] = (v & 0x0f) * 17;
            out[i * 2 + 1] = (v >> 4) * 17;
        }
        for (int r = 0; r < 64; r++) out[r * 64 + 63] = out[r * 64 + 62];
        for (int c = 0; c < 64; c++) out[63 * 64 + c] = out[62 * 64 + c];
    }
}

int main(int argc, char** argv)
{
    if (argc < 7) { fprintf(stderr, "usage: %s <wow_root> <product> <outdir> <roadtex.txt> <stats.tsv|-> <mapId>:<wdtFdid>...\n", argv[0]); return 2; }
    std::string root = argv[1], product = argv[2], outdir = argv[3], roadList = argv[4], statsPath = argv[5];
    std::set<uint32_t> roadTex;
    if (FILE* rf = fopen(roadList.c_str(), "r")) {
        char line[256];
        while (fgets(line, sizeof line, rf)) { if (line[0] == '#') continue; unsigned v; if (sscanf(line, "%u", &v) == 1) roadTex.insert(v); }
        fclose(rf);
    }
    std::string dataDir = root + "/Data";
    CASC_OPEN_STORAGE_ARGS args = {};
    args.Size = sizeof(args);
    args.szLocalPath = dataDir.c_str();
    args.szCodeName = product.c_str();
    args.dwLocaleMask = CASC_LOCALE_ALL_WOW;
    HANDLE st = nullptr;
    if (!CascOpenStorageEx(nullptr, &args, false, &st)) { fprintf(stderr, "CascOpenStorageEx failed: %u\n", GetCascError()); return 1; }

    std::map<uint32_t, std::pair<uint64_t, uint64_t>> stats; // fdid -> (layer uses, dominant samples)
    for (int a = 6; a < argc; a++) {
        unsigned mapId, wdtId;
        if (sscanf(argv[a], "%u:%u", &mapId, &wdtId) != 2) continue;
        Buf wdt;
        if (!ReadFileId(st, wdtId, wdt)) { fprintf(stderr, "map %u: cannot read WDT %u\n", mapId, wdtId); continue; }
        std::vector<uint32_t> tex0(64 * 64, 0);
        { size_t pos = 0; Chunk c;
          while (NextChunk(wdt, pos, wdt.size(), c))
              if (!strcmp(c.tag, "MAID")) for (int i = 0; i < 4096; i++) memcpy(&tex0[i], &wdt[c.data + i * 32 + 12], 4); }
        int tiles = 0, roadTiles = 0;
        for (int row = 0; row < 64; row++) for (int col = 0; col < 64; col++) {
            uint32_t id = tex0[row * 64 + col];
            if (!id) continue;
            Buf adt;
            if (!ReadFileId(st, id, adt)) continue;
            std::vector<uint32_t> texIds; std::vector<std::pair<size_t, uint32_t>> mcnks;
            { size_t pos = 0; Chunk c;
              while (NextChunk(adt, pos, adt.size(), c)) {
                  if (!strcmp(c.tag, "MDID")) { texIds.resize(c.size / 4); memcpy(texIds.data(), &adt[c.data], texIds.size() * 4); }
                  else if (!strcmp(c.tag, "MCNK")) mcnks.push_back({c.data, c.size});
              } }
            if (mcnks.size() != 256 || texIds.empty()) continue;
            tiles++;
            std::vector<uint8_t> bits(RES * RES / 8, 0);
            uint32_t count = 0;
            for (int ci = 0; ci < 256; ci++) {
                size_t pos = mcnks[ci].first, end = pos + mcnks[ci].second;
                std::vector<Layer> layers; const uint8_t* mcal = nullptr; size_t mcalLen = 0;
                Chunk c;
                while (NextChunk(adt, pos, end, c)) {
                    if (!strcmp(c.tag, "MCLY")) { layers.resize(c.size / 16); for (size_t i = 0; i < layers.size(); i++) { uint32_t v[4]; memcpy(v, &adt[c.data + i * 16], 16); layers[i] = {v[0], v[1], v[2]}; } }
                    else if (!strcmp(c.tag, "MCAL")) { mcal = &adt[c.data]; mcalLen = c.size; }
                }
                if (layers.empty()) continue;
                int n = (int)layers.size();
                std::vector<uint8_t> alpha(n * 4096, 255);
                for (int l = 1; l < n; l++) {
                    if (!(layers[l].flags & 0x100) || !mcal) continue;
                    size_t nxt = mcalLen;
                    for (int m = l + 1; m < n; m++) if ((layers[m].flags & 0x100) && layers[m].ofs > layers[l].ofs) { nxt = layers[m].ofs; break; }
                    DecodeAlpha(mcal, mcalLen, layers[l], nxt - layers[l].ofs, &alpha[l * 4096]);
                }
                std::vector<bool> isRoad(n);
                bool any = false;
                for (int l = 0; l < n; l++) {
                    uint32_t fd = layers[l].tex < texIds.size() ? texIds[layers[l].tex] : 0;
                    isRoad[l] = roadTex.count(fd) > 0; any |= isRoad[l];
                    stats[fd].first++;
                }
                int chunkRow = ci / 16, chunkCol = ci % 16;
                const int k = 64 / CS;
                std::vector<double> wsum(n);
                for (int sy = 0; sy < CS; sy++) for (int sx = 0; sx < CS; sx++) {
                    std::fill(wsum.begin(), wsum.end(), 0.0);
                    for (int dy = 0; dy < k; dy++) for (int dx = 0; dx < k; dx++) {
                        int idx = (sy * k + dy) * 64 + (sx * k + dx);
                        double rem = 1.0;
                        for (int l = n - 1; l >= 0; l--) { double al = l == 0 ? 1.0 : alpha[l * 4096 + idx] / 255.0; wsum[l] += rem * al; rem *= (1.0 - al); }
                    }
                    double roadW = 0, domW = 0; int dom = -1;
                    for (int l = 0; l < n; l++) { wsum[l] /= (k * k); if (isRoad[l]) roadW += wsum[l]; if (wsum[l] > domW) { domW = wsum[l]; dom = l; } }
                    if (any && roadW >= 0.5) {
                        int r = chunkRow * CS + sy, cc = chunkCol * CS + sx;
                        bits[(r * RES + cc) >> 3] |= 1 << ((r * RES + cc) & 7); count++;
                    }
                    if (dom >= 0) { uint32_t fd = layers[dom].tex < texIds.size() ? texIds[layers[dom].tex] : 0; stats[fd].second++; }
                }
            }
            if (count) roadTiles++;
            char fn[512]; snprintf(fn, sizeof fn, "%s/%04u_%d_%d.road", outdir.c_str(), mapId, row, col);
            if (count) {
                if (FILE* f = fopen(fn, "wb")) {
                    uint8_t hdr[24] = {'R', 'O', 'A', 'D'};
                    uint16_t ver = 1, res = RES; int16_t tx = row, ty = col; uint32_t m = mapId;
                    memcpy(hdr + 4, &ver, 2); memcpy(hdr + 6, &res, 2); memcpy(hdr + 8, &tx, 2); memcpy(hdr + 10, &ty, 2);
                    memcpy(hdr + 12, &m, 4); memcpy(hdr + 16, &count, 4);
                    fwrite(hdr, 1, 24, f); fwrite(bits.data(), 1, bits.size(), f); fclose(f);
                }
            }
        }
        printf("map %u: %d tex0 tiles, %d with road samples\n", mapId, tiles, roadTiles);
    }
    if (statsPath != "-") if (FILE* f = fopen(statsPath.c_str(), "w")) {
        fprintf(f, "# fdid\tlayer_uses\tdominant_samples\n");
        for (auto& kv : stats) fprintf(f, "%u\t%llu\t%llu\n", kv.first, (unsigned long long)kv.second.first, (unsigned long long)kv.second.second);
        fclose(f);
    }
    CascCloseStorage(st);
    return 0;
}
