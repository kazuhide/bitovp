# Verification foundation contract

The foundation must preserve defect detection while shortening the normal
development loop. Its unit of completion is the connected workflow: classify a
change, run the relevant contracts, disclose untested boundaries, prove that
critical guards remain detectable, and require complete integration evidence
before merging. A faster command or another passing test alone is insufficient.

## Changes select checks

`pnpm verify:change plan --base <revision>` derives the changed paths from an
explicit local ancestor. Committed, staged, unstaged, deleted and untracked files
all participate. All matching domain rules contribute checks; shared code,
dependencies, configuration, harness changes and unclassified source changes
select the full fixed profile set. An unknown path stays visibly unclassified.
Only explicitly recognized documentation-only changes or an empty change can be
reported as not requiring these fast contracts.

`pnpm verify:change run --base <revision> --output <new-external-directory>`
uses the existing feature runner with at most two concurrent profiles, each with
two Vitest workers. It retains a private, sanitized receipt with the source and
policy identities, selected profiles, actual reports and pending integration
checks. Missing, failed or skipped cases, changed source/policy, an incomplete
receipt, or failed cleanup cannot become a successful fast-check result.

Fast-check success never sets `deliveryReady` to true. The command neither
launches providers nor treats a path-filtered workflow as if it had run. See
[the change workflow](./change-workflow.md) for the exact classifications and
receipt schema.

## Critical paths have explicit evidence layers

The registry pins the number of executed cases per profile. Each suite must retain
meaningful behavior assertions.

| Path | Fast contracts | Integration evidence still required |
|---|---|---|
| Authentication and tenant isolation | Role refusal and tenant-context propagation, 116 cases | Actual middleware/session boundaries and PostgreSQL runtime-role/RLS isolation |
| VOD/Live submission | Request identity, duplicate/conflicting submission, authorization, 174 cases | Installed authenticated screen → actual API → saved-plan readback; real DB concurrent insertion |
| VOD timeline | Independent audio/video edits, snapping and output preservation, 55 cases | Installed configuration flows; real preparation/preview lifetime and media fixtures |
| VOD authoring | File and adaptive packaging compilation, plan copy and draft restoration | Bilingual browser reload of both draft flows; actual encoded output |
| Live lifecycle | Stale owner/lease rejection, cancellation wakeup and retained terminal evidence, 52 cases | Registered PostgreSQL, Redis and lifecycle integration cases |
| Live authoring | Mixed muxing lengths, manifest identity, compiled audio-group references, and draft fuzzing | Executable Lean agreement across HLS and DASH and bilingual browser reload |
| Library render recovery | Material identity, tenant/lease checks, interrupted adoption and recovery, 23 cases | Real database and storage/media fixtures |
| QC allocation | Resource budgets, reservations and command construction, 269 cases | Native media and host-specific capacity qualification |
| QC measurement validity | HDR compatibility and synthetic alignment, 39 cases | Actual media/scorer evidence and browser grouping/playback |
| QC report comparison | SDR/PQ/HLG grouping, empty reports, and missing versus zero frame scores | Installed comparison playback; media alignment and scoring with real sources |
| QC runtime safety | Admission, cancellation/deadline ordering and process ownership, 44 cases | Real PostgreSQL cancellation race and installed cancellation readback |

The full Web inventory, audited gated skips, PostgreSQL, Redis, real-media checks,
native proofs, installed GUI and database upgrade/restore remain required in
their existing lanes. Fast contracts do not replace these checks or imply every
possible action in a domain has been exercised.

## Accept a change against user outcomes

For a change to user behavior, record the affected workflow, the final outcome
the user should observe, and the check that reaches it. Record the required
failure behavior for asynchronous and paid operations. The acceptance review
checks these outcomes through the installed application or its normal entry
point and records the candidate revision, enabled features, and results. The
implementation review checks the code and the assertions that support the claim.

| Workflow | Outcome to verify before making the corresponding claim |
|---|---|
| Authentication, tenancy and storage | An authorized user can open the intended resource. Switching organizations removes access to the previous organization's media. Changes to a real storage integration require an object read using that integration. |
| VOD | The submitted job reaches a terminal state and the expected renditions and media can be read and decoded. Validate the selected output when packaging or delivery changes. |
| Live | The expected input reaches the player, playback advances, and stopping the run produces a reconciled terminal status. Test the actual delivery path when its protocol or provider changes. |
| QC | The requested measurement is retained with its reference and timebase. The report opens after reload and can seek to the measured frames. Verify the execution backend when scoring behavior changes. |
| Library and clip editing | The selected input and edit produce the expected asset. The result opens and plays after reload. An external clipping provider requires its own terminal status and output readback. |
| Upgrade and restore | A candidate can reopen the prior release's data and drafts after upgrade. A restore preserves the expected data and its access policy. |

Use the installed GUI and offline media lanes for ordinary PRs. A change that
exposes or alters an external service workflow also needs a run through that
service before release or activation. Record the observed Web and Worker build
identities and relevant feature flags for that run. A blocked or skipped
required observation keeps that workflow's release decision pending. Keep the
test account and media isolated and give the run a submission budget.

The installed checks confirm that the authenticated VOD and Live forms save
the submitted plan. A delivery claim additionally requires an observed media
result from the intended runtime. See [runtime boundaries](./runtime-boundaries.md)
for the provider and process checks and [verification capabilities](../VERIFY-ENVIRONMENT.md)
for the provider verifier. Local release gates report `LOCAL_GATES_PASSED`
for the exact source candidate. The
[external workflow release gate](../VERIFY-ENVIRONMENT.md#publish-a-change-to-an-external-workflow)
checks the sealed required outcomes against the observed installed candidate
before activation or draft release promotion.

## Detection is itself a required CI contract

`pnpm check` runs Biome and actionlint against every workflow. The mandatory
source checks job installs checksum-pinned actionlint 1.7.12 before this check. It
validates workflow syntax, expressions and available contexts. ShellCheck is
mandatory. The runner checks composite action scripts directly. On macOS it
also checks workflow shell steps directly to avoid an actionlint pipe stall
with long scripts. Linux CI uses actionlint's ShellCheck integration.
An invalid job-level `runner` context found during initial integration is retained
as the reason to require this semantic check before pushing future candidates.

The required `quality` status checks the results of `quality-checks` and
`semantic-controls` after both parallel jobs finish. Every prerequisite must
report success. The workflow contract test exercises the result combinations,
including missing, failed, skipped and cancelled prerequisites.

The `semantic-controls` job applies eight fixed faults in its own clean hosted
checkout. Every control runs the identical complete selected test files in
three phases: original source, one precisely anchored mutation, and byte-for-byte
restored source. The expected case names, counts and behavioral failures are
fixed in the registry. A missing case, skip, setup error, timeout, unrelated
assertion, surviving mutant or failed restoration fails the job.

| Protection | Deliberate fault | Required observation |
|---|---|---|
| Tenant dispatch ownership | Omit the ownership check before dispatch | Foreign organization/resource identities fail the intended refusal assertions |
| Non-idempotent start | Allow transport retries for START | The same synthetic start request is sent more than once and the single-send assertions fail |
| HDR measurement context | Classify every imported result using the first result | The expected per-result HDR group is missing |
| Child process lifetime | Resolve on abort before the child closes | The lifetime/retention assertions observe premature completion |
| Provider release acceptance | Restore the prior CLI exit behavior that accepted skipped or missing outcomes | The same CLI cases fail the assertions for missing, skipped, incomplete or mismatched required evidence |
| Fatal File QC findings | Apply review dispositions to fatal findings before checking their severity | A waived fatal finding still blocks publication with a valid report override |
| Required DeliverySpec measurements | Treat all unresolved constraint paths as optional | The required missing value fails its constraint and the artifact cannot pass delivery evaluation |
| File QC publication cancellation | Ignore an accepted cancel when authorizing delivery | A completed output report with valid evidence remains blocked after cancellation wins |

The separate mandatory PostgreSQL control removes only the LOCAL QC update's
status predicate. A second connection commits completion after the route's
original read; the mutant overwrites `FINISHED` with `ERROR` and must fail that
specific assertion. The normal full PostgreSQL suite must pass independently.
No control starts a paid provider or performs real media processing. Raw reports
stay private until cleanup; durable summaries contain digests, counts and timing.

These controls prove specific detection capabilities. They are not naturally
discovered product bugs, a general mutation score, or permission to weaken tests
until a mutant has the desired result. When behavior intentionally changes,
review the invariant, test and fixed control together.

## Installed behavior and generated sequences

Installed Bombadil exercises the real VOD wizard's edits, selection, add/copy,
removal and step navigation. An independent model of visible values is checked
against both the screen and serialized plan. Each action class must be reached.
A deliberate action-routing fault must violate the intended property and replay;
the separate historical rendition defect remains a component-level control.

The browser uses one owned, prepared target. Authentication stays private,
mutations and external communication are blocked, and independent tripwires
verify interception. Target identity, action/transition coverage and complete
raw violation sets are acceptance requirements. A trace is not successful merely
because it lacks a violation notification: retained observations must satisfy
the same predicates as the component's actual properties.

Before image builds, the installed launcher must qualify the same private
fixture-directory layout and owned CDP connection used by the browser suite.
Linux qualification includes Chromium's singleton-socket path limit; the
launcher keeps temporary sockets within the existing owned fixture. Passing
this startup check does not qualify the application flows that follow it.

Wizard layout verification measures the form after a preview or sidebar resize
and exercises the controls produced by state changes in English and Japanese.
Keep related controls together, preserve reading order, and use one line for
the heading and actions when their preferred widths fit. When space is limited,
move the action line below the heading. Split the secondary action and primary
group across lines only when those groups cannot fit together. A Per-Title
simulator and Add video share a vertical center when they fit. Measure the
actual widths in the browser, cross both wrap thresholds, and assert containment,
unclipped controls, and hit testing. Check the file toolbar at 320 px with 150%
text sizing so the output and navigation actions wrap and remain clickable.
The row placement proof in Lean uses the scaled gaps. Encoding resource proofs
compare it with the browser test's policy.
The installed check covers the corresponding VOD and Live collection toolbars
and retains the Japanese Standard, Per-Title and mobile file screenshots.

The installed QC case uses an inert, synthetic LOCAL report with the Worker
stopped. It exercises authenticated cancellation, actual API/database readback,
reload, repeat cancellation and retained partial results; an unauthenticated
request must be refused. Accepted cancellation is not evidence of real process
termination. Owned rows, temporary feature configuration, browsers and child
processes must be restored or removed on success and failure.

The installed File QC case seeds a tenant-scoped report with a JPEG from
synthetic media. It checks the profile list, report and thumbnail after reload,
JSON and PDF downloads, notices in both languages, and a reasoned review with
audit readback. It also checks that unsigned report and thumbnail requests
are refused. The administrator queues a remediation from the report, and a
separate viewer can open its synthetic verification link and receives a refusal
when submitting a remediation. The stopped Worker scopes the result to installed
Web behavior and persisted evidence.

See [the Bombadil evaluation](./bombadil-evaluation.md) for scope, retained
artifacts and the distinction between component and installed evidence.

## Speed and truthful completion

Measure each final profile against direct execution in three alternating pairs
on the same clean revision. The local acceptance budget is a median of at most
ten seconds per profile and at most one second of added median harness overhead.
The change runner has a bounded aggregate deadline and cleans up children before
returning. Expensive checks run in parallel hosted CI lanes; no test is silently
removed to meet a time budget. Integration wall time and runner time are reported
separately from local feedback latency.

Natural findings must retain their reproducer and regression. This work found
trace filtering that hid unrelated violations, symbolic-link entry points that
exited without validating, and detached browser-tool children that escaped the
wrapper's process group. These differ from the deliberate controls above and the
historical product regressions documented in
[quality effectiveness](./quality-effectiveness.md).

Dependency findings remain visible. The supported glob grammar and rejected
custom Next image patterns are explicit compatibility restrictions, not an
upstream security fix; see [the dependency contract](./picomatch-mitigation.md).

Completion requires the integrated candidate's test/build output, two independent
reviews of the final source identity, all required CI, and equality between the
reviewed tree and the actual merged main tree. The foundation's integration
history and receipts are linked from [PR #155](https://github.com/kazuhide/bitovp/pull/155).
Production deployment, provider behavior outside the fixtures and video-quality
measurements remain separate tasks. Finite tests cannot establish that all unknown
defects are absent.
