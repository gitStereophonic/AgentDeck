#include <cassert>
#include <cstring>
#include "../src/storage_usage.h"

using Storage::Allocation;

void check(uint8_t type, uint32_t count) {
  Allocation scan;
  assert(scan.begin(type, 128, 134217728, count, 32768));
  const uint32_t sectors = scan.remaining;
  const uint32_t perSector = type == 64 ? 4096 : 4096 / type;
  const uint32_t skip = type == 64 ? 0 : 2;
  assert(sectors == (count + skip + perSector - 1) / perSector);
  uint32_t expected = 0;

  for (uint32_t s = 0; s < sectors; ++s) {
    uint8_t data[512] = {};

    for (uint32_t i = 0; i < perSector; ++i) {
      const uint32_t entry = s * perSector + i;

      if (entry < skip || entry - skip >= count) {
        continue;
      }

      if ((entry - skip) % 3 == 0) {
        ++expected;

        if (type == 32) {
          data[i * 4 + 3] = 0xf0;
        }
      } else if (type == 64) {
        data[i / 8] |= 1 << (i % 8);
      } else {
        data[(i + 1) * (type / 8) - 1] = 1;
      }
    }

    scan.consume(data);
  }

  assert(scan.remaining == 0 && scan.sector == 128 + sectors);
  assert(scan.available == expected && scan.total() == uint64_t(count) * 32768);
  assert(scan.freeBytes() == uint64_t(expected) * 32768);
}

int main() {
  for (int type = 16; type <= 64; type *= 2) {
    for (unsigned n = 1; n < 12; ++n) {
      check(type, n);
      check(type, 4090 + n);
    }
  }

  check(64, 1953125);
  check(32, 1953125);
  Allocation scan;
  assert(!scan.begin(12, 1, 100, 1, 512));
  assert(!scan.begin(64, 1, 100, 0, 512));
  assert(!scan.begin(64, 1, 100, 1, 513));
  assert(!scan.begin(32, 999, 1000, 900, 512));
  assert(!scan.begin(64, 1, 1000, 900, 1024));
  assert(!scan.begin(32, UINT32_MAX - 1, UINT32_MAX, 2048, 512));
  assert(scan.begin(64, 1, 1000, 13, 512));
  uint8_t full[512];
  memset(full, 0xff, sizeof(full));
  scan.consume(full);
  assert(!scan.freeBytes());
  assert(scan.begin(64, 1, 1000, 13, 512));
  memset(full, 0, sizeof(full));
  scan.consume(full);
  assert(scan.freeBytes() == scan.total());

  char label[20];
  Storage::sizeLabel(label, 0);
  assert(!strcmp(label, "0 B"));
  Storage::sizeLabel(label, 8224);
  assert(!strcmp(label, "8.0 KiB"));
  Storage::sizeLabel(label, 64000000000ULL);
  assert(!strcmp(label, "59.6 GiB"));
  Storage::sizeLabel(label, 1ULL << 41);
  assert(!strcmp(label, "2.0 TiB"));
}
