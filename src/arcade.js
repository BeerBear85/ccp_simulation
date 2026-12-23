/* Arcade game layer: score, combos, a run of one or more laps, and the on-screen display.
 * The riding itself (steering, jump, balance, sliding off a rail) is the arcade mode of physics.js; this file only reads
 * sim.events and sim state, so createArcadeGame runs headless in Node (tests/arcade.test.js).
 * All points are game tuning. */
const CCP_ARCADE = (() => {
  'use strict';
  const SCORE = {
    ollie: 100, air: 300, perMetre: 60,                                  // jump off the water / off a kicker or rail end, + height
    spin: { 180: 250, 360: 700, 540: 1500, 720: 2600 }, switchLanding: 50,
    grab: { 'Nose grab': 250, 'Tail grab': 250, Indy: 200, Melon: 250, Mute: 300, Stalefish: 350, Method: 400 },   // the behind-the-back ones pay more
    rail: 150, railPerSecond: 200, slide: 250, slidePerSecond: 250, ollieOn: 200, toTheEnd: 200,
    sketchy: 0.5,                                                        // share of a trick's points when landed crooked
    bankAfter: 0.8,                                                      // s on the water before the combo is banked: jump again sooner to keep it going
  };
  const GRAB_NAMES = { 1: 'Nose', '-1': 'Tail', 2: 'Indy', 3: 'Melon', 4: 'Mute', 5: 'Stalefish', 6: 'Method' };
  const RUN = { respawnAfter: 1.5, afterLap: 32, maxLaps: 10 };          // s, m past the start line after the last lap (12 until 23 Dec 2026)
  // Warning before a wheel: from `from` m before it, when he is heading for more than `wide` m outside the cable there
  // (more than `far`: he must also cut back, and is told from `early` m when he already is that far out)
  // Less than `inside` m outside the cable at the wheel he holds worse and worse (LINE_OK in physics.js); about 5–11 m outside is the right way round
  const CORNER = { from: 18, early: 32, wide: 6, far: 10, inside: 5, outBy: 10 };
  const kmh = v => Math.round(v * 3.6);

  /* Trick stick: x to the right, y forward (both −1 … 1), seen from behind the rider. The hand goes where the stick points: forward = nose,
   * back = tail, sideways = the edge on that side. He is goofy, so the toe edge is on the left, or on the right when he rides switch.
   * Returns a grab number (GRABS in physics.js), or 0 inside the dead zone. `now` is the grab held already: it is kept near a border. */
  const STICK = { dead: 0.38, keep: 9, sectors: [[2, -62, 22], [4, 22, 62], [1, 62, 118], [6, 118, 157], [3, 157, 197], [5, 197, 242], [-1, 242, 298]] };   // grab, from°, to°: 0 = toes, 90 = nose, 180 = heels, 270 = tail
  function grabFor(x, y, sw, now = 0) {
    if (Math.hypot(x, y) < STICK.dead) return 0;
    const a = Math.atan2(y, sw ? x : -x) * 180 / Math.PI, inside = ([, lo, hi], m) => { const c = (lo + hi) / 2, d = ((a - c) % 360 + 540) % 360 - 180; return Math.abs(d) <= (hi - lo) / 2 + m; };
    const kept = STICK.sectors.find(s => s[0] === now); if (kept && inside(kept, STICK.keep)) return now;
    return (STICK.sectors.find(s => inside(s, 0)) || STICK.sectors[0])[0];
  }

  function createArcadeGame(sim, opts = {}) {
    const game = { score: 0, combo: null, state: 'ride', falls: 0, handle: 0, rails: { hit: 0, made: 0, slow: 0, balance: 0 }, best: null, tricks: 0, progress: 0, laps: 1, lap: 1,
      onMessage: opts.onMessage || (() => {}), onEnd: opts.onEnd || (() => {}) };
    let tFall = null, tWater = 0;
    const say = (kind, title, sub = '') => game.onMessage({ kind, title, sub, t: sim.t });
    game.reset = () => {
      Object.assign(game, { score: 0, combo: null, state: 'ride', falls: 0, handle: 0, rails: { hit: 0, made: 0, slow: 0, balance: 0 }, best: null, tricks: 0, progress: 0, lap: 1 });
      tFall = null; tWater = 0; sim.events.length = 0;
    };
    function add(name, points) {
      if (!game.combo) game.combo = { items: [], base: 0 };
      const p = Math.round(points / 10) * 10; game.combo.items.push({ name, points: p }); game.combo.base += p; game.tricks++; tWater = 0;
      return p;
    }
    const comboTotal = () => game.combo ? game.combo.base * game.combo.items.length : 0;
    game.comboTotal = comboTotal;
    function bank() {
      const c = game.combo; if (!c) return; const total = comboTotal(); game.combo = null; game.score += total;
      const names = c.items.map(i => i.name).join(' + ');
      if (!game.best || total > game.best.total) game.best = { total, names };
      if (c.items.length > 1) say('bank', `+${total.toLocaleString('en')}`, `${c.items.length}× combo`);
    }
    function drop() { const lost = comboTotal(); game.combo = null; return lost; }

    const on = {
      railOn(e) { game.rails.hit++; },
      land(e) {
        const ob = sim.obs.find(o => o.name === e.from), fromAir = !!ob && ['kicker', 'wedge', 'bump'].includes(ob.type), jump = e.popped || fromAir;
        if (e.dur < 0.3 || (!jump && !e.deg && !e.grabs.length)) return;                  // chop and small bumps are no tricks
        let pts = (fromAir ? SCORE.air : SCORE.ollie) + SCORE.perMetre * Math.max(0, e.h), parts = [];
        if (e.deg) { pts += SCORE.spin[Math.min(720, e.deg)] || 0; parts.push(String(e.deg)); }
        for (const g of e.grabs) { pts += SCORE.grab[g] || 0; parts.push(g); }
        if (e.onFeature && !e.deg && !e.grabs.length) return;                             // the ollie onto a rail is paid by the rail
        const name = parts.join(' ') || (fromAir ? 'Big air' : ob ? 'Ollie out' : 'Ollie');
        if (!e.clean) pts *= SCORE.sketchy;
        const p = add(name, pts); say(e.clean ? 'trick' : 'sketchy', name, e.clean ? `+${p}` : `+${p} · sketchy landing`);
      },
      railOff(e) {
        const slid = e.slideT > 0.3, name = slid ? 'Boardslide' : '50-50';
        if (e.result === 'slip') {
          const lost = drop();
          if (e.slow) { game.rails.slow++; say('slow', 'Too slow', `You hit it at ${kmh(e.vIn)} km/h. It needs ${kmh(e.need)}. Cut late and hard to build speed.`); }
          else { game.rails.balance++; say('slip', 'Lost your balance', lost ? `−${lost.toLocaleString('en')} combo` : 'Tap ◀ ▶ against the tilt'); }
          return;
        }
        if (e.dur < 0.25) return;
        const made = e.result === 'end' || e.result === 'jump'; if (made) game.rails.made++;
        const p = add(name, SCORE.rail + SCORE.railPerSecond * e.dur + (slid ? SCORE.slide + SCORE.slidePerSecond * e.slideT : 0) + (e.popped ? SCORE.ollieOn : 0) + (made ? SCORE.toTheEnd : 0));
        say('trick', (e.popped ? 'Ollie to ' : '') + name, `+${p}`);
      },
      fall(e) {
        const lost = drop(), pulled = ['grip', 'lean', 'sink'].includes(e.kind), wheel = pulled && e.corner < 12 && e.corner > -24; game.falls++; tFall = sim.t; if (pulled) game.handle++;
        say(pulled ? 'pulled' : 'fall', e.kind === 'grip' ? 'Lost the handle' : e.kind === 'lean' ? 'Pulled over' : e.kind === 'sink' ? 'Sank' : 'Wipeout',
          (pulled ? e.kind === 'sink' ? 'Too far inside: the rope went slack and you lost all your speed. Go out ▶ before the wheel.' : e.inside ? 'Too far inside: the rope went slack, you lost speed, and it snapped tight. Go out ▶ before the wheel.' : e.snapped ? 'The rope was slack, then it snapped tight. Do not cut out on a slack rope.' : wheel ? 'You were too far out in the corner. Let go of ▶ before the wheel.' : 'The rope pulled too hard. Ease off before the grip runs out.' : e.why) + (lost ? ` · −${lost.toLocaleString('en')}` : ''));
      },
    };
    // Call after every sim.step() (or a few steps); dt = simulated seconds since the last call
    game.tick = dt => {
      if (game.state !== 'ride') return;
      while (sim.events.length) { const e = sim.events.shift(); if (on[e.type]) on[e.type](e); }
      if (tFall !== null && sim.t - tFall > RUN.respawnAfter) { sim.respawn(); sim.events.length = 0; tFall = null; tWater = 0; }
      const riding = sim.line.attached && !sim.jump && !sim._onRail && !sim._railS;
      if (game.combo) { tWater = riding ? tWater + dt : 0; if (tWater > SCORE.bankAfter) { bank(); tWater = 0; } }
      const L = sim.path.length, end = game.laps * L + RUN.afterLap; game.progress = Math.min(1, sim.carrier.s / end); game.lap = Math.min(game.laps, Math.floor(Math.max(0, sim.carrier.s) / L) + 1);
      if (sim.carrier.s > end && !game.combo && riding) { game.state = 'over'; game.onEnd(game); }
    };
    // What to do about the line right now: '' or a short instruction. The wheels all turn left, so the outside is to the right.
    game.lineHint = () => {
      if (!sim.arcade || !sim.line.attached || sim.jump || sim._onRail) return '';
      const C = sim.carrier, R = sim.rider, d = sim.cornerDist(), side = (R.x - C.x) * C.ty - (R.y - C.y) * C.tx;
      if (d > 1 && d < (side > CORNER.far ? CORNER.early : CORNER.from)) {
        const wide = side + (R.vx * C.ty - R.vy * C.tx) * d / sim.cableSpeed;   // m outside the cable, when the carrier is at the wheel
        if (wide > CORNER.wide && sim.steerIn > 0) return 'Corner: let go of ▶';
        if (wide > CORNER.far) return 'Corner: cut back ◀';
      }
      if (d > CORNER.outBy && d < 28) {                                      // closer than outBy it is too late to get out
        const wide = side + (R.vx * C.ty - R.vy * C.tx) * d / sim.cableSpeed;
        if (wide < CORNER.inside) return sim.steerIn < 0 ? 'Corner: let go of ◀' : 'Corner: cut out ▶';
      }
      if (sim.steerIn > 0 && (d <= 1 && d > -20 && sim.line.F < 50 || sim.looseGrip() < 1)) return 'Slack rope: let go of ▶';
      if (sim.looseGrip() < 1 && sim.line.F < 50) return 'Slack rope: it will snap tight!';
      return sim.t > 4 && sim.strain() > sim.arcade.GRIP_WARN ? sim.steerIn ? `Let go of ${sim.steerIn > 0 ? '▶' : '◀'}` : 'Hold on' : '';
    };
    // The feature the rider is heading for: { ob, dist (m to its start), need (m/s, rails only), ok }
    game.next = () => {
      const R = sim.rider, V = Math.hypot(R.vx, R.vy); let best = null;
      if (V < 2 || !sim.line.attached) return null;
      for (const ob of sim.obs) {
        const rx = R.x - ob.x, ry = R.y - ob.y, u = rx * ob.ax + ry * ob.ay, v = -rx * ob.ay + ry * ob.ax, dist = -ob.L / 2 - u;
        if (dist < -0.3 || dist > 48 || Math.abs(v) > 4 + 0.45 * dist || R.vx * ob.ax + R.vy * ob.ay < 0.5 * V) continue;
        const t = Math.max(dist, 4) / V, miss = Math.abs(v + (-R.vx * ob.ay + R.vy * ob.ax) * t), rank = dist + 2.5 * Math.min(miss, 12);   // what he is steering towards wins
        if (!best || rank < best.rank) best = { ob, dist: Math.max(0, dist), rank };
      }
      if (!best) return null;
      best.rail = !['kicker', 'wedge', 'bump'].includes(best.ob.type);
      if (best.rail) { best.need = sim.railNeed(best.ob); best.ok = V >= best.need - 0.3; }
      return best;
    };
    return game;
  }

  /* ---------- Browser part ---------- */
  function setupUI({ view, sim, onRestart, onPause, onMenu }) {
    const $ = id => document.getElementById(id), root = $('arcade');
    const el = Object.fromEntries(['arcScore', 'arcCombo', 'arcLap', 'arcLapNo', 'arcSpeed', 'arcSpeedV', 'arcNext', 'arcNeed', 'arcNeedMark', 'arcFill', 'arcMsg', 'arcBal', 'arcNeedle', 'arcPull', 'arcGrip', 'arcGripFill', 'arcGripText', 'arcStick', 'arcKnob', 'arcStickName', 'arcCard', 'arcCardTitle', 'arcCardBody',
      'arcAgain', 'arcResume', 'arcToMenu', 'arcPause', 'arcTip'].map(k => [k, $(k)]));
    let msgT = 0, best = 0, wasStrained = false, pull = 0;
    const bestKey = () => 'ccpArcadeBest' + (game.laps > 1 ? game.laps : '');   // more laps give more points, so each length has its own best score
    const input = { left: 0, right: 0, jump: 0 };
    const ui = { active: false, input };
    const game = ui.game = createArcadeGame(sim, {
      onMessage(m) {
        el.arcMsg.className = 'arc-msg on ' + m.kind; el.arcMsg.replaceChildren();
        const b = document.createElement('b'); b.textContent = m.title; el.arcMsg.append(b);
        if (m.sub) { const s = document.createElement('span'); s.textContent = m.sub; el.arcMsg.append(s); }
        msgT = performance.now() + (m.kind === 'slow' ? 4200 : m.kind === 'pulled' ? 3400 : m.kind === 'fall' ? 1700 : 1500);
        if (['slow', 'fall', 'slip', 'pulled'].includes(m.kind)) navigator.vibrate?.(60);
      },
      onEnd(g) {
        const record = g.score > best; if (record) { best = g.score; try { localStorage.setItem(bestKey(), String(best)); } catch (e) {} }
        const r = g.rails, rows = [[g.laps > 1 ? `Best, ${g.laps} laps` : 'Best', best.toLocaleString('en')], ['Best combo', g.best ? `${g.best.names} · ${g.best.total.toLocaleString('en')}` : '–'], ['Rails made', `${r.made} of ${r.hit}`], ['Wipeouts', g.falls]];
        const tip = g.handle > r.slow ? `The rope took you ${g.handle} time${g.handle > 1 ? 's' : ''}. Go out a little before each wheel, and let go of ▶ a second before the trolley is there.`
          : r.slow ? `Speed cost you ${r.slow} rail${r.slow > 1 ? 's' : ''}. Cut out late and hard, and hit the rail while you are still fast.`
          : r.balance ? 'Balance: small taps against the tilt, before the needle is far out.' : !r.hit ? 'Next run: aim for a rail. The arrow shows the one ahead.' : 'Jump again within a second of landing to keep a combo going.';
        card(record ? 'New best!' : g.laps > 1 ? `${g.laps} laps done` : 'Lap done', g.score, rows, tip, false);
        onPause(true);
      },
    });
    function card(title, score, rows, tip, paused) {
      el.arcCardTitle.textContent = title; el.arcCardBody.replaceChildren();
      const add = (tag, cls, text) => { const n = document.createElement(tag); n.className = cls; n.textContent = text; el.arcCardBody.append(n); return n; };
      if (score !== null) add('div', 'arc-big', score.toLocaleString('en'));
      if (rows.length) { const dl = document.createElement('dl'); for (const [k, v] of rows) { const dt = document.createElement('dt'), dd = document.createElement('dd'); dt.textContent = k; dd.textContent = v; dl.append(dt, dd); } el.arcCardBody.append(dl); }
      if (tip) add('p', 'arc-cardtip', tip);
      el.arcResume.hidden = !paused; el.arcCard.hidden = false; (paused ? el.arcResume : el.arcAgain).focus({ preventScroll: true });
    }
    ui.setLaps = n => { game.laps = Math.max(1, Math.min(RUN.maxLaps, Math.round(n) || 1)); best = 0; try { best = +localStorage.getItem(bestKey()) || 0; } catch (e) {} };
    ui.setLaps(1);
    ui.paused = () => !el.arcCard.hidden;
    ui.pause = () => { if (ui.paused()) return; card('Paused', null, [], matchMedia('(pointer: coarse)').matches ? 'Water: ◀ ▶ cut across. Air: ◀ ▶ spin, stick grabs: forward nose, back tail, sideways the edge on that side. Rail: ◀ ▶ balance, stick sideways for a boardslide.'
      : '← → cut, spin and balance · Space hold and release to jump · W nose, S tail, Z indy, X melon, C mute, V stalefish, B method · on a rail: boardslide · R restart', true); onPause(true); };
    ui.resume = () => { el.arcCard.hidden = true; onPause(false); view.focus?.({ preventScroll: true }); };
    ui.restart = () => { el.arcCard.hidden = true; onRestart(); game.reset(); clearInput(); msgT = 0; onPause(false); view.focus?.({ preventScroll: true }); };
    el.arcPause.onclick = () => ui.paused() ? ui.resume() : ui.pause();
    el.arcResume.onclick = ui.resume; el.arcAgain.onclick = ui.restart; el.arcToMenu.onclick = () => { el.arcCard.hidden = true; onMenu(); };

    /* Input: keyboard, touch and gamepad write to the same few fields */
    function clearInput() { input.left = input.right = input.jump = 0; sim.steerIn = 0; sim.jumpIn = false; sim.spinIn = 0; sim.grabIn = 0; stick.up(); for (const b of root.querySelectorAll('.held')) b.classList.remove('held'); }
    ui.clearInput = clearInput;
    const trick = (grab, down) => { if (down && sim._onRail) { sim.toggleSlide(grab === -1 ? -1 : 1); return; } sim.grabIn = down ? grab : 0; };
    // Stick (touch, or the right stick of a gamepad). Air: hold = grab. Rail: a flick to the side = boardslide that way, any other flick = straight again
    const stick = {
      on: false, grab: 0, used: false,                                       // used: this push went to a rail; back to the middle first
      move(x, y) {
        const r = Math.hypot(x, y), k = r > 1 ? 1 / r : 1; stick.on = true; el.arcKnob.style.transform = `translate(${(x * k * 90).toFixed(0)}%, ${(-y * k * 90).toFixed(0)}%)`;
        if (r < STICK.dead) { stick.grab = 0; stick.used = false; sim.grabIn = 0; return; }
        if (sim._onRail) { if (!stick.used) { const side = Math.abs(x) > Math.abs(y) ? -Math.sign(x) : 0; if (sim._slide ? side !== sim._slide : side) sim.toggleSlide(side); } stick.used = true; stick.grab = 0; sim.grabIn = 0; return; }
        if (stick.used) return;
        const g = grabFor(x, y, sim.switchStance, stick.grab); if (g !== stick.grab) { stick.grab = g; navigator.vibrate?.(12); } sim.grabIn = g;
      },
      up() { if (stick.on) sim.grabIn = 0; stick.on = stick.used = false; stick.grab = 0; el.arcKnob.style.transform = ''; },
    };
    ui.stick = stick;
    const KEYS = { arrowleft: ['left'], a: ['left'], arrowright: ['right'], d: ['right'], ' ': ['jump'], arrowup: ['jump'], w: ['trick', 1], s: ['trick', -1], arrowdown: ['trick', -1], z: ['trick', 2], x: ['trick', 3], c: ['trick', 4], v: ['trick', 5], b: ['trick', 6], q: ['spin', 1], e: ['spin', -1] };
    function act(name, arg, down) {
      if (name === 'trick') trick(arg, down);
      else if (name === 'spin') { if (down && sim._onRail) sim.toggleSlide(arg); sim.spinIn = down ? arg : 0; }
      else input[name] = down ? 1 : 0;
    }
    ui.key = (e, down) => {
      const k = e.key.toLowerCase();
      if (down && (k === 'p' || k === 'escape')) { e.preventDefault(); if (!e.repeat) ui.paused() ? (el.arcResume.hidden ? 0 : ui.resume()) : ui.pause(); return; }
      if (ui.paused()) { if (down && k === 'r') { e.preventDefault(); ui.restart(); } return; }
      if (down && k === 'r') { e.preventDefault(); ui.restart(); return; }
      const a = KEYS[k]; if (!a) return; e.preventDefault(); if (!e.repeat) act(a[0], a[1], down);
    };
    for (const b of root.querySelectorAll('[data-act]')) {
      const [name, arg] = b.dataset.act.split(':'), set = down => { b.classList.toggle('held', down); act(name, +arg || 0, down); };
      b.addEventListener('pointerdown', e => { e.preventDefault(); try { b.setPointerCapture(e.pointerId); } catch (x) {} set(true); });
      for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) b.addEventListener(ev, () => { if (b.classList.contains('held')) set(false); });
      b.addEventListener('contextmenu', e => e.preventDefault());
    }
    { const s = el.arcStick, at = e => { const r = s.getBoundingClientRect(), h = r.width / 2; stick.move((e.clientX - r.left - h) / (0.72 * h), -(e.clientY - r.top - h) / (0.72 * h)); }; let id = null;
      s.addEventListener('pointerdown', e => { e.preventDefault(); if (id !== null) return; id = e.pointerId; try { s.setPointerCapture(id); } catch (x) {} s.classList.add('held'); at(e); });
      s.addEventListener('pointermove', e => { if (e.pointerId === id) at(e); });
      for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) s.addEventListener(ev, e => { if (e.pointerId === id) { id = null; s.classList.remove('held'); stick.up(); } });
      s.addEventListener('contextmenu', e => e.preventDefault()); }
    let padWas = {};
    function gamepad() {
      let p = null; try { p = [...navigator.getGamepads()].find(Boolean); } catch (e) { return 0; } if (!p) return 0;   // blocked in some embedded frames
      const btn = i => !!(p.buttons[i] && p.buttons[i].pressed), edge = (id, down, fn) => { if (down !== !!padWas[id]) { padWas[id] = down; fn(down); } };
      edge('pause', btn(9), d => { if (d) ui.paused() ? ui.resume() : ui.pause(); });
      if (ui.paused()) return 0;
      edge('jump', btn(0), d => act('jump', 0, d)); edge('nose', btn(3), d => trick(1, d)); edge('tail', btn(2), d => trick(-1, d));
      edge('sl', btn(4), d => act('spin', 1, d)); edge('sr', btn(5), d => act('spin', -1, d));
      const gx = p.axes[2] || 0, gy = -(p.axes[3] || 0); if (Math.hypot(gx, gy) > 0.3) { padWas.stick = true; stick.move(gx, gy); } else if (padWas.stick) { padWas.stick = false; stick.up(); }
      const x = (btn(15) ? 1 : 0) - (btn(14) ? 1 : 0) || p.axes[0] || 0; return Math.abs(x) > 0.25 ? x : 0;
    }
    // One thumb has to leave ◀ to reach the stick: a spin that was going when the grab began goes on until the stick is let go
    let spun = { dir: 0, t: -9 }, carry = 0;
    ui.applyInput = () => {
      const g = gamepad(); let steer = Math.max(-1, Math.min(1, input.right - input.left + g));
      if (!sim.jump || !stick.grab) carry = 0;
      if (steer) { spun = { dir: Math.sign(steer), t: sim.t }; carry = 0; }
      else if (sim.jump && stick.grab) { if (!carry && spun.t > sim.jump.t0 && sim.t - spun.t < 0.35) carry = spun.dir; steer = carry; }
      sim.steerIn = steer; sim.jumpIn = !!input.jump;
    };

    /* Per frame: `project` turns a world point above the rider into view pixels */
    const coarse = matchMedia('(pointer: coarse)');
    const set = (node, text) => { if (node.textContent !== text) node.textContent = text; };
    ui.render = project => {
      const c = game.combo, V = Math.hypot(sim.rider.vx, sim.rider.vy) * 3.6, now = performance.now();
      set(el.arcScore, game.score.toLocaleString('en'));
      el.arcCombo.hidden = !c; if (c) set(el.arcCombo, `${c.base.toLocaleString('en')} × ${c.items.length}`);
      el.arcLap.style.setProperty('--p', game.progress.toFixed(4)); el.arcLapNo.hidden = game.laps < 2; if (game.laps > 1) set(el.arcLapNo, `Lap ${game.lap}/${game.laps}`);
      // Speed, and what the next rail needs
      const n = game.next(), S = sim._railS, lo = 15, hi = 50, pct = v => Math.max(0, Math.min(100, (v - lo) / (hi - lo) * 100));
      set(el.arcSpeedV, String(Math.round(V))); el.arcFill.style.width = pct(V) + '%';
      const need = S ? S.need : n && n.rail ? n.need : null, ok = S ? S.vIn >= S.need - 0.3 : n && n.ok;
      el.arcNeedMark.hidden = need === null; if (need !== null) el.arcNeedMark.style.left = pct(need * 3.6) + '%';
      el.arcSpeed.className = 'arc-speed' + (need === null ? '' : ok ? ' ok' : ' slow');
      set(el.arcNext, S ? S.name : n ? `${n.ob.name} · ${n.dist.toFixed(0)} m` : '');
      set(el.arcNeed, need === null ? (n ? 'Kicker: hold jump, release at the lip' : '') : `${ok ? '✓ fast enough' : '✕ too slow'} · needs ${kmh(need)}`);
      // Trick stick: what each direction does now, and what is held
      const rail = sim._onRail, sw = sim.switchStance;
      if (coarse.matches) { const [t, b, l, r] = el.arcStick.querySelectorAll('b'); set(t, rail ? '' : 'NOSE'); set(b, rail ? '' : 'TAIL'); set(l, rail ? 'SLIDE' : sw ? 'MELON' : 'INDY'); set(r, rail ? 'SLIDE' : sw ? 'INDY' : 'MELON');
        set(el.arcStickName, stick.grab ? GRAB_NAMES[stick.grab] : ''); }
      // Balance meter over the rider while on a rail
      const onRail = sim._onRail; el.arcBal.hidden = !onRail;
      if (onRail) {
        const p = project(); el.arcBal.style.transform = `translate(${p.x.toFixed(0)}px, ${p.y.toFixed(0)}px) translate(-50%, -100%)`;
        el.arcNeedle.style.transform = `rotate(${(sim.bal * 62).toFixed(1)}deg)`; el.arcBal.classList.toggle('danger', Math.abs(sim.bal) > 0.6);
        const side = sim._pullN || 0; set(el.arcPull, Math.abs(side) > 0.25 ? (side < 0 ? '◀ rope pulls' : 'rope pulls ▶') : '');
      }
      // Grip: falls to half as the pull nears what he can hold, and drains beyond that. Shown with the warning before a corner, and until it has recovered
      pull += (Math.min(2, sim.strain()) - pull) * 0.35; const warn = sim.arcade ? sim.arcade.GRIP_WARN : 1;
      const hint = ui.paused() ? '' : game.lineHint(), grip = sim.gripLeft() * (1 - 0.5 * Math.max(0, Math.min(1, (pull - warn) / (1 - warn)))), strained = sim.line.attached && !onRail && grip < 0.995;
      el.arcGrip.hidden = !(strained || hint);
      if (!el.arcGrip.hidden) {
        const p = project(); el.arcGrip.style.transform = `translate(${p.x.toFixed(0)}px, ${p.y.toFixed(0)}px) translate(-50%, -100%)`;
        el.arcGripFill.style.width = (grip * 100).toFixed(0) + '%'; el.arcGrip.classList.toggle('danger', grip < 0.6); set(el.arcGripText, hint);
        if (strained && !wasStrained) navigator.vibrate?.(40);
      }
      wasStrained = strained;
      if (msgT && (now > msgT || (onRail && now > msgT - 900))) { msgT = 0; el.arcMsg.classList.remove('on'); }
      el.arcTip.hidden = !(sim.t < 9 && !game.tricks && !ui.paused());
    };
    ui.show = on => { ui.active = on; root.hidden = !on; document.body.classList.toggle('arcade-on', on); if (on) { game.reset(); clearInput(); el.arcCard.hidden = true; el.arcMsg.classList.remove('on'); } };
    addEventListener('blur', () => { if (ui.active) clearInput(); });
    document.addEventListener('visibilitychange', () => { if (document.hidden && ui.active && !ui.paused()) ui.pause(); });
    return ui;
  }
  return { SCORE, RUN, STICK, grabFor, createArcadeGame, setupUI };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = CCP_ARCADE;
