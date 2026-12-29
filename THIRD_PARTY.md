# Third-party software

The [MIT license](LICENSE) covers AgentDeck’s own code and documentation. Dependencies, external programs and model weights keep their respective licenses

## Firmware

[PlatformIO](firmware/platformio.ini) installs the Arduino framework and libraries separately. The table lists the main components to check when redistributing a build

| Component | License |
| --- | --- |
| [Arduino core for ESP32](https://github.com/espressif/arduino-esp32) | LGPL-2.1 for the core, with separate terms for bundled components |
| [M5Cardputer](https://github.com/m5stack/M5Cardputer) 1.1.1 | MIT |
| [Adafruit TCA8418](https://github.com/adafruit/Adafruit_TCA8418) bundled with M5Cardputer | BSD-3-Clause |
| [M5Unified](https://github.com/m5stack/M5Unified), [M5GFX](https://github.com/m5stack/M5GFX) and [IRremote](https://github.com/Arduino-IRremote/Arduino-IRremote) | MIT |
| [SdFat](https://github.com/greiman/SdFat) 2.3.1 | MIT |

Check the license files and notices in the versions you actually build, including transitive dependencies. Keep personalized firmware and OTA packages private because they embed the device pairing key

## Mac and browser

The bridge uses Node.js built-in modules. Integrations with Claude Code, Codex and other command-line tools use separately installed software

Optional local transcription uses MLX, NumPy, mlx-whisper and separately downloaded Whisper weights. Check the license of the specific model before redistributing it
