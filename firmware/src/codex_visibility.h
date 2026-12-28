#pragma once

namespace CodexVisibility {
constexpr int limit = 64;
constexpr char storageKey[] = "hiddenCodex";
Agent source, hidden;

struct Exclusions {
  uint8_t count;
  uint8_t keys[limit][8];

  int find(const uint8_t* key) const {
    for (int i = 0; i < count; i++) {
      if (!memcmp(keys[i], key, 8)) {
        return i;
      }
    }

    return -1;
  }
} saved;

void begin() {
  if (layout.getBytesLength(storageKey) != sizeof(saved) ||
      layout.getBytes(storageKey, &saved, sizeof(saved)) != sizeof(saved) || saved.count > limit) {
    saved = {};
  }
}

// Only visible sessions participate in selection, status, replies and alerts
void apply() {
  Agent& visible = agents[Alerts::Codex];
  uint8_t current[8];
  memcpy(current, visible.rows[visible.index].key, 8);
  visible.unavailable = hidden.unavailable = source.unavailable;
  visible.count = visible.index = hidden.count = hidden.index = 0;

  for (int i = 0; i < source.count; i++) {
    const Row& row = source.rows[i];

    if (saved.find(row.key) >= 0) {
      hidden.rows[hidden.count++] = row;
      continue;
    }

    if (!memcmp(current, row.key, 8)) {
      visible.index = visible.count;
    }

    visible.rows[visible.count++] = row;
  }

  if (visible.count && memcmp(current, visible.rows[visible.index].key, 8)) {
    visible.changed = tick;
  }
}

const char* change(const uint8_t* key, bool restore) {
  Exclusions next = saved;

  if (!key) {
    next = {};
  } else if (restore) {
    const int pos = saved.find(key);

    if (pos < 0) {
      return "Chat gone";
    }

    next.count--;
    memcpy(next.keys[pos], saved.keys[next.count], 8);
    memset(next.keys[next.count], 0, 8);
  } else {
    if (saved.count == limit) {
      return "Full: H then R to restore all";
    }

    memcpy(next.keys[next.count++], key, 8);
  }

  if (layout.putBytes(storageKey, &next, sizeof(next)) != sizeof(next)) {
    return "Cannot save filter";
  }

  saved = next;
  apply();
  Alerts::watches[Alerts::Codex].observe(Alerts::Codex, agents[Alerts::Codex], false);

  return "";
}
}
