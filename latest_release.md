## What's Changed

### New Features
- **Firmware updates over WiFi**: after one flash with a USB cable, the gauge and the shop displays update from the plugin window, under Firmware updates. The plugin downloads the new firmware and sends it to the device over your network, so the devices don't need internet. The device checks it before using it and keeps its WiFi and settings. Never while a job runs. This has only been tested in simulation so far: flash each device once with the web flasher (gauge 1.11, CoreS3 display 1.15, Waveshare display 1.10) to start.

### Improvements
- **Replaces 1.8.0-beta.1**: the test version's WiFi update works differently. A device flashed with the beta firmware needs one more flash with USB.

![Firmware updates in the Vacuum Gauge window](https://raw.githubusercontent.com/Gedas-dev/ncsender-plugin-vacuum-gauge/v1.8.0/docs/updates-animation.gif)
