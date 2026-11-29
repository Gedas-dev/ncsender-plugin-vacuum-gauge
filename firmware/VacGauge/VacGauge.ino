/*
 * VacGauge - WiFi vacuum gauge for a CNC vacuum table
 * Board:  M5Stack ATOM Lite (ESP32-PICO-D4)
 * Sensor: M5Stack Tube Pressure Unit (U130), analog, -100..+200 kPa
 *         plugged into the Atom's Grove port (signal on G32)
 *
 * Serves the reading on the shop network:
 *   http://vac-gauge.local/             live page
 *   http://vac-gauge.local/api/vacuum   JSON for the ncSender plugin
 *   POST http://vac-gauge.local/api/zero   zero the sensor (pump off, hose open)
 *
 * Reading is in inHg, negative under vacuum (example: -18.4).
 * The LED shows the zone: green / yellow / red. Blue = connecting to WiFi.
 * Blinking white = setup mode (see below).
 *
 * WiFi, three ways:
 *   1. Web flasher: type the WiFi on the flasher page; it is written to the
 *      gauge together with the firmware. Or
 *   2. Type the name and password below and upload from Arduino. Or
 *   3. Leave everything empty. The gauge then starts its own WiFi network
 *      "VacGauge-Setup". Join it with a phone, and a page opens where you
 *      pick your WiFi and type the password.
 * To start over, hold the ATOM's button for 5 seconds: the saved WiFi is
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
#include <esp_partition.h>

#define FW_VERSION "1.4"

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

// ATOM Lite pins
const int PIN_SENSOR = 32;   // Grove white wire (ADC1, works with WiFi on)
const int PIN_LED    = 27;   // built-in RGB LED
const int PIN_BUTTON = 39;   // the button under the LED (pressed = LOW)
const int LED_LEVEL  = 24;   // 0-255, the LED is very bright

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
bool haveSample = false;
unsigned long lastSampleMs = 0;
unsigned long lastLedMs = 0;
unsigned long wifiDownSince = 0;
bool staticIpDone = false;

void setLed(uint8_t r, uint8_t g, uint8_t b) {
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  rgbLedWrite(PIN_LED, r, g, b);
#else
  neopixelWrite(PIN_LED, r, g, b);
#endif
}

float readVolts() {
  uint32_t mv = 0;
  for (int i = 0; i < 16; i++) mv += analogReadMilliVolts(PIN_SENSOR);
  return (mv / 16.0) / 1000.0;
}

void sampleSensor() {
  float volts = readVolts();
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

// The sensor sends about 1.1 V at atmosphere. Far below 0.05 V means it is unplugged.
bool sensorPresent() { return haveSample && filteredVolts > 0.05; }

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

void handleVacuum() {
  addCors();
  if (!sensorPresent()) {
    server.send(503, "application/json", "{\"error\":\"sensor not connected\"}");
    return;
  }
  // "ip" lets the ncSender plugin talk to the gauge by address, so it does not
  // depend on the .local name being looked up again every few minutes.
  char buf[280];
  snprintf(buf, sizeof(buf),
    "{\"inHg\":%.2f,\"kPa\":%.2f,\"volts\":%.3f,\"zeroOffsetKpa\":%.2f,\"rssi\":%d,\"uptimeSec\":%lu,\"name\":\"%s\",\"ip\":\"%s\",\"fw\":\"" FW_VERSION "\"}",
    currentInHg(), currentKpa(), filteredVolts, zeroOffsetKpa, (int)WiFi.RSSI(), millis() / 1000UL, HOSTNAME,
    WiFi.localIP().toString().c_str());
  server.send(200, "application/json", buf);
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
</head><body><div id="v">--.-</div><div id="u">inHg</div><div id="s"></div>
<button onclick="z()">Zero (pump off, hose open)</button>
<script>
async function t(){try{const r=await fetch('/api/vacuum');const j=await r.json();
if(!r.ok)throw new Error(j.error);v.textContent=j.inHg.toFixed(1);s.textContent=j.kPa.toFixed(1)+' kPa'}
catch(e){v.textContent='--.-';s.textContent=e.message||'no reading'}}
async function z(){const r=await fetch('/api/zero',{method:'POST'});const j=await r.json();alert(j.ok?'Zeroed':j.error)}
setInterval(t,500);t();
</script></body></html>)HTML";

// ---------------- WiFi settings written by the web flasher ----------------
//
// The flasher page writes a small block at the start of the unused "spiffs"
// data partition:
//   "VGCFG1\0\0"  8 bytes
//   id             4 bytes, a random number, new for every flash
//   3 texts        WiFi name, password, fixed address: 1 length byte + the text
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
bool vgParseFlashed(const uint8_t* buf, size_t size, uint32_t* id, String* ssid, String* pass, String* ip) {
  static const uint8_t MAGIC[8] = { 'V', 'G', 'C', 'F', 'G', '1', 0, 0 };
  if (size < 19 || memcmp(buf, MAGIC, 8) != 0) return false;
  size_t pos = 12;
  String* out[3] = { ssid, pass, ip };
  const size_t maxLen[3] = { 32, 64, 15 };
  for (int f = 0; f < 3; f++) {
    if (pos + 1 > size) return false;
    size_t len = buf[pos++];
    if (len > maxLen[f] || pos + len + 4 > size) return false;
    *out[f] = "";
    for (size_t i = 0; i < len; i++) *out[f] += (char)buf[pos + i];
    pos += len;
  }
  uint32_t want = (uint32_t)buf[pos] | ((uint32_t)buf[pos + 1] << 8) | ((uint32_t)buf[pos + 2] << 16) | ((uint32_t)buf[pos + 3] << 24);
  if (vgCrc32(buf, pos) != want) return false;
  *id = (uint32_t)buf[8] | ((uint32_t)buf[9] << 8) | ((uint32_t)buf[10] << 16) | ((uint32_t)buf[11] << 24);
  return ssid->length() > 0;
}

// Copies new settings from the flasher into the saved settings.
void importFlashedSettings() {
  const esp_partition_t* part = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_SPIFFS, NULL);
  if (!part) return;
  static uint8_t buf[160];
  if (esp_partition_read(part, 0, buf, sizeof(buf)) != ESP_OK) return;
  uint32_t id = 0;
  String ssid, pass, ip;
  if (!vgParseFlashed(buf, sizeof(buf), &id, &ssid, &pass, &ip)) return;
  if (prefs.getBool("cfgset", false) && prefs.getUInt("cfgid", 0) == id) return;   // already taken over
  prefs.putString("ssid", ssid);
  prefs.putString("pass", pass);
  prefs.putString("ip", ip);
  prefs.putUInt("cfgid", id);
  prefs.putBool("cfgset", true);
  Serial.printf("WiFi settings from the flasher saved (network \"%s\").\n", ssid.c_str());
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
  if (setupMode && WiFi.status() != WL_CONNECTED) {
    bool on = (millis() / 400) % 2;
    uint8_t w = on ? LED_LEVEL : 0;
    setLed(w, w, w);                              // blinking white: setup mode
    return;
  }
  if (WiFi.status() != WL_CONNECTED) {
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

void setup() {
  Serial.begin(115200);
  setLed(0, 0, LED_LEVEL);

  analogSetPinAttenuation(PIN_SENSOR, ADC_11db);   // full 0-3.1 V range

  prefs.begin("vacgauge", false);
  zeroOffsetKpa = prefs.getFloat("zero", 0.0);

  pinMode(PIN_BUTTON, INPUT);
  bootMs = millis();

  importFlashedSettings();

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
    sampleSensor();
  }

  if (now - lastLedMs >= 200) {
    lastLedMs = now;
    updateLed();
  }

  if (restartAt && now >= restartAt) ESP.restart();

  // Button held for 5 seconds: forget the saved WiFi and start setup mode.
  if (digitalRead(PIN_BUTTON) == LOW) {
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
