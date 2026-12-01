## What's Changed

### ✨ New
- **Web flasher:** program the gauge from Chrome or Edge with a USB cable, no Arduino needed: https://gedas-dev.github.io/ncsender-plugin-vacuum-gauge/flasher/
- **WiFi on the flasher page:** type your WiFi name, password and an optional fixed address; they are written to the board with the firmware
- **Shop displays in the flasher:** choose a Shop Display, type the WiFi and the gauge's address, and flash. For the M5Stack CoreS3 Lite, and new: the Waveshare ESP32-S3-Touch-LCD-5B (5 inch), which shows a clock when the pump is off
- **More boards (gauge firmware 1.5):** the flasher identifies the chip and also supports ESP32, ESP32-S2, ESP32-S3, ESP32-C3 and ESP32-C6 boards, with the sensor, light and button pins chosen on the page. The ATOM Lite stays the tested board
- **WiFi setup from a phone:** a gauge without WiFi starts its own network `VacGauge-Setup` with a setup page. Hold the ATOM's button 5 seconds to erase the saved WiFi

### 🌡️ Temperature and humidity
- The shop displays show the workshop temperature and humidity when a sensor is fitted (M5Stack ENV III / ENV IV, SHT30, SHT40 or AHT20)
- Plug it into a display, or into the gauge (ATOM Lite bottom pins G25 and G21) so every display and the gauge's web page show it
- Gauge firmware 1.6, display firmware 1.3 (CoreS3 Lite) and 1.2 (Waveshare 5B). Celsius or Fahrenheit is chosen on the flasher page

### 🔁 From 1.5.0 and 1.4
- **Pin = vacuum check on. Unpin = off.** The check only runs while the mini gauge is pinned. Unpin it when you clamp another way, and jobs run with no warning, hold or stop from the plugin
- **Stop job + raise Z goes to your Safe Z height** set in ncSender. A fixed distance is still available under "Raise Z to"

### ℹ️ Notes
- The plugin code is the same as 1.5.0. This release adds the flasher, the new gauge firmware and updated instructions
- Pin/unpin control of the check needs the floating panel (ncSender Pro 2.0.317 or newer). On other versions, set "If the vacuum drops" to Off to run without the check
- You do not have to update a gauge that already works

### 📦 Install
Download `community.vacuum-gauge_v1.5.1.zip` below. In ncSender open Plugins → Install from a ZIP file. Do not unzip it.
