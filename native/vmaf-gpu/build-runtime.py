#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Build the private Linux libav runtime from the CLI's source and patch pins."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess

ROOT = Path(__file__).resolve().parents[2]


def one(text, pattern):
    values = re.findall(pattern, text, re.MULTILINE)
    if len(values) != 1:
        raise ValueError(f"Expected exactly one pin matching {pattern}")
    return values[0]


def verify(ffmpeg, headers):
    docker = (ROOT / "Dockerfile").read_text()
    commit = one(docker, r'^ARG FFMPEG_COMMIT="([a-f0-9]{40})"$')
    version = one(docker, r'^ARG FFMPEG_VER="([a-z0-9.-]+)"$')
    if not version.endswith("-g" + commit[:10]):
        raise ValueError("Version and commit differ")
    suffix = one(docker, r"""printf '%s(-fileqc[0-9]+-lgpl[0-9]+)\\n' "\$FFMPEG_VER" > FF_VERSION""")
    match = r"^ADD --checksum=sha256:([a-f0-9]{64}) https://codeload\.github\.com/FFmpeg/"
    sources = [
        (ffmpeg, one(docker, match + r"FFmpeg/tar\.gz/\$\{FFMPEG_COMMIT\} ffmpeg\.tar\.gz$")),
        (headers, one(docker, match + r"nv-codec-headers/tar\.gz/[a-f0-9]{40} nv-codec-headers\.tar\.gz$")),
    ]
    patches = ROOT / "docker"
    hdr = (patches / "hdr-ffmpeg-patches.sha256").read_text()
    sources += [
        (patches / "ffmpeg-hdr-colorimetry.patch", one(hdr, r"^([a-f0-9]{64})  ffmpeg-hdr-colorimetry\.patch$")),
        (patches / "ffmpeg-file-qc.patch", one(docker, r'^ARG FFMPEG_FILE_QC_PATCH_SHA256="([a-f0-9]{64})"$')),
        (patches / "ffmpeg-active-area.patch", one(docker, r'^ARG FFMPEG_ACTIVE_AREA_SHA256="([a-f0-9]{64})"$')),
    ]
    filters = patches / "file-qc-shadow"
    sources += [
        (patches / "ffmpeg-file-qc-shadow.patch", one(docker, r'^ARG FFMPEG_SHADOW_PATCH_SHA256="([a-f0-9]{64})"$')),
        (filters / "vf_videoqc.c", one(docker, r'^ARG FFMPEG_VIDEOQC_SHA256="([a-f0-9]{64})"$')),
        (filters / "af_audioqc.c", one(docker, r'^ARG FFMPEG_AUDIOQC_SHA256="([a-f0-9]{64})"$')),
    ]
    for path, digest in sources:
        if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
            raise ValueError(f"SHA-256 mismatch: {path.name}")
    return version + suffix, sources


def build(args):
    version, sources = verify(args.ffmpeg.resolve(), args.headers.resolve())
    root = args.work_dir.resolve()
    if args.jobs < 1 or not re.fullmatch(r"[/a-zA-Z0-9_.-]+", str(root)):
        raise ValueError("Specify positive parallelism and a simple work path")
    root.mkdir(mode=0o700, parents=True)
    src, headers, prefix = root / "ffmpeg", root / "headers", root / "av"
    for (archive, _), folder in zip(sources[:2], [src, headers]):
        folder.mkdir()
        subprocess.run(["tar", "xzf", archive, "--strip-components=1", "-C", folder], check=True)
    subprocess.run(["make", "PREFIX=" + str(root / "nv"), "install"], cwd=headers, check=True)
    # Match the CLI source tree even with avfilter disabled in the scorer.
    for patch, _ in sources[2:]:
        if patch.suffix == ".c":
            shutil.copyfile(patch, src / "libavfilter" / patch.name)
            continue
        subprocess.run(["patch", "--batch", "--forward", "-p1", "--fuzz=0"],
                       cwd=src, input=patch.read_bytes(), check=True)
    (src / "FF_VERSION").write_text(version + "\n")
    env = os.environ.copy()
    env["PKG_CONFIG_PATH"] = os.pathsep.join(filter(None, [
        str(root / "nv/lib/pkgconfig"), env.get("PKG_CONFIG_PATH")
    ]))
    subprocess.run([
        "./configure", "--prefix=" + str(prefix), "--disable-autodetect", "--disable-gpl",
        "--disable-nonfree", "--disable-static", "--enable-shared", "--disable-doc",
        "--disable-debug", "--disable-programs", "--disable-avfilter", "--disable-avdevice",
        "--enable-zlib", "--enable-ffnvcodec", "--enable-cuda", "--enable-nvdec",
        "--enable-cuvid", "--disable-encoders", "--disable-muxers", "--disable-network",
        "--enable-libdav1d",
        *(["--enable-ffprobe"] if args.test_probe else []),
    ], cwd=src, env=env, check=True)
    subprocess.run(["make", f"-j{args.jobs}"], cwd=src, env=env, check=True)
    subprocess.run(["make", "install"], cwd=src, env=env, check=True)
    notices = prefix / "share/licenses/ffmpeg"
    notices.mkdir(parents=True)
    for name in ("COPYING.LGPLv2.1", "LICENSE.md", "FF_VERSION", "ffbuild/config.mak"):
        shutil.copyfile(src / name, notices / Path(name).name)
    (notices / "inputs.sha256").write_text("".join(f"{sha}  {p.name}\n" for p, sha in sources))
    with (notices / "nv-codec-headers.NOTICE").open("w") as output:
        for header in sorted((headers / "include/ffnvcodec").glob("*.h")):
            notice = header.read_text().split("*/", 1)[0]
            if "Permission is hereby granted" not in notice:
                raise ValueError(f"Missing notice for {header.name}")
            output.write(f"{header.name}:\n{notice}*/\n")
    print(f"Built {version} in {prefix}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ffmpeg", type=Path, required=True)
    parser.add_argument("--headers", type=Path, required=True)
    parser.add_argument("--work-dir", type=Path, required=True, help="new directory")
    parser.add_argument("--jobs", type=int, default=2)
    parser.add_argument("--test-probe", action="store_true",
                        help="Also build ffprobe for an isolated timing test runtime")
    build(parser.parse_args())
