#include <Arduino.h>
#include <M5GFX.h>
#include <driver/gpio.h>
#include <esp_image_format.h>
#include <esp_ota_ops.h>
#include <mbedtls/sha256.h>

#include "check.h"

// Skip Arduino's NVS initialization, format-on-error and boot confirmation
extern "C" void __wrap_initArduino() {}

namespace {
M5GFX screen;
uint8_t block[4096];

// Exercise a large restore and keep the image out of smaller gaps in the launcher
const uint8_t payload[1024 * 1024] = "SlotCheck/ADV/1";

struct SdPins {
  bool input(uint8_t pin, bool pullUp) const {
    gpio_config_t cfg = {};
    cfg.pin_bit_mask = 1ULL << pin;
    cfg.mode = GPIO_MODE_INPUT;
    cfg.pull_up_en = pullUp ? GPIO_PULLUP_ENABLE : GPIO_PULLUP_DISABLE;
    cfg.pull_down_en = pullUp ? GPIO_PULLDOWN_DISABLE : GPIO_PULLDOWN_ENABLE;
    cfg.intr_type = GPIO_INTR_DISABLE;

    return gpio_config(&cfg) == ESP_OK;
  }

  void settle() const { delayMicroseconds(100); }
  bool high(uint8_t pin) const { return gpio_get_level(static_cast<gpio_num_t>(pin)) != 0; }
};

struct Hash {
  mbedtls_sha256_context ctx;

  Hash() { mbedtls_sha256_init(&ctx); }
  ~Hash() { mbedtls_sha256_free(&ctx); }

  bool start() { return mbedtls_sha256_starts_ret(&ctx, 0) == 0; }
  bool add(size_t n) { return mbedtls_sha256_update_ret(&ctx, block, n) == 0; }
  bool finish(uint8_t* out) { return mbedtls_sha256_finish_ret(&ctx, out) == 0; }
};

SlotCheck::Result inspect(char* prefix) {
  const auto* app = esp_ota_get_running_partition();

  if (!app || app->type != ESP_PARTITION_TYPE_APP || app->encrypted ||
      app->subtype != ESP_PARTITION_SUBTYPE_APP_OTA_0 || app->address != 0x270000 ||
      app->size != SlotCheck::limit) {
    return SlotCheck::Result::WrongSlot;
  }

  const esp_partition_pos_t range = {app->address, app->size};
  esp_image_metadata_t info = {};
  const volatile uint8_t* marker = payload;

  if (marker[0] != 'S' || esp_image_verify(ESP_IMAGE_VERIFY_SILENT, &range, &info) != ESP_OK) {
    return SlotCheck::Result::Failed;
  }

  const auto read = [app](size_t offset, size_t n) {
    return esp_partition_read(app, offset, block, n) == ESP_OK;
  };
  Hash hash;

  return SlotCheck::fingerprint(info.image_len, read, hash, prefix);
}
}

void setup() {
  SdPins pins;
  const bool configured = SlotCheck::parkSd(pins);
  m5gfx::detect_config_t cfg;
  cfg.fixed_board = lgfx::board_M5CardputerADV;
  screen.setDetectConfig(cfg);

  if (!screen.init()) {
    return;
  }

  screen.setRotation(0);
  screen.setFont(&fonts::Font0);
  screen.setBrightness(128);
  screen.setTextDatum(lgfx::middle_center);
  char prefix[13] = {};
  const auto result = inspect(prefix);

  SlotCheck::draw(screen, result, prefix, SlotCheck::sampleSd(pins, configured));
}

void loop() {
  delay(1000);
}
