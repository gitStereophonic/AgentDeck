#pragma once

#include <mbedtls/md.h>
#include <mbedtls/platform_util.h>

namespace VoiceStore {
constexpr int capacity = 8, blockBytes = 1024, maxBlocks = 937;
constexpr char domain[] = "AgentDeck/voice-outbox/v1";
enum Status : uint8_t { Empty, Partial, Audio, Draft, Locked, Foreign };
enum Job { Idle, Scan, Start, Capture, Upload, Change, Done };
enum Stop { Continue, Finish, Abort };

struct Entry {
  uint8_t id[16];
  Status status;
  uint8_t agent;
  uint8_t key[8];
  char project[18], title[65];
  uint32_t created;
  uint16_t blocks;
  char text[769];

  bool valid() const {
    return status <= Locked && agent <= 2 && !project[17] && !title[64] && !text[768] &&
      blocks <= maxBlocks && (status < Audio || blocks >= 10) && (status < Draft || *text);
  }
};

struct Block {
  uint8_t data[blockBytes];
};

struct Packet {
  uint8_t nonce[12], tag[16], data[blockBytes];
};

static_assert(sizeof(Entry) <= blockBytes && sizeof(Packet) == 1052, "Voice record sizes");
constexpr int headerBytes = 28 + sizeof(Entry);

// Only the SD worker touches file, cipher and scratch buffers
FsFile file;
mbedtls_gcm_context cipher;
Packet packet;
Block block;
Entry previous;
bool initialized;

bool initCipher() {
  if (!initialized) {
    const auto* sha = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
    uint8_t key[32] = {};
    mbedtls_gcm_init(&cipher);
    initialized = sha && !mbedtls_md_hmac(sha, pairKey, 32, reinterpret_cast<const uint8_t*>(domain),
      sizeof(domain) - 1, key) && !mbedtls_gcm_setkey(&cipher, MBEDTLS_CIPHER_ID_AES, key, 256);
    mbedtls_platform_zeroize(key, sizeof(key));

    if (!initialized) {
      mbedtls_gcm_free(&cipher);
    }
  }

  return initialized;
}

// Bind every audio block to its slot, recording and position, reserving index zero for metadata
bool transfer(bool write, int slot, Entry& entry, uint16_t index = 0) {
  uint8_t aad[19] = {uint8_t(slot), uint8_t(index), uint8_t(index >> 8)};
  const size_t length = index ? blockBytes : sizeof(Entry);
  auto* data = index ? block.data : reinterpret_cast<uint8_t*>(&entry);

  if (index) {
    memcpy(aad + 3, entry.id, sizeof(entry.id));
  }

  if (write) {
    esp_fill_random(packet.nonce, sizeof(packet.nonce));

    return !mbedtls_gcm_crypt_and_tag(&cipher, MBEDTLS_GCM_ENCRYPT, length, packet.nonce, 12,
      aad, sizeof(aad), data, packet.data, 16, packet.tag) && file.write(&packet, 28 + length) == 28 + length;
  }

  return file.read(&packet, 28 + length) == int(28 + length) &&
    !mbedtls_gcm_auth_decrypt(&cipher, length, packet.nonce, 12, aad, sizeof(aad), packet.tag, 16,
      packet.data, data) && (index || entry.valid());
}

// A single producer and consumer share the FIFO in one direction at a time
std::atomic<Job> job{Idle};
std::atomic<Stop> stop{Continue};
QueueHandle_t fifo;
uint32_t mount;
int target;
Entry entries[capacity], pending;
bool success, changed;
int position;

bool submit(Job action, int slot, const Entry& value) {
  if (job.load() != Idle || slot < 0 || slot >= capacity || NoticeLog::state.load() != NoticeLog::Ready) {
    return false;
  }

  if (action == Start || action == Upload) {
    fifo = xQueueCreate(10, blockBytes);

    if (!fifo) {
      return false;
    }
  }

  target = slot;
  pending = value;
  mount = NoticeLog::mountId.load();
  position = 0;
  stop.store(Continue);
  job.store(action);

  return true;
}

// Call only after any network reader has finished using the FIFO
bool collect() {
  if (job.load() != Done) {
    return false;
  }

  if (fifo) {
    vQueueDelete(fifo);
    fifo = nullptr;
  }

  const bool ok = success && mount == NoticeLog::mountId.load() && NoticeLog::state.load() == NoticeLog::Ready;

  if (ok && changed) {
    entries[target] = pending;
  }

  pending = {};
  job.store(Idle);

  return ok;
}

void complete(bool ok) {
  if (file.isOpen() && !file.close()) {
    ok = false;
  }

  changed = job.load() != Scan && job.load() != Upload;

  if (!ok) {
    NoticeLog::checkCard.store(true);
  }

  mbedtls_platform_zeroize(&block, sizeof(block));
  previous = {};
  success = ok;
  job.store(Done);
}

using SlotPath = char[sizeof("/ADVOIC0.BIN")];

void slotPath(SlotPath& path, int slot) {
  strcpy(path, "/ADVOIC0.BIN");
  path[7] = '0' + slot;
}

bool openSlot(int slot, Entry& row, bool scan) {
  SlotPath path;
  slotPath(path, slot);

  if (!NoticeLog::card.exists(path)) {
    row = {};

    return scan || (job.load() == Start && file.open(&NoticeLog::card, path, O_RDWR | O_CREAT | O_EXCL));
  }

  if (!file.open(&NoticeLog::card, path, scan ? O_RDONLY : O_RDWR)) {
    return false;
  }

  if (!transfer(false, slot, row) ||
      (row.status == Audio && file.fileSize() != headerBytes + row.blocks * sizeof(Packet))) {
    row = {};
    row.status = Foreign;

    return scan;
  }

  return true;
}

bool save(bool trim) {
  return NoticeLog::sameCard() && file.seekSet(0) && transfer(true, target, pending) && file.sync() &&
    (!trim || (file.truncate(headerBytes) && file.sync()));
}

bool beginJob(Job action) {
  if (action == Scan) {
    for (int i = 0; i < capacity; i++) {
      if (!NoticeLog::sameCard() || !openSlot(i, entries[i], true) || (file.isOpen() && !file.close())) {
        return false;
      }
    }

    return true;
  }

  if (!openSlot(target, previous, false)) {
    return false;
  }

  if (action == Start) {
    if (previous.status != Empty || pending.agent > 2) {
      return false;
    }

    pending.status = Partial;
    pending.blocks = 0;
    pending.text[0] = 0;
    esp_fill_random(pending.id, sizeof(pending.id));

    return save(true);
  }

  if (previous.status != entries[target].status || memcmp(previous.id, pending.id, sizeof(previous.id))) {
    return false;
  }

  if (action == Upload) {
    return previous.status == Audio && pending.blocks == previous.blocks;
  }

  if (pending.status == Empty) {
    pending = {};

    return save(true);
  }

  if (!pending.valid() || (pending.status == Draft && previous.status != Audio && previous.status != Draft) ||
      (pending.status == Locked && previous.status != Draft) ||
      (pending.status != Draft && pending.status != Locked)) {
    return false;
  }

  return save(true);
}

// Pump several blocks per pass without holding the card while waiting for Wi-Fi
bool serviceCard() {
  const Job action = job.load();

  if (action == Idle || action == Done) {
    return false;
  }

  if (NoticeLog::state.load() != NoticeLog::Ready || mount != NoticeLog::mountId.load() ||
      !initCipher() || !NoticeLog::sameCard()) {
    complete(false);

    return false;
  }

  if (action != Capture && !file.isOpen()) {
    const bool ok = beginJob(action);

    if (!ok || action == Scan || action == Change) {
      complete(ok);

      return false;
    }

    if (action == Start) {
      job.store(Capture);
    }
  }

  for (int i = 0; i < 4; i++) {
    const Stop state = stop.load();

    if (action == Upload) {
      if (state == Abort || position == pending.blocks) {
        complete(state != Abort);

        return false;
      }

      if (!uxQueueSpacesAvailable(fifo)) {
        break;
      }

      if (!transfer(false, target, pending, ++position) || !xQueueSend(fifo, block.data, 0)) {
        complete(false);

        return false;
      }
    } else if (state == Abort || !xQueueReceive(fifo, block.data, 0)) {
      if (state != Continue) {
        const bool keep = state == Finish && position >= 10;

        if (keep) {
          pending.status = Audio;
          pending.blocks = position;
        } else {
          pending = {};
        }

        complete(save(!keep));

        return false;
      }

      break;
    } else if (++position > maxBlocks || !transfer(true, target, pending, position)) {
      complete(false);

      return false;
    }
  }

  return true;
}
}
