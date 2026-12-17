#!/usr/bin/env python3
"""Builds the setup-and-use guide (PDF) from docs/guide/guide.md.

Usage: python3 docs/guide/build.py      (needs Chrome, and: pip install markdown pillow)
Animations in the guide are printed as one still picture, taken from late in the animation.
"""
import json, os, re, subprocess, sys, tempfile
import markdown
from PIL import Image

TITLE = 'Vacuum Gauge for ncSender'
PDF = 'Vacuum-Gauge-Guide.pdf'
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
STILL_AT = 0.7      # how far into an animation its still picture is taken
STILL_OF = {'window-animation.gif': 0.15}   # the gauge itself, with the pump on

CSS = """
@page { size: A4; margin: 16mm 15mm; }
* { box-sizing: border-box; }
body { font: 10.5pt/1.45 "Inter", "DejaVu Sans", Arial, sans-serif; color: #1c2430; margin: 0; }
h1 { font-size: 24pt; margin: 0 0 4pt; }
h2 { font-size: 15pt; margin: 16pt 0 6pt; padding-bottom: 3pt; border-bottom: 2px solid #1fb89a; break-after: avoid; }
h3 { font-size: 11.5pt; margin: 12pt 0 4pt; break-after: avoid; }
p { margin: 0 0 6pt; } ol, ul { margin: 0 0 6pt; padding-left: 16pt; } li { margin-bottom: 3pt; break-inside: avoid; }
.sub { color: #56637a; font-size: 11pt; margin-bottom: 12pt; }
blockquote { border: 1px solid #c9d2de; border-left: 4px solid #d98a00; border-radius: 4px; padding: 7pt 9pt; margin: 8pt 0; background: #fff8ea; }
blockquote p:last-child { margin-bottom: 0; }
img { display: block; max-width: 74%; max-height: 95mm; margin: 8pt auto 10pt; border: 1px solid #c9d2de; border-radius: 4px; break-inside: avoid; }
img.icon { display: none; }
table { border-collapse: collapse; width: 100%; margin: 6pt 0 10pt; font-size: 9.5pt; }
th, td { border: 1px solid #c9d2de; padding: 4pt 6pt; text-align: left; vertical-align: top; } th { background: #eef2f7; } tr { break-inside: avoid; }
code { font: 9pt "DejaVu Sans Mono", monospace; background: #eef2f7; padding: 0 3pt; border-radius: 3px; }
a { color: #0b6e5c; text-decoration: none; }
"""

def main():
    manifest = json.load(open(os.path.join(ROOT, 'plugin', 'manifest.json')))
    version = manifest['version']
    md = open(os.path.join(ROOT, 'docs', 'guide', 'guide.md'), encoding='utf-8').read().replace('__VERSION__', version)
    md = re.sub(r'^> \[!(WARNING|NOTE|IMPORTANT|TIP|CAUTION)\]\s*\n', '', md, flags=re.M)
    html = markdown.markdown(md, extensions=['tables', 'sane_lists'])
    os.makedirs(os.path.join(ROOT, 'docs', 'guide', 'img'), exist_ok=True)

    def still(m):
        src = m.group(1).split('?')[0]
        path = os.path.join(ROOT, src)
        if not os.path.exists(path):
            sys.exit('picture not found: ' + src)
        if src.lower().endswith('.gif'):
            out = os.path.join('docs', 'guide', 'img', os.path.splitext(os.path.basename(src))[0] + '.jpg')
            g = Image.open(path)
            g.seek(min(g.n_frames - 1, int(g.n_frames * STILL_OF.get(os.path.basename(src), STILL_AT))))
            g.convert('RGB').save(os.path.join(ROOT, out), quality=82, optimize=True)
            src = out
        return 'src="' + src + '"'
    html = re.sub(r'src="([^"]+)"', still, html)
    page = ('<!doctype html><html lang="en"><head><meta charset="utf-8"><base href="file://' + ROOT + '/">'
            '<title>' + TITLE + ' ' + version + ': setup and use</title><style>' + CSS + '</style></head><body>'
            '<h1>' + TITLE + '</h1><div class="sub">Setup and use · plugin version ' + version + '</div>' + html + '</body></html>')
    with tempfile.NamedTemporaryFile('w', suffix='.html', delete=False, encoding='utf-8') as f:
        f.write(page)
    out = os.path.join(ROOT, 'docs', PDF)
    script = """
const puppeteer = require(process.argv[1]);
(async () => {
  const b = await puppeteer.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', headless: 'new', args: ['--no-sandbox', '--allow-file-access-from-files'] });
  const p = await b.newPage();
  await p.goto('file://' + process.argv[2], { waitUntil: 'networkidle0' });
  await p.pdf({ path: process.argv[3], format: 'A4', printBackground: true, displayHeaderFooter: true, headerTemplate: '<span></span>',
    footerTemplate: '<div style="font: 7.5pt sans-serif; color: #7a8698; width: 100%; text-align: center;">' + process.argv[4] + ' · page <span class="pageNumber"></span> of <span class="totalPages"></span></div>',
    margin: { top: '16mm', bottom: '16mm', left: '15mm', right: '15mm' } });
  await b.close();
})().catch((e) => { console.error(e); process.exit(1); });
"""
    pup = os.environ.get('PUPPETEER', 'puppeteer-core')
    subprocess.run(['node', '-e', script, pup, f.name, out, TITLE + ' ' + version], check=True)
    os.unlink(f.name)
    print(out)

if __name__ == '__main__':
    main()
