"""Generate short, non-musical UI effects as mono PCM in flash"""
from math import exp, pi, sin, tanh
from os import getenv
from pathlib import Path

Import("env")

RATE = 12000


def sweep(ms, start, end, decay=0.35, edge=0.22):
  out = []

  for i in range(ms * 12):
    t = i / RATE
    f = i / (ms * 12)
    phase = 2 * pi * t * (start + (end - start) * f * .5)
    envelope = min(1, t / .004, (ms * .001 - t) / .014) * exp(-decay * f)
    shape = sin(phase) + edge * sin(2 * phase) + .09 * sin(3 * phase)
    out.append(envelope * tanh(shape))

  return out


def gap(ms):
  return [0.0] * (12 * ms)


def click(hz, ms):
  return sweep(ms, hz * 1.14, hz * .9, 3.2, .29)


# Names are stable identifiers in NVS, independent of the order in the menu
effects = {
  "Approve-Pulse": sweep(105, 1540, 1590) + gap(60) + sweep(145, 1540, 1590),
  "Approve-Tap": click(1920, 95) + gap(22) + click(1920, 95) + gap(22) + click(1920, 170),
  "Question-Rise": sweep(245, 860, 2020, .26, .15),
  "Question-Pop": sweep(90, 990, 1210) + gap(56) + sweep(180, 1510, 2140, 1.25),
  "Reminder-Fall": sweep(340, 1900, 890, 1.0, .14),
  "Reminder-Echo": click(1290, 185) + gap(85) + [x * .67 for x in click(1290, 250)],
  "Tick": click(2300, 75),
  "Knock": click(750, 110) + gap(40) + click(790, 130),
  "Ping": sweep(240, 1780, 1770, 3.8, .06),
  "Ripple": sweep(100, 900, 1600) + sweep(130, 1600, 900),
  "Buzz": sweep(160, 610, 580, .2, .8) + gap(45) + sweep(100, 610, 580, .2, .8),
  "Beacon": sweep(65, 2250, 2250) + gap(150) + sweep(65, 2250, 2250)
}

lines = ["#pragma once", "namespace SoundLibrary {"]
entries = []

for index, (name, signal) in enumerate(effects.items()):
  if not 0 < len(signal) <= RATE or len(name) > 20:
    raise ValueError(name)

  peak = max(map(abs, signal))
  pcm = [str(round(sample * 15200 / peak)) for sample in signal]
  lines.append(f"static const int16_t sound{index}[] = {{")

  for pos in range(0, len(pcm), 24):
    lines.append("  " + ",".join(pcm[pos:pos + 24]) + ",")

  lines.append("};")
  entries.append(f'  {{"@{name}", sound{index}, {len(pcm)}}},')

pack = ["Approve-Pulse", "Approve-Tap", "Question-Rise", "Question-Pop", "Reminder-Fall", "Reminder-Echo"]
indices = ", ".join(str(list(effects).index(name)) for name in pack)
install = "true" if getenv("AGENTDECK_INSTALL_SOUNDS") == "1" else "false"
lines.extend(["static const Sound bank[] = {", *entries, "};",
              f"static constexpr bool installPack = {install};",
              f"static constexpr uint8_t pack[] = {{{indices}}};", "}"])
folder = Path(env.subst("$BUILD_DIR")) / "generated"
folder.mkdir(parents=True, exist_ok=True)
header = folder / "sound_bank.h"
content = "\n".join(lines) + "\n"

if not header.exists() or header.read_text() != content:
  header.write_text(content)

env.Append(CPPPATH=[str(folder)])
