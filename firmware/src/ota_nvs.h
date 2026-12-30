#pragma once

#include "ota_journal.h"

namespace Ota {
namespace Cycle {
// NVS reports the spare page used for compaction as free. A blob also
// occupies a chunk header and an index, plus a header if the binding splits
struct JournalSpace {
  static constexpr size_t page = 126;
  static constexpr size_t marker = (stepBytes + 31) / 32 + 2;
  static constexpr size_t binding = (sizeof(Binding) + 31) / 32 + 3;
  // Budget both checkpoints, a replacement and room for settings writes
  static constexpr size_t progress = 3 * marker + 8;
  static constexpr size_t start = binding + progress;
  size_t usable;
  bool known;

  static JournalSpace measure() {
    nvs_stats_t stats = {};

    if (nvs_get_stats(nullptr, &stats) != ESP_OK || stats.total_entries < 2 * page ||
        stats.total_entries % page || stats.free_entries > stats.total_entries ||
        stats.used_entries != stats.total_entries - stats.free_entries) {
      return {};
    }

    return {stats.free_entries > page ? stats.free_entries - page : 0, true};
  }

  bool fits(size_t bytes) const {
    return known && ((bytes == stepBytes && usable >= progress) ||
                     (bytes == sizeof(Binding) && usable >= start));
  }
};

struct JournalNvs {
  const char* error = nullptr;

  const char* reason(const char* fallback) const {
    return error ? error : fallback;
  }

  bool ready(size_t bytes) {
    const auto space = JournalSpace::measure();
    error = nullptr;

    if (!space.known || (bytes != stepBytes && bytes != sizeof(Binding))) {
      error = "NVS stats unavailable";

      return false;
    }

    if (!space.fits(bytes)) {
      error = "NVS space low - OTA paused";

      return false;
    }

    return true;
  }

  Read get(const char* key, void* data, size_t& count) {
    nvs_handle_t handle;

    if (nvs_open("agentdeck", NVS_READONLY, &handle) != ESP_OK) {
      error = "NVS open failed";

      return Read::Error;
    }

    const auto result = nvs_get_blob(handle, key, data, &count);
    nvs_close(handle);

    if (result == ESP_ERR_NVS_NOT_FOUND) {
      return Read::Missing;
    }

    if (result != ESP_OK) {
      error = "NVS read failed";

      return Read::Error;
    }

    return Read::Found;
  }

  // Only the shared OTA blob can be released, never the journal or settings
  bool eraseBinding() {
    size_t bytes = 0;
    const auto found = get(bindingKey, nullptr, bytes);

    if (found == Read::Missing) {
      return true;
    }

    if (found != Read::Found || bytes != sizeof(Binding)) {
      return false;
    }

    nvs_handle_t handle;

    if (nvs_open("agentdeck", NVS_READWRITE, &handle) != ESP_OK) {
      return false;
    }

    const bool removed = nvs_erase_key(handle, bindingKey) == ESP_OK && nvs_commit(handle) == ESP_OK;
    nvs_close(handle);

    return removed && get(bindingKey, nullptr, bytes) == Read::Missing;
  }

  bool put(const char* key, const void* data, size_t count) {
    nvs_handle_t handle;

    if (!ready(count)) {
      return false;
    }

    if (nvs_open("agentdeck", NVS_READWRITE, &handle) != ESP_OK) {
      error = "NVS open failed";

      return false;
    }

    // Aggregate capacity cannot prove that NVS can allocate a chunk
    const auto result = nvs_set_blob(handle, key, data, count);

    if (result == ESP_ERR_NVS_NOT_ENOUGH_SPACE || result == ESP_ERR_NVS_NO_FREE_PAGES) {
      error = "NVS allocation failed";
    } else if (result != ESP_OK) {
      error = "NVS write failed";
    } else if (nvs_commit(handle) != ESP_OK) {
      error = "NVS commit failed";
    }

    nvs_close(handle);

    return !error;
  }
};
}
}
