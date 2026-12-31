#pragma once

#include <esp_ota_ops.h>
#include <esp_flash.h>
#include <mbedtls/pk.h>
#include <mbedtls/sha256.h>
#include "ota_health.h"
#include "ota_restore.h"
#include "ota_storage.h"
#include "ota_transfer.h"

// Keep a pending image unconfirmed until the device and Bridge checks pass
extern "C" bool verifyRollbackLater() {
  return true;
}

namespace Ota {
enum Page {
  Closed, Review, LoadingArchive, Archive, ConfirmRestore, Connecting, Writing, Checking,
  CopyingB, ReturningUtility, Reboot, Result, InspectBackup, ConfirmBackup, SavingBackup
};
Page page = Closed;
uint32_t wanted, progress;
const char* message = "";
bool fromA, details, archiveAllowed, awaitingHealth;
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
  uint8_t slots;
  bool recorded;
  const char *issue, *state;
  esp_ota_img_states_t imageState;
  char reason[32];

  const char* mismatch(const char* label, const char* field) {
    snprintf(reason, sizeof(reason), "%s %s", label, field);

    return reason;
  }
} report;

// M5Launcher may rename only the utility slot. Its identity still comes from the signed image
bool utilityLabel(const char* name) {
  const size_t n = strnlen(name, 16);

  if (!n || n == 16 || name[0] == ' ' || name[n - 1] == ' ') {
    return false;
  }

  for (size_t i = 0; i < n; ++i) {
    if (name[i] < 32 || name[i] > 126) {
      return false;
    }
  }

  for (const auto& spec : expected) {
    if (!strcasecmp(name, spec.label)) {
      return false;
    }
  }

  return true;
}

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
      } else if (strcmp(part->label, spec.label) && !(part == report.a && utilityLabel(part->label))) {
        issue = report.mismatch(spec.label, "label");
      }
    }

    it = esp_partition_next(it);
  }

  if (ESP.getFlashChipSize() != 0x800000) {
    return "Expected 8 MiB flash";
  }

  report.slots = found[count - 1] ? 4 : 3;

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

  report.recorded = true;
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

namespace Cycle {
bool confirmable();
void service();
bool reviewing();
void pollReview();
void pollBackup();
}

bool idle();

void update() {
  const uint32_t now = millis();

  if (page == Checking) {
    Cycle::pollReview();

    return;
  }

  if (page == InspectBackup || page == ConfirmBackup || page == SavingBackup) {
    Cycle::pollBackup();

    return;
  }

  if ((page == ConfirmRestore && catalog.expired(now)) ||
      ((page == Archive || page == ConfirmRestore) && !linked)) {
    message = linked ? "Restore expired" : "Mac offline";
    page = Result;
  }

  if (health.phase == BootHealth::Passed && idle()) {
    Cycle::service();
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
    if (!idle() || !Cycle::confirmable()) {
      return;
    }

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
  archiveAllowed = awaitingHealth = false;
  wanted = offeredVersion;
  inspect();

  if (!otaVersion) {
    message = "OTA not configured";
  } else if (!linked) {
    message = "Mac offline";
  } else if (!report.dest) {
    message = "OTA blocked - D for details";
  } else if (!idle()) {
    message = "Busy - reopen OTA";
  } else if (Cycle::reviewing()) {
    return;
  } else if (!wanted) {
    message = "No release on Mac";
  } else {
    message = "Up to date";
  }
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
  return idle() && otaVersion && linked && health.phase == BootHealth::Passed && report.dest &&
         report.imageState == ESP_OTA_IMG_VALID && report.running == report.b;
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

}

#include "ota_update.h"

namespace Ota {

bool checksPage, readingChecks;
uint32_t checkedAt;
Cycle::Checks checks;
const char* checkIssue;

// Leave the install preview and its journal, signed images and card identity untouched
void inspectJournal() {
  Cycle::Journal reader;
  Cycle::Record current = {};
  checks.journal = storageReady ? Cycle::loadJournal(reader, current, Cycle::verifySignature) : Cycle::Status::Damaged;
  checks.stage = current.stage;
}

const char* inspectChecks() {
  using namespace Cycle;
  inspect();
  inspectJournal();

  if (!report.dest) {
    return "Check OTA partitions";
  }

  if (!idle()) {
    return "Busy - R to retry";
  }

  Contents slot;
  checks.scanned = inspectFlash(report.a, block, sizeof(block), slot);

  if (checks.scanned) {
    checks.build = slot.build;

    if (!slot.size && slot.erasedTail) {
      checks.slot = Image::Empty;
    }
  }

  if (checks.journal != Status::Idle) {
    return checks.blocker();
  }

  if (health.phase != BootHealth::Passed) {
    return "Check self-test first";
  }

  if (report.running != report.b || report.imageState != ESP_OTA_IMG_VALID || !report.recorded) {
    return "Need confirmed B";
  }

  if (!linked || !otaVersion) {
    return linked ? "OTA not configured" : "Mac offline";
  }

  if (!checks.scanned) {
    return "Cannot read A";
  }

  Manifest image = {};
  checks.slot = identifyA(slot, image, describe);

  if (checks.slot == Image::Utility) {
    uint8_t card[cardBytes] = {};

    if (!checks.utility.capture(slot, image, verifySignature)) {
      checks.slot = Image::Unknown;

      return "Cannot verify utility";
    }

    checks.card = checkCardFile(image, card);
  }

  if (checks.slot != Image::Unknown && (checks.slot != Image::Utility || checks.card == Copy::Verified)) {
    checks.signedB = describe(image, otaVersion) &&
                     inspectFlash(report.b, block, sizeof(block), slot) && slot.matches(image);
  }

  return nullptr;
}

void refreshChecks() {
  readingChecks = true;
  ::draw();
  checks = {};
  checkIssue = inspectChecks();
  checks.space = Cycle::JournalSpace::measure();

  if (!checkIssue) {
    checkIssue = checks.blocker();
  }

  checkedAt = millis();
  readingChecks = false;
}

void key(bool back, bool enter) {
  auto& keys = M5Cardputer.Keyboard;
  const bool single = keys.isPressed() == 1;
  const bool toggle = single && keys.isKeyPressed('d');
  const bool refresh = single && keys.isKeyPressed('r');

  if (page == Checking || page == InspectBackup || page == SavingBackup) {
    return;
  }

  if (page == ConfirmBackup) {
    if (back) {
      page = Closed;
    } else if (single && keys.isKeyPressed('y')) {
      Cycle::beginBackup(true);
    }

    return;
  }

  if (details) {
    const bool turn = single && (keys.isKeyPressed(',') || keys.isKeyPressed('/'));

    if (back || toggle) {
      details = false;

      return;
    }

    if (turn) {
      checksPage = !checksPage;
    }

    if (turn || refresh) {
      if (checksPage) {
        refreshChecks();
      } else {
        inspect();
      }
    }

    return;
  }

  if (toggle && (page == Review || page == Result)) {
    inspect();
    checksPage = false;
    details = true;

    return;
  }

  if (page == Result && archiveAllowed && single && keys.isKeyPressed('b')) {
    Cycle::beginBackup(false);

    return;
  }

  if (refresh && archiveAllowed && (page == Review || page == Result || page == Archive)) {
    loadArchive(0);

    return;
  }

  if (page == Archive) {
    if (back) {
      open();
    } else if (enter && linked) {
      wanted = catalog.current().version;
      Cycle::review(&catalog.current());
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
  const bool update = Cycle::mode == Cycle::Mode::Update;
  const bool allowed = restoring ? update && restoreReady() && !catalog.expired(millis()) && catalog.total :
                                  !update || (available() && offeredVersion == wanted);

  if (!idle() || !dest || report.imageState == ESP_OTA_IMG_PENDING_VERIFY || fromA != (report.running == report.a) ||
      !allowed) {
    message = restoring ? "Recheck archive" : "Recheck update";
    page = Result;

    return;
  }

  show(Connecting);
  archiveAllowed = false;
  message = Cycle::start(restoring ? &catalog.current() : nullptr);
  page = Result;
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

void drawChecks() {
  using namespace Cycle;
  box(0, 16, 240, 16, 0x2148);
  text("OTA CHECKS   2/2", 120, 20, 0x67df);

  if (readingChecks) {
    text("Checking OTA prerequisites", 120, 63, TFT_WHITE);

    return;
  }

  String slot = checks.scanned ? "Unknown image" : "Not verified";

  if (checks.slot == Image::Reserve) {
    slot = String("AgentDeck ") + versionLabel(checks.build);
  } else if (checks.slot == Image::Utility) {
    slot = checks.utility.name;
  } else if (checks.slot == Image::Empty) {
    slot = "Empty";
  } else if (checks.build) {
    slot = versionLabel(checks.build) + " (unverified)";
  }

  const bool stale = millis() - checkedAt >= 30000 || !linked;
  String backup = checks.cardLabel();

  if (checks.showFingerprint(stale)) {
    backup += String("  SHA256 ") + checks.utility.prefix;
  }

  text(String("A  ") + slot, 120, 36, TFT_WHITE);
  text(backup, 120, 49, 0xb59c);
  text(String("Journal  ") + checks.journalLabel(), 120, 62, TFT_WHITE);
  const auto& space = checks.space;
  const bool enough = space.fits(sizeof(Binding));
  String capacity = "NVS entries unavailable";
  String margin = "New cycle margin unknown";

  if (space.known) {
    capacity = String("NVS usable ") + unsigned(space.usable) + " / need " + unsigned(JournalSpace::start);
    const size_t delta = enough ? space.usable - JournalSpace::start : JournalSpace::start - space.usable;
    margin = String(enough ? "New cycle margin +" : "New cycle short by ") + unsigned(delta);
  }

  text(capacity, 120, 75, enough ? 0x67df : TFT_YELLOW);
  text(margin, 120, 88, enough ? 0x67df : TFT_YELLOW);
  text(checkIssue ? checkIssue : stale ? "R to recheck" : "Precheck passed", 120, 101,
       checkIssue || stale ? TFT_YELLOW : 0x77d8);
  box(0, 115, 240, 20, 0x2148);
  text("<> slots   R refresh   D/Esc back", 120, 121, 0xb59c);
}

void drawReport() {
  if (checksPage) {
    drawChecks();

    return;
  }

  box(0, 16, 240, 16, 0x2148);
  text(String("OTA PARTITIONS   ") + versionLabel(otaVersion) + "   1/2", 120, 20, 0x67df);
  text(String("Run ") + slotName(report.running) + "   Boot " + slotName(report.boot) +
       "   Target " + slotName(report.dest), 120, 36, TFT_WHITE);
  drawSlot("A", report.a, 49);
  drawSlot("B", report.b, 62);
  text(String("OTA state   ") + report.state, 120, 75, 0xb59c);
  text(report.issue ? String("Blocked: ") + report.issue : String("Layout OK"),
       120, 88, report.issue ? TFT_YELLOW : 0x77d8);
  text(healthLabel(), 120, 101, health.phase == BootHealth::Passed ? 0x77d8 : TFT_YELLOW);
  box(0, 115, 240, 20, 0x2148);
  text("<> checks   R refresh   D/Esc back", 120, 121, 0xb59c);
}

}

#include "ota_view.h"
