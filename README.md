# Vacuum Gauge for ncSender

**Version 1.7.0** · [Download the latest release](https://github.com/Gedas-dev/ncsender-plugin-vacuum-gauge/releases/latest) · [Web flasher](https://gedas-dev.github.io/ncsender-plugin-vacuum-gauge/flasher/)

A WiFi vacuum gauge for a CNC vacuum table. An M5Stack ATOM Lite reads a pressure sensor on the vacuum line, and a plugin shows the reading inside [ncSender](https://github.com/siganberg/ncSender). If the vacuum drops during a job it can warn you, feed-hold, pause and park Z with the spindle stopped, or stop the job and raise Z to your Safe Z height.

![Vacuum Gauge on the ncSender main screen, reading a real vacuum table](docs/main-screen.png)

![Demo: opening the gauge, switching mini gauge styles and moving it on the main screen](docs/demo.gif)

![Animation of the Vacuum Gauge window: the full cycle with the pump off, then the pump started and a job running](docs/window-demo.gif)

![The Vacuum Gauge window in ncSender](docs/gauge-window.png)

![Mini gauge styles: Number, Dial, Bar, Slim, Colour block](docs/mini-gauge-styles.png)

**Pin = vacuum check on. Unpin = off.** The vacuum check only runs while the mini gauge is pinned. Unpin it when you clamp another way, and jobs run without any vacuum check. (On ncSender without the floating panel, set "If the vacuum drops" to Off instead.)

**When the check runs** is set under "Check the vacuum": *Only while pinned* (the default), *Pinned or display on* (a switched-on shop display counts like a pinned mini gauge; needs gauge firmware 1.8 and the newest display firmware from the flasher), *Always*, or *Vacuum jobs only* (a job that starts with the vacuum on is checked; a job that starts with the pump off is taken as a clamp job and runs without the check, with one notice).

Pin it and it stays on the main screen of every device, also after a restart and on remote browsers, until you unpin it. Drag it anywhere, pick one of five styles, and set its size with the Size slider. (Staying pinned everywhere needs ncSender Pro 2.0.317 or newer.)

## New

- **Full-screen window with a live picture:** the gauge window fills the screen on any monitor, landscape or portrait, and shows an animated vacuum table. With the pump off it plays the full cycle: load, pump on, sheet held, cut, unload. With the pump on it shows the real state, and the spindle follows the real X and Z position of the machine.
- **Start pump / Stop pump button:** shown when the [Shelly Dust & Vacuum](https://github.com/Gedas-dev/ncsender-plugin-shelly-dust-vacuum) plugin is installed with a vacuum pump set up. Stop is locked while a job is running.
- **Web flasher:** program the gauge from your browser with a USB cable. Type your WiFi on the page; no Arduino needed.
- **Temperature and humidity:** the shop displays show them when a small sensor is plugged into the display or the gauge.
- **Shop displays too:** the flasher also programs the M5Stack CoreS3 Lite and the Waveshare 5 inch (ESP32-S3-Touch-LCD-5B) shop displays.
- **More boards:** besides the ATOM Lite, the flasher works with ESP32, ESP32-S2, ESP32-S3, ESP32-C3 and ESP32-C6 boards. It identifies the chip and you choose the pins.
- **WiFi setup from a phone:** a gauge without WiFi starts its own network `VacGauge-Setup` with a setup page.
- **Pin = check on, unpin = off:** the vacuum check only runs while the mini gauge is pinned, so you can run jobs with other clamping.
- **Raise Z to Safe Z:** "Stop job + raise Z" goes to the Safe Z height set in ncSender.

**Dial direction.** Green is on the left as standard, like a mechanical vacuum gauge. Set "Dial direction" to "Green on the right" to turn it round, on the plugin's dial, the mini gauge and the shop displays. Press Save once so the shop displays follow.

## Parts

- M5Stack ATOM Lite (ESP32)
- M5Stack Tube / Air Pressure Unit (U130), -100 to 200 kPa
- USB-C data cable and 5 V USB power, or 5 V from the SLB-EXT through a USB-C cable: see page 3 of the [Install Guide (PDF)](docs/Vacuum-Gauge-Install-Guide.pdf)
- Silicone tube 2.5 x 4 mm, a 1/4" to 5/32" push-in reducer, 1/4" air tube, and a 1/4" tee

## Install

1. **Gauge:** plug the sensor into the ATOM's Grove port, then put the firmware on the ATOM with the web flasher (see below).
2. **Plugin:** download the plugin zip from the [latest release](https://github.com/Gedas-dev/ncsender-plugin-vacuum-gauge/releases/latest). In ncSender open **Plugins -> Install from a ZIP file**. Do not unzip it.
3. **Set up:** open **Tools -> Vacuum Gauge**. With the pump off, click **Zero sensor**. Set your green and red levels and click **Save**.

### Flash from your browser (no Arduino)

**[Open the Vacuum Gauge Flasher](https://gedas-dev.github.io/ncsender-plugin-vacuum-gauge/flasher/)** in Chrome or Edge on a computer.

1. Choose the firmware: **Vacuum Gauge** (the ATOM Lite) or a **Shop Display** (M5Stack CoreS3 Lite, or Waveshare 5 inch 5B).
2. Type your WiFi name and password. A fixed address for the gauge is optional.
3. Connect the board with a USB data cable, click **Connect**, then **Flash firmware**. It takes about two minutes.

The settings are written to the board with the firmware. They stay in your browser and are not sent anywhere else.

No WiFi typed for the gauge, or it was wrong? The gauge starts its own network `VacGauge-Setup`. Join it with a phone and set the WiFi on the page that opens (or open `http://192.168.4.1`). To erase the saved WiFi, hold the board's button for 5 seconds.

The gauge firmware also runs on other ESP32, ESP32-S2, ESP32-S3, ESP32-C3 and ESP32-C6 boards: after **Connect**, open **Board and pins** and choose your board. Wire the sensor by hand (red to 5V, black to GND, white to the sensor pin). The project is built and tested on the ATOM Lite.

Prefer Arduino? Open [`firmware/VacGauge/VacGauge.ino`](firmware/VacGauge/VacGauge.ino), select your board (**M5Atom** for the ATOM Lite), type the WiFi name and password at the top, and upload.

### Use the IP address, not the name

Put the ATOM's IP address in **Gauge address**, for example `192.168.1.50`. The name `vac-gauge.local` has to be looked up again every few minutes, and on Windows that lookup can stall and drop the reading to NO SIGNAL for a few seconds.

To keep the address from changing, set a fixed one: type it in **Fixed address** on the flasher page, or put it in `STATIC_IP` at the top of `VacGauge.ino` and upload. The gauge takes the gateway and network mask from the router. Pick an address no other device uses, or reserve it in the router.

Full steps with pictures: [Install Guide (PDF)](docs/Vacuum-Gauge-Install-Guide.pdf)

## Optional shop display

An M5Stack CoreS3 Lite can show the vacuum on its own screen, anywhere in the shop. It reads the gauge over WiFi and does not need ncSender running. Tap the screen to switch between four full-screen views: Dial, Number, Bar and Colour block. When the vacuum is off it shows a clock, with the temperature and humidity if a sensor is fitted. The battery level is shown small in the top right corner.

Put the firmware on it with the [web flasher](https://gedas-dev.github.io/ncsender-plugin-vacuum-gauge/flasher/): choose **Shop Display**, type your WiFi and the gauge's address, and flash. With Arduino instead: open [`firmware/VacDisplay/VacDisplay.ino`](firmware/VacDisplay/VacDisplay.ino), install the **M5Unified** library, type your WiFi details and the gauge's IP address at the top, select board **M5CoreS3**, and upload.

A **Waveshare ESP32-S3-Touch-LCD-5B** (5 inch, 1024 x 600) works too: choose **Shop Display: Waveshare 5 inch (5B)** in the flasher. It shows the vacuum while the pump runs and a clock when it is off. Source: [`firmware/VacDisplay5B`](firmware/VacDisplay5B) (Arduino needs the **LovyanGFX** library and **Tools -> PSRAM -> Enabled**).

![The display views on the CoreS3 Lite, lying and upright: Dial, Number, Bar, Colour block and the clock](docs/shop-display-preview.png)

### Any direction

The displays work lying, upright or upside down, with a layout for each. The CoreS3 Lite turns the picture by itself when you turn it. On any display, hold a finger on the screen for 2 seconds to turn the picture a quarter turn.

### Temperature and humidity

The displays can also show the workshop temperature and humidity. Add one small sensor: an M5Stack ENV III, ENV IV or ENV Pro unit, or an SHT30, SHT40, AHT20 or BME688 board. It is found by itself; without one nothing extra is shown.

- **On a display:** the red Port A on the CoreS3 Lite, or the I2C connector on the Waveshare screen.
- **On the gauge:** the ATOM Lite's bottom pins G25 (SDA), G21 (SCL), G, and for power 5V for an M5Stack ENV unit or 3V3 for a bare sensor board. Every display then shows it, and so does the gauge's own web page.

## Notes

- Tested on a real machine with ncSender Pro 2.0.318.
- Needs ncSender 2.0.225 or newer (ncSender Pro 2.0.316 or newer).
- Feed hold stops the movement, but **the spindle keeps turning**. "Pause + park Z" needs parking enabled in the controller ($41). This is an operator aid, not a safety device.
- "Stop job + raise Z" raises Z to the Safe Z height set in ncSender (machine coordinates), the same value Park and `$SAFEZ` use. You can choose a fixed distance instead. Z is never moved down, and the machine must be homed.
- When you first set up "Pause + park Z" or "Stop job + raise Z", try it in air: no bit, and Z well above the table.

## Contributors

- [Gedas-dev](https://github.com/Gedas-dev): plugin and firmware
- [dehoutwinkel](https://github.com/dehoutwinkel) (Daryl): hardware design and build instructions

## Licence

GPL-3.0. See [LICENSE](LICENSE).
