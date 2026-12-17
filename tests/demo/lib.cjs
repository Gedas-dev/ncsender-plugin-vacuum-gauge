// The real gauge config.html in a browser, talking to the real commands.js in Node with a fake gauge,
// fake shop screens and a fake GitHub. Nothing here touches a real machine.
// PLAYWRIGHT: where Playwright is. Its own Chromium, or else the installed Chrome.
const { chromium } = require(process.env.PLAYWRIGHT || '/opt/npm-tools/node_modules/playwright');
const launch = () => chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch({ args: ['--no-sandbox'] }));
const fs = require('fs'); const vm = require('vm');
const ROOT = require('path').join(__dirname, '..', '..') + '/';
const content = () => fs.readFileSync(ROOT + 'plugin/config.html', 'utf8');
const SRC = fs.readFileSync(ROOT + 'plugin/commands.js', 'utf8').replace(/^export\s*\{[^}]*\};?\s*$/m, '');
const MANIFEST = fs.readFileSync(ROOT + 'docs/flasher/manifest.json', 'utf8');
function backend(o) {
  o = o || {};
  const b = { timers: [], sent: [], stops: 0, downloads: [], uploads: [], settings: o.settings || { device: '192.168.1.50' },
    gauge: { inHg: -21.4, volts: 1.2, uptimeSec: 86400 * 3 + 5000, rssi: -58, fw: '1.11', chip: 'esp32', kind: 'gauge', ota: 1, ip: '192.168.1.50', displays: 2,
      screens: [{ ip: '192.168.1.60', kind: 'cores3', fw: '1.14' }, { ip: '192.168.1.61', kind: 'ws5b', fw: '1.10' }] },
    state: { machineStatus: 'Idle', jobStatus: 'idle', mpos: { x: -200, z: -5 } }, down: 0, sendMs: o.sendMs || 6000, restartMs: o.restartMs || 6000 };
  const pc = {
    setInterval(fn, ms) { b.timers.push(setInterval(fn, ms)); },
    http: {
      request(q, cb) { setTimeout(() => {
        if (q.url.indexOf('manifest.json') >= 0) return cb(b.noNet ? { ok: false, status: 0, body: '', error: 'offline' } : { ok: true, status: 200, body: MANIFEST });
        if (q.url.indexOf('/api/zero') >= 0) return cb(b.zero || { ok: true, status: 200, body: '{"ok":true}' });
        if (b.noSensor && /\/\/(192\.168\.1\.50|vac-gauge\.local)/.test(q.url)) { const g = Object.assign({ error: 'sensor not connected' }, b.gauge); delete g.inHg; delete g.volts; return cb({ ok: false, status: 503, body: JSON.stringify(g) }); }
        if (q.url.indexOf('safeZHeight') >= 0) return cb({ ok: true, status: 200, body: '{"value":-5}' });
        const host = q.url.replace(/^https?:\/\//, '').replace(/[\/:].*$/, '');
        if (host === '192.168.1.51') return cb({ ok: false, status: 503, body: '{"error":"sensor not connected"}' });
        if (host !== '192.168.1.50' && host !== 'vac-gauge.local') return cb({ ok: false, status: 0, body: '', error: 'Connection refused' });
        if (b.gaugeOff || Date.now() < b.down) return cb({ ok: false, status: 0, body: '', error: 'Connection refused' });
        cb({ ok: true, status: 200, body: JSON.stringify(Object.assign({}, b.gauge, { inHg: b.gauge.inHg + (Math.random() - .5) * .2 })) }); }, 20); return true; },
      download(q, file, cb) { b.downloads.push(q.url);
        let size = 0; JSON.parse(MANIFEST).firmwares.forEach((f) => Object.values(f.builds).forEach((bd) => bd.parts.forEach((pt) => {})));
        const m = JSON.parse(MANIFEST); m.firmwares.forEach((f) => Object.values(f.builds).forEach((bd) => { if (bd.app && q.url.endsWith(bd.app.path)) size = bd.app.size; }));
        setTimeout(() => cb({ ok: true, status: 200, size: b.badSize ? 5 : size }), 1500); return true; },
      upload(file, q, cb) {
        b.uploads.push(q.url + ' ' + JSON.stringify(q.headers));
        const ip = q.url.replace(/^http:\/\//, '').replace(/[:\/].*$/, '');
        setTimeout(() => {
          cb({ ok: true, status: 200, body: '{"ok":true,"state":"done"}' });
          const kind = q.headers['X-Firmware-Kind'];
          const to = JSON.parse(MANIFEST).firmwares.find((f) => f.id === (kind === 'gauge' ? 'gauge' : 'display-' + kind));
          if (kind === 'gauge') { b.down = Date.now() + b.restartMs; setTimeout(() => { b.gauge.fw = to.version; b.gauge.uptimeSec = 3; }, b.restartMs - 500); }
          else { const sc = b.gauge.screens.find((x) => x.ip === ip); const keep = b.gauge.screens; b.gauge.screens = keep.filter((x) => x !== sc);
            setTimeout(() => { sc.fw = to.version; b.gauge.screens = keep; }, b.restartMs); }
        }, b.sendMs);
        return true; }
    },
    sendCommand(c) { b.sent.push(c); }, stopJob() { b.stops++; },
    showNotice() {}, getServerState() { return b.state; }, getFirmwareSetting() { return null; }
  };
  const ctx = vm.createContext({ pluginContext: pc, console });
  vm.runInContext(SRC, ctx);
  ctx.__c = b.settings; vm.runInContext('buildInitialConfig(__c)', ctx);
  b.reconfig = () => { ctx.__c = b.settings; vm.runInContext('buildInitialConfig(__c)', ctx); };
  b.request = (req) => { ctx.__r = req; return JSON.parse(vm.runInContext('JSON.stringify(onRequest(__r))', ctx)); };
  b.stop = () => b.timers.forEach(clearInterval);
  return b;
}
const THEME = '--color-surface:#1c222d;--color-surface-muted:#222a37;--color-border:rgba(255,255,255,.09);--color-text-primary:#e6ecf2;--color-text-secondary:#94a3b8;--color-accent:#4090f7;--radius-medium:12px;--radius-small:6px';
const HOST = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>
  :root{${THEME}} html,body{margin:0;height:100%;background:#090b0f;font-family:-apple-system,'Segoe UI',sans-serif;color:#e6ecf2}
  .plugin-dialog-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.5);display:flex;justify-content:center;align-items:center}
  .plugin-dialog-container{background:var(--color-surface);border-radius:16px;box-shadow:0 0 0 1px rgba(255,255,255,.1);width:auto;min-width:320px;max-height:85vh;display:flex;flex-direction:column;overflow:hidden}
  .plugin-dialog{display:flex;flex-direction:column;height:100%;overflow:hidden}
  .plugin-dialog-header{display:flex;justify-content:space-between;padding:16px;border-bottom:1px solid var(--color-border)}
  .plugin-dialog-content{flex:1;overflow-y:auto;display:flex;flex-direction:column;color:var(--color-text-primary)}
  </style></head><body><div class="plugin-dialog-backdrop"><div class="plugin-dialog-container"><div class="plugin-dialog"><div class="plugin-dialog-header"><h3>Vacuum Gauge</h3></div><div class="plugin-dialog-content" id="c"></div></div></div></div></body></html>`;
const posted = [];
async function open(browser, w, h, be, touch) {
  const errors = [];
  const page = await browser.newPage({ viewport: { width: w, height: h }, hasTouch: !!touch, isMobile: !!touch });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|ERR_/.test(m.text())) errors.push(m.text()); });
  await page.route('**/*', (route) => {
    const rq = route.request(); const u = new URL(rq.url()); const p = u.pathname;
    if (u.host === 'ncsender.test' && p === '/') return route.fulfill({ contentType: 'text/html', body: HOST });
    let body = {};
    if (be.hang && p.startsWith('/api/')) return;          // ncSender does not answer at all
    if (p.endsWith('/community.vacuum-gauge/request')) { const req = JSON.parse(rq.postData() || '{}'); if (req.action && req.action !== 'updates') posted.push(req); body = be.request(req); }
    else if (p.endsWith('/community.vacuum-gauge/settings')) { if (rq.method() === 'PUT') { be.settings = JSON.parse(rq.postData()); be.reconfig(); } body = be.settings; }
    else if (p.endsWith('/community.vacuum-gauge/check-update')) { be.checks = (be.checks || 0) + 1; body = be.pluginUpdate || { hasUpdate: false, currentVersion: '1.10.0' }; }
    else if (p.endsWith('/community.vacuum-gauge/update') && rq.method() === 'POST') { be.updateCalls = (be.updateCalls || 0) + 1;
      return setTimeout(() => be.updateFails ? route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'download failed' }) }) : route.fulfill({ contentType: 'application/json', body: '{"success":true}' }), 1200); }
    else if (p === '/api/server-state') body = { jobLoaded: be.job ? { status: be.job } : null };
    else if (be.shelly && p.endsWith('/com.community.shellydustextractor/request')) body = be.shelly.request(JSON.parse(rq.postData() || '{}'));
    else if (p.indexOf('/api/plugins/') >= 0) return route.fulfill({ status: 404, body: '' });
    else if (p.startsWith('/api/')) body = {};
    else return route.fulfill({ status: 404, body: '' });
    route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto('http://ncsender.test/');
  await page.evaluate((html) => { const c = document.getElementById('c'); c.innerHTML = html;
    c.querySelectorAll('script').forEach((old) => { const s = document.createElement('script'); s.textContent = old.textContent; old.parentNode.replaceChild(s, old); }); }, content());
  await page.waitForTimeout(2500);
  return { page, errors };
}
module.exports = { backend, open, chromium, launch, posted };
