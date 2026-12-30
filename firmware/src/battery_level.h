#pragma once

#include <stdint.h>

class BatteryLevel {
  uint32_t last = 0;
  int shown = -1, older = -1, previous = -1, candidate = -1;
  uint8_t repeats = 0;
  bool started = false;
  bool host = false, hostChange = false;
  enum Trend { Flat, Confirming, Rising };
  Trend trend = Flat;
  int baseline = -1;
  uint32_t trendSince = 0;

  static int median(int a, int b, int c) {
    const int low = a < b ? a : b;
    const int high = a < b ? b : a;

    return c < low ? low : c > high ? high : c;
  }

  void filter(int level) {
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

  // Cardputer ADV exposes the battery voltage but no charging current
  void updateTrend(uint32_t now, int before, bool reset) {
    if (reset || before < 0 || shown < before || shown == 100) {
      baseline = shown;
      trend = Flat;

      return;
    }

    if (trend == Flat && shown >= baseline + 2) {
      trend = Confirming;
      trendSince = now;
    } else if (trend == Confirming && now - trendSince >= 15000) {
      trend = Rising;
      trendSince = now;
    } else if (trend == Rising && shown > before) {
      trendSince = now;
    } else if (trend == Rising && now - trendSince >= 120000) {
      baseline = shown;
      trend = Flat;
    }
  }

public:
  bool due(uint32_t now) const {
    return !started || now - last >= 1000;
  }

  int value() const {
    return shown;
  }

  bool usbActive() const {
    return host;
  }

  bool rising() const {
    return trend == Rising;
  }

  void sample(uint32_t now, int level, bool usb = false) {
    if (!due(now)) {
      return;
    }

    const bool gap = started && now - last >= 3000;
    const bool valid = level >= 0 && level <= 100;
    const int before = shown;
    const bool wasHost = host;
    started = true;
    last = now;

    // Require two consecutive samples for a USB transition
    if (!gap && hostChange && host != usb) {
      host = usb;
    }

    hostChange = host != usb;

    if (gap || !valid) {
      older = previous = shown;
      repeats = 0;
    }

    if (valid) {
      filter(level);
    }

    updateTrend(now, before, gap || !valid || (wasHost && !host));
  }
};
