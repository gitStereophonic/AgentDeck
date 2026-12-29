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

// Keep the live rows in Bridge order for alerts, selection and replies
struct Order {
  uint8_t index[sizeof(Agent::rows) / sizeof(Row)];

  explicit Order(const Agent& list) {
    for (int i = 0; i < list.count; i++) {
      index[i] = i;
    }

    std::sort(index, index + list.count, [&list](int a, int b) {
      const Row& left = list.rows[a];
      const Row& right = list.rows[b];
      const int title = compareLabel(left.title, right.title);

      if (title) {
        return title < 0;
      }

      const int project = compareLabel(left.project, right.project);

      return project ? project < 0 : memcmp(left.key, right.key, sizeof(left.key)) < 0;
    });
  }
};

struct Cursor {
  bool set;
  uint8_t key[8];

  void focus(const Row& row) {
    memcpy(key, row.key, sizeof(key));
    set = true;
  }

  int locate(const Agent& list, const Order& order) {
    if (!linked || !list.count) {
      return -1;
    }

    if (!set) {
      focus(list.rows[list.index]);
    }

    for (int i = 0; i < list.count; i++) {
      if (!memcmp(list.rows[order.index[i]].key, key, sizeof(key))) {
        return i;
      }
    }

    return -1;
  }
} cursors[2];

Agent& currentList() {
  return hidden ? CodexVisibility::hidden : agents[agent];
}

void showHidden(bool show) {
  hidden = show;
  confirmAll = false;
  error = "";
  cursors[Alerts::Codex].set = false;
  started = tick;
}

void open() {
  active = true;
  agent = selected;
  showHidden(false);

  for (int i = 0; i < 2; i++) {
    cursors[i].set = false;

    if (linked && agents[i].count) {
      cursors[i].focus(agents[i].rows[agents[i].index]);
    }
  }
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
    if (hidden) {
      showHidden(false);
    }

    agent = c == '1' ? leftAgent : c == '2' ? 1 - leftAgent : 1 - agent;
    started = tick;

    return;
  }

  Agent& list = currentList();

  if (!linked || !list.count) {
    return;
  }

  const Order order(list);
  const int pos = cursors[agent].locate(list, order);

  if (agent == Alerts::Codex && c == 'x' && pos >= 0) {
    error = CodexVisibility::change(list.rows[order.index[pos]].key, hidden);

    if (!*error) {
      cursors[agent].set = false;

      if (list.count) {
        const Order updated(list);
        cursors[agent].focus(list.rows[updated.index[min(pos, list.count - 1)]]);
      }

      started = tick;
    }
  } else if (state.enter && pos >= 0 && !hidden) {
    list.index = order.index[pos];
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

    cursors[agent].focus(list.rows[order.index[next]]);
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
  const Order order(list);
  const int pos = cursors[agent].locate(list, order);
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

  if (!linked || !list.count) {
    const char* empty = hidden ? "No hidden chats in current list" :
      agent == Alerts::Codex && CodexVisibility::hidden.count ? "All Codex chats hidden" : "No sessions";
    text(!linked ? "Offline" : list.unavailable ? "Unavailable" : empty, 120, 65, muted);
    const char* hint = hidden ? "H back   R restore all" :
      agent == Alerts::Codex ? "H hidden   Esc back" : "Left/Right agent    Esc back";
    text(*error ? error : hint, 120, 122, *error ? TFT_YELLOW : muted);

    return;
  }

  text(pos >= 0 ? String(pos + 1) + "/" + list.count : "--", 214, 5, muted);
  const int first = max(0, min(pos - 1, list.count - 3));

  for (int i = first; i < min(first + 3, list.count); i++) {
    const int index = order.index[i];
    drawRow(list.rows[index], 20 + (i - first) * 32, i == pos, !hidden && index == list.index);
  }

  const char* hint = hidden ? "X restore   R restore all   H back" : agent == Alerts::Codex ?
    "Enter pick   X hide   H hidden   Esc" : "Esc back   Up/Down chat   Enter pick";
  text(*error ? error : pos < 0 ? "Chat gone   Up/Down to pick again" : hint,
       120, 122, *error || pos < 0 ? TFT_YELLOW : muted);
}
}
