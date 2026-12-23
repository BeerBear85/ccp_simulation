"""Serve the simulator and export fixed-camera frames to minute-long HEVC MP4s.

Run: python tools/camera_server.py --output recordings
Only Python's standard library and a working FFmpeg HEVC encoder are required.
An installed imageio-ffmpeg binary is also discovered, without downloading anything.
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
from pathlib import Path
import secrets
import shutil
import socket
import struct
import subprocess
import threading
import time
from urllib.parse import parse_qs, urlsplit
import uuid

ROOT = Path(__file__).resolve().parents[1]
WIDTH, HEIGHT, FPS, SEGMENT_FRAMES = 3840, 2160, 60, 3600
MAX_LATENCY = 300  # from the oldest frame in a segment to publication
MAX_FRAME_BYTES = 16 * 1024 * 1024


def utc_iso(epoch_us):
    return datetime.fromtimestamp(epoch_us / 1_000_000, timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")


def atomic_json(path, value):
    tmp = path.with_suffix(path.suffix + ".partial")
    tmp.write_text(json.dumps(value, indent=2, allow_nan=False), encoding="utf-8")
    os.replace(tmp, path)


def jpeg_size(data):
    """Read JPEG SOF dimensions without a third-party image decoder."""
    if not data.startswith(b"\xff\xd8") or not data.endswith(b"\xff\xd9"):
        raise ValueError("Expected a complete JPEG frame")
    pos = 2
    while pos + 4 <= len(data):
        if data[pos] != 255:
            raise ValueError("Invalid JPEG marker")
        while pos < len(data) and data[pos] == 255:
            pos += 1
        marker = data[pos]
        pos += 1
        if marker in (0xD8, 0xD9) or 0xD0 <= marker <= 0xD7:
            continue
        length = struct.unpack_from(">H", data, pos)[0]
        if length < 2 or pos + length > len(data):
            raise ValueError("Invalid JPEG segment")
        if marker in (0xC0, 0xC1, 0xC2):
            if length < 8:
                break
            height, width = struct.unpack_from(">HH", data, pos + 3)
            return width, height
        if marker == 0xDA:
            break
        pos += length
    raise ValueError("JPEG frame has no supported SOF dimensions")


def find_ffmpeg(explicit=None):
    candidates = [explicit] if explicit else [shutil.which("ffmpeg")]
    if not explicit:
        try:
            import imageio_ffmpeg
            candidates.append(imageio_ffmpeg.get_ffmpeg_exe())
        except (ImportError, RuntimeError):
            pass
    for binary in candidates:
        if not binary:
            continue
        try:
            result = subprocess.run([binary, "-version"], capture_output=True, timeout=15)
            if result.returncode == 0:
                return str(binary)
        except (OSError, subprocess.TimeoutExpired):
            continue
    raise RuntimeError("No working FFmpeg found. Install FFmpeg with HEVC support or pass --ffmpeg PATH.")


def encoder_options(encoder):
    if encoder == "libx265":
        return ["-preset", "ultrafast", "-x265-params", "pools=2:frame-threads=2:log-level=error"]
    if encoder == "hevc_nvenc":
        return ["-preset", "p1"]
    return []


def choose_encoder(ffmpeg, requested="auto"):
    candidates = [requested] if requested != "auto" else ["hevc_nvenc", "hevc_qsv", "hevc_amf", "libx265"]
    if any(c not in ("hevc_nvenc", "hevc_qsv", "hevc_amf", "libx265") for c in candidates):
        raise ValueError("Unsupported HEVC encoder")
    for encoder in candidates:
        try:
            probe = subprocess.run([ffmpeg, "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
                "color=size=128x128:rate=60", "-frames:v", "1", "-c:v", encoder,
                *encoder_options(encoder), "-f", "null", "-"], capture_output=True, timeout=20)
            if probe.returncode == 0:
                return encoder
        except subprocess.TimeoutExpired:
            continue
    raise RuntimeError("FFmpeg could not initialize a HEVC encoder. Try --encoder libx265.")


class CameraSession:
    def __init__(self, service, payload):
        profile = payload.get("profile", {})
        if any(profile.get(k) != v for k, v in {"width": WIDTH, "height": HEIGHT, "fps": FPS,
                "segmentSeconds": 60, "codec": "hevc", "lens": "Linear", "stabilization": False}.items()):
            raise ValueError("Expected the 3840x2160, 60p Linear/HEVC camera profile")
        if profile.get("transport", "jpeg") not in ("jpeg", "avc-annexb"):
            raise ValueError("Unsupported camera frame transport")
        cameras = payload.get("cameras", [])
        ids = [c.get("id") for c in cameras]
        if not ids or len(ids) > 9 or len(set(ids)) != len(ids) or any(i not in ["O" + c for c in "ABCDEFGHI"] for i in ids):
            raise ValueError("Select unique cameras OA through OI")
        self.sim_start = float(payload["simStart"])
        if not math.isfinite(self.sim_start):
            raise ValueError("Invalid simulation start time")
        self.service = service
        self.id = uuid.uuid4().hex
        self.directory = service.output / self.id
        self.directory.mkdir(parents=True)
        self.lock = threading.RLock()
        self.profile, self.cameras = profile, cameras
        self.utc_start_us = time.time_ns() // 1000
        self.wall_start = time.monotonic()
        self.last_activity = self.wall_start
        self.anchored = False
        self.capture_wall_seconds = None
        self.state, self.error, self.reason = "starting", None, None
        self.ready, self.pending = 0, 0
        self.tasks = set()
        self.streams = {i: {"next": 0, "file": None, "frames": [], "part": 0} for i in ids}
        self._manifest()

    def _manifest(self):
        atomic_json(self.directory / "session.json", {"version": 1, "sessionId": self.id,
            "state": self.state, "error": self.error, "reason": self.reason,
            "utcStart": utc_iso(self.utc_start_us), "utcStartEpochUs": self.utc_start_us,
            "simStart": self.sim_start, "clock": "UTC anchor + frameIndex/60; simulation-derived, not receipt time",
            "profile": self.profile, "cameras": self.cameras, "encoder": self.service.encoder,
            "targetBitrate": self.service.bitrate, "ready": self.ready,
            "captureWallSeconds": self.capture_wall_seconds,
            "frameCounts": {i: s["next"] for i, s in self.streams.items()}})

    def anchor(self, sim_start):
        with self.lock:
            if self.state != "starting" or self.anchored or not math.isfinite(float(sim_start)):
                raise ValueError("Session cannot be anchored")
            self.sim_start = float(sim_start)
            self.utc_start_us = time.time_ns() // 1000
            self.wall_start = self.last_activity = time.monotonic()
            self.anchored, self.state = True, "recording"
            self._manifest()

    def add_frame(self, camera_id, index, sim_time, data):
        with self.lock:
            if self.state != "recording":
                raise ValueError(self.error or "Session is not recording")
            if camera_id not in self.streams:
                raise ValueError("Camera is not active in this session")
            stream = self.streams[camera_id]
            if index != stream["next"]:
                raise ValueError("Frame sequence gap or duplicate; export must stop")
            expected = self.sim_start + index / FPS
            if not math.isfinite(sim_time) or abs(sim_time - expected) > 1e-6:
                raise ValueError("Frame simulation timestamp does not match its index")
            avc = self.profile.get("transport") == "avc-annexb"
            if avc:
                if not data.startswith((b"\x00\x00\x00\x01", b"\x00\x00\x01")):
                    raise ValueError("Expected an Annex B AVC frame")
            elif jpeg_size(data) != (WIDTH, HEIGHT):
                raise ValueError("Captured frame must be 3840x2160")
            self.last_activity = time.monotonic()
            lag = self.last_activity - self.wall_start - index / FPS
            if lag > MAX_LATENCY - 60 or lag < -5:
                raise ValueError("Frame delivery is not running in real time")
            if stream["file"] is None:
                stem = f"{camera_id}_{stream['part']:06d}"
                stream["source"] = self.directory / (stem + (".h264.partial" if avc else ".mjpeg.partial"))
                stream["file"] = stream["source"].open("wb")
            stream["file"].write(data)
            epoch_us = self.utc_start_us + (index * 1_000_000 + FPS // 2) // FPS
            stream["frames"].append({"frameIndex": index, "segmentFrameIndex": len(stream["frames"]),
                "simTime": expected, "pts": len(stream["frames"]), "utcEpochUs": epoch_us, "utc": utc_iso(epoch_us)})
            stream["next"] += 1
            if len(stream["frames"]) == SEGMENT_FRAMES:
                self._close_segment(camera_id)

    def _close_segment(self, camera_id):
        stream = self.streams[camera_id]
        if stream["file"] is None:
            return
        stream["file"].close()
        stream["file"] = None
        frames = stream["frames"]
        stream["frames"] = []
        part = stream["part"]
        stream["part"] += 1
        source = stream["source"]
        deadline = self.wall_start + frames[0]["frameIndex"] / FPS + MAX_LATENCY
        self.pending += 1
        self.tasks.add((camera_id, part, deadline))
        self.service.pool.submit(self._encode, camera_id, part, source, frames, deadline)

    def add_batch(self, camera_id, index, sim_time, data):
        if len(data) < 4:
            raise ValueError("Incomplete frame batch")
        count = struct.unpack_from(">I", data, 0)[0]
        if not 1 <= count <= 8:
            raise ValueError("Invalid frame batch count")
        frames, pos = [], 4
        for _ in range(count):
            if pos + 4 > len(data):
                raise ValueError("Incomplete frame batch header")
            size = struct.unpack_from(">I", data, pos)[0]
            pos += 4
            if size == 0 or pos + size > len(data):
                raise ValueError("Incomplete frame batch payload")
            frames.append(data[pos:pos + size])
            pos += size
        if pos != len(data):
            raise ValueError("Unexpected trailing frame batch data")
        with self.lock:
            for offset, frame in enumerate(frames):
                self.add_frame(camera_id, index + offset, sim_time + offset / FPS, frame)

    def _encode(self, camera_id, part, source, frames, deadline):
        stem = f"{camera_id}_{part:06d}"
        video = self.directory / (stem + ".mp4")
        partial = self.directory / (stem + ".mp4.partial")
        metadata = self.directory / (stem + ".json")
        try:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise RuntimeError("Video export exceeded the five-minute latency budget")
            avc = self.profile.get("transport") == "avc-annexb"
            input_options = ["-fflags", "+genpts", "-r", str(FPS), "-f", "h264"] if avc else ["-f", "mjpeg", "-framerate", str(FPS)]
            command = [self.service.ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-threads", "2",
                *input_options, "-i", str(source), "-an", "-frames:v", str(len(frames)),
                "-c:v", self.service.encoder, *encoder_options(self.service.encoder), "-b:v", self.service.bitrate,
                "-pix_fmt", "yuv420p", "-vf", "scale=in_range=full:out_range=tv", "-color_range", "tv",
                "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-g", str(FPS),
                "-bf", "0", "-tag:v", "hvc1", "-video_track_timescale", "60000", "-fps_mode", "passthrough",
                "-metadata", "creation_time=" + frames[0]["utc"], "-movflags", "+faststart", "-f", "mp4", str(partial)]
            result = subprocess.run(command, capture_output=True, timeout=remaining)
            if result.returncode:
                raise RuntimeError("FFmpeg: " + result.stderr.decode("utf-8", errors="replace")[-2000:])
            # Verify the actual output, including native AVC input: never publish a
            # file whose dimensions or packet count merely match requested settings.
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise RuntimeError("Video export exceeded the five-minute latency budget")
            check = subprocess.run([self.service.ffmpeg, "-hide_banner", "-loglevel", "error", "-i", str(partial),
                "-map", "0:v:0", "-c", "copy", "-f", "framecrc", "-"], capture_output=True, timeout=remaining)
            summary = check.stdout.decode("utf-8", errors="replace").splitlines()
            packets = [line for line in summary if line and not line.startswith("#")]
            if check.returncode or len(packets) != len(frames) or not any(
                    line.startswith("#dimensions") and line.endswith(f"{WIDTH}x{HEIGHT}") for line in summary):
                raise RuntimeError("Encoded video dimensions or frame count do not match captured frames")
            for index, line in enumerate(packets):
                columns = [v.strip() for v in line.split(",")]
                if int(columns[2]) != index * 1000 or int(columns[3]) != 1000:
                    raise RuntimeError("Encoded video timestamps do not match 60p metadata")
            if time.monotonic() > deadline:
                raise RuntimeError("Video export exceeded the five-minute latency budget")
            record = {"version": 1, "sessionId": self.id, "cameraId": camera_id, "segmentIndex": part,
                "video": video.name, "width": WIDTH, "height": HEIGHT, "fps": FPS, "codec": "hevc",
                "frameCount": len(frames), "durationSeconds": len(frames) / FPS, "ptsTimeBase": [1, FPS],
                "utcStart": frames[0]["utc"], "utcEndExclusiveEpochUs": self.utc_start_us +
                    ((frames[-1]["frameIndex"] + 1) * 1_000_000 + FPS // 2) // FPS,
                "camera": next(c for c in self.cameras if c["id"] == camera_id), "profile": self.profile, "frames": frames}
            with self.lock:
                if self.error:
                    return
                atomic_json(metadata, record)
                os.replace(partial, video)
                # Consumers watch .ready.json, published last, never an unfinished video or metadata file.
                atomic_json(self.directory / (stem + ".ready.json"), {"video": video.name, "metadata": metadata.name,
                    "sessionId": self.id, "cameraId": camera_id, "frameCount": len(frames)})
                self.ready += 1
                source.unlink()
        except Exception as error:
            self.fail(str(error))
        finally:
            with self.lock:
                self.pending -= 1
                self.tasks.discard((camera_id, part, deadline))
                if self.state == "finishing" and self.pending == 0:
                    self.state = "complete"
                self._manifest()

    def stop(self, reason="stopped", error=None):
        with self.lock:
            if error:
                self.fail(error)
                return
            if self.state not in ("recording", "starting"):
                return
            self.state, self.reason = "finishing", reason
            self.capture_wall_seconds = time.monotonic() - self.wall_start
            for camera_id in self.streams:
                self._close_segment(camera_id)
            if self.pending == 0:
                self.state = "complete"
            self._manifest()

    def fail(self, message):
        with self.lock:
            if not self.error:
                self.error, self.state = str(message), "failed"
                for stream in self.streams.values():
                    if stream["file"]:
                        stream["file"].close()
                        stream["file"] = None
                self._manifest()

    def check_deadlines(self):
        with self.lock:
            now = time.monotonic()
            if self.state in ("starting", "recording") and now - self.last_activity > 30:
                self.fail("Capture client stopped delivering frames (tab closed or stalled)")
            if any(now > deadline for _, _, deadline in self.tasks):
                self.fail("Video export exceeded the five-minute latency budget")

    def status(self):
        with self.lock:
            return {"id": self.id, "state": self.state, "error": self.error, "ready": self.ready,
                "pending": self.pending, "directory": str(self.directory)}


class CameraService:
    def __init__(self, output, ffmpeg, encoder="libx265", bitrate="60M"):
        self.output, self.ffmpeg, self.encoder, self.bitrate = Path(output).resolve(), ffmpeg, encoder, bitrate
        self.token = secrets.token_urlsafe(32)
        self.sessions = {}
        self.lock = threading.Lock()
        self.pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="camera-encode")

    def create(self, payload):
        with self.lock:
            if any(s.state in ("starting", "recording", "finishing") for s in self.sessions.values()):
                raise ValueError("Another camera session is active or still finishing")
            session = CameraSession(self, payload)
            self.sessions[session.id] = session
            return session

    def close(self):
        for session in self.sessions.values():
            session.stop("helper shutdown")
        self.pool.shutdown(wait=True)


class Handler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def setup(self):
        super().setup()
        self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)

    def __init__(self, *args, service, **kwargs):
        self.service = service
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def json_response(self, value, status=200):
        body = json.dumps(value, allow_nan=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def valid_host(self):
        return self.headers.get("Host") in (f"127.0.0.1:{self.server.server_port}", f"localhost:{self.server.server_port}")

    def do_GET(self):
        path = urlsplit(self.path).path
        if not self.valid_host():
            return self.json_response({"error": "Use the localhost URL printed by the helper"}, 403)
        if path == "/camera-api/config":
            return self.json_response({"token": self.service.token, "encoder": self.service.encoder})
        if path.startswith("/camera-api/sessions/"):
            if self.headers.get("X-CCP-Token") != self.service.token:
                return self.json_response({"error": "Invalid helper token"}, 403)
            session = self.service.sessions.get(path.rsplit("/", 1)[-1])
            return self.json_response(session.status() if session else {"error": "Unknown session"}, 200 if session else 404)
        if path == "/":
            self.path = "/dist/copenhagen_cable_park_sim.html"
        elif path not in ("/dist/copenhagen_cable_park_sim.html", "/dist/copenhagen_cable_park_sim.frag.html"):
            return self.send_error(404)
        super().do_GET()

    def do_POST(self):
        session = None
        try:
            if not self.valid_host() or self.headers.get("X-CCP-Token") != self.service.token:
                return self.json_response({"error": "Invalid helper token or host"}, 403)
            origin = self.headers.get("Origin")
            if origin and origin != "http://" + self.headers.get("Host", ""):
                return self.json_response({"error": "Cross-origin writes are disabled"}, 403)
            parts = urlsplit(self.path)
            route = parts.path.strip("/").split("/")
            length = int(self.headers.get("Content-Length", "0"))
            max_body = MAX_FRAME_BYTES * 8 + 36 if len(route) >= 4 and route[3] == "batches" else MAX_FRAME_BYTES
            if length <= 0 or length > max_body:
                raise ValueError("Invalid request body size")
            data = self.rfile.read(length)
            if len(data) != length:
                raise ValueError("Incomplete request body")
            if route == ["camera-api", "sessions"]:
                session = self.service.create(json.loads(data))
                return self.json_response({"id": session.id})
            if len(route) >= 4 and route[:2] == ["camera-api", "sessions"]:
                session = self.service.sessions.get(route[2])
                if not session:
                    raise ValueError("Unknown session")
                if route[3] == "anchor" and len(route) == 4:
                    session.anchor(json.loads(data)["simStart"])
                elif route[3] == "stop" and len(route) == 4:
                    payload = json.loads(data)
                    session.stop(str(payload.get("reason", "stopped")), payload.get("error"))
                elif route[3] == "frames" and len(route) == 6:
                    session.add_frame(route[4], int(route[5]), float(parse_qs(parts.query)["simTime"][0]), data)
                elif route[3] == "batches" and len(route) == 6:
                    session.add_batch(route[4], int(route[5]), float(parse_qs(parts.query)["simTime"][0]), data)
                else:
                    raise ValueError("Unknown camera API route")
                return self.json_response(session.status())
            raise ValueError("Unknown camera API route")
        except (ValueError, KeyError, TypeError, OSError) as error:
            if session:
                session.fail(str(error))
            self.json_response({"error": str(error)}, 400)

    def log_message(self, message, *args):
        if "/frames/" not in str(args[0] if args else ""):
            super().log_message(message, *args)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "recordings")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--ffmpeg")
    parser.add_argument("--encoder", choices=["auto", "libx265", "hevc_nvenc", "hevc_qsv", "hevc_amf"], default="auto")
    parser.add_argument("--bitrate", default="60M")
    args = parser.parse_args()
    ffmpeg = find_ffmpeg(args.ffmpeg)
    encoder = choose_encoder(ffmpeg, args.encoder)
    if not (ROOT / "dist/copenhagen_cable_park_sim.html").exists():
        raise RuntimeError("Build the simulator first: python build.py")
    service = CameraService(args.output, ffmpeg, encoder, args.bitrate)
    server = ThreadingHTTPServer(("127.0.0.1", args.port), partial(Handler, service=service))
    server.daemon_threads = True
    shutdown = threading.Event()

    def watchdog():
        while not shutdown.wait(1):
            for session in list(service.sessions.values()):
                session.check_deadlines()

    threading.Thread(target=watchdog, daemon=True).start()
    print(f"Simulator: http://127.0.0.1:{server.server_port}/", flush=True)
    print(f"Output: {service.output}\nHEVC encoder: {encoder}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        shutdown.set()
        server.server_close()
        service.close()


if __name__ == "__main__":
    main()
