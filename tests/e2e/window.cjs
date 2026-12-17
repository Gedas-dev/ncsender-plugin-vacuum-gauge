// The real window in a browser, with the real commands.js behind it and a fake gauge.
// Usage: PLAYWRIGHT=<folder of playwright> node tests/e2e/window.cjs [folder for screenshots]
const { backend, open, launch } = require('../demo/lib.cjs');
const path = require('path'), SHOTS = process.argv[2] || null;
let bad = 0, n = 0;
const check = (name, cond, detail) => { n++; if (!cond) bad++; console.log((cond ? 'ok   ' : 'FAIL ') + name + (cond ? '' : ' -> ' + JSON.stringify(detail))); };
(async () => {
  const browser = await launch();
  const text = (p, s) => p.$eval(s, (e) => e.textContent);
  const until = async (f, ms = 8000) => { for (let t = 0; t < ms; t += 100) { if (await f()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };
  const shot = async (p, name) => { if (SHOTS) await p.screenshot({ path: path.join(SHOTS, name + '.png') }); };
  {
    const be = backend({ settings: { device: '192.168.1.50', pinned: false, guardMode: 'stop' } });
    const { page, errors } = await open(browser, 1440, 900, be);
    page.on('dialog', (d) => d.accept());
    check('the gauge is live', await until(async () => /HOLDING/.test(await text(page, '#vg-state'))), await text(page, '#vg-state'));
    be.request = ((f) => (r) => Object.assign(f(r), r.action === 'status' ? { overlay: true } : {}))(be.request);
    await page.waitForTimeout(1200);
    await page.selectOption('#vg-style', 'dial');
    await until(() => be.settings.miniStyle === 'dial');
    check('a style chosen while unpinned is saved and stays unpinned', be.settings.miniStyle === 'dial' && be.settings.pinned === false, be.settings);
    check('and the window says that it is not pinned', /not pinned/.test(await text(page, '#vg-msg')), await text(page, '#vg-msg'));
    await page.evaluate(() => { const e = document.querySelector('#vg-size'); e.value = 300; e.dispatchEvent(new Event('change')); });
    await until(() => be.settings.miniSize === 300);
    check('a size too', be.settings.miniSize === 300 && be.settings.pinned === false, be.settings);
    await page.click('#vg-pin'); await until(() => be.settings.pinned === true);
    check('only the pin button pins', be.settings.pinned === true);
    await page.click('#vg-zero'); await until(async () => /^Zeroed/.test(await text(page, '#vg-msg')));
    check('zero: done', /^Zeroed/.test(await text(page, '#vg-msg')), await text(page, '#vg-msg'));
    be.zero = { ok: false, status: 409, body: '{"ok":false,"error":"reading is not near zero - turn the pump off and open the hose"}' };
    await page.click('#vg-zero'); await until(async () => /^Not zeroed/.test(await text(page, '#vg-msg')));
    check('zero: refused, with the reason', /^Not zeroed: the reading is not near zero\. Turn the pump off/.test(await text(page, '#vg-msg')), await text(page, '#vg-msg'));
    await shot(page, 'zero-refused');
    be.noSensor = true;
    check('a loose sensor: no reading, and it says so', await until(async () => /sensor is not connected/.test(await text(page, '#vg-sum-text')) && /--\.-/.test(await text(page, '#vg-value'))), await text(page, '#vg-sum-text'));
    check('never HOLDING without a sensor', !/HOLDING/.test(await text(page, '#vg-state')), await text(page, '#vg-state'));
    await shot(page, 'no-sensor');
    await page.click('#vg-pages button[data-page="devices"]'); await page.waitForTimeout(2500);
    check('the Devices page still knows the gauge and its firmware', /Firmware 1\.11/.test(await text(page, '#vgd-chips')) && /Connected/.test(await text(page, '#vgd-chips')), await text(page, '#vgd-chips'));
    check('and offers the update', !(await page.$eval('#vgd-go', (e) => e.disabled)), await text(page, '#vgd-go'));
    await shot(page, 'no-sensor-devices');
    be.noSensor = false;
    await page.click('#vg-pages button[data-page="gauge"]');
    await until(async () => /HOLDING/.test(await text(page, '#vg-state')));
    be.hang = true;
    check('ncSender stops answering: the old reading is not shown as live', await until(async () => !/HOLDING/.test(await text(page, '#vg-state')), 9000), await text(page, '#vg-state'));
    be.hang = false;
    check('and it comes back by itself', await until(async () => /HOLDING/.test(await text(page, '#vg-state')), 9000));
    check('no page errors', !errors.length, errors);
    be.stop(); await page.close();
  }
  for (const [w, h] of [[3840, 2160], [1920, 1080], [1280, 800], [1080, 1920], [1024, 600], [768, 1024], [844, 390], [390, 844], [320, 568]]) {
    const be = backend(); be.noSensor = true;
    const { page, errors } = await open(browser, w, h, be, w < 900);
    const m = await page.evaluate(() => { const c = document.querySelector('#vg-close').getBoundingClientRect(); return { side: document.documentElement.scrollWidth > innerWidth + 1, close: c.top >= 0 && c.right <= innerWidth && c.width > 0 && document.elementFromPoint(c.left + c.width / 2, c.top + c.height / 2) === document.querySelector('#vg-close'), sum: document.querySelector('#vg-sum').getBoundingClientRect().right <= innerWidth + 1 }; });
    check(w + 'x' + h + ': fits, Close in reach', !m.side && m.close && m.sum && !errors.length, [m, errors]);
    await shot(page, 'size-' + w + 'x' + h);
    be.stop(); await page.close();
  }
  await browser.close();
  console.log('\n' + (n - bad) + ' of ' + n + ' window checks passed');
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
