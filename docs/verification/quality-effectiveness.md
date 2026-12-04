# Quality effectiveness

Faster feedback is useful only when defects still stop delivery. Test counts and
green builds alone do not establish stronger detection. This evaluation separates
historical product fixes, newly added detection, and untested behavior.

The [completion contract](./completion-contract.md) connects change-based check
selection, fixed fast profiles, mandatory semantic fault controls,
installed-wizard exploration, authenticated cancellation and a real-PostgreSQL
competing write. It records naturally discovered evidence and process-cleanup
defects separately from intentional faults. The controls continuously test
specific detection capabilities; they do not count as newly discovered bugs or
as a general mutation score.

## Generated state sequences

The worker directly pins `fast-check` 3.23.2. Six properties run as part of both
the normal worker suite and `verify:feature run qc-runtime-safety`:

- Admission: two seeds for each reservation-accounting mode. The tests call the
  real `acquire` and `run` interfaces and observe grants, work starts, releases and
  cancellation. They check capacity, available headroom, FIFO, exclusive work,
  abort ordering, idempotent release and eventual permit recovery.
- Deadline: two seeds compose the real deadline wrapper with admission. They
  check already-expired and omitted deadlines, queued and running cancellation,
  work success/failure, retention until work settles, timer cleanup and distant
  deadlines around the timer overflow boundary.

Seeds are `20261118` and `151152`; each property requires 100 traces, zero skips,
and positive counters for its important actions. Admission traces contain at most
30 actions and eight requests; deadline traces contain at most 20 actions.
The oracle uses observed permit/work lifetimes, not the implementation's private
counters or a copy of its drain loop. Fake time and deferred work bound execution.

The initial execution passed all six properties: **600 traces / 2,751 actions**,
including 283 observed grants, 136 explicit exclusive grants, 20 duplicate
releases and 148 ownership-retention checks after abort. Together with the 15
existing admission/deadline cases, all 21 tests passed in a 662-ms Vitest run on
Node 26.13.1. This includes the existing short real-Node-child deadline case;
the generated properties themselves launch no process, media or provider work.
This timing is a local sample, not a latency guarantee.

## Added detection demonstrated by a controlled fault

The production caller in `local-resources.ts` enables
`accountUnmaterializedReservations`. A deliberate one-location mutation removed
reserved bytes from that mode's headroom check while leaving capacity, FIFO and
release logic unchanged.

| Checks against the same mutant | Result |
|---|---|
| Previous admission suite | 10/10 passed; defect missed |
| Added properties with accounting disabled | Both seeds passed, as expected |
| Added properties with accounting enabled | Both seeds failed on headroom overcommit |

The counterexample shrank to three operations with capacity two: acquire one,
change available headroom to one, then acquire another one. Correct code keeps
the second request waiting. The mutant grants two against headroom one.
Seed `20261118` detected it on trace 41 and shrank it 11 times; path
`40:3:1:2:2:6:11:11:14:14:14:14` reproduced the same behavior failure.

The production source was restored byte-for-byte before the final successful
run. No mutation is shipped. Only this one fault class was tested; there is no
claim of an overall mutation score or of newly discovered natural product bugs.
The new properties found no natural product bug in this bounded exploration.
Test-oracle and cleanup mistakes encountered while writing them were corrected
and are not counted as product-quality improvements.

For local counterexample replay, pass `BITOVP_PROPERTY_REPLAY_PATH` to the direct
Vitest command and select the matching seed/property. A selected replay is not a
complete generated run. The bounded feature CLI drops this environment override
and always executes the registered full counts.

## Historical product defects replayed

These fixes are part of the local QC control change in
[PR 152](https://github.com/kazuhide/bitovp/pull/152). Identical selected test bytes
were run against exact old and corrected Git archives with injected synthetic
process/download runners and mock Prisma. A behavior assertion had to fail;
setup, import or timeout failures did not qualify as detection.

| Product behavior | Old revision | Corrected revision | Same-case result |
|---|---|---|---|
| Cancellation immediately before terminal persistence was overwritten by `FINISHED` | `da31b866` | `0cfcd408` | 1 failed / 1 passed |
| Deadline/cancellation during gate-result reads still allowed success or an encoding-gate write | `0cfcd408` | `ec867dbd` | 2 failed / 2 passed |

This establishes **two historical defects / three regression cases**. The two
gate modes share one root cause and are not counted as two defects. The terminal
case applied the same mock `status.in` support on both sides; the gate cases
needed no fixture/import changes. Other registered tests were explicitly filtered
out and are not claimed as exercised by these focused replays. Existing decoder
allocation protection from PR 151 also predates this harness and is not new gain.

The historical fixes and the new controlled-fault detection answer different
questions. Neither replaces full CI, integration tests, native media proofs or
installed-GUI checks. Finite generated sequences do not establish behavior under
real OS memory pressure, detached processes, worker crashes, real PostgreSQL
transactions, GPU scoring or provider activity. Those evidence layers remain
separate. Any newly found product defect must retain its counterexample, gain a
regression test, and pass review and CI before an Unreleased fix is merged.

## Product findings from the full-suite run

The later complete Web run exposed a separate UI defect while inspecting a slow
existing regression case. Two output files with temporarily identical video
settings produced the same React row key in Review, even though their destination
paths differed. This violates React's sibling identity requirement. The same
warning appeared in earlier successful runs; it is not evidence that the key
collision caused the test timeout.

The regression now requires both destination paths, no duplicate-key error, the
existing duplicate-stream validation, disabled submission, and recovery after
editing the bitrate. The original code fails the new assertion; the corrected
stateless rows include their position in the key and pass it. The Unreleased fix
does not change encoding keys or relax plan validation. This is a naturally
observed UI defect, separately counted from the generated properties' controlled
fault and the two historical QC defects. It does not establish that a real user's
output file was omitted or overwritten.

The audio duplicate-key warning exposed a separate behavioral defect in
`RenditionAddControls`: the select value and lookup both used the generated stream
key. During a temporary collision, choosing the second rendition, or accepting
the default last rendition, could copy the first rendition's configuration.
The regression uses distinct configurations under equal keys and checks the
actual copied settings, including a middle-row selection through collision and
recovery. UI choice identity is now separate from the encoding key. Existing
unique-key selection, default settings, and empty choices retain their behavior.
These naturally observed product defects are distinct from test-driver latency
and the deliberate reserved-headroom fault.

Method reference: [fast-check model-based testing](https://fast-check.dev/docs/advanced/model-based-testing/).

## Live authoring and DVR

Run the two generated suites with the existing feature runner. The same profile
runs in the quality job. Edits to the Live wizard, saved drafts and the
packaging helpers it shares with VOD select it in `verify:change`.

```sh
pnpm verify:feature run live-wizard --output /absolute/path/to/new-receipt
pnpm --filter @bitovp/web exec tsx --test ../../verification/lean/encoding-resources/live-dvr-budget.test.ts
```

- **Properties.** Two fixed seeds exercise 320 valid configurations across
  per-muxing lengths, inherited defaults, copy, and DVR manifest selection.
  The tests execute the real plan builder, import and draft functions and check
  values against the generated intent. Vitest reports the seed and shrink path
  when a case fails.
- **Fuzzing.** Another 320 cases vary nested fields and serialized JSON. The
  draft tests check that malformed overrides preserve valid sibling settings.
  The plan tests exercise valid copies and rejection without a lossy copy.
- **Lean.** The pinned toolchain checks seven theorems about integer-tick
  coverage, summation and budget thresholds. Its executable output drives 72
  comparisons with TypeScript, including 66 parsed HLS plans and their C8
  validation outcomes. This runs in the encoding-resource-proofs workflow.
- **Browser.** The existing offline Pages smoke checks English and Japanese
  labels, keyboard access to VOD SCTE-35, and independent Live video and audio
  lengths across step navigation and Review at 390 CSS pixels.

Two product defects were reproduced before correction. A DVR window of 7,614
seconds at a 0.141-second cadence reported 54,001 elements and blocked creation,
even though exactly 54,000 elements fit. Separately, a restored draft with a null
video muxing length displayed the inherited value but emitted null in the plan.
Regression assertions cover both cases, including a window above the limit and
preservation of the other track's duration. The generated draft failure used
seed `20261202` and shrank to a null override. Review also reproduced a
fractional maximum rounded up in the wizard. Its regression verifies the
displayed whole-second recommendation and the verdict one second above it.

With the same property test, reinstating manifest selection by kind alone or
omitting DVB lists each produced a failing comparison. Both controls failed
with seed `20261202` and shrink path `0:0:0:0:0:0`.

Replay the saved-draft counterexample by selecting its seed and passing its
shrink path. The replay must execute at least one case.

## VOD drafts, mixed Live manifests and QC comparison

| Area | Added contract | Control or reproduced defect |
|---|---|---|
| VOD authoring | 320 generated configurations, covering six file-output containers and four adaptive layouts. Check the compiled muxings, track ownership, import and draft restore against the authored settings. | A restored null segment length or invalid stream condition mode previously entered the outgoing plan and blocked it. The same corrupted draft now keeps valid sibling settings and compiles. |
| VOD draft input | 480 corruption attempts across optional muxing fields and stored draft envelopes. Check recovery of the affected control, expiry and the ability to write a new draft. | Seed `233202612` reproduces both malformed controls in `wizard-draft-vod.fuzz.test.ts`. |
| Live packaging | The Lean differential adds 32 mixed HLS/DASH plans with separate and muxed audio, DASH CMAF and fMP4, segmented subtitles and mirrors. It checks C8, compiled manifest references and expected playback artefacts in each order. | An HLS variant referenced an absent audio group when only DASH selected the separate audio. Test the compiled HLS variant with and without an emitted group. |
| QC reports | 488 generated cases exercise SDR, PQ, HLG, unverified evidence, and original frame numbers with sparse and zero scores. The rendered preview regression seeks both streams and shows their respective scores or missing sample. | Adding an empty report previously split comparable measured series across charts. The same UI assertions now keep them in one chart. |

The bilingual Pages run restores both VOD flows from separate saved drafts
after a reload. It also restores Live's separate muxing durations at 390 CSS
pixels before creating the local demo channel. The fixtures use synthetic
configuration and report data.

An isolated fault swapped the muxing references for a DASH video and subtitle
with the same two-second cadence. The prior check accepted the swap because
the durations and totals still matched. The strengthened check failed on the
muxing identity and the unchanged implementation passed.

```sh
BITOVP_PROPERTY_REPLAY_PATH=25:0:0:0 pnpm --filter @bitovp/web exec vitest run \
  src/app/live/new/live-plan.fuzz.test.ts -t 'recovers unrelated draft settings.*20261202'
```

## Verification beyond the initial harness

| Lane | Executable contract | Observed result |
|---|---|---|
| Live DVR selection | Lean models eligibility, identity and cadence within one manifest. It proves that each emitted reference comes from an eligible input, each identity occurs once and every eligible identity is represented. The differential test supplies independently authored inputs and compares the result with the TypeScript selector, compiler, expected artefacts and C8. | 70 plans, 259 selection and budget checks, and 247 compiler and artefact comparisons. |
| VOD draft actions | Chromium traverses the Pages application's actual wizard. The model checks titles, ladder settings and destination state in the UI and serialized plans. It observes both draft slots across edits, switches, saves, reloads and restores. | Six traces per language. Redirecting file-mode writes into the streaming draft slot was detected at Japanese seed `749041`, path `0`. |
| Coverage-guided readers | V8 execution counts guide mutations of synthetic inputs to the four VOD and Live authoring readers. A bounded campaign retains coverage-increasing inputs and shrinks any failure for replay. | Nine controls passed. Node 24.22.2 evaluated 4,983 distinct inputs across 8,192 mutations in 17.9 seconds and retained 71 corpus inputs. |
| Local streaming media | A local FFmpeg adapter translates compiled VOD operations for a clear H.264/AAC/WebVTT fMP4 HLS fixture. The test follows the master and child playlists, decodes all video frames, identifies the selected AAC source by frequency, and checks audio timestamps and mapped subtitle cue times on the video timeline. | Seed `20261203` exercised 18 cases, including every combination of two segment lengths, no audio or either source audio track, and subtitles on or off. The controls rejected a wrong track, a 250 ms audio timestamp shift and a one-second subtitle mapping shift. |
| Provider smoke | The bitovp Web API and worker submitted two private generated media inputs to the dedicated Bitmovin test tenant. The readback walked the generated HLS and DASH references and decoded the referenced fMP4 output. | Two finished encodes, 120 video frames per manifest in each, and two subtitle cues in each manifest of the audio/subtitle case. The selected 880 Hz audio decoded to 5.0774 seconds for a five-second source. |

The Lean result applies to the normalized manifest selection model. The
differential cases exercise the runtime mapping into that model. The FFmpeg HLS
fixture covers the compiled operation subset in the test. The paid runs are
representative provider observations, taken separately from the generated media
cases. The provider runs used private storage, and the generated objects were
removed after copying out the deliverables.

These checks reproduced two configuration defects. A clear video-only VOD
variant attached an audio group even when no such group was published. A Live
plan also rejected a muxing reachable through an authored HLS VIDEO group as
unused. Live counts the authored muxing as used when an emitted variant selects
its group. Both fixes are covered by regressions and listed under Unreleased.

```sh
pnpm --filter @bitovp/web exec tsx --test ../../verification/lean/encoding-resources/live-dvr-selection.test.ts
pnpm test:site --vod-draft-pbt
BITOVP_VOD_DRAFT_SEED=749041 BITOVP_VOD_DRAFT_PATH=0 pnpm test:site --vod-draft-pbt=ja
pnpm test:wizard-fuzz
pnpm test:vod-streaming-media
```

The last command uses the installed FFmpeg and ffprobe. Offline media CI executes
the same generated suite with the worker image's pinned binaries and network
disabled. See the [campaign and corpus instructions](wizard-fuzzing.md) for
fuzzing schedules and replay.
