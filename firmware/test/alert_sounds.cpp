#include <cassert>
#include "../src/alert_sounds.h"

using namespace AlertSounds;

int crossings(const int16_t* samples, int count) {
  int result = 0;

  for (int i = 1; i < count; ++i) {
    if (samples[i - 1] <= 0 && samples[i] > 0) {
      result++;
    }
  }

  return result;
}

int main() {
  int16_t samples[maxSamples + 1] = {};
  samples[maxSamples] = 42;

  for (int row = 0; row < Count; ++row) {
    const auto tone = pattern(row);
    assert((tone.durationMs * tone.repeats + 65 * (tone.repeats - 1)) * samplesPerMs <= maxSamples);
    const int n = render(row, samples);
    assert(samples[0] == 0 && samples[n - 1] == 0 && samples[maxSamples] == 42);
    assert(crossings(samples, n) > 0);
  }

  assert(render(Approval, samples) == 295 * samplesPerMs);

  for (int beat = 0; beat < 3; ++beat) {
    const auto* start = samples + beat * 120 * samplesPerMs;
    assert(crossings(start, 55 * samplesPerMs) == 93);

    if (beat < 2) {
      assert(crossings(start + 55 * samplesPerMs, 65 * samplesPerMs) == 0);
    }
  }

  assert(render(Question, samples) == 245 * samplesPerMs);
  assert(crossings(samples, 90 * samplesPerMs) < crossings(samples + 155 * samplesPerMs, 90 * samplesPerMs));
  assert(render(Reminder, samples) == 180 * samplesPerMs);

  Queue queue;
  assert(queue.observe(1, 2, 7, true, 10) == Approval);
  assert(nextAlert(queue.pending, true) == Approval);
  assert(queue.observe(1, 2, 7, false, 70000) == None);
  assert(queue.pending == Approval);
  queue.finish(false, 70001);
  assert(nextAlert(queue.pending, true) == Question);
  assert(queue.observe(1, 2, 0x10000007, false, 70002) == None);
  assert(queue.observe(1, 2, 7, false, 130000) == None);
  assert(queue.observe(1, 2, 7, false, 130001) == Reminder);
  assert(nextAlert(queue.pending, true) == Question);
  assert(nextAlert(queue.pending, false) == Reminder);
  queue.finish(true, 130002);
  assert(queue.observe(1, 2, 7, false, 130003) == Reminder);
  assert(queue.observe(1, 3, 8, false, 130004) == Approval);
  assert(queue.observe(0, 3, 0, false, 130005) == None);
  assert(queue.pending == None && queue.retry == None);

  assert(queue.observe(1, 3, 9, true, UINT32_MAX - 500) == Approval);
  queue.finish(false, UINT32_MAX - 500);
  assert(queue.observe(1, 3, 9, false, 59498) == None);
  assert(queue.observe(1, 3, 9, false, 59499) == Reminder);
  assert(queue.observe(255, 0, 0, true, 59500) == None);
  assert(queue.pending == None);
}
