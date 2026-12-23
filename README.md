# Copenhagen Cable Park Simulator

Interactive 3D physics simulator of the full-size cable at Copenhagen Cable Park (CCP), in one self-contained HTML file (Three.js from a CDN).

Open `dist/copenhagen_cable_park_sim.html` in a browser. Two ways to ride:

- **START: arcade mode.** One lap, trick score and combos. Easy to steer and jump; the skill is speed, balance and timing.
- **REALISTIC: the full simulator**, unchanged, with gauges, graphs and settings (`R` on the start screen).

## Screenshots

Arcade mode: balancing on the OA rail while the rope pulls, because the rider came in too slowly.

![Arcade mode with speed bar, balance meter and rider on the OA rail](docs/screenshots/arcade-rail.png)

Start screen with the arcade mode, the realistic simulator and the drone flyby demo.

![CCP Simulator start screen with Start and Drone Flyby buttons](docs/screenshots/start-screen.png)

Demo rider mid-jump, seen from the Follow rider camera. Start **Drone flyby**, then select **Follow rider** to watch the demo from this perspective.

![Demo rider mid-jump with the Follow rider camera and live speed and line-force gauges](docs/screenshots/demo-jump-follow.png)

## Arcade mode

A layer on top of the same physics (`sim.setMode('arcade')`; constants in the `ARCADE` block of `src/physics.js`, score in `src/arcade.js`). The cable, rope, water and rail friction are the realistic model; what changes is what the rider must do himself. The realistic mode never reads these values.

- **Speed decides the rails.** Each rail has a needed entry speed (`railNeed`: the rope's v_req plus part of what friction and the climb cost). Come in slower and the rope pulls the rider towards the cable; on most rails a few km/h too little is enough to slide off (OA is the forgiving one). The speed bar shows the need for the rail ahead. Speed comes from cutting across the water, late and hard.
- **Balance on rails and boxes**, as in the old Tony Hawk games: the tilt is unstable and grows, ←/→ counter it. Too far = off the rail and the combo is lost, but it is no wipeout.
- **Holding on**: the grip drains while the rope pulls more than 1.5 kN: about 0.18 s at 2 kN, 0.06 s at 3 kN (the realistic mode lets go at 1.3 kN after 0.03 s). From 75 % of what he can hold the game says "let go". Empty = the handle is gone. A hard pull can also tip him over (more than 75° of lean). The rope turns red and a grip bar shows what is left.
- **Corners** have a wrong line on both sides. Too far out, still cutting outwards (▶) while the trolley goes round the wheel: the rope pulls too hard. Too far in: the rope goes slack, he loses speed, and it snaps tight; the pull is up to about 90 % of what the realistic water gives, and it catches him off balance. The more rope lies in the water, the more speed he has lost and the longer it lasts, the less he can hold when it snaps tight (down to 30 % of his grip), and below 10 km/h on a slack rope he sinks after a second. More than 5 m inside at the wheel costs him the cable in about 9 of 10 rides, and so does doing nothing in most corners after the first two. The grip bar shrinks while the rope is slack. About 4-10 m outside the cable at the wheel is smooth and never strains the grip: go out a little before it and let go of ▶ a second before the trolley is there. A line of text says what to do 1-3 s ahead.
- **Steering**: ←/→ give a heading 32° off the cable; let go and he rides straight along the cable again. Held for more than 1.2 s the edge gets harder, up to 48° after 2.4 s, and so does the pull: about 3-4 s on a long straight costs the handle, 2.5 s does not.
- **Jump**: hold to crouch and charge, let go to pop (≈0.5 m tap, ≈0.9 m full), with a grace period of 0.12-0.15 s around take-off and touchdown. A jump that is up to 0.6 m too low still makes it onto a feature.
- **Air**: ←/→ or Q/E spin; the board lines up with straight or switch when it is within 50° and no key is held. More than 55° off at touchdown, or a grab still held, is a wipeout; he is back on the cable after 1.5 s.
- **Grabs**: seven, by where the hand goes. Seen from behind the rider the stick points to the place on the board: forward the nose, back the tail, sideways the edge on that side. Toe edge: indy (rear hand), mute (front hand, forward diagonal). Heel edge: melon (front hand), method (forward diagonal), stalefish (rear hand, back diagonal). He is goofy, so the toe edge is on the left, and on the right when he rides switch. A grab counts after 0.25 s of reaching and 0.12 s on the board; let go before landing. On touch, a spin that was going when the thumb moves to the stick goes on until the stick is let go.
- **Score**: tricks linked within 0.8 s of landing multiply. Lost on a wipeout or when sliding off. The best score is kept in the browser.
- **Laps**: 1-10, chosen on the start screen, each length with its own best score. The run ends 32 m past the start line after the last lap.

| | Keyboard | Touch | Gamepad |
|---|---|---|---|
| Cut / spin / balance | ← → or A D | ◀ ▶ | stick, d-pad |
| Jump (hold, let go) | Space, ↑ | JUMP | A |
| Nose grab, tail grab | W, S (↓) | stick forward, back | Y, X, right stick |
| Indy, melon, mute, stalefish, method | Z, X, C, V, B | stick to the sides and diagonals | right stick |
| Boardslide on a rail | any grab key | stick to the side (any other way: straight again) | Y, X, right stick |
| Spin | Q, E | ◀ ▶ | LB, RB |
| Pause / restart | P, Esc / R | ❚❚ | Start |

All arcade values are game tuning, checked with a simple keys-only bot (`tests/arcade.test.js`), not measurements.

## What it models

- **Cable and carrier**: constant speed (20–35 km/h) on the 520 m loop from the user's KML polygon (T1–T6), counter-clockwise, with a compliant carrier hanger.
- **Cable**: deflects sideways and down under the line force as a taut string between the sheaves (pretension 20 kN assumed); stiff near a sheave, soft mid-span.
- **Line**: sags under its own weight; tension-only spring-damper, arm/body stroke that yields above ≈0.95 kN, adjustable release limit (default 1.3 kN; 25 % more on the dock and in the first 6 s). After a slack rope the rider holds less, down to half the limit, and on a slack rope below 8 km/h he sinks after a second.
- **Rider**: reduced-coordinate multi-body model. Knee-torque-limited legs (de Leva 1996 segments), fore–aft balance with ankle and hip strategies, arms that raise/lower the handle, pose-dependent inertia.
- **Board and water**: Savitsky planing with trim from moment balance, rocker, ITTC-57 friction, added mass and slamming, edge/sideslip, ventilation. Water surface with fetch-limited JONSWAP chop and the board's own wake.
- **Starts**: sliding (carpet dock) and jump start.
- **Obstacles**: layout OA–OI from `analysis/CCP_layout_rapport.html` (photos 1 Oct 2026, updated 3 Oct 2026): the report's group centres, axes and working sizes (L × W × max. height above the water, photo estimates). Shapes follow the report's text and 3D illustrations: OA rising rail, OB box with dark entry ramp + bump, OC cocks & balls (black-topped rail between two ramps), OD low rooftop, OE asymmetrical round-topped rooftop + joined bank with end/side approaches and a flat deck + small black round rail with its own entry ramp, OF three-section rail (up, level, down to ≈0.4 m) + white flat-top kicker on the left + black kicker on the right, both mid-rail, OG symmetric wedge with 0.4 m flat centre rail, OH black kicker, OI white kicker with a higher right top. Shape fields per part: `top` (straight-section top line), `ridge` + `edgeDrop` (flat top with sloped or chamfered sides), `W0` (taper), `Hl` (top tilted across), `color`/`topColor`/`accent`/`pipe` (appearance only). Part offsets inside a group are estimates from the illustrations. Towers are named TA–TF as in the report.
- **Feature contact**: the board is a rigid plank (`surfaceAt`): it rests on its two ends, which spreads a steep toe over the board length and puts the reaction ahead of the feet while the tail is off the feature. OG's faces slope down to each side from its 0.4 m flat centre rail (`ridge`); chamfered boxes use `ridge` + `edgeDrop`; OI's top tilts across (`Hl`).
- **Pitch in the air**: the forward/back pitch limits apply only while supported; in the air the rider holds the board level by swinging the legs under the body (`AIR_SWING_MAX`, `AIR_SWING_RATE`, `AIR_LEVEL`) and the pitch is judged at touchdown (`Landed on the nose/tail`). Calibrated so a ≈35° face is rideable above 30 km/h (validation step 12).
- **Rails and boxes** (from the rails report): off the water only contact, rail friction and the line act. Support exists while the board footprint overlaps the feature top, so a boardslide (Q/R on a rail) tolerates ≈ ±0.7 m of side drift and a 50-50 ≈ ±0.2 m. Balance torques are limited to the contact patch (automatic balance lean + 30 % of the player's lean). Being pulled off emerges from the line: v_req = (l̂·v_c)/(l̂·t); slower and the line tightens and pulls sideways, faster and it goes slack. HUD, charts and diagnostics show v_req, speed margin, side pull and offset.
- **Tricks**: nose/tail grabs (W/S) and spins (Q/R: pre-wind before the lip, then angular momentum). A 180 lands you switch.
- Fixed 240 Hz time step, live charts, energy bookkeeping.

All constants are in the `PHYS` block at the top of `src/physics.js`, with unit and source or assumption per line.

## Graphics

- **Fixed obstacle cameras / live export**: Settings → Advanced · Obstacle cameras provides fixed side views of OA–OI, with adjustable mounts and a 4K60 Linear approximation. Export activation is independent of viewing and starts off for every camera. The local helper writes one-minute HEVC MP4s plus per-frame UTC metadata. Run `python tools/camera_server.py --output recordings` after building, then open its localhost URL. See [setup, output contract and calibration limits](docs/fixed_cameras.md).

- **CopenHill**: uses the supplied `copenhill_visual_proxy.glb`, embedded in the standalone HTML with its geometry and vertex colours. See [model details and previews](docs/copenhill_model.md).

- **CCP hang-around area on land**: the connecting walkway follows the 103.48 m measurement in image 9935. A simple timber terrace, black hut, pale-roof clubhouse/annexes, picnic tables, bank seating and trees follow images 9932–9936. Open with `#hang-around` for a paused overview. The local shoreline is refined around the terrace; widths, buildings and heights remain visual estimates. See `docs/start_area_model.md`.

- **OE**: rebuilt from photos 9807, 9777, 9778, 9829 and 9743 as three joined assemblies. Select **OE detail** or open with `#oe` for a paused orbit view. Geometry and contact share the bank and rounded rail surfaces. Dimensions remain estimates; see `docs/oe_model.md`.

- **Control cabin, start and lounge**: reconstruction from the user's CCP photos and Google Earth views 9860–9864. The deck follows the through-jetty, with a road-side cabin, stepped seating, lattice mast, road access, two finger piers and a transverse walkway. Select **Start / lounge** for a paused orbit view, or open the simulator with `#start-area`. Dimensions are estimated; the launch retains its original world position, orientation and contact geometry independently of the deck. See `docs/start_area_model.md` for sources, assumptions and GLB export.

- **Rider model** (appearance only): one skinned body with wetsuit, impact vest, boardshorts, helmet, gloves and boots. The physics gives the board, hip height, lean, rope and trick; `src/rider.js` adds the rest: crouch and ollie, knees up in the air, a hand that really holds the board in a grab with the other leg pushed out, shoulders and head leading a spin while the handle passes behind his back, landing in the knees, one free arm for balance on rails, and floating in the vest after a fall.
- **Obstacle decals and algae** (appearance only, from the layout report's illustrations): printed lettering on OC, OE, OF, OG, OH and OI in a plain bold typeface (not the brands' logo artwork), fitted inside each face; green-brown algae at the water line on every obstacle, drawn in the obstacle shader from height. Shapes, sizes, positions and contact are unchanged.
- **Light and materials**: colours are lit in linear light with sRGB output and ACES tone mapping; the sky is prefiltered into an environment map that lights every material. Everything solid casts shadows near the rider.
- **Foam and spray**: a white track behind the board that spreads and breaks up, foam where features meet the water, and a splash on touchdown.
- **Sky and sun**: gradient sky with sun disc, halo and drifting clouds, drawn at the far plane in one pass. Sun from the south-west, 26° up (late afternoon); the directional light and fog match it.
- **Water**: Fresnel mix (scaled to 55 %, lake water is not a mirror) of the body colour and a softened planar reflection of the scene, blended 60/40 with the sky (mirror camera with an oblique near plane, as three.js `Reflector`), tiled ripple normals scaled with the wind, sun glitter, wake foam and the rider's shadow as a soft ellipse along the sun. With the reflection pass off, the water reflects the analytic sky.
- **Shadows**: one shadow map in a box that follows the rider: 2048² over 64 m on High, 1024² over 32 m on Medium, none on Low. All solid objects cast and receive; on the water the rider's shadow stays the soft ellipse.
- **Surroundings**: irregular channel and adjoining industrial basin traced from the supplied plan views, scaled by the marked 256.97 m segment. Includes a dam with an open water passage, stone slopes, shore path, curved road, sloping-roof landmark, power plant and white tanks. Heights and unmeasured detail remain estimates; see `docs/ccp_surroundings_implementation.md`.
- **Quality** (Settings → Graphics quality): High (pixel ratio ≤ 2, reflection at ½ resolution, shadows), Medium (≤ 1.5, ⅓ resolution, shadows), Low (1, no reflection pass, no shadows). Auto starts at Medium on phones and High elsewhere and steps down one level after 3 s below ≈40 fps. A fixed choice is kept in `localStorage`.

## Repository layout

| Path | Content |
|---|---|
| `src/physics.js` | Physics core (constants, layout, simulator). Runs in Node and in the browser. |
| `src/surroundings.js` | Calibrated shoreline and visual environment; shared water/road data for start access. |
| `src/arcade.js`, `src/arcade.css` | Arcade mode: score, combos, run, on-screen display and input. The riding rules are in `physics.js`. |
| `src/template.html` | UI, rendering and controls. `/*__PHYSICS__*/` is replaced by `physics.js` at build. |
| `src/rider.js` | The rider on screen: the skinned model and the movement layer that poses him from the physics state (appearance only). |
| `src/rider.bin`, `src/rider_*.webp` | The rider's body with skin weights, and its colour, normal and roughness textures. Written by `tools/build_rider.py`, inlined by `build.py`. |
| `src/vest_texture.jpg`, `src/face_texture.jpg` | Photos of the user's vest and face; painted onto the body by `tools/build_rider.py`. |
| `tools/build_rider.py` | Sculpts, unwraps, bakes and skins the rider (about 40 s). Only needed after a change to the body or clothes; needs `numpy opencv-python scikit-image scipy fast-simplification xatlas`. |
| `build.py` | Builds `dist/copenhagen_cable_park_sim.html` (standalone) and `.frag.html` (artifact body). |
| `dist/` | Built simulator. |
| `tests/demo_autopilot.test.js` | The drone-flyby demo rider rides three laps without a fall in 0, 4 and 8 m/s wind, lands a tail grab and a 360 and slides OA; round the corners and to OA he stays below 38 km/h, 8 m out at TD, with a peak line force below 1 kN and the line force at TA rising slower than 5 kN/s; free riding with `FREE_RIDE_CORNERS` stays below 38 km/h, 8 m out at TD and below 0.75 kN. |
| `tests/rider.test.js` | The movement layer: hands on the bar and on the board, handle pass in a spin, balance on a rail, no jumps. Needs a local three.js r147 (`analysis/browser-vendor` or `CCP_BROWSER_VENDOR`), else skipped. |
| `tests/arcade.test.js` | Arcade rules: too slow = off the rail, balance needed, losing the handle in a corner on either side and the advice before it, jump heights, 180/360, combos, run of 1 or more laps, and that the realistic mode is unchanged. |
| `tests/copenhagen_cable_park_sim_validation.js` | Headless validation against the physics report (straight case, edge manoeuvre, time-step convergence, energy residual, pop, sensitivity, starts, release limit, corners, wind, tricks, rails). |
| `analysis/` | CCP layout and obstacle analyses (source material). |
| `docs/` | "Physics and Simulation of a Cable-Park Wakeboard Rider" report. |

## Build and test

```bash
python3 build.py
python3 tests/test_build.py
node --test tests/simulation_lifecycle.test.js tests/build_smoke.test.js tests/oe_geometry.test.js tests/demo_autopilot.test.js tests/arcade.test.js
node tests/copenhagen_cable_park_sim_validation.js
```

On Windows, use `python` if `python3` is unavailable. The build reads and writes UTF-8 explicitly.
The physics validation imports `src/physics.js` directly and exits with an error on failed checks.
It checks finite state and non-negative tension at every step, steady planing, time-step convergence
(2% peak speed / 5% peak tension), a 5% energy-residual budget, starts, release, corners, wind,
tricks and rail exits. These are regression limits, not measured accuracy claims. The built-file
smoke test separately rejects stale artifacts and checks that their embedded physics matches source.

## Simulation setup and reset

`createSim(options)` owns an independent copy of its physics constants and layout. Supported options:
`physics` and `layout` (partial overrides), `cableKmh`, `wind`, `obstaclesOn`, `releaseN`,
`footShift`, `startMode` (`slide` or `jump`), and optional `initial` physical conditions.
Arrays in overrides replace the default arrays; they are copied, not shared between runs.

```js
const { createSim } = require('./src/physics.js');
const sim = createSim({
  wind: 0,
  obstaclesOn: false,
  physics: { DT: 1 / 480 },
});
sim.step();
sim.reset();
```

Construction and `reset()` use the same initialization path. Reset keeps live settings, clears
held simulation commands, run history, contact state and diagnostics, and returns time to zero
without taking a hidden physics step. The browser also clears its input and display history.
Run records such as `rider`, `line` and `out` are replaced; read them from `sim` after resetting.

For a headless scenario, pass `initial: { carrierS, rider: { x, y, z, vx, vy, vz, psi, ... } }`
to construction, or pass that same object to `sim.reset(initial)`. Rider fields are physical
positions, velocities, angles and pose values in the model's SI coordinates. Omitted fields
use the dock pose defaults. The simulator initializes the carrier, tow point, line geometry,
controls, contact memory and energy bookkeeping together. Custom scenarios disable the automatic
dock jump and extra start stroke. Forces/work start at zero and are evaluated on the first step.
Calling `reset()` again replays the copied scenario. `setStartMode('slide' | 'jump')` clears the
custom scenario; the following reset starts from the selected dock position.

## Controls (realistic mode)

- ← / → (A/D): lean. ↑ / ↓: pop / crouch. On a phone ◀ and ▶ sit in the lower corners of the view, crouch and pop above ▶, spins and grabs above ◀; on its side the toolbar is one row.
- W / S: nose / tail grab in the air. Q / R: spin left / right.
- Space: pause. `.`: single step.

## Drone flyby (demo)

**DRONE FLYBY** on the start screen (or `D` there, or the URL hash `#flyby`) starts a demo: a director camera
flies over the park while a demo rider runs the course on his own. The rider is `createAutopilot(sim)` in
`src/physics.js`; it sets only the player's inputs (lean, legs, spin, grab) and follows `DEMO_PLAN`: a popped
tail grab off the OC left ramp, a 360 to the right with a nose grab off the OI kicker (crossed 26° to the right) and a
boardslide on the OA rising rail. Each corner is ridden with the technique in `DEMO_CORNERS` (edge-out, set-up line
outside the cable, carve in), chosen so the largest line force over a lap is as small as possible (min-max) while the
rider stays at or below 38 km/h before and after the corners and on the run-up to OA (run-ups to jumps exempt):
≈0.95 kN at TA with a smooth last turn (rope slack ≈0.75 s, taking up at ≈3.5 kN/s), 8.4 m outside the cable at TD.
Without features, `FREE_RIDE_CORNERS` gives ≈0.72 kN at ≤38 km/h.
Analysis, trade-offs and limits: `docs/corner_minmax.md` (scripts in `tools/corner_minmax/`).
While the demo runs the cable speed is 30 km/h and
the release limit 2.5 kN (`DEMO_SETTINGS`); both are given back afterwards. Airtime plays in slow motion, tricks
are called out on screen, and after a fall the ride restarts by itself. The camera is one continuously flying drone with no cuts: it opens with a spiral sweep round the park that closes in
on the rider, then flies like a real drone (top speed 80 km/h, limited acceleration) between chase, orbit, side,
high, hover-ahead and low framings, keeping to the inside of the cable loop so its path is shorter than the rider's.
Ahead of each demo feature it flies to a vantage point beside the feature on the inside and films the trick from there.
Its speed is shown in the demo bar. Esc, a riding key or
**Take control** hands the rider to the player mid-ride.

## Limits

Obstacle positions carry ≈5–10 m uncertainty. No obstacle size is measured: the report's dimensions are photo estimates, and the layout of parts inside a group (e.g. OF's section lengths) is read from generated illustrations. Several parameters are assumed and marked as such in `PHYS`. The report's reference numbers come from an illustrative point-mass model, not measurements.
