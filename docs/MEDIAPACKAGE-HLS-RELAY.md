# MediaPackage v1 HLS relay

Use this path for an existing AWS Elemental MediaPackage v1 channel. The encoder
writes HLS to a private S3-compatible bucket. A separate process on the existing
relay host reads those objects with signed GETs and publishes them to one AWS
input using HTTPS WebDAV PUT and Digest authentication. It opens no listening
socket. The [v2 CMAF relay](MEDIAPACKAGE-CMAF-RELAY.md) keeps its existing
publishing point and process.

## Prepare one broadcast

1. Check the [v1 input requirements](https://docs.aws.amazon.com/mediapackage/latest/ug/supported-inputs-live.html).
   In [channel details](https://docs.aws.amazon.com/mediapackage/latest/ug/channels-view.html)
   choose one input, its URL ending in `/channel` or `/channel.m3u8`, and its matching WebDAV
   credentials. The path of a v1 input can contain `/in/v2/`. Use the
   `mediapackage` input host shown by AWS. Reserve this input for one writer.
2. Open `/live/new?preset=mediapackage-v1`. Choose a Bitmovin account,
   a Generic S3 output credential, a private bucket and a fresh prefix.
   The preset writes a master `channel.m3u8`, one variant `video.m3u8`
   and numbered MPEG-TS objects alongside it. H.264 and AAC share each
   segment. Set the playback fields to **origin endpoint** URLs if available.
   Creating the channel provisions an encoder and can incur charges.
3. On the relay host, prepare a private JSON file with mode `0600` under
   `~/.config/bitovp/hls-v1.json`. Use a separate read-only credential scoped
   to this run. For temporary S3 credentials add `source.sessionToken`. The S3
   service must support path-style GET, SigV4, TLS and atomic object updates.
   For a private CA, set `source.caFile` to the absolute path of its PEM bundle.
   That trust setting applies only to the source.
   Use the region expected by the storage service. Supply the host without a
   trailing slash. Copy the exact prefix from the channel header on each run.

```json
{
  "source": {
    "endpoint": "https://storage.example.org",
    "bucket": "live-input",
    "prefix": "live/unique-run",
    "region": "us-east-1",
    "accessKeyId": "<read-only-id>",
    "secretAccessKey": "<read-only-secret>"
  },
  "destination": {
    "upstream": "https://example.mediapackage.ap-northeast-1.amazonaws.com/in/v2/channel/input/channel",
    "username": "<input-user>",
    "password": "<input-password>"
  }
}
```

## Install on a Linux relay host

Run from the checkout as the relay user. The unit uses Node at
`/opt/bitovp/node/bin/node`, systemd user services, `flock` and
`/usr/bin/curl` with SigV4 and Digest support. Change the Node path locally if
needed. The configuration check performs no network operations.

```sh
install -d -m 700 ~/.local/share/bitovp-hls-v1 ~/.config/systemd/user ~/.config/bitovp
install -m 600 tools/mediapackage-relay/v1-{source,upload,publish,runner}.mjs ~/.local/share/bitovp-hls-v1/
install -m 600 tools/mediapackage-relay/bitovp-hls-v1.service ~/.config/systemd/user/
systemctl --user daemon-reload
/opt/bitovp/node/bin/node ~/.local/share/bitovp-hls-v1/v1-runner.mjs --check ~/.config/bitovp/hls-v1.json ~/.local/state/bitovp-hls-v1
systemctl --user start bitovp-hls-v1
journalctl --user -u bitovp-hls-v1 -f
```

## Check delivery and stop

* Send input. The relay polls serially and retries failed reads or uploads
  with a delay capped at 15 seconds. A source 404 before the first playlist
  arrives is expected. Inspect the bucket, prefix and current run if it persists.
* Each window publishes new segments, then changed variants, then the master
  on initial publication. An interrupted PUT may be repeated. A private
  checkpoint prevents publication of older windows across restarts. Keep the
  checkpoint and its `.started` marker together. A changed master, conflicting
  sequence or invalid checkpoint requires investigation. Start a fresh run
  with a new prefix if the old run cannot be recovered.
* A `published` log confirms HTTP delivery. Check the origin separately.
  Observe advancing sequence numbers and decode both picture and audio.
  Verify a variant switch separately for a multi-variant source.
* The relay exits after all variants publish an end list. If an encoder exits
  without finalizing the playlists, stop the relay explicitly with
  `systemctl --user stop bitovp-hls-v1`. Stop the Live encoder and review
  AWS resources and storage retention separately. Polling and origin traffic
  can incur charges. Keep the relay disabled between broadcasts.

The supported source profile uses a static master and flat, unique filenames,
a stable numeric TS sequence per variant, up to 16 variants, 256 segments per
window, 256 KiB per playlist and 64 MiB per segment. Separate audio, encryption,
byte ranges, nested paths and LL-HLS parts are outside this profile.
