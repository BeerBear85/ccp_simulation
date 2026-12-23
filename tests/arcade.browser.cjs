/* Browser check of the arcade mode: start, keyboard, touch pads, pause, result card, and the way back to the realistic
 * simulator. Serve the repository on port 8765 (or set CCP_BASE_URL); CCP_BROWSER_VENDOR as in operator.browser.cjs. */
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const base = process.env.CCP_BASE_URL || 'http://127.0.0.1:8765', vendor = process.env.CCP_BROWSER_VENDOR;

(async () => {
  const browser = await chromium.launch({ channel: process.env.CCP_BROWSER_CHANNEL || (process.platform === 'win32' ? 'msedge' : undefined), headless: true, args: ['--enable-unsafe-swiftshader'] });
  const errors = [];
  const open = async options => {
    const context = await browser.newContext({ deviceScaleFactor: 1, ...options });
    await context.addInitScript(() => { try { localStorage.setItem('ccpGfx', '0'); } catch (e) {} });
    if (vendor) {
      await context.route('https://cdn.jsdelivr.net/**', r => r.fulfill({ path: path.join(vendor, r.request().url().split('/').pop()), contentType: 'text/javascript' }));
      await context.route('https://fonts.googleapis.com/**', r => r.fulfill({ path: path.join(vendor, 'fonts.css'), contentType: 'text/css' }));
      await context.route('https://fonts.gstatic.com/**', r => r.fulfill({ path: path.join(vendor, r.request().url().split('/').pop()) }));
    }
    const page = await context.newPage(); page.on('pageerror', e => errors.push(e.message));
    await page.goto(base + '/dist/copenhagen_cable_park_sim.html'); await page.waitForFunction(() => window.__ccpDebug);
    return page;
  };
  const sim = (page, expr) => page.evaluate(`(() => { const s = __ccpDebug.sim, a = __ccpDebug.arc; return ${expr}; })()`);
  const until = (page, expr, timeout = 60000) => page.waitForFunction(`(() => { const s = __ccpDebug.sim, a = __ccpDebug.arc; return ${expr}; })()`, null, { timeout });

  // Desktop, keyboard
  let page = await open({ viewport: { width: 1000, height: 640 } });
  await page.keyboard.press('Enter');
  assert.equal(await sim(page, 's.mode'), 'arcade');
  await until(page, 's.t > 5.5 && s.out.inWater');
  assert.equal(await page.locator('.control-bar').isVisible(), false, 'the operator controls are hidden');
  await page.keyboard.down('ArrowRight'); await until(page, 's.steerIn === 1 && s.rider.phi > 0.1'); await page.keyboard.up('ArrowRight'); await until(page, 's.steerIn === 0');
  await page.keyboard.down(' '); await until(page, 's.charge > 0.5'); await page.keyboard.up(' '); await until(page, 's.jump && s.rider.z > 0.3');
  assert.equal(await sim(page, 'a.paused()'), false, 'Space jumps, it does not pause');
  await page.keyboard.press('p'); assert.equal(await sim(page, 'a.paused()'), true);
  const t = await sim(page, 's.t'); await page.waitForTimeout(400); assert.equal(await sim(page, 's.t'), t, 'time stands still while paused');
  await page.keyboard.press('Enter'); await until(page, `s.t > ${t}`);
  // End of the lap: result card, then a new run
  await page.evaluate(() => { const s = __ccpDebug.sim; __ccpDebug.arc.game.combo = null; s.jump = null; s.carrier.s = s.path.length + 13; s.respawn(); });
  await until(page, 'a.game.state === "over"'); assert.ok(await page.locator('#arcAgain').isVisible());
  await page.keyboard.press('Enter'); await until(page, 'a.game.state === "ride" && s.t < 3 && s.t > 0');
  // Menu → realistic simulator
  await page.keyboard.press('Escape'); await page.locator('#arcToMenu').click();
  await page.waitForFunction(() => !document.getElementById('cover').classList.contains('gone'));
  await page.keyboard.press('r'); await until(page, 's.mode === "realistic" && s.t > 0.5');
  assert.equal(await page.locator('.control-bar').isVisible(), true); assert.equal(await page.locator('#arcade').isVisible(), false);
  await page.context().close();

  // Upright phone, two fingers
  page = await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await page.locator('#btnStartM').tap(); await until(page, 's.mode === "arcade" && s.t > 5.5');
  const press = (act, type, id) => page.locator(`[data-act="${act}"]`).dispatchEvent(type, { pointerId: id, pointerType: 'touch', bubbles: true, isPrimary: id === 1 });
  await press('right', 'pointerdown', 1); await press('jump', 'pointerdown', 2);
  await until(page, 's.steerIn === 1 && s.jumpIn'); await press('jump', 'pointerup', 2); await until(page, '!s.jumpIn && s.steerIn === 1 && s.jump'); await press('right', 'pointerup', 1);
  await until(page, 's.steerIn === 0');
  const fit = await page.evaluate(() => { const box = q => document.querySelector(q).getBoundingClientRect(); const w = innerWidth, h = innerHeight;
    return ['.arc-pads .jump', '.arc-pads .trick', '[data-act="left"]', '[data-act="right"]', '#arcPause', '#arcSpeed'].map(q => { const r = box(q); return { q, ok: r.left >= 0 && r.top >= 0 && r.right <= w && r.bottom <= h && r.height >= 44 }; }).filter(x => !x.ok); });
  assert.deepEqual(fit, [], 'controls fit the screen');
  await browser.close();
  assert.deepEqual(errors, []);
  console.log('PASS: arcade start, keyboard, touch, pause, result card and return to the realistic simulator.');
})().catch(e => { console.error(e); process.exit(1); });
