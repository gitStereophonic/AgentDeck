#pragma once

namespace SoundMenu {
bool active, rescan;
int cursor, started;
SoundFiles::Catalog catalog;
const char* notice = "";

void refresh() {
  const auto state = NoticeLog::state.load();

  if (state == NoticeLog::NoCard || state == NoticeLog::FileError) {
    NoticeLog::state.store(NoticeLog::Loading);
  } else if (state == NoticeLog::Ready) {
    NoticeLog::checkCard.store(true);
  }

  catalog.count = 0;
  rescan = true;
  notice = "Reading /ADSOUNDS...";
}

void open() {
  active = true;
  Settings::preview = -1;
  Settings::failed = false;
  cursor = Settings::cursor == Settings::ClaudeVolume ? 1 : 4;
  started = tick;
  refresh();
}

void choose(int step) {
  auto& file = Settings::soundDraft.names[cursor / 3][cursor % 3];
  int pos = *file == '-' && !file[1] ? 1 : 0;

  for (int i = 0; i < catalog.count; i++) {
    if (!strcasecmp(file, catalog.files[i])) {
      pos = i + 2;
      break;
    }
  }

  pos = (pos + step + catalog.count + 2) % (catalog.count + 2);
  memset(file, 0, sizeof(file));
  strcpy(file, pos == 0 ? "" : pos == 1 ? "-" : catalog.files[pos - 2]);
}

void key(Keyboard_Class& keys, const Keyboard_Class::KeysState& state) {
  if (keys.isPressed() != 1) {
    return;
  }

  const char c = state.word.empty() ? 0 : state.word.back();
  started = tick;
  notice = "";
  Settings::failed = false;
  Settings::preview = -1;

  if (state.enter || state.del || keys.isKeyPressed('`') || c == 'o') {
    Settings::key(keys, state);
    active = Settings::active;
  } else if (c == 's') {
    active = false;
  } else if (c == 'r') {
    refresh();
  } else if (c == ';' || c == '.') {
    cursor = (cursor + (c == ';' ? 5 : 1)) % 6;
  } else if (c == ',' || c == '/') {
    choose(c == ',' ? -1 : 1);
  } else if (state.space) {
    if (Settings::volume(cursor / 3)) {
      Settings::preview = cursor;
    } else {
      notice = "Muted by volume or profile";
    }
  } else if (c == '-' || c == '=') {
    const int field = cursor / 3 ? Settings::CodexVolume : Settings::ClaudeVolume;

    if (Settings::overridden(field)) {
      notice = "Select Normal profile first";
    } else {
      auto& value = Settings::draft[field];
      value = constrain(value + (c == '-' ? -1 : 1), 0, 10);
    }
  }

  if (!active) {
    rescan = false;
  }
}

void draw() {
  constexpr uint16_t muted = 0xb59c;
  const char* events[] = {"Input", "Done", "Error", "Stop", "Done", "Error"};
  box(0, 0, 240, 17, 0x2148);
  text("SOUNDS", 25, 4, TFT_WHITE);
  text("R scan  Enter save  Esc cancel", 145, 4, muted);

  for (int i = 0; i < 6; i++) {
    const int y = 18 + 16 * i;
    const int agent = i / 3;
    const char* file = Settings::soundDraft.names[agent][i % 3];
    const bool off = !strcmp(file, "-");

    if (i == cursor) {
      box(0, y, 240, 16, 0x29cb);
      box(0, y, 3, 16, colors[agent]);
    }

    text(names[agent], 26, y + 4, colors[agent]);
    text(events[i], 68, y + 4, i == cursor ? TFT_WHITE : muted);
    caption(!*file ? "Default" : off ? "Off" : file, 163, y + 4, 24,
      i == cursor ? tick - started : 0, off ? muted : TFT_WHITE);
  }

  const int volume = Settings::shown(cursor / 3 ? Settings::CodexVolume : Settings::ClaudeVolume);
  const String hint = String("< > file  Space test  -/+ ") + (volume * 10) + "%";
  box(0, 116, 240, 19, 0x2148);
  text(Settings::failed ? "Save failed   Enter retry" : *notice ? String(notice) : hint,
    120, 122, Settings::failed || *notice ? TFT_YELLOW : muted);
}
}
