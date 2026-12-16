# Database upgrades

Fresh installations apply all migrations automatically through the Compose
migration service. **Do not run the manual backfills below on a fresh database.**
They apply only when upgrading an existing database that has not yet applied the
named migration. Check its applied migration list first. If a query refers to a
legacy table/column that has not been created yet, there are no existing rows
for that check. If a later migration already removed a column, that check is no
longer applicable.

## Prisma schema and migration layout

The repository uses Prisma 6 [multi-file schemas](https://www.prisma.io/docs/orm/v6/prisma-schema/overview/location).
`packages/db/prisma/schema.prisma` contains the datasource and generator.
Domain declarations live in `packages/db/prisma/models/`. Keep the migration
history in `packages/db/prisma/migrations/`, including all existing SQL files
and their checksums. Moving declarations into these files requires no SQL.

Run `pnpm --filter @bitovp/db build` after editing a model. The package
config selects the whole directory. When overriding the schema explicitly,
pass the absolute path to `packages/db/prisma` to load every domain. The
migration wrapper and upgrade rehearsal already select that directory for
both current and single-file baseline checkouts. Schema guards inspect the
source files directly, then check the generated client for SQL drift.

An explicit `DATABASE_URL` takes precedence, including the value supplied
by the migration wrapper. For direct Prisma commands without an explicit URL,
keep a single database target across `packages/db/.env` and
`packages/db/prisma/.env`. Conflicting values stop the command before
Prisma can use either database.

## Inspect saved templates before replacing writers

Using the candidate checkout and its installed dependencies, run this read-only
check against the existing database before applying migrations or starting new
Web/Worker processes:

```sh
pnpm --filter @bitovp/db db:upgrade:preflight --admin-env /absolute/private/path/.env.migrate
```

The administrative role must be able to inspect every organization (superuser
or `BYPASSRLS`); a restricted runtime role is refused rather than reporting an
empty inventory as healthy. The check runs in a read-only, repeatable-read
transaction. Its JSON identifies affected template IDs, revisions, organization
IDs and associated watch-rule IDs, including whether each rule is enabled. It
does not print plans, object locations, names, ciphertext or secret values.
Keep the output private. Exit code `2` means one or more templates would be
refused by current structural validation or delivery commitments; `1` means
the check itself failed. Both require investigation. Warnings remain advisory
and are included in the report. This is not a provider-access, credential,
model-readiness or deployment-capability test; job submission still applies
those checks.

In particular, the v1.2.1 `mezz-h264-1080p-50m` and `mezz-h265-2160p` presets
used separate video/audio MP4 files. The current delivery specifications require
one MP4 containing both streams. Saved templates with the old shape and a
`REFUSE` delivery commitment are reported as
`RELOAD_DELIVERY_PRESET_AND_RESAVE`. Open the current delivery preset, rebind
its input/output credentials and locations, review the combined-stream file,
and save the reviewed plan into the existing template. If choosing a new
template ID, explicitly update the affected watch rules. Preserve those rules'
existing `WatchedObject` rows: deleting/recreating a rule or clearing its history
can rediscover old files and create additional billable jobs. The preflight
never rewrites templates, weakens `REFUSE` into `WARN`, enables watch rules or
creates jobs. Re-run it while writers remain paused after making the intended
corrections. Existing finished-job plans remain historical snapshots.

## Rehearse a version upgrade and database rollback

The local rehearsal uses one dedicated PostgreSQL fixture and synthetic data.
It does not connect to production, storage providers or an encoder:

```sh
node scripts/upgrade-rehearsal.mjs --base-ref v1.2.1 --output-directory /absolute/private/new-rehearsal-directory
```

The output directory must be new and outside the source checkout. The exact
baseline commit must exist locally. The runner applies that commit's migrations,
generates its matching Prisma client and uses its original encryption code to
seed a password-authenticated user and membership, settings, encrypted credentials, account configuration, the two delivery
templates, enabled watch rules, VOD history, Library registration, saved edit
history and a successful export's output record. It then takes a real `pg_dump`, runs the candidate preflight and
migrations, compares all pre-existing table contents, and checks decryption with
the same key, verification of the old password hash, tenant isolation and a write
to the new preview task table. The upgraded client must read the original export
with the same digest, size, storage binding and revision. Raw reads under the
restricted database role must return it only in its own organization.

Rollback restores the dump into a separate database and compares every table,
RLS policy, grant, index, constraint, trigger, function and enum fingerprint.
The exact baseline client and encryption code must read the restored settings,
credentials, edit history and export. The restored membership and the export's
positive and negative tenant reads are checked again. The retained report contains hashes/counts and
identities; the key, database URLs and dump stay in the private temporary fixture
and are removed with its owned container. `cleanup: passed` is written only
after that cleanup succeeds.

This proves the synthetic database/schema/reader transition and the saved
artifact's storage identity. The [post-deployment smoke](./OPERATIONS.md#post-deployment-smoke)
checks the saved media bytes through the installed application. Record the candidate commit and source digest from the report; a run
with `sourceClean: false` is development evidence and must be repeated on the
final clean candidate. The rehearsal creates no release or tag.

## Verify VOD drafts across the v1.3.6 Web upgrade

Install `redis-server` on PATH or set `VMAF_RESOURCE_LEASE_TEST_REDIS_SERVER`
to a local executable. The runner starts its own loopback instance and checks
Web readiness with the same login budgets as a normal deployment. CI extracts
the server from the pinned Redis image.

```sh
pnpm --filter @bitovp/db build
pnpm exec playwright install chromium
node scripts/upgrade-rehearsal-vod-drafts.mjs --output-directory /absolute/private/new-draft-rehearsal
```

The runner builds production-mode Web from the pinned v1.3.6 tag commit and
from the checked-out commit. It writes streaming and file VOD drafts through
the old wizard in an isolated Chromium context and records a synthetic
finished job in the old PostgreSQL schema. After stopping old Web, it applies
the candidate migrations to the same database and starts candidate Web at
the same origin. The new wizard must restore each draft's original output
folder, video and audio settings, and plan. The authenticated job endpoint
must still return the original job and plan.

The `Upgrade rehearsal` workflow runs this check in parallel with the v1.2.1
database upgrade and rollback. Its report records both commits and Web build
IDs. Storage browsing uses synthetic responses. The fixture runs without a
worker, production credentials or an encoding submission.

## Before upgrading an existing database

1. Record the current image revisions and active external resources. Close job,
   feeder, scheduler, and verification admission; stop **all** application database
   writers, including detached command-line processes and host workers. Inspect
   the actual running image/process inventory, not only deployment logs.
2. Before any repair UPDATE or pending migration, run the applicable resume-link
   preflight below. Resolve or preserve every unresolved link before proceeding.
3. With writers still stopped, take a full database backup and preserve private
   environment files, `MASTER_KEY`, and verification signing keys. Restrict access
   and retain an off-host copy and checksum. Test a restore into an isolated
   database; `pg_restore --list` alone proves only archive readability.
4. Perform the applicable preflight checks below. Keep admission closed while
   applying migrations and replacing every affected writer. Never mix old and
   new publisher or verifier processes across these boundaries.
5. Read back the required objects/data, check migration status and the live
   database-to-schema diff, then start only compatible images and reopen admission.

Run migrations with the private administrative environment; web and worker use
restricted runtime roles. Preserve [organization isolation](./OPERATIONS.md#upgrades).

## Upgrade Work Order batches on native Linux

`20261213152000_work_order_batches` creates a tenant-scoped receipt table,
a row security policy and an ownership trigger.
`20261213162600_work_order_queue_generation` adds
`EncodingJob.queueGeneration` plus two nullable fields, `watchHandoff` and
`watchContinuationId`. New jobs start at zero. Existing jobs start at one
and require an observed worker status before a batch can continue. Retry and QC
override increment that value when they requeue an existing job. Watch Folder
jobs also advance when waiting for automatic QC. These checks prevent a stale tab from using an earlier delivery acknowledgement while
the new attempt waits for a worker. The [native main updater](../deploy/main/README.md#cutover-and-database-recovery)
returns `WAIT_DEPLOY` for this change from an older release, even when the SQL
was already applied. Plan a coordinated cutover.

1. Pause native activation, close admission and drain pending work. Reconcile
   earlier Work Order submissions with their VOD job IDs while the original
   tabs and files are available. The old database has no document-to-seed map.
   While the original worker is available, check for pending Watch Folder
   handoffs with the private migration administrator. The query must see
   all organizations. PostgreSQL will reject a partially filtered view.

   ```sql
   BEGIN READ ONLY;
   SET LOCAL row_security = off;
   SELECT count(*) AS active_watch_jobs
   FROM "EncodingJob" AS job
   WHERE job.status IN ('QUEUED', 'RUNNING', 'AWAITING_QC')
     AND (
       job."createdBy" IN ('worker:watch-sweep', 'worker:watch')
       OR EXISTS (
         SELECT 1 FROM "WatchedObject" AS receipt
         WHERE receipt."encodingJobId" = job.id
           AND receipt."organizationId" = job."organizationId"
       )
     );
   COMMIT;
   ```

   Proceed when the count is zero. An earlier S3 receipt may have committed
   before Redis received the job. Let the original worker reconcile the
   handoff and check the linked job before requesting any further encoding.
   The generation migration repeats this check under a lock and aborts
   if a Watch Folder job is queued, running or waiting for QC.
   This includes older jobs identified by creator after a rule was deleted.
   If the migration aborts, keep admission closed
   and restore the pre-upgrade database and matching services for recovery.
   Keep the receipts intact. Resetting a generation or re-arming an upload
   can cause duplicate billing.
2. Follow the [existing database procedure](#before-upgrading-an-existing-database).
   Stop every writer, take a restorable backup and apply the migration with
   the private administrator configuration.
3. Verify both migration checksums, the `WorkOrderBatch` ownership trigger and
   forced row security. Verify that `EncodingJob.queueGeneration` is a
   non-null integer with default zero. Verify that `watchHandoff` and
   `watchContinuationId` are null for existing jobs and that the
   `EncodingJob_watchHandoff_check` and `EncodingJob_watchContinuationId_check`
   constraints are present.
   Replace Web and Worker together with the matching
   release. Check runtime readiness before reopening admission and resuming
   native activation. Keep the old Web instances out of service.
4. Reload the original tabs and preview their unchanged documents first to
   register the prior seeds. Investigate missing receipts and conflicts before
   queueing. With no original seed, reconcile earlier jobs manually before
   another submission to avoid duplicate charges.

If rollback is necessary, keep admission closed while restoring the matching
database and binaries. Reconcile any jobs accepted after the backup before
resuming submissions.

## Upgrade File QC on native Linux

Use a coordinated native schema and application upgrade for
`20261212000000_file_qc` (Q1-1) and
`20261212113000_file_qc_credential_retention` (Q1-3). These migrations add
tables, tenant constraints and triggers, and Q1-3 backfills active credential
references. The [native main updater](../deploy/main/README.md#cutover-and-database-recovery)
checks each migration added since the running Web and Worker release. Applying
these migrations and leaving the older release running still causes the updater
to return `WAIT_DEPLOY`, even with matching checksums in `_prisma_migrations`.

Before this maintenance, [prepare the inbox scanner](../deploy/main/README.md#prepare-the-webhook-inbox-scanner)
and qualify the installed native operator and its protected workload verifier
for the exact queue sets of both releases. The current standard Worker
includes `verified-webhook-inbox`. An operator or
verifier configured for the previous queue vocabulary cannot validate this
Worker. Keep native update activation paused until both queue sets have
passed the installation's qualification.

Once the running Web and Worker include Q1-3 and PostgreSQL has that exact
migration history, `20261212120000_remediation_recovery` (Q4) fits the native
automatic migration contract. It adds one column with a default. Automatic
application also requires `upgrade_db` and the normal cutover checks.

### Add structural File QC acquisition

`20261212121000_file_qc_acquisition` adds the inspection mode, acquisition
receipts, and database constraints and triggers that protect them. Existing
jobs use `FULL`. This migration also requires a coordinated explicit upgrade.
Follow the [existing-database procedure](#before-upgrading-an-existing-database).
Pause native update activation, drain File QC work, stop database writers,
and verify the backup and restore before applying the reviewed migration with
the administrative migration wrapper. Advance Web and all Workers, including
the dedicated QC worker when configured, to the matching reviewed release.
For an installation managed by the native main updater, use the candidate
that its normal CI-qualified build and sealing step prepares at
`/opt/bitovp/maintenance-releases/main-<full SHA>`. A schema deferral occurs
after this build and leaves the prepared package available for the maintenance
cutover. Verify the root-owned `SOURCE_REVISION` and `.bitovp-main-release`
files both match the complete SHA in the directory name. Prepare the runtime
as the updater does before activation. The release root's `.env` must be a
symlink to the existing `/etc/bitovp/runtime.env`, and
`apps/web/.next/cache` must be writable by the `bitovp` service user.
Before changing either service, record the previous release's absolute path
and full SHA. Record which updater drop-ins and release environment files
already exist. Archive those files and the former release tree with the
database backup in a protected location outside
`/opt/bitovp/maintenance-releases`. Verify the archive and a restore. A manual
cutover may start a new updater release record without a predecessor, so
subsequent package cleanup can remove the former managed directory.

Create or update both root-owned, mode-0644 `zz-bitovp-main.conf` systemd
drop-ins with the updater's layout. Substitute the sealed release path, the
updater state directory, the full SHA, and the role (`web` or `worker`).
Keep the ownership marker as the first line so the updater can replace the
files on its next cutover. The empty `ExecStart=` clears the inherited command.

```ini
# bitovp main native deployment
[Service]
WorkingDirectory=<release>/apps/<role>
EnvironmentFile=<updater-state>/release-<full-SHA>.env
ExecStart=
ExecStart=/bin/sh <release>/scripts/start-native-service.sh <role> /opt/bitovp/node/bin/node
```

The root-owned release environment file must contain `BITOVP_COMMIT` with
the full SHA and `PRISMA_QUERY_ENGINE_LIBRARY` with the absolute path of
the packaged engine from that release, in that order. Add
`ReadWritePaths=<release>/apps/web/.next/cache` to the Web drop-in. Check
the effective configuration for both units and reload systemd before
starting either unit. Run the
[native payload identity smoke](./OPERATIONS.md#post-deployment-smoke).

Before reopening admission and resuming updates from main, verify the running
release and migration ledger, tenant isolation, existing FULL reports, and a
structural inspection that records the pinned version and transfer receipt.
For an application rollback, close structural inspection admission, pause
updater activation and let compatible workers finish or cancel outstanding
inspections. Stop all database writers. Older workers can claim structural
jobs and attempt to seal them as full reports. Verify the former release
against the retained schema and reports. If it requires a pre-upgrade
database restore, preserve a database copy and reconcile post-backup writes
and external effects, including completed reports and acquisition receipts.
Retain a compatible release until that reconciliation can preserve them.

If cleanup removed the former release, verify and restore its archived tree
at the recorded absolute path. Restore each saved drop-in and environment
file. Where a drop-in was originally absent, remove the drop-in created
by this cutover. Reload systemd and verify both units select the restored
release before restarting them.

For a predecessor with a packaged launcher, run the native payload identity
smoke before reopening admission. For the original native v1.4.1 predecessor
(`6203018192b6`), verify both running units use the restored root, confirm the
Worker's exact queue connections to Redis, check the loopback Web health and
compare a served static asset byte for byte with its protected release copy.
Check that the tunnel is active before reopening admission. See the
[updater's legacy verification](../deploy/main/application.py#L790).

### Add reviewed intake comparison

`20261212122000_file_qc_reference_intent` adds immutable output reference
snapshots and an operator-only review intent for intake findings. Follow the
coordinated cutover above. Keep intake review and paired output admission closed
until the schema and the corresponding Web and Worker are running. Verify the
tenant boundary, the preserved findings, and the binding between the admitted
measurement and the actual reference used by the Worker.

Before a rollback, stop admitting paired scans and let compatible workers settle
existing ones. Releases that predate this migration cannot update a confirmed
intentional finding in a way that preserves its intent. Keep a compatible
application or restore and reconcile the verified pre-upgrade backup before
allowing reviewer writes from the older release.

### Enable File QC publication

For already inspected video ladders, see the separate
[operator HLS and DASH publication procedure](FILE-QC-ABR.md).
It uses the same database evidence and requires the active organization guard.

Apply `20261212132000_file_qc_publication`,
`20261212133000_file_qc_publication_targets`,
`20261212134000_file_qc_publication_key_roles`, and
`20261212135000_file_qc_publication_retention` during the coordinated cutover
above. These migrations add publication state, destination reservations and
foreign keys for active references. The qualified staging driver is opt-in.
Confirm that its source and staging access preserve the version and private
storage evidence before enabling publication admission.

Keep admission closed during rollback. Use compatible workers to settle active
publication and reconcile any uncertain storage write before replacing them.
Verify that outstanding attempts have reached a terminal state and archive
their audit records with the corresponding storage versions. Restore the
verified pre-upgrade database with the matching application only after
reconciling any publication or encoding created after the backup.

### Add parallel File QC observations

Apply `20261216020000_file_qc_shadow` before deploying the corresponding Web
and Worker. It adds two tenant-scoped tables, `FileQcShadowRun` and
`FileQcShadowPayload`. Existing jobs, findings and time series stay unchanged.
There is no backfill. Apply the normal runtime-role grants for new tables
and verify ADMIN access to `GET /api/file-qc/jobs/<id>/shadow` for a job in
the active organization.

The Worker saves observations separately after completing a full report.
An older Worker can still complete reports without these observations.
Keep the additional tables on application rollback. Deleting a job removes
its observations through cascading foreign keys.

## Upgrade cloud Watch Folder events on native Linux

`20261213143000_cloud_watch_events` adds trigger modes, an Azure account
binding and revised activation rules. Queued polling jobs also retain their
upload receipts during handoff. Deleting only their history or rule returns
HTTP 409 until the job leaves the queue. A job awaiting QC still owns
its slot until it finishes or fails delivery. The [native updater](../deploy/main/README.md#cutover-and-database-recovery)
returns `WAIT_DEPLOY` from a release without this migration, even after
manual SQL application. Use the [coordinated native cutover](#add-structural-file-qc-acquisition)
with the matching, reviewed Web and Worker builds.

Pause native activation, uploads and event delivery, drain pending receipts
and jobs, then close admission and stop writers. Verify the backup and a
test restore. Apply the pending migrations with the administrative wrapper.
Advance Web and all Workers together. Verify their release identity, migration
history, queue connections and application health. Check that existing S3
rules retain their activation state and upload history before resuming
delivery. Review existing presets for [single-object source and output
requirements](./user-guide/LIBRARY-AND-ADMIN.md#watch-folders). A fixed
source or an unresolved Azure output now prevents submission. An explicit
QC mirror folder moves under the rendered output prefix for new jobs.
Introduce GCS and Azure subscriptions only after the cutover.

New receipts preserve the rendered output directory in `watchOutputPrefix`.
Old receipts use the destinations and QC mirror from the original job plan.
Check their output paths and separate output roots across rules before
reopening. A terminal measurement now wakes the associated event rule,
including when the worker rejected a superseded measurement during recovery.

Keep each upload receipt for as long as the original job might need a retry,
a QC override or a full-reference measurement. When a receipt is removed,
the database now marks the surviving job with `watchSourceDetached`, even
if the old record had no creator. Linking another receipt cannot restore
that evidence. A completed job can still use output-only banding analysis.
If both the receipt and the creator marker were already missing before
upgrade, reconcile the job with external upload records before any retry.

Check polling rules that were already paused during a history reset on an
older installation. Such a reset could leave no record that confirmation
was needed. An empty history cannot tell you whether the files were already
processed. Compare the matching objects with prior jobs before resuming,
even if the console does not prompt. Keep the rule paused if that history
is uncertain. Future resets require confirmation for paused rules too.

For rollback, keep delivery paused and use compatible workers to settle any
pending cloud receipts. Older versions cannot read the new modes or account
bindings. Reconcile post-backup uploads and billable jobs before restoring
the verified backup with the matching previous release. Preserve detection
history to avoid submitting an upload twice.

## Prepare independent VOD timelines

`20261115100000_vod_input_timeline_preparation` adds `TIMELINE_PREPARE` to
`VodInputPreviewTask_kind_check`. The existing `PROBE`, `PREVIEW`, and
`IMAGE_PREPARE` values, other constraints, tenant policies and immutable-intent
trigger remain intact. It does not rewrite or delete existing rows. Apply it
before starting the new Web and Worker; the Prisma `String` type alone does
not show this PostgreSQL check constraint.

The two ALTERs run in one transaction. PostgreSQL takes an exclusive table
lock and validates the replacement check against existing rows. The migration
waits at most five seconds for its lock and allows at most thirty seconds per
statement; a failure rolls back both ALTERs. Pause writers as described above
and investigate lock contention or an unexpectedly large task table instead
of disabling the check. Actual lock duration depends on the existing table;
the integration/rehearsal timing is not a production measurement.

Old kinds remain readable and writable with the expanded constraint. Older
application versions do not understand new preparation requests or the new
plan provenance field. Stop/cancel outstanding preparations and preserve a
database backup before rolling back code. Do not start an older Worker against
new preparation history: its preview cleanup does not retain those receipts.
Keep a compatible Worker, or restore the separately verified pre-upgrade
database under the normal closed-admission rollback procedure. Do not shrink
the constraint or delete new history merely to make an older reader start.

New code keeps preparation receipts after editor expiry so retained job
retries can recheck their source/output identities. Local scratch is removed;
customer storage DELETE permission is not added. A canceled/failed upload may
leave a uniquely owned object. Its task records `preparationCleanup` with the
object prefix and attempt ID for later inspection. Remote orphan collection
requires a separate ownership-aware cleanup feature.

## Enable Library editing and derived sources

`20261101000000_library_editing` adds six tenant-scoped editing tables and the
`LibrarySource.sourceKind` discriminator. Existing sources become `VOD_JOB` and
retain their job provenance. Derived renders have artifact provenance; their
`originalJobId`, `encodingId` and `accountId` remain null.

Stop all old web/worker processes and other source readers before deploying
writers that create `DERIVED_RENDER`. Apply the migration, replace every reader
and analysis sweeper with a source-kind-aware version, then reopen admission.
Do not mix an old analysis worker with derived-source writes. The migration is
additive for existing VOD data, but an old image cannot interpret derived rows.

Verify the six tables' forced organization RLS, tenant-bound foreign keys, source
kind check and immutable edit/artifact guards from the migration. Confirm that
existing VOD sources still have their original IDs. Test a synthetic clip through
material preparation, saved revision, preview, export and Library playback before
admitting real editing work. Reset deliberately blocks dependent categories while
editing records exist. For rollback after derived writes, preserve all output
identities and restore a verified pre-upgrade snapshot with matching old images;
do not relabel a derived row as a VOD job.

`20261101010000_render_artifact_recovery` separately records the pending artifact
attempt token, so changing a render lease does not lose a completed output that
has not yet been adopted. It backfills UUID lease tokens on existing VALIDATING
runs. Replace workers before reopening editing admission; recovery of a sealed
output remains possible after the render-attempt budget is exhausted.

`20261101020000_media_output_credential` makes the editing material's output
credential a required, tenant-bound RESTRICT reference. It backfills from the
saved output locator and verifies prepared/output credential agreement. An
unresolvable or inconsistent historical locator aborts the migration; preserve
and investigate it rather than guessing the input credential or deleting data.
READY evidence is unlocked only inside the table-locked migration transaction
while this additional reference is backfilled, then its immutable trigger is
restored. Deploy the API that writes the new required field with this migration.

`20261101030000_analysis_binding` adds `LibraryAnalysisBinding` as a separate,
append-only proof for one organization/media-version/analysis-revision tuple.
Apply it before deploying binding writers. It does not backfill or UPDATE READY
media, immutable analysis, existing projects or artifacts. Keep the READY-media
immutable guard enabled. Same-organization composite foreign keys protect both
parents; the verifier separately checks their source identity and proof contents.

Use the migration wrapper so runtime-role/default grants are prepared before
and refreshed after deployment. Verify forced organization RLS, the unique tuple
index, both deferred tenant foreign keys, and rejection of every UPDATE,
including an identical proof or other no-op UPDATE. DELETE remains available
for explicit, child-first maintenance; neither parent cascades binding rows.
Selected reset counts and retains bindings with the protected editing chain and
continues to refuse Library/credential deletion while those records exist.

For an application rollback, retain the additive table and all proof rows. Stop
binding-dependent automatic generation until compatible readers are restored;
do not copy the proof into READY `probe` or drop proof history to run an old
image. A destructive database rollback requires the verified snapshot and its
matching image set described above.

`20261102000000_content_production` adds tenant-scoped
`LibraryEvidenceReceipt`, `LibraryMediaTask`, `LibraryImageAsset` and
`EditProjectResource`. It also links editor-confirmed analysis associations to
their immutable receipt. Apply it through the migration wrapper before replacing
all web and worker images together. Old images cannot execute these tasks or read
composition documents. Do not mix old workers with the new task queues.

This migration does not rewrite existing analysis, prepared sources, edit
documents, revisions or MP4 artifacts, and does not attest historical AISA JSON.
Check forced RLS, tenant-bound foreign keys, immutable receipts/assets/task
intent, terminal task protection and project resource references. Exercise source
preparation, generation, caption/tracking tasks and a composition export in an
isolated database before reopening admission.

Job deletion and job-history reset retain jobs referenced by input or analysis
receipts. The application reports `JOB_LIBRARY_EVIDENCE_REFERENCES` instead of
discarding those records; bulk deletion skips retained jobs and processes other
eligible items. Library and credential reset also retain the full editing chain.
For rollback, preserve the additive tables and all files, close production-task
admission and restore compatible images. Never remove evidence to make an older
image accept the database.

## Preserve verification resume links

Before `20260830130000_verification_seal_authority`, run this while every writer
is paused, **before any other repair UPDATE or pending migration**:

```sql
SELECT
  count(*) FILTER (WHERE current."resumedFromRunId" IS NOT NULL) AS resume_links,
  count(*) FILTER (WHERE current."resumedFromRunId" IS NOT NULL
                    AND prior.id IS NOT NULL) AS resolvable,
  count(*) FILTER (WHERE current."resumedFromRunId" IS NOT NULL
                    AND prior.id IS NULL) AS unresolved
FROM "VerificationRun" AS current
LEFT JOIN "VerificationRun" AS prior
  ON current."resumedFromRunId" = prior."runId";
```

Save these counts privately. Abort if `unresolved <> 0`: repair or explicitly
preserve each historical link first. The migration converts resolvable text
links to `resumedFromId` and drops the old column. Afterward, while writers remain
paused, require the non-null `resumedFromId` count to equal saved `resume_links`
and confirm `resumedFromRunId` is absent.

An image-only rollback across this boundary is unsafe. An emergency compatibility
bridge, with all writers still stopped, is:

```sql
BEGIN;
ALTER TABLE "VerificationRun"
  ADD COLUMN IF NOT EXISTS "resumedFromRunId" TEXT;
UPDATE "VerificationRun" AS current
SET "resumedFromRunId" = prior."runId"
FROM "VerificationRun" AS prior
WHERE current."resumedFromId" = prior."id";
COMMIT;
```

This restores only that column's compatibility; it does not reverse data changes
or runtime semantics. Full rollback requires the verified pre-upgrade snapshot
and exact old image set. First terminate and verify cleanup of external resources
created since the backup, so restoring the database does not lose their identifiers.

Keep old signing keys in `VERIFY_SEAL_KEYS` when rotating the active
`VERIFY_SEAL_KEY_ID`; earlier signed evidence needs its original key. Release-mode
verification requires an active key ID and matching private key material. Never
store signing secrets in the database or public evidence.

## Recover lost schedule dispatches

Before `20260829130000_live_schedule_dispatch_outbox`, identify already-fired
START/STOP actions that may never have reached the queue:

```sql
SELECT s.id, s.action, s.note, s."fireAt", s."firedAt",
       c.id AS "liveChannelId", c.name AS channel, c.status,
       c."provisionClaimedAt"
FROM "LiveSchedule" s
JOIN "LiveChannel" c ON c.id = s."liveChannelId"
WHERE s.status = 'FIRED'
  AND s."firedAt" < now() - interval '15 minutes'
  AND ((s.action = 'START' AND c.status = 'PROVISIONING')
    OR (s.action = 'STOP' AND c.status = 'STOPPING'))
ORDER BY s."firedAt";
```

Allow longer than 15 minutes if normal provisioning/stopping takes longer.
For START, a null `provisionClaimedAt` also indicates that no provisioning job
took the lease. Zero rows need no action. For confirmed lost dispatches, either
resolve them through the channel controls before maintenance and repeat the
query, or save their IDs and, immediately after migration, reopen only those rows:

```sql
UPDATE "LiveSchedule" SET "dispatchedAt" = NULL WHERE id IN ('<confirmed-id>');
```

The new dispatcher requeues them after startup. The migration otherwise stamps
all historical FIRED rows as dispatched, permanently removing this distinction.
This query cannot identify lost slate/feeder actions because they leave no
channel-state signature. Inspect their schedule, insertion, and feeder records;
expired windowed actions are missed rather than played late.

## Bind armed schedules to the current broadcast

For `20260830010000_schedule_run_generation_and_source_seal`, inspect ARMED
schedules on RUNNING channels and each channel's latest run before migration.

```sql
SELECT s.id, s.action, s."fireAt", c.name AS channel, c.status,
       r.id AS "currentRunId", r.seq, r.status AS "runStatus"
FROM "LiveSchedule" s
JOIN "LiveChannel" c ON c.id = s."liveChannelId"
JOIN LATERAL (
  SELECT id, seq, status FROM "LiveChannelRun"
  WHERE "liveChannelId" = c.id ORDER BY seq DESC LIMIT 1
) r ON TRUE
WHERE s.status = 'ARMED' AND c.status = 'RUNNING'
ORDER BY c.name, s."fireAt";
```

Zero rows need no action. Existing rows default to lazy binding, so leaving them unchanged is safe.
Only if every selected row belongs to the broadcast currently on air, bind it
after migration:

```sql
UPDATE "LiveSchedule" s
SET "liveChannelRunId" = r.id
FROM "LiveChannel" c
JOIN LATERAL (
  SELECT id FROM "LiveChannelRun"
  WHERE "liveChannelId" = c.id ORDER BY seq DESC LIMIT 1
) r ON TRUE
WHERE s."liveChannelId" = c.id AND s.status = 'ARMED'
  AND c.status = 'RUNNING' AND s."liveChannelRunId" IS NULL;
```

Do not bind stopped channels to their last completed run. If only some rows
belong to the current broadcast, restrict the UPDATE to their inspected IDs.
Historical feeder source-version fields remain null: the original object bytes
cannot be recovered from a storage location alone.

## Establish a single feeder publisher

Before `20260830070000_feeder_publisher_claim`, close feeder create/stage/commit
and scheduler dispatch, then drain and stop **every** old publisher-capable
worker. This migration has no supported rolling handoff. If a maintenance pause
is impossible, do not apply it using a mixed-version rollout.

Run the duplicate scan while admission remains closed:

```sql
SELECT "liveChannelId", string_agg(id::text, ', ' ORDER BY "createdAt") AS candidates,
       count(*)
FROM "FeederSession"
WHERE status = 'PUSHING'
   OR (pid IS NOT NULL AND "processGoneAt" IS NULL)
   OR ("startedAt" IS NOT NULL AND "processGoneAt" IS NULL)
GROUP BY "liveChannelId" HAVING count(*) > 1;
```

At most one candidate per channel may retain a claim. Stop other processes on
the host that owns their PID, using the feeder stop action before the writer
pause if needed. Only if a host no longer exists may an operator attest process
termination by setting `processGoneAt`, clearing `pid`/`ownerHost`, and recording
the host, time, operator, and checked inventories in the row's error note.
Never invent process-gone evidence for a running host. STOPPED/ERROR status or a
missing PID alone does not prove termination.

Only after establishing that proof, apply the row-level repair:

```sql
UPDATE "FeederSession"
SET "processGoneAt" = now(), "pid" = NULL, "ownerHost" = NULL,
    "error" = COALESCE("error" || ' — ', '') ||
      'host <name> decommissioned <date>; process gone; inventories <checked>; operator <name>'
WHERE id = '<proven-gone-session-id>';
```

For legacy candidates with no owner/PID, first verify all possible publisher
runtimes are stopped and no ffmpeg remains, and require zero nonterminal rows
(`status NOT IN ('STOPPED', 'ERROR')`) and zero present PIDs. Only then attest
individually as above. Repeat the scan
and candidate count; both duplicate-channel and remaining legacy-candidate
counts must be zero before migration in this all-stopped repair case.

The migration transaction backfills claims and refuses duplicates. Afterward,
read `FeederSession_one_publisher_claim_per_channel` from `pg_indexes`, verify it
is valid, and check held claims against the candidates that were retained.
Start only claim-aware workers before reopening admission.

## Enable feeder attempt records

For `20260830080000_feeder_push_attempt`, keep feeder create/stage/commit paused,
apply the migration, verify `FeederPushAttempt` and its unique index, and replace
every publisher-capable worker before resuming.

In the first non-production feeder check, require one attempt row per process
spawn, `evidenceNotBefore >= startedAt`, no `providerAcceptedAt` until a provider
sample at or after that boundary, and `endedAt` plus exit code or signal for
each exited process. An old worker can publish without these records and must
not remain active.

## Preserve nonzero restart counters

Before `20260901020000_prisma_schema_drift_reconciliation`, require both counts
to be zero while writers are stopped:

```sql
SELECT count(*) FROM "FeederSession" WHERE "restartCount" <> 0;
SELECT count(*) FROM "LiveChannelRun" WHERE "encoderRestartCount" <> 0;
```

Abort on any nonzero value; preserve and explain that evidence before a separate
reviewed data migration. Do not zero values to bypass the guard. After migration,
confirm both columns are absent and the three renamed indexes and one renamed
foreign key use the exact target names in the migration, with no old truncated
names remaining. Require clean migration status and schema diff.

## Fence verification recovery

Before `20260901040000_verification_run_recovery_fence`, keep every writer pause
in force, close `verify run` and `verify recover`, and stop all pre-fence verifier
processes, including detached CLI sessions and host workers. Abort if their
absence cannot be established from the image/process inventory.

After migration, read back exactly `recoveryOwner`, `recoveryLeaseUntil`, and
`recoveryGeneration` on `VerificationRun`. The generation must be integer,
NOT NULL, default 0; the two lease columns must be nullable. Require clean
migration status and schema diff before starting only fence-aware images and
reopening verification. A rollback to pre-fence verification requires the
verified database snapshot and matching old image set, with verification closed
until both are restored.

## Enable S3 watch-folder events

`20261211191000_s3_watch_folder_events` adds the `WatchTriggerMode` enum, rule
trigger, enable and token fields, per-object S3 upload identity, and PostgreSQL
notification functions and triggers. The native automatic updater defers this
migration. Its migration check examines all migrations added since the
installed application revision, including already applied SQL. Use the
[database upgrade procedure](#before-upgrading-an-existing-database) to apply
the migration and advance the installed Web and Worker revision together.

Keep watch-folder admission paused through the database backup and migration.
From the built candidate checkout, use the migration wrapper with the private
administrator environment.

```sh
pnpm --filter @bitovp/db db:migrate:deploy --admin-env /absolute/private/path/.env.migrate
```

Check migration status and the schema diff. Verify the `POLL` mode on existing
rules and the notification triggers against the SQL migration. On an isolated
database, check that a committed S3 receipt wakes the worker and a duplicate
delivery preserves the same tracked object. The receipt also survives rule or
history deletion attempts while its encoding job is queued, running or
waiting for QC, and while a linked VOD measurement is pending or running.
Verify that these attempts return HTTP 409. A VOD measurement in progress
must remain linked to its parent. An automatic report that a surviving job
can still need for QC or retry remains protected. A reset can remove a
terminal report and its idle parent together in one transaction.
Start compatible Web and Worker processes before sending AWS notifications to
the updated installation.

An event rule uses `eventEnabled` for its operating state and stores `false`
in the legacy `enabled` field. An older worker reads the legacy field and
leaves the rule out of its polling sweep. For rollback, pause S3 delivery and
record accepted objects and linked encoding jobs before replacing writers.
Use a verified pre-upgrade backup and matching old Web and Worker revisions
if restoring the old schema. Reconcile post-backup jobs before replaying
notifications or resuming watch-folder admission.

## Schema checks and migration mismatches

`prisma migrate status` alone does not prove schema equality or detect every
checksum mismatch. A schema diff also cannot establish historical INSERT,
UPDATE, or DELETE effects, and the Prisma datamodel does not represent every
partial index, trigger, function, or CHECK constraint. Inspect these objects in
both directions against committed migrations.

Comment corrections also change a migration file's checksum even when its SQL
is unchanged. A successful `migrate deploy` does not prove historical checksums
match. Compare the statements and test the upgrade on a restored copy.

Do not reset a database containing required history or edit migration bookkeeping
merely to silence a mismatch. Establish schema equivalence, inspect hand-written
objects and data effects, preserve a verified backup, and resolve the specific
divergence. `migrate resolve --applied` records a migration as applied; it does
not execute its SQL.

## Reconcile delayed VOD clipping results

Apply `20261213135000_clip_delivery_wait` before starting the new Web and Worker.
This nullable observation starts at the first complete terminal listing. It does
not backdate old jobs to their creation time. A confirmed empty listing after
five minutes with no previously seen clip settles as “No matching clips”.
The worker records observed IDs before it requests renders. Missing delivery
evidence after 30 minutes fails the operation and preserves verified renders,
even when render reads keep failing. If the job returns to QUEUED or RUNNING,
the worker retains the IDs and restarts the timer at the next complete terminal
listing. An unsuccessful listing cannot prove absence. Keep the column during rollback.
This change leaves the provider release switch paused.
