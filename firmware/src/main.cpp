#include <M5Cardputer.h>
#include <HWCDC.h>
#include <Preferences.h>
#include <WiFi.h>
#include <WiFiUdp.h>
#include <mbedtls/gcm.h>
#include <pair.h>
#include <shortcuts.h>
#include "battery_level.h"

M5Canvas screen(&M5Cardputer.Display);
WiFiUDP udp;
mbedtls_gcm_context gcm;
IPAddress macIP;
uint8_t packet[1444], plain[1416];
uint32_t offeredVersion;
uint32_t received, lastDraw;
bool listening, linked, detail;
int selected, tick;
Preferences layout;
int leftAgent = 1;
const uint16_t colors[] = {0xfccb, 0x67f9};
const char* names[] = {"Claude", "Codex"};
const char* poses[] = {"Working", "Thinking", "Needs input", "Done", "Idle", "Stopped", "Error", "Edited", "Search",
                       "Commit", "Push", "PR / MR", "Post", "Send", "Release", "Commit + Push"};

struct ContextUsage {
  uint8_t code, tokens[3];
  uint16_t limitK;

  int percent() const {
    const int value = code & 127;

    return value <= 100 && used() ? value : -1;
  }

  uint32_t used() const {
    return tokens[0] | (tokens[1] << 8) | (tokens[2] << 16);
  }

  uint16_t color() const {
    const int value = percent();

    return value < 0 ? 0xb59c : value > 80 ? 0xfc30 : value >= 60 ? 0xfecf : 0x77d8;
  }

  String label() const {
    if (percent() < 0) {
      return used() ? shortTokens() : "--";
    }

    return String(code & 128 ? "~" : "") + String(percent()) + "%";
  }

  String shortTokens() const {
    const uint32_t count = used();

    return count < 1000 ? String(count) : String((count + 500) / 1000) + "k";
  }
} __attribute__((packed));

enum class InputMode : uint8_t { Unknown, Direct, Relay, ReadOnly };

struct Row {
  uint8_t key[8], state, pose;
  uint32_t seconds;
  uint8_t revision[8];
  ContextUsage context;
  InputMode inputMode;
  char project[18];
  char title[65];
  bool question;
  uint8_t macPrompt;

  const char* statusLabel(const char* fallback) const {
    if (question) {
      return "Question";
    }

    switch (macPrompt) {
      case 1: return "Mac prompt";
      case 2: return "Mac form";
      case 3: return "Mac browser";
      default: return fallback;
    }
  }
} __attribute__((packed));

constexpr int rowHeader = offsetof(Row, project);
static_assert(rowHeader == 29, "ADQ9 wire header size");

struct Agent {
  Row rows[20];
  int count, index;
  bool unavailable;
  int changed;

  int macCount() const {
    int prompts = 0;

    for (int i = 0; i < count; i++) {
      if (rows[i].macPrompt) {
        prompts++;
      }
    }

    return prompts;
  }

  void load(const uint8_t*& next, int n, int stride, int projectSize) {
    uint8_t key[8];
    memcpy(key, rows[index].key, 8);
    unavailable = n == 255;
    count = unavailable ? 0 : n;

    if (!count) {
      return;
    }

    index = 0;
    const int titleSize = stride - rowHeader - projectSize;

    for (int i = 0; i < count; i++) {
      Row& row = rows[i];
      memcpy(&row, next, rowHeader + projectSize);
      const uint8_t flags = uint8_t(row.inputMode);
      row.question = (flags & 128) != 0;
      row.macPrompt = !row.question && row.state == 2 ? (flags >> 5) & 3 : 0;
      row.inputMode = InputMode(flags & 31);

      if (row.question) {
        row.state = row.pose = 2;
      }

      row.project[projectSize] = 0;
      memcpy(row.title, next + rowHeader + projectSize, titleSize);
      row.title[titleSize] = 0;
      next += stride;

      if (!memcmp(rows[i].key, key, 8)) {
        index = i;
      }
    }

    if (count && memcmp(rows[index].key, key, 8)) {
      changed = tick;
    }
  }
} agents[2];

void box(int x, int y, int w, int h, uint16_t color);
void text(const String& label, int x, int y, uint16_t color);
void caption(const char* value, int x, int y, int limit, int age, uint16_t color);

void drawInputMode(InputMode mode, int x, int y) {
  switch (mode) {
    case InputMode::Direct: text("DIRECT", x, y, 0x77d8); break;
    case InputMode::Relay: text("RELAY", x, y, TFT_YELLOW); break;
    case InputMode::ReadOnly: text("READ ONLY", x, y, 0xb59c); break;
    default: text("--", x, y, 0xb59c);
  }
}

#include "wifi_menu.h"
#include "remote.h"
#include "notification_log.h"
#include "voice_store.h"
#include "sound_files.h"
#include "settings.h"
#include "sound_menu.h"
#include "alerts.h"
#include "codex_visibility.h"

bool loadSessions(const uint8_t* data, int length) {
  if (length < 22 || data[0] != 'A' || data[1] != 'I') {
    return false;
  }

  // Keep the clock and OTA offsets relative to the original ADQA trailer
  length -= 4;
  uint32_t alert;
  memcpy(&alert, data + length, 4);
  const int a = data[2] == 255 ? 0 : data[2];
  const int b = data[3] == 255 ? 0 : data[3];
  const int stride = data[4], projectSize = data[5];
  const int titleSize = stride - rowHeader - projectSize;

  if (a > 20 || b > 20 || projectSize > 17 || titleSize <= 0 || titleSize > 64 ||
      length != 18 + (a + b) * stride) {
    return false;
  }

  const uint8_t* next = data + 6;
  agents[0].load(next, data[2], stride, projectSize);
  CodexVisibility::source.load(next, data[3], stride, projectSize);
  CodexVisibility::apply();
  NoticeLog::syncClock(data + length - 8);
  Alerts::observe(agents, linked);
  memcpy(&offeredVersion, data + length - 12, 4);
  Alerts::approvals.observe(data[length - 2], data[length - 1], alert);

  return true;
}

#include "control.h"
#include "diagnostics.h"

namespace LocalPoll {
constexpr uint32_t interval = 1250, retry = 1800, maxAge = 4600;
struct Probe {
  uint8_t bytes[36] = {'A','D','Q','F'};
  uint32_t sent;
};

// Keep earlier challenges until their replies arrive or a newer reply supersedes them
Probe probes[3];
int pending;
uint32_t last;

void receive() {
  const int size = udp.parsePacket();

  if (!size) {
    return;
  }

  const IPAddress source = udp.remoteIP();
  const int n = udp.read(packet, sizeof(packet));
  udp.flush();

  if (n != size || n < 34 || n > int(sizeof(packet))) {
    return;
  }

  for (int i = 0; i < pending; ++i) {
    const auto& probe = probes[i];

    if (millis() - probe.sent > maxAge ||
        mbedtls_gcm_auth_decrypt(&gcm, n - 28, packet, 12, probe.bytes, sizeof(probe.bytes),
                                packet + n - 16, 16, packet + 12, plain)) {
      continue;
    }

    pending = i;

    if (!Diagnostics::accept(plain, n - 28, millis(), probe.sent)) {
      return;
    }

    Diagnostics::localIssue = nullptr;
    macIP = source;

    if (!linked || Remote::active) {
      Serial.println("DECK local");
    }

    Remote::enable(false);
    linked = true;

    return;
  }
}

void sendStatus(uint32_t now) {
  const uint32_t wait = !pending ? interval : linked && Remote::active ? maxAge : retry;

  if (now - last < wait) {
    return;
  }

  last = now;
  // Try the last known address again if discovery also missed a reply
  const bool direct = linked && !Remote::active && (pending == 2 || (!pending && !Diagnostics::localIssue));
  const IPAddress target = direct ? macIP : WiFi.broadcastIP();
  Probe probe;
  probe.sent = now;
  auto& request = probe.bytes;
  esp_fill_random(request + 4, 12);

  const uint32_t receipt = approvalStatus();

  if (mbedtls_gcm_crypt_and_tag(&gcm, MBEDTLS_GCM_ENCRYPT, 4, request + 4, 12,
                               request, 4, reinterpret_cast<const uint8_t*>(&receipt), request + 16, 16, request + 20) ||
      !udp.beginPacket(target, 8765) || udp.write(request, sizeof(request)) != sizeof(request) ||
      !udp.endPacket()) {
    Diagnostics::localIssue = "UDP send failed";
    udp.stop();
    listening = false;
    pending = 0;

    return;
  }

  if (pending) {
    Diagnostics::localIssue = "No UDP reply";
  }

  pending = min(pending + 1, 3);

  for (int i = pending - 1; i > 0; --i) {
    probes[i] = probes[i - 1];
  }

  probes[0] = probe;
}
}

void pollMac() {
  const uint32_t now = millis();
  static uint32_t localSince;
  static IPAddress bound;
  const bool wifi = WiFi.isConnected();
  const IPAddress address = wifi ? WiFi.localIP() : IPAddress();

  if (!wifi || !(bound == address)) {
    Remote::enable(false);
    linked = false;
    LocalPoll::pending = 0;
    LocalPoll::last = now - LocalPoll::interval;
    localSince = now;
    bound = address;
    Diagnostics::badFrame = false;
    Diagnostics::localIssue = nullptr;

    if (listening) {
      udp.stop();
      listening = false;
    }

    if (!wifi) {
      return;
    }
  }

  if (!listening && now - LocalPoll::last >= LocalPoll::interval) {
    listening = udp.begin(8766);

    if (!listening) {
      LocalPoll::last = now;
      Diagnostics::localIssue = "UDP bind failed";
    }
  }

  if (listening) {
    LocalPoll::receive();
  }

  if ((!linked || Remote::active) && now - localSince >= 2500) {
    Remote::enable(true);
    static Remote::Snapshot snapshot;

    if (Remote::take(snapshot) &&
        Diagnostics::accept(snapshot.data, snapshot.size, snapshot.at, snapshot.started)) {
      if (!linked) {
        Serial.println("DECK remote");
      }

      Remote::active = linked = true;
    }
  }

  // Check for queued replies before declaring a timeout after a busy frame
  if (linked && millis() - received > 6500) {
    linked = false;
    Serial.println("DECK offline");
  }

  if (listening) {
    LocalPoll::sendStatus(millis());
  }
}

#include "inbox.h"
#include "session_picker.h"
#include "notification_view.h"
void draw();
#include "ota.h"
#include "git.h"
#include "offline_view.h"
#include "voice_outbox.h"
#include "storage_view.h"
#include "approval_view.h"
#include "question_view.h"

bool Inbox::otherTransferBusy() {
  return GitMonitor::transfer.busy.load() || VoiceSync::transfer.busy.load();
}

bool Ota::idle() {
  return Reviews::page == Reviews::Closed && !Reviews::job.busy.load() &&
         Questions::page == Questions::Closed && !Questions::job.busy.load() && !Questions::probe.busy.load() &&
         Control::page == Control::Closed && Inbox::page == Inbox::Closed && !Inbox::transfer.busy.load() &&
         !Inbox::otherTransferBusy() && !Offline::fetching && Offline::page == Offline::Closed &&
         Outbox::task == Outbox::None && Outbox::page == Outbox::Closed && !GitMonitor::active &&
         WifiMenu::page == WifiMenu::Closed && !SessionPicker::active && !Settings::active &&
         !Storage::active && !NoticeView::active && !Diagnostics::active;
}

void keyboard() {
  auto& keys = M5Cardputer.Keyboard;

  static int previous;
  int count = keys.isPressed();
  bool pressed = count > previous;
  previous = count;

  if (Settings::consume(count) || !pressed) {
    return;
  }

  auto state = keys.keysState();

  if (Questions::page != Questions::Closed) {
    Questions::key(keys, state);

    return;
  }

  if (Reviews::page != Reviews::Closed) {
    Reviews::key(keys, state);

    return;
  }

  if (Outbox::page != Outbox::Closed) {
    Outbox::key(keys, state);

    return;
  }

  if (Offline::page != Offline::Closed) {
    Offline::key(keys, state);

    return;
  }

  if (Storage::active && !(count == 2 && state.fn && (keys.isKeyPressed('a') || keys.isKeyPressed('q')))) {
    Storage::key(keys, state);

    return;
  }

  if (NoticeView::active) {
    if (NoticeView::diagnostics && count == 1 && keys.isKeyPressed('m')) {
      NoticeView::active = false;
      Storage::open();
    } else {
      NoticeView::key(keys, state);
    }

    return;
  }

  if (Settings::active) {
    if (SoundMenu::active) {
      SoundMenu::key(keys, state);
    } else if (count == 1 && keys.isKeyPressed('s')) {
      SoundMenu::open();
    } else {
      Settings::key(keys, state);
    }

    return;
  }

  if (Ota::page != Ota::Closed) {
    Ota::key(keys.isKeyPressed('`'), keys.isPressed() == 1 && state.enter);

    return;
  }

  if (WifiMenu::page != WifiMenu::Closed) {
    char c = state.word.empty() ? 0 : state.word.back();
    WifiMenu::key(state, state.fn && keys.isKeyPressed('`') ? '`' : c);

    return;
  }

  if (SessionPicker::active) {
    SessionPicker::key(keys, state);

    return;
  }

  if (Diagnostics::active) {
    if (count == 1 && (keys.isKeyPressed('h') || keys.isKeyPressed('`') || state.del)) {
      Diagnostics::active = false;
    } else if (count == 1 && keys.isKeyPressed('w')) {
      Diagnostics::active = false;
      WifiMenu::scan();
    }

    return;
  }

  Agent& agent = agents[selected];

  if (Inbox::page != Inbox::Closed && Control::page == Control::Closed) {
    Inbox::key(keys, state);

    return;
  }

  if (count == 2 && state.fn && keys.isKeyPressed('m') && Control::page == Control::Closed) {
    GitMonitor::active = false;
    Storage::open();

    return;
  }

  if (count == 2 && state.fn && keys.isKeyPressed('q') && Control::page == Control::Closed) {
    GitMonitor::active = false;
    Questions::open();

    return;
  }

  if (count == 2 && state.fn && keys.isKeyPressed('a') && Control::page == Control::Closed) {
    GitMonitor::active = false;
    Reviews::open();

    return;
  }

  if (count == 1 && keys.isKeyPressed('h') && (Control::page == Control::Closed || Control::page == Control::Probe)) {
    Diagnostics::active = true;

    return;
  }

  if (count == 1 && Control::page == Control::Closed &&
      (keys.isKeyPressed('r') || (!linked && keys.isKeyPressed('v')))) {
    GitMonitor::active = false;
    Outbox::open(keys.isKeyPressed('v'));

    return;
  }

  if (Control::key(keys, state)) {
    return;
  }

  if (count == 1 && (keys.isKeyPressed('q') || (!linked && state.enter))) {
    GitMonitor::active = false;
    Offline::open();
  } else if (count == 1 && keys.isKeyPressed('j')) {
    NoticeView::open();
  } else if (count == 1 && keys.isKeyPressed('f')) {
    GitMonitor::active = !GitMonitor::active;
  } else if (count == 1 && keys.isKeyPressed('o')) {
    Settings::open();
  } else if (count == 1 && keys.isKeyPressed('z')) {
    Settings::sleepNow();
  } else if (keys.isPressed() == 1 && keys.isKeyPressed('l')) {
    SessionPicker::open();
  } else if (keys.isPressed() == 1 && keys.isKeyPressed('i')) {
    detail = GitMonitor::active || !detail;
    GitMonitor::active = false;
    agent.changed = tick;
  } else if (keys.isPressed() == 1 && keys.isKeyPressed('u')) {
    GitMonitor::active = false;
    Ota::open();
  } else if (state.tab && keys.isPressed() == 1) {
    leftAgent = 1 - leftAgent;
    layout.putBool("codexLeft", leftAgent == 1);
    detail = false;
    GitMonitor::active = false;
  } else if (keys.isKeyPressed('w')) {
    WifiMenu::scan();
  } else if (keys.isKeyPressed('1') || keys.isKeyPressed('2')) {
    selected = keys.isKeyPressed('1') ? leftAgent : 1 - leftAgent;
  } else if (keys.isKeyPressed(',') || keys.isKeyPressed('/')) {
    selected ^= 1;
  } else if (count == 1 && state.enter) {
    GitMonitor::active = false;
    Inbox::open();
  } else if (state.del || keys.isKeyPressed('`')) {
    if (GitMonitor::active) {
      GitMonitor::active = false;
    } else {
      detail = false;
    }
  } else if (agent.count && (state.space || keys.isKeyPressed('.') || keys.isKeyPressed(';'))) {
    int delta = keys.isKeyPressed(';') ? -1 : 1;
    agent.index = (agent.index + delta + agent.count) % agent.count;
    agent.changed = tick;
  }
}

const char* faces[2][12] = {
  {
    ".xx..........xx.",
    ".xxx........xxx.",
    ".xppxxxxxxxxppx.",
    ".xppxxsxsxxxppx.",
    ".xxxxxxxxxxxxxx.",
    "xxxxxxxxxxxxxxxx",
    "xxxddxxxxxxddxxx",
    "xxxddxxxxxxddxxx",
    "xppxxxwwwwxxxppx",
    "xxxxxwwddwwxxxxx",
    ".xxxxwwwwwwxxxx.",
    "..ssssssssssss.."
  },
  {
    ".......ww.......",
    ".......xx.......",
    ".......ss.......",
    "..xxxxxxxxxxxx..",
    ".xwwwwwwwwwwwwx.",
    ".xxddddddddddxx.",
    "sxxddxxddxxddxxs",
    "sxxddxxddxxddxxs",
    "sxxddddddddddxxs",
    ".xxddddddddddxx.",
    ".xxxxxxxxxxxxxx.",
    "..ssssssssssss.."
  }
};

void box(int x, int y, int w, int h, uint16_t color) {
  screen.fillRect(x, y, w, h, color);
}

void text(const String& label, int x, int y, uint16_t color = TFT_WHITE) {
  screen.setTextColor(color);
  screen.drawCenterString(label, x, y);
}

// Russian capitals А..Я, one five-bit mask per scanline
const uint8_t letters[32][7] = {
  {14,17,17,31,17,17,17}, {31,16,16,30,17,17,30}, {30,17,17,30,17,17,30}, {31,16,16,16,16,16,16},
  {6,10,10,10,10,31,17}, {31,16,16,30,16,16,31}, {21,21,21,14,21,21,21}, {14,17,1,6,1,17,14},
  {17,17,19,21,25,17,17}, {10,4,17,19,21,25,17}, {17,18,20,24,20,18,17}, {7,9,9,9,9,9,17},
  {17,27,21,21,17,17,17}, {17,17,17,31,17,17,17}, {14,17,17,17,17,17,14}, {31,17,17,17,17,17,17},
  {30,17,17,30,16,16,16}, {14,17,16,16,16,17,14}, {31,4,4,4,4,4,4}, {17,17,17,15,1,17,14},
  {4,14,21,21,21,14,4}, {17,17,10,4,10,17,17}, {18,18,18,18,18,31,1}, {17,17,17,15,1,1,1},
  {21,21,21,21,21,21,31}, {21,21,21,21,21,31,1}, {24,8,8,14,9,9,14}, {17,17,17,29,21,21,29},
  {16,16,16,30,17,17,30}, {14,17,1,7,1,17,14}, {18,21,21,29,21,21,18}, {15,17,17,15,5,9,17}
};

void caption(const char* value, int x, int y, int limit, int age, uint16_t color) {
  int length = strlen(value);
  int overflow = max(0, length - limit);
  int start = constrain(age % (overflow + 18) - 9, 0, overflow);
  int width = min(length, limit);
  x -= width * 3;
  screen.setTextColor(color);

  for (int i = 0; i < width; i++, x += 6) {
    uint8_t code = value[start + i];

    if (code == 192 || code == 193) {
      code = 133;
      screen.drawPixel(x+1, y-1, color);
      screen.drawPixel(x+3, y-1, color);
    }

    if (code >= 128 && code <= 191) {
      for (int line = 0; line < 7; line++) {
        for (int col = 0; col < 5; col++) {
          if (letters[code % 32][line] & (16 >> col)) {
            screen.drawPixel(x + col, y + line, color);
          }
        }
      }
    } else {
      screen.drawChar(code, x, y);
    }
  }
}

const char* badges[] = {
  "..44444...4445444.444454444555555555344454443344454443344454443333333333.........",
  "....3.......333......111.....11211....11211....11111...3311133..3.555.3.....4....",
  ".22..333.2..2.3.3..22..333..2....3...2..333...2.33.....223.....2..2......22......",
  "......3.......33.....1133...111133..2111133...111133....33.33....33..3.....3.....",
  ".........111111111211111112121111121112111211111222111121111121222222222.........",
  "..2...55.222..155..222115....1111.....11112...5511222..55..2222......22.........."
};

void operationBadge(int pose, int x, int phase) {
  int kind = pose == 15 ? (phase < 6 ? 9 : 10) : pose;
  const uint16_t ink[] = {0, 0xff9a, 0x673f, 0xfb0d, 0xe4aa, 0xfeec};
  int rise = kind == 10 ? phase : abs(6 - phase);
  int left = x + 15 + (kind == 13 ? phase : 0);
  int top = 51 - rise;
  const char* sprite = badges[kind - 9];

  for (int i = 0; i < 81; i++) {
    if (sprite[i] != '.') {
      box(left + i % 9 * 2, top + i / 9 * 2, 2, 2, ink[sprite[i] - '0']);
    }
  }

  if (kind == 10) {
    box(left + 8, top + 17, 2, 2 + phase % 4, 0xfc8b);
  } else if (phase % 6 < 4) {
    box(left + 17, top - 2, 6, 2, 0xfeec);
    box(left + 19, top - 4, 2, 6, 0xfeec);
  }
}

void character(int i, int x, int pose) {
  int phase = (tick + 3 * i) % 12;
  int y = 46 + (pose == 4 ? 5 : pose == 3 && phase < 3 ? -5 : phase < 6 ? 0 : -2);
  uint16_t c = colors[i];
  uint16_t dark = i ? 0x24f3 : 0xcaa7;
  box(x-26,80,52,3,0x1085);
  box(x-13,65,26,12,dark);

  for (int j = 0; j < 12; j++) {
    for (int k = 0; k < 16; k++) {
      char pixel = faces[i][j][k];

      if (pixel == '.') {
        continue;
      }

      if (j == 6 && k > 2 && k < 13 && (phase == 11 || pose == 4)) {
        pixel = i ? 'd' : 'x';
      }

      uint16_t ink = pixel == 'x' ? c : pixel == 's' ? dark : pixel == 'd' ? 0x10a6 :
                     pixel == 'p' ? 0xfb2c : 0xff99;
      box(x-16+k*2,y+j*2,2,2,ink);
    }
  }

  for (int side : {-1,1}) {
    int hand = pose == 0 && (phase%2 ? 1 : -1) == side ? 68 : 72;

    if (pose >= 9 && side > 0) {
      hand = 67 - abs(6 - phase);
    } else if (pose == 1 && side < 0) {
      hand = y + 6 + phase%4;
    } else if (pose == 3 || pose == 5) {
      hand = y + (pose == 3 ? 10 : 16);
    }

    box(x+side*(pose == 3 || pose == 5 ? 21 : 16)-3, hand, 6, 5, c);
  }

  if (pose >= 9) {
    operationBadge(pose, detail ? x - 6 : x, phase);
  } else if (pose == 7) {
    box(x+16,69,11,2,TFT_WHITE);

    for (int j = 0; j < 6; j++) {
      box(x+16+phase%5+j*2,66-j*2,4,4,j == 5 ? 0xfb2c : j ? TFT_YELLOW : TFT_WHITE);
    }
  } else if (pose == 8) {
    int lens = x+11+abs(phase-6);
    box(lens,52,12,12,TFT_WHITE);
    box(lens+2,54,8,8,0x4394);
    box(lens+10,63,4,4,TFT_WHITE);
    box(lens+13,66,4,4,TFT_WHITE);
  } else if (pose == 3) {
    screen.drawLine(x+20,y+5,x+23,y+8,c);
    screen.drawLine(x+23,y+8,x+29,y,c);
  } else {
    const char* marks[] = {"","...","?","","zZ","II","!"};
    text(pose == 1 ? String("...").substring(0,1+phase/4) : String(marks[pose]),x+24,y,
         pose == 6 ? TFT_RED : pose == 2 ? TFT_YELLOW : c);
  }

  box(x-13,68,26,12,0x9cf9);
  box(x-12,69,24,11,0x424d);
  box(x-16,80,32,2,0xbd1c);
  text(">_",x,71);
}


// Track the selected chat by key so a change of selection never looks like compaction
struct ContextBar {
  uint8_t key[8] = {};
  int previous = -1, from = -1;
  uint32_t start = 0;

  void draw(const Row& row, bool valid, int x) {
    const ContextUsage usage = valid ? row.context : ContextUsage{};
    const int percent = usage.percent();
    const uint32_t now = millis();

    if (!valid || memcmp(key, row.key, sizeof(key))) {
      memcpy(key, row.key, sizeof(key));
      previous = from = -1;
    }

    if (percent >= 0) {
      if (previous >= percent + 10) {
        from = previous;
        start = now;
      }

      previous = percent;
    }

    const uint32_t elapsed = now - start;
    int fill = max(0, percent);

    if (from > percent && percent >= 0 && elapsed < 900) {
      fill += (from - percent) * int(900 - elapsed) / 900;
    } else {
      from = -1;
    }

    const auto ink = usage.color();
    box(x - 51, 28, 102, 11, 0x10c7);

    for (int i = 0; i < 10; i++) {
      const int left = x - 46 + i * 6;
      const int width = constrain((fill - 10 * i + 1) / 2, 0, 5);
      box(left, 31, 5, 5, 0x424d);

      if (width) {
        box(left, 31, width, 5, ink);
      }
    }

    const String label = usage.label();
    text(label, x + 46 - int(label.length()) * 3, 30, ink);
  }
} contextBars[2];

void drawBattery(const BatteryLevel& battery) {
  if (battery.usbActive()) {
    box(195, 3, 2, 3, TFT_YELLOW);
    box(199, 3, 2, 3, TFT_YELLOW);
    box(194, 6, 8, 3, TFT_YELLOW);
    box(195, 9, 6, 1, TFT_YELLOW);
    box(197, 10, 2, 3, TFT_YELLOW);
  }

  if (battery.rising()) {
    screen.fillTriangle(207, 3, 204, 7, 210, 7, TFT_GREEN);
    box(206, 8, 3, 4, TFT_GREEN);
  }

  text(battery.value() < 0 ? String("--%") : String(battery.value()) + "%", 225, 4, colors[1]);
}

void draw() {
  screen.fillScreen(0x1085);
  const auto muted = 0xb59c;
  text("AGENT DECK",39,4);
  const char* status = !WiFi.isConnected() ? "NO WIFI" : !linked ? "FIND MAC" : Remote::active ? "REMOTE" : "LOCAL";
  text(status, 121, 4, !linked ? TFT_YELLOW : Remote::active ? 0x67df : colors[1]);
  static BatteryLevel battery;
  const uint32_t now = millis();

  if (battery.due(now)) {
    battery.sample(now, M5Cardputer.Power.getBatteryLevel(), HWCDC::isPlugged());
  }

  drawBattery(battery);

  if (linked) {
    const int waiting = Inbox::waiting();
    text(String("WAIT ") + waiting, 170, 4, waiting ? TFT_YELLOW : muted);
  }

  if (Questions::page != Questions::Closed) {
    Questions::draw();
  } else if (Reviews::page != Reviews::Closed) {
    Reviews::draw();
  } else if (Outbox::page != Outbox::Closed) {
    Outbox::draw();
  } else if (Offline::page != Offline::Closed) {
    Offline::draw();
  } else if (Storage::active) {
    Storage::draw();
  } else if (NoticeView::active) {
    NoticeView::draw();
  } else if (SoundMenu::active) {
    SoundMenu::draw();
  } else if (Settings::active) {
    Settings::draw();
  } else if (Ota::page != Ota::Closed) {
    Ota::render();
  } else if (WifiMenu::page != WifiMenu::Closed) {
    WifiMenu::draw();
  } else if (Control::page != Control::Closed && Control::page != Control::Probe) {
    Control::draw();
  } else if (Inbox::page != Inbox::Closed) {
    Inbox::draw();
  } else if (SessionPicker::active) {
    SessionPicker::draw();
  } else if (Diagnostics::active) {
    Diagnostics::draw();
  } else if (GitMonitor::active) {
    GitMonitor::draw();
  } else {
    Settings::indicator();

    for (int y = 16; y < 85; y++) {
      int t = y-16;
      box(0,y,240,1,screen.color565(25+t*3,25+t,65+t));
    }

    for (int i = 1; i < 44; i++) {
      box(i*53%240,19+i*i%41,1,1,(i+tick)%8 ? muted : TFT_WHITE);
    }

    for (int i = 0; i < 24; i++) {
      int y = 54+i*17%26;
      box(i*10,y,11,86-y,0x292a);

      for (int j = y+3; j < 85; j += 6) {
        box(i*10+3,j,2,2,j%4 ? 0x7313 : 0xfdb0);
      }
    }

    box(0,85,240,2,0x7b53);

    for (int i = 0; i < 2; i++) {
      if (detail && i != selected) {
        continue;
      }

      const Agent& a = agents[i];
      const Row& row = a.rows[a.index];
      int x = detail ? 36 : (i == leftAgent ? 60 : 180);
      bool valid = linked && a.count && row.pose < sizeof(poses) / sizeof(poses[0]);
      int pose = valid ? row.pose : 4;
      const bool showMode = valid && i == Alerts::Claude;
      const int shift = showMode && !detail ? (row.inputMode == InputMode::ReadOnly ? 30 : 21) : 0;
      text(names[i], x - shift, detail ? 23 : 18, colors[i]);

      if (showMode && !detail) {
        drawInputMode(row.inputMode, x + 21, 18);
      }

      if (!detail) {
        contextBars[i].draw(row, valid, x);
      }

      character(i,x,pose);
      const char* label = !linked ? "Offline" : a.unavailable ? "Unavailable" :
        valid ? row.statusLabel(poses[pose]) : "No session";
      text(label,detail ? 120 : x,valid && !detail ? 102 : 93,
           pose == 2 || pose == 5 ? TFT_YELLOW : pose == 6 ? 0xfbae : TFT_WHITE);

      if (detail) {
        box(70,21,165,61,0x10c7);
        caption(valid ? row.title : "-",152,26,26,tick-a.changed,colors[i]);

        if (valid) {
          char line[36];
          snprintf(line,sizeof(line),"%d/%d   %02lu:%02lu:%02lu",a.index+1,a.count,
                   row.seconds/3600,row.seconds/60%60,row.seconds%60);
          caption(row.project,152,40,26,0,muted);
          text(line,152,54);
          text(row.state <= 8 ? poses[row.state] : "-", showMode ? 119 : 152, 68, muted);

          if (showMode) {
            drawInputMode(row.inputMode, 200, 68);
          }

          const auto& usage = row.context;
          String info = "CTX ";

          if (usage.percent() >= 0) {
            info += usage.label() + "   ";
          }

          info += usage.used() ? String(usage.used()) + " tokens" : String("--");

          if (usage.limitK) {
            info += String(" / ") + String(usage.limitK) + "k";
          }

          text(info, 120, 103, usage.color());
        }
      } else {
        if (valid) {
          caption(row.title,x,90,19,tick-a.changed,colors[i]);
        }

        if (i == selected) {
          box(x-45,111,90,2,colors[i]);
          const int marker = x - 30 - min(shift, 25);
          screen.fillTriangle(marker, 18, marker, 25, marker + 4, 21, colors[i]);
        }
      }
    }

    box(0,113,240,22,0x2148);

    const int questions = linked ? Questions::count() : 0;
    const int approvals = linked && Alerts::approvals.count <= 16 ? Alerts::approvals.count : 0;
    const int mac = linked ? agents[Alerts::Claude].macCount() : 0;

    if (mac) {
      String hint = String("L Check Mac ") + mac;

      if (questions) {
        hint += String("   Fn+Q ") + questions;
      }

      if (approvals) {
        hint += String("   Fn+A ") + approvals;
      }

      text(hint, 120, 120, TFT_YELLOW);
    } else if (questions) {
      String hint = String("Fn+Q Questions ") + questions;

      if (approvals) {
        hint += String("   Fn+A Approvals ") + approvals;
      }

      text(hint, 120, 120, TFT_YELLOW);
    } else if (approvals) {
      text(String("Fn+A   Approvals   ") + approvals, 120, 120, TFT_YELLOW);
    } else if (Ota::available()) {
      text("U  UPDATE AVAILABLE", 120, 120, TFT_YELLOW);
    } else if (!detail && Outbox::count()) {
      text(String("R voice ") + Outbox::count() + (linked ? "   Enter chat  L list  Q SD" : "  V record  Q cache  W Wi-Fi"),
        120, 120, TFT_YELLOW);
    } else {
      text(!WiFi.isConnected() ? "W Wi-Fi  Q cache  V record  R queue" : !linked ? Remote::hint() :
         detail ? "Enter chat  F Git  L list  Esc back" : "Enter chat I info L list J Q Fn+M SD",120,120,muted);
    }
  }

  screen.pushSprite(0,0);
  tick++;
}

void setup() {
  auto config = M5.config();
  M5Cardputer.begin(config, true);
  Serial.begin(115200);
  Serial.println(otaTag);
  Ota::storageReady = layout.begin("agentdeck", false);
  CodexVisibility::begin();
  Offline::enabled = layout.getBool(Offline::preference, false);
  NoticeLog::begin();
  leftAgent = layout.getBool("codexLeft", true) ? 1 : 0;
  selected = leftAgent;
  Settings::begin();
  Settings::wake();
  Settings::update(false, Alerts::updates);
  screen.setColorDepth(8);
  screen.createSprite(240,135);
  screen.setFont(&fonts::Font0);
  mbedtls_gcm_init(&gcm);
  mbedtls_gcm_setkey(&gcm, MBEDTLS_CIPHER_ID_AES, pairKey, 256);
  WifiMenu::begin();
}

void loop() {
  M5Cardputer.update();
  keyboard();
  WifiMenu::update();
  pollMac();

  // Esc can close history or the reconnecting form before its read starts
  const bool cancelled = (Inbox::waitingRead == &Inbox::transfer && !Inbox::loading) ||
                         (Inbox::waitingRead == &Questions::probe && !Questions::checking);
  Inbox::serviceRead(cancelled);
  Inbox::update();
  GitMonitor::update();
  Reviews::update();
  Questions::update();
  const bool reviewing = Reviews::page != Reviews::Closed || Reviews::job.busy.load() ||
                         Questions::page != Questions::Closed || Questions::job.busy.load() ||
                         Questions::probe.busy.load();
  const bool available = !reviewing && Control::page == Control::Closed && Inbox::page == Inbox::Closed &&
    WifiMenu::page == WifiMenu::Closed && Ota::page == Ota::Closed && !GitMonitor::active;
  Outbox::update(available && !Offline::fetching && !Inbox::transfer.busy.load() &&
    !GitMonitor::transfer.busy.load());
  Offline::update(available && Outbox::task == Outbox::None && Outbox::page == Outbox::Closed);

  if (!reviewing && Outbox::page == Outbox::Closed && Ota::page == Ota::Closed && !SessionPicker::active && !Settings::active &&
      (Inbox::page == Inbox::Closed || Control::page != Control::Closed)) {
    Control::update();
  }

  Alerts::update(linked, Control::page == Control::Recording || Ota::page != Ota::Closed);
  const bool busy = Questions::page == Questions::Loading || Reviews::page == Reviews::Loading ||
                    Control::page == Control::Recording || Control::page == Control::Recognizing ||
                    Control::page == Control::Sending || WifiMenu::page == WifiMenu::Joining ||
                    Ota::page != Ota::Closed;
  Settings::update(busy, Alerts::updates);
  const uint32_t frameMs = Control::page == Control::Recording ? 64 : 160;

  if (!tick || (!Settings::dark && millis() - lastDraw >= frameMs)) {
    lastDraw = millis();
    draw();
  }

  Ota::update();

  if (SoundLibrary::installPack && Ota::health.phase == Ota::BootHealth::Passed &&
      SoundPack::poll() && SoundMenu::active) {
    SoundMenu::refresh();
  }

  static uint32_t reported;

  if (millis() - reported > 4000) {
    reported = millis();
    Serial.printf("DECK wifi=%d live=%d control=%d mic=%d rows=%d,%d named=%d,%d heap=%u\n",
                  WiFi.isConnected(), linked, Control::verified, M5Cardputer.Mic.isEnabled(),
                  agents[0].count,agents[1].count,!!agents[0].rows[agents[0].index].title[0],
                  !!agents[1].rows[agents[1].index].title[0],ESP.getFreeHeap());
  }

  delay(8);
}
