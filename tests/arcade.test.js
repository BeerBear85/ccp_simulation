// Arcade mode: riding rules (src/physics.js, sim.setMode('arcade')) and the score layer (src/arcade.js).
// Run: node --test tests/arcade.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSim, createAutopilot, DEMO_SETTINGS } = require('../src/physics.js');
const { createArcadeGame, SCORE } = require('../src/arcade.js');
const DEG = Math.PI / 180;

const open = (mode = 'arcade') => createSim({ mode, wind: 0, layout: { wheels: [[0, 0], [3000, 0], [3000, 400], [0, 400]], obstacles: [] },
  initial: { carrierS: 200, rider: { x: 182, y: 0, z: -0.05, vx: 8.33, psi: 0 } } });
const run = (s, seconds, each = () => {}) => { const ev = []; for (let i = 0, n = Math.round(seconds * 240); i < n; i++) { each(s); s.step(); ev.push(...s.events.splice(0)); } return ev; };

// On a feature's axis, `kmh` on the last 6 m; keys-only balance with 0.2 s reaction time when play is true
function ride(name, kmh, { play = true, phase = 0 } = {}) {
  const s = createSim({ mode: 'arcade', wind: 4 }), ob = s.obs.find(o => o.name === name), g = s.path.pieces.filter(p => p.kind === 'line')[ob.leg];
  const d = ob.L / 2 + 6, x = ob.x - ob.ax * d, y = ob.y - ob.ay * d, V = kmh / 3.6, u0 = (x - g.a[0]) * g.t[0] + (y - g.a[1]) * g.t[1], off = -(x - g.a[0]) * g.t[1] + (y - g.a[1]) * g.t[0];
  s.reset({ carrierS: g.s0 + u0 + Math.sqrt(Math.max(1, 20 ** 2 - 8.1 ** 2 - off ** 2)), rider: { x, y, z: -0.05, vx: ob.ax * V, vy: ob.ay * V, psi: ob.yaw, theta: 0.1 } });
  s.t = phase; const seen = []; let key = 0, next = 0;
  for (let i = 0; i < 240 * 8; i++) {
    if (s._onRail) { seen.push(s.bal + 0.45 * s.balV); const q = seen[Math.max(0, seen.length - 49)]; if (s.t >= next) { next = s.t + 0.1; key = !play ? 0 : q > 0.12 ? -1 : q < -0.12 ? 1 : 0; } s.steerIn = key; } else s.steerIn = 0;
    s.step();
    for (const e of s.events.splice(0)) if (e.type === 'railOff') return { ...e, fall: s.out.fall };
  }
  return null;
}
const PHASES = [0, 0.83, 1.66, 2.49, 3.32, 4.15, 4.98, 5.81];

test('the realistic mode is the default and is not changed by a visit to the arcade mode', () => {
  const a = createSim(DEMO_SETTINGS), b = createSim(DEMO_SETTINGS);
  assert.equal(a.mode, 'realistic');
  b.setMode('arcade'); run(b, 3); b.setMode('realistic'); b.reset();
  const pa = createAutopilot(a), pb = createAutopilot(b);
  for (let i = 0; i < 240 * 40; i++) { pa.update(); pb.update(); a.step(); b.step(); }
  assert.deepEqual(a.rider, b.rider); assert.equal(a.line.F, b.line.F);
});

test('steering: a cut builds speed, and letting go rides straight along the cable again', () => {
  const s = open(); run(s, 8); let top = 0;
  run(s, 2, q => { q.steerIn = 1; top = Math.max(top, q.out.V * 3.6); }); s.steerIn = 0;
  assert.ok(top > 36, `cut reaches ${top.toFixed(1)} km/h`);
  run(s, 1.5); const y = s.rider.y;
  assert.ok(Math.abs(s.rider.psi) < 5 * DEG, 'parallel to the cable within 1.5 s');
  run(s, 2); assert.ok(Math.abs(s.rider.y - y) < 1, `drifts only ${Math.abs(s.rider.y - y).toFixed(2)} m afterwards`);
});

test('jump: a tap is a small pop, a full charge gets on top of the boxes', () => {
  const h = hold => { const s = open(); run(s, 8); run(s, 2.5, q => { q.jumpIn = q.t < 8 + hold; }); return s.out.lastAir.hmax; };
  const tap = h(0.05), full = h(0.6);
  assert.ok(tap > 0.3 && tap < 0.7, `tap ${tap.toFixed(2)} m`); assert.ok(full > 0.8 && full < 1.2, `full ${full.toFixed(2)} m`);
});

test('a rail hit too slowly pulls the rider off, without a fall; with speed and balance he makes it', () => {
  for (const name of ['OB box', 'OC rail', 'OD rooftop', 'OF rail']) for (const phase of PHASES) {
    const slow = ride(name, 30, { phase });
    assert.equal(slow.result, 'slip', `${name} at 30 km/h`); assert.equal(slow.slow, true); assert.equal(slow.fall, '');
  }
  for (const name of ['OA rising rail', 'OB box', 'OD rooftop', 'OE rooftop']) {
    const made = PHASES.filter(phase => ride(name, 43, { phase }).result === 'end').length;
    assert.ok(made >= 7, `${name} at 43 km/h: made ${made} of 8`);
  }
});

test('speed alone is not enough: without balancing he tips off the long rails', () => {
  for (const name of ['OD rooftop', 'OE rooftop', 'OF rail']) {
    const made = PHASES.filter(phase => ride(name, 43, { play: false, phase }).result === 'end').length;
    assert.ok(made <= 2, `${name}: made ${made} of 8 hands off`);
  }
});

test('spins: a 180 from flat water lands switch, a half-finished one is a fall and the rider comes back', () => {
  const spin = hold => { const s = open(); run(s, 8); const ev = run(s, 2.2, q => { q.jumpIn = q.t < 8.5; q.steerIn = q.jump && q.t > 8.5 && q.t - q.jump.t0 < hold ? 1 : 0; }); return { s, ev }; };
  const good = spin(0.65); assert.equal(good.ev.find(e => e.type === 'land').deg, 180); assert.equal(good.s.switchStance, true);
  const bad = spin(0.35); assert.match(bad.ev.find(e => e.type === 'fall').why, /sideways/); assert.equal(bad.s.line.attached, false);
  bad.s.respawn(); assert.equal(bad.s.out.fall, ''); run(bad.s, 2); assert.ok(bad.s.line.attached && bad.s.out.V > 6, 'riding again');
});

test('360 off the OI kicker', () => {
  const s = createSim({ mode: 'arcade', wind: 0 }), ob = s.obs.find(o => o.name === 'OI kicker'), g = s.path.pieces.filter(p => p.kind === 'line')[ob.leg], x = ob.x - ob.ax * 10, y = ob.y - ob.ay * 10;
  const u0 = (x - g.a[0]) * g.t[0] + (y - g.a[1]) * g.t[1];
  s.reset({ carrierS: g.s0 + u0 + 17.6, rider: { x, y, z: -0.03, vx: ob.ax * 9.4, vy: ob.ay * 9.4, psi: ob.yaw, theta: 0.1 } });
  const ev = run(s, 5, q => { const u = (q.rider.x - ob.x) * ob.ax + (q.rider.y - ob.y) * ob.ay; q.jumpIn = u < ob.L / 2 - 0.35; q.steerIn = q.jump && u > 1 && q.t - q.jump.t0 < 1.15 ? 1 : 0; });
  assert.equal(ev.find(e => e.type === 'land').deg, 360); assert.equal(s.out.fall, '');
});

test('score: combos multiply, are banked on the water, and are lost when he slides off', () => {
  const s = open(), msgs = [], game = createArcadeGame(s, { onMessage: m => msgs.push(m) });
  const air = { type: 'land', dur: 0.8, h: 1, popped: true, from: 'water', clean: true, grabs: [], deg: 180 }, rail = { type: 'railOff', name: 'OB box', dur: 1, slideT: 0, vIn: 11, need: 10, result: 'end', popped: false };
  s.events.push(air, rail); game.tick(1 / 240);
  const base = SCORE.ollie + SCORE.perMetre + SCORE.spin[180] + SCORE.rail + SCORE.railPerSecond + SCORE.toTheEnd;
  assert.equal(game.comboTotal(), 2 * base); assert.equal(game.score, 0);
  for (let i = 0; i < 240; i++) { s.step(); game.tick(1 / 240); }
  assert.equal(game.score, 2 * base); assert.equal(game.combo, null);
  s.events.push(air, { ...rail, result: 'slip', slow: true, vIn: 8 }); game.tick(1 / 240);
  assert.equal(game.score, 2 * base, 'the running combo is gone, the banked score stays');
  assert.equal(game.rails.slow, 1); assert.equal(msgs.at(-1).kind, 'slow');
});

test('a run is one lap and ends with a result, also for a rider who does nothing', () => {
  const s = createSim({ mode: 'arcade' }); let ended = 0; const game = createArcadeGame(s, { onEnd: () => ended++ });
  for (let i = 0; i < 240 * 100 && game.state === 'ride'; i++) { s.step(); game.tick(1 / 240); }
  assert.equal(game.state, 'over'); assert.equal(ended, 1); assert.ok(s.t > 55 && s.t < 75, `${s.t.toFixed(0)} s`);
});
