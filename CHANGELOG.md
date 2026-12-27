# Changelog

Notable changes are recorded here for people installing and using bitovp.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
with versions based on [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

**Upgrade** — Pause writers and schedule the
[Live handoff migration and preview cutover](./docs/OPERATIONS.md#live-handoff-and-measured-preview-upgrade)
before upgrading Web and Workers together. Reload open Live and QC tabs.

### Fixed

- Preserve isolated black or bright frames in Live VMAF estimates, including at segment boundaries, when independent matches agree on the exact phase. Exclude recovered estimates, frame-rate conversions and unfinished captures from comparisons.
- Keep independently aligned Live VMAF segments when a neighbouring segment needs a retry. Exclude contradictory matches and report drift across the retained segments.
- Align 8-bit and 10-bit Live video on a common luminance scale, reject incomplete frame signatures and verify media versions against the captured manifests. Keep other renditions readable when one stored series is damaged.
- Preserve the full precision of new Live VMAF results in PostgreSQL so that rounding during storage cannot invalidate a verified score.
- Bind a Live VMAF capture to its original feed and source version. Preserve the reference pixels during alignment and withhold scores when no sample can be verified.
- Use the same accepted samples for Live VMAF charts, pooled scores and exports. Keep the full set of readings with exclusion reasons in diagnostic exports.
- Keep each Live mirror's access choice through draft edits and template reuse. Require confirmation before a mirror can become public.
- Keep the same inspection or Live VMAF request after a queue acknowledgement is lost. Bind Slate registration to the inspected object version.
- Bind Live verification, recording and cleanup to the accepted broadcast and request. Leave cleanup unconfirmed when evidence is incomplete.
- Calculate VMAF report dimensions and scaling per rendition. Use the selected videos' measured timing and source versions for playback and score comparisons.

### Changed

- Read [Live VMAF results](./docs/API-USAGE.md#live-vmaf) from `liveResults`. Drain old captures and check worker scratch space before upgrading.
- Include row-level reference dimensions and measured frame times in VMAF exports when available. Read CSV fields by column name.
- Update the Web, Worker and local evaluation images to Node.js 24.24.0 and the editing gateway to nginx 1.31.11.

## [1.5.0] - 2026-12-23

**Upgrading from v1.4.2** requires a maintenance window. Pause uploads,
event delivery and new submissions. Let the existing Worker finish pending
jobs, including Watch Folder handoffs and QC. Stop all writers, back up
PostgreSQL and private configuration (including `MASTER_KEY`), and verify a
restore. Run the [template preflight and database checks](./docs/DATABASE-UPGRADES.md#inspect-saved-templates-before-replacing-writers).

Apply all 22 migrations from `20261211141000_heartbeat_observation_source`
through `20261218020000_vod_stop_evidence` in order. Upgrade Web and all
Workers together. Native installations also require coordinated File QC,
history index, event rule and Work Order upgrades. Follow the
[reopening checklist](./docs/OPERATIONS.md#reopen-a-site-after-an-upgrade)
before resuming delivery.

### Added

- Switch between GPU and CPU-only views in the [public demo](https://kazuhide.github.io/bitovp/#/demo). Try timeline editing, Live controls, Watch Folders and quality checks with sample data in the browser. Reset the demo to clear the session.
- Prepare and review [VOD Work Orders](./docs/VOD-WORK-ORDER.md) in batches. Map input files to jobs, check output grants and follow the resulting jobs through QC.
- Inspect media files, review findings and verify corrected outputs with File QC. Stage eligible single-file deliveries until the output passes the configured checks.

- Test manual ad breaks, scheduled ESAM signals and embedded SCTE-35 with a [synthetic SRT source](tools/scte35/README.md) and a [Japanese field guide](docs/verification/scte35.ja.md). Live now checks the broadcast you selected before sending a cue or media point. The worker avoids repeating a manual break after a lost provider response.

- Choose from eight new Live samples for ABR, sports, short segments, redundant SRT or RTMPS, SCTE-35, MP4 recording and MediaPackage v2 at 30 fps. The RTMPS samples use a fixed server. Reserve keys for repeat broadcasts or use fresh keys on each start. The channel page includes OBS and FFmpeg test instructions for CPU-only hosts.

- Try CPU-only evaluation on a local Docker host with Bash or PowerShell. Start with localhost, add webhook delivery through a Quick Tunnel, or share the dashboard over LAN HTTPS. The [Japanese evaluation guide](docs/EVALUATION-GUIDE.ja.md) covers these options and the two AWS deployments.

- Check which operations need a local GPU in the [Japanese feature guide](docs/LOCAL-GPU.ja.md). Web and Worker now share the same GPU rules, checked against an executable Lean model.

- Check AWS account, DNS, bucket and network capacity before creating a CPU-only evaluation environment. Follow the [Japanese setup guide](docs/AWS-SETUP.ja.md) to deploy a dedicated VPC and register the first administrator.

- Open detailed charts alongside the Live delivery timeline, drag the divider to resize them and compare measurements at the same time. A separate window stays on the selected broadcast. Viewer metrics are available with a configured production Analytics gateway.

- Compare Bitmovin notification history with signed receipts in Webhook settings. Inspect delivery and processing percentiles, receiver outcomes and the time until new rows appear in the current tab.
- During shutdown the worker keeps queues available until active consumers and their callbacks finish. Logs identify waits by queue and phase.

- Prepare independent V1 and A1 edits for cloud concatenation on Bitmovin Encoder 3.0.0 with H.264 and AAC. The original cuts stay in place. A single black and silent MP4 fills any gaps, and gap-free edits need no new media. Full MP4 preparation remains available.

- Follow VOD stage progress and manifest results, and check Live input changes and manifest readiness. Compare subscription status and signed deliveries with the last provider check.

- Administrators can compare independent black-frame and audio measurements through the File QC shadow API. Eligible full scans use the fileqc17 FFmpeg build. Existing verdicts, approvals and delivery gates continue to use the original measurements.
- Inspect slow Live uploads by output path and time, configure DVB TTML subtitles, and reset DVR at a UTC timestamp. Restarting the HLS media sequence requires a separate choice.
- Opt in to 24/7 Live channels or Nielsen PCM-to-ID3 extraction. Live Media Ingest outputs can carry generated tags on a timed metadata track.
- Review File QC scenes in priority order, see how each measurement compares with the saved limit, and preview eligible MOV, MXF and MP4 files with synchronized comparison, low speeds and channel audition. The viewer verifies the measured bytes before preparing a private proxy for a source without a version ID.
- Distinguish short fades with continuous picture timing and sustained audio from losses of signal. Compare reviewed scenes in a linked full output scan and flag new or extended defects. Inspect prior decisions and request local model advice without changing the verdict.
- Check channel peaks, signed waveforms, balance, phase and silent intervals. Compare a proposed gain adjustment with the measured result of a linked correction.
- Compare an output File QC report with its linked intake. Overlay loudness or stereo phase and jump to the largest change between measurements taken at the same time.
- Inspect sample peaks and signed PCM waveforms by physical channel in ADM BWF files. The browser reads at most one second and 2 MiB per selected interval.
- Review File QC findings with evidence, interval playback, measured audio tracks and a shared timeline. Filter open findings, zoom to an interval and move between findings without losing draft review notes.
- Check ADM BWF channel assignments against track references in the browser and export a JSON report. The metadata check skips the audio payload.

- Start VOD jobs from AWS S3 upload events in watch folder rules. Use the [Lambda forwarding example](./docs/user-guide/LIBRARY-AND-ADMIN.md#s3-events-with-aws-lambda) to connect a bucket prefix.

### Changed

- Review each queued Watch Folder notification and its destinations before replay. Authorized administrators can discard one notification after recording a reason. Update the CLI, application and forwarder together.
- New VOD jobs use `und` for unlabeled audio in both primary manual HLS and DASH manifests. Restoring older drafts preserves their original language tags.
- Verify S3 object grants separately from playback using [the evaluation guide](docs/EVALUATION-GUIDE.ja.md). A private S3 object ACL alone does not restrict access through a public CloudFront URL.

- Match the Japanese Live preset names and re-upload help to the wizard controls. The [evaluation guide](docs/EVALUATION-GUIDE.ja.md) now explains private S3 writes and browser playback through CloudFront.

- New sessions start in the Paper theme. Existing theme preferences are preserved. Live and VOD creation now link directly to the next field, show optional controls on demand and keep the primary action on the final step.

- Switch Live presets in place, undo the last switch, select a verified RTMP input and review program timing before starting a channel. A pending creation can be checked without submitting another channel.

- Keep common settings when switching between VOD streaming and file outputs. The wizard protects mode-specific edits and places codec options alongside their encoding settings.

- Webhook settings show live manifest receipts and processing times by output. Direct notifications are excluded from state history comparisons. A count difference alone cannot establish a delivery failure.
- Running VOD encodings adapt status checks to the spacing of signed progress notifications. Bursts and stale samples keep ordinary polling. Only the provider status read can finish the job.

- Show sampled subject boxes with one toggle in Content Library MP4 and WebM previews. Crop diagrams appear when the video dimensions load. Neither action records an editing approval.
- Update the public Bitmovin API SDK to [1.292.0](https://developer.bitmovin.com/encoding/docs/rest-api-services-12500-12990). AV1 supports single-pass bitrate encoding, H.264 supports up to 135 slices, and HEVC exposes access unit delimiters and B-pyramid control.
- Replace retired H.264 and HEVC presets before launching older plans. Choose a supported output for former FTP or SFTP destinations and Dolby Digital or Dolby Digital Plus for former AC3 or EAC3 configurations. Existing records remain available.
- Improve Japanese line breaks, mobile navigation, and chapter layouts on the public site and clarify instructions throughout the Japanese user guide.
- Simplify Japanese status messages and Per-Title guidance, standardize terms across the app and demo, and group the Japanese guide into six parts while keeping existing chapter URLs.
- Refresh Live, MoQ, VOD, VMAF Lab, and clip editing from committed activity updates. Keep the selected view current after reconnecting.
- Use registered Live Heartbeat Push for monitoring and retain 30-second Pull for runs without Push. Check a registered run when its Push observations stop arriving.
- Deliver verified provider notifications from the durable inbox. Use terminal VOD notifications to check the encoding state promptly, with reconciliation when delivery is missed.

### Fixed

- Ten fixed-bitrate VOD samples now request HLS media playlist version 6 for fMP4 segments with `EXT-X-MAP`. The master playlist version and previously saved plans stay unchanged.
- The Live verifier accepts `--live-feed-once` with `--live-feed-seconds` to send compatible input once without loop normalization. Existing feeder permissions and the default loop mode are unchanged.
- VOD verification can now save a dry-run report. Prepared scenarios show `SKIP` until an encoding has actually been submitted and verified.

- Resolve missing or replaced polling candidates after a complete scan and a storage check. Uncertain work still blocks shutdown.
- Verify Webhook cleanup before deleting an AWS evaluation stack. Automatic refreshes no longer extend an idle session. Recover an interrupted local tunnel switch with `webhook recover`.
- Open the selected Live run when inspecting a heartbeat registration or recording.

- Clearing `PUBLIC_READ` in the VOD wizard now requests `PRIVATE` for outputs that inherit the setting, including new file exports. Imported plans preserve omitted ACLs and individual overrides. Choose [Use PRIVATE](docs/user-guide/VOD.md#output-access) to set a missing default without editing JSON.

- Clear the submitted Live draft when a delayed autosave overlaps recovery of a lost creation response. Preserve later edits and drafts written by another tab during recovery.

- Replay queued S3 Watch Folder events with AWS CLI v2 by passing the Lambda function name explicitly. A failed invocation leaves the message available for retry.

- Keep signed Live Heartbeat samples on the monitoring timeline when PostgreSQL runs in a time zone other than UTC.

- Request both connection and disconnection events explicitly for new Live input subscriptions.

- Reconcile Webhook histories when Bitmovin returns a next-page link on the final page. Preserve partial results if the bounded confirmation is inconclusive.

- Webhook settings now compare fired alerts even when the same subscription also reports resolutions. All signed receipts remain in the delivery history.

- Bound the storage inspection retention sweep’s database lock wait so the Worker can stop while native deployment holds its admission lock. A later sweep retries expired rows.

- Show analysis separately from input file analysis. Keep a reported stage completion visible when a later progress sample says it is running at 100%. Verify the manifest and event before removing each manifest notification.

- Enable signed Live heartbeats for stable Encoder 3.x releases. Separate deliveries from the same subscription and preserve newer progress when notifications arrive out of order.

- Confirm DVR resets that discard playback history and prevent a reset from following the operator into a different broadcast. Keep upload details readable on narrow screens and use the selected time zone.
- Check retired settings before enabling watch rules or starting Live channels. Preserve access to previous recordings and provider history.
- Keep subtitle choices legible and show when audio, watermarking or codec settings are incompatible. Copy a redacted Live start request from the recorded step when enough details are available.

- Show the failed VOD output and what to check when an upload fails. Keep technical details available and open the matching error definition when a code was recorded. The catalogue now loads with Bitmovin's undefined retry entry.
- Keep File QC loudness measurements and silence findings when a loud signal cuts to digital silence. Update the worker media tools to the matching `fileqc14` build.
- Use consistent typography in Live detail disclosures and wrap long section labels within the available width. Clear the previous end time after a successful restart of the same Live run.
- Show a compact broadcast summary in Grafana with the run status, first verified input connection and end time. When input history is unavailable, show the run creation time with its own label. Keep Push and Poll measurements in the history and charts.

## [1.4.2] - 2026-12-09

Back up PostgreSQL and apply migrations `20261205232000_initial_live_provision_request` and `20261208100000_live_origin_playback` before updating Web and Worker together. See the [database upgrade guide](./docs/DATABASE-UPGRADES.md).

### Added

- Open an optional Grafana dashboard from a live channel to compare encoder heartbeat and packaging measurements with playback metrics for the selected run. Add playback metrics by configuring the optional analytics gateway and correlating player telemetry with the run.
- Open a two-rendition AVC/AAC live sample and play an external origin's HLS or DASH from the channel detail page. The preview shows what the viewing browser observes alongside the existing encoder status.
- Show each local editing GPU with its registered models in Clip editing settings. Choose a verified model for new jobs and refresh the cached inventory on demand.
- Check sign-in, the VOD and Live lists, and small private-preview playback after each configured dev deployment.

### Changed

- Use the lowercase project name bitovp in the console and documentation, including installations that saved the previous default name.
- Verify the installed Web and Worker against sealed external workflow outcomes before publishing a draft release.
- Verify installed workflows from submission through playback and exercise interruption recovery with isolated fixtures.
- Check deployed identities and authenticated artifact access. Preserve rendered artifacts and tenant isolation in database upgrade and restore rehearsals.
- Capture cross-screen layout evidence and report CI feedback time, reruns, and confirmed regressions.
- Deploy merged main to an isolated dev installation using a systemd user timer, with verified cutover and rollback.
- Fit long VOD job and Live channel names on one line and open the full text from the detail header. Long VOD labels and template names have the same control.
- Run isolated installed GUI submission and playback checks in parallel when CI runner capacity allows. Verify key detail, comparison, and clip-result controls with enlarged text in English and Japanese.
- Validate PostgreSQL and Worker test counts before running the selected change verification profiles.

### Fixed

- Choose Live HD or Custom Live automatically from the configured channel, including imported plans and templates. Show the reasons for Custom Live before creation.
- Preserve audio rendition names when opening live plans in the wizard and show which fields change when a plan needs JSON editing.
- Set a 128 MiB Redis memory budget in the standard and customer Compose deployments when `REDIS_MAXMEMORY` is omitted or blank. See the [queue memory upgrade guidance](./docs/OPERATIONS.md#redis-queue-memory) for populated installations.
- Align the Per-Title simulator with Add video where space allows. Keep related actions together as VOD and Live wizard sections wrap within the available pane.
- Wrap long Live copy-and-edit notices within the wizard when resizing the plan preview.
- Show queued VOD jobs separately from running jobs. Offer Live startup cancellation only once there is a start request or startup in progress.
- Require fresh, verified results for every selected provider release scenario. Missing, skipped, or incomplete outcomes now fail the release verification command.
- Make the required quality check depend on the tests that prove it can detect known faults. Check customer copy, the caption runtime, and provider release acceptance during relevant changes.
- Restore the selected row, position, and filters when returning to VOD jobs or Live channels from details.
- Establish the first presented frame for paused CAMBI comparisons in Safari and retain the correct report clock during synchronized playback.

## [1.4.1] - 2026-12-04

Apply the standalone VOD analysis migration (`20261204130000_vod_standalone_analysis`) before updating Web and Worker together. See the [database upgrade guide](./docs/DATABASE-UPGRADES.md).

### Fixed

- Pause the Bitmovin VOD Clipping API in the VOD wizard and Library. Web rejects new requests and Worker stops dispatching VOD Clipping operations, including on installations that previously enabled the API.
- Mark pending Clipping API operations as paused and keep completed results accessible from the VOD job or Library. The Library uses the local clip editor when clip editing is enabled. Main-encoding AI Scene Analysis and AISA for Live continue to use their existing settings.

## [1.4.0] - 2026-12-03

For existing installations, back up the database and apply the three VOD clipping migrations before updating Web and Worker together. See the [database upgrade guide](./docs/DATABASE-UPGRADES.md).

### Added

- View detected moments, recording availability, and available clip renders in channel details with the [AISA for Live preview enabled](./docs/aisa-live-preview.md).
- With the Bitmovin VOD Clipping API enabled, choose it in Clip editing settings. From the Library, analyze eligible VOD sources and request, track, and play clip renders.

### Changed

- Set the segment length per muxing in Live Packaging and retain each value when copying a channel or restoring a draft.
- Use the same encoding-setting disclosure style for Live custom data and place key moment detection last.
- Label VOD SCTE-35 triggers by their API resource and shorten the AI Scene Analysis checkbox label.

### Fixed

- Keep comparable QC series on the same chart when a selected report has no measurements.
- Omit the HLS variant audio group when its manifest has no separate audio renditions, including clear VOD video-only output.
- Count alternate video muxings selected by a variant's HLS VIDEO group as used when validating a Live plan.
- Recover VOD drafts with malformed optional muxing controls while retaining their valid settings.
- Count decimal Live segment lengths exactly at the DVR budget boundary and keep the suggested window within the budget.
- Restore a Live draft with a null muxing segment length using its inherited setting.
- Keep Live Push heartbeat trends scoped to the requested channel and airing.
- Make bundled HDR VMAF models readable by the Worker runtime user.

## [1.3.6] - 2026-12-02

### Added

- Relay Bitmovin Live CMAF tracks to AWS MediaPackage v2 with the standalone Media Ingest relay.
- Resize columns in the VOD jobs and Live channels lists. Each list keeps its own widths in the current browser.
- Configure remaining Dolby Digital, Dolby Digital Plus, DTS:X, H.262, MJPEG, and VP8 codec controls, plus NexGuard NGPR payload IDs and Live input track selection.
- Author Segmented RAW AAC and time- or frame-positioned raw ID3 packets. Configure ClearKey, PlayReady, and Progressive TS AES for supported VOD delivery using saved keys.
- Configure VOD text timecode, frame rate, and font size expressions. Choose MP3 output channel layout and set MP2 and Vorbis layouts in Encoding settings.
- Encrypt HLS fMP4 with SAMPLE-AES or Packed Audio with AES-128 using saved keys and existing key files. Verify HLS key references and fMP4 protection metadata during delivery checks.
- Set CMAF switching set IDs on VOD and Live tracks. Set optional numeric label IDs on manual DASH adaptation sets.
- Author fragmented MP4 minimum fragment duration and segmented WebM naming templates. Package a clear Progressive WebM file as a manual DASH on-demand representation.
- Register a VOD SCTE-35 cue from the wizard. Move an active VOD encoding to another Cloud Connect infrastructure. Optionally shift the progressive MP4 archive start when resetting a Live DVR window.
- Use Azure Blob with a Microsoft Entra service principal, configure AWS S3 role External IDs and output options, and set SFTP transfer options on saved connections.
- Select AES-128 for HLS transport streams and standalone Widevine or PlayReady for supported fMP4 and MP4 delivery. bitovp uses saved keys and links encrypted outputs to the selected manifests.
- Set WebVTT offsets and chunk names, burn in ASS or SSA subtitles, and configure thumbnail sampling, JPEG sprites, and manual HLS I-frame filenames. Export MP3 and Packed Audio from the VOD wizard.
- Package DVB subtitle tracks in Broadcast TS and configure stream PIDs, audio language and transport flags. Verify configured track PIDs and language against the delivered TS file.
- Burn in embedded DVB subtitles on supported Zixi Live H.264 renditions.
- Set Dolby Digital and Dolby Digital Plus preprocessing and Dolby Atmos dynamic range compression. Configure H.262 sample aspect ratio and VP8 GOP and CRF in Encoding settings.
- Enable Bitmovin PSNR during encoding for supported fixed VOD video renditions in the wizard's Quality control section. View results in the job's Resources tab.
- Choose how conditional audio affects a multiplexed output. Configure fMP4 compatibility, Broadcast TS clock and PES settings, and XDCAM HD 422 MXF file delivery.
- Set input conditions for standalone WAV, MP3, and Packed Audio exports. Conditional single-track delivery sends Bitmovin's default output omission policy explicitly.
- Set track display names and languages once for encoding and delivery. Embed SCC or SRT as CEA-608/708 captions and configure WebVTT cue formatting.
- Reuse S3 regions and S3-compatible addressing from saved connections. Configure peak limits and dynamic range compression for Dolby Digital and Dolby Digital Plus.
- Change the priority of a queued encoding. Retry failed video jobs with frame recovery and see the selected decode policy in QC run details.
- Enter custom data on new VOD encodings and Live channels from their creation forms. Saved plans keep the metadata for reuse.
- Set output color range and chroma location, and override source color tags in advanced video settings. Configure rate control and picture settings for native H.262 and VP8 configurations.
- Configure dialogue level, surround signaling, and stereo downmix metadata for Dolby Digital and Dolby Digital Plus.
- Label VOD filter resources with an optional name and description.
- Configure Azure Speech caption formatting and timing, transfer options for Aspera and FTP, and descriptions for Cloud Connect regions and prewarmed pools in Encoding settings.
- Show recorded Bitmovin trial results in API coverage and its CSV export, with the tested bitovp revision, SDK, and observed outcome.
- Manage additional inputs, outputs, Azure Speech caption filters, provider templates, and watch folders in Encoding settings. Use the same page to inspect operation receipts.
- Browse account-owned DASH, HLS, and Smooth manifests. Generate Smooth manifests with Bitmovin defaults and manage recorded HLS tags and DASH protection records.
- Copy an existing native CMAF DASH Content Protection association to a draft representation of the same encoding and muxing. Remove an association created by bitovp using its operation receipt.
- Create BIF thumbnails, convert SCC captions, and package WebVTT sidecars from the VOD output form.
- Tune program and packet IDs for MPEG-TS output, export Broadcast TS files with optional muxing controls, and insert timed ID3 tags in Progressive TS.
- Set DRM output access and resource labels for supported VOD and Live containers.
- Configure provider PSNR in VOD Plan JSON.
- Author additional VOD formats including MP3, MXF, Packed Audio, and Segmented Raw. Add supported DRM to recorded packaging plans and inspect Packed Audio AES resources.
- Detach recorded VOD stream filters and remove the confirmed group of DNS mappings for a Live encoding.
- Remove the entire stream-filter collection for a recorded VOD stream or the ingest DNS mapping collection for a verified bitovp-managed Live run.
- Browse Bitmovin Encoding inputs, outputs, templates, watch folders, codecs and filters from Settings with an explicitly scoped account.
- Configure AWS S3 role-based input and output for a fixed-ladder VOD job and reuse those settings in saved plans and template YAML.
- Keep role-based S3 delivery mirrors private and reconcile role resources after an interrupted create request.
- Inspect HDR10+ sidecar input streams, HEVC configurations and additional audio outputs in recorded jobs. Open output information for supported muxings to view their duration, container bitrate and file size.
- Browse related muxings, input streams, sidecars, captions, and DASH or HLS resources in a recorded job or run using its original provider account.
- Inspect resource types, metadata field counts, recorded encoding diagnostics, and provider usage statistics in the selected Bitmovin account.
- Create and remove supported Bitmovin codec configurations in Settings, with a recorded result to recover an interrupted request.
- Send a pseudo-live source once through the feeder API, with duplicate playback prevention and a recorded end-of-file result.
- Optionally run the QC queue on a dedicated worker with the same tenant checks and shared host reservations as the main worker.
- Export a selected VOD audio track to a mono or stereo PCM WAV file, or copy a verified AAC or PCM track into a supported MP4, MOV or WAV file from the file-output wizard.
- Extract DVB bitmap subtitles from a Live transport stream by absolute track position. Publish segmented WebVTT in HLS or DASH, or WebVTT in fMP4 for DASH. Save language, display name and packaging in Live templates and drafts.
- Extract CEA-608, CEA-708 and DVB subtitles from VOD input media into WebVTT files or HLS subtitle tracks. Templates retain the selected channel, service or track position.
- Browse the DRM configurations and Progressive TS ID3 tags attached to a recorded VOD or Live muxing.
- Inspect recorded provider resources from VOD jobs and Live runs. Operators can remove individually confirmed resources from a finished VOD job and check the outcome of an interrupted removal.
- Configure SPEKE for VOD MP4, TS and WebM outputs, including progressive TS and WebM files. Reuse encrypted-only VOD presets and export progressive TS FairPlay or progressive WebM CENC outputs in template YAML.
- Configure VOD HEVC/HDR10+ with a video and metadata JSON sidecar on the same input storage, and retain this source when editing a saved plan. The input timeline remains unavailable for HDR10+ in this application. The Web and Worker now use the published Bitmovin JavaScript SDK 1.289.0. HDR10+ requires Encoder 2.294.0 or later.
- Show Live input aspect ratio, audio channel count and channel layout supplied by Encoder 2.294.0 as first-connection metadata. Missing or malformed values remain unavailable and do not become fresh health evidence.
- Select HE-AAC v1 or v2 in VOD and Live audio ladders and preserve profile-specific signaling in saved templates.
- Configure per-rendition input conditions in VOD and Live, including nested AND/OR comparisons on source tracks.
- Configure enhanced deinterlacing, frame-rate conform, interlacing, and a resizable watermark on VOD video renditions. Mix input channels or normalize Dolby loudness on compatible audio renditions. Saved templates retain each rendition’s filter order.

### Changed

- Organize advanced codec controls under shared headings, and align the VOD ad cue and custom data disclosures with other Encoding settings.

- Show the plan preview beside the VOD and Live forms. Drag the divider or use the arrow keys to set a width shared across both screens. VOD opens Encoding Template YAML and Live opens Plan JSON. Keep the selected view when moving to the drawer, and preserve VOD settings when switching creation types.
- Restore VOD codec, audio, and manifest field proportions. Edit additional codec parameters directly in Advanced and check missing form fields on the Review step. Set packaging per output with full-width destination paths.
- Group rendition, packaging, manifest, and resource settings by purpose. Surface audio and video settings where they are edited and keep detailed explanations in information overlays.
- Exclude SFTP input and output settings, HLS subtitle DRM, and Progressive WebM DRM from the Encoding POST parameter coverage ratio.
- Exclude Stream creation output destinations from the Encoding POST parameter coverage ratio.
- Apply the documented scope to the Encoding POST parameter coverage report. New AWS S3 outputs explicitly use Signature Version 4.
- Exclude names, descriptions, and resource custom data from POST coverage. Encoding creation still includes custom data.

- Measure Encoding POST parameter coverage against writable fields from Bitmovin's published request definitions. Show the respective counts for audited GUI controls and values populated by the application.
- Extend the POST parameter audit with advanced controls, resolved resource IDs, and application-generated ownership data. Lean checks declared input fields against the audit.
- Show source coverage for all 1,098 Encoding API operations in SDK 1.289.0 in Settings. Filter and export the recorded app routes and SDK transport test evidence.
- Default new VOD wizard configurations to Encoder 2.294.0 (Beta), preserving saved account defaults, drafts and imported version choices.
- Document the Encoder 2.294.0 Live HLS `BANDWIDTH` / `AVERAGE-BANDWIDTH` correction: produced bitrate with a configured-bitrate floor. The provider supplies this behavior; bitovp does not rewrite these values, and VOD manifests are unchanged. See the [official release notes](https://developer.bitmovin.com/encoding/docs/encoder-22500-22990#22940-beta).
- Align the VOD, Live, Content Library, and quality guides with the current workflows. Consolidate completed plans into the relevant guides and correct shell examples in the API reference.

### Fixed

- Group VOD Review messages under one label per step. Number multiple items and keep each item linked to its setting.
- Show a single formatted region label per row in the VOD jobs list.
- Reconcile VOD creation, start, and cancellation after a lost provider response. Send Live stop and restart only once per dispatch.
- Send the video and audio stream layout and a valid program map PID for Broadcast TS. Select the required preset for XDCAM MXF and probe completed MP3 outputs as MP3.
- Retain newer VOD and Live draft edits during session refreshes and avoid restoring revisions already submitted in another tab.
- Retry Quick Launch with the original creation key when the effective settings match, including pending launches from 1.3.5.
- Keep the VOD and Live Quick Launch settings and operator that initiated a request when the browser resumes it after going offline.
- Require matching HDR10+ metadata when replacing a withheld picture and retain both source roles when the original job is deleted.
- Protect private VOD source locations and keep output format summaries available in Compare.
- Recover an uncertain Live stop after verifying the affected encoders and feeder shutdown. A confirmed stop records the broadcast outcome and a pending notification. Delivery can continue after channel deletion. Background recovery checks provider status.
- Recover a scheduled Live start even when the queue retains an older attempt at the same schedule.
- Allow a worker with shared resource admission to run compatible local QC measurements concurrently within the host CPU and memory budget. Apply the reserved decoder limits to CAMBI scoring and frame-timing probes.
- Start standard QC automatically when Redis becomes available and confirm queue ownership again before resuming work if its registration is lost.

## [1.3.5] - 2026-11-25

### Added

- Run repeatable local x264, x265, VP9/libvpx and SVT-AV1 training encodes through the experiment CLI and authenticated API, with per-worker parameter discovery, CPU VMAF and measured bitrate exports.
- Show instance-wide Redis memory usage and the configured Redis limit to platform owners in Settings.
- Optionally score an NVENC experiment with bitovp CUDA VMAF v1.0.16 alongside v0.6.1, export both measurements, and choose a scoring model for Lean selection.
- Change the target buffer, volume, and available video quality in the MoQ player while watching a live stream.

### Fixed

- Validate the MoQ relay authorization token type against the Encoding API range when saving or using a credential.
- Open compatible FMP4 and CMAF MoQ channel copies in the Live wizard with their relay and encoding settings populated.
- Remove completed and failed Live heartbeat and slate promotion ticks from Redis, including older ticks left by previous workers. Standard and customer Compose installations can set a Redis memory budget.

## [1.3.4] - 2026-11-22

### Added

- Accept CMAF muxings and chunk frame settings in MoQ Live templates and channel plans, with playback and observation history for those runs.
- Add opt-in MoQ playback analytics with weekly reports on attempts, outcomes, and time to first frame.
- Allow operators to opt in to reuse of verified native VMAF scores on eligible manual retries with matching inputs, model, and runtime.
- Add experimental opt-in CUDA transcription through a SHA-256-pinned Whisper executable for standalone library transcription.
- Allow local story drafts to limit transcription and clip analysis to an explicitly selected, verified scene.

### Changed

- Collect frame timestamps and source validation data in one probe for eligible H.264 clips in the video library.
- Reuse identical rendered parts within a VOD input timeline job when the source and FFmpeg arguments match.
- Skip redundant Vulkan CAMBI scoring work for uniform neighborhoods while preserving banding scores.
- Match manifest routes directly when each compatible route has a unique counterpart.

## [1.3.3] - 2026-11-20

### Changed

- Group the Live channel controls, omit unavailable summary values and redundant jumps, and make the Encoding ID easy to copy in Live and VOD.
- Give MoQ playback and observation charts more room, explain how the browser measures each value, and show manifest details only for manifest delivery.
- Use specific Japanese messages for missing records, failed reads and pending results across the app.
- Display MoQ playback and its recorded observations alongside separate player and encoder graphs.
- Open Live playback and history from the channel header, with input and encoder observations ahead of optional notification details.
- Keep the compact VOD preview at the right on wide screens and preserve detail layout as playback becomes available. Open reports near the job summary and navigate between job tabs by keyboard.
- Identify the HDR base video measured by VMAF and keep the model and measurement conditions alongside the selected metric.
- Highlight the current Live lifecycle stage and keep the last Bitmovin status reading in its information control.
- Plot MoQ output segment processing time from Live Heartbeat Poll or signed Push data.

### Fixed

- Copy live channels with MoQ or other JSON-only settings into an editable plan that preserves their configuration.
- Keep Live input coordinates and their copy buttons within the page on narrow screens.
- Restore focus after closing the enlarged VOD player.
- Keep Bitmovin status reads moving while Live channel starts occupy the action slots.

### Security

- Use the patched Effect version in Prisma tooling for [GHSA-7589-6fvf-x4pw](https://github.com/advisories/GHSA-7589-6fvf-x4pw).

## [1.3.2] - 2026-11-19

For existing installations, back up the database, apply the additive Prisma migrations, and update Web and Worker together. See the [database upgrade guide](./docs/DATABASE-UPGRADES.md).

### Added

- Try sample VOD timeline edits, pseudo-live logs, and AISA-informed clip editing in the public browser demo.
- Play clips, highlights and trailers directly from their cards on a content page and resize the clips panel on desktop. The catalog counts exported clips and links to the retained results.
- Review a clip's saved editing settings on its export page and open a new editing timeline from that version. The original project and export are retained.
- Find earlier clip generation jobs in the library by content name, status and update time, and reopen their progress or results.
- Turn a Japanese or English trailer instruction into an editable proposal. Confirm the duration and how much of the story to reveal, then review the selected AISA and transcript-based source ranges in the editor.
- Configure experimental MoQ-only Live delivery through encrypted relay credentials and expert JSON plans, with H.264/AAC fMP4 validation and audited Worker execution. A run-bound Player Web X preview uses separate subscriber credentials and an operator-supplied verified MoQ build. Diagnostics distinguish requested and selected Encoder versions/regions and provide bounded task metadata; each relay still needs interoperability verification.
- Retain MoQ preview statistics and received-video recordings after a Live run, with seekable playback, UTC charts, Encoder heartbeat correlation and exact-impression Analytics custom latency readback. Compact job and standalone players show saved observations and an independent client playback clock; historical times are explicitly estimated. Normal sampling intervals stay connected in latency charts while missing measurements remain gaps. Docker persists validated recordings in a dedicated volume.
- Start the MoQ player while observation storage and Analytics prepare independently. Normalize a late browser recording to the 90-second archive limit, show preview configuration checks before Live creation or restart, and link observed playback stages to the same run's Encoder heartbeat.

### Fixed

- Show live channels newest first by default and open the deletion confirmation from the Actions column, matching the VOD jobs list.
- Show confirmed Live encoder termination separately from the last run's errors and output evidence. Offer the action that matches the encoder state, keep terminal errors in run history, and explain Live-to-VOD eligibility in the relevant panel.
- Shorten Live Heartbeat diagnostics with inline help, clear archived-run labels and separate encoder and input timing. Distinguish configured renditions from observed encoding statistics and retain an explicit unavailable state.
- Keep MoQ subscriber capabilities, recordings and raw task downloads unavailable during owner view-as. Exclude provider Task text from ordinary MoQ histories and protect previously saved errors on reads; explicit administrator diagnostics remain available.

## [1.3.1] - 2026-11-18

### Added

- Validate all GitHub Actions workflows with actionlint as part of `pnpm check`, using a checksum-pinned tool in CI to reject invalid expressions and unavailable contexts before application qualification.
- Select fast verification contracts from an explicit Git change base, including staged, working-tree and untracked changes. Eight fixed profiles cover QC, authentication and tenant isolation, VOD/Live submission, timeline edits, Live lifecycle and Library recovery. Shared or unclassified changes select all profiles; receipts keep pending integration checks explicit.
- Require CI to demonstrate that fixed faults in tenant dispatch, non-idempotent start retries, HDR report grouping and child-process ownership fail their intended assertions, with the same complete suites passing before mutation and after source restoration.
- Explore the installed VOD wizard with bounded Bombadil action sequences and a replayed control fault. Verify local QC cancellation through the authenticated screen and real PostgreSQL, including competing completion, repeated requests and retained partial results; an intentionally broken status guard must fail the same database regression.
- Explore rendition-copy selection with Bombadil browser property tests, including duplicate-key and reorder sequences, a real historical bug control, and trace replay. Bounded component checks run alongside the existing installed-application tests.
- Request cancellation of pending or running local VOD QC measurements and optionally set an absolute LOCAL execution deadline. Partial results are retained, expired retries are refused, and request acceptance remains distinct from confirmed process shutdown.
- Run named QC contract checks through a bounded feature-verification CLI, with read-only readiness checks, strict test-result coverage and retained execution receipts. Focused checks state their scope separately from installed-application and provider validation.
- Exercise local QC reservations and deadlines with reproducible generated action sequences, covering cancellation order, exclusive work, memory headroom and permit cleanup. The quality report separates added defect detection from historical regression replay and execution speed.
- Compare two or three VOD delivery outputs directly in VMAF Lab report comparisons, with synchronized playback, seeking, per-output quality selection and one audible output. HDR and SDR measurement charts retain their separate evaluation contexts.
- Search the provider's Encoding Error Definitions by code, category or description from Settings and VOD/Live failure details. The account-scoped, read-only catalogue shows retry guidance without restarting jobs; incomplete or failed catalogue reads remain explicit failures.
- Reconcile codec, input-stream, filter and muxing creation paths against SDK 1.288.0, with a prioritized functional gap report separating GUI support, JSON-only controls and unqualified provider execution.
- Inventory Encoding API request contracts, including nested models, enums and path/query/body parameters, separately from source-call evidence. Bounded GUI-to-payload audits now distinguish reviewed fields from unconfirmed operations and provider execution.
- Measure retained clear fMP4 HLS outputs with native HDR VMAF and PQ CAMBI in QC Lab. Local CPU measurements support HDR10, AV1 Dolby Vision Profile 10.1's HDR10-compatible base layer, and HLG converted to PQ under a recorded 1000-nit display condition. Reports retain the exact measured fragments, color conversion, model identity and full-frame coverage; SDR measurements keep their existing runtime.
- Prepare independent VOD video/audio timeline edits as one full-resolution shared cloud input before starting an encoding job. The explicit preparation action keeps the primary source FPS, supports measured 8-bit BT.709 SDR video, uses H.264 CRF12 / AAC 320kbps, and verifies the uploaded object against its SHA-256 and source versions. Preparation is bounded to one hour / 4GiB; changing an edit invalidates readiness. This is a high-quality re-encode, not a lossless intermediate.

### Changed

- Keep comparison playback compact by moving explanatory notes into information popovers and removing its duplicate heading. Drag the desktop navigation boundary left to hide the menu and widen the players without restarting playback; use the edge button or keyboard to restore it.
- Avoid redundant parsing and broad DOM label scans in existing Web tests while retaining their assertions, complete source inventory and time limits.

- Run the complete Web test suite across four audited shards and reuse verified HDR native build outputs in the installed-application and offline-media checks. Cached native outputs still run the current HDR proof before use, and required coverage and source-build checks remain enforced.
- Update the Bitmovin API SDK to 1.288.0 and refresh the Encoding API census, including the new MoQ output operations. Existing runtime capabilities retain their current support boundaries.

### Fixed

- Keep installed browser checks from rejecting a disappearing Linux test process during cleanup. Wait for the owned process group to exit before removing its fixture.
- Reject unrelated or changed Bombadil violation sets during negative-control replay, validate retained observations with the actual component predicates, and execute validation through symbolic-link entry points. Keep installed browser tools within the wrapper's owned process group so interruption cleans them up. Keep custom Next.js image patterns disabled while its separate vendored matcher remains unpatched.
- Block repeated extglob compilation in the build/test dependency picomatch while an official fix for GHSA-fc5q-39xc-vjpf is unavailable. Dependency audits retain the native finding and verify the exact patch, every installed copy and bounded regression checks before classifying it as locally mitigated; repeated extglob syntax is temporarily unsupported.

- Keep each output file's Review row distinct while a draft temporarily contains duplicate video-stream keys. Preserve both destinations and the validation that prevents submitting duplicate streams.
- Copy the selected rendition's settings when generated stream keys temporarily overlap during editing, including the default last-row choice, without confusing UI selection with encoding identity.
- Keep local QC cancellation from being overwritten during terminal persistence, and recheck cancellation and the absolute deadline after reading gate results before publishing a passing encoding verdict. Retain completed measurement results without emitting a successful completion event.
- Read explicitly declared P3 D65/PQ RGB MXF references without footer seeking, accept their missing color tags, and require complete frame timing before HDR VMAF scoring. Preserve the admitted HDR decoder allocation when CAMBI is also enabled.
- Avoid periodically waking local GPUs during clip-readiness checks. Background checks use runtime and device-access metadata; new inference jobs and their execution each require fresh native GPU discovery. Missing devices or permissions keep clip editing unavailable.
- Keep clip projects editable when a subtitle paragraph has no measured timing anchor or its words fall wholly outside observed speech in a fully inspected audio range. Only that paragraph is omitted, with source context available in the editor; verified subtitles and the selected story remain intact. Missing observation coverage stays unknown and never becomes a silence claim.
- Check native clip-generation dependencies before long analysis, including the pinned ASR/VAD models, quality-adapter CLI, caption-alignment runtime, actual subtitle rendering and writable storage. Settings show component failures separately from local-model readiness; a shared CLI reports the effective service execution context for deployment preflight.
- Quantize timeline preview and prepared-input video cuts against one program frame clock, preventing cumulative cut drift across short clips while preserving the 30fps preview. Refuse intervals that cannot occupy an output frame before queueing media work.
- Validate prepared-timeline ownership and current source/output identity before submission, rerun, retry and Worker provider calls. Retain preparation receipts after preview expiry; canceled or unverifiable preparations cannot start a cloud job. An expand-only database migration adds the new task kind before Web/Worker replacement.
- Refuse cloud jobs before creation when paired audio/video concatenation programmes differ in source files, trims, positions or padding. Independent timeline editing and CPU previews remain available; use matching programmes or a source file containing the combined edit.

## [1.3.0] - 2026-11-15

For an existing installation, back up the database and configuration, run the
[upgrade preflight and migrations](./docs/DATABASE-UPGRADES.md), and restart
compatible Web and Worker services. Native installations need a shared
`VOD_INPUT_PREVIEW_DIR` that the Worker can write and the Web can read. If you
use native GPU quality scoring, rebuild and install the scorer and supervisor
from this release; an older scorer can retain the earlier frame-timing behavior.

### Added

- Compare the measured videos in CAMBI-only and combined VMAF/CAMBI reports, including across reports. The on-demand two-video player synchronizes presentation time without requiring reference FPS, supports recorded-point stepping and chart seeking, and shows unavailable score samples without inventing values. Finished CAMBI-only reports can be selected together in the Lab; VMAF and CAMBI-only report types are kept separate.
- Remove Library entries from the grid, list or detail page and restore them from Archived content. Removal keeps cloud media, encoding jobs, clip drafts and render history, and uses revision checks and operator permissions.
- Compare retained VOD QC videos from different VMAF reports in an on-demand two-video preview, with report/rendition labels, synchronized playback and chart seeking when the reports share their measured FPS. Reports without eligible media remain available for score comparison.
- Violin plots on individual VMAF reports and report comparisons show the distribution of every stored measured score rather than the line chart's bucket-minimum sample. The bounded histogram retains exact counts, mean and extrema, identifies subsampled runs and missing data, and uses a disclosed smoothed outline without clipping scores at 100.
- A read-only administrator preflight identifies saved templates and watch folders affected by changed delivery presets. A mandatory upgrade rehearsal preserves representative v1.2.1 data, credentials, passwords, tenant isolation and edit history through current migrations, then restores the original dump and reads it with the original code and keys. Interrupted rehearsals stop their upgrade work and remove their dedicated database and private credentials before exiting.
- Reusable organization-scoped VOD sources, with video/audio references and PNG/JPEG images retained across new edits. Images can be applied as output logos or prepared on CPU as 1–60-second V1 clips, appended with silence or used to replace video while retaining the existing audio. Prepared clips are saved to the selected storage for previews and final encoding.
- Boundary snapping for independent VOD video/audio clip movement, trim edges and ruler positioning, with a visible time guide, zoom-aware tolerance, an on/off control and temporary Alt/Option bypass.
- Manual VOD input timeline editing for linked or independent video/audio: browse storage files, trim, split, reorder and concatenate clips with a stable time scale, seek, zoom and undo/redo. Append to a selected track or replace a selected interval while preserving the opposite track and program duration; audio-only WAV/MP3 sources are supported. Edited-track gaps use black video or silence, with up to twenty seconds between clips and ten seconds at either end. Input editing preserves the normal VOD output settings, including HLS/DASH and progressive files. CPU-only FFmpeg previews use version-pinned range reads and do not require a GPU or Local LLM or start a cloud encoding job.
- Progressive single-file TS output alongside MP4, independently of HLS/DASH. Existing segmented TS output remains available.
- Progressive MOV container for VOD (`PROGRESSIVE_MOV`), and a wider Progressive TS: one whole `.ts` or `.mov` file for each video rendition, with the audio in the same file. Progressive TS holds H.264 or H.265 video with `AAC`, `AC3`, `EAC3`, `DDPLUS` or `DD` audio, and takes `segmentLength` beside `startOffset`, which is a whole number of seconds; Progressive MOV holds H.264 or H.265 video with `AAC`, `AC3` or `DD` audio. A Progressive TS without a file name is written as `output.ts`. The Packaging step offers each to the video renditions it holds, as "TS (single file)" and "MOV (single file)", and the single TS file to an audio rendition in a codec the file holds as well; the file-export flow offers them as "MPEG-TS (.ts)" and "QuickTime (.mov)" beside MP4. No manifest lists these files and DRM is not offered for them. Qualification verified H.264/AAC output in a short AWS Tokyo encode. Other codec combinations remain unmeasured, so the conservative `PLAN_MUXING_UNMEASURED_KIND` warning is retained and the file-export flow identifies the remaining qualification limit.
- Progressive WebM container for VOD (`PROGRESSIVE_WEBM`): one whole `.webm` file for each VP9 or AV1 video rendition, with Opus audio in the same file. The Packaging step offers it to VP9 and AV1 renditions as "WebM (single file)", and the file-export flow offers it as "WebM (.webm)". No manifest lists the file and DRM is not offered. Qualification verified VP9/Opus output in a short AWS Tokyo encode; other combinations remain unmeasured and the conservative `PLAN_MUXING_UNMEASURED_KIND` warning is retained. Bitmovin's API release notes say that a progressive WebM muxing with AV1 video takes no other stream: a plan that puts audio beside AV1 in one carries the warning `PLAN_MUXING_AV1_NOT_ALONE`, and the encoding may be refused.
- An MP4 container accepts AV1 video and `OPUS`, `DDPLUS` and `DD` audio, beside the codecs it had. A fragmented MP4 takes AV1 for DASH on-demand only: with `fragmentDuration` set and a `manifestType` other than `DASH_ON_DEMAND`, the plan is refused with `PLAN_MP4_AV1_FRAGMENTED_MANIFEST_TYPE`. An MP4 that an HLS manifest lists is refused when it carries Opus audio (`PLAN_HLS_OPUS_WEBM_UNSUPPORTED`), as an Opus audio leg already was. A codec that the container's format defines, and that no Bitmovin document read for this lists for the container, is accepted with the warning `PLAN_MUXING_UNVERIFIED_CODEC`, which names the rendition: `OPUS` in MP4, `EAC3` in Progressive TS and `AC3` in Progressive MOV. A Dolby Vision rendition in a Progressive TS or Progressive MOV file carries the same warning: Bitmovin's documents name Dolby Vision for fMP4 and MP4. The encoding may be refused, so check the first output.
- Validation warns of audio other than `AAC` or `DOLBY_ATMOS` in one container with Dolby Vision video (`PLAN_MUXING_DOLBY_VISION_AUDIO`). Bitmovin's rules for a muxing that carries Dolby Vision video name those two codecs only, so the encoding may be refused. The warning names the rendition, and the file-export flow shows it on the audio codec.
- The file-export flow offers every codec its containers hold. In Format, each file has its own video codec with that codec's advanced options: H.264, H.265 or AV1 in MP4, H.264 or H.265 in MPEG-TS and QuickTime, and VP9 or AV1 in WebM. HEVCv2 is offered beside H.265 to an account that may use it, and "BCF override" is shown in Basics for it. Each file also has its own audio: "Include audio", then the audio codec, channel layout, bitrate, sample rate and source, with a cutoff frequency for AAC, AC3 and EAC3 and loudness control for Dolby Atmos. Files with the same audio settings share one audio track, which is encoded once. Changing a file's container keeps a codec that the new container holds and that Bitmovin lists for it, and otherwise moves the file to the first codec of the new container. A track that leaves Dolby Atmos goes back to the input's own audio, a file that changes to HEVCv2 keeps only the H.265 settings HEVCv2 takes, and a file that leaves HEVCv2 drops the settings only HEVCv2 has. The screen says on the field when a container has not been verified on a live encode, when no Bitmovin document lists a codec or Dolby Vision for the container, when audio is set beside AV1 in a WebM file, when the container cannot hold a codec that a draft, a loaded plan or the Ladder step brought, when a Dolby Atmos track reads no Dolby Atmos stream, when a source is a stream that the file's video or audio cannot be made from (a Dolby Atmos or Dolby Vision stream read by the wrong track, a Dolby Vision metadata stream, a subtitle file), when AV1 is set with Dolby Vision, which is written as fMP4 only, when audio other than AAC or Dolby Atmos is set beside Dolby Vision video, when the input sequence has no audio and the file is set to include it, when an audio bitrate or sample rate is empty, when files in more than one video codec do not all have the same encoding mode other than "(default)", when HEVCv2 is not the codec of every file or lacks a height or a bitrate, and, in Basics, when "BCF override" is on with no file in HEVCv2. While an input sequence is on, the source fields say that they are not used. Applying an output logo from the input sequence editor opens all settings, because the logo is a filter of the Ladder step.
- A new VOD job can be created to export files as well as to package for streaming. "What to create" at the top of the New VOD job page switches between "Package for streaming", the eight steps as before, and "Export files": six steps (Basics, Sources, Format, Destination, Encoding, Review) that write files with the audio inside and no manifests. The file flow starts with one H.264 1080p MP4 at 8 Mbps with AAC audio, names the files after the job until a name is typed, and writes them directly into the chosen folder. It does not request public read access for the files unless that is selected in Destination. Its Encoding step is the one the eight steps have: the encoding mode, labels and infrastructure, AI Scene Analysis, quality control and Kantar audio watermarking. Three of its settings are left to "Show all settings": the Per-Title configuration, what a QC gate does when it fails, and the renditions a gate rule is for. A QC gate set in the six steps holds nothing back: a failed rule is recorded on the job and sends the "QC gate failed" notification, the files are written either way, and each rule is for every file. The AI Scene Analysis result, the copies measured for quality and the Kantar report start in a folder named after the job inside the destination folder, and that folder follows the job name until another one is typed. The copies are named after the video settings (`v1080.mp4`) and not after the job, so jobs that share a destination folder would otherwise replace each other's copies. Review lists what these settings write with the files: the AI Scene Analysis result, the folder of the copies measured for quality, and the folder of the Kantar report. For a job with additional destinations it also says that the files and the measured copies are written to them, and that the AI Scene Analysis result and the Kantar report are not. The multi-encoding partition of the Sources step is left to "Show all settings" as well. "Show all settings" opens the eight steps with the same job, and "Back to simple view" returns while no setting outside the six steps is in use. The choice is remembered in the browser, and Settings holds the same choice under "New VOD job flow". Switching between the two opens a new form, and each flow keeps its own draft. `/vod/new?flow=file` and `/vod/new?flow=streaming` open a flow directly. A preset, a saved template or a copied job opens the eight steps as before.
- A plan can name the folder its QC copies are written to (`qc.mirrorPath`). The copies go to `qc/` inside that folder; without it they go to `qc/` beside each rendition, as before. Quality control in the Encoding step has "Write the measured copies to one folder" and "Folder for the measured copies" for it, and the job detail and the measurement read the copies from the same folder.
- Validation warns when quality control is asked to score a video rendition that reads a stream made from a source, such as a trimmed one, and not a source file (`PLAN_QC_NO_REFERENCE`). There is no file to compare such an encode with, so VMAF and PSNR are not measured for it, and a QC gate rule that covers it fails for the missing score. The warning names the rendition and says when a gate rule covers it.
- Quality control shows the measurement method that a loaded plan carries (`qc.measurementMethod`) and lets it be taken out. No step sets it, so it was in the plan without being shown.

### Fixed

- A pending AISA Live finalization or failed effect-state write no longer terminates the Worker while asynchronous cleanup is waiting for the database. Failed jobs retain their errors and uncertain outcomes for retry and review.
- Reduce CPU preparation time for long Library editing sources, preserving full resolution, the indexed 30 fps timeline and audio timing without extending processing deadlines.
- VMAF report and comparison charts use a compact desktop layout: frame history and the quality ladder sit beside the violin distribution, while the video preview keeps the full width. Violin plots fill the available space without stretching score labels or stroke widths; smaller screens retain a single column and many-series plots scroll inside their panel.
- VMAF comparison rendition selectors fit narrow viewports, and Japanese frame-count units stay together. Mandatory installed-browser qualification now decodes a small synthetic QC asset and checks cross-report seeking, playback, violin data, cleanup and 320-pixel layouts.
- CPU VOD input previews accept valid QuickTime display matrices with positive axis scaling and quarter-turn rotation, including the original Big Buck Bunny MOV. Invalid shear, reflection, perspective and contradictory rotation metadata remain rejected; preview geometry follows the worker's pinned FFmpeg autorotation and sample aspect ratio.
- Progressive WebM outputs are registered as playable Library media. An older empty capture can be projected read-only from the identical retained job plan and same-organization credentials, without rewriting source history or borrowing a changed or deleted job's authority.
- Independent VOD clips can be dragged into empty timeline space without changing their source range or duration. Trim handles can be grabbed on hover and explain source limits; canceled or returned drags do not accidentally seek.
- A job with "VMAF only" selected is no longer refused when a video container carries the audio track, or when Kantar audio watermarking is set. Such a job leaves the audio rendition out. The container went on naming it, so validation reported a stream the plan did not have (`PLAN_UNRESOLVED_REF`), and the watermark was left with no audio to mark (`PLAN_KANTAR_NEEDS_AUDIO`). The plan now leaves out the watermark and the audio track of the source, which nothing in it reads. The Kantar panel says that it is skipped while the option is on, and keeps its settings.
- Changing the bitrate of an audio track that a video container carries keeps the track in that container. The container went on naming the track by its earlier key, so the audio was written as a separate file. The track also stays when its bitrate is typed through a value that another track has, such as 64000 on the way to 640000, and when two tracks are left with the same bitrate and sample rate for a while: the job is refused for the key the two share, and each container carries its own track again once they differ.
- A VMAF measurement with a VMAF v1.0 model on pictures that are too small for the model ends with an error that names the limit and what to do: use a model of the `vmaf_v0.6.1` family, or a larger reference. These models need 216 pixels in width or in height and, with 4:2:0 pictures, 160, 266 or 318 pixels in both, depending on the model; the frame-index method also needs an encode of 144 to 7680 pixels on each side, and of 216 on one. Before, such a measurement ended with an error that did not name the cause or with a crash, and a cloud measurement reported only that it did not finish. The size is checked before FFmpeg starts and before a cloud resource is created for the comparison. A reference in a pixel format that libvmaf does not take (full-range `yuvj420p`, for one) is converted by FFmpeg to the encode's format, and such a measurement is checked with the encode's chroma layout. Two cases cannot be checked in full beforehand, because the chroma layout of the comparison is not known then: a live measurement, and a measurement without the frame-index method in which neither the reference's pixel format nor the encode's settles the layout (an `nv12` encode of a full-range reference, for one). Pictures pass there that only a 4:4:4 comparison scores. A local run that then fails at the limit is named after the run; a cloud run still reports only that it did not finish. Measurements that worked before give the same scores.
- GPU scoring names the same limits. The worker checks the size of the pictures before it starts the GPU scorer, and a measurement with pictures that are too small for a VMAF v1.0 model ends with the error that **Local CPU** gives, which names the limit and what to do. Before, it ended with `NATIVE_SCORING_FAILED` and a line of the scorer that named no limit. GPU scoring also no longer refuses a small encode of a larger reference: it refused an encode with a side below 144 pixels, or with both sides below 216, because it told CAMBI the encode's own size ([GPU quality guide](./docs/user-guide/GPU-QUALITY.md#small-pictures)).
- The worker image build fails when its FFmpeg cannot score with a bundled VMAF v1.0 model. The earlier build check passed although the scoring failed, because its 64×64 test pictures are too small for these models. The FFmpeg build that the image pins passes the corrected check.
- The Noto Emoji licence in the worker and web images can be read by the user that the containers run as. Its directory was created without search permission.
- Local release checks run packages one at a time and isolate transaction-test setup and delayed fixture work, retaining all assertions and time limits.
- Web startup locates the packaged Prisma query engine after source relocation; deployment health checks perform an identity database read before reporting readiness.
- Clear HLS editing preparation accepts supported paired CUE-OUT/CUE-IN annotations while retaining segment, source identity and timing validation.
- Clip settings diagnose configured services on open and expire stale results; creation and recovery explain failures, including story plans that cannot fit the requested length.
- Manual clip creation prevents duplicate submissions and ignores late responses after leaving the page or losing permission.
- Encoding status probes keep failed, missing and unknown observations unverified instead of suggesting deletion.
- Bound FFmpeg decoder and scaler thread pools so media preparation and multi-clip rendering remain within process limits.

### Changed

- Combined VMAF/CAMBI reports use the same metric tabs in detail and comparison views, with one active A/B preview. Metric changes release the previous videos and preserve each metric's own frame or presentation-time semantics. Summary tables collapse, CAMBI cards use a compact responsive grid, and short help moves into tooltips.
- A plan in which two outputs write the same file is refused before the job starts. `PLAN_OUTPUT_FILE_COLLISION` names the file and the muxings that write it. The check covers what a muxing writes under one fixed file name into a fixed folder, through its own output and through its DRM configurations, and compares where the bytes land: an output listed under two keys is one bucket, and a delivery mirror receives every file. Manifests, sprites and thumbnails are not compared. Two paths spelled the same way are refused. Two that differ only in spelling, such as `./out` and `out`, are reported as a warning, because whether the storage reads them as one path has not been measured. A name or folder with a placeholder is left alone, and so is an output that holds a stream with a condition. Such a plan was accepted before, although both outputs go to one object in storage. In the file-export flow the "File name" fields report a shared or empty name as well.
- An HLS manifest that lists video but no audio, in a plan that has audio renditions, is refused with `PLAN_HLS_AUDIO_UNSELECTED`. This happens when the audio is held only by a container that no playlist lists, such as a Progressive TS or MOV file added beside the ladder: every variant would name an audio group that nothing creates, and play silent. DASH already had this check.
- A job that finished before these two checks existed can still be re-run. The re-run reports `PLAN_OUTPUT_FILE_COLLISION` and `PLAN_HLS_AUDIO_UNSELECTED` as warnings; new jobs, watch folders included, are refused.
- A plan without manifests whose files all go to one folder opens in the form with that folder as the output folder, when the plan writes the folder with its closing slash (`exports/`), as the file-export flow does. Before, the output folder was empty and each file carried its whole path, so a folder typed in the Output step was added in front of that path. A job copied from a file-export job is such a plan. A folder written without the closing slash, as in the two mezzanine presets, opens as before. The name that the plan format supplies for an H.264 codec configuration is no longer shown as a typed name when a plan is loaded.
- The two mezzanine delivery presets, `mezz-h264-1080p-50m` and `mezz-h265-2160p`, write the video and its audio into one MP4 instead of one MP4 for each. Each preset now requires this, so a plan that separates them again is reported as a deviation. A saved template or a watch folder that holds the earlier shape of a preset and refuses deviations is refused when it next submits a job: load the preset again and save it. Re-running a finished job is not affected. The audio rendition of both presets is keyed `aac` instead of `a320`, so raising its bitrate in the form stays within the preset.
- The worker image compiles FFmpeg 8.1.3 from source, at the same revision as before, instead of downloading a third-party build that its publisher removes after about two weeks. Every source is pinned by commit or release and by SHA-256 and compiled without network access. Building the image takes longer: this part took about 3 minutes on a 10-core machine and 8 to 12 minutes on a 4-core one. On the files compared, VMAF and CAMBI values, decoded pictures, rendered captions and H.264, AV1 and AAC encodes are identical to the earlier build. FFmpeg no longer includes the external libraries that bitovp does not use: among them the x265, libvpx, libaom, libopus and LAME encoders, VAAPI, Vulkan, OpenCL and AMF support, the CUDA filters, and the ARIB caption, teletext, JPEG XL and SVG decoders. FFmpeg's own decoders, such as those for HEVC, VP9 and Opus, and NVIDIA decoding and encoding remain. The `FFMPEG_URL` and `FFMPEG_SHA256` build arguments are removed; `--build-context ffmpeg=<directory>` builds the image with another FFmpeg.
- CI no longer compiles FFmpeg three times in every run: a run reuses a build that an earlier run kept for the same `Dockerfile`, VMAF model list and build script, after checking it against the checksums kept with it and proving that it scores with a pinned VMAF model, and compiles when no such build is kept where it may read. Once a week CI compiles the pinned sources and builds the whole worker image from `Dockerfile` alone. `pnpm test:media --ffmpeg <directory>` runs the media check with an FFmpeg that is already built instead of compiling it.
- `docs/FFMPEG-BUILD.md` records how the worker image's FFmpeg is built: every pinned source with its checksum, every command, what the build logs showed on x86-64 and arm64, the programs that came out, what the build leaves out compared with the earlier prebuilt build, the checks that were run on it, including one on a real NVIDIA GPU, and its known limits. A test fails when the FFmpeg stages of the `Dockerfile` change and the record's stages, sources and commands do not follow.
- GPU scoring gives the score of **Local CPU**, which is that of libvmaf through FFmpeg. Before, the two differed with VMAF v1.0 models for an encode that is scaled up to the reference: GPU scoring was 0.96 to 1.50 higher in fifteen measured comparisons, because it compared 10-bit pictures whatever the reference was and told CAMBI, the banding feature of these models, the size and bit depth that the encode had before it was scaled. It now compares at the reference's bit depth, tells CAMBI nothing of the encode, and widens a full-range 8-bit picture to 10 bits as FFmpeg's scale filter does. On a worker with an NVIDIA and an AMD GPU, the CUDA and the Vulkan scorer gave the mean of the FFmpeg command of **Local CPU** to within 0.0000015 in 148 comparisons. This does not change **Local CPU** scores. For GPU workers, three things change. The scorer has to be built and installed again: with an earlier scorer, a VMAF measurement on the GPU fails with `NATIVE_RECEIPT_COMPARISON_MISMATCH`. GPU results from before (scoring generations 9 and 10) stay readable, but for an encode that was scaled up, and for files that are not 8-bit 4:2:0, they are not the scores that are given now: they are not continued by a retry, and the comparison screen warns when one is shown next to another report, while new GPU results (generations 12 and 13) and **Local CPU** results are compared without a warning. And GPU scoring no longer scores the pairs that FFmpeg converts before libvmaf compares them, for which its score differed from that of **Local CPU** by up to 13.3 in 22 measured comparisons: a reference in 4:2:2 or 4:4:4 or with 12 bits or more (a ProRes 4:2:2 master, for one), a full-range `yuvj420p` reference with an encode that is not 8-bit 4:2:0, a pair in which one file is full range and the other is not, and a pair whose files do not name the same colour matrix, one that names `bt709` next to one that names none among them. **Local (GPU if available)** scores such a pair on the CPU (the entry on it below); a measurement that asks for the GPU scorer itself ends before any scoring with an error that names the reason and says to use **Local CPU**. A difference remains: a pair's score on an x86-64 worker is not in every case its score on an arm64 worker, with **Local CPU** as well, for an encode that is scaled and compared in 8 bits and for references of some widths. The [GPU quality guide](./docs/user-guide/GPU-QUALITY.md#gpu-scores-and-local-cpu-scores) describes this, and `docs/FFMPEG-BUILD.md` records the measurements.
- A VMAF measurement by the standard method compares the same moments of the reference and the encode when the reference leaves frames out or has a variable frame rate, and when a file's video starts later than the file. FFmpeg now gives the reference one frame for every frame interval of its frame rate (its `fps` filter), as it has always given the encode, and counts the intervals of each file from the file's first frame; before, the reference's frames were numbered as they came, and the encode's intervals were counted from the start of its file. A reference of 24 frames a second with every sixth frame left out scored 19.31 with an encode that leaves out the same frames and 18.26 with an encode that has every frame; it now scores 44.01 and 28.53 (on an arm64 worker; 19.32 and 18.35 before, 44.02 and 28.62 now, on x86-64). A screen recording of 132 frames in 240 intervals of 60 frames a second scored 5.85 with its encode and now scores 89.77. A reference whose last frame lasts longer than one interval now has that frame repeated for each interval, as the encode always had: one of 72 frames at 24 frames a second in Matroska whose last frame lasts three intervals scored 86.96 over 72 frames and now scores 86.85 over 74. A reference whose frame rate, as ffprobe reads it, is not that of its frames, such as a Matroska file of 25 frames a second whose track header gives a frame duration of 20 ms, that of 50 frames a second, had its frames compared with other moments of the encode and scored 1.63; it now scores 85.89, with each frame counted twice at that rate. An encode whose video starts later than its file, for example because its audio starts first, lost and repeated frames where the delay was about half a frame interval, or that plus a whole number of intervals: one of 24 frames a second in Matroska whose video starts 21 milliseconds late scored 69.01 and now scores 90.51, the score of the same encode without the delay. In 95 comparisons with a file whose video starts 4 to 146 milliseconds after the file, in Matroska, WebM, FLV, MP4, MPEG-TS and MPEG program streams, each score is now that of the same files without the delay. Two files with a frame in every frame interval whose video starts with the file score as before: 579 comparisons of such files, of 12 to 120 frames a second in MP4, fragmented MP4, QuickTime, Matroska, WebM and MPEG-TS, scored as in v1.2.1 (four of them, with pictures 216 pixels wide, with one libvmaf thread; with four their score varies from run to run, before as now). The scoring generation therefore stays 3 and earlier reports are not marked as outdated; measure again where the reference of an earlier report has a variable frame rate, a long last frame or a frame rate that is not that of its frames, or where a file's video starts late in that way (the quality guide shows how to see such files). The change applies to **Local CPU**, to a pair that **Local (GPU if available)** scores on the CPU, and to a cloud measurement once its worker image is rebuilt; a cloud measurement of a reference that leaves frames out still ends with an error, as before, because the cloud worker expects as many scored frames as the reference holds, and one of a reference whose last frame lasts longer than one interval now ends so as well. A Live measurement scores as before: its reference is written with a frame in every interval, and references written so passed the `fps` filter without a changed frame at eight frame rates; FFmpeg counts the times of each file that it compares from the file's first video frame, also those of an MPEG-TS clip that holds audio, because FFmpeg starts such a clip at the streams that it reads; and whole Live measurements gave the same score for every frame with and without counting each file's intervals from its first frame. The frame-index method is unchanged. ([Quality guide](./docs/user-guide/QUALITY-AND-MONITORING.md#frame-rates-and-frames-that-are-left-out))
- **Local (GPU if available)** scores a pair of files that GPU scoring does not take on the CPU, and the other pairs of the measurement on the GPU. Before, such a measurement ended with an error. The pairs are those that FFmpeg converts before libvmaf compares them (the reference's pixel format, a full-range file beside one that is not, different colour matrices); files that the GPU scorer does not take (non-square pixels, a rotation, HDR colour, more than one video stream); pairs whose frames FFmpeg repeats or drops (a file that leaves frames out or whose frames come off its frame rate, as a screen recording's do, two files with different frame rates or frame counts); and a Matroska or WebM file of 59.94 frames a second beside an MP4, QuickTime or MPEG-TS file: FFmpeg changes neither, but it names that rate differently for the two, and the GPU scorer refuses the pair. The worker finds most of these pairs before any scoring. The frame rates and frame counts that ffprobe gives do not show a frame that a Matroska, WebM or MPEG-TS file leaves out; for such a pair GPU scoring stops where the two files' frames come at different times, where a file's frame comes more than a quarter of an interval from where its frame rate puts it, counted from the file's first frame, or where one file ends first, and the worker fetches the encode again and scores the pair on the CPU. The second of these is new in the GPU scorer ("Comparison frame times do not follow the frame rate"). It stops a pair whose two files leave out the same frames, or whose frames lie at another rate than the one that FFmpeg names for them (a Matroska file of 25 frames a second whose track header gives a frame duration of 20 ms, that of 50 frames a second), which an earlier scorer scored once for each frame, where **Local CPU** scores the repeated frames as well; in 13 measured pairs the earlier scorer's score was up to 7.78 from that of **Local CPU**: build and install the scorer again. The score is that of **Local CPU**, and the report names the processor of each result and the reason. GPU scoring does not stop at a Matroska file whose last frame lasts longer than one interval: it scores that frame once, where **Local CPU** repeats it for each interval (86.96 beside 86.85 in three measured pairs). Every other failure of a GPU run still ends the measurement, and nothing is scored on the CPU for a measurement with a display-scaled reference or on a worker whose settings name the scorer (`VMAF_SCORING_BACKEND`) for a plan without a local processing choice. On a worker with an NVIDIA and an AMD GPU, the CUDA and the Vulkan scorer gave the mean of the FFmpeg command of **Local CPU** to within 0.0000016 in 346 comparisons, with references in H.264, HEVC, VP9, AV1, MPEG-2 and FFV1, of 12 to 240 frames a second, up to 3840 × 2160 and up to ten minutes long, and with files whose video starts after their audio. ([GPU quality guide](./docs/user-guide/GPU-QUALITY.md#pairs-that-gpu-scoring-does-not-score))
- The media check (`pnpm test:media`) prints, after its VMAF means, the processor capabilities that x264 reported for the two encodes that it scores. x264 does not produce the same encode on every processor, so those two means can differ between machines; the log of a run now shows what x264 used for those two encodes.
- Offline media CI now requires real HLS preparation, normalization, rendering and reference-preservation fixtures; preview and font checks are also required in CI.
- Remove an unused legacy subtitle translation prompt and obsolete completed implementation plans; align editing and gateway guides with current behavior.
- Document the deployment setting for capability-checked, feasible Local LLM clip plans.
- The web and worker processes no longer load the hierarchical story-flow modules that no feature uses yet. Their tests run in a dedicated CI job.
- The API census check compares the SDK version, reached operations, body fields and evidence files on every change, and lists what differs. Unrelated source or dependency changes no longer require regenerating the bundled census; release gates still require an exact refresh of its source fingerprint and line numbers.
- The offline media and PostgreSQL integration checks explain a failure: the step that failed, each PostgreSQL test that failed or was skipped or each media fixture's test totals, and the end of the failed command's output with credentials removed. The media check also requires every fixture to run once and pass its required number of tests, and no longer accepts a fixture file that declares no test.
- CI runs 106 tests that no job ran before: 12 against PostgreSQL (tenant reset, scene search and the newest run of each live channel), 62 that drive real FFmpeg with the FFmpeg build and VMAF models that the worker image pins, and 32 against the Redis server of the image that `docker-compose.yml` pins (VMAF resource leases and BullMQ queues). Each package's test run now fails when it skips a test that no other job runs.
- Browser qualification uses a pinned Ubuntu runner and a signed archive mirror fallback when the default Ubuntu mirror DNS lookups all fail. Playwright dependency installation and real browser tests remain required.

### Security

- Updated fast-xml-parser to 5.12.0 for subtitle validation and the Azure and Google Cloud storage clients. Earlier versions could use excessive CPU time on XML with unterminated stop-node tags (GHSA-474x-hrwr-fgx4, low severity). bitovp does not enable stop nodes, so it was not affected.

## [1.2.1] - 2026-11-10

### Fixed

- GPU VMAF can measure H.264 MOV references with a positive display-scale matrix using an explicit manual, verified lossless reference preparation. Every packet, timestamp and decoded frame must match; unsupported transforms still fail closed.
- Reference preparation reserves shared CPU and memory before decoding, preserves its intent on retry, and records original/prepared identities and equivalence evidence in reports and JSON exports.
- Native HEVCv2 plans detect SMART_PASS multi-muxing conflicts before encoding starts. GPU QC guidance describes the MP4-only workflow and reference preflight requirements.

## [1.2.0] - 2026-11-09

### Added

- Editable clips under each Library content, with source/output/AISA loading,
  desired duration and editing approach, Local LLM story proposals, source/result
  previews and a visual timeline. A proposal remains editable before explicit MP4 export.
- Multiple projects per content, clip thumbnails, saved revisions, framing
  keyframes, captions, titles, audio controls and optional local Japanese translation.
- Source-time forced alignment for measured caption timing, shared preview/export
  wrapping and highlighting, bounded speech-boundary selection, and safe whole-frame
  presentation when subject evidence does not support cropping.
- Pinned local speech models and preparation of supported SDR inputs, with
  immutable source/analysis/normalization evidence and exact-input reuse.

- Affected CAMBI intervals can open the measured rendition for bounded playback
  and replay, including banding-only reports without a VMAF reference or FPS.
  Preview reads retain the measured object's version and organization binding.

- Local VOD banding detection using no-reference CAMBI, independently or alongside
  VMAF. Reports include scores, presentation-time graphs and affected intervals
  when warning or failure bounds are configured. CAMBI maximum rules support
  the existing quality-gate policy; a warning breach remains visible without
  failing delivery, while missing measurements fail closed.
- CPU and optional owned CUDA/Vulkan CAMBI extraction, separate execution metadata,
  and full-frame JSON/CSV exports. GPU runs verify every frame against the official
  CPU extractor.
  Banding-only measurements do not require a reference video or VMAF model.
  See [banding setup and limits](./docs/user-guide/BANDING-QUALITY.md).

### Changed

- Clip creation and inference require a configured, verified GPU-backed Local LLM.
  Existing source playback, editing history and completed exports remain accessible.
- Library editing adds database migrations. Back up the database, configuration
  and media, stop older readers/workers, migrate, then restart the updated services.
  See [database upgrade guidance](./docs/DATABASE-UPGRADES.md).

- Grouped settings into purpose-based panels with concise descriptions, keeping
  personal display preferences at the top. Quality control now brings its
  enablement and administrator-only execution profiles into one settings page.
- Updated the Bitmovin REST API SDK to 1.287.0 and the new VOD wizard default to
  Encoder 2.292.0 (Beta). Saved account defaults, drafts and imported plans retain
  their selected encoder versions.
- Refreshed the pinned FFmpeg 8.1.3 worker build to include the CAMBI fixes for
  small encode dimensions and 10-bit input strides.

### Fixed

- Captions use measured source-time word boundaries instead of spreading scene
  text across a shot. Short verified interjections and bounded local realignment
  retain their evidence; unavailable timing does not become invented word timing.
- Japanese line wrapping and portrait result-player sizing are shared consistently
  between the timeline preview and rendered MP4.

## [1.1.0] - 2026-11-04

Local VMAF processing now offers CPU and automatic GPU selection with shared
resource management. CPU remains the default and is used for delivery gates.
GPU acceleration is optional and experimental; supported hardware and native
runner setup are described in the [GPU quality guide](./docs/user-guide/GPU-QUALITY.md).

### Added

- Experimental local VOD hardware decoding and owned CUDA/Vulkan VMAF v1.0
  feature extraction, with the official Netflix predictor, full-frame CPU
  verification, and separate decode/scoring metadata in reports and exports.
  CPU remains the default. See [setup and limits](./docs/user-guide/GPU-QUALITY.md).
- A standalone native scorer with resident NVDEC input, hash-verified builds,
  real hardware qualification tests, and complete-process performance and
  memory comparisons.
- Optional native GPU frame concurrency, a read-only hardware and memory query,
  and a matching Linux process supervisor for VMAF runners that must stop work
  when their owner or heartbeat disappears.
- Automatic native VMAF resource planning and shared local admission. Excess
  jobs wait in the queue; short CPU-verified trials select comparison and frame
  concurrency, with reusable private resource measurements.
- Local CPU and automatic GPU choices in VOD quality settings and VMAF Lab,
  with per-measurement selection, same-model CPU fallback, and actual processing
  details in reports. Delivery-gate decisions continue to use the CPU.

### Changed

- Updated pinned CI actions and Docker runtime/service images. Routine dependency
  updates stay in small reviewable groups; runtime major upgrades require a
  separate migration, while security updates remain enabled.
- Refreshed the PostgreSQL 17.11 image digest in both deployment configurations
  and the isolated database validation runner, keeping their images consistent.
- GPU scoring uses the owned native executable. The retired experimental
  configuration is rejected rather than silently changed. Existing measurement
  history remains readable; changing scorers requires a new measurement.

## [1.0.0] - 2026-11-01

First stable release, retaining the release candidate's feature baseline.
Distributions contain source archives and SHA-256 checksums; the application
is built locally using the installation guide.

### Added

- Editable default cloud region and encoder version for each Bitmovin account.
  VOD and Live wizards apply them when the account is selected, while retaining
  later manual edits and saved draft or imported-plan settings.

### Changed

- New VOD audio defaults to AAC, 128 kbps, 48 kHz and stereo. Existing audio
  configurations are retained.

### Fixed

- Fresh-source installation and upgrade instructions generate the database client
  before running host-side database setup commands.
- Switching a Standard video row to flexible Per-Title clears its height while
  retaining sibling rendition references, output destinations and audio settings.
- Scene overlays in VOD previews and the content library use matching theme
  foreground and background colours, including light themes.
- Integration secret inputs consistently request that browsers avoid saving or
  autofilling credentials, while keeping native password masking. Browsers and
  extensions may override these hints.

The database schema is unchanged from v1.0.0-rc.1. Back up configuration,
encryption keys, database and media before upgrading an existing installation.
Feature availability remains dependent on the Bitmovin account, encoder and
configured services; this release does not certify every provider configuration.

## [1.0.0-rc.1] - 2026-10-30

First release candidate. This is a preview for installation and workflow
testing before v1.0.0. The entries below describe the initial feature baseline,
rather than a history of earlier unversioned development.

### Added

- A graphical interface for configuring and monitoring Bitmovin VOD and Live
  encodings, with English and Japanese interfaces.
- Fixed and Per-Title encoding ladders, codec settings, audio and subtitles,
  filters, trimming, HLS/DASH packaging, manifests, and encryption settings.
- A Per-Title simulator with a setup wizard, configuration import from an
  encoding, and advice for reviewing ladder constraints. Its estimates do not
  replace the encoder's content analysis or guarantee an output ladder.
- Live input and delivery settings, heartbeat monitoring, scheduling,
  pseudo-live file playback, slate insertion, and Live-to-VOD workflows.
- A content library with playback, search, and supported AI scene-analysis
  results, alongside storage browsing and reusable presets.
- Local and configured cloud VMAF video-quality measurement, comparison
  reports, and quality gates.
- Individual users, organizations, roles, API tokens, and encrypted storage
  of provider credentials.
- Installation and user guides, plus an interactive demo that runs without
  provider credentials or cloud encoding charges.

Feature availability depends on the application, Bitmovin account, encoder
version, and configured services. See [supported features and limits](./docs/BITMOVIN-API-COVERAGE.md).
Complete Encoding API coverage is a goal, not a claim about this candidate.
Local VMAF computation uses the CPU; GPU processing and the Library clip editor
are planned improvements.

## Reading future releases

Unreleased contains changes awaiting publication. Dated releases appear newest
first, grouped into Added, Changed, Fixed, Deprecated, Removed, and Security
where applicable. Entries include required upgrade steps and compatibility
changes.

Release candidates use `v1.0.0-rc.1`, `v1.0.0-rc.2`, and so on. A published
version identifies fixed source and artifacts; corrections receive a new
version. After v1.0.0, compatible fixes use patch versions, compatible features
use minor versions, and breaking changes use major versions with migration
instructions.

Record implemented changes under **Unreleased** until their tagged release is
published.

[1.5.0]: https://github.com/kazuhide/bitovp/releases/tag/v1.5.0
[1.4.2]: https://github.com/kazuhide/bitovp/releases/tag/v1.4.2
[1.4.1]: https://github.com/kazuhide/bitovp/releases/tag/v1.4.1
[1.4.0]: https://github.com/kazuhide/bitovp/releases/tag/v1.4.0
[1.3.6]: https://github.com/kazuhide/bitovp/releases/tag/v1.3.6
[1.3.5]: https://github.com/kazuhide/bitovp/releases/tag/v1.3.5
[1.3.4]: https://github.com/kazuhide/bitovp/releases/tag/v1.3.4
[1.3.3]: https://github.com/kazuhide/bitovp/releases/tag/v1.3.3
[1.3.2]: https://github.com/kazuhide/bitovp/releases/tag/v1.3.2
[1.3.1]: https://github.com/kazuhide/bitovp/releases/tag/v1.3.1
[1.3.0]: https://github.com/kazuhide/bitovp/releases/tag/v1.3.0
[1.2.0]: https://github.com/kazuhide/bitovp/releases/tag/v1.2.0
[1.1.0]: https://github.com/kazuhide/bitovp/releases/tag/v1.1.0
[1.0.0]: https://github.com/kazuhide/bitovp/releases/tag/v1.0.0
[1.0.0-rc.1]: https://github.com/kazuhide/bitovp/releases/tag/v1.0.0-rc.1
