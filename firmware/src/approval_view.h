#pragma once

#include "approval_report.h"
#include "bash_page.h"

namespace Reviews {
enum Page { Closed, Loading, List, Reading, Confirm, Result, Outcome, History, Detail };
Page page = Closed;
Inbox::Transfer job;
constexpr uint8_t testAction = 5, deleteAction = 6, fullAction = 7, codexAction = 9;
const char* actions[] = {"", "commit", "push", "merge", "post", "test", "delete", "approve full",
                         "bash", "codex", "approve focused", "scratch", "tool"};
const char* results[] = {"Unknown", "Approved", "Declined", "Test only", "Expired", "Stale", "Cancelled",
                         "Waiting", "Checking", "Mac route", "Back to app"};
const char* notice;
constexpr uint16_t accent = 0x67df, muted = 0xb59c;
uint32_t started, deadline;
int count, cursor, length, part, pages;
int commandStart, commandEnd;
uint16_t offsets[96];
uint8_t action;
uint32_t previewRef;
int historyCursor;
char label[33];
bool displayed;
bool readFull, canApprove;
PreviewPart chunk;
enum Arrival { Brief, FirstLine, LastLine };
Arrival arrival;
bool blocked;
uint32_t listRevision, refreshAt;
std::unique_ptr<uint8_t[]> previousList;
bool refreshFailed;

struct LastDecision {
  uint32_t started, ref;
  uint8_t ticket[16], action, reply;
  char label[33];
  bool yes, checkOnce;
  Report report;
} last;

bool isInvocation(uint8_t code) {
  return code == bashAction || code == codexAction || code == toolAction;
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

void fetch(uint8_t op, const uint8_t* id = nullptr, const char* decision = nullptr, int index = 0) {
  if (!online()) {
    if (page == Closed) {
      finish("Connect to Mac first");
    }

    return;
  }

  memset(job.request, 0, sizeof(job.request));
  job.request[0] = op;
  job.historyList = op == Inbox::reportOp && !id;

  if (job.historyList) {
    job.request[1] = 3;
  } else if (op == Inbox::reviewsOp) {
    job.request[1] = Inbox::reviewsVersion;
    listRevision = Alerts::approvals.revision;

    if (page == List) {
      previousList = std::move(job.data);
    }
  } else if (id) {
    memcpy(job.request + 1, id, 16);

    if (op == Inbox::previewOp) {
      previewRef = Report::reference(id);
      chunk = {};
      arrival = Brief;
    } else if (op == Inbox::previewPageOp) {
      job.request[17] = index & 255;
      job.request[18] = index >> 8;
    }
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
    if (op == Inbox::answerOp) {
      finish("Not sent - open request again");
    } else {
      listFailure("Cannot start transfer");
    }
  } else if (op == Inbox::answerOp) {
    last = {};
    last.started = started;
    last.ref = previewRef;
    last.action = action;
    last.yes = strcmp(decision, "decline") != 0;
    memcpy(last.label, label, sizeof(label));
    memcpy(last.ticket, job.request + 1, sizeof(last.ticket));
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
bool findInvocation(const uint8_t* body) {
  const char* prefix = action == toolAction ? "tool \"" : "command \"";
  const int width = strlen(prefix);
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
    const uint16_t ink = !strcmp(name, "command") || !strcmp(name, "tool") || action == deleteAction ?
      TFT_YELLOW : TFT_WHITE;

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
    if (action == toolAction) {
      const bool named = field("tool", 2);
      field("agentId");
      field("mcpServer", 2);
      const bool identified = named && !shortened;
      field("session");
      field("cwd", 1, true);
      const bool input = field("input", 8);
      canApprove = readFull || (identified && input);

      return;
    }

    field("session");

    if (action == scratchAction) {
      const bool valid = field("agent") && field("path", 2) && field("files") &&
        field("links") && field("bytes") && field("changesCount");
      canApprove = valid && readFull;

      return;
    }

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
      blocked = field("blocked");
      field("agentId");
      field("run_in_background");
      field("options");
      field("command", 6);
      canApprove = !blocked;
    } else if (action == focusedAction) {
      field("task");
      field("target", 2);
      field("paths", 1);
      field("stat", 2, true);
      canApprove = readFull;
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
    const bool field = pos ? body[pos - 1] == '\n' : !chunk.index;
    const bool command = isInvocation(action) && pos >= commandStart && pos < commandEnd;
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
    fetch(Inbox::reportOp, last.ticket);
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

  if (op == Inbox::answerOp && !last.action) {
    finish("Check Mac for result");

    return;
  }

  if (op == Inbox::answerOp) {
    // A late or reused ticket also returns 4. Only a ticket report can explain it
    last.reply = data && job.size == 4 && data[3] <= 8 ? data[3] : 0;
    last.checkOnce = !last.reply || last.reply == 4 || last.reply == 7;
    finish(nullptr);
    page = Outcome;

    return;
  }

  if (op == Inbox::reportOp) {
    const bool valid = Report::valid(data, job.size, job.historyList);

    if (job.historyList) {
      if (!valid) {
        finish("History unavailable");

        return;
      }

      historyCursor = 0;
      page = History;
    } else if (last.action) {
      const Report row = valid && data[3] == 1 ? Report::read(data + 4) : Report{};
      const bool matches = row.action == last.action && row.ref == last.ref;

      if (matches) {
        last.report = row;
      }

      finish(matches ? nullptr : "No update - check Mac");
      page = Outcome;
    } else {
      finish("Check Mac for result");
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

      if (code < 1 || code > toolAction) {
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

  const bool next = op == Inbox::previewPageOp;
  const bool paged = (action == bashAction || action == toolAction) && data[3] == (0x80 | action);
  length = job.size - (paged ? 29 : 21);

  if (length <= 0 || (!paged && (next || data[3] != action)) || !data[20]) {
    finish(action == bashAction || action == toolAction ? "Unavailable - check Mac" : "Unavailable - check Desktop");

    return;
  }

  if (paged) {
    if (!chunk.accept(data, job.size, job.request, next, action)) {
      finish("Invalid preview part");

      return;
    }

    commandStart = chunk.first;
    commandEnd = chunk.end;
    memmove(job.data.get() + 21, data + 29, length);
  } else if (isInvocation(action) && !findInvocation(data + 21)) {
    finish("Invalid preview");

    return;
  }

  const uint32_t limit = started + uint32_t(data[20]) * 1000;

  if (!next || int32_t(limit - deadline) < 0) {
    deadline = limit;
  }

  if (expired()) {
    finish("Request expired");

    return;
  }

  pages = part = 0;

  for (int pos = 0; pos < length; pos = layout(pos, false)) {
    if (pages >= int(sizeof(offsets) / sizeof(offsets[0]))) {
      finish(action == bashAction || action == toolAction ? "Too long - check Claude" : "Too long - use Desktop");

      return;
    }

    offsets[pages++] = pos;
  }

  part = arrival == LastLine ? pages - 1 : 0;
  page = arrival == Brief ? Confirm : Reading;
  blocked = false;
  canApprove = action != codexAction && action != focusedAction && action != scratchAction && action != toolAction;

  if (!next) {
    readFull = false;
  }

  displayed = false;
}

void loadPart(int index, Arrival target) {
  if (online() && index >= 0 && index < chunk.count) {
    arrival = target;
    fetch(Inbox::previewPageOp, job.data.get() + 4, nullptr, index);
  }
}

void key(Keyboard_Class& keys, const Keyboard_Class::KeysState& state) {
  if (page == Loading || keys.isPressed() != 1) {
    return;
  }

  const char c = state.word.empty() ? 0 : state.word.back();

  if (keys.isKeyPressed('`')) {
    if (page == Detail) {
      page = History;
    } else if (page == History && online()) {
      open();
    } else {
      finish(nullptr);
    }

    return;
  }

  if (page == History || page == Detail) {
    const int rows = job.data[3];

    if (c == 'r') {
      fetch(Inbox::reportOp);
    } else if (rows && (c == '.' || c == ';')) {
      historyCursor = (historyCursor + rows + (c == '.' ? 1 : -1)) % rows;
    } else if (rows && state.enter) {
      page = page == History ? Detail : History;
    }

    return;
  }

  if (c == 'h' && (page == List || page == Result || page == Outcome)) {
    fetch(Inbox::reportOp);

    return;
  }

  if (page == Outcome) {
    if (c == 'r' && last.action && online()) {
      last.checkOnce = false;
      fetch(Inbox::reportOp, last.ticket);
    } else if (state.enter) {
      open();
    }

    return;
  }

  if (page == List || page == Result) {
    if (c == 'r') {
      open();
    } else if (c == 't' && last.action) {
      if (online()) {
        fetch(Inbox::reportOp, last.ticket);
      } else {
        finish("Offline - last known status");
        page = Outcome;
      }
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

    if ((state.del || (state.enter && part + 1 == pages && chunk.index + 1 == chunk.count)) && chunk.index) {
      loadPart(0, Brief);
    } else if (c == ',' && !part && chunk.index) {
      loadPart(chunk.index - 1, LastLine);
    } else if (state.del || (c == ',' && !part)) {
      page = Confirm;
      displayed = false;
    } else if (c == '.' && chunk.index + 1 < chunk.count) {
      loadPart(chunk.index + 1, FirstLine);
    } else if (c == ';' && chunk.index) {
      loadPart(chunk.index - 1, FirstLine);
    } else if (c == ',' && part) {
      part--;
      displayed = false;
    } else if ((c == '/' || state.enter) && part + 1 < pages) {
      part++;
      displayed = false;
    } else if ((state.enter || c == '/') && part + 1 == pages && chunk.index + 1 < chunk.count) {
      loadPart(chunk.index + 1, FirstLine);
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
      const char* word = action == fullAction ? "full" : action == focusedAction ? "focused" : actions[action];
      fetch(Inbox::answerOp, job.data.get() + 4, word);
    } else if (c == 'n' || c == 'N') {
      fetch(Inbox::answerOp, job.data.get() + 4, "decline");
    }
  }
}

String stamp(uint32_t when, int16_t offset, bool date = false) {
  const time_t local = int64_t(when) + offset * 60;
  struct tm parts = {};
  char value[16] = {};

  if (!when || !gmtime_r(&local, &parts)) {
    return "--:--:--";
  }

  strftime(value, sizeof(value), date ? "%d.%m %H:%M:%S" : "%H:%M:%S", &parts);

  return value;
}

String reference(uint32_t ref) {
  char value[10];
  snprintf(value, sizeof(value), "#%08lx", (unsigned long)ref);

  return value;
}

uint16_t resultColor(uint8_t status) {
  return status == 1 || status == 3 ? 0x77ee : status == 2 || status == 5 ? 0xfb4c : TFT_YELLOW;
}

const char* resultName(uint8_t code, uint8_t status) {
  if (status == 1 && code == scratchAction) {
    return "Approved - verify before use";
  }

  if (status == 1 && isInvocation(code)) {
    return "Allowed once";
  }

  return results[status];
}

void drawOutcome() {
  const auto& row = last.report;
  const bool reported = row.action != 0;
  const uint8_t status = reported ? row.status : last.reply;
  const bool received = reported ? row.acknowledged() : status && status != 4;
  text("LAST ANSWER", 53, 20, TFT_WHITE);
  text(reference(last.ref), 196, 20, TFT_WHITE);
  caption(last.label, 120, 36, 32, 0, TFT_WHITE);
  text(String(actions[last.action]) + (last.yes ? "   Y pressed" : "   N pressed"), 120, 49, accent);
  const String delivery = received ? "Bridge received" : reported ? "No receipt recorded" : "Receipt unknown";
  text(received && reported ? delivery + " " + stamp(row.received, row.offset) : delivery,
       120, 64, received ? muted : TFT_YELLOW);
  const char* result = !reported && status == 4 ? "Expired or already answered" :
                       status == 7 && received ? "Reopen for a new decision" : resultName(last.action, status);
  text(result, 120, 79, resultColor(status));
  const char* hint = status == 7 || status == 8 ? "R checks status only" :
                     !status || status == 4 || status >= 9 ? "Check Mac" : "Decision only - check app for run";
  text(last.checkOnce ? "Waiting for Mac..." : notice ? notice : row.reason ? reportReason(row.reason) : hint,
       120, 98, muted);
  text(online() ? "R check  H history  Enter list  Esc" : "Offline    Esc exit", 120, 122, muted);
}

Report historyRow(int index) {
  return Report::read(job.data.get() + 4 + index * reportSize);
}

void drawHistory() {
  const int rows = job.data[3];
  text("ADV HISTORY", 53, 20, TFT_WHITE);
  text(String(rows ? historyCursor + 1 : 0) + "/" + rows, 202, 20, TFT_WHITE);

  if (page == Detail) {
    const auto row = historyRow(historyCursor);
    caption(row.session, 120, 35, 32, 0, TFT_WHITE);
    text(String(actions[row.action]) + "   " + reference(row.ref), 120, 46, accent);
    text(String("Start ") + stamp(row.created, row.offset, true) + "   End " + stamp(row.updated, row.offset),
         120, 57, muted);
    text(String("Alert ack ") + (row.alerted() ? "yes" : "no") +
         "   Preview " + (row.previewed() ? "issued" : "none"), 120, 68, muted);
    text(row.acknowledged() ? String("Bridge received ") + stamp(row.received, row.offset) :
         String("No answer receipt recorded"), 120, 79, TFT_WHITE);
    text(resultName(row.action, row.status), 120, 91, resultColor(row.status));
    text(row.reason ? reportReason(row.reason) : row.status == 4 ? "Time ran out" : "ADV stage only", 120, 104, muted);
    text("Up/Down browse    Esc history", 120, 122, muted);

    return;
  }

  if (!rows) {
    text("No history since Bridge start", 120, 67, muted);
  }

  for (int i = historyCursor / 3 * 3; i < rows && i <= historyCursor / 3 * 3 + 2; i++) {
    const auto row = historyRow(i);
    const int y = 36 + (i % 3) * 28;

    if (historyCursor == i) {
      box(2, y - 3, 236, 26, 0x21ec);
    }

    text(stamp(row.updated, row.offset), 30, y, muted);
    text(actions[row.action], 108, y, TFT_WHITE);
    text(results[row.status], 199, y, resultColor(row.status));
    caption(row.session, 120, y + 12, 32, 0, accent);
  }

  text(rows ? "Up/Down  Enter details  R reload  Esc" : "R reload    Esc back", 120, 122, muted);
}

void draw() {
  box(0, 16, 240, 119, 0x0863);
  box(0, 16, 240, 16, page == Confirm ? 0xb124 : 0x19aa);
  box(0, 117, 240, 18, 0x2148);

  if (page == Reading || page == Confirm) {
    const bool connected = online();
    const int seconds = max(0, int32_t(deadline - millis()) / 1000);
    text(chunk.count > 1 ? String(action == toolAction ? "Tool " : "Bash ") + (chunk.index + 1) + "/" + chunk.count :
         action == scratchAction ? String("Delete scratch") :
         action == codexAction ? String("Codex / run") : action == focusedAction ?
         String("approve focused") : String("Claude / ") + actions[action], 65, 20, TFT_WHITE);
    text(String(seconds) + "s", 218, 20, TFT_YELLOW);

    if (page == Reading) {
      text(String(part + 1) + "/" + pages, 161, 20, TFT_WHITE);
      layout(offsets[part], true);

      if (action == toolAction) {
        readFull = chunk.seen(part, pages);
      } else if (part + 1 == pages && chunk.index + 1 == chunk.count) {
        readFull = true;
      }

      const char* hint = chunk.count > 1 ? "Del brief  < > page  Up/Down part" :
        part + 1 == pages ? "< Back    Enter summary    Esc exit" :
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
        const bool deleting = action == deleteAction || action == scratchAction;
        box(0, 117, 80, 18, deleting ? 0x98c0 : 0x036b);
        text(isInvocation(action) ? "Y run once" : deleting ? "Y delete" :
             action == testAction ? "Y test" : action == focusedAction ? "Y focused" : "Y approve", 40, 122, TFT_WHITE);
      } else {
        text(blocked ? "Blocked" : "Read first", 40, 122, TFT_YELLOW);
      }

      text("N deny", 106, 122, TFT_WHITE);
      text("Enter details Esc", 183, 122, muted);
    }

    displayed = true;

    return;
  }

  if (page == History || page == Detail) {
    drawHistory();

    return;
  }

  if (page == Outcome) {
    drawOutcome();

    return;
  }

  text("APPROVALS", 120, 20, TFT_WHITE);

  if (page == Loading) {
    const bool sending = job.request[0] == Inbox::answerOp;
    text(sending ? (last.yes ? "Y pressed - sending..." : "N pressed - sending...") :
         job.request[0] == Inbox::reportOp ? (job.historyList ? "Loading history..." : "Checking result...") :
         "Loading...", 120, 68, accent);

    return;
  }

  if (page == List && refreshFailed) {
    text("List unavailable - retrying", 120, 67, TFT_YELLOW);
    text("R refresh    Esc exit", 120, 122, muted);

    return;
  }

  if (page == Result || !count) {
    text(page == Result ? notice : "No pending requests", 120, 67, TFT_YELLOW);
    text(last.action ? "T last   H history   R refresh   Esc" : "H history    R refresh    Esc exit", 120, 122, muted);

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

    const bool wide = row[16] == fullAction || row[16] == focusedAction || row[16] == scratchAction || row[16] == toolAction;
    const bool codex = row[16] == codexAction;
    text(codex ? "Codex" : row[16] == toolAction ? "Claude tool" : row[16] == scratchAction ? "Delete scratch" : actions[row[16]],
         wide ? 50 : 29, y, codex ? accent : TFT_YELLOW);
    caption(name, wide ? 168 : 146, y, wide ? 22 : 29, i == cursor ? tick / 2 : 0, TFT_WHITE);
  }

  if (online()) {
    text(last.action ? "Enter read T last H history R list Esc" :
         "Up/Down Enter read H history R list Esc", 120, 122, muted);
  } else {
    text("Reconnecting to Mac...   Esc exit", 120, 122, TFT_YELLOW);
  }
}
}
