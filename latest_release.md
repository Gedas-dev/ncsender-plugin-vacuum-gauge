## What's Changed

### New Features
- **Loose sensor**: the window, the mini gauge and a notice during a job now say that the sensor is not connected. The gauge stays on the Devices page and can still be updated.
- **Display switched off**: with Pinned or display on, you get a notice when the last shop display goes off during a job, because the vacuum check ends then.

### Improvements
- **Zero sensor**: the window now tells you if the gauge was zeroed, and if not, why.
- **Setup guide**: the PDF now has page margins, so it prints without cut-off text.
- **Flasher**: the ncSender address for a shop display may have its own port, as in 192.168.1.20:8091.

### Bug Fixes
- **Gauge firmware 1.12**: on an ESP32 such as the ATOM Lite, a sensor that was unplugged or broken could read as a strong vacuum and show HOLDING, so the vacuum check never acted. It now shows that the sensor is not connected. Update the gauge on the Devices page.
- **Saving during a job**: saving a setting while the vacuum check was stopping a job could leave out the spindle stop and the Z raise, and Vacuum jobs only could switch the check off for that job. Both now carry on.
- **Mini gauge style and size**: changing them no longer pins the mini gauge, which could switch the vacuum check on.
- **Old reading**: the window and the mini gauge no longer keep showing HOLDING when ncSender stops answering.
- **Gauge offline notice**: it no longer appears by mistake after you save a setting during a job.
- **New address**: the gauge is found again when another device has taken over its old address.

![The Vacuum Gauge window in version 1.12.0](https://raw.githubusercontent.com/Gedas-dev/ncsender-plugin-vacuum-gauge/v1.12.0/docs/window-animation.gif)
