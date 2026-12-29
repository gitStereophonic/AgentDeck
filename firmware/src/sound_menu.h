#pragma once

namespace SoundMenu {
bool active, rescan;
int cursor, started;
SoundFiles::Catalog catalog;
const char* notice = "";

void refresh() {
  const auto state = NoticeLog::state.load();

  if (state == NoticeLog::NoCard || state == NoticeLog::FileError) {
    NoticeLog::retryMount();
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
  cursor = Settings::cursor == Settings::ApprovalVolume ? AlertSounds::Approval :
    Settings::cursor == Settings::ClaudeVolume ? 1 : 4;
  started = tick;
  refresh();
}

void choose(int step) {
  auto& file = Settings::soundDraft.at(cursor);
  const char* selection = catalog.next(SoundLibrary::bank, file, step);
  memset(file, 0, sizeof(file));
  strcpy(file, selection);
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
    cursor = (cursor + (c == ';' ? AlertSounds::Count - 1 : 1)) % AlertSounds::Count;
  } else if (c == ',' || c == '/') {
    choose(c == ',' ? -1 : 1);
  } else if (state.space) {
    if (Settings::level(Settings::channel(cursor))) {
      Settings::preview = cursor;
    } else {
      notice = "Muted by volume or profile";
    }
  } else if (c == '-' || c == '=') {
    const auto field = Settings::channel(cursor);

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
  const char* events[] = {"Input", "Done", "Error", "Stop", "Done", "Error", "Approval", "Question", "Reminder"};
  const char* triggers[] = {"Fn+A", "Fn+Q", "60 sec"};
  const bool alerts = cursor >= AlertSounds::Approval;
  box(0, 0, 240, 17, 0x2148);
  text(alerts ? "ALERTS 2/2" : "SOUNDS 1/2", 35, 4, TFT_WHITE);
  text("R scan  Enter save  Esc", 161, 4, muted);

  const int first = alerts ? AlertSounds::Approval : 0;
  const int end = alerts ? AlertSounds::Count : AlertSounds::Approval;
  const int height = alerts ? 32 : 16;

  for (int i = first; i < end; i++) {
    const int y = 18 + height * (i - first);
    const char* file = Settings::soundDraft.at(i);
    const bool off = !strcmp(file, "-");
    const auto accent = alerts ? TFT_YELLOW : colors[i / 3];

    if (i == cursor) {
      box(0, y, 240, height, 0x29cb);
      box(0, y, 3, height, accent);
    }

    if (alerts) {
      text(events[i], 38, y + 5, i == cursor ? TFT_WHITE : muted);
      text(triggers[i - first], 38, y + 18, accent);
    } else {
      text(names[i / 3], 26, y + 4, accent);
      text(events[i], 68, y + 4, i == cursor ? TFT_WHITE : muted);
    }

    const char* label = !*file ? "Default" : off ? "Off" : *file == '@' ? file + 1 : file;
    caption(label, 163, y + (alerts ? 12 : 4), 24,
      i == cursor ? tick - started : 0, off ? muted : TFT_WHITE);
  }

  const int volume = Settings::shown(Settings::channel(cursor));
  const int builtIn = SoundLibrary::index(Settings::soundDraft.at(cursor));
  const String source = builtIn < 0 ? String("< > sound") :
    String("Built-in ") + (builtIn + 1) + "/" + SoundLibrary::count;
  const String hint = source + "  Space test  -/+ " + (volume * 10) + "%";
  box(0, 116, 240, 19, 0x2148);
  text(Settings::failed ? "Save failed   Enter retry" : *notice ? String(notice) : hint,
    120, 122, Settings::failed || *notice ? TFT_YELLOW : muted);
}
}
