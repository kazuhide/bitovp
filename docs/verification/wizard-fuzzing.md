# Coverage-guided wizard fuzzing

The campaign exercises four production read paths in a local Node process.
It reopens VOD and Live drafts through the wizard reader and restore helpers,
and evaluates imported VOD and Live plans through the same parser, validator,
and compiler the editors use. Seeds use synthetic configurations and in-memory
storage. Credentials and media files are unnecessary.

The draft checks assert slot isolation, expiry, stable timestamps and title
restoration. They also detect malformed muxing durations and conditions that
would enter a restored draft. The plan checks assert preservation of the raw
document, diagnostics for invalid input, no operations when validation blocks,
and an ordered operation list with unique steps and resolved references.

The harness enables V8 detailed coverage before loading the reader modules.
It takes a snapshot after each input and retains cases that increase covered
offsets in the application files listed in `summary.json`. V8 compresses
ranges with the same counters, so the harness overlays nested ranges before
testing for an increase. Mutations start preferentially from retained inputs
while continuing to sample the original seeds. Offset totals are useful
within one Node version and checkout. A branch coverage percentage would
need a separately defined denominator.
[V8 precise coverage](https://v8.dev/blog/javascript-code-coverage)

## Run and reproduce

Use Node 24 or newer and the pinned pnpm version. Start a short campaign or run
the coverage and regression controls from the repository root.

```sh
pnpm test:wizard-fuzz
pnpm verify:wizard-fuzz --seed 20261203 --runs 4096 \
  --duration-ms 45000 --output /absolute/path/to/new-evidence
```

The report records the Node and V8 versions, seed, elapsed time, and counts
for mutation attempts, unique inputs evaluated, coverage-guided parents, and
new corpus entries by target. Campaigns run on relevant pull requests and on
a daily schedule. The scheduled workflow can also be launched manually.
Scheduled and manual `main` runs reuse the newest available corpus from a
successful earlier scheduled or manual run of this workflow on the same
repository's `main`. Pull requests use the built-in seeds and the short budget.
Discovery uses the current run's original creation time, including on a
rerun. It requires a lower run number, a successful run whose last update
precedes that cutoff, and an artifact from that attempt created before the
cutoff.
If a previous corpus is absent or has expired, a main run starts with the
built-in seeds. The report records how many inputs were imported.

A failing case exits with a nonzero status and writes `failure.json` with the
smallest input found within the reduction budget. Reduction preserves the same
failed assertion or exception. Replaying a case uses the current checkout and
exits nonzero if an invariant still fails. Each retained input can also be
replayed directly or used as a seed in a new campaign.

```sh
pnpm verify:wizard-fuzz --replay /absolute/path/to/evidence/failure.json
pnpm verify:wizard-fuzz --corpus /absolute/path/to/evidence/corpus \
  --seed 20261204 --output /absolute/path/to/next-evidence
```

After a fix, keep the minimized artifact in
`apps/web/scripts/wizard-fuzz/regressions.json` with a case name and run the
controls again. The fixed cases require the VOD and Live drafts to reopen
with the authored video and audio rows intact and the invalid override
omitted. The Live case also checks the channel's inherited duration.

The campaign has limits for input size, corpus size, mutation attempts, and time.
It checks the deadline between inputs, and CI also limits the process step.
Confirming browser behavior, media decodability, and provider execution
requires the respective integration checks.
