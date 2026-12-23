'use strict';
/* The rider's movement layer (src/rider.js): hands reach what they hold, feet stay in the boots, nothing jumps. */
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), path = require('path');
// three.js r147 is not in the repo: a local copy is used (the browser tests' vendor folder), and without one these tests are skipped
const vendor = path.join(process.env.CCP_BROWSER_VENDOR || path.join(__dirname, '..', 'analysis', 'browser-vendor'), 'three.min.js'), skip = fs.existsSync(vendor) ? false : 'no local three.min.js (CCP_BROWSER_VENDOR)';
const RIDER = require('../src/rider.js'), THREE = skip ? null : require(vendor);
const data = RIDER.parse(fs.readFileSync(path.join(__dirname, '..', 'src', 'rider.bin')).toString('base64'));
const V = (x, y, z) => new THREE.Vector3(x, y, z);
const REST = skip ? {} : { t: 0, leg: 0.85, theta: 0.08, boardPitch: 0.1, boardRoll: 0, hOff: 0, arm: 0, F: 180, rope: V(-0.92, 0.38, 0.1), travel: V(-1, 0, 0), sw: false, air: false, z: 0, vz: 0, spinRate: 0, popped: -9, grab: { type: 0, reach: 0 }, onRail: false, slide: 0, bal: 0, charge: 0, cut: 0, attached: true };
const newPose = () => RIDER.createRiderPose(THREE, data.H);
const run = (pose, from, to, state, each) => { let o; for (let t = from; t <= to; t += 1 / 60) { o = pose.update({ ...REST, ...(typeof state === 'function' ? state(t) : state), t }); if (each) each(o, t); } return o; };
const finite = o => { for (const b of Object.values(o.bones)) for (const v of [b.p.x, b.p.y, b.p.z, b.q.x, b.q.y, b.q.z, b.q.w]) assert.ok(Number.isFinite(v)); };

test('the mesh file is complete and its weights add up', { skip }, () => {
  const n = data.H.v; assert.ok(n > 8000 && n < 65536); assert.equal(data.index.length, data.H.t * 3);
  for (const i of data.index) assert.ok(i < n);
  for (let i = 0; i < n; i++) { let s = 0; for (let k = 0; k < 4; k++) { s += data.weight[i * 4 + k]; assert.ok(data.skin[i * 4 + k] < data.H.bones.length); } assert.equal(s, 255); }
});

test('riding: both hands on the bar, both feet in the boots, knees bent, eyes ahead', { skip }, () => {
  for (const sw of [false, true]) for (const cut of [-0.6, 0, 0.6]) {
    const f = sw ? -1 : 1, o = run(newPose(), 0, 1, { sw, cut, rope: V(-0.92 * f, 0.38, 0.1), travel: V(-f, 0, 0) }); finite(o);
    assert.ok(o.info.onL > 0.95 && o.info.onR > 0.95, 'two hands'); assert.ok(o.info.missL < 0.02 && o.info.missR < 0.02, `reach ${o.info.missL} ${o.info.missR}`);
    assert.ok(o.info.footL < 0.01 && o.info.footR < 0.01); for (const k of [o.info.kneeL, o.info.kneeR]) assert.ok(k > 15 && k < 130, `knee ${k}`);
    const look = V(0, 0, 1).applyQuaternion(o.bones.head.q); assert.ok(look.x * -f > 0.8, `looks ahead ${look.x}`);
  }
});

test('grabs: the hand holds the right end of the board, the other keeps the handle', { skip }, () => {
  for (const sw of [false, true]) for (const type of [1, -1]) {
    const f = sw ? -1 : 1, st = { sw, air: true, z: 1.2, vz: 1.5, rope: V(-0.92 * f, 0.38, 0.1), travel: V(-f, 0, 0), grab: { type, reach: 1 }, popped: 0 }, o = run(newPose(), 0, 1.2, st); finite(o);
    const end = -type * f, S = end > 0 ? 'L' : 'R', palm = o.bones['hand' + S].p.clone().add(V(...data.H.bind.handY).multiply(V(end, 1, 1)).multiplyScalar(0.09).applyQuaternion(o.bones['hand' + S].q));
    assert.equal(Math.sign(o.info.gripPt.x), end); assert.ok(palm.distanceTo(o.info.gripPt) < 0.05, `${type} ${sw} hand to board ${palm.distanceTo(o.info.gripPt).toFixed(3)} m`);
    assert.ok(o.info['on' + (end > 0 ? 'R' : 'L')] > 0.95); assert.ok(o.info['on' + S] < 0.05); assert.ok(o.board.p.y > 0.05, 'board pulled up');
    const near = o.info['knee' + S], far = o.info['knee' + (end > 0 ? 'R' : 'L')]; assert.ok(near > far + 20, `boned: ${near.toFixed(0)}° against ${far.toFixed(0)}°`);
  }
});

test('all seven grabs: the right hand on the right place of the board, in both stances', { skip }, () => {
  assert.deepEqual(Object.keys(RIDER.GRAB).sort(), Object.keys(require('../src/physics.js').GRABS).sort());
  for (const sw of [false, true]) for (const [type, g] of Object.entries(RIDER.GRAB)) {
    const dir = sw ? 1 : -1, st = { sw, air: true, z: 1.2, vz: 1.5, rope: V(0.92 * dir, 0.38, 0.1), travel: V(dir, 0, 0), grab: { type: +type, reach: 1 }, popped: 0 }, o = run(newPose(), 0, 1.2, st); finite(o);
    const s = g.hand * dir, S = s > 0 ? 'L' : 'R', T = s > 0 ? 'R' : 'L', palm = o.bones['hand' + S].p.clone().add(V(...data.H.bind.handY).multiply(V(s, 1, 1)).multiplyScalar(0.09).applyQuaternion(o.bones['hand' + S].q));
    assert.ok(palm.distanceTo(o.info.gripPt) < 0.05, `${type} ${sw}: ${palm.distanceTo(o.info.gripPt).toFixed(3)} m from the board`);
    assert.ok(o.info['on' + T] > 0.95 && o.info['on' + S] < 0.05, 'the other hand keeps the handle'); assert.ok(o.info['miss' + T] < 0.03, `handle ${o.info['miss' + T].toFixed(3)}`);
    assert.ok(o.info.footL < 0.02 && o.info.footR < 0.02, 'feet in the boots'); for (const k of [o.info.kneeL, o.info.kneeR]) assert.ok(k < 140, `${type} knee ${k.toFixed(0)}`);
    const at = o.info.gripPt.clone().sub(o.board.p).applyQuaternion(o.board.q.clone().invert()); assert.equal(Math.sign(at.z), type === '1' || type === '-1' ? 1 : Math.sign(g.out[1]), 'toe or heel edge'); assert.ok(at.x * dir * g.hand > 0, 'towards the hand that grabs');
  }
});

test('a full spin passes the handle behind his back from hand to hand, without a jump', { skip }, () => {
  for (const dir of [1, -1]) {
    const pose = newPose(), w = 6.3 * dir; let last = null, worst = 0, onlyL = false, onlyR = false, held = true, behind = false;
    run(pose, 0, 0.5, {});
    run(pose, 0.5, 1.6, t => { const k = Math.min(1, Math.max(0, t - 0.5)), a = -w * k; return { air: k < 1, z: 4.9 * k * (1 - k) * 1.2, vz: 4.9 * (1 - 2 * k), spinRate: k > 0 && k < 1 ? w : 0, popped: 0.5, rope: V(-0.92, 0.38, 0).applyAxisAngle(V(0, 1, 0), a), travel: V(-1, 0, 0).applyAxisAngle(V(0, 1, 0), a) }; }, (o, t) => {
      finite(o); if (last) for (const n in o.bones) worst = Math.max(worst, o.bones[n].p.distanceTo(last[n])); last = Object.fromEntries(Object.entries(o.bones).map(([n, b]) => [n, b.p.clone()]));
      if (o.info.onL > 0.8 && o.info.onR < 0.2) onlyL = true; if (o.info.onR > 0.8 && o.info.onL < 0.2) onlyR = true; if (Math.max(o.info.onL, o.info.onR) < 0.45) held = false; if (o.handle.p.z < -0.12 && Math.abs(o.handle.p.x) < 0.15) behind = true;
      assert.ok(o.handle.p.distanceTo(o.info.hip) < 0.75, 'handle stays at the hip');
    });
    assert.ok(onlyL && onlyR && behind && held, `L ${onlyL} R ${onlyR} behind ${behind} held ${held}`); assert.ok(worst < 0.14, `largest step between frames ${worst.toFixed(3)} m`);
  }
});

test('rail: one hand on the bar, the free arm out, and it answers the balance', { skip }, () => {
  const hand = bal => { const o = run(newPose(), 0, 1, { onRail: true, bal }); finite(o); return [o.bones.handL.p.y - o.bones.chest.p.y, o]; };
  const [a, o] = hand(0.6), [b] = hand(-0.6); assert.ok(o.info.onR > 0.95 && o.info.onL < 0.05); assert.ok(o.bones.handL.p.distanceTo(o.bones.uarmL.p) > 0.3);
  const side = bal => { const p = run(newPose(), 0, 1, { onRail: true, slide: 1, travel: V(0, 0, 1), rope: V(-0.3, 0.38, 0.85), bal }); return p.bones.chest.p.x - p.info.hip.x; };
  assert.ok(Math.abs(side(0.7) - side(-0.7)) > 0.03, 'upper body works against the fall'); assert.ok(Number.isFinite(a + b));
});

test('any mix of states keeps him in one piece', { skip }, () => {
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647, pose = newPose(); let s = {}, next = 0;
  run(pose, 0, 120, t => {
    if (t > next) { next = t + 0.05 + rnd() * 0.8; const a = rnd() * 6.28, b = rnd() * 6.28, air = rnd() < 0.5; s = { leg: 0.5 + 0.45 * rnd(), theta: (rnd() - 0.3) * 0.8, boardPitch: (rnd() - 0.5) * 0.8, boardRoll: (rnd() - 0.5) * 0.5, F: rnd() * 1500, arm: rnd() * 0.5, hOff: (rnd() - 0.5) * 0.3, rope: V(Math.cos(a), rnd() - 0.2, Math.sin(a)).normalize(), travel: V(Math.cos(b), 0, Math.sin(b)), sw: rnd() < 0.5, air, z: air ? rnd() * 3 : 0, vz: (rnd() - 0.5) * 8, spinRate: (rnd() - 0.5) * 16, popped: t, grab: { type: Math.sign(rnd() - 0.5), reach: rnd() }, onRail: !air && rnd() < 0.4, slide: rnd() < 0.5 ? 1 : 0, bal: (rnd() - 0.5) * 2, charge: rnd(), cut: (rnd() - 0.5) * 1.6, attached: rnd() > 0.15 }; }
    return s;
  }, o => {
    finite(o); assert.ok(o.info.footL < 0.12 && o.info.footR < 0.12, `feet ${o.info.footL} ${o.info.footR}`); assert.ok(o.info.kneeL < 150 && o.info.kneeR < 150);
    for (const n in o.bones) assert.ok(o.bones[n].p.length() < 2.6, n);
  });
});
