#pragma once

#include "ota_utility.h"

namespace Ota {
namespace Cycle {
enum class BackupResult {
  Error, Present, Conflict, Temporary, NoSpace, Offer, WriteFailed, VerifyFailed, Saved
};

struct BackupTicket {
  Manifest image = {};
  uint32_t generation = 0, mount = 0, opened = 0;
  uint8_t card[cardBytes] = {};
  uint64_t freeBytes = 0;

  bool current(uint32_t now, uint32_t mounted) const {
    const uint8_t empty[cardBytes] = {};

    return mount && mount == mounted && memcmp(card, empty, sizeof(card)) && now - opened < 60000;
  }

  bool matches(const Manifest& nextImage, uint32_t revision) const {
    return generation == revision && image.length && image.length <= sizeof(image.bytes) &&
           image.length == nextImage.length &&
           !memcmp(image.bytes, nextImage.bytes, image.length);
  }
};

inline bool backupSource(const Contents& slot, const Manifest& image, Verify verify) {
  return !slot.build && image.valid(Kind::Utility, verify) && slot.matches(image);
}

// A failed read is not evidence of an absent path. Require a clean directory scan
template<class Store, class Hash>
BackupResult backupFile(const Manifest& image, Store& store, Hash& hash, uint8_t* block,
                        size_t capacity, uint64_t& freeBytes, bool save) {
  using Result = BackupResult;
  freeBytes = 0;

  if (!capacity || !store.sameCard()) {
    return Result::Error;
  }

  const auto copy = checkCopy(image, store, hash, block, capacity);

  if (copy != Copy::Missing) {
    return copy == Copy::Verified ? Result::Present : Result::Conflict;
  }

  if (!store.failedOpen) {
    return Result::Error;
  }

  const auto path = store.inspect(image.name());

  if (path != Result::Offer) {
    return path;
  }

  uint32_t cluster = 0;

  if (!store.space(freeBytes, cluster) || !cluster || !store.sameCard()) {
    return Result::Error;
  }

  // Allow for directory allocation and growth while both names exist
  if (freeBytes / cluster < (uint64_t(image.size()) + cluster - 1) / cluster + 2) {
    return Result::NoSpace;
  }

  if (!save) {
    return Result::Offer;
  }

  if (!store.create()) {
    return Result::WriteFailed;
  }

  bool ok = true;

  for (size_t pos = 0; pos < image.size(); pos += capacity) {
    const size_t left = image.size() - pos;
    const size_t n = left < capacity ? left : capacity;

    if (!store.sameCard() || !store.copyBlock(pos, block, n)) {
      ok = false;
      break;
    }
  }

  if (!store.sameCard() || !store.close() || !ok) {
    return Result::WriteFailed;
  }

  if (checkCopy(image, store, hash, block, capacity) != Copy::Verified) {
    return Result::VerifyFailed;
  }

  if (!store.sameCard() || !store.publish(image.name())) {
    return Result::WriteFailed;
  }

  return checkCopy(image, store, hash, block, capacity) == Copy::Verified ?
         Result::Saved : Result::VerifyFailed;
}
}
}
