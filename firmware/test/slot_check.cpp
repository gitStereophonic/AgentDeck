#include <cassert>
#include <cstring>
#include <initializer_list>
#include <string>
#include "../slot-check/src/check.h"

namespace {
using namespace SlotCheck;

struct Pins {
  unsigned attempts = 0, failAt = 0, inverted = 0, reads = 0;
  bool settled = false;

  bool input(uint8_t pin, bool pullUp) {
    constexpr uint8_t order[] = {12, 14, 39, 40};
    assert(attempts < 4 && pin == order[attempts]);
    assert(pullUp == (pin != 40));
    assert(!attempts || (settled && reads == 1));

    return ++attempts != failAt;
  }

  void settle() {
    assert(attempts == 1 && !settled);
    settled = true;
  }

  bool high(uint8_t pin) {
    assert(settled && (attempts == 4 || (attempts == 1 && pin == 12)));
    ++reads;

    return (pin != 40) != (pin == inverted);
  }
};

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
  std::string pins;
  uint16_t color = 0, pinColor = 0;
  int scale = 0, bottom = 0;
  void fillScreen(uint16_t) {}
  void fillRect(int, int, int, int, uint16_t) {}
  void setTextColor(uint16_t value) { color = value; }
  void setTextSize(int size) { scale = size; }

  void drawString(const char* text, int x, int y) {
    assert(scale && x == 120 && strlen(text) * 6 * scale <= 240);
    assert(y - 4 * scale >= bottom);
    bottom = y + 4 * scale;
    assert(bottom <= 135);
    success |= !strcmp(text, "SLOT A   OK");
    digest |= !strcmp(text, "000a107f81ff");

    if (y == 105) {
      pins = text;
      pinColor = color;
    }
  }
};

void checkPins() {
  for (unsigned failure = 1; failure <= 4; ++failure) {
    Pins pins;
    pins.failAt = failure;
    assert(!parkSd(pins) && pins.attempts == failure);
    const unsigned before = pins.reads;
    const auto levels = sampleSd(pins, false);
    assert(!levels.idle() && pins.reads == before);
    Display display;
    draw(display, Result::Failed, "", levels);
    assert(display.pins == "SD pin setup failed" && display.pinColor == 0xfcc5);
  }

  Pins held;
  held.inverted = 12;
  assert(!parkSd(held) && held.attempts == 1);

  for (unsigned inverted : {0u, 40u, 12u, 14u, 39u}) {
    Pins pins;
    assert(parkSd(pins) && pins.attempts == 4);
    pins.inverted = inverted;
    const auto levels = sampleSd(pins, true);
    assert(pins.reads == 5 && levels.idle() == (inverted == 0));
    assert(levels.selectedHigh == (inverted != 12) && levels.clockHigh == (inverted == 40));
    assert(levels.mosiHigh == (inverted != 14) && levels.misoHigh == (inverted != 39));
    Display display;
    draw(display, Result::Ready, "000a107f81ff", levels);
    assert(display.success && display.digest);
    assert(display.pinColor == (inverted == 0 ? 0x77d8 : 0xfcc5));
  }
}
}

int main() {
  checkPins();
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
    draw(display, result, prefix, {true, true, false, true, true});
    assert(display.pins == "SD  CS1  CLK0  MOSI1  MISO1");
    assert(display.success == (result == Result::Ready));
    assert(display.digest == display.success);
  }
}
