/*
 * VacDisplay - WiFi display for the Vacuum Gauge
 * Board:  M5Stack CoreS3 Lite (also CoreS3 / CoreS3 SE), 320 x 240 touch screen
 *
 * Shows the vacuum-table reading from the VacGauge (M5Stack ATOM Lite) on the
 * CoreS3 screen. It reads the gauge over WiFi, so it can sit anywhere in the
 * shop and does not need ncSender to be running.
 *
 *   Tap the screen to change the view: Dial, Number, Bar, Colour block.
 *   Every view fills the whole screen. The choice is remembered.
 *
 *   The battery level is shown small in the top right corner of every page.
 *
 *   Dust extractor and vacuum pump: with the ncSender address set and the
 *   "Shelly Dust & Vacuum" plugin (0.7.3 or newer) in ncSender, a strip at the
 *   bottom of every page shows whether each one runs, and its amps when its
 *   Shelly measures them. When it can't get them, the strip says why (no
 *   reply from ncSender, plugin too old, ...). Without that plugin the strip
 *   says so for the first two minutes after start-up, then goes away.
 *
 *   When the vacuum is off the screen shows a clock, with the temperature
 *   and humidity if a sensor is fitted. The gauge comes back as soon as the
 *   vacuum rises.
 *
 *   The picture follows the way you hold or mount the display: it turns by
 *   itself when the board has a tilt sensor (CoreS3, CoreS3 Lite). On any
 *   board, hold a finger on the screen for 2 seconds to turn it a quarter.
 *
 * Temperature and humidity (optional): *
 * Updates over WiFi: after the first USB flash, the Vacuum Gauge plugin in
 * ncSender can send new firmware to this display (POST /api/update).
 plug an M5Stack ENV III or ENV IV
 * unit (or an SHT30, SHT40 or AHT20 sensor) into the red Port A. Or plug the
 * sensor into the gauge instead: the display then shows the values the
 * gauge sends.
 *
 * Settings (WiFi and the gauge's address), two ways:
 *   1. Web flasher: type them on the flasher page; they are written to the
 *      display together with the firmware. Or
 *   2. Type them below and upload from Arduino.
 *
 * Arduino IDE:
 *   Boards Manager  -> "esp32 by Espressif Systems"
 *   Library Manager -> "M5Unified" (this also installs "M5GFX", 0.2.27 or newer)
 *   Tools -> Board  -> "M5CoreS3"
 *   Tools -> PSRAM  -> "OPI PSRAM" (if the menu is shown)
 */

#include <M5Unified.h>
#include <WiFi.h>
#include <HTTPClient.h>
#include <WebServer.h>
#include <ESPmDNS.h>
#include <Preferences.h>
#include <esp_partition.h>
#include <time.h>

#define FW_VERSION "1.15"
#define OTA_KIND "cores3"

enum Zone { Z_GREEN, Z_YELLOW, Z_RED, Z_OFF };

// ---------------- settings you change ----------------
// Leave the WiFi lines as they are when you use the web flasher.
const char* WIFI_SSID     = "YOUR_WIFI_NAME";
const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";

// The gauge: its IP address (best, for example "192.168.1.50") or its name.
const char* GAUGE_HOST    = "vac-gauge.local";

// Colours: green at this vacuum or stronger, red when weaker than the second.
float GREEN_AT  = -15.0;   // inHg
float YELLOW_AT = -8.0;    // inHg

// Optional. Put the ncSender PC's IP address here (for example "192.168.1.20";
// "http://" and ":8090" are fine too, they are taken off)
// and the display uses the same green and red levels as the ncSender plugin.
// Leave it empty to use the two numbers above.
const char* NCSENDER_HOST = "";
const int   NCSENDER_PORT = 8090;

const int   BRIGHTNESS    = 170;   // 0-255
const bool  FAHRENHEIT    = false; // temperature in Fahrenheit instead of Celsius
// Dial with 0 on the right, like a mechanical vacuum gauge.
const bool  DIAL_REVERSED = false;

// Clock. The vacuum counts as "off" when it is weaker than PUMP_OFF_AT for
// CLOCK_AFTER_SEC seconds.
const float PUMP_OFF_AT     = -2.0;   // inHg
const int   CLOCK_AFTER_SEC = 10;
const bool  CLOCK_24H       = true;
// Time zone. This one is the United Kingdom, with summer time.
// Others: https://github.com/nayarsystems/posix_tz_db/blob/master/zones.csv
const char* TIME_ZONE       = "GMT0BST,M3.5.0/1,M10.5.0";
// ------------------------------------------------------

int W = 320, H = 240;            // size of the picture; swapped when the screen stands upright
const unsigned long POLL_MS = 500, STALE_MS = 3000, LEVELS_MS = 30000;

M5Canvas canvas(&M5.Display);
Preferences prefs;

IPAddress gaugeIp;                 // resolved address of the gauge
bool gaugeIpKnown = false;
int failsInARow = 0;
float inHg = 0;
bool haveReading = false;
unsigned long lastOkMs = 0, lastPollMs = 0, lastLevelsMs = 0, lastDrawMs = 0;
String lastError = "Connecting to WiFi";

// Settings in use: from the lines above, or saved by the web flasher.
String wifiSsid, wifiPass, gaugeHost, ncHost, timeZone;
int ncPort = NCSENDER_PORT;
unsigned long pumpOffSince = 0;    // when the vacuum went off; 0 = it is on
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
const int SCREEN_COUNT = 4;

// Dust extractor and vacuum pump, read from the "Shelly Dust & Vacuum" plugin
// in ncSender. Two at most: the first two with an address, in the plugin's order.
struct PowerDevice {
  char key[8];
  int on;            // 1 on, 0 off, -1 not known
  int reach;         // 1 answers, 0 doesn't, -1 not asked yet
  bool busy;         // a switch is on its way
  bool hasAmps, hasLimit;
  float amps, limit;
  int load;          // 0 ok or not known, 1 close to the limit, 2 over it
};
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
int screenStyle = 0;               // 0 dial, 1 number, 2 bar, 3 colour block

// Which way up the picture is: 0 normal, 1 a quarter turn clockwise,
// 2 upside down, 3 a quarter turn the other way.
int rotation = 0;
int heldTilt = -1;                 // tilt at the last manual turn; -1 = follow the tilt sensor
int tiltCandidate = -1;
unsigned long tiltSince = 0, lastTiltMs = 0;
bool portrait() { return H > W; }


uint16_t rgb(uint8_t r, uint8_t g, uint8_t b) { return canvas.color565(r, g, b); }

Zone zoneNow() {
  if (!haveReading || millis() - lastOkMs > STALE_MS) return Z_OFF;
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

// ---------- reading the gauge ----------

// Find "key": <number> in a small JSON text. Returns false if it is not there.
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

// This display's own id (from its network address), sent with every request.
String displayId() {
  String mac = WiFi.macAddress();
  mac.replace(":", "");
  return mac;
}

// A typed IP address is used as it is. A name ending in .local is looked up
// once and remembered, and looked up again only after several failures.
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
  if (wifiSsid.length() == 0) { lastError = "No WiFi set: use the web flasher"; return; }
  if (WiFi.status() != WL_CONNECTED) { lastError = "No WiFi"; return; }
  if (!gaugeIpKnown && !resolveGauge()) { lastError = String("Cannot find ") + gaugeHost; return; }

  HTTPClient http;
  http.setConnectTimeout(1200);
  http.setTimeout(1500);
  http.setReuse(false);
  String url = String("http://") + gaugeIp.toString() + "/api/vacuum?display=" + displayId() + "&kind=" OTA_KIND "&fw=" FW_VERSION;
  bool ok = false;
  if (http.begin(url)) {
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
        if (v > PUMP_OFF_AT) { if (pumpOffSince == 0) pumpOffSince = millis() ? millis() : 1; }
        else pumpOffSince = 0;
        lastError = "";
        ok = true;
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
  else if (++failsInARow >= 6) { failsInARow = 0; gaugeIpKnown = false; }   // look the gauge up again
}

// Optional: use the ncSender plugin's green and red levels.
void pollLevels() {
  if (ncHost.length() == 0 || WiFi.status() != WL_CONNECTED) return;
  HTTPClient http;
  http.setConnectTimeout(1200);
  http.setTimeout(1500);
  String url = String("http://") + ncHost + ":" + ncPort + "/api/plugins/community.vacuum-gauge/settings";
  if (http.begin(url)) {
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

// Height of the strip at the bottom; 0 when there is nothing to show.
int stripHeight() {
  if (ncHost.length() == 0) return 0;
  String problem = powerProblem();
  if (problem.length()) {
    canvas.setFont(&fonts::Font2);
    return canvas.textWidth(problem) > W - 28 ? 44 : 32;     // two lines when it doesn't fit
  }
  if (!powerSeen || powerCount == 0) return 0;
  return portrait() && powerCount > 1 ? 56 : 32;
}

const char* powerName(const char* key) {
  if (!strcmp(key, "dust")) return "Dust";
  if (!strcmp(key, "pump")) return "Pump";
  if (!strcmp(key, "mist")) return "Mist";
  if (!strcmp(key, "air"))  return "Air";
  return key;
}

// One device: a dot, its name, and what it does, with a thin bar for the load.
void drawPowerCell(const PowerDevice& d, int x, int y, int w, int h) {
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
  int cy = y + h / 2 - 1;
  canvas.fillCircle(x + 10, cy, 6, dot);
  canvas.setTextDatum(middle_left);
  canvas.setFont(&fonts::FreeSans9pt7b);
  canvas.setTextColor(muted);
  const char* name = powerName(d.key);
  canvas.drawString(name, x + 22, cy);
  canvas.setFont(&fonts::FreeSansBold9pt7b);
  canvas.setTextColor(d.on == 1 && d.load == 2 ? red : (d.on == 1 && d.load == 1 ? amber : fg));
  canvas.setTextDatum(middle_right);
  canvas.drawString(value, x + w - 6, cy);
  // The load bar: how much of the relay's limit is used.
  if (d.on == 1 && d.hasAmps && d.hasLimit) {
    float f = d.amps / d.limit;
    if (f > 1) f = 1;
    int bw = w - 28, bx = x + 22, by = y + h - 5;
    canvas.fillRoundRect(bx, by, bw, 3, 1, rgb(44, 56, 68));
    canvas.fillRoundRect(bx, by, (int)(bw * f) > 2 ? (int)(bw * f) : 2, 3, 1, dot);
  }
}

// The strip across the bottom: the two devices side by side (above each other
// on an upright screen), or one line when the plugin can't be read.
void drawStrip(int y, int h) {
  uint16_t bg = rgb(28, 38, 48), muted = rgb(154, 167, 179);
  canvas.fillRect(0, y, W, h, bg);
  canvas.drawFastHLine(0, y, W, rgb(44, 56, 68));
  String problem = powerProblem();
  if (problem.length()) {
    canvas.fillCircle(10, y + h / 2, 5, rgb(245, 184, 61));
    canvas.setFont(&fonts::Font2);
    canvas.setTextDatum(middle_left);
    canvas.setTextColor(muted);
    int cut = problem.indexOf(": ");
    if (canvas.textWidth(problem) > W - 28 && cut > 0) {
      canvas.drawString(problem.substring(0, cut + 1), 22, y + h / 2 - 9);
      canvas.drawString(problem.substring(cut + 2), 22, y + h / 2 + 9);
    } else {
      canvas.drawString(problem, 22, y + h / 2);
    }
    return;
  }
  if (portrait()) {
    int rowH = h / (powerCount > 1 ? 2 : 1);
    for (int i = 0; i < powerCount; i++) drawPowerCell(power[i], 4, y + 1 + i * rowH, W - 8, rowH);
  } else {
    int cellW = (W - 8) / (powerCount > 1 ? 2 : 1);
    for (int i = 0; i < powerCount; i++) {
      if (i > 0) canvas.drawFastVLine(4 + i * cellW, y + 6, h - 12, rgb(44, 56, 68));
      drawPowerCell(power[i], 4 + i * cellW, y + 1, cellW, h - 1);
    }
  }
}

// A height on the full-size page, moved to fit above the strip.
int sy(int v) { return v * H / (portrait() ? 320 : 240); }

// ---------- drawing ----------

bool fresh() { return haveReading && millis() - lastOkMs <= STALE_MS; }

// The clock shows when there is no reading, or the vacuum has been off a while.
bool clockMode() {
  if (!fresh()) return true;
  return pumpOffSince != 0 && millis() - pumpOffSince >= (unsigned long)CLOCK_AFTER_SEC * 1000UL;
}

// The sensor plugs into the red Port A (the external I2C port).
bool climateWrite(uint8_t addr, const uint8_t* data, size_t n) {
  if (!M5.Ex_I2C.start(addr, false, 100000)) { M5.Ex_I2C.stop(); return false; }
  bool ok = M5.Ex_I2C.write(data, n);
  return M5.Ex_I2C.stop() && ok;
}
bool climateRead(uint8_t addr, uint8_t* out, size_t n) {
  if (!M5.Ex_I2C.start(addr, true, 100000)) { M5.Ex_I2C.stop(); return false; }
  bool ok = M5.Ex_I2C.read(out, n, true);
  return M5.Ex_I2C.stop() && ok;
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

// Draws "21.5 C  45%" (with a degree ring) ending at xRight. Nothing when
// there is no reading.
// centred = false: the text ends at x. centred = true: x is its middle.
void drawClimateAt(int x, int y, uint16_t color, const lgfx::IFont* font, bool centred) {
  float t, h;
  if (!climateNow(t, h)) return;
  String temp = tempText(t);
  String rest = String(useFahrenheit ? "F" : "C") + "  " + String(h, 0) + "%";
  canvas.setFont(font);
  canvas.setTextColor(color);
  canvas.setTextDatum(middle_left);
  int ring = canvas.fontHeight() / 9;                        // size of the degree sign
  int gap = ring * 2 + 4;
  int wRest = canvas.textWidth(rest), wTemp = canvas.textWidth(temp);
  int total = wTemp + gap + wRest;
  int x0 = centred ? x - total / 2 : x - total;
  canvas.drawString(temp, x0, y);
  for (int i = 0; i < (ring > 2 ? 2 : 1); i++) canvas.drawCircle(x0 + wTemp + ring + 2, y - canvas.fontHeight() / 4, ring - i, color);
  canvas.drawString(rest, x0 + wTemp + gap, y);
}
void drawClimate(int xRight, int y, uint16_t color) {
  drawClimateAt(xRight, y, color, &fonts::FreeSans9pt7b, false);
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

// Shared pieces. Every screen fills the whole 320 x 240 display.

// ---------- battery ----------

int batteryLevel = -1;             // 0..100, or -1 when the board has no battery
bool batteryCharging = false;
unsigned long batteryNextMs = 0;

// Reads the battery every 5 seconds.
void batteryStep() {
  unsigned long now = millis();
  if ((long)(now - batteryNextMs) < 0) return;
  batteryNextMs = now + 5000;
  int level = M5.Power.getBatteryLevel();
  batteryLevel = (level >= 0 && level <= 100) ? level : -1;
  batteryCharging = batteryLevel >= 0 && M5.Power.isCharging();
}

// Where text in the top right corner must end, so it stays clear of the battery.
int topRightEdge() { return batteryLevel >= 0 ? W - 68 : W - 6; }

// Small battery with its percentage, in the top right corner of every page.
// Red when it is nearly empty; a "+" when it is charging.
void drawBattery(uint16_t color, uint16_t bg) {
  if (batteryLevel < 0) return;
  const int bw = 22, bh = 11, x = W - 6 - bw - 2, y = 7;
  uint16_t fill = batteryLevel <= 15 && !batteryCharging ? rgb(229, 72, 77) : color;
  canvas.drawRoundRect(x, y, bw, bh, 2, color);
  canvas.fillRect(x + bw, y + 3, 2, bh - 6, color);                       // the tip
  int inner = (bw - 4) * batteryLevel / 100;
  if (inner < 2 && batteryLevel > 0) inner = 2;
  canvas.fillRect(x + 2, y + 2, inner, bh - 4, fill);
  canvas.setFont(&fonts::Font2);
  canvas.setTextDatum(middle_right);
  canvas.setTextColor(color);
  canvas.drawString(String(batteryCharging ? "+" : "") + String(batteryLevel) + "%", x - 4, y + bh / 2 + 1);
}

void drawStatus(Zone z, uint16_t fg) {
  canvas.fillCircle(18, 20, 8, zoneColor(z));
  canvas.setFont(&fonts::FreeSansBold12pt7b);
  canvas.setTextDatum(middle_left);
  canvas.setTextColor(fg);
  canvas.drawString(zoneLabel(z), 34, 21);
}

void drawUnit(Zone z, int x, int y, uint16_t color) {
  canvas.setFont(&fonts::FreeSansBold9pt7b);
  canvas.setTextDatum(middle_center);
  canvas.setTextColor(color);
  canvas.drawString(z == Z_OFF && lastError.length() ? lastError : String("inHg"), x, y);
}

// Screen 1: half-circle dial across the full width.
void drawDial(Zone z) {
  const int cx = 160, cy = H - 62, rOut = cy - 26, rIn = rOut - 26;
  uint16_t bg = rgb(18, 26, 34), fg = rgb(242, 245, 248), muted = rgb(154, 167, 179);
  canvas.fillScreen(bg);

  // Scale: 180 degrees, left (0 inHg) to right (30 inHg).
  dialArcs(canvas, cx, cy, rIn, rOut);

  canvas.setFont(&fonts::FreeSans9pt7b);
  canvas.setTextDatum(middle_center);
  canvas.setTextColor(muted);
  for (int v = 5; v <= 25; v += 5) {
    float a = dialDeg(v / 30.0) * DEG_TO_RAD;
    canvas.drawLine(cx + cos(a) * (rIn - 4), cy + sin(a) * (rIn - 4), cx + cos(a) * (rIn - 13), cy + sin(a) * (rIn - 13), muted);
    canvas.drawString(String(v), cx + cos(a) * (rIn - 28), cy + sin(a) * (rIn - 28));
  }

  // Needle
  float a = dialDeg(z == Z_OFF ? 0 : fracOf(inHg)) * DEG_TO_RAD;
  float needle = rOut * 112.0f / 152.0f;
  float tx = cx + cos(a) * needle, ty = cy + sin(a) * needle;
  float px = -sin(a) * 7, py = cos(a) * 7;
  canvas.fillTriangle(tx, ty, cx + px, cy + py, cx - px, cy - py, fg);
  canvas.fillCircle(cx, cy, 12, fg);

  // Status in the corner, number under the dial
  canvas.fillCircle(12, 12, 6, zoneColor(z));
  canvas.setFont(&fonts::FreeSansBold9pt7b);
  canvas.setTextDatum(middle_left);
  canvas.setTextColor(fg);
  canvas.drawString(zoneLabel(z), 24, 13);

  canvas.setFont(&fonts::FreeSansBold24pt7b);
  canvas.setTextDatum(middle_right);
  canvas.drawString(numberText(z), 218, H - 24);
  canvas.setFont(&fonts::FreeSansBold9pt7b);
  canvas.setTextDatum(middle_left);
  canvas.setTextColor(muted);
  canvas.drawString(z == Z_OFF ? "" : "inHg", 226, H - 18);
  if (z == Z_OFF && lastError.length()) {
    canvas.setFont(&fonts::Font2);
    canvas.setTextDatum(middle_right);
    canvas.drawString(lastError, topRightEdge(), 13);
  } else {
    drawClimate(topRightEdge(), 13, muted);
  }
}

// Screen 2: big number on a dark background.
void drawNumber(Zone z) {
  uint16_t bg = rgb(18, 26, 34), fg = rgb(242, 245, 248), muted = rgb(154, 167, 179);
  canvas.fillScreen(bg);
  drawStatus(z, fg);
  if (batteryLevel >= 0) drawClimate(W - 6, 36, muted); else drawClimate(W - 6, 13, muted);
  canvas.setFont(&fonts::Font8);
  canvas.setTextDatum(middle_center);
  canvas.setTextColor(fg);
  canvas.drawString(numberText(z), W / 2, sy(118));
  drawUnit(z, W / 2, sy(186), muted);
  canvas.fillRoundRect(16, sy(212), W - 32, 14, 7, zoneColor(z));
}

// Screen 3: big number with a coloured bar and a marker.
void drawBar(Zone z) {
  uint16_t bg = rgb(18, 26, 34), fg = rgb(242, 245, 248), muted = rgb(154, 167, 179);
  canvas.fillScreen(bg);
  drawStatus(z, fg);
  if (batteryLevel >= 0) drawClimate(W - 6, 36, muted); else drawClimate(W - 6, 13, muted);
  canvas.setFont(&fonts::Font8);
  canvas.setTextDatum(middle_center);
  canvas.setTextColor(fg);
  canvas.drawString(numberText(z), W / 2, sy(104));
  drawUnit(z, W / 2, sy(162), muted);

  const int x0 = 16, bw = W - 32, y0 = sy(192), bh = 26;
  int xY = x0 + fracOf(YELLOW_AT) * bw, xG = x0 + fracOf(GREEN_AT) * bw;
  canvas.fillRoundRect(x0, y0, bw, bh, 8, rgb(63, 185, 80));
  canvas.fillRect(x0 + 8, y0, xG - x0 - 8, bh, rgb(245, 184, 61));
  canvas.fillRoundRect(x0, y0, xY - x0 + 8, bh, 8, rgb(229, 72, 77));
  canvas.fillRect(xY, y0, xG - xY, bh, rgb(245, 184, 61));
  int xm = x0 + (z == Z_OFF ? 0 : fracOf(inHg)) * bw;
  canvas.fillRoundRect(xm - 5, y0 - 8, 10, bh + 16, 4, bg);
  canvas.fillRoundRect(xm - 3, y0 - 6, 6, bh + 12, 3, fg);
}

// Screen 4: the whole screen takes the zone colour.
void drawBlock(Zone z) {
  uint16_t bg = zoneColor(z);
  uint16_t fg = (z == Z_GREEN || z == Z_YELLOW) ? rgb(11, 20, 16) : rgb(255, 255, 255);
  canvas.fillScreen(bg);
  canvas.setTextColor(fg);
  canvas.setTextDatum(middle_center);
  canvas.setFont(&fonts::FreeSansBold18pt7b);
  canvas.drawString(zoneLabel(z), W / 2, 36);
  canvas.setFont(&fonts::Font8);                       // large digits
  canvas.drawString(numberText(z), W / 2, sy(124));
  canvas.setFont(&fonts::FreeSansBold12pt7b);
  canvas.drawString(z == Z_OFF && lastError.length() ? lastError : String("inHg"), W / 2, sy(208));
  if (z != Z_OFF) drawClimate(314, H - 14, fg);
}

// ---------- clock, shown while the vacuum is off ----------

String clockText() {
  struct tm t;
  if (!getLocalTime(&t, 5)) return "--:--";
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

// One page for both shapes: the positions come from the screen's height.
void drawClock(Zone z) {
  uint16_t bg = rgb(18, 26, 34), fg = rgb(242, 245, 248), muted = rgb(154, 167, 179);
  bool up = portrait();
  canvas.fillScreen(bg);

  // Temperature and humidity go above the time. Without a sensor the time
  // and date move up a little to sit in the middle.
  float ct, ch;
  bool climate = climateNow(ct, ch);
  int yClimate = sy(up ? 62 : 40);
  int yTime    = sy(up ? (climate ? 150 : 110) : (climate ? 110 : 80));
  int yDate    = sy(up ? (climate ? 214 : 176) : (climate ? 170 : 144));
  if (!up && H < 240) {               // lying, with the strip under it: keep the time clear of the date
    yTime = climate ? 89 : 72;
    yDate = climate ? 158 : 138;
  }
  drawClimateAt(W / 2, yClimate, fg, &fonts::FreeSansBold18pt7b, true);

  String t = clockText();
  canvas.setTextDatum(middle_center);
  canvas.setTextColor(fg);
  canvas.setFont(&fonts::Font8);
  if (canvas.textWidth(t) > W - 12) canvas.setFont(&fonts::Font7);
  canvas.drawString(t, W / 2, yTime);

  canvas.setFont(up ? &fonts::FreeSansBold9pt7b : &fonts::FreeSansBold12pt7b);
  canvas.setTextColor(muted);
  canvas.drawString(dateText(), W / 2, yDate);

  // Small vacuum line at the bottom
  canvas.fillCircle(14, H - 16, 6, zoneColor(z));
  canvas.setFont(&fonts::Font2);
  canvas.setTextDatum(middle_left);
  canvas.setTextColor(muted);
  String line = z == Z_OFF ? String("Gauge: ") + (lastError.length() ? lastError : String("no signal"))
                           : String("Vacuum off   ") + numberText(z) + " inHg";
  canvas.drawString(line, 28, H - 15);
}

// ---------- the same four views for an upright screen (240 x 320) ----------

// The large number, in the biggest font that fits the width.
void uprightNumber(Zone z, int y, uint16_t color) {
  String text = numberText(z);
  canvas.setTextDatum(middle_center);
  canvas.setTextColor(color);
  canvas.setFont(&fonts::Font8);
  if (canvas.textWidth(text) > W - 12) canvas.setFont(&fonts::FreeSansBold24pt7b);
  canvas.drawString(text, W / 2, y);
}

// The reason for "no signal", wrapped onto two lines when it is long.
void uprightUnit(Zone z, int y, uint16_t color) {
  canvas.setFont(&fonts::FreeSansBold9pt7b);
  canvas.setTextDatum(middle_center);
  canvas.setTextColor(color);
  String text = z == Z_OFF && lastError.length() ? lastError : String("inHg");
  if (canvas.textWidth(text) <= W - 12) { canvas.drawString(text, W / 2, y); return; }
  int cut = text.lastIndexOf(' ', text.length() / 2 + 4);
  if (cut < 0) cut = text.length() / 2;
  canvas.drawString(text.substring(0, cut), W / 2, y - 10);
  canvas.drawString(text.substring(cut + 1), W / 2, y + 10);
}

void drawDialUpright(Zone z) {
  const int cx = W / 2, cy = sy(168), rOut = cy - 38 < 114 ? cy - 38 : 114, rIn = rOut - 20;
  uint16_t bg = rgb(18, 26, 34), fg = rgb(242, 245, 248), muted = rgb(154, 167, 179);
  canvas.fillScreen(bg);
  drawStatus(z, fg);

  dialArcs(canvas, cx, cy, rIn, rOut);
  canvas.setFont(&fonts::Font2);
  canvas.setTextDatum(middle_center);
  canvas.setTextColor(muted);
  for (int v = 5; v <= 25; v += 5) {
    float a = dialDeg(v / 30.0) * DEG_TO_RAD;
    canvas.drawLine(cx + cos(a) * (rIn - 4), cy + sin(a) * (rIn - 4), cx + cos(a) * (rIn - 11), cy + sin(a) * (rIn - 11), muted);
    canvas.drawString(String(v), cx + cos(a) * (rIn - 24), cy + sin(a) * (rIn - 24));
  }
  float a = dialDeg(z == Z_OFF ? 0 : fracOf(inHg)) * DEG_TO_RAD;
  float needle = rOut * 82.0f / 114.0f;
  float tx = cx + cos(a) * needle, ty = cy + sin(a) * needle;
  float px = -sin(a) * 6, py = cos(a) * 6;
  canvas.fillTriangle(tx, ty, cx + px, cy + py, cx - px, cy - py, fg);
  canvas.fillCircle(cx, cy, 10, fg);

  canvas.setFont(&fonts::FreeSansBold24pt7b);
  canvas.setTextDatum(middle_center);
  canvas.setTextColor(fg);
  canvas.drawString(numberText(z), W / 2, sy(222));
  uprightUnit(z, sy(262), muted);
  drawClimate(W - 8, sy(302), muted);
}

void drawNumberUpright(Zone z) {
  uint16_t bg = rgb(18, 26, 34), fg = rgb(242, 245, 248), muted = rgb(154, 167, 179);
  canvas.fillScreen(bg);
  drawStatus(z, fg);
  uprightNumber(z, sy(138), fg);
  uprightUnit(z, sy(206), muted);
  drawClimate(W - 8, sy(256), muted);
  canvas.fillRoundRect(12, sy(288), W - 24, 16, 8, zoneColor(z));
}

void drawBarUpright(Zone z) {
  uint16_t bg = rgb(18, 26, 34), fg = rgb(242, 245, 248), muted = rgb(154, 167, 179);
  canvas.fillScreen(bg);
  drawStatus(z, fg);
  uprightNumber(z, sy(118), fg);
  uprightUnit(z, sy(184), muted);

  const int x0 = 12, bw = W - 24, y0 = sy(222), bh = 28;
  int xY = x0 + fracOf(YELLOW_AT) * bw, xG = x0 + fracOf(GREEN_AT) * bw;
  canvas.fillRoundRect(x0, y0, bw, bh, 8, rgb(63, 185, 80));
  canvas.fillRect(x0 + 8, y0, xG - x0 - 8, bh, rgb(245, 184, 61));
  canvas.fillRoundRect(x0, y0, xY - x0 + 8, bh, 8, rgb(229, 72, 77));
  canvas.fillRect(xY, y0, xG - xY, bh, rgb(245, 184, 61));
  int xm = x0 + (z == Z_OFF ? 0 : fracOf(inHg)) * bw;
  canvas.fillRoundRect(xm - 5, y0 - 8, 10, bh + 16, 4, bg);
  canvas.fillRoundRect(xm - 3, y0 - 6, 6, bh + 12, 3, fg);
  drawClimate(W - 8, sy(296), muted);
}

void drawBlockUpright(Zone z) {
  uint16_t bg = zoneColor(z);
  uint16_t fg = (z == Z_GREEN || z == Z_YELLOW) ? rgb(11, 20, 16) : rgb(255, 255, 255);
  canvas.fillScreen(bg);
  canvas.setTextColor(fg);
  canvas.setTextDatum(middle_center);
  canvas.setFont(&fonts::FreeSansBold18pt7b);
  canvas.drawString(zoneLabel(z), W / 2, sy(52));
  uprightNumber(z, sy(150), fg);
  uprightUnit(z, sy(232), fg);
  if (z != Z_OFF) drawClimate(W - 8, sy(296), fg);
}

void draw() {
  Zone z = zoneNow();
  // The page is drawn a little shorter when the strip is shown under it.
  int strip = stripHeight();
  H -= strip;
  if (clockMode()) drawClock(z);
  else if (portrait()) switch (screenStyle) {
    case 1:  drawNumberUpright(z); break;
    case 2:  drawBarUpright(z);    break;
    case 3:  drawBlockUpright(z);  break;
    default: drawDialUpright(z);   break;
  }
  else switch (screenStyle) {
    case 1:  drawNumber(z); break;
    case 2:  drawBar(z);    break;
    case 3:  drawBlock(z);  break;
    default: drawDial(z);   break;
  }
  H += strip;
  if (strip) drawStrip(H - strip, strip);
  // The battery goes on every page. On the colour block it takes that page's text colour.
  bool block = !clockMode() && screenStyle == 3;
  uint16_t ink = block ? ((z == Z_GREEN || z == Z_YELLOW) ? rgb(11, 20, 16) : rgb(255, 255, 255)) : rgb(154, 167, 179);
  drawBattery(ink, block ? zoneColor(z) : rgb(18, 26, 34));
  canvas.pushSprite(0, 0);
}

// ---------- turning the picture ----------

// Turns the picture and makes the drawing area fit the new shape.
void applyRotation(int r, bool save) {
  r &= 3;
  rotation = r;
  M5.Display.setRotation(r);
  int w = M5.Display.width(), h = M5.Display.height();
  if (w != W || h != H || canvas.getBuffer() == nullptr) {
    canvas.deleteSprite();
    W = w; H = h;
    canvas.createSprite(W, H);
  }
  if (save) prefs.putInt("rot", r);
}

// Which way up the board is held, from the tilt sensor: 0..3 like "rotation",
// or -1 when it lies flat (or has no sensor) and there is nothing to follow.
// If the picture ends up upside down on your board, swap the two signs.
const float TILT_UP_SIGN = 1.0f, TILT_SIDE_SIGN = 1.0f;
int tiltNow() {
  if (!M5.Imu.isEnabled()) return -1;
  float ax, ay, az;
  if (!M5.Imu.getAccel(&ax, &ay, &az)) return -1;
  ax *= TILT_SIDE_SIGN; ay *= TILT_UP_SIGN;
  if (fabsf(ax) < 0.55f && fabsf(ay) < 0.55f) return -1;           // lying flat
  if (fabsf(fabsf(ax) - fabsf(ay)) < 0.25f) return -1;             // on a corner: wait
  if (fabsf(ay) > fabsf(ax)) return ay > 0 ? 0 : 2;
  return ax > 0 ? 1 : 3;
}

// Follows the tilt sensor. A new position must hold for 0.6 s. After a manual
// turn the picture stays until the board is tilted to a different side.
void followTilt(unsigned long now) {
  if (now - lastTiltMs < 150) return;
  lastTiltMs = now;
  int t = tiltNow();
  if (t < 0) { tiltCandidate = -1; return; }
  if (heldTilt >= 0) {
    if (t == heldTilt) return;
    heldTilt = -1;
  }
  if (t == rotation) { tiltCandidate = -1; return; }
  if (t != tiltCandidate) { tiltCandidate = t; tiltSince = now; return; }
  if (now - tiltSince < 600) return;
  tiltCandidate = -1;
  applyRotation(t, true);
  draw();
}

void message(const char* line1, const String& line2) {
  canvas.fillScreen(rgb(18, 26, 34));
  canvas.setTextColor(rgb(242, 245, 248));
  canvas.setTextDatum(middle_center);
  canvas.setFont(&fonts::FreeSansBold12pt7b);
  canvas.drawString(line1, W / 2, H / 2 - 16);
  canvas.setFont(&fonts::FreeSans9pt7b);
  canvas.drawString(line2, W / 2, H / 2 + 18);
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
  auto cfg = M5.config();
  M5.begin(cfg);
  M5.Display.setBrightness(BRIGHTNESS);
  M5.Touch.setHoldThresh(2000);      // a 2 second press turns the picture
  canvas.setPsram(true);
  canvas.setColorDepth(16);

  prefs.begin("vacdisplay", false);
  applyRotation(prefs.getInt("rot", 0), false);
  screenStyle = prefs.getInt("style", 0);
  if (screenStyle < 0 || screenStyle >= SCREEN_COUNT) screenStyle = 0;

  // Settings typed into this file win. Otherwise use what the web flasher saved.
  importFlashedSettings();
  bool typedIn = strcmp(WIFI_SSID, "YOUR_WIFI_NAME") != 0 && WIFI_SSID[0] != 0;
  wifiSsid  = typedIn ? String(WIFI_SSID) : prefs.getString("ssid", "");
  wifiPass  = typedIn ? String(WIFI_PASSWORD) : prefs.getString("pass", "");
  gaugeHost = typedIn ? String(GAUGE_HOST) : prefs.getString("gauge", "");
  if (gaugeHost.length() == 0) gaugeHost = GAUGE_HOST;
  ncHost    = NCSENDER_HOST[0] ? String(NCSENDER_HOST) : prefs.getString("ncsender", "");
  cleanNcHost();
  useFahrenheit = FAHRENHEIT || (!typedIn && prefs.getBool("fahrenheit", false));
  tempFix = typedIn ? 0 : prefs.getFloat("tempfix", 0);
  dialReverse = DIAL_REVERSED || prefs.getBool("dialrev", false);
  timeZone  = typedIn ? String(TIME_ZONE) : prefs.getString("tz", "");
  if (timeZone.length() == 0) timeZone = TIME_ZONE;

  WiFi.mode(WIFI_STA);
  WiFi.setHostname("vac-display");
  WiFi.setSleep(false);
  WiFi.setAutoReconnect(true);
  if (wifiSsid.length() == 0) {
    message("No WiFi set", "Set it with the web flasher");
    delay(4000);
  } else {
    message("Vacuum Gauge", String("Connecting to ") + wifiSsid);
    WiFi.begin(wifiSsid.c_str(), wifiPass.c_str());
    unsigned long start = millis();
    while (WiFi.status() != WL_CONNECTED && millis() - start < 20000) delay(200);
  }
  MDNS.begin("vac-display");
  otaBegin();
  server.begin();
  configTzTime(timeZone.c_str(), "pool.ntp.org", "time.nist.gov");
  if (WiFi.status() == WL_CONNECTED) lastError = "Looking for the gauge";
}

void loop() {
  M5.update();
  server.handleClient();
  otaStep();
  unsigned long now = millis();

  auto touch = M5.Touch.getDetail();
  if (touch.wasHold()) {
    // Long press: a quarter turn. It stays until the board is tilted elsewhere.
    heldTilt = tiltNow();
    applyRotation(rotation + 1, true);
    draw();
  } else if (touch.wasClicked() && !clockMode()) {
    screenStyle = (screenStyle + 1) % SCREEN_COUNT;
    prefs.putInt("style", screenStyle);
    draw();
  }
  followTilt(now);

  if (now - lastPollMs >= POLL_MS) {
    lastPollMs = now;
    pollGauge();
    pollPower(now);
    climateStep();
    batteryStep();
    draw();
    lastDrawMs = millis();
  }

  if (lastLevelsMs == 0 || now - lastLevelsMs >= LEVELS_MS) {
    lastLevelsMs = now ? now : 1;
    pollLevels();
  }

  delay(5);
}
