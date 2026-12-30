#pragma once

#include <stdint.h>

namespace NoticeLog {
enum class ResetResult : uint8_t { Busy, NoReply, Rejected, Idle, Low, Held, Skipped };

struct Probe {
  ResetResult result = ResetResult::Skipped;
  uint16_t bytes = 0;
  uint8_t before = 0, selected = 0, released = 0;
  uint8_t response = 0xff;
  bool sent = false;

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
  bool allLow = true;

  for (unsigned count = 1; count <= limit; ++count) {
    const uint8_t value = bus.transfer(0xff);
    probe.bytes = count;
    allLow &= value == 0;
    high = value == 0xff ? high + 1 : 0;

    if (count >= block && high >= quiet) {
      return true;
    }

    if (extended && count % 64 == 0) {
      bus.relax();

      if (bus.now() - start >= 600) {
        break;
      }
    }
  }

  probe.result = allLow ? ResetResult::Low : ResetResult::Busy;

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
