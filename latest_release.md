## What's Changed

### Bug Fixes
- **ncSender on its own port**: if ncSender does not use port 8090, a setting saved while a job was being stopped could make the plugin skip the check that the machine is homed before it raises Z. The port is now remembered.

![The Vacuum Gauge window in version 1.12.1](https://raw.githubusercontent.com/Gedas-dev/ncsender-plugin-vacuum-gauge/v1.12.1/docs/window-animation.gif)
