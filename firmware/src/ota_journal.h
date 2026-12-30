#pragma once

#include "ota_restore.h"

namespace Ota {
namespace Cycle {
enum class Read { Missing, Found, Error };
enum class Status { Idle, Active, Damaged };
enum class IdlePair { None, LastStep, Retired };
constexpr char bindingKey[] = "otaBinding";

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
    if (!generation || (memcmp(format, "ADJ1", 4) && memcmp(format, "ADJ2", 4))) {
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

  bool interruptedSetup() const {
    return generation == 2 && !memcmp(format, "ADJ1", 4) && stage == Stage::WritingB &&
           images.legacyB == 1 && images.slots == 4 && images.candidate.version() == firstBuild;
  }

  bool follows(const Record& older) const {
    if (generation <= older.generation || generation - older.generation != 1 ||
        (!memcmp(older.format, "ADJ2", 4) && memcmp(format, "ADJ2", 4))) {
      return false;
    }

    if (older.stage == Stage::Start) {
      // Retire the last reference to the completed cycle before replacing its binding
      if (stage == Stage::Start) {
        return older.generation && !memcmp(format, "ADJ2", 4);
      }

      // On first migration the legacy installer has already placed the candidate in A
      return stage == Stage::WritingA ||
             (stage == Stage::TestingA && images.originalA == Image::Reserve &&
              !memcmp(images.original.hash(), images.candidate.hash(), 32));
    }

    if (stage == Stage::Start) {
      return (older.interruptedSetup() && !memcmp(format, "ADJ2", 4)) ||
             older.stage == Stage::Restoring || older.stage == Stage::Reverting || older.stage == Stage::WritingA ||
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

// ADJ2 stores the immutable images once. Each alternating checkpoint authenticates
// the same full Record as in memory, including the shared binding and stage
constexpr size_t prefixBytes = offsetof(Record, images);
constexpr size_t stepBytes = prefixBytes + sizeof(Record::tag);
static_assert(stepBytes == 41 && sizeof(Binding) == 679, "Stable checkpoint encoding");

template<class Blobs>
struct CompactJournal : Blobs {
  static const char* key(unsigned index) {
    return index ? "otaCycle1" : "otaCycle0";
  }

  Read read(unsigned index, Record& data) {
    size_t bytes = sizeof(data);
    const Read found = this->get(key(index), &data, bytes);

    if (found != Read::Found) {
      return found;
    }

    if (bytes == sizeof(data)) {
      return !memcmp(data.format, "ADJ1", 4) ? Read::Found : Read::Error;
    }

    if (bytes != stepBytes || memcmp(data.format, "ADJ2", 4)) {
      return Read::Error;
    }

    memcpy(data.tag, reinterpret_cast<const uint8_t*>(&data) + prefixBytes, sizeof(data.tag));
    data.images = {};

    if (data.stage == Stage::Start) {
      return Read::Found;
    }

    bytes = sizeof(data.images);

    return this->get(bindingKey, &data.images, bytes) == Read::Found &&
           bytes == sizeof(data.images) ? Read::Found : Read::Error;
  }

  bool bind(const Binding& images, Binding& buffer) {
    size_t bytes = sizeof(buffer);

    return this->put(bindingKey, &images, bytes) &&
           this->get(bindingKey, &buffer, bytes) == Read::Found && bytes == sizeof(buffer) &&
           !memcmp(&images, &buffer, bytes);
  }

  bool write(unsigned index, const Record& data) {
    uint8_t step[stepBytes];
    memcpy(step, &data, prefixBytes);
    memcpy(step + prefixBytes, data.tag, sizeof(data.tag));

    return this->put(key(index), step, sizeof(step));
  }
};

// Never continue from an older intent when one of the two records is corrupt or missing
template<class Store>
Status loadJournal(Store& store, Record& active, Verify verify, IdlePair* pair = nullptr) {
  if (pair) {
    *pair = IdlePair::None;
  }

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

    const bool compact = !memcmp(active.format, "ADJ2", 4) && !memcmp(other.format, "ADJ2", 4);
    const bool bothIdle = active.stage == Stage::Start && other.stage == Stage::Start;

    if (other.follows(active)) {
      active = other;
    } else if (!active.follows(other)) {
      return Status::Damaged;
    }

    if (pair && compact && active.stage == Stage::Start) {
      *pair = bothIdle ? IdlePair::Retired : IdlePair::LastStep;
    }
  }

  return active.stage == Stage::Start ? Status::Idle : Status::Active;
}

// Only install a binding while neither readable checkpoint depends on the old one
template<class Store>
bool appendRecord(Store& store, Record& current, Record& next, Verify verify) {
  next.generation = current.generation + 1;
  memcpy(next.format, "ADJ2", 4);

  if (!next.valid(verify) || !next.follows(current) || !store.seal(next)) {
    return false;
  }

  const bool needsBinding = current.stage == Stage::Start || !memcmp(current.format, "ADJ1", 4);

  if (next.stage != Stage::Start && needsBinding && !store.bind(next.images, current.images)) {
    return false;
  }

  return store.write((next.generation - 1) & 1, next) &&
         loadJournal(store, current, verify) != Status::Damaged && !memcmp(&current, &next, sizeof(next));
}

// The last active checkpoint still needs the binding even after the first idle write
template<class Store>
bool reclaimBinding(Store& store, Record& current, Verify verify) {
  IdlePair pair;

  if (loadJournal(store, current, verify, &pair) != Status::Idle) {
    return false;
  }

  if (pair == IdlePair::None) {
    return true;
  }

  if (pair == IdlePair::LastStep) {
    Record idle = {};

    if (!appendRecord(store, current, idle, verify) ||
        loadJournal(store, current, verify, &pair) != Status::Idle || pair != IdlePair::Retired) {
      return false;
    }
  }

  return store.eraseBinding();
}

// A power loss between retirement, binding and the first step leaves an idle journal
template<class Store>
bool saveJournal(Store& store, Record& proposed, Verify verify) {
  Record current;
  IdlePair pair;

  if (loadJournal(store, current, verify, &pair) == Status::Damaged || current.generation == UINT32_MAX ||
      proposed.generation != current.generation ||
      ((current.stage == Stage::WritingB || current.stage == Stage::Start) && proposed.stage == Stage::Start)) {
    return false;
  }

  Record next = proposed;

  if (current.generation && current.stage == Stage::Start && pair != IdlePair::Retired) {
    next.generation += 2;
    memcpy(next.format, "ADJ2", 4);

    if (!next.valid(verify) || (next.stage != Stage::WritingA && next.stage != Stage::TestingA)) {
      return false;
    }

    next = {};

    if (!appendRecord(store, current, next, verify)) {
      return false;
    }

    next = proposed;
  }

  if (!appendRecord(store, current, next, verify)) {
    return false;
  }

  proposed = next;

  return true;
}
}
}
