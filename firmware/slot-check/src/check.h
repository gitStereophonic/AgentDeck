#pragma once

#include <stdio.h>
#include <stddef.h>
#include <stdint.h>

namespace SlotCheck {
constexpr size_t limit = 0x180000;
enum class Result { WrongSlot, Failed, Ready };

constexpr uint8_t sdSelect = 12, sdClock = 40, sdMosi = 14, sdMiso = 39;

// Bias inputs only and deselect the card before changing the clock pin
template<class Pins>
bool parkSd(Pins& pins) {
  if (!pins.input(sdSelect, true)) {
    return false;
  }

  pins.settle();

  return pins.high(sdSelect) && pins.input(sdMosi, true) &&
    pins.input(sdMiso, true) && pins.input(sdClock, false);
}

struct SdLevels {
  bool configured, selectedHigh, clockHigh, mosiHigh, misoHigh;

  bool idle() const {
    return configured && selectedHigh && !clockHigh && mosiHigh && misoHigh;
  }
};

template<class Pins>
SdLevels sampleSd(Pins& pins, bool configured) {
  if (!configured) {
    return {};
  }

  return {true, pins.high(sdSelect), pins.high(sdClock), pins.high(sdMosi), pins.high(sdMiso)};
}

// Hash the complete standalone binary, including its appended image digest
template<class Read, class Hash>
Result fingerprint(size_t length, Read read, Hash& hash, char* prefix) {
  prefix[0] = 0;

  if (length <= 0x150000 || length > limit || length % 16 || !hash.start()) {
    return Result::Failed;
  }

  for (size_t pos = 0; pos < length; pos += 4096) {
    const size_t left = length - pos;
    const size_t n = left < 4096 ? left : 4096;

    if (!read(pos, n) || !hash.add(n)) {
      return Result::Failed;
    }
  }

  uint8_t digest[32];

  if (!hash.finish(digest)) {
    return Result::Failed;
  }

  constexpr char hex[] = "0123456789abcdef";

  for (size_t i = 0; i < 6; i++) {
    prefix[2 * i] = hex[digest[i] >> 4];
    prefix[2 * i + 1] = hex[digest[i] & 15];
  }

  prefix[12] = 0;

  return Result::Ready;
}

template<class Display>
void draw(Display& lcd, Result result, const char* prefix, const SdLevels& sd) {
  const bool ready = result == Result::Ready;
  const uint16_t color = ready ? 0x77d8 : 0xfcc5;
  lcd.fillScreen(0x0863);
  lcd.fillRect(0, 0, 240, 22, 0x2148);
  lcd.setTextSize(1);
  lcd.setTextColor(0xffff);
  lcd.drawString("SLOT CHECK     CARDPUTER ADV", 120, 11);
  lcd.setTextSize(2);
  lcd.setTextColor(color);
  lcd.drawString(ready ? "SLOT A   OK" : result == Result::WrongSlot ? "WRONG SLOT" : "CHECK FAILED", 120, 45);
  lcd.setTextSize(1);
  lcd.setTextColor(0xb59c);
  lcd.drawString(ready ? "IMAGE SHA-256" : "Stop before updating", 120, 69);

  if (ready) {
    lcd.setTextSize(2);
    lcd.setTextColor(0xffff);
    lcd.drawString(prefix, 120, 89);
  }

  char line[40] = "SD pin setup failed";

  if (sd.configured) {
    snprintf(line, sizeof(line), "SD  CS%d  CLK%d  MOSI%d  MISO%d",
      sd.selectedHigh, sd.clockHigh, sd.mosiHigh, sd.misoHigh);
  }

  lcd.setTextSize(1);
  lcd.setTextColor(sd.idle() ? 0x77d8 : 0xfcc5);
  lcd.drawString(line, 120, 105);
  lcd.fillRect(0, 113, 240, 22, 0x2148);
  lcd.setTextColor(0x67df);
  lcd.drawString(ready ? "M5Launcher  >  AgentDeck B" : "Check the layout on the Mac", 120, 124);
}
}
