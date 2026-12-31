#include <cassert>
#include "../src/ota_restore.h"

using namespace Ota;

constexpr uint32_t slot = 0x180000;

void put(uint8_t* bytes, uint32_t value) {
  memcpy(bytes, &value, 4);
}

void row(uint8_t* bytes, uint32_t version) {
  put(bytes, version);
  put(bytes + 4, 65536);
  memset(bytes + 8, version, 32);
  memcpy(bytes + 40, "2026-01-02", 10);
}

void pages() {
  RestoreCatalog catalog;
  uint8_t data[RestoreCatalog::capacity] = {'A', 'D', 'R', '1'};
  put(data + 4, 38);
  assert(catalog.load(data, 16, 38, 0, slot) && !catalog.total);
  assert(!catalog.load(data, 16, 38, 1, slot));
  put(data + 12, 9);

  for (uint32_t i = 0; i < 8; i++) {
    row(data + 16 + i * 50, 37 - i);
  }

  assert(catalog.load(data, sizeof(data), 38, 7, slot));
  assert(catalog.total == 9 && catalog.current().version == 30);
  assert(!strcmp(catalog.current().date, "2026-01-02"));
  assert(!catalog.load(data, sizeof(data), 38, 8, slot));
  assert(!catalog.total);
  assert(!catalog.load(data, sizeof(data) - 1, 38, 0, slot));
  assert(!catalog.load(data, sizeof(data), 39, 0, slot));
  row(data + 66, 37);
  assert(!catalog.load(data, sizeof(data), 38, 0, slot));
  put(data + 8, 1);
  row(data + 16, 29);
  assert(catalog.load(data, 66, 38, 8, slot));
  assert(catalog.selected == 8 && catalog.current().version == 29);
  assert(!catalog.load(data, 66, 38, 9, slot));
  assert(!catalog.load(data, 67, 38, 8, slot));
  data[56] = 0;
  assert(!catalog.load(data, 66, 38, 8, slot));
  row(data + 16, 38);
  assert(!catalog.load(data, 66, 38, 8, slot));
  row(data + 16, 25);
  assert(!catalog.load(data, 66, 38, 8, slot));
  row(data + 16, 26);
  put(data + 4, 42);
  put(data + 8, 0);
  put(data + 12, 1);
  assert(!catalog.load(data, 66, 42, 0, slot));
  row(data + 16, 41);
  assert(!catalog.load(data, 66, 42, 0, slot));
  put(data + 4, 43);
  row(data + 16, 42);
  assert(catalog.load(data, 66, 43, 0, slot));
  assert(!catalog.load(data, 66, 43, 1, slot));
  put(data + 4, 38);
  put(data + 8, 1);
  put(data + 12, 9);
  row(data + 16, 26);
  put(data + 20, slot + 16);
  assert(!catalog.load(data, 66, 38, 8, slot));
  put(data + 12, UINT32_MAX);
  assert(!catalog.load(data, 66, 38, UINT32_MAX, slot));
  catalog.opened = UINT32_MAX - 100;
  assert(!catalog.expired(catalog.opened + 29999));
  assert(catalog.expired(catalog.opened + 30000));
}

void manifest() {
  RestoreBuild choice = {};
  choice.version = 37;
  choice.size = 65536;
  memset(choice.hash, 42, 32);
  uint8_t request[41] = {};
  assert(firmwareRequest(request, 38, 37, &choice) == 41);
  assert(request[0] == 38 && RestoreCatalog::number(request + 1) == 38 && RestoreCatalog::number(request + 5) == 37);
  assert(!memcmp(request + 9, choice.hash, 32));
  assert(firmwareRequest(request, 38, 39, nullptr) == 9 && request[0] == 8);
  uint8_t header[44] = {'A', 'D', 'V', '1'};
  put(header + 4, 37);
  put(header + 8, choice.size);
  memcpy(header + 12, choice.hash, 32);
  assert(acceptsImage(header, 38, 37, slot, &choice));
  assert(!acceptsImage(header, 41, 37, slot, &choice));
  assert(!acceptsImage(header, 38, 37, slot, nullptr));
  assert(!acceptsImage(header, 37, 37, slot, nullptr));
  assert(acceptsImage(header, 36, 37, slot, nullptr));
  assert(!acceptsImage(header, 36, 37, slot, &choice));
  assert(!acceptsImage(header, 37, 37, slot, &choice));
  assert(!acceptsImage(header, 38, 36, slot, &choice));
  header[43] ^= 1;
  assert(!acceptsImage(header, 38, 37, slot, &choice));
  header[43] ^= 1;
  put(header + 8, choice.size + 16);
  assert(!acceptsImage(header, 38, 37, slot, &choice));
  put(header + 8, choice.size);
  put(header + 4, 36);
  assert(!acceptsImage(header, 38, 36, slot, &choice));
  put(header + 8, choice.size);
  put(header + 4, 41);
  choice.version = 41;
  assert(!acceptsImage(header, 42, 41, slot, &choice));
  put(header + 4, 42);
  choice.version = 42;
  assert(acceptsImage(header, 43, 42, slot, &choice));
}

struct DelayedCheck {
  uint32_t reads = 0;
  bool busy = false, done = false;
  Cycle::Copy result = Cycle::Copy::Verified;

  bool submit(const Cycle::Manifest&, const uint8_t*) {
    if (busy) {
      return false;
    }

    reads++;
    busy = true;
    done = false;

    return true;
  }

  bool take(Cycle::Copy& copy, uint8_t* card) {
    assert(busy);

    if (!done) {
      return false;
    }

    busy = false;
    copy = result;

    if (copy == Cycle::Copy::Verified) {
      card[0] = 1;
    }

    return true;
  }
};

void copyReview() {
  using Result = CopyReview::Result;
  CopyReview review;
  DelayedCheck worker;
  Cycle::Manifest image = {};
  uint8_t card[Cycle::cardBytes] = {};
  assert(review.begin(worker, image, card, true));

  for (uint32_t now = 0; now < 12000; now += 100) {
    assert(review.poll(worker, card, true) == Result::Waiting);
    assert(!review.begin(worker, image, card, false));
    assert(worker.reads == 1 && !card[0]);
  }

  worker.done = true;
  assert(review.poll(worker, card, true) == Result::Restore);
  assert(worker.reads == 1 && card[0] && !worker.busy);
  assert(review.poll(worker, card, true) == Result::Waiting);
  assert(review.begin(worker, image, card, true));
  assert(review.poll(worker, card, false) == Result::Waiting);
  assert(review.poll(worker, card, true) == Result::Waiting);
  worker.done = true;
  assert(review.poll(worker, card, true) == Result::Offline);
  assert(!worker.busy);
  assert(review.begin(worker, image, card, false));
  worker.done = true;
  assert(review.poll(worker, card, true) == Result::Update);

  worker.busy = true;
  assert(!review.begin(worker, image, card, true));
  assert(!review.pending);
  worker.busy = false;
  const Cycle::Copy failures[] = {Cycle::Copy::Missing, Cycle::Copy::Changed};

  for (auto failure : failures) {
    assert(review.begin(worker, image, card, true));
    worker.result = failure;
    worker.done = true;
    assert(review.poll(worker, card, true) == Result::NeedBackup);
  }

  assert(review.begin(worker, image, card, false));
  worker.done = true;
  assert(review.poll(worker, card, false) == Result::Offline);
}

int main() {
  pages();
  manifest();
  copyReview();
}
