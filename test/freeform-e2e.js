#!/usr/bin/env node
/*
 * End-to-end test of the freeform page (index.html) on a phone-sized screen.
 *
 *   node test/freeform-e2e.js SAMPLE_DIR OUT_DIR [--file] [--font FONT.ttf]
 *
 * SAMPLE_DIR comes from make_freeform.py (best made with --skip, so there is something to
 * write again). Serves the page over a little local web server (so the reading runs in a
 * Web Worker), or from disk with --file (the on-page fallback). Uploads the photo, checks the
 * letters found against truth.json, then writes the letters the page asks for with
 * make_freeform.py --chars, uploads that as the rewrite photo, and checks that they were
 * taken in, the font builds, every found letter is in it, and PaperHand.css downloads.
 * Screenshots go to OUT_DIR. Needs Playwright with Chromium, Python with Pillow and numpy.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const { execSync, execFileSync } = require('child_process');

function loadPlaywright() {
  try { return require('playwright'); } catch (e) {
    return require(path.join(execSync('npm root -g').toString().trim(), 'playwright'));
  }
}
const { chromium, devices } = loadPlaywright();
const ROOT = path.join(__dirname, '..');
const OPENTYPE_URL = 'https://cdn.jsdelivr.net/npm/opentype.js@1.3.4/dist/opentype.min.js';

function opentypeLocal() {
  const cache = path.join(__dirname, '.cache');
  const file = path.join(cache, 'package', 'dist', 'opentype.min.js');
  if (!fs.existsSync(file)) {
    fs.mkdirSync(cache, { recursive: true });
    execSync('npm pack opentype.js@1.3.4 --silent', { cwd: cache });
    execSync('tar xzf opentype.js-1.3.4.tgz', { cwd: cache });
  }
  return fs.readFileSync(file);
}

function serve() {
  const types = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.pdf': 'application/pdf' };
  const server = http.createServer((req, res) => {
    const p = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
    if (!p.startsWith(ROOT) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': types[path.extname(p)] || 'application/octet-stream' });
    fs.createReadStream(p).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? '  (' + detail + ')' : ''}`);
}

(async () => {
  const [sampleDir, outDir] = process.argv.slice(2);
  const fromFile = process.argv.includes('--file');
  const fi = process.argv.indexOf('--font');
  if (!sampleDir || !outDir) { console.error('usage: node test/freeform-e2e.js SAMPLE_DIR OUT_DIR [--file] [--font FONT.ttf]'); process.exit(2); }
  fs.mkdirSync(outDir, { recursive: true });
  const truth = JSON.parse(fs.readFileSync(path.join(sampleDir, 'truth.json'), 'utf8'));

  const server = fromFile ? null : await serve();
  const url = fromFile ? 'file://' + path.join(ROOT, 'index.html') : `http://127.0.0.1:${server.address().port}/index.html`;
  const browser = await chromium.launch();
  const context = await browser.newContext({ ...devices['Pixel 7'], acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  // fonts/hand.woff (the owner's handwriting for the headings) is optional, so its 404 is fine
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    if (/status of 404|ERR_FILE_NOT_FOUND/.test(m.text()) && m.location() && /fonts\/hand\.woff$/.test(m.location().url || '')) return;
    errors.push(m.text());
  });
  const otjs = opentypeLocal();
  await context.route(OPENTYPE_URL, (r) => r.fulfill({ status: 200, contentType: 'application/javascript', body: otjs, headers: { 'Access-Control-Allow-Origin': '*' } }));
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.fulfill({ status: 200, contentType: 'text/css', body: '' }));

  await page.goto(url);
  check('opentype.js waits until a photo is chosen', await page.evaluate(() => !window.opentype));
  check('page fits a phone screen (no sideways scroll)', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  await page.screenshot({ path: path.join(outDir, '1-start.png'), fullPage: true });
  const inWorker = await page.evaluate(() => window.PaperHand.state.engine.inWorker);
  check(fromFile ? 'runs on the page when opened from disk' : 'reads photos in a Web Worker', fromFile ? !inWorker : inWorker);

  // 1. the alphabet photo
  const t0 = Date.now();
  const built = page.evaluate(() => new Promise((r) => document.addEventListener('paperhand:built', r, { once: true })));
  await page.setInputFiles('#pick', path.join(sampleDir, 'photo.jpg'));
  await page.waitForFunction(() => window.PaperHand.state.main, null, { timeout: 60000 });
  const readMs = Date.now() - t0;
  await built;
  const main = await page.evaluate(() => {
    const s = window.PaperHand.state;
    return {
      found: s.main.glyphs.filter((g) => g.cut).map((g) => g.ch).join(''),
      redo: window.PaperHand.redoList().join(''),
      summary: document.getElementById('summary').textContent,
      tiles: document.querySelectorAll('#tiles .tile').length,
      flagged: document.querySelectorAll('#tiles .tile.flag').length,
    };
  });
  console.log('      found', main.found.length, 'redo', main.redo, '|', main.summary, `| ${readMs} ms`);
  const expected = truth.chars.map((c) => c.ch).join('');
  check('found nearly every letter written', main.found.length >= expected.length - 3, `${main.found.length} of ${expected.length}`);
  check('62 letter tiles, flagged ones marked', main.tiles === 62 && main.flagged === main.redo.length, `${main.flagged} flagged`);
  for (const ch of truth.skip || '') check(`left-out "${ch}" is asked for again`, main.redo.includes(ch));
  await page.screenshot({ path: path.join(outDir, '2-checked.png'), fullPage: true });

  // tap a tile, then the "see what was found" view
  await page.click('#tiles .tile:nth-child(1)');
  check('tapping a letter shows its details', await page.isVisible('#detail.on'));
  await page.click('#seenBox summary');
  await page.waitForTimeout(200);
  check('the found boxes are drawn on the photo', await page.evaluate(() => document.getElementById('seen').width > 100));
  await page.screenshot({ path: path.join(outDir, '3-seen.png'), fullPage: true });

  // 2. the rewrite photo: write exactly what the page asks for
  if (main.redo.length) {
    const fixDir = path.join(outDir, 'fix');
    const font = fi > 0 ? process.argv[fi + 1] : path.join(path.dirname(sampleDir), '..', 'fonts', truth.font);
    execFileSync('python3', [path.join(__dirname, 'make_freeform.py'), fixDir, '--font', font, '--seed', '77', '--chars', main.redo, '--paper', 'plain', '--size', '1.6']);
    const built2 = page.evaluate(() => new Promise((r) => document.addEventListener('paperhand:built', r, { once: true })));
    await page.setInputFiles('#pick2', path.join(fixDir, 'photo.jpg'));
    await page.waitForFunction(() => window.PaperHand.state.fixes.length === 1, null, { timeout: 60000 });
    await built2;
    const fix = await page.evaluate(() => {
      const s = window.PaperHand.state;
      return { got: Object.keys(s.override).join(''), redo: window.PaperHand.redoList().join(''), scale: s.fixes[0].scale, note: document.getElementById('redoNote').textContent };
    });
    console.log('      rewrite photo:', fix.note, '| still to redo:', fix.redo || '(none)', '| size factor', fix.scale && fix.scale.toFixed(2));
    check('rewritten letters taken in', fix.got.length >= main.redo.length - 1, `${fix.got.length} of ${main.redo.length}`);
    // in the font, rewritten letters (written 1.6x bigger) should come out as tall as the same kind of letter from the first photo
    const sizes = await page.evaluate(() => {
      const s = window.PaperHand.state, m = s.built.metrics, rew = Object.keys(s.override);
      const kind = (c) => (/[A-IK-PR-Z0-9]/.test(c) ? 'cap' : /[acemnorsuvwxz]/.test(c) ? 'x' : /[bdhkl]/.test(c) ? 'asc' : null);
      const med = (a) => { a = a.slice().sort((x, y) => x - y); return a.length ? a[a.length >> 1] : NaN; };
      const ref = {}, out = [];
      Object.keys(m).forEach((c) => { const k = kind(c); if (k && !rew.includes(c)) (ref[k] = ref[k] || []).push(m[c].yMax); });
      rew.forEach((c) => { const k = kind(c); if (k && ref[k]) out.push(m[c].yMax / med(ref[k])); });
      return out;
    });
    const off = sizes.filter((r) => r < 0.75 || r > 1.33);
    if (!sizes.length) console.log('      (no rewritten letter of a kind to compare sizes with)');
    else check('rewritten letters come out the same size as the rest', off.length <= Math.max(1, sizes.length * 0.15),
      `${sizes.length - off.length} of ${sizes.length} within 25%, median ratio ${sizes.slice().sort()[sizes.length >> 1]?.toFixed(2)}`);
    await page.screenshot({ path: path.join(outDir, '4-fixed.png'), fullPage: true });
  }

  // 3. the font
  const font = await page.evaluate(() => {
    const s = window.PaperHand.state, f = s.built.font, have = [];
    for (let i = 0; i < f.glyphs.length; i++) { const g = f.glyphs.get(i); if (g.unicode && g.path.commands.length) have.push(String.fromCharCode(g.unicode)); }
    return { have: have.join(''), cssStart: s.css.slice(0, 90), cssKb: Math.round(s.css.length / 1024) };
  });
  check('opentype.js loaded (integrity hash matches)', await page.evaluate(() => !!window.opentype));
  check('font has the letters found', font.have.length >= main.found.length, `${font.have.length} glyphs`);
  check('PaperHand.css has the shape Paper expects', /^@font-face \{ font-family: "Paper Hand"; src: url\(data:font\/woff;base64,/.test(font.cssStart), `${font.cssKb} KB`);
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#getCss')]);
  const cssPath = path.join(outDir, 'PaperHand.css');
  await download.saveAs(cssPath);
  check('PaperHand.css downloads', fs.statSync(cssPath).size > 2000);
  await page.locator('#step4').scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(outDir, '5-font.png'), fullPage: true });

  check('no errors in the page', !errors.length, errors.slice(0, 3).join(' | '));
  await browser.close();
  if (server) server.close();
  const failed = results.filter((r) => !r.ok).length;
  console.log(failed ? `${failed} FAILED` : 'all passed');
  process.exit(failed ? 1 : 0);
})();
