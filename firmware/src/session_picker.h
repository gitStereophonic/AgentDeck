#pragma once

namespace SessionPicker {
bool active;
int agent, started;

// Status updates can reorder the list while the user is reading it
struct Cursor {
  bool set;
  uint8_t key[8];

  void focus(const Row& row) {
    memcpy(key, row.key, sizeof(key));
    set = true;
  }

  int locate(const Agent& list) {
    if (!linked || !list.count) {
      return -1;
    }

    if (!set) {
      focus(list.rows[list.index]);
    }

    for (int i = 0; i < list.count; i++) {
      if (!memcmp(list.rows[i].key, key, sizeof(key))) {
        return i;
      }
    }

    return -1;
  }
} cursors[2];

void open() {
  active = true;
  agent = selected;
  started = tick;

  for (int i = 0; i < 2; i++) {
    cursors[i].set = false;
    cursors[i].locate(agents[i]);
  }
}

void key(Keyboard_Class& keys, const Keyboard_Class::KeysState& state) {
  if (keys.isPressed() != 1) {
    return;
  }

  const char c = state.word.empty() ? 0 : state.word.back();

  if (c == 'l' || keys.isKeyPressed('`') || state.del) {
    active = false;

    return;
  }

  if (c == '1' || c == '2' || c == ',' || c == '/') {
    agent = c == '1' ? leftAgent : c == '2' ? 1 - leftAgent : 1 - agent;
    started = tick;

    return;
  }

  Agent& list = agents[agent];

  if (!linked || !list.count) {
    return;
  }

  const int pos = cursors[agent].locate(list);

  if (state.enter && pos >= 0) {
    list.index = pos;
    list.changed = tick;
    selected = agent;
    active = false;
  } else if (c == ';' || c == '.' || state.space) {
    int next = 0;

    if (c == ';') {
      next = pos > 0 ? pos - 1 : list.count - 1;
    } else if (pos >= 0 && pos < list.count - 1) {
      next = min(pos + (state.space ? 3 : 1), list.count - 1);
    }

    cursors[agent].focus(list.rows[next]);
    started = tick;
  }
}

void label(const char* value, int x, int y, int width, int age, uint16_t color) {
  caption(value, x + min(width, int(strlen(value))) * 3, y, width, age, color);
}

void drawRow(const Row& row, int y, bool focus, bool current) {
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
  const String usage = row.context.label();
  const bool showMode = agent == Alerts::Claude;
  const size_t length = strlen(row.title);

  if (showMode && length > 20 && age < 9) {
    char compact[21] = {};
    memcpy(compact, row.title, 13);
    compact[13] = '~';
    memcpy(compact + 14, row.title + length - 6, 6);
    label(compact, 18, y + 3, 20, 0, TFT_WHITE);
  } else {
    label(row.title, 18, y + 3, showMode ? 20 : 29, age, TFT_WHITE);
  }

  if (showMode) {
    drawInputMode(row.inputMode, 169, y + 3);
  }

  text(usage, 235 - int(usage.length()) * 3, y + 3, row.context.color());
  label(row.project, 18, y + 18, 14, age, 0xb59c);
  const bool unknown = agent == 1 && row.state == 4;
  const uint8_t state = row.state == 0 && row.pose == 1 ? 1 : row.state;
  const char* status = unknown || state > 6 ? "Unknown" :
                       agent == 0 && row.state == 1 ? "Open" : poses[state];
  const uint16_t ink = state == 6 ? 0xfbae : state == 2 || state == 5 ? TFT_YELLOW :
                       state == 3 ? colors[1] : state == 4 ? 0xb59c : 0x8e3f;
  label(status, 108, y + 18, 12, 0, ink);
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
  const Agent& list = agents[agent];
  const int pos = cursors[agent].locate(list);
  const uint16_t muted = 0xb59c;
  box(0, 0, 240, 19, 0x2148);

  for (int side = 0; side < 2; side++) {
    const int id = side ? 1 - leftAgent : leftAgent;
    const int x = side * 94;

    if (id == agent) {
      box(x, 0, 94, 19, 0x29cb);
      box(x + 4, 17, 86, 2, colors[id]);
    }

    text(names[id], x + 47, 5, id == agent ? colors[id] : muted);
  }

  box(0, 117, 240, 18, 0x2148);

  if (!linked || !list.count) {
    text(!linked ? "Offline" : list.unavailable ? "Unavailable" : "No sessions", 120, 65, muted);
    text("Left/Right agent    Esc back", 120, 122, muted);

    return;
  }

  text(pos >= 0 ? String(pos + 1) + "/" + list.count : "--", 214, 5, muted);
  const int first = max(0, min(pos - 1, list.count - 3));

  for (int i = first; i < min(first + 3, list.count); i++) {
    drawRow(list.rows[i], 20 + (i - first) * 32, i == pos, i == list.index);
  }

  text(pos < 0 ? "Chat gone   Up/Down to pick again" : "Esc back   Up/Down chat   Enter pick",
       120, 122, pos < 0 ? TFT_YELLOW : muted);
}
}
