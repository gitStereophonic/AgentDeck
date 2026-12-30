#pragma once

#include <stddef.h>
#include <string.h>
#include "ota_cycle.h"

namespace Ota {
namespace Cycle {
constexpr char profile[] = "AgentDeck/cycle1/ota0=270000/ota2=530000/size=180000/permanent=2";
constexpr uint32_t firstBuild = 41;
constexpr size_t nameOffset = 44 + sizeof(profile) - 1;
constexpr size_t nameBytes = 32;
constexpr size_t cardBytes = 16;

enum class Kind { Legacy, Release, Utility };
using Verify = bool (*)(const uint8_t*, size_t);

inline bool utilityName(const char* name) {
  const size_t n = strnlen(name, nameBytes);

  if (n < 5 || n >= nameBytes || strcmp(name + n - 4, ".bin")) {
    return false;
  }

  for (size_t i = 0; i < n - 4; i++) {
    const char c = name[i];

    if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
          (i && (c == '-' || c == '_')))) {
      return false;
    }
  }

  for (size_t i = n + 1; i < nameBytes; i++) {
    if (name[i]) {
      return false;
    }
  }

  return true;
}

// Preserve exactly the signed bytes across reboots, including the domain and signature length
struct Manifest {
  uint8_t bytes[nameOffset + nameBytes + 73];
  uint8_t length;

  uint32_t number(size_t offset) const {
    uint32_t value;
    memcpy(&value, bytes + offset, sizeof(value));

    return value;
  }

  uint32_t version() const { return number(4); }
  uint32_t size() const { return number(8); }
  const uint8_t* hash() const { return bytes + 12; }
  const char* name() const { return reinterpret_cast<const char*>(bytes + nameOffset); }

  bool valid(Kind kind, Verify verify) const {
    const bool utility = kind == Kind::Utility;
    const bool legacy = kind == Kind::Legacy;
    const size_t n = legacy ? 44 : utility ? nameOffset + nameBytes : nameOffset;

    if (!verify || !bytes[n] || bytes[n] > 72 || length != n + 1 + bytes[n] ||
        size() < 65536 || size() > 0x180000 || size() % 16 ||
        memcmp(bytes, legacy ? "ADV1" : utility ? "ADU1" : "ACY1", 4) ||
        (!legacy && memcmp(bytes + 44, profile, sizeof(profile) - 1))) {
      return false;
    }

    if (utility) {
      if (version() || !utilityName(name())) {
        return false;
      }
    } else if (!version() || version() > 999999999 || legacy != (version() < firstBuild)) {
      return false;
    }

    return verify(bytes, n);
  }

  bool firmware(Verify verify) const {
    return valid(version() < firstBuild ? Kind::Legacy : Kind::Release, verify);
  }

  bool load(const uint8_t* data, size_t count, Kind kind, Verify verify) {
    *this = {};

    if (!data || !count || count > sizeof(bytes)) {
      return false;
    }

    memcpy(bytes, data, count);
    length = count;

    if (!valid(kind, verify)) {
      *this = {};

      return false;
    }

    return true;
  }
};

// A build tag only chooses which signed description to request from the Mac
struct BuildHint {
  uint32_t version = 0, digits = 0;
  size_t matched = 0;

  void scan(const uint8_t* data, size_t size) {
    constexpr char prefix[] = "AgentDeck-ADV/";
    constexpr size_t n = sizeof(prefix) - 1;

    for (size_t i = 0; !version && i < size; i++) {
      const uint8_t c = data[i];

      if (matched < n && c == prefix[matched]) {
        ++matched;
      } else if (matched >= n && matched < n + 9 && c >= '0' && c <= '9') {
        digits = digits * 10 + c - '0';
        ++matched;
      } else {
        if (matched == n + 9 && c == ' ') {
          version = digits;
        }

        matched = c == prefix[0] ? 1 : 0;
        digits = 0;
      }
    }
  }
};

struct Contents {
  uint32_t size = 0;
  uint8_t hash[32] = {};
  uint32_t build = 0;
  bool erasedTail = false;

  bool matches(const Manifest& image) const {
    return size && size == image.size() && !memcmp(hash, image.hash(), sizeof(hash));
  }
};

// A short fingerprint is for comparing screens only, never for authorizing a write
struct UtilityProof {
  char name[nameBytes] = {};
  char prefix[13] = {};

  bool capture(const Contents& slot, const Manifest& image, Verify verify) {
    *this = {};

    if (!slot.matches(image) || !image.valid(Kind::Utility, verify)) {
      return false;
    }

    memcpy(name, image.name(), sizeof(name));
    constexpr char digits[] = "0123456789abcdef";

    for (size_t i = 0; i < 6; i++) {
      prefix[2 * i] = digits[slot.hash[i] >> 4];
      prefix[2 * i + 1] = digits[slot.hash[i] & 15];
    }

    return true;
  }
};

// A missing or malformed image is not an empty slot unless every byte is erased
template<class Reader, class Hash>
bool inspectSlot(Reader read, uint32_t length, Hash& hash, uint8_t* block, size_t capacity, Contents& out) {
  out = {};

  if (!capacity || length > 0x180000 || (length && (length < 65536 || length % 16)) || !hash.start()) {
    return false;
  }

  BuildHint hint;
  bool clean = true;

  for (size_t pos = 0; pos < 0x180000; pos += capacity) {
    const size_t remaining = 0x180000 - pos;
    const size_t count = remaining < capacity ? remaining : capacity;

    if (!read(pos, block, count)) {
      return false;
    }

    const size_t used = pos >= length ? 0 : length - pos < count ? length - pos : count;

    if (used && !hash.add(block, used)) {
      return false;
    }

    hint.scan(block, used);

    for (size_t i = used; clean && i < count; i++) {
      clean = block[i] == 0xff;
    }
  }

  if ((!length && !clean) || !hash.finish(out.hash)) {
    return false;
  }

  out.size = length;
  out.build = hint.version;
  out.erasedTail = clean;

  return true;
}

// Only the SD worker reads the file. Verify the same card before, during and after the scan
template<class Source, class Hash>
Copy checkCopy(const Manifest& utility, Source& source, Hash& hash, uint8_t* block, size_t capacity) {
  if (!capacity || !source.sameCard() || !hash.start()) {
    return Copy::Missing;
  }

  if (!source.open(utility.name())) {
    return Copy::Missing;
  }

  Copy result = source.size() == utility.size() ? Copy::Verified : Copy::Changed;
  uint8_t sum[32];

  for (size_t pos = 0; result == Copy::Verified && pos < utility.size(); pos += capacity) {
    const size_t remaining = utility.size() - pos;
    const size_t count = remaining < capacity ? remaining : capacity;

    if (!source.sameCard() || !source.read(block, count) || !hash.add(block, count)) {
      result = Copy::Missing;
    }
  }

  if (!source.close() || !source.sameCard()) {
    return Copy::Missing;
  }

  if (result != Copy::Verified) {
    return result;
  }

  if (!hash.finish(sum)) {
    return Copy::Missing;
  }

  return memcmp(sum, utility.hash(), sizeof(sum)) ? Copy::Changed : Copy::Verified;
}
}
}
