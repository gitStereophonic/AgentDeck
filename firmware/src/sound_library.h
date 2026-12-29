#pragma once

#include <stdint.h>
#include <string.h>

namespace SoundLibrary {
struct Sound {
  const char* id;
  const int16_t* samples;
  int length;
};

// The marker cannot occur in a valid card file name
template<size_t N>
int find(const Sound (&bank)[N], const char* id) {
  if (*id == '@') {
    for (size_t i = 0; i < N; ++i) {
      if (!strcmp(id, bank[i].id)) {
        return i;
      }
    }
  }

  return -1;
}
}

namespace SoundFiles {
constexpr int maxFiles = 16, width = 25;
using Name = char[width];

struct Catalog {
  Name files[maxFiles];
  int count;

  template<size_t N>
  const char* next(const SoundLibrary::Sound (&bank)[N], const char* selection, int step) const {
    const int firstFile = 1 + N;
    const int off = firstFile + count;
    int pos = !strcmp(selection, "-") ? off : SoundLibrary::find(bank, selection) + 1;

    for (int i = 0; i < count; i++) {
      if (!strcasecmp(selection, files[i])) {
        pos = firstFile + i;
        break;
      }
    }

    pos = (pos + step + off + 1) % (off + 1);

    if (!pos || pos == off) {
      return pos ? "-" : "";
    }

    return pos < firstFile ? bank[pos - 1].id : files[pos - firstFile];
  }
};
}
