#pragma once

#include <stdint.h>
#include <string.h>

namespace Reviews {
constexpr uint8_t bashAction = 8, focusedAction = 10, scratchAction = 11, toolAction = 12;
constexpr uint8_t reportSize = 54, historyLimit = 32;

// The four-byte reference identifies a row for display only
struct Report {
  uint8_t action, status, reason, flags;
  uint32_t ref, created, received, updated;
  int16_t offset;
  char session[33];

  bool alerted() const { return flags & 1; }
  bool previewed() const { return flags & 2; }
  bool acknowledged() const { return flags & 4; }

  static uint32_t reference(const uint8_t* p) {
    return uint32_t(p[0]) << 24 | uint32_t(p[1]) << 16 | uint32_t(p[2]) << 8 | p[3];
  }

  static uint32_t seconds(const uint8_t* p) {
    return p[0] | uint32_t(p[1]) << 8 | uint32_t(p[2]) << 16 | uint32_t(p[3]) << 24;
  }

  static Report read(const uint8_t* p) {
    Report row = {p[0], p[1], p[2], p[3], reference(p + 4), seconds(p + 8), seconds(p + 12),
                  seconds(p + 16), int16_t(p[20] | uint16_t(p[21]) << 8), {}};
    memcpy(row.session, p + 22, 32);

    return row;
  }

  static bool valid(const uint8_t* data, int size, bool list) {
    if (!data || size < 4 || data[0] != 31 || size != (data[1] | (int(data[2]) << 8)) ||
        data[3] > (list ? historyLimit : 1) || size != 4 + data[3] * reportSize) {
      return false;
    }

    for (int i = 0; i < data[3]; i++) {
      const auto row = read(data + 4 + i * reportSize);

      if (!row.action || row.action > toolAction || row.status > 10 || row.flags > 7 ||
          row.offset < -720 || row.offset > 840 || row.acknowledged() != bool(row.received) ||
          (row.acknowledged() && !row.previewed()) || !row.created || !row.updated ||
          (row.status >= 1 && row.status <= 3 && !row.acknowledged()) ||
          (row.status == 3 && row.action != 5) || (row.status == 1 && row.action == 5)) {
        return false;
      }

      for (uint8_t c : row.session) {
        if (c && (c < 32 || c == 127 || c > 193)) {
          return false;
        }
      }
    }

    return true;
  }
};

inline const char* reportReason(uint8_t reason) {
  static const char* reasons[] = {
    "", "ADV disconnected", "Preview too large for ADV", "Session list unavailable", "Git unavailable",
    "Session changed", "Session missing", "Scope changed", "Device unavailable", "Project not trusted",
    "Working directory changed", "Preview replaced", "Checkout missing", "Invalid worktree", "Git busy",
    "Uncommitted changes", "Empty index", "Diff changed", "Invalid preview", "Preview too large",
    "Detached HEAD", "Invalid remote", "Already merged", "Empty diff", "Unreadable diff",
    "Invalid deletion", "Branch in use", "Invalid review", "Invalid branch", "Merge source changed",
    "Unresolved merge", "Scratch in use", "Scratch changed", "Scan incomplete", "Scan timed out",
    "Activity unknown", "Nested repository", "Mount detected", "Unsafe object", "Shared store",
    "Scan limit reached", "Inventory too large", "Source unavailable"
  };

  return reason < sizeof(reasons) / sizeof(reasons[0]) ? reasons[reason] : "Check Mac for details";
}
}
