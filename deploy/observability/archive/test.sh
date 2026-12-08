#!/usr/bin/env bash
# Run by ../sql/test.sh with its network-isolated source. The archive owns
# another PGDATA and a separate role catalog, on the same loopback namespace.
set -euo pipefail
source_container=${1:?Pass the disposable source container from ../sql/test.sh}
dir=$(cd "$(dirname "$0")" && pwd)
image=$(docker inspect --format '{{.Image}}' "$source_container")
archive=$(docker create --network "container:$source_container" --tmpfs /var/lib/postgresql/data \
  -e PGPORT=5434 -e POSTGRES_HOST_AUTH_METHOD=trust -v "$dir:/archive:ro" "$image" -p 5434)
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
SQL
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
port=5432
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
sync_archive
expect 4 'SELECT count(*) FROM bitovp_monitor.receipts'
expect 3 'SELECT count(*) FROM bitovp_monitor.streams'
expect 1 'SELECT count(*) FROM bitovp_monitor.events'
python3 "$dir/../tests/test_dashboard_sql.py" "$archive"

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
expect 1 'SELECT count(*) FROM bitovp_monitor.receipts WHERE segment_max_ms=23 AND sampled_at IS NULL'
sync_archive
expect 5 'SELECT count(*) FROM bitovp_monitor.receipts'
last_sync=$(archive_sql "$owner" -c 'SELECT last_sync_at FROM bitovp_monitor.archive_status')

must_fail 'stale snapshot' docker exec -e PGSERVICEFILE=/tmp/test-services -e PGSERVICE=bitovp_monitor_archive "$archive" \
  sh -ec 'cd /tmp/older; psql -Xqw -v ON_ERROR_STOP=1 -f /archive/write.sql'
service_file bitovp_grafana_second
must_fail 'Source organization mismatch' sync_archive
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
echo 'Archive source-to-target sync, real dashboard SQL, retry, late row, atomic failure, organization/snapshot checks and retention passed.'
