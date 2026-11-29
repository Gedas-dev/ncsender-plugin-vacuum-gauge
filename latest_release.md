## What's Changed

### ✨ New
- **Pin = vacuum check on. Unpin = off.** The vacuum check now only runs while the mini gauge is pinned. Unpin it when you use another clamping method, and jobs run with no warning, hold or stop from the plugin. Pin it again to turn the check back on
- The Vacuum Gauge window says when the check is off because the gauge is not pinned

### ⚡ Gauge firmware 1.3
- **Web flasher:** put the firmware on the ATOM Lite from your browser, no Arduino needed: https://gedas-dev.github.io/ncsender-plugin-vacuum-gauge/
- **WiFi setup from a phone:** a new gauge starts its own network `VacGauge-Setup` with a page to choose your WiFi and an optional fixed address. Hold the button 5 seconds to start over

### ℹ️ Notes
- This needs the floating panel (ncSender Pro 2.0.317 or newer). On other versions, set "If the vacuum drops" to Off to run without the check
- If you used the check with the mini gauge unpinned, pin it now, or the check stays off

### 📦 Install
Download `community.vacuum-gauge_v1.5.0.zip` below. In ncSender open Plugins → Install from a ZIP file. Do not unzip it.
