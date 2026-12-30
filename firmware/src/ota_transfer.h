#pragma once

#include "ota_utility.h"

namespace Ota {
namespace Cycle {
// One ordered stream for Wi-Fi, flash and microSD. Selection of a boot slot is a separate step
template<class Flash>
struct Transfer {
  Flash flash;
  uint32_t size = 0, offset = 0;
  uint8_t first[16], expected[32];
  bool active = false;

  void prepare(const Manifest& image) {
    size = image.size();
    memcpy(expected, image.hash(), sizeof(expected));
    offset = 0;
  }

  bool append(const uint8_t* data, size_t count) {
    if (!size || !count || count % 16 || count > size - offset) {
      return false;
    }

    const size_t skip = offset ? 0 : sizeof(first);

    if (!offset) {
      if (count < 32 || data[0] != 0xe9 || data[12] != 9 || data[13] || data[23] != 1 || !flash.begin()) {
        return false;
      }

      active = true;
      memcpy(first, data, sizeof(first));
    }

    if (!active || !flash.write(offset + skip, data + skip, count - skip)) {
      return false;
    }

    offset += count;

    return true;
  }

  void cancel() {
    if (active) {
      flash.abort();
    }

    active = false;
    size = 0;
  }

  bool finish() {
    // The launcher must never see the image header before the entire body is verified
    if (!active || offset != size || !flash.matches(first, size, expected) ||
        !flash.write(0, first, sizeof(first))) {
      cancel();

      return false;
    }

    active = false;
    size = 0;

    return flash.end();
  }
};
}
}
