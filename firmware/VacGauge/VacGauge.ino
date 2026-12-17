/*
 * VacGauge - WiFi vacuum gauge for a CNC vacuum table
 * Board:  M5Stack ATOM Lite (ESP32-PICO-D4). Also runs on other ESP32,
 *         ESP32-S2, ESP32-S3, ESP32-C3 and ESP32-C6 boards: set the pins below,
 *         or choose them on the web flasher page.
 * Sensor: M5Stack Tube Pressure Unit (U130), analog, -100..+200 kPa
 *         plugged into the Atom's Grove port (signal on G32)
 *
 * Serves the reading on the shop network:
 *   http://vac-gauge.local/             live page
 *   http://vac-gauge.local/api/vacuum   JSON for the ncSender plugin
 *   POST http://vac-gauge.local/api/zero   zero the sensor (pump off, hose open)
 *   POST http://vac-gauge.local/api/update new firmware from the ncSender plugin
 *        (after the first USB flash, updates come over WiFi)
 *
 * Reading is in inHg, negative under vacuum (example: -18.4).
 * The LED shows the zone: green / yellow / red. Blue = connecting to WiFi.
 * Blinking white = setup mode (see below).
 *
 * Optional: a temperature and humidity sensor (SHT30, SHT40, AHT20, M5Stack
 * ENV III / ENV IV unit) on the I2C pins. On the ATOM Lite these are the
 * bottom pins G25 (SDA) and G21 (SCL), plus G and power (5V for an M5Stack
 * ENV unit, 3V3 for a bare sensor board). The shop display and
 * the gauge's web page then show the workshop climate.
 *
 * WiFi, three ways:
 *   1. Web flasher: type the WiFi on the flasher page; it is written to the
 *      gauge together with the firmware. Or
 *   2. Type the name and password below and upload from Arduino. Or
 *   3. Leave everything empty. The gauge then starts its own WiFi network
 *      "VacGauge-Setup". Join it with a phone, and a page opens where you
 *      pick your WiFi and type the password.
 * To start over, hold the board's button for 5 seconds: the saved WiFi is
 * erased and setup mode starts again.
 *
 * Arduino IDE: Boards Manager -> "esp32 by Espressif Systems",
 * then Tools -> Board -> "M5Atom" (or "M5Stack-ATOM"). No extra libraries.
 */

#include <WiFi.h>
#include <WebServer.h>
#include <DNSServer.h>
#include <ESPmDNS.h>
#include <Preferences.h>
#include <Wire.h>
#include <esp_partition.h>
#include <driver/gpio.h>

#define FW_VERSION "1.12"
#define OTA_KIND "gauge"

// ---------------- settings you change ----------------
// Leave the WiFi lines as they are to set WiFi from a phone (setup mode).
const char* WIFI_SSID     = "YOUR_WIFI_NAME";
const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";
const char* HOSTNAME      = "vac-gauge";      // -> http://vac-gauge.local
const char* SETUP_AP_NAME = "VacGauge-Setup"; // the gauge's own network in setup mode

// Optional fixed address. Leave it empty ("") and the router chooses the address.
// Put an address here (for example "192.168.1.50") and the gauge always uses it.
// The gateway and network mask are taken from the router, so this one line is
// all that is needed. Pick an address that no other device uses.
const char* STATIC_IP     = "";

const float LED_GREEN_AT  = -15.0;  // inHg: green at this vacuum or stronger
const float LED_YELLOW_AT = -8.0;   // inHg: yellow down to here, red if weaker
// ------------------------------------------------------

// ---------------- pins ----------------
// Used when the web flasher did not set them. -1 = not fitted.
// Light types: 0 none, 1 colour (RGB) LED, 2 plain LED that is on when the
// pin is HIGH, 3 plain LED that is on when the pin is LOW.
// The sensor pin must be an ADC1 pin (ADC2 does not work while WiFi is on).
#if CONFIG_IDF_TARGET_ESP32          // M5Stack ATOM Lite
const int DEFAULT_SENSOR = 32;       // Grove white wire
const int DEFAULT_LED    = 27;       // built-in RGB LED
const int DEFAULT_LED_TYPE = 1;
const int DEFAULT_BUTTON = 39;       // the button under the LED (pressed = LOW)
#elif CONFIG_IDF_TARGET_ESP32S3      // ESP32-S3 dev board
const int DEFAULT_SENSOR = 4;
const int DEFAULT_LED    = 48;
const int DEFAULT_LED_TYPE = 1;
const int DEFAULT_BUTTON = 0;        // BOOT button
#elif CONFIG_IDF_TARGET_ESP32S2      // ESP32-S2 mini
const int DEFAULT_SENSOR = 3;
const int DEFAULT_LED    = 15;
const int DEFAULT_LED_TYPE = 2;
const int DEFAULT_BUTTON = 0;
#elif CONFIG_IDF_TARGET_ESP32C3      // ESP32-C3 Super Mini
const int DEFAULT_SENSOR = 3;
const int DEFAULT_LED    = 8;
const int DEFAULT_LED_TYPE = 3;
const int DEFAULT_BUTTON = 9;
#elif CONFIG_IDF_TARGET_ESP32C6      // ESP32-C6 dev board
const int DEFAULT_SENSOR = 2;
const int DEFAULT_LED    = 8;
const int DEFAULT_LED_TYPE = 1;
const int DEFAULT_BUTTON = 9;
#else
#error "This chip is not supported. Use an ESP32, ESP32-S2, ESP32-S3, ESP32-C3 or ESP32-C6."
#endif
const int LED_LEVEL  = 24;   // 0-255, a colour LED is very bright

// I2C pins for the optional temperature and humidity sensor.
#if CONFIG_IDF_TARGET_ESP32
const int PIN_I2C_SDA = 25, PIN_I2C_SCL = 21;    // ATOM Lite bottom pins
#elif CONFIG_IDF_TARGET_ESP32S3
const int PIN_I2C_SDA = 8,  PIN_I2C_SCL = 9;
#elif CONFIG_IDF_TARGET_ESP32S2
const int PIN_I2C_SDA = 33, PIN_I2C_SCL = 35;
#else                                            // ESP32-C3, ESP32-C6
const int PIN_I2C_SDA = 6,  PIN_I2C_SCL = 7;
#endif

// Pins in use: the defaults above, or what the web flasher saved.
int pinSensor = DEFAULT_SENSOR, pinLed = DEFAULT_LED, ledType = DEFAULT_LED_TYPE, pinButton = DEFAULT_BUTTON;
bool plainLedOn = false;

// Tube Pressure Unit: 0.1 V = -100 kPa, 1.1 V = atmosphere, 3.1 V = +200 kPa
const float KPA_PER_VOLT = 100.0;
const float KPA_AT_ZERO_VOLT = -110.0;
const float INHG_PER_KPA = 0.2953;

WebServer server(80);
DNSServer dns;
Preferences prefs;

// WiFi in use: from the lines above, or saved by the setup page.
String wifiSsid, wifiPass, fixedIp;
bool setupMode = false;          // the gauge's own network is on
unsigned long setupSince = 0;
unsigned long bootMs = 0;
unsigned long buttonDownSince = 0;
unsigned long restartAt = 0;

float zeroOffsetKpa = 0.0;     // stored by /api/zero
float filteredKpa = 0.0;       // before the zero offset
float filteredVolts = 0.0;
float lastRaw = 0.0;           // what the pin reads, 0-4095, before it is made into volts
int deadSamples = 0;           // samples in a row without a sensor signal
bool sensorLoose = false;      // nothing holds the pin: the wire or the plug is loose
int looseChecks = 0;
int pullSpread = 0;            // how far the pin follows the chip's own resistors, 0-4095
unsigned long lastLooseMs = 0;
bool haveSample = false;
unsigned long lastSampleMs = 0;
unsigned long lastLedMs = 0;
unsigned long wifiDownSince = 0;
bool staticIpDone = false;

void setLed(uint8_t r, uint8_t g, uint8_t b) {
  if (pinLed < 0 || ledType == 0) return;
  if (ledType == 1) {
#if ESP_ARDUINO_VERSION_MAJOR >= 3
    rgbLedWrite(pinLed, r, g, b);
#else
    neopixelWrite(pinLed, r, g, b);
#endif
    return;
  }
  // plain LED: on for any colour
  bool on = r || g || b;
  digitalWrite(pinLed, (ledType == 3) ? !on : on);
}

// A plain LED cannot show colours, so it blinks instead:
//   on = good, slow blink = marginal, short flash = too weak,
//   fast blink = no WiFi, setup mode, or no sensor.
void plainLed(int onMs, int periodMs) {
  bool on = periodMs == 0 ? onMs > 0 : (int)(millis() % periodMs) < onMs;
  setLed(on ? LED_LEVEL : 0, 0, 0);
}
bool plainLedFitted() { return ledType == 2 || ledType == 3; }

bool climateWrite(uint8_t addr, const uint8_t* data, size_t n) {
  Wire.beginTransmission(addr);
  Wire.write(data, n);
  return Wire.endTransmission() == 0;
}
bool climateRead(uint8_t addr, uint8_t* out, size_t n) {
  if (Wire.requestFrom(addr, (uint8_t)n) != n) return false;
  for (size_t i = 0; i < n; i++) out[i] = Wire.read();
  return true;
}

// ---------- temperature and humidity sensor (optional) ----------
//
// Any of these on the I2C pins is found by itself:
//   SHT40 / SHT41 / SHT45, SHT30 / SHT31 / SHT35 (M5Stack ENV III and ENV IV
//   units use these), AHT20 / AHT10, BME688 / BME680 (M5Stack ENV Pro unit).
// Nothing connected is fine too: the reading is then simply not shown.

enum ClimateKind { CLIMATE_NONE, CLIMATE_SHT4X, CLIMATE_SHT3X, CLIMATE_AHT, CLIMATE_BME68X };
ClimateKind climateKind = CLIMATE_NONE;
uint8_t climateAddr = 0;
float climateTempC = NAN, climateHumidity = NAN;
// Added to the measured temperature (degrees C), set on the flasher page.
// A sensor close to warm electronics reads a few degrees too high.
float tempFix = 0;
unsigned long climateNextMs = 0;
int climateFails = 0;

uint8_t shtCrc(const uint8_t* d) {
  uint8_t crc = 0xFF;
  for (int i = 0; i < 2; i++) {
    crc ^= d[i];
    for (int b = 0; b < 8; b++) crc = (crc & 0x80) ? (uint8_t)((crc << 1) ^ 0x31) : (uint8_t)(crc << 1);
  }
  return crc;
}

// Sends a command, waits, reads 6 bytes and checks both checksums.
bool shtAsk(uint8_t addr, const uint8_t* cmd, size_t n, int waitMs, uint8_t* out) {
  if (!climateWrite(addr, cmd, n)) return false;
  delay(waitMs);
  if (!climateRead(addr, out, 6)) return false;
  return shtCrc(out) == out[2] && shtCrc(out + 3) == out[5];
}

// ----- BME688 / BME680 (M5Stack ENV Pro). Temperature and humidity only; the
// gas heater stays off, so the chip does not warm itself. The numbers below
// are the factory calibration values the chip stores, and the two formulas
// are the ones from the Bosch data sheet.
float bmeT1, bmeT2, bmeT3, bmeH1, bmeH2, bmeH3, bmeH4, bmeH5, bmeH6, bmeH7;

bool bmeReadReg(uint8_t addr, uint8_t reg, uint8_t* out, size_t n) {
  return climateWrite(addr, &reg, 1) && climateRead(addr, out, n);
}
bool bmeWriteReg(uint8_t addr, uint8_t reg, uint8_t value) {
  uint8_t b[2] = { reg, value };
  return climateWrite(addr, b, 2);
}

bool bmeBegin(uint8_t addr) {
  uint8_t id = 0;
  if (!bmeReadReg(addr, 0xD0, &id, 1) || id != 0x61) return false;
  uint8_t c[37];                                   // 23 bytes from 0x8A, then 14 from 0xE1
  if (!bmeReadReg(addr, 0x8A, c, 23) || !bmeReadReg(addr, 0xE1, c + 23, 14)) return false;
  bmeT1 = (uint16_t)((c[32] << 8) | c[31]);
  bmeT2 = (int16_t)((c[1] << 8) | c[0]);
  bmeT3 = (int8_t)c[2];
  bmeH1 = (uint16_t)((c[25] << 4) | (c[24] & 0x0F));
  bmeH2 = (uint16_t)((c[23] << 4) | (c[24] >> 4));
  bmeH3 = (int8_t)c[26];
  bmeH4 = (int8_t)c[27];
  bmeH5 = (int8_t)c[28];
  bmeH6 = (uint8_t)c[29];
  bmeH7 = (int8_t)c[30];
  return bmeT1 != 0 && bmeH2 != 0;
}

bool bmeMeasure(uint8_t addr) {
  if (!bmeWriteReg(addr, 0x71, 0x00)) return false;   // gas measurement off
  if (!bmeWriteReg(addr, 0x72, 0x02)) return false;   // humidity, 2 samples
  if (!bmeWriteReg(addr, 0x74, 0x45)) return false;   // temperature 2 samples, pressure 1, measure once
  delay(40);
  uint8_t d[10];                                      // 0x1D .. 0x26
  if (!bmeReadReg(addr, 0x1D, d, 10) || !(d[0] & 0x80)) return false;
  uint32_t rawT = ((uint32_t)d[5] << 12) | ((uint32_t)d[6] << 4) | (d[7] >> 4);
  uint32_t rawH = ((uint32_t)d[8] << 8) | d[9];
  float v1 = ((rawT / 16384.0f) - (bmeT1 / 1024.0f)) * bmeT2;
  float v2 = ((rawT / 131072.0f) - (bmeT1 / 8192.0f));
  v2 = v2 * v2 * (bmeT3 * 16.0f);
  float t = (v1 + v2) / 5120.0f;
  float h1 = rawH - (bmeH1 * 16.0f + (bmeH3 / 2.0f) * t);
  float h2 = h1 * ((bmeH2 / 262144.0f) * (1.0f + (bmeH4 / 16384.0f) * t + (bmeH5 / 1048576.0f) * t * t));
  float h = h2 + ((bmeH6 / 16384.0f) + (bmeH7 / 2097152.0f) * t) * h2 * h2;
  if (t < -45 || t > 90) return false;
  climateTempC = t;
  climateHumidity = h;
  return true;
}

bool climateDetect() {
  uint8_t b[6];
  static const uint8_t SHT4_SERIAL[1] = { 0x89 }, SHT3_MEASURE[2] = { 0x24, 0x00 };
  static const uint8_t AHT_INIT[3] = { 0xBE, 0x08, 0x00 }, AHT_MEASURE[3] = { 0xAC, 0x33, 0x00 };
  for (uint8_t addr = 0x44; addr <= 0x45; addr++) {
    if (shtAsk(addr, SHT4_SERIAL, 1, 10, b))  { climateKind = CLIMATE_SHT4X; climateAddr = addr; return true; }
    if (shtAsk(addr, SHT3_MEASURE, 2, 20, b)) { climateKind = CLIMATE_SHT3X; climateAddr = addr; return true; }
  }
  for (uint8_t addr = 0x77; addr >= 0x76; addr--) {
    if (bmeBegin(addr)) { climateKind = CLIMATE_BME68X; climateAddr = addr; return true; }
  }
  if (climateWrite(0x38, AHT_INIT, 3)) {
    delay(20);
    if (climateWrite(0x38, AHT_MEASURE, 3)) {
      delay(90);
      if (climateRead(0x38, b, 6) && (b[0] & 0x80) == 0) { climateKind = CLIMATE_AHT; climateAddr = 0x38; return true; }
    }
  }
  return false;
}

bool climateMeasure() {
  uint8_t b[6];
  if (climateKind == CLIMATE_SHT4X) {
    static const uint8_t CMD[1] = { 0xFD };
    if (!shtAsk(climateAddr, CMD, 1, 10, b)) return false;
    climateTempC = -45.0f + 175.0f * ((b[0] << 8) | b[1]) / 65535.0f;
    climateHumidity = -6.0f + 125.0f * ((b[3] << 8) | b[4]) / 65535.0f;
  } else if (climateKind == CLIMATE_SHT3X) {
    static const uint8_t CMD[2] = { 0x24, 0x00 };
    if (!shtAsk(climateAddr, CMD, 2, 20, b)) return false;
    climateTempC = -45.0f + 175.0f * ((b[0] << 8) | b[1]) / 65535.0f;
    climateHumidity = 100.0f * ((b[3] << 8) | b[4]) / 65535.0f;
  } else if (climateKind == CLIMATE_BME68X) {
    if (!bmeMeasure(climateAddr)) return false;
  } else if (climateKind == CLIMATE_AHT) {
    static const uint8_t CMD[3] = { 0xAC, 0x33, 0x00 };
    if (!climateWrite(climateAddr, CMD, 3)) return false;
    delay(90);
    if (!climateRead(climateAddr, b, 6) || (b[0] & 0x80)) return false;
    uint32_t h = ((uint32_t)b[1] << 12) | ((uint32_t)b[2] << 4) | (b[3] >> 4);
    uint32_t t = ((uint32_t)(b[3] & 0x0F) << 16) | ((uint32_t)b[4] << 8) | b[5];
    climateHumidity = h * 100.0f / 1048576.0f;
    climateTempC = t * 200.0f / 1048576.0f - 50.0f;
  } else {
    return false;
  }
  if (climateHumidity < 0) climateHumidity = 0;
  if (climateHumidity > 100) climateHumidity = 100;
  return true;
}

// Call often. Reads the sensor every 5 seconds; looks for one every 30.
void climateStep() {
  unsigned long now = millis();
  if ((long)(now - climateNextMs) < 0) return;
  if (climateKind == CLIMATE_NONE) {
    climateNextMs = now + (climateDetect() ? 100 : 30000);
    return;
  }
  climateNextMs = now + 5000;
  if (climateMeasure()) { climateFails = 0; return; }
  if (++climateFails >= 3) {          // unplugged
    climateKind = CLIMATE_NONE;
    climateTempC = NAN;
    climateHumidity = NAN;
    climateFails = 0;
  }
}

// A sensor that is unplugged, broken or without power gives 0 V. The volts do
// not show that on every chip: an ESP32 turns a dead 0 V into about 0.1 to
// 0.14 V, which is the value of an almost full vacuum. So the untouched pin
// value is looked at as well. The sensor itself never goes below 0.1 V.
const float RAW_DEAD_BELOW = 4.0;      // of 4095
const float VOLTS_DEAD_BELOW = 0.05;
const int   DEAD_SAMPLES = 5;          // a quarter of a second

float readVolts() {
  uint32_t mv = 0, raw = 0;
  for (int i = 0; i < 16; i++) {
    raw += analogRead(pinSensor);
    mv += analogReadMilliVolts(pinSensor);
  }
  lastRaw = raw / 16.0;
  return (mv / 16.0) / 1000.0;
}

// A pin with nothing on it floats and can read as any vacuum. The chip's own
// weak resistors (about 45 kOhm) pull it down and then up for a moment: a
// sensor keeps its value, a loose wire follows. Pins without these resistors
// (34 to 39 on an ESP32) never show as loose this way.
const int LOOSE_SPREAD = 2500;         // of 4095
const int LOOSE_CHECKS = 3;            // in a row, one a second

void checkLoose() {
  gpio_num_t pin = (gpio_num_t)pinSensor;
  gpio_set_pull_mode(pin, GPIO_PULLDOWN_ONLY);
  delayMicroseconds(500);
  int low = analogRead(pinSensor);
  gpio_set_pull_mode(pin, GPIO_PULLUP_ONLY);
  delayMicroseconds(500);
  int high = analogRead(pinSensor);
  gpio_set_pull_mode(pin, GPIO_FLOATING);
  delayMicroseconds(500);
  pullSpread = high > low ? high - low : 0;
  if (pullSpread < LOOSE_SPREAD) looseChecks = 0;
  else if (looseChecks < LOOSE_CHECKS) looseChecks++;
  sensorLoose = looseChecks >= LOOSE_CHECKS;
}

void sampleSensor() {
  float volts = readVolts();
  if (sensorLoose || lastRaw < RAW_DEAD_BELOW || volts < VOLTS_DEAD_BELOW) {
    // Not a reading, so it never moves the number shown. After a few in a row
    // there is no reading any more, and the next good one starts afresh.
    if (deadSamples < DEAD_SAMPLES) deadSamples++;
    if (deadSamples >= DEAD_SAMPLES) haveSample = false;
    return;
  }
  deadSamples = 0;
  float kpa = volts * KPA_PER_VOLT + KPA_AT_ZERO_VOLT;
  if (!haveSample) {
    filteredKpa = kpa;
    filteredVolts = volts;
    haveSample = true;
  } else {
    // light smoothing: settles in about a second at 20 samples per second
    filteredKpa += 0.15 * (kpa - filteredKpa);
    filteredVolts += 0.15 * (volts - filteredVolts);
  }
}

float currentKpa()  { return filteredKpa - zeroOffsetKpa; }
float currentInHg() { return currentKpa() * INHG_PER_KPA; }

// The sensor sends about 1.1 V at atmosphere; see RAW_DEAD_BELOW for "no signal".
bool sensorPresent() { return haveSample; }

void addCors() {
  server.sendHeader("Access-Control-Allow-Origin", "*");
  server.sendHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  server.sendHeader("Access-Control-Allow-Headers", "Content-Type");
  server.sendHeader("Access-Control-Allow-Private-Network", "true");
  server.sendHeader("Cache-Control", "no-store");
}

// Switch to the fixed address once the router has told us the gateway and mask.
void applyStaticIp() {
  if (staticIpDone || WiFi.status() != WL_CONNECTED) return;
  staticIpDone = true;
  if (fixedIp.length() == 0) return;
  IPAddress want;
  if (!want.fromString(fixedIp)) { Serial.println("STATIC_IP is not a valid address - using the router's."); return; }
  IPAddress gw = WiFi.gatewayIP(), mask = WiFi.subnetMask(), dns = WiFi.dnsIP();
  if (((uint32_t)want & (uint32_t)mask) != ((uint32_t)gw & (uint32_t)mask)) {
    Serial.println("STATIC_IP is not on this network - using the router's address.");
    return;
  }
  if (WiFi.localIP() == want) return;
  WiFi.config(want, gw, mask, dns);
  Serial.print("Fixed address set: ");
  Serial.println(WiFi.localIP());
}

// Shop displays say who they are when they ask for the reading
// (/api/vacuum?display=<id>). The gauge counts the ones seen in the last 15
// seconds and reports the number, so the ncSender plugin can keep its vacuum
// check on while a display is switched on.
const int DISPLAY_SLOTS = 6;
uint32_t displayId[DISPLAY_SLOTS];
unsigned long displaySeenMs[DISPLAY_SLOTS];
bool displayUsed[DISPLAY_SLOTS];
// What each display says it is (CoreS3 display 1.15 and Waveshare display 1.10 and newer), so the ncSender
// plugin can offer it an update: its address, kind and firmware version.
IPAddress displayIp[DISPLAY_SLOTS];
char displayKind[DISPLAY_SLOTS][8];
char displayFw[DISPLAY_SLOTS][8];

// Only letters, digits, "." and "-", so it is safe in the JSON reply.
void copyTag(char* out, size_t size, const String& in) {
  size_t n = 0;
  for (unsigned i = 0; i < in.length() && n + 1 < size; i++) {
    char c = in[i];
    if (isalnum((unsigned char)c) || c == '.' || c == '-') out[n++] = c;
  }
  out[n] = 0;
}

void noteDisplay(const String& id) {
  uint32_t h = 2166136261u;                         // short fingerprint of the id
  for (unsigned i = 0; i < id.length(); i++) h = (h ^ (uint8_t)id[i]) * 16777619u;
  unsigned long now = millis();
  int slot = -1;
  for (int i = 0; i < DISPLAY_SLOTS; i++) if (displayUsed[i] && displayId[i] == h) slot = i;
  for (int i = 0; slot < 0 && i < DISPLAY_SLOTS; i++) if (!displayUsed[i] || now - displaySeenMs[i] > 15000) slot = i;
  if (slot < 0) return;
  displayUsed[slot] = true;
  displayId[slot] = h;
  displaySeenMs[slot] = now;
  displayIp[slot] = server.client().remoteIP();
  copyTag(displayKind[slot], sizeof(displayKind[slot]), server.arg("kind"));
  copyTag(displayFw[slot], sizeof(displayFw[slot]), server.arg("fw"));
}

// The displays seen in the last 15 seconds, as a JSON list.
String screensJson() {
  String out = "[";
  unsigned long now = millis();
  for (int i = 0; i < DISPLAY_SLOTS; i++) {
    if (!displayUsed[i] || now - displaySeenMs[i] > 15000) continue;
    if (out.length() > 1) out += ",";
    out += String("{\"ip\":\"") + displayIp[i].toString() + "\",\"kind\":\"" + displayKind[i] + "\",\"fw\":\"" + displayFw[i] + "\"}";
  }
  return out + "]";
}
int displaysOn() {
  int n = 0;
  unsigned long now = millis();
  for (int i = 0; i < DISPLAY_SLOTS; i++) if (displayUsed[i] && now - displaySeenMs[i] <= 15000) n++;
  return n;
}

void handleVacuum() {
  addCors();
  if (server.hasArg("display")) noteDisplay(server.arg("display"));
  // Who the gauge is and what it sees, also without a sensor: the ncSender
  // plugin can then still name it and update it.
  char who[300];
  snprintf(who, sizeof(who),
    "\"rssi\":%d,\"uptimeSec\":%lu,\"name\":\"%s\",\"ip\":\"%s\",\"fw\":\"" FW_VERSION "\",\"chip\":\"" CONFIG_IDF_TARGET "\",\"kind\":\"" OTA_KIND "\",\"ota\":1,\"sensorPin\":%d,\"raw\":%d,\"spread\":%d,\"displays\":%d,",
    (int)WiFi.RSSI(), millis() / 1000UL, HOSTNAME, WiFi.localIP().toString().c_str(), pinSensor, (int)(lastRaw + 0.5), pullSpread, displaysOn());
  if (!sensorPresent()) {
    server.send(503, "application/json", String("{\"error\":\"sensor not connected\",") + who + "\"screens\":" + screensJson() + "}");
    return;
  }
  // "ip" lets the ncSender plugin talk to the gauge by address, so it does not
  // depend on the .local name being looked up again every few minutes.
  char climate[48] = "\"tempC\":null,\"humidity\":null";
  if (climateKind != CLIMATE_NONE && !isnan(climateTempC)) {
    // With the correction; the humidity is moved with it (Magnus formula):
    // the same air is drier when it is warmer.
    float t = climateTempC + tempFix, h = climateHumidity;
    if (tempFix != 0) {
      h = h * expf(17.62f * climateTempC / (243.12f + climateTempC)) / expf(17.62f * t / (243.12f + t));
      if (h < 0) h = 0;
      if (h > 100) h = 100;
    }
    snprintf(climate, sizeof(climate), "\"tempC\":%.1f,\"humidity\":%.0f", t, h);
  }
  char buf[160];
  snprintf(buf, sizeof(buf), "{\"inHg\":%.2f,\"kPa\":%.2f,\"volts\":%.3f,\"zeroOffsetKpa\":%.2f,",
    currentInHg(), currentKpa(), filteredVolts, zeroOffsetKpa);
  server.send(200, "application/json", String(buf) + who + climate + ",\"screens\":" + screensJson() + "}");
}

// Same shape as an ESPHome sensor endpoint, for tools written for that build.
void handleEsphomeStyle() {
  addCors();
  if (!sensorPresent()) {
    server.send(503, "application/json", "{\"error\":\"sensor not connected\"}");
    return;
  }
  char buf[140];
  snprintf(buf, sizeof(buf),
    "{\"id\":\"sensor/Vac Pressure\",\"value\":%.1f,\"state\":\"%.1f inHg\"}",
    currentInHg(), currentInHg());
  server.send(200, "application/json", buf);
}

void handleZero() {
  addCors();
  if (!sensorPresent()) {
    server.send(503, "application/json", "{\"ok\":false,\"error\":\"sensor not connected\"}");
    return;
  }
  // Refuse when the reading is far from atmosphere: the pump is probably on.
  if (fabs(filteredKpa) > 8.0) {
    server.send(409, "application/json", "{\"ok\":false,\"error\":\"reading is not near zero - turn the pump off and open the hose\"}");
    return;
  }
  zeroOffsetKpa = filteredKpa;
  prefs.putFloat("zero", zeroOffsetKpa);
  server.send(200, "application/json", "{\"ok\":true}");
}

const char PAGE[] PROGMEM = R"HTML(<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Vac Gauge</title>
<style>body{font-family:system-ui,sans-serif;background:#121a22;color:#f2f5f8;text-align:center;margin:0;padding:12vh 16px}
#v{font-size:22vw;font-weight:700;font-variant-numeric:tabular-nums;line-height:1}
#u{font-size:5vw;opacity:.7}#s{margin-top:3vh;font-size:4vw;opacity:.7}
button{margin-top:6vh;padding:12px 20px;font-size:16px;border-radius:8px;border:1px solid #556;background:none;color:inherit}</style>
</head><body><div id="v">--.-</div><div id="u">inHg</div><div id="s"></div><div id="c" style="opacity:.7;margin-top:1vh"></div>
<button onclick="z()">Zero (pump off, hose open)</button>
<script>
async function t(){try{const r=await fetch('/api/vacuum');const j=await r.json();
if(!r.ok)throw new Error(j.error);v.textContent=j.inHg.toFixed(1);s.textContent=j.kPa.toFixed(1)+' kPa';c.textContent=j.tempC==null?'':j.tempC.toFixed(1)+' \u00B0C   '+j.humidity.toFixed(0)+' %'}
catch(e){v.textContent='--.-';s.textContent=e.message||'no reading'}}
async function z(){const r=await fetch('/api/zero',{method:'POST'});const j=await r.json();alert(j.ok?'Zeroed':j.error)}
setInterval(t,500);t();
</script></body></html>)HTML";

// ---------------- settings written by the web flasher ----------------
//
// The flasher page writes a small block at the start of the unused "spiffs"
// data partition:
//   "VGCFG3\0\0"  8 bytes ("VGCFG2" from older flasher pages is still read)
//   id             4 bytes, a random number, new for every flash
//   3 texts        WiFi name, password, fixed address: 1 length byte + the text
//   4 pin bytes    sensor pin, light pin, light type, button pin (255 = not fitted)
//   checksum       4 bytes, CRC-32 of everything before it
// It is copied into the saved settings once per id, so settings changed later
// from the phone page are not overwritten at the next power-on.

uint32_t vgCrc32(const uint8_t* data, size_t len) {
  uint32_t crc = 0xFFFFFFFF;
  for (size_t i = 0; i < len; i++) {
    crc ^= data[i];
    for (int b = 0; b < 8; b++) crc = (crc >> 1) ^ (0xEDB88320 & (uint32_t)(-(int32_t)(crc & 1)));
  }
  return ~crc;
}

// Reads the block. Returns false if there is none or it is damaged.
// pins[4] = sensor pin, light pin, light type, button pin.
// "VGCFG3" has two more bytes after the pins: the temperature correction in
// tenths of a degree (signed, low byte first). "VGCFG2" has none.
bool vgParseFlashed(const uint8_t* buf, size_t size, uint32_t* id, String* ssid, String* pass, String* ip, uint8_t* pins, int16_t* fixTenths) {
  if (size < 23 || memcmp(buf, "VGCFG", 5) != 0 || (buf[5] != '2' && buf[5] != '3') || buf[6] != 0 || buf[7] != 0) return false;
  bool v3 = buf[5] == '3';
  size_t pos = 12;
  String* out[3] = { ssid, pass, ip };
  const size_t maxLen[3] = { 32, 64, 15 };
  for (int f = 0; f < 3; f++) {
    if (pos + 1 > size) return false;
    size_t len = buf[pos++];
    if (len > maxLen[f] || pos + len + 8 > size) return false;
    *out[f] = "";
    for (size_t i = 0; i < len; i++) *out[f] += (char)buf[pos + i];
    pos += len;
  }
  if (pos + 10 > size) return false;
  for (int i = 0; i < 4; i++) pins[i] = buf[pos + i];
  pos += 4;
  *fixTenths = 0;
  if (v3) { *fixTenths = (int16_t)((uint16_t)buf[pos] | ((uint16_t)buf[pos + 1] << 8)); pos += 2; }
  uint32_t want = (uint32_t)buf[pos] | ((uint32_t)buf[pos + 1] << 8) | ((uint32_t)buf[pos + 2] << 16) | ((uint32_t)buf[pos + 3] << 24);
  if (vgCrc32(buf, pos) != want) return false;
  *id = (uint32_t)buf[8] | ((uint32_t)buf[9] << 8) | ((uint32_t)buf[10] << 16) | ((uint32_t)buf[11] << 24);
  return pins[0] != 255 && pins[2] <= 3;
}

// Copies new settings from the flasher into the saved settings.
void importFlashedSettings() {
  const esp_partition_t* part = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_SPIFFS, NULL);
  if (!part) return;
  static uint8_t buf[160];
  if (esp_partition_read(part, 0, buf, sizeof(buf)) != ESP_OK) return;
  uint32_t id = 0;
  String ssid, pass, ip;
  uint8_t pins[4];
  int16_t fixTenths = 0;
  if (!vgParseFlashed(buf, sizeof(buf), &id, &ssid, &pass, &ip, pins, &fixTenths)) return;
  if (prefs.getBool("cfgset", false) && prefs.getUInt("cfgid", 0) == id) return;   // already taken over
  prefs.putUChar("pSensor", pins[0]);
  prefs.putUChar("pLed", pins[1]);
  prefs.putUChar("pLedType", pins[2]);
  prefs.putUChar("pButton", pins[3]);
  prefs.putBool("pinsSet", true);
  prefs.putFloat("tempfix", fixTenths >= -200 && fixTenths <= 200 ? fixTenths / 10.0f : 0);
  if (ssid.length()) {            // no WiFi typed on the flasher: keep the saved one
    prefs.putString("ssid", ssid);
    prefs.putString("pass", pass);
    prefs.putString("ip", ip);
  }
  prefs.putUInt("cfgid", id);
  prefs.putBool("cfgset", true);
  Serial.println("Settings from the flasher saved.");
}

// Pins saved by the flasher replace the defaults.
void loadPins() {
  if (!prefs.getBool("pinsSet", false)) return;
  uint8_t v;
  v = prefs.getUChar("pSensor", 255);  if (v != 255) pinSensor = v;
  v = prefs.getUChar("pLed", 255);     pinLed = (v == 255) ? -1 : v;
  ledType = prefs.getUChar("pLedType", 0);
  v = prefs.getUChar("pButton", 255);  pinButton = (v == 255) ? -1 : v;
  if (pinLed < 0) ledType = 0;
}

// ---------------- setup mode: choose the WiFi from a phone ----------------

String htmlEscape(const String& in) {
  String out;
  for (unsigned i = 0; i < in.length(); i++) {
    char c = in[i];
    if (c == '&') out += "&amp;";
    else if (c == '<') out += "&lt;";
    else if (c == '>') out += "&gt;";
    else if (c == '"') out += "&quot;";
    else out += c;
  }
  return out;
}

const char SETUP_HEAD[] PROGMEM = R"HTML(<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Vac Gauge setup</title>
<style>body{font-family:system-ui,sans-serif;background:#121a22;color:#f2f5f8;margin:0;padding:24px 16px;max-width:460px;margin:auto}
h1{font-size:22px}label{display:block;margin:16px 0 6px;font-weight:600}small{display:block;opacity:.7;font-weight:400;margin-top:2px}
input,select{width:100%;box-sizing:border-box;padding:12px;font-size:16px;border-radius:8px;border:1px solid #556;background:#1c2630;color:inherit}
button{margin-top:22px;width:100%;padding:14px;font-size:17px;font-weight:700;border-radius:8px;border:0;background:#3fb950;color:#0b1410}
p{line-height:1.45}a{color:#8ab4f8}</style></head><body>)HTML";

void handleSetupPage() {
  String html = FPSTR(SETUP_HEAD);
  html += "<h1>Vacuum Gauge setup</h1><p>Choose your WiFi. The gauge only works on 2.4 GHz networks.</p>";
  html += "<form method='post' action='/save'><label for='s'>WiFi name</label><select id='s' name='ssid'>";
  // Wait for a search that is still running (up to 8 seconds), or start one.
  int n = WiFi.scanComplete();
  for (int i = 0; n == WIFI_SCAN_RUNNING && i < 80; i++) { delay(100); n = WiFi.scanComplete(); }
  if (n < 0) n = WiFi.scanNetworks();
  String seen = "|";
  for (int i = 0; i < n; i++) {
    String name = WiFi.SSID(i);
    if (name.length() == 0 || seen.indexOf("|" + name + "|") >= 0) continue;
    seen += name + "|";
    String e = htmlEscape(name);
    html += "<option value=\"" + e + "\"" + (name == wifiSsid ? " selected" : "") + ">" + e + "</option>";
  }
  html += "<option value=''>Other (type it below)</option></select>";
  html += "<label for='o'>Other WiFi name<small>Only if yours is not in the list</small></label><input id='o' name='other' autocapitalize='none' autocomplete='off'>";
  html += "<label for='p'>WiFi password</label><input id='p' name='pass' type='password' autocapitalize='none' autocomplete='off'>";
  html += "<label for='i'>Fixed address<small>Optional, for example 192.168.1.50. Leave empty and the router chooses.</small></label>";
  html += "<input id='i' name='ip' inputmode='decimal' autocomplete='off' value=\"" + htmlEscape(fixedIp) + "\">";
  html += "<button type='submit'>Save and connect</button></form><p><a href='/rescan'>Search for networks again</a></p></body></html>";
  server.sendHeader("Cache-Control", "no-store");
  server.send(200, "text/html", html);
}

void handleRescan() {
  WiFi.scanDelete();
  WiFi.scanNetworks();
  server.sendHeader("Location", "/", true);
  server.send(302, "text/plain", "");
}

void handleSave() {
  String ssid = server.arg("ssid");
  String other = server.arg("other");
  other.trim();
  if (other.length()) ssid = other;
  String pass = server.arg("pass");
  String ip = server.arg("ip");
  ip.trim();
  String html = FPSTR(SETUP_HEAD);
  IPAddress test;
  if (ssid.length() == 0 || ssid.length() > 32 || pass.length() > 64) {
    html += "<h1>Not saved</h1><p>Choose or type a WiFi name.</p><p><a href='/'>Back</a></p></body></html>";
    server.send(400, "text/html", html);
    return;
  }
  if (ip.length() && !test.fromString(ip)) {
    html += "<h1>Not saved</h1><p>The fixed address is not valid. Use four numbers, for example 192.168.1.50, or leave it empty.</p><p><a href='/'>Back</a></p></body></html>";
    server.send(400, "text/html", html);
    return;
  }
  prefs.putString("ssid", ssid);
  prefs.putString("pass", pass);
  prefs.putString("ip", ip);
  html += "<h1>Saved</h1><p>The gauge now restarts and joins <b>" + htmlEscape(ssid) + "</b>.</p>";
  html += "<p>The LED blinks blue while it connects, then shows green, yellow or red (blinking purple if no sensor is plugged in).</p>";
  html += "<p>If the LED blinks white again after about a minute, the password was wrong: join <b>" + String(SETUP_AP_NAME) + "</b> again and retry.</p>";
  html += "<p>Then open <b>http://" + String(HOSTNAME) + ".local</b>" + (ip.length() ? " or <b>http://" + htmlEscape(ip) + "</b>" : "") + " from your own WiFi.</p></body></html>";
  server.send(200, "text/html", html);
  restartAt = millis() + 1500;
}

// Turns on the gauge's own network with the setup page.
void startSetupMode() {
  if (setupMode) return;
  setupMode = true;
  setupSince = millis();
  WiFi.mode(WIFI_AP_STA);
  WiFi.softAP(SETUP_AP_NAME);
  delay(100);
  dns.start(53, "*", WiFi.softAPIP());   // every address opens the setup page
  WiFi.scanNetworks(true);               // look for networks in the background
  Serial.printf("Setup mode: join the WiFi \"%s\" and open http://%s\n", SETUP_AP_NAME, WiFi.softAPIP().toString().c_str());
}

void stopSetupMode() {
  if (!setupMode) return;
  setupMode = false;
  dns.stop();
  WiFi.softAPdisconnect(true);
  WiFi.mode(WIFI_STA);
}

// True when this request came in over the gauge's own setup network.
bool viaSetupNetwork() {
  return setupMode && server.client().localIP() == WiFi.softAPIP();
}

void handleRoot() {
  if (viaSetupNetwork()) { handleSetupPage(); return; }
  server.send_P(200, "text/html", PAGE);
}

void handleNotFound() {
  if (viaSetupNetwork()) {
    // Phones test for internet with odd addresses; send them to the setup page.
    server.sendHeader("Location", String("http://") + WiFi.softAPIP().toString() + "/", true);
    server.send(302, "text/plain", "");
    return;
  }
  addCors();
  if (server.method() == HTTP_OPTIONS) { server.send(204); return; }
  server.send(404, "application/json", "{\"error\":\"not found\"}");
}

void updateLed() {
  bool noWifi = WiFi.status() != WL_CONNECTED;
  if (plainLedFitted()) {
    if (noWifi || !sensorPresent()) { plainLed(100, 200); return; }      // fast blink
    float p = currentInHg();
    if (p <= LED_GREEN_AT)       plainLed(1, 0);                         // on
    else if (p <= LED_YELLOW_AT) plainLed(1000, 2000);                   // slow blink
    else                         plainLed(100, 2000);                    // short flash
    return;
  }
  if (setupMode && noWifi) {
    bool on = (millis() / 400) % 2;
    uint8_t w = on ? LED_LEVEL : 0;
    setLed(w, w, w);                              // blinking white: setup mode
    return;
  }
  if (noWifi) {
    bool on = (millis() / 400) % 2;
    setLed(0, 0, on ? LED_LEVEL : 0);            // blinking blue: no WiFi
    return;
  }
  if (!sensorPresent()) {
    bool on = (millis() / 400) % 2;
    setLed(on ? LED_LEVEL : 0, 0, on ? LED_LEVEL : 0);   // blinking purple: no sensor
    return;
  }
  float v = currentInHg();
  if (v <= LED_GREEN_AT)       setLed(0, LED_LEVEL, 0);
  else if (v <= LED_YELLOW_AT) setLed(LED_LEVEL, LED_LEVEL / 2, 0);
  else                         setLed(LED_LEVEL, 0, 0);
}

// Shown on the LED while an update arrives; nothing else to show on the gauge.
void otaProgress(int pct) { (void)pct; }

// ---------- update over WiFi ----------
//
// The Vacuum Gauge plugin in ncSender sends new firmware here, so the board
// only needs a USB cable once:
//   POST /api/update   body: the app file (.bin)
//                      headers X-Firmware-Kind (must be this kind of board)
//                      and X-Firmware-MD5 (checked before the new firmware is used)
//   GET  /api/update   how the last update went
// The firmware must be for this kind of board and this chip. The WiFi and
// all other settings stay. After a good update the board restarts by itself.

#include <Update.h>

enum OtaState { OTA_IDLE, OTA_RECEIVING, OTA_DONE, OTA_FAILED };
OtaState otaState = OTA_IDLE;
int otaPct = 0;
String otaError = "";
size_t otaGot = 0, otaTotal = 0;
unsigned long otaRestartAt = 0;

void otaFail(const String& why) {
  if (Update.isRunning()) Update.abort();
  otaState = OTA_FAILED;
  otaError = why;
  otaProgress(-1);
}

const char* otaStateName() {
  switch (otaState) {
    case OTA_RECEIVING: return "receiving";
    case OTA_DONE:      return "done";
    case OTA_FAILED:    return "failed";
    default:            return "idle";
  }
}

String otaJson() {
  String e = otaError;
  e.replace("\\", "/");
  e.replace("\"", "'");
  return String("{\"ok\":") + (otaState == OTA_DONE ? "true" : "false") + ",\"state\":\"" + otaStateName() +
         "\",\"pct\":" + otaPct + ",\"error\":\"" + e + "\",\"kind\":\"" + OTA_KIND + "\",\"fw\":\"" FW_VERSION "\",\"chip\":\"" CONFIG_IDF_TARGET "\"}";
}

// Called by the web server for every piece of the file as it arrives.
void otaRaw() {
  HTTPRaw& raw = server.raw();
  if (raw.status == RAW_START) {
    otaState = OTA_RECEIVING;
    otaPct = 0;
    otaError = "";
    otaGot = 0;
    otaTotal = server.clientContentLength();
    String kind = server.header("X-Firmware-Kind"), md5 = server.header("X-Firmware-MD5");
    md5.toLowerCase();
    if (kind != OTA_KIND) { otaFail(String("This firmware is for another device (") + kind + ")"); return; }
    if (md5.length() != 32) { otaFail("The firmware came without its checksum"); return; }
    if (otaTotal < 4096) { otaFail("The firmware file is too small"); return; }
    if (!Update.begin(otaTotal, U_FLASH)) { otaFail(String("Can't start the update: ") + Update.errorString()); return; }
    Update.setMD5(md5.c_str());
    otaProgress(0);
  } else if (raw.status == RAW_WRITE) {
    if (otaState != OTA_RECEIVING) return;
    if (otaGot == 0) {
      // The image header: 0xE9 first, the chip it was built for at bytes 12-13.
      if (raw.currentSize < 16 || raw.buf[0] != 0xE9) { otaFail("This is not a firmware file"); return; }
      uint16_t chip = raw.buf[12] | (raw.buf[13] << 8);
      if (chip != CONFIG_IDF_FIRMWARE_CHIP_ID) { otaFail("This firmware is for another chip"); return; }
    }
    if (Update.write(raw.buf, raw.currentSize) != raw.currentSize) { otaFail(String("Writing failed: ") + Update.errorString()); return; }
    otaGot += raw.currentSize;
    int pct = otaTotal ? (int)(otaGot * 100 / otaTotal) : 0;
    if (pct != otaPct) { otaPct = pct; otaProgress(pct); }
  } else if (raw.status == RAW_END) {
    if (otaState != OTA_RECEIVING) return;
    if (!Update.end(true)) { otaFail(String("The firmware did not check out: ") + Update.errorString()); return; }
    otaState = OTA_DONE;
    otaPct = 100;
    otaRestartAt = millis() + 1000;
    otaProgress(100);
  } else {
    otaFail("The upload stopped before the end");
  }
}

// The answer, sent once the whole file has arrived.
void otaAnswer() {
  if (otaState == OTA_RECEIVING) otaFail("No firmware was sent");
  server.send(otaState == OTA_DONE ? 200 : 400, "application/json", otaJson());
}

void otaBegin() {
  static const char* keys[] = { "X-Firmware-Kind", "X-Firmware-MD5" };
  server.collectHeaders(keys, 2);
  server.on("/api/update", HTTP_POST, otaAnswer, otaRaw);
  server.on("/api/update", HTTP_GET, []() { server.send(200, "application/json", otaJson()); });
}

// Restarts into the new firmware a moment after a good update.
void otaStep() {
  if (otaRestartAt && (long)(millis() - otaRestartAt) >= 0) ESP.restart();
}

void setup() {
  Serial.begin(115200);
  prefs.begin("vacgauge", false);
  zeroOffsetKpa = prefs.getFloat("zero", 0.0);
  tempFix = prefs.getFloat("tempfix", 0);

  importFlashedSettings();
  loadPins();

  if (plainLedFitted()) pinMode(pinLed, OUTPUT);
  setLed(0, 0, LED_LEVEL);
  analogSetPinAttenuation(pinSensor, ADC_11db);    // widest input range
  if (pinButton >= 0) {
#if CONFIG_IDF_TARGET_ESP32
    pinMode(pinButton, pinButton >= 34 ? INPUT : INPUT_PULLUP);   // pins 34-39 have no pull-up
#else
    pinMode(pinButton, INPUT_PULLUP);
#endif
  }
  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL, 100000);
  Wire.setTimeOut(50);
  bootMs = millis();

  // WiFi typed into this file wins. Otherwise use the saved settings (from
  // the web flasher or the phone setup page).
  bool typedIn = strcmp(WIFI_SSID, "YOUR_WIFI_NAME") != 0 && WIFI_SSID[0] != 0;
  wifiSsid = typedIn ? String(WIFI_SSID) : prefs.getString("ssid", "");
  wifiPass = typedIn ? String(WIFI_PASSWORD) : prefs.getString("pass", "");
  fixedIp  = STATIC_IP[0] ? String(STATIC_IP) : prefs.getString("ip", "");

  WiFi.mode(WIFI_STA);
  WiFi.setHostname(HOSTNAME);
  WiFi.setSleep(false);              // faster replies
  WiFi.setAutoReconnect(true);
  if (wifiSsid.length() == 0) {
    startSetupMode();                // nothing saved yet
  } else {
    WiFi.begin(wifiSsid.c_str(), wifiPass.c_str());
    Serial.printf("Connecting to %s", wifiSsid.c_str());
    unsigned long start = millis();
    while (WiFi.status() != WL_CONNECTED && millis() - start < 20000) {
      delay(250);
      Serial.print(".");
      updateLed();
    }
    Serial.println();
    applyStaticIp();
    if (WiFi.status() == WL_CONNECTED) {
      Serial.print("Connected. Open http://");
      Serial.print(WiFi.localIP());
      Serial.printf("  or  http://%s.local\n", HOSTNAME);
    } else {
      Serial.println("WiFi not connected yet - still trying. Check the name and password.");
    }
  }

  if (MDNS.begin(HOSTNAME)) MDNS.addService("http", "tcp", 80);

  server.on("/", HTTP_GET, handleRoot);
  server.on("/api/vacuum", HTTP_GET, handleVacuum);
  server.on("/api/zero", HTTP_POST, handleZero);
  otaBegin();
  server.on("/save", HTTP_POST, []() { if (viaSetupNetwork()) handleSave(); else handleNotFound(); });
  server.on("/rescan", HTTP_GET, []() { if (viaSetupNetwork()) handleRescan(); else handleNotFound(); });
  server.on("/sensor/Vac Pressure", HTTP_GET, handleEsphomeStyle);
  server.on("/sensor/Vac%20Pressure", HTTP_GET, handleEsphomeStyle);
  server.on("/sensor/vac_pressure", HTTP_GET, handleEsphomeStyle);
  server.onNotFound(handleNotFound);
  server.begin();
}

void loop() {
  unsigned long now = millis();

  if (now - lastSampleMs >= 50) {
    lastSampleMs = now;
    if (now - lastLooseMs >= 1000) { lastLooseMs = now; checkLoose(); }
    sampleSensor();
  }

  if (now - lastLedMs >= 200) {
    lastLedMs = now;
    updateLed();
  }

  if (restartAt && now >= restartAt) ESP.restart();
  otaStep();

  // Button held for 5 seconds: forget the saved WiFi and start setup mode.
  if (pinButton >= 0 && digitalRead(pinButton) == LOW) {
    if (buttonDownSince == 0) buttonDownSince = now;
    if (now - buttonDownSince > 5000) {
      prefs.remove("ssid");
      prefs.remove("pass");
      prefs.remove("ip");
      setLed(LED_LEVEL, LED_LEVEL, LED_LEVEL);
      delay(600);
      ESP.restart();
    }
  } else {
    buttonDownSince = 0;
  }

  if (setupMode) dns.processNextRequest();
  climateStep();

  if (WiFi.status() != WL_CONNECTED) {
    if (wifiDownSince == 0) wifiDownSince = now;
    // Saved WiFi does not connect within a minute of power-on: open setup mode
    // too, so a wrong password can be fixed from a phone.
    if (!setupMode && wifiSsid.length() && now - bootMs > 60000 && now - bootMs < 90000) startSetupMode();
    // Keep trying: every 15 seconds, or every 30 while the setup network is on
    // (and not while a phone is using it, because trying disturbs that link).
    unsigned long every = setupMode ? 30000 : 15000;
    if (wifiSsid.length() && now - wifiDownSince > every && !(setupMode && WiFi.softAPgetStationNum() > 0)) {
      wifiDownSince = now;
      WiFi.disconnect();
      WiFi.begin(wifiSsid.c_str(), wifiPass.c_str());
    }
  } else {
    wifiDownSince = 0;
    applyStaticIp();   // if WiFi came up after setup()
    // Connected again: close the setup network once nobody is using it.
    if (setupMode && now - setupSince > 20000 && WiFi.softAPgetStationNum() == 0) stopSetupMode();
  }

  server.handleClient();
  delay(2);
}
