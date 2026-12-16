#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Exercise standalone CAMBI on VP9/WebM. Use --strict-ffprobe for deployment checks."""
import argparse
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

# One synthetic black keyframe. Reproduce with libvpx-vp9 and omit the IVF headers:
# ffmpeg -f lavfi -i color=black:s=320x180:r=24 -frames:v 1 -c:v libvpx-vp9 -threads 1 -f ivf - | tail -c +45
BLACK = bytes.fromhex("824983420013f00b360038241c184a00005061f6300000671a9a849ddc5a9baedf4d10")
PTS = [0, 42, 83, 125, 167, 208]


def element(tag, payload):
    # All fixture sizes fit in a two-byte EBML VINT.
    return bytes.fromhex(tag) + (0x4000 + len(payload)).to_bytes(2, "big") + payload


def webm(pts, durations=None):
    header = element("1a45dfa3", element("4282", b"webm") + element("4287", b"\x04"))
    info = element("1549a966", element("2ad7b1", (1_000_000).to_bytes(3, "big")) +
                   element("4d80", b"test") + element("5741", b"test"))
    video = element("e0", element("b0", b"\x01\x40") + element("ba", b"\xb4"))
    track = element("d7", b"\x01") + element("73c5", b"\x01") + element("83", b"\x01")
    track += element("86", b"V_VP9") + element("23e383", (41_666_666).to_bytes(4, "big")) + video
    tracks = element("1654ae6b", element("ae", track))
    cluster = element("e7", b"\x00")
    for i, time in enumerate(pts):
        block = b"\x81" + time.to_bytes(2, "big")
        if durations is None:  # SimpleBlock uses the track's DefaultDuration.
            cluster += element("a3", block + b"\x80" + BLACK)
        else:  # BlockGroup carries an explicit BlockDuration in milliseconds.
            cluster += element("a0", element("a1", block + b"\x00" + BLACK) + element("9b", bytes([durations[i]])))
    return header + element("18538067", info + tracks + element("1f43b675", cluster))


class WebmTimingTests(unittest.TestCase):
    def score(self, pts, durations=None, reject=False):
        with tempfile.TemporaryDirectory() as directory:
            source, output = Path(directory) / "input.webm", Path(directory) / "result.json"
            source.write_bytes(webm(pts, durations))
            if args.strict_ffprobe:
                raw = subprocess.check_output([
                    args.strict_ffprobe, "-v", "error", "-err_detect", "explode", "-f", "matroska",
                    "-i", str(source), "-show_entries", "stream=time_base:frame=best_effort_timestamp,duration",
                    "-of", "json"], timeout=30)
                probe = json.loads(raw)
                self.assertEqual(probe["streams"][0]["time_base"], "1/1000")
                self.assertEqual([f["best_effort_timestamp"] for f in probe["frames"]], pts)
                self.assertEqual([f["duration"] for f in probe["frames"]], durations or [41] * 6)
            command = [args.binary, "--metric", "cambi", "--distorted", str(source), "--output", str(output),
                       "--backend", args.backend, "--decode-threads", "1"]
            if args.backend != "cpu":
                command.append("--verify-cpu")
            if args.vendor:
                command.extend(["--vendor", args.vendor])
            run = subprocess.run(command, text=True, capture_output=True, timeout=120)
            if reject:
                self.assertNotEqual(run.returncode, 0)
                self.assertIn("timestamps are nonmonotone or overlapping", run.stderr)
                self.assertFalse(output.exists())
                self.assertFalse(list(output.parent.glob("result.json.partial.*")))
                return
            self.assertEqual(run.returncode, 0, run.stderr)
            result = json.loads(output.read_text())
            self.assertEqual(result["backend"], args.backend)
            self.assertEqual(result["coverage"]["scoredFrames"], 6)
            frames = result["frames"]
            self.assertEqual(len(frames), 6)
            for i, frame in enumerate(frames):
                self.assertAlmostEqual(frame["timeSeconds"], pts[i] / 1000, places=9)
            return result

    def test_default_duration_and_gap(self):
        # First measure with ample space between frames. Stock libav can round up
        # to 42 ms and must reject overlapping intervals. Production requires 41.
        gap = self.score([0, 42, 584, 626, 668, 710])
        duration = gap["frames"][0]["durationSeconds"]
        self.assertIn(duration, (0.041,) if args.strict_ffprobe else (0.041, 0.042))
        self.assertEqual([f["durationSeconds"] for f in gap["frames"]], [duration] * 6)
        self.assertAlmostEqual(gap["coverage"]["endTimeSeconds"], 0.710 + duration, places=9)
        if duration == 0.042:
            self.score(PTS, reject=True)
        else:
            result = self.score(PTS)
            self.assertEqual([f["durationSeconds"] for f in result["frames"]], [0.041] * 6)
            self.assertAlmostEqual(result["coverage"]["endTimeSeconds"], 0.249, places=9)

    def test_explicit_durations(self):
        durations = [41, 40, 41, 41, 41, 41]
        result = self.score(PTS, durations)
        self.assertEqual([f["durationSeconds"] for f in result["frames"]], [d / 1000 for d in durations])
        self.assertAlmostEqual(result["coverage"]["endTimeSeconds"], 0.249, places=9)

    def test_refuse_one_tick_overlap_duplicate_and_reverse(self):
        for third in (83, 42, 40):
            with self.subTest(third=third):
                pts = PTS.copy()
                pts[2] = third
                self.score(pts, [41, 42, 41, 41, 41, 41], reject=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", required=True)
    parser.add_argument("--backend", choices=("cpu", "cuda", "vulkan"), default="cpu")
    parser.add_argument("--vendor", choices=("amd", "nvidia"))
    parser.add_argument("--strict-ffprobe", help="Require 41 ms defaults and compare against this strict ffprobe")
    args, remaining = parser.parse_known_args()
    unittest.main(argv=[__file__, *remaining])
