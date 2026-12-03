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
  gaugeOta: false,   // the gauge firmware can be updated over WiFi (1.10 and newer)
  displayList: [],   // [{ ip, fw, kind }] of the displays reading the gauge, from the gauge
  // Firmware update over WiFi: one record per board, by its address.
  fw: { boards: {} },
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
    ota: j.ota === true,
    displayList: vgDisplayList(j.displayList)
  };
}

// The displays the gauge has seen. Only private addresses, at most six, so a
// reply can never point the plugin at another host.
function vgDisplayList(list) {
  var out = [], seen = {};
  if (Object.prototype.toString.call(list) !== '[object Array]') return out;
  for (var i = 0; i < list.length && out.length < 6; i++) {
    var d = list[i];
    if (!d || typeof d !== 'object') continue;
    var ip = vgPrivateIp(d.ip);
    if (!ip || seen[ip]) continue;
    seen[ip] = true;
    out.push({
      ip: ip,
      fw: typeof d.fw === 'string' && /^[0-9.]{1,10}$/.test(d.fw) ? d.fw : '',
      kind: typeof d.kind === 'string' && /^[a-z0-9]{1,9}$/i.test(d.kind) ? d.kind.toLowerCase() : ''
    });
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
  if (VG.busy && now - VG.busySince < 5000) return;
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
      if (!res || !res.ok) {
        var said = null;
        try { var eb = res && typeof res.body === 'string' && res.body.length < 300 ? JSON.parse(res.body) : null; said = eb && typeof eb.error === 'string' ? eb.error.substring(0, 60) : null; } catch (ee) { said = null; }
        VG.lastError = res && res.error ? String(res.error)
          : said ? 'Gauge: ' + said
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
        VG.gaugeOta = r.ota;
        VG.displayList = r.displayList;
      } catch (e) {
        VG.lastError = 'Unexpected reply from the gauge';
        d.failedPolls++;
      }
    });
  if (!started) { VG.busy = false; VG.lastError = 'Gauge address is not valid'; }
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
  if (!vgGuardOn()) { VG.weakSince = 0; VG.actedThisEpisode = false; VG.offlineNoticed = false; VG.prevJob = ''; return; }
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
        if (!au.noticed && now - au.startAt >= VG_AUTO_GRACE_MS) {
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
    if (!VG.offlineNoticed && now - VG.lastOkAt > 8000) {
      VG.offlineNoticed = true;
      pluginContext.showNotice('Vacuum gauge offline',
        'No reading from the vacuum gauge. The job is still running and the vacuum is not being watched.',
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
  if (d.online && VG.lastOkAt > 0 && now - VG.lastOkAt > VG_STALE_MS) {
    d.online = false;
    d.dropouts++;
    d.lastDropAt = VG.lastOkAt;
    d.lastDropMs = 0;
    d.lastDropError = VG.lastError;
  }
}

function vgOverlayShow() {
  // Only a pinned gauge is brought back; an unpinned one stays hidden.
  try { if (pluginContext.overlay && VG.cfg && VG.cfg.pinned) pluginContext.overlay.show(); } catch (e) { VG.guardError = String(e && e.message ? e.message : e); }
}

// ---- Firmware update over WiFi ----
// The window lists the gauge and the displays with their firmware and the
// newest version on GitHub, and can start an update. The board downloads and
// checks the file itself (gauge 1.10, CoreS3 1.12, Waveshare 1.9 and newer).
// Requests go only to the gauge address in the settings and to the display
// addresses the gauge reports. An update is refused while a job is running or
// paused, because the gauge (or display) is offline for about a minute.
var VG_FW_STATUS_MS = 1500, VG_FW_CHECK_MS = 30 * 60000, VG_FW_GONE_MS = 90000;
var VG_FW_HEADERS = { 'X-VacGauge-Update': '1' };
var VG_FW_KINDS = { cores3: 'Display (CoreS3)', ws5b: 'Display (Waveshare 5B)' };

function vgVersionCmp(a, b) {
  var x = String(a || '').split('.'), y = String(b || '').split('.');
  for (var i = 0; i < Math.max(x.length, y.length); i++) {
    var p = parseInt(x[i] || '0', 10) || 0, q = parseInt(y[i] || '0', 10) || 0;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

function vgJobOn() {
  var st = null;
  try { st = pluginContext.getServerState(); } catch (e) { st = null; }
  var job = st && st.jobStatus ? String(st.jobStatus) : '';
  return job === 'running' || job === 'paused' || !!VG.seq;
}

// The boards there are now: the gauge, and the displays the gauge reports.
function vgFwBoards(now) {
  var list = [], boards = VG.fw.boards, keep = {};
  var target = vgTarget();
  if (target && VG.gaugeFw !== null) {
    list.push({ key: target.origin, role: 'gauge', label: 'Gauge', fw: VG.gaugeFw, ota: VG.gaugeOta });
  }
  if (now - VG.displaysAt <= VG_DISPLAY_KEEP_MS) {
    for (var i = 0; i < VG.displayList.length; i++) {
      var d = VG.displayList[i];
      list.push({ key: 'http://' + d.ip, role: 'display', label: VG_FW_KINDS[d.kind] || 'Display', fw: d.fw || null,
        ota: d.fw && d.kind ? null : false, ip: d.ip });
    }
  }
  // A board that is updating keeps its row while it restarts.
  for (var k in boards) {
    if (!boards.hasOwnProperty(k)) continue;
    var b = boards[k], listed = false;
    for (var j = 0; j < list.length; j++) if (list[j].key === k) listed = true;
    if (!listed && b.installing && now - b.installAt < VG_FW_GONE_MS) list.push({ key: k, role: b.role, label: b.label, fw: b.fw, ota: true });
  }
  for (var n = 0; n < list.length; n++) {
    var it = list[n], rec = boards[it.key];
    if (!rec) rec = boards[it.key] = { key: it.key, statusAt: 0, checkAt: 0, busy: false, state: null, progress: 0, message: '',
      latest: null, ota: null, installing: false, installAt: 0, error: null, name: null };
    rec.role = it.role; rec.label = it.label;
    if (it.fw && !rec.installing) rec.fw = it.fw;
    if (it.ota === false) rec.ota = false;
    else if (it.ota === true && rec.ota === false) rec.ota = null;   // ask again
    keep[it.key] = true;
  }
  for (var g in boards) if (boards.hasOwnProperty(g) && !keep[g]) delete boards[g];
  // Gauge first, then the displays by address, so rows never jump around.
  list.sort(function (x, y) {
    if (x.role !== y.role) return x.role === 'gauge' ? -1 : 1;
    return x.key < y.key ? -1 : x.key > y.key ? 1 : 0;
  });
  return list;
}

function vgFwRequest(rec, method, path, headers, done) {
  var started = false;
  try {
    started = pluginContext.http.request({ url: rec.key + path, method: method, headers: headers, timeoutMs: 6000 }, function (res) {
      rec.busy = false;
      done(res);
    }) !== false;
  } catch (e) { started = false; }
  if (!started) { rec.busy = false; rec.error = 'Could not reach it'; }
  return started;
}

function vgFwTake(rec, res, now) {
  if (!res || res.status === 404) {
    if (res && res.status === 404) rec.ota = false;
    else rec.error = 'No answer';
    return;
  }
  var j = null;
  try { j = JSON.parse(res.body); } catch (e) { j = null; }
  if (!j || typeof j !== 'object' || typeof j.fw !== 'string') { rec.error = res.ok ? 'Unexpected answer' : 'Answered HTTP ' + res.status; return; }
  rec.ota = true;
  rec.error = null;
  var wasFw = rec.fw;
  rec.fw = /^[0-9.]{1,10}$/.test(j.fw) ? j.fw : rec.fw;
  rec.state = /^(idle|checking|installing|done|failed)$/.test(j.state) ? j.state : 'idle';
  rec.progress = typeof j.progress === 'number' ? Math.max(0, Math.min(100, Math.round(j.progress))) : 0;
  rec.message = typeof j.message === 'string' ? j.message.substring(0, 120) : '';
  rec.name = typeof j.name === 'string' ? j.name.substring(0, 40) : null;
  if (typeof j.latest === 'string' && /^[0-9.]{1,12}$/.test(j.latest)) rec.latest = j.latest;
  // Back after the restart: the update is over.
  if (rec.installing && rec.state === 'idle' && now - rec.installAt > 3000) {
    rec.installing = false;
    rec.progress = 0;
    rec.done = { at: now, text: rec.fw && vgVersionCmp(rec.fw, rec.fwBefore || wasFw) > 0 ? 'Updated to ' + rec.fw
      : 'Restarted with ' + (rec.fw || 'the same firmware') };
  }
  if (rec.state === 'failed') rec.installing = false;
}

// Called while the window asks for the list: keeps every board's state fresh
// and looks up the newest version on GitHub every half hour.
function vgFwStep(now) {
  if (!pluginContext.http) return;
  var list = vgFwBoards(now);
  for (var i = 0; i < list.length; i++) {
    var rec = VG.fw.boards[list[i].key];
    if (rec.busy || rec.ota === false) continue;
    if (rec.ota === true && rec.state === 'idle' && !rec.installing && now - rec.checkAt >= VG_FW_CHECK_MS) {
      rec.busy = true;
      rec.checkAt = now;
      vgFwRequest(rec, 'POST', '/api/update/check', VG_FW_HEADERS, function (r0) { return function (res) { vgFwTake(r0, res, Date.now()); }; }(rec));
      continue;
    }
    if (now - rec.statusAt < VG_FW_STATUS_MS) continue;
    rec.busy = true;
    rec.statusAt = now;
    vgFwRequest(rec, 'GET', '/api/update', null, function (r1) {
      return function (res) {
        var t = Date.now();
        if (r1.installing && (!res || !res.ok)) { r1.state = 'installing'; r1.message = 'Restarting'; return; }
        vgFwTake(r1, res, t);
        if (r1.ota === true && !r1.checkAt) r1.statusAt = 0;   // look up the newest version straight away
      };
    }(rec));
  }
}

function vgFwList(now) {
  var out = [], boards = VG.fw.boards, list = vgFwBoards(now);
  for (var i = 0; i < list.length; i++) {
    var r = boards[list[i].key];
    out.push({
      key: r.key, role: r.role, label: r.label, address: r.key.replace(/^https?:\/\//, ''),
      fw: r.fw || null, ota: r.ota, latest: r.latest,
      newer: !!(r.latest && r.fw && vgVersionCmp(r.latest, r.fw) > 0),
      state: r.installing && r.state !== 'failed' ? 'installing' : r.state, progress: r.progress,
      message: r.done && r.state === 'idle' && now - r.done.at < 60000 ? r.done.text : r.message, error: r.error
    });
  }
  return out;
}

function vgFwInstall(key, now) {
  if (!pluginContext.http) return { ok: false, error: 'Not available on this ncSender version' };
  vgFwBoards(now);
  var rec = typeof key === 'string' ? VG.fw.boards[key] : null;
  if (!rec || !VG.fw.boards.hasOwnProperty(key)) return { ok: false, error: 'Unknown board' };
  if (vgJobOn()) return { ok: false, error: 'A job is running. Update when the machine is idle.' };
  if (rec.ota !== true) return { ok: false, error: 'This firmware cannot update over WiFi yet. Flash it once with the web flasher.' };
  if (rec.installing || rec.state === 'installing' || rec.state === 'checking') return { ok: false, error: 'Already updating' };
  rec.busy = true;
  rec.installing = true;
  rec.installAt = now;
  rec.fwBefore = rec.fw;
  rec.done = null;
  rec.state = 'installing';
  rec.progress = 0;
  rec.message = 'Starting';
  var asked = vgFwRequest(rec, 'POST', '/api/update/install', VG_FW_HEADERS, function (res) {
    if (!res || !res.ok) {
      rec.installing = false;
      rec.state = 'failed';
      vgFwTake(rec, res, Date.now());
      if (rec.state !== 'failed' && rec.state !== 'installing') rec.state = 'failed';
      rec.message = rec.message || 'Could not start the update';
    } else {
      vgFwTake(rec, res, Date.now());
      rec.installing = true;
    }
  });
  if (!asked) { rec.installing = false; rec.state = 'failed'; rec.message = 'Could not reach it'; return { ok: false, error: 'Could not reach it' }; }
  return { ok: true };
}

function vgTick() {
  var now = Date.now();
  try { vgPoll(now); } catch (e) { VG.busy = false; VG.lastError = String(e && e.message ? e.message : e); }
  try { vgGuard(now); } catch (e2) { VG.guardError = String(e2 && e2.message ? e2.message : e2); }
  try { vgStopStep(now); } catch (e3) { VG.seq = null; VG.guardError = String(e3 && e3.message ? e3.message : e3); }
  try { vgSafeZStep(now); } catch (e7) { VG.safeZ.busy = false; VG.guardError = String(e7 && e7.message ? e7.message : e7); }
  try { vgDiagStep(now); } catch (e6) { VG.guardError = String(e6 && e6.message ? e6.message : e6); }
  try { vgPanelApply(); } catch (e5) { VG.guardError = String(e5 && e5.message ? e5.message : e5); }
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
    var asked = false;
    try {
      asked = pluginContext.http.request({ url: target.origin + '/api/zero', method: 'POST', timeoutMs: 3000 }, function (res) {
        VG.lastZero = res && res.ok ? 'ok' : 'failed';
      }) !== false;
    } catch (ez) { asked = false; }
    return asked ? { ok: true } : { ok: false, error: 'Could not reach the gauge' };
  }
  if (action === 'firmware') {
    vgFwStep(now);
    return { ok: true, jobOn: vgJobOn(), boards: vgFwList(now) };
  }
  if (action === 'firmwareUpdate') return vgFwInstall(payload.key, now);
  var fresh = VG.lastOkAt > 0 && now - VG.lastOkAt <= VG_STALE_MS;
  return {
    ok: fresh,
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
