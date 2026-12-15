# Quality and monitoring

[Back to the user guide](../USER-GUIDE.md)

## Usage dashboard

The dashboard shows statistics for the selected Bitmovin account, including
encodings created outside this application. VOD and Live usage remain separate.
Select a UTC date range and inspect missing-data indicators before interpreting
totals. Live HD Units and encoded billing minutes are different measurements;
the application does not convert one into the other.

Operators can import historical statistics and retry failed imports. Automatic
refresh updates recent dates; previously reported values can change. A missing
day is not zero. Label filtering combines VOD/Live for one label and does not
provide Live Units or a sum across overlapping labels.

For failures, use the job/channel lists and system queue status rather than
assuming the usage dashboard is an incident monitor.

## Decide whether a file can advance

Open **File QC** and filter the loaded rows by stage, result, name, job ID
or rule. **Pass** and **Pass with warnings** describe completed reports.
**Failure** describes a failed check. A repair request, measurement error,
interrupted job or missing verdict has its own state. Open the report for
the stage decision, affected file, rule, measured value and time. Marking
a warning as intentional does not erase the finding. A waiver or false
positive needs a reviewer and a reason. An active error still stops the
checked workflow.

Choose **Full input and output scan** when both stages need black frame,
freeze, silence and loudness measurements. On a full standard or full signal
intake scan, a blackout inside the program lasting up to five seconds can be
**Info** when the picture clock stays continuous, the picture fades out and
back in, and sound continues or fades smoothly on every track. A short opening fade can also qualify when picture and sound rise together. A freeze contained in that
transition can share its disposition. A cut to black with continuing sound,
a short edge fade or a bounded silence may still need review. Missing evidence,
overrides and strict checks keep the original severity.

Use **Priority** to find overlapping sound and picture events first. Open a
related event to check its own measured duration, limit and review status.
**Open only** focuses on unreviewed warnings and errors. Record a reason
when confirming an eligible intentional warning at intake. An active error
still blocks the stage. **History and AI review** compares prior decisions
for that exact file, profile and interval. The optional local model uses the
measurements. Only the reviewer can record a decision.

When pairing an output with an approved input, explicitly select reuse of
known findings for a full signal review. A matching measured fade can retain **Info** independently of a reviewer. A re-encode needs matching measured
clocks, signals, stream mapping and exact event boundaries. Check new events,
extended events and uncertain matches separately. Reopening an approval
invalidates the original handoff. Run the output check again.

For a single S3 video, choose **Input QC before encoding → Require a pass**
in the VOD wizard. See [input requirements](../API-USAGE.md#require-input-qc-before-a-vod-encode).
A qualifying input can also be used with AISA in that encoding. The capture
proves the input version for encoding only. It does not grant clipping
rights or authorize delivery. On an ordinary job the quality rules can
hold post-encoding manifest generation. This cannot retract a file already
written to the destination. The dedicated private publication workflow
checks its own intake and output reports before publication, including
the required track inventory. The local review tools do not issue that approval.

## Download an inspected MP4 for handoff

1. Use a private working prefix on versioned S3 or Generic S3. Keep the
   final destination separate. A download check cannot protect a publicly
   readable working file.
2. Run full input QC, then run **Full input and output scan** on the
   H.264/AAC MP4. Select the input report. Leave the option to carry over
   known input findings off so the output is judged independently. Review
   all warnings. Each applicable exception needs a reason.
3. As an operator, open the finished output in **File QC** and choose
   **Download delivery file**. Keep this tab active. Choose a new file
   name. The browser checks the byte count and SHA-256 before requesting
   a final decision. An interrupted save can leave an empty file name.
   Browsers with a save picker support up to 4 GiB. Other browsers can
   offer a verified download up to 128 MiB.

Both full signal scans must still be current. The decision covers the
selected reports, their review history, the measured video timelines,
the applicable QC profiles and any delivery constraints captured in the
output report. If a file has changed, run QC again. If someone reopened a
warning, record the decision before trying again. A recorded download
permission does not establish that the recipient received a copy. The
action does not change storage permissions, run an encode, publish a
manifest or switch on the separate single-MP4 staging driver.

## Inspect a local VOD package

Choose **HLS / DASH → Choose folder**, select the master playlist or static
MPD and choose **Inspect**. Keep the manifests, initialization files and
segments under the selected folder. The browser resolves only relative
references within it. Each issue includes the relevant path and time when
available. **Save results** exports relative paths and the first 200 issues
with the total count. Review the paths before sharing.

The checks cover HLS playlists, DASH SegmentTemplate and SegmentList,
declared timelines and byte ranges, and the structure of supported fMP4
and 188-byte MPEG-TS segments. For clear single-program TS with H.264 and
AAC, the inspector checks the program tables and elementary streams. An
unverified track type cannot count as checked. A playlist that omits the
type joins the matching switching set after the media identifies it.
The inspector flags switching boundaries
more than 50 ms apart within a switching set and overall durations differing
by more than 100 ms in one period. These are review thresholds. A segment
can still contain damaged pictures or incorrectly timed samples. Encrypted
content, unsupported formats and live playlists do not get a clean result.
No external URL or key is fetched. See the [HLS playlist specification](https://www.rfc-editor.org/rfc/rfc8216.html)
and [DASH-IF timing model](https://dashif.org/Guidelines-TimingModel/).

**Sample playback** tests the first, middle and last segments of each
available track in this browser. One decoded frame or audio readiness
is evidence only for that sample. The browser may lack a decoder even
when the structure is valid. Limits include 20,000 files, 10,000 segments,
96 tracks, 48 hours, 2 MiB per manifest, 8 MiB of manifests, 8 MiB per
initialization segment, 128 MiB per media segment and 32 GiB of media
inspection including repeated initialization bytes.

## Browse visual evidence in File QC

Open a finished report in **File QC** (`/qc/files`) and choose **Show visual
evidence** below the monitor. Up to six saved images appear in time order.
Select an image to move the timeline and finding details to its start.
Use the left and right arrows on an image to step across pages. The page
buttons select the first image in the adjacent group. **A/B** opens the
linked video comparison where available. Browsing images alone loads no
video.

The count and duration cover **loaded findings with an image and a timed
interval** matching the current filters. A shared millisecond counts once,
even when the findings appear on different pages. An unavailable image
keeps its timing and shows an error. Use **Open only** to exclude reviewed
findings. Ignored regions and review decisions still follow the report
rules. This display does not recalculate the verdict.

## Compare video in File QC

Open a finished output in **File QC** (`/qc/files`) and select a timed video
finding. Choose **Compare video** to load the linked input (A) and the
output (B). **Preview finding interval** still plays the output alone.

- Drag the **Wipe** divider or focus it and press the arrow keys. Choose
  **Side by side** to keep both pictures visible.
- Playback starts paused at **Finding start**. The amber part of the scrubber
  marks the finding. Up to five seconds on either side show how it begins
  and ends. **Loop comparison window** repeats the whole window.
- The output drives elapsed time from the first picture in each file.
  A − B compares the latest presented frame timestamps in milliseconds.
  A dash means a timestamp is missing. A zero difference says nothing about
  picture content. Check for edits or extra slates before judging a match.
- **Previous frame** and **Next frame** use a shared constant frame period
  measured during both scans. The target number starts at 1. Browser seeks
  are approximate. Without a common measured period, use the time slider.

Use the speed control for 0.25×, 0.5× or normal speed. On reports without
a timed finding, open the program to review the complete file.

Comparison requires an operator session and two accessible S3-compatible
objects with completed full scans. Each source needs one video, a zero
start time and coverage of the finding. A versioned AVC MP4 can play directly.
For eligible MOV, MP4 and MXF files up to 4 GiB, the server can verify
the bytes against the report and prepare a temporary private copy. A size or
SHA-256 mismatch stops playback. Open the comparison again to renew expired
access. Delivery still requires versioned objects and a current QC decision.

Pause the comparison and expand **Video scopes**. Choose **Input** or
**Output** to inspect the luma waveform by horizontal position and the RGB
histogram. The A/B heat map always compares both images. Brighter colors
indicate a larger absolute change in the most changed channel. Mean and
peak differences use all RGB channels. Resume playback or seek to clear
the previous plots.

The plots sample the browser previews at a common size up to 256 × 144.
They use 8-bit display RGB and approximate Rec. 709 luma weights. Use
these plots to locate changes for inspection. Exact frame alignment,
source HDR levels and delivery compliance remain unverified.

### Check burned-in subtitles

Choose **Check burned-in subtitles** for one verified local video, or
**Compare burned-in subtitles** after loading both verified files. Select
horizontal or vertical text and a search region. Inspect a single position,
sample at one-second intervals, or load timed subtitles and sample the
cues. Use **Next batch** to continue after up to 24 positions.

Select a sample and line to inspect the image, bounding box, contrast,
edge sharpness, clipping, crowding and changes between adjacent frames.
The comparison flags aspect ratio changes above 12% when the two line
shapes, alignment and crop support the comparison. Search the whole frame
when a line touches a crop edge. The browser compares local font shapes
and can use glyphs from the reference subtitles. Vertical text assumes
upright characters. Signs may look like subtitles. Rotation, ruby, font
differences and complex scenes can leave recognition incomplete. The
measurement export includes times and file hashes and omits images,
file names and text. Inspect the selected pictures before reporting a defect.

## Check subtitle timing and share a summary

In a completed full File QC report with a visible source, select **Load
subtitles**. Choose a UTF-8 file ordered by start time. Limits are 2 MiB,
10,000 cues and 4,096 Unicode code points per cue. Remove it or reload to
clear the local data.

- Numbered SRT and basic WebVTT show markup literally. WebVTT styles,
  regions and timestamp maps are unsupported.
- Text TTML requires explicit media times on paragraphs. Nested timing,
  sequential containers, images and DTDs are unsupported.
- Text ASS requires an Events format with Text last. Overrides are stripped.
  Drawing mode and timer rescaling are unsupported.

Blue marks show cues on the review timeline. Choose **Flagged cues** to see
both sides of overlaps and cues ending past the recorded media duration.
Touching endpoints count as adjacent. An unknown duration leaves the end
check unresolved. Overlapping dialogue can be intentional.

Turn on **Readability** to check minimum display time, characters per
second, characters per line and lines per cue. Adjust the example limits
to match the delivery. The checks count graphemes, including punctuation
and literal tags, excluding whitespace. A cue with several timing or
reading flags appears once with all its reasons. The limits and flags
stay in the current tab and are included in the printable summary when
enabled. The stored verdict and publication gate stay unchanged.

Use **Text and spacing** for minimum gaps, long holds, repeated text,
unpaired brackets, invisible controls, replacement characters and empty
visible cues. Inspect the surrounding lines before changing intentional
repetitions or punctuation.

Choose **Full text** to reveal all lines of long cues, including cues outside
the timeline. Select a cue to move the timeline and audio plots. A playing preview closes
if the time is outside its permitted interval. A still image continues to
represent the selected finding. Choose **Follow playhead** to resume automatic
paging after browsing the cue list.

### Compare subtitles with speech

Open **Speech timing** and choose one or both sources from the same cut
and timeline origin. The browser cannot verify that a supplied transcript or
soundtrack belongs to the QC job.

- **Timed transcript** accepts the subtitle formats above and UTF-8 JSON
  with start and end times in seconds. A segment can include a translation,
  confidence from 0 to 1 and `"kind":"annotation"`. For word timestamps,
  use a top-level `words` array with `start`, `end`, `word` and optional `probability`.
- **Local audio or video** estimates speech activity on the device. Use a
  single audio track. PCM WAV is read in chunks for up to four hours.
  Browser-decoded media is limited to 64 MiB and 20 minutes. Only complete
  20 ms windows count toward coverage. Music and effects can resemble speech.
  This check does not transcribe audio.

```json
{"segments":[{"start":1.2,"end":2.6,"text":"Good morning","translation":"おはよう","confidence":0.92}]}
```

Choose **Different languages** for translated subtitles. Use embedded
translations or select **Reference translation** with identical transcript
times and order. If the server has a local model and your role permits it,
choose the subtitle language and **Translate speech on the server**.
This explicit action sends transcript text, segment numbers and the target
language to bitovp. Media stays on your device. Model suggestions require
review and are excluded from transcript timing statistics.

The transcript check matches normalized phrases in order across split or
merged lines. It can join up to four adjacent cues or twelve transcript words.
Ambiguous wording, unmatched lines and confidence below 0.65 leave timing
unresolved. A missing line between known matches is a candidate for review.
Check the original speech and translated text before deciding whether a
paraphrase or omission is appropriate.

Positive offsets indicate later subtitles. Adjust start and end tolerances
to match the delivery. Review the signed median, absolute 95th percentile
and isolated changes separately for transcript matches and acoustic
estimates. Select a time to move the playhead. Switching **Evidence** keeps
both sets of measurements available.

### Save a review summary

Load any remaining findings and finish saving reviews. If the refresh after
a save fails, choose **Refresh** before loading more. Choose **Download
review summary (HTML)** to save a printable file in the current language.
It includes all saved findings regardless of the visible filters, with local
subtitle flags in a separate section when loaded. Check the QC job ID and
the subtitle digest (when available) before sharing. The summary omits
subtitle text, transcript text, translations, raw audio, file names, storage
paths, review notes and thumbnails. Speech tables show the source status,
timing, match type and available confidence.
The original PDF and JSON downloads cover the stored report only.

## Review audio in File QC

Open the channel view to locate the highest true peak by channel and time
window. Select a position on the timeline and listen to a single original
channel. Check silent runs, balance and phase against the track layout.
A silent LFE channel or negative correlation merits a listen in context.
A gain estimate predicts a level shift. Only a measured correction can
confirm the resulting loudness and true peak. Older scans may lack these
measurements. Use **Run intake QC again** to create a new report for the
current object and review the profile before submitting.

In **File QC** (`/qc/files`), open a finished output with a linked intake.
Select an output stream with measurements and choose **Compare with input**.
When the input has several measured streams, choose the one to compare.
The blue dashed trace represents input and the solid green trace represents
output. Select momentary or short-term loudness, or stereo phase.

Both traces start at their respective file origins. The clock follows the
output. Check the two sample times before interpreting a change, especially
after trimming or adding a slate. File QC shows a difference only for matching
measurement timestamps. **Zoom to interval** limits the largest-change search
to the visible time range. A missing reading stays blank. If the input is
unavailable, you can continue reviewing the output. This view reads saved
measurements and leaves findings, approvals and publication decisions intact.

Expand **Audio sync** to compare the selected audio stream's start and
end timestamps with the video. Negative values mean audio starts or
ends earlier. Values are rounded to milliseconds. A zero offset does
not establish lip sync. Missing or ambiguous timestamps leave the
corresponding comparison unavailable.

Load subtitles to see where cues overlap detected silence on the
selected stream. Choose a cue in **Audio sync** to jump to its first
overlap. The duration adds all overlapping time for that cue, counting
each millisecond once. Silence measurements do not identify speech.
Incomplete measurements leave this check unavailable.

For local audio, open **ADM BWF inspection**. Choosing a file checks metadata.
Select **Show PCM waveforms** to read a single interval of 16-, 24- or 32-bit
integer PCM. Use the arrow buttons or slider to inspect another interval.
Each read covers at most one second, 96,000 sample frames and 2 MiB.

- **Highest peak** selects the physical channel with the largest absolute
  sample in the interval. Ties go to the lowest channel number. **Silent
  channels** cycles through channels whose samples are all zero in this
  interval. Both controls consider channels outside the current view.
- Select a meter or use the arrow keys to inspect a channel. Meters show up
  to 16 channels and waveforms show eight at a time. Changing channels reuses
  the same audio bytes. The channel arrows move to the next group of eight.
- The vertical marker identifies the waveform column containing the first peak.
  The readout gives its signed PCM value and the exact sample index, counting
  from zero at the start of the file. Silent channels have no peak marker.
  Meter bars span −60 to 0 dBFS. Use the numeric value for quieter signals.

These are sample peaks for the current interval. A reading near 0 dBFS alone
does not establish clipping. The browser keeps audio on the device. The
metadata JSON excludes peak readings and waveforms.

## Measure quality

For opt-in local GPU work, see [experimental GPU quality measurement](./GPU-QUALITY.md).
For reference-free VOD banding scores, intervals and warning/failure bounds, see
[banding quality measurement](./BANDING-QUALITY.md).

VMAF (Video Multi-Method Assessment Fusion) compares decoded output frames with
a reference video. This application calculates it with ffmpeg/libvmaf; it is
not a Bitmovin Encoding API metric.

An administrator must first enable quality measurement in **Settings → Features**
and reload the application. The feature is disabled by default.

- Enable VMAF in the VOD wizard to measure after encoding.
- Use `/qc` to measure an existing completed job.
- On an eligible VOD job, use remeasure to create a report without changing the
  original automatic quality-gate decision.
- Open `/qc/[id]` for rendition results and `/qc/compare` for compatible reports.

Check reference/output identity, model, measurement generation, frame sampling,
expected rendition count, and errors. Mean alone can hide poor frames; inspect
percentiles, worst frames, and the frame graph too. A partial result is not a
complete ladder measurement.

Full-frame BT709 measurements honor the reference's reported sample aspect
ratio, so anamorphic inputs use a square-pixel display canvas. Missing or
unknown SAR retains the recorded legacy square-pixel assumption; it does not
prove display geometry.
Comparison warns when recorded reference display sizes differ. Confirm the
same measurement size before comparing a historical anamorphic report with a
new one, especially when older size metadata is unavailable.

Cloud requests that specify reference display geometry, including anamorphic
measurements, require an updated worker image. Rebuild the cloud-worker image
and pin its new digest in the compute profile and, for AWS Batch, its job
definition. Updating the application does not update an existing pinned image.
Automatic square-pixel measurements keep the legacy request format.

CSV and JSON downloads include every stored frame, including PSNR when measured.
The graph keeps up to 1,500 points and preserves each bucket's worst frame.
Large downloads arrive progressively; wait for the download to finish. If it is
interrupted, discard the partial file and retry the export.

Inside a report, **Open comparison preview** selects up to two measured
renditions and seeks both to the selected measurement time. Browser seeking can
show an adjacent frame. Use decoded frame inspection for exact frame identity.

**Compare selected** in VMAF Lab accepts up to six reports. When the selection
represents two or three finished VOD jobs with accessible HLS or DASH outputs,
the comparison also shows synchronized playback of their delivery outputs.
Choose corresponding starts and content. The codec and dynamic range labels
describe the encoding settings. The player and display determine playback and
HDR presentation. Compare scores only with matching models, measurement
conditions, and references. HDR PQ, HLG and SDR appear in separate panels.

For playback without QC reports, use [Compare outputs in VOD Jobs](VOD.md#packaging-and-playback).

### Retaining reports during delivery

An automatic report can finish before the encoding job publishes its
manifests. You can compare a completed report during this interval.
Deletion and report-only resets keep the current automatic report while
the job is queued, running, awaiting QC or available for retry after a
failure. A failed gate may need that report for a measurement retry or
an explicit delivery override.

Wait for active measurements to finish before removing their encoding
job. If you no longer need to recover a failed job, deleting that job
also removes its local reports. Bulk deletion skips protected rows.

### Manual HDR measurement

In **Measure an existing job**, choose an HDR model for an eligible finished
job. The model sets and locks **Existing HDR HLS output** and **Local CPU**.
The default metric is **VMAF**. Select **VMAF + banding** to include CAMBI.
The measurement compares a clear fMP4 HLS output with its direct source. The
report identifies HDR10, the compatible Dolby Vision Profile 10.1 base layer,
or HLG converted to PQ. Check Dolby Vision display mapping on a compatible
display.
[HDR protocol and supported inputs](../HDR-QC.md)

## Why alignment matters

Video and audio have separate frame grids. For example, AAC commonly contains
1,024 audio samples per frame: at 48 kHz that is about 21.33 ms. A two-second
segment therefore need not contain an integer number of audio frames. Encoder
delay, padding, timestamps, and container boundaries can add further differences.
Equal-looking segment durations do not establish audio/video synchronization.

In the provider-encoded sample recorded on 20 October 2026, the joint MP4 had
10.000 seconds of video and 10.005 seconds of AAC audio. The concatenated
AAC track in the separate fMP4 output contained 471 frames over 10.042667 seconds. Consider AAC frame
boundaries, encoder delay and padding when interpreting these durations;
the differences alone do not establish desynchronization.

HLS WebVTT keeps a boundary-crossing cue's full interval in both segments:
a 1.75–2.25-second cue belongs in the 0–2-second and 2–4-second segments.
A segment with no cues is valid. These rules follow
[RFC 8216 §3.5](https://datatracker.ietf.org/doc/html/rfc8216#section-3.5).
Do not delete repeated cues or rewrite outputs to force the files to match.

VMAF compares video frames, so an offset, frame-rate conversion, loop boundary,
or wrong source can dominate the score even when the codec output looks sound.
The application preserves alignment confidence, offsets, drift warnings, and
unmeasured results. Low-confidence diagnostic scores are not presented as
verified alignment. Read these warnings before comparing scores or applying gates.

Live measurements need a known pseudo-live reference and matching output capture.
The application cannot derive the original reference from an arbitrary live feed.
Readable output storage or an unambiguous declared mirror is required. MP4
archives are not substituted for live segment capture. Unsupported naming or
unavailable segments remain unverified.

### Frame rates and frames that are left out

Before libvmaf compares them, FFmpeg gives the reference and the encode one
frame for every frame interval of the reference's frame rate (its `fps`
filter), and it counts the intervals of each file from the file's first
frame. It repeats a frame where a file leaves one out, and it repeats or
drops frames of an encode that has another frame rate. The frames of the two
files are then compared in their order, so frame N of the reference and frame
N of the encode are the same moment. This is the standard method of **Local
CPU** and of a pair that **Local (GPU if available)** scores on the CPU. A
cloud measurement uses the command once its worker image is rebuilt from this
version, and it still ends with an error for a reference that leaves frames
out, as before: the cloud worker expects as many scored frames as the
reference holds. It now ends so as well for a reference whose last frame
lasts longer than one interval (below). A Live measurement scores as before.
Its reference is written with a frame in every interval before it is scored,
and references written so passed the `fps` filter unchanged at eight frame
rates. FFmpeg counts the times of each file that it compares from the file's
first video frame, also those of an MPEG-TS clip that holds audio, because
FFmpeg starts such a clip at the streams that it reads. Whole Live
measurements gave the same score for every frame with and without counting
each file's intervals from its first frame, also for segments whose frames
lie half an interval after a whole second. The “Frame index · BT.709 · 10-bit”
method pairs frames by their index instead and is unchanged.

Until 2026-11-14 only the encode's frames were treated so, and the frames of a
reference that leaves frames out, one with a variable frame rate, were
compared with other moments of the encode:

| Reference of 24 frames a second with every sixth frame left out | Before | Now |
| --- | --- | --- |
| A 320 × 180 encode that leaves out the same frames | 19.31 | 44.01 |
| A 640 × 360 encode that leaves out the same frames | 21.26 | 52.96 |
| A 320 × 180 encode that has every frame | 18.26 | 28.53 |

These are the scores of an arm64 worker. An x86-64 worker gave 19.32 and 44.02
for the first pair and 18.35 and 28.62 for the third
([the score of one pair on arm64 and on x86-64](../FFMPEG-BUILD.md#the-score-of-one-pair-on-arm64-and-on-x86-64)).

Two files with a frame in every frame interval whose video starts with the
file score as they did before: 579 comparisons of such files, of 12 to 120
frames a second in MP4, fragmented MP4, QuickTime, Matroska, WebM and MPEG-TS,
scored as in v1.2.1 (four of them, with pictures 216 pixels wide, with one
libvmaf thread; with four their score varies from run to run, before as now).
The measurement generation is therefore still 3, and a report from before the
change is not marked as outdated. Measure again where the reference of an
earlier report has a variable frame rate, or is of a kind described below, or
where a file's video starts later than the file in the way described below;
the end of this section shows how to see such files. A reference whose frames
come at irregular times, as a screen recording has them, is compared at the
same moments as well: a screen recording of 132 frames in 240 intervals of 60
frames a second scored 89.77 with its encode, where it scored 5.85 in v1.2.1.

Two more kinds of reference score otherwise than in v1.2.1:

- A reference whose last frame lasts longer than one interval leaves the
  intervals after that frame out. FFmpeg now repeats the frame for each of
  them, as it always did for an encode. A Matroska reference of 72 frames at
  24 frames a second whose last frame lasts three intervals scored 86.96 over
  72 frames in v1.2.1 and scores 86.85 over 74 now, and a cloud measurement of
  it ends with an error.
- A reference whose frame rate, as ffprobe reads it, is not that of its
  frames: a Matroska file of 25 frames a second whose track header gives a
  frame duration of 20 ms, that of 50 frames a second, for which ffprobe gives
  50 as both rates. The worker gives FFmpeg that rate, and FFmpeg now repeats
  each frame of both files, as it always did for the encode: 85.89 with its
  encode, where v1.2.1 compared frames of other moments and gave 1.63.
  Compared frame by frame, the two files give 87.57.

The filters at the end of this section show both kinds: they repeat frames of
such a file. The
[build record](../FFMPEG-BUILD.md#the-references-frame-times) holds these
measurements.

Until 2026-11-14 one kind of file with a constant frame rate was not compared
frame for frame either. Matroska, WebM and FLV keep times in milliseconds.
When the video of such a file starts later than the file does, for example
because its audio starts first, and the delay is about half a frame interval,
or that plus a whole number of intervals (one and a half, two and a half),
FFmpeg counted the intervals from the start of the file and sent some frames
to the interval before and some to the one after, so it dropped some frames
and repeated others. A copy of the file in another container keeps those
times. With a reference of 24 frames a second:

| Pair | v1.2.1 | Now |
| --- | --- | --- |
| Neither file's video starts late | 90.51 | 90.51 |
| The reference's video starts 21 milliseconds late | 90.51 | 90.51 |
| The encode's video starts 21 milliseconds late | 69.01 | 90.51 |
| Both start 21 milliseconds late | 69.01 | 90.51 |

FFmpeg now counts each file's intervals from its first frame. Between the two
changes of 2026-11-14 a late reference scored lower as well: 67.84 in the
second row and 89.30 in the last. In 95 comparisons with a file whose video
starts 4 to 146 milliseconds after the file, in Matroska, WebM, FLV, MP4,
MPEG-TS and MPEG program streams, each score is that of the same files without
the delay. Before, the delay had to be within about half a millisecond of
half an interval, one and a half, two and a half and so on to change the
score: at 24000/1001 frames a second, where an interval is 41.71 milliseconds
and those points are 20.85, 62.56 and 104.27 milliseconds, delays of 21, 63
and 104 milliseconds did, and delays of 10, 20, 22 and 62 did not. At 25
frames a second, where an interval is a whole number of milliseconds, a delay
of half an interval did not.

To see whether a file is of this kind, compare the start of its video stream
with the start of the file:

```sh
ffprobe -v error -show_entries stream=codec_type,start_time:format=start_time encode.mkv
```

The delay is the video's `start_time` minus the file's. A file that FFmpeg
9.0.2 wrote with AAC audio in Matroska or MP4, or with Opus audio in WebM, was
not of this kind: its video and the file both started at zero. The
[build record](../FFMPEG-BUILD.md#the-references-frame-times) holds the
measurements.

To see what the standard method does with the frames of a reference, run its
filters alone. Read the file's frame rate (`r_frame_rate`) and put it into the
`fps` filter:

```sh
ffprobe -v error -select_streams v:0 -show_entries stream=r_frame_rate -of default=nw=1:nk=1 reference.mkv | head -n 1
ffmpeg -v verbose -i reference.mkv -vf setpts=PTS-STARTPTS,fps=24/1 -an -f null - 2>&1 | grep "frames duplicated" | tail -n 1
```

The line names the frames that went into the filter and out of it, and those
that it dropped and repeated (duplicated). With the worker's FFmpeg, on 588
test files, it dropped and repeated nothing in each file with a frame in every
interval, whether its video starts with the file or later, and it repeated one
frame for each frame left out, and dropped none, in each of the 41 files that
leave frames out. A screen recording's 132 frames became 240, of which 108
were repeated. Where it repeats or drops frames of a file, GPU scoring does
not take the pair, and **Local (GPU if available)** scores it on the CPU:
[Pairs that GPU scoring does not score](./GPU-QUALITY.md#pairs-that-gpu-scoring-does-not-score).
GPU scoring takes one kind of such pair: where the filter repeats only the
last frame of a Matroska file, the GPU scores that frame once
([GPU scores and Local CPU scores](./GPU-QUALITY.md#gpu-scores-and-local-cpu-scores)).

### Provider-encoded samples: October 27, 2026

Ten-second Big Buck Bunny inputs were encoded through Bitmovin with JavaScript API SDK 1.285.0 and 2-second segments. All initialization files and segments listed in each DASH manifest were downloaded from public S3 URLs, assembled without changing their bytes, and decoded to the end locally with FFmpeg. All 4 video tracks and 7 audio tracks completed decoding with `-xerror` enabled. FFmpeg 8.1.3 in the worker container also read each public DASH manifest directly and decoded 240 video frames and all audio streams to the end. The original job checks retain their HLS version warnings and one skipped VP9 bitrate check.

| Video codec | Decoded frames | Video duration (seconds) | Target bitrate (kbps) | Measured video bitrate (kbps) |
|---|---:|---:|---:|---:|
| H.264 | 240 | 10.000 | 800.0 | 813.1 |
| HEVC | 240 | 10.000 | 800.0 | 800.7 |
| VP9 | 240 | 9.999 | 800.0 | 799.6 |
| AV1 | 240 | 10.000 | 800.0 | 477.6 |

Target bitrate is the encoder setting. Measured video bitrate is the encoded video packet data divided by its presentation time, excluding container overhead; 1 kbps means 1,000 bits per second. In the local assembled-track check, the 7 audio tracks (AAC, AC3 and EAC3) each decoded to 479,232 samples at 48 kHz, or 9.984 seconds. See [audio boundaries in Chapter 11](./USER-GUIDE.en.md#frame-boundaries-and-alignment) for interpreting audio duration. These checks cover complete-track FFmpeg decoding. Browser/device compatibility and DRM license delivery require separate checks, as do audio/video synchronization, cutoff-frequency response and quality improvement.

### Measured provider samples: 20 October 2026

The following results use ten-second Big Buck Bunny inputs encoded through
Bitmovin with the JavaScript API SDK 1.284.0. They cover the stated outputs and
measurement conditions. The local checks below have separate conditions.

| Output sample | Measured result |
|---|---|
| H.264 and HEVC with AAC in fMP4 HLS/DASH; H.264/AAC joint MP4 | Each segmented video track contained 240 frames over 10 seconds, with five 2-second video segments. Every concatenated fMP4 track decoded completely. |
| VP9 / Opus, WebM DASH | Complete concatenated-track decoding passed; video contained 240 frames over 10 seconds. |
| English WebVTT in H.264 / AAC HLS | Five subtitle segments preserved all four source cues, including a cue crossing a segment boundary and an empty segment. Chrome displayed all four cues during complete playback. The HLS tracks and joint MP4 decoded completely. |
| Local quality measurement of the provider-encoded H.264 / AAC joint MP4 | All 240 consecutive frames had finite VMAF and PSNR scores. Model `vmaf_v0.6.1`; mean VMAF **98.018**, mean PSNR **50.763 dB**. |

Chrome played the HLS presentation with hls.js 1.6.16 and both DASH
presentations with Shaka Player 5.2.8. Each reached the end after decoding
240 video frames. These playback checks used unchanged downloaded files
served locally. For the H.264/HEVC sample, direct FFmpeg reading of the DASH
manifest was not qualified; complete concatenated-track decoding and browser
playback were confirmed with the unchanged files.

The quality scores apply to this reference/output pair and measurement method;
they are not quality targets for other content or an audio/video synchronization
measurement. The October 20 checks did not qualify AV1 output.

### Small local media check

A ten-second excerpt of [Big Buck Bunny](https://peach.blender.org/about/)
was checked with the worker's FFmpeg 8.1.3 build. The excerpt starts at 30 seconds
and contains 320 × 180 H.264 video at 24 frames per second, with stereo AAC at
48,000 samples per second. These are local encoding, packaging, and complete
decode results; they do not establish Bitmovin API execution or browser playback.

| Check | Result |
|---|---|
| Video frames | 240 |
| HLS video segments | Five segments of 2 seconds / 48 frames |
| DASH video segments | Five segments of 2 seconds / 48 frames |
| Complete HLS audio/video decode | Passed, exit 0 |
| Complete DASH audio/video decode | Passed, exit 0 |
| VMAF frames per comparison | 240, ordered and complete |
| VMAF mean: identical / encoded / degraded | 98.282 / 93.123 / 4.778 |

A [Linux CI run on 19 October 2026](https://github.com/kazuhide/bitovp/actions/runs/39211595682)
also passed: 240 video frames, five 2-second / 48-frame video segments in both
HLS and DASH, complete MP4/HLS/DASH audio/video decoding, and 240 VMAF frames
per comparison. Its identical / encoded / degraded means were
**98.282 / 93.142 / 5.088**.

These VMAF results use model `vmaf_v0.6.1` and score every frame. They
are fixture sanity checks; platforms and encoder builds can produce different
scores. They do not establish provider execution, browser playback, or quality
targets for other content.

Here, two seconds is 93.75 AAC frames. Audio therefore crosses the requested
video boundaries rather than being forced into an impossible integer frame
count. Encoder priming (startup delay) gives the excerpt’s first AAC packet a
timestamp of −21.33 ms.
Inspect presentation timestamps and decoded media together; packet counts alone
cannot establish playback duration or synchronization.

On Linux or macOS, install Docker, Node.js 24 or later, Python 3, and
the repository's pnpm version to run the automated check:

```sh
pnpm test:media
```

This downloads and verifies the source below, builds the worker image, and runs
the media checks without network access inside the container. It checks complete
video and audio decoding, each video segment's frame timestamps, and all 240
VMAF scores using the application's command builder and result parser. An
audio timestamp check rejects gaps and large start/end offsets while allowing
millisecond rounding, codec startup delay, and padding. These fixture bounds
do not establish audio/video synchronization. An
identical-video comparison and an intentionally degraded control check that the
model responds to visible damage; their thresholds are test sanity checks,
not quality targets for your content. No account or storage credentials are used.
Only the check's own temporary files, image, and container are removed afterward.
A failed check names the step that failed, lists each fixture's test totals,
and prints the end of the failed command's output.

To reuse an already extracted source without copying or changing it:

```sh
pnpm test:media --source /absolute/path/to/BigBuckBunny_320x180.mp4
```

To build the worker image for this check without compiling FFmpeg, add
`--ffmpeg /absolute/path/to/directory`: a directory outside the repository that
holds `bin/ffmpeg`, `bin/ffprobe` and `share/licenses/`, as
`sh scripts/native-media-tools.sh <new directory>` leaves it on Linux.

To reproduce, extract the MP4 from the [official Blender ZIP](https://download.blender.org/peach/bigbuckbunny_movies/BigBuckBunny_320x180.mp4.zip)
as `source.mp4` in a scratch directory, then use the CPU fixture encoder in the temporary test image
for the first command. Use the shared worker FFmpeg for packaging and scoring.
This comparison does not qualify GPU output.

```sh
mkdir -p hls dash
/usr/bin/ffmpeg -v error -nostdin -y -ss 30 -i source.mp4 -t 10 \
  -map 0:v:0 -map 0:a:0 -c:v libx264 -threads 1 -crf 23 \
  -r 24 -g 48 -keyint_min 48 -sc_threshold 0 \
  -force_key_frames 'expr:gte(t,n_forced*2)' \
  -c:a aac -b:a 128k -ar 48000 -movflags +faststart bbb-10s.mp4
ffmpeg -v error -nostdin -y -i bbb-10s.mp4 -map 0 -c copy \
  -f hls -hls_time 2 -hls_playlist_type vod -hls_segment_type fmp4 \
  -hls_flags independent_segments \
  -hls_segment_filename hls/segment-%03d.m4s hls/index.m3u8
ffmpeg -v error -nostdin -y -i bbb-10s.mp4 -map 0 -c copy \
  -f dash -seg_duration 2 -use_template 1 -use_timeline 1 \
  -avoid_negative_ts make_non_negative \
  -format_options use_editlist=0 \
  -adaptation_sets 'id=0,streams=v id=1,streams=a' dash/manifest.mpd
ffmpeg -v error -nostdin -i "$PWD/hls/index.m3u8" -map 0:v:0 -map 0:a:0 -f null -
ffmpeg -v error -nostdin -i "$PWD/dash/manifest.mpd" -map 0:v:0 -map 0:a:0 -f null -
```

Use absolute manifest paths so FFmpeg can resolve local fragments reliably.
The DASH example passes `use_editlist=0` through FFmpeg’s
[container format options](https://ffmpeg.org/ffmpeg-formats.html#dash-2).
An edit list adjusts the media presentation start. In this check, the default
DASH initialization edits caused the reader to omit AAC frames at fragment
boundaries. Disabling those edits preserved complete audio decoding; the check
retains its decoded-frame bounds instead of accepting the shorter result.
The [common non-negative timestamp origin](https://ffmpeg.org/ffmpeg-formats.html#Format-Options)
preserves relative track timing and prevents an initial AAC timestamp gap
observed with this worker build. Decoded audio timestamps and frame counts are
therefore checked together.

The source MP4 SHA-256 is
`f78f39603e6774907f2faafabf26a667f4a6fc31769ec304a8a8f7c62d280508`.
The measured excerpt SHA-256 is
`a9a79a2afb8a04379bbbc363db4b8db92541f55ef6e11197af4391f5ae8de628`.
Different encoder builds can produce different bytes. Big Buck Bunny is licensed
under Creative Commons Attribution 3.0; excerpt credit:
“(c) copyright 2008, Blender Foundation / www.bigbuckbunny.org”.

## Quality gates

A gate applies configured rules to measured results. `PASS` means all configured
rules were met. `FAIL` includes both below-threshold scores and missing required
measurements. Inspect each rule's values and unmeasured reasons separately from
a failed measurement run. Missing data cannot establish a pass.

Delivery blocking requires post-encoding manifest generation. A manual decision
to continue delivery is recorded separately. Gate success does not establish
CDN reachability or browser playback.

## Local and cloud execution

**Local CPU** is the default for new GUI measurements. Choose
**Local (GPU if available)** to use a supported GPU on the worker when available, with the
same-model CPU path otherwise. The report records the actual method and the
reason for CPU selection. See [GPU setup and limits](./GPU-QUALITY.md#choose-local-processing).

The worker automatically selects calculation
threads and simultaneous VOD comparisons to fit its CPU and available memory.
A large reference still requires decoding at that reference's dimensions even
when the output is small. More calculation threads can also increase memory
use. Resource selection preserves the model, comparison resolution and every
scored frame; it does not trade measurement accuracy for speed. Live captures
keep their sequential rendition order. See [local resource settings](../OPERATIONS.md#local-quality-resources)
for manual limits and memory diagnostics.

Two local ten-second pipeline checks used the same Big Buck Bunny source, starting
at 60 seconds, resized to each geometry below. Each comparison used one H.264
reference/output pair, the `vmaf_v0.6.1` model and every frame. At four allocated
CPUs and 4 GiB memory, all frame indices, feature values and pooled metrics
matched the earlier complete-frame measurements exactly.

| Reference / frames per second | Scored frames | Selected threads | Elapsed seconds | Peak memory (MiB) |
|---|---:|---:|---:|---:|
| 1280 × 720 / 24 | 240 | 4 | 2.54–5.23 | 560–668 |
| 1280 × 720 / 60 | 600 | 4 | 6.64–9.14 | 560–564 |
| 1920 × 1080 / 24 | 240 | 4 | 5.72–12.37 | 877–901 |
| 1920 × 1080 / 60 | 600 | 4 | 13.71–19.10 | 921–964 |
| 3840 × 2160 / 24 | 240 | 2 | 39.45–46.85 | 1,680–1,793 |
| 3840 × 2160 / 60 | 600 | 2 | 96.51–137.60 | 1,864–1,977 |

The ranges show two observations per case with fixture storage and persistence.
They establish quality equivalence for these inputs, without establishing a
speed improvement or cloud execution. Peak container memory includes the
measurement process and cached file pages. Resizing this small source exercises
the processing geometry; it does not represent native high-resolution content
or establish memory requirements for every codec/model.

A separate control check exercised the actual Web API, queue, database and
worker on one host. Each 120-second comparison completed all 2,880 frames;
a second comparison was reset while scoring. Worker CPU and memory limits
were applied for each row. All sampled API responses, Live stop confirmations
and reset-to-process-close timings in this final run stayed below one second.

| Worker limits | Reference / frames per second | Maximum API response (ms) | Live stop confirmed (ms) | Reset to FFmpeg close (ms) |
|---|---|---:|---:|---:|
| 2 CPUs / 2 GiB | 1280 × 720 / 24 | 296.6 | 139.3 | 310.3 |
| 4 CPUs / 2 GiB | 1920 × 1080 / 24 | 56.2 | 288.3 | 347.6 |
| 2 CPUs / 4 GiB | 1280 × 720 / 24 | 11.1 | 101.7 | 341.6 |
| 4 CPUs / 4 GiB | 1920 × 1080 / 24 | 33.7 | 189.4 | 327.6 |

Live provider responses were supplied by a local test fixture; this checks
application control handling without external encoding jobs or provider latency.
No worker container was killed for exceeding its memory limit. Earlier checks observed reset-to-close
latency up to 1.55 seconds and one startup health response of 1.19 seconds.
The final reset path uses the documented 100-millisecond deletion check and
250-millisecond termination grace. These single-host results and resource
estimates do not guarantee response times or memory use for other workloads.

Cloud execution requires an administrator-enabled
profile under `/settings/vmaf` and a positive per-run USD budget. Saving a profile
does not launch compute. Profiles identify region, pinned worker image, workspace
storage, permissions, timeout, and cost limits.

The profile's compute credentials and workspace-storage credentials can differ.
Use narrowly scoped roles or encrypted cloud credentials. AWS, GCP, Azure, and
Akamai execution need provider-specific infrastructure; the application does not
create every prerequisite automatically.

Budgets restrict new work, but are not a guarantee of the final provider invoice.
Transfer, startup, and interrupted compute can still cost money. Keep profile
ownership and cleanup credentials until resources are confirmed removed. See
[Operations](../OPERATIONS.md#cloud-quality-workers).

## Check the outcome

Compare reports only when source, time range, model, sampling, and rendition
identity match. Combine metrics with visual review and output completeness.
Ordinary VOD/Live operation does not require the separate release Verification
harness; a harness result applies to its own tested configuration and execution.
