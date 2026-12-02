## What's Changed

**Test version (beta).** Please try it and report back before it becomes 1.7.0.

- **Full-screen window.** The Vacuum Gauge window now fills the screen and arranges itself for the monitor: wide, small, or turned upright (portrait)
- **Live picture of the vacuum table.** It shows what really happens: pump off shows the sheet being loaded, pump on shows air pulled through the table, green shows the sheet held. The spindle follows the real X and Z position of the machine and turns only while a job runs
- **Green on the left is now the standard dial.** If you want it the other way, set Dial direction to "Green on the right"
- **Start pump / Stop pump button.** If the "Shelly Dust & Vacuum" plugin is installed and its vacuum pump is set up, the window shows a pump button. One press starts it and one press stops it. Stop is locked while a job is running

Settings and the vacuum check work as before. The picture only reads the machine; it never sends anything to it.

### 📦 Install
Download `community.vacuum-gauge_v1.7.0-beta.5.zip` below. In ncSender open Plugins → Install from a ZIP file. Do not unzip it.
