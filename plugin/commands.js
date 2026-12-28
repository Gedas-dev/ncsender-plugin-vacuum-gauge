/*
 * Vacuum Gauge - ncSender plugin (server side).
 *
 * Runs inside ncSender's embedded JS engine. Polls an ESP32 vacuum gauge
 * over HTTP, keeps the latest reading for the plugin window, and watches
 * the vacuum while a job is running.
 *
 * It only uses a background timer. It does not hook the G-code or the
 * command pipeline, so a fault here cannot block machine commands. When the
 * check is set to act, it sends a feed hold, or stops the job and raises Z
 * (to ncSender's Safe Z height, or by a fixed distance).
 */

var VG_INHG_PER_KPA = 0.2953;
var VG_STALE_MS = 3000;
var VG_READING_MIN = -32, VG_READING_MAX = 70;   // inHg; outside this the reply is a fault
var VG_MINI_STYLES = ['number', 'dial', 'bar', 'slim', 'block'];
// Floating panel box (must match "overlay" in manifest.json) and its base design size.
var VG_PANEL_W = 320, VG_PANEL_H = 210, VG_PANEL_MIN_W = 140, VG_BASE_W = 230, VG_BASE_H = 150;

var VG = {
  cfg: null,
  inHg: null,
  volts: null,
  lastOkAt: 0,
  seenAt: 0,         // last answer of any kind, also "sensor not connected"
  noSensor: false,
  misses: 0,         // questions in a row without a reading
  zero: { state: 'none', error: null },
  lastError: 'No reading yet',
  lastPollAt: 0,
  busy: false,
  busySince: 0,
  prevJob: null,
  weakSince: 0,
  actedThisEpisode: false,
  offlineNoticed: false,
  lastAction: null,
  lastActionAt: 0,
  seq: null,
  lastStop: null,
  summary: null,
  panelApplied: false,
  ip: null,          // gauge's own IP, learned from its reply
  displays: 0,       // shop displays reading the gauge right now (the gauge counts them)
  displaysAt: 0,
  displaysKnown: false,   // false: the gauge firmware is too old to count displays
  // "Vacuum jobs only": armed = this job has had holding vacuum.
  auto: { startAt: 0, armed: false, noticed: false },
  gaugeFw: null,
  // ncSender's own Safe Z setting (mm, machine coordinates), read from its API.
  safeZ: { value: null, at: 0, askedAt: 0, busy: false, error: null },
  port: 8090,        // ncSender's port; the plugin pages report the real one
  ipFailSince: 0,
  // Connection health since the plugin started, shown in the gauge window.
  diag: { since: Date.now(), uptimeSec: null, rssi: null, minRssi: null, restarts: 0, lastRestartAt: 0,
          dropouts: 0, lastDropAt: 0, lastDropMs: 0, lastDropError: null, failedPolls: 0, online: false }
};

function vgNum(v, fallback, min, max) {
  var n = typeof v === 'number' ? v : parseFloat(v);
  if (!isFinite(n)) return fallback;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

// Vacuum is entered either way round (15 or -15); stored as negative inHg.
function vgVac(v, fallback) {
  var n = vgNum(v, fallback, -30, 30);
  return -Math.abs(n);
}

function buildInitialConfig(raw) {
  raw = raw || {};
  var device = typeof raw.device === 'string' ? raw.device.replace(/^\s+|\s+$/g, '') : '';
  var mode = raw.guardMode === 'off' || raw.guardMode === 'hold' || raw.guardMode === 'park' || raw.guardMode === 'stop' ? raw.guardMode : 'warn';
  var green = vgVac(raw.greenAt, -15);
  var yellow = vgVac(raw.yellowAt, -8);
  if (yellow < green) { var t = yellow; yellow = green; green = t; }
  var cfg = {
    device: device || 'vac-gauge.local',
    pollMs: vgNum(raw.pollMs, 500, 250, 5000),
    greenAt: green,
    yellowAt: yellow,
    // Dial direction: false = 0 on the left (needle turns clockwise as the
    // vacuum rises), true = 0 on the right, like a mechanical vacuum gauge.
    // Green on the left is the standard; only a saved false turns the dial round.
    dialReverse: raw.dialReverse !== false,
    guardMode: mode,
    minVac: vgVac(raw.minVac, -10),
    guardDelaySec: vgNum(raw.guardDelaySec, 2, 0.5, 30),
    raiseTo: raw.raiseTo === 'distance' ? 'distance' : 'safez',
    liftMm: vgNum(raw.liftMm, 20, 0, 200),
    miniStyle: VG_MINI_STYLES.indexOf(raw.miniStyle) >= 0 ? raw.miniStyle : 'number',
    miniSize: Math.round(vgNum(raw.miniSize, 230, VG_PANEL_MIN_W, VG_PANEL_W)),
    pinned: raw.pinned !== false,
    // When the check runs: 'pinned' (only while the mini gauge is pinned, the
    // default), 'display' (also while a shop display is switched on), 'always',
    // or 'auto' (only jobs that have holding vacuum; a job started with the
    // pump off is a clamp job and runs unchecked).
    // Version 1.6.0 saved 'display' as displayCheck: true.
    checkWhen: raw.checkWhen === 'always' || raw.checkWhen === 'display' || raw.checkWhen === 'pinned' || raw.checkWhen === 'auto'
      ? raw.checkWhen : (raw.displayCheck === true ? 'display' : 'pinned')
  };
  cfg.displayCheck = cfg.checkWhen === 'display';
  VG.cfg = cfg;
  return cfg;
}

function vgBaseUrl(device) {
  var d = String(device || '');
  if (!/^https?:\/\//i.test(d)) d = 'http://' + d;
  var m = /^(https?:\/\/[^\/]+)(\/.*)?$/i.exec(d);
  if (!m) return null;
  return { origin: m[1], path: m[2] && m[2] !== '/' ? m[2] : '/api/vacuum' };
}

// Accepts this project's firmware ({ inHg, kPa }) and an ESPHome sensor
// endpoint ({ value, state: "-18.4 inHg" }).
// The gauge can report its own IP address. Only a private network address is
// accepted, so a reply can never point the plugin at an outside host.
function vgPrivateIp(ip) {
  if (typeof ip !== 'string') return null;
  var m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  var a = +m[1], b = +m[2], c = +m[3], d = +m[4];
  if (a > 255 || b > 255 || c > 255 || d > 255) return null;
  var priv = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  return priv ? ip : null;
}

// A name such as vac-gauge.local has to be looked up again every few minutes,
// and that lookup sometimes fails for several seconds. Once the gauge has told
// us its IP address, poll that directly. If the IP stops answering (the router
// gave the gauge a new one), go back to the name.
var VG_IP_RETRY_NAME_MS = 6000;

function vgTarget() {
  var target = vgBaseUrl(VG.cfg ? VG.cfg.device : '');
  if (!target) return null;
  var m = /^(https?:\/\/)([^\/:]+)(:\d+)?$/i.exec(target.origin);
  var isIp = m && /^\d{1,3}(\.\d{1,3}){3}$/.test(m[2]);
  target.viaIp = false;
  if (m && !isIp && VG.ip) { target.origin = m[1] + VG.ip + (m[3] || ''); target.viaIp = true; }
  return target;
}

function vgParse(body) {
  var j = JSON.parse(body);
  var v = null;
  if (typeof j.inHg === 'number') v = j.inHg;
  else if (typeof j.kPa === 'number') v = j.kPa * VG_INHG_PER_KPA;
  else if (typeof j.value === 'number') {
    v = j.value;
    var unit = String(j.state || '').toLowerCase();
    if (unit.indexOf('kpa') >= 0) v = v * VG_INHG_PER_KPA;
    else if (unit.indexOf('mbar') >= 0 || unit.indexOf('hpa') >= 0) v = v * 0.02953;
    else if (unit.indexOf('psi') >= 0) v = v * 2.036;
  }
  if (typeof v !== 'number' || !isFinite(v)) throw new Error('No pressure value in the reply');
  // A full vacuum is about -30 inHg and the sensor tops out near +60. A value
  // far outside that is a fault, not a reading: it must never count as
  // "holding" (or as "lost").
  if (v < VG_READING_MIN || v > VG_READING_MAX) throw new Error('Reading out of range');
  return {
    inHg: v,
    volts: typeof j.volts === 'number' ? j.volts : null,
    uptimeSec: typeof j.uptimeSec === 'number' ? j.uptimeSec : null,
    rssi: typeof j.rssi === 'number' ? j.rssi : null,
    ip: vgPrivateIp(j.ip),
    displays: typeof j.displays === 'number' && j.displays > 0 ? Math.min(99, Math.floor(j.displays)) : 0,
    displaysKnown: typeof j.displays === 'number',
    fw: typeof j.fw === 'string' ? j.fw.substring(0, 12) : null,
    kind: j.kind === 'gauge' ? 'gauge' : null,
    chip: typeof j.chip === 'string' && /^esp32[a-z0-9]{0,4}$/.test(j.chip) ? j.chip : null,
    ota: j.ota === 1 || j.ota === true,
    screens: vgScreens(j.screens)
  };
}

// The shop displays the gauge has seen in the last seconds (gauge 1.11 and
// newer). Only private addresses and plain version texts are kept.
function vgScreens(list) {
  var out = [];
  if (!list || typeof list.length !== 'number') return out;
  for (var i = 0; i < list.length && out.length < 6; i++) {
    var e = list[i];
    if (!e || typeof e !== 'object') continue;
    var ip = vgPrivateIp(e.ip);
    if (!ip) continue;
    var kind = e.kind === 'cores3' || e.kind === 'ws5b' ? e.kind : null;
    var fw = typeof e.fw === 'string' && /^\d{1,3}(\.\d{1,3}){0,2}$/.test(e.fw) ? e.fw : null;
    var dup = false;
    for (var k = 0; k < out.length; k++) if (out[k].ip === ip) dup = true;
    if (!dup) out.push({ ip: ip, kind: kind, fw: fw });
  }
  return out;
}

function vgIpFailed(target) {
  if (!target || !target.viaIp) return;
  var t = Date.now();
  if (!VG.ipFailSince) VG.ipFailSince = t;
  else if (t - VG.ipFailSince >= VG_IP_RETRY_NAME_MS) { VG.ip = null; VG.ipFailSince = 0; }
}

function vgPoll(now) {
  var cfg = VG.cfg;
  if (!cfg) return;
  if (!pluginContext.http) {
    VG.lastError = 'This ncSender version cannot poll the gauge in the background';
    return;
  }
  if (VG.busy) {
    if (now - VG.busySince < 5000) return;
    VG.busy = false;
    VG.misses++;       // it never came back
  }
  if (now - VG.lastPollAt < cfg.pollMs) return;
  var target = vgTarget();
  if (!target) { VG.lastError = 'Gauge address is not valid'; return; }
  VG.lastPollAt = now;
  VG.busy = true;
  VG.busySince = now;
  var started = pluginContext.http.request(
    { url: target.origin + target.path, timeoutMs: 2000 },
    function (res) {
      VG.busy = false;
      var d = VG.diag;
      VG.misses++;
      if (vgNoSensor(res)) return;
      VG.noSensor = false;
      if (!res || !res.ok) {
        VG.lastError = res && res.error ? String(res.error)
          : 'Gauge answered HTTP ' + (res ? res.status : '?');
        d.failedPolls++;
        vgIpFailed(target);
        return;
      }
      try {
        var r = vgParse(res.body);
        var t = Date.now();
        // The gauge's own uptime going backwards means it restarted (power).
        if (r.uptimeSec !== null) {
          if (d.uptimeSec !== null && r.uptimeSec + 5 < d.uptimeSec) { d.restarts++; d.lastRestartAt = t; }
          d.uptimeSec = r.uptimeSec;
        }
        if (r.rssi !== null) { d.rssi = r.rssi; if (d.minRssi === null || r.rssi < d.minRssi) d.minRssi = r.rssi; }
        if (!d.online && d.lastDropAt) d.lastDropMs = t - d.lastDropAt;
        d.online = true;
        VG.misses = 0;
        VG.seenAt = t;
        VG.inHg = r.inHg;
        VG.volts = r.volts;
        VG.lastOkAt = t;
        VG.lastError = null;
        VG.ipFailSince = 0;
        if (r.ip) VG.ip = r.ip;
        VG.displays = r.displays;
        VG.displaysAt = t;
        VG.displaysKnown = r.displaysKnown;
        VG.gaugeFw = r.fw;
        VG.gaugeOta = r.ota && r.kind === 'gauge';
        VG.gaugeChip = r.chip;
        VG.screens = r.screens;
        VG.screensAt = t;
      } catch (e) {
        VG.lastError = 'Unexpected reply from the gauge';
        d.failedPolls++;
        // Another device can have the gauge's old address by now.
        vgIpFailed(target);
      }
    });
  if (!started) { VG.busy = false; VG.lastError = 'Gauge address is not valid'; }
}

// The gauge answers, but has no signal from its sensor. That is not a lost
// connection and never a reading. Gauge 1.12 and newer also say who they are,
// so they can still be updated.
function vgNoSensor(res) {
  if (!res || res.status !== 503 || typeof res.body !== 'string') return false;
  var j = null;
  try { j = JSON.parse(res.body); } catch (e) { return false; }
  if (!j || j.error !== 'sensor not connected') return false;
  var t = Date.now(), d = VG.diag;
  VG.noSensor = true;
  VG.lastError = 'The sensor is not connected';
  VG.seenAt = t;
  VG.ipFailSince = 0;
  if (!d.online && d.lastDropAt) d.lastDropMs = t - d.lastDropAt;
  d.online = true;
  if (typeof j.uptimeSec === 'number') {
    if (d.uptimeSec !== null && j.uptimeSec + 5 < d.uptimeSec) { d.restarts++; d.lastRestartAt = t; }
    d.uptimeSec = j.uptimeSec;
  }
  if (typeof j.rssi === 'number') d.rssi = j.rssi;
  var ip = vgPrivateIp(j.ip);
  if (ip) VG.ip = ip;
  if (j.kind === 'gauge' && typeof j.fw === 'string') {
    VG.gaugeFw = j.fw.substring(0, 12);
    VG.gaugeOta = j.ota === 1 || j.ota === true;
    VG.gaugeChip = typeof j.chip === 'string' && /^esp32[a-z0-9]{0,4}$/.test(j.chip) ? j.chip : null;
    VG.displays = typeof j.displays === 'number' && j.displays > 0 ? Math.min(99, Math.floor(j.displays)) : 0;
    VG.displaysAt = t;
    VG.displaysKnown = typeof j.displays === 'number';
    VG.screens = vgScreens(j.screens);
    VG.screensAt = t;
  }
  return true;
}
// Answering now, with or without a sensor.
function vgAlive(now) {
  var at = Math.max(VG.lastOkAt, VG.seenAt);
  return at > 0 && now - at <= VG_STALE_MS;
}

function vgFmt(v) {
  return (Math.round(v * 10) / 10).toFixed(1) + ' inHg';
}

// The vacuum check only runs while the mini gauge is pinned. Unpinned means
// "not using the vacuum table for this job" (other clamping), so nothing is
// checked and the job is never warned, held or stopped.
// On an ncSender without the floating panel the pin is kept per browser and
// this script cannot see it, so there the check follows the setting alone.
// With "displayCheck" on, a shop display that is switched on counts like a
// pinned gauge: the gauge reports how many displays are reading it.
var VG_MISSES = 4;                 // questions in a row without a reading before a notice says so
var VG_AUTO_GRACE_MS = 6000;       // time for the pump to pull down after the job starts, before the notice
var VG_DISPLAY_KEEP_MS = 30000;   // a display seen this recently still counts (covers a short WiFi gap)
function vgDisplaysOn(now) {
  return VG.displays > 0 && VG.displaysAt > 0 && now - VG.displaysAt <= VG_DISPLAY_KEEP_MS ? VG.displays : 0;
}
function vgGuardOn() {
  var cfg = VG.cfg;
  if (!cfg || cfg.guardMode === 'off') return false;
  if (cfg.checkWhen === 'auto') return true;        // decided per job, in vgGuard
  if (!pluginContext.overlay || cfg.pinned) return true;
  if (cfg.checkWhen === 'always') return true;
  return cfg.checkWhen === 'display' && vgDisplaysOn(Date.now()) > 0;
}

// ---- What the machine is doing, for the picture in the settings window ----
// Read-only: positions as a share of the travel ($130, $132), the machine
// status and the job status. Nothing is ever sent to the machine from here.
function vgAxisShare(pos, travel) {
  if (typeof pos !== 'number' || !isFinite(pos) || typeof travel !== 'number' || !(travel > 0)) return null;
  var f = pos <= 0 ? 1 + pos / travel : pos / travel;
  return Math.round(Math.min(1, Math.max(0, f)) * 1000) / 1000;
}
function vgMachine(now) {
  var st = null;
  try { st = pluginContext.getServerState(); } catch (e) { st = null; }
  if (!st) return null;
  if (!VG.travel || now - VG.travel.at > 30000) {
    var tx = null, tz = null;
    try { tx = pluginContext.getFirmwareSetting(130); tz = pluginContext.getFirmwareSetting(132); } catch (e2) { tx = null; tz = null; }
    VG.travel = { at: now, x: tx, z: tz };
  }
  var mp = st.mpos || null;
  return {
    status: String(st.machineStatus || ''),
    job: st.jobStatus ? String(st.jobStatus) : '',
    x: mp ? vgAxisShare(mp.x, VG.travel.x) : null,
    z: mp ? vgAxisShare(mp.z, VG.travel.z) : null
  };
}

function vgGuard(now) {
  var cfg = VG.cfg;
  if (!cfg || !pluginContext.http) return;
  if (!vgGuardOn()) {
    // The last shop display going off ends the check in the middle of a job.
    if (VG.guardWasOn && VG.prevJob === 'running' && cfg.guardMode !== 'off') {
      pluginContext.showNotice('Vacuum check is off now',
        'No shop display is on and the mini gauge is not pinned, so the rest of this job runs without the vacuum check. Pin the mini gauge or switch a display on to check again.', {});
    }
    VG.guardWasOn = false;
    VG.weakSince = 0; VG.actedThisEpisode = false; VG.offlineNoticed = false; VG.prevJob = ''; return;
  }
  VG.guardWasOn = true;
  var state = pluginContext.getServerState();
  var job = state && state.jobStatus ? String(state.jobStatus) : '';
  var running = job === 'running';

  if (!running) {
    // A paused job keeps the episode, so resuming into weak vacuum acts again
    // only after the vacuum has recovered once or the delay has run anew.
    VG.weakSince = 0;
    if (job !== 'paused') { VG.actedThisEpisode = false; VG.offlineNoticed = false; VG.auto.startAt = 0; VG.auto.armed = false; VG.auto.noticed = false; }
    VG.prevJob = job;
    return;
  }
  var jobStarted = VG.prevJob !== 'running' && VG.prevJob !== 'paused';
  if (VG.prevJob === 'paused') VG.actedThisEpisode = false;
  VG.prevJob = job;

  var fresh = VG.lastOkAt > 0 && now - VG.lastOkAt <= VG_STALE_MS;

  // "Vacuum jobs only": a job is checked once it has had holding
  // vacuum. A job that starts with the pump off is taken as a clamp job: it
  // runs unchecked, and the user is told once. Switching the pump on later
  // arms the check for the rest of the job.
  if (cfg.checkWhen === 'auto') {
    var au = VG.auto;
    if (jobStarted || !au.startAt) { au.startAt = now; au.armed = false; au.noticed = false; }
    if (!au.armed) {
      if (fresh && VG.inHg <= cfg.minVac) {
        au.armed = true;
      } else {
        VG.weakSince = 0;
        if (!au.noticed && now - au.startAt >= VG_AUTO_GRACE_MS && (fresh || VG.misses >= VG_MISSES)) {
          au.noticed = true;
          pluginContext.showNotice('Vacuum check is off for this job',
            fresh
              ? 'The vacuum was off when the job started, so this job runs without the vacuum check. If the work is held by vacuum, stop and switch the pump on.'
              : 'There is no reading from the vacuum gauge, so this job runs without the vacuum check.',
            fresh ? { 'Reading': vgFmt(VG.inHg), 'Minimum': vgFmt(cfg.minVac) } : { 'Gauge': cfg.device, 'Problem': VG.lastError || 'No reply' });
        }
        return;
      }
    }
  }

  if (!fresh) {
    // A lost WiFi link is not lost vacuum: say so, never hold for it.
    VG.weakSince = 0;
    // Only after the gauge was really asked a few times: right after a start,
    // or after ncSender was busy for a while, an old reading says nothing.
    if (!VG.offlineNoticed && VG.misses >= VG_MISSES && now - VG.lastOkAt > 8000) {
      VG.offlineNoticed = true;
      pluginContext.showNotice(VG.noSensor ? 'Vacuum sensor not connected' : 'Vacuum gauge offline',
        (VG.noSensor ? 'The vacuum gauge gets no signal from its sensor.' : 'No reading from the vacuum gauge.') + ' The job is still running and the vacuum is not being watched.',
        { 'Gauge': cfg.device, 'Problem': VG.lastError || 'No reply' });
    }
    return;
  }
  VG.offlineNoticed = false;

  var weak = VG.inHg > cfg.minVac;
  if (!weak) { VG.weakSince = 0; VG.actedThisEpisode = false; return; }
  if (!VG.weakSince) VG.weakSince = now;
  if (VG.actedThisEpisode || now - VG.weakSince < cfg.guardDelaySec * 1000) return;

  VG.actedThisEpisode = true;
  VG.lastActionAt = now;
  vgOverlayShow();
  var details = { 'Reading': vgFmt(VG.inHg), 'Minimum': vgFmt(cfg.minVac) };
  var machine = String(state.machineStatus || '');
  if (cfg.guardMode === 'stop') {
    VG.lastAction = 'stop';
    vgStartStop(now, state, details);
  } else if (cfg.guardMode === 'park' && machine.indexOf('Hold') !== 0 && machine.indexOf('Door') !== 0) {
    // Safety-door command: the controller holds, stops the spindle and, when
    // its parking cycle is enabled ($41), retracts Z. ncSender marks the job
    // paused and Resume brings Z back down and restarts the spindle. This is
    // the same command ncSender's own "Park on Pause" setting sends.
    VG.lastAction = 'park';
    var p41 = null;
    try { p41 = pluginContext.getFirmwareSetting(41); } catch (e41) { p41 = null; }
    var parking = typeof p41 === 'number' ? (Math.floor(p41) % 2 === 1) : null;
    pluginContext.sendCommand('\x84', '0x84 (Park - vacuum low)');
    details['Controller parking ($41)'] = parking === null ? 'unknown' : (parking ? 'on' : 'off');
    pluginContext.showNotice('Vacuum low - job paused',
      parking === false
        ? 'The vacuum dropped below the minimum, so the job was paused and the spindle was stopped. Z was not raised, because parking is switched off in the controller ($41). Restore the vacuum, then press Resume.'
        : 'The vacuum dropped below the minimum, so the job was paused: the controller stops the spindle and parks Z. Restore the vacuum, then press Resume. The spindle restarts and Z returns before cutting continues.',
      details);
  } else if (cfg.guardMode === 'hold' && machine.indexOf('Hold') !== 0) {
    VG.lastAction = 'hold';
    pluginContext.sendCommand('!', '! (Feed Hold - vacuum low)');
    pluginContext.showNotice('Vacuum low - feed hold sent',
      'The vacuum dropped below the minimum while the job was running, so the machine was put on feed hold. The spindle is still turning. Restore the vacuum, then resume.',
      details);
  } else {
    VG.lastAction = 'warn';
    var held = machine.indexOf('Hold') === 0 || machine.indexOf('Door') === 0;
    pluginContext.showNotice('Vacuum low',
      held && cfg.guardMode !== 'warn'
        ? 'The vacuum is below the minimum. The machine is already on hold, so nothing was sent.'
        : 'The vacuum is below the minimum while the job is running. The job has not been paused.',
      details);
  }
}

// ---- Stop the job, switch the spindle off, raise Z ----------------------
//
// pluginContext.stopJob() ends the job, sends a feed hold, waits until the
// axes are at rest and then soft-resets the controller. The reset switches
// the spindle and coolant off. Only after the controller has been Idle for a
// while (so the reset is certainly over) is M5 sent again and Z raised.
// A jog sent before the reset would be cut off by it and raise an alarm.

var VG_STOP_MIN_MS = 2000;      // never move sooner than this after stopJob
var VG_STOP_IDLE_MS = 1000;     // controller must report Idle this long
var VG_STOP_TIMEOUT_MS = 20000; // give up waiting for Idle after this
var VG_Z_TOP_MARGIN = 1;        // never raise above machine Z = -1 mm

function vgStartStop(now, state, details) {
  if (VG.seq) return;
  VG.seq = { startedAt: now, idleSince: 0, line: state && state.line ? state.line : 0, details: details };
  pluginContext.stopJob();
}

// How far Z may go up from machine position z (mm). Machine Z is 0 at the
// top after homing and negative below it. If the position is not below the
// top margin, the machine is either at the top or not homed: do not move.
function vgLiftFor(z, liftMm) {
  if (typeof z !== 'number' || !isFinite(z) || liftMm <= 0) return 0;
  var room = -VG_Z_TOP_MARGIN - z;
  if (room <= 0) return 0;
  return Math.round(Math.min(liftMm, room) * 1000) / 1000;
}

// Reads ncSender's Safe Z height (Settings, the same value $SAFEZ and Park
// use) so the raise can go to it. Asked again every 15 s so a change in
// ncSender is picked up. If it cannot be read, the fixed distance is used.
var VG_SAFEZ_DEFAULT = -5, VG_SAFEZ_EVERY_MS = 15000, VG_SAFEZ_MAX_AGE_MS = 120000;
function vgSafeZStep(now) {
  var sz = VG.safeZ;
  if (!pluginContext.http || !VG.cfg || !vgGuardOn() || VG.cfg.guardMode !== 'stop' || VG.cfg.raiseTo !== 'safez') return;
  if (sz.busy && now - sz.askedAt < 5000) return;
  if (sz.askedAt && now - sz.askedAt < VG_SAFEZ_EVERY_MS) return;
  sz.busy = true;
  sz.askedAt = now;
  pluginContext.http.request({ url: 'http://127.0.0.1:' + VG.port + '/api/settings/safeZHeight', method: 'GET', timeoutMs: 3000 }, function (res) {
    sz.busy = false;
    var v = null;
    try { if (res && res.ok) v = JSON.parse(res.body).value; } catch (e) { v = null; }
    if (typeof v === 'string') v = parseFloat(v);
    // ncSender only stores Safe Z once it has been changed; until then it
    // answers "not found" and uses its default, -5 mm.
    if (v === null && res && res.status === 404 && String(res.body || '').indexOf('safeZHeight') >= 0) v = VG_SAFEZ_DEFAULT;
    if (typeof v === 'number' && isFinite(v)) { sz.value = Math.min(0, v); sz.at = Date.now(); sz.error = null; }
    else sz.error = 'Could not read Safe Z from ncSender';
  });
}

// Safe Z if it is known and fresh, otherwise null.
function vgSafeZNow(now) {
  var sz = VG.safeZ;
  if (!VG.cfg || VG.cfg.raiseTo !== 'safez') return null;
  if (sz.value === null || now - sz.at > VG_SAFEZ_MAX_AGE_MS) return null;
  return sz.value;
}

// Asks ncSender whether the machine is homed (its own server state; the
// state handed to plugins does not carry it). Read only.
var VG_HOMED_WAIT_MS = 4000;
function vgAskHomed(seq, now) {
  seq.homedAsked = now;
  seq.homedDone = false;
  seq.homed = null;
  var sent = false;
  try {
    if (pluginContext.http && VG.port) {
      sent = pluginContext.http.request({ url: 'http://127.0.0.1:' + VG.port + '/api/server-state', method: 'GET', timeoutMs: 3000 }, function (res) {
        var h = null;
        try { if (res && res.ok) h = JSON.parse(res.body).machineState.homed; } catch (e) { h = null; }
        seq.homed = h === true ? true : h === false ? false : null;
        seq.homedDone = true;
      }) !== false;
    }
  } catch (e2) { sent = false; }
  if (!sent) seq.homedDone = true;
}

function vgFinishStop(now, outcome, liftedMm) {
  var seq = VG.seq;
  VG.seq = null;
  VG.lastStop = { at: now, outcome: outcome, liftedMm: liftedMm, line: seq.line };
  var details = seq.details || {};
  if (seq.line) details['Stopped at line'] = String(seq.line);
  var msg;
  if (outcome === 'lifted' || outcome === 'safez') {
    details['Z raised'] = liftedMm + ' mm';
    if (outcome === 'safez') details['Raised to'] = 'Safe Z (machine Z ' + seq.safeZ + ' mm)';
    msg = 'The vacuum dropped below the minimum, so the job was stopped, the spindle was switched off and Z was raised' + (outcome === 'safez' ? ' to the Safe Z height' : '') + '. The job is ended, not paused. Restore the vacuum, check the workpiece, then start again from the stopped line.';
  } else if (outcome === 'atsafez') {
    msg = 'The vacuum dropped below the minimum, so the job was stopped and the spindle was switched off. Z was not moved: it is already at or above the Safe Z height.';
  } else if (outcome === 'nolift') {
    msg = 'The vacuum dropped below the minimum, so the job was stopped and the spindle was switched off. Z was not raised: the machine is at the top of its travel, is not homed, or the raise distance is set to 0.';
  } else if (outcome === 'nothome') {
    msg = 'The vacuum dropped below the minimum, so the job was stopped and the spindle was switched off. Z was not raised: the machine is not homed, so its Z position is not known. Home the machine before the next job.';
  } else if (outcome === 'newjob') {
    msg = 'The vacuum dropped below the minimum and the job was stopped. A job was started again before Z could be raised, so Z was not moved.';
  } else if (outcome === 'alarm') {
    msg = 'The vacuum dropped below the minimum and the job was stopped, but the controller is in an alarm state, so Z was not raised. Check the machine before moving it.';
  } else {
    msg = 'The vacuum dropped below the minimum and a stop was sent, but the controller did not report Idle in time, so Z was not raised. Check that the spindle has stopped.';
  }
  pluginContext.showNotice('Vacuum lost - job stopped', msg, details);
}

function vgStopStep(now) {
  var seq = VG.seq;
  if (!seq) return;
  var state = pluginContext.getServerState();
  var machine = String(state && state.machineStatus ? state.machineStatus : '');
  var elapsed = now - seq.startedAt;

  // The raise is only for a machine at rest after the stop. If a job is
  // running again (started by hand before the sequence ended), nothing more
  // is sent: no M5 and no move may ever go into a running job.
  var job = state && state.jobStatus ? String(state.jobStatus) : '';
  var jobOn = job === 'running' || job === 'paused';
  if (!jobOn) seq.jobEnded = true;
  else if (seq.jobEnded) { vgFinishStop(now, 'newjob', 0); return; }

  if (machine.indexOf('Alarm') === 0 && elapsed >= VG_STOP_MIN_MS) { vgFinishStop(now, 'alarm', 0); return; }
  if (machine.indexOf('Idle') === 0) { if (!seq.idleSince) seq.idleSince = now; }
  else seq.idleSince = 0;

  if (!jobOn && elapsed >= VG_STOP_MIN_MS && seq.idleSince && now - seq.idleSince >= VG_STOP_IDLE_MS) {
    // Spindle off first; the raise follows on the next tick so the two
    // commands cannot overtake each other.
    if (!seq.m5Sent) { seq.m5Sent = true; pluginContext.sendCommand('M5', 'M5 (Spindle off - vacuum lost)'); return; }
    // Z is only raised on a homed machine: without homing the machine
    // position is a guess. ncSender is asked now, after the stop, so the
    // answer is fresh. Only a clear "not homed" holds the raise back; an
    // older ncSender that does not say goes on as before.
    if (!seq.homedAsked) { vgAskHomed(seq, now); return; }
    if (!seq.homedDone && now - seq.homedAsked < VG_HOMED_WAIT_MS) return;
    if (seq.homed === false) { vgFinishStop(now, 'nothome', 0); return; }
    var z = state && state.mpos ? state.mpos.z : null;
    var safeZ = vgSafeZNow(now);
    if (safeZ !== null && typeof z === 'number' && isFinite(z)) {
      // Go to ncSender's Safe Z height (machine coordinates). Never downwards.
      seq.safeZ = safeZ;
      var up = Math.round((safeZ - z) * 1000) / 1000;
      if (up > 0.01) {
        pluginContext.sendCommand('$J=G53 G21 G90 Z' + safeZ + ' F1500', 'Raise Z to Safe Z ' + safeZ + ' (vacuum lost)');
        vgFinishStop(now, 'safez', up);
      } else {
        vgFinishStop(now, 'atsafez', 0);
      }
      return;
    }
    var lift = vgLiftFor(z, VG.cfg ? VG.cfg.liftMm : 0);
    if (lift > 0) {
      var target = Math.round((z + lift) * 1000) / 1000;
      pluginContext.sendCommand('$J=G53 G21 G90 Z' + target + ' F1500', 'Raise Z ' + lift + ' mm (vacuum lost)');
      vgFinishStop(now, 'lifted', lift);
    } else {
      vgFinishStop(now, 'nolift', 0);
    }
    return;
  }
  if (elapsed >= VG_STOP_TIMEOUT_MS) vgFinishStop(now, 'timeout', 0);
}

// ---- Floating panel (ncSender Pro 2.0.317+) -----------------------------
// The panel page (overlay.html) polls onRequest for its data. The panel is
// frameless: the page draws the gauge at the chosen size in the bottom-right
// of a fixed 320 x 210 box, and "shape" tells ncSender which part of that box
// is the gauge, so the rest stays click-through.
//
// "Pinned" is a plugin setting. Saving a setting restarts this script, so the
// state is applied once after every start: pinned shows the panel on every
// screen, unpinned hides it on every screen.

function vgPanelShape(size) {
  var w = Math.min(VG_PANEL_W, Math.max(VG_PANEL_MIN_W, size));
  var h = Math.round(w * VG_BASE_H / VG_BASE_W);
  return 'inset(' + (VG_PANEL_H - h) + 'px 0px 0px ' + (VG_PANEL_W - w) + 'px round 12px)';
}

function vgPanelApply() {
  if (VG.panelApplied || !pluginContext.overlay || !VG.cfg) return;
  VG.panelApplied = true;
  if (VG.cfg.pinned) {
    pluginContext.overlay.set({ shape: vgPanelShape(VG.cfg.miniSize) });
    pluginContext.overlay.show();
  } else {
    pluginContext.overlay.hide();
  }
}

function vgOverlaySummary(now) {
  if (!pluginContext.overlay) return;
  var fresh = VG.lastOkAt > 0 && now - VG.lastOkAt <= VG_STALE_MS;
  var text = fresh ? vgFmt(VG.inHg) : 'No signal';
  if (text === VG.summary) return;
  VG.summary = text;
  pluginContext.overlay.set({ summary: text });
}

// Count each time the reading goes from live to lost.
function vgDiagStep(now) {
  var d = VG.diag;
  if (d.online && Math.max(VG.lastOkAt, VG.seenAt) > 0 && !vgAlive(now) && VG.misses > 0) {
    d.online = false;
    d.dropouts++;
    d.lastDropAt = Math.max(VG.lastOkAt, VG.seenAt);
    d.lastDropMs = 0;
    d.lastDropError = VG.lastError;
  }
}

function vgOverlayShow() {
  // Only a pinned gauge is brought back; an unpinned one stays hidden.
  try { if (pluginContext.overlay && VG.cfg && VG.cfg.pinned) pluginContext.overlay.show(); } catch (e) { VG.guardError = String(e && e.message ? e.message : e); }
}

/* ---------- firmware updates over WiFi ----------
 *
 * The gauge (1.11+) and the shop displays (CoreS3 1.15+, Waveshare 1.10+) take
 * new firmware over WiFi. The plugin reads the web flasher's list of versions,
 * downloads the firmware file into a hidden folder of ncSender's file library,
 * and sends it to the device on the shop network. The device checks the
 * checksum and that the file is for it, keeps its settings and restarts.
 *
 * Never while a job is running or paused. One device at a time.
 */
var VG_FW_SITE = 'https://gedas-dev.github.io/ncsender-plugin-vacuum-gauge/flasher/';
var VG_FW_DIR = '.vacuum-gauge-firmware/';
var VG_FW_LIST_MS = 10 * 60 * 1000;      // read the list again after this
var VG_FW_SEND_MS = 180000;              // the whole file must arrive within this
var VG_FW_BACK_MS = 90000;               // the device must be back with the new version within this
var VG_FW_KINDS = { gauge: 'gauge', 'display-cores3': 'cores3', 'display-ws5b': 'ws5b' };
var VG_FW_NAMES = { gauge: 'Gauge', cores3: 'M5Stack CoreS3 Lite', ws5b: 'Waveshare ESP32-S3-Touch-LCD-5B' };
var VG_FW_CHIPS = { esp32: 'ESP32', esp32s2: 'ESP32-S2', esp32s3: 'ESP32-S3', esp32c3: 'ESP32-C3', esp32c6: 'ESP32-C6' };

VG.gaugeOta = false;
VG.gaugeChip = null;
VG.screens = [];
VG.screensAt = 0;
VG.fw = { list: null, listAt: 0, listAsking: false, listError: null, job: null, last: null };

// "1.10" > "1.9": compares the numbers, not the text.
function vgVersionNewer(a, b) {
  var x = String(a || '').split('.'), y = String(b || '').split('.');
  for (var i = 0; i < Math.max(x.length, y.length); i++) {
    var p = parseInt(x[i] || '0', 10), q = parseInt(y[i] || '0', 10);
    if (isNaN(p) || isNaN(q)) return false;
    if (p !== q) return p > q;
  }
  return false;
}

// The flasher's manifest.json, reduced to what an update needs:
// { kind: { version, builds: { 'ESP32-S3': { path, size, md5 } } } }
function vgFwParse(body) {
  var j = JSON.parse(body);
  var out = {};
  var list = j && j.firmwares;
  if (!list || typeof list.length !== 'number') throw new Error('No firmware list');
  for (var i = 0; i < list.length; i++) {
    var f = list[i];
    var kind = f && VG_FW_KINDS.hasOwnProperty(f.id) ? VG_FW_KINDS[f.id] : null;
    if (!kind || typeof f.version !== 'string' || !/^\d{1,3}(\.\d{1,3}){0,2}$/.test(f.version)) continue;
    var builds = {};
    for (var chip in (f.builds || {})) {
      if (!f.builds.hasOwnProperty(chip)) continue;
      var a = f.builds[chip] && f.builds[chip].app;
      if (!a || typeof a.path !== 'string' || !/^firmware\/[a-z0-9.\-]+\/ESP32(-[A-Z0-9]{2})?\/app\.bin$/.test(a.path)) continue;
      if (typeof a.md5 !== 'string' || !/^[0-9a-f]{32}$/.test(a.md5)) continue;
      if (typeof a.size !== 'number' || a.size < 4096 || a.size > 8 * 1024 * 1024) continue;
      builds[chip] = { path: a.path, size: a.size, md5: a.md5 };
    }
    out[kind] = { version: f.version, builds: builds };
  }
  return out;
}

function vgFwFetchList(now) {
  var fw = VG.fw;
  if (fw.listAsking || !pluginContext.http) return;
  if (fw.listAt && now - fw.listAt < VG_FW_LIST_MS) return;
  fw.listAsking = true;
  fw.listAt = now;
  var asked = false;
  try {
    asked = pluginContext.http.request({ url: VG_FW_SITE + 'manifest.json', timeoutMs: 15000 }, function (res) {
      fw.listAsking = false;
      if (!res || !res.ok) { fw.listError = 'Could not read the list of versions'; fw.listAt = Date.now() - VG_FW_LIST_MS + 60000; return; }
      try { fw.list = vgFwParse(res.body); fw.listError = null; }
      catch (e) { fw.listError = 'The list of versions could not be read'; }
    }) !== false;
  } catch (e2) { asked = false; }
  if (!asked) { fw.listAsking = false; fw.listError = 'Could not read the list of versions'; }
}

// Every device that can be seen now, and what can be done with it.
function vgFwDevices(now) {
  var out = [];
  if (vgAlive(now) || (VG.fw.job && VG.fw.job.id === 'gauge')) {
    out.push({ id: 'gauge', kind: 'gauge', ip: VG.ip, fw: VG.gaugeFw, chip: VG.gaugeChip ? VG_FW_CHIPS[VG.gaugeChip] || null : null, ota: VG.gaugeOta });
  }
  var screens = now - VG.screensAt <= 20000 ? VG.screens : [];
  for (var i = 0; i < screens.length; i++) {
    var sc = screens[i];
    out.push({ id: 'screen:' + sc.ip, kind: sc.kind, ip: sc.ip, fw: sc.fw, chip: 'ESP32-S3', ota: !!(sc.kind && sc.fw) });
  }
  // A screen being updated restarts and drops off the gauge's list for a moment.
  var job = VG.fw.job;
  if (job && job.id !== 'gauge') {
    var seen = false;
    for (var k = 0; k < out.length; k++) if (out[k].id === job.id) seen = true;
    if (!seen) out.push({ id: job.id, kind: job.kind, ip: job.ip, fw: null, chip: 'ESP32-S3', ota: true });
  }
  // A device whose update failed and that isn't answering now stays listed, so the reason can be read.
  var last = VG.fw.last;
  if (!job && last && !last.ok) {
    var listed = false;
    for (var q = 0; q < out.length; q++) if (out[q].id === last.id) listed = true;
    if (!listed) out.push({ id: last.id, kind: last.kind, ip: last.ip, fw: null, chip: null, ota: true, offline: true });
  }
  // The gauge first, then the screens by address, so the rows don't jump.
  out.sort(function (a, b) { return a.id === 'gauge' ? -1 : b.id === 'gauge' ? 1 : (a.ip < b.ip ? -1 : a.ip > b.ip ? 1 : 0); });
  var list = VG.fw.list;
  for (var n = 0; n < out.length; n++) {
    var d = out[n];
    var entry = list && d.kind ? list[d.kind] : null;
    var build = entry && d.chip ? entry.builds[d.chip] : null;
    d.name = VG_FW_NAMES[d.kind] || 'Display';
    d.latest = entry ? entry.version : null;
    d.update = !!(d.ota && build && d.fw && vgVersionNewer(entry.version, d.fw));
    d.state = job && job.id === d.id ? job.state : d.offline ? 'offline' : (!d.ota ? 'usb' : (!list ? 'unknown' : (d.update ? 'available' : (build ? 'current' : 'unknown'))));
    d.pct = job && job.id === d.id ? job.pct : null;
    d.error = VG.fw.last && VG.fw.last.id === d.id && !job ? VG.fw.last.error : null;
    d.done = VG.fw.last && VG.fw.last.id === d.id && !job ? VG.fw.last.ok : null;
  }
  return out;
}

// Why an update can't start now, or null.
function vgFwBlocked(now) {
  var m = vgMachine(now);
  var job = m ? String(m.job || '').toLowerCase() : '';
  var status = m ? String(m.status || '').toLowerCase() : '';
  if (job === 'running' || job === 'paused' || status.indexOf('run') === 0 || status.indexOf('hold') === 0 || status.indexOf('jog') === 0)
    return 'Not while a job is running or the machine is moving';
  if (VG.seq) return 'Not while the job is being stopped';
  return null;
}

function vgFwStart(id, now) {
  if (!pluginContext.http || typeof pluginContext.http.download !== 'function' || typeof pluginContext.http.upload !== 'function')
    return { ok: false, error: 'This ncSender version cannot send firmware' };
  if (VG.fw.job) return { ok: false, error: 'Another update is still running' };
  var why = vgFwBlocked(now);
  if (why) return { ok: false, error: why };
  var dev = null, list = vgFwDevices(now);
  for (var i = 0; i < list.length; i++) if (list[i].id === id) dev = list[i];
  if (!dev || dev.offline) return { ok: false, error: 'That device is not answering' };
  if (!dev.update) return { ok: false, error: dev.ota ? 'There is no newer version for it' : 'Flash it once over USB with the web flasher' };
  var ip = vgPrivateIp(dev.ip);
  if (!ip) return { ok: false, error: 'Its address is not known' };
  var build = VG.fw.list[dev.kind].builds[dev.chip];
  var file = VG_FW_DIR + dev.kind + '-' + dev.chip + '.bin';
  var job = { id: dev.id, kind: dev.kind, ip: ip, from: dev.fw, to: VG.fw.list[dev.kind].version, state: 'downloading', pct: 0, at: now, sentAt: 0 };
  VG.fw.job = job;
  VG.fw.last = null;
  var finish = function (ok, error) {
    if (VG.fw.job !== job) return;
    VG.fw.last = { id: job.id, kind: job.kind, ip: job.ip, ok: ok, error: error || null, to: job.to };
    VG.fw.job = null;
  };
  var started = false;
  try {
    started = pluginContext.http.download({ url: VG_FW_SITE + build.path, timeoutMs: 120000 }, file, function (res) {
      if (VG.fw.job !== job) return;
      if (!res || !res.ok) { finish(false, 'The firmware could not be downloaded'); return; }
      if (typeof res.size === 'number' && res.size !== build.size) { finish(false, 'The downloaded firmware has the wrong size'); return; }
      if (vgFwBlocked(Date.now())) { finish(false, vgFwBlocked(Date.now())); return; }
      job.state = 'sending';
      job.pct = 0;
      job.sentAt = Date.now();
      var sent = false;
      try {
        sent = pluginContext.http.upload(file, {
          method: 'POST', url: 'http://' + ip + '/api/update', timeoutMs: VG_FW_SEND_MS,
          headers: { 'Content-Type': 'application/octet-stream', 'X-Firmware-Kind': dev.kind, 'X-Firmware-MD5': build.md5 }
        }, function (up) {
          if (VG.fw.job !== job) return;
          var answer = null;
          try { answer = up && up.body ? JSON.parse(up.body) : null; } catch (ej) { answer = null; }
          if (!up || !up.ok || !answer || answer.ok !== true) {
            var e = answer && typeof answer.error === 'string' && answer.error ? answer.error.substring(0, 120) : 'The device did not take the firmware';
            finish(false, e);
            return;
          }
          job.state = 'restarting';
          job.pct = 100;
          job.backBy = Date.now() + VG_FW_BACK_MS;
        }) !== false;
      } catch (eu) { sent = false; }
      if (!sent) finish(false, 'The firmware could not be sent');
    }) !== false;
  } catch (ed) { started = false; }
  if (!started) { finish(false, 'The firmware could not be downloaded'); return { ok: false, error: 'The firmware could not be downloaded' }; }
  return { ok: true };
}

// After a good send: done once the device answers with the new version.
function vgFwStep(now) {
  var job = VG.fw.job;
  if (!job) return;
  var fin = function (ok, error) { VG.fw.last = { id: job.id, kind: job.kind, ip: job.ip, ok: ok, error: error || null, to: job.to }; VG.fw.job = null; };
  if (job.state === 'restarting') {
    var fw = null;
    if (job.id === 'gauge') fw = Math.max(VG.lastOkAt, VG.seenAt) > job.at && vgAlive(now) ? VG.gaugeFw : null;
    else for (var i = 0; i < VG.screens.length; i++) if ('screen:' + VG.screens[i].ip === job.id && now - VG.screensAt <= 20000) fw = VG.screens[i].fw;
    if (fw && fw === job.to) { fin(true); return; }
    if (now > job.backBy) fin(false, fw ? 'It restarted with version ' + fw + ', not ' + job.to : 'It did not come back after the update. Check that it is switched on.');
    return;
  }
  // Downloading or sending that never ends (ncSender should call back; this is a backstop).
  if (now - job.at > 120000 + VG_FW_SEND_MS + 30000) fin(false, 'The update took too long');
}

// ---------- finding the gauge on the network ----------
// "Find" asks every address of one private network (for example 192.168.1.1 to .254) for /api/vacuum,
// which the gauge answers with "kind":"gauge" (or with "sensor not connected" before its sensor is wired).
// Only when the window asks. At most VG_SCAN_BATCH questions are out at once. Nothing is changed on what is found.
var VG_SCAN_BATCH = 48;
var VG_SCAN_TIMEOUT_MS = 1500;
var VG_SCAN_STALE_MS = 6000;
var VG_SCAN_MAX_FOUND = 20;
var vgScan = { prefix: '', running: false, gen: 0, next: 1, out: [], done: 0, found: [], endedAt: 0, error: null };

function vgScanPrefix(text) {
  var m = /^\s*(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\.\d{1,3})?\s*$/.exec(typeof text === 'string' ? text : '');
  if (!m) return null;
  var a = +m[1], b = +m[2], c = +m[3];
  if (a > 255 || b > 255 || c > 255) return null;
  if (!(a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))) return null;
  return a + '.' + b + '.' + c;
}

function vgScanStart(text, now) {
  var prefix = vgScanPrefix(text);
  if (!pluginContext.http) { vgScan.error = 'Not available on this ncSender version'; return; }
  if (!prefix) { vgScan.error = 'Enter a home network address, for example 192.168.1 (it starts with 192.168, 10 or 172.16 to 172.31).'; return; }
  if (vgScan.running) return;
  vgScan = { prefix: prefix, running: true, gen: vgScan.gen + 1, next: 1, out: [], done: 0, found: [], endedAt: 0, error: null };
  vgScanPump(now);
}

function vgScanPump(now) {
  while (vgScan.running && vgScan.out.length < VG_SCAN_BATCH && vgScan.next <= 254) vgScanAsk(vgScan.prefix + '.' + (vgScan.next++), now);
  if (vgScan.running && vgScan.next > 254 && !vgScan.out.length) { vgScan.running = false; vgScan.endedAt = now; }
}

function vgScanAsk(ip, now) {
  var gen = vgScan.gen;
  var call = { ip: ip, at: now, over: false };
  var finish = function (res) {
    if (call.over || gen !== vgScan.gen) return;
    call.over = true;
    var i = vgScan.out.indexOf(call);
    if (i >= 0) vgScan.out.splice(i, 1);
    vgScan.done++;
    var found = vgScanFound(ip, res);
    if (found && vgScan.found.length < VG_SCAN_MAX_FOUND) vgScan.found.push(found);
    vgScanPump(Date.now());
  };
  vgScan.out.push(call);
  var sent = false;
  try { sent = pluginContext.http.request({ url: 'http://' + ip + '/api/vacuum', timeoutMs: VG_SCAN_TIMEOUT_MS }, finish) !== false; } catch (e) { sent = false; }
  if (!sent) finish(null);
}

function vgScanFound(ip, res) {
  if (!res || typeof res.body !== 'string') return null;
  var body = null;
  try { body = JSON.parse(res.body); } catch (e) { return null; }
  if (!body || typeof body !== 'object') return null;
  var noSensor = res.status === 503 && body.error === 'sensor not connected';
  if (!noSensor && !(res.ok && body.kind === 'gauge')) return null;
  var current = VG.cfg && typeof VG.cfg.device === 'string' ? VG.cfg.device.replace(/^https?:\/\//, '').replace(/[\/:].*$/, '').toLowerCase() : '';
  return {
    ip: ip,
    name: typeof body.name === 'string' ? body.name.slice(0, 40) : '',
    fw: typeof body.fw === 'string' ? body.fw.slice(0, 16) : null,
    chip: typeof body.chip === 'string' ? body.chip.slice(0, 16) : null,
    inHg: typeof body.inHg === 'number' && isFinite(body.inHg) ? Math.round(body.inHg * 10) / 10 : null,
    noSensor: noSensor,
    used: current === ip || (!!VG.ip && VG.ip === ip)
  };
}

function vgScanTick(now) {
  if (!vgScan.running) return;
  for (var i = vgScan.out.length - 1; i >= 0; i--) {
    var call = vgScan.out[i];
    if (now - call.at >= VG_SCAN_STALE_MS) { call.over = true; vgScan.out.splice(i, 1); vgScan.done++; }
  }
  vgScanPump(now);
}

function vgScanStatus() {
  return { prefix: vgScan.prefix, running: vgScan.running, done: vgScan.done, total: vgScan.prefix ? 254 : 0, found: vgScan.found, error: vgScan.error };
}

// ---------- what a running job needs, kept over a restart of this script ----------
//
// ncSender starts this script anew each time a setting is saved, also in the
// middle of a job. Without this, a stop on its way would lose its M5 and its Z
// raise, and "Vacuum jobs only" would forget that the job has vacuum. It is
// written only when something in it changes, so a few times per job.
var VG_KEEP = { text: null, loaded: false };
var VG_KEEP_SEQ_MS = VG_STOP_TIMEOUT_MS + 10000;

function vgStorage() {
  var s = pluginContext.storage;
  return s && typeof s.get === 'function' && typeof s.set === 'function' ? s : null;
}
function vgJobNow() {
  var st = pluginContext.getServerState();
  var job = st && st.jobStatus ? String(st.jobStatus) : '';
  return job === 'running' || job === 'paused' ? job : '';
}
function vgRestore(now) {
  VG_KEEP.loaded = true;
  var st = vgStorage();
  if (!st) return;
  var k = st.get();
  if (!k || typeof k !== 'object' || k.v !== 1) return;
  VG_KEEP.text = JSON.stringify(k);
  // ncSender's own port, as its pages told it: without it a restart in the middle of a stop could not ask whether the machine is homed.
  if (typeof k.port === 'number' && k.port > 0 && k.port < 65536 && Math.floor(k.port) === k.port) VG.port = k.port;
  if (typeof k.ip === 'string' && k.device === (VG.cfg ? VG.cfg.device : '')) VG.ip = vgPrivateIp(k.ip);
  var s = k.seq;
  if (s && typeof s.startedAt === 'number' && now >= s.startedAt && now - s.startedAt < VG_KEEP_SEQ_MS) {
    VG.seq = { startedAt: s.startedAt, idleSince: 0, line: typeof s.line === 'number' ? s.line : 0,
      details: s.details && typeof s.details === 'object' ? s.details : {}, m5Sent: s.m5Sent === true, jobEnded: s.jobEnded === true };
    VG.lastAction = 'stop';
    VG.lastActionAt = s.startedAt;
  }
  // The rest belongs to the job that was on: only while one still is.
  if (!k.job || !vgJobNow()) return;
  VG.prevJob = k.job === 'paused' ? 'paused' : 'running';
  VG.actedThisEpisode = k.acted === true;
  VG.offlineNoticed = k.offline === true;
  var a = k.auto;
  if (a && typeof a.startAt === 'number' && a.startAt > 0 && a.startAt <= now) VG.auto = { startAt: a.startAt, armed: a.armed === true, noticed: a.noticed === true };
}
function vgKeep() {
  var st = vgStorage();
  if (!st) return;
  var s = VG.seq, job = vgJobNow();
  var k = { v: 1, device: VG.cfg ? VG.cfg.device : '', ip: VG.ip, port: VG.port,
    job: job && VG.prevJob ? VG.prevJob : '', acted: VG.actedThisEpisode, offline: VG.offlineNoticed,
    auto: job ? { startAt: VG.auto.startAt, armed: VG.auto.armed, noticed: VG.auto.noticed } : null,
    seq: s ? { startedAt: s.startedAt, line: s.line, details: s.details, m5Sent: !!s.m5Sent, jobEnded: !!s.jobEnded } : null };
  var text = JSON.stringify(k);
  if (text === VG_KEEP.text) return;
  VG_KEEP.text = text;
  st.set(k);
}

function vgTick() {
  var now = Date.now();
  if (!VG_KEEP.loaded) { try { vgRestore(now); } catch (e10) { VG.guardError = String(e10 && e10.message ? e10.message : e10); } }
  try { vgPoll(now); } catch (e) { VG.busy = false; VG.lastError = String(e && e.message ? e.message : e); }
  try { vgGuard(now); } catch (e2) { VG.guardError = String(e2 && e2.message ? e2.message : e2); }
  try { vgStopStep(now); } catch (e3) { VG.seq = null; VG.guardError = String(e3 && e3.message ? e3.message : e3); }
  try { vgSafeZStep(now); } catch (e7) { VG.safeZ.busy = false; VG.guardError = String(e7 && e7.message ? e7.message : e7); }
  try { vgScanTick(now); } catch (e9) { vgScan.running = false; vgScan.error = String(e9 && e9.message ? e9.message : e9); }
  try { vgFwStep(now); } catch (e8) { VG.fw.job = null; VG.guardError = String(e8 && e8.message ? e8.message : e8); }
  try { vgDiagStep(now); } catch (e6) { VG.guardError = String(e6 && e6.message ? e6.message : e6); }
  try { vgPanelApply(); } catch (e5) { VG.guardError = String(e5 && e5.message ? e5.message : e5); }
  try { vgKeep(); } catch (e11) { VG.guardError = String(e11 && e11.message ? e11.message : e11); }
  try { vgOverlaySummary(now); } catch (e4) { VG.guardError = String(e4 && e4.message ? e4.message : e4); }
}

// Called by ncSender for POST /api/plugins/community.vacuum-gauge/request
function onRequest(payload) {
  var action = payload && payload.action;
  var now = Date.now();
  // The plugin pages tell which port ncSender is on (needed to read Safe Z).
  var port = payload ? parseInt(payload.port, 10) : NaN;
  if (port > 0 && port < 65536 && port !== VG.port) { VG.port = port; VG.safeZ.askedAt = 0; }
  if (action === 'zero') {
    if (!pluginContext.http) return { ok: false, error: 'Not available on this ncSender version' };
    var target = vgTarget();
    if (!target) return { ok: false, error: 'Gauge address is not valid' };
    var asked = false, zero = VG.zero = { state: 'asking', error: null };
    try {
      asked = pluginContext.http.request({ url: target.origin + '/api/zero', method: 'POST', timeoutMs: 3000 }, function (res) {
        // The gauge refuses when the pump is on, and says why.
        var why = null;
        try { why = res && res.body ? JSON.parse(res.body).error : null; } catch (ej) { why = null; }
        zero.state = res && res.ok ? 'ok' : 'failed';
        zero.error = zero.state === 'ok' ? null : typeof why === 'string' && why ? why.substring(0, 120) : 'No reply from the gauge';
      }) !== false;
    } catch (ez) { asked = false; }
    if (!asked) { zero.state = 'failed'; zero.error = 'Could not reach the gauge'; }
    return asked ? { ok: true, zero: { state: zero.state, error: zero.error } } : { ok: false, error: 'Could not reach the gauge' };
  }
  if (action === 'zerostatus') return { ok: true, zero: { state: VG.zero.state, error: VG.zero.error } };
  if (action === 'scan' || action === 'scanstatus') {
    if (action === 'scan') vgScanStart(payload.network, now);
    return { scan: vgScanStatus() };
  }
  if (action === 'updates' || action === 'update') {
    vgFwFetchList(now);
    var started = action === 'update' ? vgFwStart(String(payload.id || ''), now) : null;
    return {
      ok: true,
      started: started,
      canSend: !!(pluginContext.http && typeof pluginContext.http.download === 'function' && typeof pluginContext.http.upload === 'function'),
      blocked: vgFwBlocked(now),
      listError: VG.fw.list ? null : VG.fw.listError,
      checking: !VG.fw.list && VG.fw.listAsking,
      flasher: VG_FW_SITE,
      devices: vgFwDevices(now),
      // For the Devices page: what the gauge itself reports.
      gauge: {
        ok: VG.lastOkAt > 0 && now - VG.lastOkAt <= VG_STALE_MS,
        noSensor: VG.noSensor && vgAlive(now),
        ip: VG.ip || null,
        address: VG.cfg ? VG.cfg.device : null,
        inHg: VG.lastOkAt > 0 && now - VG.lastOkAt <= VG_STALE_MS ? VG.inHg : null,
        rssi: VG.diag.rssi,
        uptimeSec: VG.diag.uptimeSec,
        restarts: VG.diag.restarts,
        dropouts: VG.diag.dropouts,
        error: VG.lastOkAt > 0 && now - VG.lastOkAt <= VG_STALE_MS ? null : (VG.lastError || 'No reply from the gauge')
      }
    };
  }
  var fresh = VG.lastOkAt > 0 && now - VG.lastOkAt <= VG_STALE_MS;
  return {
    ok: fresh,
    noSensor: !fresh && VG.noSensor && vgAlive(now),
    serverPolling: !!pluginContext.http,
    overlay: !!pluginContext.overlay,
    diag: {
      runningSec: Math.round((now - VG.diag.since) / 1000),
      gaugeUptimeSec: VG.diag.uptimeSec,
      rssi: VG.diag.rssi,
      minRssi: VG.diag.minRssi,
      restarts: VG.diag.restarts,
      dropouts: VG.diag.dropouts,
      lastDropAgoSec: VG.diag.lastDropAt ? Math.round((now - VG.diag.lastDropAt) / 1000) : null,
      lastDropSec: VG.diag.lastDropMs ? Math.round(VG.diag.lastDropMs / 100) / 10 : null,
      lastDropError: VG.diag.lastDropError,
      failedPolls: VG.diag.failedPolls,
      ip: VG.ip
    },
    inHg: fresh ? VG.inHg : null,
    kPa: fresh ? VG.inHg / VG_INHG_PER_KPA : null,
    volts: fresh ? VG.volts : null,
    ageMs: VG.lastOkAt ? now - VG.lastOkAt : null,
    error: fresh ? null : (VG.lastError || 'No reply from the gauge'),
    guard: {
      mode: VG.cfg ? VG.cfg.guardMode : 'off',
      active: vgGuardOn(),
      displays: vgDisplaysOn(now),
      displaysKnown: VG.displaysKnown,
      autoArmed: VG.cfg && VG.cfg.checkWhen === 'auto' && VG.auto.startAt ? VG.auto.armed : null,
      gaugeFw: VG.gaugeFw,
      weak: VG.weakSince > 0,
      lastAction: VG.lastAction,
      lastActionAgoMs: VG.lastActionAt ? now - VG.lastActionAt : null,
      stopping: !!VG.seq,
      lastStop: VG.lastStop,
      safeZ: vgSafeZNow(now),
      safeZError: VG.safeZ.value === null ? VG.safeZ.error : null
    },
    machine: vgMachine(now),
    cfg: VG.cfg
  };
}

// Note: pluginContext.log is deliberately not used anywhere in this file.
// Calling it crashes the packaged (native) ncSender build.
pluginContext.setInterval(vgTick, 250);
