#pragma once

#include "ota_restore.h"

namespace Ota {
namespace Cycle {
enum class Read { Missing, Found, Error };
enum class Status { Idle, Active, Damaged };

struct Binding {
  Image originalA;
  uint8_t slots, legacyB, reserved[2];
  char label[16];
  uint8_t card[cardBytes];
  Manifest previous, candidate, original;

  bool valid(Stage stage, Verify verify) const {
    if (stage > Stage::Reverting || (slots != 3 && slots != 4) || reserved[0] || reserved[1] ||
        !label[0] || label[15] || !previous.firmware(verify) || !candidate.valid(Kind::Release, verify) ||
        previous.version() == candidate.version() || !memcmp(previous.hash(), candidate.hash(), 32)) {
      return false;
    }

    const uint8_t zero[cardBytes] = {};
    const bool bound = memcmp(card, zero, sizeof(card));

    if (legacyB) {
      return legacyB == 1 && !bound && originalA == Image::Reserve &&
             (stage == Stage::TestingA || stage == Stage::WritingB || stage == Stage::TestingB) &&
             previous.version() >= RestoreCatalog::firstSafeBuild && previous.version() < firstBuild &&
             !memcmp(&original, &candidate, sizeof(candidate));
    }

    if (originalA == Image::Utility) {
      return bound && original.valid(Kind::Utility, verify);
    }

    if (bound || stage == Stage::Restoring || stage == Stage::Reverting) {
      return false;
    }

    const Manifest empty = {};

    return (originalA == Image::Empty && !memcmp(&original, &empty, sizeof(empty))) ||
           (originalA == Image::Reserve && original.firmware(verify));
  }
};

struct Record {
  uint32_t generation;
  char format[4];
  Stage stage;
  Binding images;
  uint8_t tag[32];

  bool valid(Verify verify) const {
    if (!generation || memcmp(format, "ADJ1", 4)) {
      return false;
    }

    if (stage == Stage::Start) {
      const Binding empty = {};

      return !memcmp(&images, &empty, sizeof(images));
    }

    if (images.legacyB && !((stage == Stage::TestingA && generation == 1) ||
                            (stage == Stage::WritingB && generation == 2) ||
                            (stage == Stage::TestingB && generation == 3))) {
      return false;
    }

    return images.valid(stage, verify);
  }

  bool follows(const Record& older) const {
    if (generation <= older.generation || generation - older.generation != 1) {
      return false;
    }

    if (older.stage == Stage::Start) {
      // On first migration the legacy installer has already placed the candidate in A
      return stage == Stage::WritingA ||
             (stage == Stage::TestingA && images.originalA == Image::Reserve &&
              !memcmp(images.original.hash(), images.candidate.hash(), 32));
    }

    if (stage == Stage::Start) {
      return older.stage == Stage::Restoring || older.stage == Stage::Reverting || older.stage == Stage::WritingA ||
             (older.images.originalA != Image::Utility &&
              (older.stage == Stage::TestingA || older.stage == Stage::TestingB));
    }

    if (memcmp(&images, &older.images, sizeof(images))) {
      return false;
    }

    return (older.stage == Stage::WritingA && (stage == Stage::TestingA || stage == Stage::Reverting)) ||
           (older.stage == Stage::TestingA && (stage == Stage::WritingB || stage == Stage::Reverting)) ||
           (older.stage == Stage::WritingB && stage == Stage::TestingB) ||
           (older.stage == Stage::TestingB && stage == Stage::Restoring);
  }
};

static_assert(sizeof(Record) == 720, "Stable OTA journal encoding");

// Never continue from an older intent when one of the two records is corrupt or missing
template<class Store>
Status loadJournal(Store& store, Record& active, Verify verify) {
  Record other = {};
  active = {};
  const Read a = store.read(0, active);
  const Read b = store.read(1, other);

  if (a == Read::Missing && b == Read::Missing) {
    return Status::Idle;
  }

  if (a != Read::Found || !(active.generation & 1) || !store.authentic(active) ||
      !active.valid(verify) || b == Read::Error) {
    return Status::Damaged;
  }

  if (b == Read::Missing) {
    const Record initial = {};

    if (!active.follows(initial)) {
      return Status::Damaged;
    }
  } else {
    if ((other.generation & 1) || !store.authentic(other) || !other.valid(verify)) {
      return Status::Damaged;
    }

    if (other.follows(active)) {
      active = other;
    } else if (!active.follows(other)) {
      return Status::Damaged;
    }
  }

  return active.stage == Stage::Start ? Status::Idle : Status::Active;
}

// Persist an intent, or a signed idle record on completion, before the caller changes flash
template<class Store>
bool saveJournal(Store& store, Record& proposed, Verify verify) {
  Record current;

  if (loadJournal(store, current, verify) == Status::Damaged || current.generation == UINT32_MAX ||
      proposed.generation != current.generation) {
    return false;
  }

  Record next = proposed;
  ++next.generation;
  memcpy(next.format, "ADJ1", 4);

  if (!next.valid(verify) || !next.follows(current) || !store.seal(next) ||
      !store.write((next.generation - 1) & 1, next)) {
    return false;
  }

  const auto status = loadJournal(store, current, verify);

  if (status == Status::Damaged || memcmp(&current, &next, sizeof(next))) {
    return false;
  }

  proposed = current;

  return true;
}
}
}
