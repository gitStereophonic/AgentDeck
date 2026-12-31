#pragma once

#include "ota_handoff.h"
#include "ota_checks.h"

namespace Ota {
namespace Cycle {
enum class Mode { Update, Bootstrap, Resume, ValidateB, RecoverSetup };
Mode mode = Mode::Update;
ResumePreview preview = {};
Record record;
Journal journal;
bool resumeDue = true;
uint32_t lastProof;
Contents a, b;
UtilityProof restoredUtility;
constexpr char utilityReady[] = "B valid - utility ready";

Status reload() {
  journal.error = storageReady ? nullptr : "NVS unavailable";

  return storageReady ? loadJournal(journal, record, verifySignature) : Status::Damaged;
}

bool persist(Stage intent) {
  record.stage = intent;

  if (!saveJournal(journal, record, verifySignature)) {
    journal.error = journal.reason("Journal verify failed");

    return false;
  }

  return true;
}

bool clear() {
  const uint32_t generation = record.generation;
  record = {};
  record.generation = generation;

  return persist(Stage::Start);
}

bool describe(Manifest& result, uint32_t build, const uint8_t* hash = nullptr) {
  uint8_t request[33] = {uint8_t(hash ? 40 : 39)};
  memcpy(request + 1, hash ? hash : reinterpret_cast<const uint8_t*>(&build), hash ? 32 : 4);
  int n = 0;

  if (Control::connectMac(false)) {
    uint8_t aad[32];
    memcpy(aad, Control::aad, 16);
    auto& client = *Control::link;

    if (DeckWire::send(client, gcm, aad, frame, request, hash ? 33 : 5, 0)) {
      n = DeckWire::receive(client, gcm, aad, frame, block, sizeof(result.bytes), 9000);
    }
  }

  Control::link->stop();
  const Kind kind = hash ? Kind::Utility : build < firstBuild ? Kind::Legacy : Kind::Release;

  return n > 0 && result.load(block, n, kind, verifySignature) &&
         (hash ? !memcmp(hash, result.hash(), 32) : result.version() == build);
}

bool scan() {
  inspect();

  return report.dest && inspectFlash(report.a, block, sizeof(block), a) &&
         inspectFlash(report.b, block, sizeof(block), b);
}

State stateOf(const esp_partition_t* slot) {
  esp_ota_img_states_t state;

  if (esp_ota_get_state_partition(slot, &state) != ESP_OK) {
    return State::Unknown;
  }

  switch (state) {
    case ESP_OTA_IMG_UNDEFINED: return State::Undefined;
    case ESP_OTA_IMG_PENDING_VERIFY: return State::Pending;
    case ESP_OTA_IMG_VALID: return State::Valid;
    case ESP_OTA_IMG_INVALID:
    case ESP_OTA_IMG_ABORTED: return State::Rejected;
    default: return State::Unknown;
  }
}

bool bootRecords(esp_ota_select_entry_t (&entries)[2]) {
  const auto* data = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_OTA, nullptr);

  return data && esp_partition_read(data, 0, &entries[0], sizeof(entries[0])) == ESP_OK &&
         esp_partition_read(data, 0x1000, &entries[1], sizeof(entries[1])) == ESP_OK;
}

// The SDK checks the CRC for each slot in stateOf. Also require consecutive boot selections
bool legacyBootPair() {
  esp_ota_select_entry_t entries[2];

  if (!bootRecords(entries)) {
    return false;
  }

  const unsigned current = entries[0].ota_state == ESP_OTA_IMG_VALID ? 0 : 1;
  const auto& active = entries[current];
  const auto& previous = entries[1 - current];

  return active.ota_state == ESP_OTA_IMG_VALID && previous.ota_state == ESP_OTA_IMG_UNDEFINED &&
         legacySequence(report.slots, active.ota_seq, previous.ota_seq);
}

Copy checkCardFile(const Manifest& utility, uint8_t* card, Consumer sink = nullptr) {
  if (!cardCheck.submit(utility, card, sink)) {
    return Copy::Missing;
  }

  Copy result;

  while (!cardCheck.take(result, card)) {
    delay(5);
  }

  return result;
}

Copy cardCopy(Consumer sink = nullptr) {
  return checkCardFile(record.images.original, record.images.card, sink);
}

enum class CardProof { None, Reviewed, Read };

// Only exact, independently verified contents qualify for transitions
Decision decide(CardProof proof = CardProof::None, bool retry = false) {
  const auto& images = record.images;
  Plan plan;
  plan.stage = record.stage;
  plan.originalA = images.originalA;
  plan.size = images.candidate.size();
  plan.verified = images.valid(plan.stage, verifySignature);
  plan.legacyB = images.legacyB;
  Snapshot now;
  now.retry = retry;
  now.layoutMatches = report.dest && report.slots == images.slots && !strcmp(report.a->label, images.label);

  if (!plan.verified || !now.layoutMatches) {
    return {Action::Block, record.stage};
  }

  now.running = report.running == report.a ? Slot::A : Slot::B;
  now.boot = report.boot == report.a ? Slot::A : Slot::B;
  now.state = stateOf(report.running);
  now.inactive = stateOf(report.dest);

  if (plan.legacyB && now.running == Slot::A && now.inactive == State::Undefined && !legacyBootPair()) {
    return {Action::Block, record.stage};
  }

  now.health = health.phase;
  now.b = b.matches(images.candidate) ? Image::Candidate :
          b.matches(images.previous) ? Image::Previous : !b.size && b.erasedTail ? Image::Empty : Image::Unknown;

  if (record.stage == Stage::Start && a.matches(images.original)) {
    now.a = images.originalA;
  } else if (a.matches(images.candidate)) {
    now.a = Image::Candidate;
  } else if (!a.size && a.erasedTail) {
    now.a = Image::Empty;
  } else if (a.matches(images.original)) {
    const bool restored = record.stage == Stage::Restoring || record.stage == Stage::Reverting;
    now.a = !restored || a.erasedTail ? images.originalA : Image::Unknown;
  }

  const auto& running = now.running == Slot::A ? a : b;
  const auto& expected = running.matches(images.candidate) ? images.candidate : images.previous;

  if (expected.version() != otaVersion || !running.matches(expected)) {
    return {Action::Block, record.stage};
  }

  // Only the initial preview may consume the completed background check
  if (proof == CardProof::Reviewed && plan.stage == Stage::Start) {
    now.copy = Copy::Verified;
  }

  Decision decision = next(plan, now);

  if (proof == CardProof::Read && decision.action == Action::WaitCard) {
    now.copy = cardCopy();
    decision = next(plan, now);
  }

  return decision;
}

bool replacingLegacyB() {
  return record.interruptedSetup() && report.running == report.b && report.boot == report.b &&
         report.recorded && otaVersion == RestoreCatalog::firstCompactBuild;
}

// scan checks the full layout and both images. stateOf checks the CRC of
// each boot record via the SDK before the sequence numbers can be used
bool readHandoff(Handoff& proof) {
  esp_ota_select_entry_t entries[2];

  if (!scan() || !replacingLegacyB() || !bootRecords(entries)) {
    return false;
  }

  const unsigned older = entries[0].ota_seq < entries[1].ota_seq ? 0 : 1;
  const auto& previous = entries[older];
  const auto& current = entries[1 - older];

  if (previous.ota_state != ESP_OTA_IMG_VALID || current.ota_state != uint32_t(report.imageState)) {
    return false;
  }

  proof = {previous.ota_seq, current.ota_seq, stateOf(report.a), stateOf(report.b),
           health.phase, report.slots, report.a->label};

  return true;
}

uint8_t reviewedTag[sizeof(Record::tag)];

const char* recoverSetup(bool finish) {
  Manifest replacement;
  Handoff proof;

  if (reload() != Status::Active || !replacingLegacyB() || health.phase != BootHealth::Passed) {
    return journal.reason("Recheck recovery journal");
  }

  if (!describe(replacement, otaVersion)) {
    return "Check signed release on Mac";
  }

  if (!readHandoff(proof) || !proof.matches(record, a, b, replacement, verifySignature)) {
    return "Recovery mismatch - keep A";
  }

  if (!journal.ready(stepBytes)) {
    return journal.error;
  }

  if (!finish) {
    memcpy(reviewedTag, record.tag, sizeof(reviewedTag));

    return nullptr;
  }

  if (!proof.finish(journal, reviewedTag, a, b, replacement, verifySignature)) {
    return journal.reason("Check recovery journal");
  }

  return "Setup complete - A retained";
}

bool confirmable() {
  const Status status = reload();

  if (status == Status::Active) {
    if (replacingLegacyB()) {
      if (lastProof && millis() - lastProof < 10000) {
        return false;
      }

      lastProof = millis();
      Manifest replacement;
      Handoff proof;

      if (!describe(replacement, otaVersion)) {
        return false;
      }

      if (readHandoff(proof) && proof.matches(record, a, b, replacement, verifySignature)) {
        return true;
      }
    } else if (scan() && decide().action == Action::ConfirmRunning) {
      return true;
    }
  } else if (status == Status::Idle) {
    // A legacy installer could only check ADV1. Obtain the signed cycle profile before accepting it
    if (lastProof && millis() - lastProof < 10000) {
      return false;
    }

    lastProof = millis();
    Manifest current;

    if (!describe(current, otaVersion)) {
      return false;
    }

    Contents running;

    if (current.valid(Kind::Release, verifySignature) &&
        inspectFlash(report.running, block, sizeof(block), running) && running.matches(current)) {
      return true;
    }
  }

  health.phase = BootHealth::Blocked;

  return false;
}

BackupTicket backup;
CopyReview copyReview;
constexpr char savedBackup[] = "Copy verified - reopen OTA";

void beginBackup(bool save) {
  archiveAllowed = awaitingHealth = false;
  show(Checking);
  page = Result;
  Manifest image = {};

  if (!idle() || !linked || !otaVersion || health.phase != BootHealth::Passed ||
      reload() != Status::Idle || !scan() || !report.recorded || report.running != report.b ||
      report.imageState != ESP_OTA_IMG_VALID || !describe(image, otaVersion) || !b.matches(image)) {
    message = "Recheck B, Mac and journal";

    return;
  }

  if (identifyA(a, image, describe) != Image::Utility || !backupSource(a, image, verifySignature)) {
    message = "Need signed utility in A";

    return;
  }

  if (save) {
    if (!backup.current(millis(), NoticeLog::mountId.load()) || !backup.matches(image, record.generation)) {
      message = "Backup changed - reopen OTA";

      return;
    }
  } else {
    backup = {};
    backup.image = image;
    backup.generation = record.generation;
  }

  if (!cardCheck.submit(image, backup.card, nullptr, save ? CardCheck::Save : CardCheck::Preview,
                        save ? report.a : nullptr, backup.mount)) {
    message = "Check microSD - reopen OTA";

    return;
  }

  page = save ? SavingBackup : InspectBackup;
}

void pollBackup() {
  if (page == ConfirmBackup) {
    if (!linked || NoticeLog::state.load() != NoticeLog::Ready ||
        !backup.current(millis(), NoticeLog::mountId.load())) {
      page = Result;
      message = "Backup expired - reopen OTA";
    }

    return;
  }

  Copy status;

  if (!cardCheck.take(status, backup.card)) {
    return;
  }

  page = Result;

  switch (cardCheck.outcome) {
    case BackupResult::Offer:
      backup.freeBytes = cardCheck.freeBytes;
      backup.mount = cardCheck.mount;
      backup.opened = millis();
      page = ConfirmBackup;
      break;
    case BackupResult::Present: message = "Copy already verified"; break;
    case BackupResult::Conflict: message = "Different file - kept intact"; break;
    case BackupResult::Temporary: message = "Check /Utilities/ADBACK.TMP"; break;
    case BackupResult::NoSpace: message = "Not enough space on microSD"; break;
    case BackupResult::WriteFailed: message = "Write failed - check microSD"; break;
    case BackupResult::VerifyFailed: message = "Copy failed verification"; break;
    case BackupResult::Saved: message = savedBackup; break;
    default: message = "Cannot verify microSD"; break;
  }
}

const char* prepare(const RestoreBuild* restore) {
  if (!scan() || reload() != Status::Idle || health.phase != BootHealth::Passed ||
      report.imageState != ESP_OTA_IMG_VALID) {
    return journal.reason("Recheck boot and journal");
  }

  if (!journal.ready(sizeof(Binding))) {
    return journal.error;
  }

  auto& images = record.images;
  images.slots = report.slots;
  strcpy(images.label, report.a->label);

  if (mode == Mode::Bootstrap) {
    if (report.running != report.a || !b.build || b.build >= otaVersion ||
        !describe(images.previous, b.build) || !b.matches(images.previous) ||
        !describe(images.candidate, otaVersion) || !a.matches(images.candidate)) {
      return "Cannot verify A and B";
    }

    images.legacyB = stateOf(report.b) == State::Undefined;

    if (images.legacyB && record.generation) {
      return "No confirmed backup";
    }

    images.originalA = Image::Reserve;
    images.original = images.candidate;
    record.stage = Stage::TestingA;

    return decide().action == Action::CopyToB ? nullptr : "No confirmed backup";
  }

  if (report.running != report.b || !describe(images.previous, otaVersion) || !b.matches(images.previous) ||
      !describe(images.candidate, wanted) || !images.candidate.valid(Kind::Release, verifySignature) ||
      !acceptsImage(images.candidate.bytes, otaVersion, wanted, slotSize, restore)) {
    return "Recheck signed release";
  }

  images.originalA = identifyA(a, images.original, describe);

  if (images.originalA == Image::Unknown) {
    return "Unknown A - kept intact";
  }

  if (images.originalA == Image::Utility) {
    return nullptr;
  }

  return decide().action == Action::WriteA ? nullptr : "Check backup in A";
}

struct Flash {
  const esp_partition_t* dest;
  esp_ota_handle_t handle;

  bool begin() {
    return health.phase == BootHealth::Passed && report.dest == dest &&
           dest != report.running && report.running == esp_ota_get_running_partition() &&
           report.running == esp_ota_get_boot_partition() && stateOf(report.running) == State::Valid &&
           journal.ready(!memcmp(record.format, "ADJ1", 4) && record.stage == Stage::WritingB ?
                         sizeof(Binding) : stepBytes) && esp_ota_begin(dest, dest->size, &handle) == ESP_OK;
  }

  bool write(size_t offset, const uint8_t* data, size_t n) {
    return esp_ota_write_with_offset(handle, data, n, offset) == ESP_OK;
  }

  bool matches(const uint8_t* first, uint32_t size, const uint8_t* expected) {
    return Ota::matches(dest, first, size, expected, block);
  }

  bool end() { return esp_ota_end(handle) == ESP_OK; }
  void abort() {
    esp_ota_abort(handle);
    // Only scrub a failed write while we still own the exact handle's inactive slot
    if (dest == report.dest && dest != report.running && report.running == esp_ota_get_running_partition() &&
        report.running == esp_ota_get_boot_partition() && stateOf(report.running) == State::Valid) {
      esp_partition_erase_range(dest, 0, dest->size);
    }
  }
};

Transfer<Flash> writer;

bool writeChunk(const uint8_t* bytes, size_t count) {
  return writer.append(bytes, count);
}

// The journal must survive a readback before the first erase and before changing the boot selection
const char* selectBoot(Action boot, bool retry = false) {
  const auto decision = decide(CardProof::None, retry);

  if (decision.action != boot) {
    return "Boot state changed";
  }

  if (!(boot == Action::BootA ? a : b).erasedTail) {
    return "Slot tail not erased";
  }

  if ((record.stage != decision.intent && !persist(decision.intent)) || !journal.ready(stepBytes)) {
    return journal.error;
  }

  if (esp_ota_set_boot_partition(report.dest) != ESP_OK) {
    return "Boot selection failed";
  }

  if (esp_ota_get_boot_partition() != report.dest) {
    return "Boot readback failed";
  }

  show(Reboot);
  delay(900);
  ESP.restart();

  return "Restart required";
}

const char* activate(Action boot) {
  show(Checking);

  if (!writer.finish() || !scan() || report.dest != writer.flash.dest) {
    return "Flash verification failed";
  }

  return selectBoot(boot);
}

const char* download(const RestoreBuild* restore) {
  uint8_t request[41], aad[32];
  const size_t n = firmwareRequest(request, otaVersion, wanted, restore);

  if (!Control::connectMac(false)) {
    return "Connection failed";
  }

  auto& client = *Control::link;
  memcpy(aad, Control::aad, 16);

  if (!DeckWire::send(client, gcm, aad, frame, request, n, 0)) {
    return "Request failed";
  }

  const int length = DeckWire::receive(client, gcm, aad, frame, block, sizeof(Manifest::bytes), 9000);
  const Manifest& candidate = record.images.candidate;

  if (length != candidate.length || memcmp(block, candidate.bytes, length) ||
      !candidate.valid(Kind::Release, verifySignature) ||
      !acceptsImage(candidate.bytes, otaVersion, wanted, slotSize, restore)) {
    return "Release changed";
  }

  if (!scan() || decide(CardProof::Read).action != Action::WriteA ||
      (restore && catalog.expired(millis()))) {
    return "Recheck A and microSD";
  }

  writer.prepare(candidate);
  writer.flash.dest = report.a;
  progress = 0;
  show(Writing);
  uint32_t last = millis();

  for (uint32_t pos = 0; pos < candidate.size(); pos += blockSize) {
    const size_t count = min(size_t(candidate.size() - pos), blockSize);
    const int got = DeckWire::receive(client, gcm, aad, frame, block, count, 9000, 1 + pos / blockSize);
    M5Cardputer.update();
    const bool cancel = M5Cardputer.Keyboard.isKeyPressed('`');

    if (cancel || got != int(count)) {
      writer.cancel();

      return cancel ? "Update cancelled" : "Transfer interrupted";
    }

    if (!pos && !persist(Stage::WritingA)) {
      return journal.error;
    }

    if (!writeChunk(block, count)) {
      writer.cancel();

      return journal.reason("Cannot write A");
    }

    progress = writer.offset * 100 / candidate.size();

    if (millis() - last >= 120) {
      last = millis();
      ::draw();
    }

    delay(1);
  }

  client.stop();

  return activate(Action::BootA);
}

const char* copyToB() {
  if (record.stage != Stage::WritingB && !persist(Stage::WritingB)) {
    return journal.error;
  }

  const Manifest& candidate = record.images.candidate;
  writer.prepare(candidate);
  writer.flash.dest = report.b;
  progress = 0;
  show(CopyingB);
  uint32_t last = millis();

  for (uint32_t pos = 0; pos < candidate.size(); pos += blockSize) {
    const size_t n = min(size_t(candidate.size() - pos), blockSize);

    if (esp_partition_read(report.a, pos, block, n) != ESP_OK || !writeChunk(block, n)) {
      writer.cancel();

      return journal.reason("B write failed - keep A");
    }

    progress = writer.offset * 100 / candidate.size();

    if (millis() - last >= 120) {
      last = millis();
      ::draw();
    }

    delay(1);
  }

  return activate(Action::BootB);
}

const char* resume(bool retry = false) {
  if (reload() != Status::Active || !scan() || health.phase != BootHealth::Passed) {
    return journal.reason("Check OTA journal");
  }

  auto decision = decide(CardProof::Read, retry);

  if (retry && !preview.matches(record.generation, decision.action)) {
    return "Recovery changed - reopen OTA";
  }

  if (decision.action == Action::BootA || decision.action == Action::BootB) {
    return retry ? selectBoot(decision.action, true) : "Verified - U to resume";
  }

  if (decision.action == Action::CopyToB) {
    return copyToB();
  }

  if (decision.action == Action::WaitCard) {
    return "Insert same card - retry";
  }

  if (decision.action == Action::KeepA) {
    return "B failed - keep A";
  }

  if (decision.action == Action::RestoreUtility) {
    if (record.stage != decision.intent && !persist(decision.intent)) {
      return journal.error;
    }

    writer.prepare(record.images.original);
    writer.flash.dest = report.a;
    show(ReturningUtility);

    if (cardCopy(writeChunk) != Copy::Verified || !writer.finish()) {
      writer.cancel();

      return journal.reason("Restore failed - B safe");
    }

    if (!scan()) {
      return "Check restored utility";
    }

    decision = decide();
  }

  const bool rolledBack = decision.action == Action::RolledBack;

  if (!rolledBack && decision.action != Action::Complete) {
    return "OTA stopped - check slots";
  }

  const bool restored = record.images.originalA == Image::Utility;

  // Keep the verified result in RAM for the screen after the journal is cleared
  if (restored && !rolledBack && (record.stage != Stage::Restoring || !a.erasedTail ||
      !restoredUtility.capture(a, record.images.original, verifySignature))) {
    return "Check restored utility";
  }

  if (!clear()) {
    return journal.error;
  }

  if (!reclaimBinding(journal, record, verifySignature)) {
    return rolledBack ? "Rolled back - cleanup pending" : "OTA done - cleanup pending";
  }

  return rolledBack ? "Rolled back to B" : restored ? utilityReady : "B valid - reserve in A";
}

void service() {
  if (!resumeDue || page != Closed) {
    return;
  }

  resumeDue = false;
  const Status status = reload();

  if (status == Status::Idle) {
    // Retry interrupted retirement only after a healthy boot with the OTA menu closed
    if (record.generation && !reclaimBinding(journal, record, verifySignature)) {
      message = "OTA idle - cleanup pending";
      page = Result;
    }

    return;
  }

  archiveAllowed = awaitingHealth = false;
  mode = Mode::Resume;

  if (status == Status::Damaged) {
    message = journal.reason("OTA journal damaged");
  } else if (replacingLegacyB()) {
    message = "Recovery - Esc then U";
  } else {
    fromA = report.running == report.a;
    wanted = record.images.candidate.version();
    show(Checking);
    message = resume();
  }

  page = Result;
}

void finishReview(bool restore) {
  if (restore) {
    catalog.opened = millis();
  }

  page = restore ? ConfirmRestore : Review;
}

void review(const RestoreBuild* restore) {
  show(Checking);
  message = prepare(restore);
  const auto& images = record.images;

  if (message) {
    page = Result;
  } else if (images.originalA == Image::Utility) {
    if (!copyReview.begin(cardCheck, images.original, images.card, restore != nullptr)) {
      beginBackup(false);
    }
  } else {
    finishReview(restore != nullptr);
  }
}

void pollReview() {
  using ResultType = CopyReview::Result;
  const auto result = copyReview.poll(cardCheck, record.images.card, linked);

  if (result == ResultType::Waiting) {
    return;
  }

  page = Result;

  if (result == ResultType::Offline) {
    message = "Mac offline";
  } else if (result == ResultType::NeedBackup) {
    beginBackup(false);
  } else if (decide(CardProof::Reviewed).action != Action::WriteA) {
    message = "Check backup in A";
  } else {
    finishReview(result == ResultType::Restore);
  }
}

bool reviewing() {
  mode = Mode::Update;
  fromA = report.running == report.a;
  const Status status = reload();

  if (status == Status::Damaged || health.phase != BootHealth::Passed) {
    awaitingHealth = status != Status::Damaged;
    message = status == Status::Damaged ? journal.reason("OTA journal damaged") : "Finish self-test first";
  } else if (status == Status::Active && replacingLegacyB()) {
    mode = Mode::RecoverSetup;
    resumeDue = false;
    wanted = otaVersion;
    show(Checking);
    message = recoverSetup(false);
    page = message ? Result : Review;
  } else if (status == Status::Active) {
    mode = Mode::Resume;
    resumeDue = false;
    wanted = record.images.candidate.version();
    show(Checking);
    preview = {record.generation, scan() ? decide(CardProof::Read, true).action : Action::Block};

    if (preview.action == Action::WaitCard) {
      message = "Insert same card - reopen OTA";
    } else if (preview.action == Action::KeepA) {
      message = "B failed - keep A";
    } else if (!preview.operation()) {
      message = "Check slots and original card";
    } else {
      page = Review;

      return true;
    }

    page = Result;
  } else if (!report.recorded) {
    message = "No boot record - D for details";
  } else if (!fromA && report.imageState == ESP_OTA_IMG_UNDEFINED) {
    mode = Mode::ValidateB;
    wanted = otaVersion;
    page = Review;
  } else if (fromA) {
    mode = Mode::Bootstrap;
    wanted = otaVersion;
    review(nullptr);
  } else if (report.imageState != ESP_OTA_IMG_VALID) {
    message = "Check boot state - D for details";
  } else {
    archiveAllowed = true;

    if (!available()) {
      return false;
    }

    review(nullptr);
  }

  return true;
}

const char* start(const RestoreBuild* restore) {
  if (mode == Mode::RecoverSetup) {
    return recoverSetup(true);
  }

  if (mode == Mode::Resume) {
    resumeDue = false;

    return resume(true);
  }

  if (mode == Mode::ValidateB) {
    Manifest running;

    if (reload() != Status::Idle || !scan() || !report.recorded || report.running != report.b ||
        report.imageState != ESP_OTA_IMG_UNDEFINED || !describe(running, otaVersion) ||
        !b.matches(running) || esp_ota_mark_app_valid_cancel_rollback() != ESP_OK ||
        stateOf(report.b) != State::Valid) {
      return journal.reason("Cannot validate B");
    }

    return "B validated - reopen OTA";
  }

  if (mode == Mode::Bootstrap) {
    if (!scan() || decide().action != Action::CopyToB || !persist(Stage::TestingA)) {
      return journal.reason("Cannot confirm A");
    }

    return resume();
  }

  const char* result = download(restore);
  Control::link->stop();

  if (!journal.error && record.stage == Stage::WritingA && reload() == Status::Active &&
      record.stage == Stage::WritingA &&
      scan() && (!a.size || a.matches(record.images.original))) {
    return resume();
  }

  return result;
}
}
}
