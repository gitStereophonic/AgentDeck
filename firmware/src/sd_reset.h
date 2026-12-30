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
  uint32_t elapsed = 0;
  uint8_t before = 0, selected = 0, released = 0;
  uint8_t response = 0xff;
  bool sent = false;

  unsigned other() const { return bytes - zeros - ones; }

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
  Probe fast, slow, gpio;

  size_t format(char* line, size_t capacity, uint32_t attempt, uint8_t code, uint8_t data, bool requested) const {
    const int header = snprintf(line, capacity, "DECK sd=probe try=%u sd=%02X%02X auto=%u",
                                unsigned(attempt), unsigned(code), unsigned(data), unsigned(!requested));

    if (header < 0 || size_t(header) >= capacity) {
      return 0;
    }

    size_t used = header;
    const Probe* probes[] = {&fast, &slow, &gpio};
    const char* names[] = {"400", "100", "gpio"};

    for (unsigned i = 0; i < 3; ++i) {
      const Probe& p = *probes[i];
      int n;

      if (p.result == ResetResult::Skipped) {
        n = snprintf(line + used, capacity - used, " %s=-", names[i]);
      } else {
        char reply[3] = "-";

        if (p.sent) {
          snprintf(reply, sizeof(reply), "%02X", unsigned(p.response));
        }

        n = snprintf(line + used, capacity - used, " %s=%s/%s,%u,%u,%u,%u,%u,%u,%u,%X%X%X,%s",
                     names[i], p.label(), p.reason(), unsigned(p.bytes), unsigned(p.zeros), unsigned(p.ones),
                     p.other(), unsigned(p.maxFF), unsigned(p.eligibleFF), unsigned(p.elapsed),
                     unsigned(p.before), unsigned(p.selected), unsigned(p.released), reply);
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
bool drain(Bus& bus, Probe& probe, bool extended) {
  constexpr unsigned block = 1 + 512 + 2;
  constexpr unsigned quiet = 8;
  const uint32_t start = bus.now();
  const unsigned limit = extended ? 8192 : block + quiet;
  unsigned high = 0;

  for (unsigned count = 1; count <= limit; ++count) {
    const uint8_t value = bus.transfer(0xff);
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

    if (extended && count % 64 == 0) {
      bus.relax();
      probe.elapsed = bus.now() - start;

      if (probe.elapsed >= 600) {
        probe.stop = count == limit ? DrainStop::Both : DrainStop::Time;
        break;
      }
    }
  }

  if (probe.stop == DrainStop::None) {
    probe.stop = DrainStop::Bytes;
    probe.elapsed = bus.now() - start;
  }

  probe.result = probe.zeros == probe.bytes ? ResetResult::Low : ResetResult::Busy;

  return false;
}

template<class Bus>
void resetFrame(Bus& bus, Probe& probe, bool extended) {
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

  if ((probe.before & releasedLines) != releasedLines || (probe.selected & csHigh)) {
    probe.result = ResetResult::Held;
  } else if (drain(bus, probe, extended)) {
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

  bus.select(false);
  bus.transfer(0xff);
  probe.released = bus.levels();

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
    bus.gpioReset(trace.gpio, zero);

    return trace.gpio.result;
  }

  return second;
}
}
