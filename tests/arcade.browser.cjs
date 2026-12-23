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
  await page.evaluate(() => { const s = __ccpDebug.sim; __ccpDebug.arc.game.combo = null; s.jump = null; s.carrier.s = s.path.length + 33; s.respawn(); });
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
  // Laps: chosen on the start screen, shown during the run, and remembered
  const more = page.locator('.cv-m [data-laps="1"]'), fewer = page.locator('.cv-m [data-laps="-1"]'); assert.equal(await fewer.isDisabled(), true);
  await more.tap(); await more.tap(); await more.tap(); await fewer.tap(); assert.equal(await page.locator('.cv-m output').textContent(), '3 laps');
  await page.locator('#btnStartM').tap(); await until(page, 's.mode === "arcade" && s.t > 5.5');
  assert.equal(await page.locator('#arcLapNo').textContent(), 'Lap 1/3'); assert.equal(await sim(page, 'a.game.laps'), 3); assert.equal(await page.evaluate(() => localStorage.getItem('ccpLaps')), '3');
  const press = (act, type, id) => page.locator(`[data-act="${act}"]`).dispatchEvent(type, { pointerId: id, pointerType: 'touch', bubbles: true, isPrimary: id === 1 });
  await press('right', 'pointerdown', 1); await press('jump', 'pointerdown', 2);
  await until(page, 's.steerIn === 1 && s.jumpIn'); await press('jump', 'pointerup', 2); await until(page, '!s.jumpIn && s.steerIn === 1 && s.jump'); await press('right', 'pointerup', 1);
  await until(page, 's.steerIn === 0');
  const fit = await page.evaluate(() => { const box = q => document.querySelector(q).getBoundingClientRect(); const w = innerWidth, h = innerHeight;
    return ['.arc-pads .jump', '#arcStick', '[data-act="left"]', '[data-act="right"]', '#arcPause', '#arcSpeed'].map(q => { const r = box(q); return { q, ok: r.left >= 0 && r.top >= 0 && r.right <= w && r.bottom <= h && r.height >= 44 }; }).filter(x => !x.ok); });
  assert.deepEqual(fit, [], 'controls fit the screen');
  const layout = () => page.evaluate(() => { const b = q => document.querySelector(q).getBoundingClientRect(), all = ['[data-act="left"]', '#arcStick', '.arc-pads .jump', '[data-act="right"]'].map(b), mid = r => [(r.left + r.right) / 2, (r.top + r.bottom) / 2, r.width / 2];
    let gap = 1e9; for (let i = 0; i < 4; i++) for (let j = 0; j < i; j++) { const [x, y, r] = mid(all[i]), [u, v, q] = mid(all[j]); gap = Math.min(gap, Math.hypot(x - u, y - v) - r - q); }
    return { gap, left: all[0].left, right: innerWidth - all[3].right, inside: all.every(r => r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight) }; });
  for (const size of [{ width: 390, height: 844 }, { width: 360, height: 640 }, { width: 844, height: 390 }]) { await page.setViewportSize(size); const l = await layout(); assert.ok(l.inside && l.gap > 6 && l.left < 20 && l.right < 20, `${size.width}: ${JSON.stringify(l)}`); }
  await page.setViewportSize({ width: 390, height: 844 });
  // Trick stick: jump, push it, and read the grab; the spin goes on while the thumb is on the stick
  const stick = (type, x, y) => page.evaluate(([type, x, y]) => { const s = document.querySelector('#arcStick'), r = s.getBoundingClientRect(); s.dispatchEvent(new PointerEvent(type, { pointerId: 9, pointerType: 'touch', bubbles: true, clientX: r.left + r.width * (0.5 + 0.4 * x), clientY: r.top + r.height * (0.5 - 0.4 * y) })); }, [type, x, y]);
  await stick('pointerdown', 0, -1); await until(page, 's.grabIn === -1'); await stick('pointermove', 0, 1); await until(page, 's.grabIn === 1'); await stick('pointermove', 0.8, 0.02); await until(page, 's.grabIn === (s.switchStance ? 2 : 3)');
  await stick('pointermove', 0, 0); await until(page, 's.grabIn === 0'); await stick('pointermove', 0, -1); await until(page, 's.grabIn === -1'); await stick('pointerup', 0, -1); await until(page, 's.grabIn === 0');
  // The same with a real finger, which the browser itself sends to whatever lies under it (24 Dec 2026: the layer over the game let touches through to the canvas, and only the synthetic events above reached the stick)
  { const cdp = await page.context().newCDPSession(page), r = await page.locator('#arcStick').boundingBox(), x = r.x + r.width / 2, y = r.y + r.height / 2, finger = (type, fx, fy) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: fx, y: fy, id: 1 }] });
    await page.evaluate(() => { __ccpDebug.sim.obstaclesOn = false; }); await until(page, '!s._onRail');       // on a rail the stick is for boardslides
    await finger('touchStart', x, y); await finger('touchMove', x, y - r.height * 0.4); await until(page, 's.grabIn === 1');
    assert.match(await page.evaluate(() => document.getElementById('arcKnob').style.transform), /-\d+%\)/, 'the knob follows the finger'); assert.equal(await page.locator('#arcStickName').textContent(), 'Nose');
    await finger('touchMove', x, y + r.height * 0.4); await until(page, 's.grabIn === -1'); await finger('touchEnd'); await until(page, 's.grabIn === 0');
    for (const q of ['[data-act="left"]', '[data-act="right"]', '.arc-pads .jump', '#arcStick', '#arcPause']) assert.ok(await page.evaluate(q => { const e = document.querySelector(q), b = e.getBoundingClientRect(); return e.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)); }, q), q + ' can be touched'); }
  await browser.close();
  assert.deepEqual(errors, []);
  console.log('PASS: arcade start, keyboard, touch, pause, result card and return to the realistic simulator.');
})().catch(e => { console.error(e); process.exit(1); });
