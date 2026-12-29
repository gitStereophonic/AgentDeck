#pragma once

#include <stdint.h>

class BatteryLevel {
  uint32_t last = 0;
  int shown = -1, older = -1, previous = -1, candidate = -1;
  uint8_t repeats = 0;
  bool started = false;

  static int median(int a, int b, int c) {
    const int low = a < b ? a : b;
    const int high = a < b ? b : a;

    return c < low ? low : c > high ? high : c;
  }

public:
  bool due(uint32_t now) const {
    return !started || now - last >= 1000;
  }

  int value() const {
    return shown;
  }

  void sample(uint32_t now, int level) {
    if (!due(now)) {
      return;
    }

    const bool gap = started && now - last >= 3000;
    const bool valid = level >= 0 && level <= 100;
    started = true;
    last = now;

    if (gap || !valid) {
      older = previous = shown;
      repeats = 0;
    }

    if (!valid) {
      return;
    }

    if (shown < 0) {
      shown = older = previous = level;

      return;
    }

    const int filtered = median(older, previous, level);
    older = previous;
    previous = level;

    if (filtered == shown) {
      repeats = 0;

      return;
    }

    if (candidate != filtered) {
      candidate = filtered;
      repeats = 0;
    }

    // React quickly to sustained voltage steps, but wait out small ADC fluctuations
    const int delta = filtered - shown;

    if (++repeats >= 3 || delta >= 3 || delta <= -3) {
      shown = filtered;
      repeats = 0;
    }
  }
};
