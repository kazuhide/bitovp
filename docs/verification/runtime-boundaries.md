# Runtime verification

These checks exercise the process and media boundaries of the existing contracts.

| Path | Trigger | Required evidence |
| --- | --- | --- |
| VOD START recovery | Redis integration in CI | Kill the worker after the loopback provider accepts START and the application records its intent. BullMQ redelivers the same job. The replacement keeps the encoding ID and the provider receives one START. Ambiguous readback keeps the job held. |
| Installed VOD playback after Worker loss | Installed GUI in CI | Submit a real job in the wizard, kill the Worker after the isolated provider accepts START, and reopen the same job. Check one START and the same provider encoding ID. Hold the HLS output beyond provider completion, then publish it, retry playback and decode it again after reopening from the list. |
| Installed Live playback and stop | Installed GUI in CI | Start a channel in the wizard and observe the input-waiting heartbeat. Publish bounded local RTMP, observe the connected heartbeat and decode the resulting HLS. Stop through the console and verify provider terminal status on the same run after reload. |
| Saved VOD drafts | Upgrade rehearsal in CI | Author both streaming and file drafts using the v1.3.6 browser UI. Start the candidate against the upgraded database and reopen both. Compare authored settings, the output destination and the saved job. |
| Fractional-rate VOD | Offline media in CI | Compare the media addressed by HLS and DASH with an independent clock and track oracle. Exercise 30000/1001 fps, nonzero PTS, audio selection, and a subtitle that crosses a segment boundary. |
| Native Safari QC | macOS operator run | Check first decoded frames, forward and backward seeks, and synchronized playback in both VMAF and CAMBI. |
| Live DVR | Dedicated provider smoke | Lose and recover RTMP input. Verify the second source by decoding it. Reset the manifest window and verify retained HLS and DASH video and audio. |
| Organization-scoped media | Installed GUI in CI | Sign in to two organizations in one installation and decode each one's clip and QC media. Try the old media and report URLs after switching and reloading. Check the refusal and response headers. |
| Clip export recovery | Native media in CI | Kill the real Worker after the final object reaches storage and before its response. The next Worker must adopt the same bytes exactly once. Follow the registered clip's Library playback URL and decode the response. An incompatible object must stay pending adoption. |
| Ordered Live heartbeats | Installed GUI in CI | Feed the signed HTTP receiver generated delivery orders while an earlier airing's Poll request is in flight. Check current values through the application's routes and keep receipt history scoped to its channel and airing. |
| HDR measurement to QC comparison | Offline media and Installed GUI in CI | Score twelve frames each of HDR10/PQ, HLG and AV1 Dolby Vision 10.1. Reproduce the retained report with the pinned scorer, then save its compressed frames in PostgreSQL and verify the authenticated API and comparison groups. |
| Japanese detail layouts | Installed GUI in CI | Open the Live, VOD and QC detail pages at fixed breakpoints and generated widths, operate panels and the splitter, and check reachable controls. Verify the check catches a displaced control. |
| Conditional MP4 packaging | Dedicated provider smoke | A single job compares DROP_STREAM, DROP_MUXING and an unconditional control. Read back both settings, inspect object absence, and decode the retained MP4s. |

The clip recovery case runs a real FFmpeg Worker and storage SDK against an
isolated S3-compatible test server. The Library detail and source media handlers
use a test session resolver and a real tenant-bound PostgreSQL context. The
separate installed organization case uses browser login and the normal app HTTP
session.

The two installed playback cases boot a separate application with the same Web
and Worker images, their own PostgreSQL and Redis, and fixed local provider and
delivery fixtures. They use the real API, queue, SDK call paths and player. The
VOD case advances the ownership deadlines of the killed Worker and leaves
redelivery to the replacement Worker. The provider fixture controls its status and when the media
becomes readable. The Live fixture ingests local RTMP and publishes an HLS
window. This evidence covers application behavior with synthetic provider
responses. Use a dedicated test tenant for verification against Bitmovin and the
intended storage and delivery services.

The HDR comparison uses reports produced by the pinned libvmaf model. Stored
values are checked by the real Web report reader and displayed in Chromium.
The native Dolby Vision sample includes an RPU. The measurement covers its
HDR10-compatible base layer, as described in [HDR QC](../HDR-QC.md).

## Native Safari QC

Run the built Web app with its private test database on a dedicated
loopback port. Use a current production build started with `next start` and
enable QC in that installation. For an authenticated test installation, put
the isolated session's HTTP cookie in a private JSON file as
`{"cookie":"<cookie-name>=<session-value>"}`.

```sh
BITOVP_SAFARI_QC_URL=http://127.0.0.1:3386 \
BITOVP_SAFARI_QC_SESSION_FILE=/absolute/path/to/private-session.json \
BITOVP_SAFARI_QC_EVIDENCE=/absolute/path/to/new-receipt.json \
pnpm test:safari-qc
```

The runner opens the actual Safari app with a dedicated test tab. Its loopback
fixture serves synthetic reports and media range requests. The VMAF check seeks
through two H.264 previews with encoded frame numbers and rendition markers. It
checks their first frames, matches the decoded pixels at frames 30, 75 and 45
with their report labels, and compares decoded frames during synchronized playback.
The CAMBI check opens two H.264 previews whose first frames have different
presentation timestamps. It reads the displayed rendition and frame markers
when paused initially and after each seek. It then checks that both
presentations advance from the backward seek after the Play request.

Leave the test tab visible until the command reports success or failure.
Close the test tab after inspecting the result. The receipt describes native
playback and seek behavior with synthetic QC scores.

## Paid Live DVR smoke

Use a dedicated test tenant and a new test output prefix. Configure one
H.264 video stream and one AAC audio stream, two-second fMP4 segments,
HLS and DASH Timeline manifests, a 180-second rolling window and a bounded
auto-stop. Submit through bitovp and record the encoding ID.

1. Send RTMP with a 440 Hz test tone and capture both manifests after output
   starts. Decode the referenced audio to establish the input marker.
2. Disconnect RTMP and take another snapshot. Reconnect to the same encoding
   with an 880 Hz test tone. Wait until the new tone is present in both
   formats. Continued playlist updates can contain fallback video or silence
   during the disconnection.
3. Capture the populated post-reconnect playlists immediately before Reset.
   Require each video and audio list to span at least 48 seconds so new
   segments during polling cannot hide the contraction. Use bitovp's DVR reset with an eight-second residual and
   poll for at most 32 seconds, finishing before normal rolling eviction.
   Require each HLS and DASH video and audio list to lose old references,
   advance its first segment, retain or advance its tail, and contain fewer
   references than in the pre-reset snapshot. Check that every retained
   object exists. Decode the init/fragment pairs at the retained tail and
   verify the new audio marker remains.
4. Stop the test encoding, read back the provider terminal state and remove the
   run's output objects. Retain the manifest snapshots and the cleanup receipt.

The [RTMP setup guide](https://developer.bitmovin.com/encoding/docs/rtmp-api-configuration)
describes the provider's fallback behavior and shutdown.

## Conditional progressive MP4 provider smoke

Use a dedicated test organization and a new private input/output prefix. A
six-second 426×240 H.264 source at 24 fps with one 48 kHz AAC track is sufficient.
Check that the input actually contains one audio track.

1. Submit through bitovp using the default encoding start mode. Create one H.264
   video rendition, an unconditioned AAC rendition, and an AAC rendition
   with the `AUDIOSTREAMCOUNT GREATER_THAN_OR_EQUAL 2` stream condition.
2. Create three progressive MP4 muxings. Each selects the same video.
   `drop-stream.mp4` selects the conditional audio with
   `streamConditionsMode: DROP_STREAM`. `drop-muxing.mp4` selects that same
   conditional audio with `DROP_MUXING`. `control.mp4` selects the
   unconditioned audio.
3. Record the bitovp job and provider encoding identities. After the job
   finishes, read the provider MP4 muxing inventory. Check both settings and
   the ignored reason on the DROP_MUXING resource. List the output prefix;
   it must contain `drop-stream.mp4` and `control.mp4`. Require
   `drop-muxing.mp4` to be absent. Inspect the first
   file with FFprobe for video alone and the second for video and audio, then
   decode both with `ffmpeg -v error -xerror -i FILE -f null -`.
4. Keep the readback, object listing and track report. Confirm terminal
   encoding state before deleting the input and outputs in this run's prefix.

The [Bitmovin stream conditions guide](https://developer.bitmovin.com/encoding/docs/stream-conditions)
defines AUDIOSTREAMCOUNT. The [SDK muxing reference](https://bitmovin.github.io/bitmovin-api-sdk-javascript/classes/mp4muxing.html#streamconditionsmode)
describes the provider readback field.
