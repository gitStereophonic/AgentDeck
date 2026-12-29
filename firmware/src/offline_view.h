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
  started = tick;
  hint = "";
}

int order(uint8_t* rows) {
  int count = 0, position = 0;

  for (int i = 0; i < slots; i++) {
    if (catalog[i].saved && catalog[i].count && !hidden(catalog[i])) {
      rows[count++] = i;
    }
  }

  std::sort(rows, rows + count, [](int a, int b) {
    return catalog[a].saved > catalog[b].saved;
  });

  for (int i = 0; i < count; i++) {
    if (rows[i] == chosen) {
      position = i;
    }
  }

  chosen = count ? rows[position] : -1;

  return count;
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
    NoticeLog::state.store(NoticeLog::Loading);

    return;
  }

  if (job.load() != Idle || (status != NoticeLog::Ready && !(enabled && c == 's'))) {
    return;
  }

  hint = "";

  if (page == Confirm || page == ConfirmOne) {
    if (c == 'y' && removalShown && mounted == NoticeLog::mountId.load()) {
      if (page == ConfirmOne && chosen >= 0 && catalog[chosen].count && !hidden(catalog[chosen])) {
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

  if (!scanned) {
    return;
  }

  uint8_t rows[slots];
  const int count = order(rows);

  if (input.enter && count) {
    message = number = 0;
    submit(Read, chosen);
  } else if (c == 'x' || (c == 'd' && count)) {
    removalShown = false;
    page = c == 'd' ? ConfirmOne : Confirm;
  } else if (step && count) {
    const int pos = std::find(rows, rows + count, chosen) - rows;
    chosen = rows[(pos + count + step) % count];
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

void draw() {
  box(0, 16, 240, 16, 0x2148);
  box(0, 115, 240, 20, 0x2148);
  text("CACHE", 21, 20, TFT_YELLOW);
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
    text(record.flags == 4 ? "You" : names[h.agent], 67, 20, colors[h.agent]);
    text(String(message + 1) + "/" + h.count, 113, 20, TFT_WHITE);
    text(stamp(h), 188, 20, muted);
    text(String("Up/Down msg   < > ") + (number + 1) + "/" + pages + "   Esc list", 120, 121, muted);

    return;
  }

  uint8_t rows[slots];
  const int count = order(rows);
  const int pos = std::find(rows, rows + count, chosen) - rows;
  const int first = max(0, min(pos - 1, count - 3));
  text(String(count ? pos + 1 : 0) + "/" + count, 71, 20, TFT_WHITE);
  const char* label = damaged ? "Gaps" : !linked ? "Offline" : fetching || work == Save ? "Sync" :
    retrying ? "Retry" : "Saved";
  text(label, 127, 20, damaged || retrying ? TFT_YELLOW : muted);
  text("Read only", 200, 20, muted);

  if (!count) {
    text(linked ? "Waiting for messages" : "Connect to Mac to sync", 120, 66, muted);
  }

  for (int i = first; i < min(first + 3, count); i++) {
    const Header& h = catalog[rows[i]];
    const int y = 33 + 27 * (i - first);

    if (i == pos) {
      box(0, y, 240, 26, 0x29cb);
      box(0, y, 3, 26, colors[h.agent]);
    }

    text(names[h.agent], 26, y + 3, colors[h.agent]);
    caption(h.project, 95, y + 3, 15, 0, muted);
    text(stamp(h), 191, y + 3, muted);
    caption(h.title, 120, y + 15, 37, i == pos ? tick - started : 0, TFT_WHITE);
  }

  text(*hint ? hint : work == Read ? "Opening..." : "Enter read  D one  X all  S pause  Esc", 120, 121, muted);
}
}
