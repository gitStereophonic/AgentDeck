#pragma once

#include <stdint.h>

namespace NoticeLog {
enum class ResetResult { Busy, NoReply, Rejected, Idle };

// An interrupted block can contain 0xff before its token, payload and CRC have cleared
template<class Bus>
bool drain(Bus& bus) {
  constexpr unsigned block = 1 + 512 + 2;
  constexpr unsigned quiet = 8;
  unsigned high = 0;

  for (unsigned count = 1; count <= block + quiet; ++count) {
    high = bus.transfer(0xff) == 0xff ? high + 1 : 0;

    if (count >= block && high >= quiet) {
      return true;
    }
  }

  return false;
}

template<class Bus>
ResetResult resetFrame(Bus& bus) {
  bus.select(false);

  // Clock with MOSI high before selecting the card
  for (unsigned i = 0; i < 20; ++i) {
    bus.transfer(0xff);
  }

  bus.select(true);
  ResetResult result = ResetResult::Busy;

  if (drain(bus)) {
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

      // A malformed byte still means the line was not continuously high
      if (response != 0xff) {
        result = ResetResult::Rejected;
      }
    }
  }

  bus.select(false);
  bus.transfer(0xff);

  return result;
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
ResetResult resetAttempt(Bus& bus, uint32_t hz) {
  bus.begin(hz);
  const auto result = resetFrame(bus);
  bus.end();

  return result;
}

// The regular SdFat initialization, CID and volume checks must still pass
template<class Bus>
ResetResult resetCard(Bus& bus, bool silentTimeout) {
  const ResetResult first = resetAttempt(bus, 400000);

  if (first == ResetResult::Idle || first == ResetResult::Busy) {
    return first;
  }

  bus.pause();
  const auto second = resetAttempt(bus, 100000);

  if (silentTimeout && first == ResetResult::NoReply && second == ResetResult::NoReply) {
    return bus.gpioReset();
  }

  return second;
}
}
