#pragma once

namespace Reviews {
enum Page { Closed, Loading, List, Reading, Confirm, Result, Outcome };
Page page = Closed;
Inbox::Transfer job;
constexpr uint8_t testAction = 5, deleteAction = 6, fullAction = 7, bashAction = 8, codexAction = 9;
const char* actions[] = {"", "commit", "push", "merge", "post", "test", "delete", "approve full", "bash", "codex"};
const char* results[] = {"Unknown - check Mac", "Approved", "Declined", "Test only",
                         "Expired or already answered", "Scope changed", "Cancelled",
                         "Still waiting for a decision", "Checking scope..."};
const char* notice;
constexpr uint16_t accent = 0x67df, muted = 0xb59c;
uint32_t started, deadline;
int count, cursor, length, part, pages;
int commandStart, commandEnd;
uint16_t offsets[96];
uint8_t action;
char label[33];
bool displayed;
bool readFull, canApprove;
uint32_t listRevision, refreshAt;
std::unique_ptr<uint8_t[]> previousList;
bool refreshFailed;

struct LastDecision {
  uint32_t started;
  uint8_t ticket[16], action;
  char label[33];
  bool checkOnce;
} last;

bool isCommand() {
  return action == bashAction || action == codexAction;
}

bool online() {
  return linked && WiFi.isConnected();
}

void finish(const char* message) {
  previousList.reset();
  job.data.reset();
  memset(job.request, 0, sizeof(job.request));
  memset(label, 0, sizeof(label));
  notice = message;
  page = message ? Result : Closed;
}

void listFailure(const char* message) {
  if (!previousList) {
    finish(message);

    return;
  }

  job.data = std::move(previousList);
  job.size = 4 + count * 49;
  refreshFailed = true;
  refreshAt = millis() + 4000;
  page = List;
}

void fetch(uint8_t op, const uint8_t* id = nullptr, const char* decision = nullptr) {
  if (!online()) {
    if (page == Closed) {
      finish("Connect to Mac first");
    }

    return;
  }

  memset(job.request, 0, sizeof(job.request));
  job.request[0] = op;

  if (op == Inbox::reviewsOp) {
    job.request[1] = Inbox::reviewsVersion;
    listRevision = Alerts::approvals.revision;

    if (page == List) {
      previousList = std::move(job.data);
    }
  } else if (id) {
    memcpy(job.request + 1, id, 16);
  }

  if (decision) {
    if (strlen(decision) > sizeof(job.request) - 17) {
      finish("Invalid decision");

      return;
    }

    memcpy(job.request + 17, decision, strlen(decision));
  }

  started = millis();
  page = Loading;

  if (!job.launch()) {
    listFailure("Cannot start transfer");
  } else if (op == Inbox::answerOp) {
    last.started = started;
    last.action = action;
    memcpy(last.label, label, sizeof(label));
    memcpy(last.ticket, job.request + 1, sizeof(last.ticket));
    last.checkOnce = false;
  }
}

void open() {
  if (!job.busy.load()) {
    fetch(Inbox::reviewsOp);
  }
}

// The standard caption folds Cyrillic to uppercase, which would change the proposal
void lowercase(uint8_t c, int x, int y, uint16_t color) {
  static const uint8_t glyphs[33][7] = {
    {0,0,14,1,15,17,15}, {3,12,16,30,17,17,14}, {0,0,30,17,30,17,30}, {0,0,31,16,16,16,16},
    {0,0,14,10,10,31,17}, {0,0,14,17,31,16,14}, {0,0,21,21,14,21,21}, {0,0,30,1,6,1,30},
    {0,0,17,19,21,25,17}, {10,4,17,19,21,25,17}, {0,0,17,18,28,18,17}, {0,0,7,9,9,9,17},
    {0,0,17,27,21,17,17}, {0,0,17,17,31,17,17}, {0,0,14,17,17,17,14}, {0,0,31,17,17,17,17},
    {0,0,30,17,17,30,16}, {0,0,15,16,16,16,15}, {0,0,31,4,4,4,4}, {0,0,17,17,15,1,14},
    {0,4,14,21,21,14,4}, {0,0,17,10,4,10,17}, {0,0,18,18,18,31,1}, {0,0,17,17,15,1,1},
    {0,0,21,21,21,21,31}, {0,0,21,21,21,31,1}, {0,0,24,8,14,9,14}, {0,0,17,17,29,21,29},
    {0,0,16,16,30,17,30}, {0,0,14,1,7,1,14}, {0,0,18,21,29,21,18}, {0,0,15,17,15,9,17},
    {10,0,14,17,31,16,14}
  };

  for (int i = 0; i < 7; i++) {
    for (int j = 0; j < 5; j++) {
      if (glyphs[c == 193 ? 32 : c - 160][i] & (16 >> j)) {
        screen.drawPixel(x + j, y + i, color);
      }
    }
  }
}

// Values are JSON strings. Only a physical line boundary starts a new field
bool findCommand(const uint8_t* body) {
  constexpr char prefix[] = "command \"";
  const int width = sizeof(prefix) - 1;
  commandStart = commandEnd = -1;

  for (int pos = 0; pos + width < length; pos++) {
    if ((pos && body[pos - 1] != '\n') || memcmp(body + pos, prefix, width)) {
      continue;
    }

    if (commandStart >= 0) {
      return false;
    }

    commandStart = pos;
    commandEnd = pos + width;

    while (commandEnd < length && body[commandEnd] != '\n') {
      commandEnd++;
    }

    if (commandEnd <= pos + width + 1 || body[commandEnd - 1] != '"') {
      return false;
    }
  }

  return commandStart >= 0;
}

void glyph(uint8_t c, int x, int y, uint16_t color) {
  if ((c >= 160 && c < 192) || c == 193) {
    lowercase(c, x, y, color);
  } else {
    const char value[] = {char(c), 0};
    caption(value, x + 3, y, 1, 0, color);
  }
}

// Keep the complete preview and ticket intact while displaying selected fields
struct Summary {
  const uint8_t* body = job.data.get() + 21;
  int line = 0;
  bool shortened = false;

  bool field(const char* name, int rows = 1, bool tail = false) {
    const int width = strlen(name);
    int pos = 0;

    while (pos + width < length &&
           (body[pos + width] != ' ' || memcmp(body + pos, name, width))) {
      while (pos < length && body[pos] != '\n') {
        pos++;
      }

      pos++;
    }

    if (pos + width >= length || line >= 8) {
      return false;
    }

    int start = pos + width + 1;
    int end = start;

    while (end < length && body[end] != '\n') {
      end++;
    }

    // Git puts the totals on the last line of its JSON-quoted diffstat
    if (!strcmp(name, "stat") && end - start >= 2 && body[start] == '"' && body[end - 1] == '"') {
      start++;
      end--;

      for (int i = start; i + 1 < end; i++) {
        if (body[i] == '\\' && body[++i] == 'n') {
          start = i + 1;
        }
      }
    }

    rows = min(rows, 8 - line);
    const int limit = rows * 38 - width - 1;
    const bool clipped = end - start > limit;
    shortened |= clipped;
    const int size = clipped ? limit - 3 : end - start;
    const int offset = clipped && tail ? end - size : start;
    const int chars = clipped ? limit : size;
    const uint16_t ink = !strcmp(name, "command") || action == deleteAction ? TFT_YELLOW : TFT_WHITE;

    for (int i = 0; i < width; i++) {
      glyph(name[i], 6 + i * 6, 36 + line * 10, accent);
    }

    for (int i = 0; i < chars; i++) {
      const int cell = width + 1 + i;
      const int j = clipped && tail ? i - 3 : i;
      const bool dots = j < 0 || j >= size;
      glyph(dots ? '.' : body[offset + j], 6 + cell % 38 * 6, 36 + (line + cell / 38) * 10,
            dots ? TFT_YELLOW : ink);
    }

    line += (width + 1 + chars + 37) / 38;

    return true;
  }

  void draw() {
    field("session");

    if (action == codexAction) {
      const bool directory = field("workdir", 2, true);
      const bool command = field("command", 3);
      const bool effects = field("description", 8);
      canApprove = directory && command && effects && (readFull || !shortened);

      return;
    }

    if (!field("root", 1, true)) {
      field("cwd", 1, true);
    }

    if (action == bashAction) {
      field("command", 6);
    } else if (action == testAction) {
      text("Test only - no approval", 120, 83, TFT_YELLOW);
    } else {
      field("branch", 1, true);
      field("target", 1, true);
      field("remote", 2);
      field("stat", 2, true);
      field("text", 8);
    }
  }
};

int layout(int pos, bool draw) {
  const auto* body = job.data.get() + 21;

  for (int line = 0; line < 8 && pos < length; line++) {
    const int y = 36 + line * 10;
    const bool field = !pos || body[pos - 1] == '\n';
    const bool command = isCommand() && pos >= commandStart && pos < commandEnd;
    bool key = field;

    if (draw && (field || command)) {
      box(1, y, 2, 7, command ? TFT_YELLOW : accent);
    }

    for (int col = 0; col < 38 && pos < length && body[pos] != '\n'; col++, pos++) {
      if (!draw) {
        continue;
      }

      const int x = 6 + col * 6;
      uint8_t c = body[pos];
      const uint16_t color = command ? TFT_YELLOW : key ? accent : TFT_WHITE;

      if (c == ' ') {
        key = false;
      }

      glyph(c, x, y, color);
    }

    if (pos < length && body[pos] == '\n') {
      pos++;
    }
  }

  return pos;
}

bool expired() {
  return int32_t(deadline - millis()) <= 0;
}

void update() {
  if (last.action && millis() - last.started >= 300000) {
    last = {};

    if (page == Outcome) {
      finish("Check Mac for result");
    }
  }

  // Read the outcome once after a lost reply, never send the decision again
  if (page == Outcome && last.checkOnce && online()) {
    last.checkOnce = false;
    fetch(Inbox::outcomeOp, last.ticket);
  }

  if ((page == Reading || page == Confirm) && expired()) {
    finish("Request expired");
  }

  // A decision requires a fresh key press after the buttons have been drawn online
  if (page == Confirm && !online()) {
    displayed = false;
  }

  // Only the list follows the queue. Never replace a preview or replay a decision
  if (page == List && online() && !job.busy.load() && Alerts::approvals.count <= 16 &&
      (refreshFailed || listRevision != Alerts::approvals.revision) && int32_t(millis() - refreshAt) >= 0) {
    open();

    return;
  }

  if (page != Loading || job.busy.load()) {
    return;
  }

  const uint8_t op = job.request[0];
  const auto* data = job.data.get();

  if (op == Inbox::answerOp || op == Inbox::outcomeOp) {
    const int limit = op == Inbox::answerOp ? 6 : 8;
    const int status = data && job.size == 4 && data[3] <= limit ? data[3] : 0;
    finish(last.action == codexAction && status == 1 ? "Codex allowed once" :
           last.action == bashAction && status == 1 ? "Bash allowed once" : results[status]);

    if (last.action && (op == Inbox::outcomeOp || !status)) {
      page = Outcome;
      last.checkOnce = op == Inbox::answerOp;
    }

    return;
  }

  if (!data) {
    listFailure("Reviews unavailable");

    return;
  }

  if (op == Inbox::reviewsOp) {
    const int nextCount = data[3];
    int selectedRow = 0;

    if (nextCount > 16 || job.size != 4 + nextCount * 49) {
      listFailure("Invalid review list");

      return;
    }

    for (int i = 0; i < nextCount; i++) {
      const int code = data[20 + 49 * i];

      if (code < 1 || code > codexAction) {
        listFailure("Invalid action");

        return;
      }

      if (previousList && count && !memcmp(previousList.get() + 4 + cursor * 49, data + 4 + i * 49, 16)) {
        selectedRow = i;
      }
    }

    previousList.reset();
    refreshFailed = false;
    refreshAt = millis() + 750;
    count = nextCount;
    cursor = selectedRow;
    displayed = false;
    page = List;

    return;
  }

  length = job.size - 21;

  if (length <= 0 || data[3] != action || !data[20]) {
    finish(action == bashAction ? "Check Claude on Mac" : "Unavailable - check Desktop");

    return;
  }

  if (isCommand() && !findCommand(data + 21)) {
    finish("Invalid command preview");

    return;
  }

  deadline = started + uint32_t(data[20]) * 1000;

  if (expired()) {
    finish("Request expired");

    return;
  }

  pages = part = 0;

  for (int pos = 0; pos < length; pos = layout(pos, false)) {
    if (pages >= int(sizeof(offsets) / sizeof(offsets[0]))) {
      finish(action == bashAction ? "Too long - check Claude" : "Too long - use Desktop");

      return;
    }

    offsets[pages++] = pos;
  }

  page = Confirm;
  canApprove = action != codexAction;
  readFull = false;
  displayed = false;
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

  if (page == Outcome) {
    if (c == 'r' && last.action && online()) {
      last.checkOnce = false;
      fetch(Inbox::outcomeOp, last.ticket);
    } else if (state.enter) {
      open();
    }

    return;
  }

  if (page == List || page == Result) {
    if (c == 'r') {
      open();
    } else if (c == 't' && last.action) {
      fetch(Inbox::outcomeOp, last.ticket);
    } else if (page == List && count) {
      if (c == '.' || c == ';') {
        cursor = (cursor + count + (c == '.' ? 1 : -1)) % count;
      } else if (state.enter && displayed && !refreshFailed) {
        const auto* row = job.data.get() + 4 + 49 * cursor;
        action = row[16];
        memcpy(label, row + 17, 32);
        fetch(Inbox::previewOp, row);
      }
    }

    return;
  }

  if (expired()) {
    finish("Review expired");

    return;
  }

  if (page == Reading) {
    if (!displayed) {
      return;
    }

    if (state.del || (c == ',' && !part)) {
      page = Confirm;
      displayed = false;
    } else if (c == ',' && part) {
      part--;
      displayed = false;
    } else if ((c == '/' || state.enter) && part + 1 < pages) {
      part++;
      displayed = false;
    } else if (state.enter && part + 1 == pages) {
      page = Confirm;
      displayed = false;
    }

    return;
  }

  if (page == Confirm) {
    if (state.enter || state.del || c == ',') {
      part = 0;
      page = Reading;
      displayed = false;
    } else if (!displayed || !online()) {
      return;
    } else if (canApprove && (c == 'y' || c == 'Y')) {
      // Keep the full action visible and use the short name only on the wire
      fetch(Inbox::answerOp, job.data.get() + 4, action == fullAction ? "full" : actions[action]);
    } else if (c == 'n' || c == 'N') {
      fetch(Inbox::answerOp, job.data.get() + 4, "decline");
    }
  }
}

void draw() {
  box(0, 16, 240, 119, 0x0863);
  box(0, 16, 240, 16, page == Confirm ? 0xb124 : 0x19aa);
  box(0, 117, 240, 18, 0x2148);

  if (page == Reading || page == Confirm) {
    const bool connected = online();
    const int seconds = max(0, int32_t(deadline - millis()) / 1000);
    text(action == codexAction ? String("Codex / run") : String("Claude / ") + actions[action], 68, 20, TFT_WHITE);
    text(String(seconds) + "s", 218, 20, TFT_YELLOW);

    if (page == Reading) {
      text(String(part + 1) + "/" + pages, 154, 20, TFT_WHITE);
      layout(offsets[part], true);

      if (part + 1 == pages) {
        readFull = true;
      }

      const char* hint = part + 1 == pages ? "< Back    Enter summary    Esc exit" :
        "Del summary   < > read   Enter next";
      text(hint, 120, 122, connected ? muted : TFT_YELLOW);
    } else {
      text("Brief", 162, 20, TFT_WHITE);
      Summary{}.draw();

      if (!connected) {
        text("Reconnecting to Mac   Enter full", 120, 122, TFT_YELLOW);
        displayed = false;

        return;
      }

      if (canApprove) {
        box(0, 117, 80, 18, action == deleteAction ? 0x98c0 : 0x036b);
        text(isCommand() ? "Y run once" : action == deleteAction ? "Y delete" :
             action == testAction ? "Y test" : "Y approve", 40, 122, TFT_WHITE);
      } else {
        text("Read first", 40, 122, TFT_YELLOW);
      }

      text("N deny", 106, 122, TFT_WHITE);
      text("Enter full   Esc", 183, 122, muted);
    }

    displayed = true;

    return;
  }

  text("APPROVALS", 120, 20, TFT_WHITE);

  if (page == Loading) {
    text(job.request[0] == Inbox::answerOp ? "Sending decision..." :
         job.request[0] == Inbox::outcomeOp ? "Checking result..." : "Loading...", 120, 68, accent);

    return;
  }

  if (page == Outcome) {
    text(String("Last request / ") + actions[last.action], 120, 42, accent);
    caption(last.label, 120, 58, 32, 0, TFT_WHITE);
    text(last.checkOnce ? "Waiting for Mac..." : notice, 120, 78, TFT_YELLOW);
    text("Status only - no resend", 120, 96, muted);
    text(online() ? "R check   Enter list   Esc exit" : "Offline    Esc exit", 120, 122, muted);

    return;
  }

  if (page == List && refreshFailed) {
    text("List unavailable - retrying", 120, 67, TFT_YELLOW);
    text("R refresh    Esc exit", 120, 122, muted);

    return;
  }

  if (page == Result || !count) {
    text(page == Result ? notice : "No pending requests", 120, 67, TFT_YELLOW);
    text(last.action ? "T last result   R refresh   Esc" : "R refresh    Esc exit", 120, 122, muted);

    return;
  }

  displayed = true;

  for (int i = cursor / 5 * 5; i < count && i < cursor / 5 * 5 + 5; i++) {
    const auto* row = job.data.get() + 4 + i * 49;
    const int y = 38 + (i % 5) * 16;
    char name[33] = {};
    memcpy(name, row + 17, 32);

    if (i == cursor) {
      box(2, y - 3, 236, 14, 0x21ec);
    }

    const bool wide = row[16] == fullAction;
    const bool codex = row[16] == codexAction;
    text(codex ? "Codex" : actions[row[16]], wide ? 42 : 29, y, codex ? accent : TFT_YELLOW);
    caption(name, wide ? 159 : 146, y, wide ? 25 : 29, i == cursor ? tick / 2 : 0, TFT_WHITE);
  }

  if (online()) {
    text(last.action ? "Enter read  T last result  R list  Esc" :
         "Up/Down  Enter read  R refresh  Esc", 120, 122, muted);
  } else {
    text("Reconnecting to Mac...   Esc exit", 120, 122, TFT_YELLOW);
  }
}
}
