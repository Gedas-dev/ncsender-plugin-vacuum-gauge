// Builds the block of settings that the flasher writes next to the firmware.
// The gauge reads it at start-up (see "settings written by the web flasher"
// in VacGauge.ino for the layout).

function crc32(bytes) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let b = 0; b < 8; b++) crc = (crc >>> 1) ^ (0xEDB88320 & -(crc & 1));
  }
  return (~crc) >>> 0;
}

// Pins that can read the sensor while WiFi is on (ADC1), per chip.
export const SENSOR_PINS = {
  'ESP32': [32, 33, 34, 35, 36, 39],
  'ESP32-S2': [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  'ESP32-S3': [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  'ESP32-C3': [0, 1, 2, 3, 4],
  'ESP32-C6': [0, 1, 2, 3, 4, 5, 6]
};

// Returns a problem with the WiFi fields as text, or '' when they can be used.
export function checkSettings(ssid, pass, ip) {
  const enc = new TextEncoder();
  if (!ssid) return pass || ip ? 'Type the WiFi name, or clear the other fields.' : '';
  if (enc.encode(ssid).length > 32) return 'The WiFi name is too long (32 characters at most).';
  if (enc.encode(pass).length > 64) return 'The WiFi password is too long (64 characters at most).';
  if (pass && enc.encode(pass).length < 8) return 'A WiFi password has at least 8 characters.';
  if (ip) {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
    if (!m || m.slice(1).some((n) => Number(n) > 255)) return 'The fixed address is not valid. Use four numbers, for example 192.168.1.50, or leave it empty.';
  }
  return '';
}

// pins = { sensor, led, ledType, button }; led and button may be null (not fitted).
// ledType: 0 none, 1 colour (RGB), 2 plain on-when-HIGH, 3 plain on-when-LOW.
export function checkPins(chip, pins) {
  const ok = SENSOR_PINS[chip];
  if (!ok) return 'This chip is not supported.';
  const whole = (v) => Number.isInteger(v) && v >= 0 && v <= 48;
  if (!whole(pins.sensor)) return 'Type the sensor pin number.';
  if (!ok.includes(pins.sensor)) return 'On an ' + chip + ' the sensor must be on one of these pins: ' + ok.join(', ') + '.';
  if (pins.ledType !== 0 && !whole(pins.led)) return 'Type the light pin number, or set the light to None.';
  if (pins.button !== null && !whole(pins.button)) return 'The button pin is not valid. Leave it empty for no button.';
  if (pins.ledType !== 0 && pins.led === pins.sensor) return 'The light and the sensor cannot use the same pin.';
  if (pins.button !== null && pins.button === pins.sensor) return 'The button and the sensor cannot use the same pin.';
  if (pins.button !== null && pins.ledType !== 0 && pins.button === pins.led) return 'The button and the light cannot use the same pin.';
  return '';
}

// One flash sector (4096 bytes), unused space filled with 0xFF.
// tempFix: degrees C added to the temperature sensor's reading (0 = none).
export function buildSettingsBlock(ssid, pass, ip, pins, id, tempFix) {
  const enc = new TextEncoder();
  const texts = [enc.encode(ssid), enc.encode(pass), enc.encode(ip)];
  const out = new Uint8Array(4096).fill(0xFF);
  out.set([0x56, 0x47, 0x43, 0x46, 0x47, 0x33, 0, 0], 0);            // "VGCFG3\0\0"
  if (id === undefined) id = crypto.getRandomValues(new Uint32Array(1))[0];
  new DataView(out.buffer).setUint32(8, id >>> 0, true);
  let pos = 12;
  for (const t of texts) { out[pos++] = t.length; out.set(t, pos); pos += t.length; }
  const noLed = pins.ledType === 0 || pins.led === null;
  out[pos++] = pins.sensor;
  out[pos++] = noLed ? 255 : pins.led;
  out[pos++] = noLed ? 0 : pins.ledType;
  out[pos++] = pins.button === null ? 255 : pins.button;
  const tenths = Math.max(-200, Math.min(200, Math.round((Number(tempFix) || 0) * 10)));
  new DataView(out.buffer).setInt16(pos, tenths, true);
  pos += 2;
  new DataView(out.buffer).setUint32(pos, crc32(out.subarray(0, pos)), true);
  return out;
}

// ----- Shop Display -----

// An address as people copy it from the browser: "http://192.168.1.20:8090/"
// becomes "192.168.1.20". ncSender's own port (8090) is taken off, since the
// display adds it; the "http://" and anything after the address go too.
export function cleanHostText(text) {
  let t = String(text || '').trim();
  t = t.replace(/^[a-z]+:\/\//i, '');
  t = t.replace(/[/?#].*$/, '');
  t = t.replace(/:8090$/, '');
  return t;
}

// A host name or IP address, or '' when it is not one.
function hostProblem(host, what) {
  if (new TextEncoder().encode(host).length > 63) return what + ' is too long.';
  if (!/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(host)) return what + ' is not valid. Use an address like 192.168.1.50 or a name like vac-gauge.local.';
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (m && m.slice(1).some((n) => Number(n) > 255)) return what + ' is not valid. Each number is 255 at most.';
  return '';
}

// The ncSender address may end in a port, for an ncSender that isn't on 8090:
// the displays read "192.168.1.20:8091" as it is.
function ncSenderProblem(text) {
  const m = /^(.*?)(?::(\d{1,5}))?$/.exec(text);
  if (m[2] !== undefined && (Number(m[2]) < 1 || Number(m[2]) > 65535)) return 'The port in the ncSender address is not valid. It is 1 to 65535.';
  if (new TextEncoder().encode(text).length > 63) return 'The ncSender address is too long.';
  return hostProblem(m[1], 'The ncSender address');
}

// The display has no phone setup, so the WiFi and the gauge address are needed.
export function checkDisplaySettings(ssid, pass, gauge, ncsender) {
  if (!ssid) return 'Type the WiFi name. The display gets its WiFi only from this page.';
  const wifi = checkSettings(ssid, pass, '');
  if (wifi) return wifi;
  if (!gauge) return 'Type the gauge address, for example 192.168.1.50 or vac-gauge.local.';
  return hostProblem(gauge, 'The gauge address') || (ncsender ? ncSenderProblem(ncsender) : '');
}

// One flash sector (4096 bytes): "VDCFG3", id, six texts, checksum.
// timeZone is a POSIX time zone text such as "GMT0BST,M3.5.0/1,M10.5.0";
// '' keeps the firmware's own. options: "F" shows Fahrenheit, '' Celsius.
export function buildDisplayBlock(ssid, pass, gauge, ncsender, timeZone, options, id) {
  const enc = new TextEncoder();
  const out = new Uint8Array(4096).fill(0xFF);
  out.set([0x56, 0x44, 0x43, 0x46, 0x47, 0x33, 0, 0], 0);            // "VDCFG3\0\0"
  if (id === undefined) id = crypto.getRandomValues(new Uint32Array(1))[0];
  new DataView(out.buffer).setUint32(8, id >>> 0, true);
  let pos = 12;
  for (const text of [ssid, pass, gauge, ncsender, timeZone || '', options || '']) { const t = enc.encode(text); out[pos++] = t.length; out.set(t, pos); pos += t.length; }
  new DataView(out.buffer).setUint32(pos, crc32(out.subarray(0, pos)), true);
  return out;
}
