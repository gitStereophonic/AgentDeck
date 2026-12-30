#pragma once

#include <esp_ota_ops.h>
#include <esp_flash.h>
#include <mbedtls/pk.h>
#include <mbedtls/sha256.h>
#include "ota_health.h"
#include "ota_restore.h"

// Keep a pending image unconfirmed until the device and Bridge checks pass
extern "C" bool verifyRollbackLater() {
  return true;
}

namespace Ota {
enum Page { Closed, Review, LoadingArchive, Archive, ConfirmRestore, Connecting, Writing, Checking, Reboot, Result };
Page page = Closed;
uint32_t wanted, progress;
const char* message = "";
bool fromA, details;
constexpr size_t slotSize = 0x180000;
constexpr size_t blockSize = 4096;
uint8_t frame[blockSize + 28], block[blockSize];
RestoreCatalog catalog;

BootHealth health;
bool storageReady;

// Both supported layouts have the same system partitions and AgentDeck slots
struct Expected {
  esp_partition_type_t type;
  esp_partition_subtype_t subtype;
  uint32_t address, size;
  const char* label;
};

constexpr Expected expected[] = {
  {ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_NVS, 0x9000, 0x5000, "nvs"},
  {ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_OTA, 0xe000, 0x2000, "otadata"},
  {ESP_PARTITION_TYPE_APP, ESP_PARTITION_SUBTYPE_APP_TEST, 0x10000, 0x150000, "app0"},
  {ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_COREDUMP, 0x160000, 0x10000, "coredump"},
  {ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_SPIFFS, 0x170000, 0x70000, "spiffs"},
  {ESP_PARTITION_TYPE_APP, ESP_PARTITION_SUBTYPE_APP_OTA_0, 0x270000, slotSize, "AgentDeck"},
  {ESP_PARTITION_TYPE_APP, ESP_PARTITION_SUBTYPE_APP_OTA_1, 0x3f0000, 0x140000, "Smart Home"},
  {ESP_PARTITION_TYPE_APP, ESP_PARTITION_SUBTYPE_APP_OTA_2, 0x530000, slotSize, "AgentDeck B"},
  {ESP_PARTITION_TYPE_APP, ESP_PARTITION_SUBTYPE_APP_OTA_3, 0x6b0000, 0x150000, "Voice Notes"}
};

struct Report {
  const esp_partition_t *a, *b, *running, *boot, *dest;
  const char *issue, *state;
  esp_ota_img_states_t imageState;
  char reason[32];

  const char* mismatch(const char* label, const char* field) {
    snprintf(reason, sizeof(reason), "%s %s", label, field);

    return reason;
  }
} report;

const char* checkLayout() {
  constexpr size_t count = sizeof(expected) / sizeof(expected[0]);
  bool found[count] = {};
  const char* issue = nullptr;
  auto it = esp_partition_find(ESP_PARTITION_TYPE_ANY, ESP_PARTITION_SUBTYPE_ANY, nullptr);

  while (it) {
    const auto* part = esp_partition_get(it);
    size_t i = 0;

    while (i < count && (expected[i].type != part->type || expected[i].subtype != part->subtype)) {
      i++;
    }

    if (part->type == ESP_PARTITION_TYPE_APP && part->subtype == ESP_PARTITION_SUBTYPE_APP_OTA_0) {
      report.a = part;
    } else if (part->type == ESP_PARTITION_TYPE_APP && part->subtype == ESP_PARTITION_SUBTYPE_APP_OTA_2) {
      report.b = part;
    }

    if (i == count || found[i]) {
      issue = "Extra or duplicate partition";
    } else {
      const Expected& spec = expected[i];
      found[i] = true;

      if (part->flash_chip != esp_flash_default_chip || part->encrypted) {
        issue = report.mismatch(spec.label, "flash flags");
      } else if (part->address != spec.address) {
        issue = report.mismatch(spec.label, "address");
      } else if (part->size != spec.size) {
        issue = report.mismatch(spec.label, "size");
      } else if (strcmp(part->label, spec.label)) {
        issue = report.mismatch(spec.label, "label");
      }
    }

    it = esp_partition_next(it);
  }

  if (ESP.getFlashChipSize() != 0x800000) {
    return "Expected 8 MiB flash";
  }

  for (size_t i = 0; i < count; i++) {
    if (!found[i] && expected[i].subtype != ESP_PARTITION_SUBTYPE_APP_OTA_3) {
      return report.mismatch(expected[i].label, "missing");
    }
  }

  return issue;
}

const char* stateName() {
  esp_ota_img_states_t state;
  const auto result = esp_ota_get_state_partition(report.running, &state);
  report.imageState = ESP_OTA_IMG_UNDEFINED;

  if (result != ESP_OK) {
    if (result == ESP_ERR_NOT_FOUND) {
      return "No record";
    }

    report.issue = "OTA state read error";

    return "Read error";
  }

  report.imageState = state;

  switch (state) {
    case ESP_OTA_IMG_NEW: return "New";
    case ESP_OTA_IMG_PENDING_VERIFY: return "Pending";
    case ESP_OTA_IMG_VALID: return "Valid";
    case ESP_OTA_IMG_UNDEFINED: return "Undefined";
    default: break;
  }

  report.issue = "Unsafe OTA state";

  return state == ESP_OTA_IMG_INVALID ? "Invalid" : state == ESP_OTA_IMG_ABORTED ? "Aborted" : "Unknown";
}

void inspect() {
  report = {};
  report.running = esp_ota_get_running_partition();
  report.issue = checkLayout();
  report.state = "--";

  if (report.issue) {
    return;
  }

  report.boot = esp_ota_get_boot_partition();

  if (!report.running || (report.running != report.a && report.running != report.b)) {
    report.issue = "Not running from A or B";
    return;
  }

  report.state = stateName();

  if (report.boot != report.running) {
    report.issue = "Boot slot mismatch";
  }

  if (!report.issue) {
    report.dest = report.running == report.a ? report.b : report.a;
  }
}

bool keyboardReady() {
  // Read the TCA8418 matrix configuration, never the key event queue
  uint8_t rows = 0, columns = 0;

  return M5.getBoard() == m5::board_t::board_M5CardputerADV &&
         m5::In_I2C.readRegister(0x34, 0x1d, &rows, 1, 400000) && rows == 0x7f &&
         m5::In_I2C.readRegister(0x34, 0x1e, &columns, 1, 400000) && columns == 0xff;
}

void update() {
  const uint32_t now = millis();

  if ((page == ConfirmRestore && catalog.expired(now)) ||
      ((page == Archive || page == ConfirmRestore) && !linked)) {
    message = linked ? "Restore expired" : "Mac offline";
    page = Result;
  }

  if (!health.due(now)) {
    return;
  }

  const bool display = tick > 0 && screen.getBuffer() && M5Cardputer.Display.width() == 240 &&
                       M5Cardputer.Display.height() == 135;
  const bool sessions = Diagnostics::seen && !Diagnostics::badFrame &&
                        (!agents[0].unavailable || !agents[1].unavailable);
  health.sample(now, storageReady, display, keyboardReady(), linked && WiFi.isConnected(), sessions, received);

  if (health.phase != BootHealth::Ready) {
    return;
  }

  inspect();

  if (!report.dest) {
    health.phase = BootHealth::Blocked;

    return;
  }

  if (report.imageState == ESP_OTA_IMG_PENDING_VERIFY) {
    const auto result = esp_ota_mark_app_valid_cancel_rollback();
    inspect();

    if (result != ESP_OK || !report.dest || report.imageState != ESP_OTA_IMG_VALID) {
      health.phase = BootHealth::Failed;

      return;
    }
  }

  health.phase = BootHealth::Passed;
}

String healthLabel() {
  switch (health.phase) {
    case BootHealth::Starting: return "Starting";
    case BootHealth::Storage: return "Check settings storage";
    case BootHealth::Display: return "Check display";
    case BootHealth::Keyboard: return "Check keyboard";
    case BootHealth::Stabilizing:
      return String("Self-test   ") + ((BootHealth::duration - (health.last - health.since) + 999) / 1000) + " s";
    case BootHealth::Mac: return "Waiting for Mac";
    case BootHealth::Sessions: return "Waiting for session data";
    case BootHealth::Passed: return "Self-test passed";
    case BootHealth::Blocked: return "Self-test blocked";
    case BootHealth::Failed: return "Boot confirmation failed";
    default: return "Checking";
  }
}

bool available() {
  return linked && otaVersion && offeredVersion > otaVersion;
}

void open() {
  page = Result;
  details = false;
  wanted = offeredVersion;
  inspect();

  if (!otaVersion) {
    message = "OTA not configured";
  } else if (!linked) {
    message = "Mac offline";
  } else if (!report.dest) {
    message = "OTA blocked - D for details";
  } else if (!wanted) {
    message = "No release on Mac";
  } else if (!available()) {
    message = "Up to date";
  } else {
    fromA = report.running == report.a;
    page = Review;
  }
}

bool verifyManifest(const uint8_t* bytes, int length) {
  if (length < 53 || length > 117 || length != 45 + bytes[44] || memcmp(bytes, "ADV1", 4)) {
    return false;
  }

  uint8_t hash[32];
  mbedtls_pk_context pk;
  mbedtls_pk_init(&pk);
  const auto* key = reinterpret_cast<const uint8_t*>(otaPublicKey);
  const bool valid = !mbedtls_sha256_ret(bytes, 44, hash, 0) &&
                     !mbedtls_pk_parse_public_key(&pk, key, sizeof(otaPublicKey)) &&
                     !mbedtls_pk_verify(&pk, MBEDTLS_MD_SHA256, hash, sizeof(hash), bytes + 45, bytes[44]);
  mbedtls_pk_free(&pk);

  return valid;
}

void show(Page next) {
  page = next;
  ::draw();
}

bool matches(const esp_partition_t* dest, const uint8_t* first, uint32_t size,
             const uint8_t* expected, uint8_t* block) {
  uint8_t hash[32];
  mbedtls_sha256_context ctx;
  mbedtls_sha256_init(&ctx);
  bool ok = !mbedtls_sha256_starts_ret(&ctx, 0) && !mbedtls_sha256_update_ret(&ctx, first, 16);

  for (uint32_t pos = 16; ok && pos < size; pos += blockSize) {
    const size_t n = min(size_t(size - pos), blockSize);
    ok = esp_partition_read(dest, pos, block, n) == ESP_OK && !mbedtls_sha256_update_ret(&ctx, block, n);
  }

  ok = ok && !mbedtls_sha256_finish_ret(&ctx, hash) && !memcmp(hash, expected, sizeof(hash));
  mbedtls_sha256_free(&ctx);

  return ok;
}

bool fetchArchive(uint32_t index) {
  if (!Control::connectMac(false)) {
    return false;
  }

  const uint32_t number = index / RestoreCatalog::perPage;
  uint8_t request[9] = {37};
  memcpy(request + 1, &otaVersion, 4);
  memcpy(request + 5, &number, 4);
  uint8_t aad[32];
  memcpy(aad, Control::aad, 16);
  auto& client = *Control::link;

  if (!DeckWire::send(client, gcm, aad, frame, request, sizeof(request), 0)) {
    return false;
  }

  const int n = DeckWire::receive(client, gcm, aad, frame, block, RestoreCatalog::capacity, 9000);

  return n > 0 && catalog.load(block, n, otaVersion, index, slotSize);
}

bool restoreReady() {
  return otaVersion && linked && health.phase == BootHealth::Passed && report.dest &&
         report.imageState == ESP_OTA_IMG_VALID;
}

void loadArchive(uint32_t index) {
  inspect();
  page = Result;

  if (!restoreReady()) {
    message = linked ? "Restore blocked - D for details" : "Mac offline";

    return;
  }

  fromA = report.running == report.a;
  show(LoadingArchive);
  const bool ok = fetchArchive(index);
  Control::link->stop();

  if (!ok || !catalog.total) {
    message = ok ? "No tested builds available" : "Archive unavailable";
    page = Result;

    return;
  }

  page = Archive;
}

const char* install(const esp_partition_t* dest, const RestoreBuild* restore) {
  uint8_t request[41], aad[32];
  const size_t requestSize = firmwareRequest(request, otaVersion, wanted, restore);

  if (!Control::connectMac(false)) {
    return "Connection failed";
  }

  auto& client = *Control::link;
  memcpy(aad, Control::aad, 16);

  if (!DeckWire::send(client, gcm, aad, frame, request, requestSize, 0)) {
    return "Request failed";
  }

  uint8_t header[117];
  const int length = DeckWire::receive(client, gcm, aad, frame, header, sizeof(header), 9000);

  if (!verifyManifest(header, length)) {
    return "Check release on Mac";
  }

  if (!acceptsImage(header, otaVersion, wanted, dest->size, restore)) {
    return restore ? "Archive image changed" : "Wrong version or size";
  }

  const uint32_t size = RestoreCatalog::number(header + 8);
  progress = 0;
  show(Writing);
  esp_ota_handle_t handle;
  uint8_t first[16];
  uint32_t last = millis();

  for (uint32_t pos = 0; pos < size; pos += blockSize) {
    const size_t count = min(size_t(size - pos), blockSize);
    const int n = DeckWire::receive(client, gcm, aad, frame, block, count, 9000, 1 + pos / blockSize);
    M5Cardputer.update();
    const bool cancel = M5Cardputer.Keyboard.isKeyPressed('`');

    if (cancel || n != int(count)) {
      if (pos) {
        esp_ota_abort(handle);
      }

      return cancel ? "Update cancelled" : "Transfer interrupted";
    }

    // M5Launcher lists images by their first byte, so write the header last
    if (!pos) {
      if (block[0] != 0xe9 || block[12] != 9 || block[13] != 0 || block[23] != 1) {
        return "Wrong device image";
      }

      memcpy(first, block, sizeof(first));

      if (esp_ota_begin(dest, size, &handle) != ESP_OK) {
        return "Cannot prepare slot";
      }
    }

    const size_t skip = pos ? 0 : sizeof(first);

    if (esp_ota_write_with_offset(handle, block + skip, count - skip, pos + skip) != ESP_OK) {
      esp_ota_abort(handle);

      return "Write failed";
    }

    progress = (pos + count) * 100 / size;

    if (millis() - last >= 120) {
      last = millis();
      ::draw();
    }

    delay(1);
  }

  client.stop();
  show(Checking);

  if (!matches(dest, first, size, header + 12, block) ||
      esp_ota_write_with_offset(handle, first, sizeof(first), 0) != ESP_OK) {
    esp_ota_abort(handle);

    return "Image check failed";
  }

  if (esp_ota_end(handle) != ESP_OK || esp_ota_set_boot_partition(dest) != ESP_OK) {
    return "Cannot activate image";
  }

  return nullptr;
}

void key(bool back, bool enter) {
  auto& keys = M5Cardputer.Keyboard;
  const bool single = keys.isPressed() == 1;
  const bool toggle = single && keys.isKeyPressed('d');
  const bool refresh = single && keys.isKeyPressed('r');

  if (details) {
    if (back || toggle) {
      details = false;
    } else if (refresh) {
      inspect();
    }

    return;
  }

  if (toggle && (page == Review || page == Result)) {
    inspect();
    details = true;

    return;
  }

  if (refresh && (page == Review || page == Result || page == Archive)) {
    loadArchive(0);

    return;
  }

  if (page == Archive) {
    if (back) {
      open();
    } else if (enter && linked) {
      catalog.opened = millis();
      page = ConfirmRestore;
    } else if (single) {
      uint32_t index = catalog.selected;

      if (keys.isKeyPressed(';') && index) {
        index--;
      } else if (keys.isKeyPressed('.') && index + 1 < catalog.total) {
        index++;
      }

      if (index / RestoreCatalog::perPage != catalog.selected / RestoreCatalog::perPage) {
        loadArchive(index);
      } else {
        catalog.selected = index;
      }
    }

    return;
  }

  if (page == ConfirmRestore && back) {
    page = Archive;

    return;
  }

  if (back || (page == Result && enter)) {
    page = Closed;

    return;
  }

  const bool restoring = page == ConfirmRestore;

  const bool forward = page == Review && enter && health.phase == BootHealth::Passed;

  if (!forward && !(restoring && single && keys.isKeyPressed('y'))) {
    return;
  }

  inspect();
  const auto* dest = report.dest;
  const bool allowed = restoring ? restoreReady() && !catalog.expired(millis()) && catalog.total :
                                  available() && offeredVersion == wanted;

  if (!dest || report.imageState == ESP_OTA_IMG_PENDING_VERIFY || fromA != (report.running == report.a) ||
      !allowed) {
    message = restoring ? "Recheck archive" : "Recheck update";
    page = Result;

    return;
  }

  if (restoring) {
    wanted = catalog.current().version;
  }

  show(Connecting);
  message = install(dest, restoring ? &catalog.current() : nullptr);
  Control::link->stop();

  if (message) {
    page = Result;

    return;
  }

  show(Reboot);
  delay(900);
  ESP.restart();
}

String versionLabel(uint32_t build) {
  if (!build) {
    return "local";
  }

  if (!otaMajor || build < otaFirstBuild) {
    return String("v") + build;
  }

  return String("v") + otaMajor + "." + (build - otaFirstBuild);
}

const char* slotName(const esp_partition_t* part) {
  if (!part) {
    return "--";
  }

  return part == report.a ? "A" : part == report.b ? "B" : "Other";
}

void drawSlot(const char* name, const esp_partition_t* part, int y) {
  char address[24] = "--", size[20] = "--";

  if (part) {
    snprintf(address, sizeof(address), "0x%06lX", (unsigned long)part->address);
    snprintf(size, sizeof(size), "%lu KiB", (unsigned long)part->size / 1024);
  }

  text(name, 20, y, 0x67df);
  text(address, 90, y, TFT_WHITE);
  text(size, 192, y, TFT_WHITE);
}

void drawReport() {
  box(0, 16, 240, 16, 0x2148);
  text(String("OTA PARTITIONS   ") + versionLabel(otaVersion), 120, 20, 0x67df);
  text(String("Run ") + slotName(report.running) + "   Boot " + slotName(report.boot) +
       "   Target " + slotName(report.dest), 120, 36, TFT_WHITE);
  drawSlot("A", report.a, 49);
  drawSlot("B", report.b, 62);
  text(String("OTA state   ") + report.state, 120, 75, 0xb59c);
  text(report.issue ? String("Blocked: ") + report.issue : String("Layout OK"),
       120, 88, report.issue ? TFT_YELLOW : 0x77d8);
  text(healthLabel(), 120, 101, health.phase == BootHealth::Passed ? 0x77d8 : TFT_YELLOW);
  box(0, 115, 240, 20, 0x2148);
  text("R refresh   D / Esc back", 120, 121, 0xb59c);
}

void drawArchive() {
  const bool confirm = page == ConfirmRestore;
  const RestoreBuild& row = catalog.current();
  const uint16_t panel = confirm ? 0x8800 : 0x2148;
  char hash[13];

  for (int i = 0; i < 6; i++) {
    snprintf(hash + 2 * i, 3, "%02x", unsigned(row.hash[i]));
  }

  box(0, 16, 240, 16, panel);
  text(confirm ? String("RESTORE OLDER FIRMWARE?") :
       String("OTA ARCHIVE   ") + (catalog.selected + 1) + "/" + catalog.total, 120, 20, TFT_WHITE);
  text(versionLabel(otaVersion) + (fromA ? " A  ->  " : " B  ->  ") +
       versionLabel(row.version) + (fromA ? " B" : " A"), 120, 39, TFT_WHITE);
  text(String("Tested   ") + row.date + "   " + ((row.size + 1023) / 1024) + " KiB", 120, 55, 0x77d8);
  text(String("SHA256   ") + hash, 120, 70, 0xb59c);

  if (confirm) {
    const uint32_t elapsed = millis() - catalog.opened;
    const uint32_t seconds = elapsed >= RestoreCatalog::confirmMs ? 0 : (RestoreCatalog::confirmMs - elapsed + 999) / 1000;
    text(String("Overwrite slot ") + (fromA ? "B" : "A") + "   " + seconds + " s", 120, 92, TFT_YELLOW);
  } else {
    text("Up/Down select    R reload", 120, 92, 0x67df);
  }

  box(0, 115, 240, 20, panel);
  text(confirm ? "Y restore    Esc cancel" : "Enter review    Esc back", 120, 121, TFT_WHITE);
}

void render() {
  if (details) {
    drawReport();
    return;
  }

  if (page == Archive || page == ConfirmRestore) {
    drawArchive();

    return;
  }

  if (page == LoadingArchive) {
    text("Checking OTA archive...", 120, 63, 0x67df);

    return;
  }

  const uint16_t accent = page == Result ? TFT_WHITE : TFT_YELLOW;
  text("AGENTDECK  OTA", 120, 24, 0x67df);
  String versions = versionLabel(otaVersion);

  if (page != Result) {
    versions += fromA ? " A  ->  " : " B  ->  ";
    versions += versionLabel(wanted) + (fromA ? " B" : " A");
  }

  text(versions, 120, 42, TFT_WHITE);
  const char* label = page == Review ? "UPDATE AVAILABLE" : page == Connecting ? "Connecting..." :
                      page == Checking ? "Verifying flash..." : page == Reboot ? "Verified - rebooting" :
                      page == Writing ? "Downloading" : message;
  text(label, 120, 63, accent);

  const bool ready = health.phase == BootHealth::Passed;

  if (page == Writing) {
    box(20, 80, 200, 6, 0x31cb);
    box(20, 80, 2 * progress, 6, 0x67df);
    text(String(progress) + "%", 120, 93, TFT_WHITE);
  } else if (!ready && (page == Review || page == Result)) {
    text(healthLabel(), 120, 85, TFT_YELLOW);
  } else if (page == Review) {
    text("Keep power on", 120, 85, TFT_WHITE);
  }

  const char* hint = page == Review && ready ? "Enter install  R archive  D info  Esc" :
                     page == Result || page == Review ? "R archive   D details   Esc back" :
                     page == Writing ? "Esc cancel" : "Keep power on";
  text(hint, 120, 119, 0xb59c);
}
}
