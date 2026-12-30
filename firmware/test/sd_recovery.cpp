#include <cassert>
#include <vector>
#include "../src/sd_recovery.h"
#include "../src/sd_reset.h"

using namespace NoticeLog;

struct Bus {
  unsigned attempts = 0, pauses = 0, clocks = 0;
  unsigned busy = 0, wait = 0;
  uint8_t first = 1, second = 1;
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

    if (pos <= busy) {
      assert(byte == 0xff);

      return pos == busy ? 0xff : 0;
    }

    constexpr uint8_t reset[] = {0x40, 0, 0, 0, 0, 0x95};
    const unsigned offset = pos - busy - 1;
    assert(byte == (offset < sizeof(reset) ? reset[offset] : 0xff));

    if (offset == sizeof(reset) + wait) {
      return attempts == 1 ? first : second;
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
};

void resetChecks() {
  Bus immediate;
  assert(resetCard(immediate) == ResetResult::Idle);
  assert(!immediate.active && immediate.attempts == 1 && !immediate.pauses);
  Bus delayed;
  delayed.busy = 514;
  delayed.wait = 8;
  delayed.first = 0xff;
  assert(resetCard(delayed) == ResetResult::Idle);
  assert(!delayed.active && delayed.attempts == 2 && delayed.pauses == 1);
  Bus absent;
  absent.first = absent.second = 0xff;
  assert(resetCard(absent) == ResetResult::NoReply);
  assert(!absent.active && absent.attempts == 2 && absent.bytes.size() == 17);
  Bus rejected;
  rejected.first = 0;
  rejected.second = 5;
  assert(resetCard(rejected) == ResetResult::Rejected && !rejected.active);
  Bus busy;
  busy.busy = 1000;
  assert(resetCard(busy) == ResetResult::Busy);
  assert(!busy.active && busy.attempts == 1 && busy.bytes.size() == 520);

  for (Step step : {Init, Identity, Volume, Journal, Lost, Changed}) {
    Recovery recovery;
    recovery.start();
    assert(!recovery.needsReset(1));
    recovery.fail(step, 1, 255, 0);
    recovery.start();
    assert(recovery.needsReset(1) == (step == Init));
    recovery.ready();
    assert(!recovery.needsReset(1));
    recovery.fail(step, 6, 255, 1);
    recovery.start();
    assert(!recovery.needsReset(1));
  }
}

int main() {
  resetChecks();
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
