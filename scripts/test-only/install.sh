#!/bin/sh
# Put the CI fixture adapter ahead of the native-media bin directory without
# modifying any product files. GitHub prepends this directory in later steps.
set -eu

if [ "$#" -ne 1 ]; then
    echo "usage: install.sh <absolute native media bin directory>" >&2
    exit 2
fi
case "$1" in
    /*) ;;
    *) echo "Expected an absolute media bin directory" >&2; exit 2 ;;
esac
: "${RUNNER_TEMP:?missing runner temporary directory}"
: "${GITHUB_PATH:?missing GitHub path file}"
test -f "$1/ffmpeg" && test -x "$1/ffmpeg" || {
    echo "Missing executable ffmpeg" >&2
    exit 1
}

fixture="$RUNNER_TEMP/headless-avc"
mkdir -m 0700 "$fixture"
ln -s "$1/ffmpeg" "$fixture/ffmpeg-lgpl"
install -m 0755 "$(dirname "$0")/ffmpeg.py" "$fixture/ffmpeg"
printf '%s\n' "$fixture" >> "$GITHUB_PATH"
