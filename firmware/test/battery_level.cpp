#include <cassert>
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

  BatteryLevel wrap;
  wrap.sample(UINT32_MAX - 499, 50);
  assert(!wrap.due(499));
  assert(wrap.due(500));
}
