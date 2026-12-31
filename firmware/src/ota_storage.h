#pragma once

#include <mbedtls/md.h>
#include <mbedtls/pk.h>
#include <mbedtls/sha256.h>
#include <nvs.h>
#include <esp_image_format.h>
#include "ota_nvs.h"
#include "ota_backup.h"
#include "storage_usage.h"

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

struct JournalBlobs : JournalNvs {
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

using Journal = CompactJournal<JournalBlobs>;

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

// Owned by the SD worker. Only an explicitly confirmed job receives a slot to read
struct BackupStore : CardFile {
  const esp_partition_t* slot = nullptr;
  bool needFolder = false, staged = false, failedOpen = false;
  static constexpr const char* tempName() { return "ADBACK.TMP"; }
  static constexpr const char* tempPath() { return "/Utilities/ADBACK.TMP"; }

  bool open(const char* name) {
    failedOpen = !CardFile::open(staged ? tempName() : name);

    return !failedOpen;
  }

  BackupResult inspect(const char* name) {
    using Result = BackupResult;
    auto& card = NoticeLog::card;
    FsFile dir, item;

    if (!sameCard() || card.card()->errorCode()) {
      return Result::Error;
    }

    needFolder = !dir.open(&card, "/Utilities", O_RDONLY);

    if ((needFolder && !dir.openRoot(&card)) || !dir.isDir()) {
      dir.close();

      return Result::Error;
    }

    auto result = Result::Offer;

    for (unsigned i = 0; item.openNext(&dir, O_RDONLY); ++i) {
      char actual[256];
      const bool named = item.getName(actual, sizeof(actual));

      if (!item.close() || !named || i >= 512 || !sameCard()) {
        result = Result::Error;
        break;
      }

      if (!strcasecmp(actual, needFolder ? "Utilities" : name)) {
        result = Result::Error;
        break;
      }

      if (!needFolder && !strcasecmp(actual, tempName())) {
        result = Result::Temporary;
        break;
      }
    }

    const bool clean = !dir.getError();

    return dir.close() && clean && sameCard() && !card.card()->errorCode() ? result : Result::Error;
  }

  bool space(uint64_t& bytes, uint32_t& cluster) {
    auto& card = NoticeLog::card;
    Storage::Allocation scan;

    if (!scan.begin(card)) {
      return false;
    }

    alignas(4) static uint8_t data[2048];

    while (scan.remaining) {
      const unsigned n = min(scan.remaining, uint32_t(sizeof(data) / 512));

      if (!sameCard() || !card.card()->readSectors(scan.sector, data, n)) {
        return false;
      }

      for (unsigned i = 0; i < n; ++i) {
        scan.consume(data + i * 512);
      }

      if (scan.remaining % 64 < n) {
        delay(1);
      }
    }

    bytes = scan.freeBytes();
    cluster = scan.clusterBytes;

    return !card.card()->errorCode();
  }

  bool create() {
    auto& card = NoticeLog::card;

    if (!slot || !sameCard() || (needFolder && !card.mkdir("/Utilities", false))) {
      return false;
    }

    staged = true;

    return sameCard() && file.open(&card, tempPath(), O_WRONLY | O_CREAT | O_EXCL);
  }

  bool copyBlock(size_t pos, uint8_t* buffer, size_t count) {
    if (!(pos % 32768)) {
      delay(1);
    }

    return esp_partition_read(slot, pos, buffer, count) == ESP_OK && file.write(buffer, count) == count;
  }

  bool publish(const char* name) {
    char path[sizeof("/Utilities/") + nameBytes];
    snprintf(path, sizeof(path), "/Utilities/%s", name);
    auto& card = NoticeLog::card;
    // SdFat also opens the destination with O_EXCL for FAT and exFAT renames
    staged = false;

    return !card.exists(path) && !card.card()->errorCode() && sameCard() && card.rename(tempPath(), path);
  }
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
  enum Task { Check, Preview, Save } task;
  BackupResult outcome;
  uint64_t freeBytes;
  const esp_partition_t* slot;

  bool submit(const Manifest& image, const uint8_t* card, Consumer sink = nullptr,
              Task kind = Check, const esp_partition_t* sourceSlot = nullptr, uint32_t reviewedMount = 0) {
    if (job.load() != Idle || !image.valid(Kind::Utility, verifySignature) ||
        NoticeLog::state.load() != NoticeLog::Ready) {
      return false;
    }

    mount = NoticeLog::mountId.load();

    if (kind == Save && (!sourceSlot || !reviewedMount || reviewedMount != mount)) {
      return false;
    }

    utility = image;
    consume = sink;
    task = kind;
    slot = sourceSlot;
    outcome = BackupResult::Error;
    freeBytes = 0;
    memcpy(expected, card, sizeof(expected));
    submitted = millis();
    job.store(Queued);

    return true;
  }

  Copy check() {
    BackupStore source;
    source.mount = mount;
    source.consume = consume;
    const uint8_t empty[cardBytes] = {};
    uint8_t id[32];

    if (!source.sameCard() ||
        mbedtls_sha256_ret(reinterpret_cast<const uint8_t*>(&NoticeLog::mountedId), sizeof(NoticeLog::mountedId), id, 0)) {
      return Copy::Missing;
    }

    memcpy(observed, id, sizeof(observed));

    if ((task == Save && !memcmp(expected, empty, sizeof(expected))) ||
        (memcmp(expected, empty, sizeof(expected)) && memcmp(expected, observed, sizeof(expected)))) {
      return Copy::Changed;
    }

    FileHash hash;
    alignas(4) uint8_t buffer[1024];

    if (task != Check) {
      source.slot = slot;
      outcome = backupFile(utility, source, hash, buffer, sizeof(buffer), freeBytes, task == Save);

      return outcome == BackupResult::Saved || outcome == BackupResult::Present ? Copy::Verified : Copy::Missing;
    }

    return checkCopy(utility, source, hash, buffer, sizeof(buffer));
  }

  bool take(Copy& status, uint8_t* card) {
    // Only cancel a queued job. The worker may already be writing the inactive slot
    Job waiting = Queued;

    if (millis() - submitted >= 10000 && job.compare_exchange_strong(waiting, Idle)) {
      outcome = BackupResult::Error;
      status = Copy::Missing;

      return true;
    }

    if (job.load() != Done) {
      return false;
    }

    const bool current = mount == NoticeLog::mountId.load() && NoticeLog::state.load() == NoticeLog::Ready;
    status = current ? result : Copy::Missing;

    if (!current) {
      outcome = BackupResult::Error;
    }

    if (status == Copy::Verified || outcome == BackupResult::Offer) {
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
