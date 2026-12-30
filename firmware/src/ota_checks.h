#pragma once

#include "ota_nvs.h"

namespace Ota {
namespace Cycle {
// A build tag is only a hint until a signed description matches the entire image
template<class Lookup>
Image identifyA(const Contents& slot, Manifest& image, Lookup lookup) {
  if (!slot.size && slot.erasedTail) {
    return Image::Empty;
  }

  if (slot.build && lookup(image, slot.build, nullptr) && slot.matches(image)) {
    return Image::Reserve;
  }

  if (slot.size && lookup(image, 0, slot.hash) && slot.matches(image)) {
    return Image::Utility;
  }

  return Image::Unknown;
}

struct Checks {
  JournalSpace space = {};
  Status journal = Status::Damaged;
  Stage stage = Stage::Start;
  Image slot = Image::Unknown;
  uint32_t build = 0;
  UtilityProof utility;
  Copy card = Copy::Missing;
  bool scanned = false;
  bool signedB = false;

  const char* journalLabel() const {
    if (journal == Status::Idle) {
      return "Idle";
    }

    if (journal == Status::Active) {
      switch (stage) {
        case Stage::WritingA: return "Writing A";
        case Stage::TestingA: return "Testing A";
        case Stage::WritingB: return "Writing B";
        case Stage::TestingB: return "Testing B";
        case Stage::Restoring: return "Restoring";
        case Stage::Reverting: return "Reverting";
        default: break;
      }
    }

    return "Check failed";
  }

  const char* cardLabel() const {
    if (slot == Image::Utility) {
      return card == Copy::Verified ? "microSD verified" :
             card == Copy::Changed ? "microSD copy changed" : "Check microSD copy";
    }

    return slot == Image::Empty || slot == Image::Reserve ? "No microSD needed" : "Backup not verified";
  }

  bool showFingerprint(bool stale) const {
    return !stale && journal == Status::Idle && scanned && slot == Image::Utility &&
           card == Copy::Verified && utility.prefix[0];
  }

  // Only the prerequisites for a new cycle, never permission to start one
  const char* blocker() const {
    if (journal != Status::Idle) {
      return journal == Status::Active ? "Finish current cycle first" : "Check OTA journal";
    }

    if (!space.known) {
      return "NVS stats unavailable";
    }

    if (!space.fits(sizeof(Binding))) {
      return "NVS space low";
    }

    if (!scanned || (slot != Image::Empty && slot != Image::Reserve && slot != Image::Utility)) {
      return "Cannot verify A";
    }

    if (slot == Image::Utility && card != Copy::Verified) {
      return "Utility backup required";
    }

    return signedB ? nullptr : "Cannot verify B";
  }
};
}
}
