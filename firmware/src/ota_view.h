#pragma once

namespace Ota {
void banner(const String& title, const char* keys, uint16_t panel = 0x2148) {
  box(0, 16, 240, 16, panel);
  text(title, 120, 20, TFT_WHITE);
  box(0, 115, 240, 20, panel);
  text(keys, 120, 121, TFT_WHITE);
}

String pathLabel(uint32_t build) {
  const String versions = versionLabel(otaVersion) + " -> " + versionLabel(build);

  return versions + (versions.length() > 26 ? "  B>A>B" : "   B > A > B");
}

String slotSummary() {
  const auto& images = Cycle::record.images;

  if (images.originalA == Cycle::Image::Utility) {
    return String("A  ") + images.original.name();
  }

  if (images.originalA == Cycle::Image::Reserve) {
    return String("A  AgentDeck ") + versionLabel(images.original.version());
  }

  return "A  Empty";
}

void drawUpdate(bool restore) {
  const bool utility = Cycle::record.images.originalA == Cycle::Image::Utility;
  text(pathLabel(wanted), 120, 37, TFT_WHITE);
  text(slotSummary(), 120, 52, 0x67df);
  text(utility ? "microSD verified - restore to A" : "Keep AgentDeck backup in A", 120, 65, 0x77d8);
  text("2 restarts   2 x 60 s self-test", 120, 81, TFT_WHITE);

  if (restore) {
    const uint32_t elapsed = millis() - catalog.opened;
    const uint32_t left = elapsed < RestoreCatalog::confirmMs ? RestoreCatalog::confirmMs - elapsed : 0;
    banner("RESTORE OLDER FIRMWARE?", "Y restore    Esc cancel", 0x8800);
    text(String("Replace B   Confirm in ") + ((left + 999) / 1000) + " s", 120, 98, TFT_YELLOW);
  } else {
    banner("OTA UPDATE", "Enter install  R archive  D info  Esc");
    text("Replace B   Keep power on", 120, 98, TFT_YELLOW);
  }
}

void drawArchive() {
  const RestoreBuild& row = catalog.current();
  char hash[13];

  for (int i = 0; i < 6; i++) {
    snprintf(hash + 2 * i, 3, "%02x", unsigned(row.hash[i]));
  }

  banner(String("OTA ARCHIVE   ") + (catalog.selected + 1) + "/" + catalog.total, "Enter review    Esc back");
  text(pathLabel(row.version), 120, 39, TFT_WHITE);
  text(String("Tested   ") + row.date + "   " + ((row.size + 1023) / 1024) + " KiB", 120, 55, 0x77d8);
  text(String("SHA256   ") + hash, 120, 70, 0xb59c);
  text("Up/Down select    R reload", 120, 92, 0x67df);
}

void drawResume() {
  using Cycle::Action;
  const auto action = Cycle::preview.action;
  const auto& images = Cycle::record.images;
  const bool utility = images.originalA == Cycle::Image::Utility;
  const bool restore = action == Action::RestoreUtility;
  const bool bootA = action == Action::BootA;
  const bool bootB = action == Action::BootB || action == Action::CopyToB;
  const bool restart = bootA || bootB;
  banner("RESUME OTA", "Enter resume    D info    Esc back");
  text(String("Running ") + slotName(report.running) + "   " + versionLabel(otaVersion), 120, 38, 0x67df);
  text(Cycle::preview.operation(), 120, 54, TFT_WHITE);

  if (utility) {
    text(images.original.name(), 120, 69, 0x67df);
  }

  text(restart ? String("Target  ") + versionLabel(wanted) : restore ? "microSD copy verified" : "No image write",
       120, 83, 0x77d8);
  text(bootA ? "2 restarts   2 x 60 s self-test" : bootB ? "1 restart   60 s self-test" : "No restart",
       120, 99, TFT_YELLOW);
}

void drawReview() {
  if (Cycle::mode == Cycle::Mode::Update) {
    drawUpdate(false);
  } else if (Cycle::mode == Cycle::Mode::Resume) {
    drawResume();
  } else if (Cycle::mode == Cycle::Mode::RecoverSetup) {
    banner("FINISH RECOVERY", "Enter finish    D info    Esc back");
    text("B  v1.30   Self-test passed", 120, 39, 0x77d8);
    text("Keep A  v1.29 as backup", 120, 55, TFT_WHITE);
    text("Close OTA journal only", 120, 72, TFT_YELLOW);
    text("No image write or restart", 120, 94, 0x67df);
  } else if (Cycle::mode == Cycle::Mode::Bootstrap) {
    banner("FINISH OTA SETUP", "Enter copy    D info    Esc back");
    text(String("B  ") + versionLabel(Cycle::record.images.previous.version()) + " -> " +
         versionLabel(otaVersion), 120, 38, TFT_WHITE);
    text("A verified   Self-test passed", 120, 54, 0x77d8);
    const bool legacy = Cycle::record.images.legacyB;
    text(legacy ? "B Undefined   Copy A over B" : "Copy A over B   Keep A as backup",
         120, 70, legacy ? TFT_YELLOW : 0x67df);
    text("1 restart   60 s self-test", 120, 85, TFT_WHITE);
    text("Keep power on", 120, 100, TFT_YELLOW);
  } else {
    banner("RECHECK BOOT B", "Enter verify    D info    Esc back");
    text(String("B  ") + versionLabel(otaVersion) + "   Undefined", 120, 39, TFT_YELLOW);
    text("Check layout and signed image", 120, 57, TFT_WHITE);
    text("Mark B valid only on match", 120, 73, 0x77d8);
    text("No image write or restart", 120, 94, 0x67df);
  }
}

void drawWork() {
  const bool copying = page == CopyingB;
  const bool writing = page == Writing;
  banner("AGENTDECK  OTA", writing ? "Esc cancel    Keep power on" : "Keep power on");
  const char* label = page == LoadingArchive ? "Reading archive..." : page == Connecting ? "Preparing..." :
                      page == Checking ? "Checking images and storage..." : page == Reboot ? "Verified - restarting" :
                      page == ReturningUtility ? "Restoring utility to A" : copying ? "Copying A to B" : "Downloading to A";
  text(label, 120, 49, 0x67df);

  if (writing || copying) {
    box(20, 74, 200, 6, 0x31cb);
    box(20, 74, 2 * progress, 6, 0x67df);
    text(String(progress) + "%", 120, 92, TFT_WHITE);
  } else if (page == ReturningUtility) {
    text(Cycle::record.images.original.name(), 120, 72, TFT_WHITE);
    text("B remains active", 120, 94, 0x77d8);
  } else if (page == Reboot) {
    text(String("Boot ") + slotName(report.dest) + "   " + versionLabel(wanted), 120, 74, TFT_WHITE);
  }
}

void drawBackup() {
  const auto& ticket = Cycle::backup;

  if (page != ConfirmBackup) {
    banner("UTILITY BACKUP", "Keep card and power connected");
    text(ticket.image.name(), 120, 44, 0x67df);
    text(page == SavingBackup ? "Saving and checking copy" : "Checking file and free space",
         120, 66, TFT_WHITE);
    text("A and B stay unchanged", 120, 90, 0x77d8);

    return;
  }

  const uint32_t elapsed = millis() - ticket.opened;
  const unsigned left = elapsed < 60000 ? 60 - elapsed / 1000 : 0;
  banner("SAVE A TO /Utilities?", "Y save copy    Esc cancel");
  text(ticket.image.name(), 120, 35, 0x67df);
  char free[20], line[40];
  Storage::sizeLabel(free, ticket.freeBytes);
  snprintf(line, sizeof(line), "%u bytes   Free %s", unsigned(ticket.image.size()), free);
  text(line, 120, 48, TFT_WHITE);
  text("SHA-256", 120, 61, 0xb59c);

  for (unsigned row = 0; row < 2; ++row) {
    for (unsigned i = 0; i < 16; ++i) {
      snprintf(line + 2 * i, 3, "%02x", unsigned(ticket.image.hash()[row * 16 + i]));
    }

    text(line, 120, 74 + 12 * row, TFT_WHITE);
  }

  text(String("No overwrite   ") + left + " s", 120, 101, TFT_YELLOW);
}

void render() {
  if (details) {
    drawReport();
  } else if (page == InspectBackup || page == ConfirmBackup || page == SavingBackup) {
    drawBackup();
  } else if (page == Archive) {
    drawArchive();
  } else if (page == ConfirmRestore) {
    drawUpdate(true);
  } else if (page == Review) {
    drawReview();
  } else if (page == Result) {
    banner("AGENTDECK  OTA", archiveAllowed ? "B backup  R archive  D info  Esc" : "D info   Esc back");
    text(versionLabel(otaVersion) + "   Run " + slotName(report.running), 120, 41, 0x67df);
    const bool passed = health.phase == BootHealth::Passed;
    text(awaitingHealth && passed ? "Esc to continue" : message, 120, 63, TFT_WHITE);

    if (message == Cycle::savedBackup) {
      text(Cycle::backup.image.name(), 120, 80, 0x77d8);
      text("Esc then U to check updates", 120, 96, 0x67df);
    } else if (message == Cycle::utilityReady) {
      text(String("A  ") + Cycle::restoredUtility.name, 120, 80, 0x77d8);
      text(String("SHA256  ") + Cycle::restoredUtility.prefix, 120, 96, 0x67df);
    } else if (awaitingHealth || !passed) {
      text(healthLabel(), 120, 86, passed ? 0x77d8 : TFT_YELLOW);
    }
  } else {
    drawWork();
  }
}
}
