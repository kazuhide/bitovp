# PostgreSQL data source for live monitoring

Run these scripts only for an installation using the optional Grafana dashboard. Use the bitovp database on PostgreSQL 17 and its trusted migration owner. The customer Compose stack keeps its database port on loopback. Use its private Docker network, or a private TLS connection from a separate monitoring host. The Grafana reader is a distinct login from the role that stores Grafana's own configuration.

## Prepare the database

Use psql connection profiles or a protected password file. The examples assume a configured service named `bitovp_migration`. Apply bitovp migrations before installing the views. Scripts run a single transaction and stop on error.

```sh
cd deploy/observability/sql
psql -X 'service=bitovp_migration' -f install.sql
```

The installer creates two schemas and an empty login-to-organization mapping. Pick a **new** login per bitovp organization. Use a private Grafana organization and dedicated data source for each group entitled to that organization's live data. Grafana users with data source access can issue their own SQL against all five granted views.

### Prepare privileges

PostgreSQL grants access to the `public` schema by default. bitovp migrations also define elevated application routines there. An ordinary table-level SELECT-only grant by itself would leave that inherited access intact. `add-reader.sql` checks the new login's effective privileges before committing. On a shared or customized database, ask the DBA to review schema access and routine grants. A customer that cannot isolate the login should skip direct database access.

For a **dedicated bitovp database**, an explicit optional adjustment is available:

```sh
psql -X 'service=bitovp_migration' -v runtime_role=bitovp_runtime -f harden-public.sql
```

This removes the cluster-wide pseudo-role PUBLIC's access to this database's `public` schema, preserves schema USAGE for the named bitovp runtime role, and moves PUBLIC EXECUTE privileges on existing privileged bitovp functions to that runtime role. It also changes this migration owner's function defaults in this database: new functions require explicit execute grants and new functions in `public` grant execute to the named runtime role. Use the same migration owner for future upgrades. Before applying, explicitly grant the necessary access to other legitimate consumers that relied on PUBLIC. Review grants again when installing other extensions or changing migration owners.

The hardener also restricts database-wide EXECUTE on the built-in large object creation functions, including both `lo_import` overloads. Only access formerly held through PUBLIC is granted to the named runtime role. This operation requires an administrator able to manage those function ACLs. On a managed database, arrange equivalent restrictions with its administrator before enabling a direct reader. [PostgreSQL large objects](https://www.postgresql.org/docs/17/lo-funcs.html)

Configure the PostgreSQL host and its private network so the data source login can authenticate only to the intended database from the intended Grafana service. On clusters with multiple databases, use database/role-specific `pg_hba.conf` entries (including a reject for this login on other databases before broader allow rules) or equivalent provider controls. A role's grants in one database do not control connections to sibling databases.

### Create a reader

```sh
psql -X 'service=bitovp_migration' \
  -v reader=bitovp_grafana -v org='<bitovp organization UUID>' -f add-reader.sql
psql -X 'service=bitovp_migration' -c '\password bitovp_grafana'
```

Use the bitovp organization's UUID, which can differ from the provider organization ID. Configure the PostgreSQL data source with the new username and password. Additional logins can use names such as `bitovp_grafana_studio`. Login reuse fails. The mapping checks both the name and OID of the authenticated connection. Do not use a transaction pooler configured to log every customer in as one forced backend user. Roles get a small connection limit and default query timeout; enforce stricter resource limits through the database/network if needed.

The dashboard reads these relations in `bitovp_monitor`:

| Relation | Contents |
|---|---|
| `identity` | Organization UUID bound to the authenticated data source |
| `runs` | Channel name and ID, run ID and sequence, encoding ID, status and UTC run bounds |
| `receipts` | One retained Poll or verified Push delivery per row, selected ingest/output measurements, receipt time and nullable provider sample time. Dropped/corrupt counters are cumulative. |
| `streams` | Per-receipt stream ordinal, media type, measured and nominal Mbps, provider rate and keyframe interval in milliseconds |
| `events` | Distinct first-connect, disconnect and reconnect events from retained samples |

The Push receiver stamps the receiver identity only on the heartbeat route. The views require this stamp, the verified flag, the persisted run binding, the matching encoding envelope, and receipt time at or after run creation. Legacy rows without recorded receiver identity are omitted. Missing provider timestamps and invalid metrics stay NULL. Poll-only deployments continue to expose retained Poll samples. Credentials, URLs, provider free text and raw envelopes stay outside the data source. The views read retained bitovp history in place. They do not add retention or archive deleted rows.

After a logical restore to a different cluster, recreate reader bindings against the restored cluster's logins. To retire a reader, first disable the data source, revoke login and terminate existing connections, remove its private mapping and grants, then drop the role. Remove the two monitoring schemas only after all data source consumers have been retired.

## Enable VOD views

Apply the application's File QC migration before extending the direct reader. Run this step as the same trusted migration owner that installed `bitovp_monitor.identity`. The VOD schema uses that view for each source relation. Existing Live grants are independent.

```sh
psql -X 'service=bitovp_migration' -f install-vod.sql
psql -X 'service=bitovp_migration' \
  -v reader=bitovp_grafana -v org='<bitovp organization UUID>' -f grant-vod-reader.sql
```

Run the grant as a PostgreSQL administrator with permission to lock the role catalog and grant access to the views. The grant matches the already-provisioned login and organization within one transaction. The granted views expose retained VOD status, timestamps and submitted priority, VMAF and File QC verdicts, and Bitmovin account display labels and usage buckets. Job titles, paths, provider credentials and full plans stay in the application database. A reader with VOD grants continues to use the same database and private connection controls.

To retire VOD access for that reader, revoke its SELECT grants on `bitovp_monitor_vod.jobs`, `bitovp_monitor_vod.file_qc`, `bitovp_monitor_vod.accounts`, and `bitovp_monitor_vod.usage_days` and its USAGE grant on `bitovp_monitor_vod`. Retire the VOD dashboard as part of the same change.

## Integration test

`bash deploy/observability/sql/test.sh` starts a disposable, network-isolated PostgreSQL 17 container, applies the repository migrations, and tests with a real dedicated reader connection. It also verifies the default PUBLIC privileges prevent unsafe provisioning and that an existing login cannot be rebound.
