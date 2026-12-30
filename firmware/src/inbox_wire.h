#pragma once

#include <memory>
#include "cache_freshness.h"

namespace Inbox {
constexpr uint8_t listOp = 16, bodyOp = 10, cacheOp = 18;
constexpr uint8_t reviewsOp = 20, previewOp = 21, answerOp = 22;
constexpr uint8_t questionOp = 23, choicesOp = 24, handoffOp = 25;
constexpr uint8_t questionCheckOp = 28, reportOp = 31, previewPageOp = 35;
constexpr uint8_t reviewsVersion = 8;
constexpr int cacheBytes = 4096;
constexpr int maxRows = 20, maxBody = 12032;

struct Entry {
  uint8_t id[12], key[8], revision[8], agent, flags;
  uint32_t minutes;
  char project[18], title[65], preview[38];
} __attribute__((packed));

static_assert(sizeof(Entry) == 155, "Inbox record size");

// The UI owns scheduling, the worker owns one submitted transfer until it clears busy
struct Transfer;
constexpr uint32_t workerStack = 14336;
TaskHandle_t workerTask;
QueueHandle_t jobs;
Transfer *running, *waitingRead;
uint32_t waitStarted, nextTry;
bool otherTransferBusy();

struct Transfer {
  IPAddress ip;
  bool remote;
  bool historyList = false;
  uint8_t request[24];
  std::unique_ptr<uint8_t[]> data;
  int size;
  std::atomic<bool> busy{false};

  bool receive(WiFiClient& client, mbedtls_gcm_context& ctx) {
    uint8_t aad[32], frame[1054], clear[1024];
    const bool list = request[0] == listOp;
    const bool cache = request[0] == cacheOp;
    const uint8_t op = request[0];
    const bool ticketOnly = op == previewOp || op == handoffOp || op == reportOp || op == questionCheckOp;
    const int requestSize = op == reviewsOp || (op == reportOp && historyList) ? 2 : ticketOnly ? 17 :
                            op == previewPageOp ? 19 : op == choicesOp ? 21 : op == answerOp ? 24 :
                            cache ? 11 : list || op == questionOp ? 10 : 13;

    if (!DeckWire::challenge(client, aad, 5000) ||
        !DeckWire::send(client, ctx, aad, frame, request, requestSize, 0)) {
      return false;
    }

    const uint32_t start = millis();
    int offset = 0;

    do {
      const int timeout = op >= reviewsOp ? 13000 : 7000;
      const int n = DeckWire::receive(client, ctx, aad, frame, clear, sizeof(clear), timeout, offset / 1024);

      if (!n || millis() - start > 14000) {
        return false;
      }

      if (!offset) {
        if (n < 4 || clear[0] != request[0]) {
          return false;
        }

        size = clear[1] | (int(clear[2]) << 8);

        if (op >= reviewsOp) {
          if (size < 4 || size > 21 + maxBody) {
            return false;
          }
        } else if (cache) {
          if (size != 3 + cacheBytes + sizeof(Offline::CacheProof)) {
            return false;
          }
        } else if (list) {
          if (size < 4 || size > int(4 + maxRows * sizeof(Entry)) || (size - 4) % sizeof(Entry)) {
            return false;
          }
        } else if (n < 16 || size <= 15 || size > 15 + maxBody || memcmp(clear + 3, request + 1, 12)) {
          return false;
        }

        data.reset(new (std::nothrow) uint8_t[size]);

        if (!data) {
          return false;
        }
      }

      if (n != min(1024, size - offset)) {
        return false;
      }

      memcpy(data.get() + offset, clear, n);
      offset += n;
    } while (offset < size);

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
    const bool ok = !mbedtls_gcm_setkey(&ctx, MBEDTLS_CIPHER_ID_AES, pairKey, 256) && receive(client, ctx);
    mbedtls_gcm_free(&ctx);
    client.stop();

    return ok;
  }

  static void worker(void*) {
    Transfer* job;

    for (;;) {
      if (xQueueReceive(jobs, &job, portMAX_DELAY) != pdTRUE) {
        continue;
      }

      if (!job->fetch()) {
        job->data.reset();
      }

      job->busy.store(false);
    }
  }

  bool dispatch() {
    if ((running && running->busy.load()) || otherTransferBusy()) {
      return false;
    }

    if (!jobs) {
      static StaticQueue_t queue;
      static uint8_t slot[sizeof(Transfer*)];
      jobs = xQueueCreateStatic(1, sizeof(Transfer*), slot, &queue);
    }

    if (!workerTask && xTaskCreate(worker, "deck-inbox", workerStack, nullptr, 1, &workerTask) != pdPASS) {
      workerTask = nullptr;

      return false;
    }

    ip = macIP;
    remote = Remote::active;
    running = this;

    if (xQueueSend(jobs, &running, 0) != pdTRUE) {
      running = nullptr;

      return false;
    }

    return true;
  }

  bool start(uint8_t agent, const uint8_t* key, const uint8_t* id, bool cache = false) {
    if (busy.load() || !linked) {
      return false;
    }

    request[0] = cache ? cacheOp : id ? bodyOp : listOp;

    if (id) {
      memcpy(request + 1, id, 12);
    } else {
      request[1] = agent;
      memcpy(request + 2, key, 8);

      if (cache) {
        request[10] = 1;
      }
    }

    return launch();
  }

  bool launch() {
    if (busy.load() || waitingRead) {
      return false;
    }

    if (running == this) {
      running = nullptr;
    }

    data.reset();
    size = 0;
    busy.store(true);

    if (dispatch()) {
      return true;
    }

    // Retry admission only, never a network request or an answer
    const uint8_t op = request[0];

    if (op == reviewsOp || op == previewOp || op == questionOp || op == questionCheckOp ||
        op == reportOp || op == previewPageOp || op == listOp || op == bodyOp) {
      waitingRead = this;
      waitStarted = millis();
      nextTry = waitStarted + 150;

      return true;
    }

    busy.store(false);

    return false;
  }
} transfer;

void serviceRead(bool cancelled) {
  if (!waitingRead) {
    return;
  }

  const uint32_t now = millis();

  if (cancelled || !linked || !WiFi.isConnected() || now - waitStarted >= 6000) {
    waitingRead->busy.store(false);
    waitingRead = nullptr;
  } else if (int32_t(now - nextTry) >= 0) {
    nextTry = now + 150;

    if (waitingRead->dispatch()) {
      waitingRead = nullptr;
    }
  }
}
}
