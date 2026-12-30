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
unsigned handles, writes, commits;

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

int nvs_get_blob(nvs_handle_t handle, const char*, void*, size_t*) {
  assert(handle == NVS_READONLY);

  return readResult;
}

int nvs_set_blob(nvs_handle_t handle, const char*, const void*, size_t) {
  assert(handle == NVS_READWRITE);
  ++writes;

  return writeResult;
}

int nvs_commit(nvs_handle_t handle) {
  assert(handle == NVS_READWRITE);
  ++commits;

  return commitResult;
}

void nvs_close(nvs_handle_t) {
  assert(handles);
  --handles;
}

#include "../src/ota_nvs.h"

using namespace Ota::Cycle;

void capacity() {
  JournalNvs nvs;
  assert(nvs.ready(stepBytes));
  assert(!nvs.ready(sizeof(Binding)));
  assert(!strcmp(nvs.error, "NVS space low - OTA paused"));
  assert(!nvs.ready(sizeof(Record)));

  for (size_t available = 0; available <= 630; ++available) {
    stats = {630 - available, available, 630};
    assert(nvs.ready(stepBytes) == (available >= 146));
    assert(nvs.ready(sizeof(Binding)) == (available >= 171));
  }

  for (auto invalid : {nvs_stats_t{0, 126, 126}, {0, 631, 631}, {0, 631, 630}, {2, 630, 630}}) {
    stats = invalid;
    assert(!nvs.ready(stepBytes));
    assert(!strcmp(nvs.error, "NVS stats unavailable"));
  }
}

void failures() {
  JournalNvs nvs;
  uint8_t data[stepBytes] = {};
  size_t size = sizeof(data);
  const char* key = "otaCycle0";
  stats = {420, 210, 630};
  assert(nvs.ready(sizeof(Binding)));
  statsResult = Failure;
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

int main() {
  capacity();
  failures();
}
