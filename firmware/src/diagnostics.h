#pragma once

namespace Diagnostics {
bool active, seen, badFrame;
const char* localIssue;
uint32_t elapsed;

bool accept(const uint8_t* data, int size, uint32_t at, uint32_t started) {
  badFrame = !loadSessions(data, size);

  if (badFrame) {
    return false;
  }

  seen = true;
  received = at;
  elapsed = at - started;

  return true;
}

constexpr uint16_t green = 0x67f9, blue = 0x8e3f, muted = 0xb59c, red = 0xfbae;

struct Status {
  const char* label;
  uint16_t color;
  const char* hint;
};

Status funnel(bool wifi) {
  using Remote::Phase;

  if (!funnelHost[0]) {
    return {"Not configured", muted, "Local Wi-Fi only"};
  }

  if (!wifi || (linked && !Remote::active)) {
    return {"Standby", muted, ""};
  }

  if (Remote::startFailed) {
    return {"Cannot start", red, "Restart ADV"};
  }

  const auto id = Remote::wanted.load();

  if (!id) {
    return {"Standby", muted, "Looking for Mac"};
  }

  if (time(nullptr) < Remote::clockFloor) {
    return {"Syncing clock", TFT_YELLOW, "Waiting for NTP"};
  }

  const auto phase = Remote::reporting.load() == id ? Remote::phase.load() : Phase::Starting;

  switch (phase) {
    case Phase::ConnectFailed: return {"Connect failed", red, "Check network / Funnel"};
    case Phase::HandshakeFailed: return {"No Bridge hello", red, "Check Mac service"};
    case Phase::SendFailed: return {"Send failed", red, "Retrying"};
    case Phase::NoReply: return {"No valid reply", red, "Check Bridge / pairing"};
    case Phase::Connecting: return {"Connecting", blue, "Opening Funnel"};
    case Phase::Handshake: return {"Handshake", blue, "Waiting for Bridge"};
    case Phase::Waiting: return {"Waiting", blue, "Waiting for status"};
    case Phase::Ready: return {"Connected", green, "Receiving via Funnel"};
    default: return {"Starting", blue, "Starting Funnel"};
  }
}

String age(uint32_t now) {
  if (!seen) {
    return "Never";
  }

  const uint32_t seconds = (now - received) / 1000;

  if (seconds < 60) {
    return String(seconds) + " s ago";
  }

  if (seconds < 3600) {
    return String(seconds / 60) + " min ago";
  }

  return String(seconds / 3600) + " h ago";
}

void line(int row, const char* name, const String& value, uint16_t color) {
  const int y = 20 + row * 14;
  text(name, 9 + strlen(name) * 3, y, muted);
  text(value, 231 - value.length() * 3, y, color);
}

void draw() {
  const bool wifi = WiFi.isConnected();
  const bool online = wifi && linked;
  const auto path = funnel(wifi);
  const bool remote = online && Remote::active;
  const auto route = !wifi ? "NO WI-FI" : !online ? "FIND MAC" : remote ? "REMOTE" : "LOCAL";
  const auto color = online ? green : wifi ? TFT_YELLOW : red;
  box(0, 0, 240, 18, 0x2148);
  text("CONNECTION", 39, 5, TFT_WHITE);
  box(157, 7, 4, 4, color);
  text(route, 199, 5, color);

  if (wifi) {
    const int rssi = WiFi.RSSI();

    for (int i = 0; i < 4; i++) {
      box(120 + i * 6, 29 - i * 2, 4, 2 + i * 2, rssi < 0 && rssi >= -90 + i * 12 ? green : 0x426b);
    }

    line(0, "Wi-Fi", rssi < 0 ? String(rssi) + " dBm" : "Connected", rssi < -75 ? TFT_YELLOW : green);
  } else {
    line(0, "Wi-Fi", WifiMenu::attempting ? "Joining" : "Disconnected", TFT_YELLOW);
  }

  line(1, "Funnel", path.label, path.color);
  const bool partial = online && (agents[0].unavailable || agents[1].unavailable);
  const char* bridge = !wifi ? "--" : badFrame ? "Bad format" : !online ? (seen ? "Stale" : "Waiting") :
                       !partial ? "Online" : agents[0].unavailable && agents[1].unavailable ? "Agents unavailable" :
                       agents[0].unavailable ? "Claude unavailable" : "Codex unavailable";
  line(2, "Bridge", bridge, badFrame || partial ? TFT_YELLOW : online ? green : muted);
  const bool checking = Control::page == Control::Probe || (!remote && !Control::probed);
  const bool controlOk = remote || Control::verified;
  const char* probe = !online ? "--" : checking ? "Checking" : remote ? "Via Funnel" : controlOk ? "Passed" : "Failed";
  line(3, "Control test", probe, !online || checking ? muted : controlOk ? green : red);
  const bool measured = online && !badFrame;
  line(4, "Response", measured ? String(elapsed) + " ms" : "--", measured ? blue : muted);
  line(5, "Last reply", age(millis()), online ? TFT_WHITE : muted);
  const uint32_t freeBytes = ESP.getFreeHeap();
  const uint32_t largest = ESP.getMaxAllocHeap();
  line(6, "Heap free / max", String(freeBytes / 1024) + " / " + String(largest / 1024) + " KiB", blue);

  const char* hint = !wifi ? "W Wi-Fi setup" : badFrame ? "Check Bridge version" :
                     !remote && localIssue ? localIssue : !online ? path.hint :
                     !checking && !controlOk ? "Check Mac service" :
                     partial ? "Check agents on Mac" : remote ? path.hint : "Direct link";
  box(0, 116, 240, 19, 0x2148);
  text(String(hint) + "    Esc back", 120, 122, muted);
}
}
