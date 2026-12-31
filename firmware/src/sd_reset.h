#pragma once

#include <stdint.h>
#include <stdio.h>

namespace NoticeLog {
enum class ResetResult : uint8_t { Busy, NoReply, Rejected, Idle, Low, Held, Skipped };
enum class DrainStop : uint8_t { None, Free, Bytes, Time, Both };

struct Probe {
  ResetResult result = ResetResult::Skipped;
  DrainStop stop = DrainStop::None;
  uint16_t bytes = 0, zeros = 0, ones = 0, maxFF = 0, eligibleFF = 0;
  uint16_t singleAt = 0, waitAt = 0;
  uint8_t singleValue = 0, miso = 0;
  uint32_t elapsed = 0;
  uint8_t before = 0, selected = 0, released = 0;
  uint8_t response = 0xff;
  bool sent = false;

  unsigned other() const { return bytes - zeros - ones; }

  bool singlePulse() const { return singleAt && !ones; }

  bool busyUntilClock() const {
    // MISO falls after selection and stays low until clocks resume with CS high
    return result == ResetResult::Busy && !sent && singleAt == 1 && singleValue == 0x80 && miso == 0x31;
  }

  void sample(uint8_t pins) {
    miso = (miso << 1) | (pins & 1);
  }

  const char* reason() const {
    switch (stop) {
      case DrainStop::Free: return "Free";
      case DrainStop::Bytes: return "Bytes";
      case DrainStop::Time: return "Time";
      case DrainStop::Both: return "Both";
      default: return "-";
    }
  }

  const char* label() const {
    switch (result) {
      case ResetResult::Busy: return "Busy";
      case ResetResult::NoReply: return "NoRsp";
      case ResetResult::Rejected: return "Reject";
      case ResetResult::Idle: return "Idle";
      case ResetResult::Low: return "Low";
      case ResetResult::Held: return "Held";
      default: return "-";
    }
  }
};

struct ResetTrace {
  Probe fast, slow, gpio, reselect;
  uint16_t deselected = 0;

  size_t format(char* line, size_t capacity, uint32_t attempt, uint8_t code, uint8_t data, bool requested) const {
    const int header = snprintf(line, capacity, "DECK sd=probe try=%u sd=%02X%02X auto=%u w=%u",
                                unsigned(attempt), unsigned(code), unsigned(data), unsigned(!requested),
                                unsigned(gpio.waitAt));

    if (header < 0 || size_t(header) >= capacity) {
      return 0;
    }

    size_t used = header;
    const Probe* probes[] = {&fast, &slow, &gpio, &reselect};
    const char* names[] = {"400", "100", "gpio", "cs"};
    const unsigned count = reselect.result == ResetResult::Skipped ? 3 : 4;

    for (unsigned i = 0; i < count; ++i) {
      const Probe& p = *probes[i];
      int n;

      if (p.result == ResetResult::Skipped) {
        n = snprintf(line + used, capacity - used, " %s=-", names[i]);
      } else {
        char reply[3] = "-";
        char samples[3] = "-", single[9] = "-";

        if (p.bytes) {
          snprintf(samples, sizeof(samples), "%02X", unsigned(p.miso));
        }

        if (p.singleAt) {
          snprintf(single, sizeof(single), "%u:%02X", unsigned(p.singleAt), unsigned(p.singleValue));
        }

        if (p.sent) {
          snprintf(reply, sizeof(reply), "%02X", unsigned(p.response));
        }

        if (&p == &reselect) {
          n = snprintf(line + used, capacity - used, " cs=%u,%s,%u,%u,%s,%s,%s",
                       unsigned(deselected), p.label(), unsigned(p.bytes), unsigned(p.eligibleFF),
                       samples, single, reply);
        } else {
          n = snprintf(line + used, capacity - used, " %s=%s/%s,%u,%u,%u,%u,%u,%u,%X%X%X,%s,%s,%s",
                       names[i], p.label(), p.reason(), unsigned(p.bytes), unsigned(p.zeros), unsigned(p.ones),
                       unsigned(p.maxFF), unsigned(p.eligibleFF), unsigned(p.elapsed),
                       unsigned(p.before), unsigned(p.selected), unsigned(p.released), reply, samples, single);
        }
      }

      if (n < 0 || size_t(n) >= capacity - used) {
        return 0;
      }

      used += n;
    }

    if (capacity - used < 2) {
      return 0;
    }

    line[used++] = '\n';
    line[used] = 0;

    return used;
  }
};

// Sample CS, CLK, MOSI and MISO from bit 3 down to bit 0
constexpr uint8_t csHigh = 8, misoHigh = 1;
constexpr uint8_t releasedLines = csHigh | misoHigh;
constexpr uint8_t parkedLines = releasedLines | 2;

inline bool blocked(ResetResult result) {
  return result == ResetResult::Busy || result == ResetResult::Low || result == ResetResult::Held;
}

// An interrupted block can contain 0xff before its token, payload and CRC have cleared
template<class Bus>
bool drain(Bus& bus, Probe& probe, bool extended, bool allowWait = false) {
  constexpr unsigned block = 1 + 512 + 2;
  constexpr unsigned quiet = 8;
  const uint32_t start = bus.now();
  unsigned limit = extended ? 8192 : block + quiet;
  uint32_t waitStart = 0;
  unsigned high = 0;

  for (unsigned count = 1; count <= limit; ++count) {
    // Keep CS low and MOSI high between sparse GPIO polls
    if (probe.waitAt) {
      bus.relax();
      bus.relax();

      if (bus.now() - waitStart >= 2000) {
        probe.stop = DrainStop::Time;
        break;
      }
    }

    const uint8_t value = bus.transfer(0xff);

    if (count == 1) {
      probe.sample(bus.levels());
    }

    if (value) {
      const bool first = probe.bytes == probe.zeros;
      probe.singleAt = first ? count : 0;
      probe.singleValue = first ? value : 0;
    }

    probe.bytes = count;
    probe.zeros += value == 0;
    probe.ones += value == 0xff;
    high = value == 0xff ? high + 1 : 0;

    if (high > probe.maxFF) {
      probe.maxFF = high;
    }

    // A run can start before the block boundary and still qualify at it
    if (count >= block && high > probe.eligibleFF) {
      probe.eligibleFF = high;
    }

    if (count >= block && high >= quiet) {
      probe.stop = DrainStop::Free;
      probe.elapsed = bus.now() - start;

      return true;
    }

    if (extended && !probe.waitAt && count % 64 == 0) {
      bus.relax();
      const uint32_t now = bus.now();
      const bool timeout = now - start >= 600;

      if (allowWait && (timeout || count == limit) && probe.singlePulse()) {
        probe.waitAt = count;
        waitStart = now;
        limit = count + 1536;
        continue;
      }

      if (timeout) {
        probe.stop = count == limit ? DrainStop::Both : DrainStop::Time;
        break;
      }
    }
  }

  if (probe.stop == DrainStop::None) {
    probe.stop = DrainStop::Bytes;
  }

  probe.elapsed = bus.now() - start;
  probe.result = probe.zeros == probe.bytes ? ResetResult::Low : ResetResult::Busy;

  return false;
}

template<class Bus>
void resetFrame(Bus& bus, Probe& probe, bool extended, bool allowWait = false) {
  bus.select(false);

  // Clock with MOSI high before selecting the card
  for (unsigned i = 0; i < 20; ++i) {
    bus.transfer(0xff);
  }

  // A card can take time to release MISO even while deselected
  probe.before = bus.levels();

  if (extended) {
    for (unsigned i = 0; i < 64 && (probe.before & releasedLines) == csHigh; ++i) {
      bus.relax();
      bus.transfer(0xff);
      probe.before = bus.levels();
    }
  }

  bus.select(true);
  probe.selected = bus.levels();
  probe.sample(probe.before);
  probe.sample(probe.selected);

  if ((probe.before & releasedLines) != releasedLines || (probe.selected & csHigh)) {
    probe.result = ResetResult::Held;
  } else if (drain(bus, probe, extended, allowWait)) {
    probe.sent = true;
    // CMD0, zero argument and the mandatory CRC byte
    constexpr uint8_t idle[] = {0x40, 0, 0, 0, 0, 0x95};

    for (uint8_t byte : idle) {
      bus.transfer(byte);
    }

    probe.result = ResetResult::NoReply;

    for (unsigned poll = 0; poll < 10; ++poll) {
      const uint8_t response = bus.transfer(0xff);

      if (!(response & 0x80)) {
        probe.response = response;
        probe.result = response == 1 ? ResetResult::Idle : ResetResult::Rejected;
        break;
      }

      // A malformed byte still means the line was not continuously high
      if (response != 0xff) {
        probe.response = response;
        probe.result = ResetResult::Rejected;
      }
    }
  }

  probe.sample(bus.levels());
  bus.select(false);
  probe.sample(bus.levels());
  bus.transfer(0xff);
  probe.released = bus.levels();
  probe.sample(probe.released);

  if ((probe.released & releasedLines) != releasedLines) {
    probe.result = ResetResult::Held;
  }
}

// Mode 0, MSB first, with the hardware peripheral detached
template<class Pins>
uint8_t clockByte(Pins& pins, uint8_t data) {
  uint8_t received = 0;

  for (unsigned mask = 0x80; mask; mask >>= 1) {
    pins.mosi(data & mask);
    pins.halfCycle();
    pins.clock(true);
    pins.halfCycle();

    if (pins.miso()) {
      received |= mask;
    }

    pins.clock(false);
  }

  return received;
}

template<class Bus>
void resetAttempt(Bus& bus, uint32_t hz, Probe& probe, bool extended) {
  bus.begin(hz);
  resetFrame(bus, probe, extended);
  bus.end();
}

// The ADV socket shares the 3.3 V rail, so only clock the deselected bus
template<class Bus>
void retryAfterClocks(Bus& bus, ResetTrace& trace) {
  Probe& retry = trace.reselect;
  retry.result = ResetResult::Held;
  bus.begin(400000);
  bus.select(false);
  retry.before = bus.levels();

  if ((retry.before & releasedLines) == releasedLines) {
    while (trace.deselected < 4096) {
      const uint8_t value = bus.transfer(0xff);
      ++trace.deselected;

      if (value != 0xff) {
        break;
      }

      if (trace.deselected % 128 == 0) {
        bus.relax();
        retry.before = bus.levels();

        if ((retry.before & releasedLines) != releasedLines) {
          break;
        }
      }

      if (trace.deselected == 4096) {
        // Start a fresh selected window, excluding all deselected bytes
        resetFrame(bus, retry, false);
      }
    }
  }

  bus.end();
}

// The regular SdFat initialization, CID and volume checks must still pass
template<class Bus>
ResetResult resetCard(Bus& bus, uint8_t detail, ResetTrace& trace) {
  const bool zero = detail == 0;
  resetAttempt(bus, 400000, trace.fast, false);
  const auto first = trace.fast.result;

  if (first == ResetResult::Idle || (!zero && blocked(first))) {
    return first;
  }

  bus.pause();
  resetAttempt(bus, 100000, trace.slow, zero);
  const auto second = trace.slow.result;
  const bool silent = detail == 0xff && first == ResetResult::NoReply && second == ResetResult::NoReply;

  if (silent || (zero && second != ResetResult::Idle)) {
    const bool allowWait = zero && first == ResetResult::Busy && second == ResetResult::Busy &&
      trace.fast.singlePulse() && trace.slow.singlePulse();
    bus.gpioReset(trace.gpio, zero, allowWait);

    if (zero && trace.gpio.waitAt && trace.fast.busyUntilClock() && trace.slow.busyUntilClock() &&
        trace.gpio.busyUntilClock()) {
      retryAfterClocks(bus, trace);

      return trace.reselect.result;
    }

    return trace.gpio.result;
  }

  return second;
}
}
