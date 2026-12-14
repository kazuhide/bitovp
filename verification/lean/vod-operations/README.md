# VOD operations verifier

Build with `lake build`. The executable reads one JSON request per invocation from standard input and emits one JSON projection. Requests carry a positive UTC time range in integer milliseconds, the selected target in seconds, organization visibility, and the fixture's stored VOD and File QC facts. Percentiles are exact hundredths of a millisecond. The projection includes success and QC coverage counts and returns a null target observation for an unsupported selection. Billable minutes sum the five stored encoding buckets in exact decimal arithmetic. Signed corrections contribute to the sum and can cancel exactly. An all-zero vector requires well-formed recorded class entries that cancel within each represented resolution. Missing observations and withheld tenant projections stay null.

From the repository root, run the checker against the dashboard queries and database fixtures.

```sh
BITOVP_VOD_OPERATIONS_CHECK="$PWD/verification/lean/vod-operations/.lake/build/bin/bitovp-vod-operations-check" \
  bash deploy/observability/tests/with-broadcast-summary.sh --vod \
  python3 -B deploy/observability/tests/test_vod_grafana.py
```

The fixture compares PostgreSQL results with Lean across time boundaries, fractional turnaround, the exact test-label partition for VOD and linked checks, including unlabelled standalone checks, an empty cohort, an invalid target, exact fractional priority and billing evidence including cancellation within one resolution. The authenticated Grafana probe executes all provisioned VOD targets. PostgreSQL scope and Live and archive compatibility are exercised by `deploy/observability/sql/test.sh`.
