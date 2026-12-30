#pragma once

#include <stdint.h>

namespace NoticeLog {
enum Step : uint8_t { Init, Identity, Volume, Journal, Lost, Changed };

struct Recovery {
  uint32_t attempts = 0, failures = 0, recoveries = 0;
  uint32_t failedAt = 0, waitMs = 0;
  uint8_t mhz = 16, failedMHz = 0, code = 0, data = 0, streak = 0;
  Step problem = Init;
  bool requested = false, lastRequested = false;

  bool needsReset(uint8_t cmd0Error) const {
    return streak && problem == Init && code == cmd0Error;
  }

  bool silentTimeout(uint8_t cmd0Error) const {
    return problem == Init && code == cmd0Error && data == 0xff;
  }

  void start(bool fromRequest = false) {
    ++attempts;
    requested |= fromRequest;
    waitMs = 0;
    mhz = streak ? 4 : 16;
  }

  void fail(Step step, uint8_t error, uint8_t detail, uint32_t now) {
    ++failures;
    problem = step;
    code = error;
    data = detail;
    failedMHz = mhz;
    failedAt = now;
    waitMs = 0;

    // Only transport failures qualify for an unattended remount
    if (step == Init || step == Identity || step == Lost || (step == Volume && error)) {
      constexpr uint8_t delays[] = {2, 5, 15, 30, 60};
      waitMs = delays[streak] * 1000UL;

      if (streak + 1 < int(sizeof(delays) / sizeof(delays[0]))) {
        ++streak;
      }
    }
  }

  uint32_t remaining(uint32_t now) const {
    const uint32_t elapsed = now - failedAt;

    return elapsed < waitMs ? waitMs - elapsed : 0;
  }

  bool due(uint32_t now) const {
    return waitMs && !remaining(now);
  }

  void ready() {
    if (failures) {
      ++recoveries;
    }

    // A forced retry anywhere in this outage rules out unattended recovery
    lastRequested = requested;
    requested = false;
    streak = 0;
    waitMs = 0;
  }
};
}
