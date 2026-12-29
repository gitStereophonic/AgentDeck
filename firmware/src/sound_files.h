#pragma once

#include <memory>
#include "alert_sounds.h"
#include "sound_library.h"
#include <sound_bank.h>

namespace SoundLibrary {
constexpr int count = sizeof(bank) / sizeof(bank[0]);

inline int index(const char* id) {
  return find(bank, id);
}
}

namespace SoundFiles {
constexpr char folder[] = "/ADSOUNDS";
enum Event : uint8_t { Attention, Completion, Error };

struct Choices {
  Name names[3][3] = {{"", "", "-"}, {"-", "", "-"}, {"", "", ""}};

  Name& at(int row) {
    return names[row / 3][row % 3];
  }
};

bool valid(const char* name) {
  const size_t n = strnlen(name, width);

  if (n < 5 || n >= width || name[0] == '.' || name[0] == ' ' || strcasecmp(name + n - 4, ".wav")) {
    return false;
  }

  for (size_t i = 0; i < n; i++) {
    const char c = name[i];

    if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
        c == '_' || c == '-' || c == ' ' || c == '.')) {
      return false;
    }
  }

  return true;
}
}

#include "sound_install.h"

namespace SoundFiles {
struct Clip {
  std::unique_ptr<int16_t[]> samples;
  int length;
  int rate;
};

// Bound work and memory even for malformed files or large metadata chunks
bool decode(FsFile& file, Clip& out) {
  struct Chunk {
    char id[4];
    uint32_t size;
  } part;
  struct Format {
    uint16_t type, channels;
    uint32_t rate, bytesPerSecond;
    uint16_t stride, bits;
  } format = {};
  char wave[4];

  if (!file.isFile() || file.read(&part, 8) != 8 || memcmp(part.id, "RIFF", 4) ||
      part.size < 36 || part.size > 262144 || part.size + 8 != file.fileSize() ||
      file.read(wave, 4) != 4 || memcmp(wave, "WAVE", 4)) {
    return false;
  }

  const uint32_t end = part.size + 8;
  uint32_t pos = 12;

  for (int i = 0; i < 32 && pos + 8 <= end; i++) {
    if (!file.seekSet(pos) || file.read(&part, 8) != 8 || part.size > end - pos - 8) {
      return false;
    }

    pos += 8 + part.size + (part.size & 1);

    if (!memcmp(part.id, "fmt ", 4)) {
      if (part.size < 16 || file.read(&format, 16) != 16 || format.type != 1 ||
          (format.channels != 1 && format.channels != 2) || format.bits != 16 ||
          format.stride != 2 * format.channels || format.rate < 8000 || format.rate > 48000 ||
          format.bytesPerSecond != format.rate * format.stride) {
        return false;
      }
    } else if (!memcmp(part.id, "data", 4)) {
      if (!format.stride || !part.size || part.size % format.stride ||
          part.size > format.rate * format.stride) {
        return false;
      }

      // Average adjacent frames and both channels into at most 12000 mono samples
      const int factor = (format.rate + 11999) / 12000;
      const int frames = part.size / format.stride;
      const int count = (frames + factor - 1) / factor;

      if (ESP.getFreeHeap() < 32000 + count * 2) {
        return false;
      }

      std::unique_ptr<int16_t[]> pcm(new (std::nothrow) int16_t[count]);

      if (!pcm) {
        return false;
      }

      int16_t input[512];
      int sum = 0, used = 0, written = 0;

      for (uint32_t left = part.size; left;) {
        const int size = min(left, uint32_t(sizeof(input)));

        if (file.read(input, size) != size) {
          return false;
        }

        left -= size;

        for (int j = 0; j < size / 2; j++) {
          sum += input[j];
          used++;

          if (used == factor * format.channels || (!left && j + 1 == size / 2)) {
            pcm[written++] = sum / used;
            sum = used = 0;
          }
        }
      }

      out.samples = std::move(pcm);
      out.length = written;
      out.rate = format.rate / factor;

      return true;
    }
  }

  return false;
}

bool list(Catalog& result) {
  FsFile dir, file;
  result.count = 0;

  if (!dir.open(&NoticeLog::card, folder, O_RDONLY) || !dir.isDir()) {
    return false;
  }

  for (int i = 0; i < 64 && result.count < maxFiles && file.openNext(&dir, O_RDONLY); i++) {
    char name[width + 1] = {};

    if (file.isFile() && !file.isHidden() && file.getName(name, sizeof(name)) && valid(name)) {
      strcpy(result.files[result.count++], name);
    }

    file.close();
  }

  return dir.close();
}

bool load(const char* name, Clip& result) {
  FsFile file;
  char path[sizeof(folder) + width];
  snprintf(path, sizeof(path), "%s/%s", folder, name);

  return valid(name) && file.open(&NoticeLog::card, path, O_RDONLY) && decode(file, result) && file.close();
}

// The SD worker owns the request and result between submission and completion
enum Job { Idle, Queued, Running, Done };
std::atomic<Job> job{Idle};
Name requested;
uint32_t mount, started;
Catalog listing;
Clip clip;
bool ok;

void submit(const char* file) {
  strcpy(requested, file);
  mount = NoticeLog::mountId.load();
  started = millis();
  job.store(Queued);
}

void serviceCard() {
  Job queued = Queued;

  if (!job.compare_exchange_strong(queued, Running)) {
    if (queued == Idle && SoundLibrary::installPack) {
      SoundPack::service();
    }

    return;
  }

  ok = NoticeLog::state.load() == NoticeLog::Ready && mount == NoticeLog::mountId.load() && NoticeLog::sameCard() &&
    (*requested ? load(requested, clip) : list(listing)) && NoticeLog::sameCard();

  if (!ok) {
    NoticeLog::checkCard.store(true);
  }

  job.store(Done);
}
}
