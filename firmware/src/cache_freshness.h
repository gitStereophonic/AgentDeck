#pragma once

#include <stdint.h>
#include <string.h>

namespace Offline {
enum class Freshness : uint8_t { Fresh, Stale, Sync, Offline, Retry };

// Only the transport carries this trailer, the card format stays unchanged
struct CacheProof {
  uint8_t verified, revision[8], content[16];

  bool valid() const {
    const uint8_t empty[8] = {};

    return verified == 1 || (!verified && !memcmp(revision, empty, sizeof(empty)));
  }
};

static_assert(sizeof(CacheProof) == 25, "Cache response trailer");

struct CacheCheck {
  CacheProof proof;
  uint8_t state;
  bool received, retry;
  uint32_t checked, interval;

  void invalidate() {
    interval = 0;
    retry = false;
  }

  void saved(const CacheProof& result, uint8_t requestedState, uint32_t started, uint32_t lifetime) {
    proof = result;
    state = requestedState;
    received = true;
    checked = started;
    interval = lifetime;
    retry = !proof.verified;
  }

  Freshness status(const uint8_t* revision, uint8_t liveState, bool active, uint32_t now,
                   const uint8_t* reading = nullptr) const {
    // A newer local copy is available even if the Mac just disconnected
    if (reading && received && memcmp(reading, proof.content, sizeof(proof.content))) {
      return Freshness::Stale;
    }

    if (!revision) {
      return Freshness::Offline;
    }

    if (active) {
      return Freshness::Sync;
    }

    if (retry) {
      return Freshness::Retry;
    }

    if (!interval || !proof.verified) {
      return Freshness::Sync;
    }

    if (memcmp(revision, proof.revision, sizeof(proof.revision))) {
      return Freshness::Stale;
    }

    if (state != liveState || now - checked >= interval) {
      return Freshness::Sync;
    }

    return Freshness::Fresh;
  }
};
}
