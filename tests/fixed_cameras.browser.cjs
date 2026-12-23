/* Run against tools/camera_server.py. Uses Playwright, with no app dependency.
 * CCP_BASE_URL defaults to http://127.0.0.1:8767. CCP_BROWSER_EXECUTABLE can
 * select an installed browser; CCP_BROWSER_VENDOR supplies offline CDN scripts.
 */
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const base = process.env.CCP_BASE_URL || 'http://127.0.0.1:8767';

(async () => {
  let helper;
  if (process.env.CCP_START_HELPER) {
    const port = new URL(base).port || '8767';
    const args = ['tools/camera_server.py', '--port', port, '--output', 'recordings/browser-test/live', '--encoder', process.env.CCP_ENCODER || 'libx265'];
    if (process.env.CCP_FFMPEG) args.push('--ffmpeg', process.env.CCP_FFMPEG);
    let helperLog = '';
    helper = spawn('python', args, { cwd: path.resolve(__dirname, '..'), windowsHide: true });
    helper.stdout.on('data', b => { helperLog += b; }); helper.stderr.on('data', b => { helperLog += b; });
    process.on('exit', () => helper.kill());
    const deadline = Date.now() + 30000;
    while (true) {
      try { if ((await fetch(base + '/camera-api/config')).ok) break; } catch (_) {}
      if (Date.now() > deadline || helper.exitCode !== null) throw Error('Camera helper did not start: ' + helperLog);
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
  const browser = await chromium.launch({
    ...(process.env.CCP_BROWSER_EXECUTABLE ? { executablePath: process.env.CCP_BROWSER_EXECUTABLE } :
      { channel: process.env.CCP_BROWSER_CHANNEL || (process.platform === 'win32' ? 'msedge' : undefined) }),
    headless: true, args: ['--enable-unsafe-swiftshader'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
  const vendor = process.env.CCP_BROWSER_VENDOR;
  if (vendor) await context.route('https://cdn.jsdelivr.net/**', route => route.fulfill({
    path: path.join(vendor, route.request().url().split('/').pop()), contentType: 'text/javascript' }));
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const setup = async () => {
    await page.goto(base + '/#oe');
    await page.waitForFunction(() => window.__ccpDebug);
    await page.waitForFunction(() => getComputedStyle(document.getElementById('cover')).opacity === '0');
    await page.locator('#btnPanel').click();
    await page.locator('#tab-settings').click();
    assert.equal(await page.locator('#fixedCameras').getAttribute('open'), null, 'advanced menu starts closed');
    await page.locator('#fixedCameras summary').click();
  };
  const folder = path.resolve(__dirname, '../recordings/browser-test');
  fs.mkdirSync(folder, { recursive: true });
  try {
    await setup();
    assert.equal(await page.locator('[data-camera-id]').count(), 9);
    assert.equal(await page.locator('[data-camera-id]:checked').count(), 0);
    await page.locator('#fixedView').click();
    const mount = () => page.evaluate(() => {
      const c = __ccpDebug.fixedCameras.cameras.get('OA');
      return { p: c.position.toArray(), q: c.quaternion.toArray(), aspect: c.aspect, fov: c.fov };
    });
    const before = await mount();
    await page.locator('#btnStep24').click();
    assert.deepEqual(await mount(), before, 'camera never follows the moving rider');
    await page.locator('#fixed-distance').fill('32');
    await page.locator('#fixed-distance').dispatchEvent('input');
    const changed = await mount();
    assert.notDeepEqual(changed.p, before.p);
    assert.equal(changed.aspect, 16 / 9);
    assert.equal(await page.locator('[data-camera-id]:checked').count(), 0, 'viewing does not arm export');
    await page.locator('[data-camera-id="OA"]').check();
    console.log('Capture capabilities:', await page.evaluate(async () => ({
      renderer: __ccpDebug.renderer.getContext().getParameter(__ccpDebug.renderer.getContext().RENDERER),
      gpu: (() => { const gl = __ccpDebug.renderer.getContext(), ext = gl.getExtension('WEBGL_debug_renderer_info'); return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : 'unavailable'; })(),
      webcodecs: typeof VideoEncoder !== 'undefined' ? (await VideoEncoder.isConfigSupported({codec:'avc1.640034',width:3840,height:2160,bitrate:60000000,framerate:60,hardwareAcceleration:'prefer-hardware',latencyMode:'realtime',avc:{format:'annexb'}})).supported : false
    })));
    await page.reload();
    await page.waitForFunction(() => window.__ccpDebug);
    await page.waitForFunction(() => getComputedStyle(document.getElementById('cover')).opacity === '0');
    assert.equal(await page.evaluate(() => __ccpDebug.fixedCameras.rigs[0].mount.distance), 32);
    assert.equal(await page.evaluate(() => __ccpDebug.fixedCameras.rigs.some(r => r.enabled)), false, 'reload never restores activation');
    // Reload resets the panel disclosure state too.
    if (await page.locator('#telemetryPanel').isHidden()) await page.locator('#btnPanel').click();
    await page.locator('#tab-settings').click();
    if (!await page.locator('#fixedCameraSelect').isVisible()) await page.locator('#fixedCameras summary').click();
    await page.locator('#fixedView').click();
    await page.screenshot({ path: path.join(folder, 'fixed-cameras-desktop.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.screenshot({ path: path.join(folder, 'fixed-cameras-mobile.png') });
    await page.setViewportSize({ width: 1280, height: 720 });
    if (process.env.CCP_CAPTURE_QUALITY) await page.locator('#selGfx').selectOption(process.env.CCP_CAPTURE_QUALITY);
    await page.locator('[data-camera-id="OA"]').check();
    await page.locator('#btnPlay').click();
    await page.locator('#fixedExportStart').click();
    await page.waitForFunction(count => __ccpDebug.fixedCameras.frameIndex >= count || document.getElementById('fixedCameraStatus').textContent.startsWith('FAILED:'), Number(process.env.CCP_CAPTURE_FRAMES || 120), { timeout: 120000 });
    await page.locator('#btnPlay').click(); // pause must close the session and finalize a partial file
    await page.evaluate(() => __ccpDebug.fixedCameras.stop('browser acceptance'));
    await page.waitForFunction(() => /Export complete:|FAILED:/.test(document.getElementById('fixedCameraStatus').textContent), null, { timeout: 300000 });
    const result = await page.locator('#fixedCameraStatus').textContent();
    assert.ok(result.startsWith('Export complete:'), result);
    assert.equal(await page.locator('#selSlow').isDisabled(), false);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ result, camera: changed, errors }));
  } finally { await browser.close(); helper?.kill(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
