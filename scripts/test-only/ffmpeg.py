#!/usr/bin/python3
"""CPU-only fixture adapter. Never install this in the worker image.

Encoding fixtures exercise media contracts on headless CI. They cannot qualify
a GPU, a quality target, an encoder build or a driver. Inspection, measurement
and all other commands use the product binary, including capability queries.
"""

import os
import re
import sys
from pathlib import Path

FIXTURE_ENCODER = "/usr/bin/ffmpeg"
CODEC = re.compile(r"-(?:c|codec)(:v(?::\d+)?)?|-(?:vcodec)")
OPTION = re.compile(r"(-[\w-]+)(:v(?::\d+)?)?")
PLANAR = {
    "nv12": "yuv420p",
    "p010le": "yuv420p10le",
    "nv16": "yuv422p",
    "p210le": "yuv422p10le",
    "yuv444p": "yuv444p",
    "yuv444p10msble": "yuv444p10le",
}


def compatible_filter(graph):
    """Keep explicit sample layouts and square-pixel fitting on distro FFmpeg."""
    graph = re.sub(
        r"(?<=format=)(\w+)(?=,|;|\[|$)",
        lambda m: PLANAR.get(m[1], m[1]),
        graph,
    )
    # The distro scale filter predates reset_sar. Fit by display aspect ratio
    # and round dimensions down to even numbers before the existing pad.
    return re.sub(
        r"scale=(\d+):(\d+):force_original_aspect_ratio=decrease:"
        r"force_divisible_by=2:reset_sar=1(?=,|$)",
        r"scale='2*trunc(min(\1,\2*dar)/2)':'2*trunc(min(\2,\1/dar)/2)',setsar=1",
        graph,
    )


def cpu_fixture_args(args, streams):
    output = []
    i = 0
    while i < len(args):
        option = args[i]
        i += 1
        if option == "-/filter_complex":
            output.extend(["-filter_complex_script", args[i]])
            i += 1
            continue
        match = OPTION.fullmatch(option)
        if not match or i == len(args):
            output.append(option)
            continue
        key, suffix = match[1], match[2] or ""
        if suffix not in streams and not (not suffix and ":v" in streams):
            output.append(option)
            continue
        value = args[i]
        if CODEC.fullmatch(option) and value == "h264_nvenc":
            output.extend([option, "libx264"])
        elif (option == "-frames:v" and "image2" in args and "-t" in args
              and "-framerate" in args and args[args.index("-framerate") + 1] == "30"
              and float(args[args.index("-t") + 1]) == int(value) / 30):
            # The still-image graph already has the exact CFR time limit.
            pass
        elif option == "-frames:v" and "-r" in args and "[audio]" in args:
            # FFmpeg 5 stops the audio graph early on a frame cap. Bound the
            # same number of CFR frames by time for the paired editing graph.
            rate = int(args[args.index("-r") + 1])
            output.extend(["-t", str(int(value) / rate)])
        elif key in ("-rc", "-delay", "-zerolatency", "-forced-idr", "-rc-lookahead"):
            pass
        elif key == "-b" and value == "0":
            pass
        elif key == "-tune":
            if value == "ll":
                output.extend([option, "zerolatency"])
        elif key == "-preset":
            output.extend([option, "veryfast"])
        elif key == "-no-scenecut":
            output.extend(["-sc_threshold" + suffix, "0"])
        elif key == "-cq":
            output.extend(["-crf" + suffix, value])
        elif key == "-g" and value == "0":
            output.extend([option, "1"])
        elif key == "-profile" and value == "high444p":
            output.extend([option, "high444"])
        elif key == "-pix_fmt":
            surface = value.removeprefix("+")
            output.extend([option, PLANAR.get(surface, surface)])
        elif key in ("-filter", "-vf"):
            output.extend([option, compatible_filter(value)])
            order = re.search(r"\bsetfield=(tff|bff)\b", value)
            if order:
                output.extend(["-x264-params" + suffix, order[1] + "=1"])
        else:
            output.append(option)
            continue
        i += 1
    return output


def command(argv, mode="headless"):
    # argv[0] can be a symlink. Select its sibling, not the script's real path.
    product = str(Path(os.path.abspath(argv[0])).parent / "ffmpeg-lgpl")
    args = argv[1:]
    streams = set()
    fixture = False
    for option, value in zip(args, args[1:]):
        codec = CODEC.fullmatch(option)
        if codec and value == "h264_nvenc":
            streams.add(codec[1] or ":v")
        if codec and value == "libx264":
            fixture = True
    if mode not in ("headless", "hardware"):
        raise ValueError("Unknown fixture AVC mode")
    if streams:
        if mode == "hardware":
            return [product, *args]
        return [FIXTURE_ENCODER, *cpu_fixture_args(args, streams)]
    if fixture:
        return [FIXTURE_ENCODER, *args]
    return [product, *args]


if __name__ == "__main__":
    cmd = command(sys.argv, os.environ.get("BITOVP_TEST_AVC_MODE", "headless"))
    os.execv(cmd[0], cmd)
