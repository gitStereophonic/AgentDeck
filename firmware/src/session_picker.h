#pragma once
#include <algorithm>

namespace SessionPicker {
bool active;
bool hidden, confirmAll;
const char* error = "";
int agent, started;

// Cardputer labels encode А..Я at 128..159 and а..я at 160..191
uint8_t fold(uint8_t c) {
  return (c >= 'A' && c <= 'Z') || (c >= 128 && c <= 159) ? c + 32 : c;
}

int compareLabel(const char* a, const char* b) {
  while (*a && fold(*a) == fold(*b)) {
    ++a;
    ++b;
  }

  return fold(*a) - fold(*b);
}

// Packet size changes can shorten the labels of every session at once
struct Entry {
  uint8_t key[sizeof(Row::key)];
  char title[sizeof(Row::title)], project[sizeof(Row::project)];

  bool operator<(const Entry& other) const {
    const int name = compareLabel(title, other.title);

    if (name) {
      return name < 0;
    }

    const int folder = compareLabel(project, other.project);

    return folder ? folder < 0 : memcmp(key, other.key, sizeof(key)) < 0;
  }

  int liveIndex(const Agent& list) const {
    for (int i = 0; i < list.count; i++) {
      if (!memcmp(key, list.rows[i].key, sizeof(key))) {
        return i;
      }
    }

    return -1;
  }
} entries[sizeof(Agent::rows) / sizeof(Row)];

struct Cursor {
  bool set;
  uint8_t key[8];
} cursors[3];
int count, pos, first;
bool displayed;

Agent& currentList() {
  return hidden ? CodexVisibility::hidden : agents[agent];
}

void focus(int next) {
  Cursor& cursor = cursors[hidden ? 2 : agent];
  pos = next;
  first = max(0, min(first, count - 3));

  if (pos < first) {
    first = pos;
  } else if (pos >= first + 3) {
    first = pos - 2;
  }

  memcpy(cursor.key, entries[pos].key, sizeof(cursor.key));
  cursor.set = true;
  displayed = false;
  started = tick;
}

void refresh(int preferred = -1) {
  const Agent& list = currentList();
  count = linked ? list.count : 0;
  displayed = false;

  if (!count) {
    return;
  }

  for (int i = 0; i < count; i++) {
    const Row& row = list.rows[i];
    Entry& entry = entries[i];
    memcpy(entry.key, row.key, sizeof(entry.key));
    memcpy(entry.title, row.title, sizeof(entry.title));
    memcpy(entry.project, row.project, sizeof(entry.project));
  }

  std::sort(entries, entries + count);
  const Cursor& cursor = cursors[hidden ? 2 : agent];
  const auto* key = cursor.set ? cursor.key : list.rows[list.index].key;
  int next = cursor.set ? min(pos, count - 1) : 0;

  if (preferred >= 0) {
    next = min(preferred, count - 1);
  } else if (cursor.set || !hidden) {
    for (int i = 0; i < count; i++) {
      if (!memcmp(entries[i].key, key, sizeof(cursor.key))) {
        next = i;
        break;
      }
    }
  }

  focus(next);
}

void showHidden(bool show) {
  hidden = show;
  confirmAll = false;
  error = "";
  first = pos = 0;
  refresh();
}

void open() {
  active = true;
  agent = selected;
  memset(cursors, 0, sizeof(cursors));
  showHidden(false);
}

void key(Keyboard_Class& keys, const Keyboard_Class::KeysState& state) {
  if (keys.isPressed() != 1) {
    return;
  }

  const char c = state.word.empty() ? 0 : state.word.back();
  const bool back = keys.isKeyPressed('`') || state.del;
  error = "";

  if (confirmAll) {
    confirmAll = false;

    if (c == 'y') {
      error = CodexVisibility::change(nullptr, true);

      if (!*error) {
        showHidden(false);
      }
    }

    return;
  }

  if (agent == Alerts::Codex && (c == 'h' || (hidden && back))) {
    showHidden(!hidden);

    return;
  }

  if (hidden && c == 'r' && CodexVisibility::saved.count) {
    confirmAll = true;

    return;
  }

  if (c == 'l' || back) {
    active = false;

    return;
  }

  if (c == '1' || c == '2' || c == ',' || c == '/') {
    agent = c == '1' ? leftAgent : c == '2' ? 1 - leftAgent : 1 - agent;
    showHidden(false);

    return;
  }

  Agent& list = currentList();

  if (c == 'r' && !hidden && linked && !list.unavailable) {
    refresh();

    return;
  }

  if (!count) {
    return;
  }

  const int index = linked && displayed ? entries[pos].liveIndex(list) : -1;

  if (agent == Alerts::Codex && c == 'x' && index >= 0) {
    error = CodexVisibility::change(entries[pos].key, hidden);

    if (!*error) {
      refresh(pos);
    }
  } else if (state.enter && index >= 0 && !hidden) {
    list.index = index;
    list.changed = tick;
    selected = agent;
    active = false;
  } else if (c == ';' || c == '.' || state.space) {
    int next = 0;

    if (c == ';') {
      next = pos > 0 ? pos - 1 : count - 1;
    } else if (pos < count - 1) {
      next = min(pos + (state.space ? 3 : 1), count - 1);
    }

    focus(next);
  }
}

void label(const char* value, int x, int y, int width, int age, uint16_t color) {
  caption(value, x + min(width, int(strlen(value))) * 3, y, width, age, color);
}

void drawRow(const Entry& entry, const Row* live, int y, bool focus, bool current) {
  const uint16_t accent = colors[agent];

  if (focus) {
    box(0, y, 240, 31, 0x29cb);
    box(0, y, 3, 31, accent);
  }

  if (current) {
    for (int i = 0; i < 3; i++) {
      box(6 + i, y + 6 + i, 2, 2, accent);
    }

    for (int i = 0; i < 6; i++) {
      box(8 + i, y + 8 - i, 2, 2, accent);
    }
  }

  const int age = focus ? tick - started : 0;

  if (!live) {
    label(entry.title, 18, y + 3, 35, age, 0xb59c);
    label(entry.project, 18, y + 18, 14, age, 0xb59c);
    label(!linked ? "Offline" : currentList().unavailable ? "Unavailable" : "Gone", 108, y + 18, 16, 0, TFT_YELLOW);

    return;
  }

  const Row& row = *live;
  const String usage = row.context.label();
  const bool showMode = agent == Alerts::Claude;
  const size_t length = strlen(entry.title);

  if (showMode && length > 20 && age < 9) {
    char compact[21] = {};
    memcpy(compact, entry.title, 13);
    compact[13] = '~';
    memcpy(compact + 14, entry.title + length - 6, 6);
    label(compact, 18, y + 3, 20, 0, TFT_WHITE);
  } else {
    label(entry.title, 18, y + 3, showMode ? 20 : 29, age, TFT_WHITE);
  }

  if (showMode) {
    drawInputMode(row.inputMode, 169, y + 3);
  }

  text(usage, 235 - int(usage.length()) * 3, y + 3, row.context.color());
  label(entry.project, 18, y + 18, 14, age, 0xb59c);
  const bool unknown = agent == 1 && row.state == 4;
  const uint8_t state = row.state == 0 && row.pose == 1 ? 1 : row.state;
  const char* status = unknown || state > 6 ? "Unknown" :
                       agent == 0 && row.state == 1 ? "Open" : poses[state];
  const uint16_t ink = state == 6 ? 0xfbae : state == 2 || state == 5 ? TFT_YELLOW :
                       state == 3 ? colors[1] : state == 4 ? 0xb59c : 0x8e3f;
  label(row.question ? "Question" : status, 108, y + 18, 12, 0, ink);
  const unsigned minutes = row.seconds / 60;
  char timer[12] = "--";

  if (!unknown) {
    if (minutes < 60) {
      snprintf(timer, sizeof(timer), "%02u:%02u", minutes, unsigned(row.seconds % 60));
    } else if (minutes < 60000) {
      snprintf(timer, sizeof(timer), "%uh %02um", minutes / 60, minutes % 60);
    } else {
      snprintf(timer, sizeof(timer), "%ud", minutes / 1440);
    }
  }

  caption(timer, 235 - int(strlen(timer)) * 3, y + 18, 9, 0, 0xb59c);
}

void draw() {
  const Agent& list = currentList();

  if (!count && linked && list.count) {
    refresh();
  }

  const uint16_t muted = 0xb59c;
  box(0, 0, 240, 19, 0x2148);

  for (int side = 0; side < 2; side++) {
    const int id = side ? 1 - leftAgent : leftAgent;
    const int x = side * 94;

    if (id == agent) {
      box(x, 0, 94, 19, 0x29cb);
      box(x + 4, 17, 86, 2, colors[id]);
    }

    text(hidden && id == Alerts::Codex ? "Hidden" : names[id], x + 47, 5, id == agent ? colors[id] : muted);
  }

  box(0, 117, 240, 18, 0x2148);

  if (confirmAll) {
    text("Show all hidden Codex chats?", 120, 56, TFT_WHITE);
    text(String("Saved filters: ") + int(CodexVisibility::saved.count), 120, 77, muted);
    text("Y restore all    Esc cancel", 120, 122, TFT_YELLOW);

    return;
  }

  if (!count) {
    const char* empty = hidden ? "No hidden chats in current list" :
      agent == Alerts::Codex && CodexVisibility::hidden.count ? "All Codex chats hidden" : "No sessions";
    text(!linked ? "Offline" : list.unavailable ? "Unavailable" : empty, 120, 65, muted);
    const char* hint = hidden ? "H back   R restore all" :
      agent == Alerts::Codex ? "H hidden   Esc back" : "Left/Right agent    Esc back";
    text(*error ? error : hint, 120, 122, *error ? TFT_YELLOW : muted);

    return;
  }

  text(String(pos + 1) + "/" + count, 214, 5, muted);

  for (int i = first; i < min(first + 3, count); i++) {
    const int index = linked ? entries[i].liveIndex(list) : -1;
    drawRow(entries[i], index >= 0 ? &list.rows[index] : nullptr,
            20 + (i - first) * 32, i == pos, !hidden && index == list.index);
  }

  displayed = linked && entries[pos].liveIndex(list) >= 0;
  const char* hint = hidden ? "X restore   R restore all   H back" : agent == Alerts::Codex ?
    "Enter pick  X hide  H hidden  R reload" : "Enter pick   R reload   Esc back";
  text(*error ? error : hint, 120, 122, *error ? TFT_YELLOW : muted);
}
}
