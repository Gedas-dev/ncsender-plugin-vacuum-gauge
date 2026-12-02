## What's Changed

### Bug Fixes
- **Stop job + raise Z**: if a job is started again before Z has been raised, nothing more is sent to the machine. Before, spindle off and the Z move could go into the new job. This has only been tested in simulation so far.
- **Faulty gauge reading**: an impossible reading (stronger than a full vacuum, or far above the sensor's range) now counts as no reading. Before, it could count as holding vacuum or as lost vacuum.
- **Settings replaced by defaults**: if ncSender could not hand over the saved settings, pressing Pin, Style or Size, or a button on the mini gauge, saved defaults over them. Now nothing is saved until the settings have been read.
- **Two screens**: Pin, Style and Size from a window that had been open for a while no longer put old settings back over what another screen saved.
- **Messages**: a message such as Could not save was sometimes wiped after a moment by an older message. It now stays.
- **Unpin message**: it said the vacuum check was off also in Always and Vacuum jobs only, where the check stays on.
- **Small screens**: the window now fits an 800 x 480 touch screen and narrow phones, and the pump message no longer squeezes the picture.
- **Hints**: the note under Check the vacuum now follows what is chosen in the form.
- **Zero sensor**: it now says when the request could not be sent.

![The Vacuum Gauge window in version 1.7.2](https://raw.githubusercontent.com/Gedas-dev/ncsender-plugin-vacuum-gauge/v1.7.2/docs/window-animation.gif)
