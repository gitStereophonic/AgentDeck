#pragma once

namespace VoiceSync {
// Only the dictation operations are available to this worker
struct Transfer {
  IPAddress ip;
  bool remote, rejected;
  int blocks;
  char text[769];
  std::atomic<bool> busy{false};

  bool transcribe(WiFiClient& client, mbedtls_gcm_context& ctx) {
    uint8_t aad[32], frame[1055], data[1025];

    if (!DeckWire::challenge(client, aad, 5000)) {
      return false;
    }

    data[0] = 2;

    for (int i = 0; i < blocks; i++) {
      if (!xQueueReceive(VoiceStore::fifo, data + 1, pdMS_TO_TICKS(2200)) ||
          !DeckWire::send(client, ctx, aad, frame, data, 1025, i)) {
        return false;
      }
    }

    data[0] = 3;

    if (!DeckWire::send(client, ctx, aad, frame, data, 1, blocks)) {
      return false;
    }

    const int size = DeckWire::receive(client, ctx, aad, frame, data, 769, 40000);

    if (size < 2 || data[0] != 4) {
      data[size] = 0;
      const char* error = reinterpret_cast<const char*>(data);
      rejected = !strcmp(error, "no_voice") || !strcmp(error, "too_long") ||
        !strcmp(error, "unsupported_character") || !strcmp(error, "too_short");

      return false;
    }

    for (int i = 1; i < size; i++) {
      if (data[i] < 32 || data[i] == 127 || data[i] > 193) {
        return false;
      }
    }

    memcpy(text, data + 1, size - 1);
    text[size - 1] = 0;

    return true;
  }

  bool fetch() {
    WiFiClient local;
    WiFiClientSecure secure;

    if (remote ? !Remote::connect(secure) : !local.connect(ip, 8765, 1800)) {
      return false;
    }

    WiFiClient& client = remote ? static_cast<WiFiClient&>(secure) : local;
    mbedtls_gcm_context ctx;
    mbedtls_gcm_init(&ctx);
    const bool ok = !mbedtls_gcm_setkey(&ctx, MBEDTLS_CIPHER_ID_AES, pairKey, 256) && transcribe(client, ctx);
    mbedtls_gcm_free(&ctx);
    client.stop();

    return ok;
  }

  static void worker(void* arg) {
    auto& self = *static_cast<Transfer*>(arg);

    if (!self.fetch()) {
      self.text[0] = 0;
      VoiceStore::stop.store(VoiceStore::Abort);
    }

    self.busy.store(false);
    vTaskDelete(nullptr);
  }

  void start(int count) {
    ip = macIP;
    remote = Remote::active;
    blocks = count;
    rejected = false;
    text[0] = 0;
    busy.store(true);

    if (xTaskCreate(worker, "deck-voice", 14336, this, 1, nullptr) != pdPASS) {
      VoiceStore::stop.store(VoiceStore::Abort);
      busy.store(false);
    }
  }
} transfer;
}
