#include <algorithm>
#include <cassert>
#include <vector>
#include "../src/ota_transfer.h"

using namespace Ota::Cycle;

constexpr size_t length = 65536;
constexpr size_t block = 4096;

struct Flash {
  std::vector<uint8_t> bytes = std::vector<uint8_t>(0x180000, 0xff);
  bool allowed = true, started = false, failed = false, verified = false, done = false;
  size_t failAt = length;

  bool begin() {
    assert(!started);
    started = allowed;

    return allowed;
  }

  bool write(size_t offset, const uint8_t* data, size_t count) {
    assert(started && !done && !failed && offset + count <= length);
    assert(offset || (verified && count == 16));

    if (offset == failAt) {
      return false;
    }

    memcpy(bytes.data() + offset, data, count);

    return true;
  }

  bool matches(const uint8_t* first, uint32_t size, const uint8_t* expected) {
    assert(size == length && bytes[0] == 0xff && first[0] == 0xe9);
    verified = bytes[23] == 1 && std::all_of(bytes.begin() + 16, bytes.begin() + 23,
                                            [expected](uint8_t c) { return c == expected[0]; }) &&
               std::all_of(bytes.begin() + 24, bytes.begin() + size,
                           [expected](uint8_t c) { return c == expected[0]; });

    return verified;
  }

  bool end() {
    assert(verified && bytes[0] == 0xe9);
    done = true;

    return true;
  }

  void abort() {
    assert(!done && bytes[0] == 0xff);
    failed = true;
  }
};

struct Trial : Transfer<Flash> {
  uint8_t data[block];

  Trial() {
    Manifest image = {};
    image.bytes[10] = 1;
    image.bytes[12] = 42;
    prepare(image);
    memset(data, 42, block);
  }

  bool chunk(size_t count = block) {
    if (!offset) {
      data[0] = 0xe9;
      data[12] = 9;
      data[13] = 0;
      data[23] = 1;
    }

    const bool ok = append(data, count);
    memset(data, 42, sizeof(data));

    return ok;
  }
};

void failures() {
  Trial denied;
  denied.flash.allowed = false;
  assert(!denied.chunk() && !denied.flash.started);
  Trial invalid;
  assert(!invalid.append(invalid.data, block) && !invalid.flash.started);
  assert(!invalid.chunk(15) && !invalid.flash.started);
  assert(!invalid.chunk(16) && !invalid.flash.started);

  for (size_t pos = 0; pos < length; pos += block) {
    Trial interrupted;

    while (interrupted.offset < pos) {
      assert(interrupted.chunk());
    }

    assert(!interrupted.finish());
    assert(interrupted.flash.bytes[0] == 0xff && !interrupted.flash.done);

    Trial failed;
    failed.flash.failAt = pos ? pos : 16;

    while (failed.offset < pos) {
      assert(failed.chunk());
    }

    assert(!failed.chunk());
    failed.cancel();
    assert(failed.flash.failed && !failed.flash.done);
  }

  Trial corrupted;
  Trial headerFailure;
  headerFailure.flash.failAt = 0;

  while (corrupted.offset < length) {
    assert(corrupted.chunk());
    assert(headerFailure.chunk());
  }

  corrupted.flash.bytes[100] ^= 1;
  assert(!corrupted.finish() && corrupted.flash.failed);
  assert(!headerFailure.finish() && headerFailure.flash.verified && headerFailure.flash.failed);
}

int main() {
  failures();

  for (size_t step : {1024u, 4096u}) {
    Trial trial;

    while (trial.offset < length) {
      assert(trial.chunk(step));
      assert(trial.flash.bytes[0] == 0xff);
    }

    assert(!trial.chunk());
    assert(trial.finish() && trial.flash.done && !trial.active);
    assert(!trial.finish());
    assert(std::all_of(trial.flash.bytes.begin() + length, trial.flash.bytes.end(),
                       [](uint8_t c) { return c == 0xff; }));
  }
}
