#pragma once

#include "ota_health.h"

namespace Ota {
namespace Cycle {
// The journal records the intent before each destructive operation or boot selection
enum class Stage : uint8_t { Start, WritingA, TestingA, WritingB, TestingB, Restoring, Reverting };
enum class Action : uint8_t {
  Block, WaitHealth, ConfirmRunning, WaitCard, WriteA, BootA, CopyToB, BootB,
  RestoreUtility, Complete, RolledBack, KeepA
};
enum class Slot : uint8_t { Unknown, A, B };
enum class State : uint8_t { Unknown, Pending, Valid, Rejected, Undefined };
enum class Copy : uint8_t { Missing, Changed, Verified };

// Images are classified by verified length and digest against this transaction, never by label
enum class Image : uint8_t { Unknown, Empty, Reserve, Utility, Previous, Candidate };

struct Plan {
  Stage stage = Stage::Start;
  Image originalA = Image::Unknown;
  uint32_t size = 0;
  // Authenticated cycle-capable release and intact, matching transaction metadata
  bool verified = false;
  bool legacyB = false;
};

struct Snapshot {
  Slot running = Slot::Unknown, boot = Slot::Unknown;
  State state = State::Unknown, inactive = State::Unknown;
  BootHealth::Phase health = BootHealth::Starting;
  Image a = Image::Unknown, b = Image::Unknown;
  Copy copy = Copy::Missing;
  bool layoutMatches = false;
  bool retry = false;
};

struct Decision {
  Action action;
  Stage intent;
};

// Only offer Enter for a specific operation that can be checked again after review
struct ResumePreview {
  uint32_t generation;
  Action action;

  const char* operation() const {
    switch (action) {
      case Action::BootA: return "Start verified A, then replace B";
      case Action::BootB: return "Start verified B";
      case Action::CopyToB: return "Copy verified A over B";
      case Action::RestoreUtility: return "Restore utility to A";
      case Action::Complete:
      case Action::RolledBack: return "Finish recovery record";
      default: return nullptr;
    }
  }

  bool matches(uint32_t revision, Action nextAction) const {
    return generation && generation == revision && action == nextAction && operation();
  }
};

// Only the direct transition from OTA slot 2 to slot 0 qualifies for first setup
inline bool legacySequence(uint32_t slots, uint32_t currentA, uint32_t previousB) {
  return (slots == 3 || slots == 4) && previousB && currentA > previousB && currentA != UINT32_MAX &&
         (previousB - 1) % slots == 2 && currentA - previousB == slots - 2;
}

inline Action checkHealth(const Snapshot& now, bool testing) {
  if (now.health == BootHealth::Blocked || now.health == BootHealth::Failed) {
    return Action::Block;
  }

  if (now.state == State::Pending && testing) {
    if (now.health == BootHealth::Passed) {
      return Action::Block;
    }

    return now.health == BootHealth::Ready ? Action::ConfirmRunning : Action::WaitHealth;
  }

  if (now.state != State::Valid) {
    return Action::Block;
  }

  return now.health == BootHealth::Passed ? Action::Complete : Action::WaitHealth;
}

// Evaluate again after each operation with fresh flash, boot, health and card observations
inline Decision next(const Plan& plan, const Snapshot& now) {
  const Decision stop = {Action::Block, plan.stage};
  const bool utility = plan.originalA == Image::Utility;

  if (!plan.verified || !now.layoutMatches || now.running != now.boot ||
      (now.running != Slot::A && now.running != Slot::B) ||
      (!utility && plan.originalA != Image::Empty && plan.originalA != Image::Reserve) ||
      plan.size < 65536 || plan.size > 0x180000 || plan.size % 16) {
    return stop;
  }

  const bool onA = now.running == Slot::A;
  const bool initialB = !onA && now.b == Image::Previous;
  const bool newA = now.a == Image::Candidate;
  const bool newB = now.b == Image::Candidate;

  if (plan.legacyB) {
    if (plan.originalA != Image::Reserve || !newA ||
        (plan.stage != Stage::TestingA && plan.stage != Stage::WritingB && plan.stage != Stage::TestingB)) {
      return stop;
    }

    if (onA) {
      const bool failed = plan.stage == Stage::TestingB && now.inactive == State::Rejected;

      if (now.state != State::Valid || (!failed && now.inactive != State::Undefined)) {
        return stop;
      }
    } else if (plan.stage != Stage::TestingB || !newB || now.inactive != State::Valid) {
      return stop;
    }
  }

  const bool testing = now.inactive == State::Valid &&
                       ((plan.stage == Stage::TestingA && onA && newA && now.b == Image::Previous) ||
                        (plan.stage == Stage::TestingB && !onA && newB && newA));
  const auto health = checkHealth(now, testing);

  if (health != Action::Complete) {
    return {health, plan.stage};
  }

  const auto withCopy = [&](Action action, Stage intent) -> Decision {
    if (!utility || now.copy == Copy::Verified) {
      return {action, intent};
    }

    return {now.copy == Copy::Missing ? Action::WaitCard : Action::Block, plan.stage};
  };

  switch (plan.stage) {
    case Stage::Start:
      if (initialB && now.a == plan.originalA) {
        return withCopy(Action::WriteA, Stage::WritingA);
      }

      break;

    case Stage::WritingA:
      if (initialB && newA) {
        return {Action::BootA, Stage::TestingA};
      }

      if (initialB && now.a == plan.originalA) {
        return {Action::RolledBack, plan.stage};
      }

      if (initialB && now.a == Image::Empty) {
        return utility ? withCopy(Action::RestoreUtility, Stage::Reverting) :
                         Decision{Action::RolledBack, plan.stage};
      }

      break;

    case Stage::TestingA:
      if (testing || (plan.legacyB && now.b == Image::Previous)) {
        return withCopy(Action::CopyToB, Stage::WritingB);
      }

      // A reset between journaling and selecting the next slot can leave the old valid boot record
      if (now.retry && initialB && newA && now.inactive == State::Valid) {
        return {Action::BootA, plan.stage};
      }

      if (initialB && newA && now.inactive == State::Rejected) {
        return utility ? withCopy(Action::RestoreUtility, Stage::Reverting) :
                         Decision{Action::RolledBack, plan.stage};
      }

      break;

    case Stage::WritingB:
      if (onA && newA && newB) {
        return {Action::BootB, Stage::TestingB};
      }

      if (now.retry && onA && newA && (now.b == Image::Empty || now.b == Image::Previous)) {
        return withCopy(Action::CopyToB, plan.stage);
      }

      break;

    case Stage::TestingB:
      if (testing) {
        return utility ? withCopy(Action::RestoreUtility, Stage::Restoring) :
                         Decision{Action::Complete, plan.stage};
      }

      if (now.retry && onA && newA && newB && now.inactive == (plan.legacyB ? State::Undefined : State::Valid)) {
        return {Action::BootB, plan.stage};
      }

      // B failed its trial boot, so A is now the only confirmed AgentDeck
      if (onA && newA && newB && now.inactive == State::Rejected) {
        return {Action::KeepA, plan.stage};
      }

      break;

    case Stage::Restoring:
      if (utility && !onA && newB && now.a == Image::Utility) {
        return {Action::Complete, plan.stage};
      }

      if (now.retry && utility && !onA && newB && (newA || now.a == Image::Empty)) {
        return withCopy(Action::RestoreUtility, plan.stage);
      }

      break;

    case Stage::Reverting:
      if (utility && initialB && now.a == Image::Utility) {
        return {Action::RolledBack, plan.stage};
      }

      if (now.retry && utility && initialB && (newA || now.a == Image::Empty)) {
        return withCopy(Action::RestoreUtility, plan.stage);
      }

      break;
  }

  // Never infer a successful write or retry an interrupted erase from the journal alone
  return stop;
}
}
}
