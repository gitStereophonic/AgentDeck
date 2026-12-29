#pragma once

#include <mbedtls/md.h>
#include <mbedtls/platform_util.h>

namespace Offline {
constexpr int capacity = 40, slots = capacity + 1;
constexpr int bytes = Inbox::cacheBytes;
constexpr char path[] = "/ADCACHE1.BIN";
constexpr char signature[512] = "AgentDeck encrypted conversations v1";
constexpr char domain[] = "AgentDeck/offline-cache/v1";

struct Header {
  uint8_t agent, key[8];
  uint32_t saved;
  int16_t zone;
  uint8_t count;
  char project[18], title[65];

  bool matches(uint8_t id, const uint8_t* other) const {
    return saved && agent == id && !memcmp(key, other, 8);
  }
} __attribute__((packed));

struct Record {
  uint8_t flags;
  uint32_t time;
  uint16_t length;
} __attribute__((packed));

struct Snapshot {
  Header header;
  uint8_t body[bytes - 28 - sizeof(Header)];

  const Record* at(int index) const {
    size_t pos = 0;

    for (int i = 0; i <= index && pos + sizeof(Record) <= sizeof(body); i++) {
      const Record* item = reinterpret_cast<const Record*>(body + pos);
      pos += sizeof(Record) + item->length;

      if (pos > sizeof(body) || !item->length || (item->flags & ~5)) {
        return nullptr;
      }

      if (i == index) {
        return item;
      }
    }

    return nullptr;
  }

  bool crypt(uint8_t* block, bool seal) {
    mbedtls_gcm_context ctx;
    mbedtls_gcm_init(&ctx);
    uint8_t derived[32] = {};
    const auto* sha = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
    bool ok = sha && !mbedtls_md_hmac(sha, pairKey, 32, reinterpret_cast<const uint8_t*>(domain),
      sizeof(domain) - 1, derived) && !mbedtls_gcm_setkey(&ctx, MBEDTLS_CIPHER_ID_AES, derived, 256);

    if (ok && seal) {
      esp_fill_random(block, 12);
      ok = !mbedtls_gcm_crypt_and_tag(&ctx, MBEDTLS_GCM_ENCRYPT, sizeof(*this), block, 12, nullptr, 0,
        reinterpret_cast<const uint8_t*>(this), block + 28, 16, block + 12);
    } else if (ok) {
      ok = !mbedtls_gcm_auth_decrypt(&ctx, sizeof(*this), block, 12, nullptr, 0, block + 12, 16,
        block + 28, reinterpret_cast<uint8_t*>(this));
    }

    mbedtls_gcm_free(&ctx);
    mbedtls_platform_zeroize(derived, sizeof(derived));

    return ok;
  }

  bool decode(uint8_t* block) {
    return crypt(block, false) && header.agent < 2 && header.saved >= Remote::clockFloor &&
      header.zone >= -720 && header.zone <= 840 && !header.project[17] && !header.title[64] &&
      (header.count ? header.count <= 6 && at(header.count - 1) : !header.project[0]);
  }

  bool contentId(uint8_t* output) const {
    const auto* sha = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
    uint8_t digest[32];

    if (!sha || mbedtls_md(sha, body, sizeof(body), digest)) {
      return false;
    }

    memcpy(output, digest, sizeof(CacheProof::content));

    return true;
  }

  // A zero-count slot keeps a fingerprint in place of the title, never the message
  bool fingerprint(uint8_t* digest) const {
    const Record* latest = at(0);
    const auto* sha = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);

    return latest && sha && !mbedtls_md(sha, body, sizeof(Record) + latest->length, digest);
  }
};

static_assert(sizeof(Header) == 99 && sizeof(Record) == 7 && sizeof(Snapshot) == bytes - 28, "Cache format");

enum Job { Idle, Scan, Save, Read, Clear, Remove, Done };
std::atomic<Job> job{Idle};
Job pendingJob;
uint32_t mounted;
int target;
uint8_t expected[9];
bool success, damaged, suppressed;
std::unique_ptr<uint8_t[]> encrypted;
std::unique_ptr<Snapshot> snapshot;
Header catalog[slots];

// The UI yields the catalog during scanning and the buffers during any card job
void submit(Job action, int slot = 0) {
  target = slot;
  pendingJob = action;
  job.store(action);
}

bool blank(FsFile& file, uint8_t* block) {
  memset(block, 0, bytes);

  for (int i = 0; i < slots; i++) {
    if (!NoticeLog::sameCard() || file.write(block, bytes) != bytes) {
      return false;
    }
  }

  return file.sync();
}

bool removeChat(FsFile& file, uint8_t* block) {
  Header marker = catalog[target];
  uint8_t digest[32];

  if (!marker.count || file.read(block, bytes) != bytes || !snapshot->decode(block) ||
      memcmp(&marker, &snapshot->header, sizeof(Header)) || !snapshot->fingerprint(digest)) {
    return false;
  }

  // A previous copy can still occupy the spare slot after an interrupted replacement
  for (int i = 0; i < slots; i++) {
    if (i == target || catalog[i].saved) {
      continue;
    }

    const size_t offset = sizeof(signature) + i * bytes;

    if (!NoticeLog::sameCard() || !file.seekSet(offset) || file.read(block, bytes) != bytes) {
      return false;
    }

    if (snapshot->decode(block) && snapshot->header.matches(marker.agent, marker.key)) {
      memset(block, 0, bytes);

      if (!NoticeLog::sameCard() || !file.seekSet(offset) || file.write(block, bytes) != bytes) {
        return false;
      }
    }
  }

  marker.count = 0;
  memset(marker.project, 0, sizeof(marker.project));
  memset(marker.title, 0, sizeof(marker.title));
  memcpy(marker.title, digest, sizeof(digest));
  snapshot->header = marker;
  memset(snapshot->body, 0, sizeof(snapshot->body));

  return file.sync() && snapshot->crypt(block, true) && NoticeLog::sameCard() &&
    file.seekSet(sizeof(signature) + target * bytes) && file.write(block, bytes) == bytes && file.sync();
}

bool accessFile(FsFile& file, Job action, uint8_t* block) {
  auto& card = NoticeLog::card;

  if (mounted != NoticeLog::mountId.load() || !NoticeLog::sameCard()) {
    return false;
  }

  if (action == Scan && !card.exists(path)) {
    return file.open(&card, path, O_RDWR | O_CREAT | O_EXCL) &&
      file.write(signature, sizeof(signature)) == sizeof(signature) && blank(file, block);
  }

  char header[sizeof(signature)];

  if (!file.open(&card, path, O_RDWR) || file.fileSize() != sizeof(signature) + slots * bytes ||
      file.read(header, sizeof(header)) != sizeof(header) || memcmp(header, signature, sizeof(header))) {
    return false;
  }

  if (action == Clear) {
    return blank(file, block);
  }

  if (action == Scan) {
    bool found = false;

    for (int i = 0; i < slots; i++) {
      if (!NoticeLog::sameCard() || file.read(block, bytes) != bytes) {
        return false;
      }

      if (snapshot->decode(block)) {
        found = true;
        catalog[i] = snapshot->header;
      } else if (std::any_of(block, block + bytes, [](uint8_t b) { return b != 0; })) {
        damaged = true;
      }
    }

    // A nonempty file with no authenticated entries could belong to a different pairing
    return found || !damaged;
  }

  if (!file.seekSet(sizeof(signature) + target * bytes)) {
    return false;
  }

  if (action == Read) {
    return catalog[target].count && file.read(block, bytes) == bytes && snapshot->decode(block) &&
      !memcmp(&catalog[target], &snapshot->header, sizeof(Header));
  }

  if (action == Remove) {
    return removeChat(file, block);
  }

  suppressed = false;

  if (!snapshot->decode(block) || !snapshot->header.count || !snapshot->header.matches(expected[0], expected + 1)) {
    return false;
  }

  for (const Header& row : catalog) {
    if (!row.count && row.matches(expected[0], expected + 1)) {
      uint8_t digest[32];

      if (!snapshot->fingerprint(digest)) {
        return false;
      }

      if (!memcmp(row.title, digest, sizeof(digest))) {
        suppressed = true;

        return true;
      }
    }
  }

  return NoticeLog::sameCard() && file.write(block, bytes) == bytes && file.sync();
}

// Called exclusively by the notification worker, which owns the SPI bus
void serviceCard() {
  const Job action = job.load();

  if (action == Idle || action == Done) {
    return;
  }

  if (NoticeLog::state.load() != NoticeLog::Ready || mounted != NoticeLog::mountId.load()) {
    success = false;
    encrypted.reset();
    job.store(Done);

    return;
  }

  FsFile file;
  snapshot.reset(new (std::nothrow) Snapshot);

  if (action != Save) {
    encrypted.reset(new (std::nothrow) uint8_t[bytes]);
  }

  success = snapshot && encrypted && accessFile(file, action, encrypted.get() + (action == Save ? 3 : 0));

  if (file.isOpen() && !file.close()) {
    success = false;
  }

  if (!success) {
    NoticeLog::checkCard.store(true);
  }

  encrypted.reset();
  job.store(Done);
}
}
