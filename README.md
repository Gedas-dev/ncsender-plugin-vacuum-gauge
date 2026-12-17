# Vacuum Gauge for ncSender

**Version 1.12.0** · [Download](https://github.com/Gedas-dev/ncsender-plugin-vacuum-gauge/releases/latest) · **[Setup and use guide (PDF)](docs/Vacuum-Gauge-Guide.pdf)** · [Build guide: parts and tubing (PDF)](docs/Vacuum-Gauge-Install-Guide.pdf) · [Web flasher](https://gedas-dev.github.io/ncsender-plugin-vacuum-gauge/flasher/)

A WiFi vacuum gauge for a CNC vacuum table, shown inside [ncSender](https://github.com/siganberg/ncSender).

![The Vacuum Gauge window: the live gauge, starting the pump, the vacuum check stopping a job, a sensor that comes loose, the mini gauge, finding the gauge, and the Devices page with a firmware update](docs/window-animation.gif)

## What it does

- **Shows the vacuum** in a full-screen window and on a small gauge you can pin on ncSender's main screen.
- **Watches the vacuum during a job.** If it drops, it can warn you, pause, or stop the job and raise Z.
- **Starts and stops the vacuum pump**, and shows the dust extractor and pump amps, together with the [Shelly Dust & Vacuum](https://github.com/Gedas-dev/ncsender-plugin-shelly-dust-vacuum) plugin.
- **Shop displays** (optional) show the vacuum anywhere in the shop.
- **Says so when the sensor is loose** or the gauge stops answering, instead of showing an old reading.
- **Looks after the devices:** finds the gauge on the network and updates the gauge and the displays over WiFi.

## What you need

- ncSender 2.0.225 or newer (Pro 2.0.316 or newer).
- An M5Stack ATOM Lite with the M5Stack Tube / Air Pressure Unit (U130), a USB-C cable and 5 V power, and tube to the vacuum line. The [build guide](docs/Vacuum-Gauge-Install-Guide.pdf) has the full parts list.
- Optional display: M5Stack CoreS3 Lite or Waveshare ESP32-S3-Touch-LCD-5B.

## Install

1. Plug the sensor into the ATOM and program it with the [web flasher](https://gedas-dev.github.io/ncsender-plugin-vacuum-gauge/flasher/).
2. In ncSender: **Plugins → Install from a ZIP file**, choose the zip from the [latest release](https://github.com/Gedas-dev/ncsender-plugin-vacuum-gauge/releases/latest). Do not unzip it.
3. Open **Tools → Vacuum Gauge** and follow the **[guide (PDF)](docs/Vacuum-Gauge-Guide.pdf)**: find the gauge, zero the sensor, set your levels.

## Safety

This is an operator aid, not a safety device. A feed hold stops the movement, but the spindle keeps turning. Try the pause and stop actions in air first: no bit, and Z well above the table.

GPL-3.0, see [LICENSE](LICENSE). Plugin and firmware: [Gedas-dev](https://github.com/Gedas-dev). Hardware design and build instructions: [dehoutwinkel](https://github.com/dehoutwinkel) (Daryl).
