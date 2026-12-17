A WiFi vacuum gauge for a CNC vacuum table. An M5Stack ATOM Lite reads a pressure sensor on the vacuum line, and a plugin shows the reading inside [ncSender](https://github.com/siganberg/ncSender). If the vacuum drops during a job, it can warn you, pause, or stop the job and raise Z.

![Animation of the Vacuum Gauge window: the full cycle with the pump off, then the pump started and a job running](docs/window-animation.gif)

![Vacuum Gauge on the ncSender main screen, reading a real vacuum table](docs/main-screen.png)

![Mini gauge styles: Number, Dial, Bar, Slim, Colour block](docs/mini-styles.png)

![Animation of the window and the pinned mini gauge with the dust extractor and pump along the bottom: both off, the pump switching on, both running, both close to their 8 A limit in orange, the dust extractor over it in red, and the dust extractor off again](docs/window-power.gif)

![The mini gauge in each style with the dust extractor at 6.4 A and the pump at 7.6 A along the bottom: Number, Dial, Bar, Slim, Colour block, and Number in the light theme](docs/mini-power.png)

## Features

- **Full-screen window** with a live picture of the vacuum table. It fits any monitor, landscape or portrait.
- **Mini gauge** you can pin on the main screen, in five styles and any size.
- **Vacuum check during a job:** warning, feed hold, pause and park Z, or stop the job and raise Z to Safe Z.
- **Pin = check on, unpin = off.** Unpin the mini gauge when you use clamps. Other choices under "Check the vacuum": *Pinned or display on*, *Always*, *Vacuum jobs only*.
- **Start pump / Stop pump button**, when the [Shelly Dust & Vacuum](https://github.com/Gedas-dev/ncsender-plugin-shelly-dust-vacuum) plugin is installed with a vacuum pump set up. Stop is locked while a job runs.
- **Dust extractor and pump amps** in the window and on the pinned mini gauge, when the [Shelly Dust & Vacuum](https://github.com/Gedas-dev/ncsender-plugin-shelly-dust-vacuum) plugin (0.7.3 or newer) has them set up: on or off, the amps, and a bar up to the relay's limit that turns orange when close and red when over. The shop displays show the same.
- **Dial direction:** green on the left as standard, or turned round.
- **Displays** (optional) show the vacuum anywhere in the shop.
- **Loose sensor:** when the gauge gets no signal from its sensor, the window, the mini gauge, the displays and a notice during a job say so. The vacuum is not being watched then, and the job goes on. Needs gauge firmware 1.12 or newer on an ATOM Lite.
- **Firmware updates over WiFi:** after the first USB flash, the gauge and the shop displays update from the plugin window. No cable, no flasher.
- **Update the plugin from its window:** when a new version is out, the window says so and **Update now** installs it. Your settings are kept.

## Parts

- M5Stack ATOM Lite (ESP32)
- M5Stack Tube / Air Pressure Unit (U130), -100 to 200 kPa
- USB-C data cable and 5 V USB power
- Silicone tube 2.5 x 4 mm, a 1/4" to 5/32" push-in reducer, 1/4" air tube and a 1/4" tee

## Install

1. **Gauge:** plug the sensor into the ATOM's Grove port. Open the [web flasher](https://gedas-dev.github.io/ncsender-plugin-vacuum-gauge/flasher/) in Chrome or Edge, type your WiFi, connect the ATOM with USB and click **Flash firmware**. No Arduino needed.
2. **Plugin:** download the zip from the [latest release](https://github.com/Gedas-dev/ncsender-plugin-vacuum-gauge/releases/latest). In ncSender open **Plugins → Install from a ZIP file**. Do not unzip it.
3. **Set up:** open **Tools → Vacuum Gauge**. Press **Find** next to the gauge address to search your network, and **Use** on your gauge (or type its address). Click **Save**. With the pump off, click **Zero sensor**. Set your green and red levels and click **Save**.

**Tips**

- Use the gauge's IP address (for example `192.168.1.50`), not the name `vac-gauge.local`. It is more reliable. Set a fixed address on the flasher page so it does not change.
- No WiFi on the gauge? It starts its own network `VacGauge-Setup`. Join it with a phone and set the WiFi there. Hold the board's button for 5 seconds to erase the saved WiFi.
- Other ESP32, S2, S3, C3 and C6 boards work too: choose yours under **Board and pins** in the flasher.
- Prefer Arduino? The sources are in [`firmware/`](https://github.com/Gedas-dev/ncsender-plugin-vacuum-gauge/tree/main/firmware).

## Find, the status line and the top bar

![The gauge isn't answering: the status line at the top says so and the window shows the steps. Find searches the network and lists two gauges, one without its sensor. Use puts in the address, Save, and the dial shows the vacuum and the status line says the gauge is connected.](docs/find.gif)

- **Find** asks every address of your home network for the gauge, a few seconds in all, and lists what it finds, with the vacuum it reads or a note that its sensor is not connected. **Use** puts the address in; then press **Save**. Nothing on the gauge is changed.
- **When the gauge doesn't answer** the window shows the steps: power and WiFi (with a link to the web flasher), Find, Save.
- **Status line:** next to the name at the top, one line says if the gauge is connected, or what needs attention first (no reply, sensor not connected, vacuum below the minimum, a job being stopped, a firmware update). Click it to go there.

## Update the plugin from its window

![A bar under the top of the window: version 1.11.0 of the plugin is ready, What's new shows the release notes, Update now installs it, and then it says to close the window and open it again.](docs/update.gif)

- When ncSender finds a newer version on GitHub, a bar under the top of the window says so. **What's new** shows the release notes and **Update now** installs it, the same as Settings → Plugins. Your settings are kept.
- It won't update while a job is running or paused.
- After the update, close the window and open it again to use the new version. ncSender asks GitHub at most every 15 minutes, so a new version can take that long to show.

## Firmware updates over WiFi

After the first flash with a USB cable, the gauge and the shop displays update from ncSender. Open **Tools → Vacuum Gauge** and choose **Devices** at the top. Like ncSender's own Accessories window, it lists the gauge and every shop screen that is switched on, each with a green dot when it answers and an arrow when there is a newer version. For the one you pick it shows its connection, the firmware it runs and the newest one, and for the gauge its vacuum, WiFi signal and how long it has been running. **Update** asks you to confirm, then ncSender downloads the firmware, sends it over WiFi and shows the device restarting and coming back on the new version. Updates wait while a job is running or the machine moves.

![The Devices page: the gauge and two displays, M5Stack CoreS3 Lite and Waveshare ESP32-S3-Touch-LCD-5B, are listed on the left with their dots. The Waveshare screen is picked, Update to v1.10 is confirmed, and the page shows it downloading, sending, restarting and coming back on 1.10.](docs/devices.gif)

- The plugin downloads the firmware from this project's web flasher and sends it to the device over your network. The devices don't need internet.
- Each device checks that the firmware is meant for it and that it arrived whole (a checksum) before using it. Its WiFi and other settings stay.
- Never while a job is running or paused. One device at a time.
- The gauge's reading is gone for about a minute while it restarts.
- Shop displays are listed while they are switched on and reading the gauge.
- Needs gauge 1.11, CoreS3 display 1.15 or Waveshare display 1.10 or newer, flashed once with the web flasher. Older firmware, and the 1.8.0-beta.1 test firmware, shows **needs one USB flash** or refuses the update: flash it once more with USB.
- Needs internet on the ncSender computer, to fetch the firmware.

## Display (optional)

An **M5Stack CoreS3 Lite** or a **Waveshare ESP32-S3-Touch-LCD-5B** (5 inch) shows the vacuum on its own screen over WiFi. Flash it with the same [web flasher](https://gedas-dev.github.io/ncsender-plugin-vacuum-gauge/flasher/).

- Tap to switch views: Dial, Number, Bar, Colour block.
- Shows a clock when the vacuum is off.
- Works lying, upright or upside down. Hold a finger on the screen for 2 seconds to turn the picture.
- Shows temperature and humidity when you add a small sensor (M5Stack ENV III, ENV IV or ENV Pro, or an SHT30, SHT40, AHT20 or BME688 board) to the display or to the gauge.
- Temperature a few degrees too high? Move the sensor away from warm electronics, or type a **Temperature correction** on the flasher page for the board the sensor is plugged into.

![The display views on the CoreS3 Lite, lying and upright: Dial, Number, Bar, Colour block and the clock](docs/shop-displays.png)

**Dust extractor and vacuum pump (CoreS3 Lite 1.12 or newer, Waveshare 5B 1.11 or newer):** with the [Shelly Dust & Vacuum](https://github.com/Gedas-dev/ncsender-plugin-shelly-dust-vacuum) plugin in ncSender, a strip at the bottom of every page shows whether each one runs. With a Shelly that measures current, it also shows the amps, with a bar up to the relay's limit that turns orange when close and red when over. On the Waveshare 5B the whole page is drawn a little smaller above the strip, so nothing is covered. The display only shows this; it never switches anything.

To set it up:

1. In ncSender, update **Shelly Dust & Vacuum** to 0.7.3 or newer.
2. Find the ncSender computer's IP address. It's in the browser's address bar when you open ncSender: for `http://192.168.1.20:8090` it is `192.168.1.20`. With the ncSender app, look it up on that computer (Mac: System Settings → Wi-Fi → Details; Windows: `ipconfig`). If your ncSender uses another port than 8090, type it too: `192.168.1.20:8091`.
3. In the [web flasher](https://gedas-dev.github.io/ncsender-plugin-vacuum-gauge/flasher/), choose your display, fill in the WiFi and gauge address, and type that IP in **ncSender computer address**. Flash with Chrome or Edge over USB-C. A display that already has the ncSender address set (for the green and red levels) only needs the update from the **Devices** page.

If something is wrong, the strip says what: **No reply from ncSender** (wrong address, or ncSender not running), **Update Shelly Dust & Vacuum** (plugin older than 0.7.3), **not in ncSender** (plugin not installed; shown for two minutes after start-up) or **no Shelly address set**. No strip at all means the ncSender address is empty.

![The CoreS3 Lite with the strip at the bottom: dust extractor at 7.2 A of an 8 A relay in orange and the pump at 5.8 A; the clock with both off; and upright with both running](docs/shop-display-power.png)

![The Waveshare 5B with the strip at the bottom: the dial and the colour block lying, with the dust extractor at 6.4 A and the pump at 7.6 A of an 8 A relay in orange; the dial upright with the two above each other](docs/shop-display-5b-power.png)

![Animation of the Waveshare 5B strip: both running, the bar page, the dust extractor over its 8 A limit in red, the strip greyed when the Shelly plugin stops answering, and the clock with both off](docs/display-5b-power.gif)

**Sensor on the gauge:** four wires from the ENV unit to the ATOM Lite: white to G21, yellow to G25, red to 5V, black to G.

![Wiring of an M5Stack ENV Pro Unit to the ATOM Lite: white to G21 (SCL), yellow to G25 (SDA), red to 5V, black to G](docs/env-pro-wiring.png)

## Safety notes

- This is an operator aid, not a safety device.
- **After you plug in or change the sensor,** check it: with the pump on, pull the sensor's plug from the gauge. Within about 5 seconds the window must say that the sensor is not connected.
- On an ATOM Lite or another ESP32 board, a vacuum stronger than about 28 inHg can't be told from a missing sensor and also shows as not connected. A vacuum table rarely gets there.
- Feed hold stops the movement, but **the spindle keeps turning**.
- "Pause + park Z" needs parking enabled in the controller (`$41`).
- "Stop job + raise Z" needs a homed machine. If the machine is not homed, the job is stopped and the spindle switched off, but Z is not moved. Z is never moved down.
- Try the pause and stop actions in air first: no bit, and Z well above the table.
- Needs ncSender 2.0.225 or newer (ncSender Pro 2.0.316 or newer).

GPL-3.0. Hardware design and build instructions: dehoutwinkel (Daryl). The parts, the tubing and the first flash are in the Install Guide (PDF) that comes with each release.

