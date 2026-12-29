#pragma once

#include <SPI.h>
#include <SdFat.h>
#include <esp_crc.h>
#include <esp_timer.h>

namespace Offline {
void serviceCard();
}

namespace SoundFiles {
void serviceCard();
}

namespace VoiceStore {
bool serviceCard();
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
enum Step : uint8_t { Init, Identity, Volume, Journal, Changed };
std::atomic<Step> problem{Init};
std::atomic<uint8_t> errorCode{0}, errorData{0}, clockMHz{0};

void report(Step step) {
  const auto code = card.sdErrorCode();
  const auto data = card.sdErrorData();
  problem.store(step);
  errorCode.store(code);
  errorData.store(data);
  Serial.printf("DECK sd=error step=%u mhz=%u code=%02X data=%02X\n",
                unsigned(step), unsigned(clockMHz.load()), unsigned(code), unsigned(data));
}

bool mountCard() {
  for (const uint8_t mhz : {16, 4}) {
    // SdFat ends the bus even with USER_SPI_BEGIN, including after a failed probe
    pinMode(12, OUTPUT);
    digitalWrite(12, HIGH);
    SPI.begin(40, 39, 14, 12);
    delay(20);
    clockMHz.store(mhz);

    if (!card.cardBegin(SdSpiConfig(12, USER_SPI_BEGIN | SHARED_SPI, SD_SCK_MHZ(mhz), &SPI))) {
      report(Init);
    } else if (!card.card()->readCID(&mountedId)) {
      report(Identity);
    } else if (!card.volumeBegin()) {
      report(Volume);
    } else {
      Serial.printf("DECK sd=mounted mhz=%u fs=%u\n", unsigned(mhz), unsigned(card.fatType()));

      return true;
    }

    if (mhz == 16) {
      card.end();
      delay(150);
    }
  }

  return false;
}

bool sameCard() {
  cid_t id;

  return card.card()->readCID(&id) && !memcmp(&id, &mountedId, sizeof(id));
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
    State failure = mounted ? FileError : NoCard;

    if (mounted && load() && prune()) {
      mountId++;
      state.store(Ready);
      Serial.println("DECK log=ready");
      uint32_t checked = 0;

      for (;;) {
        Event event;

        if (checkCard.exchange(false) && !sameCard()) {
          report(Changed);
          failure = NoCard;
          break;
        }

        const bool streaming = VoiceStore::serviceCard();

        if (!streaming) {
          if (!removeSelected()) {
            break;
          }

          SoundFiles::serviceCard();
          Offline::serviceCard();
        }

        if (xQueueReceive(incoming, &event, pdMS_TO_TICKS(streaming ? 4 : 100)) == pdTRUE) {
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

    if (failure == FileError) {
      report(Journal);
    }

    state.store(Loading);
    removing.store(false);
    VoiceStore::serviceCard();
    file.close();
    card.end();
    xQueueReset(incoming);
    Serial.println(failure == NoCard ? "DECK log=no-card" : "DECK log=error");
    state.store(failure);

    while (state.load() != Loading) {
      VoiceStore::serviceCard();
      delay(200);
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
