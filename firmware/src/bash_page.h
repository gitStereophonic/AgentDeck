#pragma once

#include <stdint.h>
#include <string.h>

namespace Reviews {
struct BashPart {
  static constexpr int capacity = 9120;
  int index = 0, count = 1;
  int first = 0, end = 0;

  static int word(const uint8_t* p) {
    return p[0] | (int(p[1]) << 8);
  }

  // Bind each continuation to the ticket, part number and count of the opened preview
  bool accept(const uint8_t* data, int size, const uint8_t* request, bool next) {
    if (!data || size <= 29 || size > 29 + capacity || data[3] != 0x88 || !data[20]) {
      return false;
    }

    const int number = word(data + 21), total = word(data + 23);
    const int from = word(data + 25), to = word(data + 27);
    const int length = size - 29;

    if (total < 2 || number >= total || from > to || to > length ||
        (number + 1 < total && length != capacity)) {
      return false;
    }

    if (next && (total != count || number != word(request + 17) || memcmp(request + 1, data + 4, 16))) {
      return false;
    }

    const auto* body = data + 29;

    if ((!next && number) || (!number && (from < 1 || to - from < 9 ||
        body[from - 1] != '\n' || memcmp(body + from, "command \"", 9)))) {
      return false;
    }

    index = number;
    count = total;
    first = from;
    end = to;

    return true;
  }
};
}
