# Native production updates from main

This systemd timer is for an existing native Linux deployment. It checks the
public GitHub repository every five minutes. It deploys the current
`main` SHA after the checks required by the branch ruleset and the database
upgrade rehearsal succeed for that SHA. A newer push during the build
supersedes that candidate. Packaged releases and Git tags have their own
release process.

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
eligibility check before enabling the timer.

```sh
sudo deploy/main/install.sh /path/to/private-host-config.json
sudo /usr/bin/python3 -EsB /usr/local/lib/bitovp-main-deploy/update.py --check
sudo systemctl enable --now bitovp-main-deploy.timer
sudo systemctl start --no-block bitovp-main-deploy.service
```

Watch `journalctl -u bitovp-main-deploy.service` and
`systemctl list-timers bitovp-main-deploy.timer`. `DEPLOYED` reports the SHA
after Web, Worker and the enabled dashboard have been checked. `WAIT_CI` means
a required check is pending or failed. `WAIT_DEPLOY` means the workload, open
Web connections or the schema need another check before cutover. The host
retries a failed SHA after one hour. A subsequent qualified main SHA is
eligible immediately. In a maintenance window, stop the timer first and let an
active update finish. An update that is interrupted during a cutover can leave
Web and Worker stopped until the next run restores the previous release. Start
`bitovp-main-deploy.service` once if the timer is off. Install any revised
root operator explicitly under the same host procedure.

A run that fails with `RollbackPending` could not stop a candidate that did
not pass verification. That candidate stays installed, and every later run
fails the same way until one completes the rollback. Check
`bitovp-web.service`, `bitovp-worker.service` and
`/var/lib/bitovp-main-deploy/application-cutover.json`.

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

On a host that used the [previous dev deployment](../../docs/DEV-DEPLOYMENT.ja.md),
disable the dev timer and wait for an in-progress update service to exit.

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
