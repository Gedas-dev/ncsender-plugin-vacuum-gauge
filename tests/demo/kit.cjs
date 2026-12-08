// Shared by the README animation recorders: a visible pointer, a caption pill, frames with
// their own durations, and the GIF. House style: the owner's ncSender colours (blue accent
// #4090f7, never the default green), one loop of every main feature, medium pace.
const fs = require('fs'); const os = require('os'); const path = require('path');
const { execFileSync } = require('child_process');
const ACCENT = '#4090f7';
function kit(page, opt) {
  opt = opt || {};
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-'));
  const frames = []; let n = 0;
  const sleep = (ms) => page.waitForTimeout(ms);
  async function snap(seconds) { const f = path.join(TMP, 'f' + String(n++).padStart(4, '0') + '.png'); await page.screenshot({ path: f }); frames.push([f, seconds || 0.12]); }
  const hold = (seconds) => snap(seconds);
  async function watch(seconds) { const end = Date.now() + seconds * 1000; while (Date.now() < end) { await sleep(70); await snap(0.12); } }
  async function setup() {
    await page.evaluate(([accent, where]) => {
      const p = document.createElement('div'); p.id = 'demo-pointer';
      p.style.cssText = 'position:fixed;left:60%;top:55%;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:50%;background:rgba(255,255,255,.35);border:2px solid #fff;box-shadow:0 0 0 1px rgba(0,0,0,.6);z-index:2147483647;pointer-events:none;transition:left .35s ease,top .35s ease,transform .12s ease';
      document.body.appendChild(p);
      const c = document.createElement('div'); c.id = 'demo-cap';
      c.style.cssText = 'position:fixed;left:50%;' + where + ';transform:translateX(-50%);padding:10px 24px;border-radius:999px;background:' + accent + ';color:#fff;font:700 22px Inter,system-ui,-apple-system,sans-serif;z-index:2147483646;pointer-events:none;box-shadow:0 6px 20px rgba(0,0,0,.5);white-space:nowrap;display:none';
      document.body.appendChild(c);
    }, [ACCENT, opt.caption || 'top:14px']);
  }
  async function caption(text) { await page.evaluate((t) => { const c = document.getElementById('demo-cap'); c.textContent = t; c.style.display = t ? '' : 'none'; }, text); }
  async function pointAt(sel) {
    const el = page.locator(sel).first(); await el.scrollIntoViewIfNeeded(); const r = await el.boundingBox();
    await page.evaluate(([x, y]) => { const c = document.getElementById('demo-pointer'); c.style.left = x + 'px'; c.style.top = y + 'px'; }, [r.x + r.width / 2, r.y + r.height / 2]);
    for (let i = 0; i < 4; i++) { await sleep(100); await snap(0.1); }
  }
  async function click(sel, after) {
    await pointAt(sel);
    await page.evaluate(() => { document.getElementById('demo-pointer').style.transform = 'scale(.6)'; });
    await sleep(90); await snap(0.12);
    await page.locator(sel).first().click();
    await page.evaluate(() => { document.getElementById('demo-pointer').style.transform = ''; });
    await watch(after === undefined ? 0.5 : after); await snap(0.4);
  }
  async function choose(sel, value) { await pointAt(sel); await page.selectOption(sel, value); await watch(0.4); await snap(0.5); }
  function gif(out, width, fps) {
    const list = frames.map(([f, d]) => "file '" + f + "'\nduration " + d).join('\n') + "\nfile '" + frames[frames.length - 1][0] + "'\n";
    fs.writeFileSync(path.join(TMP, 'list.txt'), list);
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(TMP, 'list.txt'),
      '-vf', 'fps=' + (fps || 7) + ',scale=' + (width || 760) + ':-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle', '-loop', '0', out]);
    console.log(path.basename(out) + ': ' + frames.length + ' frames, ' + frames.reduce((a, f) => a + f[1], 0).toFixed(1) + ' s, ' + (fs.statSync(out).size / 1e6).toFixed(2) + ' MB');
    fs.rmSync(TMP, { recursive: true, force: true });
  }
  return { setup, snap, hold, watch, caption, pointAt, click, choose, gif, sleep };
}
module.exports = { kit, ACCENT };
