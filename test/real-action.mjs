// The extension as it ships, driven the way a visitor drives it.
//
// The harness (run.mjs) gives its copy of the extension access to every
// site, so that it can start a capture from the service worker. A real
// install has no such access: only `activeTab`, granted to the tab the
// visitor clicks the toolbar icon on. Two things depend on that grant and
// are checked here, with the manifest untouched:
// - clicking the toolbar icon captures the page (the popup starts it);
// - the result page's "Retake it one screen at a time" takes the same tab
//   again, with the result tab in front and the page's tab behind it.
//
//   node test/real-action.mjs
//
// The icon is clicked through the browser's own debugging interface
// (Extensions.triggerAction), which Chromium allows a test to do when it is
// started with --enable-unsafe-extension-debugging. Exit status 0 when both
// hold; the reasons are printed when they don't.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The extension's own files, copied as they are.
const ext = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-ext-real-'));
for (const f of fs.readdirSync(ROOT)) {
  if (/\.(js|html)$/.test(f) || f === 'manifest.json') fs.copyFileSync(path.join(ROOT, f), path.join(ext, f));
}
fs.cpSync(path.join(ROOT, 'icons'), path.join(ext, 'icons'), { recursive: true });
const manifest = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
if (manifest.host_permissions) throw new Error('the manifest asks for host permissions: this test is for the one that does not');

// A page to capture: one of the fixtures, served locally.
const server = http.createServer((req, res) => {
  const file = path.join(ROOT, 'test', 'fixtures', path.basename(new URL(req.url, 'http://x').pathname));
  if (!fs.existsSync(file)) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': file.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8' }).end(fs.readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/sticky-swap.html`;

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-profile-real-'));
const context = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true, viewport: null,
  args: ['--window-size=1388,955', '--force-device-scale-factor=2', `--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--hide-scrollbars', '--mute-audio', '--enable-unsafe-extension-debugging']
});
const problems = [];
try {
  let sw = context.serviceWorkers().find((w) => w.url().startsWith('chrome-extension://'));
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
  const id = new URL(sw.url()).host;
  const page = context.pages()[0] || await context.newPage();
  await page.goto(url, { waitUntil: 'load' });
  await sleep(1000);
  await page.bringToFront();
  const cdp = await context.browser().newBrowserCDPSession();
  const { targetInfos } = await cdp.send('Target.getTargets', { filter: [{ type: 'tab' }] });
  const tab = targetInfos.find((t) => t.url === url);
  const first = context.waitForEvent('page', { timeout: 120000 }).catch(() => null);
  await cdp.send('Extensions.triggerAction', { id, targetId: tab.targetId });
  const result = await first;
  if (!result || !result.url().includes('result.html')) problems.push('clicking the toolbar icon opened no result page');
  else {
    await result.waitForLoadState('load');
    await result.waitForFunction(() => document.querySelector('#dims') && /\d/.test(document.querySelector('#dims').textContent), null, { timeout: 30000 }).catch(() => {});
    const dims = await result.evaluate(() => document.querySelector('#dims').textContent);
    console.log('captured through the toolbar icon:', dims);
    if (!/\d+ × \d+/.test(dims)) problems.push(`the result page shows no capture (${dims})`);
    const offered = await result.evaluate(() => { const e = document.querySelector('#retake'); return !!e && !e.hidden; });
    if (!offered) problems.push('the result page does not offer to take the capture again');
    else {
      const second = context.waitForEvent('page', { timeout: 120000 }).catch(() => null);
      await result.bringToFront();
      await result.click('#retake button');
      const again = await Promise.race([second, sleep(90000).then(() => null)]);
      if (!again) problems.push(`taking it again opened no result page (the page said: ${result.isClosed() ? 'nothing, it closed' : await result.evaluate(() => document.querySelector('#toast').textContent)})`);
      else {
        await again.waitForLoadState('load');
        await again.waitForFunction(() => document.querySelector('#notice') && !document.querySelector('#notice').hidden, null, { timeout: 30000 }).catch(() => {});
        const notice = await again.evaluate(() => document.querySelector('#notice').textContent);
        console.log('taken again from the result page:', await again.evaluate(() => document.querySelector('#dims').textContent), '|', notice);
        if (!/one screen at a time/.test(notice)) problems.push(`the second capture is not the other kind (notice: ${notice || 'none'})`);
        if (!result.isClosed()) problems.push('the first result page stayed open beside the second');
      }
    }
  }
} catch (e) {
  problems.push(String(e && e.message || e).split('\n')[0]);
} finally {
  await context.close().catch(() => {});
  server.close();
  fs.rmSync(profile, { recursive: true, force: true });
  fs.rmSync(ext, { recursive: true, force: true });
}
if (problems.length) { console.error('FAIL\n- ' + problems.join('\n- ')); process.exit(1); }
console.log('PASS');
