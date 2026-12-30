#include <cassert>
#include <cstring>
#include <initializer_list>
#include "../slot-check/src/check.h"

namespace {
using namespace SlotCheck;

struct Hash {
  size_t bytes = 0;
  bool fail = false;

  bool start() { return true; }

  bool add(size_t count) {
    bytes += count;

    return !fail;
  }

  bool finish(uint8_t* digest) {
    const uint8_t sample[] = {0, 0x0a, 0x10, 0x7f, 0x81, 0xff};
    memcpy(digest, sample, sizeof(sample));

    return true;
  }
};

struct Display {
  bool success = false, digest = false;
  int scale = 0, bottom = 0;
  void fillScreen(uint16_t) {}
  void fillRect(int, int, int, int, uint16_t) {}
  void setTextColor(uint16_t) {}
  void setTextSize(int size) { scale = size; }

  void drawString(const char* text, int x, int y) {
    assert(scale && x == 120 && strlen(text) * 6 * scale <= 240);
    assert(y - 4 * scale >= bottom);
    bottom = y + 4 * scale;
    assert(bottom <= 135);
    success |= !strcmp(text, "SLOT A   OK");
    digest |= !strcmp(text, "000a107f81ff");
  }
};
}

int main() {
  char prefix[13] = "stale";
  Hash hash;
  size_t offset = 0;
  const auto read = [&](size_t pos, size_t n) {
    assert(pos == offset && n && n <= 4096);
    offset += n;

    return true;
  };

  assert(fingerprint(0, read, hash, prefix) == Result::Failed && !prefix[0]);
  assert(fingerprint(0x150000, read, hash, prefix) == Result::Failed);
  assert(fingerprint(limit - 1, read, hash, prefix) == Result::Failed);
  assert(fingerprint(limit + 16, read, hash, prefix) == Result::Failed);
  assert(!offset);

  const auto interrupted = [](size_t pos, size_t) { return pos < 4096; };
  assert(fingerprint(limit, interrupted, hash, prefix) == Result::Failed && !prefix[0]);
  assert(hash.bytes == 4096);
  hash.fail = true;
  assert(fingerprint(limit, interrupted, hash, prefix) == Result::Failed && !prefix[0]);
  hash = {};
  assert(fingerprint(limit - 16, read, hash, prefix) == Result::Ready);
  assert(offset == limit - 16 && offset == hash.bytes);
  assert(!strcmp(prefix, "000a107f81ff"));

  for (const auto result : {Result::Ready, Result::WrongSlot, Result::Failed}) {
    Display display;
    draw(display, result, prefix);
    assert(display.success == (result == Result::Ready));
    assert(display.digest == display.success);
  }
}
