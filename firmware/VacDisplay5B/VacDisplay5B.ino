/*
 * VacDisplay5B - WiFi display for the Vacuum Gauge, with a clock
 * Board:  Waveshare ESP32-S3-Touch-LCD-5B (5 inch, 1024 x 600 touch screen)
 *
 * While the vacuum is running it shows the vacuum-table reading from the
 * VacGauge (M5Stack ATOM Lite). When the vacuum is off it shows a clock.
 * It reads the gauge over WiFi, so it does not need ncSender to be running.
 *
 *   Tap the screen to change the gauge view: Dial, Number, Bar, Colour block.
 *   Hold a finger on the screen for 2 seconds to turn the picture a quarter
 *   turn, for a screen mounted upright or upside down. It is remembered.
 *
 * Dust extractor and vacuum pump: with the ncSender address set and the
 * "Shelly Dust & Vacuum" plugin (0.7.3 or newer) in ncSender, a strip at the
 * bottom of every page shows whether each one runs, and its amps when its
 * Shelly measures them, the same as on the M5Stack CoreS3 display. The page
 * above it is drawn a little smaller to make room. When it can't get them,
 * the strip says why. Without that plugin the strip says so for the first
 * two minutes after start-up, then goes away.
 *
 * Temperature and humidity (optional): plug an SHT30, SHT40 or AHT20 sensor
 * (or an M5Stack ENV III / ENV IV unit) into the board's I2C connector
 * (3V3, GND, SDA, SCL). Or plug the sensor into the gauge instead: the
 * display then shows the values the gauge sends.
 *
 * Settings (WiFi, the gauge's address, time zone), two ways:
 *   1. Web flasher: type them on the flasher page; they are written to the
 *      display together with the firmware. Or
 *   2. Type them below and upload from Arduino.
 *
 * Arduino IDE:
 *   Boards Manager  -> "esp32 by Espressif Systems"
 *   Library Manager -> "LovyanGFX"
 *   Tools -> Board  -> "Waveshare ESP32-S3-Touch-LCD-5B"
 *   Tools -> PSRAM  -> "Enabled"      (needed: without it the screen stays black)
 *   Use the USB-C port marked UART.
 *
 * Updates over WiFi: after the first USB flash, the Vacuum Gauge plugin in
 * ncSender can send new firmware to this display (POST /api/update).
 */

#define LGFX_USE_V1
#include <LovyanGFX.hpp>
#include <lgfx/v1/platforms/esp32s3/Panel_RGB.hpp>
#include <lgfx/v1/platforms/esp32s3/Bus_RGB.hpp>
#include <WiFi.h>
#include <HTTPClient.h>
#include <WebServer.h>
#include <ESPmDNS.h>
#include <Preferences.h>
#include <Wire.h>
#include <time.h>
#include <esp_partition.h>
#include "VacFont.h"   // smooth large text - keep this file in the same folder

#define FW_VERSION "1.11"
#define OTA_KIND "ws5b"

enum Zone { Z_GREEN, Z_YELLOW, Z_RED, Z_OFF };

// ---------------- settings you change ----------------
const char* WIFI_SSID     = "YOUR_WIFI_NAME";
const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";

// The gauge: its IP address (best, for example "192.168.1.50") or its name.
const char* GAUGE_HOST    = "vac-gauge.local";

// Colours: green at this vacuum or stronger, red when weaker than the second.
float GREEN_AT  = -15.0;   // inHg
float YELLOW_AT = -8.0;    // inHg

// Clock. The vacuum counts as "off" when it is weaker than PUMP_OFF_AT for
// CLOCK_AFTER_SEC seconds. The gauge comes back as soon as the vacuum rises.
const float PUMP_OFF_AT     = -2.0;   // inHg
const int   CLOCK_AFTER_SEC = 10;
const bool  CLOCK_24H       = true;
// Time zone. This one is the United Kingdom, with summer time.
// Others: https://github.com/nayarsystems/posix_tz_db/blob/master/zones.csv
const char* TIME_ZONE       = "GMT0BST,M3.5.0/1,M10.5.0";
// Temperature in Fahrenheit instead of Celsius.
const bool  FAHRENHEIT      = false;
// Dial with 0 on the right, like a mechanical vacuum gauge.
const bool  DIAL_REVERSED = false;

// Optional. Put the ncSender PC's IP address here (for example "192.168.1.20";
// "http://" and ":8090" are fine too, they are taken off). The display then uses
// the same green and red levels as the ncSender plugin, and shows the dust
// extractor and vacuum pump from the Shelly Dust & Vacuum plugin.
const char* NCSENDER_HOST = "";
const int   NCSENDER_PORT = 8090;
// ------------------------------------------------------

// Dust extractor and vacuum pump, read from the "Shelly Dust & Vacuum" plugin in ncSender.
// Two at most: the first two with an address, in the plugin's order.
struct PowerDevice {
  char key[8];
  int on;            // 1 on, 0 off, -1 not known
  int reach;         // 1 answers, 0 doesn't, -1 not asked yet
  bool busy;         // a switch is on its way
  bool hasAmps, hasLimit;
  float amps, limit;
  int load;          // 0 ok or not known, 1 close to the limit, 2 over it
};

// ---------- the board: screen, touch, backlight ----------

const int PANEL_W = 1024, PANEL_H = 600;
int W = PANEL_W, H = PANEL_H;     // size of the picture; swapped when the screen stands upright
const int I2C_PORT = 1, PIN_SDA = 8, PIN_SCL = 9, PIN_TOUCH_INT = 4;

class LGFX : public lgfx::LGFX_Device {
public:
  lgfx::Bus_RGB _bus;
  lgfx::Panel_RGB _panel;
  lgfx::Touch_GT911 _touch;

  LGFX(void) {
    {
      auto cfg = _panel.config();
      cfg.memory_width = PANEL_W;  cfg.memory_height = PANEL_H;
      cfg.panel_width = PANEL_W;   cfg.panel_height = PANEL_H;
      cfg.offset_x = 0;      cfg.offset_y = 0;
      _panel.config(cfg);
    }
    {
      auto cfg = _panel.config_detail();
      cfg.use_psram = 1;
      _panel.config_detail(cfg);
    }
    {
      auto cfg = _bus.config();
      cfg.panel = &_panel;
      cfg.pin_d0 = 14;  cfg.pin_d1 = 38;  cfg.pin_d2 = 18;  cfg.pin_d3 = 17;  cfg.pin_d4 = 10;    // blue
      cfg.pin_d5 = 39;  cfg.pin_d6 = 0;   cfg.pin_d7 = 45;  cfg.pin_d8 = 48;  cfg.pin_d9 = 47;  cfg.pin_d10 = 21;  // green
      cfg.pin_d11 = 1;  cfg.pin_d12 = 2;  cfg.pin_d13 = 42; cfg.pin_d14 = 41; cfg.pin_d15 = 40;   // red
      cfg.pin_henable = 5;
      cfg.pin_vsync = 3;
      cfg.pin_hsync = 46;
      cfg.pin_pclk = 7;
      cfg.freq_write = 14000000;
      cfg.hsync_polarity = 0;  cfg.hsync_front_porch = 40;  cfg.hsync_pulse_width = 20;  cfg.hsync_back_porch = 40;
      cfg.vsync_polarity = 0;  cfg.vsync_front_porch = 40;  cfg.vsync_pulse_width = 20;  cfg.vsync_back_porch = 40;
      cfg.pclk_active_neg = 0;
      cfg.de_idle_high = 0;
      cfg.pclk_idle_high = 0;
      _bus.config(cfg);
    }
    _panel.setBus(&_bus);
    {
      auto cfg = _touch.config();
      cfg.x_min = 0;  cfg.x_max = W - 1;
      cfg.y_min = 0;  cfg.y_max = H - 1;
      cfg.pin_int = PIN_TOUCH_INT;
      cfg.pin_rst = -1;
      cfg.bus_shared = false;
      cfg.offset_rotation = 0;
      cfg.i2c_port = I2C_PORT;
      cfg.pin_sda = PIN_SDA;
      cfg.pin_scl = PIN_SCL;
      cfg.freq = 400000;
      cfg.i2c_addr = 0x5D;
      _touch.config(cfg);
      _panel.setTouch(&_touch);
    }
    setPanel(&_panel);
  }
};

LGFX lcd;
LGFX_Sprite canvas(&lcd);
Preferences prefs;

// The backlight and the reset lines hang off a CH422G expander chip.
// Bits: 1 = touch reset, 2 = backlight, 3 = screen reset, 4 = SD card select.
// This runs once, before the screen library starts, and leaves the backlight on.
bool expanderOk = false;

bool expanderWrite(uint8_t address, uint8_t value) {
  Wire.beginTransmission(address);
  Wire.write(value);
  return Wire.endTransmission() == 0;
}

void boardBegin() {
  Wire.begin(PIN_SDA, PIN_SCL, 400000);
  bool ok = expanderWrite(0x24, 0x01);           // expander pins as outputs
  pinMode(PIN_TOUCH_INT, OUTPUT);
  digitalWrite(PIN_TOUCH_INT, LOW);              // low during reset = touch address 0x5D
  ok = expanderWrite(0x38, 0b11110101) && ok;    // touch and screen in reset, backlight on
  delay(20);
  ok = expanderWrite(0x38, 0b11111111) && ok;    // release resets, backlight on
  delay(120);
  pinMode(PIN_TOUCH_INT, INPUT);
  Wire.end();
  expanderOk = ok;
  Serial.printf("[VacDisplay] backlight chip: %s\n", ok ? "ok" : "NOT ANSWERING");
}

// ---------- state ----------

const unsigned long POLL_MS = 500, STALE_MS = 3000, LEVELS_MS = 30000;
const int VIEW_COUNT = 4;

IPAddress gaugeIp;
bool gaugeIpKnown = false;
int failsInARow = 0;
float inHg = 0;
bool haveReading = false;
unsigned long lastOkMs = 0, lastPollMs = 0, lastLevelsMs = 0, pumpOffSince = 0, lastTouchMs = 0;
String lastError = "Connecting to WiFi";
String wifiProblem = "No WiFi";

// Settings in use: from the lines above, or saved by the web flasher.
String wifiSsid, wifiPass, gaugeHost, ncHost, timeZone;
int ncPort = NCSENDER_PORT;
bool useFahrenheit = false;
// Added to the measured temperature (degrees C), set on the flasher page.
// A sensor close to warm electronics reads a few degrees too high.
float tempFix = 0;
// Dial direction. false: 0 on the left, the needle turns clockwise as the
// vacuum rises. true: 0 on the right, like a mechanical vacuum gauge.
bool dialReverse = false;
// Temperature and humidity sent by the gauge, when it has a sensor.
bool gaugeClimate = false;
float gaugeTempC = 0, gaugeHumidity = 0;
int view = 0;                      // 0 dial, 1 number, 2 bar, 3 colour block
bool touchWasDown = false;
unsigned long touchDownMs = 0;
bool touchTurned = false;
// Which way up the picture is: 0 normal, 1 a quarter turn clockwise,
// 2 upside down, 3 a quarter turn the other way.
int rotation = 0;
bool portrait() { return H > W; }
String lastDrawn = "";

const int POWER_MAX = 2;
PowerDevice power[POWER_MAX];
int powerCount = 0;
bool powerSeen = false;            // the plugin answered once since the screen started
String powerNote = "";             // a line in place of the devices, e.g. "update the plugin"
unsigned long powerOkMs = 0, lastPowerMs = 0;
int powerFails = 0;
bool powerAbsent = false;          // ncSender answers, but the plugin isn't there
bool powerAsked = false;           // asked at least once
const unsigned long POWER_ABSENT_SHOWN_MS = 120000;   // "no such plugin" shows this long after start-up
const unsigned long POWER_MS = 2000, POWER_SLOW_MS = 10000, POWER_ABSENT_MS = 60000, POWER_STALE_MS = 8000;


uint16_t rgb(uint8_t r, uint8_t g, uint8_t b) { return lcd.color565(r, g, b); }

bool fresh() { return haveReading && millis() - lastOkMs <= STALE_MS; }

Zone zoneNow() {
  if (!fresh()) return Z_OFF;
  if (inHg <= GREEN_AT) return Z_GREEN;
  if (inHg <= YELLOW_AT) return Z_YELLOW;
  return Z_RED;
}

const char* zoneLabel(Zone z) {
  switch (z) {
    case Z_GREEN:  return "HOLDING";
    case Z_YELLOW: return "MARGINAL";
    case Z_RED:    return "TOO WEAK";
    default:       return "NO SIGNAL";
  }
}

uint16_t zoneColor(Zone z) {
  switch (z) {
    case Z_GREEN:  return rgb(63, 185, 80);
    case Z_YELLOW: return rgb(245, 184, 61);
    case Z_RED:    return rgb(229, 72, 77);
    default:       return rgb(125, 138, 150);
  }
}

// The clock shows when the gauge cannot be reached, or the vacuum has been
// off for a while.
bool clockMode() {
  if (!fresh()) return true;
  return pumpOffSince != 0 && millis() - pumpOffSince >= (unsigned long)CLOCK_AFTER_SEC * 1000UL;
}

// ---------- reading the gauge ----------

bool jsonNumber(const String& json, const char* key, float& out) {
  String pat = String("\"") + key + "\":";
  int i = json.indexOf(pat);
  if (i < 0) return false;
  i += pat.length();
  while (i < (int)json.length() && json[i] == ' ') i++;
  int j = i;
  while (j < (int)json.length() && (isDigit(json[j]) || json[j] == '-' || json[j] == '+' || json[j] == '.' || json[j] == 'e' || json[j] == 'E')) j++;
  if (j == i) return false;
  out = json.substring(i, j).toFloat();
  return true;
}

// This display's own id (from its network address), sent with every request,
// so the gauge can tell the ncSender plugin that a display is switched on.
String displayId() {
  String mac = WiFi.macAddress();
  mac.replace(":", "");
  return mac;
}

bool resolveGauge() {
  IPAddress ip;
  if (ip.fromString(gaugeHost)) { gaugeIp = ip; gaugeIpKnown = true; return true; }
  String name = gaugeHost;
  if (name.endsWith(".local")) {
    name.remove(name.length() - 6);
    ip = MDNS.queryHost(name.c_str(), 1500);
  } else {
    WiFi.hostByName(gaugeHost.c_str(), ip);
  }
  if (ip == IPAddress(0, 0, 0, 0)) { gaugeIpKnown = false; return false; }
  gaugeIp = ip;
  gaugeIpKnown = true;
  return true;
}

void pollGauge() {
  if (WiFi.status() != WL_CONNECTED) { lastError = wifiProblem; return; }
  if (!gaugeIpKnown && !resolveGauge()) { lastError = String("Cannot find ") + gaugeHost; return; }

  HTTPClient http;
  http.setConnectTimeout(1200);
  http.setTimeout(1500);
  http.setReuse(false);
  bool ok = false;
  if (http.begin(String("http://") + gaugeIp.toString() + "/api/vacuum?display=" + displayId() + "&kind=" OTA_KIND "&fw=" FW_VERSION)) {
    int code = http.GET();
    if (code == 200) {
      float v;
      String body = http.getString();
      float t, h;
      gaugeClimate = jsonNumber(body, "tempC", t) && jsonNumber(body, "humidity", h);
      if (gaugeClimate) { gaugeTempC = t; gaugeHumidity = h; }
      if (jsonNumber(body, "inHg", v)) {
        inHg = v;
        haveReading = true;
        lastOkMs = millis();
        lastError = "";
        ok = true;
        if (v > PUMP_OFF_AT) { if (pumpOffSince == 0) pumpOffSince = millis() ? millis() : 1; }
        else pumpOffSince = 0;
      } else {
        lastError = "Unexpected reply from the gauge";
      }
    } else if (code == 503) {
      lastError = "Sensor not connected";
    } else {
      lastError = "No reply from the gauge";
    }
    http.end();
  }
  if (ok) failsInARow = 0;
  else if (++failsInARow >= 6) { failsInARow = 0; gaugeIpKnown = false; }
}

void pollLevels() {
  if (ncHost.length() == 0 || WiFi.status() != WL_CONNECTED) return;
  HTTPClient http;
  http.setConnectTimeout(1200);
  http.setTimeout(1500);
  if (http.begin(String("http://") + ncHost + ":" + ncPort + "/api/plugins/community.vacuum-gauge/settings")) {
    if (http.GET() == 200) {
      String body = http.getString();
      float g, y;
      if (jsonNumber(body, "greenAt", g) && jsonNumber(body, "yellowAt", y)) {
        g = -fabs(g); y = -fabs(y);
        if (y < g) { float t = y; y = g; g = t; }
        GREEN_AT = g; YELLOW_AT = y;
      }
      // The dial direction chosen in the ncSender plugin wins, and is remembered.
      int k = body.indexOf("\"dialReverse\"");
      if (k >= 0) {
        int c = body.indexOf(':', k);
        String rest = c >= 0 ? body.substring(c + 1, c + 8) : String("");
        rest.trim();
        bool rev = rest.startsWith("true");
        if (rev != dialReverse) { dialReverse = rev; prefs.putBool("dialrev", rev); }
      }
    }
    http.end();
  }
}

// ---------- dust extractor and vacuum pump (Shelly plugin in ncSender) ----------
// The same as on the M5Stack CoreS3 display (VacDisplay.ino), drawn larger.

// Find "key":true / false in a small JSON text. -1 when it is null or not there.
int jsonFlag(const String& json, const char* key) {
  String pat = String("\"") + key + "\":";
  int i = json.indexOf(pat);
  if (i < 0) return -1;
  i += pat.length();
  while (i < (int)json.length() && json[i] == ' ') i++;
  if (json.substring(i, i + 4) == "true") return 1;
  if (json.substring(i, i + 5) == "false") return 0;
  return -1;
}

// Reads the plugin's short reply: {"meter":1,"devices":[{"key":"dust",...},...]}.
// Returns false when it isn't one.
bool parseMeter(const String& body) {
  if (body.indexOf("\"meter\":") < 0) return false;
  int count = 0;
  int at = body.indexOf("{\"key\":\"");
  while (at >= 0 && count < POWER_MAX) {
    int end = body.indexOf('}', at);
    if (end < 0) break;
    String one = body.substring(at, end + 1);
    PowerDevice& d = power[count];
    int k0 = 8, k1 = one.indexOf('"', k0);
    String key = k1 > k0 ? one.substring(k0, k1) : String("");
    if (key.length() == 0 || key.length() >= sizeof(d.key)) { at = body.indexOf("{\"key\":\"", end); continue; }
    strncpy(d.key, key.c_str(), sizeof(d.key));
    d.key[sizeof(d.key) - 1] = 0;
    d.on = jsonFlag(one, "on");
    d.reach = jsonFlag(one, "reach");
    d.busy = jsonFlag(one, "busy") == 1;
    float v;
    d.hasAmps = jsonNumber(one, "amps", v) && v >= 0 && v < 1000;
    d.amps = d.hasAmps ? v : 0;
    d.hasLimit = jsonNumber(one, "limit", v) && v > 0 && v < 1000;
    d.limit = d.hasLimit ? v : 0;
    d.load = one.indexOf("\"load\":\"over\"") >= 0 ? 2 : (one.indexOf("\"load\":\"near\"") >= 0 ? 1 : 0);
    count++;
    at = body.indexOf("{\"key\":\"", end);
  }
  powerCount = count;
  return true;
}

// Every 2 seconds while the plugin answers; every 10 when ncSender doesn't;
// once a minute when ncSender has no such plugin.
void pollPower(unsigned long now) {
  if (ncHost.length() == 0 || WiFi.status() != WL_CONNECTED) return;
  unsigned long every = powerAbsent ? POWER_ABSENT_MS : (powerFails >= 3 ? POWER_SLOW_MS : POWER_MS);
  if (lastPowerMs != 0 && now - lastPowerMs < every) return;
  lastPowerMs = now ? now : 1;
  HTTPClient http;
  http.setConnectTimeout(800);
  http.setTimeout(1200);
  http.setReuse(false);
  String url = String("http://") + ncHost + ":" + ncPort + "/api/plugins/com.community.shellydustextractor/request";
  bool ok = false;
  powerAsked = true;
  if (http.begin(url)) {
    http.addHeader("Content-Type", "application/json");
    int code = http.POST("{\"action\":\"meter\"}");
    if (code == 200) {
      String body = http.getString();
      ok = true;
      if (parseMeter(body)) powerNote = "";
      else if (body.indexOf("\"devices\"") >= 0) { powerCount = 0; powerNote = "Update Shelly Dust & Vacuum: 0.7.3 or newer"; }
      else { powerCount = 0; powerNote = ""; ok = false; }
      if (ok) { powerSeen = true; powerOkMs = millis(); powerAbsent = false; }
    } else if (code == 404) {
      // The plugin isn't installed or is switched off: no strip.
      ok = true;
      powerAbsent = true;
      powerSeen = false;
      powerCount = 0;
      powerNote = "";
    }
    http.end();
  }
  powerFails = ok ? 0 : powerFails + 1;
}

// The ncSender address as people type it: "http://192.168.1.20:8090/" becomes
// host 192.168.1.20 and port 8090.
void cleanNcHost() {
  String h = ncHost;
  h.trim();
  if (h.startsWith("http://")) h = h.substring(7);
  else if (h.startsWith("https://")) h = h.substring(8);
  int slash = h.indexOf('/');
  if (slash >= 0) h = h.substring(0, slash);
  int colon = h.indexOf(':');
  ncPort = NCSENDER_PORT;
  if (colon >= 0) {
    int p = h.substring(colon + 1).toInt();
    if (p > 0 && p < 65536) ncPort = p;
    h = h.substring(0, colon);
  }
  ncHost = h;
}

bool powerStale() { return powerSeen && millis() - powerOkMs > POWER_STALE_MS; }

// Why the dust extractor and pump can't be shown, or "" when they can (or when
// there is nothing to say). Written as "what: detail" so it can be split.
String powerProblem() {
  if (ncHost.length() == 0 || !powerAsked) return "";
  if (powerAbsent) return millis() < POWER_ABSENT_SHOWN_MS ? String("Shelly Dust & Vacuum: not in ncSender") : String("");
  if (powerStale() || (!powerSeen && powerFails >= 2)) return String("No reply from ncSender: ") + ncHost + (ncPort != NCSENDER_PORT ? String(":") + ncPort : String(""));
  if (powerNote.length()) return powerNote;
  if (powerSeen && powerCount == 0) return "Shelly Dust & Vacuum: no Shelly address set";
  return "";
}

const char* powerName(const char* key) {
  if (!strcmp(key, "dust")) return "Dust";
  if (!strcmp(key, "pump")) return "Pump";
  if (!strcmp(key, "mist")) return "Mist";
  if (!strcmp(key, "air"))  return "Air";
  return key;
}

// What the strip shows, so the screen is drawn again only when it changes.
String powerKey() {
  String k = powerProblem();
  if (k.length()) return k;
  if (!powerSeen) return "";
  for (int i = 0; i < powerCount; i++) {
    const PowerDevice& d = power[i];
    k += String(d.key) + d.on + d.reach + (d.busy ? "b" : "") + d.load + (d.hasAmps ? String(d.amps, 1) : String("-")) + (d.hasLimit ? String(d.limit, 1) : String("-")) + ";";
  }
  return k;
}

// ---------- drawing ----------

const uint16_t C_BG = 0x10C4;      // dark blue-grey, close to rgb(18, 26, 34)

// The sensor shares the touch screen's I2C wires (SDA 8, SCL 9).
bool climateWrite(uint8_t addr, const uint8_t* data, size_t n) {
  return lgfx::i2c::transactionWrite(I2C_PORT, addr, data, (uint8_t)n, 100000).has_value();
}
bool climateRead(uint8_t addr, uint8_t* out, size_t n) {
  return lgfx::i2c::transactionRead(I2C_PORT, addr, out, (uint8_t)n, 100000).has_value();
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

// The red, yellow and green parts of the dial.
template <typename Canvas>
void dialArcs(Canvas& c, int cx, int cy, int rIn, int rOut) {
  float aY = dialDeg(fracOf(YELLOW_AT)), aG = dialDeg(fracOf(GREEN_AT));
  if (dialReverse) {
    c.fillArc(cx, cy, rIn, rOut, aY, 360, rgb(229, 72, 77));
    c.fillArc(cx, cy, rIn, rOut, aG, aY, rgb(245, 184, 61));
    c.fillArc(cx, cy, rIn, rOut, 180, aG, rgb(63, 185, 80));
  } else {
    c.fillArc(cx, cy, rIn, rOut, 180, aY, rgb(229, 72, 77));
    c.fillArc(cx, cy, rIn, rOut, aY, aG, rgb(245, 184, 61));
    c.fillArc(cx, cy, rIn, rOut, aG, 360, rgb(63, 185, 80));
  }
}

// What to show: this display's own sensor if one is plugged in, otherwise
// the values the gauge sends (when a sensor is plugged into the gauge).
bool climateRaw(float& tempC, float& humidity) {
  if (climateKind != CLIMATE_NONE && !isnan(climateTempC)) { tempC = climateTempC; humidity = climateHumidity; return true; }
  if (gaugeClimate && fresh()) { tempC = gaugeTempC; humidity = gaugeHumidity; return true; }
  return false;
}
// The reading with the correction from the flasher page. The humidity is
// moved with it (Magnus formula): the same air is drier when it is warmer.
bool climateNow(float& tempC, float& humidity) {
  if (!climateRaw(tempC, humidity)) return false;
  if (tempFix != 0) {
    float fixed = tempC + tempFix;
    float was = expf(17.62f * tempC / (243.12f + tempC));
    float is = expf(17.62f * fixed / (243.12f + fixed));
    humidity = humidity * was / is;
    if (humidity < 0) humidity = 0;
    if (humidity > 100) humidity = 100;
    tempC = fixed;
  }
  return true;
}
String tempText(float tempC) {
  return useFahrenheit ? String(tempC * 9.0f / 5.0f + 32.0f, 0) : String(tempC, 1);
}

// "21.5\u00B0C  45%", or "" when there is no reading.
String climateText() {
  float t, h;
  if (!climateNow(t, h)) return "";
  return tempText(t) + "\u00B0" + (useFahrenheit ? "F" : "C") + "  " + String(h, 0) + "%";
}

// Angle on the dial (degrees, 180 = left end, 360 = right end) for a point
// "frac" of the way along the scale (0 = no vacuum, 1 = 30 inHg).
float dialDeg(float frac) { return dialReverse ? 360.0f - frac * 180.0f : 180.0f + frac * 180.0f; }

float fracOf(float v) {
  float f = -v / 30.0;
  if (f < 0) f = 0;
  if (f > 1) f = 1;
  return f;
}

String numberText(Zone z) {
  if (z == Z_OFF) return "--.-";
  char buf[12];
  snprintf(buf, sizeof(buf), "%.1f", inHg);
  return String(buf);
}

// Smooth text from VacFont.h. Edges are blended between fg and bg.
// cx, cy is the middle of the text. scale 1.0 = the size stored in the font.
void smoothText(const VacFont& f, const String& text, int cx, int cy, float scale, uint16_t fg, uint16_t bg, bool leftAligned = false) {
  static uint8_t* work = nullptr;
  if (!work) {
    uint32_t a = vacWorkSize(VAC_BIG), b = vacWorkSize(VAC_MED);
    work = (uint8_t*)ps_malloc(a > b ? a : b);
    if (!work) return;
  }
  // 16 colour steps from bg to fg
  uint16_t lut[16];
  int r0 = (bg >> 11) & 31, g0 = (bg >> 5) & 63, b0 = bg & 31;
  int r1 = (fg >> 11) & 31, g1 = (fg >> 5) & 63, b1 = fg & 31;
  for (int i = 0; i < 16; i++) {
    lut[i] = (uint16_t)(((r0 + (r1 - r0) * i / 15) << 11) | ((g0 + (g1 - g0) * i / 15) << 5) | (b0 + (b1 - b0) * i / 15));
  }
  float x = leftAligned ? cx : cx - vacTextWidth(f, text.c_str(), scale) / 2;
  float y = cy + f.capHeight * scale / 2;
  canvas.startWrite();
  vacDrawText(f, text.c_str(), x, y, scale, work, [&](int px, int py, uint8_t a) {
    if (px >= 0 && py >= 0 && px < W && py < H) canvas.writePixel(px, py, lut[a]);
  });
  canvas.endWrite();
}

// Large text. zoom 4.0 is the biggest number size (about 210 px tall digits).
void bigText(const String& text, int cx, int cy, float zoom, uint16_t fg, uint16_t bg) {
  bool digitsOnly = true;
  for (unsigned i = 0; i < text.length(); i++) if (!strchr("-.0123456789:", text[i])) digitsOnly = false;
  if (digitsOnly && zoom > 1.6) smoothText(VAC_BIG, text, cx, cy, zoom / 4.0f, fg, bg);
  else smoothText(VAC_MED, text, cx, cy, zoom / 1.25f, fg, bg);
}

// Medium text (px = letter size, 40 or 56), smooth.
void midText(const String& text, int x, int y, int px, uint16_t fg, uint16_t bg, bool leftAligned = false) {
  smoothText(VAC_MED, text, x, y, px / 90.0f, fg, bg, leftAligned);
}

// Temperature and humidity, ending at xRight.
void drawClimate(int xRight, int y, int px, uint16_t fg, uint16_t bg) {
  String text = climateText();
  if (text.length() == 0) return;
  float scale = px / 90.0f;
  int x = xRight - (int)vacTextWidth(VAC_MED, text.c_str(), scale);
  smoothText(VAC_MED, text, x, y, scale, fg, bg, true);
}

void label(const String& text, int x, int y, const lgfx::IFont* font, uint16_t color, textdatum_t datum) {
  canvas.setFont(font);
  canvas.setTextColor(color);
  canvas.setTextDatum(datum);
  canvas.drawString(text, x, y);
}

void drawStatus(Zone z, uint16_t fg) {
  canvas.fillCircle(46, 52, 18, zoneColor(z));
  midText(zoneLabel(z), 80, 54, 40, fg, C_BG, true);
}

String unitText(Zone z) { return z == Z_OFF && lastError.length() ? lastError : String("inHg"); }

// View 1: half-circle dial
void drawDial(Zone z) {
  const int cx = 512, cy = 452, rOut = 410, rIn = 340;
  uint16_t fg = rgb(242, 245, 248), muted = rgb(154, 167, 179);
  canvas.fillSprite(C_BG);

  dialArcs(canvas, cx, cy, rIn, rOut);

  for (int v = 5; v <= 25; v += 5) {
    float a = dialDeg(v / 30.0) * DEG_TO_RAD;
    canvas.drawWideLine(cx + cos(a) * (rIn - 10), cy + sin(a) * (rIn - 10), cx + cos(a) * (rIn - 34), cy + sin(a) * (rIn - 34), 2, muted);
    label(String(v), cx + cos(a) * (rIn - 68), cy + sin(a) * (rIn - 68), &fonts::DejaVu24, muted, middle_center);
  }

  float a = dialDeg(z == Z_OFF ? 0 : fracOf(inHg)) * DEG_TO_RAD;
  float tx = cx + cos(a) * 300, ty = cy + sin(a) * 300;
  float px = -sin(a) * 16, py = cos(a) * 16;
  canvas.fillTriangle(tx, ty, cx + px, cy + py, cx - px, cy - py, fg);
  canvas.fillCircle(cx, cy, 30, fg);

  canvas.fillCircle(34, 36, 14, zoneColor(z));
  label(zoneLabel(z), 60, 38, &fonts::DejaVu24, fg, middle_left);
  drawClimate(W - 28, 40, 34, muted, C_BG);

  bigText(numberText(z), 470, 544, 1.25, fg, C_BG);
  label(unitText(z), 660, 560, &fonts::DejaVu24, muted, middle_left);
}

// View 2: big number
void drawNumber(Zone z) {
  uint16_t fg = rgb(242, 245, 248), muted = rgb(154, 167, 179);
  canvas.fillSprite(C_BG);
  drawStatus(z, fg);
  drawClimate(W - 48, 54, 40, muted, C_BG);
  bigText(numberText(z), W / 2, 290, 3.6, fg, C_BG);
  midText(unitText(z), W / 2, 470, 40, muted, C_BG);
  canvas.fillRoundRect(48, 530, W - 96, 34, 17, zoneColor(z));
}

// View 3: number with a coloured bar
void drawBar(Zone z) {
  uint16_t fg = rgb(242, 245, 248), muted = rgb(154, 167, 179);
  canvas.fillSprite(C_BG);
  drawStatus(z, fg);
  drawClimate(W - 48, 54, 40, muted, C_BG);
  bigText(numberText(z), W / 2, 250, 3.2, fg, C_BG);
  midText(unitText(z), W / 2, 410, 40, muted, C_BG);

  const int x0 = 48, bw = W - 96, y0 = 480, bh = 64;
  int xY = x0 + fracOf(YELLOW_AT) * bw, xG = x0 + fracOf(GREEN_AT) * bw;
  canvas.fillRoundRect(x0, y0, bw, bh, 20, rgb(63, 185, 80));
  canvas.fillRoundRect(x0, y0, xY - x0 + 20, bh, 20, rgb(229, 72, 77));
  canvas.fillRect(xY, y0, xG - xY, bh, rgb(245, 184, 61));
  int xm = x0 + (z == Z_OFF ? 0 : fracOf(inHg)) * bw;
  canvas.fillRoundRect(xm - 12, y0 - 18, 24, bh + 36, 10, C_BG);
  canvas.fillRoundRect(xm - 7, y0 - 14, 14, bh + 28, 7, fg);
}

// View 4: whole screen in the zone colour
void drawBlock(Zone z) {
  uint16_t bg = zoneColor(z);
  uint16_t fg = (z == Z_GREEN || z == Z_YELLOW) ? rgb(11, 20, 16) : rgb(255, 255, 255);
  canvas.fillSprite(bg);
  bigText(zoneLabel(z), W / 2, 86, 1.25, fg, bg);
  bigText(numberText(z), W / 2, 320, 4.0, fg, bg);
  midText(unitText(z), W / 2, 536, 56, fg, bg);
  if (z != Z_OFF) drawClimate(W - 40, 540, 40, fg, bg);
}

// Clock, shown while the vacuum is off
String clockText(bool& known) {
  struct tm t;
  known = getLocalTime(&t, 5);
  if (!known) return "--:--";
  char buf[12];
  if (CLOCK_24H) strftime(buf, sizeof(buf), "%H:%M", &t);
  else { strftime(buf, sizeof(buf), "%I:%M", &t); if (buf[0] == '0') memmove(buf, buf + 1, strlen(buf)); }
  return String(buf);
}

String dateText() {
  struct tm t;
  if (!getLocalTime(&t, 5)) return WiFi.status() == WL_CONNECTED ? "Getting the time..." : "No WiFi";
  char buf[40];
  strftime(buf, sizeof(buf), "%A %e %B", &t);
  return String(buf);
}

void drawClock(Zone z) {
  uint16_t fg = rgb(242, 245, 248), muted = rgb(154, 167, 179);
  canvas.fillSprite(C_BG);
  bool known;
  String t = clockText(known);
  // Temperature and humidity go above the time. Without a sensor the time
  // and date sit a little higher, in the middle.
  bool climate = climateText().length() > 0;
  if (climate) midText(climateText(), W / 2, 62, 60, fg, C_BG);
  bigText(t, W / 2, climate ? 270 : 250, 3.8, fg, C_BG);
  midText(dateText(), W / 2, climate ? 462 : 448, 56, muted, C_BG);

  // Small vacuum line at the bottom
  canvas.fillCircle(46, 548, 12, zoneColor(z));
  String line = z == Z_OFF ? String("Gauge: ") + (lastError.length() ? lastError : String("no signal"))
                           : String("Vacuum off   ") + numberText(z) + " inHg";
  label(line, 72, 550, &fonts::DejaVu24, muted, middle_left);
}

// Redraw only when something on the screen has changed.
// ---------- the same views for an upright screen (600 x 1024) ----------

// Medium text, made smaller when it would not fit the width.
void fitText(const String& text, int cx, int cy, int px, uint16_t fg, uint16_t bg) {
  float w = vacTextWidth(VAC_MED, text.c_str(), px / 90.0f);
  if (w > W - 40) px = (int)(px * (W - 40) / w);
  midText(text, cx, cy, px, fg, bg);
}
// Temperature and humidity in the middle of the line.
void climateCentered(int cy, int px, uint16_t fg, uint16_t bg) {
  String text = climateText();
  if (text.length()) midText(text, W / 2, cy, px, fg, bg);
}
void statusUpright(Zone z, uint16_t fg) {
  canvas.fillCircle(46, 62, 18, zoneColor(z));
  midText(zoneLabel(z), 80, 64, 40, fg, C_BG, true);
}

void drawDialUpright(Zone z) {
  const int cx = W / 2, cy = 430, rOut = 284, rIn = 232;
  uint16_t fg = rgb(242, 245, 248), muted = rgb(154, 167, 179);
  canvas.fillSprite(C_BG);
  statusUpright(z, fg);

  dialArcs(canvas, cx, cy, rIn, rOut);
  for (int v = 5; v <= 25; v += 5) {
    float a = dialDeg(v / 30.0) * DEG_TO_RAD;
    canvas.drawWideLine(cx + cos(a) * (rIn - 8), cy + sin(a) * (rIn - 8), cx + cos(a) * (rIn - 26), cy + sin(a) * (rIn - 26), 2, muted);
    label(String(v), cx + cos(a) * (rIn - 54), cy + sin(a) * (rIn - 54), &fonts::DejaVu24, muted, middle_center);
  }
  float a = dialDeg(z == Z_OFF ? 0 : fracOf(inHg)) * DEG_TO_RAD;
  float tx = cx + cos(a) * 204, ty = cy + sin(a) * 204;
  float px = -sin(a) * 13, py = cos(a) * 13;
  canvas.fillTriangle(tx, ty, cx + px, cy + py, cx - px, cy - py, fg);
  canvas.fillCircle(cx, cy, 24, fg);

  bigText(numberText(z), W / 2, 620, 2.6, fg, C_BG);
  fitText(unitText(z), W / 2, 750, 40, muted, C_BG);
  climateCentered(900, 48, muted, C_BG);
}

void drawNumberUpright(Zone z) {
  uint16_t fg = rgb(242, 245, 248), muted = rgb(154, 167, 179);
  canvas.fillSprite(C_BG);
  statusUpright(z, fg);
  bigText(numberText(z), W / 2, 400, 2.7, fg, C_BG);
  fitText(unitText(z), W / 2, 540, 40, muted, C_BG);
  climateCentered(720, 56, muted, C_BG);
  canvas.fillRoundRect(40, 930, W - 80, 40, 20, zoneColor(z));
}

void drawBarUpright(Zone z) {
  uint16_t fg = rgb(242, 245, 248), muted = rgb(154, 167, 179);
  canvas.fillSprite(C_BG);
  statusUpright(z, fg);
  bigText(numberText(z), W / 2, 360, 2.7, fg, C_BG);
  fitText(unitText(z), W / 2, 500, 40, muted, C_BG);

  const int x0 = 40, bw = W - 80, y0 = 640, bh = 70;
  int xY = x0 + fracOf(YELLOW_AT) * bw, xG = x0 + fracOf(GREEN_AT) * bw;
  canvas.fillRoundRect(x0, y0, bw, bh, 20, rgb(63, 185, 80));
  canvas.fillRoundRect(x0, y0, xY - x0 + 20, bh, 20, rgb(229, 72, 77));
  canvas.fillRect(xY, y0, xG - xY, bh, rgb(245, 184, 61));
  int xm = x0 + (z == Z_OFF ? 0 : fracOf(inHg)) * bw;
  canvas.fillRoundRect(xm - 12, y0 - 18, 24, bh + 36, 10, C_BG);
  canvas.fillRoundRect(xm - 7, y0 - 14, 14, bh + 28, 7, fg);
  climateCentered(880, 56, muted, C_BG);
}

void drawBlockUpright(Zone z) {
  uint16_t bg = zoneColor(z);
  uint16_t fg = (z == Z_GREEN || z == Z_YELLOW) ? rgb(11, 20, 16) : rgb(255, 255, 255);
  canvas.fillSprite(bg);
  fitText(zoneLabel(z), W / 2, 170, 80, fg, bg);
  bigText(numberText(z), W / 2, 470, 2.7, fg, bg);
  fitText(unitText(z), W / 2, 680, 56, fg, bg);
  if (z != Z_OFF) climateCentered(900, 56, fg, bg);
}

void drawClockUpright(Zone z) {
  uint16_t fg = rgb(242, 245, 248), muted = rgb(154, 167, 179);
  canvas.fillSprite(C_BG);
  bool known;
  String t = clockText(known);
  bool climate = climateText().length() > 0;
  climateCentered(200, 72, fg, C_BG);
  bigText(t, W / 2, climate ? 430 : 380, 2.5, fg, C_BG);
  fitText(dateText(), W / 2, climate ? 600 : 550, 48, muted, C_BG);

  canvas.fillCircle(46, 958, 12, zoneColor(z));
  String line = z == Z_OFF ? String("Gauge: ") + (lastError.length() ? lastError : String("no signal"))
                           : String("Vacuum off   ") + numberText(z) + " inHg";
  label(line, 72, 960, &fonts::DejaVu24, muted, middle_left);
}

// ---------- the dust extractor and vacuum pump strip ----------

// The page is drawn whole, then made smaller into this one, with the strip under it.
LGFX_Sprite framed(&lcd);

// Height of the strip at the bottom; 0 when there is nothing to show.
int stripHeight() {
  if (ncHost.length() == 0) return 0;
  String problem = powerProblem();
  if (problem.length()) {
    canvas.setFont(&fonts::DejaVu24);
    return canvas.textWidth(problem) > W - 60 ? 92 : 60;     // two lines when it doesn't fit
  }
  if (!powerSeen || powerCount == 0) return 0;
  return portrait() && powerCount > 1 ? 120 : 64;
}

// One device: a dot, its name, and what it does, with a thin bar for the load.
void drawPowerCell(LGFX_Sprite& c, const PowerDevice& d, int x, int y, int w, int h) {
  uint16_t fg = rgb(242, 245, 248), muted = rgb(154, 167, 179);
  uint16_t green = rgb(63, 185, 80), amber = rgb(245, 184, 61), red = rgb(229, 72, 77), grey = rgb(96, 108, 120);
  uint16_t dot;
  String value;
  if (d.reach == 0)      { dot = red;   value = "no reply"; }
  else if (d.busy)       { dot = amber; value = "..."; }
  else if (d.on == 1)    { dot = d.load == 2 ? red : (d.load == 1 ? amber : green);
                           value = d.hasAmps ? String(d.amps, 1) + " A" : String("On"); }
  else if (d.on == 0)    { dot = grey;  value = "Off"; }
  else                   { dot = grey;  value = "--"; }
  int cy = y + h / 2 - 3;
  c.fillCircle(x + 22, cy, 12, dot);
  c.setTextDatum(middle_left);
  c.setFont(&fonts::DejaVu24);
  c.setTextColor(muted);
  c.drawString(powerName(d.key), x + 46, cy);
  c.setFont(&fonts::FreeSansBold18pt7b);
  c.setTextColor(d.on == 1 && d.load == 2 ? red : (d.on == 1 && d.load == 1 ? amber : fg));
  c.setTextDatum(middle_right);
  c.drawString(value, x + w - 14, cy);
  // The load bar: how much of the relay's limit is used.
  if (d.on == 1 && d.hasAmps && d.hasLimit) {
    float f = d.amps / d.limit;
    if (f > 1) f = 1;
    int bw = w - 60, bx = x + 46, by = y + h - 10;
    c.fillRoundRect(bx, by, bw, 5, 2, rgb(44, 56, 68));
    c.fillRoundRect(bx, by, (int)(bw * f) > 4 ? (int)(bw * f) : 4, 5, 2, dot);
  }
}

// The strip across the bottom: the two devices side by side (above each other
// on an upright screen), or one line when the plugin can't be read.
void drawStrip(LGFX_Sprite& c, int y, int h) {
  uint16_t bg = rgb(28, 38, 48), muted = rgb(154, 167, 179);
  c.fillRect(0, y, W, h, bg);
  c.drawFastHLine(0, y, W, rgb(44, 56, 68));
  String problem = powerProblem();
  if (problem.length()) {
    c.fillCircle(24, y + h / 2, 9, rgb(245, 184, 61));
    c.setFont(&fonts::DejaVu24);
    c.setTextDatum(middle_left);
    c.setTextColor(muted);
    int cut = problem.indexOf(": ");
    if (c.textWidth(problem) > W - 60 && cut > 0) {
      c.drawString(problem.substring(0, cut + 1), 46, y + h / 2 - 16);
      c.drawString(problem.substring(cut + 2), 46, y + h / 2 + 16);
    } else {
      c.drawString(problem, 46, y + h / 2);
    }
    return;
  }
  if (portrait()) {
    int rowH = h / (powerCount > 1 ? 2 : 1);
    for (int i = 0; i < powerCount; i++) {
      if (i > 0) c.drawFastHLine(16, y + i * rowH, W - 32, rgb(44, 56, 68));
      drawPowerCell(c, power[i], 8, y + 1 + i * rowH, W - 16, rowH);
    }
  } else {
    int cellW = (W - 16) / (powerCount > 1 ? 2 : 1);
    for (int i = 0; i < powerCount; i++) {
      if (i > 0) c.drawFastVLine(8 + i * cellW, y + 10, h - 20, rgb(44, 56, 68));
      drawPowerCell(c, power[i], 8 + i * cellW, y + 1, cellW, h - 1);
    }
  }
}

// Turns the picture and makes the drawing area fit the new shape.
// Returns false when there is no memory for it.
bool applyRotation(int r, bool save) {
  r &= 3;
  rotation = r;
  lcd.setRotation(r);
  int w = lcd.width(), h = lcd.height();
  if (w != W || h != H || canvas.getBuffer() == nullptr) {
    canvas.deleteSprite();
    framed.deleteSprite();
    W = w; H = h;
    if (!canvas.createSprite(W, H)) return false;
  }
  lastDrawn = "";
  if (save) prefs.putInt("rot", r);
  return true;
}

void draw(bool force) {
  Zone z = zoneNow();
  bool clock = clockMode();
  bool known;
  String key = String(clock ? "C" : "G") + view + "|" + (int)z + "|" + numberText(z) + "|" + lastError + "|" +
               (clock ? clockText(known) + dateText() : String("")) + "|" + String(GREEN_AT, 1) + String(YELLOW_AT, 1) + "|" + climateText() +
               "|" + powerKey();
  if (!force && key == lastDrawn) return;
  lastDrawn = key;
  if (portrait()) {
    if (clock) drawClockUpright(z);
    else switch (view) {
      case 1:  drawNumberUpright(z); break;
      case 2:  drawBarUpright(z);    break;
      case 3:  drawBlockUpright(z);  break;
      default: drawDialUpright(z);   break;
    }
  }
  else if (clock) drawClock(z);
  else switch (view) {
    case 1:  drawNumber(z); break;
    case 2:  drawBar(z);    break;
    case 3:  drawBlock(z);  break;
    default: drawDial(z);   break;
  }
  // With the strip, the whole page is shown a little smaller above it, so
  // nothing on it is covered; the sides take the page's own background.
  int strip = stripHeight();
  if (strip > 0) {
    if (framed.getBuffer() == nullptr) {
      framed.setColorDepth(16);
      framed.setPsram(true);
      framed.createSprite(W, H);
    }
    if (framed.getBuffer() != nullptr) {
      float zoom = (float)(H - strip) / H;
      framed.fillSprite(canvas.readPixel(1, H - 2));
      canvas.pushRotateZoomWithAA(&framed, W / 2.0f, (H - strip) / 2.0f, 0, zoom, zoom);
      drawStrip(framed, H - strip, strip);
      framed.pushSprite(0, 0);
      return;
    }
    // No memory for the second picture: the strip goes over the bottom of the page.
    drawStrip(canvas, H - strip, strip);
  }
  canvas.pushSprite(0, 0);
}

void message(const char* line1, const String& line2) {
  canvas.fillSprite(C_BG);
  fitText(line1, W / 2, H / 2 - 40, 56, rgb(242, 245, 248), C_BG);
  label(line2, W / 2, H / 2 + 40, &fonts::DejaVu24, rgb(154, 167, 179), middle_center);
  canvas.pushSprite(0, 0);
}

// ---------- settings written by the web flasher ----------
//
// The flasher page writes a small block at the start of the unused data
// partition ("spiffs" or "ffat"):
//   "VDCFG3\0\0"  8 bytes
//   id             4 bytes, a random number, new for every flash
//   6 texts        WiFi name, password, gauge address, ncSender address,
//                  time zone, options ("F" = Fahrenheit, "T-5.5" = temperature correction, "R" = dial with 0 on
//                  the right): 1 length byte + the text
//   checksum       4 bytes, CRC-32 of everything before it
// It is copied into the saved settings once per id.

uint32_t vdCrc32(const uint8_t* data, size_t len) {
  uint32_t crc = 0xFFFFFFFF;
  for (size_t i = 0; i < len; i++) {
    crc ^= data[i];
    for (int b = 0; b < 8; b++) crc = (crc >> 1) ^ (0xEDB88320 & (uint32_t)(-(int32_t)(crc & 1)));
  }
  return ~crc;
}

// Reads the block. Returns false if there is none or it is damaged.
bool vdParseFlashed(const uint8_t* buf, size_t size, uint32_t* id, String* texts) {
  static const uint8_t MAGIC[8] = { 'V', 'D', 'C', 'F', 'G', '3', 0, 0 };
  if (size < 22 || memcmp(buf, MAGIC, 8) != 0) return false;
  size_t pos = 12;
  const size_t maxLen[6] = { 32, 64, 63, 63, 63, 8 };
  for (int f = 0; f < 6; f++) {
    if (pos + 1 > size) return false;
    size_t len = buf[pos++];
    if (len > maxLen[f] || pos + len + 4 > size) return false;
    texts[f] = "";
    for (size_t i = 0; i < len; i++) texts[f] += (char)buf[pos + i];
    pos += len;
  }
  uint32_t want = (uint32_t)buf[pos] | ((uint32_t)buf[pos + 1] << 8) | ((uint32_t)buf[pos + 2] << 16) | ((uint32_t)buf[pos + 3] << 24);
  if (vdCrc32(buf, pos) != want) return false;
  *id = (uint32_t)buf[8] | ((uint32_t)buf[9] << 8) | ((uint32_t)buf[10] << 16) | ((uint32_t)buf[11] << 24);
  return texts[0].length() > 0;
}

void importFlashedSettings() {
  const esp_partition_t* part = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_SPIFFS, NULL);
  if (!part) part = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_FAT, NULL);
  if (!part) return;
  static uint8_t buf[320];
  if (esp_partition_read(part, 0, buf, sizeof(buf)) != ESP_OK) return;
  uint32_t id = 0;
  String texts[6];
  if (!vdParseFlashed(buf, sizeof(buf), &id, texts)) return;
  if (prefs.getBool("cfgset", false) && prefs.getUInt("cfgid", 0) == id) return;   // already taken over
  prefs.putString("ssid", texts[0]);
  prefs.putString("pass", texts[1]);
  prefs.putString("gauge", texts[2]);
  prefs.putString("ncsender", texts[3]);
  prefs.putString("tz", texts[4]);
  prefs.putBool("fahrenheit", texts[5].indexOf('F') >= 0);
  prefs.putBool("dialrev", texts[5].indexOf('R') >= 0);
  int tAt = texts[5].indexOf('T');                 // "T-5.5" = temperature correction
  float fix = tAt >= 0 ? texts[5].substring(tAt + 1).toFloat() : 0;
  prefs.putFloat("tempfix", fix >= -20 && fix <= 20 ? fix : 0);
  prefs.putUInt("cfgid", id);
  prefs.putBool("cfgset", true);
}

// ---------- WiFi ----------

bool waitWifi(unsigned long ms) {
  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < ms) delay(200);
  return WiFi.status() == WL_CONNECTED;
}

// Connects to WiFi. If that fails, it looks at which networks the board can
// see and shows them on the screen, so the reason is clear.
void connectWifi() {
  WiFi.begin(wifiSsid.c_str(), wifiPass.c_str());
  if (waitWifi(15000)) return;

  WiFi.disconnect();
  delay(200);
  int n = WiFi.scanNetworks();
  String want = wifiSsid, wantLow = want; wantLow.toLowerCase();
  String exact = "", similar = "";
  for (int i = 0; i < n; i++) {
    String s = WiFi.SSID(i), low = s; low.toLowerCase();
    if (s == want) exact = s;
    else if (low == wantLow) similar = s;
  }

  // Same name with different capital letters: use the real spelling.
  if (exact == "" && similar != "") {
    Serial.printf("[VacDisplay] WiFi name is really \"%s\"\n", similar.c_str());
    WiFi.begin(similar.c_str(), wifiPass.c_str());
    if (waitWifi(15000)) return;
    exact = similar;
  }

  if (exact != "") wifiProblem = "WiFi password is wrong";
  else if (n <= 0) wifiProblem = "No WiFi networks found";
  else wifiProblem = String("WiFi \"") + want + "\" not found";
  Serial.printf("[VacDisplay] %s\n", wifiProblem.c_str());

  // Show what the board can see for 15 seconds.
  lcd.fillScreen(C_BG);
  lcd.setTextDatum(top_left);
  lcd.setTextColor(TFT_WHITE);
  lcd.setFont(&fonts::DejaVu40);
  lcd.drawString(wifiProblem, 30, 20);
  lcd.setFont(&fonts::DejaVu24);
  lcd.drawString("Networks this board can see (2.4 GHz only):", 30, 90);
  for (int i = 0; i < n && i < 12; i++) {
    lcd.drawString(WiFi.SSID(i) + "   (" + String(WiFi.RSSI(i)) + " dBm)", 60, 135 + i * 36);
  }
  WiFi.scanDelete();
  WiFi.begin(exact != "" ? exact.c_str() : wifiSsid.c_str(), wifiPass.c_str());
  delay(15000);
}

// ---------- setup and loop ----------

// The web server only takes firmware updates (see below).
WebServer server(80);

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

// Shown while new firmware arrives over WiFi.
void otaProgress(int pct) {
  if (pct < 0) { message("Update failed", otaError); return; }
  if (pct != 0 && pct != 100 && pct % 5) return;      // the screen is slow: every 5 %
  message(pct >= 100 ? "Update done" : "Updating firmware", pct >= 100 ? String("Restarting...") : String(pct) + " %   Keep it switched on");
}


void setup() {
  Serial.begin(115200);
  delay(300);
  Serial.println("\n[VacDisplay] starting");
  Serial.printf("[VacDisplay] PSRAM: %u bytes free\n", (unsigned)ESP.getFreePsram());
  boardBegin();
  bool lcdOk = lcd.init();
  Serial.printf("[VacDisplay] screen init: %s\n", lcdOk ? "ok" : "FAILED");
  prefs.begin("vacdisplay", false);
  rotation = prefs.getInt("rot", 0) & 3;
  lcd.setRotation(rotation);
  W = lcd.width(); H = lcd.height();

  lcd.fillScreen(C_BG);
  lcd.setFont(&fonts::DejaVu40);
  lcd.setTextColor(TFT_WHITE);
  lcd.setTextDatum(middle_center);
  lcd.drawString("Vacuum Gauge", W / 2, H / 2 - 30);
  Serial.println("[VacDisplay] start screen drawn");

  canvas.setPsram(true);
  canvas.setColorDepth(16);
  if (!canvas.createSprite(W, H)) {
    Serial.println("[VacDisplay] no memory for the screen buffer - is PSRAM enabled?");
    lcd.setFont(&fonts::DejaVu24);
    lcd.drawString("Not enough memory. In Arduino: Tools > PSRAM > Enabled", W / 2, H / 2 + 40);
    while (true) delay(1000);
  }
  Serial.println("[VacDisplay] screen buffer ready");

  view = prefs.getInt("view", 0);
  if (view < 0 || view >= VIEW_COUNT) view = 0;

  // Settings typed into this file win. Otherwise use what the web flasher saved.
  importFlashedSettings();
  bool typedIn = strcmp(WIFI_SSID, "YOUR_WIFI_NAME") != 0 && WIFI_SSID[0] != 0;
  wifiSsid  = typedIn ? String(WIFI_SSID) : prefs.getString("ssid", "");
  wifiPass  = typedIn ? String(WIFI_PASSWORD) : prefs.getString("pass", "");
  gaugeHost = typedIn ? String(GAUGE_HOST) : prefs.getString("gauge", "");
  if (gaugeHost.length() == 0) gaugeHost = GAUGE_HOST;
  ncHost    = NCSENDER_HOST[0] ? String(NCSENDER_HOST) : prefs.getString("ncsender", "");
  cleanNcHost();
  timeZone  = typedIn ? String(TIME_ZONE) : prefs.getString("tz", "");
  if (timeZone.length() == 0) timeZone = TIME_ZONE;
  useFahrenheit = FAHRENHEIT || (!typedIn && prefs.getBool("fahrenheit", false));
  tempFix = typedIn ? 0 : prefs.getFloat("tempfix", 0);
  dialReverse = DIAL_REVERSED || prefs.getBool("dialrev", false);

  WiFi.mode(WIFI_STA);
  WiFi.setHostname("vac-display");
  WiFi.setSleep(false);
  WiFi.setAutoReconnect(true);
  if (wifiSsid.length() == 0) {
    wifiProblem = "No WiFi set: use the web flasher";
    message("No WiFi set", "Set it with the web flasher");
    delay(4000);
  } else {
    message("Vacuum Gauge", String("Connecting to ") + wifiSsid);
    connectWifi();
  }
  MDNS.begin("vac-display");
  otaBegin();
  server.begin();
  configTzTime(timeZone.c_str(), "pool.ntp.org", "time.nist.gov");
  if (WiFi.status() == WL_CONNECTED) lastError = "Looking for the gauge";
  Serial.printf("[VacDisplay] WiFi: %s  address %s\n", WiFi.status() == WL_CONNECTED ? "connected" : "NOT connected", WiFi.localIP().toString().c_str());
  draw(true);
}

void loop() {
  unsigned long now = millis();
  server.handleClient();
  otaStep();

  // A tap changes the gauge view (not while the clock is showing).
  int32_t tx, ty;
  // Holding a finger on it for 2 seconds turns the picture a quarter turn.
  bool down = lcd.getTouch(&tx, &ty) > 0;
  if (down && !touchWasDown) { touchDownMs = now; touchTurned = false; }
  if (down && !touchTurned && now - touchDownMs >= 2000) {
    touchTurned = true;
    if (!applyRotation(rotation + 1, true)) applyRotation(0, true);
    draw(true);
  }
  if (!down && touchWasDown && !touchTurned && now - touchDownMs >= 30 && now - lastTouchMs > 300) {
    lastTouchMs = now;
    if (!clockMode()) {
      view = (view + 1) % VIEW_COUNT;
      prefs.putInt("view", view);
      draw(true);
    }
  }
  touchWasDown = down;

  if (now - lastPollMs >= POLL_MS) {
    lastPollMs = now;
    pollGauge();
    pollPower(now);
    climateStep();
    draw(false);
  }

  if (lastLevelsMs == 0 || now - lastLevelsMs >= LEVELS_MS) {
    lastLevelsMs = now ? now : 1;
    pollLevels();
  }

  delay(10);
}
