/* The rider: a skinned body (sculpted and baked by tools/build_rider.py) and the movement layer that poses him.
 *
 * The physics gives the board, the hip height, the lean, the rope and what he is doing (jump, spin, grab, rail, balance).
 * createRiderPose turns that into a whole body: where the handle is and which hand holds it, how far the knees come up,
 * how the board is tweaked in a grab, where he looks. Nothing here feeds back into the physics.
 *
 * Rider space (m): x = his left, y = up, z = where the chest points; origin = the board's centre at the physics height.
 * Goofy: the right foot (−x) is in front, so he travels towards −x, or towards +x when riding switch. */
const CCP_RIDER = (() => {
  'use strict';
  const D = Math.PI / 180, clamp = (v, a, b) => Math.max(a, Math.min(b, v)), mixN = (a, b, k) => a + (b - a) * k;
  const step = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); }, wrap = a => Math.atan2(Math.sin(a), Math.cos(a));
  const LEN = { thigh: 0.437, shin: 0.449, uarm: 0.291, farm: 0.278 }, HIPX = 0.092, ANKLE = 0.15, STANCE = 0.27;   // ANKLE: joint above the board's origin

  /* Grabs, by the number in sim.grab.type (GRABS in physics.js). hand: 1 = front, −1 = rear. at: where on the board (m): x towards the
   * nose, y up, z towards the toes. out: the way the edge faces there. The rest is style: bone = nose up (°), roll = heel edge up (rad),
   * turn = board turned (rad), side = bent over the grabbing hand (rad), yaw = that shoulder forward (rad), flex = bent forward (rad),
   * lv = hips above the board (m), hz = hips towards the toes (m), bz = board towards the toes (m). */
  const GRAB = {
    '1': { hand: 1, at: [.655, .024, .055], out: [1, .15], bone: 35, roll: -.20, turn: .22, side: .52, yaw: .30, flex: .06, lv: .50, hz: 0, bz: .05 },          // nose
    '-1': { hand: -1, at: [-.655, .024, .055], out: [-1, .15], bone: -35, roll: -.20, turn: .22, side: .52, yaw: .30, flex: .06, lv: .50, hz: 0, bz: .05 },     // tail
    '2': { hand: -1, at: [-.05, .02, .20], out: [0, 1], bone: -10, roll: -.42, turn: .10, side: .14, yaw: .34, flex: .36, lv: .47, hz: -.02, bz: .10 },         // indy
    '3': { hand: 1, at: [.13, .02, -.20], out: [0, -1], bone: 12, roll: .40, turn: -.16, side: .46, yaw: -.42, flex: -.12, lv: .47, hz: .08, bz: -.03 },         // melon
    '4': { hand: 1, at: [.06, .02, .20], out: [0, 1], bone: 18, roll: -.34, turn: .26, side: .22, yaw: .44, flex: .30, lv: .47, hz: -.02, bz: .10 },             // mute
    '5': { hand: -1, at: [-.13, .02, -.20], out: [0, -1], bone: -20, roll: .40, turn: -.22, side: .50, yaw: -.46, flex: -.12, lv: .47, hz: .08, bz: -.03 },      // stalefish
    '6': { hand: 1, at: [.15, .02, -.20], out: [0, -1], bone: 8, roll: .95, turn: -.30, side: .34, yaw: -.60, flex: -.50, lv: .46, hz: .14, bz: -.14 },          // method
  };

  /* Binary written by tools/build_rider.py */
  function parse(b64) {
    const by = Uint8Array.from(atob(b64), c => c.charCodeAt(0)), dv = new DataView(by.buffer), hl = dv.getUint32(0, true), H = JSON.parse(new TextDecoder().decode(by.subarray(4, 4 + hl)));
    const n = H.v, pad = x => x + (4 - x % 4) % 4; let o = 4 + hl;
    const take = (T, count, bytes) => { const a = new T(by.buffer.slice(o, o + count * T.BYTES_PER_ELEMENT)); o += bytes; return a; };
    const qp = take(Uint16Array, n * 3, pad(n * 6)), qn = take(Int8Array, n * 3, pad(n * 3)), qu = take(Uint16Array, n * 2, n * 4), skin = take(Uint8Array, n * 4, n * 4), weight = take(Uint8Array, n * 4, n * 4), index = take(Uint16Array, H.t * 3, H.t * 6);
    const pos = new Float32Array(n * 3); for (let i = 0; i < n * 3; i++) pos[i] = H.lo[i % 3] + qp[i] / 65535 * (H.hi[i % 3] - H.lo[i % 3]);
    return { H, pos, nor: qn, uv: qu, skin, weight, index };
  }

  /* ---------- Movement ---------- */
  // Critically damped follower: x moves to its target with time constant 1/w and keeps its momentum
  class Spring { constructor(x, w, z = 1) { this.x = x; this.v = 0; this.w = w; this.z = z; }
    to(t, dt) { const n = Math.max(1, Math.ceil(dt * 120)), h = dt / n; for (let i = 0; i < n; i++) { this.v += (this.w * this.w * (t - this.x) - 2 * this.z * this.w * this.v) * h; this.x += this.v * h; } return this.x; }
    set(x) { this.x = x; this.v = 0; } }

  function createRiderPose(THREE, bind) {
    const V = (x, y, z) => new THREE.Vector3(x, y, z), Q = () => new THREE.Quaternion(), UP = V(0, 1, 0);
    const piv = Object.fromEntries(bind.bones.map((b, i) => [b, V(...bind.pivot[i])])), B = bind.bind, sideV = (a, s) => V(a[0] * s, a[1], a[2]);
    const m4 = new THREE.Matrix4(), basis = (y, x) => { const Y = y.clone().normalize(), Z = x.clone().cross(Y).normalize(), X = Y.clone().cross(Z); return Q().setFromRotationMatrix(m4.makeBasis(X, Y, Z)); };
    const rot = (ax, a) => Q().setFromAxisAngle(ax, a), X = V(1, 0, 0), Z = V(0, 0, 1);
    const arms = [1, -1].map(s => { const u = sideV(B.uarmD, s), f = sideV(B.farmD, s), h = u.clone().cross(f).normalize(), hx = sideV(B.handX, s), hy = sideV(B.handY, s), hz = sideV(B.handZ, s);
      return { s, L: s > 0 ? 'L' : 'R', u, f, qu: basis(u, h).invert(), qf: basis(f, h).invert(), qh: basis(hy, hy.clone().cross(hz)).invert(), hx, hy, sho: piv['uarm' + (s > 0 ? 'L' : 'R')].clone().sub(piv['clav' + (s > 0 ? 'L' : 'R')]) }; });
    const legs = [1, -1].map(s => { const u = sideV(B.thighD, s), f = V(0, -1, 0), h = u.clone().cross(f).normalize(); return { s, L: s > 0 ? 'L' : 'R', u, qu: basis(u, h).invert(), qf: basis(f, h).invert() }; });
    // Two bones from a to b; the joint bends towards `pole`. Returns the joint and both directions
    function ik(a, b, l1, l2, pole) {
      const d = b.clone().sub(a), L = clamp(d.length(), Math.abs(l1 - l2) + 0.02, l1 + l2 - 0.002), n = d.normalize(), x = (l1 * l1 - l2 * l2 + L * L) / (2 * L), h = Math.sqrt(Math.max(1e-6, l1 * l1 - x * x));
      const p = pole.clone().addScaledVector(n, -pole.dot(n)).normalize(), j = a.clone().addScaledVector(n, x).addScaledVector(p, h), e = a.clone().addScaledVector(n, L);
      const u = j.clone().sub(a).normalize(), f = e.clone().sub(j).normalize(); return { j, e, u, f, hinge: u.clone().cross(f).normalize() };
    }
    const sp = { air: new Spring(0, 16), tuck: new Spring(0, 13, .85), grab: new Spring(0, 13, .9), spin: new Spring(0, 11), rail: new Spring(0, 11), bal: new Spring(0, 13, .7), balZ: new Spring(0, 13, .7), cut: new Spring(0, 8), pull: new Spring(0, 9), hit: new Spring(0, 12, .45), leg: new Spring(.85, 26, .9),
      az: new Spring(-1.4, 17, .95), trav: new Spring(-1.57, 14), yawP: new Spring(-.4, 10, .9), yawC: new Spring(-.7, 11, .9), look: new Spring(-1.3, 13), lookY: new Spring(0, 9), handL: new Spring(1, 24), handR: new Spring(1, 24), out: new Spring(0, 9), pitch: new Spring(0, 24, .8), down: new Spring(0, 6), crouch: new Spring(0, 14), sway: new Spring(0, 7, .5), yank: new Spring(0, 20, .55) };
    let tLast = null, popAt = -9, wasAir = false, held = 1, azU = -1.4, trU = -1.57, airAt = -9;
    const out = { bones: Object.fromEntries(bind.bones.map(b => [b, { p: V(0, 0, 0), q: Q() }])), board: { p: V(0, 0, 0), q: Q() }, handle: { p: V(0, 0, 0), axis: V(1, 0, 0), held: true }, grip: { L: V(0, 0, 0), R: V(0, 0, 0) }, tilt: Q(), info: {} };
    const setB = (n, p, q) => { out.bones[n].p.copy(p); out.bones[n].q.copy(q); };

    /* s: { t, leg, theta, boardPitch, ankle, hOff, arm, F, rope (V, unit, rider space), travel (V), sw (switch), air, z, vz, spinRate (rad/s, + = left), popped (t of the last pop),
     *      grab: {type, reach}, onRail, slide, bal, charge, cut (lean, rad, + = right), boardRoll (edge of the board against the body, rad, + = right), attached } */
    function update(s) {
      let dt = tLast === null || s.t < tLast ? null : Math.min(.1, s.t - tLast); const snap = dt === null; if (snap) dt = 0; tLast = s.t;
      const go = (k, t) => { if (snap) sp[k].set(t); return sp[k].to(t, dt); };
      const dir = s.sw ? 1 : -1;                                             // the side he travels towards
      // --- what is he doing -------------------------------------------------
      if (s.air && !wasAir) { airAt = s.t; } if (!s.air && wasAir && !snap) sp.hit.v += clamp(-s.vz, 0, 7) * 1.5; wasAir = s.air;
      const inAir = s.air && s.attached, tAir = s.t - airAt, left = inAir ? (s.vz + Math.sqrt(Math.max(0, s.vz * s.vz + 19.6 * Math.max(0, s.z)))) / 9.81 : 0;   // time to touchdown
      const air = go('air', inAir ? 1 : 0), land = inAir ? step(.30, .10, left) : 0, spinT = inAir ? clamp(s.spinRate / 6, -1, 1) : 0, spin = go('spin', spinT);
      const gOn = inAir && s.grab.type && s.grab.reach > 0 && s.attached; if (gOn && (snap || sp.grab.x < .05)) held = s.grab.type;            // one grab is let go before the next is taken
      const st = GRAB[held], gx = st.hand * dir, gT = gOn && s.grab.type === held ? step(0, .75, s.grab.reach) : 0, grab = go('grab', gT);   // gx: the grabbing hand, + = left
      const tuck = go('tuck', inAir ? Math.max(.42 * step(.05, .22, tAir), .82 * Math.abs(spinT), gT) * (1 - land) : 0);
      const rail = go('rail', s.onRail && s.attached ? 1 : 0), tl = Math.hypot(s.travel.x, s.travel.z) || 1, right = [-s.travel.z / tl, s.travel.x / tl],   // to the right of the way he is going
        bal = go('bal', s.onRail ? s.bal * right[0] : 0), balZ = go('balZ', s.onRail ? s.bal * right[1] : 0), wobble = Math.min(1, Math.hypot(bal, balZ)), down = go('down', s.attached ? 0 : 1);
      const cut = go('cut', inAir || s.onRail ? 0 : clamp(s.cut / .75, -1, 1) * -dir), pull = go('pull', clamp(s.F / 900, 0, 1)), yank = go('yank', inAir ? 0 : clamp((s.F - 950) / 900, 0, 1)),   // yank: the rope snaps tight or pulls beyond what the arms take
        hit = go('hit', 0), charge = go('crouch', s.charge || 0);
      const breathe = Math.sin(s.t * 2.1) * .006 + Math.sin(s.t * 5.3 + 1) * .004;
      // cut: + = leaning back over the heels, − = over the toes (riding switch the same lean is the other edge)
      // --- legs and board ---------------------------------------------------
      const legNow = go('leg', s.leg + (s.attached ? 0 : -.1));
      const lv = mixN(legNow, mixN(.60, mixN(.50, st.lv, grab), Math.max(grab, .55 * Math.abs(spin))), tuck), lift = Math.max(0, (legNow - lv)) * air;     // knees up: the board comes to the body, the body keeps its path
      const pop = s.t - s.popped, ollie = inAir && pop < .55 ? 24 * D * Math.sin(Math.PI * step(0, .34, pop)) * (pop < .34 ? 1 : 0) - 7 * D * Math.sin(Math.PI * clamp((pop - .30) / .25, 0, 1)) : 0;
      const tilt = go('pitch', s.boardPitch * (1 - air) + ollie);            // nose up, in the direction of travel
      const bone = grab * st.bone * D * dir;                                 // the grabbed end comes up to the hand, the other leg is pushed out
      const bq = rot(Z, dir * tilt + bone).multiply(rot(X, dir * (s.boardRoll || 0) + grab * st.roll)).multiply(rot(UP, grab * gx * st.turn - spin * .10));
      out.board.q.copy(bq); out.board.p.set(-gx * .07 * grab * Math.abs(st.out[0]), lift, st.bz * grab + .02 * tuck);
      const foot = [1, -1].map(k => V(k * STANCE, ANKLE, 0).applyQuaternion(bq).add(out.board.p)), duck = [1, -1].map(k => bq.clone().multiply(rot(Z, k * .085)).multiply(rot(UP, k * 15 * D)));
      // --- hips --------------------------------------------------------------
      const squat = clamp((.96 - lv) / .46, 0, 1.1), back = Math.max(0, cut), toes = Math.max(0, -cut);
      const hip = V(-dir * legNow * Math.sin(s.theta) * (1 - .4 * air), legNow * Math.cos(s.theta) + .03 + breathe * (1 - air), -(.015 + .235 * squat * (1 - .35 * air)) - .05 * pull * (1 - air) + .07 * toes - .02 * back);
      hip.z += st.hz * grab; hip.x += gx * .05 * grab + .05 * bal * rail; hip.y -= .03 * Math.max(0, hit) + .02 * charge;
      // --- where the rope is, seen from him; unwrapped so a spin carries the handle round his back ----------------------------------
      const azN = Math.atan2(s.rope.x, s.rope.z), trN = Math.atan2(s.travel.x, s.travel.z); if (snap) { azU = azN; trU = trN; } azU += wrap(azN - azU); trU += wrap(trN - trU);
      if (Math.abs(azU) > 2 * Math.PI && !inAir) { const k = Math.round(azU / (2 * Math.PI)) * 2 * Math.PI; azU -= k; sp.az.x -= k; } if (Math.abs(trU) > 2 * Math.PI && !inAir) { const k = Math.round(trU / (2 * Math.PI)) * 2 * Math.PI; trU -= k; sp.trav.x -= k; }
      const az = go('az', azU), tr = go('trav', trU), azW = wrap(az), trW = wrap(tr), behind = step(110 * D, 160 * D, Math.abs(azW)), side = step(80 * D, 125 * D, Math.abs(azW));
      // --- trunk -------------------------------------------------------------
      const face = clamp(trW, -1.75, 1.75), lead = spin * 30 * D;            // in a spin the shoulders lead and the hips follow
      const yawP = go('yawP', (face * .27) * (1 - .55 * tuck) * (1 - .5 * Math.abs(spinT)) - gx * .4 * st.yaw * gT), yawC = go('yawC', clamp(mixN(clamp(azW, -1.5, 1.5) * (.54 + .14 * pull * (1 - air)), face * .45, .35 + .3 * rail) * (1 - behind) * (1 - .45 * Math.abs(spinT)), -.95, .95) * (1 - .8 * gT) + lead - gx * st.yaw * gT);
      const tiltP = .10 + .42 * squat - .12 * back + .12 * tuck, flex = clamp(.16 + .62 * squat - .22 * back - .10 * toes + .55 * charge * .4 + .28 * Math.max(-.6, hit) + .20 * tuck + st.flex * grab + .26 * yank - .10 * land + .30 * balZ * rail, -.1 - .25 * grab, 1.5);
      const sideLean = -gx * st.side * grab + .30 * bal * rail - spin * .10 + dir * (.10 * pull - .05) * (1 - air) * (1 - rail) + .24 * yank * s.rope.x;   // + = towards his left
      const qP = rot(UP, yawP).multiply(rot(X, tiltP)).multiply(rot(Z, .35 * sideLean * -1));
      const qC = rot(Z, -sideLean).multiply(rot(UP, yawC)).multiply(rot(X, flex));
      const body = () => {
        const pp = hip.clone().add(piv.pelvis.clone().sub(V(0, .985, 0)).applyQuaternion(qP)), qB = qP.clone().slerp(qC, .5), pb = pp.clone().add(piv.belly.clone().sub(piv.pelvis).applyQuaternion(qP)), pc = pb.clone().add(piv.chest.clone().sub(piv.belly).applyQuaternion(qB));
        setB('pelvis', pp, qP); setB('belly', pb, qB); setB('chest', pc, qC); return pc;
      };
      // keep both feet in the bindings: pull the hips within reach of the longer leg, and never fold a knee completely
      const hipJ = k => V(k * HIPX, 0, 0).applyQuaternion(qP).add(hip);
      for (let n = 0; n < 4; n++) for (let i = 0; i < 2; i++) { const a = hipJ(i ? -1 : 1), d = foot[i].clone().sub(a), L = d.length(), hi = LEN.thigh + LEN.shin - .012, lo = .335; if (L > hi) hip.addScaledVector(d, 1 - hi / L); else if (L < lo) hip.addScaledVector(d, -(lo / L - 1) * .8); }
      let pc = body();
      // --- handle ------------------------------------------------------------
      const waist = hip.clone().add(V(0, .115, 0).applyQuaternion(qP)), hd = V(Math.sin(az), 0, Math.cos(az)), inX = .215, inZ = mixN(.185, .165, behind), r0 = 1 / Math.hypot(hd.x / inX, hd.z / inZ);
      const reachOut = (.14 + .22 * pull + .16 * yank + .34 * clamp(s.arm || 0, 0, .5)) * (1 - behind) * (1 - .75 * Math.max(tuck, Math.abs(spin))) * (1 - .45 * charge) + .10 * back;
      const H = waist.clone().addScaledVector(hd, r0 + .045 + reachOut); H.y += (s.hOff || 0) * .7 + s.rope.y * .10 * (1 - behind) - .03 * charge + .02 * behind;
      // which hand holds it: right hand from behind his back round the right side to just past the front, left hand mirrored
      const azC = Math.abs(azW) > 2.3 ? azW : wrap(azW - yawC); let wantR = step(90 * D, 66 * D, azC), wantL = step(-90 * D, -66 * D, azC); if (Math.abs(azW) > 169 * D) wantR = wantL = 1;
      if (rail > .3 && Math.abs(azW) < 150 * D) { wantL = azW > 0 ? 1 : 0; wantR = 1 - wantL; }   // one hand on rails, the other balances
      if (gT > 0) { if (gx > 0) { wantL = 0; wantR = 1; } else { wantR = 0; wantL = 1; } }
      if (!s.attached) wantL = wantR = 0;
      sp.handL.w = sp.handR.w = mixN(13, 24, Math.max(Math.abs(spin), gT)); const onL = go('handL', wantL), onR = go('handR', wantR), free = go('out', rail);
      if (grab > .02) { const lim = -gx * 8 * D, azG = gx > 0 ? Math.min(azW, lim + .35) : Math.max(azW, lim - .35), hg = V(Math.sin(azG), 0, Math.cos(azG)), Hg = waist.clone().addScaledVector(hg, 1 / Math.hypot(hg.x / inX, hg.z / inZ) + .09); Hg.y += .05; H.lerp(Hg, grab * (1 - behind)); }
      for (const S of [1, -1]) { const on = S > 0 ? onL : onR, root = V(S * .178, 1.475, 0).sub(piv.chest).applyQuaternion(qC).add(pc), d = root.distanceTo(H), max = .60, min = .36; if (d > max) H.lerp(root, (1 - max / d) * step(.3, .9, on)); else if (d < min) H.addScaledVector(hd, (min - d) * 1.2 * on).addScaledVector(UP, -(min - d) * .6 * on); }   // within reach of his arms, and not up under the shoulder
      const axis = V(hd.z, 0, -hd.x).addScaledVector(UP, .18 * (onL - onR)).normalize();
      out.handle.p.copy(H); out.handle.axis.copy(axis); out.handle.held = s.attached;
      // --- arms --------------------------------------------------------------
      const gripPt = V(st.at[0] * dir, st.at[1], st.at[2]).applyQuaternion(bq).add(out.board.p); out.info.gripPt = gripPt; out.info.grab = grab;
      const boardUp = UP.clone().applyQuaternion(bq);
      // The elbow swings round the line shoulder–hand towards where it should point, and never flips
      function elbow(A, a, b, want) {
        const inv = qC.clone().invert(), n = b.clone().sub(a).normalize(), flat = v => v.addScaledVector(n, -v.dot(n)), w = flat(want.clone().normalize()), sure = w.length(); if (sure > 1e-3) w.divideScalar(sure);
        if (!A.pole || snap) { A.pole = w.clone().applyQuaternion(inv); A.dir = n.clone().applyQuaternion(inv); }
        const c = A.pole.clone().applyQuaternion(qC).applyQuaternion(Q().setFromUnitVectors(A.dir.clone().applyQuaternion(qC), n)); flat(c).normalize(); A.dir.copy(n).applyQuaternion(inv);
        const ang = Math.atan2(c.clone().cross(w).dot(n), c.dot(w)), turn = clamp(ang * (1 - Math.exp(-16 * dt)), -9 * dt, 9 * dt) * step(0, .35, sure); c.applyAxisAngle(n, turn); A.pole.copy(c).applyQuaternion(inv); return c;
      }
      function arm(A, w, both) {                                                   // w: how much this hand is on the handle
        const S = A.s, other = 1 - w, isGrab = grab > .01 && Math.sign(gx) === S;
        const chestPt = (x, y, z) => V(x, y, z).sub(piv.chest).applyQuaternion(qC).add(pc);
        // free hand: relaxed by the ribs; out to the side on a rail; up and out while falling; tucked across the chest in a spin
        const sway = Math.sin(s.t * 3.1 + S) * .02, relaxed = chestPt(S * .27, 1.10 + sway, .20), high = clamp(.35 + .5 * wobble - S * bal * 1.2, .05, 1), wide = chestPt(S * (.56 - .10 * high), 1.20 + .36 * high + sway, .10), inn = chestPt(S * .10, 1.27, .20), fallP = chestPt(S * .48, 1.52 + .12 * Math.sin(s.t * 6 + S * 1.4), .16 + .10 * Math.cos(s.t * 5 + S));
        const f = relaxed.lerp(wide, Math.max(free, .55 * air * (1 - Math.abs(spin)) * (1 - tuck * .5))).lerp(inn, Math.min(1, Math.abs(spin) * 1.2) * (1 - free)).lerp(fallP, down);
        const poleF = V(S * .55, -.75, -.45).applyQuaternion(qC).add(V(0, -.35, 0));
        // hand on the bar: fingers round it, palm down and towards him
        const bar = H.clone().addScaledVector(axis, S * mixN(.015, .085, both) * clamp(axis.dot(X.clone().applyQuaternion(qC)) / .3, -1, 1) * (1 - .6 * behind)), root = chestPt(S * .178, 1.475, 0), toBar = bar.clone().sub(root).normalize();
        let hy = toBar.clone().addScaledVector(axis, -toBar.dot(axis)).normalize(), hz = axis.clone().cross(hy).normalize(); if (hz.dot(V(-hd.x * .5, -1, -hd.z * .5)) < 0) hz.negate(); if (behind > .5 && hz.dot(hd) > 0 && Math.abs(hz.y) < .7) hz.negate();
        const qBar = basis(hy, hy.clone().cross(hz)).multiply(A.qh); if (A.qb && !snap && w > .03) qBar.copy(A.qb.slerp(qBar, 1 - Math.exp(-24 * dt))); else A.qb = qBar.clone();   // the grip turns, it does not flip
        const wBar = bar.clone().sub(V(0, .096, .024).set(A.hy.x * .096 + sideV(B.handZ, S).x * .024, A.hy.y * .096 + sideV(B.handZ, S).y * .024, A.hy.z * .096 + sideV(B.handZ, S).z * .024).applyQuaternion(qBar));
        let tgt = f.clone().lerp(wBar, w), pole = poleF.clone().lerp(V(S * .60, -.45 + .55 * side, -.30).applyQuaternion(qC).add(V(0, -.75 * (1 - side), 0)), w), curl = mixN(.35, 1, w), qH = null, kH = w;
        if (w > .01) qH = qBar;
        if (isGrab) {                                                        // hand over the edge at the end of the board, fingers under it
          const y = gripPt.clone().sub(root).normalize().addScaledVector(boardUp, -.35).normalize(), inwards = V(-st.out[0] * dir, 0, -st.out[1]).applyQuaternion(bq), z = inwards.addScaledVector(y, -inwards.dot(y)).normalize(), qg = basis(y, y.clone().cross(z)).multiply(A.qh), wr = gripPt.clone().sub(A.hy.clone().multiplyScalar(.090).add(sideV(B.handZ, S).multiplyScalar(.012)).applyQuaternion(qg));
          tgt.lerp(wr, grab); pole.lerp(V(S * 1, .15, -.35), grab); qH = qH ? qH.clone().slerp(qg, grab) : qg; kH = Math.max(kH, grab); curl = mixN(curl, .85, grab);
        }
        // shoulder girdle follows the arm a little, then the arm itself
        const cp = pc.clone().add(piv['clav' + A.L].clone().sub(piv.chest).applyQuaternion(qC)); let q0 = qC, S0 = cp.clone().add(A.sho.clone().applyQuaternion(qC)), pl = elbow(A, S0, tgt, pole), k = ik(S0, tgt, LEN.uarm, LEN.farm, pl);
        q0 = qC.clone().slerp(Q().setFromUnitVectors(A.u.clone().applyQuaternion(qC), k.u).multiply(qC), .20); S0 = cp.clone().add(A.sho.clone().applyQuaternion(q0)); k = ik(S0, tgt, LEN.uarm, LEN.farm, pl);
        const qu = basis(k.u, k.hinge).multiply(A.qu), qf = basis(k.f, k.hinge).multiply(A.qf), swing = Q().setFromUnitVectors(A.u.clone().applyQuaternion(q0), k.u).multiply(q0);
        const rest = qf.clone(), qh = qH ? rest.slerp(qH, kH) : rest;
        // half of the hand's roll is taken by the forearm
        const rel = qf.clone().invert().multiply(qh), ax = A.f, pr = V(rel.x, rel.y, rel.z).dot(ax), tw = Q().set(ax.x * pr, ax.y * pr, ax.z * pr, rel.w).normalize(), qt = qf.clone().multiply(Q().slerp(tw, .5));
        setB('clav' + A.L, cp, q0); setB('shoH' + A.L, S0, q0.clone().slerp(swing, .5)); setB('uarm' + A.L, S0, qu); setB('elbH' + A.L, k.j, qu.clone().slerp(qf, .5)); setB('farm' + A.L, k.j, qf);
        setB('farmT' + A.L, k.j.clone().add(piv['farmT' + A.L].clone().sub(piv['farm' + A.L]).applyQuaternion(qf)), qt); setB('hand' + A.L, k.e, qh);
        // fingers: open (0) … round the bar (1)
        const c1 = (mixN(10, 78, curl) - 32) * D * S, c2 = (mixN(14, 92, curl) - 32) * D * S, hx = A.hx, off = n => piv[n + A.L].clone().sub(piv['hand' + A.L]).applyQuaternion(qh);
        const pf = k.e.clone().add(off('finP')), qp = qh.clone().multiply(rot(hx, c1)), pm = pf.clone().add(piv['finM' + A.L].clone().sub(piv['finP' + A.L]).applyQuaternion(qp)); setB('finP' + A.L, pf, qp); setB('finM' + A.L, pm, qp.clone().multiply(rot(hx, c2))); setB('thumb' + A.L, k.e.clone().add(off('thumb')), qh.clone().multiply(rot(hx, mixN(-4, 34, curl) * D * S)));
        return { miss: tgt.distanceTo(k.e), wrist: k.e, tgt };
      }
      // the grabbing shoulder drops until the hand really reaches the board
      if (grab > .02) for (let n = 0; n < 5; n++) { const S = Math.sign(gx), root = V(S * .178, 1.475, 0).sub(piv.chest).applyQuaternion(qC).add(pc), gap = root.distanceTo(gripPt) - (LEN.uarm + LEN.farm + .075); if (gap < 0) break; const e = clamp(gap * 1.5, 0, .25) * grab; qC.premultiply(rot(Z, -S * e * (st.out[1] < 0 ? 1.1 : .8))).multiply(rot(X, e * (st.out[1] < 0 ? -.15 : .7))); pc = body(); }
      const aL = arm(arms[0], onL, onR), aR = arm(arms[1], onR, onL); out.info.missL = aL.miss; out.info.missR = aR.miss; out.info.onL = onL; out.info.onR = onR; out.info.az = azW;
      // --- legs --------------------------------------------------------------
      legs.forEach((G, i) => {
        const a = hipJ(G.s), pole = V(G.s * (.30 + .25 * tuck), .12, 1).applyQuaternion(rot(UP, .3 * yawP)), k = ik(a, foot[i], LEN.thigh, LEN.shin, pole), qu = basis(k.u, k.hinge).multiply(G.qu), qf = basis(k.f, k.hinge).multiply(G.qf);
        const swing = Q().setFromUnitVectors(G.u.clone().applyQuaternion(qP), k.u).multiply(qP); setB('hipH' + G.L, a, qP.clone().slerp(swing, .5)); setB('thigh' + G.L, a, qu); setB('kneeH' + G.L, k.j, qu.clone().slerp(qf, .5)); setB('shin' + G.L, k.j, qf); setB('foot' + G.L, foot[i], duck[i]);
        out.info['knee' + G.L] = Math.acos(clamp(k.u.dot(k.f), -1, 1)) / D; out.info['foot' + G.L] = k.e.distanceTo(foot[i]);
      });
      // --- head: eyes on the landing; in a spin the head turns first and waits for the body ---------------------------------------
      let want = trW; if (Math.abs(spinT) > .25) { const rel = wrap(trW - yawC); want = yawC + (Math.abs(rel) < 78 * D ? rel : 72 * D * Math.sign(spinT)); } else want = yawC + clamp(wrap(trW - yawC), -80 * D, 80 * D);
      const yawH = go('look', mixN(want, yawC + clamp(gx * .5, -.5, .5), .35 * gT) * (1 - .5 * down)), nod = go('lookY', -.05 + .14 * (1 - air) * squat + (inAir ? .34 * step(.75, .25, left) : 0) + .25 * gT - .25 * down);
      const qH = rot(Z, -sideLean * .25).multiply(rot(UP, yawH)).multiply(rot(X, nod)), qN = qC.clone().slerp(qH, .5), pn = pc.clone().add(piv.neck.clone().sub(piv.chest).applyQuaternion(qC)), ph = pn.clone().add(piv.head.clone().sub(piv.neck).applyQuaternion(qN)); setB('neck', pn, qN); setB('head', ph, qH);
      // the whole rider goes slightly off axis in a spin
      out.tilt.copy(rot(X, .16 * Math.abs(spin) * air)).multiply(rot(Z, .12 * spin * air)); out.pivot = hip; out.info.lift = lift; out.info.spin = spin; out.info.tuck = tuck; out.info.hip = hip;
      return out;
    }
    return { update, out, reset: () => { tLast = null; } };
  }

  /* ---------- Model ---------- */
  function createRider(THREE, data, images) {
    const d = parse(data), pose = createRiderPose(THREE, d.H), g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(d.pos, 3)); g.setAttribute('normal', new THREE.BufferAttribute(d.nor, 3, true)); g.setAttribute('uv', new THREE.BufferAttribute(d.uv, 2, true));
    g.setAttribute('skinIndex', new THREE.BufferAttribute(d.skin, 4)); g.setAttribute('skinWeight', new THREE.BufferAttribute(d.weight, 4, true)); g.setIndex(new THREE.BufferAttribute(d.index, 1));
    const load = (u, srgb) => { const t = new THREE.TextureLoader().load(u); t.flipY = false; t.anisotropy = 8; if (srgb) t.encoding = THREE.sRGBEncoding; return t; };
    const mat = new THREE.MeshStandardMaterial({ map: load(images.color, true), normalMap: load(images.normal), roughnessMap: load(images.rough), roughness: 1, metalness: 0 });
    const root = new THREE.Group(), mesh = new THREE.SkinnedMesh(g, mat); root.name = 'Rider'; mesh.frustumCulled = false;
    const bones = d.H.bones.map(n => { const b = new THREE.Bone(); b.name = n; root.add(b); return b; });
    root.add(mesh); mesh.bind(new THREE.Skeleton(bones, d.H.pivot.map(p => new THREE.Matrix4().makeTranslation(-p[0], -p[1], -p[2]))), new THREE.Matrix4());
    return { root, mesh, bones, pose, apply() { d.H.bones.forEach((n, i) => { const b = pose.out.bones[n]; bones[i].position.copy(b.p); bones[i].quaternion.copy(b.q); }); } };
  }
  return { createRider, createRiderPose, parse, LEN, GRAB };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = CCP_RIDER;
