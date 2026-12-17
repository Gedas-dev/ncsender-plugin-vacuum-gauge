// Usage: node tests/demo/make-demo.cjs (needs Chrome, ffmpeg, playwright and the Shelly plugin repository next to this one). Records docs/window-animation.gif for the Vacuum Gauge README: the real window and the real plugin code against a
// fake gauge, with the real Shelly Dust & Vacuum plugin code (and fake Shellys) behind the pump button.
const { backend, open, launch } = require('./lib.cjs');
const shelly = require(process.env.SHELLY_DEMO_LIB || require('path').join(__dirname, '..', '..', '..', 'ncsender-plugin-shelly-dust-vacuum', 'tests', 'demo', 'lib.cjs'));
const { kit } = require('./kit.cjs');
(async () => {
  const browser = await launch();
  const be = backend({ sendMs: 3500, restartMs: 4500 });
  be.gauge.screens[1].fw = '1.9';
  be.gauge.inHg = -0.2; be.state.mpos.z = -40;
  const sb = shelly.backend();
  sb.stored.devices.pump.enabled = true;
  Object.values(sb.shellys).forEach((s) => { s.on = false; });
  sb.shellys['192.168.1.51'].info = { id: 'shelly1pmminig3-ddeeff', model: 'S3SW-001P8EU', gen: 3, app: 'Mini1PMG3', auth_en: false };
  sb.shellys['192.168.1.51'].power = { current: 3.4, apower: 760, voltage: 231 };
  be.shelly = sb;
  // The vacuum follows the pump.
  const follow = setInterval(() => { const on = sb.shellys['192.168.1.51'].on; const to = be.leak ? -4 : on ? -21.4 : -0.2; be.gauge.inHg += (to - be.gauge.inHg) * 0.12; }, 120);
  const { page, errors } = await open(browser, 1440, 900, be);
  const k = kit(page, { caption: 'bottom:22px' }); await k.setup();
  await k.caption('Live vacuum on the gauge'); await k.hold(1.8);
  await k.caption('Start the pump from here'); await k.click('#vg-pump-btn', 5.5); await k.hold(1.8);
  await k.caption('Vacuum check during a job');
  await k.choose('#vg-mode', 'stop'); await k.hold(1.6);
  await k.click('#vg-save', 1.4); await k.hold(1.0);
  be.state.jobStatus = 'running'; be.state.machineStatus = 'Run'; be.job = 'running';
  await k.watch(2.0);
  await k.caption('Vacuum lost: the job is stopped and Z is raised');
  be.leak = true; await k.watch(5.0);
  be.state.jobStatus = 'idle'; be.state.machineStatus = 'Idle'; be.job = null;
  await k.watch(3.0); await k.hold(2.0);
  be.leak = false; await k.watch(2.5);
  await k.caption('A sensor that comes loose is told at once');
  be.noSensor = true; await k.watch(3.5); await k.hold(2.0);
  be.noSensor = false; await k.watch(3.0);
  await k.caption('Mini gauge for the main screen'); await k.choose('#vg-style', 'dial'); await k.hold(1.6);
  await k.caption('Find the gauge on your network'); await k.click('#vg-find', 0.5); await k.click('#vg-scan', 3.4); await k.hold(1.8);
  await k.caption('Devices: gauge, displays and firmware updates');
  await k.click('#vg-pages button[data-page="devices"]', 1.2); await k.hold(1.4);
  await k.click('#vgd-nav button[data-id="screen:192.168.1.60"]', 0.4); await k.hold(1.0);
  await k.click('#vgd-nav button[data-id="screen:192.168.1.61"]', 0.4); await k.hold(1.0);
  await k.click('#vgd-go', 0.5); await k.hold(1.4);
  await k.click('#vgd-yes', 0.3);
  for (let i = 0; i < 20; i++) { await k.sleep(600); await k.snap(0.3); }
  await k.sleep(1500); await k.hold(3);
  console.log(errors.length ? 'ERRORS ' + errors.join('|') : 'no page errors', 'sent', JSON.stringify(be.sent), 'stops', be.stops);
  k.gif(process.argv[2] || require('path').join(__dirname, '..', '..', 'docs', 'window-animation.gif'), 760, 7);
  clearInterval(follow); be.stop(); sb.stop(); await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
