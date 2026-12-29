#pragma once

#include "offline_cache.h"

namespace Offline {
constexpr char preference[] = "offlineCache";
enum Page { Closed, List, Reading, Confirm, ConfirmOne };
Page page = Closed;
bool enabled, scanned, failed, fetching, discard, wasLinked, retrying;
int cursor, attempted;
Inbox::Transfer network;
std::unique_ptr<Snapshot> reader;
uint32_t nextFetch;
CacheCheck checks[slots];
CacheProof pendingProof;
uint8_t readingId[sizeof(CacheProof::content)];
bool readingIdValid;

struct Version {
  uint8_t key[8], revision[8], state;
  uint32_t checked, interval;
} seen[capacity];

bool hidden(const Header& h) {
  return h.agent == Alerts::Codex && CodexVisibility::saved.find(h.key) >= 0;
}

// A save can move a chat or reuse its old slot for a different chat
struct Chat {
  uint8_t agent, key[8];

  int slot() const {
    for (int i = 0; i < slots; i++) {
      const Header& row = catalog[i];

      if (row.count && row.matches(agent, key) && !hidden(row)) {
        return i;
      }
    }

    return -1;
  }
};

struct ChatList {
  Chat items[capacity];
  int count, pos, first;
  bool shown, reload, appended;

  int chosen() const {
    return count && shown ? items[pos].slot() : -1;
  }

  void focus(int next) {
    pos = next;
    first = max(0, min(first, count - 3));

    if (pos < first) {
      first = pos;
    } else if (pos >= first + 3) {
      first = pos - 2;
    }

    shown = false;
  }

  void removed() {
    std::move(items + pos + 1, items + count, items + pos);
    count--;
    focus(count ? min(pos, count - 1) : 0);
  }
} chats;

Freshness freshness(const Header& h, int slot, bool reading = false) {
  const Row* row = Control::liveRow(h.agent, h.key);

  if (slot < 0 || (reading && !readingIdValid)) {
    return slot < 0 ? Freshness::Offline : Freshness::Retry;
  }

  const bool active = (fetching && !discard && h.matches(network.request[1], network.request + 2)) ||
    (job.load() != Idle && pendingJob == Save && h.matches(expected[0], expected + 1));

  return checks[slot].status(row ? row->revision : nullptr, row ? row->state : 0, active, millis(),
                             reading ? readingId : nullptr);
}

void reset() {
  scanned = failed = false;
  retrying = false;
  chats = {};
  discard = fetching;
  memset(checks, 0, sizeof(checks));
  memset(seen, 0, sizeof(seen));
  snapshot.reset();
  reader.reset();

  if (page != Closed) {
    page = List;
  }
}

// Keep one unreferenced slot so an interrupted replacement leaves the last good copy
void compact() {
  int count = 0, oldest = -1;

  for (int i = 0; i < slots; i++) {
    Header& row = catalog[i];

    if (!row.saved) {
      continue;
    }

    for (int j = 0; j < slots; j++) {
      const Header& other = catalog[j];

      if (other.matches(row.agent, row.key) && (other.saved > row.saved ||
          (other.saved == row.saved && (bool(other.count) != bool(row.count) ? other.count > 0 : j > i)))) {
        row = {};
        break;
      }
    }

    if (row.saved) {
      count++;

      if (oldest < 0 || row.saved < catalog[oldest].saved) {
        oldest = i;
      }
    }
  }

  if (count > capacity) {
    catalog[oldest] = {};
  }
}

void install() {
  const Header& fresh = snapshot->header;
  int victim = -1, count = 0;

  for (int i = 0; i < slots; i++) {
    const Header& row = catalog[i];

    count += row.saved != 0;

    if (row.matches(fresh.agent, fresh.key)) {
      victim = i;
      break;
    }

    if (row.saved && !Control::liveRow(row.agent, row.key) &&
        (victim < 0 || row.saved < catalog[victim].saved)) {
      victim = i;
    }
  }

  if (victim >= 0 && (count >= capacity || catalog[victim].matches(fresh.agent, fresh.key))) {
    catalog[victim] = {};
  }

  catalog[target] = fresh;
  compact();
  chats.appended = true;
}

void completed() {
  if (!success) {
    reset();
    failed = true;
  } else if (pendingJob == Scan) {
    compact();
    scanned = true;
  } else if (pendingJob == Save) {
    Version& last = seen[attempted];
    const bool verified = last.checked && pendingProof.verified &&
      !memcmp(last.revision, pendingProof.revision, sizeof(last.revision));
    last.interval = !verified || last.state == Alerts::Working ? 60000 : 600000;

    if (!suppressed) {
      install();
      checks[target].saved(pendingProof, last.state, last.checked, last.interval);

      if (!last.checked) {
        checks[target].invalidate();
      }
    }

    retrying = !pendingProof.verified;
  } else if (pendingJob == Remove) {
    if (chats.chosen() == target) {
      chats.removed();
    }

    catalog[target] = snapshot->header;
    checks[target] = {};
  } else if (pendingJob == Clear) {
    reset();
    enabled = !layout.putBool(preference, false);
    failed = enabled;
  } else if (page == List && chats.chosen() == target && !hidden(snapshot->header)) {
    readingIdValid = snapshot->contentId(readingId);
    reader = std::move(snapshot);
    page = Reading;
  }

  snapshot.reset();
  job.store(Idle);
}

void schedule() {
  const uint32_t now = millis();

  // Count the reusable stack only once in the cache memory budget
  const uint32_t reserve = (Remote::active ? 74000 : 27000) - (Inbox::workerTask ? Inbox::workerStack : 0);

  if (!linked || Inbox::waitingRead || int32_t(now - nextFetch) < 0 || ESP.getFreeHeap() < reserve) {
    return;
  }

  for (int i = 0; i < capacity; i++) {
    const int pos = cursor;
    cursor = (cursor + 1) % capacity;
    const int id = pos % 2, index = pos / 2;

    if (index >= agents[id].count) {
      continue;
    }

    const Row& row = agents[id].rows[index];
    Version& last = seen[pos];

    if (last.checked && now - last.checked < last.interval && row.state == last.state &&
        !memcmp(last.key, row.key, 8) && !memcmp(last.revision, row.revision, 8)) {
      continue;
    }

    nextFetch = now + 2000;

    if (network.start(id, row.key, nullptr, true)) {
      fetching = true;
      discard = false;
      memcpy(last.key, row.key, 8);
      memcpy(last.revision, row.revision, 8);
      last.state = row.state;
      last.checked = now;
      last.interval = 60000;
      attempted = pos;
    }

    return;
  }

  nextFetch = now + 1000;
}

void update(bool available) {
  if (linked != wasLinked) {
    wasLinked = linked;
    memset(seen, 0, sizeof(seen));
    discard = fetching;
    retrying = false;

    for (CacheCheck& check : checks) {
      check.invalidate();
    }
  }

  if (job.load() == Done) {
    completed();
  }

  if (job.load() != Idle) {
    return;
  }

  if ((scanned || failed) && mounted != NoticeLog::mountId.load()) {
    reset();
  }

  if (NoticeLog::state.load() != NoticeLog::Ready || !enabled || failed) {
    if (scanned) {
      reset();
    }

    if (fetching && !network.busy.load()) {
      network.data.reset();
      fetching = false;
    }

    return;
  }

  if (!scanned) {
    mounted = NoticeLog::mountId.load();
    memset(catalog, 0, sizeof(catalog));
    damaged = false;
    submit(Scan);

    return;
  }

  if (page == Confirm || page == ConfirmOne) {
    return;
  }

  if (fetching) {
    if (network.busy.load()) {
      return;
    }

    fetching = false;
    const uint8_t* request = network.request;

    if (!discard && network.data && Control::liveRow(request[1], request + 2)) {
      memcpy(&pendingProof, network.data.get() + 3 + bytes, sizeof(pendingProof));

      if (pendingProof.valid()) {
        for (int i = 0; i < slots; i++) {
          if (!catalog[i].saved) {
            memcpy(expected, request + 1, sizeof(expected));
            encrypted = std::move(network.data);
            submit(Save, i);

            return;
          }
        }
      }
    }

    retrying = linked && !discard;

    if (retrying) {
      for (int i = 0; i < slots; i++) {
        if (catalog[i].matches(request[1], request + 2)) {
          checks[i].retry = true;
        }
      }
    }

    network.data.reset();
  }

  if (available && !Inbox::transfer.busy.load() && !GitMonitor::transfer.busy.load()) {
    schedule();
  }
}
}
