#pragma once

namespace NoticeView {
using namespace NoticeLog;
constexpr uint16_t muted = 0xb59c;
const char* kinds[] = {"Input", "Done", "Error"};
bool active, editing, failed;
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
  editing = failed = pinned = false;
  confirming = promptShown = false;
  highlighted = {};
  position = 0;
}

bool matches(const Event& event) {
  return (agent < 0 || event.agent == agent) && (kind < 0 || event.kind == kind) &&
    (!project[0] || !strcmp(project, event.project));
}

void changeProject(int step) {
  if (state.load() != Ready || !xSemaphoreTake(lock, 0)) {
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
    const State status = state.load();

    if (c == 'r' && (status == NoCard || status == FileError)) {
      state.store(Loading);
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

void draw() {
  promptShown = false;

  if (editing) {
    filters();

    return;
  }

  box(0, 16, 240, 16, 0x2148);
  box(0, 115, 240, 20, 0x2148);
  text("LOG", 17, 20, TFT_WHITE);
  const State status = state.load();

  if (status != Ready) {
    confirming = false;
    highlighted = {};
    const bool retry = status == NoCard || status == FileError;

    if (retry) {
      const char* messages[] = {"Card init failed", "Cannot read card ID", "Cannot mount FAT/exFAT",
                                "Cannot read or write log", "Card changed or removed"};
      char detail[40];
      snprintf(detail, sizeof(detail), "SPI %u MHz   SD %02X / %02X", unsigned(clockMHz.load()),
               unsigned(errorCode.load()), unsigned(errorData.load()));
      text(messages[problem.load()], 120, 54, TFT_YELLOW);
      text(detail, 120, 76, muted);
    } else {
      text(status == Loading ? "Reading microSD..." : "Log unavailable", 120, 65, TFT_YELLOW);
    }

    text(retry ? "Check card   R retry   Esc back" : "Esc back", 120, 121, muted);

    return;
  }

  Event page[3];
  int count = 0, first = 0;
  const uint32_t oldest = cutoff();
  uint8_t slots[capacity];

  if (!xSemaphoreTake(lock, 0)) {
    return;
  }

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
    removing.load() ? "Removing..." : count ? "Up/Down  X remove  F filter  A all Esc" : "F filters   A all   Esc";
  text(hint, 120, 121, confirming ? TFT_YELLOW : muted);
}
}
