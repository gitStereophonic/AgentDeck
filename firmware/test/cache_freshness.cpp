#include <cassert>
#include "../src/cache_freshness.h"

using namespace Offline;

int main() {
  CacheProof first = {1, {17}, {42}};
  CacheProof changed = {1, {18}, {43}};
  CacheProof unverified = {0, {}, {44}};
  CacheProof invalid = first;
  invalid.verified = 2;
  assert(!invalid.valid());
  invalid.verified = 0;
  assert(!invalid.valid());
  assert(first.valid() && unverified.valid());

  CacheCheck chat = {};
  const uint8_t idle = 4, working = 0;
  assert(chat.status(nullptr, idle, false, 20) == Freshness::Offline);
  assert(chat.status(first.revision, idle, false, 20) == Freshness::Sync);
  chat.saved(first, idle, 20, 600000);
  assert(chat.status(first.revision, idle, false, 21, first.content) == Freshness::Fresh);
  assert(chat.status(first.revision, working, false, 21) == Freshness::Sync);
  assert(chat.status(first.revision, idle, false, 600020) == Freshness::Sync);
  assert(chat.status(changed.revision, idle, false, 22) == Freshness::Stale);
  assert(chat.status(changed.revision, idle, true, 23) == Freshness::Sync);

  CacheCheck other = chat;
  chat.retry = true;
  assert(chat.status(first.revision, idle, false, 24) == Freshness::Retry);
  assert(chat.status(first.revision, idle, true, 25) == Freshness::Sync);
  assert(other.status(first.revision, idle, false, 25) == Freshness::Fresh);

  // A new session revision with the same visible messages leaves the reader current
  CacheProof renamed = first;
  memcpy(renamed.revision, changed.revision, sizeof(renamed.revision));
  chat.saved(renamed, idle, 26, 600000);
  assert(chat.status(changed.revision, idle, false, 27, first.content) == Freshness::Fresh);

  // The list updates while the reader keeps the previous copy
  chat.saved(changed, idle, 28, 600000);
  assert(chat.status(changed.revision, idle, false, 29) == Freshness::Fresh);
  assert(chat.status(changed.revision, idle, false, 29, first.content) == Freshness::Stale);
  assert(chat.status(changed.revision, idle, false, 29, changed.content) == Freshness::Fresh);
  chat.invalidate();
  assert(chat.status(nullptr, idle, false, 30) == Freshness::Offline);
  assert(chat.status(nullptr, idle, false, 30, first.content) == Freshness::Stale);
  assert(chat.status(changed.revision, idle, false, 31) == Freshness::Sync);

  chat.saved(unverified, working, 32, 60000);
  assert(chat.status(changed.revision, working, false, 33) == Freshness::Retry);
  chat.saved(first, working, UINT32_MAX - 499, 60000);
  assert(chat.status(first.revision, working, false, 59499) == Freshness::Fresh);
  assert(chat.status(first.revision, working, false, 59500) == Freshness::Sync);
}
