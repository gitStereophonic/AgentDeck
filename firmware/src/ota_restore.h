#pragma once

#include <stdint.h>
#include <string.h>
#include "ota_utility.h"

namespace Ota {
struct RestoreBuild {
  uint32_t version, size;
  uint8_t hash[32];
  char date[11];
};

struct RestoreCatalog {
  static constexpr uint32_t perPage = 8;
  static constexpr uint32_t firstSafeBuild = 26;
  static constexpr uint32_t firstCompactBuild = 42;
  static constexpr uint32_t confirmMs = 30000;
  static constexpr size_t capacity = 16 + perPage * 50;
  RestoreBuild rows[perPage];
  uint32_t total = 0, selected = 0, opened = 0;

  const RestoreBuild& current() const {
    return rows[selected % perPage];
  }

  bool expired(uint32_t now) const {
    return now - opened >= confirmMs;
  }

  static uint32_t number(const uint8_t* bytes) {
    uint32_t value;
    memcpy(&value, bytes, 4);

    return value;
  }

  bool load(const uint8_t* bytes, size_t length, uint32_t running, uint32_t index, size_t slot) {
    total = 0;
    selected = 0;
    const uint32_t page = index / perPage;

    if (length < 16 || memcmp(bytes, "ADR1", 4) || number(bytes + 4) != running ||
        number(bytes + 8) != page || running <= firstSafeBuild || running > 999999999) {
      return false;
    }

    const uint32_t count = number(bytes + 12);
    const uint32_t first = running < Cycle::firstBuild ? firstSafeBuild : firstCompactBuild;

    if (count > running - first || (index && index >= count)) {
      return false;
    }

    const uint32_t left = count - page * perPage;
    const uint32_t n = left < perPage ? left : perPage;

    if (length != 16 + n * 50) {
      return false;
    }

    uint32_t previous = running;

    for (uint32_t i = 0; i < n; i++) {
      const uint8_t* in = bytes + 16 + i * 50;
      RestoreBuild& row = rows[i];
      row.version = number(in);
      row.size = number(in + 4);

      if (row.version < first || row.version >= previous ||
          row.size < 65536 || row.size > slot || row.size % 16) {
        return false;
      }

      previous = row.version;
      memcpy(row.hash, in + 8, sizeof(row.hash));
      memcpy(row.date, in + 40, 10);
      row.date[10] = 0;

      for (int k = 0; k < 10; k++) {
        const char c = row.date[k];

        if ((k == 4 || k == 7) ? c != '-' : (c < '0' || c > '9')) {
          return false;
        }
      }
    }

    total = count;
    selected = index;

    return true;
  }
};

// Drain a pending check even if the Mac disconnects, without reviving the preview on reconnect
struct CopyReview {
  enum class Result { Waiting, Offline, NeedBackup, Update, Restore };
  bool pending = false, restore = false, offline = false;

  template<class Worker>
  bool begin(Worker& worker, const Cycle::Manifest& image, const uint8_t* card, bool fromArchive) {
    if (pending || !worker.submit(image, card)) {
      return false;
    }

    pending = true;
    restore = fromArchive;
    offline = false;

    return true;
  }

  template<class Worker>
  Result poll(Worker& worker, uint8_t* card, bool linked) {
    offline = offline || !linked;
    Cycle::Copy copy;

    if (!pending || !worker.take(copy, card)) {
      return Result::Waiting;
    }

    pending = false;

    if (offline) {
      return Result::Offline;
    }

    if (copy != Cycle::Copy::Verified) {
      return Result::NeedBackup;
    }

    return restore ? Result::Restore : Result::Update;
  }
};

inline size_t firmwareRequest(uint8_t (&bytes)[41], uint32_t running, uint32_t wanted, const RestoreBuild* restore) {
  bytes[0] = restore ? 38 : 8;
  memcpy(bytes + 1, &running, 4);
  memcpy(bytes + 5, &wanted, 4);

  if (restore) {
    memcpy(bytes + 9, restore->hash, 32);
  }

  return restore ? 41 : 9;
}

// Called only after the signature over the selected manifest has been verified
inline bool acceptsImage(const uint8_t* header, uint32_t running, uint32_t wanted, size_t slot,
                         const RestoreBuild* restore) {
  const uint32_t version = RestoreCatalog::number(header + 4);
  const uint32_t size = RestoreCatalog::number(header + 8);

  if (version != wanted || size < 65536 || size > slot || size % 16) {
    return false;
  }

  if (!restore) {
    return version > running;
  }

  return version >= RestoreCatalog::firstSafeBuild &&
         (running < Cycle::firstBuild || version >= RestoreCatalog::firstCompactBuild) &&
         version < running && version == restore->version &&
         size == restore->size && !memcmp(header + 12, restore->hash, 32);
}
}
