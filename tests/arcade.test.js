// Arcade mode: riding rules (src/physics.js, sim.setMode('arcade')) and the score layer (src/arcade.js).
// Run: node --test tests/arcade.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { ARCADE, createSim, createAutopilot, DEMO_SETTINGS, FREE_RIDE_CORNERS, FREE_RIDE_GAINS, GRABS } = require('../src/physics.js');
const { createArcadeGame, SCORE, STICK, grabFor } = require('../src/arcade.js');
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

test('trick stick: the hand goes where the stick points, also when riding switch', () => {
  const name = (x, y, sw = false) => GRABS[grabFor(x, y, sw)];
  assert.equal(grabFor(0.2, 0.2, false), 0, 'dead zone'); assert.equal(name(0, 1), 'Nose grab'); assert.equal(name(0, -1), 'Tail grab'); assert.equal(name(0, 1, true), 'Nose grab');
  assert.equal(name(-1, 0), 'Indy'); assert.equal(name(1, 0), 'Melon'); assert.equal(name(1, 0, true), 'Indy'); assert.equal(name(-1, 0, true), 'Melon');
  assert.equal(name(-0.7, 0.7), 'Mute'); assert.equal(name(0.7, 0.7), 'Method'); assert.equal(name(0.7, -0.7), 'Stalefish'); assert.equal(name(-0.7, -0.7), 'Indy');
  for (let a = 0; a < 360; a++) assert.ok(GRABS[grabFor(Math.cos(a * DEG), Math.sin(a * DEG), false)], `${a}°`);
  const edge = 118 + 4, x = -Math.cos(edge * DEG), y = Math.sin(edge * DEG); assert.equal(grabFor(x, y, false), 6); assert.equal(grabFor(x, y, false, 1), 1, 'a held grab does not flicker at a border');
  assert.equal(STICK.sectors.reduce((s, [, lo, hi]) => s + hi - lo, 0), 360);
});

test('every grab can be done from flat water, counts by name and pays', () => {
  for (const g of [1, -1, 2, 3, 4, 5, 6]) {
    const s = open(), msgs = [], game = createArcadeGame(s, { onMessage: m => msgs.push(m) }); let land = null;
    for (let i = 0; i < 240 * 11; i++) { s.jumpIn = s.t > 8 && s.t < 8.5; s.grabIn = s.jump && s.t - s.jump.t0 < 0.62 ? g : 0; s.step(); land = land || s.events.find(e => e.type === 'land'); game.tick(1 / 240); }
    assert.deepEqual(land.grabs, [GRABS[g]]); assert.ok(SCORE.grab[GRABS[g]] >= 200); assert.equal(s.out.fall, ''); assert.equal(msgs[0].title, GRABS[g]); assert.ok(game.score > SCORE.grab[GRABS[g]]);
  }
});

test('360 off the OI kicker', () => {
  const s = createSim({ mode: 'arcade', wind: 0 }), ob = s.obs.find(o => o.name === 'OI kicker'), g = s.path.pieces.filter(p => p.kind === 'line')[ob.leg], x = ob.x - ob.ax * 10, y = ob.y - ob.ay * 10;
  const u0 = (x - g.a[0]) * g.t[0] + (y - g.a[1]) * g.t[1];
  s.reset({ carrierS: g.s0 + u0 + 17.6, rider: { x, y, z: -0.03, vx: ob.ax * 9.4, vy: ob.ay * 9.4, psi: ob.yaw, theta: 0.1 } });
  const ev = run(s, 5, q => { const u = (q.rider.x - ob.x) * ob.ax + (q.rider.y - ob.y) * ob.ay; q.jumpIn = u < ob.L / 2 - 0.35; q.steerIn = q.jump && u > 1 && q.t - q.jump.t0 < 1.15 ? 1 : 0; });
  assert.equal(ev.find(e => e.type === 'land').deg, 360); assert.equal(s.out.fall, '');
});

// Corner `k`: the rider follows the cable to 45 m before the wheel, then `key(d)` steers (d = m to the wheel, + = ahead)
function corner(k, wind, key, after = 30) {
  const s = createSim({ mode: 'arcade', wind }), at = s.path.pieces.filter(p => p.kind !== 'line')[k].s0; let grip = 1;
  while (s.carrier.s < at + after) { const d = at - s.carrier.s; s.steerIn = d < 45 ? key(d) : 0; s.step(); grip = Math.min(grip, s.grip); for (const e of s.events.splice(0)) if (e.type === 'fall') return { ...e, attached: s.line.attached }; }
  return { kind: '', grip };
}
const corners = key => { const all = []; for (let k = 0; k < 6; k++) for (const wind of [0, 4, 8]) all.push(corner(k, wind, key)); return all; }, pulled = all => all.filter(r => r.kind).length;

test('corners: a whole run 6-8 m outside the cable never strains the grip; doing nothing is not, except in the first corner; hanging on to the outside is not', () => {
  const idle = corners(() => 0), n0 = pulled(idle); assert.equal(pulled(idle.slice(0, 3)), 0, 'no input, first corner'); assert.ok(n0 >= 6 && n0 <= 15, `no input: ${n0} of 18`);
  for (const out of [6, 7, 8]) for (const wind of [0, 4, 8]) {
    const s = createSim({ mode: 'arcade', wind }); let grip = 1;
    while (s.t < 70) { const d = s.cornerDist(), C = s.carrier, R = s.rider, side = (R.x - C.x) * C.ty - (R.y - C.y) * C.tx, v = R.vx * C.ty - R.vy * C.tx;
      s.steerIn = s.t > 5 && d < 35 && d > 6 && !s._onRail && side + 0.6 * v < out ? 1 : 0; s.step(); grip = Math.min(grip, s.gripLeft()); assert.ok(!s.events.splice(0).some(e => e.type === 'fall'), `${out} m out, wind ${wind}: fell at ${s.t.toFixed(0)} s`); }
    assert.ok(grip > 0.75, `${out} m out, wind ${wind}: grip ${grip.toFixed(2)}`);
  }
  const late = corners(d => d < 35 && d > -5 ? 1 : 0), n = pulled(late); assert.ok(n >= 15, `held through the wheel: ${n} of 18`);
  const e = late.find(r => r.kind === 'grip'); assert.equal(e.attached, false); assert.ok(e.F > 1500, `${e.F.toFixed(0)} N`);
});

// Slack in a corner: seconds slack, lowest speed and the largest pull in the 1.6 s after the rope comes tight. Grip and sinking are switched off unless `arcade` sets it
function slackCorner(k, wind, key, arcade = {}) {
  const s = createSim({ mode: 'arcade', wind, arcade: { GRIP_T: 1e9, LEAN_FALL: 1e9, phys: { ...ARCADE.phys, SINK_T: 1e9 }, ...arcade } }), at = s.path.pieces.filter(p => p.kind !== 'line')[k].s0; let slack = 0, F = 0, V = 99, tight = null;
  while (s.carrier.s < at + 130 && !(tight && s.t - tight > 1.6)) {
    const d = at - s.carrier.s; s.steerIn = d < 45 ? key(d) : 0; s.step(); if (s.events.splice(0).some(e => e.type === 'fall')) break;
    if (d < 10) { if (s.line.F < 50 && !tight) { slack += 1 / 240; V = Math.min(V, s.out.V * 3.6); } else if (slack > 0.5) { tight = tight || s.t; F = Math.max(F, s.line.F); } }
  }
  return { slack, F, V };
}

test('too far inside a corner the rope goes slack, he loses speed and it snaps tight: hard, a little less than with the realistic water', () => {
  const inside = [d => d < 10 && d > -5 ? -1 : 0, d => d < 22 && d > -15 ? -1 : 0, d => d < 35 && d > 0 ? -1 : 0], all = arcade => { const F = [], V = []; for (const key of inside) for (const k of [2, 3, 5]) for (const wind of [0, 8]) { const r = slackCorner(k, wind, key, arcade); if (r.F) { F.push(r.F); V.push(r.V); } } F.sort((a, b) => a - b); return { high: F[Math.floor(F.length * 0.75)], V: Math.min(...V) }; };
  const now = all({}), real = all({ SLACK_A: 0, GLIDE: 0 });
  assert.ok(now.V < 8, `slows down to ${now.V.toFixed(0)} km/h`); assert.ok(now.high > 1250, `pulls ${now.high.toFixed(0)} N`); assert.ok(now.high < real.high && now.high > 0.7 * real.high, `${now.high.toFixed(0)} N against ${real.high.toFixed(0)} N`);
  const out = slackCorner(3, 4, d => d < 32 && d > 8 ? 1 : 0); assert.ok(out.F < 800, `a little outside the wheel is smooth: ${out.F.toFixed(0)} N`);
});

// The line at the wheel decides. He holds a line of `out` m outside the cable until 3 m before it, and then lets go of everything
test('corners: too far left costs the cable nearly as surely as too far right, and between them there is a clean way round every wheel', () => {
  const at45 = (k, wind, out) => {
    const s = createSim({ mode: 'arcade', wind, obstaclesOn: false }), at = s.path.pieces.filter(p => p.kind !== 'line')[k].s0; let side = null, fell = false;
    while (s.carrier.s < at + 45 && !fell) { const d = at - s.carrier.s, c = s.cornerDist(), C = s.carrier, R = s.rider, q = (R.x - C.x) * C.ty - (R.y - C.y) * C.tx, w = q + 0.5 * (R.vx * C.ty - R.vy * C.tx), mine = d < 45 && d < c + 1, to = mine ? out : 6;
      s.steerIn = d > 3 && s.t > 5 && c < 45 && (mine || c > 6) ? (w < to - 0.4 ? 1 : w > to + 0.4 ? -1 : 0) : 0; if (side === null && d <= 0) side = q; s.step(); if (s.events.splice(0).some(e => e.type === 'fall')) fell = true; }
    return { side, fell };
  };
  const share = (lo, hi, outs) => { let n = 0, f = 0; for (let k = 0; k < 6; k++) for (const wind of [0, 8]) for (const out of outs) { const r = at45(k, wind, out); if (r.side === null || r.side < lo || r.side > hi) continue; n++; if (r.fell) f++; } return { n, f }; };
  const left = share(-6, -1, [-5, -3, -2]), clean = share(5.5, 10, [6, 7, 8, 9]), right = share(13, 20, [14, 16, 18]);
  assert.ok(left.n >= 10 && left.f >= 0.9 * left.n, `left: ${left.f} of ${left.n}`); assert.ok(right.n >= 6 && right.f >= 0.9 * right.n, `right: ${right.f} of ${right.n}`);
  assert.ok(clean.n >= 20 && clean.f === 0, `clean: ${clean.f} of ${clean.n}`);
});

// Random hands round every wheel after a clean approach: where was he at the wheel, and is he still on the cable 90 m later?
function wrongHands(mode, N) {
  let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647, r = { inside: 0, lost: 0, crawl: 0 };
  for (let k = 0; k < 6; k++) for (let i = 0; i < N; i++) {
    const s = createSim({ mode, wind: [0, 4, 8][i % 3] }), arcs = s.path.pieces.filter(p => p.kind !== 'line').map(p => p.s0), at = arcs[k], near = Math.min(45, k ? at - arcs[k - 1] - 9 : 45), press = [];
    for (let j = 0, n = 1 + Math.floor(rnd() * 3); j < n; j++) { const from = 45 - rnd() * 65; press.push([from, from - 4 - rnd() * 26]); }
    const limit = s.releaseN; let ap = mode === 'realistic' ? createAutopilot(s, { plan: [], corners: FREE_RIDE_CORNERS, gains: FREE_RIDE_GAINS }) : null, hold = 0, side = 0, slow = 0, early = false; if (ap) s.releaseN = 2500;
    while (s.carrier.s < at + 90 && !s.out.fall) {
      const d = at - s.carrier.s, key = d < near && press.some(([a, b]) => d < a && d > b) ? -1 : 0;
      if (ap && d > near) ap.update(); else { if (ap) { ap = null; s.releaseN = limit; s.spinIn = s.grabIn = 0; } hold = key ? Math.max(10, Math.min(45, hold + 30 / 240)) : 0; if (mode === 'realistic') s.leanCmdIn = key * hold * DEG; else s.steerIn = key; }
      s.step(); s.events.length = 0; const C = s.carrier, R = s.rider; if (Math.abs(d) < 0.03) side = (R.x - C.x) * C.ty - (R.y - C.y) * C.tx;
      slow = s.t > 6 && s.line.attached && s.line.F < 50 && s.out.V < 2 ? slow + 1 / 240 : 0; r.crawl = Math.max(r.crawl, slow); early = !!s.out.fall && d > near;
    }
    if (!early && side < -5) { r.inside++; if (s.out.fall) r.lost++; }
  }
  return r;
}

test('a rider who is far inside at the wheel loses the cable, in both modes, and nobody crawls on behind a slack rope', () => {
  for (const [mode, N, share] of [['arcade', 8, 0.8], ['realistic', 16, 0.95]]) { const r = wrongHands(mode, N); assert.ok(r.inside >= 6, `${mode}: ${r.inside} rides inside`); assert.ok(r.lost >= share * r.inside, `${mode}: ${r.lost} of ${r.inside}`); assert.ok(r.crawl < 1.1, `${mode}: ${r.crawl.toFixed(1)} s`); }
});

test('realistic: good technique with the buttons and 0.25 s reaction time stays on the cable at the default limit, whatever the start', () => {
  for (const startMode of ['slide', 'jump']) for (const wind of [0, 8]) {
    const s = createSim({ wind, startMode, obstaclesOn: false }), ap = createAutopilot(s, { plan: [], corners: FREE_RIDE_CORNERS, gains: FREE_RIDE_GAINS }), wish = []; let key = 0, hold = 0;
    assert.equal(s.releaseN, 1300);
    for (let i = 0; i < 240 * 75 && !s.out.fall; i++) {
      ap.update(); wish.push(s.leanCmdIn / DEG); const w = wish[Math.max(0, i - 60)], k = key && w * key > hold / 2 ? key : key ? 0 : Math.abs(w) > 10 ? Math.sign(w) : 0; if (k !== key) { key = k; hold = 10; }
      if (key) hold = Math.min(45, hold + 30 / 240); s.leanCmdIn = key * hold * DEG; s.step();
    }
    assert.equal(s.out.fall, '', `${startMode}, wind ${wind}`);
  }
});

test('grip: more tolerance than the realistic 1.3 kN limit, less with one hand, and it comes back', () => {
  const last = (F, grab = 0) => { const s = open(), A = s.arcade, over = F / (A.GRIP_N * (grab ? A.GRIP_ONE : 1)) - 1; return over > 0 ? A.GRIP_T / over : Infinity; };
  assert.equal(last(1280), Infinity); assert.ok(last(2000) > 0.1 && last(2000) < 0.3 && last(3000) > 0.04 && last(3000) < 0.1); assert.ok(last(1280, 1) < 0.5);
  { const s = open(); run(s, 6); s.rider.vx = 12; run(s, 0.3); let n = 0; run(s, 6, q => { q.rider.vx = Math.max(q.rider.vx, 10); if (q.line.F < 50) n++; }); assert.ok(n > 240, 'slack on a straight'); assert.equal(s.gripLeft(), 1, 'faster than the cable: he stands well'); }
  const s = open(); run(s, 6); s.grip = 0.3; run(s, 1); assert.ok(s.grip > 0.95, `back to ${s.grip.toFixed(2)}`); s.grip = 0; run(s, 0.1); assert.equal(s.line.attached, true, 'an empty bar alone is no fall');
});

// On a long straight: an edge held on gets harder until the line takes the handle; a normal cut never does (user, 23 Dec 2026)
test('holding the edge on a straight costs the handle after about 3-4 s, with a warning first; a 2.5 s cut does not', () => {
  const cut = (dir, hold) => { const s = open(), g = createArcadeGame(s); let warned = null, fell = null, top = 0; run(s, 8);
    for (let i = 0; i < 240 * 9 && fell === null; i++) { const t = i / 240; s.steerIn = t < hold ? dir : 0; s.step(); top = Math.max(top, s.line.F); if (warned === null && /Let go/.test(g.lineHint())) warned = t; if (s.events.splice(0).some(e => e.kind === 'grip')) fell = t; }
    return { warned, fell, top }; };
  for (const dir of [1, -1]) {
    assert.equal(cut(dir, 2.5).fell, null, `${dir}: 2.5 s`); const r = cut(dir, 9);
    assert.ok(r.fell > 2.8 && r.fell < 4.8, `${dir}: lost after ${r.fell} s, ${r.top.toFixed(0)} N`); assert.ok(r.warned !== null && r.fell - r.warned > 0.3, `${dir}: warned at ${r.warned}, lost at ${r.fell}`);
  }
});

test('the advice before a corner is worth following', () => {
  { const s = createSim({ mode: 'arcade', wind: 4 }), g = createArcadeGame(s); let grip = 1, said = ''; for (let i = 0; i < 240 * 100 && g.state === 'ride'; i++) { s.steerIn = s._onRail ? 0 : /cut back/.test(said) ? -1 : /cut out/.test(said) ? 1 : 0; s.step(); g.tick(1 / 240); said = g.lineHint(); grip = Math.min(grip, s.grip); }
    assert.equal(g.falls, 0); assert.ok(grip > 0.95, `a lap on advice alone never strains the grip: ${grip.toFixed(2)}`); }
  const laps = obey => { let n = 0; for (let k = 0; k < 9; k++) {
    let seed = k * 97 + 13; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647, s = createSim({ mode: 'arcade', wind: [0, 4, 8][k % 3] }), g = createArcadeGame(s), seen = []; let key = 0, next = 2, told = 0, until = 0;
    for (let i = 0; i < 240 * 100 && g.state === 'ride'; i++) {
      if (s.t > next) { key = key ? 0 : rnd() < 0.7 ? 1 : -1; next = s.t + 0.5 + rnd() * (key ? 3.5 : 2); }
      const said = seen[Math.max(0, seen.length - 72)] || '';                                  // 0.3 s reaction time
      if (said) { told = /cut back/.test(said) ? -1 : /cut out/.test(said) ? 1 : 0; until = s.t + 1; }   // … and does what he was told for a second
      s.steerIn = obey && s.t < until && !s._onRail ? told : key; seen.push(g.lineHint()); if (seen.length > 80) seen.shift();
      s.step(); g.tick(1 / 240);
    } n += g.handle; } return n; };
  const without = laps(false), with_ = laps(true); assert.ok(without >= 5, `without: ${without}`); assert.ok(with_ <= without / 2, `with: ${with_} against ${without}`);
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

for (const laps of [1, 3]) test(`a run of ${laps} lap${laps > 1 ? 's' : ''} ends 32 m past the start line with a result, also for a rider who does nothing`, () => {
  const s = createSim({ mode: 'arcade' }), L = s.path.length, seen = new Set(); let ended = 0; const game = createArcadeGame(s, { onEnd: () => ended++ }); game.laps = laps;
  for (let i = 0; i < 240 * 100 * laps && game.state === 'ride'; i++) { s.step(); game.tick(1 / 240); seen.add(game.lap); if (game.state === 'ride') assert.ok(game.progress < 1.001); }
  assert.equal(game.state, 'over'); assert.equal(ended, 1); assert.deepEqual([...seen], [1, 2, 3].slice(0, laps));
  assert.ok(s.carrier.s >= laps * L + 32 && s.carrier.s < laps * L + 60, `${(s.carrier.s - laps * L).toFixed(0)} m past the line`);
});
