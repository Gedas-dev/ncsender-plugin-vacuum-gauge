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
    http: { request(o, cb) {
      if (o.url.indexOf('/api/server-state') >= 0) { w.homedAsked = (w.homedAsked || 0) + 1; w.homedUrl = o.url; if (w.homed === 'throw') throw new Error('x'); if (w.homed === 'silent') return false; if (w.homed !== 'quiet') cb(w.homed === undefined ? { ok: true, status: 200, body: '{"machineState":{}}' } : w.homed === 'fail' ? { ok: false, status: 500, body: '' } : { ok: true, status: 200, body: JSON.stringify({ machineState: { homed: w.homed } }) }); return true; }
      cb(o.url.indexOf('safeZHeight') >= 0 ? w.safeZ : { ok: true, status: 200, body: '{"inHg":-20,"volts":1}' }); return true; } },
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
  for (let t = 0; t <= 20000; t += 250) w.run('VG.misses=4; VG.inHg=-1; VG.lastOkAt=' + 1e9 + '; vgGuard(' + (1e9 + 9000 + t) + ')');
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
  for (let t = 0; t <= 20000; t += 250) w.run('VG.misses=4; VG.inHg=-1; VG.lastOkAt=' + 1e9 + '; vgGuard(' + (1e9 + 4000 + t) + ')');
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
test('stop mode: a machine that is not homed is stopped but Z is never raised (Safe Z and fixed distance)', () => {
  for (const raiseTo of ['safez', 'distance']) {
    const w = world(); w.homed = false; w.cfg(Object.assign({ guardMode: 'stop', raiseTo, liftMm: 10 }, BASE)); w.run('vgSafeZStep(1e9)'); w.vacuum(-3, 3000); w.finishStop();
    eq(w.sent, ['STOPJOB', 'M5'], raiseTo + ': no move'); eq(w.homedAsked, 1, 'asked once');
    ok(/127\.0\.0\.1:8090\/api\/server-state$/.test(w.homedUrl), 'asks ncSender itself: ' + w.homedUrl);
    eq(w.notices.length, 1); ok(/not homed/.test(w.notices[0].msg) && !/Z was raised/.test(w.notices[0].msg), 'says why: ' + w.notices[0].msg);
    eq(w.run('VG.lastStop.outcome'), 'nothome'); eq(w.run('VG.seq'), null);
  }
});
test('stop mode: homed machine is raised; an ncSender that does not say, fails or never answers raises as before', () => {
  for (const h of [true, undefined, 'fail', 'silent', 'quiet', 'throw', 'yes', 0, null]) {
    const w = world(); w.homed = h; w.cfg(Object.assign({ guardMode: 'stop' }, BASE)); w.run('vgSafeZStep(1e9)'); w.vacuum(-3, 3000); w.finishStop();
    eq(w.sent, ['STOPJOB', 'M5', '$J=G53 G21 G90 Z-5 F1500'], 'homed ' + String(h)); eq(w.homedAsked, 1, 'asked once');
  }
});
test('stop mode: the homed question is asked only after the stop and the M5, and a new job still blocks the raise', () => {
  const w = world(); w.homed = 'quiet'; w.cfg(Object.assign({ guardMode: 'stop' }, BASE)); w.run('vgSafeZStep(1e9)'); w.vacuum(-3, 3000);
  eq(w.homedAsked, undefined, 'not asked while the job runs');
  w.state.machineStatus = 'Idle'; w.state.jobStatus = 'idle';
  for (let i = 0; i < 16; i++) { w.t += 250; w.run('if (VG.seq) vgStopStep(' + w.t + ')'); }
  eq(w.sent, ['STOPJOB', 'M5'], 'waits for the answer'); eq(w.homedAsked, 1);
  w.state.jobStatus = 'running'; w.state.machineStatus = 'Run';
  for (let i = 0; i < 40; i++) { w.t += 250; w.run('if (VG.seq) vgStopStep(' + w.t + ')'); }
  eq(w.sent, ['STOPJOB', 'M5'], 'nothing goes into the new job'); eq(w.run('VG.lastStop.outcome'), 'newjob');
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


// ---------- firmware updates over WiFi ----------
// A world with its own clock, a gauge that reports what it is and which
// screens read it, the flasher's version list, and ncSender's file download
// and upload (which only record what they were asked).
const MANIFEST = { firmwares: [
  { id: 'gauge', version: '1.10', builds: {
    'ESP32': { parts: [], app: { path: 'firmware/vacgauge-1.10/ESP32/app.bin', size: 1045440, md5: 'a'.repeat(32) } },
    'ESP32-S3': { parts: [], app: { path: 'firmware/vacgauge-1.10/ESP32-S3/app.bin', size: 1017520, md5: 'b'.repeat(32) } } } },
  { id: 'display-cores3', version: '1.14', builds: { 'ESP32-S3': { parts: [], app: { path: 'firmware/vacdisplay-1.14/ESP32-S3/app.bin', size: 1375664, md5: 'c'.repeat(32) } } } },
  { id: 'display-ws5b', version: '1.9', builds: { 'ESP32-S3': { parts: [], app: { path: 'firmware/vacdisplay5b-1.9/ESP32-S3/app.bin', size: 1289616, md5: 'd'.repeat(32) } } } }
] };
function upWorld(opt) {
  opt = opt || {};
  const w = { now: 2e9, tick: null, downloads: [], uploads: [], requests: [], sent: [], stops: 0,
    gauge: { inHg: -0.2, fw: '1.10', chip: 'esp32', kind: 'gauge', ota: 1, ip: '192.168.1.50', screens: [{ ip: '192.168.1.60', kind: 'cores3', fw: '1.14' }] },
    manifest: { ok: true, status: 200, body: JSON.stringify(MANIFEST) },
    state: { machineStatus: 'Idle', jobStatus: 'idle', mpos: { x: 0, z: -1 } },
    download: (o) => ({ ok: true, status: 200, size: opt.size }), upload: () => ({ ok: true, status: 200, body: '{"ok":true,"state":"done"}' }) };
  const pc = {
    setInterval(fn) { w.tick = fn; },
    http: {
      request(o, cb) {
        w.requests.push(o.url);
        if (o.url.indexOf('manifest.json') >= 0) { cb(typeof w.manifest === 'function' ? w.manifest() : w.manifest); return true; }
        if (o.url.indexOf('safeZHeight') >= 0) { cb({ ok: true, status: 200, body: '{"value":-5}' }); return true; }
        if (w.gauge === null) { cb({ ok: false, status: 0, body: '', error: 'refused' }); return true; }
        cb({ ok: true, status: 200, body: JSON.stringify(w.gauge) }); return true;
      },
      download(o, file, cb) { w.downloads.push({ url: o.url, file }); w.pendingDownload = () => cb(w.download(o, file)); return true; },
      upload(file, o, cb) { w.uploads.push({ file, url: o.url, method: o.method, headers: o.headers, timeoutMs: o.timeoutMs }); w.pendingUpload = () => cb(w.upload(file, o)); return true; }
    },
    sendCommand(c) { w.sent.push(c); }, stopJob() { w.stops++; },
    showNotice() {}, getServerState() { return w.state; }, getFirmwareSetting() { return null; }
  };
  if (opt.noFiles) { delete pc.http.download; delete pc.http.upload; }
  const RealDate = Date;
  const ctx = vm.createContext({ pluginContext: pc, console, Date: Object.assign(function () { return new RealDate(w.now); }, { now: () => w.now }) });
  vm.runInContext(SRC, ctx);
  w.run = (code) => vm.runInContext(code, ctx);
  w.run('buildInitialConfig({ device: "vac-gauge.local", pollMs: 500 })');
  w.advance = (ms) => { for (let t = 0; t < ms; t += 250) { w.now += 250; w.tick(); } };
  w.ask = (req) => { ctx.__r = req; return JSON.parse(w.run('JSON.stringify(onRequest(__r))')); };
  w.dev = (id) => w.ask({ action: 'updates' }).devices.find((d) => d.id === id);
  w.advance(1000);
  return w;
}

test('updates: the gauge and its screens are listed with their version and the newest one', () => {
  const w = upWorld();
  w.gauge.fw = '1.9';
  w.gauge.screens = [{ ip: '192.168.1.60', kind: 'cores3', fw: '1.14' }, { ip: '192.168.1.61', kind: 'ws5b', fw: '1.8' }, { ip: '192.168.1.62', kind: '', fw: '' }];
  w.advance(1000);
  const r = w.ask({ action: 'updates' });
  eq(r.devices.map((d) => [d.id, d.name, d.fw, d.latest, d.state]), [
    ['gauge', 'Gauge', '1.9', '1.10', 'available'],
    ['screen:192.168.1.60', 'M5Stack CoreS3 Lite', '1.14', '1.14', 'current'],
    ['screen:192.168.1.61', 'Waveshare ESP32-S3-Touch-LCD-5B', '1.8', '1.9', 'available'],
    ['screen:192.168.1.62', 'Display', null, null, 'usb']]);
  eq(r.blocked, null);
  eq(r.canSend, true);
  eq(w.requests.filter((u) => /manifest/.test(u)).length, 1, 'the list is read once');
  w.ask({ action: 'updates' }); w.advance(60000); w.ask({ action: 'updates' });
  eq(w.requests.filter((u) => /manifest/.test(u)).length, 1, 'and not again within ten minutes');
  eq(w.downloads.length + w.uploads.length, 0, 'looking changes nothing');
  eq(w.sent, []);
});

test('updates: versions compare as numbers, so 1.10 is newer than 1.9 and 1.9 is not newer than 1.10', () => {
  const w = upWorld();
  eq(w.run('vgVersionNewer("1.10", "1.9")'), true);
  eq(w.run('vgVersionNewer("1.9", "1.10")'), false);
  eq(w.run('vgVersionNewer("1.10", "1.10")'), false);
  eq(w.run('vgVersionNewer("2", "1.99")'), true);
  eq(w.run('vgVersionNewer("1.10", "x")'), false, 'nonsense is never older');
});

test('updates: a gauge update downloads the right file, sends it to the gauge with its checksum, and waits for the new version', () => {
  const w = upWorld();
  w.gauge.fw = '1.9';
  w.advance(1000);
  const r = w.ask({ action: 'update', id: 'gauge' });
  eq(r.started, { ok: true });
  eq(w.downloads, [{ url: 'https://gedas-dev.github.io/ncsender-plugin-vacuum-gauge/flasher/firmware/vacgauge-1.10/ESP32/app.bin', file: '.vacuum-gauge-firmware/gauge-ESP32.bin' }]);
  eq(w.dev('gauge').state, 'downloading');
  w.pendingDownload();
  eq(w.uploads.length, 1);
  eq(w.uploads[0].url, 'http://192.168.1.50/api/update');
  eq(w.uploads[0].method, 'POST');
  eq(w.uploads[0].file, '.vacuum-gauge-firmware/gauge-ESP32.bin');
  eq(w.uploads[0].headers['X-Firmware-Kind'], 'gauge');
  eq(w.uploads[0].headers['X-Firmware-MD5'], 'a'.repeat(32));
  eq(w.dev('gauge').state, 'sending');
  w.pendingUpload();
  eq(w.dev('gauge').state, 'restarting');
  // the gauge restarts: gone for a few seconds, then back with 1.10
  w.gauge = null; w.advance(8000);
  eq(w.dev('gauge').state, 'restarting', 'still listed while it restarts');
  w.gauge = { inHg: -0.2, fw: '1.10', chip: 'esp32', kind: 'gauge', ota: 1, ip: '192.168.1.50', screens: [] };
  w.advance(1000);
  const d = w.dev('gauge');
  eq([d.state, d.fw, d.done, d.error], ['current', '1.10', true, null]);
  eq(w.sent, [], 'nothing went to the machine');
  eq(w.stops, 0);
});

test('updates: a screen update goes to the screen, not to the gauge', () => {
  const w = upWorld();
  w.gauge.screens = [{ ip: '192.168.1.61', kind: 'ws5b', fw: '1.8' }];
  w.advance(1000);
  eq(w.ask({ action: 'update', id: 'screen:192.168.1.61' }).started, { ok: true });
  eq(w.downloads[0].url, 'https://gedas-dev.github.io/ncsender-plugin-vacuum-gauge/flasher/firmware/vacdisplay5b-1.9/ESP32-S3/app.bin');
  w.pendingDownload();
  eq(w.uploads[0].url, 'http://192.168.1.61/api/update');
  eq(w.uploads[0].headers['X-Firmware-Kind'], 'ws5b');
  w.pendingUpload();
  w.gauge.screens = []; w.advance(5000);
  eq(w.dev('screen:192.168.1.61').state, 'restarting', 'kept while it is off the list');
  w.gauge.screens = [{ ip: '192.168.1.61', kind: 'ws5b', fw: '1.9' }]; w.advance(1000);
  const d = w.dev('screen:192.168.1.61');
  eq([d.state, d.done], ['current', true]);
});

test('updates: never while a job runs, is paused, or the machine moves; and one at a time', () => {
  for (const st of [{ jobStatus: 'running', machineStatus: 'Run' }, { jobStatus: 'paused', machineStatus: 'Hold:0' }, { jobStatus: 'paused', machineStatus: 'Idle' }, { jobStatus: 'idle', machineStatus: 'Jog' }, { jobStatus: 'idle', machineStatus: 'Run' }]) {
    const w = upWorld(); w.gauge.fw = '1.9'; w.advance(1000);
    w.state = st;
    const r = w.ask({ action: 'update', id: 'gauge' });
    eq(r.started.ok, false, JSON.stringify(st));
    ok(/job|moving/.test(r.started.error), r.started.error);
    ok(r.blocked, 'the window is told why');
    eq(w.downloads.length, 0);
  }
  // a job starting while the file downloads: nothing is sent
  const w = upWorld(); w.gauge.fw = '1.9'; w.advance(1000);
  w.ask({ action: 'update', id: 'gauge' });
  eq(w.ask({ action: 'update', id: 'gauge' }).started.error, 'Another update is still running');
  w.state = { jobStatus: 'running', machineStatus: 'Run' };
  w.pendingDownload();
  eq(w.uploads.length, 0, 'not sent once a job started');
  ok(/job/.test(w.dev('gauge').error), 'and the window says why');
});

test('updates: what the gauge reports can never send a file outside the shop network', () => {
  const w = upWorld();
  w.gauge.fw = '1.9';
  w.gauge.ip = '8.8.8.8';
  w.gauge.screens = [{ ip: '8.8.4.4', kind: 'cores3', fw: '1.1' }, { ip: 'http://evil', kind: 'cores3', fw: '1.1' }, { ip: '192.168.1.60', kind: 'cores3"', fw: '1.1' }, { ip: '192.168.1.60', kind: 'cores3', fw: '1.1<script>' }];
  w.run('VG.ip = null');     // never learned a private address
  w.advance(1000);
  const r = w.ask({ action: 'updates' });
  eq(r.devices.map((d) => [d.id, d.state]), [['gauge', 'available'], ['screen:192.168.1.60', 'usb']], 'public addresses are dropped, odd text is not used');
  // The gauge address itself is a name: with no private address learned, nothing is sent
  const s = w.ask({ action: 'update', id: 'gauge' });
  eq(s.started, { ok: false, error: 'Its address is not known' });
  eq(w.downloads.length + w.uploads.length, 0);
  // and an outside address that got into the gauge's address some other way is refused too
  w.run('VG.ip = "8.8.8.8"');
  eq(w.ask({ action: 'update', id: 'gauge' }).started, { ok: false, error: 'Its address is not known' });
  eq(w.downloads.length + w.uploads.length, 0);
});

test('updates: a bad version list offers nothing, and paths in it can only point at the firmware folder', () => {
  const bad = [
    { ok: false, status: 404, body: '' },
    { ok: true, status: 200, body: '<html>' },
    { ok: true, status: 200, body: '{"firmwares":"x"}' },
    { ok: true, status: 200, body: JSON.stringify({ firmwares: [{ id: 'gauge', version: '9.9', builds: { 'ESP32': { app: { path: '../../etc/passwd', size: 5000, md5: 'a'.repeat(32) } } } }] }) },
    { ok: true, status: 200, body: JSON.stringify({ firmwares: [{ id: 'gauge', version: '9.9', builds: { 'ESP32': { app: { path: 'https://evil/app.bin', size: 5000, md5: 'a'.repeat(32) } } } }] }) },
    { ok: true, status: 200, body: JSON.stringify({ firmwares: [{ id: 'gauge', version: '9.9', builds: { 'ESP32': { app: { path: 'firmware/vacgauge-9.9/ESP32/app.bin', size: 5000, md5: 'nothex' } } } }] }) },
    { ok: true, status: 200, body: JSON.stringify({ firmwares: [{ id: 'gauge', version: '9.9', builds: { 'ESP32': { parts: [] } } }] }) }
  ];
  for (const m of bad) {
    const w = upWorld(); w.manifest = m; w.gauge.fw = '1.9'; w.advance(1000);
    const d = w.dev('gauge');
    ok(d.state !== 'available', 'nothing offered for ' + m.body.slice(0, 60));
    eq(w.ask({ action: 'update', id: 'gauge' }).started.ok, false);
    eq(w.downloads.length, 0);
  }
});

test('updates: every way it can fail is reported, and the next try is possible', () => {
  const cases = [
    ['download fails', (w) => { w.download = () => ({ ok: false, status: 404 }); }, /downloaded/],
    ['wrong size', (w) => { w.download = () => ({ ok: true, status: 200, size: 12 }); }, /wrong size/],
    ['device refuses', (w) => { w.upload = () => ({ ok: false, status: 400, body: '{"ok":false,"error":"This firmware is for another chip"}' }); }, /another chip/],
    ['device says nothing', (w) => { w.upload = () => ({ ok: false, status: 0, body: '', error: 'timeout' }); }, /did not take/],
    ['odd answer', (w) => { w.upload = () => ({ ok: true, status: 200, body: 'OK' }); }, /did not take/]
  ];
  for (const [name, setup, want] of cases) {
    const w = upWorld(); w.gauge.fw = '1.9'; w.advance(1000); setup(w);
    w.ask({ action: 'update', id: 'gauge' });
    w.pendingDownload();
    if (w.pendingUpload && w.uploads.length) w.pendingUpload();
    const d = w.dev('gauge');
    ok(d, name + ': still listed');
    ok(want.test(d.error || ''), name + ': ' + d.error);
    eq(d.state, 'available', name + ': can be tried again');
    eq(w.ask({ action: 'update', id: 'gauge' }).started.ok, true, name + ': a new try starts');
  }
  // sent, but the gauge never comes back with the new version
  const w = upWorld(); w.gauge.fw = '1.9'; w.advance(1000);
  w.ask({ action: 'update', id: 'gauge' }); w.pendingDownload(); w.pendingUpload();
  w.advance(95000);
  ok(/1\.9, not 1\.10/.test(w.dev('gauge').error), w.dev('gauge').error);
  const v = upWorld(); v.gauge.fw = '1.9'; v.advance(1000);
  v.ask({ action: 'update', id: 'gauge' }); v.pendingDownload(); v.pendingUpload();
  v.gauge = null; v.advance(95000);
  ok(/did not come back/.test(v.dev('gauge').error), v.dev('gauge').error);
  eq(v.dev('gauge').state, 'offline', 'listed as not answering, with the reason');
  eq(v.ask({ action: 'update', id: 'gauge' }).started, { ok: false, error: 'That device is not answering' }, 'no new try while it does not answer');
});

test('updates: an old gauge, an ncSender without file access, and a device with nothing newer', () => {
  const old = upWorld(); old.gauge = { inHg: -0.1, fw: '1.9', chip: 'esp32', ip: '192.168.1.50', displays: 1 }; old.advance(1000);
  eq(old.dev('gauge').state, 'usb', 'gauge 1.9 needs one USB flash');
  eq(old.ask({ action: 'update', id: 'gauge' }).started, { ok: false, error: 'Flash it once over USB with the web flasher' });
  const nf = upWorld({ noFiles: true }); nf.gauge.fw = '1.9'; nf.advance(1000);
  eq(nf.ask({ action: 'updates' }).canSend, false);
  eq(nf.ask({ action: 'update', id: 'gauge' }).started.error, 'This ncSender version cannot send firmware');
  const cur = upWorld(); cur.advance(1000);
  eq(cur.dev('gauge').state, 'current');
  eq(cur.ask({ action: 'update', id: 'gauge' }).started.error, 'There is no newer version for it');
  eq(cur.ask({ action: 'update', id: 'screen:10.0.0.9' }).started.error, 'That device is not answering');
  eq(cur.downloads.length, 0);
});

test('updates: the manifest grants the file permission the update needs', () => {
  const m = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'plugin', 'manifest.json'), 'utf8'));
  ok(m.permissions.indexOf('files') >= 0 && m.permissions.indexOf('network') >= 0, JSON.stringify(m.permissions));
});

test('devices page: the updates answer says what the gauge reports, and nothing made up when it is silent', () => {
  const w = upWorld();
  w.gauge.rssi = -63; w.gauge.uptimeSec = 3600;
  w.advance(1000);
  let g = w.ask({ action: 'updates' }).gauge;
  eq([g.ok, g.ip, g.rssi, g.uptimeSec, g.error], [true, '192.168.1.50', -63, 3600, null]);
  ok(typeof g.inHg === 'number');
  w.gauge = null; w.advance(20000);
  g = w.ask({ action: 'updates' }).gauge;
  eq([g.ok, g.inHg], [false, null], 'a silent gauge has no reading');
  ok(typeof g.error === 'string' && g.error.length > 0);
  eq(w.sent, []);
});

// ---- Find: the gauge on the network ----
function scanWorld() {
  const w = { calls: [], sent: [], now: 2e9, tick: null };
  const pc = {
    setInterval(fn) { w.tick = fn; },
    http: { request(o, cb) { w.calls.push({ url: o.url, cb, timeoutMs: o.timeoutMs }); return true; } },
    sendCommand(c) { w.sent.push(c); }, stopJob() {}, showNotice() {}, getServerState() { return { machineStatus: 'Idle' }; }, getFirmwareSetting() { return null; }
  };
  const RealDate = Date;
  const ctx = vm.createContext({ pluginContext: pc, console, Date: Object.assign(function () { return new RealDate(w.now); }, { now: () => w.now }) });
  vm.runInContext(SRC, ctx);
  w.run = (code) => vm.runInContext(code, ctx);
  w.run('buildInitialConfig({ device: "192.168.7.30", pollMs: 500 })');
  w.ask = (req) => { ctx.__r = req; return JSON.parse(w.run('JSON.stringify(onRequest(__r))')); };
  w.scans = () => w.calls.filter((c) => /\/api\/vacuum$/.test(c.url) && !/192\.168\.7\.30\/api\/vacuum$/.test(c.url) || (/\/api\/vacuum$/.test(c.url) && c.scan));
  // Answer every open scan question: gauges at the given last numbers.
  w.answer = (gauges) => { w.calls.filter((c) => !c.done && /^http:\/\/[\d.]+\/api\/vacuum$/.test(c.url)).forEach((c) => {
    c.done = true; const n = +/\.(\d+)\/api/.exec(c.url)[1]; const g = gauges[n];
    c.cb(g === undefined ? { ok: false, status: 0, body: '', error: 'refused' } : g); }); };
  return w;
}

test('find: asks every address of a home network once, 48 at a time, and lists only gauges', () => {
  const w = scanWorld();
  let r = w.ask({ action: 'scan', network: '192.168.7' });
  eq(r.scan.running, true);
  eq(w.calls.filter((c) => /\/api\/vacuum$/.test(c.url)).length, 48, 'no more than 48 out at once');
  const gauges = { 30: { ok: true, status: 200, body: JSON.stringify({ inHg: -18.24, kind: 'gauge', fw: '1.11', chip: 'esp32', name: 'Gauge' }) },
    31: { ok: false, status: 503, body: '{"error":"sensor not connected"}' }, 40: { ok: true, status: 200, body: '<html>router</html>' },
    41: { ok: true, status: 200, body: '{"inHg":-3}' }, 42: { ok: false, status: 503, body: '{"error":"busy"}' } };
  for (let i = 0; i < 10; i++) w.answer(gauges);
  const urls = w.calls.map((c) => c.url).filter((u) => /\/api\/vacuum$/.test(u));
  eq(new Set(urls).size, 254, 'every address from .1 to .254, each once');
  ok(w.calls.every((c) => !/display=/.test(c.url)), 'never counted as a shop screen');
  r = w.ask({ action: 'scanstatus' });
  eq(r.scan.running, false);
  eq(r.scan.found.map((x) => [x.ip, x.fw, x.inHg, x.noSensor, x.used]), [['192.168.7.30', '1.11', -18.2, false, true], ['192.168.7.31', null, null, true, false]]);
  eq(w.sent, [], 'nothing sent to the machine');
});

test('find: only home networks; a second search waits; unanswered addresses are given up after 6 s', () => {
  for (const bad of ['8.8.8', '172.32.1', '192.169.0', '300.1.1', '', null, 7, ['192.168.1']]) {
    const w = scanWorld();
    const r = w.ask({ action: 'scan', network: bad });
    ok(/home network/.test(r.scan.error), String(bad));
    eq(w.calls.length, 0, String(bad));
  }
  const w = scanWorld();
  w.ask({ action: 'scan', network: '10.0.4' });
  w.ask({ action: 'scan', network: '10.0.5' });
  ok(w.calls.every((c) => /^http:\/\/10\.0\.4\./.test(c.url)), 'still the first search');
  for (let t = 0; t < 40; t++) { w.now += 1000; w.tick(); }
  const r = w.ask({ action: 'scanstatus' });
  eq([r.scan.running, r.scan.done, r.scan.found.length], [false, 254, 0], 'done although nothing answered');
});

const WINDOW = fs.readFileSync(path.join(__dirname, '..', 'plugin', 'config.html'), 'utf8');
const WSCRIPT = WINDOW.slice(WINDOW.indexOf('<script>'));
test('devices page: an update is only sent from "Update now", after its confirmation', () => {
  eq(WSCRIPT.split("action: 'update'").length - 1, 1, 'one place sends it');
  const yes = WSCRIPT.slice(WSCRIPT.indexOf("$('vgd-yes').addEventListener"), WSCRIPT.indexOf("$('vg-zero').addEventListener"));
  ok(/action: 'update'/.test(yes) && /if \(confirming !== pick\) return;/.test(yes), 'only from the confirmation of the device shown');
  const go = WSCRIPT.slice(WSCRIPT.indexOf("$('vgd-go').addEventListener"), WSCRIPT.indexOf("$('vg-sum').addEventListener"));
  ok(!/fwAsk\(/.test(go), 'Update only opens the confirmation');
  ok(!/window\.confirm\([^)]*Update/.test(WSCRIPT), 'no browser dialog for an update');
  ok(/data-page="devices"/.test(WINDOW) && /data-page="gauge"/.test(WINDOW), 'Gauge | Devices at the top');
  ok(!/pluginContext\.log\(/.test(WINDOW), 'the window never calls pluginContext.log');
});

// ---- "Update now" in the window: runs the window's own update code against a fake ncSender ----------
// The fetches answer at once (a synchronous stand-in for promises), so every step can be checked in order.
function updWorld(html, P, closeId, opts) {
  opts = opts || {};
  const start = html.indexOf('// ---- Update this plugin from its own window');
  const from = html.indexOf('(function () {', start), end = html.indexOf('\n  })();\n', from) + 8;
  if (start < 0 || from < 0 || end < 8) throw new Error('update code not found in the window');
  const code = html.slice(from, end);
  const sync = (v, bad) => ({ then(a, b) { try { if (bad) return b ? sync(b(v)) : sync(v, true); const r = a ? a(v) : v; return r && r.then ? r : sync(r); } catch (e) { return sync(e, true); } }, catch(b) { return this.then(null, b); } });
  const w = { calls: [], job: null, info: { hasUpdate: false, currentVersion: '1.0.0' }, updateAnswer: { status: 200, body: { success: true } }, stateDown: false, closed: 0, timers: [], intervals: [] };
  const els = {};
  // as in a page, textContent and innerHTML are one content: setting either replaces it
  const elem = (id) => els[id] || (els[id] = { id, hidden: id === P + '-upd' || id === P + '-upd-list', _c: '', className: '', disabled: false, on: {},
    get textContent() { return this._c.replace(/<[^>]*>/g, ''); }, set textContent(v) { this._c = String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;'); },
    get innerHTML() { return this._c; }, set innerHTML(v) { this._c = String(v); },
    addEventListener(t, f) { this.on[t] = f; }, click() { if (id === closeId) w.closed++; if (this.on.click) this.on.click(); } });
  const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: () => body === undefined ? sync(new Error('no json'), true) : sync(body) });
  const fetch = (url, o) => {
    const m = (o && o.method) || 'GET'; w.calls.push(m + ' ' + url);
    if (/\/check-update$/.test(url)) return sync(res(200, w.info));
    if (/\/api\/server-state$/.test(url)) return w.stateDown ? sync(new Error('offline'), true) : sync(res(200, { jobLoaded: w.job ? { status: w.job } : null }));
    if (/\/update$/.test(url) && m === 'POST') return sync(res(w.updateAnswer.status, w.updateAnswer.body));
    return sync(res(404, {}));
  };
  const root = { querySelector: (sel) => elem(sel.slice(1)) };
  const fn = new Function('root', 'document', 'fetch', 'setTimeout', 'setInterval', 'clearInterval', 'BASE', 'apiBase', 'PLUGIN_ID', code);
  fn(root, { body: { contains: () => true } }, fetch, (f) => w.timers.push(f), (f) => { w.intervals.push(f); return 1; }, () => {}, 'http://nc', () => 'http://nc', opts.id || 'my.plugin');
  w.el = elem; w.P = P;
  w.open = () => { w.timers.splice(0).forEach((f) => f()); };   // the first check, 1.2 s after opening
  w.later = () => { w.intervals.forEach((f) => f()); };         // the 30-minute re-check
  w.text = () => elem(P + '-upd-text').textContent;
  w.go = () => elem(P + '-upd-go').click();
  w.updates = () => w.calls.filter((c) => /^POST .*\/update$/.test(c)).length;
  return w;
}
const UPD_NEW = { hasUpdate: true, currentVersion: '1.0.0', latestVersion: '1.1.0', releaseNotes: "## What's Changed\n\n### New Features\n- **Update**: from the window.\n\n### Bug Fixes\n- **Text**: <b>no</b> markup.\n" };
const UPD_CASES = [
  ['no update: nothing is shown and nothing is installed', (w, ok) => {
    w.open(); ok(w.el(w.P + '-upd').hidden === true, 'hidden'); w.go(); ok(w.updates() === 0, 'no update call');
    ok(w.calls[0] === 'GET http://nc/api/plugins/my.plugin/check-update', 'asks ncSender for this plugin: ' + w.calls[0]);
  }],
  ['an update: the banner names both versions and opening the window installs nothing', (w, ok) => {
    w.info = UPD_NEW; w.open();
    ok(w.el(w.P + '-upd').hidden === false, 'shown');
    ok(w.text() === 'Version 1.1.0 of this plugin is ready. You have 1.0.0. Your settings are kept.', w.text());
    ok(w.updates() === 0 && w.calls.every((c) => /^GET /.test(c)), 'only questions are sent');
  }],
  ["What's new shows the release notes, with any markup in them shown as text", (w, ok) => {
    w.info = UPD_NEW; w.open(); w.el(w.P + '-upd-notes').click();
    const l = w.el(w.P + '-upd-list');
    ok(l.hidden === false, 'list shown');
    ok(l.innerHTML === '<h5>New Features</h5><li><b>Update</b>: from the window.</li><h5>Bug Fixes</h5><li><b>Text</b>: &lt;b&gt;no&lt;/b&gt; markup.</li>', l.innerHTML);
    w.el(w.P + '-upd-notes').click(); ok(l.hidden === true, 'hidden again');
  }],
  ['a running or paused job blocks the update', (w, ok) => {
    w.info = UPD_NEW; w.open();
    ['running', 'paused'].forEach((j) => { w.job = j; w.go(); ok(w.text() === 'A job is running or paused. Update the plugin when the job has finished.', w.text()); });
    ok(w.updates() === 0, 'no update call');
    w.job = 'completed'; w.go(); ok(w.updates() === 1, 'a finished job does not block');
  }],
  ['if the job state cannot be read, nothing is updated', (w, ok) => {
    w.info = UPD_NEW; w.open(); w.stateDown = true; w.go();
    ok(w.updates() === 0, 'no update call'); ok(/Couldn't ask ncSender whether a job is running/.test(w.text()), w.text());
  }],
  ['a failed update is told, with what ncSender said, and can be tried again', (w, ok) => {
    w.info = UPD_NEW; w.open(); w.updateAnswer = { status: 400, body: { error: 'download failed' } }; w.go();
    ok(w.text() === 'The update did not work: download failed. Try again, or update under Settings > Plugins.', w.text());
    ok(w.el(w.P + '-upd-go').textContent === 'Try again', 'button');
    w.updateAnswer = { status: 500, body: undefined }; w.go(); ok(/ncSender answered 500/.test(w.text()), w.text());
    w.updateAnswer = { status: 200, body: { success: true } }; w.go(); ok(w.updates() === 3 && /^Updated to 1.1.0\./.test(w.text()), w.text());
  }],
  ['after the update: reopen the window, the button closes it, and it is not installed twice', (w, ok) => {
    w.info = UPD_NEW; w.open(); w.go();
    ok(w.text() === 'Updated to 1.1.0. Close this window and open it again to use the new version.', w.text());
    ok(w.el(w.P + '-upd-go').textContent === 'Close', 'button reads Close');
    w.go(); ok(w.closed === 1 && w.updates() === 1, 'Close closes and does not update again');
    const before = w.calls.length; w.later(); ok(w.calls.length === before, 'no more checks after the update');
  }],
  ['an update that appears later is found by the 30-minute check', (w, ok) => {
    w.open(); ok(w.el(w.P + '-upd').hidden === true, 'nothing at first');
    w.info = UPD_NEW; w.later(); ok(w.el(w.P + '-upd').hidden === false, 'shown later');
  }],
  ['nonsense from check-update is ignored', (w, ok) => {
    w.info = UPD_NEW; w.open(); w.info = { hasUpdate: 'yes' }; w.later();
    ok(w.text() === 'Version 1.1.0 of this plugin is ready. You have 1.0.0. Your settings are kept.', 'the last good answer stays');
  }]
];
const UPD_HTML = require('fs').readFileSync(require('path').join(__dirname, '..', 'plugin', 'config.html'), 'utf8');
UPD_CASES.forEach(([name, fn]) => test('update from the window: ' + name, () => fn(updWorld(UPD_HTML, 'vgu', 'vg-close'), (c, what) => { if (!c) throw new Error(what || 'condition is false'); })));
test('update from the window: only Update now installs, and only after asking about the job', () => {
  const code = UPD_HTML.slice(UPD_HTML.indexOf('// ---- Update this plugin from its own window'));
  const posts = code.split("method: 'POST'").length - 1;
  if (posts !== 1) throw new Error('one POST in the update code, found ' + posts);
  const go = code.slice(code.indexOf("el('vgu-upd-go').addEventListener"));
  if (!(go.indexOf('jobBusy()') >= 0 && go.indexOf('jobBusy()') < go.indexOf("/update'"))) throw new Error('the job is asked about before the update');
  if (/window\.(confirm|alert)\(/.test(code)) throw new Error('no browser dialogs');
});

// ---- the real product names, the same in the flasher, the Devices page and the guide ----
test('names: the flasher offers each firmware under the real product name', () => {
  const m = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'flasher', 'manifest.json'), 'utf8'));
  eq(m.firmwares.map((f) => f.name), ['Vacuum Gauge: M5Stack Atom-Lite', 'Display: M5Stack CoreS3 Lite', 'Display: Waveshare ESP32-S3-Touch-LCD-5B']);
  ok(/Unit Tube Pressure/.test(m.firmwares[0].description) && /U130/.test(m.firmwares[0].description), 'the gauge text names the sensor');
  ok(/not the ESP32-S3-LCD-5B without touch/.test(m.firmwares[2].description), 'the Waveshare text warns about the board without touch');
  const page = fs.readFileSync(path.join(__dirname, '..', 'docs', 'flasher', 'index.html'), 'utf8');
  ok(!/Shop Display|Waveshare 5 inch/.test(page), 'no old name left on the flasher page');
  ok(/\.choice \.name \.nowrap \{ white-space: nowrap; \}/.test(page), 'a part number in a title is kept whole');
});
test('names: the Devices page uses the same names and keeps a part number whole', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'plugin', 'commands.js'), 'utf8');
  ok(/cores3: 'M5Stack CoreS3 Lite', ws5b: 'Waveshare ESP32-S3-Touch-LCD-5B'/.test(src), 'device names');
  const whole = new Function('fwEsc', WINDOW.slice(WINDOW.indexOf('  function whole(text)'), WINDOW.indexOf('  function field(label')) + ' return whole;')((t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;'));
  eq(whole('Waveshare ESP32-S3-Touch-LCD-5B'), 'Waveshare <span class="whole">ESP32-S3-Touch-LCD-5B</span>');
  eq(whole('Update the <x> to 1.10?'), 'Update the &lt;x> to 1.10?');
  ok(/\$\('vgd-title'\)\.innerHTML = whole\(d\.name\);/.test(WINDOW) && /<span class="vgd-name">' \+ whole\(d\.name\)/.test(WINDOW), 'title and list use it');
});

const assert = require('assert');
test('displays: both show the dust extractor and pump strip from the Shelly plugin, the same way', () => {
  const fs2 = require('fs'), path2 = require('path');
  const ino = (n) => fs2.readFileSync(path2.join(__dirname, '..', 'firmware', n, n + '.ino'), 'utf8');
  const core = ino('VacDisplay'), ws = ino('VacDisplay5B');
  const fn = (src, name) => { const i = src.indexOf(name); assert.ok(i >= 0, name); return src.slice(i, src.indexOf('\n}\n', i) + 3); };
  for (const src of [core, ws]) {
    assert.ok(src.includes('/api/plugins/com.community.shellydustextractor/request'), 'asks the Shelly plugin');
    assert.ok(src.includes('{\\"action\\":\\"meter\\"}'), 'for the meter');
    assert.ok(/pollPower\(now\);/.test(src), 'from the main loop');
  }
  // The reading and the reasons are one and the same code on both screens.
  for (const f of ['int jsonFlag(', 'bool parseMeter(', 'void pollPower(', 'void cleanNcHost(', 'String powerProblem(', 'const char* powerName(']) assert.strictEqual(fn(ws, f), fn(core, f), f);
  assert.ok(/const unsigned long POWER_MS = 2000, POWER_SLOW_MS = 10000, POWER_ABSENT_MS = 60000, POWER_STALE_MS = 8000;/.test(ws));
  // The 5B shows the whole page smaller above the strip, so nothing on it is covered.
  assert.ok(/pushRotateZoomWithAA\(&framed/.test(ws) && /drawStrip\(framed, H - strip, strip\)/.test(ws));
});

test('window and pinned mini gauge: both show the dust extractor and pump amps, read the same way', () => {
  const fs2 = require('fs'), path2 = require('path'), vm2 = require('vm');
  const page = (n) => fs2.readFileSync(path2.join(__dirname, '..', 'plugin', n), 'utf8');
  const win = page('config.html'), ov = page('overlay.html');
  const block = (src) => { const i = src.indexOf('  function vgPowerCells('); assert.ok(i >= 0); return src.slice(i, src.indexOf('\n  }\n', src.indexOf('function vgPowerHtml(', i)) + 4); };
  assert.strictEqual(block(ov), block(win), 'one and the same code in both');
  for (const src of [win, ov]) {
    assert.ok(/shellydustextractor/.test(src) && /JSON\.stringify\(\{ action: 'meter' \}\)/.test(src), 'asks the Shelly plugin for the meter');
    assert.ok(/<= ?(8000|POWER_STALE_MS)/.test(src), 'hides readings older than 8 s');
  }
  // The pinned gauge only reads: the only thing it sends to the Shelly plugin is the meter question.
  assert.strictEqual((ov.match(/shellydustextractor/g) || []).length, 1);
  assert.ok(!/action: '(on|off)'/.test(ov));
  const ctx = vm2.createContext({});
  vm2.runInContext(block(win), ctx);
  const cells = (r) => { ctx.__r = r; return vm2.runInContext('vgPowerCells(__r)', ctx); };
  const html = (c) => { ctx.__c = c; return vm2.runInContext('vgPowerHtml(__c)', ctx); };
  const on = (key, amps, load, limit) => ({ key, on: true, reach: true, busy: false, amps, limit: limit === undefined ? 8 : limit, load });
  // Not a meter reading: nothing (older Shelly plugin, no plugin, an error).
  for (const r of [null, undefined, {}, { devices: {} }, { meter: 2, devices: [] }, { meter: 1 }, { meter: 1, devices: 'x' }, 'text', 5]) assert.strictEqual(cells(r), null, JSON.stringify(r));
  let c = cells({ meter: 1, devices: [on('dust', 6.44, 'ok'), on('pump', 7.6, 'near')] });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(c.map((x) => [x.name, x.text, x.dot, x.warn]))), [['Dust', '6.4 A', '#3fb950', ''], ['Pump', '7.6 A', '#f5b83d', '#f5b83d']]);
  assert.ok(Math.abs(c[0].fill - 6.44 / 8) < 1e-9);
  c = cells({ meter: 1, devices: [on('dust', 9.1, 'over')] });
  assert.strictEqual(c[0].dot, '#e5484d'); assert.strictEqual(c[0].fill, 1, 'the bar stops at full');
  // No amps, no limit, off, switching, no reply, unknown.
  c = cells({ meter: 1, devices: [on('dust', null, null), on('pump', 3, 'ok', null)] });
  assert.strictEqual(c[0].text, 'On'); assert.strictEqual(c[0].fill, null); assert.strictEqual(c[1].fill, null);
  assert.strictEqual(cells({ meter: 1, devices: [{ key: 'dust', on: false, reach: true }] })[0].text, 'Off');
  assert.strictEqual(cells({ meter: 1, devices: [{ key: 'dust', on: true, reach: true, busy: true, amps: 5 }] })[0].text, '...');
  assert.strictEqual(cells({ meter: 1, devices: [{ key: 'pump', on: true, reach: false, amps: 5 }] })[0].text, 'no reply');
  assert.strictEqual(cells({ meter: 1, devices: [{ key: 'pump' }] })[0].text, '--');
  // Mist and air (no amps) are left out; never more than two.
  c = cells({ meter: 1, devices: [{ key: 'mist', on: true }, on('pump', 2, 'ok'), { key: 'air' }, on('dust', 1, 'ok'), on('dust', 1, 'ok')] });
  assert.strictEqual(c.map((x) => x.key).join(), 'pump,dust');
  // Nonsense numbers are not shown as amps, and nothing a reply holds reaches the page as markup.
  for (const amps of ['7', NaN, Infinity, -1, 5000, '<b>', {}, [3]]) assert.strictEqual(cells({ meter: 1, devices: [on('dust', amps, 'ok')] })[0].text, 'On', String(amps));
  for (const bad of [{ key: '<img src=x>', on: true }, { key: 'dust', on: true, amps: 2, load: '"><script>' }, null, 7, 'dust']) {
    const h = html(cells({ meter: 1, devices: [bad, on('pump', 1, 'ok')] }));
    assert.ok(!/<img|<script|">/.test(h.replace(/style="[^"]*"/g, '').replace(/class="[^"]*"/g, '')), h);
  }
  // Random replies never throw.
  const pick = (a) => a[Math.floor(Math.random() * a.length)];
  const any = () => pick([null, true, false, 0, -1, 7.5, NaN, '', 'on', 'over', 'near', [], {}, 'dust', 'pump']);
  for (let i = 0; i < 2000; i++) {
    const r = { meter: pick([1, 1, 1, 0, '1']), devices: Array.from({ length: Math.floor(Math.random() * 5) }, () => pick([null, 3, { key: pick(['dust', 'pump', any()]), on: any(), reach: any(), busy: any(), amps: any(), limit: any(), load: any() }])) };
    const out = cells(r); if (out) html(out);
  }
});

test('Close is at the top right and the same size as every other button, as in every plugin', () => {
  const page = require('fs').readFileSync(require('path').join(__dirname, '..', 'plugin', 'config.html'), 'utf8');
  const style = page.slice(page.indexOf('<style>'), page.indexOf('</style>'));
  assert.ok(/<div class="vg-head">[\s\S]*?<button class="vg-btn[^"]*" id="vg-close" type="button">Close<\/button>\s*<\/div>/.test(page), 'Close is the last thing in the top bar');
  assert.strictEqual((page.match(/id="vg-close"/g) || []).length, 1);
  assert.ok(!/vg-close[^{}]*\{[^}]*(min-height|padding|font-size|height|width)\s*:/.test(style), 'Close has the standard button size');
  assert.ok(!/\.vg-btn[^{}]*\{[^}]*min-height\s*:/.test(style), 'no button is made taller than the others');
  assert.ok(/\n  \.vg-btn \{ padding: 10px 16px;[^}]*font-size: \.92rem;/.test(style), 'the standard button, the same as in Shelly Dust & Vacuum');
});

test('flasher: every firmware file the list names is there, and the WiFi update size and MD5 match it', () => {
  const fs2 = require('fs'), path2 = require('path'), crypto = require('crypto');
  const root = path2.join(__dirname, '..', 'docs', 'flasher');
  const m = JSON.parse(fs2.readFileSync(path2.join(root, 'manifest.json'), 'utf8'));
  for (const f of m.firmwares) for (const b of Object.values(f.builds)) {
    for (const p of b.parts) assert.ok(fs2.existsSync(path2.join(root, p.path)), p.path);
    const app = fs2.readFileSync(path2.join(root, b.app.path));
    assert.strictEqual(b.app.size, app.length, b.app.path + ' size');
    assert.strictEqual(b.app.md5, crypto.createHash('md5').update(app).digest('hex'), b.app.path + ' md5');
    assert.ok(b.app.path.includes('-' + f.version + '/'), f.id + ' folder names the version');
  }
  const v = (n, file) => /#define FW_VERSION "([^"]+)"/.exec(fs2.readFileSync(path2.join(__dirname, '..', 'firmware', n, file), 'utf8'))[1];
  const byId = Object.fromEntries(m.firmwares.map((f) => [f.id, f.version]));
  assert.strictEqual(byId['display-ws5b'], v('VacDisplay5B', 'VacDisplay5B.ino'));
  assert.strictEqual(byId['display-cores3'], v('VacDisplay', 'VacDisplay.ino'));
  assert.strictEqual(byId.gauge, v('VacGauge', 'VacGauge.ino'));
});

test('README and guide: the README is short and links the guide, and the guide (PDF) was built for this version', () => {
  const fsG = require('fs'), pathG = require('path'), root = pathG.join(__dirname, '..');
  const version = JSON.parse(fsG.readFileSync(pathG.join(root, 'plugin', 'manifest.json'), 'utf8')).version;
  const readme = fsG.readFileSync(pathG.join(root, 'README.md'), 'utf8');
  assert.ok(readme.includes('**Version ' + version + '**'), 'the README names version ' + version);
  assert.ok(readme.includes('(docs/Vacuum-Gauge-Guide.pdf)') && readme.split(/\s+/).length < 650, 'the README links the guide and stays short');
  assert.strictEqual((readme.match(/!\[[^\]]*\]\([^)]*\.gif/g) || []).length, 1, 'one animation in the README');
  const pdf = fsG.readFileSync(pathG.join(root, 'docs', 'Vacuum-Gauge-Guide.pdf')).toString('latin1');
  assert.ok(pdf.slice(0, 5) === '%PDF-' && pdf.includes(' ' + version + ': setup and use)'), 'the PDF was built for version ' + version + ' (python3 docs/guide/build.py)');
  const everything = readme + fsG.readFileSync(pathG.join(root, 'docs', 'guide', 'guide.md'), 'utf8') + fsG.readFileSync(pathG.join(root, 'latest_release.md'), 'utf8');
  assert.ok(!/tested in simulation|simulated ncSender|not (yet )?(been )?run on a real/i.test(everything), 'no test-status notes in what users read');
});

test('window: anything marked hidden stays hidden (the Devices arrow showed with nothing to update)', () => {
  ok(/\.vg-root \[hidden\] \{ display: none !important; \}/.test(WINDOW), 'one rule hides every [hidden] element in the window');
  const markup = WINDOW.slice(WINDOW.indexOf('<div class="vg-root" id="vg-root">'));
  ok(/id="vg-pages-pill" hidden/.test(markup), 'the Devices arrow starts hidden, inside the window');
  const before = WINDOW.slice(0, WINDOW.indexOf('<div class="vg-root" id="vg-root">'));
  ok(!/<[a-z][^>]*\shidden[\s>]/.test(before.replace(/<style>[\s\S]*?<\/style>/g, '')), 'no hidden element outside the window root');
});

test('window: the gauge address in the connection box is shown as text, never as markup', () => {
  ok(WINDOW.indexOf("'<br>Gauge IP: <b>' + fwEsc(d.ip) + '</b>'") > 0, 'd.ip goes through fwEsc');
  ok(!/\+ d\.ip \+/.test(WINDOW), 'no raw d.ip in markup');
});

// ---------- 1.12.0 ----------
// ncSender as it behaves when a setting is saved: a new engine, the old timers
// and answers gone, the private storage kept. Answers come back later.
function reloadWorld(cfg, o) {
  const w = Object.assign({ now: 1e9, sent: [], notices: [], stored: null, writes: 0, storage: true, q: [], reply: () => body({ inHg: -20, displays: 0 }),
    state: { machineStatus: 'Idle', jobStatus: 'idle', mpos: { x: -100, z: -40 }, line: 12 } }, o);
  w.load = (c) => {
    w.q = [];
    const pc = { setInterval(f) { w.tick = f; }, sendCommand(x) { w.sent.push(x); }, stopJob() { w.sent.push('STOPJOB'); },
      showNotice(title, msg) { w.notices.push(title + ' | ' + msg); }, getServerState: () => w.state, getFirmwareSetting: () => 1, overlay: { set() {}, show() {}, hide() {} },
      http: { request(q, cb) { w.q.push([q, cb]); return true; } } };
    if (w.storage) pc.storage = { get: () => (w.stored === null ? null : JSON.parse(w.stored)), set: (v) => { w.stored = JSON.stringify(v); w.writes++; return true; } };
    const ctx = vm.createContext({ pluginContext: pc, Date: { now: () => w.now } });
    vm.runInContext(SRC, ctx);
    w.run = (code) => vm.runInContext(code, ctx);
    w.ask = (p2) => { ctx.__p = p2; return JSON.parse(w.run('JSON.stringify(onRequest(__p))')); };
    ctx.__c = Object.assign({ device: '192.168.1.50', minVac: -10, guardDelaySec: 2, guardMode: 'stop', checkWhen: 'pinned' }, cfg, c); w.run('buildInitialConfig(__c)');
  };
  w.answer = () => { const q = w.q; w.q = []; for (const [rq, cb] of q) cb(/safeZHeight/.test(rq.url) ? body({ value: -5 }) : /server-state/.test(rq.url) ? body({ machineState: { homed: true } }) : w.reply(rq)); };
  w.pass = (ms) => { for (let t = 0; t < ms; t += 250) { w.now += 250; w.tick(); w.answer(); } };
  w.load();
  return w;
}
const job = (w, jobStatus, machineStatus) => { w.state.jobStatus = jobStatus; w.state.machineStatus = machineStatus || 'Run'; };
const weak = () => body({ inHg: -2.5 });

test('a setting saved during the stop does not lose the M5 or the Z raise', () => {
  for (const at of [0, 1000, 2500, 3250, 3500]) {
    const w = reloadWorld();
    w.pass(2000); job(w, 'running'); w.pass(5000);
    w.reply = weak; w.pass(3000);
    eq(w.sent, ['STOPJOB']);
    job(w, 'stopped', 'Idle'); w.pass(at);
    w.load({ miniStyle: 'dial' });
    w.pass(20000);
    eq(w.sent.filter((c, i, l) => l.indexOf(c) === i), ['STOPJOB', 'M5', '$J=G53 G21 G90 Z-5 F1500'], 'saved ' + at + ' ms after the stop');
    eq(w.sent.filter((c) => c === 'STOPJOB' || c[0] === '$').length, 2, 'one stop and one raise');
    eq(w.notices.length, 1, 'one notice');
  }
});

test('a setting saved just after the stop was sent sends no second stop', () => {
  const w = reloadWorld();
  w.pass(2000); job(w, 'running'); w.pass(5000);
  w.reply = weak; w.pass(3000);
  w.load(); w.pass(4000);                                            // the job still counts as running
  eq(w.sent, ['STOPJOB']);
});

test('a save does not repeat a warning, and unpinning on purpose is not a surprise', () => {
  const w = reloadWorld({ guardMode: 'warn' });
  w.pass(2000); job(w, 'running'); w.pass(3000); w.reply = weak; w.pass(5000);
  eq(w.notices.length, 1); w.load({ miniStyle: 'bar' }); w.pass(10000); eq(w.notices.length, 1, 'told once');
  const u = reloadWorld(); u.pass(2000); job(u, 'running'); u.pass(3000); u.load({ pinned: false }); u.pass(5000);
  eq(u.notices, []);
});

test('a stop from before a restart is not picked up later, nor over a new job', () => {
  const w = reloadWorld();
  w.pass(2000); job(w, 'running'); w.pass(5000); w.reply = weak; w.pass(3000);
  job(w, 'stopped', 'Idle'); w.pass(250);
  const kept = w.stored;
  w.now += 60000; w.load(); w.pass(10000);
  eq(w.sent, ['STOPJOB'], 'a minute later nothing is sent any more');
  eq(w.notices, [], 'nor told');
  const n = reloadWorld({}, { stored: kept, now: 1e9 + 11000 });
  n.run('0'); job(n, 'running'); n.pass(10000);
  eq(n.sent.filter((c) => c !== 'STOPJOB'), [], 'never M5 or a move into a job that runs');
  ok(/started again/.test(n.notices[0]), 'the old stop is over at once');
});

test('"Vacuum jobs only": a setting saved as the vacuum goes does not switch the check off', () => {
  for (const mode of ['stop', 'hold']) {
    const w = reloadWorld({ checkWhen: 'auto', guardMode: mode });
    w.pass(1000); job(w, 'running'); w.pass(60000);
    w.reply = weak; w.pass(1000);
    w.load({ miniStyle: 'dial' });
    w.pass(4000);
    eq(w.sent[0], mode === 'stop' ? 'STOPJOB' : '!');
    ok(!w.notices.some((n) => /check is off/.test(n)), w.notices.join());
  }
});

test('what was kept ends with the job: the next clamp job is not checked', () => {
  const w = reloadWorld({ checkWhen: 'auto' });
  w.pass(1000); job(w, 'running'); w.pass(20000);
  job(w, 'idle', 'Idle'); w.pass(1000); w.load();
  w.reply = () => body({ inHg: 0 }); w.pass(3000);
  job(w, 'running'); w.pass(3000); w.load(); w.pass(20000);
  eq(w.sent, []);
  eq(w.notices.filter((n) => /check is off for this job/.test(n)).length, 1, 'told once, also over a save');
  // ncSender stopped in the middle of a vacuum job and started again.
  const k = reloadWorld({ checkWhen: 'auto' });
  k.pass(1000); job(k, 'running'); k.pass(20000);
  job(k, null, 'Idle'); k.load(); k.reply = () => body({ inHg: 0 }); k.pass(1000);
  job(k, 'running'); k.pass(20000);
  eq(k.sent, []);
});

test('ncSender on another port: a restart in the middle of a stop still asks the right port whether the machine is homed', () => {
  const w = reloadWorld();
  w.ask({ port: 8123 }); w.pass(2000); job(w, 'running'); w.pass(5000);
  w.reply = weak; w.pass(3000); job(w, 'stopped', 'Idle'); w.pass(1000);
  w.load({ miniStyle: 'dial' });
  const asked = [], old = w.answer; w.answer = () => { w.q.forEach(([q]) => { if (/127\.0\.0\.1/.test(q.url)) asked.push(q.url); }); old(); };
  w.pass(20000);
  ok(asked.some((u) => /:8123\/api\/server-state$/.test(u)), 'asked ' + asked.join(' '));
  ok(!asked.some((u) => /:8090\//.test(u)), 'never the default port: ' + asked.join(' '));
  for (const bad of ['8123', 0, 70000, 1.5, null]) { const v = reloadWorld({}, { stored: JSON.stringify({ v: 1, device: '192.168.1.50', port: bad }) }); v.pass(500); eq(v.run('VG.port'), 8090, 'nonsense in the storage: ' + bad); }
});

test('the private storage is written a few times per job, and is not needed', () => {
  const w = reloadWorld({ checkWhen: 'auto' });
  w.pass(5000); job(w, 'running'); w.pass(3600000); job(w, 'idle', 'Idle'); w.pass(60000);
  ok(w.writes > 0 && w.writes < 12, w.writes + ' writes in an hour');
  for (const bad of ['5', '"x"', '[]', '{"v":1,"seq":5,"auto":7,"job":{}}', '{"v":1,"seq":{"startedAt":"x"}}', '{"v":2}', '{"v":1,"job":"running","auto":{"startAt":1e99,"armed":true}}']) {
    const b = reloadWorld({ checkWhen: 'auto' }, { stored: bad }); b.reply = () => body({ inHg: 0 }); job(b, 'running'); b.pass(20000); eq(b.sent, [], bad); eq(b.run('VG.guardError || null'), null, bad);
  }
  const none = reloadWorld({}, { storage: false });
  none.pass(1000); job(none, 'running'); none.pass(3000); none.reply = weak; none.pass(3000); eq(none.sent, ['STOPJOB']);
});

test('no false "gauge offline": after a save, and after ncSender was busy', () => {
  const w = reloadWorld();
  w.pass(2000); job(w, 'running'); w.pass(20000);
  w.load(); w.pass(5000); eq(w.notices, [], 'after a save');
  w.now += 30000; w.pass(5000); eq(w.notices, [], 'after 30 s without a turn');
  eq(w.ask({ action: 'status' }).diag.dropouts, 0, 'nor counted as a dropout');
  w.reply = () => ({ ok: false, status: 0, error: 'timeout' }); w.pass(20000);
  eq(w.notices.length, 1, 'a gauge that is really gone is told, once');
  ok(/^Vacuum gauge offline/.test(w.notices[0]));
  const h = reloadWorld(); h.pass(2000); job(h, 'running'); h.pass(3000); h.answer = () => { h.q = []; }; h.pass(60000);
  eq(h.notices.length, 1, 'also when no answer comes at all');
});

test('a gauge without a sensor: said as such, never a reading, still listed and updatable', () => {
  const w = reloadWorld();
  w.pass(2000); job(w, 'running'); w.pass(3000);
  w.reply = () => ({ ok: false, status: 503, body: JSON.stringify({ error: 'sensor not connected', rssi: -60, uptimeSec: 99999, ip: '192.168.1.50', fw: '1.12', chip: 'esp32', kind: 'gauge', ota: 1, raw: 0, displays: 1, screens: [{ ip: '192.168.1.60', kind: 'cores3', fw: '1.15' }] }) });
  w.pass(20000);
  eq(w.sent, [], 'nothing is sent');
  eq(w.notices.length, 1); ok(/^Vacuum sensor not connected/.test(w.notices[0]) && /not being watched/.test(w.notices[0]), w.notices[0]);
  const s = w.ask({ action: 'status' });
  eq([s.ok, s.noSensor, s.inHg, s.error, s.diag.dropouts, s.guard.displays], [false, true, null, 'The sensor is not connected', 0, 1]);
  const d = w.ask({ action: 'updates' });
  eq(d.devices.map((x) => [x.id, x.fw, x.chip, x.ota]), [['gauge', '1.12', 'ESP32', true], ['screen:192.168.1.60', '1.15', 'ESP32-S3', true]]);
  eq(d.gauge.noSensor, true);
  w.reply = () => body({ inHg: -20 }); w.pass(2000);
  eq([w.ask({}).ok, w.ask({}).noSensor], [true, false], 'back as soon as there is a signal');
  w.reply = () => ({ ok: false, status: 503, body: '{"error":"sensor not connected"}' }); w.pass(5000);
  eq(w.ask({}).noSensor, true, 'the short answer of older firmware');
});

test('zero: the window hears what the gauge answered', () => {
  const w = reloadWorld(); w.pass(1000);
  const zero = (r) => { w.q = []; const a = w.ask({ action: 'zero' }); const [, cb] = w.q.pop(); const mid = w.ask({ action: 'zerostatus' }).zero; cb(r); return [a.ok, mid.state, w.ask({ action: 'zerostatus' }).zero]; };
  eq(zero(body({ ok: true })), [true, 'asking', { state: 'ok', error: null }]);
  eq(zero({ ok: false, status: 409, body: '{"ok":false,"error":"reading is not near zero - turn the pump off and open the hose"}' })[2], { state: 'failed', error: 'reading is not near zero - turn the pump off and open the hose' });
  for (const r of [null, { ok: false }, { ok: false, body: '<html>' }, { ok: false, body: 'null' }]) eq(zero(r)[2], { state: 'failed', error: 'No reply from the gauge' });
});

test('a gauge that moved is found again, whatever answers at its old address', () => {
  for (const old of [{ ok: false, status: 404, body: '' }, body('<html>router</html>'), body({ hello: 1 }), { ok: false, status: 0, error: 'refused' }]) {
    const w = reloadWorld({ device: 'vac-gauge.local' });
    w.reply = () => body({ inHg: -20, ip: '192.168.1.50' }); w.pass(2000);
    w.reply = (q) => (q.url.indexOf('//192.168.1.50') >= 0 ? old : body({ inHg: -19, ip: '192.168.1.77' }));
    w.pass(15000);
    eq([w.run('VG.ip'), w.ask({}).inHg], ['192.168.1.77', -19], JSON.stringify(old));
  }
});

test('the last shop display going off during a job is told', () => {
  const w = reloadWorld({ pinned: false, checkWhen: 'display' });
  w.reply = () => body({ inHg: -20, displays: 1 }); w.pass(2000); job(w, 'running'); w.pass(5000);
  w.reply = () => body({ inHg: -20, displays: 0 }); w.pass(5000);
  eq(w.notices.filter((n) => /check is off now/.test(n)).length, 1);
  const c = reloadWorld({ pinned: false, checkWhen: 'display' }); c.pass(2000); job(c, 'running'); c.pass(60000);
  eq(c.notices, [], 'never on: nothing to tell');
});

test('window: choosing a style or a size never pins the mini gauge', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'plugin', 'config.html'), 'utf8');
  const saves = html.match(/savePanel\(\{[^}]*\}/g);
  eq(saves.filter((x) => /pinned/.test(x)), ['savePanel({ pinned: pin }'], 'only the pin button');
});

test('mini gauge: an old reading is not shown as live when ncSender stops answering', () => {
  const src = /<script>([\s\S]*)<\/script>/.exec(fs.readFileSync(path.join(__dirname, '..', 'plugin', 'overlay.html'), 'utf8'))[1].replace('__SERVER_PORT__', '8090');
  const els = {}, el = (id) => els[id] || (els[id] = { style: { setProperty() {} }, addEventListener() {}, setAttribute() {}, textContent: '', innerHTML: '' });
  let now = 1e9, iv = null, hang = false;
  // A fetch that calls back at once keeps this test in one go.
  const soon = (v) => ({ then(f) { let r; try { r = f(v); } catch (e) { return soon(undefined); } return r && r.then ? r : soon(r); }, catch() { return this; } });
  const never = { then() { return never; }, catch() { return never; } };
  const ctx = vm.createContext({ document: { getElementById: el }, location: { hostname: 'x', protocol: 'http:', port: '8090' }, window: {}, Date: { now: () => now }, setInterval(f) { iv = f; }, fetch: () => (hang ? never : soon({ ok: true, status: 200, json: () => soon({ ok: true, inHg: -20, cfg: { greenAt: -15, yellowAt: -8, miniStyle: 'number', miniSize: 230 } }) })) });
  vm.runInContext(src, ctx);
  const go = (ms) => { for (let t = 0; t < ms; t += 500) { now += 500; iv(); } };
  go(2000); eq([els.lab.textContent, els.num.textContent], ['HOLDING', '-20.0']);
  hang = true; go(6000); ok(els.lab.textContent !== 'HOLDING' && els.num.textContent === '--.-', els.lab.textContent + ' ' + els.num.textContent);
  hang = false; go(5000); eq(els.lab.textContent, 'HOLDING', 'and it comes back');
});

test('flasher: an ncSender address may have a port, the gauge address may not', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'docs', 'flasher', 'settings-block.js'), 'utf8').replace(/^export /gm, '');
  const ctx = vm.createContext({ TextEncoder }); vm.runInContext(src, ctx);
  const c = (nc, gauge) => { ctx.a = [nc, gauge || '192.168.1.50']; return vm.runInContext("checkDisplaySettings('wifi', 'password', cleanHostText(a[1]), cleanHostText(a[0]))", ctx); };
  for (const good of ['', 'http://192.168.1.20:8090/', '192.168.1.20', 'http://192.168.1.20:8091/', 'cnc.local:80', '192.168.1.20:65535']) eq(c(good), '', good);
  for (const bad of ['192.168.1.20:0', '192.168.1.20:65536', '192.168.1.20:', '192.168.1.20:80:80', ':8091', '192.168.1.300:8091', 'a b:80']) ok(c(bad), bad + ' is refused');
  ok(/not valid/.test(c('', '192.168.1.50:81')));
});

// The gauge's own sensor code, compiled and run on this computer.
test('gauge firmware: a dead or loose sensor signal is never a reading, on any chip', () => {
  const ino = fs.readFileSync(path.join(__dirname, '..', 'firmware', 'VacGauge', 'VacGauge.ino'), 'utf8');
  const cut = (a, b) => { const i = ino.indexOf(a), j = ino.indexOf(b, i); ok(i >= 0 && j > i, 'found in the firmware: ' + a); return ino.slice(i, j); };
  const code = cut('// Tube Pressure Unit: 0.1 V', 'WebServer server') + cut('float zeroOffsetKpa', 'unsigned long lastSampleMs') + cut('const float RAW_DEAD_BELOW', 'void addCors()');
  const cpp = `#include <initializer_list>
#include <cstdint>
#include <cstdio>
int pinSensor = 32, chip = 0; double pinVolts = 0; unsigned noise = 1;
// The pin as a circuit: the sensor behind its own resistance (or nothing, floating at pinVolts) and the chip's 45 kOhm resistors.
typedef int gpio_num_t; enum { GPIO_FLOATING, GPIO_PULLUP_ONLY, GPIO_PULLDOWN_ONLY }; int pull = GPIO_FLOATING; bool loose = false, noPulls = false; double ohms = 1000;
void gpio_set_pull_mode(gpio_num_t, int m) { pull = noPulls ? GPIO_FLOATING : m; } void delayMicroseconds(int) {}
double at() { if (pull == GPIO_FLOATING) return pinVolts; double to = pull == GPIO_PULLUP_ONLY ? 3.3 : 0; return loose ? to : (pinVolts * 45000 + to * ohms) / (45000 + ohms); }
// chip 0: ESP32 with Vref calibration, 1: ESP32 with two-point calibration (ESP-IDF's own sums), 2: the straight-line chips (S2, S3, C3, C6)
static double gain() { return chip == 2 ? 3100.0 / 4095 : (chip == 0 ? (uint32_t)(1100ull * 196602 / 4096) : 48390u) / 65536.0; }
static int offs() { return chip == 2 ? 0 : chip == 0 ? 142 : 100; }
uint16_t analogRead(int) { double r = (at() * 1000 - offs()) / gain(); noise = noise * 1103515245u + 12345u; r += (r > 3 ? (int)((noise >> 16) % 5) - 2 : 0); return r < 0 ? 0 : r > 4095 ? 4095 : (uint16_t)(r + .5); }
uint32_t analogReadMilliVolts(int p) { return (uint32_t)(analogRead(p) * gain() + offs() + .5); }
${code}
void hold(double v, int n) { pinVolts = v; for (int i = 0; i < n; i++) { if (i % 20 == 0) checkLoose(); sampleSensor(); } }
int main() {
  for (chip = 0; chip < 3; chip++) {
    haveSample = false; deadSamples = 0;
    hold(0, 40); printf("%d dead %d\\n", chip, sensorPresent());
    hold(1.1, 40); printf("%d air %d %.1f\\n", chip, sensorPresent(), currentInHg());
    hold(.4227, 200); printf("%d held %d %.1f\\n", chip, sensorPresent(), currentInHg());
    hold(0, 3); hold(.4227, 5); printf("%d blip %d %.1f\\n", chip, sensorPresent(), currentInHg());
    float worst = 0; pinVolts = 0; for (int i = 0; i < 40; i++) { sampleSensor(); if (sensorPresent() && currentInHg() < worst) worst = currentInHg(); }
    printf("%d pulled %d %.1f\\n", chip, sensorPresent(), worst);
    hold(1.1, 1); printf("%d back %d %.1f\\n", chip, sensorPresent(), currentInHg());
    for (double v : { .1, .35, .4227, 1.1, 2.0 }) { loose = true; hold(v, 80); if (sensorPresent() || pull != GPIO_FLOATING) printf("%d FLOATING_READS %g\\n", chip, v); loose = false; hold(1.1, 25); if (!sensorPresent()) printf("%d NOT_BACK %g\\n", chip, v); }
    for (double r : { 0., 1000., 10000., 30000. }) for (double v : { .2, .4227, 1.1, 3.1 }) { ohms = r; hold(v, 100); if (!sensorPresent()) printf("%d FALSE_LOOSE %g %g\\n", chip, r, v); } ohms = 1000;
    noPulls = true; loose = true; hold(.4227, 80); if (!sensorPresent()) printf("%d NOPULLS\\n", chip); noPulls = loose = false; hold(1.1, 40);
    hold(.185, 200); printf("%d strong %d %.1f\\n", chip, sensorPresent(), currentInHg());
  }
}`;
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'vg-')), run = require('child_process').execFileSync;
  fs.writeFileSync(path.join(dir, 'a.cpp'), cpp);
  run('c++', ['-std=c++17', '-o', path.join(dir, 'a'), path.join(dir, 'a.cpp')]);
  const out = run(path.join(dir, 'a')).toString().trim().split('\n').map((l) => l.split(' '));
  fs.rmSync(dir, { recursive: true });
  eq(out.length, 21);
  const near = (v, want, what) => ok(Math.abs(Number(v) - want) <= 0.4, what + ': ' + v);
  for (const [c, what, on, v] of out) {
    eq(on, what === 'dead' || what === 'pulled' ? '0' : '1', 'chip ' + c + ' ' + what);
    if (what === 'air' || what === 'back') near(v, 0, what);
    if (what === 'held' || what === 'blip' || what === 'pulled') near(v, -20, what + ' chip ' + c);
    if (what === 'strong') near(v, -27, what);
  }
});

test('release: a push never replaces the files of a version that is already published', () => {
  const w = require('fs').readFileSync(require('path').join(__dirname, '..', '.github', 'workflows', 'release.yml'), 'utf8');
  const step = w.slice(w.indexOf('- name: Create or update release'), w.indexOf('- name: Announce on Discord'));
  const want = [/REBUILD: \$\{\{ github\.event_name == 'workflow_dispatch' && !inputs\.announce \}\}/, /if \[ "\$REBUILD" = "true" \]; then\s+gh release upload "\$TAG" dist\/\* --clobber/];
  if (!want.every((re) => re.test(step)) || step.split('--clobber').length !== 2) throw new Error('only Run workflow may build a published version again');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed, ' + (passed + failed) + ' tests');
process.exit(failed ? 1 : 0);
