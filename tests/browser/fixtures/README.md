# QC comparison synthetic media

`qc-comparison-synthetic.mp4` contains only FFmpeg's generated `testsrc2` picture
and a generated 440 Hz sine tone. It contains no customer or provider media.
The QC report scores used with it are synthetic fixtures, not measurements.

- SHA-256: `8f6d6e262b56e40348b9a5ea6f9266bacdb95ed97fe2b5212422921d24dda13e`
- Size: 36,257 bytes
- Video: H.264, 160 × 90, 30 fps, 90 frames / 3.000 seconds
- Audio: AAC, mono, 48 kHz, 3.000 seconds

Generated offline with the Worker's pinned FFmpeg
`n8.1.3-34-ga35157abb9` (commit
`a35157abb96167fd7308edc92b55408d5bb084b0`, as pinned in `Dockerfile`):

```sh
ffmpeg -hide_banner -nostdin -y \
  -f lavfi -i testsrc2=size=160x90:rate=30 \
  -f lavfi -i sine=frequency=440:sample_rate=48000 \
  -t 3 -map 0:v:0 -map 1:a:0 \
  -c:v libx264 -preset veryfast -crf 38 -threads 1 -pix_fmt yuv420p \
  -c:a aac -b:a 24k -ac 1 \
  -fflags +bitexact -flags:v +bitexact -flags:a +bitexact \
  -map_metadata -1 -movflags +faststart qc-comparison-synthetic.mp4
```

The checked-in checksum identifies these bytes. Different FFmpeg/x264 builds
may produce different bytes; replacement requires updating the checksum after
checking the decoded frame count and duration. Browser tests use native decoding
and range responses from this file; they do not start an encoding or QC job.

## CAMBI presentation-clock fixtures

The two offset files copy the generated video/audio above, preserving all 90
video frames while moving the first video presentation timestamp. They contain
no additional source material. The original `qc-comparison-synthetic.mp4` stays
unchanged.

| File | Bytes | First video PTS | SHA-256 |
| --- | ---: | ---: | --- |
| `qc-comparison-origin-0.5.mp4` | 36,317 | 0.5 s | `8950501ccf16de44afe92373523c1d5bc246eee18f5e770e374d13b465345ce5` |
| `qc-comparison-origin-1.mp4` | 36,317 | 1.0 s | `8400c570d35ca03e5da64ebbf410386bf4bec1846000231dcff35f202f309eea` |

Remuxed offline with Homebrew FFmpeg 9.0.2 (`libavformat 63.1.102`); this is the
host remuxer, not the pinned Worker build used to generate the original file:

```sh
ffmpeg -hide_banner -nostdin -y -i qc-comparison-synthetic.mp4 \
  -c copy -output_ts_offset 0.5 -movflags +faststart \
  qc-comparison-origin-0.5.mp4
ffmpeg -hide_banner -nostdin -y -i qc-comparison-synthetic.mp4 \
  -c copy -output_ts_offset 1.0 -movflags +faststart \
  qc-comparison-origin-1.mp4
```

The browser test observes actual `requestVideoFrameCallback` metadata, including
`presentedFrames === 1`, and checks these two different media-time origins.
A relative CAMBI time of 1.26 s must seek the native players to 1.76 s and 2.26 s.
The synthetic report's complete coverage is 3 s, although displayed score samples
end at 2 s. Seeking the 2.85 s tail must keep both captions unknown and reach
3.35 s / 3.85 s, including when native MP4 demuxing updates an initially shorter
duration. Native timing observations are saved with the browser-test artifacts.

## Safari QC frame marker

`safari-qc-frame-marker.mp4` is a 160×90, three-second H.264 clip with 90
frames at 30 fps. The generated source is YUV 4:2:0 with U and V both 128.
Each frame starts at Y=64. The seven blocks start at (5+22×bit, 12) with
size 18×24. A zero bit has Y=32 and a one bit has Y=224. The least significant
bit is on the left. The browser samples the decoded pixels of the paused
video to distinguish the selected frame from an adjacent or stale frame.

`safari-qc-frame-marker-b.mp4` uses the same frame markers and adds a bright
block with Y=224 at (5, 51), size 18×24. The browser verifies the rendition
marker as well as the frame so swapped previews fail even when their clocks
and captions match.

The fixture was encoded from the raw frames with libx264 baseline, CRF 14,
GOP 30, no B-frames and fast start. The SHA-256 values for A and B are
`e711beb57c7d7f6aebc37548a4dc6467635659b96c3ac9d5beb5f265a67556e9` and
`657d0674fa7892c933bad12207534d5657a7a3037d7586b30f44dc1129ae46ce`.

## Safari CAMBI seek markers

These copies preserve each rendition's encoded frame numbers and move the first
presentation timestamp. The native Safari smoke reads the displayed markers at
the forward and backward targets, then observes new presentations after Play.

| File | Bytes | First video PTS | SHA-256 |
| --- | ---: | ---: | --- |
| `safari-qc-cambi-marker-a.mp4` | 6,017 | 0.5 s | `2e273372ac17badc6f6b99671adf1ecedef74ec20b91d3bfe44484caec6e0f65` |
| `safari-qc-cambi-marker-b.mp4` | 6,575 | 1.0 s | `7058fa3f926dc21f4971df994b74a9c9ac4ce04c7dfd85e50c1d3df61453b314` |

Remuxed offline with FFmpeg 9.1 without re-encoding. Both files retain all 90
frames at 30 fps.

```sh
ffmpeg -i safari-qc-frame-marker.mp4 -c copy -output_ts_offset 0.5 \
  -movflags +faststart safari-qc-cambi-marker-a.mp4
ffmpeg -i safari-qc-frame-marker-b.mp4 -c copy -output_ts_offset 1.0 \
  -movflags +faststart safari-qc-cambi-marker-b.mp4
```

## Measured HDR reports

`hdr-qc-dv10.1.mp4` is a 12-frame, 384×216 synthetic test pattern at 24 fps.
Its SHA-256 is `85bd5ea1b17e2430c2a234239fcea1ce44511f4c2c8f4d493b10245b3f651956`.
The source uses FFmpeg `testsrc2`, a 10-bit PQ HEVC intermediate, and synthetic
profile 8.1 RPU metadata from dovi_tool 2.3.4. FFmpeg's libsvtav1 encoder
preserves the frame metadata with `-dolbyvision 1`. MP4 muxing uses
`-strict unofficial` to retain the profile 10.1 configuration record.

`hdr-qc-measurements.json` holds real scores from
`apps/worker/src/testing/hdr-qc-journey-fixture.ts`. The Offline media gate
rechecks the model, condition and each measured frame; Installed GUI stores
these exact arrays in PostgreSQL and reads them through the normal QC routes.
