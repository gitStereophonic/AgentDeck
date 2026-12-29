#include <cassert>
#include "../src/ota_health.h"

using Ota::BootHealth;

void run(BootHealth& health, uint32_t start) {
  for (uint32_t offset = 0; offset < 60000; offset += 1000) {
    const uint32_t now = start + offset;
    assert(health.due(now));
    health.sample(now, true, true, true, true, true, now);
    assert(health.phase == BootHealth::Stabilizing);
    assert(!health.due(now + 999));
  }
}

int main() {
  BootHealth health;
  run(health, 0);
  health.sample(60000, true, true, true, true, true, 59999);
  assert(health.phase == BootHealth::Sessions);
  health.sample(61000, true, true, true, true, true, 60000);
  assert(health.phase == BootHealth::Ready);
  health.phase = BootHealth::Passed;
  assert(!health.due(90000));

  health = {};
  run(health, 100);

  for (uint32_t now = 60100; now < 180100; now += 1000) {
    health.sample(now, true, true, true, false, true, now);
    assert(health.phase == BootHealth::Mac);
  }

  health.sample(180100, true, true, true, true, false, 180100);
  assert(health.phase == BootHealth::Sessions);
  health.sample(181100, true, true, true, true, true, 174599);
  assert(health.phase == BootHealth::Sessions);
  health.sample(182100, true, true, true, true, true, 182100);
  assert(health.phase == BootHealth::Ready);

  health = {};
  run(health, 0);
  health.sample(60000, true, true, false, true, true, 60000);
  assert(health.phase == BootHealth::Keyboard);
  health.sample(61000, true, false, true, true, true, 61000);
  assert(health.phase == BootHealth::Display);
  health.sample(62000, false, true, true, true, true, 62000);
  assert(health.phase == BootHealth::Storage);
  run(health, 63000);
  health.sample(140000, true, true, true, true, true, 140000);
  assert(health.phase == BootHealth::Stabilizing && health.since == 140000);

  health = {};
  const uint32_t nearWrap = UINT32_MAX - 30000;
  run(health, nearWrap);
  health.sample(nearWrap + 60000, true, true, true, true, true, nearWrap + 60000);
  assert(health.phase == BootHealth::Ready);
  health.phase = BootHealth::Failed;
  assert(!health.due(100000));
  health.phase = BootHealth::Blocked;
  assert(!health.due(100000));
}
