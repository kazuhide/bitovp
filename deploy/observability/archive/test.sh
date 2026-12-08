#!/usr/bin/env bash
# Run by ../sql/test.sh with its network-isolated source. The archive owns
# another PGDATA and a separate role catalog, on the same loopback namespace.
set -euo pipefail
source_container=${1:?Pass the disposable source container from ../sql/test.sh}
dir=$(cd "$(dirname "$0")" && pwd)
image=$(docker inspect --format '{{.Image}}' "$source_container")
archive=$(docker create --network "container:$source_container" --tmpfs /var/lib/postgresql/data \
  -e PGPORT=5434 -e POSTGRES_HOST_AUTH_METHOD=trust -v "$dir:/archive:ro" -v "$dir/../sql:/sql:ro" "$image" -p 5434)
trap 'docker rm -fv "$archive" >/dev/null' EXIT
docker start "$archive" >/dev/null
for ((i=0; i<60; i++)); do
  if docker exec "$archive" pg_isready -h 127.0.0.1 -p 5434 -U postgres >/dev/null; then break; fi
  sleep 1
done
source_sql() {
  docker exec -i "$source_container" psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d postgres "$@"
}
archive_sql() {
  docker exec -i "$archive" psql -XqAt -v ON_ERROR_STOP=1 -U "$1" -d postgres "${@:2}"
}
org=00000000-0000-4000-8000-000000000001
other=00000000-0000-4000-8000-000000000002
owner=bitovp_archive_owner
archive_sql postgres <<'SQL'
CREATE ROLE bitovp_archive_owner LOGIN;
ALTER DATABASE postgres OWNER TO bitovp_archive_owner;
CREATE ROLE bitovp_grafana LOGIN;
CREATE DATABASE bitovp_archive_sibling;
SQL
# Both archive logins have grants in postgres. HBA must also prevent
# reaching sibling databases where independent PUBLIC grants can exist.
docker exec -i -u postgres "$archive" sh -ec '
  f="$PGDATA/pg_hba.conf"
  { cat; cat "$f"; } > "$f.test"
  mv "$f.test" "$f"
  pg_ctl reload -D "$PGDATA" >/dev/null
' <<'HBA'
local postgres bitovp_archive_owner,bitovp_grafana trust
local all bitovp_archive_owner,bitovp_grafana reject
host postgres bitovp_archive_owner,bitovp_grafana 127.0.0.1/32 trust
host all bitovp_archive_owner,bitovp_grafana 0.0.0.0/0 reject
host all bitovp_archive_owner,bitovp_grafana ::0/0 reject
HBA
archive_sql postgres -1 -v runtime_role="$owner" -f /sql/harden-large-objects.sql
archive_sql "$owner" -v organization_id="$org" -f /archive/init.sql
archive_sql "$owner" <<'SQL'
UPDATE bitovp_monitor.archive_status SET retention_days=36500;
GRANT USAGE ON SCHEMA bitovp_monitor TO bitovp_grafana;
GRANT SELECT ON ALL TABLES IN SCHEMA bitovp_monitor TO bitovp_grafana;
SQL
source_sql -v reader=bitovp_grafana_second -v org="$other" -f /sql/add-reader.sql >/dev/null

service_file() {
  docker exec -i "$archive" sh -c 'umask 077; cat > /tmp/test-services' <<EOF
[bitovp_monitor_source]
host=127.0.0.1
port=${2:-5432}
user=$1
dbname=postgres
[bitovp_monitor_archive]
host=127.0.0.1
port=5434
user=$owner
dbname=postgres
EOF
}
sync_archive() {
  docker exec -e PGSERVICEFILE=/tmp/test-services "$archive" sh /archive/sync.sh >/dev/null
}
expect() {
  local actual
  actual=$(archive_sql "$owner" -c "$2")
  if [[ "$actual" != "$1" ]]; then
    echo "Expected $1, got $actual: $2" >&2
    return 1
  fi
}
must_fail() {
  local expected=$1 failure
  shift
  if failure=$("$@" 2>&1); then
    echo "Expected failure: $expected" >&2
    return 1
  fi
  if [[ "$failure" != *"$expected"* ]]; then
    echo "Unexpected failure: $failure" >&2
    return 1
  fi
}
service_file bitovp_grafana
expect f "SELECT bool_or(has_function_privilege('bitovp_grafana',oid,'EXECUTE')) FROM pg_proc
  WHERE pronamespace='pg_catalog'::regnamespace AND proname IN ('lo_creat','lo_create','lo_from_bytea','lo_import')"
for role in "$owner" bitovp_grafana; do
  must_fail 'pg_hba.conf rejects connection' docker exec "$archive" psql -Xw -h 127.0.0.1 -p 5434 \
    -U "$role" -d bitovp_archive_sibling -c 'SELECT 1'
done
sync_archive
expect 4 'SELECT count(*) FROM bitovp_monitor.receipts'
expect 3 'SELECT count(*) FROM bitovp_monitor.streams'
expect 1 'SELECT count(*) FROM bitovp_monitor.events'
python3 "$dir/../tests/test_dashboard_sql.py" "$archive"

# Queue two real copiers behind a held destination lock. Any copier that
# captured its source before blocking would miss this channel rename.
docker exec -id -e PGAPPNAME=archive-test-gate "$archive" psql -Xqw -v ON_ERROR_STOP=1 \
  -U "$owner" -d postgres -c 'BEGIN' -c 'SELECT singleton FROM bitovp_monitor.archive_status FOR UPDATE' \
  -c '\! while test ! -f /tmp/release-archive-gate; do sleep 0.1; done' -c 'COMMIT'
wait_for_activity() {
  local condition=$1 expected=$2
  for ((attempt=0; attempt<100; attempt++)); do
    if [[ $(archive_sql postgres -c "SELECT count(*) FROM pg_stat_activity WHERE $condition") == "$expected" ]]; then
      return 0
    fi
    sleep 0.1
  done
  echo "Archive lock wait failed: $condition" >&2
  return 1
}
wait_for_activity "application_name='archive-test-gate' AND state='idle in transaction' AND query LIKE 'SELECT singleton%'" 1
sync_archive & first=$!
sync_archive & second=$!
wait_for_activity "usename='bitovp_archive_owner' AND wait_event_type='Lock' AND query LIKE 'SELECT singleton%'" 2
source_sql -v org="$org" <<'SQL'
UPDATE public."LiveChannel" SET name='updated while queued' WHERE "organizationId"=:'org';
SQL
docker exec "$archive" touch /tmp/release-archive-gate
wait "$first"
wait "$second"
expect 'updated while queued' 'SELECT channel_name FROM bitovp_monitor.runs'

# Preserve a genuine snapshot for replay after the next successful cycle.
docker exec -e PGSERVICEFILE=/tmp/test-services -e PGSERVICE=bitovp_monitor_source "$archive" sh -ec \
  'umask 077; mkdir /tmp/older; cd /tmp/older; psql -Xqw -v ON_ERROR_STOP=1 -f /archive/read.sql'
sync_archive
expect 4 'SELECT count(*) FROM bitovp_monitor.receipts'
last_sync=$(archive_sql "$owner" -c 'SELECT last_sync_at FROM bitovp_monitor.archive_status')

# This poll becomes visible later but has an earlier receive time than
# rows already copied. Its run status and data must commit together.
source_sql -v org="$org" <<'SQL'
UPDATE public."LiveChannelRun" SET status='STOPPED',"endedAt"='2025-01-01 01:00:00' WHERE "organizationId"=:'org';
INSERT INTO public."LiveHeartbeat"(id,"organizationId","liveChannelId","liveChannelRunId",at,"createdAt",raw,deltas)
SELECT gen_random_uuid(),"organizationId","liveChannelId",id,'2025-01-01 00:00:07','2025-01-01 00:00:08',
  '{"timestamp":"2025-01-01T01:23:00Z","output":{"segments":{"totalProcessingStatsMs":{"max":23}}}}','{}'
FROM public."LiveChannelRun" WHERE "organizationId"=:'org';
SQL
archive_sql "$owner" -c 'ALTER TABLE bitovp_monitor.receipts ADD CONSTRAINT test_target_failure CHECK (segment_max_ms <> 23)'
must_fail test_target_failure sync_archive
expect CREATED 'SELECT status FROM bitovp_monitor.runs'
expect "$last_sync" 'SELECT last_sync_at FROM bitovp_monitor.archive_status'
archive_sql "$owner" -c 'ALTER TABLE bitovp_monitor.receipts DROP CONSTRAINT test_target_failure'
sync_archive
expect STOPPED 'SELECT status FROM bitovp_monitor.runs'
expect 5 'SELECT count(*) FROM bitovp_monitor.receipts'
expect 1 "SELECT count(*) FROM bitovp_monitor.receipts WHERE segment_max_ms=23 AND sampled_at IS NULL AND observed_at IS NULL AND received_at='2025-01-01T00:00:08Z' AND poll_started_at='2025-01-01T00:00:07Z'"
sync_archive
expect 5 'SELECT count(*) FROM bitovp_monitor.receipts'
last_sync=$(archive_sql "$owner" -c 'SELECT last_sync_at FROM bitovp_monitor.archive_status')

must_fail 'stale snapshot' docker exec -e PGSERVICEFILE=/tmp/test-services -e PGSERVICE=bitovp_monitor_archive "$archive" \
  sh -ec 'cd /tmp/older; psql -Xqw -v ON_ERROR_STOP=1 -f /archive/write.sql'
service_file bitovp_grafana_second
must_fail 'Source organization mismatch' sync_archive
service_file nonexisting_test_source_login
must_fail 'Source snapshot capture failed' sync_archive
expect "$last_sync" 'SELECT last_sync_at FROM bitovp_monitor.archive_status'
expect 1 'SELECT count(*) FROM bitovp_monitor.runs'
expect STOPPED 'SELECT status FROM bitovp_monitor.runs'

# Remove source measurements. An archival reconciliation keeps every
# previously copied observation until the destination retention expires.
service_file bitovp_grafana
source_sql -v org="$org" <<'SQL'
DELETE FROM public."LiveHeartbeat" WHERE "organizationId"=:'org';
DELETE FROM public."WebhookEvent" WHERE "organizationId"=:'org';
SQL
sync_archive
expect 5 'SELECT count(*) FROM bitovp_monitor.receipts'
archive_sql "$owner" -c 'UPDATE bitovp_monitor.archive_status SET retention_days=1'
sync_archive
for table in events streams receipts runs; do
  expect 0 "SELECT count(*) FROM bitovp_monitor.$table"
done

# The source retains legacy terminal runs with NULL endedAt. Reconciliation
# must not republish these indefinitely after their last evidence expires.
for status in STOPPED ERROR; do
  source_sql -v org="$org" -v status="$status" <<'SQL'
UPDATE public."LiveChannelRun" SET status=:'status',"endedAt"=NULL WHERE "organizationId"=:'org';
SQL
  sync_archive
  expect 0 'SELECT count(*) FROM bitovp_monitor.runs'
done

# An open run can disappear after deletion or a source-side restore. Only
# successful snapshots change its observed state. Reappearance restores it.
source_sql -v org="$org" <<'SQL'
UPDATE public."LiveChannelRun" SET status='RUNNING',"endedAt"=NULL WHERE "organizationId"=:'org';
CREATE TABLE saved_test_run AS SELECT * FROM public."LiveChannelRun" WHERE "organizationId"=:'org';
INSERT INTO public."LiveHeartbeat"(id,"organizationId","liveChannelId","liveChannelRunId",at,"createdAt",raw,deltas)
SELECT gen_random_uuid(),"organizationId","liveChannelId",id,now()-age,now()-age,'{"ingest":{"status":"CONNECTED"}}','{}'
FROM saved_test_run CROSS JOIN unnest(ARRAY[interval '0 days', interval '2 days']) age;
SQL
archive_sql "$owner" -c 'UPDATE bitovp_monitor.archive_status SET retention_days=30'
sync_archive
expect RUNNING 'SELECT status FROM bitovp_monitor.runs'
expect 2 'SELECT count(*) FROM bitovp_monitor.receipts'
last_sync=$(archive_sql "$owner" -c 'SELECT last_sync_at FROM bitovp_monitor.archive_status')
archive_sql "$owner" -c 'UPDATE bitovp_monitor.archive_status SET retention_days=1'
# An unused source port in the isolated network simulates an outage.
service_file bitovp_grafana 5435
must_fail 'Source snapshot capture failed' sync_archive
expect "$last_sync" 'SELECT last_sync_at FROM bitovp_monitor.archive_status'
[[ $(archive_sql bitovp_grafana -c 'SELECT count(*) FROM bitovp_monitor.receipts') == 1 ]]
expect RUNNING 'SELECT status FROM bitovp_monitor.runs WHERE source_missing_since IS NULL'
service_file bitovp_grafana
source_sql -v org="$org" <<'SQL'
DELETE FROM public."LiveChannelRun" WHERE "organizationId"=:'org';
SQL
sync_archive
expect UNOBSERVED 'SELECT status FROM bitovp_monitor.runs'
first_missing=$(archive_sql "$owner" -c 'SELECT source_missing_since FROM bitovp_monitor.runs')
[[ -n "$first_missing" ]]
sync_archive
expect "$first_missing" 'SELECT source_missing_since FROM bitovp_monitor.runs'
source_sql -c 'INSERT INTO public."LiveChannelRun" SELECT * FROM saved_test_run'
sync_archive
expect RUNNING 'SELECT status FROM bitovp_monitor.runs WHERE source_missing_since IS NULL'
source_sql -v org="$org" <<'SQL'
DELETE FROM public."LiveChannelRun" WHERE "organizationId"=:'org';
SQL
sync_archive
archive_sql "$owner" -c "UPDATE bitovp_monitor.runs SET source_missing_since=now()-interval '2 days'"
sync_archive
expect UNOBSERVED 'SELECT status FROM bitovp_monitor.runs'
archive_sql "$owner" -c "UPDATE bitovp_monitor.receipts SET received_at=now()-interval '2 days'"
sync_archive
expect 0 'SELECT count(*) FROM bitovp_monitor.runs'
echo 'Archive sync: concurrent ordering, restricted roles, dashboard, retry, late row, rollback, identity, source disappearance/reappearance, terminal and source-outage retention passed.'
