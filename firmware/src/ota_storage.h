#pragma once

#include <mbedtls/md.h>
#include <mbedtls/pk.h>
#include <mbedtls/sha256.h>
#include <nvs.h>
#include <esp_image_format.h>
#include "ota_journal.h"

namespace Ota {
namespace Cycle {
// Call only after checking the domain, available length and signature bounds
inline bool verifySignature(const uint8_t* bytes, size_t n) {
  uint8_t hash[32];
  mbedtls_pk_context pk;
  mbedtls_pk_init(&pk);
  const auto* key = reinterpret_cast<const uint8_t*>(otaPublicKey);
  const bool valid = !mbedtls_sha256_ret(bytes, n, hash, 0) &&
                     !mbedtls_pk_parse_public_key(&pk, key, sizeof(otaPublicKey)) &&
                     !mbedtls_pk_verify(&pk, MBEDTLS_MD_SHA256, hash, sizeof(hash), bytes + n + 1, bytes[n]);
  mbedtls_pk_free(&pk);

  return valid;
}

struct Journal {
  Read read(unsigned index, Record& data) const {
    nvs_handle_t handle;

    if (nvs_open("agentdeck", NVS_READONLY, &handle) != ESP_OK) {
      return Read::Error;
    }

    size_t count = sizeof(data);
    const auto error = nvs_get_blob(handle, index ? "otaCycle1" : "otaCycle0", &data, &count);
    nvs_close(handle);

    if (error == ESP_ERR_NVS_NOT_FOUND) {
      return Read::Missing;
    }

    return error == ESP_OK && count == sizeof(data) ? Read::Found : Read::Error;
  }

  bool write(unsigned index, const Record& data) const {
    // Leave space for the next copy and for normal settings writes
    nvs_stats_t stats;
    nvs_handle_t handle;
    constexpr size_t entries = (sizeof(Record) + 31) / 32 + 4;
    const size_t copies = data.generation < 3 ? 5 - data.generation : 2;

    if (nvs_get_stats(nullptr, &stats) != ESP_OK ||
        stats.free_entries < copies * entries ||
        nvs_open("agentdeck", NVS_READWRITE, &handle) != ESP_OK) {
      return false;
    }

    const bool ok = nvs_set_blob(handle, index ? "otaCycle1" : "otaCycle0", &data, sizeof(data)) == ESP_OK &&
                    nvs_commit(handle) == ESP_OK;
    nvs_close(handle);

    return ok;
  }

  bool authenticate(const Record& data, uint8_t* hash) const {
    const auto* sha = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);

    return sha && !mbedtls_md_hmac(sha, pairKey, sizeof(pairKey), reinterpret_cast<const uint8_t*>(&data),
                                  offsetof(Record, tag), hash);
  }

  bool seal(Record& data) const {
    return authenticate(data, data.tag);
  }

  bool authentic(const Record& data) const {
    uint8_t hash[32];

    return authenticate(data, hash) && !memcmp(hash, data.tag, sizeof(hash));
  }
};

struct FileHash {
  mbedtls_sha256_context context;

  FileHash() { mbedtls_sha256_init(&context); }
  ~FileHash() { mbedtls_sha256_free(&context); }

  bool start() { return !mbedtls_sha256_starts_ret(&context, 0); }
  bool add(const uint8_t* bytes, size_t n) { return !mbedtls_sha256_update_ret(&context, bytes, n); }
  bool finish(uint8_t* hash) { return !mbedtls_sha256_finish_ret(&context, hash); }
};

inline bool inspectFlash(const esp_partition_t* slot, uint8_t* buffer, size_t capacity, Contents& out) {
  out = {};

  if (!slot || slot->size != 0x180000 || slot->type != ESP_PARTITION_TYPE_APP || slot->encrypted ||
      !((slot->subtype == ESP_PARTITION_SUBTYPE_APP_OTA_0 && slot->address == 0x270000) ||
        (slot->subtype == ESP_PARTITION_SUBTYPE_APP_OTA_2 && slot->address == 0x530000))) {
    return false;
  }

  esp_image_metadata_t image = {};
  const esp_partition_pos_t range = {slot->address, slot->size};
  const bool valid = esp_image_verify(ESP_IMAGE_VERIFY_SILENT, &range, &image) == ESP_OK;
  const auto read = [slot](size_t pos, uint8_t* data, size_t size) {
    return esp_partition_read(slot, pos, data, size) == ESP_OK;
  };
  FileHash hash;

  return inspectSlot(read, valid ? image.image_len : 0, hash, buffer, capacity, out);
}

using Consumer = bool (*)(const uint8_t*, size_t);

struct CardFile {
  FsFile file;
  uint32_t mount;
  uint32_t started = millis();
  Consumer consume;

  bool sameCard() const {
    return millis() - started < 90000 && NoticeLog::state.load() == NoticeLog::Ready &&
           NoticeLog::mountId.load() == mount && NoticeLog::sameCard();
  }

  bool open(const char* name) {
    char path[sizeof("/Utilities/") + nameBytes];
    snprintf(path, sizeof(path), "/Utilities/%s", name);

    if (!file.open(&NoticeLog::card, path, O_RDONLY)) {
      return false;
    }

    char actual[nameBytes + 1] = {};

    if (!file.isFile() || !file.getName(actual, sizeof(actual)) || strcmp(actual, name)) {
      file.close();

      return false;
    }

    return true;
  }

  uint64_t size() const { return file.fileSize(); }

  bool read(uint8_t* data, size_t n) {
    return file.read(data, n) == int(n) && (!consume || consume(data, n));
  }

  bool close() { return file.close(); }
};

// The SD worker owns the job between Queued and Done, including all access to the mounted CID
struct CardCheck {
  enum Job { Idle, Queued, Reading, Done };
  std::atomic<Job> job{Idle};
  Manifest utility;
  uint32_t mount, submitted;
  uint8_t expected[cardBytes], observed[cardBytes];
  Copy result;
  Consumer consume;

  bool submit(const Manifest& image, const uint8_t* card, Consumer sink = nullptr) {
    if (job.load() != Idle || !image.valid(Kind::Utility, verifySignature) ||
        NoticeLog::state.load() != NoticeLog::Ready) {
      return false;
    }

    utility = image;
    consume = sink;
    memcpy(expected, card, sizeof(expected));
    mount = NoticeLog::mountId.load();
    submitted = millis();
    job.store(Queued);

    return true;
  }

  Copy check() {
    CardFile source;
    source.mount = mount;
    source.consume = consume;
    const uint8_t empty[cardBytes] = {};
    uint8_t id[32];

    if (!source.sameCard() ||
        mbedtls_sha256_ret(reinterpret_cast<const uint8_t*>(&NoticeLog::mountedId), sizeof(NoticeLog::mountedId), id, 0)) {
      return Copy::Missing;
    }

    memcpy(observed, id, sizeof(observed));

    if (memcmp(expected, empty, sizeof(expected)) && memcmp(expected, observed, sizeof(expected))) {
      return Copy::Changed;
    }

    FileHash hash;
    uint8_t buffer[1024];

    return checkCopy(utility, source, hash, buffer, sizeof(buffer));
  }

  bool take(Copy& status, uint8_t* card) {
    // Only cancel a queued job. The worker may already be writing the inactive slot
    Job waiting = Queued;

    if (millis() - submitted >= 10000 && job.compare_exchange_strong(waiting, Idle)) {
      status = Copy::Missing;

      return true;
    }

    if (job.load() != Done) {
      return false;
    }

    status = mount == NoticeLog::mountId.load() && NoticeLog::state.load() == NoticeLog::Ready ?
             result : Copy::Missing;

    if (status == Copy::Verified) {
      memcpy(card, observed, sizeof(observed));
    }

    job.store(Idle);

    return true;
  }
} cardCheck;

void serviceCard() {
  CardCheck::Job waiting = CardCheck::Queued;

  if (cardCheck.job.compare_exchange_strong(waiting, CardCheck::Reading)) {
    cardCheck.result = cardCheck.check();
    cardCheck.job.store(CardCheck::Done);
  }
}
}
}
