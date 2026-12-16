#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Exercise standalone CAMBI on VP9/WebM. Use --strict-ffprobe for deployment checks."""
import argparse
import json
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path

# One synthetic black keyframe. Reproduce with libvpx-vp9 and omit the IVF headers:
# ffmpeg -f lavfi -i color=black:s=320x180:r=24 -frames:v 1 -c:v libvpx-vp9 -threads 1 -f ivf - | tail -c +45
BLACK = bytes.fromhex("824983420013f00b360038241c184a00005061f6300000671a9a849ddc5a9baedf4d10")
PTS = [0, 42, 83, 125, 167, 208]
OVERLAP = "timestamps are nonmonotone or overlapping"
DISAGREEMENT = "Standalone CAMBI packet and frame timing disagree"


def element(tag, payload):
    # All fixture sizes fit in a two-byte EBML VINT.
    return bytes.fromhex(tag) + (0x4000 + len(payload)).to_bytes(2, "big") + payload


def webm(pts, durations=None, *, repeat=False, inferred=False, tick_ns=1_000_000):
    header = element("1a45dfa3", element("4282", b"webm") + element("4287", b"\x04"))
    info = element("1549a966", element("2ad7b1", tick_ns.to_bytes(3, "big")) +
                   element("4d80", b"test") + element("5741", b"test"))
    video = element("b0", b"\x01\x40") + element("ba", b"\xb4")
    if inferred:  # Video.FrameRate alone carries no authored duration.
        video += element("2383e3", struct.pack(">f", 24))
    track = element("d7", b"\x01") + element("73c5", b"\x01") + element("83", b"\x01")
    track += element("86", b"V_VP9")
    if not inferred:
        track += element("23e383", (41_666_666).to_bytes(4, "big"))
    track += element("e0", video)
    tracks = element("1654ae6b", element("ae", track))
    cluster = element("e7", b"\x00")
    for i, time in enumerate(pts):
        block = b"\x81" + time.to_bytes(2, "big", signed=True)
        if durations is None or durations[i] is None:
            cluster += element("a3", block + b"\x80" + BLACK)
        else:  # VP9 show_existing_frame reuses slot 0, referencing the first frame.
            reuse = repeat and i == 1
            group = element("a1", block + b"\x00" + (b"\x88" if reuse else BLACK))
            if reuse:
                group += element("fb", struct.pack(">h", pts[0] - time))
            cluster += element("a0", group + element("9b", bytes([durations[i]])))
    return header + element("18538067", info + tracks + element("1f43b675", cluster))


class WebmTimingTests(unittest.TestCase):
    def score(self, pts, durations=None, *, reject=None, repeat=False, inferred=False, tick_ns=1_000_000):
        with tempfile.TemporaryDirectory() as directory:
            source, output = Path(directory) / "input.webm", Path(directory) / "result.json"
            source.write_bytes(webm(pts, durations, repeat=repeat, inferred=inferred, tick_ns=tick_ns))
            if args.strict_ffprobe:
                probe = [args.strict_ffprobe, "-v", "error", "-err_detect", "explode", "-f", "matroska",
                         "-i", str(source), "-of", "json", "-show_entries"]
                data = json.loads(subprocess.check_output([
                    *probe, "stream=time_base:frame=best_effort_timestamp,duration"], timeout=30))
                self.assertEqual(data["streams"][0]["time_base"], f"1/{1_000_000_000 // tick_ns}")
                if min(pts) >= 0:
                    self.assertEqual([f["best_effort_timestamp"] for f in data["frames"]], pts)
                expected = [41 if d is None else d for d in durations] if durations else [41] * 6
                if repeat:
                    packets = json.loads(subprocess.check_output([*probe, "packet=pts,duration"], timeout=30))["packets"]
                    self.assertEqual([(p["pts"], p["duration"]) for p in packets], list(zip(pts, expected)))
                    # The pinned decoder copies the referenced picture's duration.
                    expected[1] = expected[0]
                self.assertEqual([f["duration"] for f in data["frames"]], expected)
            command = [args.binary, "--metric", "cambi", "--distorted", str(source), "--output", str(output),
                       "--backend", args.backend, "--decode-threads", "1"]
            if args.backend != "cpu":
                command.append("--verify-cpu")
            if args.vendor:
                command.extend(["--vendor", args.vendor])
            run = subprocess.run(command, text=True, capture_output=True, timeout=120)
            if reject:
                self.assertNotEqual(run.returncode, 0)
                self.assertTrue(any(reason in run.stderr for reason in reject), run.stderr)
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
            self.score(PTS, reject=(OVERLAP,))
        else:
            result = self.score(PTS)
            self.assertEqual([f["durationSeconds"] for f in result["frames"]], [0.041] * 6)
            self.assertAlmostEqual(result["coverage"]["endTimeSeconds"], 0.249, places=9)

    def test_repeated_picture_uses_current_packet_timing(self):
        if not args.strict_ffprobe:
            self.skipTest("requires the deployment ffprobe")
        durations = [None, 41, None, None, None, None]
        result = self.score(PTS, durations, repeat=True)
        self.assertEqual([f["durationSeconds"] for f in result["frames"]], [0.041] * 6)
        self.assertAlmostEqual(result["coverage"]["endTimeSeconds"], 0.249, places=9)
        durations[1] = 42
        self.score(PTS, durations, repeat=True, reject=(DISAGREEMENT, OVERLAP))

    def test_reject_duration_inferred_from_video_frame_rate(self):
        if not args.strict_ffprobe:
            self.skipTest("requires the deployment libav duration provenance flag")
        self.score(PTS, inferred=True, reject=("Standalone CAMBI requires an authored WebM duration",))

    def test_invalid_block_time_cannot_be_reconstructed(self):
        if not args.strict_ffprobe:
            self.skipTest("requires the deployment demuxer")
        # A signed block offset before cluster zero leaves no packet PTS.
        # The default read path can invent the plausible value 83 from 42+41.
        self.score([0, 42, -1, 125, 167, 208],
                   reject=("Standalone CAMBI requires unambiguous VP9 packet timing",))

    def test_one_nanosecond_overlap(self):
        if not args.strict_ffprobe:
            self.skipTest("requires the deployment demuxer")
        # A floating-point 1 ns tolerance can admit 43 + 42 > 84.
        self.score([0, 43, 84, 128, 172, 214], [41, 42, 41, 41, 41, 41], tick_ns=1, reject=(OVERLAP,))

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
                self.score(pts, [41, 42, 41, 41, 41, 41], reject=(OVERLAP,))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", required=True)
    parser.add_argument("--backend", choices=("cpu", "cuda", "vulkan"), default="cpu")
    parser.add_argument("--vendor", choices=("amd", "nvidia"))
    parser.add_argument("--strict-ffprobe", help="Require 41 ms defaults and compare against this strict ffprobe")
    args, remaining = parser.parse_known_args()
    if args.strict_ffprobe is not None and not args.strict_ffprobe.strip():
        parser.error("--strict-ffprobe requires a nonempty executable path")
    unittest.main(argv=["webm_timing_test", *remaining])
