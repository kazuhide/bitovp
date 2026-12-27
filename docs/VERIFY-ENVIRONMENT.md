# Verification capability prerequisites

When running the optional verification tools, preflight reports which resources
and credentials a scenario needs. Availability is checked for each execution;
a saved credential alone does not establish that a scenario can run.

Use the following table to resolve a named missing capability. Verification
can create billable resources; use dedicated inputs/outputs and bounded runs.

| Capability | What satisfies it | Preflight evidence |
|---|---|---|
| S3 | AWS S3 credential and the configured verification buckets | credential decrypt plus applicable list/read probe |
| S3_ROLE_BASED | Dedicated AWS S3 role credential and a separate key-based S3 observer for the configured verification buckets | role configuration, list of both buckets, and read of staged source through the observer |
| AKAMAI | Akamai/Linode Object Storage credential used through GenericS3 | provider kind, endpoint validation, list/read probe |
| AKAMAI_MSL | Akamai-provisioned stream identity (`streamId` and `eventName`); the credential's optional `edgeBaseUrl` is the default edge base for the delivery-edge closure (`--live-msl-edge-base-url` overrides; a value off the delivery-host allowlist is INVALID before spend unless `VERIFY_LIVE_MSL_EDGE_ALLOWED_HOSTS` names it) | decryptable `AKAMAI_MSL` credential with complete provisioning fields |
| LIVE_MEDIA_INGEST | Live Media and Metadata Ingest compatible Origin | receiver acceptance is outside the storage harness; no automatic runnable claim |
| MOQ | Account-enabled Live MoQ, an encrypted `MOQ` relay credential, a relay supporting the configured draft, and subscribe-only access when testing playback | relay/session/catalog/playback acceptance is outside the storage harness; capability remains unevidenced and unsatisfied |
| AKAMAI_NETSTORAGE | NetStorage upload account (host, username, password) | complete provider credential; read-back remains a separate observer limit |
| GCS | GCS HMAC interoperability credential | credential decrypt plus applicable list/read probe |
| GCS_SERVICE_ACCOUNT | GCS service-account JSON credential | provider-specific credential validation and probe |
| AZURE | Azure Blob account/key credential | provider-specific credential validation and probe |
| SFTP | Reachable SFTP host and credential | connection probe; encoder output read-back may still be unavailable |
| GENERIC_ASSETS | Harness-generated generic mezzanine assets | bootstrap confirms every required object identity |
| TYPED_SOURCE_ASSETS | Role-correct subtitle/audio/video source assets | source-role census confirms every plan input can be bound without substitution |
| DOLBY_ASSETS | Dolby Vision/Atmos masters and required sidecars | exact staged object identities and media roles |
| HDR10_ASSET | HDR10 mezzanine | exact staged object identity and media probe |
| KANTAR | Kantar credential and permitted service endpoint | credential validation plus egress preflight |
| ZIXI | Reachable Zixi broadcaster and credential | external source/connectivity probe |
| POIS | Reachable POIS endpoint and credential | HTTPS/allowlist validation plus connectivity probe |
| DRM_CREDENTIAL | CENC/FairPlay key-provider credential matching the scenario | provider type and required secret-field validation |
| NEXGUARD | NexGuard licence credential | provider type and required secret-field validation |
| LIVE_INFRA | Live encoder capacity in the selected account and region | per-run provider preflight; historical capacity is not proof |
| SRT_SOURCE | Reachable external SRT sender for caller mode | external source/connectivity probe |
| PINNED_ENCODER_VERSION | Literal encoder build verified available to the account | provider version lookup or an explicitly registered measured capability |

Credential presence alone is not success. If the applicable probe fails, the
capability remains unsatisfied and the scenario is a named SKIP. If preflight
declares it satisfied and the provider later fails, that is a runtime verdict,
not an environment relabeling.

For a prefix-scoped S3 credential, set `VERIFY_OUTPUT_PREFIX_ROOT` to the
dedicated output directory, for example `team/acceptance`. Smoke and run
look under `team/acceptance/verify/`; each run writes to its own
`<runId>/<scenario>/` directory there. Omit the setting to use the default
`verify/` at the bucket root. Set `VERIFY_SOURCE_OBJECT` to an existing
object in the dedicated input bucket. With a scoped output root, the
verifier checks the source by its exact key. For VOD it looks for typed
assets in the source directory unless `VERIFY_ASSET_PREFIX` is supplied,
and probes a longer source only when `VERIFY_LONG_SOURCE_OBJECT` is set.

## Verify a release's provider workflows

Use `verify run --dry-run` to rehearse plan preparation without submitting
an encoding. A prepared VOD or Live scenario records `SKIP` with a dry-run
reason. Inspect that reason to distinguish a prepared plan from a missing
prerequisite. A plan that produces no expected VOD outputs is `INVALID`.
Only a real run can produce delivery evidence.

Choose the required scenarios from the release scope before running the verifier.
Use their exact names in a single `--only` list. For example, to require the
role-backed HLS workflow in a release candidate with that credential configured:

```sh
pnpm --filter @bitovp/worker verify run --release \
  --only fixed-bitrate-hls-on-aws-role --max-submits 1
```

For the two RTMP Live tiers, select `--only live-rtmp-hd,live-rtmp-simple --max-submits 2`.
The HD fixture sets 30 fps on all three H.264 renditions and publishes two named
stereo AAC renditions in one HLS audio group on S3. The Custom fixture inherits
the input frame rate and publishes HLS and DASH. Both scenarios use the run's
configured feeder and shutdown budget.

The Live verifier requests `PRIVATE` for AWS S3 media and manifests. Use
`--live-public-read` only for intentional public playback with non-sensitive
test media. This flag also approves public S3 mirrors in the selected plan.
The verifier binds the [mirror acknowledgement](LIVE-MIRROR-ACCESS.md) to the
final rewritten destinations and the actor and organization from its v1
reservation. Without that identity, a public mirror run stops before creation.
An explicit PRIVATE mirror stays private even with the flag.

On S3, Live-to-VOD requests public access only if all recorded
Live manifests for the same output and format explicitly requested it.
Otherwise it requests `PRIVATE`. Check stored object ACLs separately.

A Live delivery mirror can restrict its AWS S3 copy by setting
`deliveryMirrors[].acl` to `PRIVATE`. No mirror override can grant public
access. The verifier sets this restriction by default even when the primary
uses a different storage provider. The private default does not propagate
to mirrors without ACL support. Explicit public delivery settings for
other providers remain unchanged. For recordings started before the
upgrade, lookup uses the original request, even if it omitted the ACL.

### Live execution and recovery

The runner uses one native S3 test bucket. It rejects mirror plans that map
two destinations to the same bucket after rewriting. A single stored object
cannot establish two independent deliveries. Choose a supported scenario
with separate storage destinations.

Deploy the web and worker services with the same Live verification protocol.
The runner confirms its tenant and scenario reservation with
`GET /api/live-channels/verification/v1?verificationId=<intent-id>` before
creating the channel. Its versioned POST creates the channel, requests a file
input or recording, or stops an owned resource. Channel creation already
schedules the first airing. A 404 during rollout blocks verification. Restore
the matching web service before recovery. Never retry these writes through
the ordinary operator routes.

Use the scenario's `liveCleanup.execution` in the report or the matching
`resourceIntents[].events` in an incomplete run. `LIVE_BOUND` identifies the
original channel, airing, encoding and stop generation. `LIVE_PREPARED` gives
the request ID and body digest. `LIVE_ACCEPTED` adds the issued feeder or
recording attempt ID. To inspect a missing reply, add
`&requestId=<original-request-id>` to the GET above. Compare the returned
target and request digest with the ledger. A missing ID or unreadable
receipt leaves cleanup unresolved. Keep the intent open and investigate the
original queue and provider state without issuing a second request.

The feeder ID is reserved before the queue acknowledges the start. For a
lost reply, require `dispatch` to be `QUEUED` or `CLAIMED` on the matching
receipt. A database ID alone cannot confirm delivery. If the feeder was
stopped before the first claim, the snapshot can show `stoppedBeforeClaim`.
This can establish cleanup only when the queue is drained and the recorded
session and airing match. It supplies no evidence of playback. A process
that started still requires a recorded `processGoneAt`.

A recording must finish on its original airing and attempt. Cleanup checks
all feeder pages against the same list generation and count, including a
closing read. Every accepted feeder must be present, stopped, proven gone
and free of queued work. An unknown observation or conflicting identity
blocks approval. Recovery reads the original ledger. Historical reports
without this proof cannot supply a reusable Live PASS.

For a single pass, add `--live-feed-seconds 45 --live-feed-once` to the selected
Live run. Stage a longer `VERIFY_SOURCE_OBJECT` (for example, 90 seconds of
H.264 video and stereo AAC with known start times, complete packets and no
partial edits). The Feeder copies compatible streams once and stops when
the verifier stops it or the file ends. It does not restart on EOF or fall
back to transcoding. The default remains `LOOP`. Both modes require the
product's Feeder feature to be enabled. The report's `liveFeed.status` of
`ACCEPTED` confirms only the API request. Check the delivery verdict separately.

For `ONCE`, choose an input supported by the built-in Feeder and a live
muxing with a readable S3 or generic S3 origin. An Akamai MSL mirror is
supported. Rehearsal and paid runs check the source, input and origin before
spending a submission or creating a channel. SRT caller inputs and direct
MSL-only destinations do not qualify.

The feed window starts before submitting the Feeder request and includes
download and packet inspection. The verifier initiates teardown at the
deadline even when the request or a storage read is pending. If the response
has no session ID, teardown checks the original request ledger and stops
only bound resources. `liveFeed.fedSeconds` measures
playback from the first push to the observed stop or verified EOF. A stop
delay of up to five seconds counts toward playback.

The second media observation starts at least ten seconds after the first
completes. Both reads must finish by the proven playback end, even if the
EOF notification arrives later. The final source digest, location, size and
object version must match the first confirmed playback observation. An incomplete observation, a late or
unconfirmed stop, or missing source or media evidence makes the run INVALID
and skips Live-to-VOD. The verifier checks the channel and airing identities
before attributing an error. A confirmed ERROR during provisioning or the
final read before Feeder creation is a `live:running` failure.

The release verifier requires a named HMAC key, a known verifier revision, and
matching source and database migration identities. It records a release
acceptance verdict inside the sealed report. Each required scenario must have
a fresh PASS, a retained plan and result, and terminal, cleaned resource records.
A missing outcome or a SKIP or WARN for a required scenario blocks acceptance.
For protected VOD outputs, the declared DRM checks must also be observed.
Unselected scenarios and unrelated optional checks can still appear as SKIP.

The producer can recheck an unresolved encoding during its own teardown.
The report masks the claim owner and binds the original producer identifier
with `ownerSha256`. Readback checks the raw owner, generation and released
lease before comparing the same masked record. A restart recovery cannot
qualify. If a previous report has a masked claim without a digest, keep the
original evidence and obtain a new verification run for release.

The final database write saves the report with its validated fingerprint and
account identity. Recovery can read those values from the sealed record after
a failed progress write.

Use the regular verification command for dry runs or for resuming earlier
evidence. The release command requires fresh observations. A sealed record can
also contain a blocked verdict and be useful for investigation and auditing.
Check the verdict and the command's exit status before treating the selected
workflows as accepted.

### Publish a change to an external workflow

Record the approved scope in a private JSON file before spending on the
candidate. Include the GitHub `repository` (owner/repo), intended `tag`, full
candidate `revision`, root verification installation `origin`, and scope's
`organizationId`. Set `runtimeKind` to `compose` or `systemd` and record
`webDigest` and `workerDigest` from the prepared candidate. Include the
map of affected feature `flags` to booleans and the ordered
`requiredScenarios`. Record the exact `assets` as a list of objects with
`name` and `digest` (`sha256:` plus the SHA-256 of the archive or checksum
file). Use the dedicated verification installation and its own credentials
and output prefix.

Use the [deployment observer](./OPERATIONS.md#post-deployment-smoke) on the
running candidate before verification. Choose the same flag names as the approved
scope. The observer can collect identity on an empty installation. Run the
approved scenarios in one verifier run and retain its run ID.

```sh
pnpm --filter @bitovp/worker verify run --release \
  --release-scope /private/scope.json --release-runtime /private/candidate-before.json \
  --only fixed-bitrate-hls-on-aws-role --max-submits 1
```

Once it finishes, run `observe-release` from the candidate checkout on the
verification host using the same database, seal keyring and report directory.
Supply the deployment observer's private configuration. The command first reads
and validates the committed provider report, then probes the running
installation. It signs the later observation with the run ID and exact report
digest. Run `release-gate` to check that proof before enabling the affected
workflow. For a GitHub release, create the candidate tag and protect it from updates and
deletion with an active tag ruleset without bypass actors. The rule can match
the exact tag or `refs/tags/v*` and must include the update and deletion rules
without exclusions. Prepare a draft pinned to the full candidate commit and
attach the archives and checksums from the approved scope. Use
`release-draft-gate` to check the tag, draft assets, runtime proof and GitHub
checks together.

```sh
pnpm --filter @bitovp/worker verify observe-release \
  --scope /private/scope.json --run-id RUN_ID \
  --smoke-config /private/deployment.json --output /private/candidate-after.json
pnpm --filter @bitovp/worker verify release-gate \
  --scope /private/scope.json --run-id RUN_ID --observed-after /private/candidate-after.json
pnpm --filter @bitovp/worker verify release-draft-gate \
  --scope /private/scope.json --run-id RUN_ID --observed-after /private/candidate-after.json
```

The before observation and approved scope digest are included in the signed and persisted report.
The verifier checks the organization and settings through the API session that
will submit the jobs. The gate
checks its stored report and scenario file digests and matches the later
observation against the approved scope and the running application digests.
Collect each observation within 15 minutes of its use. Keep the installation
on the candidate and retain its feature settings for the run. The draft gate is
read-only and reports the observed draft ID. GitHub's
[release immutability](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases)
takes effect after publication when enabled. Keep draft uploads, deletions,
verification and publication under one authorized writer when publishing.
Keep the normal source, artifact, and upgrade checks in the
[release process](./verification/completion-contract.md#accept-a-change-against-user-outcomes).

For role-based S3 verification, set `VERIFY_S3_ROLE_BASED_LABEL` to the exact
label of a dedicated `verify-` AWS S3 role credential. `VERIFY_S3_LABEL` selects
the key-based observer. The role must trust the Bitmovin organization running
the encode and allow access to `VERIFY_S3_INPUT_BUCKET` and
`VERIFY_S3_OUTPUT_BUCKET`. The encoding run confirms the role's IAM access.

Use `verify run --only fixed-bitrate-hls-on-aws-role --dry-run` to check
whether the role-backed H.264 HLS scenario is ready. Corpus execution uses the
observer to identify the staged source before submission. A prior PASS with
no source identity makes `--resume-from` incomplete.
For an existing job, use
`verify job <jobId>` with the same labels and buckets. It reads the saved
job's output through the observer when the saved role credential and bucket
match the configuration. An existing-job check reads the saved source path
when available.
Role-backed delivery mirrors remain a named SKIP and prevent a successful
verification outcome until each mirror can be checked independently.

For Watch Folder jobs, select the latest `FINISHED` encoding. A running or
canceled attempt may share a prefix with another job. `verify job` checks
the linked output owner before and after reading storage. An unfinished job
or a change of owner yields `hygiene:watch-output` with an `INVALID` result.
A finished job without its upload receipt permits only output checks.

For HEVC/HDR10+ verification, stage the declared HDR10 video and its matching
metadata JSON. The harness checks both `HDR10_ASSET` and
`TYPED_SOURCE_ASSETS` and cannot substitute its generic video for the pair.
