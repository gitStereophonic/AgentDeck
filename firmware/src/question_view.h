#pragma once

namespace Questions {
enum Page { Closed, List, Loading, Choose, Check, Result };
Page page = Closed;
Inbox::Transfer job;
Inbox::Transfer probe;
bool paused, checking, checkFailed;
uint32_t lastLive;
constexpr uint16_t accent = 0x67f9, muted = 0xb59c;
constexpr int lines = 8;
uint32_t started, deadline;
const char* notice;
bool displayed;

struct Target {
  uint8_t agent, key[8];
} targets[16];

struct Item {
  uint8_t size, multi;
  const char *header, *prompt, *labels[8], *descriptions[8];
} items[4];

const char *session, *cwd, *sessionId;
int rows, cursor, total, current, option, top, endLine, focus;
uint8_t answers[4];
bool follow;

int count(bool capture = false) {
  int n = 0;

  for (int agent = 0; agent < 2; agent++) {
    for (int i = 0; i < agents[agent].count && n < 16; i++) {
      const Row& row = agents[agent].rows[i];

      if (row.question) {
        if (capture) {
          targets[n].agent = agent;
          memcpy(targets[n].key, row.key, 8);
        }

        n++;
      }
    }
  }

  return n;
}

const Row* live(int index) {
  const Target& target = targets[index];
  const Row* row = Control::liveRow(target.agent, target.key);

  return row && row->question ? row : nullptr;
}

void finish(const char* message) {
  job.data.reset();
  memset(job.request, 0, sizeof(job.request));
  memset(answers, 0, sizeof(answers));
  paused = checking = checkFailed = false;
  notice = message;
  page = message ? Result : Closed;
}

void fetch(uint8_t op) {
  if (!linked) {
    finish("Connect to Mac");

    return;
  }

  const Target& target = targets[cursor];
  job.request[0] = op;

  if (op == Inbox::questionOp) {
    if (!live(cursor)) {
      finish("Question closed");

      return;
    }

    job.request[1] = target.agent;
    memcpy(job.request + 2, target.key, 8);
  } else {
    memcpy(job.request + 1, job.data.get() + 4, 16);

    if (op == Inbox::choicesOp) {
      memcpy(job.request + 17, answers, sizeof(answers));
    }
  }

  started = millis();
  page = Loading;

  if (!job.launch()) {
    finish("Transfer unavailable");
  }
}

void open() {
  cursor = 0;
  rows = linked ? count(true) : 0;
  page = List;
  displayed = false;

  if (rows == 1) {
    fetch(Inbox::questionOp);
  }
}

// All fields borrow the preview buffer until the final action starts
bool parse(const uint8_t* data, int size) {
  if (size < 21 || !data[3] || data[3] > 4 || !data[20]) {
    return false;
  }

  total = data[3];
  deadline = started + uint32_t(data[20]) * 1000;
  const uint8_t* ptr = data + 21;
  const uint8_t* end = data + size;

  auto field = [&](const char*& value, bool optional = false) {
    const auto* first = ptr;

    while (ptr < end && *ptr) {
      const uint8_t c = *ptr++;

      if ((c < 32 && c != '\n') || c == 127 || c > 193) {
        return false;
      }
    }

    if (ptr == end || (!optional && ptr == first)) {
      return false;
    }

    value = reinterpret_cast<const char*>(first);
    ptr++;

    return true;
  };

  if (!field(session) || !field(cwd) || !field(sessionId)) {
    return false;
  }

  for (int i = 0; i < total; i++) {
    Item& q = items[i];

    if (end - ptr < 2 || ptr[0] < 2 || ptr[0] > 8 || ptr[1] > 1) {
      return false;
    }

    q.size = *ptr++;
    q.multi = *ptr++;

    if (!field(q.header, true) || !field(q.prompt)) {
      return false;
    }

    for (int j = 0; j < q.size; j++) {
      if (!field(q.labels[j]) || !field(q.descriptions[j], true)) {
        return false;
      }
    }
  }

  return ptr == end;
}

void show(int index) {
  page = index == total ? Check : Choose;
  current = index;
  option = top = 0;
  follow = displayed = false;
}

bool expired() {
  return int32_t(deadline - millis()) <= 0;
}

bool online() {
  return linked && WiFi.isConnected() && live(cursor);
}

void checkConnection() {
  if (!online()) {
    paused = true;
    checking = checkFailed = displayed = false;

    if (millis() - lastLive >= 10000) {
      finish("Question offline - check Mac");
    }

    return;
  }

  lastLive = received;

  if (!paused || probe.busy.load() || checkFailed) {
    return;
  }

  // Keep the form buffer and its borrowed strings alive during the status check
  if (!checking) {
    probe.request[0] = Inbox::questionCheckOp;
    memcpy(probe.request + 1, job.data.get() + 4, 16);
    checking = probe.launch();
    checkFailed = !checking;

    return;
  }

  checking = false;
  const auto* reply = probe.data.get();

  if (!reply || probe.size != 4 || reply[3] > 1) {
    checkFailed = true;
  } else if (!reply[3]) {
    finish("Question closed - check Mac");
  } else {
    paused = displayed = false;
  }

  probe.data.reset();
}

void update() {
  if (page == Choose || page == Check) {
    if (expired()) {
      finish("Question closed - check Mac");
    } else {
      checkConnection();
    }

    return;
  }

  if (page != Loading || job.busy.load()) {
    return;
  }

  const auto* data = job.data.get();
  const int op = job.request[0];

  if (op != Inbox::questionOp) {
    const int status = data && job.size == 4 ? data[3] : -1;
    finish(status == 1 && op == Inbox::choicesOp ? "Answer received by Bridge" :
           status == 2 && op == Inbox::handoffOp ? "Continue on Mac" :
           status == 0 ? "Not accepted - check Mac" : "Unknown - check Mac");

    return;
  }

  if (!data || !parse(data, job.size) || expired()) {
    finish("Unavailable - check Mac");

    return;
  }

  memset(answers, 0, sizeof(answers));
  lastLive = received;
  show(0);
  checkConnection();
}

void key(Keyboard_Class& keys, const Keyboard_Class::KeysState& state) {
  if (page == Loading || keys.isPressed() != 1) {
    return;
  }

  const char c = state.word.empty() ? 0 : state.word.back();

  if (keys.isKeyPressed('`')) {
    finish(nullptr);

    return;
  }

  if (page == List || page == Result) {
    if (c == 'r') {
      open();
    } else if (page == List && rows) {
      if (c == ';' || c == '.') {
        cursor = (cursor + rows + (c == '.' ? 1 : -1)) % rows;
        displayed = false;
      } else if (state.enter && displayed) {
        fetch(Inbox::questionOp);
      }
    } else if (page == Result && state.enter) {
      finish(nullptr);
    }

    return;
  }

  if (expired()) {
    finish("Question closed - check Mac");

    return;
  }

  if (paused || !online()) {
    if (c == 'r' && checkFailed && online()) {
      checkFailed = false;
    }

    return;
  }

  if (!displayed) {
    return;
  }

  if (c == 'm') {
    fetch(Inbox::handoffOp);
  } else if (c == ',' || c == '/') {
    top = c == ',' ? max(0, top - lines) : top + lines < endLine ? top + lines : top;
  } else if (state.del && current) {
    show(current - 1);
  } else if (page == Check) {
    if (top + lines < endLine && state.enter) {
      top += lines;
    } else if (top + lines >= endLine && c == 'y') {
      fetch(Inbox::choicesOp);
    }
  } else {
    const Item& q = items[current];
    uint8_t& mask = answers[current];

    if (c == ';' || c == '.') {
      option = (option + q.size + (c == '.' ? 1 : -1)) % q.size;
      follow = true;
    } else if (state.space || (c >= '1' && c < '1' + q.size)) {
      if (!state.space) {
        option = c - '1';
      }

      const uint8_t bit = 1 << option;
      mask = q.multi ? mask ^ bit : bit;
      follow = true;
    } else if (state.enter && mask) {
      show(current + 1);
    }
  }

  displayed = false;
}

// Wrap in the device's single-byte alphabet and keep long descriptions pageable
void document(bool paint) {
  int line = 0;
  auto write = [&](const char* value, uint16_t color, int marker = -1) {
    const bool focused = marker >= 0 && marker == option;
    const int width = marker >= 0 ? 33 : 38;
    bool first = true;

    while (*value) {
      int n = 0;

      while (n < width && value[n] && value[n] != '\n') {
        n++;
      }

      if (paint && line >= top && line < top + lines) {
        const int y = 34 + 10 * (line - top);
        const int left = marker >= 0 ? 36 : 6;

        if (focused) {
          box(1, y - 1, 238, 10, 0x22ab);
        }

        if (first && marker >= 0) {
          const bool checked = answers[current] & (1 << marker);
          text(String(marker + 1) + (checked ? "[x]" : "[ ]"), 17, y, checked ? accent : muted);
        }

        for (int i = 0; i < n; i++) {
          const uint8_t c = value[i];
          const int x = left + i * 6;

          if ((c >= 160 && c < 192) || c == 193) {
            Reviews::lowercase(c, x, y, color);
          } else {
            const char glyph[] = {char(c), 0};
            caption(glyph, x + 3, y, 1, 0, color);
          }
        }
      }

      first = false;
      value += n + (value[n] == '\n');
      line++;
    }
  };

  if (page == Check) {
    write(session, accent);
    write(cwd, muted);
    write(sessionId, muted);

    for (int i = 0; i < total; i++) {
      const auto& q = items[i];
      write(q.prompt, TFT_WHITE);

      for (int j = 0; j < q.size; j++) {
        if (answers[i] & (1 << j)) {
          write(q.labels[j], accent);
        }
      }
    }
  } else {
    const auto& q = items[current];
    write(q.header, accent);
    write(q.prompt, TFT_WHITE);

    for (int i = 0; i < q.size; i++) {
      if (i == option) {
        focus = line;
      }

      write(q.labels[i], TFT_WHITE, i);

      if (i == option) {
        write(q.descriptions[i], muted);
      }
    }
  }

  endLine = line;
}

void draw() {
  if (page == Loading || page == Result) {
    text(page == Loading ? "Contacting Mac..." : notice, 120, 61, TFT_WHITE);
    text(page == Loading ? "Please wait" : "R refresh    Esc close", 120, 121, muted);

    return;
  }

  if (page == List) {
    text("QUESTIONS", 120, 19, accent);

    if (!rows) {
      text(linked ? "No open questions" : "Connect to Mac", 120, 62, muted);
    }

    const int first = cursor / 4 * 4;

    for (int i = first; i < min(first + 4, rows); i++) {
      const Row* row = live(i);
      const int y = 38 + (i - first) * 19;
      const int agent = targets[i].agent;

      if (i == cursor) {
        box(2, y - 4, 236, 16, 0x22ab);
      }

      text(names[agent], 25, y, colors[agent]);
      caption(row ? row->title : "Closed", 142, y, 30, tick, row ? TFT_WHITE : muted);
    }

    text("Up/Down  Enter open  R refresh  Esc", 120, 121, muted);
  } else {
    const bool check = page == Check;
    const int agent = targets[cursor].agent;
    const String title = check ? "CHECK" : String(current + 1) + "/" + total +
      (items[current].multi ? " MANY" : " ONE");
    box(0, 15, 240, 14, 0x2148);
    text(title, 28, 18, accent);
    text(names[agent], 78, 18, colors[agent]);
    caption(session, 151, 18, 16, tick, TFT_WHITE);
    text(String(max(0, int(int32_t(deadline - millis()) / 1000))) + "s", 224, 18, TFT_YELLOW);
    document(false);

    if (follow && (focus < top || focus >= top + lines)) {
      top = max(0, focus - 2);
    }

    follow = false;
    document(true);

    if (endLine > lines) {
      const int height = max(2, lines * 80 / endLine);
      box(237, 33 + min(top, endLine - lines) * (80 - height) / (endLine - lines), 2, height, accent);
    }

    if (paused || !online()) {
      const char* hint = !online() ? "Reconnecting...  Picks kept  Esc exit" :
        checkFailed ? "R check again  Picks kept  Esc exit" : "Checking question...  Esc exit";
      text(hint, 120, 121, TFT_YELLOW);
      displayed = false;

      return;
    }

    const char* hint = check ? (top + lines >= endLine ? "Y send  Del edit  M Mac  Esc close" :
      "Enter more  Del edit  M Mac  Esc") : "Space pick  Enter next  L/R page  M Mac";
    text(hint, 120, 121, check ? accent : muted);
  }

  displayed = true;
}
}
