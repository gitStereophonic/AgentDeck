#pragma once

#include "ota_journal.h"

namespace Ota {
namespace Cycle {
// NVS reports the spare page used for compaction as free. A blob also
// occupies a chunk header and an index, plus a header if the binding splits
struct JournalNvs {
  const char* error = nullptr;

  const char* reason(const char* fallback) const {
    return error ? error : fallback;
  }

  bool ready(size_t bytes) {
    constexpr size_t pageEntries = 126;
    constexpr size_t marker = (stepBytes + 31) / 32 + 2;
    constexpr size_t binding = (sizeof(Binding) + 31) / 32 + 3;
    nvs_stats_t stats = {};
    error = nullptr;

    if ((bytes != stepBytes && bytes != sizeof(Binding)) ||
        nvs_get_stats(nullptr, &stats) != ESP_OK || stats.total_entries < 2 * pageEntries ||
        stats.total_entries % pageEntries || stats.free_entries > stats.total_entries ||
        stats.used_entries != stats.total_entries - stats.free_entries) {
      error = "NVS stats unavailable";

      return false;
    }

    // Budget both checkpoints, a replacement and room for settings writes
    const size_t needed = (bytes == stepBytes ? 0 : binding) + 3 * marker + 8;

    if (stats.free_entries < pageEntries + needed) {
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
