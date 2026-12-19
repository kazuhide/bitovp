# Test SCTE-35 from ingest to playback

Use the **SCTE-35 ad markers** sample in Live. Pick a separate output prefix, designate a stop operator and save the original media playlists, DASH MPD and matching fragments during the broadcast. See the [Japanese test matrix](../../docs/verification/scte35.ja.md) and the [API examples](../../docs/API-USAGE.md#live-ad-breaks-and-esam-media-points).

| What you want to test | How to produce the signal | What to inspect |
|---|---|---|
| An operator calls a 15-second break | Send OBS to fixed RTMPS. On a running broadcast, insert a cue targeted at one HLS manifest. An empty initial selection targets all. Reconfirm targets when the broadcast or encoder changes. | HLS media playlists before and after the call, including unselected outputs. Look for cue-out and cue-in. |
| A broadcaster sends embedded events | Transport the MPEG-TS below over SRT or use a Zixi sender. | Confirm the incoming event IDs, timing and selected output tags. Ordinary RTMPS test patterns carry no such TS track. |
| An upstream HLS feed already has markers | Configure HLS Pull to read either the manifest or the segments. | Run a positive and a negative control for each location. |
| An external system schedules a break | Enable ESAM media points before starting. Use local time in the UI or UTC in the API, with Base64 signals and relative offsets. | Check the broadcast history and published interval. Do not resend on an uncertain result. |
| A policy service processes existing cues | Configure the ESAM POIS endpoint and supply embedded events. | Correlate input, POIS decision and output. |
| A downstream origin packages the feed | Enable SCTE-35 passthrough on Live Media Ingest. | Inspect the received metadata track and the origin's published playlists. |
| A recorded asset needs a trigger | Register a VOD trigger on its target encoding before start. | Verify the complete splice section and the target encoding. |

## Generate and inspect the input offline

From the repository root use Node.js 24 and FFmpeg with libx264, AAC and ffprobe. Use a new file name. No input file, credentials or cloud access are needed.

```sh
node --test tools/scte35/*.test.mjs
node tools/scte35/check-media.mjs
node tools/scte35/fixture.mjs file trial.ts
ffprobe -v error -show_entries stream=codec_name,id,start_time,duration -of csv trial.ts
ffmpeg -v error -xerror -i trial.ts -map 0:v -map 0:a -f null -
```

Expect 80 seconds of H.264 (640×360, 25 fps) and AAC. The PMT advertises SCTE-35 type `0x86` on PID 500 (`0x1f4`). Decode the sections with an independent parser such as [threefive](https://pypi.org/project/threefive/) using `threefive trial.ts`. A stream listing alone cannot confirm the events.

| Video time | PTS in seconds | Commands |
|---|---|---|
| 20 → 32 s | 22 → 34 | `splice_insert` ID 101, explicit OUT and IN |
| 44 → 56 s | 46 → 58 | `time_signal` segmentation ID 202, provider placement opportunity start and end (0x34 / 0x35) |
| 64 → 72 s | 66 | `splice_insert` ID 303, OUT with 8 s duration and automatic return |

Five sections are transmitted about four seconds before their intended boundaries. The final return has no separate input message. The fixed vectors follow this source's PTS clock. Do not use them as wall-clock ESAM requests.

## Check local packaging with GPAC (optional)

Use Node.js 24, FFmpeg with libx264 and AAC, and [GPAC](https://wiki.gpac.io/Howtos/scte35-markers/) with `gpac` on your PATH. Run from the repository root.

```sh
node tools/scte35/check-packaging.mjs
```

The check generates both a marked source and an audio/video-only control offline and removes the temporary files. Missing signals or mismatched bytes cause a nonzero exit. **Check timing separately even if the command succeeds.** Add `--require-timing` to exit with code 2 if either HLS playlist has a cue boundary at least 50 ms away from its intended time.

In a local trial, GPAC 26.07.0 packaged an SRT capture of the sample. The control produced no markers.

- The SCTE-35 `emsg` boxes in fMP4 preserved all five sections byte for byte. HLS `DATERANGE` in both video and audio playlists and DASH MPD `EventStream` carried only the start sections for IDs 101, 202 and 303. For segmentation ID 202, the MPD reported `Event id="0"`.
- IDs 101 and 202 had zero duration and an immediate HLS `CUE-IN`, losing the intended 12-second breaks. ID 303 lasted eight seconds and returned at video time 72 s.

Verify Bitmovin delivery end to end against the actual outputs and playback.

Compare the same timeline with explicit break lengths.

```sh
node tools/scte35/check-packaging.mjs --timed-splice --require-timing
```

This variant uses `splice_insert` throughout and sets 12, 12 and 8 seconds on the three starts. It keeps the same event IDs and times. With GPAC 26.07.0 the video intervals matched 20–32, 44–56 and 64–72 seconds, with audio boundaries at most 11 ms away. The 50 ms tolerance applies to this fixture. Start with that control, then compare the default source to test explicit returns without durations and `time_signal` handling.

Append `--timed-splice` to `node tools/scte35/fixture.mjs file timed.ts` or to the `play` command before the pipe to use this variant.

## Send over SRT

On the sample, change the input to SRT LISTENER, port 2088, latency 200 ms, before creating the channel. Set a 3–20 letter start stream key, separate from any SRT passphrase. Use this unencrypted example only for synthetic test traffic. Wait for the current broadcast's listener. Substitute its actual address for the documentation IP. Run in Bash or zsh with SRT tools installed. On Windows use WSL for the binary pipe.

```sh
node tools/scte35/fixture.mjs play | srt-live-transmit -c:1316 -a:no -t:100 file://con 'srt://192.0.2.10:2088?mode=caller&latency=200'
```

`play` generates a fresh source and paces the TS. Re-muxing may convert `scte_35` to `bin_data`, even with stream copy. Check the signal again at the receiver. See [Bitmovin's supported input and HLS combinations](https://developer.bitmovin.com/encoding/docs/live-encoding-with-hls-scte-35-and-ssai).

Compare the selected HLS markers, program date/time, DASH events and fMP4 `emsg` boxes against the input. Check each ID, boundary, duration and return. Separately confirm any ad decision, replacement and playback on the downstream service. A successful request only confirms acceptance.

Stop the sender **and** the live channel, verify the provider has stopped and remove only the dedicated test output.
