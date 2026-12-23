/* Arcade game layer: score, combos, one-lap run, and the on-screen display.
 * The riding itself (steering, jump, balance, sliding off a rail) is the arcade mode of physics.js; this file only reads
 * sim.events and sim state, so createArcadeGame runs headless in Node (tests/arcade.test.js).
 * All points are game tuning. */
const CCP_ARCADE = (() => {
  'use strict';
  const SCORE = {
    ollie: 100, air: 300, perMetre: 60,                                  // jump off the water / off a kicker or rail end, + height
    spin: { 180: 250, 360: 700, 540: 1500, 720: 2600 }, grab: 250, switchLanding: 50,
    rail: 150, railPerSecond: 200, slide: 250, slidePerSecond: 250, ollieOn: 200, toTheEnd: 200,
    sketchy: 0.5,                                                        // share of a trick's points when landed crooked
    bankAfter: 0.8,                                                      // s on the water before the combo is banked: jump again sooner to keep it going
  };
  const RUN = { respawnAfter: 1.5, afterLap: 12 };                       // s, m past the start line
  const kmh = v => Math.round(v * 3.6);

  function createArcadeGame(sim, opts = {}) {
    const game = { score: 0, combo: null, state: 'ride', falls: 0, rails: { hit: 0, made: 0, slow: 0, balance: 0 }, best: null, tricks: 0, progress: 0,
      onMessage: opts.onMessage || (() => {}), onEnd: opts.onEnd || (() => {}) };
    let tFall = null, tWater = 0;
    const say = (kind, title, sub = '') => game.onMessage({ kind, title, sub, t: sim.t });
    game.reset = () => {
      Object.assign(game, { score: 0, combo: null, state: 'ride', falls: 0, rails: { hit: 0, made: 0, slow: 0, balance: 0 }, best: null, tricks: 0, progress: 0 });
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
        for (const g of e.grabs) { pts += SCORE.grab; parts.push(g); }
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
      fall(e) { const lost = drop(); game.falls++; tFall = sim.t; say('fall', 'Wipeout', e.why + (lost ? ` · −${lost.toLocaleString('en')}` : '')); },
    };
    // Call after every sim.step() (or a few steps); dt = simulated seconds since the last call
    game.tick = dt => {
      if (game.state !== 'ride') return;
      while (sim.events.length) { const e = sim.events.shift(); if (on[e.type]) on[e.type](e); }
      if (tFall !== null && sim.t - tFall > RUN.respawnAfter) { sim.respawn(); sim.events.length = 0; tFall = null; tWater = 0; }
      const riding = sim.line.attached && !sim.jump && !sim._onRail && !sim._railS;
      if (game.combo) { tWater = riding ? tWater + dt : 0; if (tWater > SCORE.bankAfter) { bank(); tWater = 0; } }
      const L = sim.path.length; game.progress = Math.min(1, sim.carrier.s / (L + RUN.afterLap));
      if (sim.carrier.s > L + RUN.afterLap && !game.combo && riding) { game.state = 'over'; game.onEnd(game); }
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
    const el = Object.fromEntries(['arcScore', 'arcCombo', 'arcLap', 'arcSpeed', 'arcSpeedV', 'arcNext', 'arcNeed', 'arcNeedMark', 'arcFill', 'arcMsg', 'arcBal', 'arcNeedle', 'arcPull', 'arcCard', 'arcCardTitle', 'arcCardBody',
      'arcAgain', 'arcResume', 'arcToMenu', 'arcPause', 'arcTip'].map(k => [k, $(k)]));
    let msgT = 0, best = 0;
    try { best = +localStorage.getItem('ccpArcadeBest') || 0; } catch (e) {}
    const input = { left: 0, right: 0, jump: 0 };
    const ui = { active: false, input };
    const game = ui.game = createArcadeGame(sim, {
      onMessage(m) {
        el.arcMsg.className = 'arc-msg on ' + m.kind; el.arcMsg.replaceChildren();
        const b = document.createElement('b'); b.textContent = m.title; el.arcMsg.append(b);
        if (m.sub) { const s = document.createElement('span'); s.textContent = m.sub; el.arcMsg.append(s); }
        msgT = performance.now() + (m.kind === 'slow' ? 4200 : m.kind === 'fall' ? 1700 : 1500);
        if (m.kind === 'slow' || m.kind === 'fall' || m.kind === 'slip') navigator.vibrate?.(60);
      },
      onEnd(g) {
        const record = g.score > best; if (record) { best = g.score; try { localStorage.setItem('ccpArcadeBest', String(best)); } catch (e) {} }
        const r = g.rails, rows = [['Best', best.toLocaleString('en')], ['Best combo', g.best ? `${g.best.names} · ${g.best.total.toLocaleString('en')}` : '–'], ['Rails made', `${r.made} of ${r.hit}`], ['Wipeouts', g.falls]];
        const tip = r.slow ? `Speed cost you ${r.slow} rail${r.slow > 1 ? 's' : ''}. Cut out late and hard, and hit the rail while you are still fast.`
          : r.balance ? 'Balance: small taps against the tilt, before the needle is far out.' : !r.hit ? 'Next run: aim for a rail. The arrow shows the one ahead.' : 'Jump again within a second of landing to keep a combo going.';
        card(record ? 'New best!' : 'Lap done', g.score, rows, tip, false);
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
    ui.paused = () => !el.arcCard.hidden;
    ui.pause = () => { if (ui.paused()) return; card('Paused', null, [], matchMedia('(pointer: coarse)').matches ? 'Water: ◀ ▶ cut across. Air: ◀ ▶ spin, TRICK grabs. Rail: ◀ ▶ balance, TRICK boardslide.'
      : '← → cut, spin and balance · Space hold and release to jump · W / S grab, or boardslide on a rail · R restart', true); onPause(true); };
    ui.resume = () => { el.arcCard.hidden = true; onPause(false); view.focus?.({ preventScroll: true }); };
    ui.restart = () => { el.arcCard.hidden = true; onRestart(); game.reset(); clearInput(); msgT = 0; onPause(false); view.focus?.({ preventScroll: true }); };
    el.arcPause.onclick = () => ui.paused() ? ui.resume() : ui.pause();
    el.arcResume.onclick = ui.resume; el.arcAgain.onclick = ui.restart; el.arcToMenu.onclick = () => { el.arcCard.hidden = true; onMenu(); };

    /* Input: keyboard, touch and gamepad write to the same few fields */
    function clearInput() { input.left = input.right = input.jump = 0; sim.steerIn = 0; sim.jumpIn = false; sim.spinIn = 0; sim.grabIn = 0; for (const b of root.querySelectorAll('.held')) b.classList.remove('held'); }
    ui.clearInput = clearInput;
    const trick = (grab, down) => { if (down && sim._onRail) { sim.toggleSlide(grab); return; } sim.grabIn = down ? grab : 0; };
    const KEYS = { arrowleft: ['left'], a: ['left'], arrowright: ['right'], d: ['right'], ' ': ['jump'], arrowup: ['jump'], w: ['trick', 1], s: ['trick', -1], arrowdown: ['trick', -1], q: ['spin', 1], e: ['spin', -1] };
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
    let padWas = {};
    function gamepad() {
      let p = null; try { p = [...navigator.getGamepads()].find(Boolean); } catch (e) { return 0; } if (!p) return 0;   // blocked in some embedded frames
      const btn = i => !!(p.buttons[i] && p.buttons[i].pressed), edge = (id, down, fn) => { if (down !== !!padWas[id]) { padWas[id] = down; fn(down); } };
      edge('pause', btn(9), d => { if (d) ui.paused() ? ui.resume() : ui.pause(); });
      if (ui.paused()) return 0;
      edge('jump', btn(0), d => act('jump', 0, d)); edge('nose', btn(3), d => trick(1, d)); edge('tail', btn(2), d => trick(-1, d));
      edge('sl', btn(4), d => act('spin', 1, d)); edge('sr', btn(5), d => act('spin', -1, d));
      const x = (btn(15) ? 1 : 0) - (btn(14) ? 1 : 0) || p.axes[0] || 0; return Math.abs(x) > 0.25 ? x : 0;
    }
    ui.applyInput = () => { const g = gamepad(); sim.steerIn = Math.max(-1, Math.min(1, input.right - input.left + g)); sim.jumpIn = !!input.jump; };

    /* Per frame: `project` turns a world point above the rider into view pixels */
    const set = (node, text) => { if (node.textContent !== text) node.textContent = text; };
    ui.render = project => {
      const c = game.combo, V = Math.hypot(sim.rider.vx, sim.rider.vy) * 3.6, now = performance.now();
      set(el.arcScore, game.score.toLocaleString('en'));
      el.arcCombo.hidden = !c; if (c) set(el.arcCombo, `${c.base.toLocaleString('en')} × ${c.items.length}`);
      el.arcLap.style.setProperty('--p', game.progress.toFixed(4));
      // Speed, and what the next rail needs
      const n = game.next(), S = sim._railS, lo = 15, hi = 50, pct = v => Math.max(0, Math.min(100, (v - lo) / (hi - lo) * 100));
      set(el.arcSpeedV, String(Math.round(V))); el.arcFill.style.width = pct(V) + '%';
      const need = S ? S.need : n && n.rail ? n.need : null, ok = S ? S.vIn >= S.need - 0.3 : n && n.ok;
      el.arcNeedMark.hidden = need === null; if (need !== null) el.arcNeedMark.style.left = pct(need * 3.6) + '%';
      el.arcSpeed.className = 'arc-speed' + (need === null ? '' : ok ? ' ok' : ' slow');
      set(el.arcNext, S ? S.name : n ? `${n.ob.name} · ${n.dist.toFixed(0)} m` : '');
      set(el.arcNeed, need === null ? (n ? 'Kicker: hold jump, release at the lip' : '') : `${ok ? '✓ fast enough' : '✕ too slow'} · needs ${kmh(need)}`);
      // Balance meter over the rider while on a rail
      const onRail = sim._onRail; el.arcBal.hidden = !onRail;
      if (onRail) {
        const p = project(); el.arcBal.style.transform = `translate(${p.x.toFixed(0)}px, ${p.y.toFixed(0)}px) translate(-50%, -100%)`;
        el.arcNeedle.style.transform = `rotate(${(sim.bal * 62).toFixed(1)}deg)`; el.arcBal.classList.toggle('danger', Math.abs(sim.bal) > 0.6);
        const pull = sim._pullN || 0; set(el.arcPull, Math.abs(pull) > 0.25 ? (pull < 0 ? '◀ rope pulls' : 'rope pulls ▶') : '');
      }
      if (msgT && (now > msgT || (onRail && now > msgT - 900))) { msgT = 0; el.arcMsg.classList.remove('on'); }
      el.arcTip.hidden = !(sim.t < 9 && !game.tricks && !ui.paused());
    };
    ui.show = on => { ui.active = on; root.hidden = !on; document.body.classList.toggle('arcade-on', on); if (on) { game.reset(); clearInput(); el.arcCard.hidden = true; el.arcMsg.classList.remove('on'); } };
    addEventListener('blur', () => { if (ui.active) clearInput(); });
    document.addEventListener('visibilitychange', () => { if (document.hidden && ui.active && !ui.paused()) ui.pause(); });
    return ui;
  }
  return { SCORE, RUN, createArcadeGame, setupUI };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = CCP_ARCADE;
