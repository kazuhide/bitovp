# Live: configure, broadcast, and monitor

[Back to the user guide](../USER-GUIDE.md)

Creating a Live channel immediately starts provisioning and can incur charges.
It is not a draft-only reservation. An `OPERATOR` or `ADMIN` can create and
operate channels; administrators configure shared credentials and Live defaults.

## Verify an evaluation broadcast

Use the [fixed RTMPS setup](USER-GUIDE.en.md#send-a-first-signal-over-fixed-rtmps) to send a test signal. For redundant inputs, use distinct pictures and tones. Interrupt one source and time the transition on playback. Audio can go silent during a switch.

To check a manual ad break, compare HLS media playlists before and after inserting a cue. Look for `#EXT-X-CUE-OUT` and `#EXT-X-CUE-IN`. A successful cue response alone does not establish that the source transmitted SCTE-35. Test source signaling with a stream carrying actual triggers and inspect HLS date ranges and DASH events separately. [Generate five test signals](../../tools/scte35/README.md) or try the [cue and ESAM requests](../API-USAGE.md#live-ad-breaks-and-esam-media-points).

The short-segment preset uses `LIVE_VERYLOW_LATENCY`. Bitmovin resolves this H.264 preset to `SINGLE_PASS`. Leave the separate start-mode override empty to avoid API error 2025. A two-second media segment does not guarantee two-second playback latency.

## Configure a channel

Open `/live/new` and choose a delivery preset. Use the info button for its
requirements. Supply your account and output credentials before creating.

| Delivery | Setup | Check |
| --- | --- | --- |
| Standard | Select storage and HLS or DASH | Look for advancing media and playback |
| [MediaPackage v1](../MEDIAPACKAGE-HLS-RELAY.md) | Private Generic S3 and a new run prefix | Confirm the relay and the AWS origin separately |
| [MediaPackage v2](../MEDIAPACKAGE-CMAF-RELAY.md) | Live Media Ingest and the two origin playback URLs | Switch between HLS and DASH |
| MSL5 | Select a matching Akamai credential, event and stream format | Check the edge URL and playback |
| MoQ | Select the relay and set a unique track namespace | Open PWX and copy the run history link |

On `/live`, **Delivery** filters stored output settings before pagination.
The status, name and sort controls work on loaded pages. A channel can match
more than one delivery filter. Configured delivery alone does not establish
that playback has started.

New configurations start with region `AUTO`, which lets Bitmovin select a
region. Review the selected account and any saved or copied region settings.

1. In **Basics**, name the channel and choose its Bitmovin account, region, and encoder version.
2. In **Sources**, choose **RTMP**, **redundant RTMP**, **SRT**, **Zixi**, or **HLS pull** input.
   Pseudo-live is a feeder that sends stored files to an input, not a separate
   encoder input type.
3. In **Ladder**, configure video/audio renditions and their codec settings.
   Open **Input conditions** on a rendition to apply an AND/OR rule to the source.
   For example, require a minimum input height or match an audio language. Frame
   rate accepts a decimal or a fraction such as `30000/1001`. Duration and input
   bitrate are available for VOD only.
4. In **Output**, choose storage or a delivery service, paths, and optional mirrors.
   When you choose or enter a storage folder, the wizard appends a URL-safe segment derived from the channel name. The channel display name can include spaces or other characters.
5. In **Packaging**, choose each track's container, bundled audio, file settings,
   segment length per muxing, optional encryption, and MP4 archive.
6. In **Encoding**, review automatic restart/stop controls and optional features.
7. In **Manifests**, configure HLS/DASH, DVR, and publication settings.
8. In **Schedule**, configure planned actions. A schedule does not postpone provisioning.
9. In **Review**, read the plan preview and any Custom Live warnings, then create the channel.

In **Encoding → Custom data**, add optional key-value metadata for the Bitmovin
encoding. Choose the value type for each key. Templates and copied settings
carry the metadata into new channels.

Select [24/7 Live](https://developer.bitmovin.com/encoding/reference/livepostencodingencodingslive247channelstartbyencodingid) explicitly for continuous service. Check charges and the account’s channel limit first. Each running channel also counts against the live encoding limit.

By default, bitovp selects Live HD automatically when the configured channel meets the HD limits. For Custom Live, Review and the template launch dialog show the reasons before creation. For example, leaving a video rendition’s frame rate unspecified inherits the input rate, so bitovp uses Custom Live. The same assessment applies to imported and saved plans. Bitmovin account eligibility and provider acceptance still apply.

Each rendition's **Ladder → Advanced** section lets you select its input track position
(zero-based; blank keeps video `0` or audio `1`) and protocol input path.
In **Packaging**, each track's **Advanced** section exposes the media output
subdirectory for storage outputs, a segment
filename pattern or naming template, and the fMP4 init filename. A custom
subdirectory replaces the complete generated media folder rather than extending
the Output folder. Blank keeps automatic paths; `/` selects the output root.
Use separate folders or nonoverlapping filenames for independent containers.
Audio needs its own container for separate media files.

Outputs pointing to the same physical bucket share its files, even when their
saved names differ. Mirrors receive the same relative paths. The app checks
these locations together to prevent files from overwriting one another.

`%number%` expands in segment naming patterns. Init and archive filenames keep
that text literally; random naming uses the dedicated template fields.

Turning off **Restart on encoder error** sends an explicit disabled setting.
An untouched control leaves an omitted setting unspecified. Import and duplicate
also preserve explicitly private output permissions (`PRIVATE`).

The HLS live-edge offset delays segment publication; it is not the player's
starting position. Blank uses the provider default, which can add latency.
DASH suggested presentation delay and minimum update period use milliseconds in
the form and are converted to API seconds. DVR retains a playback window; its
manifest-element budget is checked rather than silently clamped.

With Encoder `2.294.0` or later, Live HLS multivariant playlists derive
`BANDWIDTH` and `AVERAGE-BANDWIDTH` from produced bitrate, with the configured
bitrate as a floor. The encoder supplies this correction; bitovp does not rewrite
the values. VOD manifests are unchanged. See the [Encoder release notes](https://developer.bitmovin.com/encoding/docs/encoder-22500-22990#22940-beta).

Ordinary Live supports HE-AAC v1 (up to 128,000 bps) and v2 (up to 64,000 bps) with segmented fMP4 for HLS/DASH, or TS for HLS. The Live HD encoding option, dedicated CMAF muxings, MP4 archive and MoQ retain their existing codec requirements. A saved template keeps each track’s profile, optional sample rate, channel layout and signaling. [Bitmovin Live muxing support](https://bitmovin.com/wp-content/uploads/2023/09/Product-Support-Matrix-ENCODING-Live-Muxings.pdf)

With Encoder `2.295.0` or later, select **DVB TTML** for an incoming TTML subtitle stream. Choose CMAF or fMP4 segments for clear HLS or DASH. Text TTML segments require DASH. Conversion to IMSC drops source styling.

Nielsen PCM-to-ID3 extraction uses the distributor ID to tag audio segments. Enabling ID3 passthrough on a Live Media Ingest output moves these generated tags to that output’s timed metadata track and removes them from audio segments across all muxings.

## Experimental MoQ delivery

Create a **MoQ relay (live delivery)** credential first. In the Live wizard,
select it under **Output** and set the MoQT draft and track namespace.
**Copy settings and edit** opens the saved settings in the wizard when the
form can reproduce the plan. Other valid plans remain editable as JSON.

The credential's encrypted secret holds a
`moqt://host[:port][/path]` relay URL and an optional authorization token/type;
userinfo, query strings, and fragments are rejected. Keep the token out of the
plan. When a token is present, its optional type accepts integers from 0 to
2,147,483,647. To correct an older credential with a larger value, edit the
credential, select **Replace secret material**, and re-enter the publishing URL,
token and assigned token type. Re-enter the subscribe-only **Playback URL** if
the credential is also used for preview. Saving replaces all the secret fields.

Use one `MOQ` output referencing that credential, `trackNamespace` as a tuple of
1–32 nonempty strings, and `draftVersion` as `DRAFT_16` or `DRAFT_18`. Each H264
video or AAC audio rendition needs one FMP4 or CMAF muxing directed to that
output. A CMAF muxing can specify `framesPerCmafChunk`.
The relay publishes a catalog. Set `liveManifests` to an empty array when
authoring expert JSON. Keep storage outputs and mirrors, DRM, SCTE-35, and ad
insertion off in the MoQ plan.

This uses Custom Live and requires Bitmovin's account-level MoQ Beta access.
Relay interoperability and Player Web X playback need independent verification;
the MoQ preview uses a separate Player Web X build. Requested and actual Encoder
versions can be compared in the run's `kind=summary` diagnostics when the
provider returns them. A selected version is never inferred from `BETA` or
`STABLE`.

For MoQ preview, set the credential's optional **Playback URL** to a separate
HTTPS subscribe-only URL before starting the channel. Configure an own Bitmovin
Player license in Player settings. The preview uses that key independently of
the ordinary HLS/DASH engine choice. The current MoQ Player build is separate
from the public npm SDK: an operator supplies a licensed local bundle with
`BITOVP_MOQ_PLAYER_BUNDLE_PATH` and its digest in
`BITOVP_MOQ_PLAYER_BUNDLE_SHA256`. The asset route verifies the file before serving
it; the repository does not include this proprietary bundle.

Before creating an imported MoQ plan or starting another run, check **MoQ preview**
readiness beside the start button. It checks the saved credential, namespace,
organization Player license and verified Web X bundle. Publishing-only plans
can proceed. Relay connectivity and playback are checked once the run starts.

Use **Play** to start MoQ playback and **Stop** to release the player. Playback
starts muted by default. In **Playback settings**, enter the target buffer in
milliseconds (default 2,000) and choose **Apply** before or during playback. Volume
changes immediately. The video quality selector appears when the player offers a
selectable alternative.
The buffer target and volume carry over when restarting playback on the same
page and reset when the page is reloaded. Frame progress indicates received video; a successful
start request alone does not. Preview supports one namespace component and
draft16/18. Missing configuration, a changed credential, or unavailable video
remains explicit. Publisher tokens are never used as browser playback tokens.

**Open player** opens the same preview at `/live/[id]/runs/[runId]/moq` for an
OPERATOR. Both views show the measurements available for that playback session.
**Player buffer** shows the observed level alongside the separately configured
target. The charts distinguish video presentation FPS from Canvas image changes
per second. **Video latency (barcode)** estimates delay from a compatible
timecode encoded into the image and synchronized source and client clocks.
An ordinary clock overlay can be read by eye. It does not populate this metric.
Configured Cloudflare Relay ID, expiry, and permissions come from the
subscriber token's claims. See [measurement sources](../verification/moq-observation-ui.md).

**Continuous video** measures the elapsed span between advancing video
frames. For a Canvas renderer, **Continuous Canvas changes** counts distinct
visible images. Keep the tab visible. A check without fresh progress in the
last second shows **Unmeasured**. Three seconds without progress, pausing,
seeking, switching renderers or hiding the tab resets the span. The target is
30 uninterrupted minutes in this browser. **Playback details** shows the
longest observed span and interruption count for this attempt. Record the
readings before stopping. The check runs locally beyond the ten-minute
saved observation window.

**Configuration** shows the configured output draft and, for known
Cloudflare endpoints, the draft in the playback URL. Check any mismatch
before interpreting a trial. The encoder's negotiated ALPN and relay object
counts remain unmeasured. Video progress alone cannot establish the
negotiated protocol or audio continuity.

Both pages retain observations after the run ends. A playback session saves
Player latency, FPS, buffer source and frame counters on a UTC timeline, with
missing measurements left as gaps. The received preview is recorded for up to
90 seconds/16MiB and saved as a seekable WebM. A slightly late browser stop can
be trimmed to the recording limit. Canvas capture records video only. Play or
download it from
**Saved MoQ observations** after stopping. Recording covers the preview's
received interval. The historical client clock estimates UTC from the saved
browser capture time and the current recording position. An older archive can
use its single eligible recording-start or first-frame event. An ambiguous or
missing timestamp leaves the playback clock blank. Each run keeps up to five
observation sessions. Saved data remains
available when the live player is inactive. Playback can start while history
and Analytics are preparing. The playback stage timeline shows UTC timestamps
for subscriber requests, observed frames, gaps, recovery, and termination.
After ending, saved video and observations appear before the collapsed live
preview. Historical namespace/draft/catalog come from the original output proof.
Use `#moq-preview` on either page to open this section directly. Browser-native
bundle and recording requests carry the document's organization assertion;
switching organizations requires reloading the page.

Configure the tenant's Analytics key in Player settings to collect the same
barcode latency through Collector 2.62.0's public HTML5 adapter. **Bitmovin
Analytics** reads back `customData1` milliseconds for the saved impression and
run, alongside the browser measurements and persisted Encoder heartbeat
metrics. This is collection of the Player's measurement, rather than an
independent latency clock or the native Analytics `LATENCY` field. Use
**Refresh** after ending if ingestion is still pending. Input bitrate/FPS,
cumulative packet anomalies and segment processing time retain their own units;
segment processing time does not measure end-to-end video delay.
See the [recorded Cloudflare draft 16 trial](../MOQ-LIVE-ENCODER-TEST-RESULTS.md)
for its exact configuration and observations.

Set `BITOVP_MOQ_ARCHIVE_DIR` to persistent local storage. The Web image includes
FFprobe/FFmpeg for bounded validation and stream-copy remuxing; the Compose
deployments attach a dedicated persistent archive volume. Channel deletion or
reset removes only the corresponding owned recordings after the database
commit and required provider-stop checks succeed.

The same API accepts `kind=task` for fresh provider task status and metadata
from at most 100 messages. It reports truncation and positive message counts.
The SDK maps an absent list to an empty array, so missing or empty mapped lists
have `totalMessageCount: null` (unknown). Free-form text is withheld by default.
Administrators may request `kind=task&download=task` as a bounded private
attachment; its text is never saved in audits. Fixed
protocol mentions describe task messages, not negotiated ALPN or successful
Relay delivery.

## Encrypted outputs and fallback regions

In **Packaging → Encryption**, add CENC, FairPlay, or SPEKE to an fMP4 track,
or FairPlay to an MPEG-TS track. These methods do not target CMAF containers or
the progressive MP4 archive. Select an existing content-key or SPEKE-provider
credential; the content key is never part of a channel plan. **Copy encryption
settings to all compatible tracks** shares the public metadata and credential
reference while retaining each track's own folder.

DRM creation requests cannot be copied as cURL from the resource history because
the saved requests omit vault keys and key-server credentials. Configure and
run encryption through the application.

Select the matching encryption kind in each HLS or DASH manifest. Its media
references then use the encrypted destination; DASH also receives encryption
metadata. HLS CENC intended for FairPlay playback requires CBC and the FairPlay
IV and URI. Provisioning encrypted output does not configure a playback license
service; verify the license configuration and target player's DRM support.

Clear output is omitted for an encrypted track unless **Also write unencrypted
output** is selected. Clear and encrypted copies need different folders. Import
and duplicate preserve encryption settings and destinations. Browser drafts keep
vault references and public non-URL metadata; re-enter omitted license/FairPlay
URLs after restoring a draft.

The API client library (SDK) exposes `fallbackCloudRegions` on its shared
encoding model, but the Live Encoding API rejects nonempty fallback lists at
startup. Leave this setting unset for Live; VOD fallback regions remain
available. Imported plans and restored drafts retain saved regions. **Basics**
shows those values and **Clear fallback regions** so they can be removed before
creating the channel.

## Send input and confirm delivery

Open `/live/[id]`, then configure your contribution encoder with the displayed
endpoint, stream key, and protocol parameters. Treat stream keys as secrets.

Check these observations separately:

1. The provider encoding reaches `RUNNING`.
2. The delivery-status input card reports `CONNECTED`, with a fresh last-check
   time. Open input details for receive rates and events.
3. For HLS or DASH, output manifests and media segments continue to progress.
   MoQ publishes a relay catalog. Check the MoQ preview for advancing video.
4. The preview plays the expected video/audio and rendition changes.

`RUNNING` does not establish input connection or viewer playback. Input status
uses fresh signed Push heartbeat data or falls back to fresh provider polling.
Output uses the newest valid manifest update from Push or Poll when a fresh
direct origin observation is unavailable. The first-segment wait appears when
the origin confirms that it has yet to publish. Preview link availability
does not determine delivery status. DASH-only output does not use the HLS
output-observation lamp.

The output ACL records the requested object setting. A bucket policy or
delivery service can also grant access. Open **Show every manifest URL** to
inspect the delivery links. For compatible AWS S3 HLS outputs, **Check
anonymous HLS access** reads a sample of the playlists from your browser and
offers a copyable URL when the check succeeds. To configure an in-app preview
through a delivery service, set the credential's **Public base URLs (optional)**
and configure access and CORS on the delivery service.

### Preview an external CMAF origin

For MediaPackage v2, configure a compatible publishing point before creating the channel. Follow the [MediaPackage v2 ingest setup](../MEDIAPACKAGE-CMAF-RELAY.md#set-up-the-channel).

In **Templates → Samples**, search for **MediaPackage v2** and open **Live Media Ingest · H.264 ABR (CMAF)**. The sample takes RTMP input and sends two H.264 renditions (720p at 2.5 Mbps and 360p at 750 kbps) and one stereo AAC track to the publishing point you select. Both video renditions use a closed 48-frame GOP at 25 fps and all tracks use 1.92-second segments.

Under **Output**, enter the HLS and DASH playback URLs published by your origin. You can also open **Origin playback URLs** in an existing channel's playback section and change them during a broadcast. Use HTTPS URLs accessible to the viewing browser, without embedded credentials, query parameters or fragments. Configure the origin or CDN to allow cross-origin reads of the manifests and media.

Open the channel preview and choose HLS or DASH. For HLS, the browser tracks completed segments in the first variant playlist and its associated audio playlist, preferring the default audio rendition. LL-HLS parts can arrive between complete segments. For dynamic DASH, the browser watches the MPD publication time. Automatic playback waits for the selected origin to advance in this airing. The timestamps show when this browser observed a change. The player reports its own playback and buffering events.

## Changing automatic stop during a broadcast

On a `RUNNING` channel, open **Diagnostics & history → Maximum run time → Encoder automatic stop**. Review the three recorded timer values, edit the required fields, then choose **Review settings** and **Apply to this broadcast**. A blank field disables that timer; disabling all three requires a separate confirmation. A queued update is not an accepted update. Check the acceptance message and the encoder's returned shutdown time.

The API replaces the complete configuration. The runtime timer starts again when the encoder accepts the update, while the input-loss timer still counts from the last received data. The first-input timer no longer matters once input connects. These settings apply to the current broadcast; they do not change the next broadcast's start settings or remove bitovp's separate maximum run time. Values shown are the last settings recorded by bitovp and may differ from changes made elsewhere.

The organization's maximum live runtime still applies, and the encoder can reject changes within ten seconds of an armed shutdown. If a response is lost, bitovp does not resend the update automatically: another send could move the shutdown again. Reload the status and resolve an uncertain result before trying again. If no delivery record is found, **Review and retry** lets you check the proposed settings and retry the same update. **Stop** remains available. See the [Bitmovin API reference](https://developer.bitmovin.com/encoding/reference/livepostencodingencodingsliveupdateautoshutdownconfigbyencodingid).

## Heartbeat and status history

Expand **Slow uploads** to see upload duration, segment path and start time where available. The same segment can appear more than once when a muxing writes to multiple outputs.

A running channel can reset DVR by retained duration, offset from event start, or UTC timestamp. Choose only one. With Encoder `2.295.0` or later a UTC cut removes segments starting at or before the timestamp. A future cut goes to the live edge. Restarting HLS media sequence numbers at zero can stall viewers, so enable it only before playback begins. DASH ignores this flag.

The incoming-rate charts convert the measured bytes per second to Mbps.
They preserve missing samples. The video chart uses the video stream even
when the encoder lists audio first. Without encoder HLS telemetry the timeline
shows only input and encoder observations. Use the origin preview or PWX to
inspect playback. Target buffer duration and origin edge delay measure
different stages of delivery and cannot establish end-to-end latency.

Operators with access to a broadcast can expand **Detailed charts** below its timeline. Use **Select metrics** to choose the measurements and, when prompted, select the video stream. Pick a time on either chart to inspect that instant across both panes. **Latest** resumes live tracking. Missing observations appear as gaps.

Drag the divider to make room for either chart. With keyboard focus on the divider, use the arrow keys to resize and Enter to restore the initial widths. **Equal widths** splits the space evenly. Narrow screens stack the charts. **Open in window** keeps the selected broadcast in view while you use the original page for other tasks.

[Playback metrics](../../deploy/observability/README.md#enable-playback-in-live-run-details) require a linked production audience. Rebuffering shows the average ratio and concurrent viewers the peak count for each completed minute.

Installations with the [optional Grafana dashboard](../../deploy/observability/README.md)
show **Open in Grafana** on the channel once it has a run. The link selects that
channel and run. For a completed run it also selects its final 30 minutes (or its duration if shorter).

On the broadcast, check the latest input change, manifest ready notification
and poll time separately. An input change requests a fresh status and input
check for that same broadcast. Verify the stream at its playback URL after
the manifest is ready.

Per-encoding heartbeat registration is automatic for resolved stable
2.x releases starting at 2.285.0 and for stable 3.x releases.
The application signs registrations, associates receipts with the exact run,
and removes owned hooks after the run ends. Older encoders continue polling.

Administrators can set the heartbeat interval in `/settings/live`. The default
is 20 seconds; zero disables registration. Environment values provide deployment
defaults. The interval is frozen for each new run.
If registration succeeds but no Push arrives, check that the provider's POST
can reach the [public webhook receiver](../OPERATIONS.md#public-ingress).

Channel details show reception freshness, recent samples, status history, and
input diagnostics. Open the detailed history to distinguish receipt time from
provider sample time; delayed or duplicate delivery is not a new input sample.
Polling history is kept for seven days while a channel is polled; ended runs
retain a summary. See [Operations](../OPERATIONS.md#heartbeat-history).

Encoder `2.294.0` (Beta) adds populated input aspect ratio, audio channel count,
and channel layout to the stream table. These describe the **first input
connection**, not a new measurement at every heartbeat. Missing, malformed, or
unrecognized values remain unavailable (`—`); a displayed format does not
establish current input health. See the [Encoder release notes](https://developer.bitmovin.com/encoding/docs/encoder-22500-22990#22940-beta).

If provider monitoring stops responding, a configured `HEARTBEAT_STALE` rule
opens once after its freshness grace and resolves when fresh polling recovers.
This indicates missing monitoring data; it does not confirm an input disconnect
or a stopped encoder. Other channels continue to be monitored.

## Pseudo-live, schedules, and slate insertion

Use `/live/feeders` to send stored media at real-time speed to a channel's RTMP
or SRT input. `PUSHING` describes the local sender; verify `CONNECTED` and output
at the destination too. The form loops the source. For an immediate one-time
feed, use [single-pass playback through the API](../feeder-single-pass.md).
The Feeder can finish while the channel keeps running. Confirm both have stopped
when the broadcast is over.

In the channel details, **Schedule actions** lets you schedule channel starts,
stops, and slate insertions. To schedule a file-fed RTMP program, include
`schedule.programFeed.source` when creating the channel with
`POST /api/live-channels`. The program is scheduled for `programStartAt`.
If `streamUpAt` is earlier, include `schedule.slate.source` for the pre-program
feed. The resulting feeder actions appear in schedule history.

**Requested** (`FIRED`) means the scheduler claimed the action. A queue handoff
and a confirmed outcome are separate. Check the outcome in schedule history
and verify the resulting broadcast or media.

Slates are insertable still images or video. Video must match the live ingest's
frame rate, resolution, audio sample rate/channels, and codec requirements.
The application checks compatibility and can normalize suitable source files to
matching MPEG-TS. MP4 registration alone does not prove correct insertion or
audio timing. A `READY` slate means registered, not proven playable. Review the
compatibility result and conversion destination before inserting it.

## Additional outputs and recording

An optional storage mirror receives the same segment/manifest paths as the main
output. It is not an independently configured ladder. Check storage permissions
and prevent duplicate destinations.

Choose a manifest destination that also receives its media segments, such as the
main delivery output or a storage mirror. Relative segment paths refer to files
on that same storage. An output used only for an MP4 archive has no segments for
the stream, so the editor excludes it from the destination choices. To deliver
the stream there, add a storage mirror that writes the segments there too.
An output alias pointing to storage that already receives the media remains usable.

The optional MP4 archive combines an existing H.264 video stream with AAC audio
in storage; it is separate from segmented delivery and Live-to-VOD manifests.
After stopping, wait for provider completion, then inspect the file for that
specific run and play it. The ordinary bounded inspection does not establish
whole-file playback or audio/video synchronization.

Live-to-VOD manifest generation depends on the recording container: TS supports
HLS; fMP4 supports HLS/DASH. A progressive MP4 archive is not added to those manifests.

## Akamai delivery

For MSL output, configure the stream ID, event name, version, and stream format
in the relevant credential and output controls. MSL5 requires a compatible
numeric encoder version (at least 2.283.0); HTTP Digest or unauthenticated
publishing is supported, not Header-only authentication.

Set the credential's public edge base URL to build viewer playback links.
The encoder does not supply that hostname. A configured link is not delivery
proof: verify master/child manifests, all expected media renditions, progression,
and real playback. Validate MSL5 independently of MSL4. Use a distinct path for
each broadcast and confirm that no previous publisher is active.

## Stop and broadcast again

Stop the feeder, stop the channel, and confirm provider termination and output
progression ending. Deleting a local row does not by itself establish cloud cleanup.

During the original stop request, a transport failure can cause up to three
send attempts. After an uncertain response or rate limit, the periodic check
reads encoder status for every previously attempted STOP. If the worker died before sending to an encoder, a positive send journal and an active provider readback allow the replacement to finish that original request. Each worker starts a pass about once a minute and
examines up to four stop records per organization per pass, rotating through longer lists.

For ordinary Live, automatic confirmation requires terminal provider evidence
for the broadcast's encoder and an end to all feeder activity on the channel.
Several pending stops for the same encoder can be confirmed together when
their recorded targets and broadcast history agree. If the worker exited
during shutdown, its replacement can read the encoder after the old worker's
claim expires. If the stopped broadcast already has a terminal provider
receipt, the replacement can finish recording the outcome from that receipt.
An older broadcast without a stored encoder ID needs its own encoder-creation
receipt. A change to the account's RTMP input can replace the encoder within
one broadcast. The worker retains the current encoder until its account reports termination or reports CREATED while its startup record proves START was never attempted. A running encoder with a completed start stays on its original input. If startup is uncertain, use Stop on the retained encoder before rebuilding. Older recorded encoders with a missing primary ID can also be stopped from the channel actions. If a rebuild predates this recording and the original ID is
missing, automatic confirmation stays pending. Check the account's active
encodings with the operator before re-air.

After an upgrade, a broadcast can show STOPPED or ERROR while a replaced RTMP encoder still needs confirmation. Start and scheduled Start check earlier broadcasts on this channel as well as the current one. Use **Stop** to recover an encoder on the current broadcast. If an older broadcast is missing retirement evidence, a signed-in administrator can request a provider check with `POST /api/admin/reset/reconcile`. Retry Start after the affected encoder appears in the `confirmed` results. A scheduled start waits within its grace window.

If an encoder still reports `RUNNING` or `QUEUED`, check its ID in the
provider dashboard. Pressing **Stop** again cannot force another send for the
same ambiguous manual stop. The periodic check also reads any additional encoders recorded for this broadcast.
It can reuse a terminal receipt recorded on the same provider account. On an older broadcast with a confirmed stop, the worker can stop a still-active archived encoder when it can establish that the earlier stop excluded that encoder. A missing or inconsistent record keeps the broadcast unconfirmed. For managed AISA, the Analysis and Encoding each have their own stop record. After a feeder
stop could not be queued, check that the feeder has actually exited. For AISA,
retry finalization from the console to refresh the Analysis status and final
result for that broadcast.

A scheduled Start records the selected broadcast and its generation before
dispatch. The worker can recover a missing queue job for that same broadcast.
A later Start has its own generation and leaves the earlier result intact.
If a pre-upgrade Start cannot be tied to its broadcast, it keeps an unknown
outcome. For an AISA broadcast whose original startup cannot be attributed,
check the channel before retrying.

After an upgrade, a pending legacy Stop can resume when the broadcast still
owns the original encoder and the worker can establish that no other admission
advanced its generation. Heartbeat polls do not affect that decision. If the
worker cannot establish this binding, it saves the unknown outcome and a missed
schedule alert for delivery, even across worker restarts. A separately queued
Stop for the same broadcast can still run.

An upgraded worker can reconcile an exhausted scheduled Stop from an older version by checking the recorded broadcast and encoder. If a job expires from the queue, the worker checks each recorded encoder. It can requeue the Stop under a new queue job ID when its exact handoff survives and the worker had yet to claim it. If an older handoff lacks that evidence and a stop cannot be confirmed, the channel can show **ERROR**. Open the affected airing and choose **Stop channel** to retry.

If Bitmovin rejects creation of a stream, muxing or DRM resource with HTTP 401 or 403, correct the account credentials or permissions and retry Start for the same broadcast. For an explicit HTTP 429 on the create request, wait at least one minute before retrying. If DNS lookup for the original Bitmovin host failed before connecting, retry after name resolution recovers. If a request may already have reached Bitmovin, the worker looks for the resource under its original encoder or muxing before resuming. An empty lookup leaves that step unresolved.

Clearing schedules keeps startup and shutdown records that the worker still
needs. If no queued Stop remains and the channel or feeder is still active,
confirm the intended broadcast and choose **Stop channel**. The worker also
checks for missing startup queue jobs when a channel is first created.

A scheduled Stop keeps its admitted broadcast and encoder through queue retries. Its schedule-fired notification records queue handoff. A terminal status check confirms the broadcast ended. The schedule shows **Delivered** when the worker also has an acknowledgment for that schedule's own Stop request. Without that acknowledgment, observed termination leaves delivery **Unknown**.
For new stops, confirmation records one notification per broadcast. The worker
can finish delivery after the channel is deleted. A network or HTTP failure is
retried up to five attempts. A refused host or invalid destination configuration
ends delivery with a failure. If no rule matched, delivery history has no entry. A destination can receive the event again after a retry or worker restart.
For stops already in progress during upgrade, prior delivery can be unknown.
In that case recovery records the uncertainty and skips a replacement notification.

If a managed AISA channel stays in **Stopping** after the worker that accepted a manual stop exits, reopen the channel. **Stop channel** becomes available to its preview owner when the 20-minute dispatch lease expires and the current airing has a per-target stop record. Confirming it retries that airing. The worker checks the Analysis and encoder IDs and reads back any previously reserved send. If a legacy stop has no per-target record, check both resources in the provider account before attempting further action.

If managed AISA already has a final result and a terminal encoder, the worker can finish stop confirmation after the last feeder exits. A RESTART that loses its worker returns an error after its ownership period expires. Check the provider or use Stop on the same encoder.

A START error can leave the provider state uncertain. Startup cancellation
prevents further START retries once the worker observes it. If a request is
already in flight, the worker waits for its outcome, then checks and stops that
exact encoding before confirming termination. Provider or network failures can
leave that confirmation pending.

The worker reserves one Live processing slot for stop commands and startup
cancellation, so other channels waiting to start cannot occupy every slot.
`LIVE_CHANNEL_CONCURRENCY` sets the action slots per worker (default `8`, minimum
`2`). Ordinary Live actions use at most one fewer slot. Scheduled encoder
status and heartbeat reads have a dedicated slot and can use spare ordinary
slots when a previous read is still running. Blank uses the default.
Invalid values prevent the worker from starting. This reservation lets a stop
begin during a busy startup period; provider or network failures can still
prevent confirmed termination.

A terminal provider encoding cannot restart. Broadcasting the channel again
creates a new run and encoding; insertable content is registered for that run.
**Copy settings and edit** opens the wizard when it can reproduce the plan.
Other supported plans open as editable JSON. Copying does not start work. See
[Troubleshooting](./TROUBLESHOOTING.md) if state or cleanup remains uncertain.


## Inspect a run’s provider resources

Open the channel’s run history and expand **Inspect provider resources** for the airing you want. Select a recorded step to read its details or, where supported, the provider collection under the same parent. Recorded resources on Live runs are read-only. Adopted channels and AISA runs support inspection according to their access rules.

Select a recorded muxing in the airing to view its DRM systems, or the ID3 tags of a Progressive TS muxing. The list is scoped to its original encoding, muxing and provider account. Open a row to verify the type, timestamps and available metadata stamp.
