#pragma once

#include "inbox_wire.h"

namespace Inbox {
enum Page { Closed, List, Reading };
Page page = Closed;
Entry entries[maxRows];
bool loading, queued;
uint8_t agent, sessionKey[8], revision[8], stateAtRequest;
char title[65];
int count, index, started, length, offset, number, pages;
uint32_t loadedAt, lastAttempt;
std::unique_ptr<uint8_t[]> message;
const char* error = "";

int waiting() {
  int count = 0;

  for (int id = 0; id < 2; id++) {
    const Agent& list = agents[id];

    for (int i = 0; i < list.count; i++) {
      const auto state = list.rows[i].state;
      count += state == Alerts::NeedsInput || state == Alerts::Done ||
               (id == Alerts::Claude && state == Alerts::Idle);
    }
  }

  return count;
}

void request(const uint8_t* id = nullptr) {
  if (loading) {
    return;
  }

  lastAttempt = millis();
  const Row* row = Control::liveRow(agent, sessionKey);

  if (!id && !row) {
    error = linked ? "Session gone" : "Offline";

    return;
  }

  if (!id) {
    stateAtRequest = row->state;
    memcpy(revision, row->revision, 8);
    memcpy(title, row->title, sizeof(title));
  }

  loading = transfer.start(agent, sessionKey, id);
  error = loading ? "" : !linked ? "Offline" : "R retry";
}

bool acceptList(const uint8_t* data, int size) {
  const int n = (size - 4) / sizeof(Entry);
  const Entry* rows = reinterpret_cast<const Entry*>(data + 4);
  int next = 0;

  for (int i = 0; i < n; i++) {
    const Entry& row = rows[i];

    if (row.agent != agent || memcmp(row.key, sessionKey, 8) ||
        (row.flags > 2 && row.flags != 4) || row.project[17] || row.title[64] || row.preview[37]) {
      return false;
    }

    if (index > 0 && !memcmp(row.id, entries[index].id, 12)) {
      next = i;
    }
  }

  memcpy(entries, rows, n * sizeof(Entry));
  count = n;
  index = next;
  started = tick;
  loadedAt = millis();

  return true;
}

// The display font stores one byte per glyph, including Cyrillic
int layoutText(const char* body, int length, int pos, bool render) {
  for (int line = 0; line < 7 && pos < length; line++) {
    int end = pos;

    while (end < length && end - pos < 38 && body[end] != '\n') {
      end++;
    }

    if (end < length && body[end] != '\n' && body[end] != ' ') {
      int split = end;

      while (split > pos && body[split] != ' ') {
        split--;
      }

      if (split > pos) {
        end = split;
      }
    }

    if (render) {
      char row[39] = {};
      memcpy(row, body + pos, end - pos);
      caption(row, 6 + 3 * (end - pos), 37 + line * 11, 38, 0, TFT_WHITE);
    }

    pos = end;

    if (pos < length && (body[pos] == '\n' || body[pos] == ' ')) {
      pos++;
    }
  }

  return pos;
}

int layout(int pos, bool render = false) {
  return layoutText(reinterpret_cast<const char*>(message.get() + 15), length, pos, render);
}

void update() {
  if (transfer.busy.load()) {
    return;
  }

  if (!loading) {
    transfer.data.reset();

    if (page != List) {
      return;
    }

    const Row* row = Control::liveRow(agent, sessionKey);
    const bool changed = row && (stateAtRequest != row->state || memcmp(revision, row->revision, 8));

    if (queued || (changed && millis() - lastAttempt > 3000)) {
      queued = false;
      request();
    }

    return;
  }

  loading = false;
  auto data = std::move(transfer.data);

  if (!data) {
    error = "R retry";

    return;
  }

  if (data[0] == listOp) {
    if (!acceptList(data.get(), transfer.size)) {
      error = "R retry";
    }

    return;
  }

  if (!count || memcmp(entries[index].id, data.get() + 3, 12)) {
    error = "R refresh";

    return;
  }

  message = std::move(data);
  length = transfer.size - 15;
  offset = pages = 0;

  for (int pos = 0; pos < length; pos = layout(pos)) {
    pages++;
  }

  number = 1;
  page = Reading;
  started = tick;
}

const Row* recipient() {
  const Entry& item = entries[index];

  if (item.flags != 2) {
    return nullptr;
  }

  return Control::replyRow(item.agent, item.key, item.revision);
}

void open() {
  const Agent& list = agents[selected];

  if (!linked || !list.count) {
    return;
  }

  const Row& row = list.rows[list.index];
  agent = selected;
  memcpy(sessionKey, row.key, sizeof(sessionKey));
  memcpy(title, row.title, sizeof(title));
  count = index = 0;
  started = tick;
  error = "";
  page = List;
  queued = true;
}

void key(Keyboard_Class& keys, const Keyboard_Class::KeysState& state) {
  if (keys.isPressed() != 1) {
    return;
  }

  const char c = state.word.empty() ? 0 : state.word.back();
  const bool back = keys.isKeyPressed('`') || state.del;
  const bool prev = c == ';' || c == ',';
  const bool next = c == '.' || c == '/' || state.space;

  if (back) {
    page = page == Reading ? List : Closed;
    message.reset();
    loading = queued = false;
    started = tick;
  } else if (loading || queued) {
    return;
  } else if (page == List) {
    if (c == 'r') {
      request();
    } else if (count && state.enter) {
      request(entries[index].id);
    } else if (count && (prev || next)) {
      index = constrain(index + (prev ? -1 : 1), 0, count - 1);
      started = tick;
    }
  } else if (c == 'e' || c == 'v' ||
             (!entries[index].agent && number == pages && Control::actionText(c))) {
    const Row* row = recipient();

    if (row) {
      const Entry& item = entries[index];
      const char* command = Control::actionText(c);
      Control::begin(command ? Control::Review : Control::Edit, *row, item.agent);
      memcpy(Control::target.project, item.project, sizeof(item.project));
      memcpy(Control::target.title, item.title, sizeof(item.title));

      if (command) {
        Control::body = command;
      } else if (c == 'v') {
        Control::record();
      }
    }
  } else if (prev && number > 1) {
    offset = 0;
    number--;

    for (int i = 1; i < number; i++) {
      offset = layout(offset);
    }
  } else if ((next || state.enter) && number < pages) {
    offset = layout(offset);
    number++;
  } else if (state.enter) {
    message.reset();
    page = List;
    started = tick;
  }
}

void draw() {
  const uint16_t muted = 0xb59c;
  box(0, 16, 240, 16, 0x2148);
  box(0, 114, 240, 21, 0x2148);

  if (page == Reading) {
    const Entry& item = entries[index];
    const uint16_t color = colors[item.agent];
    text(item.flags == 4 ? "You" : names[item.agent], 24, 20, item.flags == 4 ? TFT_WHITE : color);
    caption(item.title, 111, 20, 21, tick - started, TFT_WHITE);
    text(String(number) + "/" + pages, 209, 20, muted);
    layout(offset, true);
    const char* action = recipient() ? !item.agent && number == pages ? "E V  C P B T M S" :
      "E text  V voice" : item.flags == 1 ? "Answer on Mac" : "Read only";
    text(String("Esc list   ") + action + (pages > 1 ? "   < >" : ""), 120, 121, muted);

    return;
  }

  text(names[agent], 24, 20, colors[agent]);
  caption(title, 111, 20, 21, tick - started, TFT_WHITE);
  const bool pending = loading || queued;

  if (count) {
    text(String(index + 1) + "/" + count, 209, 20, muted);
  } else {
    text(pending ? "Loading history..." : *error ? error : "No messages yet", 120, 68, TFT_WHITE);
  }

  const int first = max(0, index - 2);

  for (int i = first; i < min(first + 3, count); i++) {
    const int y = 33 + (i - first) * 27;
    const Entry& item = entries[i];
    const bool user = item.flags == 4;
    const uint16_t color = user ? TFT_WHITE : colors[item.agent];

    if (i == index) {
      box(0, y, 240, 26, 0x29cb);
      box(0, y, 3, 26, color);
    }

    const uint32_t age = item.minutes + (millis() - loadedAt) / 60000;
    const String when = age >= 1440 ? String(age / 1440) + "d" : age >= 60 ? String(age / 60) + "h" :
                        age ? String(age) + "m" : "now";
    text(user ? "You" : names[item.agent], 26, y + 3, color);
    caption(item.project, 107, y + 3, 17, 0, muted);

    if (item.flags == 1) {
      text("ASK", 177, y + 3, TFT_YELLOW);
    }

    text(when, 216, y + 3, muted);
    caption(item.preview, 121, y + 15, 37, 0, i == index ? TFT_WHITE : muted);
  }

  const bool gone = !Control::liveRow(agent, sessionKey);
  const char* hint = pending ? "Esc cancel" : gone ? "Unavailable   Esc back" :
    *error || !count ? "R refresh   Esc back" : "Up/Down  Enter read  R refresh  Esc";
  text(hint, 120, 121, gone || *error ? TFT_YELLOW : muted);
}
}
