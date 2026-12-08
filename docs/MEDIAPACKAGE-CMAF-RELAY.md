# MediaPackage v2 CMAF relay

bitovp can run a standalone relay between a Bitmovin Live Media Ingest output and an AWS MediaPackage v2 CMAF channel. The encoder posts an initialization object and then individual media fragments for each track. The relay publishes them with HTTPS PUT. It maps `Streams(video-750K)` to `Streams(video-750K.cmfv)` and `Streams(audio-96K)` to `Streams(audio-96K.cmfa)`. Each track uses the same destination for initialization and media.

The tested encoder supplies fragment decode times on the Unix timeline and writes zero in the movie header’s creation-time field. The relay sets a zero `moov/mvhd.creation_time` to `2082844800`, the Unix epoch in MP4's 1904 time base. It preserves nonzero creation times and streams the encoded media bytes through. In a controlled replay of the same encoder output, this one field determined whether MediaPackage published HLS and DASH. Both versions received HTTP 200 on ingest.

For the encoder's fixed-size AAC samples, the relay also writes the sample size into each entry of the fragment's track run (`trun`). Bitmovin had supplied that size once in the track fragment header (`tfhd`). With the original compact table, MediaPackage described a 90-sample, 1.92-second fragment as two samples lasting 21.33 ms in total. Explicit sample sizes preserved all 180 AAC packets across two consecutive origin segments. Both inputs carried the same compressed audio.

Preserve the encoder’s HTTP `Content-Length` when proxying its requests to the relay. The tested encoder supplied it on every audio fragment. The relay uses that length to establish that the `mdat` media-data box ends the request before expanding the sample table. With chunked HTTP, an `mdat` whose box size is zero also explicitly extends to the end of the request. A chunked request with a sized `mdat` passes through byte-for-byte so later boxes keep their original offsets. A compact AAC table in that last form reaches MediaPackage without the sample-size correction verified here.

## Set up the channel

1. Create a MediaPackage v2 channel with CMAF input. For a single-region test, select **Non-epoch locked**. Copy one of the channel's ingest endpoint URLs.
2. Give the relay a stable outbound IPv4 address. Set the channel policy to allow `mediapackagev2:PutObject` from that address (`aws:SourceIp` with the relay's `/32`). The relay uses source-IP authorization.
3. Create a CMAF origin endpoint with an HLS or DASH manifest and grant playback clients `mediapackagev2:GetObject` on that endpoint. AWS documents both the input requirements and the channel policy. [CMAF ingest](https://docs.aws.amazon.com/mediapackage/latest/userguide/cmaf-ingest.html) · [Ingest authorization](https://docs.aws.amazon.com/mediapackage/latest/userguide/ingest-auth.html)

## Start the relay

Run from a bitovp source checkout with Node.js 24 or later. The following example sets the upstream URL and a high-entropy publishing token in a private shell.

```sh
export BITOVP_RELAY_UPSTREAM='https://<assigned-ingest-host>/in/v1/<group>/1/<channel>/'
export BITOVP_RELAY_TOKEN="$(openssl rand -hex 32)"
pnpm mediapackage:relay
```

The listener defaults to `127.0.0.1:8080`. Use `BITOVP_RELAY_HOST` and `BITOVP_RELAY_PORT` to change the bind address and port. Put a TLS terminator in front of the listener for an HTTPS publishing point. Configure that ingress to stream request bodies, restrict access to the encoder's egress addresses and keep the publishing path out of access logs. The token is part of that path.

For custom audio switching-set IDs, set `BITOVP_RELAY_AUDIO_SWITCHING_SETS` to a comma-separated list, such as `commentary-1,alt_audio`. The encoder appends the bitrate to the full ID. For example, `Streams(commentary-1-96K-128K)` requires the ID `commentary-1-96K`. As an extension, the relay accepts a language suffix on a configured audio ID, as in `Streams(commentary-1-128K-eng)`. In this form the rightmost bitrate identifies the end of the ID. Use the standard audio naming below for language tags containing another bitrate-shaped subtag such as `96K`.

Standard audio uses `audio-<bitrate>K` followed by an optional complete language tag. `Streams(audio-128K-en-x-96K)` is valid default audio with the language `en-x-96K`. A custom ID of `audio-128K-en-x` at 96 kb/s produces the identical name and shares the same destination. Give simultaneous tracks distinct names.

## Publish and verify

The relay is a temporary ingest adapter. The channel's viewing configuration uses the origin's HLS and DASH URLs independently of the publishing point. See [Preview an external CMAF origin](user-guide/LIVE.md#preview-an-external-cmaf-origin) for the two-rendition sample and channel preview.

In bitovp, add a **Live Media Ingest** credential. Set **Publishing point** to `https://<relay-host>/ingest/<token>`. Select this credential for the live output and route separate video and audio muxings to it. Use the default video switching set so the encoder publishes `Streams(video-<bitrate>K)`, the video track name the relay accepts. For the initial test use H.264 video, AAC audio and CMAF muxings. The MediaPackage origin generates the playback manifests.

During encoding, inspect the relay's per-track responses. Fetch the HLS media playlists or DASH MPD repeatedly and check that both tracks advance with the expected segment durations. To verify playback, decode video and audio from the origin with FFmpeg's `-xerror -err_detect explode` options so decoding errors fail the check. A 200 on an ingest request only establishes that MediaPackage accepted that request.

For an ABR HLS master, map every stream when checking the captured output. In the two-rendition test, FFmpeg 9.1 reported a corrupt packet in the unselected video stream when only one video rendition was mapped. Decoding all three tracks together produced the same frame hashes as decoding each rendition separately.

```sh
ffmpeg -v error -xerror -err_detect explode -i "$HLS_PLAYBACK_URL" -map 0:v -map 0:a -t 10 -f null -
```

The relay logs `movieCreationTimeAdjusted` for initialization objects and `audioSampleSizesAdded` for the number of explicit AAC sample sizes it writes per request. Each metadata inspection buffer is limited to 1 MiB. Encoded media streams through as it arrives, with a 30-second request deadline. On encoder shutdown, MediaPackage can return HTTP 400 for the separate eight-byte end-of-stream marker. The relay returns that status to the encoder.

Two managed live tests produced advancing HLS and DASH. All 80 published segments per track in the 150-second test matched the encoder's decoded video and audio. A 100-second repeat produced 55 published segments per track with the same checks passing. At shutdown in that repeat, AWS accepted a final audio-only fragment containing two AAC frames (42.7 ms) that did not appear in the final origin playlist.
