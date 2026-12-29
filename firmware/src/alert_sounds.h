#pragma once

#include <cmath>
#include <stdint.h>

namespace AlertSounds {
// The first six menu rows belong to the two agents
enum Row : int { None = -1, Approval = 6, Question, Reminder, Count };

inline Row nextAlert(Row queued, bool question) {
  return question && queued != Approval ? Question : queued;
}

struct Queue {
  uint8_t count = 255, generation = 0;
  uint32_t last = 0, token = 0, revision = 0;
  Row pending = None, retry = None;
  bool fresh = false;

  // Only a new status packet can schedule a reminder for a still-open queue
  Row observe(uint8_t total, uint8_t sequence, uint32_t alert, bool missingReceipt, uint32_t now) {
    const uint32_t next = alert & 0x0fffffffu;
    const bool resend = alert & 0x10000000u;
    fresh = total && total <= 16 &&
      (!count || count > 16 || generation != sequence || total > count || next != token);

    if (total != count || generation != sequence || next != token) {
      revision++;
    }

    count = total;
    generation = sequence;
    token = next;

    if (!count || count > 16) {
      pending = retry = None;

      return None;
    }

    if (fresh) {
      pending = Approval;
    } else if (pending != None) {
      // A delayed first alert must not turn into a reminder during recording
      return None;
    } else if (retry != None) {
      pending = retry;
    } else if (resend && missingReceipt) {
      pending = Approval;
    } else if (now - last >= 60000u) {
      pending = Reminder;
    } else {
      return None;
    }

    retry = None;
    last = now;

    return pending;
  }

  void finish(bool failed, uint32_t now) {
    retry = failed ? pending : None;
    pending = None;
    last = now;
  }
};

constexpr int sampleRate = 12000;
constexpr int samplesPerMs = sampleRate / 1000;
constexpr int maxSamples = 295 * samplesPerMs;

struct Pattern {
  int durationMs, repeats, startHz, endHz;
  float amplitude;
};

inline Pattern pattern(int row) {
  switch (row) {
    case Approval: return {55, 3, 1680, 1680, 13000};
    case Question: return {90, 2, 1180, 1960, 13000};
    case Reminder: return {180, 1, 1480, 1480, 13000};
    default: return row < 3 ? Pattern{55, 2, 840, 840, 13000} : Pattern{100, 1, 1320, 1320, 26000};
  }
}

// Each pattern fits the same static PCM buffer as the original triple beep
inline int render(int row, int16_t* samples) {
  const auto tone = pattern(row);
  const int length = tone.durationMs * samplesPerMs;
  constexpr int fade = 8 * samplesPerMs;
  constexpr int gap = 65 * samplesPerMs;
  int count = 0;

  for (int beat = 0; beat < tone.repeats; ++beat) {
    const int hz = beat ? tone.endHz : tone.startHz;
    const float step = 6.2831853f * hz / sampleRate;

    if (beat) {
      for (int i = 0; i < gap; ++i) {
        samples[count++] = 0;
      }
    }

    for (int i = 0; i < length; ++i) {
      const int edge = i < length / 2 ? i : length - 1 - i;
      samples[count++] = int16_t(tone.amplitude * (edge < fade ? edge : fade) / fade * sinf(step * i));
    }
  }

  return count;
}
}
