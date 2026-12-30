#pragma once

#include <SPI.h>
#include <SdFat.h>
#include <driver/gpio.h>
#include <esp_crc.h>
#include <esp_timer.h>
#include "sd_recovery.h"
#include "sd_reset.h"

namespace Offline {
void serviceCard();
}

namespace SoundFiles {
void serviceCard();
}

namespace VoiceStore {
bool serviceCard();
}

namespace Storage {
bool serviceCard();
}

namespace Ota {
namespace Cycle {
void serviceCard();
}
}

namespace NoticeLog {
enum Kind : uint8_t { Input, Finished, Failure };
enum State : uint8_t { Loading, Ready, NoCard, FileError, Unavailable };
constexpr char path[] = "/ADLOG01.BIN";
constexpr char signature[32] = "AgentDeck notifications v1";
constexpr int capacity = 256;
constexpr uint8_t days[] = {1, 7, 30};
constexpr char preference[] = "logDays";

struct Event {
  uint32_t time;
  int16_t offset;
  uint8_t agent, kind;
  char project[18];
  uint16_t sequence;
  uint32_t crc;
};

static_assert(sizeof(Event) == 32, "Fixed notification record");
constexpr size_t fileBytes = sizeof(signature) + capacity * sizeof(Event);
Event events[capacity];
uint16_t next;
QueueHandle_t incoming;
SemaphoreHandle_t lock;
std::atomic<State> state{Loading};
std::atomic<uint32_t> mountId{0};
std::atomic<uint32_t> epoch{0};
std::atomic<uint8_t> retention{7};
std::atomic<bool> missed{false};
std::atomic<bool> checkCard{false};
int16_t zone;
uint32_t timestamp;

uint32_t uptime() {
  return esp_timer_get_time() / 1000000;
}

void syncClock(const uint8_t* data) {
  memcpy(&timestamp, data, 4);
  memcpy(&zone, data + 4, 2);

  if (timestamp < Remote::clockFloor || zone < -720 || zone > 840) {
    timestamp = 0;

    return;
  }

  epoch.store(timestamp - uptime());
}

uint32_t cutoff() {
  const uint32_t base = epoch.load();

  return base ? base + uptime() - retention.load() * 86400UL : 0;
}

void record(uint8_t agent, Kind kind, const Row& row) {
  Event event = {};
  event.time = timestamp;
  event.offset = zone;
  event.agent = agent;
  event.kind = kind;
  memcpy(event.project, row.project, strnlen(row.project, sizeof(event.project) - 1));

  if (!timestamp || state.load() != Ready || !xQueueSend(incoming, &event, 0)) {
    missed.store(true);
  }
}

uint32_t checksum(const Event& event) {
  return esp_crc32_le(0, reinterpret_cast<const uint8_t*>(&event), offsetof(Event, crc));
}

bool valid(const Event& event, int slot) {
  return event.time >= Remote::clockFloor && event.offset >= -720 && event.offset <= 840 &&
    event.agent <= 1 && event.kind <= Failure && !event.project[17] &&
    event.sequence % capacity == slot && event.crc == checksum(event);
}

// Only the worker touches SPI or the filesystem, never while holding the UI lock
SdFs card;
FsFile file;
cid_t mountedId;
bool knownCard, linkFailed;
Recovery recovery, display;

// Publish a consistent snapshot without holding the UI lock during SPI calls
void publish(State status) {
  xSemaphoreTake(lock, portMAX_DELAY);
  display = recovery;
  state.store(status);
  xSemaphoreGive(lock);
}

void retryMount() {
  State status = state.load();

  if (status == NoCard || status == FileError) {
    state.compare_exchange_strong(status, Loading);
  }
}

void report(Step step) {
  recovery.fail(step, card.sdErrorCode(), card.sdErrorData(), millis());
  Serial.printf("DECK sd=error try=%u step=%u init_khz=%u mhz=%u code=%02X data=%02X retry_ms=%u\n",
                unsigned(recovery.attempts), unsigned(step), unsigned(SD_MAX_INIT_RATE_KHZ),
                unsigned(recovery.mhz), unsigned(recovery.code), unsigned(recovery.data), unsigned(recovery.waitMs));
}

bool sameCard() {
  if (linkFailed) {
    return false;
  }

  cid_t id;

  if (!card.card()->readCID(&id)) {
    report(Lost);
  } else if (memcmp(&id, &mountedId, sizeof(id))) {
    report(Changed);
  } else {
    return true;
  }

  linkFailed = true;

  return false;
}

constexpr uint8_t cardSelect = 12, cardClock = 40, cardIn = 39, cardOut = 14;

// Keep the powered card deselected while SPI is disconnected
void parkCard() {
  digitalWrite(cardSelect, HIGH);
  pinMode(cardSelect, OUTPUT);
  pinMode(cardOut, INPUT_PULLUP);
  pinMode(cardIn, INPUT_PULLUP);
  pinMode(cardClock, INPUT_PULLDOWN);
}

void attachCard() {
  SPI.begin(cardClock, cardIn, cardOut, cardSelect);
  gpio_pullup_en(gpio_num_t(cardIn));
  delay(100);
}

struct CardLines {
  void select(bool active) { digitalWrite(cardSelect, active ? LOW : HIGH); }
  uint32_t now() { return millis(); }
  void relax() { delay(1); }

  uint8_t levels() {
    return (digitalRead(cardSelect) << 3) | (digitalRead(cardClock) << 2) |
      (digitalRead(cardOut) << 1) | digitalRead(cardIn);
  }
};

struct GpioBus : CardLines {
  void clock(bool high) { digitalWrite(cardClock, high); }
  void mosi(bool high) { digitalWrite(cardOut, high); }
  bool miso() { return digitalRead(cardIn); }
  void halfCycle() { delayMicroseconds(4); }
  uint8_t transfer(uint8_t byte) { return clockByte(*this, byte); }
};

struct ResetBus : CardLines {
  void begin(uint32_t hz) { SPI.beginTransaction(SPISettings(hz, MSBFIRST, SPI_MODE0)); }
  uint8_t transfer(uint8_t byte) { return SPI.transfer(byte); }
  void end() { SPI.endTransaction(); }
  void pause() { delay(100); }

  void gpioReset(Probe& probe, bool extended) {
    SPI.end();
    parkCard();
    delay(20);
    GpioBus pins;
    probe.before = pins.levels();

    if (probe.before == parkedLines) {
      pins.mosi(true);
      pins.clock(false);
      pinMode(cardOut, OUTPUT);
      pinMode(cardClock, OUTPUT);
      resetFrame(pins, probe, extended);
    } else {
      probe.result = ResetResult::Held;
    }

    parkCard();
    attachCard();
    Serial.printf("DECK sd=gpio result=%u\n", unsigned(probe.result));
  }
};

void logProbe(const char* bus, const Probe& probe) {
  if (probe.result == ResetResult::Skipped) {
    return;
  }

  Serial.printf("DECK sd=probe try=%u bus=%s result=%s bytes=%u pins=%X/%X/%X sent=%u response=%02X\n",
                unsigned(recovery.attempts), bus, probe.label(), unsigned(probe.bytes),
                unsigned(probe.before), unsigned(probe.selected), unsigned(probe.released),
                unsigned(probe.sent), unsigned(probe.response));
}

bool mountCard() {
  linkFailed = false;
  const bool requested = state.exchange(Loading) == Loading && recovery.attempts != 0;
  recovery.start(requested);
  publish(Loading);
  // SdFat ends the bus even with USER_SPI_BEGIN, including after a failed probe
  parkCard();
  attachCard();

  if (recovery.needsReset(SD_CARD_ERROR_CMD0)) {
    ResetBus bus;
    const auto result = resetCard(bus, recovery.data, recovery.trace);
    logProbe("400", recovery.trace.fast);
    logProbe("100", recovery.trace.slow);
    logProbe("gpio", recovery.trace.gpio);
    Serial.printf("DECK sd=reset try=%u result=%u\n", unsigned(recovery.attempts), unsigned(result));

    if (blocked(result) || (recovery.data == 0 && result != ResetResult::Idle)) {
      SPI.end();
      // Keep the timestamp and detail of the last real SdFat failure
      recovery.defer(millis());

      return false;
    }

    delay(10);
  }

  cid_t id;

  if (!card.cardBegin(SdSpiConfig(cardSelect, USER_SPI_BEGIN | SHARED_SPI, SD_SCK_MHZ(recovery.mhz), &SPI))) {
    report(Init);
  } else if (!card.card()->readCID(&id)) {
    report(Identity);
  } else if (knownCard && memcmp(&id, &mountedId, sizeof(id))) {
    report(Changed);
  } else if (!card.volumeBegin()) {
    report(Volume);
  } else {
    mountedId = id;
    knownCard = true;
    Serial.printf("DECK sd=mounted mhz=%u fs=%u\n", unsigned(recovery.mhz), unsigned(card.fatType()));

    return true;
  }

  return false;
}

bool load() {
  char header[sizeof(signature)];
  next = 0;
  bool found = false;

  if (!card.exists(path)) {
    memset(events, 0, sizeof(events));

    return file.open(&card, path, O_RDWR | O_CREAT | O_EXCL) &&
      file.write(signature, sizeof(signature)) == sizeof(signature) &&
      file.write(events, sizeof(events)) == sizeof(events) && file.sync();
  }

  if (!file.open(&card, path, O_RDWR) || file.fileSize() != fileBytes ||
      file.read(header, sizeof(header)) != sizeof(header) || memcmp(header, signature, sizeof(header)) ||
      file.read(events, sizeof(events)) != sizeof(events)) {
    return false;
  }

  for (int i = 0; i < capacity; i++) {
    Event& event = events[i];

    if (!valid(event, i)) {
      if (event.time) {
        missed.store(true);
      }

      event = {};
    } else if (!found || int16_t(event.sequence - next) >= 0) {
      next = event.sequence + 1;
      found = true;
    }
  }

  return true;
}

bool writeSlot(int slot, const Event& event) {
  if (!sameCard() || !file.seekSet(sizeof(signature) + slot * sizeof(Event)) ||
      file.write(&event, sizeof(event)) != sizeof(event) || !file.sync()) {
    return false;
  }

  xSemaphoreTake(lock, portMAX_DELAY);
  events[slot] = event;

  if (event.time) {
    next++;
  }

  xSemaphoreGive(lock);

  return true;
}

// The UI owns the request until publication, then only the SD worker touches it
struct Removal {
  Event event;
  uint32_t mount;
} removal;
std::atomic<bool> removing{false};

bool removeSelected() {
  if (!removing.load()) {
    return true;
  }

  const Event& expected = removal.event;
  const int slot = expected.sequence % capacity;
  const bool matches = expected.time && mountId.load() == removal.mount &&
    !memcmp(&events[slot], &expected, sizeof(Event));
  const bool ok = !matches || writeSlot(slot, {});
  removing.store(false);

  return ok;
}

bool prune() {
  const uint32_t oldest = cutoff();

  for (int i = 0; i < capacity; i++) {
    if (events[i].time && events[i].time < oldest && !writeSlot(i, {})) {
      return false;
    }
  }

  return true;
}

void worker(void*) {
  for (;;) {
    const bool mounted = mountCard();

    if (mounted && load() && prune()) {
      mountId++;
      recovery.ready();
      publish(Ready);
      Serial.printf("DECK log=ready try=%u recovered=%u\n", unsigned(recovery.attempts), unsigned(recovery.recoveries));
      uint32_t checked = 0;
      uint32_t lastProbe = millis();

      while (!linkFailed) {
        Event event;
        const bool streaming = VoiceStore::serviceCard();
        bool scanning = false;

        if (linkFailed) {
          break;
        }

        if (!streaming) {
          if (checkCard.exchange(false) || millis() - lastProbe >= 15000) {
            lastProbe = millis();

            if (!sameCard()) {
              break;
            }
          }

          if (!removeSelected()) {
            break;
          }

          Ota::Cycle::serviceCard();
          SoundFiles::serviceCard();
          Offline::serviceCard();
          scanning = !linkFailed && Storage::serviceCard();

          if (linkFailed) {
            break;
          }
        }

        if (xQueueReceive(incoming, &event, pdMS_TO_TICKS(streaming || scanning ? 4 : 100)) == pdTRUE) {
          event.sequence = next;
          event.crc = checksum(event);

          if (!writeSlot(next % capacity, event)) {
            missed.store(true);
            break;
          }

          Serial.println("DECK log=saved");
        }

        const uint32_t oldest = cutoff();

        if (oldest && (!checked || oldest < checked || oldest - checked >= 60)) {
          if (!prune()) {
            break;
          }

          checked = oldest;
        }
      }
    }

    if (mounted && !linkFailed) {
      // A missing card during a file operation can recover, a bad log needs inspection
      if (sameCard()) {
        report(Journal);
      }
    }

    state.store(Loading);
    removing.store(false);
    VoiceStore::serviceCard();
    file.close();
    card.end();
    parkCard();

    if (uxQueueMessagesWaiting(incoming)) {
      missed.store(true);
    }

    xQueueReset(incoming);
    publish(recovery.problem == Journal ? FileError : NoCard);

    while (state.load() != Loading && !recovery.due(millis())) {
      VoiceStore::serviceCard();
      Ota::Cycle::serviceCard();
      SoundFiles::serviceCard();
      Offline::serviceCard();
      delay(100);
    }
  }
}

void begin() {
  const uint8_t saved = layout.getUChar(preference, 7);

  if (saved == 1 || saved == 7 || saved == 30) {
    retention.store(saved);
  }

  incoming = xQueueCreate(48, sizeof(Event));
  lock = xSemaphoreCreateMutex();

  if (!incoming || !lock || xTaskCreate(worker, "deck-log", 8192, nullptr, 1, nullptr) != pdPASS) {
    state.store(Unavailable);
  }
}
}
