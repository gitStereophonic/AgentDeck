#pragma once

namespace SoundPack {
enum Stage { Initial, Waiting, Copying, Complete, Kept, Failed, Skipped, SaveError };
std::atomic<Stage> stage{Initial};
uint32_t mount;
size_t next;
bool kept, reported;
constexpr char preference[] = "wavPack1";
constexpr size_t count = sizeof(SoundLibrary::pack) / sizeof(SoundLibrary::pack[0]);
static_assert(count == 6, "Update the pack identifier and status when changing the bundle");

// Only the main loop accesses preferences, after boot confirmation
bool poll() {
  const Stage state = stage.load();

  if (state == Initial) {
    stage.store(layout.getBool(preference, false) ? Skipped : Waiting);
  } else if (state == Waiting && NoticeLog::state.load() == NoticeLog::Ready) {
    mount = NoticeLog::mountId.load();
    stage.store(Copying);
  } else if (!reported && (state == Complete || state == Kept || state == Failed)) {
    reported = true;

    if (state != Failed && !layout.putBool(preference, true)) {
      stage.store(SaveError);
    }

    return true;
  }

  return false;
}

const char* notice() {
  switch (stage.load()) {
    case Initial: return "WAV pack after self-test";
    case Waiting: return "WAV pack waiting for SD";
    case Copying: return "Copying WAVs...";
    case Failed: return "WAV copy failed   Check SD";
    case SaveError: return "WAV status not saved";
    case Complete: return mount == NoticeLog::mountId.load() ? "6 WAV verified" : "";
    case Kept: return mount == NoticeLog::mountId.load() ? "Kept existing files" : "";
    default: return "";
  }
}

struct Wave {
  uint8_t header[44] = {
    'R','I','F','F', 0,0,0,0, 'W','A','V','E', 'f','m','t',' ', 16,0,0,0, 1,0,1,0,
    0xe0,0x2e,0,0, 0xc0,0x5d,0,0, 2,0,16,0, 'd','a','t','a', 0,0,0,0
  };
  const uint8_t* pcm;
  uint32_t bytes;

  explicit Wave(const SoundLibrary::Sound& sound)
    : pcm(reinterpret_cast<const uint8_t*>(sound.samples)), bytes(sound.length * 2) {
    const uint32_t size = bytes + 36;
    memcpy(header + 4, &size, 4);
    memcpy(header + 40, &bytes, 4);
  }

  Stage verify(const char* path) const {
    FsFile file;

    if (!file.open(&NoticeLog::card, path, O_RDONLY)) {
      return Failed;
    }

    uint8_t buffer[512];
    Stage result = Complete;

    if (!file.isFile() || file.fileSize() != sizeof(header) + bytes) {
      result = Kept;
    } else if (file.read(buffer, sizeof(header)) != int(sizeof(header))) {
      result = Failed;
    } else if (memcmp(buffer, header, sizeof(header))) {
      result = Kept;
    }

    for (uint32_t offset = 0; result == Complete && offset < bytes; offset += sizeof(buffer)) {
      const int n = min(uint32_t(sizeof(buffer)), bytes - offset);

      if (file.read(buffer, n) != n) {
        result = Failed;
      } else if (memcmp(buffer, pcm + offset, n)) {
        result = Kept;
      }
    }

    return file.close() ? result : Failed;
  }

  bool create(const char* path) const {
    auto& card = NoticeLog::card;
    char temp[32];

    for (int i = 0; i < 8; ++i) {
      snprintf(temp, sizeof(temp), "%s/ADWAV%d.TMP", SoundFiles::folder, i);

      if (card.exists(temp)) {
        continue;
      }

      FsFile file;

      if (!NoticeLog::sameCard() || !file.open(&card, temp, O_WRONLY | O_CREAT | O_EXCL)) {
        return false;
      }

      const bool written = file.write(header, sizeof(header)) == sizeof(header) &&
        file.write(pcm, bytes) == bytes && file.sync();

      return file.close() && written && NoticeLog::sameCard() && verify(temp) == Complete &&
        NoticeLog::sameCard() && !card.exists(path) && card.rename(temp, path);
    }

    return false;
  }
};

// The SD worker handles at most one file per idle turn
void service() {
  if (stage.load() != Copying) {
    return;
  }

  auto& card = NoticeLog::card;
  const auto& sound = SoundLibrary::bank[SoundLibrary::pack[next]];
  char path[sizeof(SoundFiles::folder) + SoundFiles::width];
  const int n = snprintf(path, sizeof(path), "%s/%s.wav", SoundFiles::folder, sound.id + 1);

  if (n <= 0 || size_t(n) >= sizeof(path) || !SoundFiles::valid(path + sizeof(SoundFiles::folder)) ||
      NoticeLog::state.load() != NoticeLog::Ready || mount != NoticeLog::mountId.load() ||
      !NoticeLog::sameCard() || (!next && !card.exists(SoundFiles::folder) && !card.mkdir(SoundFiles::folder))) {
    stage.store(Failed);

    return;
  }

  const Wave wave(sound);
  const bool exists = card.exists(path);
  const Stage result = (exists || wave.create(path)) ? wave.verify(path) : Failed;

  if (!NoticeLog::sameCard() || result == Failed || (!exists && result != Complete)) {
    stage.store(Failed);

    return;
  }

  kept |= result == Kept;

  if (++next == count) {
    stage.store(kept ? Kept : Complete);
  }
}
}
