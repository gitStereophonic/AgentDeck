#pragma once

#include "ota_journal.h"

namespace Ota {
namespace Cycle {
// The only recovery outside the normal cycle is a signed replacement in B
// after the first copy from A stopped before recording the next boot
struct Handoff {
  uint32_t seqA, seqB;
  State stateA, stateB;
  BootHealth::Phase health;
  uint8_t slots;
  const char* label;

  bool matches(const Record& old, const Contents& a, const Contents& b,
               const Manifest& replacement, Verify verify) const {
    const bool trial = stateB == State::Pending && health == BootHealth::Ready;
    const bool passed = stateB == State::Valid && health == BootHealth::Passed;

    return (trial || passed) && stateA == State::Valid && slots == 4 && seqA &&
           (seqA - 1) % slots == 0 && seqB > seqA && seqB != UINT32_MAX && seqB - seqA == 2 &&
           old.interruptedSetup() && old.valid(verify) && label && !strcmp(label, old.images.label) &&
           a.erasedTail && a.matches(old.images.candidate) &&
           replacement.version() == RestoreCatalog::firstCompactBuild &&
           replacement.valid(Kind::Release, verify) && b.erasedTail && b.matches(replacement) &&
           memcmp(a.hash, b.hash, sizeof(a.hash));
  }

  template<class Store>
  bool finish(Store& store, const uint8_t* reviewed, const Contents& a, const Contents& b,
              const Manifest& replacement, Verify verify) const {
    Record current;

    if (stateB != State::Valid || loadJournal(store, current, verify) != Status::Active ||
        memcmp(current.tag, reviewed, sizeof(current.tag)) || !matches(current, a, b, replacement, verify)) {
      return false;
    }

    Record idle = {};

    return appendRecord(store, current, idle, verify);
  }
};
}
}
