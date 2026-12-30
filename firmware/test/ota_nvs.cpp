#include <cassert>
#include <cstring>
#include <initializer_list>

using nvs_handle_t = int;
enum {
  ESP_OK, ESP_ERR_NVS_NOT_FOUND, ESP_ERR_NVS_NOT_ENOUGH_SPACE, ESP_ERR_NVS_NO_FREE_PAGES,
  NVS_READONLY, NVS_READWRITE, Failure
};

struct nvs_stats_t {
  size_t used_entries, free_entries, total_entries;
};

nvs_stats_t stats = {475, 155, 630};
int statsResult, openResult, readResult, writeResult, commitResult;
unsigned handles, writes, commits, erases;
size_t bindingSize;
int eraseResult;
bool pendingErase, lostErase;

int nvs_get_stats(const char*, nvs_stats_t* out) {
  *out = stats;

  return statsResult;
}

int nvs_open(const char* name, int mode, nvs_handle_t* handle) {
  assert(!strcmp(name, "agentdeck"));

  if (!openResult) {
    ++handles;
    *handle = mode;
  }

  return openResult;
}

int nvs_get_blob(nvs_handle_t handle, const char* key, void* out, size_t* size) {
  assert(handle == NVS_READONLY);

  if (!out && readResult == ESP_OK) {
    assert(!strcmp(key, "otaBinding"));
    *size = bindingSize;

    return bindingSize ? ESP_OK : ESP_ERR_NVS_NOT_FOUND;
  }

  return readResult;
}

int nvs_erase_key(nvs_handle_t handle, const char* key) {
  assert(handle == NVS_READWRITE && !strcmp(key, "otaBinding"));
  ++erases;
  pendingErase = eraseResult == ESP_OK;

  return eraseResult;
}

int nvs_set_blob(nvs_handle_t handle, const char*, const void*, size_t) {
  assert(handle == NVS_READWRITE);
  ++writes;

  return writeResult;
}

int nvs_commit(nvs_handle_t handle) {
  assert(handle == NVS_READWRITE);
  ++commits;

  if (pendingErase && commitResult == ESP_OK && !lostErase) {
    bindingSize = 0;
  }

  pendingErase = false;

  return commitResult;
}

void nvs_close(nvs_handle_t) {
  assert(handles);
  --handles;
}

#include "../src/ota_checks.h"

using namespace Ota::Cycle;

void capacity() {
  JournalNvs nvs;
  assert(nvs.ready(stepBytes));
  assert(!nvs.ready(sizeof(Binding)));
  assert(!strcmp(nvs.error, "NVS space low - OTA paused"));
  assert(!nvs.ready(sizeof(Record)));

  for (size_t available = 0; available <= 630; ++available) {
    stats = {630 - available, available, 630};
    const auto space = JournalSpace::measure();
    assert(space.known && space.usable == (available > 126 ? available - 126 : 0));
    assert(space.fits(sizeof(Binding)) == (available >= 171));
    assert(space.fits(stepBytes) == (available >= 146));
    assert(nvs.ready(stepBytes) == (available >= 146));
    assert(nvs.ready(sizeof(Binding)) == (available >= 171));
  }

  for (auto invalid : {nvs_stats_t{0, 126, 126}, {0, 631, 631}, {0, 631, 630}, {2, 630, 630}}) {
    stats = invalid;
    assert(!JournalSpace::measure().known);
    assert(!nvs.ready(stepBytes));
    assert(!strcmp(nvs.error, "NVS stats unavailable"));
  }
}

void readiness() {
  Checks check;
  assert(!strcmp(check.blocker(), "Check OTA journal"));
  check.journal = Status::Active;
  check.stage = Stage::TestingB;
  assert(!strcmp(check.journalLabel(), "Testing B"));
  assert(!strcmp(check.blocker(), "Finish current cycle first"));
  check.journal = Status::Idle;
  assert(!strcmp(check.journalLabel(), "Idle"));
  assert(!strcmp(check.blocker(), "NVS stats unavailable"));
  check.space = {44, true};
  assert(!strcmp(check.blocker(), "NVS space low"));
  check.space = {45, true};
  assert(!strcmp(check.blocker(), "Cannot verify A"));
  check.scanned = true;
  assert(!strcmp(check.blocker(), "Cannot verify A"));

  for (Image slot : {Image::Reserve, Image::Empty}) {
    check.slot = slot;
    check.signedB = false;
    assert(!strcmp(check.blocker(), "Cannot verify B"));
    assert(!strcmp(check.cardLabel(), "No microSD needed"));
    check.signedB = true;
    assert(!check.blocker());
  }

  check.slot = Image::Utility;
  assert(!strcmp(check.blocker(), "Utility backup required"));
  check.card = Copy::Changed;
  assert(!strcmp(check.cardLabel(), "microSD copy changed"));
  assert(!strcmp(check.blocker(), "Utility backup required"));
  check.card = Copy::Verified;
  assert(!strcmp(check.cardLabel(), "microSD verified"));
  assert(!check.blocker());
  assert(!check.showFingerprint(false));
  strcpy(check.utility.prefix, "123456abcdef");
  assert(check.showFingerprint(false) && !check.showFingerprint(true));
  check.card = Copy::Changed;
  assert(!check.showFingerprint(false));
  check.card = Copy::Missing;
  assert(!check.showFingerprint(false));
  check.card = Copy::Verified;
  check.journal = Status::Active;
  assert(!check.showFingerprint(false));
  check.journal = Status::Idle;
  check.slot = Image::Reserve;
  assert(!check.showFingerprint(false));
  check.space.usable = 44;
  assert(!strcmp(check.blocker(), "NVS space low"));
  assert(!writes && !commits && !handles);
}

void slotIdentity() {
  Contents slot;
  Manifest image = {};
  unsigned calls = 0;
  bool utility = false;
  const auto lookup = [&](Manifest& found, uint32_t build, const uint8_t* hash) {
    ++calls;
    found.bytes[10] = 1;
    found.bytes[12] = 7;

    return utility ? !build && hash == slot.hash : build == 42 && !hash;
  };

  assert(identifyA(slot, image, lookup) == Image::Unknown);
  slot.erasedTail = true;
  assert(identifyA(slot, image, lookup) == Image::Empty && !calls);
  slot.size = 65536;
  slot.build = 42;
  assert(identifyA(slot, image, lookup) == Image::Unknown);
  slot.hash[0] = 7;
  assert(identifyA(slot, image, lookup) == Image::Reserve);
  slot.build = 43;
  assert(identifyA(slot, image, lookup) == Image::Unknown);
  utility = true;
  assert(identifyA(slot, image, lookup) == Image::Utility);
  slot.size += 16;
  assert(identifyA(slot, image, lookup) == Image::Unknown);
  slot.size = 65536;
  slot.build = 0;
  assert(identifyA(slot, image, lookup) == Image::Utility);
  slot.hash[0] = 8;
  assert(identifyA(slot, image, lookup) == Image::Unknown);
}

void failures() {
  JournalNvs nvs;
  uint8_t data[stepBytes] = {};
  size_t size = sizeof(data);
  const char* key = "otaCycle0";
  stats = {420, 210, 630};
  assert(nvs.ready(sizeof(Binding)));
  statsResult = Failure;
  assert(!JournalSpace::measure().known);
  assert(!nvs.put(key, data, size) && !writes);
  statsResult = ESP_OK;
  stats = {500, 130, 630};
  assert(!nvs.put(key, data, size) && !writes);
  stats = {456, 174, 630};
  openResult = Failure;
  assert(!nvs.put(key, data, size) && !writes);
  assert(!strcmp(nvs.error, "NVS open failed"));
  assert(nvs.get(key, data, size) == Read::Error);
  openResult = ESP_OK;

  for (int result : {ESP_ERR_NVS_NOT_ENOUGH_SPACE, ESP_ERR_NVS_NO_FREE_PAGES, Failure}) {
    writeResult = result;
    assert(!nvs.put(key, data, size) && !commits && !handles);
    assert(!strcmp(nvs.error, result == Failure ? "NVS write failed" : "NVS allocation failed"));
  }

  writeResult = ESP_OK;
  commitResult = Failure;
  assert(!nvs.put(key, data, size) && commits == 1);
  assert(!strcmp(nvs.error, "NVS commit failed"));
  commitResult = ESP_OK;
  assert(nvs.put(key, data, size) && writes == 5 && commits == 2);
  readResult = ESP_ERR_NVS_NOT_FOUND;
  assert(nvs.get(key, data, size) == Read::Missing && !nvs.error);
  readResult = Failure;
  assert(nvs.get(key, data, size) == Read::Error && !handles);
  assert(!strcmp(nvs.error, "NVS read failed"));
}

void retirement() {
  JournalNvs nvs;
  const auto before = commits;
  const auto puts = writes;
  bindingSize = sizeof(Binding);
  readResult = Failure;
  assert(!nvs.eraseBinding() && !handles && !erases);
  readResult = ESP_OK;
  --bindingSize;
  assert(!nvs.eraseBinding() && !handles && !erases);
  bindingSize = sizeof(Binding);
  eraseResult = Failure;
  assert(!nvs.eraseBinding() && !handles && erases == 1 && commits == before);
  eraseResult = ESP_OK;
  commitResult = Failure;
  assert(!nvs.eraseBinding() && !handles && bindingSize == sizeof(Binding));
  commitResult = ESP_OK;
  lostErase = true;
  assert(!nvs.eraseBinding() && !handles && bindingSize == sizeof(Binding));
  lostErase = false;
  assert(nvs.eraseBinding() && !bindingSize && erases == 4 && commits == before + 3);
  assert(nvs.eraseBinding() && erases == 4 && commits == before + 3);
  assert(!handles && writes == puts);
}

int main() {
  capacity();
  readiness();
  slotIdentity();
  failures();
  retirement();
}
