// Tests for plugin/commands.js. Run: node tests/commands.test.cjs
// The plugin script is loaded into a sandbox with a simulated ncSender
// (pluginContext), a simulated gauge and a simulated machine.
const fs = require('fs'), vm = require('vm'), path = require('path');
const SRC = fs.readFileSync(path.join(__dirname, '..', 'plugin', 'commands.js'), 'utf8').replace(/^export\s*\{[^}]*\};?\s*$/m, '');

// One simulated world. opt.panel=false gives an ncSender without the floating panel.
function world(opt) {
  opt = opt || {};
  const w = { sent: [], notices: [], stops: 0, calls: [], safeZ: { ok: true, status: 200, body: '{"key":"safeZHeight","value":-5}' },
    state: { machineStatus: 'Run', mpos: { z: -40 }, line: 12, jobStatus: 'running' }, p41: 1 };
  const pc = {
    setInterval() {},
    http: { request(o, cb) { cb(o.url.indexOf('safeZHeight') >= 0 ? w.safeZ : { ok: true, status: 200, body: '{"inHg":-20,"volts":1}' }); return true; } },
    sendCommand(c) { w.sent.push(c); }, stopJob() { w.stops++; w.sent.push('STOPJOB'); },
    showNotice(title, msg, details) { w.notices.push({ title, msg, details }); },
    getServerState() { return w.state; }, getFirmwareSetting(n) { return n === 41 ? w.p41 : null; }
  };
  if (opt.panel !== false) pc.overlay = { set() { w.calls.push('set'); }, show() { w.calls.push('show'); }, hide() { w.calls.push('hide'); } };
  const ctx = vm.createContext({ pluginContext: pc, console });
  vm.runInContext(SRC, ctx);
  w.run = (code) => vm.runInContext(code, ctx);
  w.cfg = (c) => { ctx.__c = c; return w.run('buildInitialConfig(__c)'); };
  // Vacuum reading v for ms milliseconds, checked every 250 ms.
  w.vacuum = (v, ms) => { ctx.__v = v; for (let t = 0; t <= ms; t += 250) { ctx.__t = (w.t = (w.t || 1e9) + 250); w.run('VG.inHg=__v; VG.lastOkAt=__t; vgGuard(__t)'); } };
  // Runs the stop sequence until it ends (machine idle).
  w.finishStop = () => { w.state.machineStatus = 'Idle'; w.state.jobStatus = 'idle';
    for (let i = 0; i < 40; i++) { ctx.__t = (w.t += 250); w.run('vgSafeZStep(__t); if (VG.seq) vgStopStep(__t)'); } };
  return w;
}

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('PASS  ' + name); }
  catch (e) { failed++; console.log('FAIL  ' + name + '\n      ' + (e && e.message)); }
}
function eq(a, b, what) { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error((what || 'value') + ': got ' + JSON.stringify(a) + ', expected ' + JSON.stringify(b)); }
function ok(c, what) { if (!c) throw new Error(what || 'condition is false'); }
const BASE = { minVac: -10, guardDelaySec: 1 };

test('machine picture: position is a share of the travel, read-only', () => {
  const w = world();
  eq(w.run('vgAxisShare(-600, 1200)'), 0.5, 'negative machine space');
  eq(w.run('vgAxisShare(300, 1200)'), 0.25, 'positive machine space');
  eq(w.run('vgAxisShare(-5000, 1200)'), 0, 'clamped');
  eq(w.run('vgAxisShare(-10, null)'), null, 'no travel known');
  eq(w.run('vgAxisShare(undefined, 1200)'), null, 'no position known');
  w.state = { jobStatus: 'running', machineStatus: 'Run', mpos: { x: -300, y: 0, z: -40 } };
  w.run('pluginContext.getFirmwareSetting = function (n) { return n === 130 ? 1200 : n === 132 ? 160 : null; }');
  eq(w.run('vgMachine(1e9)'), { status: 'Run', job: 'running', x: 0.75, z: 0.75 });
  eq(w.sent, [], 'nothing is sent to the machine');
  eq(w.stops, 0);
});

test('machine picture: an older ncSender without positions still answers', () => {
  const w = world();
  w.state = { jobStatus: null, machineStatus: 'Idle' };
  eq(w.run('vgMachine(1e9)'), { status: 'Idle', job: '', x: null, z: null });
  w.run('pluginContext.getServerState = function () { throw new Error("x"); }');
  eq(w.run('vgMachine(2e9)'), null);
});

// A second world for the bug hunt: its own clock, the real timer function
// (vgTick) and a gauge whose reply can be anything.
function clockWorld(opt) {
  opt = opt || {};
  const w = { now: 1e9, sent: [], notices: [], stops: 0, tick: null, reply: { ok: true, status: 200, body: '{"inHg":-20}' }, polls: 0,
    state: { machineStatus: 'Run', mpos: { x: -100, z: -40 }, line: 12, jobStatus: 'running' } };
  const pc = {
    setInterval(fn) { w.tick = fn; },
    http: { request(o, cb) {
      if (o.url.indexOf('safeZHeight') >= 0) { cb({ ok: true, status: 200, body: '{"value":-5}' }); return true; }
      w.polls++;
      if (w.reply === 'throw') throw new Error('boom');
      if (w.reply === 'false') return false;
      if (w.reply === 'never') return true;
      cb(typeof w.reply === 'function' ? w.reply() : w.reply); return true;
    } },
    sendCommand(c) { w.sent.push(c); }, stopJob() { w.stops++; w.sent.push('STOPJOB'); },
    showNotice(title, msg, details) { w.notices.push({ title, msg, details }); },
    getServerState() { return w.state; }, getFirmwareSetting(n) { return n === 41 ? 1 : n === 130 ? 1200 : n === 132 ? 160 : null; },
    overlay: { set() {}, show() {}, hide() {} }
  };
  const ctx = vm.createContext({ pluginContext: pc, Date: { now: () => w.now } });
  vm.runInContext(SRC, ctx);
  w.run = (code) => vm.runInContext(code, ctx);
  w.cfg = (c) => { ctx.__c = c; return w.run('buildInitialConfig(__c)'); };
  w.pass = (ms) => { for (let t = 0; t < ms; t += 250) { w.now += 250; w.tick(); } };
  w.status = (payload) => { ctx.__p = payload; return w.run('onRequest(__p)'); };
  w.cfg(Object.assign({ device: '192.168.1.50', minVac: -10, guardDelaySec: 1, checkWhen: 'always' }, opt.cfg || {}));
  return w;
}
const body = (o) => ({ ok: true, status: 200, body: typeof o === 'string' ? o : JSON.stringify(o) });

test('bug hunt: a job started again during the stop sequence gets no M5 and no move', () => {
  const w = clockWorld({ cfg: { guardMode: 'stop' } });
  w.reply = body({ inHg: -3 });
  w.pass(2500);
  eq(w.sent, ['STOPJOB'], 'the stop is sent');
  w.state.jobStatus = 'stopped'; w.state.machineStatus = 'Hold:0';
  w.pass(500);
  w.state.jobStatus = 'running'; w.state.machineStatus = 'Idle';    // started again; Idle for a moment
  w.reply = body({ inHg: -20 });
  w.pass(30000);
  eq(w.sent, ['STOPJOB'], 'nothing more is sent into the new job');
  ok(/started again/.test(w.notices[w.notices.length - 1].msg), 'the notice says why Z was not raised');
  eq(w.run('VG.seq'), null, 'the sequence is over');
});

test('bug hunt: a stop that did not end the job never moves Z', () => {
  const w = clockWorld({ cfg: { guardMode: 'stop' } });
  w.reply = body({ inHg: -3 });
  w.pass(2500);
  w.state.machineStatus = 'Idle';                                    // job still "running"
  w.pass(30000);
  eq(w.sent.filter((c) => c !== 'STOPJOB'), [], 'no M5 and no jog while the job counts as running');
  eq(w.run('VG.seq'), null, 'the sequence gave up');
});

test('bug hunt: an impossible reading is a fault, not vacuum', () => {
  const w = clockWorld({ cfg: { guardMode: 'stop' } });
  for (const v of [-500, -33, 71, 500, 1e9]) {
    let threw = false; try { w.run('vgParse(\'{"inHg":' + v + '}\')'); } catch (e) { threw = true; }
    ok(threw, v + ' inHg is refused');
  }
  for (const v of [-30, -29.9, 0, 5, 59]) eq(w.run('vgParse(\'{"inHg":' + v + '}\').inHg'), v, v + ' inHg is accepted');
  w.reply = body({ inHg: 500 });                                     // a broken sensor must not stop the job
  w.pass(20000);
  eq(w.sent, [], 'nothing is sent for a faulty reading');
  eq(w.notices.map((n) => n.title), ['Vacuum gauge offline'], 'it is reported as no reading, once');
  w.reply = body({ inHg: -500 });                                    // and must not count as holding
  w.pass(5000);
  eq(w.status({}).ok, false, 'a faulty "strong" reading is not shown as live');
});

test('bug hunt: every bad answer from the gauge is survived, and nothing is sent', () => {
  const replies = [null, undefined, {}, { ok: true }, { ok: true, body: {} }, { ok: true, body: 5 }, { ok: false }, { ok: false, error: {} },
    { ok: false, status: 401, body: 'Unauthorized' }, { ok: false, status: 500 }, body(''), body('null'), body('[]'), body('"x"'), body('123'), body('true'),
    body('{'), body('<html>login</html>'), body('{"inHg":"-20"}'), body('{"inHg":null}'), body('{"inHg":1e999}'), body('{"kPa":"x"}'),
    body('{"value":"a"}'), body('{"inHg":[]}'), body('{"inHg":{}}'), body('x'.repeat(200000)), 'throw', 'false', 'never'];
  for (const mode of ['warn', 'hold', 'park', 'stop']) {
    for (const r of replies) {
      const w = clockWorld({ cfg: { guardMode: mode } });
      w.reply = r;
      w.pass(15000);
      eq(w.sent, [], mode + ' / ' + String(JSON.stringify(r)).slice(0, 40) + ': nothing sent');
      eq(w.run('VG.guardError || null'), null, mode + ' / ' + String(JSON.stringify(r)).slice(0, 40) + ': no error inside the check');
      const st = w.status({});
      eq([st.ok, st.inHg], [false, null], 'no made-up reading');
      ok(typeof st.error === 'string' && st.error.length > 0, 'the status says what is wrong');
      ok(w.notices.length <= 1, 'at most one notice');
    }
  }
});

test('bug hunt: odd extra fields in a good answer are cleaned, not passed on', () => {
  const w = clockWorld({ cfg: { guardMode: 'warn' } });
  w.reply = body({ inHg: -20, displays: 1e99, ip: '8.8.8.8', fw: 'x'.repeat(500), rssi: 'x', uptimeSec: 'y', volts: [] });
  w.pass(1000);
  const st = w.status({});
  eq([st.ok, st.inHg, st.guard.displays, st.diag.ip, st.diag.rssi, st.volts], [true, -20, 99, null, null, null]);
  ok(st.guard.gaugeFw.length <= 12, 'firmware text is cut short');
  w.reply = body({ inHg: -20, displays: '3', ip: 12, fw: {} });
  w.pass(1000);
  eq([w.status({}).guard.displays, w.status({}).guard.gaugeFw], [0, null]);
});

test('bug hunt: any shape of saved settings gives a complete, in-range config', () => {
  const shapes = [undefined, null, 5, 'text', true, [], [1, 2], {}, { device: 5 }, { device: {} }, { device: '   ' }, { device: 'x'.repeat(5000) },
    { greenAt: 'abc', yellowAt: {}, minVac: [], guardDelaySec: null, liftMm: 'NaN', miniSize: -1, pollMs: 0 },
    { greenAt: 1e99, yellowAt: -1e99, minVac: Infinity, guardDelaySec: -5, liftMm: 1e9, miniSize: 1e9, pollMs: 1e9 },
    { guardMode: 5, checkWhen: {}, raiseTo: 1, miniStyle: [], pinned: 'no', dialReverse: 0, displayCheck: 'yes' },
    JSON.parse('{"__proto__":{"guardMode":"stop"},"constructor":1}'),
    { device: '192.168.1.50', greenAt: -15, yellowAt: -8, guardMode: 'hold', minVac: -10, guardDelaySec: 2 },                    // 1.3
    { device: 'g', guardMode: 'stop', raiseTo: 'distance', liftMm: 25, pinned: false },                                              // 1.4 / 1.5
    { device: 'g', guardMode: 'warn', displayCheck: true },                                                                         // 1.6.0
    { device: 'g', checkWhen: 'auto', dialReverse: false }];                                                                        // 1.6.2 / 1.6.3
  for (const raw of shapes) {
    const w = clockWorld();
    const c = w.cfg(raw), what = JSON.stringify(raw === undefined ? 'undefined' : raw).slice(0, 50);
    ok(typeof c.device === 'string' && c.device.length > 0, what + ': device');
    for (const k of ['greenAt', 'yellowAt', 'minVac']) ok(typeof c[k] === 'number' && c[k] <= 0 && c[k] >= -30, what + ': ' + k + ' = ' + c[k]);
    ok(c.greenAt <= c.yellowAt, what + ': green is the stronger vacuum');
    ok(c.guardDelaySec >= 0.5 && c.guardDelaySec <= 30, what + ': delay');
    ok(c.liftMm >= 0 && c.liftMm <= 200, what + ': lift');
    ok(c.pollMs >= 250 && c.pollMs <= 5000, what + ': poll');
    ok(c.miniSize >= 140 && c.miniSize <= 320, what + ': size');
    ok(['off', 'warn', 'hold', 'park', 'stop'].indexOf(c.guardMode) >= 0, what + ': mode');
    ok(['pinned', 'display', 'always', 'auto'].indexOf(c.checkWhen) >= 0, what + ': check');
    ok(['safez', 'distance'].indexOf(c.raiseTo) >= 0 && typeof c.pinned === 'boolean' && typeof c.dialReverse === 'boolean', what + ': choices');
    w.reply = body({ inHg: -3 });
    w.pass(5000);                                                    // and the check runs on it without an error
    eq(w.run('VG.guardError || null'), null, what + ': runs');
  }
  const w2 = clockWorld();
  eq(w2.cfg(JSON.parse('{"__proto__":{"guardMode":"stop"}}')).guardMode, 'warn', 'a settings file cannot switch the mode on through __proto__');
  eq(w2.cfg({ device: 'g', guardMode: 'hold', minVac: -10, guardDelaySec: 2 }).checkWhen, 'pinned', 'an old file keeps "Only while pinned"');
});

test('bug hunt: any request from a window is answered without an error', () => {
  const w = clockWorld();
  const payloads = [undefined, null, 5, 'status', true, [], {}, { action: 5 }, { action: {} }, { action: 'nope' }, { action: '__proto__' },
    { port: 'abc' }, { port: -1 }, { port: 0 }, { port: 99999 }, { port: 8090.7 }, { port: {} }, { action: 'status', port: 8091 }];
  for (const p of payloads) {
    const st = w.status(p);
    ok(st && typeof st.ok === 'boolean' && st.cfg && st.guard && st.diag, JSON.stringify(p) + ': a full status comes back');
  }
  eq(w.run('VG.port'), 8091, 'only a real port number is taken');
  eq(w.sent, [], 'no request sends anything to the machine');
  for (const bad of ['throw', 'false']) { w.reply = bad; eq(w.status({ action: 'zero' }).ok, false, 'Zero says when it could not be sent'); }
});

test('bug hunt: ten minutes in every state give one notice, not one per poll', () => {
  const states = [
    ['low vacuum, warn', { guardMode: 'warn' }, body({ inHg: -3 }), ['Vacuum low'], []],
    ['low vacuum, hold', { guardMode: 'hold' }, body({ inHg: -3 }), ['Vacuum low - feed hold sent'], ['!']],
    ['gauge offline', { guardMode: 'stop' }, { ok: false, error: 'Timed out' }, ['Vacuum gauge offline'], []],
    ['clamp job in auto', { guardMode: 'stop', checkWhen: 'auto' }, body({ inHg: -0.2 }), ['Vacuum check is off for this job'], []],
    ['good vacuum', { guardMode: 'stop' }, body({ inHg: -20 }), [], []],
    ['mode off', { guardMode: 'off' }, body({ inHg: -3 }), [], []]
  ];
  for (const [name, cfg, reply, notices, sent] of states) {
    const w = clockWorld({ cfg });
    w.reply = reply;
    w.pass(600000);
    eq(w.notices.map((n) => n.title), notices, name + ': notices');
    eq(w.sent, sent, name + ': commands');
    ok(w.polls <= 600000 / 500 + 2, name + ': the gauge is asked at most twice a second (' + w.polls + ')');
    eq(w.run('VG.guardError || null'), null, name + ': no error');
  }
});

test('bug hunt: losing and regaining the gauge resets what is shown', () => {
  const w = clockWorld({ cfg: { guardMode: 'warn' } });
  w.reply = body({ inHg: -20, displays: 2, uptimeSec: 500, rssi: -50 });
  w.pass(2000);
  eq(w.status({}).guard.displays, 2);
  w.reply = { ok: false, error: 'Timed out' };
  w.pass(40000);
  let st = w.status({});
  eq([st.ok, st.inHg, st.guard.displays, st.diag.dropouts], [false, null, 0, 1], 'stale values are not shown as live');
  w.reply = body({ inHg: -20, displays: 0, uptimeSec: 3, rssi: -50 });   // the gauge came back after a restart
  w.pass(2000);
  st = w.status({});
  eq([st.ok, st.inHg, st.diag.restarts, st.diag.dropouts, st.error], [true, -20, 1, 1, null]);
});

test('bug hunt: hold and park say so when the machine is already on hold', () => {
  for (const mode of ['hold', 'park']) {
    const w = clockWorld({ cfg: { guardMode: mode } });
    w.state.machineStatus = 'Hold:0';
    w.reply = body({ inHg: -3 });
    w.pass(3000);
    eq(w.sent, [], mode + ': nothing is sent to a machine already on hold');
    ok(/already on hold/.test(w.notices[0].msg), mode + ': the notice does not claim the job is running free');
  }
});

// A world with a gauge and displays that answer the firmware update API.
// Each board: { fw, ota, state, latest, up }; up=false means it is restarting.
function fwWorld(opt) {
  opt = opt || {};
  const w = { now: 2e9, sent: [], stops: 0, notices: [], reqs: [], state: { machineStatus: 'Idle', jobStatus: null, mpos: { x: -1, z: -1 } },
    boards: { 'http://192.168.1.50': { fw: '1.10', ota: true, state: 'idle', latest: '1.11', up: true, name: 'Vacuum gauge' } },
    displayList: [] };
  const reply = (b, code) => ({ ok: code === 200, status: code, body: JSON.stringify({ fw: b.fw, kind: 'x', name: b.name || 'Board', state: b.state,
    progress: b.progress || 0, message: b.message || '', latest: b.latest }) });
  const pc = {
    setInterval() {},
    http: { request(o, cb) {
      w.reqs.push({ url: o.url, method: o.method || 'GET', headers: o.headers || null });
      const m = /^(http:\/\/[^\/]+)(\/.*)$/.exec(o.url), b = m && w.boards[m[1]];
      if (o.url.indexOf('safeZHeight') >= 0) { cb({ ok: true, status: 200, body: '{"value":-5}' }); return true; }
      if (m && m[2] === '/api/vacuum') {
        if (!b || !b.up) { cb({ ok: false, status: 0, error: 'Timed out' }); return true; }
        if (b.state === 'installing') { cb({ ok: false, status: 503, body: '{"error":"updating firmware"}' }); return true; }
        cb({ ok: true, status: 200, body: JSON.stringify(Object.assign({ inHg: -20, fw: b.fw, displays: w.displayList.length, displayList: w.displayList }, b.ota ? { ota: true } : {})) });
        return true;
      }
      if (!b || !b.up) { cb({ ok: false, status: 0, error: 'Timed out' }); return true; }
      if (!b.ota) { cb({ ok: false, status: 404, body: '{"error":"not found"}' }); return true; }
      if (m[2] === '/api/update') { cb(reply(b, 200)); return true; }
      const hdr = o.headers && o.headers['X-VacGauge-Update'] === '1';
      if (!hdr) { cb({ ok: false, status: 403, body: '{"error":"missing header"}' }); return true; }
      if (m[2] === '/api/update/check') { b.checked = (b.checked || 0) + 1; cb(reply(b, 200)); return true; }
      if (m[2] === '/api/update/install') {
        if (b.refuse) { b.state = 'failed'; b.message = 'Cannot reach GitHub'; cb(reply(b, 200)); return true; }
        b.state = 'installing'; b.installs = (b.installs || 0) + 1; cb(reply(b, 200)); return true;
      }
      cb({ ok: false, status: 404, body: '{}' }); return true;
    } },
    sendCommand(c) { w.sent.push(c); }, stopJob() { w.stops++; w.sent.push('STOPJOB'); },
    showNotice(t) { w.notices.push(t); }, getServerState() { return w.state; }, getFirmwareSetting() { return null; },
    overlay: { set() {}, show() {}, hide() {} }
  };
  const ctx = vm.createContext({ pluginContext: pc, Date: { now: () => w.now } });
  vm.runInContext(SRC, ctx);
  w.run = (code) => vm.runInContext(code, ctx);
  ctx.__c = Object.assign({ device: '192.168.1.50', guardMode: 'stop', checkWhen: 'always' }, opt.cfg || {});
  w.run('buildInitialConfig(__c)');
  w.poll = () => { w.now += 600; w.run('vgPoll(Date.now())'); };
  w.list = () => { w.now += 1600; ctx.__p = { action: 'firmware' }; return w.run('onRequest(__p)'); };
  w.update = (key) => { ctx.__p = { action: 'firmwareUpdate', key }; return w.run('onRequest(__p)'); };
  w.poll();
  return w;
}

test('firmware: the gauge and its displays are listed, with the newest version', () => {
  const w = fwWorld();
  w.boards['http://192.168.1.61'] = { fw: '1.12', ota: true, state: 'idle', latest: '1.12', up: true };
  w.displayList = [{ ip: '192.168.1.61', fw: '1.12', kind: 'cores3' }, { ip: '192.168.1.62', fw: '', kind: '' }];
  w.poll();
  w.list(); w.list(); const r = w.list();
  eq(r.boards.map((b) => [b.label, b.address, b.fw, b.ota, b.latest, b.newer]), [
    ['Gauge', '192.168.1.50', '1.10', true, '1.11', true],
    ['Display (CoreS3)', '192.168.1.61', '1.12', true, '1.12', false],
    ['Display', '192.168.1.62', null, false, null, false]]);
  ok(!w.reqs.some((q) => q.url.indexOf('192.168.1.62/api/update') >= 0), 'an old display is not asked');
  ok(w.reqs.filter((q) => /\/api\/update\/check$/.test(q.url)).every((q) => q.method === 'POST' && q.headers['X-VacGauge-Update'] === '1'), 'checks carry the header');
  eq(w.sent, [], 'nothing is sent to the machine');
});

test('firmware: the gauge list of displays cannot point the plugin elsewhere', () => {
  const w = fwWorld();
  w.displayList = [{ ip: '8.8.8.8', fw: '1.12', kind: 'cores3' }, { ip: '192.168.1.61/evil', fw: '1', kind: 'a' }, { ip: 'localhost' }, null, 5,
    { ip: '192.168.1.61', fw: '1.12"><b', kind: '<script>' }, { ip: '192.168.1.61', fw: '1.12', kind: 'cores3' },
    { ip: '10.0.0.2' }, { ip: '10.0.0.3' }, { ip: '10.0.0.4' }, { ip: '10.0.0.5' }, { ip: '10.0.0.6' }, { ip: '10.0.0.7' }];
  w.poll();
  const list = w.run('JSON.stringify(VG.displayList)');
  eq(JSON.parse(list).map((d) => d.ip), ['192.168.1.61', '10.0.0.2', '10.0.0.3', '10.0.0.4', '10.0.0.5', '10.0.0.6'], 'private, unique, at most six');
  eq(JSON.parse(list)[0], { ip: '192.168.1.61', fw: '', kind: '' }, 'odd text is dropped');
  for (const key of ['http://8.8.8.8', 'http://example.com', 'http://192.168.1.99', '__proto__', 'constructor', 5, null, undefined, {}]) {
    eq(w.update(key).ok, false, JSON.stringify(key) + ' is refused');
  }
  ok(!w.reqs.some((q) => /8\.8\.8\.8|example|192\.168\.1\.99/.test(q.url)), 'no request to an unknown host');
});

test('firmware: an update is refused while a job runs, is paused, or the stop sequence runs', () => {
  for (const [jobStatus, seq] of [['running', false], ['paused', false], [null, true]]) {
    const w = fwWorld();
    w.list(); w.list();
    w.state.jobStatus = jobStatus;
    if (seq) w.run('VG.seq = { startedAt: 1 }');
    const r = w.update('http://192.168.1.50');
    eq(r.ok, false); ok(/job is running/.test(r.error), 'says why');
    eq(w.list().jobOn, true, 'the window is told');
    ok(!w.reqs.some((q) => /install/.test(q.url)), 'nothing is installed');
  }
});

test('firmware: an old board is offered no WiFi update', () => {
  const w = fwWorld();
  w.boards['http://192.168.1.50'] = { fw: '1.9', ota: false, state: 'idle', up: true };
  w.poll(); w.list(); w.list();
  const r = w.list().boards[0];
  eq([r.fw, r.ota, r.newer], ['1.9', false, false]);
  ok(!w.reqs.some((q) => /\/api\/update/.test(q.url)), 'the old gauge is not asked');
  ok(/web flasher/.test(w.update('http://192.168.1.50').error), 'points to the web flasher');
});

test('firmware: an update goes through the restart and reports the new version', () => {
  const w = fwWorld();
  w.list(); w.list();
  eq(w.update('http://192.168.1.50'), { ok: true });
  const inst = w.reqs.filter((q) => /install$/.test(q.url));
  eq(inst.map((q) => [q.method, q.url, q.headers['X-VacGauge-Update']]), [['POST', 'http://192.168.1.50/api/update/install', '1']]);
  eq(w.update('http://192.168.1.50').ok, false, 'a second press does nothing');
  const b = w.boards['http://192.168.1.50'];
  b.progress = 40; eq(w.list().boards[0].state, 'installing');
  w.poll(); ok(/updating firmware/.test(w.run('VG.lastError')), 'the gauge reading says it is updating');
  b.up = false;                                          // restarting
  eq(w.list().boards[0].state, 'installing', 'kept while it restarts');
  b.up = true; b.state = 'idle'; b.fw = '1.11'; b.progress = 0;
  w.poll(); w.list(); const r = w.list().boards[0];
  eq([r.state, r.fw, r.newer], ['idle', '1.11', false]);
  ok(/Updated to 1\.11/.test(r.message), 'says it is done: ' + r.message);
  eq(b.installs, 1); eq(w.sent, []); eq(w.stops, 0);
});

test('firmware: a failed update is shown and can be tried again', () => {
  const w = fwWorld();
  w.boards['http://192.168.1.50'].refuse = true;
  w.list(); w.list();
  w.update('http://192.168.1.50');
  let r = w.list().boards[0];
  eq([r.state, r.message], ['failed', 'Cannot reach GitHub']);
  w.boards['http://192.168.1.50'].refuse = false; w.boards['http://192.168.1.50'].state = 'idle';
  eq(w.update('http://192.168.1.50').ok, true, 'can try again');
});

test('the script never calls pluginContext.log (it crashes the packaged app)', () => {
  ok(!/pluginContext\s*\.\s*log\s*\(/.test(SRC));
});
test('buildInitialConfig exists and gives safe defaults', () => {
  const c = world().cfg({});
  eq(c.guardMode, 'warn', 'guardMode'); eq(c.raiseTo, 'safez', 'raiseTo'); eq(c.pinned, true, 'pinned');
  eq(c.device, 'vac-gauge.local', 'device'); eq([c.greenAt, c.yellowAt, c.minVac], [-15, -8, -10], 'levels');
});
test('settings saved by older versions load unchanged', () => {
  const old12 = { device: '192.168.1.50', pollMs: 500, greenAt: -18, yellowAt: -9, guardMode: 'hold', minVac: -12, guardDelaySec: 3 };
  const c = world().cfg(old12);
  for (const k of Object.keys(old12)) eq(c[k], old12[k], k);
  const old13 = Object.assign({}, old12, { guardMode: 'stop', liftMm: 15, miniStyle: 'dial', miniSize: 180, pinned: false });
  const d = world().cfg(old13);
  for (const k of Object.keys(old13)) eq(d[k], old13[k], k);
  eq(d.checkWhen, 'pinned', 'new option stays off for old settings');
  eq(world().cfg(Object.assign({}, old13, { displayCheck: true })).checkWhen, 'display', '1.6.0 setting carries over');
  eq(world().cfg({ checkWhen: 'nonsense' }).checkWhen, 'pinned', 'bad value falls back');
  eq(d.dialReverse, true, 'green on the left is the standard');
  eq(world().cfg({ dialReverse: false }).dialReverse, false, 'a saved green-on-the-right is kept');
  eq(world().cfg({ dialReverse: true }).dialReverse, true, 'reversed dial is kept');
  eq(world().cfg({ dialReverse: 'yes' }).dialReverse, true, 'only a real false turns the dial round');
  for (const v of ['pinned', 'display', 'always', 'auto']) eq(world().cfg({ checkWhen: v }).checkWhen, v, v + ' is kept');
});
test('bad settings are replaced by defaults, not passed through', () => {
  const c = world().cfg({ guardMode: 'explode', pollMs: 1, liftMm: 9999, miniStyle: 'x', raiseTo: 'moon', greenAt: 'abc' });
  eq(c.guardMode, 'warn'); eq(c.pollMs, 250); eq(c.liftMm, 200); eq(c.miniStyle, 'number'); eq(c.raiseTo, 'safez'); eq(c.greenAt, -15);
});
test('good vacuum during a job: nothing is sent', () => {
  for (const m of ['warn', 'hold', 'park', 'stop']) { const w = world(); w.cfg(Object.assign({ guardMode: m }, BASE)); w.vacuum(-20, 5000); eq(w.sent, [], m); eq(w.notices.length, 0, m); }
});
test('warn mode: a notice, and no command to the machine', () => {
  const w = world(); w.cfg(Object.assign({ guardMode: 'warn' }, BASE)); w.vacuum(-3, 4000);
  eq(w.sent, []); eq(w.notices.length, 1); ok(/not been paused/.test(w.notices[0].msg));
});
test('hold mode: one feed hold, with the reason, and never repeated', () => {
  const w = world(); w.cfg(Object.assign({ guardMode: 'hold' }, BASE)); w.vacuum(-3, 8000);
  eq(w.sent, ['!']); eq(w.notices.length, 1); ok(/spindle is still turning/.test(w.notices[0].msg));
});
test('a short dip shorter than the delay does nothing', () => {
  const w = world(); w.cfg({ guardMode: 'hold', minVac: -10, guardDelaySec: 3 }); w.vacuum(-3, 1500); w.vacuum(-20, 1000); w.vacuum(-3, 1500);
  eq(w.sent, []); eq(w.notices.length, 0);
});
test('no job running: nothing is sent in any mode', () => {
  for (const job of ['idle', 'paused', '']) for (const m of ['warn', 'hold', 'park', 'stop']) {
    const w = world(); w.state.jobStatus = job; w.cfg(Object.assign({ guardMode: m }, BASE)); w.vacuum(-1, 6000); eq(w.sent, [], m + '/' + job); eq(w.notices.length, 0, m + '/' + job);
  }
});
test('mode off: nothing is sent', () => {
  const w = world(); w.cfg(Object.assign({ guardMode: 'off' }, BASE)); w.vacuum(-1, 6000); eq(w.sent, []); eq(w.notices.length, 0);
});
test('mini gauge unpinned: the check is off in every mode', () => {
  for (const m of ['warn', 'hold', 'park', 'stop']) {
    const w = world(); w.cfg(Object.assign({ guardMode: m, pinned: false }, BASE)); w.vacuum(-1, 6000);
    eq(w.sent, [], m); eq(w.notices.length, 0, m); eq(w.run('onRequest({action:"status"}).guard.active'), false, m);
  }
});
test('ncSender without the floating panel: the check follows the setting', () => {
  const w = world({ panel: false }); w.cfg(Object.assign({ guardMode: 'hold', pinned: false }, BASE)); w.vacuum(-3, 4000); eq(w.sent, ['!']);
});
// A reply from the gauge that says how many shop displays are reading it.
function gaugeSays(w, displays, ageMs) {
  w.run('VG.displays=' + displays + '; VG.displaysAt=Date.now()-' + (ageMs || 0));
}
test('"Check the vacuum" starts as "Only while pinned"', () => {
  eq(world().cfg({}).checkWhen, 'pinned');
  for (const m of ['warn', 'hold', 'park', 'stop']) {
    const w = world(); w.cfg(Object.assign({ guardMode: m, pinned: false }, BASE)); gaugeSays(w, 1); w.vacuum(-1, 6000);
    eq(w.sent, [], m); eq(w.notices.length, 0, m);
  }
});
test('unpinned + display check on + a display on: the check acts', () => {
  const w = world(); w.cfg(Object.assign({ guardMode: 'hold', pinned: false, displayCheck: true }, BASE)); gaugeSays(w, 1); w.vacuum(-3, 4000);
  eq(w.sent, ['!']); eq(w.run('onRequest({action:"status"}).guard.active'), true); eq(w.run('onRequest({action:"status"}).guard.displays'), 1);
  const s = world(); s.cfg(Object.assign({ guardMode: 'stop', pinned: false, displayCheck: true }, BASE)); gaugeSays(s, 2); s.run('vgSafeZStep(1e9)'); s.vacuum(-3, 3000); s.finishStop();
  eq(s.sent, ['STOPJOB', 'M5', '$J=G53 G21 G90 Z-5 F1500']);
});
test('unpinned + display check on, but no display on: the check stays off', () => {
  const w = world(); w.cfg(Object.assign({ guardMode: 'hold', pinned: false, displayCheck: true }, BASE)); gaugeSays(w, 0); w.vacuum(-1, 6000);
  eq(w.sent, []); eq(w.notices.length, 0);
  const old = world(); old.cfg(Object.assign({ guardMode: 'hold', pinned: false, displayCheck: true }, BASE)); gaugeSays(old, 1, 60000); old.vacuum(-1, 6000);
  eq(old.sent, [], 'a display last seen a minute ago does not count');
});
test('"Always": the check acts while unpinned, with no display and an old gauge', () => {
  const w = world(); w.cfg(Object.assign({ guardMode: 'park', pinned: false, checkWhen: 'always' }, BASE)); w.vacuum(-3, 4000);
  eq(w.sent, ['\x84']); eq(w.run('onRequest({action:"status"}).guard.active'), true);
  const off = world(); off.cfg(Object.assign({ guardMode: 'off', pinned: false, checkWhen: 'always' }, BASE)); off.vacuum(-1, 6000); eq(off.sent, [], 'mode off still wins');
  const idle = world(); idle.state.jobStatus = 'idle'; idle.cfg(Object.assign({ guardMode: 'stop', pinned: false, checkWhen: 'always' }, BASE)); idle.vacuum(-1, 6000); eq(idle.sent, [], 'nothing without a running job');
});
// "Vacuum jobs only"
const AUTO = Object.assign({ checkWhen: 'auto' }, BASE);
test('auto: a job started with the pump off runs unchecked, with one notice', () => {
  for (const m of ['hold', 'park', 'stop']) for (const pinned of [true, false]) {
    const w = world(); w.cfg(Object.assign({ guardMode: m, pinned }, AUTO)); w.vacuum(-0.2, 60000);
    eq(w.sent, [], m + ' sends nothing'); eq(w.notices.length, 1, m + ' one notice'); eq(w.notices[0].title, 'Vacuum check is off for this job');
  }
});
test('auto: a job started with the vacuum on is checked', () => {
  const w = world(); w.cfg(Object.assign({ guardMode: 'hold', pinned: false }, AUTO)); w.vacuum(-20, 5000); eq(w.sent, []); eq(w.notices.length, 0);
  w.vacuum(-3, 4000); eq(w.sent, ['!']);
  const s = world(); s.cfg(Object.assign({ guardMode: 'stop', pinned: false }, AUTO)); s.run('vgSafeZStep(1e9)'); s.vacuum(-20, 3000); s.vacuum(-3, 3000); s.finishStop();
  eq(s.sent, ['STOPJOB', 'M5', '$J=G53 G21 G90 Z-5 F1500']);
});
test('auto: pump switched on a few seconds after the start arms the check, with no notice', () => {
  const w = world(); w.cfg(Object.assign({ guardMode: 'hold' }, AUTO)); w.vacuum(-1, 3000); w.vacuum(-18, 5000); eq(w.notices.length, 0, 'no notice');
  w.vacuum(-2, 4000); eq(w.sent, ['!']);
});
test('auto: pump switched on later in a clamp job arms the check from then on', () => {
  const w = world(); w.cfg(Object.assign({ guardMode: 'hold' }, AUTO)); w.vacuum(-0.5, 20000); eq(w.sent, []); w.vacuum(-18, 5000); w.vacuum(-2, 4000); eq(w.sent, ['!']);
});
test('auto: each job decides again', () => {
  const w = world(); w.cfg(Object.assign({ guardMode: 'hold' }, AUTO)); w.vacuum(-20, 3000);                 // job 1 with vacuum
  w.state.jobStatus = 'idle'; w.vacuum(-0.2, 3000);                                                          // job ends, pump off
  w.state.jobStatus = 'running'; w.vacuum(-0.2, 20000); eq(w.sent, [], 'job 2 is a clamp job');
  eq(w.notices.length, 1);
  w.state.jobStatus = 'idle'; w.vacuum(-0.2, 1000); w.state.jobStatus = 'running'; w.vacuum(-20, 3000); w.vacuum(-3, 4000); eq(w.sent, ['!'], 'job 3 with vacuum is checked');
});
test('auto: a pause does not forget that the job had vacuum', () => {
  const w = world(); w.cfg(Object.assign({ guardMode: 'hold' }, AUTO)); w.vacuum(-20, 3000);
  w.state.jobStatus = 'paused'; w.vacuum(-20, 2000); w.state.jobStatus = 'running'; w.vacuum(-3, 4000); eq(w.sent, ['!']);
});
test('auto: no gauge reading at the start means unchecked, and says so', () => {
  const w = world(); w.cfg(Object.assign({ guardMode: 'stop' }, AUTO));
  for (let t = 0; t <= 20000; t += 250) w.run('VG.inHg=-1; VG.lastOkAt=' + 1e9 + '; vgGuard(' + (1e9 + 9000 + t) + ')');
  eq(w.sent, []); eq(w.notices.length, 1); ok(/no reading/.test(w.notices[0].msg));
});
test('auto: mode off and no job still do nothing', () => {
  const w = world(); w.cfg(Object.assign({ guardMode: 'off' }, AUTO)); w.vacuum(-0.2, 20000); eq(w.sent, []); eq(w.notices.length, 0);
  const i = world(); i.state.jobStatus = 'idle'; i.cfg(Object.assign({ guardMode: 'hold' }, AUTO)); i.vacuum(-0.2, 20000); eq(i.sent, []); eq(i.notices.length, 0);
});
test('an old gauge is reported as not counting displays', () => {
  const w = world();
  eq(w.run('vgParse(\'{"inHg":-20,"fw":"1.2"}\').displaysKnown'), false);
  eq(w.run('vgParse(\'{"inHg":-20,"fw":"1.8","displays":0}\').displaysKnown'), true);
  eq(w.run('vgParse(\'{"inHg":-20,"fw":"1.2"}\').fw'), '1.2');
});
test('mode off wins over a display being on', () => {
  const w = world(); w.cfg(Object.assign({ guardMode: 'off', pinned: false, displayCheck: true }, BASE)); gaugeSays(w, 1); w.vacuum(-1, 6000); eq(w.sent, []); eq(w.notices.length, 0);
});
test('the gauge reply sets the display count; old gauge firmware gives none', () => {
  const w = world();
  eq(w.run('vgParse(\'{"inHg":-20,"displays":2}\').displays'), 2);
  eq(w.run('vgParse(\'{"inHg":-20}\').displays'), 0);
  eq(w.run('vgParse(\'{"inHg":-20,"displays":"x"}\').displays'), 0);
  eq(w.run('vgParse(\'{"inHg":-20,"displays":-3}\').displays'), 0);
});
test('gauge offline is reported and never holds or stops the job', () => {
  const w = world(); w.cfg(Object.assign({ guardMode: 'stop' }, BASE));
  for (let t = 0; t <= 20000; t += 250) w.run('VG.inHg=-1; VG.lastOkAt=' + 1e9 + '; vgGuard(' + (1e9 + 4000 + t) + ')');
  eq(w.sent, []); eq(w.notices.length, 1); eq(w.notices[0].title, 'Vacuum gauge offline');
});
test('park mode: sends the safety-door command once, not when already holding', () => {
  const w = world(); w.cfg(Object.assign({ guardMode: 'park' }, BASE)); w.vacuum(-3, 6000); eq(w.sent, ['\x84']);
  const h = world(); h.state.machineStatus = 'Hold:0'; h.cfg(Object.assign({ guardMode: 'park' }, BASE)); h.vacuum(-3, 6000); eq(h.sent, []);
});
test('stop mode: stop, then spindle off, then raise Z to Safe Z', () => {
  const w = world(); w.cfg(Object.assign({ guardMode: 'stop' }, BASE)); w.run('vgSafeZStep(1e9)'); w.vacuum(-3, 3000);
  eq(w.sent, ['STOPJOB'], 'only the stop while the machine is still moving');
  w.finishStop();
  eq(w.sent, ['STOPJOB', 'M5', '$J=G53 G21 G90 Z-5 F1500']); eq(w.stops, 1);
});
test('stop mode: Z is never moved down', () => {
  const w = world(); w.state.mpos.z = -2; w.cfg(Object.assign({ guardMode: 'stop' }, BASE)); w.run('vgSafeZStep(1e9)'); w.vacuum(-3, 3000); w.finishStop();
  eq(w.sent, ['STOPJOB', 'M5']);
});
test('stop mode: Safe Z unreadable falls back to the fixed distance, below the top', () => {
  const w = world(); w.safeZ = { ok: false, status: 500, body: '' }; w.cfg(Object.assign({ guardMode: 'stop', liftMm: 15 }, BASE)); w.run('vgSafeZStep(1e9)'); w.vacuum(-3, 3000); w.finishStop();
  eq(w.sent, ['STOPJOB', 'M5', '$J=G53 G21 G90 Z-25 F1500']);
  const top = world(); top.safeZ = { ok: false, status: 500, body: '' }; top.state.mpos.z = -6; top.cfg(Object.assign({ guardMode: 'stop', liftMm: 50 }, BASE)); top.run('vgSafeZStep(1e9)'); top.vacuum(-3, 3000); top.finishStop();
  eq(top.sent, ['STOPJOB', 'M5', '$J=G53 G21 G90 Z-1 F1500'], 'clamped 1 mm below the top');
});
test('stop mode with "Fixed distance": uses the distance even when Safe Z is known', () => {
  const w = world(); w.cfg(Object.assign({ guardMode: 'stop', raiseTo: 'distance', liftMm: 10 }, BASE)); w.run('vgSafeZStep(1e9)'); w.vacuum(-3, 3000); w.finishStop();
  eq(w.sent, ['STOPJOB', 'M5', '$J=G53 G21 G90 Z-30 F1500']);
});
test('the plugin never starts the spindle or a job', () => {
  const all = [];
  for (const m of ['warn', 'hold', 'park', 'stop']) { const w = world(); w.cfg(Object.assign({ guardMode: m }, BASE)); w.run('vgSafeZStep(1e9)'); w.vacuum(-3, 3000); w.finishStop(); all.push(...w.sent); }
  ok(!all.some((c) => /M3|M4|\$H|~|cycle/i.test(c)), 'sent: ' + JSON.stringify(all));
});
test('status reply has the fields the pages need', () => {
  const w = world(); w.cfg({}); const r = w.run('onRequest({action:"status", port: 8123})');
  for (const k of ['ok', 'cfg', 'guard', 'diag']) ok(k in r, 'missing ' + k);
  eq(w.run('VG.port'), 8123, 'port learned from the page');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed, ' + (passed + failed) + ' tests');
process.exit(failed ? 1 : 0);
