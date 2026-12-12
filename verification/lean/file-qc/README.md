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
`[startMs, endMs)`.

| Operation | Input contract | Result |
| --- | --- | --- |
| `ignoreRegions` | Finding interval, minimum trigger, media duration, exclusion spec and rule ID | Residual intervals, total and longest run, audit flag and trigger |
| `artifactConstraint` | `ArtifactCheck` with a normalized scalar and optional regex evidence | `pass`, `unmeasuredFail`, `skippedOptional` or a tagged failure |
| `artifactFinding` | Artifact constraint outcome and configured severity | Effective finding severity or `null` for a passing or skipped check |
| `deliverySpec` | `formatVersion`, `planCompliant` and `artifactChecks` | Compliance boolean. Version 1 requires an empty artifact checklist |
| `verdict` | Findings, remediable rule IDs and remediation setting | `PASS`, `PASS_WITH_WARNINGS`, `NEEDS_REMEDIATION` or `FAIL` |
| `publish` | Gate mode, expected target, completed QC report and optional report-bound approval | Publication decision |
| `aggregateSignals` | Media duration, stream inventory and normalized events | Per-stream summaries and decoder evidence |
| `fieldOrder` | Declarations, idet counts and confidence threshold | Three-way mismatch evidence or `null` |
| `loudness` | Audio track, measured summary and bounds | In-range, out-of-range, unmeasured or excluded Dolby E |
| `profile` | Standard profile and direction | Stage checks |
| `referenceDiff` | Output finding and bound, aligned intake evidence | Original and effective severity with the matched report ID |
| `remediation` | Remediation step, expected identity of the stored result and post-QC report | Next allowed attempt and post-QC decision |
| `remediationCapacity` | Retained counters and destination digest, render limit, cancellation, validation presence and optional pre-render capacity wait receipt | Reserved counters for a claim, the next possible render attempt and refunded counters |

For constrained scalars, raw JSON `null` represents absence and the string
`"null"` represents a measured null. Tagged values use the shape
`{"int":{"value":24}}` or `{"rat":{"value":{"num":24000,"den":1001}}}`.
Multiple constraint operators form a conjunction. The adapter supplies regex
evidence for the exact string and pattern it matched.

## Intake and output profiles

| Profile | Intake | Output |
| --- | --- | --- |
| `STANDARD_FULL_GUARD` | Full signal scan | Targeted field-order checks, loudness upon audio changes, perceptual checks by policy |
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

## Integration evidence

The proofs apply to the normalized values the executable receives.
Subsequent PRs connect differential tests to the TypeScript evaluators and
validate the raw FFmpeg and MediaInfo adapters, storage identity resolution,
lease and RLS behavior, and the installed GUI.
