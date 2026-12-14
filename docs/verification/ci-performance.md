# CI feedback time and coverage

The acceptance criterion is faster feedback with the same required verification.
Short feature checks and the complete PR gate are measured separately. See
[feature verification](./features.md) for the local feedback contract.

## Measured starting point

On main `da31b866`, Web tests took 907 seconds and the Installed GUI job took
1,292 seconds. Of the latter, image builds took 1,085 seconds and the 12 browser
cases took 63 seconds. The later prechange QC control PR had 872 Web test files,
13,167 cases (13,057 passed and 110 audited environment-gated skips), a 927-second
Web job, and a 1,602-second GUI job. Build timing varies substantially between
GitHub runners; a small single-run improvement is insufficient evidence.

## Complete Web suite in four parts

Each shard runs the full configured discovery and checks it against the tracked
source inventory before running its assigned portion. Within the same allocated runner,
one available CPU uses one Vitest worker, two or three available CPUs use two,
and four or more use four. This caps workers at four within the same allocated
runner capacity, without adding shard jobs. The budget uses `os.availableParallelism()`;
logical CPU count and sanitized CPU models are logged only as diagnostic context.
The current Vitest version, configuration policy and full-suite command are
explicit. A configuration change requires reviewing that policy rather than
silently losing new test paths.

Vitest's default file hashes put the 64-case `file-flow.mount.test.tsx` on shard
3, which already had the largest measured workload. That file alone took
151–161 seconds in the three-worker samples. For four shards, a small subclass
of Vitest's `BaseSequencer` assigns only that exact file to shard 1. Every other
file keeps its default assignment, including future additions; sorting is
inherited unchanged. Other shard counts keep the default behavior, and removing
the named file leaves no stale selection. Full discovery and the aggregate
inventory check still cover every test file.

Only sanitized file/status/count receipts are uploaded. The required `tests (web)`
check always runs, requires every shard job to succeed, and checks exactly four
receipts from the same source SHA/tree, workflow run and attempt. Their disjoint
union must equal the entire source inventory. It then applies the existing full
skip audit. Missing, duplicate, failed, canceled or stale parts cannot pass.
When retrying, rerun the whole CI workflow so successful parts from an older
attempt cannot be mixed with the new attempt.

The initial measured target is at most 420 seconds from the first shard starting
through the aggregator finishing, and at most 1,251 runner-seconds in total for
those jobs. Record queue delay separately. These targets are acceptance criteria;
the workflow still reports actual test success independently of a noisy timing
sample.

The first four-shard, two-worker sample
([44094835403](https://github.com/kazuhide/bitovp/actions/runs/44094835403)) measured
447 seconds and 1,477 runner-seconds and failed an outdated HDR source-contract
expectation. After correcting that expectation, the same worker limits
([44098516198](https://github.com/kazuhide/bitovp/actions/runs/44098516198)) measured
497 seconds and 1,403 runner-seconds; all 872 files, 13,167 cases and the complete
110-skip audit passed. Both samples exceed the performance criteria and remain
part of the evidence. With three workers, later runs measured
[419 seconds / 1,192 runner-seconds](https://github.com/kazuhide/bitovp/actions/runs/44101340969)
and [436 seconds / 1,179 runner-seconds](https://github.com/kazuhide/bitovp/actions/runs/44106606835).
The first passed with only one second of elapsed margin; the second missed that
limit. Both passed the complete inventory and skip audit.

After the single-file redistribution, the same source `2ca1bdd9` measured
[381 seconds / 1,259 runner-seconds](https://github.com/kazuhide/bitovp/actions/runs/44110924255/attempts/1)
and, on one complete confirmation rerun,
[369 seconds / 1,260 runner-seconds](https://github.com/kazuhide/bitovp/actions/runs/44110924255/attempts/2).
Both passed all 872 files, 13,167 cases and the full 110-skip audit, with only the
intended file moved. Both meet the elapsed limit and miss the runner budget by
eight and nine seconds. Per-shard host speeds varied substantially, while total
Vitest wall time was nearly unchanged. These failed cost measurements remain
part of the evidence; no further unchanged rerun is used to seek a passing sample.

The current four-worker cap uses the fourth CPU already allocated to each runner.
Its first run at `8d34064a` measured
[392 seconds / 1,197 runner-seconds](https://github.com/kazuhide/bitovp/actions/runs/44119190001),
but one file-flow case exceeded its unchanged 20-second timeout. This is a failed
sample, not a performance acceptance: the aggregate correctly refused an
incomplete set of successful receipts. It was not rerun unchanged.

A selected-case CPU profile attributed 3,122 ms of its 4,144-ms execution to
repeated label queries: Testing Library scans descendants, and jsdom recomputes
document-wide label associations. The test now uses named role queries scoped to
the same mounted file groups and reuses control handles until the step unmounts.
It reacquires them after returning from Review. User interactions, validation
assertions, case counts, the timeout, and full-suite coverage are preserved.
The first correction at `44365877` measured
[325 seconds / 1,034 runner-seconds](https://github.com/kazuhide/bitovp/actions/runs/44125253939).
It remains a failed sample: two older tests still selected obsolete internal
option values, and typechecking rejected possibly undefined test-array entries.
The next correction selects the visible options, preserves the copied-height
assertion, and declares the fixed pair of controls as tuples.

On `2946643d`, Web completed in
[291 seconds / 997 runner-seconds](https://github.com/kazuhide/bitovp/actions/runs/44126936633/attempts/1)
and [298 seconds / 976 runner-seconds](https://github.com/kazuhide/bitovp/actions/runs/44126936633/attempts/2).
Each recorded 13,063 passes and 110 audited skips. The [merged main CI](https://github.com/kazuhide/bitovp/actions/runs/44129414735)
on `3dcace5f` passed and completed the Web suite in 404 seconds. Its four
shards used 1,249 runner-seconds. Including the 17-second aggregation job, the
total was 1,266 runner-seconds, 15 over the 1,251-second budget. The recorded
elapsed target was 420 seconds.

## Verified native HDR build reuse

HDR FFmpeg previously inherited a completed SDR compilation, discarded it and
compiled again. Both now derive from common pinned source preparation. Installed
GUI and Offline media use the narrow HDR output cache described in
[the FFmpeg build guide](../FFMPEG-BUILD.md). The cache is bound to its exact
source/patch/model/proof/helper inputs and architecture. Every hit validates the
complete file census and checksums and reruns the current HDR proof. Application
images still build from the current checkout or distributed source archive.
The weekly jobs compile from source. Only the SHA-256-verified test video can be reused, independently of both native builds.

For both workflows, require two warm runs of the same source to complete within
600 seconds, with their image builds within 420 seconds. Include restore, fresh
proof, setup, browser/media verification and cleanup in whole-job timing. Keep all
browser cases, no-skip/no-retry checks, submission isolation and restore proofs.

Report the initial cold seed separately: Dockerfile changes also invalidate the
SDR cache, and compilation time must not be hidden as a warm-cache result. Retain
before/after timings and complete coverage evidence in the PR validation record.
Do not claim these targets have been met from source inspection or unit fixtures.

## Installed GUI verification timing

The three baselines restored the same verified SDR and HDR FFmpeg caches.
Times below are seconds, rounded from the installed GUI job and step logs.

| Source | Job | Image build | Build end to 20 browser cases complete | Submission and restore | Two playback journeys |
| --- | ---: | ---: | ---: | ---: | ---: |
| [PR #247, `1a49a646`](https://github.com/kazuhide/bitovp/actions/runs/47464587681) | 826 | 321 | 224 | 9 | 148 |
| [PR #248, `bdbcfb8d`](https://github.com/kazuhide/bitovp/actions/runs/47506609261) | 765 | 301 | 224 | 9 | 118 |
| [main, `6535e0d7`](https://github.com/kazuhide/bitovp/actions/runs/47507762172) | 609 | 192 | 180 | 5 | 112 |

The job builds the Web and Worker images from the current archived source and
checks that the submission fixture's Worker is stopped and its dedicated network
has no external routing. On GitHub-hosted Linux with at least 4 available CPUs and
14 GiB of memory, the submission browser cases, database readback and isolated
restore can run alongside the separate VOD and Live playback journeys. Each uses
its own installations, containers, databases, fixtures and reports, with one
Playwright worker and zero retries. The launcher waits for both before cleanup.
Smaller runners keep the original sequential order.

Use `gh run view --log` to find the cache keys, `Installed GUI image build`,
`Installed GUI verification` and `Installed GUI phase` markers. Compare total job
time and verification time on the same runner class and cache state. Keep the
20-case and 2-journey censuses and the submission and restore receipts in each
successful sample. Image build variation remains part of the whole-job target.

The first complete overlap sample on [`2a596bc1`](https://github.com/kazuhide/bitovp/actions/runs/47525980055)
used both warm FFmpeg caches and took 544 seconds end to end, including the
204-second image build. The submission browser cases and database restore took
178 seconds. Both playback journeys finished during that interval and took
120 seconds. All 20 browser cases, both playback journeys, and the 74-table
restore passed. This records one warm sample for the overlapping implementation.

## Verified official media input

Offline attempt 2 of
[44101341010](https://github.com/kazuhide/bitovp/actions/runs/44101341010/attempts/2)
failed before its image build when the official Blender download returned HTTP
403. Its 41-second failed job is retained as a failed sample and provides no
media coverage or successful warm-run evidence.

Offline CI now caches only the complete original MP4, named and keyed by its
existing SHA-256
`f78f39603e6774907f2faafabf26a667f4a6fc31769ec304a8a8f7c62d280508`,
under `RUNNER_TEMP/bitovp-media-source`. Every hit checks a regular file, the
90-MiB size limit and the pinned byte digest before use. Corrupt entries fail
without replacement. The media runner still performs its existing verification
before and after all unchanged fixtures and proofs.

A cache miss still needs one successful download from the original official
URL. It extracts privately, verifies before atomic publication, verifies any
concurrent winner, and removes only its own partial files. Preparation runs
before native and image builds. There is no alternate origin, redirect, retry
or bypass for HTTP 403. A verified cache hit avoids that origin dependency;
the first successful seed remains an external dependency and must be reported
separately from warm reuse.

## Read continued delivery results

Run `pnpm verify:quality-readout --limit 12` with an authenticated GitHub CLI.
The readout uses the final PR revision's CI run before merge. It reports time to
merge, time to the first runner starting, time to the final feedback, and final
attempt execution time in seconds. Each distribution includes its sample count.
A run or job outside the fetched history is left unmeasured.

Record a confirmed rerun reason, CI-detected product defect or escaped regression
in [quality observations](./quality-observations.json). Each entry needs a
unique ID, date, evidence URL and a short reason. Use `kind: "rerun"` with the
numeric `runId` and `attempt`, `"ci-defect"` with the PR number in `pr`, or
`"escaped-regression"` with its published `release` such as `"v1.4.1"`.
`--events /absolute/path.json` reads an alternative observation ledger.
The bundled observations belong to the bitovp repository. Pass the ledger
for the target repository when using `--repo`. Base
a defect entry on a confirmed product behavior and its reproducer. Unknown
rerun reasons and unmeasured CI samples remain visible.

For a speed change, retain the report for the previous and revised candidates
and confirm the test inventory on both. Compare matching environments and
state whether the FFmpeg cache was warm.
