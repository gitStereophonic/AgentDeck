#pragma once

namespace NoticeView {
using namespace NoticeLog;
constexpr uint16_t muted = 0xb59c;
const char* kinds[] = {"Input", "Done", "Error"};
bool active, editing, failed, diagnostics;
uint8_t probePage;
int field, position, agent = -1, kind = -1;
char project[18];
char previousProject[18];
int previousAgent, previousKind;
uint8_t draftDays;
uint16_t anchor;
bool pinned;
Removal highlighted;
bool confirming, promptShown;

void open() {
  checkCard.store(true);
  active = true;
  editing = failed = pinned = diagnostics = false;
  probePage = 0;
  confirming = promptShown = false;
  highlighted = {};
  position = 0;
}

bool matches(const Event& event) {
  return (agent < 0 || event.agent == agent) && (kind < 0 || event.kind == kind) &&
    (!project[0] || !strcmp(project, event.project));
}

void changeProject(int step) {
  if (!lock || !xSemaphoreTake(lock, 0)) {
    return;
  }

  if (state.load() != Ready) {
    xSemaphoreGive(lock);

    return;
  }

  const char* choice = "";
  const uint32_t oldest = cutoff();

  for (const Event& event : events) {
    const char* name = event.project;

    if (!event.time || event.time < oldest || !*name ||
        (*project && strcmp(name, project) * step <= 0)) {
      continue;
    }

    if (!*choice || strcmp(name, choice) * step < 0) {
      choice = name;
    }
  }

  strcpy(project, choice);
  xSemaphoreGive(lock);
}

void key(Keyboard_Class& keys, const Keyboard_Class::KeysState& input) {
  if (keys.isPressed() != 1) {
    return;
  }

  const char c = input.word.empty() ? 0 : input.word.back();
  const bool back = keys.isKeyPressed('`') || input.del;

  if (!editing && !confirming && (diagnostics || state.load() != Ready) && (c == ',' || c == '/')) {
    diagnostics = true;
    probePage = (probePage + (c == '/' ? 1 : 2)) % 3;

    return;
  }

  if (probePage) {
    if (back || c == 'd' || c == 'j') {
      probePage = 0;
    }

    return;
  }

  if (diagnostics) {
    if (c == 'r') {
      retryMount();
    } else if (c == 'd' || back || c == 'j') {
      diagnostics = false;

      if ((back || c == 'j') && state.load() != Ready) {
        active = false;
      }
    }

    return;
  }

  if (confirming) {
    if (c == 'y' && promptShown && !removing.load() && state.load() == Ready &&
        mountId.load() == highlighted.mount) {
      removal = highlighted;
      removing.store(true);
    }

    confirming = promptShown = false;
    highlighted = {};

    return;
  }

  if (!editing && c == 'x' && highlighted.event.time && !removing.load() &&
      state.load() == Ready && mountId.load() == highlighted.mount) {
    confirming = true;
    promptShown = false;
    pinned = true;
    anchor = highlighted.event.sequence;

    return;
  }

  highlighted = {};

  if (editing && (back || c == 'j')) {
    agent = previousAgent;
    kind = previousKind;
    strcpy(project, previousProject);
  }

  if (c == 'j' || (back && !editing)) {
    active = false;

    return;
  }

  if (back || (editing && input.enter)) {
    if (!back && draftDays != retention.load()) {
      if (layout.putUChar(preference, draftDays) != 1) {
        failed = true;

        return;
      }

      retention.store(draftDays);
    }

    editing = false;

    return;
  }

  if (c == 'f' && !editing) {
    previousAgent = agent;
    previousKind = kind;
    strcpy(previousProject, project);
    editing = true;
    failed = false;
    field = 0;
    draftDays = retention.load();

    return;
  }

  const int vertical = c == ';' ? -1 : c == '.' ? 1 : 0;

  if (!editing) {
    if (c == 'r') {
      retryMount();
    } else if (c == 'd' && state.load() == Ready) {
      diagnostics = true;
    } else if (c == 'a') {
      agent = kind = -1;
      project[0] = 0;
      position = 0;
      pinned = false;
    } else if (vertical || input.space) {
      position = max(0, position + (input.space ? 3 : vertical));
      pinned = false;
    }

    return;
  }

  const int step = c == ',' ? -1 : c == '/' ? 1 : 0;

  if (vertical) {
    field = (field + vertical + 4) % 4;
  } else if (step) {
    position = 0;
    pinned = false;

    if (field == 0) {
      agent = (agent + 1 + step + 3) % 3 - 1;
    } else if (field == 1) {
      changeProject(step);
    } else if (field == 2) {
      kind = (kind + 1 + step + 4) % 4 - 1;
    } else {
      const int current = draftDays == 1 ? 0 : draftDays == 7 ? 1 : 2;
      draftDays = days[(current + step + 3) % 3];
    }
  }
}

void filters() {
  const char* labels[] = {"Agent", "Project", "Event", "Keep"};
  box(0, 16, 240, 16, 0x2148);
  text("LOG FILTERS", 120, 20, TFT_WHITE);

  for (int i = 0; i < 4; i++) {
    const int y = 34 + i * 19;

    if (field == i) {
      box(0, y, 240, 18, 0x29cb);
    }

    text(labels[i], 35, y + 5, field == i ? TFT_WHITE : muted);
  }

  text(agent < 0 ? "All" : names[agent], 154, 39, agent < 0 ? muted : colors[agent]);
  caption(*project ? project : "All", 154, 58, 17, 0, TFT_WHITE);
  text(kind < 0 ? "All" : kinds[kind], 154, 77, TFT_WHITE);
  text(String(int(draftDays)) + (draftDays == 1 ? " day" : " days"), 154, 96, TFT_WHITE);
  const bool shorter = draftDays < retention.load();
  text(failed ? "Cannot save" : shorter ? "Enter expires older data  Esc cancel" :
    "Up/Down  < > change  Enter save  Esc", 120, 121, failed || shorter ? TFT_YELLOW : muted);
}

void drawProbes(State status, const Recovery& info) {
  char line[48];
  const bool requested = status == Ready ? info.lastRequested : info.requested;
  snprintf(line, sizeof(line), "microSD  %s  Try %u", requested ? "Requested" : "Auto", unsigned(info.attempts));
  text(line, 120, 20, TFT_WHITE);
  const bool signals = probePage == 2;
  text(signals ? "< stats   > status   Esc back" : "< status   > MISO   Esc back", 120, 121, muted);

  if (info.trace.fast.result == ResetResult::Skipped) {
    text("No probe data for this try", 120, 68, muted);

    return;
  }

  text(signals ? "Bus   Byte  Hex   MISO    Result" : "Bus    00   FF  Oth  Max  Win Stop ", 120, 36, muted);
  const Probe* probes[] = {&info.trace.fast, &info.trace.slow, &info.trace.gpio, &info.trace.reselect};
  const char* buses[] = {"400", "100", "GPIO", "CS+"};
  const bool retried = info.trace.reselect.result != ResetResult::Skipped;
  const unsigned count = retried ? 4 : 3;

  for (unsigned i = 0; i < count; ++i) {
    const Probe& p = *probes[i];

    if (signals) {
      char samples[7] = "-", position[6] = "-", hex[3] = "-";

      if (p.bytes) {
        for (unsigned bit = 0; bit < 6; ++bit) {
          samples[bit] = '0' + ((p.miso >> (5 - bit)) & 1);
        }
      }

      if (p.singleAt) {
        snprintf(position, sizeof(position), "%u", unsigned(p.singleAt));
        snprintf(hex, sizeof(hex), "%02X", unsigned(p.singleValue));
      }

      snprintf(line, sizeof(line), "%-4s  %4s  %3s  %6s   %-6s", buses[i], position, hex, samples, p.label());
    } else if (p.bytes) {
      snprintf(line, sizeof(line), "%-4s %4u %4u %4u %4u %4u %-5s", buses[i], unsigned(p.zeros),
               unsigned(p.ones), p.other(), unsigned(p.maxFF), unsigned(p.eligibleFF), p.reason());
    } else {
      snprintf(line, sizeof(line), "%-4s %4s %4s %4s %4s %4s %-5s", buses[i], "-", "-", "-", "-", "-", p.label());
    }

    const int y = retried ? 48 + i * 13 : 51 + i * 16;
    text(line, 120, y, blocked(p.result) ? TFT_YELLOW : TFT_WHITE);
  }

  const Probe& gpio = info.trace.gpio;

  if (signals && retried) {
    snprintf(line, sizeof(line), "CS high  %u B    GPIO wait +%u B", unsigned(info.trace.deselected),
             unsigned(gpio.bytes - gpio.waitAt));
  } else if (signals && gpio.waitAt) {
    snprintf(line, sizeof(line), "Wait after %u  +%u bytes  %u ms", unsigned(gpio.waitAt),
             unsigned(gpio.bytes - gpio.waitAt), unsigned(gpio.elapsed));
  } else if (signals) {
    snprintf(line, sizeof(line), "No extended GPIO wait");
  } else if (retried) {
    snprintf(line, sizeof(line), "ms  %u / %u / %u / %u", unsigned(info.trace.fast.elapsed),
             unsigned(info.trace.slow.elapsed), unsigned(gpio.elapsed), unsigned(info.trace.reselect.elapsed));
  } else {
    snprintf(line, sizeof(line), "ms  %u / %u / %u", unsigned(info.trace.fast.elapsed),
             unsigned(info.trace.slow.elapsed), unsigned(gpio.elapsed));
  }

  text(line, 120, 101, muted);
}

void drawStorage(State status, const Recovery& info) {
  if (probePage) {
    drawProbes(status, info);

    return;
  }

  const char* messages[] = {"Card init failed", "Cannot read card ID", "Cannot mount FAT/exFAT",
                            "Cannot read or write log", "Card link lost", "Different card detected"};
  const bool ready = status == Ready;
  const bool waiting = status == NoCard || status == FileError;
  const bool probed = info.trace.fast.result != ResetResult::Skipped;
  const uint32_t now = millis();
  const unsigned seconds = (info.remaining(now) + 999) / 1000;
  char line[48];
  const char* title = ready ? (info.recoveries ? "Recovered" : "Ready") :
    status == Loading ? "Connecting" : status == Unavailable ? "Worker unavailable" : "Offline";
  text("microSD", 32, 20, TFT_WHITE);
  text(title, 169, 20, ready ? colors[1] : TFT_YELLOW);
  snprintf(line, sizeof(line), "Tries %u   Recoveries %u", unsigned(info.attempts), unsigned(info.recoveries));
  text(line, 120, 36, muted);
  snprintf(line, sizeof(line), "Init %u kHz   Data %u MHz", unsigned(SD_MAX_INIT_RATE_KHZ), unsigned(info.mhz));
  text(line, 120, 49, muted);

  if (info.failures) {
    snprintf(line, sizeof(line), "Last: %s", messages[info.problem]);
    text(line, 120, 64, ready ? muted : TFT_YELLOW);
    snprintf(line, sizeof(line), "SD %02X / %02X   %u s ago", unsigned(info.code), unsigned(info.data),
             unsigned((now - info.failedAt) / 1000));
    text(line, 120, 77, TFT_WHITE);
  } else {
    text(ready ? "No errors since boot" : "Waiting for card", 120, 69, muted);
  }

  if (waiting && info.waitMs) {
    snprintf(line, sizeof(line), "Auto retry in %u s", seconds);
    text(line, 120, 91, colors[1]);

    if (!probed && info.needsReset(SD_CARD_ERROR_CMD0)) {
      text("Waiting to check SPI", 120, 103, muted);
    }
  } else if (waiting) {
    text(info.problem == Changed ? "Restore card or reboot to switch" : "Check card before retry",
         120, 96, TFT_YELLOW);
  } else if (ready && info.failures) {
    snprintf(line, sizeof(line), "%s  Errors %u  Last %u MHz",
      info.lastRequested ? "Requested" : "Auto", unsigned(info.failures), unsigned(info.failedMHz));
    text(line, 120, probed ? 91 : 96, muted);
  }

  if (probed) {
    if (info.trace.reselect.result != ResetResult::Skipped) {
      snprintf(line, sizeof(line), "GPIO:%s  CS+:%s  %u B", info.trace.gpio.label(),
               info.trace.reselect.label(), unsigned(info.trace.deselected));
    } else {
      snprintf(line, sizeof(line), "400:%s 100:%s GPIO:%s",
               info.trace.fast.label(), info.trace.slow.label(), info.trace.gpio.label());
    }

    text(line, 120, 103, ready ? muted : TFT_YELLOW);
  }

  text(waiting ? "< MISO  > stats  R retry  Esc back" : ready ? "< MISO  > stats  M storage  Esc back" :
       "< MISO  > stats  Esc back", 120, 121, muted);
}

void draw() {
  promptShown = false;

  if (editing) {
    filters();

    return;
  }

  box(0, 16, 240, 16, 0x2148);
  box(0, 115, 240, 20, 0x2148);

  if (!lock || state.load() == Unavailable) {
    drawStorage(Unavailable, {});

    return;
  }

  if (!xSemaphoreTake(lock, 0)) {
    return;
  }

  const State status = state.load();

  if (diagnostics || status != Ready) {
    const Recovery info = NoticeLog::display;
    xSemaphoreGive(lock);
    confirming = false;
    highlighted = {};
    drawStorage(status, info);

    return;
  }

  Event page[3];
  int count = 0, first = 0;
  const uint32_t oldest = cutoff();
  uint8_t slots[capacity];

  for (int i = 0; i < capacity; i++) {
    const int slot = (next + capacity - 1 - i) % capacity;
    const Event& event = events[slot];

    if (event.time && event.time >= oldest && matches(event)) {
      if (pinned && event.sequence == anchor) {
        position = count;
      }

      slots[count++] = slot;
    }
  }

  position = min(position, max(0, count - 1));
  const Removal current = count ? Removal{events[slots[position]], mountId.load()} : Removal{};

  if (confirming && (current.mount != highlighted.mount ||
      memcmp(&current.event, &highlighted.event, sizeof(Event)))) {
    confirming = false;
  }

  highlighted = current;
  pinned = confirming || position > 0;

  if (pinned) {
    anchor = events[slots[position]].sequence;
  }

  first = max(0, min(position - 1, count - 3));

  for (int i = first; i < min(first + 3, count); i++) {
    page[i - first] = events[slots[i]];
  }

  xSemaphoreGive(lock);
  const bool filtered = agent >= 0 || kind >= 0 || *project;
  text("LOG", 17, 20, TFT_WHITE);
  text(String(count ? position + 1 : 0) + "/" + count, 64, 20, TFT_WHITE);
  text(String(int(retention.load())) + "d  8K", 133, 20, muted);
  text(!oldest ? "Clock?" : missed.load() ? "Gaps" : filtered ? "Filtered" : "microSD",
       205, 20, !oldest || missed.load() ? TFT_YELLOW : colors[1]);

  if (!count) {
    text(filtered ? "No matching events" : "No notifications yet", 120, 68, muted);
  }

  for (int i = first; i < min(first + 3, count); i++) {
    const Event& event = page[i - first];
    const int y = 33 + 27 * (i - first);
    const uint16_t color = colors[event.agent];

    if (i == position) {
      box(0, y, 240, 26, 0x29cb);
      box(0, y, 3, 26, color);
    }

    const time_t local = int64_t(event.time) + event.offset * 60;
    struct tm date = {};
    char stamp[20] = {};
    gmtime_r(&local, &date);
    strftime(stamp, sizeof(stamp), "%d.%m.%y %H:%M:%S", &date);
    text(names[event.agent], 27, y + 3, color);
    text(kinds[event.kind], 86, y + 3, event.kind == Input ? TFT_YELLOW : event.kind == Failure ? 0xfbae : color);
    text(stamp, 181, y + 3, muted);
    caption(event.project, 9 + 3 * strlen(event.project), y + 15, 17, 0, TFT_WHITE);
  }

  promptShown = confirming;
  const char* hint = confirming ? "Y remove this event   Esc cancel" :
    removing.load() ? "Removing..." : count ? "Up/Dn X remove F filter A all D SD Esc" : "F filters   A all   D SD   Esc";
  text(hint, 120, 121, confirming ? TFT_YELLOW : muted);
}
}
