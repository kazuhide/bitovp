"""Synthetic videoqc and tpad checks against the pinned FFmpeg executable."""
import random
import re
import struct
import subprocess
import sys
import tempfile
from fractions import Fraction
from pathlib import Path

BINARY = sys.argv[1]
SUFFIX = "0123456789abcdef0123456789abcdef"
PAD = (f"tpad@v9_{SUFFIX}=stop=1:stop_mode=clone:"
       "stop_from_frame_duration=1:quiet_missing_end=1")
LIMITED = "setparams=range=limited:color_trc=bt709"
FULL = "setparams=range=full:color_trc=bt709"
PREFIX = re.compile(r"^\[videoqc@v9_" + SUFFIX + r" @ (0x[0-9a-f]+)\] \[info\] (vqc_\w+) (.+)$")


def ffmpeg(*args):
    result = subprocess.run(
        [BINARY, "-hide_banner", "-nostdin", "-nostats", "-y", "-v", "repeat+level+info",
         "-filter_complex_threads", "1", "-threads", "1", *args],
        stdin=subprocess.DEVNULL, capture_output=True, timeout=90, check=False,
    )
    log = result.stderr.decode()
    assert result.returncode == 0, (result.returncode, log[-2000:])
    assert "runtime error:" not in log and "AddressSanitizer:" not in log, log[-2000:]
    return log


def encode(path, data, w=32, h=16, depth=8, rate=24):
    source = path.with_suffix(".raw")
    source.write_bytes(data)
    ffmpeg("-f", "rawvideo", "-video_size", f"{w}x{h}", "-framerate", str(rate),
           "-pix_fmt", "gray" if depth == 8 else "gray10le", "-i", str(source),
           "-c:v", "ffv1", "-threads", "1", "-video_track_timescale", "24000",
           str(path))


def scan(path, filters=LIMITED, *, reason="none", cap=3200, pad=PAD, source=None):
    graph = (source or "[0:v]split=2[main][probe];[probe]") + (
        f"{filters},{pad},videoqc@v9_{SUFFIX}=stream=3:max_events={cap},nullsink")
    log = ffmpeg("-err_detect", "explode", "-i", str(path), "-filter_complex", graph,
                 "-map", "[main]", "-f", "null", "-")
    assert "[error]" not in log and "Decoded video frame end" not in log, log[-1500:]
    lines = [m.groups() for row in log.splitlines() if (m := PREFIX.match(row))]
    assert lines and len({instance for instance, _, _ in lines}) == 1, log[-1500:]
    assert all(len(label) + len(body) + 1 < 1024 for _, label, body in lines)
    rows = [(name, dict(pair.split("=", 1) for pair in body.split()))
            for _, name, body in lines]
    label, done = rows[-1]
    assert label == "vqc_done" and done["stream"] == "3" and done["ver"] == "1", rows[-1]
    assert done["reason"] == reason and done["ok"] == str(int(reason == "none")), done
    assert sum(k == "vqc_done" for k, _ in rows) == 1
    events = [record for k, record in rows if k == "vqc_black"]
    assert [int(event["seq"]) for event in events] == list(range(int(done["emitted"])))
    if reason == "none":
        assert rows[0][0] == "vqc_init" and rows[0][1]["stream"] == "3"
        assert done["clock_anom"] == "0" and done["tb"] == rows[0][1]["tb"]
        assert int(done["first_pts"]) < int(done["end_pts"])
        assert sum(k == "vqc_init" for k, _ in rows) == 1
    return events, done, rows


def expect(row, **expected):
    for key, value in expected.items():
        assert row[key] == str(value), (key, value, row)


def flat(code, pixels=512, depth=8):
    return (bytes([code]) if depth == 8 else struct.pack("<H", code)) * pixels


def pixel_thresholds(path):
    for depth, trc, limited, full in [
        (8, "bt709", 22, 7), (10, "bt709", 90, 30),
        (10, "smpte2084", 104, 47), (10, "arib-std-b67", 97, 39),
    ]:
        for color_range, level in [("limited", limited), ("full", full)]:
            encode(path, flat(level, depth=depth) + flat(level + 1, depth=depth), depth=depth)
            config = f"setparams=range={color_range}:color_trc={trc}"
            events, done, rows = scan(path, config)
            expect(rows[0][1], inferred=0, depth=depth, trc=trc)
            expect(done, frames=2, emitted=1)
            expect(events[0], frames=1, start_pts=0, end_pts=1000, close="frame",
                   near_ppm=1000000, sub_ppm=0, legal_ppm=0)
            if depth == 10:
                for fmt in ["yuv420p10le", "yuv444p10be"]:
                    # Gray is full range. Preserve its code values through
                    # the format conversion before labelling the result.
                    events, _, _ = scan(path, f"scale=in_range=full:out_range=full,format={fmt},{config}")
                    assert len(events) == 1, (fmt, config)
                    expect(events[0], frames=1, near_ppm=1000000)
    pixels = 1920 * 1080
    cutoff = pixels * 98 // 100
    encode(path, b"".join(flat(16, n) + flat(23, pixels - n)
                          for n in [cutoff - 1, cutoff]), 1920, 1080)
    events, done, _ = scan(path)
    expect(done, emitted=1, frames=2)
    expect(events[0], start_pts=1000, end_pts=2000, legal_ppm=980000, close="padding")
    encode(path, flat(8, 127) + flat(16, 129) + flat(22, 256))
    events, _, rows = scan(path, "setparams=range=unknown:color_trc=unknown")
    expect(rows[0][1], inferred=1, trc="sdr_inferred", range="mpeg_inferred")
    expect(events[0], sub_ppm=248046, legal_ppm=251953, near_ppm=500000, ent_milli=1000)
    print("videoqc: eight LUT boundaries, 10-bit byte orders, 1080p 98% boundary and inferred metadata")


def pixel_fades(path):
    # B1 has 240 leading pictures, 54 legal black frames and 18 trailing.
    scales = [1, .85, .70, .56, .42, .28, .16, .06]

    def scene(k, rotated):
        return bytes(16 + round((180 if (x < 16 if rotated else y < 8) else 80) * k)
                     for y in range(16) for x in range(32))

    left = b"".join(scene(k, False) for k in scales)
    right = b"".join(scene(k, True) for k in reversed(scales))
    encode(path, scene(1, False) * 232 + left + flat(16) * 54 + right + scene(1, True) * 10)
    events, done, _ = scan(path)
    expect(done, frames=312, emitted=1, tb="1/24000", first_pts=0, end_pts=312000)
    expect(events[0], start_pts=240000, end_pts=294000, frames=54, legal_ppm=1000000,
           pre_n=8, pre_sx=28, pre_sxx=140, pre_sy=2395, pre_syy=992215, pre_sxy=4988,
           post_n=8, post_sx=28, post_sxx=140, post_sy=2395, post_syy=992215, post_sxy=11777,
           pre_y0=594, pre_yn=36, post_y0=36, post_yn=594, pre_mono=1000, post_mono=1000,
           pre_dur_us=291667, post_dur_us=291667, pre_ticks=7000, post_ticks=7000,
           bc_milli=1000, gdiff_milli=228, ent_milli=0, pre_adj=1, post_adj=1)
    # The second picture is a hard cut to the opposite spatial structure.
    encode(path, scene(1, False) + flat(36, 256) + flat(216, 256) + flat(16))
    events, _, _ = scan(path)
    expect(events[0], pre_n=1, post_n=0, close="padding", bc_milli="na", gdiff_milli="na")
    shoulder = flat(82) * 20 + b"".join(flat(v) for v in [95, 107, 120, 135, 150, 165, 180])
    encode(path, shoulder[::-1] + flat(16) + shoulder)
    events, _, _ = scan(path)
    expect(events[0], pre_n=20, post_n=20, pre_adj=0, post_adj=0, pre_det=1, post_det=1)
    step = flat(82) * 8 + flat(180) * 8
    encode(path, step[::-1] + flat(16) + step)
    events, _, _ = scan(path)
    expect(events[0], pre_n=8, post_n=8, pre_adj=0, post_adj=0, pre_det=0, post_det=0)
    encode(path, flat(16) + flat(90) * 513 + flat(16), rate=300)
    events, _, _ = scan(path)
    expect(events[0], post_n=512, post_win_capped=1)
    expect(events[1], pre_n=512, pre_win_capped=1)
    print("videoqc: B1 integer totals, plateau trimming, scene cut, detached ramp and ring cap")


def set_ticks(points, denominator):
    expr = str(points[-1])
    for n in reversed(range(len(points) - 1)):
        expr = f"if(eq(N,{n}),{points[n]},{expr})"
    return f"settb=1/{denominator},setpts='{expr}'"


def vfr(path):
    # A full-range gray10 sample maps to each integer in the 0..1000 LUT.
    codes = {round(Fraction(1000 * v, 1023)): v for v in range(1024)}
    y = [620, 606, 100, 40, 20, 40, 100, 606, 620]
    encode(path, b"".join(flat(codes[v], depth=10) for v in y), depth=10)
    pts = [-160005000, -120005000, -79995000, -40000000, 0,
           40000000, 79995000, 120005000, 160005000]
    events, done, _ = scan(path, FULL + "," + set_ticks(pts, 10**9))
    expect(done, first_pts=pts[0], frames=9, tb="1/1000000000")
    expect(events[0], start_pts=0, end_pts=40000000, pre_n=4, post_n=4,
           pre_u="ctr", pre_s=10000, pre_ticks=120005000, pre_dur_us=120005,
           post_u="ctr", post_s=10000, post_ticks=120005000, post_dur_us=120005,
           pre_sx=1, pre_sxx=80004001, pre_sy=1366, pre_syy=763236, pre_sxy=-4491900,
           post_sx=-1, post_sxx=80004001, post_sy=1366, post_syy=763236, post_sxy=4491900)
    low = [-162, -121, -81, -40, 0, 40, 81, 121, 162]
    events, _, _ = scan(path, FULL + "," + set_ticks(low, 1000))
    expect(events[0], pre_u="raw", post_u="raw", pre_s=1, post_s=1,
           pre_ticks=122, post_ticks=122, pre_sx=244, post_sx=244)
    events, _, _ = scan(path, FULL + "," + set_ticks(
        [-159999999, -120000001, -80000000, -40000000, 0, 40000000, 80000000, 120000001, 159999999],
        10**9))
    expect(events[0], pre_ticks=119999999, pre_dur_us=120000, post_ticks=119999999, post_dur_us=120000)
    print("videoqc: negative PTS, exact VFR reversal and the rounded 120 ms counterexample")


def failure_and_boundaries(path):
    encode(path, flat(16) * 24)
    events, done, _ = scan(path)
    expect(events[0], close="padding", frames=24, pre_n=0, post_n=0,
           pre_reason="start", post_reason="end", pre_y0="na", post_yn="na")
    expect(done, frames=24, end_pts=24000)
    source = ("[0:v]split=3[a][b][main];"
              "[a]trim=end_frame=12,setpts=PTS-STARTPTS," + LIMITED + "[head];"
              "[b]trim=start_frame=12,setpts=PTS-STARTPTS,"
              "setparams=range=limited:color_trc=smpte170m[tail];[head][tail]")
    events, done, rows = scan(path, "concat=n=2", source=source)
    assert [name for name, _ in rows] == [
        "vqc_init", "vqc_black", "vqc_color_cfg", "vqc_black", "vqc_done"]
    expect(done, color_chg=1, frames=24, emitted=2)
    expect(events[0], end_pts=500000, close="color_change", post_reason="color_change_boundary")
    expect(rows[2][1], at_pts=500000, seq=0, trc="smpte170m", cfg=done["cfg"])
    expect(events[1], start_pts=500000, pre_reason="color_change_boundary", pre_n=0, cfg=done["cfg"])
    assert events[0]["cfg"] != events[1]["cfg"]
    for fmt in ["rgb24", "gray12le", "nv12"]:
        scan(path, "format=" + fmt, reason="unsupported_pix_fmt")
    for trc in ["linear", "log100", "smpte2084", "arib-std-b67"]:
        scan(path, "setparams=color_trc=" + trc, reason="unsupported_color_trc")
    for expr in ["NAN", "0", "-PTS"]:
        _, done, _ = scan(path, "setpts=" + expr, reason="clock_anom")
        expect(done, clock_anom=1)
    missing = path.with_suffix(".mkv")
    ffmpeg("-f", "lavfi", "-i", "color=black:s=32x16:r=25:d=1", "-vf",
           "settb=1/1000,setpts='if(eq(N,22),PTS+1,PTS)':strip_fps=1",
           "-fps_mode:v", "passthrough", "-enc_time_base:v", "1/1000",
           "-c:v", "ffv1", "-threads", "1", str(missing))
    _, done, _ = scan(missing, reason="missing_end")
    expect(done, end_pts="na", frames=25)
    for file, diagnostic in [(missing, "Decoded video frame end is unavailable"),
                             (path, "Decoded video frame end: pts=24000 tb=1/24000")]:
        # A second, quiet branch never suppresses the original diagnostics.
        graph = ("[0:v]split=3[main][base][shadow];"
                 "[base]tpad=stop=1:stop_mode=clone:stop_from_frame_duration=1,nullsink;"
                 f"[shadow]{PAD},videoqc@v9_{SUFFIX}=stream=3,nullsink")
        log = ffmpeg("-err_detect", "explode", "-i", str(file), "-filter_complex",
                     graph, "-map", "[main]", "-f", "null", "-")
        assert log.count("Decoded video frame end") == 1 and diagnostic in log, log[-1400:]
    print("videoqc: color boundaries, unsupported inputs, invalid clocks and quiet missing Matroska end")


def caps(path):
    # 7,200 half-second intervals with one nonblack frame between them.
    encode(path, (flat(16, 128) + flat(90, 128)) * 7200, 16, 8, rate=2)
    events, done, _ = scan(path, "trim=end_frame=6400," + LIMITED)
    expect(done, emitted=3200, c_dropped=0, frames=6400)
    expect(events[-1], seq=3199, close="frame", frames=1)
    events, done, _ = scan(path)
    expect(done, emitted=3200, c_dropped=4000, frames=14400, end_pts=172800000)
    assert all(int(e["end_pts"]) - int(e["start_pts"]) == 12000 for e in events)
    _, done, _ = scan(path, "setpts='if(eq(N,7000),PREV_OUTPTS,PTS)'," + LIMITED,
                      reason="clock_anom")
    expect(done, emitted=3200, c_dropped=300, clock_anom=1)
    print("videoqc: 3,200 exact, 7,200 counted, clock failure after the cap")


def randomized(path):
    # Seeded pixel oracle. Odd and tiny rasters, single-frame gaps, near
    # cutoffs and a small detail cap exercise the actual streaming filter.
    rng = random.Random(0x17C0DE)
    for w, h in [(4, 4), (7, 3), (9, 5), (11, 17), (21, 8), (65, 33), (128, 72)]:
        pixels = w * h
        data = bytearray()
        expected = []
        was_black = False
        for frame in range(256):
            hits = max(0, min(pixels, (98 * pixels + 99) // 100 + rng.randrange(-3, 4)))
            codes = [rng.randrange(0, 23) for _ in range(hits)]
            codes.extend(rng.randrange(23, 256) for _ in range(pixels - hits))
            rng.shuffle(codes)
            data.extend(codes)
            black = 100 * hits >= 98 * pixels
            if black and not was_black:
                expected.append([frame, frame + 1])
            elif black:
                expected[-1][1] = frame + 1
            was_black = black
        encode(path, data, w, h)
        events, done, _ = scan(path, cap=13)
        expect(done, frames=256, emitted=min(13, len(expected)), c_dropped=max(0, len(expected)-13))
        for (a, b), event in zip(expected, events):
            expect(event, start_pts=a*1000, end_pts=b*1000, frames=b-a)
            if w < 8 or h < 4:
                expect(event, gdiff_milli="na")
    print("videoqc: seeded full-raster oracle, 1,792 frames including odd and tiny dimensions")


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Native verification requires Python assertions")
    with tempfile.TemporaryDirectory(prefix="videoqc-") as root:
        movie = Path(root, "fixture.mov")
        pixel_thresholds(movie)
        pixel_fades(movie)
        vfr(movie)
        failure_and_boundaries(movie)
        caps(movie)
        randomized(movie)
