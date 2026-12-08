## What's Changed

### Bug Fixes
- **Stop job + raise Z**: Z is now raised only when ncSender reports the machine as homed. On a machine that is not homed the job is still stopped and the spindle switched off, but Z stays where it is, and the notice says why.
- **Connection box**: the gauge address in the window is now always shown as plain text.
