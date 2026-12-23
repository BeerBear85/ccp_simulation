const test = require('node:test');
const assert = require('node:assert/strict');
const cameras = require('../src/fixed_cameras.js');
const { createSim } = require('../src/physics.js');

test('one fixed perpendicular camera per obstacle group, with activation always off', () => {
  const sim = createSim(), rigs = cameras.createRig(sim.obs);
  assert.deepEqual(rigs.map(r => r.id), ['OA', 'OB', 'OC', 'OD', 'OE', 'OF', 'OG', 'OH', 'OI']);
  for (const r of rigs) {
    assert.equal(r.enabled, false);
    const { position: p, target: t } = cameras.geometry(r), o = r.obstacle;
    assert.ok(Math.abs((p[0] - t[0]) * o.ax + (p[1] - t[1]) * o.ay) < 1e-9);
    assert.ok(Math.abs(Math.hypot(p[0] - t[0], p[1] - t[1]) - r.mount.distance) < 1e-9);
  }
  const before = cameras.geometry(rigs[0]);
  for (let i = 0; i < 100; i++) sim.step();
  assert.deepEqual(cameras.geometry(rigs[0]), before, 'rider motion never changes mount or aim');
});

test('mount and aim survive scenario serialization without arming export', () => {
  const rigs = cameras.createRig(createSim().obs);
  rigs[0].mount = cameras.mount({ height: 4, distance: 32, targetHeight: 2, targetAlong: 6, side: -1, horizontalFov: 89 });
  rigs[0].enabled = true;
  const restored = cameras.createRig(createSim().obs, JSON.parse(JSON.stringify(cameras.serialize(rigs))));
  assert.deepEqual(restored[0].mount, rigs[0].mount);
  assert.equal(restored[0].enabled, false);
  const { position: p, target: t } = cameras.geometry(restored[0]);
  assert.ok(Math.abs((p[0] - t[0]) * restored[0].obstacle.ax + (p[1] - t[1]) * restored[0].obstacle.ay) < 1e-9);
  assert.deepEqual(cameras.mount({ height: null, distance: -3, horizontalFov: Infinity }),
    { height: 2.5, distance: 2, targetHeight: 1.5, targetAlong: 0, side: 1, horizontalFov: 92 });
});

test('rectilinear sensor framing and UTC timeline remain independent of display fps', () => {
  const rig = cameras.createRig(createSim().obs)[0], g = cameras.geometry(rig);
  const actualHFov = 2 * Math.atan(Math.tan(g.verticalFov * Math.PI / 360) * 16 / 9) * 180 / Math.PI;
  assert.ok(Math.abs(actualHFov - rig.mount.horizontalFov) < 1e-9);
  const t = cameras.frameTime(123, Date.UTC(2026, 9, 25), 3600);
  assert.equal(t.simTime, 183);
  assert.equal(t.utcEpochMs, Date.UTC(2026, 9, 25, 0, 1));
});
