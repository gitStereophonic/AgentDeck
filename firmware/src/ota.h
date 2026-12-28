#pragma once

#include <esp_ota_ops.h>
#include <mbedtls/pk.h>
#include <mbedtls/sha256.h>

// Defer Arduino's default confirmation until the display and main loop are running
extern "C" bool verifyRollbackLater() {
  return true;
}

namespace Ota {
enum Page { Closed, Review, Connecting, Writing, Checking, Reboot, Result };
Page page = Closed;
uint32_t wanted, progress;
const char* message = "";
bool fromA;
constexpr size_t slotSize = 0x180000;
constexpr size_t blockSize = 4096;

void confirmBoot() {
  static bool checked = false;

  if (checked || millis() < 5000) {
    return;
  }

  checked = true;
  esp_ota_img_states_t state;

  if (esp_ota_get_state_partition(esp_ota_get_running_partition(), &state) == ESP_OK &&
      state == ESP_OTA_IMG_PENDING_VERIFY && esp_ota_mark_app_valid_cancel_rollback() != ESP_OK) {
    page = Result;
    message = "Boot confirmation failed";
  }
}

const esp_partition_t* target() {
  const auto* a = esp_partition_find_first(ESP_PARTITION_TYPE_APP, ESP_PARTITION_SUBTYPE_APP_OTA_0, "AgentDeck");
  const auto* b = esp_partition_find_first(ESP_PARTITION_TYPE_APP, ESP_PARTITION_SUBTYPE_APP_OTA_2, "AgentDeck B");
  const auto* home = esp_partition_find_first(ESP_PARTITION_TYPE_APP, ESP_PARTITION_SUBTYPE_APP_OTA_1, "Smart Home");
  const auto* running = esp_ota_get_running_partition();

  // ota_1 belongs to Smart Home, never use the default next partition
  if (!running || !a || !b || !home || a->address != 0x270000 || a->size != slotSize ||
      home->address != 0x3f0000 || home->size != 0x140000 || b->address != 0x530000 || b->size != slotSize) {
    return nullptr;
  }

  if (running->address == a->address) {
    return b;
  }

  return running->address == b->address ? a : nullptr;
}

bool available() {
  return linked && otaVersion && offeredVersion > otaVersion;
}

void open() {
  page = Result;
  wanted = offeredVersion;
  const auto* dest = target();

  if (!otaVersion) {
    message = "OTA not configured";
  } else if (!linked) {
    message = "Mac offline";
  } else if (!dest) {
    message = "Check OTA layout via USB";
  } else if (!wanted) {
    message = "No release on Mac";
  } else if (!available()) {
    message = "Up to date";
  } else {
    fromA = dest->subtype == ESP_PARTITION_SUBTYPE_APP_OTA_2;
    page = Review;
  }
}

bool verifyManifest(const uint8_t* bytes, int length) {
  if (length < 53 || length > 117 || length != 45 + bytes[44] || memcmp(bytes, "ADV1", 4)) {
    return false;
  }

  uint8_t hash[32];
  mbedtls_pk_context pk;
  mbedtls_pk_init(&pk);
  const auto* key = reinterpret_cast<const uint8_t*>(otaPublicKey);
  const bool valid = !mbedtls_sha256_ret(bytes, 44, hash, 0) &&
                     !mbedtls_pk_parse_public_key(&pk, key, sizeof(otaPublicKey)) &&
                     !mbedtls_pk_verify(&pk, MBEDTLS_MD_SHA256, hash, sizeof(hash), bytes + 45, bytes[44]);
  mbedtls_pk_free(&pk);

  return valid;
}

void show(Page next) {
  page = next;
  ::draw();
}

bool matches(const esp_partition_t* dest, const uint8_t* first, uint32_t size,
             const uint8_t* expected, uint8_t* block) {
  uint8_t hash[32];
  mbedtls_sha256_context ctx;
  mbedtls_sha256_init(&ctx);
  bool ok = !mbedtls_sha256_starts_ret(&ctx, 0) && !mbedtls_sha256_update_ret(&ctx, first, 16);

  for (uint32_t pos = 16; ok && pos < size; pos += blockSize) {
    const size_t n = min(size_t(size - pos), blockSize);
    ok = esp_partition_read(dest, pos, block, n) == ESP_OK && !mbedtls_sha256_update_ret(&ctx, block, n);
  }

  ok = ok && !mbedtls_sha256_finish_ret(&ctx, hash) && !memcmp(hash, expected, sizeof(hash));
  mbedtls_sha256_free(&ctx);

  return ok;
}

const char* install(const esp_partition_t* dest) {
  uint8_t request[9] = {8};
  memcpy(request + 1, &otaVersion, 4);
  memcpy(request + 5, &wanted, 4);
  uint8_t aad[32];
  static uint8_t frame[blockSize + 28], block[blockSize];

  if (!Control::connectMac(false)) {
    return "Connection failed";
  }

  auto& client = *Control::link;
  memcpy(aad, Control::aad, 16);

  if (!DeckWire::send(client, gcm, aad, frame, request, sizeof(request), 0)) {
    return "Request failed";
  }

  uint8_t header[117];
  const int length = DeckWire::receive(client, gcm, aad, frame, header, sizeof(header), 9000);

  if (!verifyManifest(header, length)) {
    return "Check release on Mac";
  }

  uint32_t version, size;
  memcpy(&version, header + 4, 4);
  memcpy(&size, header + 8, 4);

  if (version != wanted || version <= otaVersion || size < 65536 || size > dest->size || size % 16) {
    return "Wrong version or size";
  }

  progress = 0;
  show(Writing);
  esp_ota_handle_t handle;
  uint8_t first[16];
  uint32_t last = millis();

  for (uint32_t pos = 0; pos < size; pos += blockSize) {
    const size_t count = min(size_t(size - pos), blockSize);
    const int n = DeckWire::receive(client, gcm, aad, frame, block, count, 9000, 1 + pos / blockSize);
    M5Cardputer.update();
    const bool cancel = M5Cardputer.Keyboard.isKeyPressed('`');

    if (cancel || n != int(count)) {
      if (pos) {
        esp_ota_abort(handle);
      }

      return cancel ? "Update cancelled" : "Transfer interrupted";
    }

    // M5Launcher lists images by their first byte, so write the header last
    if (!pos) {
      if (block[0] != 0xe9 || block[12] != 9 || block[13] != 0 || block[23] != 1) {
        return "Wrong device image";
      }

      memcpy(first, block, sizeof(first));

      if (esp_ota_begin(dest, size, &handle) != ESP_OK) {
        return "Cannot prepare slot";
      }
    }

    const size_t skip = pos ? 0 : sizeof(first);

    if (esp_ota_write_with_offset(handle, block + skip, count - skip, pos + skip) != ESP_OK) {
      esp_ota_abort(handle);

      return "Write failed";
    }

    progress = (pos + count) * 100 / size;

    if (millis() - last >= 120) {
      last = millis();
      ::draw();
    }

    delay(1);
  }

  client.stop();
  show(Checking);

  if (!matches(dest, first, size, header + 12, block) ||
      esp_ota_write_with_offset(handle, first, sizeof(first), 0) != ESP_OK) {
    esp_ota_abort(handle);

    return "Image check failed";
  }

  if (esp_ota_end(handle) != ESP_OK || esp_ota_set_boot_partition(dest) != ESP_OK) {
    return "Cannot activate image";
  }

  return nullptr;
}

void key(bool back, bool enter) {
  if (back || (page == Result && enter)) {
    page = Closed;

    return;
  }

  if (page != Review || !enter) {
    return;
  }

  const auto* dest = target();

  if (!dest || !available() || offeredVersion != wanted || millis() < 5000) {
    message = "Recheck update";
    page = Result;

    return;
  }

  show(Connecting);
  message = install(dest);
  Control::link->stop();

  if (message) {
    page = Result;

    return;
  }

  show(Reboot);
  delay(900);
  ESP.restart();
}

String versionLabel(uint32_t build) {
  if (!build) {
    return "local";
  }

  if (!otaMajor || build < otaFirstBuild) {
    return String("v") + build;
  }

  return String("v") + otaMajor + "." + (build - otaFirstBuild);
}

void render() {
  const uint16_t accent = page == Result ? TFT_WHITE : TFT_YELLOW;
  text("AGENTDECK  OTA", 120, 24, 0x67df);
  String versions = versionLabel(otaVersion);

  if (page != Result) {
    versions += fromA ? " A  ->  " : " B  ->  ";
    versions += versionLabel(wanted) + (fromA ? " B" : " A");
  }

  text(versions, 120, 42, TFT_WHITE);
  const char* label = page == Review ? "UPDATE AVAILABLE" : page == Connecting ? "Connecting..." :
                      page == Checking ? "Verifying flash..." : page == Reboot ? "Verified - rebooting" :
                      page == Writing ? "Downloading" : message;
  text(label, 120, 63, accent);

  if (page == Writing) {
    box(20, 80, 200, 6, 0x31cb);
    box(20, 80, 2 * progress, 6, 0x67df);
    text(String(progress) + "%", 120, 93, TFT_WHITE);
  } else if (page == Review) {
    text("Keep power on", 120, 85, TFT_WHITE);
  }

  const char* hint = page == Review ? "Enter install   Esc back" : page == Result ? "Esc back" :
                     page == Writing ? "Esc cancel" : "Keep power on";
  text(hint, 120, 119, 0xb59c);
}
}
