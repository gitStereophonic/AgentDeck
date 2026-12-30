#include <cassert>
#include <initializer_list>
#include "../src/ota_handoff.h"

using namespace Ota::Cycle;

bool verified(const uint8_t* data, size_t n) {
  return data[n] == 1 && data[n + 1] == 0x5a;
}

Manifest manifest(uint8_t version) {
  Manifest result = {};
  const bool legacy = version && version < firstBuild;
  const size_t n = !version ? nameOffset + nameBytes : legacy ? 44 : nameOffset;
  memcpy(result.bytes, !version ? "ADU1" : legacy ? "ADV1" : "ACY1", 4);
  result.bytes[4] = version;
  result.bytes[10] = 1;
  result.bytes[12] = version;

  if (!legacy) {
    memcpy(result.bytes + 44, profile, sizeof(profile) - 1);
  }

  if (!version) {
    memcpy(result.bytes + nameOffset, "Test.bin", 8);
  }

  result.bytes[n] = 1;
  result.bytes[n + 1] = 0x5a;
  result.length = n + 2;

  return result;
}

Record initial() {
  Record data = {};
  data.stage = Stage::WritingA;
  data.images.slots = 4;
  strcpy(data.images.label, "Test");
  data.images.originalA = Image::Utility;
  data.images.card[0] = 9;
  data.images.previous = manifest(41);
  data.images.candidate = manifest(42);
  data.images.original = manifest(0);

  return data;
}

// The fake store can fail before a write, lose it, or return a short record on readback
struct Store {
  Record records[2] = {};
  Read status[2] = {};
  bool failure = false, discard = false, partial = false;

  bool bind(const Binding&, Binding&) {
    return true;
  }

  Read read(unsigned index, Record& out) {
    if (status[index] == Read::Found) {
      out = records[index];
    }

    return status[index];
  }

  bool write(unsigned index, const Record& data) {
    if (failure || discard) {
      return discard;
    }

    records[index] = data;
    status[index] = partial ? Read::Error : Read::Found;

    return true;
  }

  bool seal(Record& data) {
    const auto* bytes = reinterpret_cast<const uint8_t*>(&data);
    memset(data.tag, 0, sizeof(data.tag));

    for (size_t i = 0; i < offsetof(Record, tag); i++) {
      data.tag[i % sizeof(data.tag)] ^= bytes[i];
    }

    return true;
  }

  bool authentic(Record data) {
    const Record original = data;

    return seal(data) && !memcmp(original.tag, data.tag, sizeof(data.tag));
  }
};

void cycle() {
  Store store;
  Record loaded;
  assert(loadJournal(store, loaded, verified) == Status::Idle);
  Record data = initial();

  for (auto stage : {Stage::WritingA, Stage::TestingA, Stage::WritingB, Stage::TestingB, Stage::Restoring}) {
    data.stage = stage;
    assert(saveJournal(store, data, verified));
    assert(loadJournal(store, loaded, verified) == Status::Active);
    assert(!memcmp(&data, &loaded, sizeof(data)));
  }

  Record clear = {};
  clear.generation = data.generation;
  assert(saveJournal(store, clear, verified));
  assert(loadJournal(store, loaded, verified) == Status::Idle && loaded.generation == 6);
  assert(!saveJournal(store, data, verified));
  data = initial();
  data.generation = loaded.generation;
  assert(saveJournal(store, data, verified));
  data.stage = Stage::TestingA;
  assert(saveJournal(store, data, verified));
  data.stage = Stage::Reverting;
  assert(saveJournal(store, data, verified));
  clear.generation = data.generation;
  assert(saveJournal(store, clear, verified));
}

void faults() {
  Store store;
  Record data = initial();
  assert(saveJournal(store, data, verified));
  data.stage = Stage::TestingA;
  store.failure = true;
  assert(!saveJournal(store, data, verified));
  store.failure = false;
  store.discard = true;
  assert(!saveJournal(store, data, verified));
  store.discard = false;
  Store cut = store;
  cut.partial = true;
  assert(!saveJournal(cut, data, verified));
  Record loaded;
  assert(loadJournal(cut, loaded, verified) == Status::Damaged);
  assert(saveJournal(store, data, verified));
  data.stage = Stage::WritingB;
  assert(saveJournal(store, data, verified));

  for (unsigned i : {0u, 1u}) {
    Store missing = store;
    missing.status[i] = Read::Missing;
    assert(loadJournal(missing, loaded, verified) == Status::Damaged);

    for (size_t byte = 0; byte < sizeof(Record); ++byte) {
      Store damaged = store;
      reinterpret_cast<uint8_t*>(&damaged.records[i])[byte] ^= 1;
      assert(loadJournal(damaged, loaded, verified) == Status::Damaged);
    }
  }

  store.records[0].generation += 2;
  store.seal(store.records[0]);
  assert(loadJournal(store, loaded, verified) == Status::Damaged);
}

void constraints() {
  Store store;
  Record data = initial();
  data.images.slots = 2;
  assert(!saveJournal(store, data, verified));
  data = initial();
  data.images.original.bytes[8] = 1;
  assert(!saveJournal(store, data, verified));
  data = initial();
  data.images.card[0] = 0;
  assert(!saveJournal(store, data, verified));
  data = initial();
  data.images.candidate = manifest(38);
  assert(!saveJournal(store, data, verified));
  data = initial();
  data.images.candidate.bytes[44] ^= 1;
  assert(!saveJournal(store, data, verified));
  data = initial();
  data.images.previous.bytes[data.images.previous.length - 1] ^= 1;
  assert(!saveJournal(store, data, verified));
  data = initial();
  data.stage = Stage::TestingA;
  assert(!saveJournal(store, data, verified));
  data.stage = Stage::WritingA;
  assert(saveJournal(store, data, verified));
  data.stage = Stage::WritingB;
  assert(!saveJournal(store, data, verified));
  data.stage = Stage::TestingA;
  data.images.card[0]++;
  assert(!saveJournal(store, data, verified));
  data.images.card[0]--;
  data.images.slots = 3;
  assert(!saveJournal(store, data, verified));
  data.images.slots = 4;
  data.images.label[0] = 'x';
  assert(!saveJournal(store, data, verified));
  data.images.label[0] = 'T';
  data.images.candidate = manifest(43);
  assert(!saveJournal(store, data, verified));
}

void bootstrap(bool legacy) {
  Store store;
  Record data = {};
  data.stage = Stage::TestingA;
  data.images.originalA = Image::Reserve;
  data.images.slots = 3;
  strcpy(data.images.label, "AgentDeck");
  data.images.previous = manifest(38);
  data.images.candidate = manifest(41);
  data.images.original = data.images.candidate;
  data.images.legacyB = legacy;

  if (legacy) {
    data.images.slots = 4;

    for (uint8_t version : {25, 42}) {
      Record wrong = data;
      wrong.images.previous = manifest(version);
      assert(!saveJournal(store, wrong, verified));
    }

    Record wrong = data;
    wrong.images.previous.bytes[12] ^= 1;
    wrong.images.previous.bytes[wrong.images.previous.length - 1] ^= 1;
    assert(!saveJournal(store, wrong, verified));
    wrong = data;
    wrong.images.original = manifest(42);
    assert(!saveJournal(store, wrong, verified));
    wrong = data;
    wrong.images.legacyB = 2;
    assert(!saveJournal(store, wrong, verified));
    wrong = data;
    wrong.stage = Stage::WritingA;
    assert(!saveJournal(store, wrong, verified));
  }

  assert(saveJournal(store, data, verified));
  const Record first = data;
  data.stage = Stage::WritingB;
  assert(saveJournal(store, data, verified));
  data.stage = Stage::TestingB;
  assert(saveJournal(store, data, verified));
  Record clear = {};
  clear.generation = data.generation;
  assert(saveJournal(store, clear, verified));

  if (legacy) {
    Record repeated = first;
    repeated.generation = clear.generation;
    assert(!saveJournal(store, repeated, verified));
  }
}

// Exercise the same byte representation as NVS, including failed writes between keys
struct MemoryBlobs : Store {
  struct Blob {
    uint8_t bytes[sizeof(Record)];
    size_t size;
  } files[3] = {};
  unsigned calls = 0, failAt = 0, bindings = 0;

  unsigned slot(const char* key) const {
    if (!strcmp(key, "otaBinding")) {
      return 2;
    }

    assert(!strcmp(key, "otaCycle0") || !strcmp(key, "otaCycle1"));

    return key[8] - '0';
  }

  Read get(const char* key, void* out, size_t& size) const {
    const Blob& file = files[slot(key)];

    if (!file.size || file.size > size) {
      return file.size ? Read::Error : Read::Missing;
    }

    size = file.size;
    memcpy(out, file.bytes, size);

    return Read::Found;
  }

  bool eraseBinding() {
    if (!files[2].size) {
      return true;
    }

    if (++calls == failAt) {
      return false;
    }

    files[2].size = 0;

    return true;
  }

  bool put(const char* key, const void* data, size_t size) {
    const unsigned index = slot(key);

    if (++calls == failAt) {
      return false;
    }

    if (discard) {
      return true;
    }

    assert(size == (index == 2 ? sizeof(Binding) : stepBytes));
    bindings += index == 2;
    files[index].size = size;
    memcpy(files[index].bytes, data, size);

    return true;
  }
};

using Compact = CompactJournal<MemoryBlobs>;

void compactCycle() {
  Compact store;
  Record data = initial(), loaded;

  for (unsigned fail : {1u, 2u}) {
    Compact cut = store;
    cut.failAt = fail;
    assert(!saveJournal(cut, data, verified));
    assert(loadJournal(cut, loaded, verified) == Status::Idle);
  }

  for (Stage stage : {Stage::WritingA, Stage::TestingA, Stage::WritingB, Stage::TestingB, Stage::Restoring}) {
    data.stage = stage;
    assert(saveJournal(store, data, verified));
    assert(store.bindings == 1 && store.calls == data.generation + 1);
    assert(loadJournal(store, loaded, verified) == Status::Active);
    assert(!memcmp(&data, &loaded, sizeof(data)));
  }

  for (unsigned index : {0u, 1u, 2u}) {
    Compact bad = store;
    bad.files[index].size = 0;
    assert(loadJournal(bad, loaded, verified) == Status::Damaged);
    bad = store;
    --bad.files[index].size;
    assert(loadJournal(bad, loaded, verified) == Status::Damaged);

    for (size_t i = 0; i < store.files[index].size; i++) {
      bad = store;
      bad.files[index].bytes[i] ^= 1;
      assert(loadJournal(bad, loaded, verified) == Status::Damaged);
    }
  }

  Record clear = {};
  clear.generation = data.generation;
  assert(saveJournal(store, clear, verified));
  assert(store.bindings == 1 && loadJournal(store, loaded, verified) == Status::Idle);
  Record fresh = initial();
  fresh.images.previous = manifest(42);
  fresh.images.candidate = manifest(43);
  fresh.generation = clear.generation;

  for (unsigned fail : {1u, 2u, 3u}) {
    Compact cut = store;
    cut.failAt = cut.calls + fail;
    Record attempt = fresh;
    assert(!saveJournal(cut, attempt, verified));
    assert(loadJournal(cut, loaded, verified) == Status::Idle);
    attempt.generation = loaded.generation;
    assert(saveJournal(cut, attempt, verified));
    assert(loadJournal(cut, loaded, verified) == Status::Active);
    assert(loaded.images.candidate.version() == 43);
  }

  Compact before = store;
  assert(saveJournal(store, fresh, verified));
  assert(store.bindings == 2);
  store.files[2] = before.files[2];
  assert(loadJournal(store, loaded, verified) == Status::Damaged);
}

void reclaimAfterCycle() {
  Compact store;
  Record current = initial(), loaded;
  assert(reclaimBinding(store, loaded, verified) && !store.calls);

  for (Stage stage : {Stage::WritingA, Stage::TestingA, Stage::WritingB, Stage::TestingB, Stage::Restoring}) {
    current.stage = stage;
    assert(saveJournal(store, current, verified));
    const auto calls = store.calls;
    assert(!reclaimBinding(store, loaded, verified));
    assert(store.calls == calls && store.files[2].size == sizeof(Binding));
  }

  Record idle = {};
  idle.generation = current.generation;
  assert(saveJournal(store, idle, verified));
  const unsigned writes = store.calls;
  const auto generation = idle.generation;

  for (unsigned index : {0u, 1u, 2u}) {
    Compact bad = store;
    bad.files[index].bytes[0] ^= 1;
    assert(!reclaimBinding(bad, loaded, verified));
    assert(bad.calls == writes && bad.files[2].size == sizeof(Binding));
    bad = store;
    bad.files[index].size = 0;
    assert(!reclaimBinding(bad, loaded, verified) && bad.calls == writes);
  }

  Compact lost = store;
  lost.discard = true;
  assert(!reclaimBinding(lost, loaded, verified));
  assert(lost.files[2].size == sizeof(Binding) && lost.calls == writes + 1);

  // Fail either the last idle checkpoint or the erase, then boot from the saved bytes
  for (unsigned fail : {1u, 2u}) {
    Compact cut = store;
    cut.failAt = writes + fail;
    assert(!reclaimBinding(cut, loaded, verified));
    assert(cut.files[2].size == sizeof(Binding));
    assert(loadJournal(cut, loaded, verified) == Status::Idle);
    assert(loaded.generation == generation + fail - 1);
    assert(reclaimBinding(cut, loaded, verified));
    assert(!cut.files[2].size && cut.calls == writes + 3);
    assert(loadJournal(cut, loaded, verified) == Status::Idle && loaded.generation == generation + 1);
  }

  assert(reclaimBinding(store, loaded, verified));
  assert(!store.files[2].size && store.calls == writes + 2);

  for (unsigned i = 0; i < 2; ++i) {
    Record step;
    assert(store.read(i, step) == Read::Found && store.authentic(step));
    assert(step.stage == Stage::Start && step.valid(verified));
  }

  assert(reclaimBinding(store, loaded, verified) && store.calls == writes + 2);
  assert(!saveJournal(store, loaded, verified));
  Record next = initial();
  next.generation = loaded.generation;
  next.images.previous = manifest(43);
  next.images.candidate = manifest(44);

  for (unsigned fail : {1u, 2u}) {
    Compact cut = store;
    cut.failAt = cut.calls + fail;
    Record attempt = next;
    assert(!saveJournal(cut, attempt, verified));
    assert(loadJournal(cut, loaded, verified) == Status::Idle);
    assert(reclaimBinding(cut, loaded, verified) && !cut.files[2].size);
    assert(saveJournal(cut, attempt, verified));
    assert(loadJournal(cut, loaded, verified) == Status::Active);
  }

  assert(saveJournal(store, next, verified));
  assert(next.generation == generation + 2 && store.calls == writes + 4);
  assert(loadJournal(store, loaded, verified) == Status::Active);
  assert(loaded.images.candidate.version() == 44);
}

void legacyRecords() {
  Compact store;
  Record data = initial(), loaded;
  memcpy(data.format, "ADJ1", 4);

  for (unsigned i = 0; i < 2; ++i) {
    data.generation = i + 1;
    data.stage = i ? Stage::TestingA : Stage::WritingA;
    assert(store.seal(data));
    store.files[i].size = sizeof(data);
    memcpy(store.files[i].bytes, &data, sizeof(data));
  }

  assert(loadJournal(store, loaded, verified) == Status::Active);
  assert(!memcmp(&data, &loaded, sizeof(data)));
  data.stage = Stage::WritingB;
  assert(saveJournal(store, data, verified));
  assert(store.bindings == 1 && store.files[0].size == stepBytes && store.files[1].size == sizeof(Record));
  assert(loadJournal(store, loaded, verified) == Status::Active);
  data.stage = Stage::TestingB;
  assert(saveJournal(store, data, verified));
  assert(store.bindings == 1 && store.files[1].size == stepBytes);
  assert(loadJournal(store, loaded, verified) == Status::Active);
}

void handoff() {
  Compact store;
  Record data = {};
  memcpy(data.format, "ADJ1", 4);
  data.images.slots = 4;
  data.images.legacyB = 1;
  data.images.originalA = Image::Reserve;
  strcpy(data.images.label, "Test");
  data.images.previous = manifest(38);
  data.images.original = data.images.candidate = manifest(41);

  for (unsigned i = 0; i < 2; ++i) {
    data.stage = i ? Stage::WritingB : Stage::TestingA;
    data.generation = i + 1;
    assert(store.seal(data));
    store.files[i].size = sizeof(data);
    memcpy(store.files[i].bytes, &data, sizeof(data));
  }

  Record loaded;
  assert(loadJournal(store, loaded, verified) == Status::Active);
  Record idle = {};
  idle.generation = data.generation;
  assert(!saveJournal(store, idle, verified));
  Contents a, b;
  a.size = b.size = 65536;
  a.hash[0] = 41;
  b.hash[0] = 42;
  a.erasedTail = b.erasedTail = true;
  const auto release = manifest(42);
  Handoff proof = {9, 11, State::Valid, State::Pending, Ota::BootHealth::Ready, 4, "Test"};
  assert(proof.matches(loaded, a, b, release, verified));
  assert(!proof.finish(store, data.tag, a, b, release, verified));
  proof.health = Ota::BootHealth::Passed;
  assert(!proof.matches(loaded, a, b, release, verified));
  proof.stateB = State::Valid;
  assert(proof.matches(loaded, a, b, release, verified));
  assert(!proof.matches(loaded, b, a, release, verified));
  assert(!proof.matches(loaded, a, b, manifest(43), verified));
  auto invalid = release;
  invalid.bytes[invalid.length - 1] ^= 1;
  assert(!proof.matches(loaded, a, b, invalid, verified));
  auto altered = loaded;
  altered.images.legacyB = 0;
  assert(!proof.matches(altered, a, b, release, verified));
  altered = loaded;
  memcpy(altered.format, "ADJ2", 4);
  assert(!proof.matches(altered, a, b, release, verified));
  altered = loaded;
  altered.stage = Stage::TestingB;
  assert(!proof.matches(altered, a, b, release, verified));
  auto changed = proof;
  changed.label = "Other";
  assert(!changed.matches(loaded, a, b, release, verified));
  changed = proof;
  changed.slots = 3;
  assert(!changed.matches(loaded, a, b, release, verified));
  changed = proof;
  changed.stateA = State::Rejected;
  assert(!changed.matches(loaded, a, b, release, verified));

  for (unsigned seq : {0u, 7u, 9u, 10u, 15u, UINT32_MAX}) {
    changed = proof;
    changed.seqB = seq;
    assert(!changed.matches(loaded, a, b, release, verified));
  }

  a.erasedTail = false;
  assert(!proof.matches(loaded, a, b, release, verified));
  a.erasedTail = true;
  b.erasedTail = false;
  assert(!proof.matches(loaded, a, b, release, verified));
  b.erasedTail = true;
  assert(!proof.finish(store, idle.tag, a, b, release, verified));
  store.files[0].bytes[25] ^= 1;
  assert(!proof.finish(store, data.tag, a, b, release, verified));
  store.files[0].bytes[25] ^= 1;
  assert(!store.calls);
  store.failAt = 1;
  assert(!proof.finish(store, data.tag, a, b, release, verified));
  assert(loadJournal(store, loaded, verified) == Status::Active);
  assert(proof.finish(store, data.tag, a, b, release, verified));
  assert(!store.bindings && store.files[0].size == stepBytes && store.files[1].size == sizeof(data));
  assert(loadJournal(store, loaded, verified) == Status::Idle && loaded.generation == 3);
  const auto writes = store.calls;
  assert(reclaimBinding(store, loaded, verified) && store.calls == writes);
  assert(store.files[1].size == sizeof(data));
  assert(!proof.finish(store, data.tag, a, b, release, verified));

  Record next = initial();
  next.generation = loaded.generation;
  next.images.previous = release;
  next.images.candidate = manifest(43);
  assert(saveJournal(store, next, verified));
  assert(loadJournal(store, loaded, verified) == Status::Active && loaded.generation == 5);
  assert(store.bindings == 1 && store.files[1].size == stepBytes);
}

int main() {
  handoff();
  compactCycle();
  reclaimAfterCycle();
  legacyRecords();
  cycle();
  faults();
  constraints();
  bootstrap(false);
  bootstrap(true);
}
