#pragma once

#include "offline_sync.h"

namespace Offline {
constexpr uint16_t muted = 0xb59c;
int message, number, started;
const char* hint = "";
bool removalShown;

void open() {
  NoticeLog::checkCard.store(true);
  page = List;
  chats.reload = true;
  chats.shown = false;
  started = tick;
  hint = "";
}

void updateOrder() {
  if (chats.count && !chats.reload && !chats.appended) {
    return;
  }

  const bool rebuild = chats.reload || !chats.count;
  const int selectedSlot = chats.count ? chats.items[chats.pos].slot() : -1;
  uint8_t rows[slots];
  int count = 0;

  for (int i = 0; i < slots; i++) {
    const Header& h = catalog[i];

    if (!h.saved || !h.count || hidden(h)) {
      continue;
    }

    if (!rebuild && std::any_of(chats.items, chats.items + chats.count, [&h](const Chat& item) {
      return h.matches(item.agent, item.key);
    })) {
      continue;
    }

    rows[count++] = i;
  }

  std::sort(rows, rows + count, [](int a, int b) {
    const Header& left = catalog[a];
    const Header& right = catalog[b];

    if (left.saved != right.saved) {
      return left.saved > right.saved;
    }

    return left.agent != right.agent ? left.agent < right.agent : memcmp(left.key, right.key, sizeof(left.key)) < 0;
  });

  if (rebuild) {
    chats.count = 0;
  }

  int next = 0;

  for (int i = 0; i < count && chats.count < capacity; i++) {
    const Header& h = catalog[rows[i]];

    if (rows[i] == selectedSlot) {
      next = chats.count;
    }

    Chat& item = chats.items[chats.count++];
    item.agent = h.agent;
    memcpy(item.key, h.key, sizeof(item.key));
  }

  if (rebuild) {
    chats.focus(next);
  }

  chats.appended = chats.reload = false;
}

int renderBody(bool render) {
  const Record& record = *reader->at(message);
  const char* body = reinterpret_cast<const char*>(&record + 1);
  int total = 0;

  for (int pos = 0; pos < record.length; total++) {
    pos = Inbox::layoutText(body, record.length, pos, render && total == number);
  }

  return total;
}

void key(Keyboard_Class& keys, const Keyboard_Class::KeysState& input) {
  if (keys.isPressed() != 1) {
    return;
  }

  const char c = input.word.empty() ? 0 : input.word.back();
  const int step = c == ';' ? -1 : c == '.' ? 1 : 0;

  if (c == 'q' || keys.isKeyPressed('`') || input.del) {
    if (page == Reading) {
      reader.reset();
    }

    page = page == List || c == 'q' ? Closed : List;

    return;
  }

  if (page == Reading) {
    if (step) {
      message = constrain(message + step, 0, reader->header.count - 1);
      number = 0;
    } else if (c == ',' && number) {
      number--;
    } else if ((c == '/' || input.enter) && number + 1 < renderBody(false)) {
      number++;
    }

    return;
  }

  const auto status = NoticeLog::state.load();

  if (c == 'r' && (status == NoticeLog::NoCard || status == NoticeLog::FileError)) {
    NoticeLog::retryMount();

    return;
  }

  if (job.load() != Idle || (status != NoticeLog::Ready && !(enabled && c == 's'))) {
    return;
  }

  hint = "";

  if (page == Confirm || page == ConfirmOne) {
    if (c == 'y' && removalShown && mounted == NoticeLog::mountId.load()) {
      const int chosen = chats.chosen();

      if (page == ConfirmOne && chosen >= 0) {
        discard = fetching;
        submit(Remove, chosen);
      } else if (page == Confirm) {
        submit(Clear);
      }

      page = List;
      removalShown = false;
    }

    return;
  }

  if (c == 's') {
    if (layout.putBool(preference, !enabled)) {
      enabled = !enabled;
      reset();
    } else {
      hint = "Cannot save setting";
    }

    return;
  }

  if (failed && c == 'r') {
    reset();
  }

  if (!scanned || mounted != NoticeLog::mountId.load()) {
    return;
  }

  const int chosen = chats.chosen();

  if (c == 'r') {
    chats.reload = true;
    chats.shown = false;
    started = tick;
  } else if (input.enter && chosen >= 0) {
    message = number = 0;
    submit(Read, chosen);
  } else if (c == 'x' || (c == 'd' && chosen >= 0)) {
    removalShown = false;
    page = c == 'd' ? ConfirmOne : Confirm;
  } else if (step && chats.count && !chats.reload) {
    chats.focus((chats.pos + chats.count + step) % chats.count);
    started = tick;
  }
}

String stamp(const Header& row) {
  const time_t local = int64_t(row.saved) + row.zone * 60;
  struct tm date = {};
  char value[20] = {};
  gmtime_r(&local, &date);
  strftime(value, sizeof(value), "%d.%m.%y %H:%M", &date);

  return String(value);
}

void drawFreshness(Freshness status, int x, int y) {
  switch (status) {
    case Freshness::Fresh: text("Fresh", x, y, 0x77f2); break;
    case Freshness::Stale: text("Stale", x, y, TFT_YELLOW); break;
    case Freshness::Sync: text("Sync", x, y, 0x7edf); break;
    case Freshness::Offline: text("Offline", x, y, muted); break;
    case Freshness::Retry: text("Retry", x, y, 0xfbae); break;
  }
}

void draw() {
  box(0, 16, 240, 16, 0x2148);
  box(0, 115, 240, 20, 0x2148);
  text(page == Reading ? "Q" : "CACHE", page == Reading ? 9 : 21, 20, TFT_YELLOW);
  const auto status = NoticeLog::state.load();
  const auto work = job.load();

  const bool clearing = work == Clear || work == Remove ||
    (work == Done && (pendingJob == Clear || pendingJob == Remove));

  if (status != NoticeLog::Ready || work == Scan || clearing ||
      (work == Done && pendingJob == Scan) || failed || !enabled || !scanned) {
    removalShown = false;
    const bool ready = status == NoticeLog::Ready;
    const char* info = !ready ? "Check microSD" : failed ? "Cannot access cache" :
      !enabled ? "Offline cache is off" : clearing ? "Clearing..." : "Reading card...";
    text(info, 120, 59, TFT_WHITE);
    text(!ready || failed ? enabled ? "R retry   S off   Esc back" : "R retry   Esc back" :
      !enabled ? "S enable encrypted sync   Esc back" :
      "Esc back", 120, 121, muted);
    text(hint, 120, 82, TFT_YELLOW);

    return;
  }

  if (page == ConfirmOne) {
    const int chosen = chats.chosen();

    if (chosen < 0) {
      page = List;
      removalShown = false;

      return;
    }

    const Header& h = catalog[chosen];
    text("Remove one cached chat?", 120, 38, TFT_YELLOW);
    text(names[h.agent], 48, 55, colors[h.agent]);
    caption(h.project, 154, 55, 17, 0, muted);
    caption(h.title, 120, 71, 37, tick - started, TFT_WHITE);
    text("Returns with a new message", 120, 95, muted);
    text("Y remove   Esc cancel", 120, 121, TFT_YELLOW);
    removalShown = true;

    return;
  }

  if (page == Confirm) {
    text("Clear all cached chats?", 120, 54, TFT_YELLOW);
    text("Sync will turn off", 120, 75, TFT_WHITE);
    text("Y clear   Esc cancel", 120, 121, muted);
    removalShown = true;

    return;
  }

  if (page == Reading) {
    const Header& h = reader->header;
    const Record& record = *reader->at(message);
    const int pages = renderBody(true);
    const int slot = chats.count ? chats.items[chats.pos].slot() : -1;
    text(record.flags == 4 ? "You" : names[h.agent], 39, 20, colors[h.agent]);
    text(String(message + 1) + "/" + h.count, 75, 20, TFT_WHITE);
    drawFreshness(freshness(h, slot, true), 116, 20);
    text(stamp(h), 192, 20, muted);
    text(String("Up/Down msg   < > ") + (number + 1) + "/" + pages + "   Esc list", 120, 121, muted);

    return;
  }

  updateOrder();
  const int count = chats.count, pos = chats.pos, first = chats.first;
  text(String(count ? pos + 1 : 0) + "/" + count, 71, 20, TFT_WHITE);
  const char* label = damaged ? "Gaps" : !linked ? "Offline" : fetching || work == Save ? "Sync" :
    retrying ? "Retry" : "Saved";
  text(label, 127, 20, damaged || retrying ? TFT_YELLOW : muted);
  text("Read only", 200, 20, muted);

  if (!count) {
    text(linked ? "Waiting for messages" : "Connect to Mac to sync", 120, 66, muted);
  }

  for (int i = first; i < min(first + 3, count); i++) {
    const Chat& item = chats.items[i];
    const int slot = item.slot();
    const int y = 33 + 27 * (i - first);

    if (i == pos) {
      box(0, y, 240, 26, 0x29cb);
      box(0, y, 3, 26, colors[item.agent]);
    }

    text(names[item.agent], 26, y + 3, colors[item.agent]);

    if (slot < 0) {
      text("Gone - R reload", 120, y + 15, TFT_YELLOW);
      continue;
    }

    const Header& h = catalog[slot];
    caption(h.project, 95, y + 3, 15, 0, muted);
    text(stamp(h), 191, y + 3, muted);
    caption(h.title, 96, y + 15, 29, i == pos ? tick - started : 0, TFT_WHITE);
    drawFreshness(freshness(h, slot), 211, y + 15);
  }

  chats.shown = count && chats.items[pos].slot() >= 0;
  text(*hint ? hint : work == Read ? "Opening..." : "Enter read D one X all S pause R reload", 120, 121, muted);
}
}
