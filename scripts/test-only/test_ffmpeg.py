"""Routing and option tests. Never invoke an encoder or require a GPU."""

import os
import tempfile
import unittest
from pathlib import Path

from ffmpeg import PLANAR, command

CLI = "/opt/fixture/bin/ffmpeg"
REAL = CLI + "-lgpl"
SYSTEM = "/usr/bin/ffmpeg"


class FixtureCommandTests(unittest.TestCase):
    def test_product_routes(self):
        for args in [
            ["-hide_banner", "-version"],
            ["-h", "encoder=h264_nvenc"],
            ["-encoders"],
            ["-filters"],
            ["-i", "libx264", "-vf", "libvmaf", "-f", "null", "-"],
            ["-i", "video.mov", "-vf", "bitovp_active_area", "-f", "null", "-"],
            ["-i", "loop.mp4", "-c", "copy", "-f", "hash", "pipe:1"],
            ["-c:v", "h264_vaapi"],
            ["-c:v", "h264_videotoolbox"],
            ["-metadata", "h264_nvenc"],
        ]:
            with self.subTest(args=args):
                self.assertEqual(command([CLI, *args]), [REAL, *args])

    def test_route_is_relative_to_the_invoked_symlink(self):
        with tempfile.TemporaryDirectory() as root:
            cli = Path(root) / "ffmpeg"
            cli.symlink_to(Path(__file__).with_name("ffmpeg.py").absolute())
            self.assertEqual(command([os.path.relpath(cli), "-version"]), [
                str(cli) + "-lgpl", "-version",
            ])

    def test_authored_fixture_args_are_not_rewritten(self):
        args = ["-f", "lavfi", "-i", "color", "-c:v", "libx264",
                "-tune", "stillimage", "-preset", "ultrafast", "fixture.mov"]
        self.assertEqual(command([CLI, *args]), [SYSTEM, *args])

    def test_editing_cfr_limit_preserves_the_audio_clock(self):
        args = ["-map", "[audio]", "-r", "30", "-frames:v", "31",
                "-c:v", "h264_nvenc", "out.mp4"]
        self.assertEqual(command([CLI, *args]), [
            SYSTEM, "-map", "[audio]", "-r", "30", "-t", str(31 / 30),
            "-c:v", "libx264", "out.mp4",
        ])

    def test_still_image_bounds_remain_exact(self):
        args = ["-f", "image2", "-framerate", "30", "-i", "picture.png",
                "-frames:v", "38", "-t", str(38 / 30), "-c:v", "h264_nvenc", "out.mp4"]
        got = command([CLI, *args])
        self.assertNotIn("-frames:v", got)
        self.assertEqual(got[got.index("-t") + 1], str(38 / 30))
        args[7] = "37"
        self.assertIn("-frames:v", command([CLI, *args]))

    def test_hardware_run_only_uses_software_for_authored_fixtures(self):
        for codec in ["h264_nvenc", "h264_vaapi", "h264_videotoolbox"]:
            args = ["-c:v", codec, "-g", "60", "out.mp4"]
            self.assertEqual(command([CLI, *args], "hardware"), [REAL, *args])
        args = ["-c:v", "libx264", "source.mp4"]
        self.assertEqual(command([CLI, *args], "hardware"), [SYSTEM, *args])
        with self.assertRaises(ValueError):
            command([CLI, *args], "typo")

    def test_live(self):
        got = command([
            CLI, "-y", "-i", "source.mp4", "-vf", "fps=30,setpts=N/FRAME_RATE/TB",
            "-c:v", "h264_nvenc", "-preset", "p4", "-tune", "ll", "-rc", "vbr",
            "-rc-lookahead", "0", "-no-scenecut", "1", "-forced-idr", "1",
            "-zerolatency", "1", "-delay", "0", "-b:v", "4500k",
            "-maxrate", "5000k", "-bufsize", "10000k", "-pix_fmt", "yuv420p",
            "-bf", "0", "-g", "60", "-c:a", "aac", "loop.mp4",
        ])
        self.assertEqual(got, [
            SYSTEM, "-y", "-i", "source.mp4", "-vf", "fps=30,setpts=N/FRAME_RATE/TB",
            "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency",
            "-sc_threshold", "0", "-b:v", "4500k", "-maxrate", "5000k",
            "-bufsize", "10000k", "-pix_fmt", "yuv420p", "-bf", "0",
            "-g", "60", "-c:a", "aac", "loop.mp4",
        ])

    def test_editing_and_slate(self):
        got = command([
            CLI, "-/filter_complex", "video.graph", "-map", "[video]",
            "-c:v", "h264_nvenc", "-preset", "p4", "-tune", "hq", "-rc", "vbr",
            "-cq", "18", "-b:v", "0", "-flags", "+cgop", "-profile:v", "high",
            "-colorspace", "bt709", "-c:a", "aac", "-b:a", "320k", "video.mp4",
        ])
        self.assertEqual(got, [
            SYSTEM, "-filter_complex_script", "video.graph", "-map", "[video]",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
            "-flags", "+cgop", "-profile:v", "high", "-colorspace", "bt709",
            "-c:a", "aac", "-b:a", "320k", "video.mp4",
        ])

    def test_vod_fit(self):
        graph = ("scale=640:360:force_original_aspect_ratio=decrease:"
                 "force_divisible_by=2:reset_sar=1,pad=640:360,setsar=1,fps=30")
        got = command([CLI, "-vf", graph, "-c:v", "h264_nvenc", "-g", "60"])
        self.assertEqual(got[2], "scale='2*trunc(min(640,360*dar)/2)':"
                         "'2*trunc(min(360,640/dar)/2)',setsar=1,"
                         "pad=640:360,setsar=1,fps=30")

    def test_qc_intra_and_stream_selection(self):
        got = command([
            CLI, "-i", "test.mov", "-c:v:1", "copy", "-filter:v:0",
            "scale=iw:ih:flags=accurate_rnd:interl=1,format=p210le,setfield=bff",
            "-c:v:0", "h264_nvenc", "-threads:v:0", "2", "-profile:v:0", "high422",
            "-pix_fmt:v:0", "+p210le", "-fps_mode:v:0", "passthrough",
            "-preset:v:0", "p5", "-rc:v:0", "vbr", "-cq:v:0", "16", "-b:v:0", "0",
            "-flags:v:0", "+ilme+ildct", "-g:v:0", "0", "-bf:v:0", "0",
            "-maxrate:v:0", "100M", "-bufsize:v:0", "100M", "intermediate.mov",
        ])
        self.assertEqual(got, [
            SYSTEM, "-i", "test.mov", "-c:v:1", "copy", "-filter:v:0",
            "scale=iw:ih:flags=accurate_rnd:interl=1,format=yuv422p10le,setfield=bff",
            "-x264-params:v:0", "bff=1", "-c:v:0", "libx264", "-threads:v:0", "2",
            "-profile:v:0", "high422", "-pix_fmt:v:0", "yuv422p10le",
            "-fps_mode:v:0", "passthrough", "-preset:v:0", "veryfast",
            "-crf:v:0", "16", "-flags:v:0", "+ilme+ildct",
            "-g:v:0", "1", "-bf:v:0", "0", "-maxrate:v:0", "100M",
            "-bufsize:v:0", "100M", "intermediate.mov",
        ])

    def test_layout_mapping_for_selected_stream_only(self):
        for surface, planar in PLANAR.items():
            with self.subTest(surface=surface):
                out = command([
                    CLI, "-c:v:1", "h264_nvenc", "-pix_fmt:v:1", "+" + surface,
                    "-filter:v:1", "format=" + surface, "-profile:v:1", "high444p",
                    "-pix_fmt:v:0", "+nv12",
                ])
                self.assertEqual(out[3:], [
                    "-pix_fmt:v:1", planar, "-filter:v:1", "format=" + planar,
                    "-profile:v:1", "high444", "-pix_fmt:v:0", "+nv12",
                ])

    def test_sampled_field_order(self):
        graph = "weave=first_field=top,setfield=tff"
        got = command([
            CLI, "-vf", graph, "-flags", "+ilme+ildct", "-c:v", "h264_nvenc",
            "-preset", "p5", "-g", "150", "-bf", "0", "-rc-lookahead", "0",
        ])
        self.assertEqual(got, [
            SYSTEM, "-vf", graph, "-x264-params", "tff=1", "-flags", "+ilme+ildct",
            "-c:v", "libx264", "-preset", "veryfast", "-g", "150", "-bf", "0",
        ])


if __name__ == "__main__":
    unittest.main()
