#pragma once

#include <esp_wifi.h>
#include <vector>
#include <algorithm>

namespace WifiMenu {
enum Page { Closed, Scanning, List, Manual, Password, Open, Joining, Failed, Forget, Notice };
Page page = Closed;

struct Profile {
  char name[33];
  char secret[65];
};

struct Network {
  String name;
  int signal;
  bool open;
};

constexpr int capacity = 5;
Profile profiles[capacity] = {};
Preferences store;
std::vector<Network> networks;
String name, secret, notice, legacy;
int cursor, nextProfile;
uint32_t started, lastAttempt;
bool attempting, savedOnly, scanPending, manual, connecting;
bool ramOnly;
int scrollStart;

int count() {
  int n = 0;

  while (n < capacity && profiles[n].name[0]) {
    n++;
  }

  return n;
}

int findProfile(const String& ssid) {
  for (int i = 0; i < count(); i++) {
    if (ssid == profiles[i].name) {
      return i;
    }
  }

  return -1;
}

bool changeProfiles(bool remove) {
  Profile updated[capacity] = {};
  int n = 0;

  if (!remove) {
    name.toCharArray(updated[0].name, sizeof(updated[0].name));
    secret.toCharArray(updated[0].secret, sizeof(updated[0].secret));
    n++;
  }

  for (int i = 0; i < count(); i++) {
    if (name != profiles[i].name) {
      if (n == capacity) {
        return false;
      }

      updated[n++] = profiles[i];
    }
  }

  if (store.putBytes("profiles", updated, sizeof(updated)) != sizeof(updated)) {
    return false;
  }

  memcpy(profiles, updated, sizeof(updated));
  nextProfile = 0;

  return true;
}

void begin() {
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(false);
  wifi_config_t config = {};
  esp_wifi_get_config(WIFI_IF_STA, &config);
  ramOnly = esp_wifi_set_storage(WIFI_STORAGE_RAM) == ESP_OK;
  char previous[33] = {};
  memcpy(previous, config.sta.ssid, 32);
  legacy = previous;
  store.begin("deck-wifi", false);

  if (store.getBytesLength("profiles") == sizeof(profiles)) {
    store.getBytes("profiles", profiles, sizeof(profiles));

    for (auto& p : profiles) {
      p.name[32] = p.secret[64] = 0;
    }
  } else if (legacy.length() && config.sta.password[0]) {
    memcpy(profiles[0].name, previous, sizeof(previous));
    memcpy(profiles[0].secret, config.sta.password, 64);
  }

  lastAttempt = millis() - 15000;
}

void showList(bool saved) {
  savedOnly = saved;
  cursor = 0;
  scrollStart = tick;
  page = List;
  networks.clear();

  if (saved) {
    for (int i = 0; i < count(); i++) {
      networks.push_back({profiles[i].name, 0, false});
    }
  }
}

void scan() {
  if (attempting) {
    secret = "";
    WiFi.disconnect();
    attempting = false;
  }

  if (!ramOnly) {
    page = Notice;
    notice = "Wi-Fi storage error";
    started = millis();

    return;
  }

  showList(false);
  notice = "";
  page = Scanning;
  scanPending = WiFi.scanNetworks(true) == WIFI_SCAN_RUNNING;

  if (!scanPending) {
    page = List;
    notice = "Scan failed - R to retry";
  }
}

void finishScan(int n) {
  scanPending = false;

  if (page == Scanning) {
    page = List;
    scrollStart = tick;
    notice = n < 0 ? "Scan failed - R to retry" : "No networks found";

    for (int i = 0; i < n; i++) {
      String ssid = WiFi.SSID(i);
      bool open = WiFi.encryptionType(i) == WIFI_AUTH_OPEN;
      int signal = WiFi.RSSI(i);

      if (!ssid.length()) {
        continue;
      }

      auto match = std::find_if(networks.begin(), networks.end(), [&](const Network& row) {
        return row.name == ssid && row.open == open;
      });

      if (match == networks.end()) {
        networks.push_back({ssid, signal, open});
      } else {
        match->signal = max(signal, match->signal);
      }
    }

    std::sort(networks.begin(), networks.end(), [](const Network& a, const Network& b) {
      return a.signal > b.signal;
    });
  }

  WiFi.scanDelete();
}

void join(bool automatic) {
  WiFi.disconnect();
  started = millis();
  attempting = true;
  connecting = false;
  page = automatic ? Closed : Joining;
}

void close() {
  if (attempting) {
    WiFi.disconnect();
    attempting = false;
  }

  page = Closed;
  secret = "";
  networks.clear();
  lastAttempt = millis() - 15000;
  nextProfile = 0;
}

void update() {
  uint32_t now = millis();

  if (scanPending) {
    int n = WiFi.scanComplete();

    if (n != WIFI_SCAN_RUNNING) {
      finishScan(n);
    }

    return;
  }

  if (attempting) {
    if (!connecting && !WiFi.isConnected() && now - started >= 200) {
      connecting = true;
      WiFi.begin(name.c_str(), secret.c_str());
    }

    if (connecting && WiFi.isConnected() && WiFi.SSID() == name) {
      attempting = false;
      nextProfile = 0;

      if (page == Joining) {
        bool unchanged = count() && name == profiles[0].name && secret == profiles[0].secret &&
                         store.getBytesLength("profiles") == sizeof(profiles);
        bool stored = !secret.length() || unchanged || changeProfiles(false);
        notice = !stored ? "Online - save failed" :
                 secret.length() ? "Connected and saved" : "Connected once";
        page = Notice;
        started = now;
      }

      secret = "";
    } else if (now - started > 14000) {
      WiFi.disconnect();
      attempting = false;
      secret = "";
      lastAttempt = nextProfile ? now - 15000 : now;

      if (page == Joining) {
        page = Failed;
      }
    }

    return;
  }

  if (page == Notice && now - started > 2500) {
    close();
  }

  if (page == Closed && ramOnly && count() && !WiFi.isConnected() && now - lastAttempt >= 15000) {
    name = profiles[nextProfile].name;
    secret = profiles[nextProfile].secret;
    nextProfile = (nextProfile + 1) % count();
    join(true);
  }
}

void choose(bool edit) {
  if (networks.empty()) {
    return;
  }

  const auto& row = networks[cursor];
  name = row.name;
  secret = "";
  manual = false;
  notice = "";
  int index = findProfile(name);

  if (row.open) {
    page = Open;
  } else if (!edit && index >= 0) {
    secret = profiles[index].secret;
    join(false);
  } else {
    page = Password;
  }
}

void forget() {
  if (name == legacy) {
    WiFi.disconnect();
    wifi_config_t empty = {};
    bool cleared = esp_wifi_set_storage(WIFI_STORAGE_FLASH) == ESP_OK &&
                   esp_wifi_set_config(WIFI_IF_STA, &empty) == ESP_OK;
    ramOnly = esp_wifi_set_storage(WIFI_STORAGE_RAM) == ESP_OK;

    if (!cleared || !ramOnly) {
      notice = "Forget failed";
      started = millis();
      page = Notice;

      return;
    }

    legacy = "";
  }

  if (!changeProfiles(true)) {
    notice = "Forget failed";
    started = millis();
    page = Notice;

    return;
  }

  if (WiFi.SSID() == name) {
    WiFi.disconnect();
  }

  notice = "No saved networks";
  showList(true);
}

void key(const Keyboard_Class::KeysState& state, char c) {
  bool back = c == '`' && (state.fn || (page != Manual && page != Password));

  if (!ramOnly || page == Notice) {
    close();
  } else if (back) {
    if (page == List || page == Scanning || page == Joining) {
      close();
    } else {
      page = List;
      secret = "";
      notice = "";
    }
  } else if (page == List) {
    if (c == 'r') {
      scan();
    } else if (c == 's') {
      notice = "No saved networks";
      showList(true);
    } else if (c == 'm') {
      name = secret = notice = "";
      manual = true;
      page = Manual;
    } else if (!networks.empty()) {
      int n = networks.size();

      if (c == ';' || c == '.') {
        cursor = (cursor + (c == ';' ? -1 : 1)) % n;
        scrollStart = tick;
      } else if (state.enter || c == 'e') {
        choose(c == 'e');
      } else if (c == 'f' && !networks[cursor].open && findProfile(networks[cursor].name) >= 0) {
        name = networks[cursor].name;
        page = Forget;
      }
    }
  } else if (page == Forget && state.enter) {
    forget();
  } else if (page == Open && state.enter) {
    join(false);
  } else if (page == Failed && state.enter) {
    page = Password;
    notice = "";
  } else if (page == Manual || page == Password) {
    String& field = page == Manual ? name : secret;

    if (state.del && field.length()) {
      field.remove(field.length() - 1);
      notice = "";
    } else if (state.enter) {
      if (page == Manual && name.length()) {
        page = Password;
      } else if (page == Password) {
        if (manual && !secret.length()) {
          page = Open;
        } else if (secret.length() < 8) {
          notice = "Minimum 8 characters";
        } else if (count() == capacity && findProfile(name) < 0) {
          notice = "Full - Fn+Esc, S, F to forget";
        } else {
          join(false);
        }
      }
    } else if (c >= 32 && c <= 126 && field.length() < (page == Manual ? 32 : 63)) {
      field += c;
      notice = "";
    }
  }
}

String displayName(const String& raw) {
  String result;

  for (int i = 0; i < raw.length(); i++) {
    uint8_t c = raw[i];

    if ((c == 208 || c == 209) && i + 1 < raw.length()) {
      int code = ((c & 31) << 6) | (raw[++i] & 63);

      if (code == 1025 || code == 1105) {
        code = 1045;
      }

      result += char(code >= 1040 && code <= 1103 ? code - 1040 + 128 : '?');
    } else if (c < 128 || c >= 192) {
      result += char(c >= 32 && c <= 126 ? c : '?');
    }
  }

  return result;
}

void draw() {
  const uint16_t mint = colors[1], muted = 0xb59c;
  box(0,16,240,119,0x10c7);
  box(0,113,240,22,0x2148);
  String hint = "Esc: back";

  if (page == List) {
    const int n = networks.size();
    const int first = max(0, min(cursor - 1, n - 4));
    wifi_ap_record_t ap = {};
    bool online = WiFi.isConnected() && esp_wifi_sta_get_ap_info(&ap) == ESP_OK;
    text(savedOnly ? "SAVED NETWORKS" : "NEARBY  2.4 GHz",69,20,mint);
    text(String(n ? cursor + 1 : 0) + "/" + String(n),213,20,muted);

    if (!n) {
      text(notice.length() ? notice : "No networks",120,61,muted);
    }

    for (int i = first; i < n && i < first + 4; i++) {
      const auto& row = networks[i];
      int y = 34 + (i-first)*16;
      bool active = online && row.name == reinterpret_cast<const char*>(ap.ssid) &&
                    (ap.authmode == WIFI_AUTH_OPEN) == row.open;
      bool saved = !row.open && findProfile(row.name) >= 0;

      if (i == cursor) {
        box(4,y-3,232,15,0x3291);
        text(">",10,y,mint);
      }

      caption(displayName(row.name).c_str(),88,y,23,i == cursor ? tick - scrollStart : 0,TFT_WHITE);
      text(active ? "ON" : row.open ? "OPEN" : saved ? "SAVED" : "LOCK",181,y,saved || active ? mint : muted);

      if (!savedOnly) {
        for (int j = 0; j < 4; j++) {
          box(207+j*6,y+6-j*2,4,2+j*2,row.signal >= -90+j*12 ? mint : 0x422e);
        }
      }
    }

    text("R: scan   S: saved   M: manual",120,102,muted);
    hint = "Up/Down  OK  E: edit  F: forget  Esc";
  } else if (page == Scanning) {
    text("Scanning 2.4 GHz",120,52,mint);
    text(String("....").substring(0,1+tick%4),120,75,muted);
  } else if (page == Manual || page == Password) {
    bool typing = page == Password;
    caption(typing ? displayName(name).c_str() : "Wi-Fi name",120,29,34,0,mint);
    String field = typing ? "" : name;

    if (typing) {
      for (int i = 0; i < secret.length(); i++) {
        field += '*';
      }
    }

    box(9,49,222,22,0x294b);
    text(field.substring(field.length() > 32 ? field.length()-32 : 0)+"_",120,56,TFT_WHITE);
    text(notice.length() ? notice : typing ? "Password  8-63 chars" : "Enter hidden SSID",120,86,TFT_YELLOW);
    hint = "OK: next   Del: erase   Fn+Esc: back";
  } else {
    caption(displayName(name).c_str(),120,37,34,0,mint);
    const char* title = page == Joining ? "Connecting..." : page == Forget ? "Forget this network?" :
                        page == Failed ? "Connection failed" : page == Open ? "Open network - join once?" : notice.c_str();
    text(title,120,67,page == Failed || page == Forget ? TFT_YELLOW : TFT_WHITE);

    if (page == Failed) {
      hint = "Enter: new password   Esc: back";
    } else if (page == Forget || page == Open) {
      hint = "Enter: confirm   Esc: cancel";
    }
  }

  text(hint,120,120,muted);
}
}
