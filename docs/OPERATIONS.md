# Operations

Use [Installation](./user-guide/INSTALLATION.md) for a new deployment.

For an existing native Linux production host, see [on-demand updates from main](../deploy/main/README.md).

## Live handoff and measured preview upgrade

Pause new Live, inspection and verification requests. Drain in-flight work, record
outstanding inspection and capture IDs, and back up the database before applying
`20261227020000_inspection_handoff`. It changes a check constraint and adds
indexes. Schedule a maintenance window for the migration on native hosts.
Replace Web and Workers together and restart pending-delivery reconciliation.
Review old pending work separately. Historical records without handoff evidence
are outside automatic recovery. Reinspect older Slate inputs before registering
them and resolve any pending mirror access choices before saving a Live plan.

Install the preview guard **before** replacing Web. Keep the gateway configuration
independent of application rollback. The LAN and AWS evaluation gateways include
the guard. On other ingress paths apply the equivalent of the following nginx
rules to every Web origin, disable caching of reports and previews and purge any
cached responses. Prevent direct access to older origins.

```nginx
# http
map "$uri:$arg_metric" $retired_vmaf_preview {
    default 0;
    ~^/api/vmaf-jobs/[^/]+/preview/?:(banding|vmaf2)$ 0;
    ~^/api/vmaf-jobs/[^/]+/preview/?: 1;
}
# server
if ($retired_vmaf_preview) { return 204; }
```

Test a saved unversioned preview URL with GET and with `Range: bytes=0-15`
before reopening and after any rollback. Require zero response bytes for both.
The gateway returns 204 and current Web returns 410 directly. Confirm an
authorized CAMBI preview with `metric=banding` still plays. Reload old tabs.
Previously downloaded bytes cannot be revoked. If the gateway cannot stay
in place, keep traffic closed during rollback.

To suspend paired playback and scoring comparisons set
`BITOVP_DISABLE_VMAF_COMPARISON=1` on Web. To stop all VMAF previews
also set `BITOVP_DISABLE_VMAF_PREVIEW=1` and restart Web. These switches
do not remove stored results or affect CAMBI playback. Older Web builds
do not honor them. Keep new Live requests closed on downgrade until
schema, receipts and outstanding external requests have been reconciled.

## Upgrades

For Live channels, follow the [mirror access rollout and rollback steps](./LIVE-MIRROR-ACCESS.md) before replacing the web service.

For an existing database, read [Database upgrades](./DATABASE-UPGRADES.md) before
applying pending migrations. Some older schemas require a writer pause, data
checks, or explicit backfill decisions. Fresh installations apply all migrations
automatically and do not require those manual repairs.

1. Record the current application/image revisions and active billable resources.
2. Back up the database and private environment files, including `MASTER_KEY`.
   Verify a restore in an isolated database before relying on the backup.
3. Stop admission of new work and stop the old web/worker services together.
4. Keep administrative database credentials in `.env.migrate` and restricted
   runtime URLs in `.env`. From freshly extracted source, run
   `pnpm install --frozen-lockfile` and `pnpm --filter @bitovp/db build` before
   these host-side database commands. For an existing installation that still has
   a single administrative URL, use `pnpm --filter @bitovp/db db:runtime:import-admin`
   before `db:runtime:prepare`; preserve encryption and authentication values.
5. Pull the chosen PostgreSQL/Redis image pins, build the chosen commit with fresh
   base and package layers, apply migrations, and replace web and worker together.
6. Check migration exit status and worker queues. Run the
   [post-deployment smoke](#post-deployment-smoke) against the running
   candidate before accepting new work.

Plan a coordinated native schema and Web/Worker upgrade for the File QC
Q1-1, Q1-3 and structural acquisition migrations. Pre-applying the database
changes while the older release is running still leaves the native updater at
`WAIT_DEPLOY`. Q4's single-column migration is eligible for automatic
application once the running release and database match Q1-3. See the
[File QC upgrade and rollback steps](./DATABASE-UPGRADES.md#upgrade-file-qc-on-native-linux).

Web startup resolves the native Prisma query engine from the deployed
`packages/db/generated/client` directory before launching Next.js. Run the
database client build for the deployment host; a missing engine stops startup.
When packaging multiple platform engines, set `PRISMA_QUERY_ENGINE_LIBRARY` to
the correct deployed library. Remove or update any older release-specific
override when changing the release path. This uses Prisma 6's
[documented engine override](https://docs.prisma.io/docs/orm/v6/reference/environment-variables-reference#prisma_query_engine_library).

`/api/health` checks SDK resolution, the identity database and the shared
Web rate limiter. It runs the sign-in debit script on two reserved one-second
Redis keys. These keys never consume a user's sign-in budget. A failed
check returns HTTP 503 with `rateLimit: "unavailable"`. Check Redis reachability
and the Web process's command and key permissions before reopening admission.
A database or native-engine failure returns HTTP 503 with
`database: "unavailable"`; it does not return database connection details.
Also verify that an unauthenticated request to `/library` redirects to `/login`
and that an authenticated user can open the Library. A running Node process
alone does not establish readiness.

After the backup and drain steps, prepare the selected images with:

```bash
docker compose pull postgres redis
docker compose build --pull --no-cache migrate worker web
```

Pulling images does not replace running data services. Recreate PostgreSQL/Redis
during the maintenance window after checking their upgrade notes and preserving
their volumes. Record the selected versions and image digests. The Node and data
service pins must be updated for later security releases; `--no-cache` refreshes
the available OS packages within the selected base. It also compiles the worker
image's FFmpeg again, which takes several minutes.

Never run web or worker with a PostgreSQL superuser or BYPASSRLS role. An image
rollback may be incompatible with an already-applied migration. Preserve the
new worker while it owns pending cleanup or cancellation work.

### Recover unclaimed inspections and live VMAF captures

Apply `20261227020000_inspection_handoff` and upgrade Web and both worker
roles together. Refresh open Slate forms. The new forms carry the inspection
ID through polling, registration and any queued conversion. Slate files need
a readable object version ID or generation. An old form without an ID must
recheck a file if it has an earlier receipt, even after inspection pruning.

A `202 QUEUE_ACK_UNCONFIRMED` means the queue may have accepted the request.
Follow the original inspection or QC report ID. Never resubmit a pending
capture. Allow workers to run in the default observe mode first. Check the
`[inspection] pending delivery` logs by organization and queue for oldest
age in milliseconds, missing jobs, unavailable lookups and claim races.
Verify both Web and the consuming worker use the same Redis endpoint and
queue, and confirm an ordinary request is claimed once before enabling writes.

Set `BITOVP_INSPECTION_RECOVERY=enforce` on the consuming workers and restart
them to enable recovery. Each minute the owner checks at most 100 pending
rows per organization older than 120 seconds. Only new deliveries missing or
terminal on two checks at least 30 seconds apart may become
`QUEUE_DELIVERY_FAILED`. Waiting, active, delayed, unavailable or foreign jobs
break the sequence. Only an operator can request another inspection or capture.
Automatic VOD measurements use their existing recovery path.

To stop recovery writes, unset the variable on all consuming workers and
restart them. Keep the schema, Web and inspection receipts in place so clients
can keep reading by ID. Check Redis connectivity and ownership before
re-enabling writes.

### Measuring a live broadcast

Drain pending Live captures before updating Web, feeders and measuring
workers together. Start a new verified looping feed after the upgrade.
Old pushes lack the acquisition and ingest evidence needed for new captures. An older pending request without a reference receipt cannot be
safely reconstructed. Check its terminal status before starting a fresh
capture. Keep the original source version available during processing.
If the channel switches feeds within an airing, the measurement may need
to wait for a new airing with an unambiguous source.

Use storage credentials that allow listing, reading metadata and reading
the selected versions of initialization files, segments and manifests.
Use storage that supports conditional or versioned reads. A listing time
only shows when a write completed. Provide a program clock in the selected
HLS epoch with `EXT-X-PROGRAM-DATE-TIME`, or a dynamic DASH manifest
with a verifiable availability start, Period and media timeline. Keep
encoder and service clocks synchronized. Without a mapping from decoded
video to the confirmed feed interval, only diagnostic readings remain.
A Generic S3 credential edit during the run requires a new airing, even
for a label change. Do not override native service endpoints on the worker.

Keep the media and initialization files available through the final
version check after all manifests have been read. Version selectors on
manifest URLs must identify the objects the worker fetched. Unresolved
HLS media variables, multipart selectors, unverifiable snapshots and
conflicting selectors prevent comparison.
HLS program dates support both `+0900` and `+09:00` offsets.

Allow the worker to run ffprobe and FFmpeg with the FFV1 encoder and NUT
muxer. Check free space on the worker scratch volume before long captures.
The lossless reference can be substantially larger than a delivery encode.
Repeated identical loop cuts share a file. During concatenation the cuts
and the assembled reference coexist. A short trial at the intended resolution
and frame rate gives a better sizing estimate than the output bitrate.

Treat `FINISHED` as completion of processing. Check the per-rendition
evidence in the [Live VMAF response](./API-USAGE.md#live-vmaf). Keep clocks
synchronized and retain media from the confirmed feed through the time the
job reads it. A delayed job still needs segments written before admission.
Partial alignment within a verified interval can produce a reference-only
estimate. Inspect excluded intervals before using
a high score to draw conclusions about brief freezes or black frames.
Use full sampling for this investigation. An explicit `VMAF_SUBSAMPLE`
greater than one can skip a one-frame defect.

For brief defects, also compare the decoded cadence with the scoring
cadence. Both the original picture and its scoring slot must fit inside
the verified interval. A 60 fps rendition converted to a 30 fps reference
grid can lose a black frame before sampling. The worker marks this row
as a reference estimate. Keep the source and rendition frame rates aligned
when every delivered picture matters. The common 10-bit luma format used
to find corresponding frames does not modify the pictures sent for scoring.

New Live results retain the precision used to verify the score when written
to PostgreSQL. Earlier writes could round a summary value and cause
`inconsistent-scoring-evidence` even with intact frame data. That issue
also covers genuine mismatches. Historical rows are left unchanged.
Keep the diagnostic readings and obtain a new measurement if you need
a verified score.

### Post-deployment smoke

Run the check on the deployment host with Node.js 24 or later. Use a
0700 directory outside the checkout. Save the JSON configuration as a 0600
file and enter the already authenticated session cookie privately for the
same origin and organization. The command uses GET requests only. It
does not follow redirects or submit encoding jobs.

```sh
node scripts/post-deploy-smoke.mjs --config /private/smoke/target.json --output /private/smoke/receipt.json
```

For a Compose installation, use the Web service's published loopback
binding and the image IDs from the deployment candidate before cutover.
Build both images with the full `GIT_COMMIT`. The local Docker inspection
checks exactly one running member per service, with the expected source and
image identities. The HTTP health response must identify that Web revision.

```json
{
  "origin": "http://127.0.0.1:3100",
  "project": "bitovp",
  "revision": "<full commit SHA>",
  "images": { "web": "sha256:<web image ID>", "worker": "sha256:<worker image ID>" },
  "organizationId": "<organization UUID>",
  "cookie": "<same-origin session cookie header value>",
  "flags": { "qcVmaf": true },
  "jobId": "<recent finished VOD job UUID>",
  "artifactId": "<saved Library MP4 artifact UUID>"
}
```

Use the user-account authentication mode. Pick a finished VOD job among the
latest 100, or add `jobLabel` to constrain the list to a pre-existing label.
Choose a saved result from the same organization whose media is still in
storage. The command opens the scoped VOD list and reads the first 1,024
bytes of that MP4 through the normal private playback route. Record the
receipt after the check succeeds. It records the observation window, the
authenticated organization, the build identities, a byte-range fingerprint
and the selected settings observed from `/api/settings/features`. The check
keeps the session cookie, job ID and artifact ID in the private configuration.
The byte-range check is storage readback. Playback and queue
processing are covered by their own runtime checks.

For an empty release candidate, append `--identity-only` and omit
`jobId`, `jobLabel` and `artifactId`. This checks the same active
installation, authenticated organization and requested settings, with
`job: false` and `artifact: false` recorded.

For the native Linux installation, set `"kind": "systemd"`, set
`origin` to the configured public HTTPS origin, and replace `project`
and `images` with `payloads` containing separate `web` and `worker`
digests. Obtain the expected digests from the prepared package, with
`SOURCE_REVISION`, its built Web and generated Prisma client present,
before switching services:

```sh
node scripts/post-deploy-smoke.mjs --native-payload-dir /opt/bitovp/maintenance-releases/PREPARED_RELEASE
```

The same proof can open an origin behind an access gateway with an already
authorized gateway session in its private cookie value. Configure each native
unit with the matching `apps/web` or `apps/worker` working directory from the
prepared release and start it with the packaged launcher:

```ini
# bitovp-web.service
WorkingDirectory=/path/to/release/apps/web
ExecStart=/bin/sh /path/to/release/scripts/start-native-service.sh web /usr/bin/node

# bitovp-worker.service
WorkingDirectory=/path/to/release/apps/worker
ExecStart=/bin/sh /path/to/release/scripts/start-native-service.sh worker /usr/bin/node
```

The launcher records the revision, payload digest, per-start identifier and
selected Prisma engine filename in the service's initial Node command line.
It resolves any `PRISMA_QUERY_ENGINE_LIBRARY` override against the selected
package and exports the canonical engine path to both native services. Update
an old override to the packaged engine before switching releases.

On the native host, use an operator with permission to observe both units'
`/proc/<MainPID>/cwd` and `cmdline`. The check compares each startup identity
to the installed bytes before and after HTTP readback. Each HTTPS response
must answer a fresh probe from the inspected Web instance, including requests
to organization settings and stored artifacts. The probe carries no
credentials. The ingress preserves the application's cache policy, which the
artifact smoke checks on the received response. The HTTPS health response
also confirms the archive revision and build ID.

The payloads cover Web startup and ingress policy, the built Next server and
its manifests, the generated S3, Azure, GCS and Bitmovin SDK aliases and their
installed package targets, Worker runtime helpers, shared application
packages, and the packaged Prisma runtime and engine. System libraries and
external media tools use their separate installation checks. A failed smoke
keeps admission closed until the mismatch is resolved or rollback completes.

### Reopen a site after an upgrade

Use these checks while automatic admission and external event delivery remain
paused. Use existing job IDs and recordings. The checks require no encoding
orders, paid sessions or test uploads to a production bucket.

1. Confirm the migration ledger, release identities and the restored backup.
   When upgrading across the 2026-12-13 migrations, plan one coordinated
   window for [history indexes](#upgrade-tenant-history-indexes-on-native-linux),
   [event rules](./DATABASE-UPGRADES.md#upgrade-cloud-watch-folder-events-on-native-linux)
   and [batch receipts](./DATABASE-UPGRADES.md#upgrade-work-order-batches-on-native-linux).
   A native updater result of `WAIT_DEPLOY` leaves activation pending.
2. Check Web and Worker readiness. For Compose, use the same project and
   ordered files as the running installation. Check `docker compose ps`, the
   actual mount and free space at `FILE_QC_WORKDIR`, then sign in through the
   configured management hostname. Verify a read-only page in each supported
   language. A healthy loopback check cannot detect a missing site override.
3. Open a known completed job. Compare its ID, outcome and QC evidence with the
   pre-upgrade record. On an account with two organizations, switch away and
   confirm that the previous media, playback and private data disappear.
   Verify ordinary Live monitoring with AISA disabled.
4. Reconcile [Work Order receipts](./VOD-WORK-ORDER.md#queue-and-resume-a-batch)
   against accepted jobs before resuming a batch. A replayed `QUEUED` record
   alone cannot establish delivery to Redis. Keep the original document and
   mapping. Check pending Watch Folder events against their object versions,
   account bindings and destinations before resuming notifications.
   Before retrying an old job, reconcile any running encoding, then check
   the original delivery and QC destinations. A shared Azure container
   across credentials requires the original account in both the plan and
   each saved output step. If the account cannot be proven, avoid reusing
   those resources. Review the current accounts and use **Re-run as new**
   with unused paths. For a QC mirror collision, separate the destinations
   in the plan before submitting a new job. Re-running can incur charges.
   For Per-Title QC, verify the output ID, stream, muxing and measured object
   when a delivery and a QC copy use the same path in different buckets.
   A legacy short variant name is usable only when exactly one result matches
   and its recorded origin agrees. Review ambiguous results before release.
   When a QC copy and a delivery share an object key, either writer may
   have replaced the other. Selecting the delivered MP4 for a new VMAF or
   CAMBI measurement cannot establish which rendition survived. Keep the
   original report and choose separate destinations before encoding again.
   Include translated analysis files when allocating paths. For example,
   Japanese analysis for `asset.json` also writes `asset_ja.json`.
5. For an inspected [video package](./FILE-QC-ABR.md#check-and-publish),
   use `--check` on the original private inputs. This checks the package and
   its database evidence. It does not establish destination access or delivery.
   Leave optional history deletion off until the site approves the periods.

Record the release, UTC times, affected job IDs, observed outcomes and any
unverified items in the private change log. Omit environment files, object
URLs, secrets and personal identifiers. For a mismatch, keep admission paused,
preserve the database and queue state, and reconcile external jobs before
[rollback](#backup-and-rollback). Reopen admission only for verified paths.

### Shared Web rate limits

All production Web replicas must use the same `REDIS_URL` and trusted proxy
depth. Reserve that Redis database for one installation. Each operation has
its own expiring budget, shared across replicas and restarts. Keys contain
digests of client identifiers. Redis provides the clock for token refills.
Sign-in and setup debit their failure budgets only after a failed check.
The CPU concurrency limit and the additional account backoff remain local.
The receiver limits each client to 1,320 heartbeat lookup attempts per
minute before resolving the organization. Registered heartbeats use their
own budget of 1,200 per minute. Replicas share confirmed heartbeat
registration hints for one minute. Encoding Status Changed deliveries use
a separate 1,200 per minute after a verified delivery for that token on
the receiving replica. This hint expires after one minute of inactivity.
Other notifications and first deliveries share 120 per minute. The receiver
checks the current registration and signature on every request.

A depleted budget returns HTTP 429. A failed Redis check returns HTTP 503.
The Web process stops waiting after one second and allows another connection
attempt after a one-second delay. It never replaces an unavailable shared
budget with fresh process-local credit. Development without a configured
Redis URL and isolated unit tests use local counters.

### Periodic worker tasks

Workers sharing a Redis database coordinate polling per organization for
watch folders, library analysis, usage statistics, origin monitoring,
inspection recovery and history cleanup. Workers check every minute whether
the hourly operation attempt cleanup is due. Usage checks begin 30 seconds
after startup and repeat every minute. Each account's VOD and Live statistics
refresh independently. Completed pairs wait six hours from the start of their
final successful request. The worker checks UTC day coverage on a competing
writer's results. Partial results and HTTP 429 trigger retries
after five minutes for outstanding pairs. Each statistics request has a
20-second deadline including retries and body reads, with an 8 MiB limit
on the decoded response.
An exception releases the claim immediately so a later check can retry.
After a usage reset, check the full 90-day window. A request started on the
old cursor cannot advance its replacement. A worker rebuilding history
starts at the oldest retained day, saves each completed window and resumes
partial coverage on retry. A recent timestamp alone cannot show that the
account has all 90 days.

Use a separate saved connection for a different upstream organization if its
usage must be reported separately. Changing the upstream account on an
existing connection keeps the historical daily totals already recorded there.
The worker rejects responses still in flight for the previous account and
stops its pending imports. Start a new import for older dates if required.
On the next scheduled refresh, a cursor from before the change no longer
enforces a six-hour wait. With a cursor the worker reads from three days
before its last recorded day through today, within the 90-day window.
Without a cursor it rebuilds the full window.

Each origin playlist request has five seconds to receive the entire body.

For Watch Folders, `QUEUED`, `RUNNING` and `AWAITING_QC` all occupy a
slot. A job waiting for QC still owns its deferred manifest delivery.
Check the linked job before retrying or re-arming. A re-arm replaces the
previous attempt for that upload. Deleting history can remove the evidence
needed to authorize a retry. Keep the rule and receipt until the job has
settled, even if the rule is disabled. If a handoff is uncertain, reconcile
the queue and the recorded job before authorizing a new encoding.

Leave the rule and upload history in place while any VOD measurement is
pending or running, even when the encoding has finished. Deleting an
active measurement or its parent returns HTTP 409. Keep the current
automatic report while its job is waiting for QC, delivering or eligible
for retry. If the delivery was interrupted, check the report and the
output before deciding whether to retry.

Ordinary VOD retries and QC overrides carry the attempt number in the
queue ID. Generation zero is the original submission. Generation one is
reserved for records created before this upgrade. New retries and overrides
start at two, so a late callback from the initial submission cannot claim
the retry. Match the queue ID with the current database record when
investigating a failure. A generation is not a count of paid encodes.

A manual Watch Folder retry or forced QC delivery increments the job's
`queueGeneration`. While Web is handing it to Redis, `watchHandoff`
records the requested action. The worker clears this marker when it takes
ownership. A missing or terminal queue entry after the recovery interval
can return an unclaimed retry to `ERROR` or an unclaimed override to
`QC_FAILED`. Check the job, source identity, existing outputs and remote
encoding before repeating the action. An uncertain queue read cannot
authorize a new submission. Never clear the marker or change a generation
by hand.

An ordinary VOD or Watch Folder job advances its generation when it waits
for automatic QC and again when a failed measurement is retried. When the
worker resumes deferred delivery, `watchContinuationId`
identifies the measurement that authorized it. If the worker dies, check
the existing job and the associated measurement before attempting recovery.
An expired lease alone cannot prove that delivery stopped. Reconcile
published manifests and provider status before retrying a failed delivery.

Before upgrading, drain ordinary VOD jobs that are publishing deferred
manifests. An older worker may have entered `RUNNING` before it could record
a continuation owner. If an older job has no marker and no surviving queue
record, check the provider, outputs and worker logs before taking action.
An expired timestamp alone cannot identify which attempt was running.

If an encoding waits for automatic QC for more than five minutes without
a report, recovery can move it to `ERROR` once its processing lease is free.
Check the QC feature setting and the encoding history before using Retry.
A pending VOD measurement whose queue entry is missing or terminal can
also move to `ERROR` after the same grace period. Check the measurement
and the resulting QC decision before retrying or overriding the gate.

For a Watch Folder encoding interrupted in `RUNNING`, recovery checks both
the expired lease and the original queue delivery. A missing or terminal
delivery can leave the job in `ERROR` even if the provider is still running.
Check the remote encoding and output paths first. Stop any remaining
provider work and confirm it has stopped before retrying. Recovery does
not submit a replacement encoding.

If a storage check times out before event admission, the upload stays
`STABLE` and moves behind other waiting keys. After two transient
verification failures in one pass the worker leaves the remaining checks
to the next pass. A failed wake can therefore coincide with a successful
submission for another key. Check the individual receipts before retrying.
A linked job keeps its existing slot while its source remains unavailable.

For S3-compatible polling, retain both listing and object metadata
permissions. When HEAD returns a whole second, verification uses a fresh
listing for the exact key to compare its original size and millisecond
timestamp. A missing or ambiguous match cannot authorize delivery. Preserve
an immutable key per upload. Even exact size and timestamp matches cannot
identify every overwrite or prevent a change after verification.

A Watch Folder polling page has a 15-second deadline including connection
setup. The storage client also receives a five-second request timeout.
When the deadline expires, the worker discards late results, disposes of
the client where supported and applies backoff to that rule. The S3 and
Azure clients also receive a cancellation signal. Probe stop recovery runs
independently for each organization so a blocked channel cannot delay
another organization's recovery.

A replica renews its claim every ten seconds while the pass runs. An idle
claim suppresses redundant passes until the next interval. A lost worker's
active claim expires after 30 seconds. A failed Redis admission skips that
pass. The next scheduled pass retries it.

Database claims and queue job IDs remain authoritative after failover.
Cloud VMAF recovery runs on each host because cloud permissions can differ.
A worker can still reconcile cloud resources and recover abandoned probes
during a Redis outage. Host-local cleanup, hardware availability, urgent stop
recovery and event-driven work keep their existing ownership rules. Each
host remains responsible for its local files.

### Redis queue memory

The worker removes each finished periodic Live heartbeat and slate promotion
job, including failed ticks. After a tick completes or fails, the worker
examines up to 100 older entries in each terminal state of that queue in the
background. Tenant job history keeps its existing retention settings.
Worker logs record failures.

Standard and customer Compose use a Redis memory budget of 128 MiB in the
default 256 MiB container. On upgrade, installations with a missing or blank
`REDIS_MAXMEMORY` adopt the 128 MiB budget when the container is recreated.
Explicit budgets remain in effect, including `0` for an unlimited Redis budget.
For customer Compose, set the value in the private application settings file.

Check the current dataset and container consumption before enabling or lowering
the budget on a populated installation. Use the Compose project for that
installation. For customer installations, pass the same subcommands to
`scripts/customer-compose.sh` with the usual project and settings files.

```bash
docker compose exec -T redis redis-cli INFO memory
docker compose exec -T redis redis-cli INFO persistence
docker compose stats --no-stream redis
```

Compare `used_memory`, `used_memory_rss` and `maxmemory` over representative
load, including an AOF rewrite. Choose a budget above normal queue usage and
leave container headroom for allocator overhead, buffers and copy-on-write.
With `noeviction`, writes that require more memory can fail at the budget.
Allow the worker to drain old periodic-job history before tightening the
budget and apply the Compose setting during a maintenance window.

### Worker FFmpeg

The worker image compiles FFmpeg and ffprobe in the `ffmpeg-*` stages of
`Dockerfile`. Each source is the archive of one commit or release, fixed by its
SHA-256, and the compile steps run without network access. Two inputs are not
fixed in that way: Debian's compiler and build tools, which `apt-get` installs
into the digest-pinned base image and parts of which are linked into the
programs, and the Dockerfile frontend that line 1 names. The image build fails
unless the result has libvmaf and SRT and scores with a pinned VMAF model.

FFmpeg 9.1 enables [TLS peer verification](https://github.com/FFmpeg/FFmpeg/blob/n9.1/libavformat/tls.h)
by default. Before switching a feeder to this build, test RTMPS delivery
against its configured endpoint. If the endpoint uses a private certificate
authority, install that authority in the worker's trust store.

[FFMPEG-BUILD.md](FFMPEG-BUILD.md) records this build: every source and
command, what the logs of a build showed, the programs that came out, what was
checked on them, what the build leaves out, and its known limits.

To change a version:

- Change the commit and the SHA-256 of its `ADD` line together. For libvmaf,
  SVT-AV1, dav1d and FFmpeg the commit is the `ARG` above that line.
- Take a commit that is on the project's own branch. An archive URL also
  answers for a commit that exists only in a fork. For a GitHub repository,
  `gh api repos/<owner>/<repo>/compare/<commit>...<branch>` must report
  `behind_by: 0`.
- For FFmpeg, set `FFMPEG_VER` to what
  `git describe --tags --long --abbrev=10` prints for the commit, and
  `SOURCE_DATE_EPOCH` to the commit's date (`git show -s --format=%ct`).
  `--long` keeps the number of commits and the revision in the name of a
  commit that is itself a tag. The build checks only that `FFMPEG_VER` ends
  with the first ten characters of the revision.
- With a new FreeType commit, take the dlg revision that it records for
  `subprojects/dlg`. With a newer FFmpeg release, check which branch of the
  NVIDIA headers that release needs.
- Meson's version is written twice in its URL and once in the check below it.
- Renew [FFMPEG-BUILD.md](FFMPEG-BUILD.md) as its section "Renewing this
  record" says. A test fails until the record's stages, sources and commands
  are those of `Dockerfile`; the logs, the checksums of the programs and the
  measurements in it are renewed by hand.

To build the image with another FFmpeg, replace the `ffmpeg` stage with a
directory that holds `bin/ffmpeg`, `bin/ffprobe` and `share/licenses/`:
`docker build --build-context ffmpeg=<directory> --file Dockerfile .`, or
`additional_contexts` in a Compose override. The image checks both programs' licence output and required
capabilities. Verify the source and SHA-256 of any replacement before the
build and keep it writable only by the build operator. Include all relevant
notices under `share/licenses/`. Use the same executable pair for Web, the
worker and both VMAF profiles. The Web build takes `worker-tools` from the
worker service. For a standalone Web build, pass a local context containing
`usr/local/bin/{ffmpeg,ffprobe}` and `usr/local/share/licenses` via
`--build-context worker-tools=<directory>`. See [Local AVC](LOCAL-AVC.md)
to qualify the GPU and install the native tools before upgrading a worker.

CI keeps the `ffmpeg` stage and VMAF models under a key covering the
architecture, Dockerfile, patches, notices, manifests and installer. The
exact list is in `scripts/native-media-tools.sh`. The HDR installer accepts
the verified output via `--shared-tools` and checks both binary digests before
running its proof. When any input changes or an entry is unavailable the job
rebuilds its tools. The
three jobs do not wait for each other: those that start before a build is
stored each compile, GitHub stores one build, and the others log
`Failed to save: Unable to reserve cache` and pass all the same. A job that
fails keeps nothing. The step's log says which of the two happened:
`FFmpeg: built from the pinned sources` or `FFmpeg: reused the build kept
under the key of these sources (<key>)`.

Every run, whether it compiled or copied, checks that the model directory
holds the models of `docker/vmaf-models.sha256`, with their SHA-256, and
nothing else, proves that this FFmpeg scores with a pinned model, and prints
the SHA-256 of `ffmpeg` and `ffprobe`. The two jobs that build the worker
image give the same directory to the image build, so the image holds the
programs that the run has just proven: the offline media job with
`--build-context ffmpeg=<directory>`, the installed GUI job with
`additional_contexts` in its Compose override.

A kept build is taken only when it holds the files that the list kept with it
names, with the SHA-256 recorded there, and nothing else. That check finds
damage, not replacement: whoever can write the cache can store another build
with a list of its own. Reuse is safe for two reasons. First, GitHub lets a
run restore only an entry that its own branch or pull request stored, one
that the default branch stored, or one that the base branch of its pull
request stored. So what a pull request stores is read by that pull request
alone, and an entry that `main` and the pull requests into `main` restore is
written only by a run on `main`. Second, the three jobs that restore one hold
a read-only token and no secret and publish nothing. A workflow that holds a
secret, may write to the repository or publishes an image must not restore
this cache. A kept build that fails the check stops the job and is not built
again in its place. Then, and after any doubt about a run on `main`, delete
every `ffmpeg-…` entry, so that the next runs compile:

```bash
gh cache list --key ffmpeg- --limit 100
gh cache list --key ffmpeg- --limit 100 --json id --jq '.[].id' | xargs -n 1 gh cache delete
```

On your own machine, keep a `--cache` directory writable only by you.

A run that copies a build does not show that the pinned sources can still be
downloaded and compiled, and no run of these jobs shows that `Dockerfile`
alone still builds the image that an installation gets: the two image jobs
build it with the directory in place of the `ffmpeg` stage. The `FFmpeg from
source` workflow shows both every week and on request, without the cache. Its
job `ffmpeg-from-source` runs the script with no `--cache`: it downloads the
sources and the models, compiles FFmpeg and runs the proof. Its job
`image-from-source` builds the whole worker image from `Dockerfile` and
validates the ten-second asset with it. A failure there blocks no pull
request, so look at its runs: `gh run list --workflow ffmpeg-source-build.yml`.
In a public repository GitHub turns a schedule off after 60 days without
activity in the repository: `gh workflow enable ffmpeg-source-build.yml` turns
it on again, and `gh workflow run ffmpeg-source-build.yml` starts a run at any
time.

Building for another processor architecture, for example `--platform
linux/amd64` on an Apple silicon Mac for a cloud quality worker, compiles
FFmpeg under emulation. That took 12 to 17 minutes on a 10-core machine.

The standard FFmpeg build reports LGPL version 3 or later. Keep the
corresponding source, patches, build configuration and notices with the
distribution review. See [the build record](FFMPEG-BUILD.md) before
redistributing a binary or image.

## Backup and rollback

Keep encrypted backups of the database, `.env`, and `.env.migrate` outside the
repository. Restrict access; database records and encryption keys together can
reveal credentials. Back up before migrations and destructive resets.

Test restores in a new isolated database/container, not over the running database.
Use `pg_restore --exit-on-error --no-owner --no-acl` when validating schema/data
without reproducing production roles and grants. Successful data restore is not
proof that production role privileges or a full rollback are correct.

Before rollback, stop new billable work, identify compatible images/migrations,
and reconcile in-flight jobs and remote resources. Keep required cleanup receipts
and credentials. Do not reverse an irreversible migration without a tested plan.
For the Web and Worker update order and rollback steps for single-pass
pseudo-live playback, see the [Feeder contract](feeder-single-pass.md#導入と検証).

## Public ingress

`INGRESS_MODE` chooses the public webhook receiver URL:

| Value | Configuration |
|---|---|
| `none` | No public receiver; use polling |
| `static` | Use `PUBLIC_BASE_URL` |
| `quick-tunnel` | Start the `quick-tunnel` Compose profile; hostname may change |
| `named-tunnel` | Set `INGRESS_HOSTNAME`, private `TUNNEL_TOKEN`, and the matching profile |

The worker refreshes the resolved ingress and manages signed registrations.
The dynamic hostname permits only `/api/webhooks/*` and `/api/health` by default.
The UI hostname must be in `ALLOWED_ORIGIN_HOSTS` for management access. The
bundled Compose service environment can override `.env` values; use a reviewed
Compose override when exposing a UI hostname.

Bitmovin sends HTTPS POSTs without a browser session. When using an
interactive sign-in proxy, forward only the required receiver paths without
a sign-in challenge. Keep the UI, account endpoints and other routes protected.

| Path | Notifications |
| --- | --- |
| `/api/webhooks/bitmovin/j/<token>` | Per-encoding and per-manifest notifications for VOD and Live |
| `/api/webhooks/bitmovin/hb/<token>` | Live Encoding Heartbeat |

bitovp checks the registered token and the signature over the original
request body. Keep the full URLs out of logs. A redirect to sign-in blocks
delivery. A JSON rejection of an unknown token confirms routing only.
Check the registration and its latest receipt separately in **Settings →
Webhooks**. Confirm a fresh **Signed Push** receipt on the target broadcast. A successful registration can still be
followed by a blocked delivery. The worker checks that run after its expected
Push window elapses. Runs without a signed active registration use Poll every
30 seconds.

The worker attempts registration before start and retries missing hooks in
the periodic sweep. If a registration response is lost, the worker looks
for its exact callback URL, resource and event kind. An empty or ambiguous
result leaves it pending for reconciliation. A changed account scope pauses
cleanup for that hook. Check the account and receiver in Webhook settings
before taking manual action.

A running single-encoding VOD normally checks status every 10 seconds.
A terminal delivery can wake the check immediately. Longer waits require all
three terminal subscriptions and the progress subscription on the same active
receiver and signing key. The worker retains the last two signed progress
arrivals for that subscription. It checks both provider trigger times and
receiver timestamps. When both gaps are 1–5 seconds the window is 30 seconds.
When both are 1–15 seconds and either exceeds 5 seconds the window is 20 seconds.
The older timestamp of the latest pair member starts the window. The worker
subtracts elapsed time and retains the configured polling interval as a floor.
A burst, silence, a future timestamp or insufficient evidence restores ordinary
polling. A later update cannot postpone an already scheduled read.
Cancellation, lease renewal and the job deadline remain active during the wait.
Only a provider read can finish the job. Manifest events wake the corresponding
manifest wait.
Manifest cleanup checks the notification ID, type, event and manifest ID
before deleting the individual notification. An identity mismatch leaves the
subscription pending for investigation. A missing entry on a manifest-specific
route alone cannot establish that the notification is gone.
Cleanup retains the subscription summary for the tombstone period. Historical
timestamps shared across multiple notification kinds are suppressed until
the worker can attribute a delivery.

### Webhook delivery evidence

In **Settings → Webhooks**, the delivery panel samples the latest 500 signed
events in the preceding 24 hours. The receiver and processor use recorded
timestamps. Provisional heartbeat receipts with no bound run or no distinct
processing timestamp are unconfirmed. Negative or missing intervals have no
percentile sample. The
display estimate includes refresh and rendering time for new events in
the foreground history list. Clock skew can affect cross-host estimates.

New Live input subscriptions request a
[connection state change](https://community.bitmovin.com/t/sending-alerts-from-your-bitmovin-live-encodings/1779)
with `connection_status_just_changed == true`. Check for a signed
`LIVE_INPUT_STREAM_CHANGED` receipt after connecting and disconnecting the
input. A connection event inside a heartbeat does not confirm delivery of
the separate notification. Existing subscriptions keep their original conditions.

For `LIVE_MANIFEST_READY`, the encoder sends direct notifications. The
panel matches signed receipts to the resolved HLS and DASH IDs in that
run's start request and committed creation steps. Each manifest appears
once with its receipt and processing times. Complete coverage requires a
known original start request, a complete inbox and a subscription covering
the entire request through the observed provider stop or the current snapshot.
A recovered start or a removal attempt before this boundary limits coverage.
The panel still shows receipts matched to the current subscription.
Direct notifications are excluded from both sides of the state comparison.
Cleanup removes the subscription without requesting state history.

For other owned notifications the worker requests up to 100 state entries
before removal at the end of an encoding or broadcast. Bitmovin may advertise a
next page even when the first page contains the reported total. If the cleanup
budget permits, the worker checks once for entries beyond that count on the
same resource. Only an empty page with the same total confirms the snapshot.
A missing history or partial page cannot establish a count difference.
The comparison uses the
50 most recently updated job registrations in the window. Complete histories
compare FIRED less muted entries with signed triggers for the same notification,
resource and owner. Signed RESOLVED notifications remain in the receipt totals
and latency samples. They do not count as triggers or establish completion.
A count difference does not establish delivery failure. State history
can include progress updates that never produced a webhook body. It provides
no HTTP attempt count. Never estimate attempts by subtracting a fixed offset
from FIRED. Use provider dispatch records to investigate a difference. Check Live heartbeat samples separately on
the run. A successful VOD wait without a matching receipt at completion is
flagged only when the current subscription covered the completion time.
Clearing webhook history while retaining registrations records a per-organization
cutoff. New subscriptions record that cutoff and their own start time before
contacting the provider, even when the registrar reuses an older row.
Comparisons spanning a reset or involving an older, untracked registration
are withheld. A completion at or after the first attempted removal cannot
prove API-first detection, even when a later retry confirms removal.
The worker retains at most 100 unmuted occurrence times per registration to
compare overlapping history pages without duplicating provider identifiers.
All job outcomes still use provider reads.

The signed inbox is durable. Per-organization attempt counts in Redis are
best effort, reset on the UTC hour and expire after two hours. Processing
failures count retry attempts. Preflight rejections without a tenant go to
a bounded aggregate in the Web service log. Never enable logging of receiver
paths, query strings, signature headers or request bodies.

For externally reachable UI, use HTTPS, valid authentication, and narrowly
configured trusted proxies. Trust only actual proxy source ranges, verify
forwarded client IPs, and then configure organization IP policies.

## Host development runtime

The Docker worker contains ffmpeg/ffprobe. A host worker needs `ffmpeg -version`
and `ffprobe -version` to work; VMAF additionally needs the libvmaf filter.
Use `FFMPEG_PATH` and `FFPROBE_PATH` for custom executable paths.
For File QC, use the pinned build from `scripts/native-media-tools.sh` on Linux.
Both tools report `n9.1-0-g74e4393595-fileqc17-lgpl1`. Check that
`ffmpeg -filters` lists `activeareadetect`, `audioqc` and `videoqc`, and that
`ffmpeg -hide_banner -h filter=tpad` lists `quiet_missing_end`.
For HDR, run the
[HDR proof](FFMPEG-BUILD.md#isolated-hdr-qc-runtime) against the same build.
Stage the pair in a separate directory before updating a native worker.
For a rolling upgrade from `n8.1.3-34-ga35157abb9-fileqc14-lgpl1`, deploy
the compatible worker first. Only that previous build uses the legacy
`bitovp_active_area` filter. Both it and `n9.1-0-g74e4393595-fileqc15-lgpl1`
use the old `framelog_qc` and `log_qc` options. The fileqc16 and fileqc17
pairs use `log_measurements` and `log_instance`. All four keep `log_pts` for
timestamp evidence. Older workers and fileqc16 or earlier binaries run
the existing scans without the new observation branches. If only the
extra memory reservation fails, the worker admits the original scan before
starting a decoder and records `INSUFFICIENT_SHADOW_CAPACITY`.

Intake and output approvals require identical FFmpeg and ffprobe versions.
Finish linked checks before changing the build. After switching from fileqc16
to fileqc17, run and review intake again before relying on approval transfer
for new outputs. Drain jobs before switching both executable paths and restarting
the services. Run `node scripts/qualify-local-avc.mjs --check-runtime` in
the service environment. For a rollback, restore the
previous pair before reverting the worker. The development installer
expects the pair under `/opt/bitovp/ffmpeg/bin` unless its integration settings
override both paths. Check the selected GPU with [Local AVC](LOCAL-AVC.md).
Compile `docker/file-qc-mediainfo.c` with its pinned MediaInfo library.
The launcher requires Landlock ABI 3 or later.

To retain existing GPU tools, set `FILE_QC_BIN_DIR` on each worker that can
own File QC. Use an absolute directory such as `/opt/file-qc/bin` containing
`ffmpeg`, `ffprobe` and the compiled `bitovp-file-qc-mediainfo` launcher.
Both scans and remediation use these paths. Missing tools have no fallback
to shared binaries. With this variable unset, the worker continues to use
`FFMPEG_PATH`, `FFPROBE_PATH` and `MEDIAINFO_PATH` respectively.
MediaInfo runs with an empty environment for absolute paths. Legacy command
names receive only the executable search path. Restart the worker after
changing tool paths.

For structure-only QC, compile the launcher from the same release as the Worker.
This mode probes the launcher's range protocol before sending storage requests.
`FILE_QC_RANGE_TOOL_UNAVAILABLE` means the configured launcher did not supply
range evidence. Use the current release's launcher.

For byte-preserving deliveries, the finding review API accepts
`confirmedIntentional: true` with `reviewStatus: "CONFIRMED"` and a reason for
measured intake black or silence. Submit the versioned output with
`compareKnownIntakeFindings: true`, a `STRICT_DUAL_FULL` profile, and the
intake report ID. Admission retains the verified intake identity and the
review decisions available at that time. The worker requires the same SHA-256
and matching measured clocks for the stream. A wholly covered finding becomes
`INFO` and retains its original severity and matched intake report in the
measured evidence. Reference IDs also support frame cadence and count comparison.

To switch from container services to the host development loop, first release
the web port and stop the second queue consumer:

```bash
docker compose stop web worker
pnpm --filter @bitovp/db db:migrate
pnpm dev
```

Keep PostgreSQL/Redis running. Both runtime modes use port 3100; run only one.
For webhook push from Docker Desktop to host development, set:

```dotenv
INGRESS_ORIGIN_URL=http://host.docker.internal:3100
INGRESS_QUICKTUNNEL_METRICS_URL=http://127.0.0.1:20241/quicktunnel
```

Then run `docker compose --profile quick-tunnel up -d ingress`. Linux host-dev
push is not covered by this recipe: Next binds to `127.0.0.1`. Use the all-Docker
runtime for push on Linux, or `INGRESS_MODE=none` for polling-only development.

## State updates

Web and Worker open dedicated PostgreSQL sessions for committed change
notifications. If you put a database proxy in front of PostgreSQL, use direct
or session-pooled connections for `DATABASE_URL`. A proxy serving the UI
should stream `GET /api/activity` without buffering. The stream uses the
browser's existing authorization and refreshes the current view after a
reconnect.

Apply the state-notification migration before starting the new Web and Worker.
The Worker queues signed webhook receipts from PostgreSQL and recovers pending
receipts after a restart or reconnect. It reads the authoritative VOD state
after a valid terminal notification. Active encodings also have a 60-second
reconciliation deadline while all terminal hooks are registered.

## History retention

### Upgrade tenant history indexes on native Linux

`20261213141000_tenant_history_indexes` creates four indexes.
`20261213162500_audit_read_retention` replaces the full audit index with
a partial index covering only eligible reads. Its SQL predicate must match the
worker query so retained writes cannot delay every cleanup pass. When the
running release predates this migration, the native updater returns
`WAIT_DEPLOY` even if the SQL is already applied. Follow the
[coordinated native schema and application cutover](./DATABASE-UPGRADES.md#add-structural-file-qc-acquisition)
using one reviewed release. Pause native activation, close admission, drain
work and stop writers. Verify a database backup and test restore. Budget
disk space and time for index creation on the history tables.

Use the administrative migration wrapper and verify the migration ledger.
Advance Web and all Workers together. Confirm their release identity,
health and queue connections before resuming updates and admission. Leave
optional deletion disabled until the retention schedule is approved.
For rollback, stop writers and reconcile any new work and pruned data
before restoring the matching previous release and database backup.

### Configure optional history deletion

Before enabling automatic deletion, agree on retention periods, archive any
required records and check backups. Set the same values on all worker replicas.
A blank value or `0` disables the corresponding policy. Each option applies
to every organization, including inactive ones. The values below are examples.

| Worker variable | Days | Eligible history |
| --- | ---: | --- |
| `ACCESS_EVENT_RETENTION_DAYS` | 30 | Access records, including IP addresses, actors and display names |
| `AUDIT_READ_RETENTION_DAYS` | 180 | GET and HEAD audit traffic. Writes, policy markers, playback provenance and publication receipts remain available |
| `ALERT_EVENT_RETENTION_DAYS` | 90 | Resolved alerts, measured from resolution |
| `STARTUP_SAMPLE_RETENTION_DAYS` | 365 | Startup samples with no outstanding cleanup error or active run. The minimum preserves the 365-day profile window |

The worker checks once a minute. Each pass deletes up to 500 rows per table
and organization, oldest first. The database clock defines the cutoff. Rows
at the cutoff and rows locked by another writer wait for a later pass. Large
backlogs take multiple passes. Disabling a policy stops future deletion.
It cannot restore deleted rows or remove copies from backups.

## Heartbeat history

Heartbeat history is retained for seven days per channel. Monitoring prunes
active channels. The worker also checks stopped and failed channels every
minute. It retains run-linked samples until a readable summary covers their
timestamps. An `ERROR` run also needs a provider terminal timestamp because a
retry can clear its summary. Legacy samples without a run are eligible on
stopped channels only. The worker examines up to 500 stale samples per
organization per minute and saves its position across restarts. Each pass
uses a fixed cutoff. At the end it returns to the oldest samples so it can
recheck locked rows and new summaries. Avoid manually deleting live history
while alerts depend on it.

During channel changes, background heartbeat and terminal updates may wait for
the next monitoring sweep so cancellation can finish promptly. A skipped
heartbeat adds no history. A skipped terminal update leaves the run's terminal
state unchanged; earlier accepted status observations are retained.

Per-encoding heartbeat hooks are owned and removed by the worker. Before an
upgrade that removes support for those hooks, disable registration with the new
worker and confirm cleanup first. Preserve signing keys and ownership records.

## Local quality resources

Leave `VMAF_THREADS` and `VMAF_CONCURRENCY` blank for automatic selection. The
worker considers its CPU allocation, available memory, input dimensions, pixel
format and video length. Container CPU and memory limits take precedence over
the host's size. It keeps extra memory for other work and checks headroom before
starting each comparison.

`VMAF_THREADS` fixes the number of libvmaf calculation threads per comparison.
`VMAF_CONCURRENCY` caps simultaneous VOD comparisons; memory checks can reduce
that overlap. The shared native execution policy applies this bound across
local jobs. Set either value independently to keep the other automatic. Live
comparisons keep their existing sequential order. Restart the worker after
changing these settings. Both bundled Compose configurations preserve explicit
values in the deployment's environment file.

On Linux, clean inactive disk cache can be reclaimed by the operating system.
The worker accounts for it only when host and container statistics provide
consistent bounds. It excludes dirty, mapped and shared-memory pages from this
estimate. Missing or inconsistent statistics retain the conservative free-memory
check, so memory pressure or changing samples can reduce parallelism or refuse a
comparison. Extra memory headroom remains reserved in either mode.

Memory estimates use observed working sets and padding for input geometry and
frame count. A calculation without shared admission keeps the existing
exclusive reservation for uncalibrated models. CPU scoring that can use CUDA
decoding keeps an exclusive reservation on a shared host. An estimate that
cannot fit ends with an actionable error. A comparison waits for active work to release memory
and remains cancellable. External memory pressure with no active comparison
produces a diagnostic after 30 seconds. If memory cannot be detected, automatic
selection stops; explicitly setting both values permits the legacy manual path
and reports that automatic memory protection is unavailable.

During a local job, the worker checks for deletion every 100 milliseconds, up
to ten database lookups per second per admitted job. With the matching Linux
native scorer and supervisor installed, local jobs share automatically selected
resource limits and excess parents remain queued. Other installations retain
one local job per worker, with several comparisons allowed inside it. Queued
parents add no deletion checks. See [GPU quality measurement](./user-guide/GPU-QUALITY.md#automatic-local-scheduling)
for calibration, queueing and native installation behavior. Cloud jobs retain
their one-second check interval. For ordinary local scoring, reset first asks
FFmpeg to stop; if it has not exited after 250 milliseconds, the worker force
stops that process and discards partial scores. Cancellation holds reserved
capacity until FFmpeg exits and its output streams close, so a replacement
cannot overlap a process that is still shutting down.

Resource selection keeps the model, resolution and scored frames unchanged.
`VMAF_SUBSAMPLE` remains a separate explicit quality tradeoff. Reports record the
selected resources for each comparison in `params.localResources`.

### Dedicated QC worker

The primary worker consumes the VMAF queue and polls PostgreSQL for File QC
by default. To move both duties to a dedicated process, stop existing QC
consumers after their active jobs complete.
Set `VMAF_QUEUE_OWNER=dedicated` in the shared environment for both processes.
Use the same bitovp revision, PostgreSQL database and schema, Redis database,
and model configuration. Keep older worker binaries stopped after the handoff.
Restart the primary worker and then run this command on the QC host.

```sh
pnpm --filter @bitovp/worker start:vmaf
```

Run one dedicated process per queue. It requires Linux, a matching native
scorer and supervisor, readable host resource limits, and a Redis connection
that can list existing clients. Dedicated mode requires one standalone Redis
server running Redis 7.2 or later. Persist these server settings across
restarts: `appendonly yes`, `appendfsync always`,
`no-appendfsync-on-rewrite no`, and `maxmemory-policy noeviction`.
Selecting `dedicated` means the Redis endpoint stays on that
server throughout the ownership period. Use standard mode with replicated
Redis, Sentinel, Cluster, or a managed endpoint that can promote or replace its
writer. Dedicated mode checks the server role and replication information.
The dedicated Redis credentials must allow `INFO`, `WAITAOF`, and read-only
`CONFIG GET` for the AOF settings.

Give the dedicated process the File QC FFmpeg and MediaInfo binaries, the
storage endpoint allowlist, and a writable local `FILE_QC_WORKDIR`. Mount the
same `VOD_INPUT_PREVIEW_DIR` used by Web in the dedicated worker with write
access so Web can serve evidence. Web needs read access to that directory.

File QC admits full and targeted FFmpeg scans through the same CPU and memory
reservation as local VMAF and holds it through sequential thumbnail extraction.
The estimate uses reported dimensions and audio metadata to size the
single-threaded software graph. A job fails with a resource error if its
estimate exceeds the worker's budget or required measurements are unavailable.
Jobs wait while other work holds capacity. In the standard in-process fallback,
persistent external memory pressure times out and is retried. File QC honors
database cancellation while waiting and while running. Native deployments use
the same child supervisor as VMAF.

The primary announces its writable PostgreSQL session's database and schema
while its orchestration and notification workers are ready. The dedicated
worker requires the same writer, database, schema, and Redis database. Both
PostgreSQL sessions must have SELECT and UPDATE privileges on `VmafJob`.
Restart the dedicated worker after a PostgreSQL restart or failover to verify
the new writer. The primary enqueues measurements and delivers events. The QC
consumer reconciles stranded reports against its own queue.

The queue registry permits multiple standard consumers or one dedicated
consumer. A standard worker started during dedicated operation continues its
other queues. A consumer keeps its registration through Redis disconnects and
until active QC work drains on shutdown. When ownership or the primary
announcement is unavailable, QC jobs wait for verification.
The standard worker starts or resumes QC automatically once Redis confirms
its registration and any dedicated consumer has drained.
After active QC work drains, workers retry releasing their registration during
a transient Redis disconnect. If the report sweep, broker shutdown, or
registry removal cannot be confirmed, the worker exits with an error and may
leave its registration held.

To inspect a registration after an interrupted shutdown, use `redis-cli`
against the deployment's Redis database and run the following commands.

```text
HGETALL bitovp:vmaf-queue:{owner-v1}:standard
HGETALL bitovp:vmaf-queue:{owner-v1}:dedicated
```

The values identify the registering host, process ID and timestamp. Before
removing a stale token, confirm that the worker and its native and cloud jobs
have stopped or have been reconciled. Delete only that token with
`HDEL <registry-key> <token>`. Before any Redis restore, reinitialization,
replication or persistence change, or endpoint move, stop and drain all QC
consumers. Bring the queue back online after verifying the intended topology.

For Live QC, share the feeder spool when possible so the QC worker can read the
original normalized file. Drain active legacy Live sessions and their QC jobs
before upgrading or removing the shared spool. Version 1 normalizers require
the original loop for QC. With version 2, rebuilding requires the same AVC
encoder, the recorded profile and a matching source checksum. QC verifies the
normalized AVC/AAC digest for both spooled and rebuilt loops, excluding H.264
SEI from the digest. A mismatch prevents scoring. To move QC back, stop the
dedicated worker after its active jobs complete and restart the primary with
`VMAF_QUEUE_OWNER=worker`. Both modes use the same Redis queue, so waiting jobs
carry over.

## Local clip planning

For the feasible-plan workflow, set `BITOVP_LOCAL_STORY_CHOICE_ENABLED=1` in
both Web and Worker deployment environments after the Gateway metadata probe
verifies the five-stage `bitovp-semantic-stages-planning-v1` registry, including
`LOCAL_STORY_CHOICE_V1`. Restart Web and Worker to load the setting. The Worker
builds complete candidate edits that satisfy duration, source order and speech
boundaries, and the Local LLM selects one of those edits. New draft requests and
retries record this planner in their task parameters. A missing capability
produces `LOCAL_STORY_ENGINE_UNAVAILABLE` before a new task is created.
The [Gateway guide](../tools/local-semantic-gateway/README.md#検証済み編集候補から選ぶ-choice-stage)
covers registry generation and capability checks.

## Cloud quality workers

Configure profiles in `/settings/vmaf` only after preparing the provider's
compute infrastructure, pinned worker image, workspace storage, and permissions.
Use private credentials or provider roles, and distinguish compute-management
access from workspace access. A profile save does not create compute.

Each execution needs its own budget and timeout. Budget checks prevent new
admissions; they cannot guarantee the final bill. Keep the worker, profile
ownership, encryption keys, and cleanup credentials until remote compute is
confirmed deleted. Disable profiles whose image or workspace no longer exists.

## Short end-to-end checks

Start with a ten-second test asset and, for HLS/DASH, two-second target segments.
Use a dedicated output prefix and the smallest useful ladder. Before starting,
confirm the account, maximum job count/run time, output, and a separate stop path.

Check provider completion, all expected manifests/renditions, actual media bytes,
playback, and cleanup. Audio frame boundaries may differ from video/segment
boundaries; see [alignment](./user-guide/QUALITY-AND-MONITORING.md#why-alignment-matters).
Keep actual measured results tied to the tested version and configuration;
unit tests and a healthy web process do not establish cloud encoding success.

## Shutdown and cleanup

The worker drains active consumers, then their outstanding callbacks, then
producer queues before disconnecting. Repeated stop signals join the same
shutdown. When shutdown takes longer than expected, look for the phase and
queue name in the worker's ten-second pending messages. A service manager
timeout alone does not identify the outstanding operation.

Native deployment holds an exclusive lock on `StorageInspection` during
service shutdown. Even an empty age-based delete needs a conflicting lock.
The inspection retention sweep sets a transaction-local lock timeout of
250 ms and a statement timeout of 4.5 seconds. A timeout rolls back that
attempt. The next sweep recalculates the cutoff. Investigate repeated
retention failures outside deployments, since expired rows then accumulate.

Stop feeders, channels, jobs, and cloud quality compute before stopping their
monitoring services. Confirm provider terminal state and cleanup. Revoke temporary
tokens and remove temporary input/output resources only when their purpose ends.
`docker compose down` retains local data; `down --volumes` permanently deletes it
and does not clean external resources.
