"""Exercise actual HEVC encoding, minute boundaries, UTC metadata and failure paths."""
import importlib.util
import json
from pathlib import Path
import subprocess
import struct
import tempfile
import time
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("camera_server", Path(__file__).resolve().parents[1] / "tools/camera_server.py")
camera = importlib.util.module_from_spec(spec)
spec.loader.exec_module(camera)


class CameraExportTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Encoding tests use tiny images; production enforces 3840x2160 and 3600 frames/minute.
        cls.ffmpeg = camera.find_ffmpeg()
        cls.jpeg = subprocess.run([cls.ffmpeg, "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
            "color=c=blue:size=64x36:rate=60", "-frames:v", "1", "-f", "image2pipe", "-c:v", "mjpeg", "-"],
            capture_output=True, check=True).stdout
        cls.avc = subprocess.run([cls.ffmpeg, "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
            "color=c=blue:size=64x36:rate=60", "-frames:v", "1", "-c:v", "libx264", "-preset", "ultrafast",
            "-tune", "zerolatency", "-g", "1", "-f", "h264", "-"], capture_output=True, check=True).stdout

    def setUp(self):
        test_root = Path(__file__).resolve().parents[1] / "recordings" / "test-temp"
        test_root.mkdir(parents=True, exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(prefix="ccp-camera-test-", dir=test_root)
        self.service = camera.CameraService(self.temp.name, self.ffmpeg)

    def tearDown(self):
        self.service.close()
        self.temp.cleanup()

    def payload(self, ids=("OA",)):
        return {"simStart": 12.5, "profile": {"width": camera.WIDTH, "height": camera.HEIGHT, "fps": 60,
            "segmentSeconds": 60, "codec": "hevc", "lens": "Linear", "stabilization": False},
            "cameras": [{"id": i, "mount": {"height": 2.5}} for i in ids]}

    def wait_complete(self, session):
        deadline = time.monotonic() + 30
        while session.pending and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertEqual(session.pending, 0)
        self.assertIsNone(session.error)
        self.assertEqual(session.state, "complete")

    def test_real_hevc_minute_boundary_and_partial_final_segment(self):
        with patch.object(camera, "WIDTH", 64), patch.object(camera, "HEIGHT", 36):
            s = self.service.create(self.payload())
            s.anchor(12.5)
            anchor = s.utc_start_us
            # Feed a complete minute quickly, representing frames captured over that minute.
            s.wall_start -= 61
            for n in range(3602):
                s.add_frame("OA", n, 12.5 + n / 60, self.jpeg)
            s.stop("paused")
            self.wait_complete(s)
            markers = sorted(s.directory.glob("*.ready.json"))
            self.assertEqual(len(markers), 2)
            first = json.loads((s.directory / "OA_000000.json").read_text())
            last = json.loads((s.directory / "OA_000001.json").read_text())
            self.assertEqual((first["frameCount"], first["durationSeconds"]), (3600, 60))
            self.assertEqual(last["frameCount"], 2)
            self.assertEqual(last["frames"][0]["frameIndex"], 3600)
            self.assertEqual(last["frames"][0]["segmentFrameIndex"], 0)
            self.assertEqual(last["frames"][0]["utcEpochUs"], anchor + 60_000_000)
            self.assertEqual(last["frames"][0]["simTime"], 72.5)
            self.assertEqual(first["frames"][0]["utcEpochUs"], anchor)
            self.assertEqual(first["frames"][1]["utcEpochUs"] - anchor, 16667)
            # Inspect real MP4 packets: no frames dropped or duplicated by the encoder.
            result = subprocess.run([self.ffmpeg, "-hide_banner", "-i", str(s.directory / "OA_000000.mp4"),
                "-map", "0:v:0", "-c", "copy", "-f", "framecrc", "-"], capture_output=True, check=True)
            self.assertEqual(len([l for l in result.stdout.splitlines() if l and not l.startswith(b"#")]), 3600)
            self.assertIn(b"hevc", result.stderr)
            self.assertIn(b"64x36", result.stderr)
            self.assertIn(b"60 fps", result.stderr)
            self.assertIn(b"00:01:00.00", result.stderr)
            self.assertFalse(list(s.directory.glob("*.partial")))

    def test_frame_validation_rejects_wrong_size_sequence_and_timestamp(self):
        s = self.service.create(self.payload())
        s.anchor(12.5)
        with self.assertRaisesRegex(ValueError, "3840x2160"):
            s.add_frame("OA", 0, 12.5, self.jpeg)
        with self.assertRaisesRegex(ValueError, "gap or duplicate"):
            s.add_frame("OA", 1, 12.5 + 1 / 60, self.jpeg)
        with self.assertRaisesRegex(ValueError, "timestamp"):
            s.add_frame("OA", 0, 13, self.jpeg)
        with self.assertRaisesRegex(ValueError, "complete JPEG"):
            camera.jpeg_size(b"bad")
        self.assertEqual(s.streams["OA"]["next"], 0)

    def test_annex_b_transport_decodes_across_minute_boundary(self):
        with patch.object(camera, "WIDTH", 64), patch.object(camera, "HEIGHT", 36):
            payload = self.payload()
            payload["profile"]["transport"] = "avc-annexb"
            s = self.service.create(payload)
            s.anchor(12.5)
            s.wall_start -= 61
            for index in range(3601):
                s.add_frame("OA", index, 12.5 + index / 60, self.avc)
            s.stop("paused")
            self.wait_complete(s)
            self.assertEqual(s.ready, 2)
            self.assertEqual(json.loads((s.directory / "OA_000000.json").read_text())["frameCount"], 3600)
            self.assertEqual(json.loads((s.directory / "OA_000001.json").read_text())["frameCount"], 1)

    def test_encoder_failure_is_visible_and_does_not_publish_ready_files(self):
        with patch.object(camera, "WIDTH", 64), patch.object(camera, "HEIGHT", 36):
            s = self.service.create(self.payload())
            s.anchor(12.5)
            s.add_frame("OA", 0, 12.5, self.jpeg)
            with patch.object(camera.subprocess, "run", return_value=subprocess.CompletedProcess([], 1, b"", b"encoder failed")):
                s.stop("stopped")
                deadline = time.monotonic() + 5
                while s.pending and time.monotonic() < deadline:
                    time.sleep(0.01)
            self.assertEqual(s.state, "failed")
            self.assertIn("encoder failed", s.error)
            self.assertFalse(list(s.directory.glob("*.ready.json")))
            self.assertEqual(json.loads((s.directory / "session.json").read_text())["state"], "failed")

    def test_stalled_capture_and_overdue_encoding_fail_the_session(self):
        s = self.service.create(self.payload())
        s.anchor(12.5)
        s.last_activity -= 31
        s.check_deadlines()
        self.assertEqual(s.state, "failed")
        self.assertIn("stopped delivering", s.error)
        s2 = self.service.create(self.payload())
        s2.tasks.add(("OA", 0, time.monotonic() - 1))
        s2.check_deadlines()
        self.assertEqual(s2.state, "failed")
        self.assertIn("five-minute", s2.error)

    def test_two_cameras_share_utc_and_keep_independent_sequences(self):
        with patch.object(camera, "WIDTH", 64), patch.object(camera, "HEIGHT", 36):
            s = self.service.create(self.payload(("OA", "OI")))
            s.anchor(12.5)
            for n in range(12):
                for name in ("OA", "OI"):
                    s.add_frame(name, n, 12.5 + n / 60, self.jpeg)
            s.stop("reset")
            self.wait_complete(s)
            a = json.loads((s.directory / "OA_000000.json").read_text())
            b = json.loads((s.directory / "OI_000000.json").read_text())
            self.assertEqual(a["frames"], b["frames"])
            self.assertEqual(a["cameraId"], "OA")
            self.assertEqual(b["cameraId"], "OI")
            self.assertEqual(s.ready, 2)

    def test_batched_frames_preserve_order_and_reject_truncated_payloads(self):
        with patch.object(camera, "WIDTH", 64), patch.object(camera, "HEIGHT", 36):
            s = self.service.create(self.payload())
            s.anchor(12.5)
            packet = struct.pack(">I", 8) + (struct.pack(">I", len(self.jpeg)) + self.jpeg) * 8
            s.add_batch("OA", 0, 12.5, packet)
            self.assertEqual(s.streams["OA"]["next"], 8)
            self.assertEqual([f["frameIndex"] for f in s.streams["OA"]["frames"]], list(range(8)))
            with self.assertRaisesRegex(ValueError, "Incomplete frame batch payload"):
                s.add_batch("OA", 8, 12.5 + 8 / 60, packet[:-5])
            self.assertEqual(s.streams["OA"]["next"], 8)
            s.fail("test finished")

    def test_profiles_camera_ids_and_parallel_sessions_are_checked(self):
        wrong = self.payload()
        wrong["profile"]["fps"] = 30
        with self.assertRaises(ValueError):
            self.service.create(wrong)
        with self.assertRaises(ValueError):
            self.service.create(self.payload(("../outside",)))
        s = self.service.create(self.payload(("OA", "OI")))
        with self.assertRaisesRegex(ValueError, "Another camera session"):
            self.service.create(self.payload())
        s.stop("cancelled")
        self.assertEqual(s.state, "complete")


if __name__ == "__main__":
    unittest.main()
