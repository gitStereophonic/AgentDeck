#include <cassert>
#include <cstring>
#include <vector>
#include "../src/sd_recovery.h"
#include "../src/sd_reset.h"

using namespace NoticeLog;

struct Bus {
  unsigned attempts = 0, pauses = 0, clocks = 0;
  unsigned busy = 0, wait = 0, fill = 515, gpioAttempts = 0;
  uint8_t first = 1, second = 1;
  uint8_t gpioReply = 0xff;
  bool active = false, selected = false, held = false, allLow = false;
  bool lowAfterClock = false, releaseOnClock = false;
  bool freeOnReselect = false, loseRelease = false;
  unsigned extraSelections = 0;
  uint32_t time = 0, tick = 1, releaseAfter = 0;
  ResetTrace trace;
  std::vector<uint8_t> stream;
  std::vector<uint8_t> bytes;

  uint32_t now() { return time; }
  void relax() { time += tick; }

  uint8_t levels() {
    const bool driven = lowAfterClock && !bytes.empty() && (selected || (releaseOnClock && !clocks));
    const bool high = !held && !driven && (!releaseAfter || time >= releaseAfter);

    return (selected ? 2 : 10) | high;
  }

  ResetResult reset(uint8_t detail) {
    return resetCard(*this, detail, trace);
  }

  void begin(uint32_t hz) {
    assert(!active && !selected && attempts < 3);
    assert(attempts == 2 ? gpioAttempts == 1 && pauses == 1 : attempts == pauses);
    assert(hz == (attempts == 1 ? 100000u : 400000u));
    active = true;
    ++attempts;
    clocks = 0;
    bytes.clear();
  }

  void select(bool value) {
    assert(active);

    if (value) {
      assert(!selected && clocks >= 74);

      if (attempts == 3) {
        assert(clocks == (4096 + 20) * 8 && !extraSelections);
        ++extraSelections;

        if (freeOnReselect) {
          stream.clear();
          lowAfterClock = false;
          fill = 515;
        }
      }

      clocks = 0;
    }

    selected = value;
  }

  uint8_t transfer(uint8_t byte) {
    assert(active);

    if (!selected) {
      assert(byte == 0xff);
      clocks += 8;

      if (attempts == 3 && loseRelease && clocks == 256 * 8) {
        return 0;
      }

      return 0xff;
    }

    const unsigned pos = bytes.size();
    bytes.push_back(byte);

    if (pos < fill) {
      assert(byte == 0xff);

      if (!stream.empty()) {
        return stream[pos % stream.size()];
      }

      return allLow || (pos < busy && pos != 2) ? 0 : 0xff;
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

  void gpioReset(Probe& probe, bool extended, bool allowWait) {
    assert(!active && !selected && attempts == 2 && !gpioAttempts);
    ++gpioAttempts;
    active = true;
    bytes.clear();
    clocks = 0;
    resetFrame(*this, probe, extended, allowWait);
    end();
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
  assert(interrupted.reset(0xff) == ResetResult::Idle);
  Bus immediate;
  assert(immediate.reset(0xff) == ResetResult::Idle);
  assert(!immediate.active && immediate.attempts == 1 && !immediate.pauses);
  Bus delayed;
  delayed.busy = 515;
  delayed.fill = 523;
  delayed.wait = 8;
  delayed.first = 0xff;
  assert(delayed.reset(0xff) == ResetResult::Idle);
  assert(!delayed.active && delayed.attempts == 2 && delayed.pauses == 1);
  Bus absent;
  absent.first = absent.second = 0xff;
  assert(absent.reset(0xff) == ResetResult::NoReply);
  assert(!absent.active && absent.attempts == 2 && absent.bytes.size() == 515 + 6 + 10);
  assert(absent.gpioAttempts == 1);
  Bus other;
  other.first = other.second = 0xff;
  assert(other.reset(0x80) == ResetResult::NoReply && !other.gpioAttempts);
  Bus rejected;
  rejected.first = 0;
  rejected.second = 0xff;
  assert(rejected.reset(0xff) == ResetResult::NoReply && !rejected.gpioAttempts);
  Bus illegal;
  illegal.first = 0xff;
  illegal.second = 5;
  assert(illegal.reset(0xff) == ResetResult::Rejected && !illegal.gpioAttempts);
  Bus noise;
  noise.first = 0xff;
  noise.second = 0xfe;
  assert(noise.reset(0xff) == ResetResult::Rejected && !noise.gpioAttempts);
  Bus busy;
  busy.busy = 516;
  busy.fill = 523;
  assert(busy.reset(0xff) == ResetResult::Busy);
  assert(!busy.active && busy.attempts == 1 && busy.bytes.size() == 523);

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

void zeroChecks() {
  Bus longBusy;
  longBusy.busy = 700;
  longBusy.fill = 708;
  assert(longBusy.reset(0) == ResetResult::Idle);
  assert(longBusy.trace.fast.result == ResetResult::Busy && longBusy.trace.fast.bytes == 523);
  assert(longBusy.trace.slow.bytes == 708 && longBusy.trace.slow.response == 1);
  assert(!longBusy.gpioAttempts && longBusy.trace.gpio.result == ResetResult::Skipped);
  Bus held;
  held.held = true;
  assert(held.reset(0) == ResetResult::Held);
  assert(!held.active && held.bytes.empty() && held.trace.fast.before == 10);
  assert(!held.trace.gpio.sent && held.time == 128);
  Bus late;
  late.releaseAfter = 31;
  assert(late.reset(0) == ResetResult::Idle);
  assert(late.trace.fast.result == ResetResult::Held && !late.trace.fast.sent);
  assert(late.trace.slow.sent && late.trace.slow.before == parkedLines && !late.gpioAttempts);
  Bus low;
  low.allLow = true;
  low.fill = 8192;
  assert(low.reset(0) == ResetResult::Low);
  assert(low.trace.fast.bytes == 523 && low.trace.slow.bytes == 8192 && low.trace.gpio.bytes == 8192);
  assert(!low.trace.fast.sent && !low.trace.slow.sent && !low.trace.gpio.sent);
  assert(!low.active && !low.selected && low.bytes.size() == low.fill);
  Bus timeout;
  timeout.busy = timeout.fill = 8192;
  timeout.time = UINT32_MAX - 50;
  timeout.tick = 60;
  assert(timeout.reset(0) == ResetResult::Busy);
  assert(timeout.trace.slow.bytes == 640 && timeout.trace.gpio.bytes == 640);
  assert(!timeout.active && !timeout.selected && timeout.bytes.size() == 640);

  Recovery card;
  card.start();
  card.fail(Init, 1, 0, 100);
  assert(card.due(2100));
  card.start();
  card.trace = timeout.trace;
  card.defer(3400);
  assert(card.failedAt == 100 && card.failures == 2 && !card.due(8399) && card.due(8400));
  assert(card.needsReset(1) && !card.recoveries && card.trace.slow.result == ResetResult::Busy);
  card.start();
  assert(card.trace.fast.result == ResetResult::Skipped);
  Bus retry;
  retry.first = 0;
  retry.second = 0xff;
  retry.gpioReply = 1;
  assert(resetCard(retry, card.data, card.trace) == ResetResult::Idle);
  assert(card.trace.fast.result == ResetResult::Rejected && card.trace.fast.response == 0);
  assert(card.trace.slow.result == ResetResult::NoReply && card.trace.gpio.result == ResetResult::Idle);
  assert(!card.recoveries && !retry.active && !retry.selected);
  card.ready();
  assert(!card.lastRequested && card.recoveries == 1 && card.attempts == 3 && !card.waitMs);
}

void probeChecks() {
  Bus mixed;
  mixed.stream = {0, 0xff, 0xff, 0xfe};
  mixed.fill = 8192;
  mixed.time = UINT32_MAX - 20;
  mixed.tick = 60;
  assert(mixed.reset(0) == ResetResult::Busy);
  const auto& fast = mixed.trace.fast;
  assert(fast.zeros == 131 && fast.ones == 262 && fast.other() == 130);
  assert(fast.maxFF == 2 && fast.eligibleFF == 2 && fast.stop == DrainStop::Bytes);

  for (auto p : {mixed.trace.slow, mixed.trace.gpio}) {
    assert(p.bytes == 640 && p.zeros == 160 && p.ones == 320 && p.other() == 160);
    assert(!p.sent && p.elapsed == 600 && p.stop == DrainStop::Time);
  }

  Bus early;
  early.fill = 8192;
  early.stream.assign(8192, 0);
  early.stream[520] = 0xff;

  for (unsigned i = 0; i < 514; ++i) {
    early.stream[i] = 0xff;
  }

  assert(early.reset(0) == ResetResult::Busy);
  assert(early.trace.fast.maxFF == 514 && early.trace.fast.eligibleFF == 1);
  assert(early.trace.gpio.stop == DrainStop::Bytes && early.trace.gpio.bytes == 8192);
  assert(early.trace.gpio.elapsed == 128 && !early.trace.gpio.sent);

  struct AtLimit : Bus {
    void relax() { time += bytes.size() == 64 ? 92 : 4; }
  } limit;
  limit.active = limit.selected = true;
  limit.fill = 8192;
  limit.allLow = true;
  Probe final;
  assert(!drain(limit, final, true) && final.stop == DrainStop::Both);
  assert(final.elapsed == 600 && final.bytes == 8192 && final.zeros == final.bytes);
  assert(final.result == ResetResult::Low && !final.maxFF && !final.other());

  Bus free;
  assert(free.reset(0) == ResetResult::Idle);
  assert(free.trace.fast.ones == 515 && free.trace.fast.maxFF == 515);
  assert(free.trace.fast.eligibleFF == 515 && free.trace.fast.stop == DrainStop::Free);
  assert(free.trace.slow.stop == DrainStop::None && !free.trace.slow.bytes);
  Bus held;
  held.held = true;
  assert(held.reset(0) == ResetResult::Held);
  assert(held.trace.gpio.stop == DrainStop::None && !held.trace.gpio.bytes);

  char line[256];
  const size_t size = mixed.trace.format(line, sizeof(line), UINT32_MAX, 1, 0, false);
  assert(size == strlen(line) && size < 256 && line[size - 1] == '\n');
  assert(strchr(line, '\n') == line + size - 1);
  assert(strstr(line, "DECK sd=probe try=4294967295 sd=0100 auto=1 "));
  assert(strstr(line, "w=0 400=Busy/Bytes,523,131,262,2,2,0,B3B,-,3F,-"));
  assert(strstr(line, "100=Busy/Time,640,160,320,2,2,600,B3B,-,3F,-"));
  assert(strstr(line, "gpio=Busy/Time,640,160,320,2,2,600,B3B,-,3F,-"));
  assert(!mixed.trace.format(line, 40, 7, 1, 0, false));
  assert(free.trace.format(line, sizeof(line), 9, 1, 255, true));
  assert(strstr(line, "sd=01FF auto=0 w=0 400=Idle/Free,515,0,515,515,515,0,B3B,01,3F,- 100=- gpio=-"));
  Probe largest;
  largest.result = ResetResult::Rejected;
  largest.stop = DrainStop::Bytes;
  largest.elapsed = UINT32_MAX;
  largest.bytes = largest.maxFF = largest.eligibleFF = 8192;
  largest.zeros = largest.ones = 3000;
  largest.sent = true;
  ResetTrace worst;
  worst.fast = worst.slow = worst.gpio = largest;
  worst.gpio.waitAt = 8192;
  assert(worst.format(line, sizeof(line), UINT32_MAX, 1, 255, false) > 0);
  assert(strlen(line) < sizeof(line) && strstr(line, "gpio=Reject/Bytes"));
  assert(!worst.format(line, strlen(line), UINT32_MAX, 1, 255, false));
}

void selectionChecks() {
  Bus pulse;
  pulse.fill = 9728;
  pulse.stream.assign(pulse.fill, 0);
  pulse.stream[0] = 0x80;
  pulse.lowAfterClock = true;
  pulse.tick = 10;
  pulse.time = UINT32_MAX - 1300;
  Bus stuck = pulse;
  assert(stuck.reset(0) == ResetResult::Busy);

  for (auto p : {stuck.trace.fast, stuck.trace.slow, stuck.trace.gpio}) {
    assert(p.singleAt == 1 && p.singleValue == 0x80 && p.miso == 0x33);
    assert(p.zeros == p.bytes - 1 && !p.sent && !p.ones && p.other() == 1);
  }

  const Probe& gpio = stuck.trace.gpio;
  assert(!stuck.trace.fast.waitAt && !stuck.trace.slow.waitAt && gpio.waitAt == 3840);
  assert(gpio.stop == DrainStop::Time && gpio.elapsed == 2600 && gpio.bytes == 3939);
  assert(stuck.gpioAttempts == 1 && !stuck.selected && !stuck.active);
  char line[256];
  assert(stuck.trace.format(line, sizeof(line), UINT32_MAX, 1, 0, false));
  assert(strstr(line, "auto=1 w=3840 400=Busy/Bytes,523,522,0,0,0,0,B3B,-,33,1:80"));
  assert(strstr(line, "gpio=Busy/Time,3939,3938,0,0,0,2600,B3B,-,33,1:80"));
  Bus capped = pulse;
  capped.tick = 0;
  capped.releaseOnClock = true;
  capped.stream[0] = 0;
  capped.stream[522] = 0x07;
  assert(capped.reset(0) == ResetResult::Busy);
  assert(capped.trace.fast.singleAt == 523 && capped.trace.gpio.singleValue == 7);
  assert(capped.trace.gpio.miso == 0x31 && capped.trace.gpio.waitAt == 8192);
  assert(capped.trace.gpio.bytes == capped.fill && capped.trace.gpio.stop == DrainStop::Bytes);
  Bus noisy = pulse;
  noisy.stream[600] = 1;
  assert(noisy.reset(0) == ResetResult::Busy);
  assert(noisy.trace.fast.singleAt && !noisy.trace.slow.singleAt && !noisy.trace.slow.singleValue);
  assert(!noisy.trace.gpio.waitAt && !noisy.trace.gpio.sent);
  Bus missing = pulse;
  missing.stream[0] = 0;
  missing.stream[600] = 0x10;
  assert(missing.reset(0) == ResetResult::Busy);
  assert(!missing.trace.fast.singleAt && missing.trace.slow.singleAt == 601 && !missing.trace.gpio.waitAt);
  Bus ff = pulse;
  ff.stream[0] = 0xff;
  assert(ff.reset(0) == ResetResult::Busy && !ff.trace.gpio.waitAt);
  Bus silent = pulse;
  assert(silent.reset(0xff) == ResetResult::Busy && !silent.gpioAttempts);
  Bus shortRun = pulse;

  for (unsigned i = 3849; i < 3856; ++i) {
    shortRun.stream[i] = 0xff;
  }

  Bus freed = shortRun;
  assert(shortRun.reset(0) == ResetResult::Busy && !shortRun.trace.gpio.sent);
  assert(shortRun.trace.gpio.waitAt && shortRun.trace.gpio.maxFF == 7);
  freed.stream[3856] = 0xff;
  freed.fill = 3857;
  freed.lowAfterClock = false;
  freed.gpioReply = 1;
  Bus rejected = freed;
  rejected.gpioReply = 5;
  assert(rejected.reset(0) == ResetResult::Rejected && rejected.trace.gpio.sent);
  assert(freed.reset(0) == ResetResult::Idle);
  assert(freed.trace.gpio.sent && freed.trace.gpio.response == 1 && freed.trace.gpio.waitAt == 3840);
  assert(freed.trace.gpio.bytes == 3857 && freed.trace.gpio.elapsed == 940 && !freed.trace.gpio.singleAt);
  assert(!freed.selected && !freed.active && freed.trace.gpio.stop == DrainStop::Free);
}

void reselectChecks() {
  Bus model;
  model.lowAfterClock = model.releaseOnClock = true;
  model.tick = 10;
  model.fill = 9728;
  model.stream.assign(model.fill, 0);
  model.stream[0] = 0x80;
  Bus busy = model;
  assert(busy.reset(0) == ResetResult::Busy);
  const auto& last = busy.trace.reselect;
  assert(busy.extraSelections == 1 && !busy.active && !busy.selected);
  assert(last.bytes == 523 && last.singleAt == 1 && last.singleValue == 0x80);
  assert(last.miso == 0x31 && !last.sent && !last.waitAt && !last.eligibleFF);
  assert(busy.trace.deselected == 4096 && busy.trace.gpio.waitAt == 3840);
  char line[256];
  busy.trace.fast.elapsed = busy.trace.slow.elapsed = busy.trace.gpio.elapsed = UINT32_MAX;
  const size_t length = busy.trace.format(line, sizeof(line), UINT32_MAX, 1, 0, false);
  assert(length && length == strlen(line) && length < sizeof(line));
  assert(strstr(line, " cs=4096,Busy,523,0,31,1:80,-\n"));
  assert(!busy.trace.format(line, length, UINT32_MAX, 1, 0, false));
  Bus dropped = model;
  dropped.loseRelease = true;
  assert(dropped.reset(0) == ResetResult::Held && !dropped.active && !dropped.selected);
  assert(!dropped.extraSelections && !dropped.trace.reselect.sent && dropped.trace.deselected == 256);
  Bus wrongValue = model;
  wrongValue.stream[0] = 0x40;
  assert(wrongValue.reset(0) == ResetResult::Busy && wrongValue.attempts == 2);
  Bus immediateRelease = model;
  immediateRelease.releaseOnClock = false;
  assert(immediateRelease.reset(0) == ResetResult::Busy && immediateRelease.attempts == 2);
  Bus changed = model;
  changed.stream[1000] = 0x80;
  assert(changed.reset(0) == ResetResult::Busy && changed.attempts == 2);
  Bus ff = model;
  assert(ff.reset(0xff) == ResetResult::Busy && ff.attempts == 1);
  Bus rejected = model;
  rejected.freeOnReselect = true;
  rejected.gpioReply = 5;
  assert(rejected.reset(0) == ResetResult::Rejected && rejected.trace.reselect.sent);
  Bus freed = model;
  freed.freeOnReselect = true;
  freed.gpioReply = 1;
  Recovery card;
  card.start();
  card.fail(Init, 1, 0, 50);
  assert(card.due(2050));
  card.start();
  assert(resetCard(freed, card.data, card.trace) == ResetResult::Idle);
  assert(!freed.active && !freed.selected && freed.extraSelections == 1);
  assert(card.trace.gpio.result == ResetResult::Busy && !card.trace.gpio.sent);
  assert(card.trace.reselect.sent && card.trace.reselect.response == 1 && !card.recoveries);
  assert(card.trace.reselect.eligibleFF == 515 && card.trace.reselect.stop == DrainStop::Free);
  card.ready();
  assert(!card.lastRequested && card.recoveries == 1);
  card.start();
  assert(card.trace.reselect.result == ResetResult::Skipped && !card.trace.deselected);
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
  assert(resetCard(bus, card.data, card.trace) == ResetResult::Idle);
  assert(bus.gpioAttempts == 1 && !bus.active && !card.recoveries);
  card.ready();
  assert(!card.lastRequested && card.recoveries == 1 && card.attempts == 2);
  assert(!card.due(60000) && card.code == 1 && card.data == 0xff);
  card.fail(Init, 1, 0, 10000);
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
  zeroChecks();
  probeChecks();
  selectionChecks();
  reselectChecks();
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
