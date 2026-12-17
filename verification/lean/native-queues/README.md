# Native queue verification

From this directory, run `lake build` and `python3 -B test_agreement.py`.
The reference model identifies a worker by its consumer key and queue
name. It requires the complete set in the service journal and the complete
name set in Redis. Both releases must be covered during drain. Lean proves
that readiness requires every binding, that scanner selection is symmetric
under rollback, and that selecting the legacy scanner excludes inbox releases.

The differential test uses the checked-in TypeScript declaration, mutated
bindings, simulated journal entries and Redis clients, and fixture scanner
bytes. It compares the production Python decisions with the Lean executable.

The `sweeps` mode proves that accepting a cooldown requires a recognized
tenant key, the exact string `idle` and a positive integer PTTL within the
sweep's limit. The usage retry limit is one millisecond below six hours.
The Python test invokes Node.js to compare `isIdleSweep` against Lean and
explicit expectations for all seven names, UUID variants, malformed keys,
active owners and TTL boundaries. A Redis transaction fixture models the
five-byte read that distinguishes `idle` from a longer string.

The `counters` mode models passive webhook outcome hashes. Lean proves that
an accepted hash has a canonical tenant key for the current or previous
two UTC hour buckets, a PTTL of 1–7,200,000 ms and only canonical positive
signed 64-bit counts. A hash containing an unrecognized field fails because
the number of populated fields from the seven known names must equal HLEN.
The test compares Lean, `isPassiveWebhookCounter` and explicit expectations
across all 128 field masks, HLEN values 0–8, seeded counts, malformed keys
and rows, and time boundaries. It assumes the scanner supplies a single
consistent snapshot in the expected field order.

It does not certify the host's installed scanners, database, or outstanding
work. Follow the [native deployment procedure](../../../deploy/main/README.md)
for host qualification.
