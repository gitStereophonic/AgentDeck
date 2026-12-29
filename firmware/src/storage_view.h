#pragma once

#include "storage_usage.h"

namespace Storage {
enum Category { Journal, Cache, Voice, Sounds, Count };
struct Snapshot : ScanInfo {
  uint64_t sizes[Count], total, freeBytes;
  uint32_t clusterBytes;
  uint8_t type, mhz;
  bool partial;
};

Snapshot published;
std::atomic<bool> active{false}, requested{false};

bool measure(const char* path, uint64_t& bytes) {
  auto& card = NoticeLog::card;
  FsFile file;

  if (!card.exists(path)) {
    return true;
  }

  if (!file.open(&card, path, O_RDONLY)) {
    return false;
  }

  const bool regular = file.isFile();
  bytes += file.fileSize();

  return file.close() && regular;
}

bool measureSounds(Snapshot& result) {
  auto& card = NoticeLog::card;

  if (!card.exists(SoundFiles::folder)) {
    return true;
  }

  FsFile dir, item;

  if (!dir.open(&card, SoundFiles::folder, O_RDONLY) || !dir.isDir()) {
    return false;
  }

  // Follow the sound menu's directory limit and flag an incomplete total
  for (int i = 0; item.openNext(&dir, O_RDONLY); ++i) {
    if (i == 64) {
      result.partial = true;
      item.close();
      break;
    }

    char name[SoundFiles::width + 1] = {};

    if (item.isFile() && !item.isHidden() && item.getName(name, sizeof(name)) && SoundFiles::valid(name)) {
      result.sizes[Sounds] += item.fileSize();
    }

    if (!item.close()) {
      return false;
    }
  }

  return !dir.getError() && dir.close();
}

bool start(Snapshot& result, Allocation& scan) {
  auto& card = NoticeLog::card;
  const auto type = card.fatType();
  const auto first = type == 64 ? card.dataStartSector() : card.fatStartSector();

  if (!scan.begin(type, first, card.card()->sectorCount(), card.clusterCount(), card.bytesPerCluster())) {
    return false;
  }

  result.total = scan.total();
  result.type = type;
  result.mhz = NoticeLog::recovery.mhz;
  result.clusterBytes = scan.clusterBytes;
  result.sectors = scan.remaining;
  result.sizes[Journal] = NoticeLog::file.fileSize();

  if (!measure(Offline::path, result.sizes[Cache])) {
    return false;
  }

  for (int i = 0; i < VoiceStore::capacity; ++i) {
    VoiceStore::SlotPath path;
    VoiceStore::slotPath(path, i);

    if (!measure(path, result.sizes[Voice])) {
      return false;
    }
  }

  return measureSounds(result);
}

// Only the card worker reads sectors. Keep voice recording and alerts ahead of scans
bool serviceCard() {
  static Snapshot result;
  static Allocation scan;
  static uint32_t lastUpdate;
  const uint32_t mount = NoticeLog::mountId.load();
  const bool refresh = requested.exchange(false);
  const uint32_t now = millis();

  if (result.due(mount, active.load(), refresh, now)) {
    const bool reuse = result.mount == mount && result.done;
    const uint64_t previous = result.freeBytes;
    result = {};
    result.mount = mount;
    result.started = now;
    result.cached = reuse;
    result.freeBytes = reuse ? previous : 0;
    result.failed = !NoticeLog::sameCard() || !start(result, scan);
  } else if (result.mount != mount || !result.running()) {
    return false;
  } else {
    alignas(4) static uint8_t data[2048];
    const uint32_t since = millis();

    do {
      const unsigned n = min(scan.remaining, uint32_t(sizeof(data) / 512));

      if (!NoticeLog::card.card()->readSectors(scan.sector, data, n)) {
        result.failed = true;
        break;
      }

      for (unsigned i = 0; i < n; ++i) {
        scan.consume(data + i * 512);
      }
    } while (scan.remaining && millis() - since < 12);

    result.read = result.sectors - scan.remaining;

    if (!scan.remaining) {
      result.freeBytes = scan.freeBytes();
      result.cached = false;
      result.done = true;
    } else if (!result.failed && millis() - lastUpdate < 200) {
      return true;
    }
  }

  if (!NoticeLog::sameCard()) {
    return false;
  }

  lastUpdate = millis();

  if (!result.running()) {
    result.ended = lastUpdate;
  }

  xSemaphoreTake(NoticeLog::lock, portMAX_DELAY);
  published = result;
  xSemaphoreGive(NoticeLog::lock);

  return result.running();
}

bool details;
int cursor;
uint32_t shownMount;

void refresh() {
  NoticeLog::checkCard.store(true);
  requested.store(true);
}

void open() {
  details = false;
  shownMount = 0;
  cursor = Journal;
  active.store(true);
  refresh();
}

void key(Keyboard_Class& keys, const Keyboard_Class::KeysState& input) {
  if (keys.isPressed() != 1) {
    return;
  }

  const char c = input.word.empty() ? 0 : input.word.back();

  const bool back = keys.isKeyPressed('`') || input.del;

  if ((c == 'd' && (details || shownMount)) || (details && back)) {
    details = !details;
  } else if (back || c == 'm') {
    active.store(false);
  } else if (c == 'r') {
    NoticeLog::retryMount();
    refresh();
  } else if (details) {
    return;
  } else if (c == ';' || c == '.') {
    cursor = (cursor + (c == ';' ? Count - 1 : 1)) % Count;
  } else if (input.enter && shownMount && shownMount == NoticeLog::mountId.load() &&
             NoticeLog::state.load() == NoticeLog::Ready) {
    active.store(false);

    if (cursor == Journal) {
      NoticeView::open();
    } else if (cursor == Cache) {
      Offline::open();
    } else if (cursor == Voice) {
      Outbox::open(false);
    } else {
      Settings::open();
      SoundMenu::open();
    }
  }
}

void drawDetails(const Snapshot& view) {
  constexpr uint16_t muted = 0xb59c;
  const uint32_t ms = view.elapsed(millis());
  char line[48], cluster[20];
  sizeLabel(cluster, view.clusterBytes);
  const char* fs = view.type == 64 ? "exFAT" : view.type == 32 ? "FAT32" : "FAT16";
  text("SD SCAN", 30, 20, TFT_WHITE);
  text(view.failed ? "Read failed" : view.done ? "Complete" : "Scanning", 176, 20,
       view.failed ? TFT_YELLOW : 0x77d8);
  snprintf(line, sizeof(line), "%s    SPI %u MHz", fs, unsigned(view.mhz));
  text(line, 120, 40, muted);
  text(String("Cluster ") + cluster, 120, 55, muted);
  snprintf(line, sizeof(line), "%u / %u sectors   %u%%", unsigned(view.read), unsigned(view.sectors), view.percent());
  text(line, 120, 71, TFT_WHITE);
  snprintf(line, sizeof(line), "Elapsed  %u.%03u s", unsigned(ms / 1000), unsigned(ms % 1000));
  text(line, 120, 93, 0x77d8);
  text("R refresh   D / Esc back", 120, 121, muted);
}

void draw() {
  constexpr uint16_t muted = 0xb59c;
  const auto state = NoticeLog::state.load();
  const bool ready = state == NoticeLog::Ready;
  static Snapshot view;

  if (ready && xSemaphoreTake(NoticeLog::lock, 0)) {
    view = published;
    xSemaphoreGive(NoticeLog::lock);
  }

  const bool current = ready && view.mount && view.mount == NoticeLog::mountId.load();
  box(0, 16, 240, 16, 0x2148);
  box(0, 115, 240, 20, 0x2148);

  if (details && current && view.sectors) {
    drawDetails(view);

    return;
  }

  details = false;
  text("microSD", 29, 20, TFT_WHITE);

  if (!current || view.failed) {
    shownMount = 0;
    const bool waiting = ready && !current;
    const char* status = waiting ? "Scanning..." : ready ? "Cannot read storage" :
      state == NoticeLog::Loading ? "Connecting..." : "microSD unavailable";
    text(status, 120, 61, waiting ? muted : TFT_YELLOW);
    text("R retry   Esc back", 120, 121, muted);

    return;
  }

  shownMount = view.mount;
  char total[20], space[20];
  sizeLabel(total, view.total);
  sizeLabel(space, view.freeBytes);
  const uint16_t color = !view.done ? 0x67df : view.freeBytes < view.total / 10 ? TFT_YELLOW : 0x77d8;
  const String label = view.done ? String(space) + " free / " + total :
    view.cached ? String("Cached ") + space + " free" : String("Volume ") + total;
  text(label, 147, 20, view.done ? color : muted);
  box(6, 35, 228, 4, 0x2148);
  const int width = view.done ? int(228 * view.freeBytes / view.total) : int(228 * view.percent() / 100);

  if (width || (view.done && view.freeBytes)) {
    box(6, 35, max(1, width), 4, color);
  }

  const char* labels[] = {"Log (fixed)", "Cache (fixed)", "Voice queue", "Sounds (WAV)"};

  for (int i = 0; i < Count; ++i) {
    const int y = 42 + 18 * i;
    char size[20];
    sizeLabel(size, view.sizes[i]);

    if (i == cursor) {
      box(0, y, 240, 17, 0x29cb);
      box(0, y, 3, 17, 0x77d8);
    }

    text(labels[i], 61, y + 5, i == cursor ? TFT_WHITE : muted);
    text(String(size) + (i == Sounds && view.partial ? "+" : ""), 184, y + 5, TFT_WHITE);
  }

  char hint[48];
  const unsigned tenths = view.elapsed(millis()) / 100;

  if (view.done) {
    snprintf(hint, sizeof(hint), "%u.%us  Enter open  D info  R scan  Esc", tenths / 10, tenths % 10);
  } else {
    snprintf(hint, sizeof(hint), "Scan %u%%  %u.%us  Enter open  D info", view.percent(), tenths / 10, tenths % 10);
  }

  text(hint, 120, 121, view.done ? muted : color);
}
}
