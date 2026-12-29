#pragma once

#include <stdint.h>

namespace Ota {
struct BootHealth {
  enum Phase { Starting, Storage, Display, Keyboard, Stabilizing, Mac, Sessions, Ready, Passed, Blocked, Failed };
  static constexpr uint32_t duration = 60000;
  Phase phase = Starting;
  uint32_t since = 0, last = 0;

  bool finished() const {
    return phase == Passed || phase == Blocked || phase == Failed;
  }

  bool due(uint32_t now) const {
    return !finished() && (phase == Starting || now - last >= 1000);
  }

  // A long stall or lost hardware restarts the window, a late Mac only delays completion
  void sample(uint32_t now, bool storage, bool display, bool keyboard, bool online,
              bool sessions, uint32_t received) {
    if (finished()) {
      return;
    }

    if (phase == Starting || phase == Storage || phase == Display || phase == Keyboard || now - last > 10000) {
      since = now;
    }

    last = now;
    const uint32_t elapsed = now - since;
    const uint32_t age = now - received;

    if (!storage) {
      phase = Storage;
    } else if (!display) {
      phase = Display;
    } else if (!keyboard) {
      phase = Keyboard;
    } else if (elapsed < duration) {
      phase = Stabilizing;
    } else if (!online) {
      phase = Mac;
    } else if (!sessions || age > 6500 || age > elapsed - duration) {
      phase = Sessions;
    } else {
      phase = Ready;
    }
  }
};
}
