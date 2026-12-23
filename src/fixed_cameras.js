/* Fixed obstacle cameras. Geometry is in simulation coordinates (x east, y north, z up).
 * Linear is approximated by a rectilinear pinhole camera; 92° horizontal is an
 * explicitly uncalibrated starting value, NOT a measured HERO13 calibration.
 */
const CCP_FIXED_CAMERAS = (() => {
  'use strict';
  const PROFILE = Object.freeze({ width: 3840, height: 2160, fps: 60, segmentSeconds: 60,
    lens: 'Linear', stabilization: false, codec: 'hevc', horizontalFov: 92,
    calibration: 'approximate rectilinear projection; physical-camera calibration required' });
  const STORAGE_KEY = 'ccpFixedCameras.v1';
  const limits = { height: [0.2, 30], distance: [2, 200], targetHeight: [0, 20],
    targetAlong: [-50, 50], horizontalFov: [40, 120] };
  function mount(value = {}) {
    if (!value || typeof value !== 'object') value = {};
    const result = { height: 2.5, distance: 20, targetHeight: 1.5, targetAlong: 0, side: 1,
      horizontalFov: PROFILE.horizontalFov };
    for (const [key, [min, max]] of Object.entries(limits)) {
      if (Number.isFinite(value[key])) result[key] = Math.max(min, Math.min(max, value[key]));
    }
    result.side = value.side === -1 ? -1 : 1;
    return result;
  }
  function createRig(obstacles, saved = {}) {
    const groups = new Map();
    for (const o of obstacles) if (!groups.has(o.id) || o.tag) groups.set(o.id, o);
    return [...groups.values()].map(o => ({ id: o.id, name: o.name, obstacle: o,
      mount: mount(saved[o.id]), enabled: false })); // activation is NEVER restored
  }
  function geometry(rig) {
    const o = rig.obstacle, m = rig.mount;
    let ax = o.ax ?? o.dir[0], ay = o.ay ?? o.dir[1];
    const length = Math.hypot(ax, ay); ax /= length; ay /= length;
    const x = o.x + ax * m.targetAlong, y = o.y + ay * m.targetAlong;
    return { position: [x - ay * m.distance * m.side, y + ax * m.distance * m.side, m.height],
      target: [x, y, m.targetHeight],
      verticalFov: 2 * Math.atan(Math.tan(m.horizontalFov * Math.PI / 360) * PROFILE.height / PROFILE.width) * 180 / Math.PI };
  }
  function serialize(rigs) { return Object.fromEntries(rigs.map(r => [r.id, { ...r.mount }])); }
  function frameTime(startSim, utcStartMs, index) {
    return { simTime: startSim + index / PROFILE.fps, utcEpochMs: utcStartMs + index * 1000 / PROFILE.fps };
  }

  function setup({ sim, THREE, setCam, captureImages, prepareCapture, canStart, timestep, onBusyChange = () => {}, onCaptureStart = () => {} }) {
    const $ = id => document.getElementById(id);
    let saved = {}; try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {}; } catch (_) {}
    const rigs = createRig(sim.obs, saved), cameras = new Map();
    const panel = $('fixedCameras'), select = $('fixedCameraSelect'), fields = $('fixedCameraFields');
    const status = $('fixedCameraStatus'), startButton = $('fixedExportStart'), stopButton = $('fixedExportStop');
    let session = null, connecting = false, closing = false, frameIndex = 0, ticks = 0, pollTimer;
    let token = null, stopPromise = Promise.resolve();
    const base = location.origin;
    const state = message => { status.textContent = message; };
    const current = () => rigs.find(r => r.id === select.value) || rigs[0];
    const busy = () => connecting || closing || !!session;
    function updateCamera(r) {
      const g = geometry(r);
      let camera = cameras.get(r.id);
      if (!camera) { camera = new THREE.PerspectiveCamera(g.verticalFov, 16 / 9, 0.1, 4000); cameras.set(r.id, camera); }
      camera.fov = g.verticalFov; camera.updateProjectionMatrix();
      camera.position.set(g.position[0], g.position[2], -g.position[1]);
      camera.up.set(0, 1, 0); camera.lookAt(g.target[0], g.target[2], -g.target[1]); camera.updateMatrixWorld(true);
    }
    function save() { try { localStorage.setItem(STORAGE_KEY, JSON.stringify(serialize(rigs))); } catch (_) {} }
    function controlsState() {
      fields.disabled = busy(); startButton.disabled = busy() || !rigs.some(r => r.enabled);
      stopButton.disabled = !session; $('fixedLoad').disabled = busy();
      $('selSlow').disabled = busy();
      for (const box of panel.querySelectorAll('[data-camera-id]')) box.disabled = busy();
      onBusyChange(busy());
    }
    function fill() {
      for (const key of [...Object.keys(limits), 'side']) $('fixed-' + key).value = current().mount[key];
    }
    for (const rig of rigs) {
      updateCamera(rig);
      select.add(new Option(rig.name, rig.id));
      const label = document.createElement('label'), box = document.createElement('input');
      box.type = 'checkbox'; box.dataset.cameraId = rig.id;
      box.onchange = () => { rig.enabled = box.checked; controlsState(); };
      label.append(box, document.createTextNode(' ' + rig.id)); $('fixedCameraActivation').append(label);
    }
    select.onchange = fill; fill();
    fields.oninput = () => {
      if (busy()) return;
      const values = {};
      for (const key of [...Object.keys(limits), 'side']) {
        const input = $('fixed-' + key); if (!input.checkValidity() || input.value === '') return;
        values[key] = Number(input.value);
      }
      current().mount = mount(values); updateCamera(current()); save();
    };
    fields.onchange = fill;
    $('fixedView').onclick = () => setCam('fixed:' + current().id);
    $('fixedSave').onclick = () => {
      const blob = new Blob([JSON.stringify({ version: 1, cameras: serialize(rigs) }, null, 2)], { type: 'application/json' });
      const a = document.createElement('a'), url = URL.createObjectURL(blob);
      a.href = url; a.download = 'ccp-camera-scenario.json'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    };
    $('fixedLoad').onchange = async e => {
      try {
        const data = JSON.parse(await e.target.files[0].text());
        if (data.version !== 1 || !data.cameras || typeof data.cameras !== 'object') throw Error('Invalid camera scenario');
        if (busy()) throw Error('Stop export before loading a scenario');
        for (const rig of rigs) { rig.mount = mount(data.cameras[rig.id]); updateCamera(rig); }
        save(); fill(); state('Camera scenario loaded. Export activation is unchanged.');
      } catch (error) { state(error.message); }
      e.target.value = '';
    };
    async function request(path, body, raw = false) {
      const response = await fetch(base + '/camera-api/' + path, {
        method: body === undefined ? 'GET' : 'POST', headers: {
          ...(body === undefined ? {} : { 'Content-Type': raw ? 'application/octet-stream' : 'application/json' }),
          ...(token ? { 'X-CCP-Token': token } : {}) },
        body: body === undefined ? undefined : raw ? body : JSON.stringify(body), signal: AbortSignal.timeout(30000) });
      const result = await response.json(); if (!response.ok) throw Error(result.error || 'Camera helper request failed');
      return result;
    }
    function stop(reason = 'stopped', error = null) {
      const active = session;
      if (!active) return stopPromise;
      session = null; closing = true; controlsState();
      state(error ? 'FAILED: ' + error : 'Finishing video files…');
      stopPromise = finish(active, reason, error);
      return stopPromise;
    }
    async function finish(active, reason, error) {
      try {
        if (error) await request('sessions/' + active.id + '/stop', { reason, error });
        if (!error) await Promise.all(active.streams.map(s => s.encoder ? s.encoder.flush() : Promise.resolve()));
        else for (const s of active.streams) {
          for (const pending of s.encoded?.values() || []) pending.reject(Error(error));
          s.encoded?.clear();
        }
        // Drain accepted captures in order before asking the helper to close partial files.
        const drained = await Promise.allSettled(active.streams.map(s => s.tail));
        const rejected = drained.find(r => r.status === 'rejected');
        if (rejected) error = String(rejected.reason.message || rejected.reason);
        await request('sessions/' + active.id + '/stop', { reason, error });
        state(error ? 'FAILED: ' + error : 'Capture ended. Encoding remaining files…');
      } catch (e) {
        state('FAILED: ' + e.message);
        try { await request('sessions/' + active.id + '/stop', { reason: 'failed', error: e.message }); } catch (_) {}
      }
      finally {
        for (const s of active.streams) if (s.encoder && s.encoder.state !== 'closed') s.encoder.close();
        closing = false; controlsState();
      }
    }
    function fail(error) { if (session) void stop('failed', String(error.message || error)); }
    async function poll(id) {
      try {
        const result = await request('sessions/' + id);
        if (session && session.id !== id) return;
        if (result.error) { fail(result.error); state('FAILED: ' + result.error); }
        else if (!session && !closing) state(result.pending ? 'Encoding remaining files…' : 'Export complete: ' + result.directory);
        else if (session) state('Exporting · ' + frameIndex + ' frames/camera · ' + result.ready + ' files ready');
        if (session || closing || result.pending) pollTimer = setTimeout(() => void poll(id), 1000);
      } catch (error) { fail(error); state('FAILED: ' + error.message); }
    }
    async function start() {
      if (busy()) return;
      let streams = [];
      try {
        const blocked = canStart(); if (blocked) throw Error(blocked);
        const enabled = rigs.filter(r => r.enabled); if (!enabled.length) throw Error('Activate at least one camera');
        if (!Number.isInteger(1 / (timestep * PROFILE.fps))) throw Error('Physics timestep must divide the 60 fps frame interval');
        connecting = true; controlsState(); clearTimeout(pollTimer);
        const config = await request('config'); token = config.token;
        const encoderConfig = { codec: 'avc1.640034', width: PROFILE.width, height: PROFILE.height,
          bitrate: 60000000, framerate: PROFILE.fps, hardwareAcceleration: 'prefer-hardware',
          latencyMode: 'realtime', avc: { format: 'annexb' } };
        let useAvc = false;
        if (typeof VideoEncoder !== 'undefined') {
          try { useAvc = (await VideoEncoder.isConfigSupported(encoderConfig)).supported; } catch (_) {}
        }
        const profile = { ...PROFILE, transport: useAvc ? 'avc-annexb' : 'jpeg' };
        streams = enabled.map(r => ({ rig: r, tail: Promise.resolve(), worker: null, queue: [], pending: 0, bytes: 0 }));
        if (useAvc) for (const stream of streams) {
          stream.encoded = new Map();
          stream.encoder = new VideoEncoder({ output: chunk => {
            if (chunk.timestamp < 0) return; // initialization probe, before the UTC session origin
            const index = Math.round(chunk.timestamp * PROFILE.fps / 1000000), pending = stream.encoded.get(index);
            if (!pending) { fail('Video encoder returned an unexpected frame'); return; }
            const bytes = new Uint8Array(chunk.byteLength); chunk.copyTo(bytes);
            stream.encoded.delete(index); pending.resolve(new Blob([bytes]));
          }, error: e => fail(e) });
          stream.encoder.configure(encoderConfig);
        }
        // Compile/upload camera-visible scene resources before establishing the UTC origin.
        prepareCapture();
        await Promise.all(captureImages(enabled.map(r => cameras.get(r.id)), PROFILE, useAvc ? (canvas, i) => {
          const frame = new VideoFrame(canvas, { timestamp: -16667, duration: 16667 });
          try { streams[i].encoder.encode(frame, { keyFrame: true }); } finally { frame.close(); }
          return Promise.resolve();
        } : null));
        if (useAvc) await Promise.all(streams.map(s => s.encoder.flush()));
        const result = await request('sessions', { simStart: sim.t, cameras: enabled.map(r => ({
          id: r.id, name: r.name, mount: { ...r.mount }, geometry: geometry(r) })), profile });
        // Starting HTTP requests can take time; the capture origin is fixed only after they complete.
        const blockedNow = canStart();
        if (blockedNow) { await request('sessions/' + result.id + '/stop', { reason: 'cancelled', error: blockedNow }); throw Error(blockedNow); }
        await request('sessions/' + result.id + '/anchor', { simStart: sim.t });
        session = { id: result.id, simStart: sim.t, wallStart: performance.now(),
          streams };
        onCaptureStart();
        frameIndex = 0; ticks = 0; capture(); void poll(result.id);
      } catch (error) {
        if (session) fail(error);
        else for (const s of streams) if (s.encoder && s.encoder.state !== 'closed') s.encoder.close();
        state('FAILED: ' + error.message + (location.protocol === 'file:' ? ' Start tools/camera_server.py and open its URL.' : ''));
      }
      finally { connecting = false; controlsState(); }
    }
    function upload(active, stream) {
      if (stream.worker) return;
      stream.worker = (async () => {
        while (stream.queue.length) {
          // Amortize request/response latency without reordering camera frames.
          const batch = stream.queue.splice(0, 8), blobs = await Promise.all(batch.map(e => e.image));
          const count = new Uint8Array(4); new DataView(count.buffer).setUint32(0, batch.length);
          const parts = [count];
          for (const blob of blobs) {
            const size = new Uint8Array(4); new DataView(size.buffer).setUint32(0, blob.size);
            parts.push(size, blob);
          }
          try {
            await request('sessions/' + active.id + '/batches/' + stream.rig.id + '/' + batch[0].index +
              '?simTime=' + (active.simStart + batch[0].index / PROFILE.fps), new Blob(parts), true);
          } finally {
            stream.bytes -= blobs.reduce((sum, blob) => sum + blob.size, 0); stream.pending -= batch.length;
          }
        }
      })().catch(error => { stream.queue.length = 0; fail(error); throw error; }).finally(() => { stream.worker = null; });
      stream.tail = stream.worker;
      stream.tail.catch(() => {});
    }
    function capture() {
      const active = session; if (!active) return;
      try {
        const elapsed = (performance.now() - active.wallStart) / 1000;
        if (elapsed - (sim.t - active.simStart) > 5) throw Error('Capture cannot keep up with real time (more than five seconds behind)');
        const overloaded = active.streams.find(s => s.pending >= 120 || s.bytes > 64 * 1024 * 1024);
        if (overloaded) throw Error('Capture/upload cannot keep up (' + overloaded.pending + ' frames pending, ' +
          (overloaded.bytes / 1048576).toFixed(1) + ' MiB, ' + (overloaded.encoded?.size || 0) + ' waiting for encoder); no frames were silently dropped');
        prepareCapture();
        const index = frameIndex++, simTime = active.simStart + index / PROFILE.fps;
        if (Math.abs(sim.t - simTime) > 1e-6) throw Error('Capture timeline is discontinuous');
        const nativeEncoder = active.streams[0].encoder;
        const images = captureImages(active.streams.map(s => cameras.get(s.rig.id)), PROFILE, nativeEncoder ? (canvas, i) => {
          const stream = active.streams[i];
          const promise = new Promise((resolve, reject) => stream.encoded.set(index, { resolve, reject }));
          const frame = new VideoFrame(canvas, { timestamp: Math.round(index * 1000000 / PROFILE.fps),
            duration: Math.round((index + 1) * 1000000 / PROFILE.fps) - Math.round(index * 1000000 / PROFILE.fps) });
          try {
            stream.encoder.encode(frame, { keyFrame: index % (PROFILE.fps * PROFILE.segmentSeconds) === 0 });
            // Some hardware drivers retain a large group even in realtime mode.
            // Flush half-second groups so uploads remain live and GPU buffers stay bounded.
            if (index % 30 === 29) stream.encoder.flush().catch(fail);
          }
          finally { frame.close(); }
          return promise;
        } : null);
        active.streams.forEach((stream, i) => {
          stream.pending++;
          // Attach rejection handling immediately, even when an earlier upload is still pending.
          const image = images[i].then(blob => {
            if (!blob) throw Error('Browser could not capture a video frame');
            stream.bytes += blob.size; return blob;
          });
          image.catch(fail);
          stream.queue.push({ index, image }); upload(active, stream);
        });
      } catch (error) { fail(error); }
    }
    function step() {
      if (!session) return;
      ticks++;
      if (ticks % Math.round(1 / (timestep * PROFILE.fps)) === 0) capture();
    }
    startButton.onclick = start; stopButton.onclick = () => void stop(); controlsState();
    document.addEventListener('visibilitychange', () => { if (document.hidden) void stop('tab hidden'); });
    addEventListener('pagehide', () => {
      if (session && token) fetch(base + '/camera-api/sessions/' + session.id + '/stop', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CCP-Token': token },
        body: JSON.stringify({ reason: 'page closed' }), keepalive: true }).catch(() => {});
    });
    return { rigs, cameras, geometry, start, stop, step, fail, get active() { return !!session; },
      get busy() { return busy(); }, get starting() { return connecting; }, get frameIndex() { return frameIndex; } };
  }
  return { PROFILE, STORAGE_KEY, mount, createRig, geometry, serialize, frameTime, setup };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = CCP_FIXED_CAMERAS;
