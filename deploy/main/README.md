# Native production updates from main

This on-demand systemd service is for an existing native Linux deployment. It
deploys the current `main` SHA after the checks required by the branch ruleset
and the database upgrade rehearsal succeed for that SHA. A newer push during
the build supersedes that candidate. Packaged releases and Git tags have their
own release process. A GitHub Actions notification can start the same verifier
after the required checks finish.

The updater builds with the native Node and Corepack installation under
`/opt/bitovp/node`. The build user has its own package cache and no access to
production credentials. Web and Worker run from a retained, root-owned package
under `/opt/bitovp/maintenance-releases`.

## Configure the existing host

The host needs Python 3.11 or newer with the tar extraction security backport,
systemd, nftables, iproute2 and the native PostgreSQL and Redis tools. Web and
Worker must use the
`bitovp-web.service` and `bitovp-worker.service` units. Each gets `REDIS_URL`
and `DATABASE_URL` from its unit or from `/etc/bitovp/runtime.env`, which a
release links as `.env`. In that file, write each of the two exactly once on
its own `NAME=value` line without `export`, using only URL characters: no
spaces, `#`, `$` or backslashes, and percent-encode any such character in a
password. Keep it a regular UTF-8 file that the service account can read
through its primary group, and restart Web and Worker after changing either
value. Before a cutover the updater also asks Node's own reader, as the service
account, what a start would load, and does not begin the cutover when that
differs. When changing a systemd unit, drop-in or environment file, restart the
affected service as part of that change. The updater defers before closing
admission if one of the unit's configuration sources changed after the
running process started. The host configuration
names the installed workload guard and can enable the optional Grafana
dashboard. Save the host configuration in a private JSON file using this structure.

```json
{
  "repository": "kazuhide/bitovp",
  "web_host": "bitovp.example.com",
  "web_port": 3100,
  "public_probe": {"path": "/api/health", "status": 200},
  "workload_guard": "/etc/bitovp-maintenance/workload/production-workload-check.py",
  "upgrade_db": true,
  "grafana": {
    "user": "monitor",
    "service": "bitovp-monitor-prod.service",
    "port": 3301,
    "dashboard": "/var/lib/bitovp-monitor/config/dashboards/bitovp-live.json",
    "admin_password_file": "/var/lib/bitovp-monitor/secrets/admin-password",
    "observability": false
  }
}
```

Set `public_probe` to a read-only HTTPS path that traverses the production
ingress without interactive login, and to the expected HEAD response status.
The updater challenges the running native Web instance through that path and
verifies the matching response header. It also checks the origin database
health and the running Worker's Redis connections.

Set `aisa_sdk` to the separately installed native AISA SDK directory if the
host uses it. Set `workload_guard` to the root-owned workload verifier from the
last validated native deployment, with its adjacent SQL, queue verifier and
local historical witnesses. See the [operations guide](../../docs/OPERATIONS.md)
for the native backup, workload and smoke procedures. Grafana is disabled when
`grafana` is omitted. The socket, admin identity, heartbeat data source,
persistent configuration and reverse proxy belong to the host installation.
Use `observability: true` when the Bitmovin Observability data source is
provisioned. Manage Grafana binary upgrades, SQL views and source configuration
using [the observability guide](../observability/README.md).

Install the operator from a reviewed commit after merging it. Run the
eligibility check before starting the service.

```sh
sudo deploy/main/install.sh /path/to/private-host-config.json
sudo /usr/bin/python3 -EsB /usr/local/lib/bitovp-main-deploy/update.py --check
sudo systemctl start --no-block bitovp-main-deploy.service
```

Watch `journalctl -u bitovp-main-deploy.service`. `DEPLOYED` reports the SHA
after Web, Worker and the enabled dashboard have been checked. `WAIT_CI` means
a required check is pending or failed. `WAIT_DEPLOY` means the workload, open
Web connections or the schema need another check before cutover. Start the
service again when the condition clears. A failed SHA is eligible for another
attempt after one hour. A subsequent qualified main SHA is eligible immediately.
Before maintenance, pause event activation and let any active update finish.
Starting the service after an interrupted cutover restores the previous release. Install any revised root
operator explicitly under the same host procedure.

A run that fails with `RollbackPending` could not stop a candidate that did
not pass verification. That candidate stays installed, and every later run
fails the same way until one completes the rollback. Check
`bitovp-web.service`, `bitovp-worker.service` and
`/var/lib/bitovp-main-deploy/application-cutover.json`.

## Optional signed GitHub webhook

The [loopback receiver](./github_webhook.py) can wake the existing native
operator from a GitHub repository webhook. Use this option when an ephemeral
CI node cannot reach the host. Select one notification path. The installer
leaves existing listeners enabled and makes no changes to external routes.

1. On a host with the native operator prerequisites, provision a dedicated
   32-byte random secret encoded as 64 lowercase hexadecimal characters in
   `/etc/bitovp-main-deploy/github-webhook` (root only, mode 0600). Use the
   same **text** as the GitHub webhook secret, without a trailing newline.
   systemd supplies it through `LoadCredential`.
2. With native maintenance complete, pause delivery while installing the
   reviewed release. Run
   `sudo deploy/main/install.sh /etc/bitovp-main-deploy/config.json --github-webhook`.
   Verify `bitovp-main-webhook.socket` and `bitovp-main-deploy.path` are active.
3. Forward only HTTPS POST requests for the exact path
   `/hooks/bitovp/workflow-run` to `127.0.0.1:28416` on the same host.
   Use a trusted local reverse proxy, a rate limit, and a 1 MiB body limit.
   Preserve the raw JSON body, Content-Length, X-GitHub-Event and
   X-Hub-Signature-256. Disable chunked request forwarding. Keep other
   application paths behind their existing access controls.
4. In the repository webhook settings, enable TLS verification, choose
   `application/json`, and subscribe only to workflow runs. A correctly
   signed ping gets 204. Completions of the five supported main push
   workflows can return 202 even if a non-required step failed. A previous attempt, an unrelated event
   or a stale delivery gets 204. Signature checks cover the original bytes
   using [GitHub's signature format](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries).
   Prevent clock drift. The freshness window is ten minutes, allowing up to
   one minute of clock skew into the future.

Only a wake-up marker crosses into the updater. The deployment target is the
current main revision selected by the host. The receiver never supplies a
command or a checkout revision. A 202 acknowledges queueing only. Verify the
service journal, running commit and health after all checks complete. If
delivery failed, inspect GitHub's recent deliveries and redeliver within the
freshness window or run the normal on-demand check. To retire this route,
disable the webhook and proxy mapping, disable and stop
`bitovp-main-webhook.socket`, and retire its credential. Leave the shared path
and recovery units in place while the other receiver is in use.

## Start from GitHub check completion

The [Native production deploy workflow](../../.github/workflows/native-production-deploy.yml)
listens for completion of CI, Installed GUI, Offline media, Pages and Upgrade
rehearsal on same-repository pushes to `main`. It checks the current SHA and
its eligibility against the same GitHub rules and migration checks as the host.
The notification job runs only when the identity is configured and the
revision is eligible. When a new workflow provides a required check, add it to
the completion trigger.

1. On the existing tailnet, create the dedicated `tag:bitovp-ci-deploy`.
   Grant that tag access to the production host's Tailscale IPv4 address on
   `tcp:28415`. Check the effective policy for the tag, including wildcard
   rules, and verify that it has no access to other ports or hosts. Keep the
   existing host identity and policies for other consumers.
2. Create a [Tailscale federated identity](https://tailscale.com/docs/features/workload-identity-federation)
   for the GitHub Actions issuer `https://token.actions.githubusercontent.com`.
   Give it Auth Keys Write (`auth_keys`) and the dedicated tag. Match the
   repository ID `1424464142`, ref `refs/heads/main`, and workflow ref
   `kazuhide/bitovp/.github/workflows/native-production-deploy.yml@refs/heads/main`.
3. Install the operator from the reviewed and merged revision. Pass
   `--tailscale-trigger` with the existing native host configuration. This enables
   the event socket on the host's `tailscale0` interface and the systemd path unit.

   ```sh
   sudo deploy/main/install.sh /etc/bitovp-main-deploy/config.json --tailscale-trigger
   systemctl is-active bitovp-main-deploy-trigger.socket bitovp-main-deploy.path
   ```

4. Store the configured host's Tailscale IPv4 address in the
   `BITOVP_DEPLOY_TAILSCALE_IP` repository secret. Set
   `BITOVP_DEPLOY_TAILSCALE_AUDIENCE` and
   `BITOVP_DEPLOY_TAILSCALE_CLIENT_ID` repository variables to the federated
   identity's audience and client ID. The runner uses an ephemeral Tailscale
   node with short-lived identity credentials.
5. Run `gh workflow run native-production-deploy.yml --ref main` once.
   The workflow's acknowledgment confirms receipt of the request. Verify the
   final `DEPLOYED` or `CURRENT` entry in
   `journalctl -u bitovp-main-deploy.service` and compare `/api/health` to the
   qualified SHA.

The socket starts an unprivileged receiver. It looks up the connecting peer
through the local Tailscale daemon and accepts the dedicated deployment tag.
The receiver records one pending request. The root service records the claim
under the deployment lock before checking the latest `main`. A request
received during deployment remains pending until the service exits. A claim
survives an interrupted run and can be resumed on boot, on the next request,
or through a manual start. A deferred check or cutover completes the current
attempt. Use the workflow's manual dispatch after the condition clears.

For maintenance, disable the socket, path and boot recovery units, then let
any active deployment finish.

```sh
sudo systemctl disable --now bitovp-main-deploy-trigger.socket bitovp-main-deploy.path bitovp-main-deploy-resume.service
```

## Prepare the webhook inbox scanner

The native updater checks the queue declarations of both releases. Each
standard Worker must register the exact set declared in its own release,
including the VOD input preview queue and, in current releases, the verified
webhook inbox. Both the current invocation's journal and live Redis consumers
must agree. A dedicated QC worker needs separate qualification.

Before either release uses the inbox, provision a second protected scanner
beside the original `queue-drain.mjs` in the configured workload guard
directory. Keep the original scanner unchanged for prior releases. In a
private offline staging directory containing a copy of that scanner, apply
the reviewed [one-line change](./queue-drain-inbox.patch) and check both
digests. Set `source` to the absolute path of the reviewed checkout.

```sh
set -eu
test ! -e queue-drain-inbox.mjs
printf '%s  %s\n' d283acd83c5ed6ece477b1600fa58512b47d6bfa5d4568bc5987379ad50758c0 queue-drain.mjs | sha256sum -c -
patch --batch -F 0 -o queue-drain-inbox.mjs queue-drain.mjs "$source/deploy/main/queue-drain-inbox.patch"
printf '%s  %s\n' 7b79e22bb62b3c5189427ace694ca3beb6f5ab6081d042206c65610ba0641b46 queue-drain-inbox.mjs | sha256sum -c -
```

Pause activation, wait for any update to finish and have the operator
administrator install the verified `queue-drain-inbox.mjs` as a root-owned
regular file with mode 0644 in that directory. Install the matching updater.
Qualify both release checks and the recovery path before resuming activation.
A missing required scanner produces `QUEUE_INBOX_SCANNER_REQUIRED`. A changed
or unprotected scanner defers deployment. Keep both files through rollback.
The inbox can retain Redis metadata after the new consumer stops. Once
provisioned, the extended scanner checks all eleven namespaces on every drain,
including rollback and subsequent legacy maintenance. Pending inbox jobs,
unknown namespaces and active work still block cutover.

File QC and remediation use database leases. The updater also waits for
these jobs and any File QC publication to settle when the corresponding
migrations are recorded. The initial [File QC upgrade](../../docs/DATABASE-UPGRADES.md#upgrade-file-qc-on-native-linux)
requires coordinated maintenance.

### Recognize idle tenant sweeps

The Worker keeps a short-lived Redis entry after a periodic tenant sweep
finishes. An entry may outlive the Worker. Prepare the following additional
scanner in the same offline directory before deploying or retiring a Worker
that uses the sweep coordinator.

```sh
set -eu
test ! -e queue-drain-sweeps.mjs
printf '%s  %s\n' 7b79e22bb62b3c5189427ace694ca3beb6f5ab6081d042206c65610ba0641b46 queue-drain-inbox.mjs | sha256sum -c -
patch --batch -F 0 -o queue-drain-sweeps.mjs queue-drain-inbox.mjs "$source/deploy/main/queue-drain-sweeps.patch"
cat "$source/deploy/main/sweep-cooldown.mjs" >> queue-drain-sweeps.mjs
printf '%s  %s\n' e5d7cdc744c1d83f90a930af9d0d8f80269a137798af1c68e4fd2caae22e893f queue-drain-sweeps.mjs | sha256sum -c -
```

While activation is paused, install this third file with the same ownership
and mode as the inbox scanner. Keep both earlier files in place. Install the
matching updater and verify the protected files on both upgrade and rollback.
The updater checks all installed digests and uses the newest scanner in both
directions. Without this extension, sweep records defer deployment.

Only the seven named sweeps in [the cooldown check](./sweep-cooldown.mjs)
qualify. The scanner checks the organization UUID and reads the type, value
and remaining lifetime together. Only a string equal to `idle` with positive
time left within the sweep's limit is passive. An owner, an expired or
unrecognized record, or an incomplete read defers deployment. Retry once
the sweep settles. Preserve the records and all normal database and queue
checks. If the [coordinator](../../apps/worker/src/tenant/sweep-coordinator.ts)
or its callers change, recheck these limits and the scanner digest.

### Recognize hourly webhook counters

The receiver and Worker increment expiring Redis hashes for the delivery
panel. Earlier scanners treat them as unknown keys and defer deployment
for up to two hours after the last event. Leave the counters to expire.
Prepare the fourth scanner alongside the three pinned files.

```sh
set -eu
test ! -e queue-drain-counters.mjs
printf '%s  %s\n' e5d7cdc744c1d83f90a930af9d0d8f80269a137798af1c68e4fd2caae22e893f queue-drain-sweeps.mjs | sha256sum -c -
patch --batch -F 0 -o queue-drain-counters.mjs queue-drain-sweeps.mjs "$source/deploy/main/queue-drain-counters.patch"
cat "$source/deploy/main/webhook-counter.mjs" >> queue-drain-counters.mjs
printf '%s  %s\n' 0d0931caa9492424086fd6183b77e41092e1adeeffb3fc45635af7eb0d59c863 queue-drain-counters.mjs | sha256sum -c -
```

Pause activation, verify the updater is idle, install the new file with the
same owner and permissions as the sweep scanner and install the matching
updater. Retain all four files during application rollback. If restoring
the previous updater, expect the earlier deferral until the hashes expire.

The [counter check](./webhook-counter.mjs) uses Redis `EVAL_RO` for a bounded
read. Only hashes for a valid tenant UUID and the current or previous two UTC
hour buckets qualify. The remaining TTL must be positive and at most two hours.
Every field must match one of the [seven outcomes](../../packages/core/src/webhooks/delivery-counters.ts)
and hold a positive signed 64-bit count. Any extra field, read error, missing
predecessor or digest mismatch defers deployment. The queue, ownership and
database checks still run in both directions.

### Historical Live airings

An older failed run can have a different provider encoding from its current
channel. Keep both the original evidence packet and live records intact.
When a reviewed supplemental run list is installed, the drain also checks
superseded runs against the current channel audit and their own creation and
latest status receipts. Each run must match its account, encoding, terminal
state and time window. Later writes, ambiguous ownership and missing proof
defer the cutover. A prior run never certifies the channel.

For an audited maintenance window, an operator may set
`terminal_stop_witnesses` in the private deployment configuration to an
absolute, root-owned JSON file under protected directories. Its only keys
are `LiveChannel` and `LiveChannelRun`, each containing an array of reviewed
SHA-256 witness digests. Verify the terminal records and their independent
provider evidence before approving any additional digest. Do not populate
this file automatically from a failing check. A changed record needs another
review. Original paired error receipts remain comparable across the heartbeat
migration only while both new push observation fields are null.

## Cutover and database recovery

The updater checks workload before replacing the processes and again after
closing admission. The deployed native units retain their host configuration
across a restart. The admission fence uses the native Web unit's IPv4 loopback
listeners at 3100 and 3105 and reads its socket cgroup. It holds new TCP
connections while existing work drains, then holds new outgoing Web
connections during shutdown. For the legacy ingress, verification covers
observable connections and durable work records. A disconnected handler can
outlive its HTTP sockets. A cutover waits up to 60 seconds for open
connections to close and is deferred if one stays open. A client that keeps
reusing one connection, such as a page that polls every few seconds, defers
every attempt, and each attempt refuses new connections while it waits.

The updater reads the configured systemd stop timeout for each native unit.
It allows time for each signal phase, waits at least 65 seconds and caps the
stop wait at 15 minutes per unit. It renews the PostgreSQL and applicable Web
admission limits during the wait. Stop hooks or notifications can extend the
systemd job, so the updater verifies the unit state and empty cgroup before
applying or restoring an overlay. If a readiness check raises an error and
rollout or recovery times out, the systemd log includes the last error.

A candidate that fails verification is stopped before the previous release
restarts, and nothing about its Web defers that stop. The updater refuses new
connections to the two ports, gives open connections up to 20 seconds to
close, and then stops the Web with whatever remains. That Web can be
incomplete. It may listen on only one of the two ports, or be between restarts
with no process or cgroup. If the Web cgroup cannot be matched, the updater
fences the two ports alone and leaves outgoing Web connections unheld. Other
listeners, or a fence that cannot be installed, do not hold the stop back.
The workload guard and the database admission fence still apply. If either
defers the stop, the run fails with `RollbackPending`. When that happens after
the candidate Web has stopped, the Web is started again only while its Worker
is active.

Current cutover journals record the Redis endpoint digest and which services
load it from the runtime file. An older journal needs a running unit whose
settings match the recorded hash. The updater can identify a stopped peer
when its full settings hash matches the same environment with or without
the Redis setting and the configured Web `PORT`. Without an endpoint digest,
at least one unit must have inherited Redis from systemd.

If that evidence is missing, recovery remains pending. Pause activation,
retain the journal and keep any surviving unit running. In a maintenance
window compare both unit configurations, the runtime file and the approved
pre-cutover configuration. Restore the original queue settings before
retrying recovery. If neither unit can supply evidence, use the manual
recovery procedure for the recorded release and database ledger. Keep Web
admission closed until the Worker is connected to the verified queue.

Verified app cutover and Grafana promotion are independently recoverable. A Grafana error restores its previous dashboard and leaves the
verified app running. The dashboard promotion is retried on the next eligible
attempt.

Automatic database migration is opt-in. It accepts only compatible additive
columns under its supported SQL contract. The operator verifies the migration
ledger, rehearses from a protected PostgreSQL backup and keeps that root-only recovery
copy on the host before applying pending migrations. Maintain the encrypted
off-host backup schedule described in the operations guide. Schedule other migrations separately using
the operations guide. If app health fails during cutover, restore the previous
app against the verified compatible schema. Consult the journal before manual
recovery. Operator-owned old releases are retained for rollback.

## Retire a public dev installation

On a host that ran the previous dev installation, disable the dev timer and
wait for any in-progress update service to exit.

```sh
systemctl --user disable --now bitovp-dev-main-update.timer
systemctl --user show bitovp-dev-main-update.service -p ActiveState
```

Once the update service is inactive, pause any enabled dev watch folders from
the dev settings. In **Schedule actions** on each dev live channel, cancel the
reserved actions that start work. These are channel starts and file inputs,
with the input switches and slate insertions of a broadcast that has not
started. Keep reserved stops so that running broadcasts end as planned. Leave
the Worker running while active encodings, feeders, storage inspections and
work already admitted to the dev queues finish. Check the dev PostgreSQL and
Redis for pending work. In particular, a watched object in `SUBMITTED` without
an encoding job still has a pending reservation. An `ARMED` live schedule other
than a `STOP` starts work when it comes due.

Check that the tunnel serves only the dev hostname. Once existing work has
drained, stop the dev tunnel to close public admission. An action can have been
reserved until that moment, so check the `ARMED` live schedules again and
cancel any that starts work through the dev loopback port. Let existing Web
connections drain and stop dev Web. Repeat the dev database and queue checks
before stopping the Worker and its dependencies. If work appears, or a reserved
stop is still due for a running broadcast, leave the Worker up until it
finishes. Stop and disable the dev-only units below.

```sh
systemctl --user stop bitovp-dev-main-web.service bitovp-dev-main-worker.service
systemctl --user disable --now bitovp-dev-main-tunnel.service bitovp-dev-llm-amd.service
systemctl --user stop bitovp-dev-main-postgres.service bitovp-dev-main-redis.service bitovp-dev-semantic-gateway.service
```

Preserve the dev data directory and the disabled units for recovery. Remove the
dev hostname's published route and corresponding DNS record at the tunnel
provider. Verify that the dev hostname no longer resolves and that both
production URLs still respond.

### Web deployment information

The native Web overlay records the deployment start as a Unix epoch in BITOVP_DEPLOYED_AT and the predecessor SHA in BITOVP_PREVIOUS_COMMIT. The values follow the overlay during a rollback. Installations without these optional values show the current commit alone. Updating the installed native deployment helper is a separate host operation. Settings queries the public upstream workflows only when a user requests them and displays the weekly build revision independently.
