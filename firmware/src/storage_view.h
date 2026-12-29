#pragma once

#include "storage_usage.h"

namespace Storage {
enum Category { Journal, Cache, Voice, Sounds, Count };
struct Snapshot {
  uint32_t request, mount;
  uint64_t sizes[Count], total, freeBytes;
  bool partial, failed, done;
};

Snapshot published;
std::atomic<uint32_t> requested{0};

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
  const uint32_t id = requested.load();
  const uint32_t mount = NoticeLog::mountId.load();

  if (!id) {
    return false;
  }

  if (result.request != id || result.mount != mount) {
    result = {};
    result.request = id;
    result.mount = mount;
    result.failed = !NoticeLog::sameCard() || !start(result, scan);
  } else if (result.done || result.failed) {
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
    } while (scan.remaining && millis() - since < 12 && requested.load() == id);

    if (scan.remaining && !result.failed) {
      return true;
    }

    result.freeBytes = scan.freeBytes();
    result.done = !result.failed;
  }

  if (!NoticeLog::sameCard()) {
    return false;
  }

  xSemaphoreTake(NoticeLog::lock, portMAX_DELAY);
  published = result;
  xSemaphoreGive(NoticeLog::lock);

  return !result.failed && !result.done;
}

bool active;
int cursor;
uint32_t shownMount;

void refresh() {
  static uint32_t sequence;
  shownMount = 0;
  NoticeLog::checkCard.store(true);
  requested.store(++sequence);
}

void open() {
  active = true;
  cursor = Journal;
  refresh();
}

void key(Keyboard_Class& keys, const Keyboard_Class::KeysState& input) {
  if (keys.isPressed() != 1) {
    return;
  }

  const char c = input.word.empty() ? 0 : input.word.back();

  if (keys.isKeyPressed('`') || input.del || c == 'm') {
    active = false;
    requested.store(0);
  } else if (c == 'r') {
    NoticeLog::retryMount();
    refresh();
  } else if (c == ';' || c == '.') {
    cursor = (cursor + (c == ';' ? Count - 1 : 1)) % Count;
  } else if (input.enter && shownMount && shownMount == NoticeLog::mountId.load() &&
             NoticeLog::state.load() == NoticeLog::Ready) {
    active = false;
    requested.store(0);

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

void draw() {
  constexpr uint16_t muted = 0xb59c;
  const auto state = NoticeLog::state.load();
  const bool ready = state == NoticeLog::Ready;
  static Snapshot view;

  if (ready && xSemaphoreTake(NoticeLog::lock, 0)) {
    view = published;
    xSemaphoreGive(NoticeLog::lock);
  }

  const bool current = ready && view.request == requested.load() && view.mount == NoticeLog::mountId.load();
  box(0, 16, 240, 16, 0x2148);
  box(0, 115, 240, 20, 0x2148);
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
  const bool low = view.freeBytes < view.total / 10;
  const uint16_t color = low ? TFT_YELLOW : 0x77d8;
  text(view.done ? String(space) + " free / " + total : String("Checking ") + total,
       147, 20, view.done ? color : muted);
  box(6, 35, 228, 4, 0x2148);

  if (view.done && view.freeBytes) {
    box(6, 35, max(1, int(228 * view.freeBytes / view.total)), 4, color);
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

  text("Up/Dn  Enter open  R refresh  Esc", 120, 121, muted);
}
}
