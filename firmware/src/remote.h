#pragma once

#include <WiFiClientSecure.h>
#include <atomic>

// Only the UI publishes receipts. The TLS worker reads one consistent word
std::atomic<uint32_t> approvalReceipt{0};

// ADQB v4 advertises both command types even with no alert to acknowledge
uint32_t approvalStatus() {
  constexpr uint32_t states[] = {5, 6, 7, 13, 14};
  const uint32_t receipt = approvalReceipt.load();
  const uint32_t sound = receipt >> 28;

  return sound < 5 ? (states[sound] << 28) | (receipt & 0x0fffffffu) : 0;
}

// TCP and TLS can split a single frame across reads
namespace DeckWire {
bool readExact(WiFiClient& client, uint8_t* out, size_t length, uint32_t timeout) {
  const uint32_t start = millis();

  while (length) {
    if (millis() - start >= timeout) {
      return false;
    }

    if (!client.available()) {
      if (!client.connected()) {
        return false;
      }

      delay(4);
      continue;
    }

    const int n = client.read(out, length);

    if (n <= 0) {
      return false;
    }

    out += n;
    length -= n;
  }

  return true;
}

bool challenge(WiFiClient& client, uint8_t* aad, uint32_t timeout) {
  return readExact(client, aad, 16, timeout) && memcmp(aad, "ADC1", 4) == 0;
}

bool send(WiFiClient& client, mbedtls_gcm_context& ctx, uint8_t* aad, uint8_t* frame,
          const uint8_t* data, uint16_t length, uint32_t seq) {
  memcpy(aad + 16, &seq, 4);
  const uint16_t size = length + 28;
  memcpy(frame, &size, 2);
  esp_fill_random(frame + 2, 12);
  memcpy(aad + 20, frame + 2, 12);

  if (mbedtls_gcm_crypt_and_tag(&ctx, MBEDTLS_GCM_ENCRYPT, length, frame + 2, 12,
                               aad, 20, data, frame + 14, 16, frame + 14 + length)) {
    return false;
  }

  return client.write(frame, size + 2) == size_t(size + 2);
}

int receive(WiFiClient& client, mbedtls_gcm_context& ctx, uint8_t* aad, uint8_t* frame,
            uint8_t* data, size_t capacity, uint32_t timeout, uint32_t index = 0, bool singleBudget = false) {
  const uint32_t start = millis();
  uint16_t size = 0;

  if (!readExact(client, reinterpret_cast<uint8_t*>(&size), 2, timeout) ||
      size < 29 || size > capacity + 28) {
    return 0;
  }

  const uint32_t spent = singleBudget ? millis() - start : 0;

  if (spent >= timeout || !readExact(client, frame, size, timeout - spent)) {
    return 0;
  }

  const uint32_t sequence = UINT32_MAX - index;
  memcpy(aad + 16, &sequence, 4);

  if (mbedtls_gcm_auth_decrypt(&ctx, size - 28, frame, 12, aad, 32, frame + size - 16, 16,
                               frame + 12, data)) {
    return 0;
  }

  return size - 28;
}
}

namespace Remote {
struct Snapshot {
  uint32_t generation, started, at;
  int size;
  uint8_t data[1416];
};

QueueHandle_t snapshots;
std::atomic<uint32_t> wanted{0};
uint32_t generation;
bool active;
constexpr time_t clockFloor = 1704067200; // 2024-01-01 UTC

// Only the polling worker reports Funnel progress, never a command or an OTA transfer
enum class Phase : uint8_t {
  Starting, Connecting, Handshake, Waiting, Ready, ConnectFailed, HandshakeFailed, SendFailed, NoReply
};
std::atomic<Phase> phase{Phase::Starting};
std::atomic<uint32_t> reporting{0};
bool startFailed;

const char* hint() {
  if (!wanted.load()) {
    return "Looking for Mac   H link   W Wi-Fi";
  }

  return time(nullptr) < clockFloor ? "Syncing clock   H link   W Wi-Fi" : "Trying remote   H link   W Wi-Fi";
}

// The Arduino SDK for this board checks the TLS chain and hostname but omits dates
uint64_t stamp(const mbedtls_x509_time& t) {
  return (((((uint64_t(t.year) * 100 + t.mon) * 100 + t.day) * 100 + t.hour) * 100 + t.min) * 100 + t.sec);
}

bool connect(WiFiClientSecure& client) {
  client.setCACert(funnelRoots);
  client.setHandshakeTimeout(7);

  if (!client.connect(funnelHost, 443, 5000)) {
    return false;
  }

  const time_t now = time(nullptr);
  const auto* cert = client.getPeerCertificate();
  struct tm utc = {};

  if (!cert || now < clockFloor || !gmtime_r(&now, &utc)) {
    client.stop();

    return false;
  }

  const auto current = stamp({utc.tm_year + 1900, utc.tm_mon + 1, utc.tm_mday, utc.tm_hour, utc.tm_min, utc.tm_sec});

  for (; cert; cert = cert->next) {
    if (current < stamp(cert->valid_from) || current > stamp(cert->valid_to)) {
      client.stop();

      return false;
    }
  }

  return true;
}

Phase fetchStatus(WiFiClientSecure& client, mbedtls_gcm_context& ctx, Snapshot& next, bool connected) {
  uint8_t aad[32], frame[1444];
  uint8_t poll[5] = {29}; // ADQB includes the last approval alert receipt

  if (!connected) {
    phase.store(Phase::Connecting);

    if (!connect(client)) {
      return Phase::ConnectFailed;
    }

    phase.store(Phase::Handshake);
  }

  // On a reused link the Mac sent the next challenge with the previous reply
  const uint32_t pollStart = millis();

  if (wanted.load() != next.generation || !DeckWire::challenge(client, aad, connected ? 2000 : 5000)) {
    return Phase::HandshakeFailed;
  }

  // Measure the status exchange separately from TLS setup and the initial greeting
  next.started = millis();

  const uint32_t receipt = approvalStatus();
  memcpy(poll + 1, &receipt, 4);

  if (wanted.load() != next.generation || !DeckWire::send(client, ctx, aad, frame, poll, sizeof(poll), 0)) {
    return Phase::SendFailed;
  }

  if (!connected) {
    phase.store(Phase::Waiting);
  }

  // Leave room for recovery before the UI marks a 6.5 s old snapshot offline
  const uint32_t spent = connected ? millis() - pollStart : 0;
  const uint32_t budget = connected ? 5000 : 5500;

  if (spent >= budget) {
    return Phase::NoReply;
  }

  next.size = DeckWire::receive(client, ctx, aad, frame, next.data, sizeof(next.data), budget - spent, 0, true);
  next.at = millis();

  return next.size > 0 ? Phase::Ready : Phase::NoReply;
}

// Keep DNS, TLS and status polling off the keyboard and microphone loop
void worker(void*) {
  WiFiClientSecure client;
  mbedtls_gcm_context ctx;
  mbedtls_gcm_init(&ctx);
  mbedtls_gcm_setkey(&ctx, MBEDTLS_CIPHER_ID_AES, pairKey, 256);
  Snapshot next = {};
  bool connected = false;
  uint32_t retry = 1500;

  for (;;) {
    const uint32_t id = wanted.load();

    if (next.generation != id) {
      client.stop();
      connected = false;
      next.generation = id;
      retry = 1500;
      phase.store(Phase::Starting);
      reporting.store(id);

      if (id && time(nullptr) < clockFloor) {
        configTime(0, 0, "time.apple.com", "pool.ntp.org");
      }
    }

    if (!id || !WiFi.isConnected() || time(nullptr) < clockFloor) {
      delay(200);
      continue;
    }

    const auto result = fetchStatus(client, ctx, next, connected);

    if (wanted.load() != id) {
      continue;
    }

    const bool reused = connected;
    phase.store(result);
    connected = result == Phase::Ready;

    if (connected) {
      retry = 1500;
      xQueueOverwrite(snapshots, &next);
      delay(1250);
    } else {
      client.stop();

      // Reconnect once immediately after losing a working status stream
      if (reused) {
        continue;
      }

      for (uint32_t waited = 0; waited < retry && wanted.load() == id; waited += 100) {
        delay(100);
      }

      retry = min(retry * 2, 15000U);
    }
  }
}

void enable(bool needed) {
  if (!needed) {
    wanted.store(0);
    active = false;
    startFailed = false;

    return;
  }

  if (!funnelHost[0] || wanted.load()) {
    return;
  }

  if (!snapshots) {
    snapshots = xQueueCreate(1, sizeof(Snapshot));

    if (!snapshots) {
      startFailed = true;

      return;
    }

    if (xTaskCreate(worker, "deck-status", 14336, nullptr, 1, nullptr) != pdPASS) {
      vQueueDelete(snapshots);
      snapshots = nullptr;
      startFailed = true;

      return;
    }
  }

  startFailed = false;
  wanted.store(++generation);
}

bool take(Snapshot& value) {
  return snapshots && xQueueReceive(snapshots, &value, 0) == pdTRUE &&
         value.generation == wanted.load() && millis() - value.at < 6500;
}
}
