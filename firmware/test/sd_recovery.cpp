#include <cassert>
#include <vector>
#include "../src/sd_recovery.h"
#include "../src/sd_reset.h"

using namespace NoticeLog;

struct Bus {
  unsigned attempts = 0, pauses = 0, clocks = 0;
  unsigned busy = 0, wait = 0, fill = 515, gpioAttempts = 0;
  uint8_t first = 1, second = 1;
  uint8_t gpioReply = 0xff;
  bool active = false, selected = false;
  std::vector<uint8_t> bytes;

  void begin(uint32_t hz) {
    assert(!active && !selected && attempts == pauses && attempts < 2);
    assert(hz == (attempts ? 100000u : 400000u));
    active = true;
    ++attempts;
    clocks = 0;
    bytes.clear();
  }

  void select(bool value) {
    assert(active);

    if (value) {
      assert(!selected && clocks >= 74);
      clocks = 0;
    }

    selected = value;
  }

  uint8_t transfer(uint8_t byte) {
    assert(active);

    if (!selected) {
      assert(byte == 0xff);
      clocks += 8;

      return 0xff;
    }

    const unsigned pos = bytes.size();
    bytes.push_back(byte);

    if (pos < fill) {
      assert(byte == 0xff);

      return pos < busy && pos != 2 ? 0 : 0xff;
    }

    constexpr uint8_t reset[] = {0x40, 0, 0, 0, 0, 0x95};
    const unsigned offset = pos - fill;
    assert(byte == (offset < sizeof(reset) ? reset[offset] : 0xff));

    if (offset == sizeof(reset) + wait) {
      return gpioAttempts ? gpioReply : attempts == 1 ? first : second;
    }

    return 0xff;
  }

  void end() {
    assert(active && !selected && clocks >= 8);
    active = false;
  }

  void pause() {
    assert(!active && !selected);
    ++pauses;
  }

  ResetResult gpioReset() {
    assert(!active && !selected && attempts == 2 && !gpioAttempts);
    ++gpioAttempts;
    active = true;
    bytes.clear();
    clocks = 0;
    const auto result = resetFrame(*this);
    end();

    return result;
  }
};

struct Pins {
  uint8_t sent = 0;
  unsigned samples = 0, halves = 0;
  bool high = false;

  void mosi(bool value) {
    assert(!high && halves == samples * 2);
    sent = (sent << 1) | value;
  }

  void halfCycle() {
    ++halves;
  }

  void clock(bool value) {
    assert(value != high && halves == 2 * samples + unsigned(value));
    high = value;
  }

  bool miso() {
    assert(high && samples < 8 && halves == (samples + 1) * 2);

    return 0xa1 & (0x80 >> samples++);
  }
};

void resetChecks() {
  Pins pins;
  assert(clockByte(pins, 0x95) == 0xa1);
  assert(!pins.high && pins.samples == 8 && pins.sent == 0x95);
  Bus interrupted;
  interrupted.busy = 514;
  interrupted.fill = 522;
  assert(resetCard(interrupted, true) == ResetResult::Idle);
  Bus immediate;
  assert(resetCard(immediate, true) == ResetResult::Idle);
  assert(!immediate.active && immediate.attempts == 1 && !immediate.pauses);
  Bus delayed;
  delayed.busy = 515;
  delayed.fill = 523;
  delayed.wait = 8;
  delayed.first = 0xff;
  assert(resetCard(delayed, true) == ResetResult::Idle);
  assert(!delayed.active && delayed.attempts == 2 && delayed.pauses == 1);
  Bus absent;
  absent.first = absent.second = 0xff;
  assert(resetCard(absent, true) == ResetResult::NoReply);
  assert(!absent.active && absent.attempts == 2 && absent.bytes.size() == 515 + 6 + 10);
  assert(absent.gpioAttempts == 1);
  Bus other;
  other.first = other.second = 0xff;
  assert(resetCard(other, false) == ResetResult::NoReply && !other.gpioAttempts);
  Bus rejected;
  rejected.first = 0;
  rejected.second = 0xff;
  assert(resetCard(rejected, true) == ResetResult::NoReply && !rejected.gpioAttempts);
  Bus illegal;
  illegal.first = 0xff;
  illegal.second = 5;
  assert(resetCard(illegal, true) == ResetResult::Rejected && !illegal.gpioAttempts);
  Bus noise;
  noise.first = 0xff;
  noise.second = 0xfe;
  assert(resetCard(noise, true) == ResetResult::Rejected && !noise.gpioAttempts);
  Bus busy;
  busy.busy = 516;
  busy.fill = 523;
  assert(resetCard(busy, true) == ResetResult::Busy);
  assert(!busy.active && busy.attempts == 1 && busy.bytes.size() == 523);

  for (Step step : {Init, Identity, Volume, Journal, Lost, Changed}) {
    Recovery recovery;
    recovery.start();
    assert(!recovery.needsReset(1));
    recovery.fail(step, 1, 255, 0);
    recovery.start();
    assert(recovery.needsReset(1) == (step == Init));
    assert(recovery.silentTimeout(1) == (step == Init));
    recovery.ready();
    assert(!recovery.needsReset(1));
    recovery.fail(step, 6, 255, 1);
    recovery.start();
    assert(!recovery.needsReset(1) && !recovery.silentTimeout(1));
  }
}

void automaticChecks() {
  Recovery card;
  card.start();
  card.fail(Init, 1, 0xff, 10);
  assert(!card.due(2009) && card.due(2010));
  card.start();
  Bus bus;
  bus.first = bus.second = 0xff;
  bus.gpioReply = 1;
  assert(resetCard(bus, card.silentTimeout(1)) == ResetResult::Idle);
  assert(bus.gpioAttempts == 1 && !bus.active && !card.recoveries);
  card.ready();
  assert(!card.lastRequested && card.recoveries == 1 && card.attempts == 2);
  assert(!card.due(60000) && card.code == 1 && card.data == 0xff);
  card.fail(Init, 1, 0, 10000);
  assert(!card.silentTimeout(1));
  card.start(true);
  card.fail(Init, 1, 0xff, 11000);
  assert(card.due(16000));
  card.start();
  card.ready();
  assert(card.lastRequested && card.recoveries == 2);
  card.fail(Lost, 9, 0xff, 17000);
  card.start();
  card.ready();
  assert(!card.lastRequested && card.recoveries == 3);
}

int main() {
  resetChecks();
  automaticChecks();
  Recovery card;
  card.start();
  assert(card.attempts == 1 && card.mhz == 16);
  card.ready();
  assert(!card.recoveries && !card.due(60000));
  card.fail(Lost, 9, 255, 1000);
  assert(card.remaining(1500) == 1500);
  assert(!card.due(2999) && card.due(3000));
  assert(card.problem == Lost && card.code == 9 && card.data == 255);
  card.start();
  assert(card.mhz == 4 && card.failedMHz == 16);
  assert(!card.due(10000));
  card.ready();
  assert(card.recoveries == 1 && card.streak == 0);
  assert(card.problem == Lost && card.failedAt == 1000);

  const unsigned waits[] = {2, 5, 15, 30, 60, 60, 60};
  uint32_t now = UINT32_MAX - 500;

  for (unsigned seconds : waits) {
    card.fail(Init, 1, 0, now);
    const uint32_t delay = seconds * 1000;
    assert(card.remaining(now) == delay);
    assert(!card.due(now + delay - 1));
    now += delay;
    assert(card.due(now) && !card.remaining(now));
    card.start();
    assert(card.mhz == 4);
  }

  card.ready();
  assert(card.recoveries == 2 && card.failures == 8 && card.attempts == 9);
  assert(card.problem == Init && card.code == 1 && card.data == 0);
  card.fail(Identity, 1, 0, now);
  assert(card.remaining(now) == 2000);
  // Manual retry may start before the deadline without leaving a second scheduled attempt
  card.start();
  assert(!card.due(now + 2000));
  card.fail(Volume, 3, 0, now);
  assert(card.due(now + 5000));
  card.start();
  card.fail(Volume, 0, 0, now);
  assert(!card.due(now + 60000));
  card.start();
  card.fail(Journal, 3, 0, now);
  assert(!card.due(now + 60000));
  card.start();
  card.fail(Changed, 0, 0, now);
  assert(!card.due(now + 60000));
}
