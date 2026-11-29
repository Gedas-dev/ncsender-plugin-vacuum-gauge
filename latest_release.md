## What's Changed

### ✨ New
- **Web flasher for the ATOM Lite:** program the gauge from Chrome or Edge with a USB cable, no Arduino needed: https://gedas-dev.github.io/ncsender-plugin-vacuum-gauge/flasher/
- **WiFi on the flasher page:** type your WiFi name, password and an optional fixed address; they are written to the ATOM with the firmware (gauge firmware 1.4)
- **WiFi setup from a phone:** a gauge without WiFi starts its own network `VacGauge-Setup` with a setup page. Hold the ATOM's button 5 seconds to erase the saved WiFi

### 🔁 From 1.5.0 and 1.4
- **Pin = vacuum check on. Unpin = off.** The check only runs while the mini gauge is pinned. Unpin it when you clamp another way, and jobs run with no warning, hold or stop from the plugin
- **Stop job + raise Z goes to your Safe Z height** set in ncSender. A fixed distance is still available under "Raise Z to"

### ℹ️ Notes
- The plugin code is the same as 1.5.0. This release adds the flasher, the new gauge firmware and updated instructions
- Pin/unpin control of the check needs the floating panel (ncSender Pro 2.0.317 or newer). On other versions, set "If the vacuum drops" to Off to run without the check
- You do not have to update a gauge that already works

### 📦 Install
Download `community.vacuum-gauge_v1.5.1.zip` below. In ncSender open Plugins → Install from a ZIP file. Do not unzip it.
