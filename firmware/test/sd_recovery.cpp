#include <cassert>
#include "../src/sd_recovery.h"

using namespace NoticeLog;

int main() {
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
