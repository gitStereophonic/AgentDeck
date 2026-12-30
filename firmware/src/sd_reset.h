#pragma once

#include <stdint.h>

namespace NoticeLog {
enum class ResetResult { Busy, NoReply, Rejected, Idle };

// Use separate CS windows for a card that stayed powered across an MCU reset
template<class Bus>
ResetResult resetAttempt(Bus& bus, uint32_t hz) {
  bus.begin(hz);
  bus.select(false);

  // Clock with MOSI high before selecting the card
  for (unsigned i = 0; i < 20; ++i) {
    bus.transfer(0xff);
  }

  bus.select(true);
  ResetResult result = ResetResult::Busy;

  // Drain residual bytes and never issue a command while the card signals busy
  for (unsigned i = 0; i < 520; ++i) {
    if (bus.transfer(0xff) != 0xff) {
      continue;
    }

    // CMD0, zero argument and the mandatory CRC byte
    constexpr uint8_t idle[] = {0x40, 0, 0, 0, 0, 0x95};

    for (uint8_t byte : idle) {
      bus.transfer(byte);
    }

    result = ResetResult::NoReply;

    for (unsigned poll = 0; poll < 10; ++poll) {
      const uint8_t response = bus.transfer(0xff);

      if (!(response & 0x80)) {
        result = response == 1 ? ResetResult::Idle : ResetResult::Rejected;
        break;
      }
    }

    break;
  }

  bus.select(false);
  bus.transfer(0xff);
  bus.end();

  return result;
}

// The regular SdFat initialization, CID and volume checks must still pass
template<class Bus>
ResetResult resetCard(Bus& bus) {
  const ResetResult first = resetAttempt(bus, 400000);

  if (first == ResetResult::Idle || first == ResetResult::Busy) {
    return first;
  }

  bus.pause();

  return resetAttempt(bus, 100000);
}
}
