# Runtime verification

These checks exercise the process and media boundaries of the existing contracts.

| Path | Trigger | Required evidence |
| --- | --- | --- |
| VOD START recovery | Redis integration in CI | Kill the worker after the loopback provider accepts START and the application records its intent. BullMQ redelivers the same job. The replacement keeps the encoding ID and the provider receives one START. Ambiguous readback keeps the job held. |
| Saved VOD drafts | Upgrade rehearsal in CI | Author both streaming and file drafts using the v1.3.6 browser UI. Start the candidate against the upgraded database and reopen both. Compare authored settings, the output destination and the saved job. |
| Fractional-rate VOD | Offline media in CI | Compare the media addressed by HLS and DASH with an independent clock and track oracle. Exercise 30000/1001 fps, nonzero PTS, audio selection, and a subtitle that crosses a segment boundary. |
| Native Safari QC | macOS operator run | Decode both fixed preview files and seek 30 → 75 → 45. Match Safari's presented samples with the comparison captions and elapsed-time labels. |
| Live DVR | Dedicated provider smoke | Lose and recover RTMP input. Verify the second source by decoding it. Reset the manifest window and verify retained HLS and DASH video and audio. |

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

The runner opens the actual Safari app with an isolated tab. Its loopback
fixture serves two synthetic reports and range requests for two pinned H.264
samples with encoded frame numbers and rendition markers. The app renders and controls both
previews. The observer reads the browser position, the decoded video pixels
and the UI labels. It also seeks backward to check that the decoded image
switches to the earlier sample.

Leave the test tab visible until the command reports success or failure.
Close the test tab after inspecting the result. The receipt describes native
playback and seek behavior with synthetic QC scores.

## Paid Live DVR smoke

Use a dedicated test tenant and a new test output prefix. Configure one
H.264 video stream and one AAC audio stream, two-second fMP4 segments,
HLS and DASH Timeline manifests, a 180-second rolling window and a bounded
auto-stop. Submit through BitOVP and record the encoding ID.

1. Send RTMP with a 440 Hz test tone and capture both manifests after output
   starts. Decode the referenced audio to establish the input marker.
2. Disconnect RTMP and take another snapshot. Reconnect to the same encoding
   with an 880 Hz test tone. Wait until the new tone is present in both
   formats. Continued playlist updates can contain fallback video or silence
   during the disconnection.
3. Capture the populated post-reconnect playlists immediately before Reset.
   Require each video and audio list to span at least 48 seconds so new
   segments during polling cannot hide the contraction. Use BitOVP's DVR reset with an eight-second residual and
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
