# File QC Phase Q1 oracle

This Lean 4 project specifies the File QC decision rules exercised by PR-Q1-0.
The proofs cover half-open interval subtraction, normalized DeliverySpec v2
constraints, finding review and verdicts, the publication gate, signal event
aggregation, provenance, bounded remediation, and input-to-output finding
comparison.

## Run the verifier

```sh
cd verification/lean/file-qc
lake build
python3 -B test_cli.py
```

Lake pins Lean 4.36.0 and treats warnings as errors, including warnings about
admitted proofs. The File QC proofs workflow runs the same commands.
The fixture suite sends JSON to the built executable and compares its results
with independently specified expectations and a finite point-set model.

```sh
printf '%s\n' '{"schemaVersion":1,"operation":"profile","input":{"profile":"STRICT_DUAL_FULL","direction":"OUTPUT"}}' |
  .lake/build/bin/bitovp-file-qc-oracle
```

## JSON contract

Supply one request or an array of requests on stdin. Requests carry
`schemaVersion`, `operation`, and `input`. The executable returns one JSON value
on stdout. A malformed request fails the entire batch with a diagnostic on
stderr and a nonzero exit code. Objects use exact field names and include
`null` for absent options. Numeric fields take signed or unsigned safe JSON
integers according to their Lean types. JSON string escapes must encode Unicode
scalar values. Fractions use `{num, den}` with a
positive denominator. Intervals use integer milliseconds and denote
`[startMs, endMs)` except for `reviewFrameStep`, which uses microseconds.

| Operation | Input contract | Result |
| --- | --- | --- |
| `ignoreRegions` | Finding interval, minimum trigger, media duration, exclusion spec and rule ID | Residual intervals, total and longest run, audit flag and trigger |
| `warningAccepted` | Documentation, review status, direction, intentional flag and scene eligibility | An intake scene can use documented confirmation. A waiver or false positive also needs documentation. This operation only applies to warnings. |
| `stageGate` | Seven booleans describing a report and its findings | A report passes only when complete, finished, full, current, versioned, and free of failures or open warnings. The worker separately checks the live input. |
| `window` | Expected and actual presentation start plus duration in microseconds and an exclusive byte interval | A continuous, positive interval inside a non-empty file, or the first timing or range error |
| `sceneTransfer` | Measured alignment, intersection, coverage, interval equality, signal comparison and approval | A transfer requires exact verified evidence. A paired cinematic fade is distinct from explicit approval. |
| `sceneDisposition` | Bounded intake duration, decoded clock, picture transitions, sound and eligibility | Info requires continuous PTS and two picture fades with sound evidence, or a short opening with both picture and sound rising. A quiet interval retains independent review. |
| `sceneOverlap` | Two half-open millisecond intervals | Duration of the intersection and both differences. Invalid intervals return `null`. |
| `subtitleSpeechDelta` | Subtitle and matched speech intervals and independent tolerances | Signed start and end offsets and timing flags, or no decision for insufficient evidence |
| `burninSample` | Subtitle start and exclusive end in milliseconds, shared video end | Midpoint and symmetric flanking seek times inside the cue and both videos. Partial or invalid intervals return `null`. Repeated seek times do not establish distinct frames. |
| `burninShape` | Two measured line sizes, shape correspondence, alignment and crop evidence | Flags width-to-height ratio changes strictly outside ±12%. Returns `null` when comparison is unsupported. Does not establish text identity, recognition accuracy or a QC verdict. |
| `admCoverage` | PCM channel count, declared CHNA track count, physical assignments, normalized AXML UID records | Whether assignments cover each physical track, uniquely bind every UID, and agree on track, pack and declared PCM parameters |
| `reviewDelta` | Optional input and output readings with integer `atMs` and nullable integer `value` in the same metric and scale | Output minus input for equal nonnegative times and a safe integer difference, otherwise `null` |
| `projectGain` | Nullable measured `integrated` and `peak`, integer `target` and `maximum` in hundredths of LUFS and dBTP | Largest constant gain meeting both upper bounds, projected integrated loudness and peak, or `null` for missing, gated or out-of-range evidence |
| `readingFlags` | Cue `metrics` and integer `policy` limits | Independent `short`, `fast`, `wide` and `tall` flags, or `null` for invalid inputs |
| `avDelta` | Audio and video clocks with signed `startMs` and nullable `durationMs` | Signed audio minus video `startMs` and nullable `endMs`, or `null` for invalid starts |
| `previewLuma` | Integer 8-bit preview channels `r`, `g`, `b` | Rounded weighted code in [0, 255], or `null` for invalid channels |
| `evidenceDurationMs` | Ordered array of half-open `[startMs, endMs)` intervals | Milliseconds in the union, zero for no intervals, or `null` for invalid bounds or ordering |
| `subtitleTiming` | Ordered `cues` with `startMs` and `endMs`, plus nullable `durationMs` | Per-cue `overlap` and nullable `overrun`, or `null` for invalid cues or duration |
| `subtitleActive` | One `cue` and an integer clock position `ms` | Whether the cue covers the position |
| `reviewFrameStep` | `grid` with `num`, `den` and `count`, half-open `[startUs, endUs)`, `currentUs` and `direction` (−1 or 1) | Adjacent zero-based `index` and seek target `timeUs`, or `null` |
| `pcmExtrema` | Array of signed integer PCM samples in one physical channel and display column | Observed `min` and `max`, or `null` for an empty column |
| `pcmPeak` | Ordered signed integer PCM samples in one channel of the selected window | First signed `sample` with maximal magnitude and its zero-based `offset`, or `null` for an empty window |
| `sampledFieldOrder` | Requested interval, positive rational video time base, bounded candidate frames with optional integer PTS and decoder flags | `SAMPLED` point observations with optional field order, or `null` for invalid window, time base or candidate count |
| `artifactConstraint` | `ArtifactCheck` with a normalized scalar and optional regex evidence | `pass`, `unmeasuredFail`, `skippedOptional` or a tagged failure |
| `artifactFinding` | Artifact constraint outcome and configured severity | Effective finding severity or `null` for a passing or skipped check |
| `deliverySpec` | `formatVersion`, `planCompliant` and `artifactChecks` | Compliance boolean. Version 1 requires an empty artifact checklist |
| `verdict` | Findings, remediable rule IDs and remediation setting | `PASS`, `PASS_WITH_WARNINGS`, `NEEDS_REMEDIATION` or `FAIL` |
| `publish` | Gate mode, expected target, completed QC report and optional report-bound approval | Publication decision |
| `beginPromotion` | Waiting state, transaction lease, competing cancel/reset, retained staged report and delivery intent | Permission to commit the promotion state |
| `completePublication` | Promotion state, transaction lease and version-bound destination receipt | Permission to mark the verified destination published |
| `firstPublicationConflict` | Prepared and stored token and intent digests plus the raw observed destination version | Whether the evidence permits blocking a live, locked promotion |
| `stagingWake` | Publication row scope, durable progress, retained encoding ID, and staging journal | Hold, resume the unstarted steps, or poll the exact retained encoding |
| `aggregateSignals` | Media duration, stream inventory and normalized events | Per-stream summaries and decoder evidence |
| `shadowProjection` | First and last signed ticks, scale divisor and a list of timestamp and level pairs | Six centered, half-even quantized integer moments or `null` outside the bounds |
| `shadowEdge` | Six moments, optional near and outer levels, anchor, orientation, adjacency, monotonicity and exact duration in seconds | One of five ramp classifications |
| `shadowDetector` | Eligibility, receipt invalidity and count of omitted records | One of four detector states |
| `shadowWindow` | Sample rate, optional sample count, rows observed, optional row receipt and invalidity | One of four three-second window states |
| `shadowReconcile` | Two disjoint interval inventories, common minimum and directional neighbor widths in a shared integer time base | Component counts, split membership and duration exclusions on each side |
| `fieldOrder` | Declarations, idet counts and confidence threshold | Three-way mismatch evidence or `null` |
| `loudness` | Audio track, measured summary and bounds | In-range, out-of-range, unmeasured or excluded Dolby E |
| `profile` | Standard profile and direction | Stage checks |
| `referenceDiff` | Output finding and bound, aligned intake evidence | Original and effective severity with the matched report ID |
| `remediation` | Remediation step, expected identity of the stored result and post-QC report | Next allowed attempt and post-QC decision |
| `remediationCapacity` | Retained counters and destination digest, render limit, cancellation, validation presence and optional pre-render capacity wait receipt | Reserved counters for a claim, the next possible render attempt and refunded counters |
| `remediationAvc` | Configured hardware encoder, target decoded layout, interlacing and intra requirement | Exact encoder, profile and hardware input surface, or `null` |
| `remediationAvcOutput` | Planned AVC format and independent output probe evidence | Acceptance of codec, intra profile, decoded format, color range and field order |

The AVC proofs preserve the requested hardware backend and the 8- or 10-bit
4:2:2 Intra layout. Missing or conflicting output field orders prevent
acceptance. Device support still requires a successful native encode.
The worker separately verifies decoded keyframes for Intra results.

For constrained scalars, raw JSON `null` represents absence and the string
`"null"` represents a measured null. Tagged values use the shape
`{"int":{"value":24}}` or `{"rat":{"value":{"num":24000,"den":1001}}}`.
Multiple constraint operators form a conjunction. The adapter supplies regex
evidence for the exact string and pattern it matched.

## Shadow observation proofs

The Rev 4 observations are independent of the publication verdict.

- `FileQc/ShadowRegression.lean` reflects a timestamped sequence, projects
  both orders with half-even rounding and proves that the covariance
  changes sign while the OLS margin is unchanged. For at most 512 points
  in each supported coordinate envelope, the six sums fit signed 64-bit
  and exact JavaScript integers. OLS products use unbounded integers.
- `FileQc/ShadowStates.lean` characterizes every detector, short-term and
  edge outcome by necessary and sufficient conditions. The proofs cover
  invalid evidence after truncation, degeneracies that exclude a fade,
  and the existence of a complete three-second row on the actual sample grid.
- `FileQc/ShadowComparison.lean` sorts tagged intervals and scans connected
  components using strict overlap. Both inventories are conserved under
  independent permutations, including omitted short runs, unresolved
  endpoint tolerances and all members of split components. The caller
  supplies valid disjoint runs on each side and scales all rational times
  to a common tick before comparison.

The agreement suite checks the worker's integer edge decisions, detector
priority, short-term statuses and interval counts against the executable.
It exercises all pairs of five-slot occupancy masks with signed start times,
reversed inputs, directional tolerances and duration exclusions. The native
filters and floating-point measurements are verified separately.

```sh
pnpm --filter @bitovp/web exec tsx --test \
  ../../verification/lean/file-qc/file-qc-agreement.test.ts
```

## Intake and output profiles

| Profile | Intake | Output |
| --- | --- | --- |
| `STANDARD_FULL_GUARD` | Full signal scan | Targeted field-order checks, loudness upon audio changes, perceptual checks by policy |
| `FULL_SIGNAL_REVIEW` | Full signal scan and loudness | Full signal scan and loudness, perceptual checks by policy, no automatic reuse of intake decisions |
| `OUTPUT_FOCUSED` | Structure-only probe | Targeted field-order checks, required loudness and perceptual checks |
| `STRICT_DUAL_FULL` | Full signal scan | Full signal scan, required perceptual checks and comparison to known intake findings |

All profiles request dual structural probes. Output checks include delivery
constraints, timeline comparison, private output, and `BLOCK_PUBLISH`.
A required measurement in DeliverySpec applies to every profile.

A warning or error for black or silence can become `INFO` in strict dual-full
only when the bound intake report belongs to the same organization, the
comparison timeline and stream mapping are established, and confirmed
intentional intervals for that rule and stream cover the whole output finding.
The original severity and matched report ID remain available for audit.

Full signal review permits explicit comparison with a saved input approval.
The `sceneTransfer` oracle requires exact boundaries, comparable signal evidence
and either explicit approval or the same independently measured cinematic
fade in both reports. It distinguishes these results. The application also
checks the bound report, stream mapping, clock, storage and approval snapshot.
A different or extended interval retains its own severity. A model response
cannot grant approval.

`BLOCK_PUBLISH` requires a completed output report bound to the exact target,
including its canonical storage namespace. An audited override applies to the same report ID and cannot clear an active
fatal finding. The remediation model compares canonical storage addresses,
bounds attempts, and requires a fresh post-QC report for the stored result in
the expected direction. That report must earn `PASS` with finding reviews
reset to open for the verification decision.

The capacity model covers the recorded attempt counters under a matching live
tenant lease. A temporary scratch or memory refusal can return exactly one
outstanding reservation when the original digest and counters still match and
the job has no cancellation or validation report. Refunding a recovery
reservation requires a remaining render attempt. The same counters can be
reserved again after a refund. The configured render limit and the three
recovery attempts bound counted work. A retained recovery count outside
`[0, 3]` denies a claim, a resumed render, and a refund. Persistent external
capacity pressure can keep a job queued indefinitely. The PostgreSQL
integration checks the lease and its transactional updates using the same
TypeScript counter decisions compared with this oracle.

## Container edit timing

Run `lake build +FileQc.ContainerEditTest` to verify integer sample boundaries
under a unit-rate edit on two positive timescales. Sample starts use a strict
comparison with the ceiling of the exact edit end. Whole-sample evidence uses
an inclusive comparison with its floor. At a fractional end, rounding down for
start selection omits the sample start at the last included tick. An exact
leading empty shift preserves the interval extent.

The arithmetic uses unbounded integers. Native FFmpeg fixtures verify MOV
parsing, packet selection, timestamp bounds, and propagation of sample
duration evidence through the C adapter.

## Track completeness

Run `lake build +FileQc.TrackCompletenessTest` to verify retention of complete
audio evidence. An unverified authored presentation denies its own selected
track and whole-scan completion. Complete audio on another track remains
eligible when the process succeeds, ends progress, has no decode or unscoped
error, and the audio track has verified decoder EOF and measurement receipts.
The proof uses normalized stream indices and evidence. Native tests exercise
diagnostic attribution and the decoder and filter receipts.

## ADM assignment evidence

The browser adapter reads RIFF, RF64 and BW64 metadata with a 2 MiB total
budget, 256 chunks and at most 1,024 populated assignments. It skips the
PCM data payload. The check covers explicit assignment references in
uncompressed UTF-8 XML and PCM at 16, 24 or 32 bits. Unsupported layouts
and incomplete metadata remain unavailable. This check does not establish
ADM schema conformance, renderability or signal quality.

The oracle receives normalized references following
[ITU-R BS.2088-2 §8](https://www.itu.int/rec/R-REC-BS.2088-2-202511-I/en),
[ITU-R BS.2076-3 §6](https://www.itu.int/rec/R-REC-BS.2076-3-202502-I/en)
and [EBU audioTrackUID](https://adm.ebu.io/guidelines/reference/adm_elements/audio_track_uid.html).
Its proofs cover complete one-based physical channel allocation, distinct
UIDs in both lists, the absence of orphan XML UIDs and the agreement of
each assignment with its XML record. Multiple UIDs can share a track.
The adapter tests separately exercise byte bounds, XML parsing and
normalization.

## Audio review

The browser compares observations on the same report clock. A shared display
bucket alone cannot establish matching sample times. The oracle proves that a
difference requires two measured values, preserves its sign and fits the JSON
safe integer range. The caller chooses the tracks and metric. Display deltas
have no effect on findings or publication.

The gain projection uses a uniform level shift. The oracle proves that the
shift respects both limits and that increasing it would exceed at least one.
Re-encoding and changes to the loudness gate are outside this model. Only a
separate output scan supplies measured output levels.

The channel overview retains signed PCM extrema and true peaks in separate
series. A peak timestamp identifies a 100 ms EBU R128 block. The waveform
starts with one-second PCM intervals, including any final partial interval.
The compaction proofs show that merging neighboring intervals preserves both
signed bounds and every threshold crossing of the maximum. They assume the
decoder supplied the measured values. Native and property tests cover
channel assignment, clock validation, silent channels and intersample peaks.

A separate, user-initiated local waveform read covers at most 2 MiB of PCM.
The signed extrema proof applies after decoding and channel selection. Both
endpoints occur in the column and bound every sample in it. The TypeScript
tests exercise the byte reader and display binning separately.

The sample peak covers every decoded sample of a single channel in the
selected window. Its offset counts sample frames from the window start.
Lean proves that the signed value occurs at that offset, bounds every
sample in magnitude and wins every tie with a later sample. A nonempty
window has a zero peak exactly when all its samples are zero. An empty
window has no peak. The agreement suite compares the browser's forward
scan with the Lean right fold and an independent maximum and first-index
lookup. The proof starts after decoding and window selection. It covers
sample peaks only, without estimating intersample peaks or loudness.

## Timed evidence coverage

Intervals must have nonnegative, nondecreasing starts and strictly larger
ends. The scan tracks the greatest end encountered. Each new interval adds
only its portion beyond that end. Repeated or nested intervals add nothing,
and gaps contribute no time. The result measures the supplied evidence
intervals only.

Lean proves that the duration equals the length of a list containing each
covered millisecond exactly once and no other points. The list exists only
in the proof. Both executables scan the intervals without expanding them
into individual milliseconds. The running total fits the safe integer range.
The agreement test independently enumerates covered points on a small
timeline and checks large endpoints separately.

## Subtitle timing

Cues follow the evidence interval rules. A known duration must be a
positive safe integer in milliseconds. A cue ending exactly at the duration
fits. A later end gives `overrun: true`. With an unknown duration each
overrun stays `null`. A cue is active at its start and inactive at its end.

After validation, one pass compares each start with the greatest earlier
end and each end with the next start. Lean proves for every position that
the flag matches intersection with any other cue. Splitting by position
preserves duplicates, so equal cues flag each other. Nested cues flag both
sides and adjacent cues do not overlap. The agreement tests use all pairs
of cue positions and independent sets of active milliseconds.

These results cover the timing of normalized cues. File parsing and display
are separate checks. The TypeScript tests also cover fractional playback
positions between the integer timestamps accepted by the oracle.

## Review measurements

Reading checks use the supplied character and line counts. A cue has a
positive duration, 0–4096 characters, a longest line no longer than that
count and 1–4096 lines. The policy accepts 1–10000 ms, 1–100 characters
per second, 1–120 characters per line and 1–10 lines. Equality passes all
limits. The speed check compares integer products before display rounding.

Stream offsets describe track timestamps. Positive values put audio later.
Starts must be within ±10¹² ms. A missing duration or one outside 1–10¹² ms
leaves the end offset unknown while preserving valid starts. The proofs
cover signed clock arithmetic. Detecting lip sync from media content is
outside their scope.

Preview luma uses `(2126r + 7152g + 722b) / 10000` rounded to the nearest
integer with ties rounded up. Lean proves the byte range, rounding bound
and exact preservation of neutral gray. This calculation describes the
rendered preview only. Source levels and transfer functions are unknown
from those RGB values alone.

## Video review

The grid describes an observed, zero-origin CFR stream. Each frame lasts
`num / den` seconds and the supported rate is 1–240 fps. Both the current
frame and its neighbor must fall below the observed `count`. Each frame
boundary rounds up to the first integer microsecond on or after the exact
boundary. This preserves fractional rates across long timelines.

The browser adapter rounds both preview boundaries up and the playhead down.
If the playhead crosses a fractional frame boundary within that microsecond,
the adapter uses the first tick of the new frame. At a fractional preview
start, the first visible tick must still belong to the current frame. The
seek target is the midpoint of the overlap between the adjacent frame and
the preview, rounded down. An empty overlap denies the step.

The Lean proofs establish adjacency, observed-count bounds, membership in
the half-open preview and the identity of the frame containing the target.
They apply to normalized integer timestamps. Browser seeking and actual
frame presentation require separate playback checks.

## Integration evidence

The proofs apply to the normalized values the executable receives.
Subsequent PRs connect differential tests to the TypeScript evaluators and
validate the raw FFmpeg and MediaInfo adapters, storage identity resolution,
lease and RLS behavior, and the installed GUI.

## Staging recovery

The `stagingWake` operation models journal eligibility for a running job in the
`ADMITTED` publication phase. An unstarted journal can resume after a contiguous
prefix of completed creates with retained resource IDs. The pending suffix,
including START and AWAIT, must contain only compiled step fields. Once START is
done with a boolean `started: true` receipt, the sole permitted action is to
poll the existing encoding. Both terminal steps must reference the same CREATE
step, and its recorded ID must match the row. Cancellation and QC override
exclude this wake path.

The shared `fixtures_stage_wake.json` cases merge the defaults with each
`input`. The Lean CLI compares the exact decision and retained ID. A database
fixture can apply the same `stepLog`, `doneSteps`, and `bitmovinEncodingId` to
a stale, unleased publication row and compare discovery with the expected
decision. Set `recoverStaging: true` and pass `allowUnstarted` through
`allowNewPromotion`. Ordinary database tests can read the fixtures directly.
The oracle models the staging journal on the compiled string field domain.
Transaction scope, leases, candidate limits, plan recompilation, and provider
calls are exercised at their respective runtime boundaries.

## Sampled field-order verification prototype

The sampled verifier takes one half-open window of up to 2,000 ms on a
zero-origin presentation timeline and up to 64 candidate frames. It compares
integer PTS to the window using exact rational arithmetic. An observation with
missing decoder flags retains a null field order. A frame with no usable PTS
cannot be located in the window. The report records discrete observations.
An empty window has no evidence of field order. The sampled scope is
insufficient for full-file acquisition rules.

The offline fixture uses pinned Linux FFmpeg/ffprobe from the Worker, a
loopback-only synthetic S3 service and the normal S3 adapter and Range Bridge.
The fixture selects the first regular H.264 video stream in a MOV/MP4 timebase
with zero container and stream starts. The interval read is capped at 64
packets after the seek and the returned frames are validated separately. Container discovery and repeated reads are
charged against the same bridge limits. A seek can consume the packet budget
in preroll, so even successful decoding may leave the requested window empty.
The tested fixture includes that case.
[ffprobe read interval documentation](https://ffmpeg.org/ffprobe.html)

Run the fixture in a 4 GiB Linux container with the pinned Worker FFmpeg
tools at `/usr/local/bin/ffmpeg` and `/usr/local/bin/ffprobe`, an NVENC device
capable of interlaced AVC fixture generation, the checkout and its locked Node
dependencies, `prlimit`, and only loopback networking.
For a CPU-only fixture run, set `FFMPEG_PATH` explicitly to the test adapter.
This changes fixture generation only. The probe remains pinned and a CPU-only
result does not qualify an encoder or driver.

```sh
pnpm --filter @bitovp/worker exec tsx \
  ../../verification/lean/file-qc/sampled-field-order.native.ts
```

The fixture uses the existing local quality admission with a 512 MiB
reservation and sets a 384 MiB native address-space limit, one decoder thread
and a 60-second deadline. The Range Bridge charges each requested span before
reading, including repeated requests, up to 32 MiB total, 4 MiB per request and
128 requests. The receipt carries the pinned object identity, measured window,
bridge byte and request counts, and the ffprobe version. Whole-object SHA and
QC verdict are absent. The prototype has no API, scheduling or publication
entry point.
