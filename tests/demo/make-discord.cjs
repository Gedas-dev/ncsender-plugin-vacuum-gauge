// Usage: node tests/demo/make-discord.cjs (needs Chrome, ffmpeg and playwright). Records docs/discord.gif: what is new in this version, in the real window.
const { backend, open, launch } = require('./lib.cjs');
const { kit } = require('./kit.cjs');
(async () => {
  const browser = await launch();
  const be = backend({ sendMs: 3500, restartMs: 4500 });
  be.gauge.inHg = -21.4; be.state.mpos.z = -40;
  const { page, errors } = await open(browser, 1280, 800, be);
  const k = kit(page, { caption: 'bottom:22px' }); await k.setup();
  await k.caption('New in 1.12.0'); await k.hold(2.0);
  await k.caption('A loose sensor is told at once'); be.noSensor = true; await k.watch(3.5); await k.hold(3.0);
  be.noSensor = false; await k.watch(3.0);
  await k.caption('Update the gauge to firmware 1.12'); await k.click('#vg-pages button[data-page="devices"]', 1.2); await k.hold(1.6);
  await k.click('#vgd-go', 0.5); await k.hold(1.4); await k.click('#vgd-yes', 0.3);
  for (let i = 0; i < 20; i++) { await k.sleep(600); await k.snap(0.3); }
  await k.sleep(1500); await k.hold(3);
  console.log(errors.length ? 'ERRORS ' + errors.join('|') : 'no page errors');
  k.gif(require('path').join(__dirname, '..', '..', 'docs', 'discord.gif'), 760, 7);
  be.stop(); await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
