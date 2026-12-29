#pragma once

namespace GitMonitor {
constexpr uint8_t op = 30;
enum State : uint8_t { Loading, Ready, None, Ambiguous, Unavailable };
enum Forge : uint8_t { Checking, GitHub, GitLab, Untracked, Unsupported, Offline };
enum Check : uint8_t { NoCI, Pending, Running, Passed, Failed, Skipped, Cancelled, Manual, Different, Unknown };

struct Target {
  uint8_t operation, agent, key[8];
};

struct Snapshot {
  Target target;
  uint8_t state, flags;
  uint32_t changed, counts[4];
  char repository[80], branch[96], sync[40];
  uint8_t forge, review, ci, issues;
  uint32_t number;
  uint8_t head[8];
};

static_assert(sizeof(Target) == 10 && sizeof(Snapshot) == 264, "Git snapshot wire size");

// Only this worker owns its socket and reply until busy becomes false
struct Transfer {
  IPAddress ip;
  bool remote, ok;
  Target request;
  Snapshot reply;
  std::atomic<bool> busy{false};

  bool fetch() {
    WiFiClient local;
    WiFiClientSecure secure;

    if (remote ? !Remote::connect(secure) : !local.connect(ip, 8765, 1800)) {
      return false;
    }

    WiFiClient& client = remote ? static_cast<WiFiClient&>(secure) : local;
    uint8_t aad[32], frame[sizeof(Snapshot) + 30];
    mbedtls_gcm_context ctx;
    mbedtls_gcm_init(&ctx);
    const bool received = !mbedtls_gcm_setkey(&ctx, MBEDTLS_CIPHER_ID_AES, pairKey, 256) &&
      DeckWire::challenge(client, aad, 5000) &&
      DeckWire::send(client, ctx, aad, frame, reinterpret_cast<const uint8_t*>(&request), sizeof(request), 0) &&
      DeckWire::receive(client, ctx, aad, frame, reinterpret_cast<uint8_t*>(&reply), sizeof(reply), 7000) == sizeof(reply);
    mbedtls_gcm_free(&ctx);
    client.stop();

    return received && !memcmp(&reply.target, &request, sizeof(request)) && reply.state <= Unavailable &&
      !reply.repository[79] && !reply.branch[95] && !reply.sync[39] &&
      reply.forge <= Offline && reply.review <= 5 && reply.ci <= Unknown && reply.issues <= 3;
  }

  static void worker(void* arg) {
    auto& job = *static_cast<Transfer*>(arg);
    job.ok = job.fetch();
    job.busy.store(false);
    vTaskDelete(nullptr);
  }

  bool start(const Target& target) {
    ip = macIP;
    remote = Remote::active;
    request = target;
    busy.store(true);

    if (xTaskCreate(worker, "deck-git", 14336, this, 1, nullptr) != pdPASS) {
      busy.store(false);

      return false;
    }

    return true;
  }
} transfer;

bool active, waiting, watchingCI;
Snapshot current;
uint32_t nextPoll, sentAt, lastReply;
int started;

void observeCI(const Snapshot& next) {
  if (next.state != Ready || !next.head[0] || memcmp(current.head, next.head, sizeof(next.head)) ||
      strcmp(current.branch, next.branch) || strcmp(current.repository, next.repository)) {
    watchingCI = false;
  }

  if (next.state != Ready || next.forge == Checking) {
    return;
  }

  if (watchingCI && next.ci == Failed) {
    const auto agent = Alerts::AgentId(next.target.agent);
    Alerts::watches[agent].enqueue(agent, SoundFiles::Error);
  }

  watchingCI = next.ci == Pending || next.ci == Running;
}

void update() {
  const Agent& list = agents[selected];
  const bool visible = active && !Settings::dark && !Settings::active && !Diagnostics::active &&
    !SessionPicker::active && Ota::page == Ota::Closed && Inbox::page == Inbox::Closed &&
    WifiMenu::page == WifiMenu::Closed && (Control::page == Control::Closed || Control::page == Control::Probe);

  if (!visible || !linked || !list.count) {
    current.target.operation = 0;
    current.state = Loading;
    watchingCI = false;
    waiting = false;

    return;
  }

  const uint32_t now = millis();
  const Row& row = list.rows[list.index];

  // Invalidate the old view immediately, even when its request is still running
  if (current.target.operation != op || current.target.agent != selected || memcmp(current.target.key, row.key, 8)) {
    current.target.operation = op;
    current.target.agent = selected;
    memcpy(current.target.key, row.key, 8);
    current.state = Loading;
    watchingCI = false;
    waiting = false;
    nextPoll = now;
    started = tick;
  }

  if (current.state == Ready && now - lastReply >= 15000) {
    current.state = Loading;
  }

  if (transfer.busy.load()) {
    return;
  }

  if (waiting) {
    waiting = false;

    if (transfer.ok && now - sentAt < 15000) {
      observeCI(transfer.reply);
      current = transfer.reply;
      lastReply = sentAt;
    } else {
      current.state = Unavailable;
    }

    const bool loading = current.state == Loading || (current.state == Ready && current.forge == Checking);
    nextPoll = now + (loading ? 1200 : 5000);
  }

  if (int32_t(now - nextPoll) >= 0) {
    sentAt = now;
    waiting = transfer.start(current.target);

    if (!waiting) {
      current.state = Unavailable;
      nextPoll = now + 5000;
    }
  }
}

void drawForge(uint16_t muted) {
  if (current.forge != GitHub && current.forge != GitLab) {
    const char* messages[] = {"Checking CI...", "", "", "No matching upstream", "Unsupported remote", "CI unavailable"};
    text(messages[current.forge], 120, 94, current.forge == Offline ? TFT_YELLOW : muted);

    return;
  }

  const bool github = current.forge == GitHub;
  const char* reviews[] = {"None", "Open", "Draft", "Merged", "Closed", "Multiple"};
  const char* checks[] = {"None", "Pending", "Running", "Passed", "Failed", "Skipped", "Cancelled",
                          "Manual", "Other SHA", "Unknown"};
  String label = github ? "PR " : "MR ";

  if (current.number) {
    label += String(github ? "#" : "!") + current.number + " ";
  }

  label += reviews[current.review];
  const uint16_t ci = current.ci == Passed ? 0x77d8 : current.ci == Failed ? 0xfbef :
                      current.ci == NoCI || current.ci == Unknown ? muted : TFT_YELLOW;
  box(2, 84, 140, 15, 0x2148);
  box(144, 84, 94, 15, 0x2148);
  text(label, 72, 88, current.review ? TFT_WHITE : muted);
  text(String("CI ") + checks[current.ci], 191, 88, ci);
  String detail = github ? "GitHub" : "GitLab";

  if (current.issues & 1) {
    detail += "  Merge conflict";
  }

  if (current.issues & 2) {
    detail += "  Review changes";
  }

  text(detail, 120, 103, current.issues ? TFT_YELLOW : muted);
}

void draw() {
  const Agent& list = agents[selected];
  const uint16_t accent = colors[selected], muted = 0xb59c;
  const int age = tick - started;
  box(0, 15, 240, 15, 0x2148);
  text("GIT", 15, 19, accent);
  text(names[selected], 215, 19, accent);
  box(0, 114, 240, 21, 0x2148);
  text("F back  Up/Dn chat  1/2 agent  L list", 120, 120, muted);

  if (!linked || !list.count) {
    text(!linked ? "Offline" : list.unavailable ? "Agent unavailable" : "No sessions", 120, 65, muted);

    return;
  }

  SessionPicker::label(list.rows[list.index].title, 33, 19, 25, age, TFT_WHITE);

  if (current.state != Ready || current.target.operation != op) {
    const char* messages[] = {"Checking Git...", "", "No repository", "Multiple worktrees", "Git unavailable"};
    text(messages[current.state], 120, 65, current.state == Ambiguous ? TFT_YELLOW : muted);

    return;
  }

  const bool inferred = current.flags & 1;
  const String files = current.changed ? String("Files ") + current.changed : "Clean";
  SessionPicker::label(current.repository, 6, 32, 37 - files.length(), age, TFT_WHITE);
  text(files, 234 - files.length() * 3, 32, current.counts[3] ? 0xfbef : current.changed ? TFT_YELLOW : 0x77d8);
  SessionPicker::label(current.branch, 6, 43, inferred ? 27 : 38, age, accent);

  if (inferred) {
    text("Inferred", 210, 43, TFT_YELLOW);
  }

  const char* labels[] = {"Staged", "Edits", "New", "Conflict"};
  const uint16_t ink[] = {0x77d8, 0x9e7f, TFT_YELLOW, 0xfbef};

  for (int i = 0; i < 4; i++) {
    const int x = 30 + i * 60;
    const uint32_t count = current.counts[i];
    box(x - 28, 53, 56, 20, 0x18e7);
    text(count > 9999 ? String("9999+") : String(count), x, 54, count ? ink[i] : muted);
    text(labels[i], x, 64, muted);
  }

  text(current.sync, 120, 75, current.flags & 2 ? TFT_YELLOW : TFT_WHITE);
  drawForge(muted);
}
}
