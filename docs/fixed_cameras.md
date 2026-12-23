# Fixed obstacle cameras and live file export

There is one camera per obstacle **group**, OA–OI (not one per sub-part). Each is
mounted to the side of the group's main obstacle. Its horizontal sight line stays
perpendicular to the obstacle's travel axis. Position, aim and field of view do
not follow the rider or change automatically.

## Open and configure

Open **Graphs & log → Settings → Advanced · Obstacle cameras**. Select a camera
and click **View camera**. The main viewport letterboxes to the sensor's 16:9
aspect ratio instead of changing the field of view when the window changes.

Height, side distance, side of travel, aim height, aim along the obstacle, and
horizontal FOV are editable. Moving the aim along the obstacle also moves the
mount along its axis, preserving the perpendicular side view. Heights are metres
above the model's mean water level; distances and along-axis offsets are metres.

Mounts are remembered in the browser when local storage is available. **Save
camera scenario** / **Load camera scenario** round-trip the mount settings as
JSON. Activation is independent of camera selection and is never restored at
startup. All nine export checkboxes start unchecked. Mount changes and scenario
loading are locked during a capture session.

## Start the local helper

From the repository root:

```powershell
python build.py
python tools/camera_server.py --output recordings
```

Open the localhost URL printed by the helper (normally
`http://127.0.0.1:8765/`). Run the simulation at 1×, select the cameras to export,
then click **Start export** in the advanced camera menu. Viewing another camera,
closing the settings panel, and resizing the viewport do not change capture.

The helper requires a working FFmpeg with an HEVC encoder. It checks PATH and an
already-installed `imageio-ffmpeg` binary; it does not download dependencies.
`--ffmpeg PATH` selects a binary explicitly. `--encoder auto` tries NVIDIA,
Intel, AMD and then software x265, probing actual encoder initialization before
use. `--encoder libx265` forces software encoding. The default target bitrate is
60 Mbit/s; change it with `--bitrate 100M`, for example. This is a target bitrate,
not a promise of byte-identical GoPro file sizes.

The browser exports exactly 3840×2160 at 60 frames per simulated second.
Export forces normal-time demo playback as well, disabling its airborne slow
motion. The ordinary viewer keeps its existing graphics settings; GPU capture
resolution does not depend on window size, device pixel ratio or auto quality.
Annotations, grid, rider trail and UI overlays are absent from exported images.

## Output contract (BearVision integration is deferred)

Each export run creates a unique session directory containing:

| File | Meaning |
| --- | --- |
| `session.json` | Session state, failure reason, UTC anchor, profile and mounts |
| `OA_000000.mp4` | Finalized HEVC/hvc1, 8-bit yuv420p video, no audio |
| `OA_000000.json` | Matching camera and per-frame timestamps |
| `OA_000000.ready.json` | Published last, declaring the video and JSON ready |

Each full segment has exactly 3,600 unique images (60 seconds at 60 fps). A short
final segment is written when capture stops, pauses, resets or the tab becomes
hidden. Resume requires another **Start export**, with a new session and UTC
anchor. Export checkboxes remain as selected until the page is reloaded.

Consumers should watch for `*.ready.json` and use the filenames inside it.
Working video streams and unfinished MP4/JSON files end in `.partial`. A video and
its metadata are completely written before its ready marker appears. Videos are
encoded while the following segment is being captured. Two shared encoder
workers bound concurrent encoding; the five-minute deadline includes waiting in
that queue and is measured from the oldest frame in the segment.

The helper anchors the session to the host's UTC clock. For global frame index
`i`, simulation time is `simStart + i/60` and UTC is `utcStart + i/60 seconds`.
This is simulation-derived time, not HTTP arrival or encoding completion time.
Each metadata frame includes:

- `frameIndex`: zero-based index across the session for that camera.
- `segmentFrameIndex` and `pts`: zero-based position inside this video.
- `simTime`: simulation seconds, including the simulation-time start offset.
- `utcEpochUs`: integer Unix UTC microseconds, rounded from the rational 60 Hz clock.
- `utc`: the same UTC instant in ISO 8601 with a `Z` suffix.

Metadata `ptsTimeBase` is `[1, 60]`. MP4 sample times use a 60,000 Hz track clock,
with 1,000 ticks per frame, starting at zero in each file. Use the metadata for
absolute per-frame UTC; MP4 creation time alone is not sufficient. There is no
GoPro GPMF telemetry or emulated GoPro filename protocol.

## Timing and failure behavior

Captures occur after every four 240 Hz physics steps, including intermediate
states when a display frame advances more than four physics steps. Every
selected camera captures the same simulation state and uses the same UTC
anchor. An initial frame is captured at the session's simulation-time origin.

A frame gap, duplicate, invalid dimensions, incorrect simulation timestamp,
capture/upload overflow, failed encoder, stalled client, or export delay beyond
five minutes marks the session **failed**. The UI reports the failure explicitly.
The exporter never fills missing frames with duplicates or quietly changes its
resolution or frame rate. Already published files remain available; consumers
must also inspect `session.json` when deciding whether the whole test passed.
Failed `.partial` files are retained for diagnosis and can be removed after the
helper stops. Exports are ignored by Git.

Capture freezes simulation advancement during setup and shader warmup, before
establishing the UTC anchor. Simulation backlog is retained rather than silently
discarded. Capture fails if it falls more than five seconds behind wall time.
A hidden/closed tab
ends capture; if the browser disappears without a final request the helper marks
the session failed after 30 seconds without frames.

4K60 render/capture/HEVC throughput depends on the host and the number of active
cameras. An encoder initialization probe is not a sustained 4K60 capacity test.
Activate cameras individually to measure the host's capacity; overload is a
failed test, not a successful lower-frame-rate recording.

On the development host (Intel Iris Xe, Edge), short 4K60 files were produced,
but a sustained one-minute browser capture did **not** pass: the native video
encoder fell behind until 120 frames were pending, 113 of them awaiting encoding.
Low graphics quality did not resolve this. The current implementation therefore
does not establish sustained live 4K60 capacity on this host. The separate real
HEVC minute-boundary tests use small fixtures, and must not be read as a 4K60
throughput benchmark.

## Optical fidelity and limits

The profile targets HERO13 Black, 4K, 16:9, 60p, Linear, stabilization off. GoPro
documents [4K60 Linear availability](https://community.gopro.com/s/article/HERO13-Black-HDR-Video?language=en_US)
and describes [Linear as removing barrel distortion](https://community.gopro.com/s/article/What-is-Linear-Field-Of-View-FOV?language=en_US).

Projection is an **approximate rectilinear pinhole model**. The initial 92°
horizontal FOV is an uncalibrated estimate, explicitly exposed in the UI and
metadata. There is no claim that it reproduces a measured HERO13 intrinsic
matrix, lens warp, exposure, rolling shutter, sensor noise, motion blur, HDR or
GoPro color processing. Exact framing requires calibration against an actual
recording with the intended physical-camera settings.

Where supported, WebCodecs captures frames through the browser's native AVC
encoder, requesting hardware acceleration and an Annex B stream with a keyframe
at each minute boundary. Other browsers use quality-0.97 JPEG snapshots. Frames
are uploaded in ordered batches and FFmpeg encodes the final HEVC MP4s. The
output packet count, timestamps and dimensions are verified before publication.
That intermediate compression and the simulator's
existing estimated geometry/materials are relevant when interpreting vision
accuracy; passing this test alone does not establish real-camera accuracy.

## Verification

```powershell
python build.py
node --test tests/fixed_cameras.test.js tests/build_smoke.test.js
python tests/test_camera_server.py
# With helper running on port 8767 and Playwright available:
node tests/fixed_cameras.browser.cjs
```

Geometry tests check all nine cameras, perpendicularity, fixed mounts,
serialization without activation, framing and clock math. Export tests run real
HEVC encoding with small fixtures to check a complete 3,600-frame minute, exact
packet count, segment boundaries, UTC continuity, short final clips and encoder
failure. The browser acceptance script checks menu behavior, mount persistence,
startup deactivation, desktop/mobile layout and a short real-resolution export.
