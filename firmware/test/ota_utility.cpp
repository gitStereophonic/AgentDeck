#include <cassert>
#include <algorithm>
#include <vector>
#include "../src/ota_utility.h"

using namespace Ota::Cycle;

// Stand-ins isolate parsing and I/O faults from the platform SHA and ECDSA implementations
bool verify(const uint8_t* data, size_t n) {
  return data[n] == 1 && data[n + 1] == 0x5a;
}

Manifest sample() {
  Manifest result = {};
  const size_t n = nameOffset + nameBytes;
  result.length = n + 2;
  memcpy(result.bytes, "ADU1", 4);
  result.bytes[10] = 1;
  memcpy(result.bytes + 44, profile, sizeof(profile) - 1);
  memcpy(result.bytes + nameOffset, "Test-App.bin", 12);
  result.bytes[n] = 1;
  result.bytes[n + 1] = 0x5a;

  return result;
}

void proof() {
  Manifest image = sample();
  const uint8_t bytes[] = {0, 0x0a, 0x10, 0x7f, 0x81, 0xff};
  memcpy(image.bytes + 12, bytes, sizeof(bytes));
  Contents slot;
  slot.size = image.size();
  memcpy(slot.hash, image.hash(), sizeof(slot.hash));
  UtilityProof proof;
  assert(proof.capture(slot, image, verify));
  assert(!strcmp(proof.name, "Test-App.bin") && !strcmp(proof.prefix, "000a107f81ff"));

  // A matching prefix cannot hide a changed final byte
  slot.hash[31] ^= 1;
  assert(!proof.capture(slot, image, verify));
  assert(!proof.prefix[0] && !proof.name[0]);
  slot.hash[31] ^= 1;
  slot.size += 16;
  assert(!proof.capture(slot, image, verify));
  slot.size -= 16;
  image.bytes[image.length - 1] ^= 1;
  assert(!proof.capture(slot, image, verify));
  assert(!proof.prefix[0] && !proof.name[0]);
}

void parse() {
  const Manifest good = sample();
  Manifest input = {};
  assert(input.load(good.bytes, good.length, Kind::Utility, verify));
  assert(!strcmp(input.name(), "Test-App.bin") && input.size() == 65536);
  assert(!input.valid(Kind::Release, verify));
  assert(!input.valid(Kind::Legacy, verify));
  assert(!input.load(good.bytes, sizeof(good.bytes) + 1, Kind::Utility, verify));
  assert(!input.length);
  assert(!input.load(good.bytes, good.length - 1, Kind::Utility, verify));

  for (int i : {0, 4, 8, 44, int(good.length - 2), int(good.length - 1)}) {
    Manifest altered = good;
    altered.bytes[i] ^= 1;
    assert(!altered.valid(Kind::Utility, verify));
  }

  for (auto name : {"../a.bin", "a/b.bin", ".bin", "/test.bin", "test.bin.exe", "Bad name.bin"}) {
    Manifest invalid = good;
    strcpy(reinterpret_cast<char*>(invalid.bytes + nameOffset), name);
    assert(!invalid.valid(Kind::Utility, verify));
  }

  Manifest invalid = good;
  invalid.bytes[nameOffset + nameBytes - 1] = 'x';
  assert(!invalid.valid(Kind::Utility, verify));
  memset(invalid.bytes + nameOffset, 'a', nameBytes);
  assert(!invalid.valid(Kind::Utility, verify));
}

struct Hash {
  uint8_t sum = 0;
  size_t seen = 0;

  bool start() {
    sum = 0;
    seen = 0;

    return true;
  }

  bool add(const uint8_t* data, size_t count) {
    seen += count;

    for (size_t i = 0; i < count; i++) {
      sum ^= data[i];
    }

    return true;
  }

  bool finish(uint8_t* out) {
    memset(out, sum, 32);

    return true;
  }
};

void flash() {
  std::vector<uint8_t> data(0x180000, 0xff);
  size_t limit = data.size();
  const auto read = [&](size_t pos, uint8_t* out, size_t n) {
    if (pos + n > limit) {
      return false;
    }

    memcpy(out, data.data() + pos, n);

    return true;
  };
  Hash hash;
  Contents out;
  uint8_t buffer[4096];
  const auto probe = [&](uint32_t size) {
    return inspectSlot(read, size, hash, buffer, sizeof(buffer), out);
  };
  assert(probe(0) && !out.size && out.erasedTail);
  data.back() = 0;
  assert(!probe(0) && !out.erasedTail);
  assert(!probe(0x180010));
  assert(!probe(65537));
  memcpy(data.data() + 4090, "AgentDeck-ADV/000000041 v1.29", 29);
  assert(probe(65552) && out.build == 41 && !out.erasedTail && hash.seen == 65552);
  data.back() = 0xff;
  assert(probe(65552) && out.erasedTail);
  limit--;
  assert(!probe(65552) && !out.size && !out.erasedTail);
  limit++;
  std::fill(data.begin(), data.end(), 0xff);
  assert(probe(65536) && out.matches(sample()));
  data[65535] ^= 1;
  assert(probe(65536) && !out.matches(sample()));
  assert(probe(0x180000) && hash.seen == data.size());
}

struct Card {
  uint32_t bytes = 65536;
  int reads = 0, lost = -1, shortAt = -1;
  bool available = true, closed = false, corrupt = false, failedClose = false;
  bool sameCard() const { return reads != lost; }
  bool open(const char* name) const { return available && !strcmp(name, "Test-App.bin"); }
  uint32_t size() const { return bytes; }

  bool read(uint8_t* data, size_t count) {
    memset(data, 0, count);
    data[0] = corrupt && reads == 1;

    return reads++ != shortAt;
  }

  bool close() {
    closed = true;

    return !failedClose;
  }
};

void copies() {
  Card card;
  const auto check = [&]() {
    Hash hash;
    uint8_t buffer[1024];

    return checkCopy(sample(), card, hash, buffer, sizeof(buffer));
  };
  assert(check() == Copy::Verified && card.closed && card.reads == 64);
  card = {};
  card.available = false;
  assert(check() == Copy::Missing && !card.closed);
  card = {};
  card.bytes++;
  assert(check() == Copy::Changed && !card.reads && card.closed);
  card = {};
  card.corrupt = true;
  assert(check() == Copy::Changed && card.closed);
  card = {};
  card.shortAt = 4;
  assert(check() == Copy::Missing && card.closed);
  card = {};
  card.failedClose = true;
  assert(check() == Copy::Missing);

  for (int i = 0; i <= 64; ++i) {
    card = {};
    card.lost = i;
    assert(check() == Copy::Missing && card.closed == (i != 0));
  }
}

int main() {
  proof();
  parse();
  flash();
  copies();
}
