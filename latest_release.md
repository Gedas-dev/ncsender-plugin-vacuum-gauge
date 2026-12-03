## What's Changed

### New Features
- Firmware update over WiFi: the gauge and the shop displays can now update their firmware over WiFi. Press Update under Firmware in the plugin window, or open the board's address with /update in a browser, for example http://192.168.1.50/update. Flash once with USB first (gauge 1.10, CoreS3 display 1.14, Waveshare display 1.9).
- Firmware list: the plugin window shows the firmware of the gauge and of each display, and the newest version.

### Improvements
- Safe updates: an update is refused while a job is running or paused. The board checks the new firmware before it starts it, and keeps the old one if anything goes wrong. Settings are kept.

![The Vacuum Gauge window in version 1.8.0-beta.1](https://raw.githubusercontent.com/Gedas-dev/ncsender-plugin-vacuum-gauge/v1.8.0-beta.1/docs/window-animation.gif)
