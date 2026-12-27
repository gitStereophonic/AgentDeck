#pragma once

namespace Control {
enum Page { Closed, Menu, Edit, Review, Confirm, Recording, Sending, Recognizing, Result, Probe };
Page page = Closed;
bool verified, probed;
Row target;
WiFiClient link;
String body, notice;
bool numeric, russian;
bool drainingAudio;
constexpr int maxAudioBlocks = 937;
int started, offset, queued, sentBlocks;
uint32_t deadline;
uint8_t aad[32], frame[1055], clear[1025];
int16_t samples[2][512];

bool sameSession() {
  const Agent& a = agents[selected];

  return linked && a.count && !memcmp(target.key, a.rows[a.index].key, 8);
}

bool sameTarget() {
  const Agent& a = agents[selected];

  return sameSession() && !memcmp(target.revision, a.rows[a.index].revision, 8);
}

void closeLink() {
  if (page == Recording) {
    M5Cardputer.Mic.end();
  }

  link.stop();
}

void result(const String& value) {
  closeLink();

  if (page == Probe) {
    verified = value == "ready";
    page = Closed;

    return;
  }

  notice = value;

  if (notice == "delivered" || notice == "queued") {
    body = "";
  }

  page = Result;
}

bool connectMac() {
  link.stop();

  if ((page != Probe && !sameTarget()) || !link.connect(macIP, 8765, 1800)) {
    return false;
  }

  link.setNoDelay(true);
  uint32_t begin = millis();

  while (link.available() < 16 && millis() - begin < 1800) {
    delay(5);
  }

  return link.read(aad, 16) == 16 && memcmp(aad, "ADC1", 4) == 0;
}

bool transmit(int length, uint32_t seq) {
  memcpy(aad + 16, &seq, 4);
  uint16_t size = length + 28;
  memcpy(frame, &size, 2);
  esp_fill_random(frame + 2, 12);
  memcpy(aad + 20, frame + 2, 12);

  if (mbedtls_gcm_crypt_and_tag(&gcm, MBEDTLS_GCM_ENCRYPT, length, frame + 2, 12,
                               aad, 20, clear, frame + 14, 16, frame + 14 + length)) {
    return false;
  }

  return link.write(frame, size + 2) == size_t(size + 2);
}

void sendText() {
  if (!connectMac()) {
    result("Offline or stale - not sent");

    return;
  }

  clear[0] = 1;
  clear[1] = selected;
  memcpy(clear + 2, target.key, 8);
  memcpy(clear + 10, target.revision, 8);
  memcpy(clear + 18, body.c_str(), body.length());

  if (!transmit(18 + body.length(), 0)) {
    result("Unknown - check chat");

    return;
  }

  page = Sending;
  deadline = millis() + 43000;
}

void record() {
  if (!connectMac()) {
    result("Mac unavailable");

    return;
  }

  M5Cardputer.Speaker.end();
  page = Recording;
  drainingAudio = false;
  queued = sentBlocks = 0;

  if (!M5Cardputer.Mic.begin() || !M5Cardputer.Mic.isEnabled()) {
    result("Mic unavailable");

    return;
  }

  deadline = millis() + 30000;
}

void stopRecording() {
  if (!drainingAudio) {
    drainingAudio = true;
    deadline = millis() + 1000;
  }
}

void finishAudio() {
  M5Cardputer.Mic.end();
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

  if (!drainingAudio && (queued >= maxAudioBlocks || int32_t(millis() - deadline) >= 0)) {
    stopRecording();
  }

  if (!link.connected() || !sameTarget()) {
    result("Recording cancelled");

    return;
  }

  if (queued - sentBlocks > int(mic.isRecording())) {
    clear[0] = 2;
    memcpy(clear + 1, samples[sentBlocks % 2], 1024);

    if (!transmit(1025, sentBlocks)) {
      result("Audio interrupted");

      return;
    }

    sentBlocks++;
  }

  // Mic.end() drops pending requests, so wait for both buffers before closing
  if (drainingAudio) {
    if (sentBlocks == queued) {
      finishAudio();
    } else if (int32_t(millis() - deadline) >= 0 && mic.isRecording()) {
      result("Mic timeout");
    }

    return;
  }

  if (queued - sentBlocks < 2) {
    if (!mic.record(samples[queued % 2], 512, 16000)) {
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

  if (page == Recording) {
    streamAudio();

    return;
  }

  if (page != Sending && page != Recognizing && page != Probe) {
    return;
  }

  if (int32_t(millis() - deadline) >= 0 || (!link.available() && !link.connected())) {
    result(page == Sending ? "Unknown - check chat" : "Voice timeout");

    return;
  }

  if (link.available() < 2) {
    return;
  }

  uint16_t size = 0;

  if (link.read((uint8_t*)&size, 2) != 2 || size < 29 || size > 797 ||
      link.readBytes(frame, size) != size) {
    result("Bad reply - check chat");

    return;
  }

  memset(aad + 16, 255, 4);

  if (mbedtls_gcm_auth_decrypt(&gcm, size - 28, frame, 12, aad, 32, frame + size - 16, 16,
                               frame + 12, clear)) {
    result("Bad reply - check chat");

    return;
  }

  clear[size - 28] = 0;

  if (page == Recognizing && clear[0] == 4) {
    link.stop();
    body = (const char*)(clear + 1);
    offset = pageBefore(body.length());
    page = Edit;
  } else {
    result((const char*)clear);
  }
}

void begin(Page next) {
  target = agents[selected].rows[agents[selected].index];
  started = tick;
  numeric = russian = false;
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
    }

    return true;
  }

  if (page != Closed && (back || page == Result)) {
    closeLink();
    page = Closed;
    body = "";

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

  if (page == Review || page == Confirm) {
    if (state.del) {
      page = Edit;
      offset = pageBefore(body.length());
    } else if (single && c == 'r' && sameSession() && !sameTarget()) {
      target = agents[selected].rows[agents[selected].index];
      offset = 0;
      page = Review;
    } else if (page == Review && (c == ';' || c == '.' || state.space)) {
      scrollText(c == ';');
    } else if (single && state.enter && page == Review && sameTarget()) {
      const int next = layoutPage(offset);

      if (next < int(body.length())) {
        offset = next;
      } else if (!selected && body.startsWith("/")) {
        result("Slash unavailable via relay");
      } else {
        page = Confirm;
      }
    } else if (single && c == 'y' && page == Confirm && sameTarget()) {
      sendText();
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
      begin(c == 'k' ? Menu : c == 'e' ? Edit : Review);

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

void draw() {
  const uint16_t color = colors[selected];
  const bool valid = sameTarget();
  text(names[selected], 40, 18, color);
  caption(target.project, 155, 18, 17, 0, color);
  caption(target.title, 120, 30, 37, tick - started, TFT_WHITE);
  String hint = "Esc back";

  if (page == Menu) {
    int first = numeric ? 12 : 0;
    int count = numeric ? 8 : 12;

    for (int i = 0; i < count; i++) {
      int index = first + i, x = 59 + (i % 2) * 120, y = 44 + (i / 2) * 12;
      text(String(char(toupper(macroKeys[index]))), x - 49, y, color);
      caption(shortcuts[selected][index], x + 7, y, 16, tick - started, TFT_WHITE);
    }

    hint = !valid ? "Session changed - Esc" : selected ? "E text  V voice  Esc back" : "SPACE page  E text  V voice  Esc";
  } else if (page == Edit || page == Review || page == Confirm) {
    bool confirm = page == Confirm;
    uint16_t border = confirm ? TFT_RED : color;
    screen.drawRect(3, 42, 234, 73, border);
    text(confirm ? "SEND TO THIS SESSION?" : page == Edit ? (russian ? "EDIT RU" : "EDIT EN") : "REVIEW",
         120, 46, border);

    const int next = layoutPage(offset, true);

    if (!valid && page != Edit) {
      hint = sameSession() ? "Changed: R review again  Esc discard" : "Wait for session  Del edit  Esc discard";
    } else if (page == Edit) {
      hint = "TAB EN/RU  Enter next  Fn+Esc cancel";
    } else if (confirm) {
      hint = "Y send  Del edit  Esc cancel";
    } else {
      hint = next < int(body.length()) ? "Enter more  Esc cancel" : "Enter confirm  Del edit  Esc cancel";
    }
  } else if (page == Recording) {
    text("REC  " + String(sentBlocks * 32 / 1000) + " / 30 s", 120, 67, TFT_RED);
    box(18, 87, sentBlocks * 204 / maxAudioBlocks, 4, TFT_RED);
    hint = "V / Enter stop   Esc discard";
  } else if (page == Result) {
    text(notice, 120, 72, notice == "delivered" ? color : TFT_YELLOW);

    if (body.length() && (notice == "uncertain" || notice == "duplicate" || notice.startsWith("Unknown") ||
                          notice.startsWith("Bad reply"))) {
      text("Check chat before retrying", 120, 90, TFT_YELLOW);
    }

    hint = body.length() ? "Del edit  Esc discard" : "Any key closes - check chat";
  } else {
    text(page == Recognizing ? "Transcribing on Mac..." : "Sending once...", 120, 70, color);
  }

  text(hint, 120, 121, 0xb59c);
}
}
