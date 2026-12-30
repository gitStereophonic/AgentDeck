#include <cassert>
#include <initializer_list>
#include "../src/battery_level.h"

int main() {
  BatteryLevel battery;
  assert(battery.due(0));
  battery.sample(0, -1);
  assert(battery.value() == -1);
  assert(!battery.due(999));
  battery.sample(1000, 75);
  assert(battery.value() == 75);

  for (uint32_t now = 1100; now < 2000; now += 100) {
    battery.sample(now, 10);
    assert(battery.value() == 75);
  }

  for (int i = 0; i < 60; ++i) {
    battery.sample(2000 + i * 1000, 74 + i % 3);
    assert(battery.value() == 75);
    assert(!battery.rising());
  }

  battery.sample(62000, 0);
  assert(battery.value() == 75);
  battery.sample(63000, 75);
  battery.sample(64000, 75);
  assert(battery.value() == 75);

  for (int i = 0; i < 4; ++i) {
    battery.sample(65000 + i * 1000, 74);
    assert(battery.value() == (i < 3 ? 75 : 74));
  }

  battery.sample(69000, 100);
  assert(battery.value() == 74);
  battery.sample(70000, 100);
  assert(battery.value() == 100);
  battery.sample(71000, 73);
  battery.sample(72000, 72);
  assert(battery.value() == 73);

  battery.sample(73000, 72);
  battery.sample(74000, 101);
  battery.sample(75000, 72);
  assert(battery.value() == 73);
  battery.sample(76000, 72);
  battery.sample(77000, 72);
  battery.sample(78000, 72);
  assert(battery.value() == 72);

  battery.sample(79000, 100);
  battery.sample(90000, 100);
  assert(battery.value() == 72);
  battery.sample(91000, 0);
  battery.sample(92000, 0);
  assert(battery.value() == 0);

  for (int i = 0; i < 4; ++i) {
    battery.sample(93000 + i * 1000, 1);
    assert(battery.value() == (i < 3 ? 0 : 1));
  }

  BatteryLevel charging;
  charging.sample(0, 99);

  for (int i = 1; i <= 30; ++i) {
    charging.sample(i * 1000, 99 + i % 2);
    assert(charging.value() == 99);
  }

  for (int i = 31; i <= 34; ++i) {
    charging.sample(i * 1000, 100);
  }

  assert(charging.value() == 100);
  assert(!charging.rising());

  BatteryLevel plugged;
  plugged.sample(0, 67, true);
  plugged.sample(500, 67, true);
  assert(!plugged.usbActive());
  plugged.sample(1000, 67, true);
  assert(plugged.usbActive());
  plugged.sample(2000, 67, false);
  plugged.sample(3000, 67, true);
  assert(plugged.usbActive());
  assert(!plugged.rising());

  for (int i = 4; i <= 19; ++i) {
    plugged.sample(i * 1000, 70, true);
    assert(!plugged.rising());
  }

  plugged.sample(20000, 70, true);
  assert(plugged.rising() && plugged.usbActive());
  plugged.sample(21000, 70, false);
  assert(plugged.rising() && plugged.usbActive());
  plugged.sample(22000, 70, false);
  assert(!plugged.rising() && !plugged.usbActive());

  BatteryLevel adapter;
  adapter.sample(0, 60);

  for (int i = 1; i <= 24; ++i) {
    adapter.sample(i * 1000, i <= 20 ? 61 : 62);
    assert(!adapter.rising());
  }

  for (int i = 25; i <= 159; ++i) {
    adapter.sample(i * 1000, 62);
    assert(!adapter.usbActive());
    assert(adapter.rising() == (i >= 39 && i < 159));
  }

  for (int end : { -1, 60, 100, 75 }) {
    BatteryLevel interrupted;
    interrupted.sample(0, 70);

    for (int i = 1; i <= 17; ++i) {
      interrupted.sample(i * 1000, 75);
    }

    assert(interrupted.rising());
    interrupted.sample(end == 75 ? 21000 : 18000, end);
    interrupted.sample(end == 75 ? 22000 : 19000, end);
    assert(!interrupted.rising());
  }

  BatteryLevel wrap;
  wrap.sample(UINT32_MAX - 499, 50);
  assert(!wrap.due(499));
  assert(wrap.due(500));

  const uint32_t start = UINT32_MAX - 10000;
  BatteryLevel rollover;
  rollover.sample(start, 80, true);

  for (uint32_t i = 1; i <= 17; ++i) {
    rollover.sample(start + 1000 * i, 85, true);
    assert(rollover.rising() == (i == 17));
  }

  assert(rollover.usbActive());
}
