#include <cassert>
#include "../src/sound_library.h"

int main() {
  const SoundLibrary::Sound bank[] = {{"@Ping", nullptr, 0}, {"@Tap", nullptr, 0}};
  SoundFiles::Catalog menu = {};
  assert(!strcmp(menu.next(bank, "", 1), "@Ping"));
  assert(!strcmp(menu.next(bank, "@Ping", 1), "@Tap"));
  assert(!strcmp(menu.next(bank, "@Tap", 1), "-"));
  assert(!strcmp(menu.next(bank, "-", 1), ""));
  assert(!strcmp(menu.next(bank, "", -1), "-"));
  assert(!strcmp(menu.next(bank, "-", -1), "@Tap"));
  assert(SoundLibrary::find(bank, "@Tap") == 1);
  assert(SoundLibrary::find(bank, "@Unknown") == -1);
  assert(SoundLibrary::find(bank, "Ping.wav") == -1);

  strcpy(menu.files[0], "Ping.wav");
  strcpy(menu.files[1], "bell.wav");
  menu.count = 2;
  assert(!strcmp(menu.next(bank, "@Tap", 1), "Ping.wav"));
  assert(!strcmp(menu.next(bank, "ping.WAV", -1), "@Tap"));
  assert(!strcmp(menu.next(bank, "Ping.wav", 1), "bell.wav"));
  assert(!strcmp(menu.next(bank, "-", -1), "bell.wav"));
  assert(!strcmp(menu.next(bank, "bell.wav", 1), "-"));
  menu.count = 0;
  assert(!strcmp(menu.next(bank, "bell.wav", 1), "@Ping"));
}
