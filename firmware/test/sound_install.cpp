#include <algorithm>
#include <atomic>
#include <cassert>
#include <cstdio>
#include <fcntl.h>
#include <map>
#include <string>
#include "../src/sound_library.h"

using std::min;
using std::string;

#if __has_include(<sound_bank.h>)
#include <sound_bank.h>
#else
namespace SoundLibrary {
constexpr int16_t samples[300] = {1, -2};
constexpr Sound bank[] = {
  {"@A", samples, 300}, {"@B", samples, 300}, {"@C", samples, 300},
  {"@D", samples, 300}, {"@E", samples, 300}, {"@F", samples, 300}
};
constexpr uint8_t pack[] = {0, 1, 2, 3, 4, 5};
}
#endif

namespace SoundFiles {
constexpr char folder[] = "/ADSOUNDS";

bool valid(const char* name) {
  return strlen(name) < width && !strchr(name, '/');
}
}

struct {
  bool saved = false;
  bool getBool(const char*, bool) { return saved; }
  bool putBool(const char*, bool value) { return saved = value; }
} layout;

namespace NoticeLog {
enum State { Ready, Loading };
std::atomic<State> state{Loading};
std::atomic<uint32_t> mountId{1};
bool present = true;
bool sameCard() { return present; }

struct Card {
  std::map<string, string> files;
  bool shortWrite = false, corrupt = false;
  bool exists(const char* name) { return files.count(name); }
  bool mkdir(const char* name) { return files.emplace(name, "").second; }

  bool rename(const char* from, const char* to) {
    assert(!exists(to));
    files.emplace(to, files.at(from));
    files.erase(from);

    return true;
  }
} card;
}

struct FsFile {
  string* data;
  size_t pos = 0;

  bool open(NoticeLog::Card* card, const char* path, int flags) {
    if (flags == O_RDONLY) {
      data = &card->files.at(path);
    } else {
      assert(flags == (O_WRONLY | O_CREAT | O_EXCL));
      assert(!card->exists(path));
      data = &card->files[path];
    }

    return true;
  }

  bool isFile() { return true; }
  size_t fileSize() { return data->size(); }
  bool close() { return true; }
  bool sync() { return true; }

  size_t write(const void* source, size_t n) {
    n -= NoticeLog::card.shortWrite;
    data->append(static_cast<const char*>(source), n);

    if (NoticeLog::card.corrupt) {
      data->back() ^= 1;
    }

    return n;
  }

  int read(void* dest, size_t n) {
    const int read = data->copy(static_cast<char*>(dest), n, pos);
    pos += read;

    return read;
  }
};

#include "../src/sound_install.h"

void boot() {
  SoundPack::stage = SoundPack::Initial;
  SoundPack::reported = SoundPack::kept = false;
  SoundPack::next = 0;
  SoundPack::poll();
  SoundPack::poll();
}

void runPack() {
  for (int i = 0; i < 6; ++i) {
    SoundPack::service();
  }

  assert(SoundPack::poll());
  assert(!SoundPack::poll());
}

int main() {
  using namespace NoticeLog;
  const string first = string("/ADSOUNDS/") + (SoundLibrary::bank[SoundLibrary::pack[0]].id + 1) + ".wav";
  boot();
  SoundPack::service();
  assert(card.files.empty() && !layout.saved);
  state = Ready;
  SoundPack::poll();
  card.shortWrite = true;
  runPack();
  assert(!layout.saved && !card.files.count(first));
  const auto partial = card.files.at("/ADSOUNDS/ADWAV0.TMP");
  card.shortWrite = false;
  card.corrupt = true;
  boot();
  runPack();
  assert(!layout.saved && !card.files.count(first));
  card.corrupt = false;
  boot();
  SoundPack::service();
  assert(card.files.count(first) && !layout.saved);
  const auto before = card.files;
  mountId++;
  runPack();
  assert(!layout.saved && card.files == before);
  boot();
  present = false;
  runPack();
  assert(!layout.saved && card.files == before);
  present = true;
  boot();
  runPack();
  assert(layout.saved && !strcmp(SoundPack::notice(), "6 WAV verified"));
  assert(card.files.at("/ADSOUNDS/ADWAV0.TMP") == partial);
  assert(card.files.size() == 9);
  const auto& wave = card.files.at(first);
  assert(wave.substr(0, 4) == "RIFF" && wave.substr(8, 8) == "WAVEfmt " && wave.substr(36, 4) == "data");
  card.files.erase(first);
  boot();
  SoundPack::service();
  assert(!card.files.count(first));
  layout.saved = false;
  card.files[first] = "my own recording";
  boot();
  runPack();
  assert(layout.saved && card.files.at(first) == "my own recording");
  assert(!strcmp(SoundPack::notice(), "Kept existing files"));

  return 0;
}
