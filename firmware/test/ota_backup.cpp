#include <cassert>
#include <vector>
#include "../src/ota_backup.h"

using namespace Ota::Cycle;
using Result = BackupResult;

// A deterministic byte check stands in for the platform hash
struct Hash {
  bool clean;
  bool start() {
    clean = true;

    return true;
  }

  bool add(const uint8_t* bytes, size_t n) {
    for (size_t i = 0; i < n; ++i) {
      clean &= bytes[i] == 0x5a;
    }

    return true;
  }

  bool finish(uint8_t* out) {
    memset(out, 0, 32);
    out[31] = clean ? 0 : 1;

    return true;
  }
};

bool verify(const uint8_t* bytes, size_t n) {
  return bytes[n] == 1 && bytes[n + 1] == 0x5a;
}

Manifest utility() {
  Manifest image = {};
  const size_t n = nameOffset + nameBytes;
  image.length = n + 2;
  memcpy(image.bytes, "ADU1", 4);
  image.bytes[10] = 1;
  memcpy(image.bytes + 44, profile, sizeof(profile) - 1);
  memcpy(image.bytes + nameOffset, "Test.bin", 9);
  image.bytes[n] = 1;
  image.bytes[n + 1] = 0x5a;

  return image;
}

struct Store {
  std::vector<uint8_t> file, temp;
  bool failedOpen = false;
  bool staged = false, available = true, failCreate = false, failPublish = false;
  bool noScan = false, race = false, badTemp = false, badFile = false;
  size_t offset = 0, checks = 0, lost = 0, writes = 0, failWrite = 0;
  unsigned closed = 0, failClose = 0, reads = 0, failRead = 0, creates = 0, renames = 0;
  uint64_t bytes = 1ULL << 36;

  bool sameCard() {
    return ++checks != lost;
  }

  bool open(const char* name) {
    assert(!strcmp(name, "Test.bin"));
    offset = 0;
    failedOpen = (staged ? temp : file).empty();

    return !failedOpen;
  }

  size_t size() const { return staged ? temp.size() : file.size(); }

  bool read(uint8_t* data, size_t n) {
    assert(offset + n <= size());
    memcpy(data, (staged ? temp : file).data() + offset, n);
    offset += n;

    return ++reads != failRead;
  }

  bool close() { return ++closed != failClose; }

  Result inspect(const char*) {
    if (!available || !file.empty()) {
      return Result::Error;
    }

    return temp.empty() ? Result::Offer : Result::Temporary;
  }

  bool space(uint64_t& freeBytes, uint32_t& cluster) {
    freeBytes = bytes;
    cluster = 4096;

    return !noScan;
  }

  bool create() {
    ++creates;
    assert(temp.empty() && file.empty());
    staged = true;

    return !failCreate;
  }

  bool copyBlock(size_t pos, uint8_t*, size_t n) {
    assert(staged && pos == temp.size());

    if (++writes == failWrite) {
      return false;
    }

    temp.insert(temp.end(), n, badTemp ? 1 : 0x5a);

    return true;
  }

  bool publish(const char*) {
    ++renames;
    assert(staged && file.empty());

    if (race) {
      file.push_back(0xaa);
    }

    if (failPublish || !file.empty()) {
      return false;
    }

    staged = false;
    file.swap(temp);

    if (badFile) {
      file.back() ^= 1;
    }

    return true;
  }

  Result run(bool save = true) {
    Hash hash;
    failedOpen = false;
    uint64_t spaceLeft;
    uint8_t block[1000];
    const auto result = backupFile(utility(), *this, hash, block, sizeof(block), spaceLeft, save);

    if (result == Result::Offer) {
      assert(spaceLeft == bytes && !creates && !writes);
    }

    return result;
  }
};

void requireProof() {
  auto image = utility();
  Contents a;
  a.size = image.size();
  assert(backupSource(a, image, verify));
  a.build = 52;
  assert(!backupSource(a, image, verify));
  a.build = 0;
  a.hash[31] = 1;
  assert(!backupSource(a, image, verify));
  a.hash[31] = 0;
  assert(!backupSource(a, image, nullptr));
  BackupTicket ticket;
  ticket.image = image;
  ticket.opened = UINT32_MAX - 30000;
  ticket.mount = 3;
  assert(!ticket.current(0, 3));
  ticket.card[0] = 1;
  assert(ticket.current(29998, 3) && !ticket.current(29999, 3));
  assert(!ticket.current(0, 4));
  assert(ticket.matches(image, 0) && !ticket.matches(image, 1));

  for (unsigned i = 0; i < image.length; ++i) {
    auto changed = image;
    changed.bytes[i] ^= 1;
    assert(!ticket.matches(changed, 0));
  }

  image.bytes[image.length - 1] ^= 1;
  assert(!backupSource(a, image, verify));
}

void failures() {
  Store full;
  full.bytes = 17 * 4096;
  assert(full.run() == Result::NoSpace && !full.creates);
  full.bytes += 4096;
  assert(full.run(false) == Result::Offer);
  Store offline;
  offline.available = false;
  assert(offline.run() == Result::Error && !offline.creates);
  Store unknown;
  unknown.noScan = true;
  assert(unknown.run() == Result::Error && !unknown.creates);
  Store conflict;
  conflict.file.assign(65536, 0x5b);
  assert(conflict.run() == Result::Conflict && !conflict.creates);
  conflict.file.resize(1);
  assert(conflict.run() == Result::Conflict && conflict.file.front() == 0x5b);
  Store unreadable;
  unreadable.file.assign(65536, 0x5a);
  unreadable.failRead = 3;
  assert(unreadable.run() == Result::Error && !unreadable.creates);
  Store stale;
  stale.temp.push_back(1);
  assert(stale.run() == Result::Temporary && !stale.creates && stale.temp.front() == 1);
  Store blocked;
  blocked.failCreate = true;
  assert(blocked.run() == Result::WriteFailed && !blocked.writes);
  Store race;
  race.race = true;
  assert(race.run() == Result::WriteFailed && race.file.size() == 1 && race.file.front() == 0xaa);
  Store rename;
  rename.failPublish = true;
  assert(rename.run() == Result::WriteFailed && rename.file.empty());
  Store corrupt;
  corrupt.badTemp = true;
  assert(corrupt.run() == Result::VerifyFailed && !corrupt.renames);
  Store damaged;
  damaged.badFile = true;
  assert(damaged.run() == Result::VerifyFailed && damaged.renames == 1);
}

void boundaries() {
  Store reference;
  assert(reference.run() == Result::Saved);
  assert(reference.writes == 66 && reference.reads == 132 && reference.closed == 3);
  assert(reference.temp.empty() && reference.file.size() == utility().size());

  for (size_t i = 1; i <= reference.checks; ++i) {
    Store lost;
    lost.lost = i;
    assert(lost.run() != Result::Saved);
  }

  for (unsigned i = 1; i <= reference.reads; ++i) {
    Store shortRead;
    shortRead.failRead = i;
    assert(shortRead.run() == Result::VerifyFailed);
    assert(i > reference.writes || !shortRead.renames);
  }

  for (size_t i = 1; i <= reference.writes; ++i) {
    Store shortWrite;
    shortWrite.failWrite = i;
    assert(shortWrite.run() == Result::WriteFailed && !shortWrite.renames);
  }

  for (unsigned i = 1; i <= reference.closed; ++i) {
    Store failed;
    failed.failClose = i;
    assert(failed.run() != Result::Saved);
  }
}

void cycle() {
  Store card;
  Plan plan;
  plan.originalA = Image::Utility;
  plan.verified = true;
  plan.size = 0x170000;
  Snapshot now;
  now.running = now.boot = Slot::B;
  now.state = now.inactive = State::Valid;
  now.layoutMatches = true;
  now.health = Ota::BootHealth::Passed;
  now.a = Image::Utility;
  now.b = Image::Previous;
  Hash hash;
  uint8_t block[1024];
  const auto step = [&]() {
    now.copy = checkCopy(utility(), card, hash, block, sizeof(block));

    return next(plan, now).action;
  };
  assert(card.run(false) == Result::Offer && step() == Action::WaitCard);
  assert(card.run() == Result::Saved && step() == Action::WriteA);
  assert(card.run() == Result::Present && card.creates == 1);
  card.file.back() ^= 1;
  assert(step() == Action::Block);
  card.file.back() ^= 1;
  plan.stage = Stage::WritingA;
  now.a = Image::Candidate;
  assert(step() == Action::BootA);
  plan.stage = Stage::TestingA;
  now.running = now.boot = Slot::A;
  assert(step() == Action::CopyToB);
  plan.stage = Stage::WritingB;
  now.b = Image::Candidate;
  assert(step() == Action::BootB);
  plan.stage = Stage::TestingB;
  now.running = now.boot = Slot::B;
  assert(step() == Action::RestoreUtility);
  plan.stage = Stage::Restoring;
  now.a = Image::Utility;
  assert(step() == Action::Complete);
}

int main() {
  requireProof();
  failures();
  boundaries();
  cycle();
}
