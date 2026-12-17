**A loose sensor no longer looks like a good vacuum**
• On an ESP32 such as the ATOM Lite, an unplugged or broken sensor could show HOLDING, so the vacuum check never acted. The gauge now says that the sensor is not connected
• The window, the mini gauge and a notice during a job all tell you
• Saving a setting while the vacuum check stops a job no longer leaves out the spindle stop or the Z raise
• **Zero sensor** tells you if the gauge was zeroed, and if not, why

Please update the plugin first, then the gauge itself to **firmware 1.12** on the Devices page.
