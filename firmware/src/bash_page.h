#pragma once

#include <stdint.h>
#include <string.h>
#include "approval_report.h"

namespace Reviews {
struct PreviewPart {
  static constexpr int capacity = 9120;
  int index = 0, count = 1;
  int first = 0, end = 0;
  int nextPart = 0, nextPage = 0;
  uint8_t action = 0;

  // Jumping to the final part alone does not expose the intervening fields
  bool seen(int page, int pages) {
    if (index == nextPart && page == nextPage) {
      nextPage++;

      if (nextPage == pages) {
        nextPage = 0;
        nextPart++;
      }
    }

    return nextPart == count;
  }

  static int word(const uint8_t* p) {
    return p[0] | (int(p[1]) << 8);
  }

  // Bind each continuation to the ticket, part number and count of the opened preview
  bool accept(const uint8_t* data, int size, const uint8_t* request, bool next, uint8_t expected) {
    if (!data || size <= 29 || size > 29 + capacity || !data[20] ||
        (expected != bashAction && expected != toolAction) || data[3] != (0x80 | expected)) {
      return false;
    }

    const int number = word(data + 21), total = word(data + 23);
    const int from = word(data + 25), to = word(data + 27);
    const int length = size - 29;

    if (total < 2 || number >= total || from > to || to > length ||
        (number + 1 < total && length != capacity)) {
      return false;
    }

    if (next && (expected != action || total != count || number != word(request + 17) ||
        memcmp(request + 1, data + 4, 16))) {
      return false;
    }

    const auto* body = data + 29;
    const bool tool = expected == toolAction;
    const char* prefix = tool ? "tool \"" : "command \"";
    const int width = strlen(prefix);

    if ((!next && number) || (!number && (from < 1 || to - from < width ||
        body[from - 1] != '\n' || memcmp(body + from, prefix, width)))) {
      return false;
    }

    if (tool && (number ? from || to : to - from < width + 2 || to >= length ||
        body[to - 1] != '"' || body[to] != '\n')) {
      return false;
    }

    action = expected;
    index = number;
    count = total;
    first = from;
    end = to;

    return true;
  }
};
}
