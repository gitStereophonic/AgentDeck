#pragma once

namespace Settings {
enum Field { Brightness, Timeout, Wake, Profile, CodexVolume, ClaudeVolume, ApprovalVolume, Fields };
enum Mode { Normal, Silent, Night };
constexpr uint16_t seconds[] = {15, 30, 60, 120, 300, 0};
constexpr uint8_t upper[] = {10, 5, 1, 2, 10, 10, 10};
constexpr char storageKey[] = "panel-v4";
template<int N>
struct LegacyPanel {
  uint8_t fields[N];
  SoundFiles::Name names[2][3];
};
struct Panel {
  uint8_t fields[Fields];
  SoundFiles::Choices sounds;
};
static_assert(sizeof(LegacyPanel<6>) == 156 && sizeof(LegacyPanel<Fields>) == 157 &&
              sizeof(Panel) == 232, "Migrate existing NVS panels first");
SoundFiles::Choices sounds, soundDraft;
uint8_t saved[Fields] = {6, 2, 1, Normal, 5, 5, 8};
uint8_t draft[Fields];
bool active, failed, dark, waitRelease, migrate;
int cursor, preview = -1;
uint32_t lastInput;
int backlight = -1;

const uint8_t* values() {
  return active ? draft : saved;
}

template<class T>
bool readPanel(const char* key, T& data) {
  return layout.getBytesLength(key) == sizeof(data) &&
    layout.getBytes(key, &data, sizeof(data)) == sizeof(data);
}

void begin() {
  Panel panel = {};
  migrate = !readPanel(storageKey, panel);

  if (migrate) {
    LegacyPanel<Fields> v3 = {};
    LegacyPanel<6> v2 = {};
    panel.fields[ApprovalVolume] = saved[ApprovalVolume];

    if (readPanel("panel-v3", v3)) {
      memcpy(panel.fields, v3.fields, sizeof(v3.fields));
      memcpy(panel.sounds.names, v3.names, sizeof(v3.names));
    } else if (readPanel("panel-v2", v2)) {
      memcpy(panel.fields, v2.fields, sizeof(v2.fields));
      memcpy(panel.sounds.names, v2.names, sizeof(v2.names));
    } else if (readPanel("panel-v1", v2.fields)) {
      memcpy(panel.fields, v2.fields, sizeof(v2.fields));
    } else {
      return;
    }
  }

  for (int i = 0; i < Fields; ++i) {
    const auto value = panel.fields[i];

    if (value <= upper[i] && (i != Brightness || value)) {
      saved[i] = value;
    } else {
      migrate = true;
    }
  }

  for (int row = 0; row < AlertSounds::Count; ++row) {
    const auto& file = panel.sounds.at(row);

    if (!*file || !strncmp(file, "-", sizeof(file)) || SoundFiles::valid(file) ||
        (memchr(file, 0, sizeof(file)) && SoundLibrary::index(file) >= 0)) {
      memcpy(sounds.at(row), file, sizeof(file));
    } else {
      migrate = true;
    }
  }
}

Field channel(int row) {
  return row >= AlertSounds::Approval ? ApprovalVolume : row < 3 ? ClaudeVolume : CodexVolume;
}

uint8_t level(Field field) {
  const auto* v = values();

  // The midpoint keeps the original master volume of 48
  return v[Profile] == Normal ? v[field] * 96 / 10 : 0;
}

uint8_t volume(int agent) {
  return level(agent ? CodexVolume : ClaudeVolume);
}

bool overridden(int field) {
  return (draft[Profile] == Night && (field == Brightness || field == Wake)) ||
         (draft[Profile] != Normal && field >= CodexVolume);
}

int shown(int field) {
  if (overridden(field)) {
    return field == Brightness ? min(2, int(draft[field])) : 0;
  }

  return draft[field];
}

void wake() {
  lastInput = millis();
  dark = false;
}

void sleepNow() {
  dark = true;
  waitRelease = true;
}

bool consume(int count) {
  if (!count) {
    waitRelease = false;

    return false;
  }

  if (!waitRelease) {
    waitRelease = dark;
    wake();
  }

  return waitRelease;
}

void update(bool busy, uint32_t events) {
  static uint32_t observed;
  const auto* v = values();
  const bool night = v[Profile] == Night;

  if (busy || (events != observed && v[Wake] && !night)) {
    wake();
  }

  observed = events;
  const uint32_t idle = millis() - lastInput;
  const uint32_t limit = seconds[v[Timeout]] * 1000u;
  int level = (night ? min(2, int(v[Brightness])) : v[Brightness]) * 255 / 10;

  if (limit && idle >= limit) {
    dark = true;
  } else if (limit && idle >= min(uint32_t(30000), limit / 2)) {
    level /= 4;
  }

  if (dark) {
    level = 0;
  }

  if (backlight != level) {
    M5Cardputer.Display.setBrightness(level);
    backlight = level;
  }
}

void open() {
  memcpy(draft, saved, sizeof(draft));
  soundDraft = sounds;
  active = true;
  failed = false;
  cursor = Brightness;
}

void key(Keyboard_Class& keys, const Keyboard_Class::KeysState& state) {
  if (keys.isPressed() != 1) {
    return;
  }

  const char c = state.word.empty() ? 0 : state.word.back();
  preview = -1;
  failed = false;

  if (keys.isKeyPressed('`') || state.del || c == 'o') {
    active = false;
  } else if (state.enter) {
    Panel panel;
    memcpy(panel.fields, draft, sizeof(draft));
    panel.sounds = soundDraft;

    if ((migrate || memcmp(saved, draft, sizeof(saved)) || memcmp(&sounds, &soundDraft, sizeof(sounds))) &&
        layout.putBytes(storageKey, &panel, sizeof(panel)) != sizeof(panel)) {
      failed = true;

      return;
    }

    migrate = false;
    memcpy(saved, draft, sizeof(saved));
    sounds = soundDraft;
    active = false;
  } else if (c == ';' || c == '.') {
    cursor = (cursor + (c == ';' ? Fields - 1 : 1)) % Fields;
  } else if (!overridden(cursor) && (c == ',' || c == '/')) {
    const int step = c == ',' ? -1 : 1;
    draft[cursor] = constrain(draft[cursor] + step, cursor == Brightness ? 1 : 0, int(upper[cursor]));
  } else if (state.space && cursor >= CodexVolume && shown(cursor)) {
    preview = cursor == ApprovalVolume ? AlertSounds::Approval :
      (cursor == CodexVolume ? 3 : 0) + SoundFiles::Completion;
  }
}

void draw() {
  static const char* labels[] = {"Brightness", "Screen off", "Wake on alert", "Profile", "Codex", "Claude", "Approvals"};
  static const char* delays[] = {"15 sec", "30 sec", "1 min", "2 min", "5 min", "Never"};
  static const char* modes[] = {"Normal", "Silent", "Night"};
  const uint16_t muted = 0xb59c;
  const uint16_t accent = colors[1];
  box(0, 0, 240, 17, 0x2148);
  text("SETTINGS", 32, 4, accent);
  text("S sounds  Enter save  Esc", 157, 4, muted);

  for (int i = 0; i < Fields; ++i) {
    const int y = 17 + 14 * i;
    const uint16_t ink = overridden(i) ? muted : i == ClaudeVolume ? colors[0] : accent;
    const int n = shown(i);

    if (cursor == i) {
      box(0, y, 240, 14, 0x29cb);
      box(0, y, 3, 14, ink);
    }

    text(labels[i], 10 + 3 * strlen(labels[i]), y + 3, i == cursor ? TFT_WHITE : muted);

    if (i == Brightness || i >= CodexVolume) {
      for (int k = 0; k < 10; ++k) {
        box(100 + 7 * k, y + 4, 5, 6, k < n ? ink : 0x426b);
      }

      text(n ? String(n * 10) + "%" : "Off", 204, y + 3, ink);
    } else {
      const char* value = i == Timeout ? delays[n] : i == Profile ? modes[n] : n ? "On" : "Off";
      text(value, 204, y + 3, ink);
    }
  }

  const bool sound = cursor >= CodexVolume;
  const char* hint = failed ? "Save failed   Enter retry   Esc back" :
                     overridden(cursor) ? "Switch profile to edit this setting" :
                     draft[Profile] == Night ? "Night: 20% max, muted, no wake" :
                     draft[Profile] == Silent ? "Silent: all sounds muted" :
                     sound && !draft[cursor] ? "Left/Right volume   Muted" :
                     sound ? "Left/Right volume   Space test" : "Up/Down select   Left/Right change";
  box(0, 116, 240, 19, 0x2148);
  text(hint, 120, 122, failed ? TFT_YELLOW : muted);
}

void indicator() {
  if (saved[Profile] == Night) {
    screen.fillCircle(82, 8, 5, 0xb59c);
    screen.fillCircle(85, 6, 4, 0x1085);
  } else if (!volume(0) && !volume(1) && !level(ApprovalVolume)) {
    box(75, 6, 3, 5, 0xb59c);
    screen.fillTriangle(77, 8, 81, 3, 81, 13, 0xb59c);
    screen.drawLine(84, 6, 88, 10, 0xb59c);
    screen.drawLine(84, 10, 88, 6, 0xb59c);
  }
}
}
