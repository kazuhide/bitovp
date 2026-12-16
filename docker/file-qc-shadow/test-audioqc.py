#!/usr/bin/env python3
"""Run Rev 4.0 audio observations against a built ffmpeg. Standard library only."""

from array import array
import math
import random
import re
import subprocess
import sys
import tempfile

TAG = "audioqc@a9000_0123456789abcdef0123456789abcdef"
ROW = re.compile(rf"^\[{TAG} @ (0x[\da-fA-F]+)\] \[info\] (aqc_\w+) (.+)$")
SR = 48000
HOP = 512


def check(row, **expected):
    for key, value in expected.items():
        assert row.get(key) == str(value), (key, value, row)


def scan(pcm, *, sr=SR, layout="mono", block=1024, clock="PTS+12",
         limit=3200, minimum=2000, failure=None, conflict=False):
    """Keep the primary output live through EOF, including degraded branches."""
    if sys.byteorder != "little":
        pcm = pcm[:]
        pcm.byteswap()
    graph = (
        "[0:a]asplit=2[out][shadow];"
        f"[shadow]asettb=expr=1/sr,aformat=sample_fmts=dbl,"
        f"asetnsamples=n={block}:p=0,asetpts={clock},"
        f"{TAG}=stream=1:max_events={limit}:low_min_ms={minimum}:channel_conflict={int(conflict)},anullsink"
    )
    # A seekable fixture avoids blocking simultaneous pipe writes while
    # the filter emits several thousand stderr records on macOS.
    with tempfile.NamedTemporaryFile(suffix=".f64le") as source:
        pcm.tofile(source)
        source.flush()
        proc = subprocess.run(
            [sys.argv[1], "-hide_banner", "-nostdin", "-nostats", "-v", "repeat+level+info",
             "-f", "f64le", "-ar", str(sr), "-ch_layout", layout, "-i", source.name,
             "-filter_complex", graph, "-map", "[out]", "-c:a", "pcm_s16le", "-f", "null", "-"],
            stdin=subprocess.DEVNULL, capture_output=True, timeout=90,
        )
    log = proc.stderr.decode("utf-8", "replace")
    assert proc.returncode == 0 and "[error]" not in log and "runtime error:" not in log, log[-2000:]
    events, pointers = [], set()
    for raw in log.splitlines():
        match = ROW.fullmatch(raw)
        if match:
            pointer, kind, fields = match.groups()
            assert len(raw.encode()) < 1024, raw
            pointers.add(pointer)
            event = dict(part.split("=", 1) for part in fields.split())
            assert len(event) == len(fields.split()), raw
            events.append(dict(kind=kind, **event))
    assert len(pointers) == 1 and len(events) >= 2, log[-2000:]
    init, *rows, done = events
    check(init, kind="aqc_init", ver=1, sr=sr, stream=1, low_min_ms=minimum)
    check(done, kind="aqc_done", ver=1, stream=1, sr=sr, cfg=init["cfg"],
          emitted=len(rows), ok=int(not failure), reason=failure or "none")
    assert len(rows) <= limit and (done["c_dropped"] == "0" or len(rows) == limit)
    if not failure:
        samples = len(pcm) // int(init["ch"])
        check(done, samples=samples, end_pts=int(done["origin_pts"]) + samples,
              clock_anom=0, nonfinite=0)
        assert 0 <= int(done["total_zero_s"]) <= samples
    for seq, row in enumerate(rows):
        check(row, seq=seq, sr=sr, origin_pts=done["origin_pts"])
        assert 0 <= int(row["start_s"]) < int(row["end_s"]) <= int(done["samples"])
    return init, rows, done


def impulse_hops(levels):
    """Set each Hann window's RMS independently with one center impulse."""
    background = 1e-6
    pcm = array("d", [background]) * ((len(levels) + 1) * HOP)
    for index, y in enumerate(levels, start=1):
        power = 10 ** ((y - 12000) / 1000)
        pcm[index * HOP] = math.sqrt(384 * (power - background**2) + background**2)
    return pcm


def check_b1():
    ramp = [9400 - 190 * k for k in range(13)]
    pcm = impulse_hops([9400] * 932 + ramp + [6400] * 192 + ramp[::-1] + [9400] * 20)
    assert len(pcm) == 599552
    init, [row], done = scan(pcm)
    check(init, ch=1, layout="mono", fft=1024, hop=512)
    check(done, samples=599552, origin_pts=12, end_pts=599564, total_zero_s=0)
    check(row, kind="aqc_low", close="frame", start_s=483840, end_s=582144,
          hops=192, zero_s=0, sub_s=0, floor_st="ok", rms_in=-5600, hum="none",
          underflow_clamped=0, overscale_clamped=0)
    assert abs(int(row["floor_pre"]) + 3284) <= 2 and row["floor_pre"] == row["floor_in"]
    for side, y0, yn, sxy in [("pre", 9400, 7120, 609700), ("post", 7120, 9400, 678860)]:
        stats = {k.removeprefix(side + "_"): v for k, v in row.items() if k.startswith(side + "_")}
        check(stats, n=13, sx=78, sxx=650, sy=107380, syy=893529000, sxy=sxy,
              y0=y0, yn=yn, ya=6400, ya_inf=0, mono=1000, adj=1, det=0, dur_us=128000)
    assert (init, [row], done) == scan(pcm, block=257)
    print("B1 599552 samples, 192 low hops, PRE/POST 13, MCRA", row["floor_pre"])


def b2_tone():
    state = 1234567
    for n in range(960):
        state = (1103515245 * state + 12345) & 0x7FFFFFFF
        noise = (2 * state / 0x7FFFFFFF - 1) * 1e-4
        yield math.sqrt(2) * 10 ** (-22 / 20) * math.cos(2 * math.pi * 1000 * n / SR) + noise


def check_b2():
    pcm = array("d")
    for v in b2_tone():
        pcm.extend([v] * 6)
    pcm.extend(array("d", [0]) * (2400 * 6))
    level = 10 ** (-19.5 / 20)
    for count, center in [(24000 - 3360, level), (96000, 0), (120000, level)]:
        pcm.extend(array("d", [level, level, center, 0.5, level, level]) * count)
    init, [mute, drop], done = scan(pcm, layout="5.1")
    check(init, ch=6, layout="5.1")
    check(done, samples=240000, origin_pts=12, end_pts=240012, total_zero_s=2400)
    check(mute, kind="aqc_mute", close="frame", start_s=960, end_s=3360,
          zero_s=2400, sub_s=0, pre_rms=-2200, step_drop=1, ar_st="ok", ar_clamped=0)
    assert abs(int(mute["ar_spike"]) - 9116) <= 5
    check(drop, kind="aqc_ch_drop", close="frame", ch=2, role="FC", ref_role="FL_FR",
          start_s=24000, end_s=120000, win_cnt=19, rms_ch="-inf", rms_ref=-1950, zero_s=96000)
    # LFE would win if included. The two strongest main channels cancel if averaged.
    pcm = array("d")
    for v in b2_tone():
        pcm.extend([0.001, v, -v, 0.9, 0, 0])
    pcm.extend(array("d", [0]) * (2400 * 6))
    _, [mute], _ = scan(pcm, layout="5.1")
    check(mute, ar_st="ok", close="eof")
    assert abs(int(mute["ar_spike"]) - 9116) <= 5
    print("B2 5.1 ch, 2400 muted samples, AR", mute["ar_spike"], "FC drop 19 windows")


def check_boundaries():
    _, rows, done = scan(array("d", [0]) * 2399)
    assert not rows
    check(done, total_zero_s=2399)
    pcm = array("d", [-0.0, 2**-22, -2**-22]) * 800 + array("d", [math.nextafter(2**-22, 1)])
    _, [mute], done = scan(pcm, clock="PTS-1024")
    check(done, origin_pts=-1024, total_zero_s=800, end_pts=1377)
    check(mute, zero_s=800, sub_s=1600, ar_st="degenerate", ar_spike="na",
          pre_rms="na", step_drop=0, close="frame")
    for sr, fft in [(8000, 128), (11025, 256), (44100, 1024), (48000, 1024), (96000, 2048),
                    (192000, 4096)]:
        size = 3 * sr
        init, [mute, low], done = scan(array("d", [0]) * size, sr=sr)
        hop = fft // 2
        end = (size // hop - 1) * hop
        check(init, fft=fft, hop=hop)
        check(done, total_zero_s=size)
        check(mute, close="eof", start_s=0, end_s=size, zero_s=size)
        check(low, close="eof", start_s=0, end_s=end, zero_s=end, pre_n=0, post_n=0,
              pre_ya_inf=1, post_ya_inf=1, pre_y0="na", post_yn="na",
              floor_st="warmup", floor_pre="na", floor_in="na", rms_in="-inf", hum="none")
    for hops, level, expected in [(187, 6400, 0), (188, 6400, 1),
                                  (188, 7000, 0), (188, 6999, 1)]:
        _, rows, _ = scan(impulse_hops([level] * hops))
        assert len(rows) == expected, rows
        if rows:
            check(rows[0], hops=hops, floor_st="ok", floor_pre="na", close="eof")
            assert rows[0]["floor_in"] != "na"
    _, [mute, low], done = scan(array("d", [1e-9]) * 120000)
    check(done, total_zero_s=0)
    check(mute, sub_s=120000, zero_s=0)
    check(low, pre_ya_inf=0, pre_ya=0, underflow_clamped=1, rms_in=-18000)
    # A low run is a wall even if too short for an event. Trim the outer
    # flat, detect the detached ramp and keep its inner shoulder separate.
    ramp = [9400 - 190 * k for k in range(13)]
    levels = ([6400] * 188 + [7120] * 17 + ramp[::-1][1:] + [6400] +
              [9000] * 3 + [6400] * 188)
    _, [first, second], _ = scan(impulse_hops(levels))
    check(first, post_adj=0, post_n=17, post_det=1)
    check(second, pre_n=3)
    print("Mute and low thresholds, EOF, missing data, ramps and six sample rates passed")


def check_hum():
    def tone(freq, volume=0.001):
        return array("d", (volume * math.sin(2 * math.pi * freq * n / SR) for n in range(SR)))

    silence = array("d", [0]) * SR
    t50, t60 = tone(50), tone(60)
    both = array("d", (a + b for a, b in zip(t50, t60)))
    reference = array("d", (a + b for a, b in zip(t50, tone(47))))
    for expected, pcm in [
        ("50hz", t50 * 3), ("60hz", t60 * 3), ("50hz", tone(50.5) * 3),
        ("both_50_60", both * 3), ("none", tone(100) * 3), ("none", reference * 3),
        ("none", tone(50, 1e-5) * 3), ("none", t50 + tone(50, 0.002) * 2),
        ("none", t50 * 2 + silence * 2), ("na", t50 + t50[:HOP * 2]),
    ]:
        _, rows, _ = scan(pcm, minimum=500)
        [low] = [r for r in rows if r["kind"] == "aqc_low"]
        check(low, hum=expected)
    stereo = array("d", (sample for v in t60 for sample in [v, -v]))
    _, [row], _ = scan(stereo * 3, layout="stereo")
    check(row, hum="60hz")
    print("Goertzel silence, TNR, signal floor, stationarity and anti-phase channels passed")


def check_channel_drop():
    for sr, count in [(48000, 19), (11025, 20)]:
        for windows in [count - 1, count]:
            length = (windows - 1) * (sr // 10) + sr // 5
            pcm = array("d", [0, 0.1]) * length
            _, rows, _ = scan(pcm, sr=sr, layout="stereo")
            if windows == count - 1:
                assert not rows, rows
            else:
                [drop] = rows
                check(drop, start_s=0, end_s=length, win_cnt=count, close="eof",
                      ch=0, role="FL", ref_role="FR", rms_ref=-2000, zero_s=length)
    # Inactive FC cannot establish its own history. Active LFE must neither
    # participate in the low-level average nor count as all-channel silence.
    _, [low], done = scan(array("d", [0, 0, 0, 0.8, 0, 0]) * 120000, layout="5.1")
    check(done, total_zero_s=0)
    check(low, kind="aqc_low", rms_in="-inf", zero_s=0)
    init, rows, _ = scan(array("d", [0.8]) * 120000, layout="LFE")
    check(init, ch=1, layout="1_channels_(LFE)")
    assert not rows
    _, rows, _ = scan(array("d", [0.1, 0.1, 0, 0, 0.1, 0, 0, 0.1]) * 96000, layout="7.1")
    assert [(r["role"], r["ref_role"]) for r in rows] == [("BR", "BL"), ("SL", "SR")]
    for left, right in [(0, 0.01), (10**(-70 / 20), 0.1)]:
        _, rows, _ = scan(array("d", [left, right]) * 96000, layout="stereo")
        assert not rows
    print("Channel union, odd windows, peer and FC gates, LFE-only fallback passed")


def check_failure_and_cap():
    pcm = array("d", [0.1]) * 3072
    _, _, done = scan(pcm, clock=r"PTS+12+eq(N\,1024)", failure="clock_discontinuity")
    check(done, clock_anom=2, origin_pts=12, end_pts=3084)
    scan(pcm, clock="NAN", failure="invalid_clock")
    scan(pcm, layout="2C", failure="unknown_layout")
    scan(pcm * 6, layout="5.1", conflict=True, failure="unknown_layout")
    scan(pcm * 8, layout="7.1", sr=384000, failure="scratch_limit")
    for invalid in [math.inf, -math.inf, math.nan]:
        _, _, done = scan(array("d", [invalid]) + pcm, failure="nonfinite")
        check(done, nonfinite=1)
    # One packet per 60 ms mute and 4 ms of recovery. Continue observing
    # all samples, then inject faults strictly after the detail cap.
    packet = array("d", [0]) * 2880 + array("d", [0.1]) * 192
    for count in [3200, 3500]:
        _, rows, done = scan(packet * count)
        check(done, emitted=3200, c_dropped=count - 3200, total_zero_s=count * 2880)
        assert all(r["kind"] == "aqc_mute" for r in rows)
    pcm = packet * 3500 + array("d", [0.1]) * 1024
    _, _, done = scan(pcm, clock=rf"PTS+gte(N\,{3500 * len(packet)})",
                      failure="clock_discontinuity")
    check(done, emitted=3200, c_dropped=300, clock_anom=1, total_zero_s=3500 * 2880)
    _, _, done = scan(packet * 4 + array("d", [math.nan]), limit=1, failure="nonfinite")
    check(done, emitted=1, c_dropped=3, nonfinite=1)
    print("Clock gap/overlap, NaN/Inf, layout, scratch and 3200/3500 event caps passed")


def check_random_partitions():
    rng = random.Random(4242)
    for _ in range(16):
        sr = rng.choice([8000, 11025, 22050, 48000])
        layout, channels = rng.choice([("mono", 1), ("stereo", 2), ("5.1", 6), ("7.1", 8)])
        pcm = array("d")
        zeros = 0
        for _ in range(25):
            sample = rng.choices([0.0, -0.0, 2**-22, 1e-6, -0.03, 1.25], k=channels)
            length = rng.randrange(1, sr // 8)
            if not any(sample):
                zeros += length
            pcm.extend(array("d", sample) * length)
        options = dict(layout=layout, sr=sr, limit=3, minimum=50)
        result = scan(pcm, block=rng.randrange(13, 500), **options)
        check(result[2], total_zero_s=zeros)
        assert result == scan(pcm, block=2048, **options)
    print("16 seeded PCM/block partition cases passed")


if __name__ == "__main__":
    check_b1()
    check_b2()
    check_boundaries()
    check_hum()
    check_channel_drop()
    check_failure_and_cap()
    check_random_partitions()
