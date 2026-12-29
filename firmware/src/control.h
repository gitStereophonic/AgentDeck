#pragma once

namespace Control {
enum Page { Closed, Menu, Edit, Review, Confirm, RelayConfirm, CloseReview, CloseConfirm, Recording, Sending, Recognizing, Result, Probe };
Page page = Closed;
bool verified, probed;
Row target;
int replyAgent = -1;
WiFiClient local;
WiFiClientSecure secure;
WiFiClient* link = &local;
String body, notice;
bool numeric, russian, closing;
bool localCapture, fromQueue, queueCommit;
enum class Capture { Live, Tail, Draining };
Capture capture;
constexpr int tailMs = 300;
constexpr int recordingMs = 30000;
constexpr int sampleRate = 16000;
constexpr int blockSamples = 512;
constexpr int blockMs = blockSamples * 1000 / sampleRate;
constexpr int maxAudioBlocks = recordingMs / blockMs;
int sampleLimit;
constexpr int meterFloor = -72;
int levelDb, peakDb, peakHold;
int started, offset, queued, sentBlocks;
uint32_t deadline;
uint8_t aad[32], frame[1055], clear[1025];
int16_t samples[2][blockSamples];

int recipient() {
  return replyAgent < 0 ? selected : replyAgent;
}

bool claudeSlash() {
  return !recipient() && body.length() && body.c_str()[strspn(body.c_str(), " ")] == '/';
}

bool directInput() {
  return !closing && recipient() == Alerts::Claude && !claudeSlash();
}

constexpr char actionKeys[] = "bcptms";

const char* actionText(char key) {
  const char* found = key ? strchr(macroKeys, key) : nullptr;

  return found && strchr(actionKeys, key) ? shortcuts[Alerts::Claude][found - macroKeys] : nullptr;
}

char actionKey() {
  if (!directInput()) {
    return 0;
  }

  char found = 0;
  const char* letters = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

  // Dictation may add punctuation or change the case of an action
  for (const char* word = body.c_str(); *word;) {
    word += strcspn(word, letters);
    const size_t length = strspn(word, letters);

    for (const char* key = actionKeys + 1; *key; key++) {
      const char* action = actionText(*key);

      if (length == strlen(action) && !strncasecmp(word, action, length)) {
        if ((found == 'c' && *key == 'p') || (found == 'p' && *key == 'c')) {
          return 'b';
        }

        if (!found) {
          found = *key;
        }
      }
    }

    word += length;
  }

  return found;
}

const char* actionCheck(char key) {
  switch (key) {
    case 'b': return "CHECK DIFF AND PUSH TARGET";
    case 'c': return "CHECK DIFF --STAT";
    case 'p': return "CHECK BRANCH AND REMOTE";
    case 't': return "CHECK EXACT POST AND DESTINATION";
    case 'm': return "CHECK DIFF AND MERGE TARGET";
    case 's': return "CHECK ITEMS TO DELETE";
    default: return "DIRECT TO CLAUDE?";
  }
}

bool slashDone() {
  return notice == "compacted" || notice == "context_shown";
}

const Row* liveRow(int agent, const uint8_t* key) {
  const Agent& a = agents[agent];

  for (int i = 0; linked && i < a.count; i++) {
    if (!memcmp(a.rows[i].key, key, 8)) {
      return &a.rows[i];
    }
  }

  return nullptr;
}

const Row* replyRow(int agent, const uint8_t* key, const uint8_t* revision) {
  const Row* row = liveRow(agent, key);

  if (!row || row->state != (agent ? Alerts::Done : Alerts::Idle) || memcmp(revision, row->revision, 8)) {
    return nullptr;
  }

  return row;
}

bool sameSession() {
  const Agent& a = agents[selected];

  return linked && a.count && !memcmp(target.key, a.rows[a.index].key, 8);
}

bool sameTarget() {
  if (fromQueue) {
    const Row* row = liveRow(replyAgent, target.key);

    return row && !memcmp(row->revision, target.revision, 8);
  }

  if (replyAgent >= 0) {
    return replyRow(replyAgent, target.key, target.revision) != nullptr;
  }

  const Agent& a = agents[selected];

  return sameSession() && !memcmp(target.revision, a.rows[a.index].revision, 8);
}

void closeLink() {
  if (page == Recording) {
    M5Cardputer.Mic.end();

    if (localCapture) {
      VoiceStore::stop.store(VoiceStore::Abort);
      localCapture = false;
    }
  }

  link->stop();
}

void result(const String& value) {
  closeLink();

  if (page == Probe) {
    verified = value == "ready";
    page = Closed;

    return;
  }

  notice = value;

  if (notice == "delivered" || notice == "queued" || slashDone()) {
    body = "";
  }

  page = Result;
}

bool connectMac(bool requireTarget = true) {
  link->stop();

  if (requireTarget && page != Probe && !sameTarget()) {
    return false;
  }

  if (Remote::active) {
    link = &secure;

    return Remote::connect(secure) && DeckWire::challenge(secure, aad, 5000);
  }

  link = &local;

  if (!local.connect(macIP, 8765, 1800)) {
    return false;
  }

  local.setNoDelay(true);

  return DeckWire::challenge(local, aad, 1800);
}

bool transmit(int length, uint32_t seq) {
  return DeckWire::send(*link, gcm, aad, frame, clear, length, seq);
}

bool closeReady() {
  return selected == Alerts::Claude && replyAgent < 0 && sameTarget() &&
    agents[selected].rows[agents[selected].index].state == Alerts::Idle &&
    int32_t(millis() - deadline) < 0;
}

bool inputReady() {
  return sameTarget() && replyRow(Alerts::Claude, target.key, target.revision) &&
    int32_t(millis() - deadline) < 0;
}

void submit() {
  if (closing && !closeReady()) {
    result("Close cancelled");

    return;
  }

  if (!connectMac()) {
    result("Offline or stale - not sent");

    return;
  }

  if (closing && !closeReady()) {
    result("Close cancelled");

    return;
  }

  if (directInput() && !inputReady()) {
    result("Review again - not sent");

    return;
  }

  clear[0] = closing ? 13 : directInput() && page != RelayConfirm ? 14 : 1;
  clear[1] = recipient();
  memcpy(clear + 2, target.key, 8);
  memcpy(clear + 10, target.revision, 8);
  const int length = closing ? 0 : body.length();

  if (length) {
    memcpy(clear + 18, body.c_str(), length);
  }

  if (!transmit(18 + length, 0)) {
    result("Unknown - check chat");

    return;
  }

  page = Sending;
  deadline = millis() + 43000;
}

void measureMic(const int16_t* block) {
  int peak = 0;

  for (int i = 0; i < blockSamples; i++) {
    peak = max(peak, abs(int(block[i])));
  }

  const int db = peak ? max(meterFloor, min(-1, int(lroundf(20 * log10f(peak / 32768.0f))))) : meterFloor;
  levelDb = max(db, levelDb - 2);

  // M5Unified clamps 16-bit samples 16 counts below full scale
  const int mark = peak >= 32751 ? 0 : db;

  if (mark >= peakDb) {
    peakDb = mark;
    peakHold = 16;
  } else if (peakHold > 0) {
    peakHold--;
  } else {
    peakDb = max(levelDb, peakDb - 2);
  }
}

void record(bool toCard = false) {
  localCapture = toCard;

  if (!localCapture && !connectMac()) {
    result("Mac unavailable");

    return;
  }

  M5Cardputer.Speaker.end();
  page = Recording;
  capture = Capture::Live;
  sampleLimit = maxAudioBlocks * blockSamples;
  levelDb = peakDb = meterFloor;
  peakHold = 0;
  queued = sentBlocks = 0;

  if (!M5Cardputer.Mic.begin() || !M5Cardputer.Mic.isEnabled()) {
    result("Mic unavailable");

    return;
  }

  deadline = millis() + recordingMs;
}

void stopRecording() {
  if (capture != Capture::Live) {
    return;
  }

  capture = Capture::Tail;
  const uint32_t now = millis();
  const int remaining = int32_t(deadline - now);

  if (remaining > tailMs) {
    const int endMs = recordingMs - remaining + tailMs;
    sampleLimit = min(sampleLimit, endMs * (sampleRate / 1000));
    deadline = now + tailMs;
  }
}

void finishAudio() {
  M5Cardputer.Mic.end();

  if (localCapture) {
    localCapture = false;
    page = Closed;
    VoiceStore::stop.store(VoiceStore::Finish);

    return;
  }

  page = Recognizing;
  clear[0] = 3;

  if (sentBlocks < 10 || !transmit(1, sentBlocks)) {
    result(sentBlocks < 10 ? "Speak longer" : "Audio interrupted");

    return;
  }

  deadline = millis() + 40000;
}

void streamAudio() {
  auto& mic = M5Cardputer.Mic;

  if (localCapture && VoiceStore::job.load() != VoiceStore::Capture) {
    result("Card write failed");

    return;
  }

  if (!localCapture && (!link->connected() || !sameTarget())) {
    result("Recording cancelled");

    return;
  }

  if (queued - sentBlocks > int(mic.isRecording())) {
    const int16_t* block = samples[sentBlocks % 2];
    measureMic(block);

    if (localCapture) {
      if (!xQueueSend(VoiceStore::fifo, block, 0)) {
        result("Card too slow");

        return;
      }
    } else {
      clear[0] = 2;
      memcpy(clear + 1, block, 1024);

      if (!transmit(1025, sentBlocks)) {
        result("Audio interrupted");

        return;
      }
    }

    sentBlocks++;
  }

  const uint32_t now = millis();
  const int left = sampleLimit - queued * blockSamples;

  if (capture != Capture::Draining && (left <= 0 || int32_t(now - deadline) >= 0)) {
    capture = Capture::Draining;
    deadline = now + 1000;
  }

  // Mic.end() drops pending requests, so wait for both buffers before closing
  if (capture == Capture::Draining) {
    if (sentBlocks == queued) {
      finishAudio();
    } else if (int32_t(millis() - deadline) >= 0 && mic.isRecording()) {
      result("Mic timeout");
    }

    return;
  }

  if (queued - sentBlocks < 2) {
    int16_t* block = samples[queued % 2];
    const int count = min(left, blockSamples);

    // The Bridge expects fixed-size packets even if Stop falls between block boundaries
    if (count < blockSamples) {
      memset(block + count, 0, (blockSamples - count) * sizeof(int16_t));
    }

    if (!mic.record(block, count, sampleRate)) {
      result("Mic error");

      return;
    }

    queued++;
  }
}

// Each encoded character occupies one byte, including Cyrillic letters
int layoutPage(int start, bool drawLines = false) {
  constexpr int columns = 36;
  const int length = body.length();
  const char* value = body.c_str();

  for (int row = 0; row < 4 && start < length; row++) {
    int end = min(start + columns, length);

    if (end < length && value[end] != ' ') {
      int space = end;

      while (space > start && value[space] != ' ') {
        space--;
      }

      if (space > start) {
        end = space;
      }
    }

    if (drawLines) {
      caption(body.substring(start, end).c_str(), 120, 60 + row * 12, columns, 0, TFT_WHITE);
    }

    start = end;

    while (start < length && value[start] == ' ') {
      start++;
    }
  }

  return start;
}

int pageBefore(int limit) {
  int start = 0;

  while (start < limit) {
    const int next = layoutPage(start);

    if (next >= limit) {
      break;
    }

    start = next;
  }

  return start;
}

void scrollText(bool back) {
  const int next = back ? pageBefore(offset) : layoutPage(offset);

  if (next < int(body.length())) {
    offset = next;
  }
}

void update() {
  if (!linked) {
    probed = verified = false;
  } else if (Remote::active) {
    // A remote status reply already verified the control protocol
    verified = true;
    probed = false;
  } else if (!probed && page == Closed && WifiMenu::page == WifiMenu::Closed) {
    probed = true;
    page = Probe;
    clear[0] = 5;

    if (!connectMac() || !transmit(1, 0)) {
      result("Offline");
    }

    deadline = millis() + 3000;

    return;
  }

  if ((page == CloseReview || page == CloseConfirm) && !closeReady()) {
    result("Close cancelled");

    return;
  }

  if ((page == Confirm || page == RelayConfirm) && directInput() && !inputReady()) {
    result("Review again - not sent");

    return;
  }

  if (page == Recording) {
    streamAudio();

    return;
  }

  if (page != Sending && page != Recognizing && page != Probe) {
    return;
  }

  if (int32_t(millis() - deadline) >= 0 || (!link->available() && !link->connected())) {
    result(page == Sending ? "Unknown - check chat" : "Voice timeout");

    return;
  }

  if (!link->available()) {
    return;
  }

  const int length = DeckWire::receive(*link, gcm, aad, frame, clear, 769, 3000);

  if (!length) {
    result("Bad reply - check chat");

    return;
  }

  clear[length] = 0;

  if (page == Recognizing && clear[0] == 4) {
    link->stop();
    body = (const char*)(clear + 1);
    offset = pageBefore(body.length());
    page = Edit;
  } else {
    result((const char*)clear);
  }
}

void begin(Page next, const Row& row, int reply = -1) {
  fromQueue = queueCommit = false;
  target = row;
  replyAgent = reply;
  started = tick;
  numeric = russian = false;
  closing = next == CloseReview;
  body = "";
  offset = 0;
  page = next;
}

void edit(const Keyboard_Class::KeysState& state, char c) {
  if (state.enter && body.length()) {
    offset = 0;
    page = Review;

    return;
  }

  if (state.tab) {
    russian = !russian;
  } else if (state.del && body.length()) {
    body.remove(body.length() - 1);
  } else if (state.fn && (c == ';' || c == '.')) {
    scrollText(c == ';');

    return;
  } else if (body.length() < 768 && c >= 32 && c < 127) {
    if (russian) {
      const char* letters = "f,dult;pbqrkvyjghcnea[wxio]sm'.z";
      const char* shifted = "<>:{}\"";
      const char* key = strchr(shifted, c);
      const char* letter = strchr(letters, key ? ",.;[]'"[key - shifted] : tolower(c));

      if (letter) {
        c = char((state.shift ? 128 : 160) + (letter - letters));
      }
    }

    body += c;
  }

  offset = pageBefore(body.length());
}

bool key(Keyboard_Class& keys, const Keyboard_Class::KeysState& state) {
  char c = state.word.empty() ? 0 : state.word.back();
  const bool single = keys.isPressed() == 1;
  const bool back = keys.isKeyPressed('`') && (page != Edit || state.fn);

  if (page == Sending || page == Recognizing || page == Probe) {
    return true;
  }

  if (page == Result && body.length() && !back) {
    if (single && state.del) {
      page = Edit;
      offset = pageBefore(body.length());
    } else if (single && c == 'r' && notice == "unsupported" && directInput() && !actionKey() && sameTarget()) {
      page = RelayConfirm;
      deadline = millis() + 30000;
    }

    return true;
  }

  if (page != Closed && (back || page == Result || (closing && state.del))) {
    closeLink();
    page = Closed;
    closing = false;
    body = "";

    return true;
  }

  if (page == CloseReview || page == CloseConfirm) {
    if (!closeReady()) {
      result("Close cancelled");
    } else if (single && state.enter && page == CloseReview) {
      page = CloseConfirm;
    } else if (single && c == 'y' && page == CloseConfirm) {
      submit();
    }

    return true;
  }

  if (page == Recording) {
    if (state.enter || c == 'v') {
      stopRecording();
    }

    return true;
  }

  if (page == Edit) {
    edit(state, state.space ? ' ' : c);

    return true;
  }

  if (page == Review || page == Confirm || page == RelayConfirm) {
    if (state.del) {
      page = Edit;
      offset = pageBefore(body.length());
    } else if (replyAgent < 0 && single && c == 'r' && sameSession() && !sameTarget() && !actionKey()) {
      target = agents[selected].rows[agents[selected].index];
      offset = 0;
      page = Review;
    } else if (page == Review && (c == ';' || c == '.' || state.space)) {
      scrollText(c == ';');
    } else if (single && state.enter && page == Review && sameTarget()) {
      const int next = layoutPage(offset);

      if (next < int(body.length())) {
        offset = next;
      } else if (claudeSlash() && body != "/context" && body != "/compact") {
        result("Only /context and /compact");
      } else if (recipient() == Alerts::Claude && target.inputMode == InputMode::ReadOnly) {
        result("Read only - not sent");
      } else if (claudeSlash() && target.inputMode == InputMode::Relay) {
        result("unsupported");
      } else if (directInput() && (!body.length() || body.c_str()[0] == '!' ||
                 body.c_str()[0] == ' ' || body.c_str()[body.length() - 1] == ' ')) {
        result("No leading ! or edge spaces");
      } else if (directInput() && !replyRow(Alerts::Claude, target.key, target.revision)) {
        result("Need idle Claude");
      } else {
        page = directInput() && target.inputMode == InputMode::Relay ? RelayConfirm : Confirm;
        deadline = millis() + 30000;
      }
    } else if (single && (page == Confirm || page == RelayConfirm) && sameTarget()) {
      const char action = page == RelayConfirm ? 0 : actionKey();

      if (directInput() && !inputReady()) {
        result("Review again - not sent");
      } else if (c == (action ? action : 'y')) {
        if (fromQueue) {
          queueCommit = true;
        } else {
          submit();
        }
      }
    }

    return true;
  }

  if (page == Menu && state.space && !selected) {
    numeric = !numeric;

    return true;
  }

  const char* found = c ? strchr(macroKeys, c) : nullptr;
  bool command = found && shortcuts[selected][found - macroKeys];

  if (single && (c == 'k' || c == 'v' || c == 'e' || command)) {
    if (page == Menu && c == 'k') {
      page = Closed;
    } else if (linked && agents[selected].count && (page == Closed || sameTarget())) {
      const Row& row = agents[selected].rows[agents[selected].index];

      if (command && selected == Alerts::Claude && c == '3' && !strcmp(shortcuts[selected][found - macroKeys], "/exit")) {
        begin(CloseReview, row);
        deadline = millis() + 30000;

        if (row.state != Alerts::Idle) {
          result("Close requires idle Claude");
        }

        return true;
      }

      begin(c == 'k' ? Menu : c == 'e' ? Edit : Review, row);

      if (c == 'v') {
        record();
      } else if (command) {
        body = shortcuts[selected][found - macroKeys];
      }
    }

    return true;
  }

  return page != Closed;
}

void drawRecording() {
  const bool live = capture == Capture::Live;
  const bool clipped = peakDb == 0;
  const int tenths = sentBlocks * blockMs / 100;
  const String time = String(tenths / 10) + "." + String(tenths % 10) + " / 30 s";
  text(live ? "REC" : "FINISHING", 45, 48, live ? TFT_RED : TFT_YELLOW);
  text(time, 179, 48, TFT_WHITE);

  for (int i = 0; i < 24; i++) {
    const int threshold = meterFloor + 3 * i;
    const int x = 13 + i * 9;
    const uint16_t color = threshold >= -6 ? TFT_RED : threshold >= -15 ? TFT_YELLOW : 0x47d0;
    box(x, 68, 7, 13, levelDb > threshold ? color : 0x31cb);

    if (peakDb > threshold && peakDb <= threshold + 3) {
      box(x, 63, 7, 3, clipped ? TFT_RED : TFT_WHITE);
    }
  }

  String label = levelDb == meterFloor ? "MIC  --" : "MIC  " + String(levelDb) + " dBFS";
  text(clipped ? "MIC  CLIP" : label, 120, 87, clipped ? TFT_RED : TFT_WHITE);
  box(13, 104, 214, 3, 0x31cb);
  box(13, 104, sentBlocks * 214 / maxAudioBlocks, 3, TFT_RED);
}

void draw() {
  const uint16_t color = colors[recipient()];
  const bool valid = sameTarget();
  const bool showMode = valid && recipient() == Alerts::Claude && !closing;
  text(names[recipient()], showMode ? 25 : 40, 18, color);

  if (showMode) {
    drawInputMode(target.inputMode, 80, 18);
  }

  caption(target.project, showMode ? 173 : 155, 18, 17, 0, color);
  caption(target.title, 120, 30, 37, tick - started, TFT_WHITE);
  String hint = "Esc back";

  if (page == Menu) {
    int first = numeric ? 12 : 0;
    int count = numeric ? 8 : 12;

    for (int i = 0; i < count; i++) {
      int index = first + i, x = 59 + (i % 2) * 120, y = 44 + (i / 2) * 12;
      text(String(char(toupper(macroKeys[index]))), x - 49, y, color);
      const char* command = shortcuts[selected][index];
      const bool exitKey = !selected && macroKeys[index] == '3' && !strcmp(command, "/exit");
      const bool guarded = !selected && actionText(macroKeys[index]);
      caption(exitKey ? "Close Claude" : command, x + 7, y, 16, tick - started, exitKey || guarded ? TFT_YELLOW : TFT_WHITE);
    }

    hint = !valid ? "Session changed - Esc" : selected ? "E text  V voice  Esc back" : "SPACE page  E text  V voice  Esc";
  } else if (page == CloseReview || page == CloseConfirm) {
    const bool confirm = page == CloseConfirm;
    const uint16_t border = confirm ? TFT_RED : TFT_YELLOW;
    screen.drawRect(3, 42, 234, 73, border);
    text(confirm ? "CLOSE THIS SESSION?" : "CLOSE CLAUDE", 120, 49, border);
    text("Saved history stays on Mac", 120, 68, TFT_WHITE);
    text("Unsent text may be lost", 120, 87, TFT_YELLOW);
    hint = confirm ? "Y close   Esc cancel" : "Enter next   Esc cancel";
  } else if (page == Edit || page == Review || page == Confirm || page == RelayConfirm) {
    const bool confirm = page == Confirm || page == RelayConfirm;
    const char action = actionKey();
    uint16_t border = confirm ? TFT_RED : color;
    screen.drawRect(3, 42, 234, 73, border);
    const char* prompt = page == RelayConfirm ? "RELAY MESSAGE - NO APPROVAL" : claudeSlash() ?
      "RUN IN DECK-CLAUDE?" : directInput() ? actionCheck(action) : "SEND TO THIS SESSION?";
    text(confirm ? prompt : page == Edit ? (russian ? "EDIT RU" : "EDIT EN") : "REVIEW",
         120, 46, border);

    const int next = layoutPage(offset, true);

    if (!valid && replyAgent >= 0) {
      hint = page == Edit ? "Chat changed  Fn+Esc cancel" : "Chat changed  Del edit  Esc cancel";
    } else if (!valid && page != Edit) {
      hint = action ? "Chat changed - Esc discard" :
        sameSession() ? "Changed: R review again  Esc discard" : "Wait for session  Del edit  Esc discard";
    } else if (page == Edit) {
      hint = "TAB EN/RU  Enter next  Fn+Esc cancel";
    } else if (page == RelayConfirm) {
      hint = "Y send relay   Del edit   Esc cancel";
    } else if (confirm && action) {
      hint = String(char(toupper(action))) + " approve  Del edit  Esc cancel";
    } else if (confirm) {
      hint = claudeSlash() ? "Y run  Del edit  Esc cancel" : "Y send  Del edit  Esc cancel";
    } else if (showMode && target.inputMode == InputMode::ReadOnly) {
      hint = "Read only - Esc discard";
    } else if (showMode && target.inputMode == InputMode::Relay && claudeSlash()) {
      hint = "Needs DIRECT  Del edit  Esc cancel";
    } else if (showMode && target.inputMode == InputMode::Relay && next >= int(body.length())) {
      hint = "Enter relay  Del edit  Esc cancel";
    } else {
      hint = next < int(body.length()) ? "Enter more  Esc cancel" : "Enter confirm  Del edit  Esc cancel";
    }
  } else if (page == Recording) {
    drawRecording();
    hint = capture == Capture::Live ? "V / Enter stop   Esc discard" : "Esc discard";
  } else if (page == Result) {
    String label = notice;

    if (closing) {
      if (notice == "closed") {
        label = "Claude session closed";
      } else if (notice == "busy") {
        label = "Claude busy - not closed";
      } else if (notice == "stale") {
        label = "Chat changed - not closed";
      } else if (notice == "unavailable" || notice == "unsupported") {
        label = "Cannot close this session";
      } else if (notice == "invalid") {
        label = "Update AgentDeck on Mac";
      } else if (notice == "duplicate" || notice == "uncertain") {
        label = "Check session on Mac";
      }
    } else if (notice == "compacted") {
      label = "Context compacted";
    } else if (notice == "context_shown") {
      label = "See context on Mac";
    } else if (directInput() && notice == "invalid") {
      label = "Check text or update Mac";
    } else if (directInput() && notice == "delivered") {
      label = target.inputMode == InputMode::Relay ? "Relayed to Claude" : "Delivered to Claude";
    } else if (directInput() && notice == "unsupported" && !actionKey()) {
      label = "Relay only - no approvals";
    } else if ((directInput() || claudeSlash()) && notice == "unsupported") {
      label = "Use deck-claude on Mac";
    } else if ((directInput() || claudeSlash()) && notice == "unavailable") {
      label = "Need idle Claude + empty input";
    }

    text(label, 120, 72, notice == "delivered" || notice == "closed" || slashDone() ? color : TFT_YELLOW);

    if (body.length() && (notice == "uncertain" || notice == "duplicate" || notice.startsWith("Unknown") ||
                          notice.startsWith("Bad reply"))) {
      text("Check chat before retrying", 120, 90, TFT_YELLOW);
    }

    hint = body.length() ? "Del edit  Esc discard" : closing || slashDone() ? "Any key closes" : "Any key closes - check chat";

    if (directInput() && notice == "unsupported" && !actionKey()) {
      hint = "R relay only  Del edit  Esc discard";
    }
  } else {
    const char* progress = closing ? "Closing Claude..." : claudeSlash() ? "Waiting for Claude..." : "Sending once...";
    text(page == Recognizing ? "Transcribing on Mac..." : progress, 120, 70, color);
  }

  text(hint, 120, 121, 0xb59c);
}
}
