#pragma once

#include <stdint.h>
#include <stdio.h>

namespace Storage {
struct ScanInfo {
  uint32_t mount, started, ended, sectors, read;
  bool failed, done, cached;

  bool running() const {
    return mount && !done && !failed;
  }

  bool due(uint32_t current, bool visible, bool requested, uint32_t now) const {
    if (!visible || !current) {
      return false;
    }

    return current != mount || (!running() && (requested || (done && now - ended >= 60000u)));
  }

  unsigned percent() const {
    return sectors ? unsigned(uint64_t(read) * 100 / sectors) : 0;
  }

  uint32_t elapsed(uint32_t now) const {
    return (running() ? now : ended) - started;
  }
};

inline void sizeLabel(char (&out)[20], uint64_t bytes) {
  const char* units[] = {"B", "KiB", "MiB", "GiB", "TiB"};
  uint64_t scale = 1;
  int unit = 0;

  while (unit < 4 && bytes >= scale * 1024) {
    scale *= 1024;
    ++unit;
  }

  if (!unit) {
    snprintf(out, sizeof(out), "%u B", unsigned(bytes));

    return;
  }

  const unsigned tenths = unsigned(bytes * 10 / scale);
  snprintf(out, sizeof(out), "%u.%u %s", tenths / 10, tenths % 10, units[unit]);
}

// Read the same allocation regions as SdFat 2.3.1, yielding between batches
struct Allocation {
  uint32_t sector, remaining, clusters, available = 0, clusterBytes;
  uint8_t type;
  bool first = true;

  template<class Card>
  bool begin(Card& card) {
    const auto fs = card.fatType();
    const auto firstSector = fs == 64 ? card.dataStartSector() : card.fatStartSector();
    // SdFat's FAT byte count is 16-bit, so a 128-sector cluster would wrap to zero
    const uint64_t bytes = uint64_t(card.sectorsPerCluster()) * 512;

    return bytes <= UINT32_MAX &&
           begin(fs, firstSector, card.card()->sectorCount(), card.clusterCount(), uint32_t(bytes));
  }

  bool begin(uint8_t fs, uint32_t start, uint32_t sectors, uint32_t count, uint32_t bytes) {
    if ((fs != 16 && fs != 32 && fs != 64) || !start || !count || bytes < 512 ||
        (bytes & (bytes - 1)) || uint64_t(count) * (bytes / 512) > sectors) {
      return false;
    }

    type = fs;
    sector = start;
    clusterBytes = bytes;
    clusters = count;
    first = true;
    available = 0;
    const uint64_t entries = fs == 64 ? count : uint64_t(count) + 2;
    const unsigned perSector = fs == 64 ? 4096 : 4096 / fs;
    remaining = (entries + perSector - 1) / perSector;

    return start < sectors && remaining <= sectors - start;
  }

  uint64_t total() const { return uint64_t(clusters) * clusterBytes; }
  uint64_t freeBytes() const { return uint64_t(available) * clusterBytes; }

  void consume(const uint8_t* data) {
    if (type == 64) {
      const unsigned tail = clusters % 4096;
      const unsigned bits = remaining == 1 && tail ? tail : 4096;

      for (unsigned i = 0; i < bits / 8; ++i) {
        available += 8 - __builtin_popcount(data[i]);
      }

      for (unsigned bit = bits / 8 * 8; bit < bits; ++bit) {
        available += !(data[bit / 8] & (1U << (bit % 8)));
      }
    } else {
      // Skip the two reserved entries, high FAT32 bits and sector padding
      const unsigned width = type / 8;
      const unsigned tail = (uint64_t(clusters) + 2) % (512 / width);
      const unsigned end = remaining == 1 && tail ? tail * width : 512;

      for (unsigned i = first ? width * 2 : 0; i < end; i += width) {
        available += !data[i] && !data[i + 1] && (width == 2 || (!data[i + 2] && !(data[i + 3] & 15)));
      }
    }

    first = false;
    ++sector;
    --remaining;
  }
};
}
