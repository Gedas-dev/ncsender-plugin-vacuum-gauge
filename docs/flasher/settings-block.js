// Builds the block of WiFi settings that the flasher writes next to the
// firmware. The gauge reads it at start-up (see "WiFi settings written by the
// web flasher" in VacGauge.ino for the layout).

function crc32(bytes) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let b = 0; b < 8; b++) crc = (crc >>> 1) ^ (0xEDB88320 & -(crc & 1));
  }
  return (~crc) >>> 0;
}

// Returns a problem as text, or '' when the values can be used.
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

// One flash sector (4096 bytes), unused space filled with 0xFF.
export function buildSettingsBlock(ssid, pass, ip, id) {
  const enc = new TextEncoder();
  const texts = [enc.encode(ssid), enc.encode(pass), enc.encode(ip)];
  const out = new Uint8Array(4096).fill(0xFF);
  out.set([0x56, 0x47, 0x43, 0x46, 0x47, 0x31, 0, 0], 0);            // "VGCFG1\0\0"
  if (id === undefined) id = crypto.getRandomValues(new Uint32Array(1))[0];
  new DataView(out.buffer).setUint32(8, id >>> 0, true);
  let pos = 12;
  for (const t of texts) { out[pos++] = t.length; out.set(t, pos); pos += t.length; }
  new DataView(out.buffer).setUint32(pos, crc32(out.subarray(0, pos)), true);
  return out;
}
