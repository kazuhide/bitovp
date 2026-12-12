#!/usr/bin/env bash
# Isolated fixture with the same PostgreSQL version and migrations as customer Compose.
set -euo pipefail
sql_dir=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$sql_dir/../../.." && pwd)
image='postgres:17.11-alpine@sha256:e5d2edd28b1f8d40a0a6c0c9cdc545b19b56a0d5d88f94bc11a97d970d4700d0'
container=$(docker create --network none --tmpfs /var/lib/postgresql/data \
  -e POSTGRES_HOST_AUTH_METHOD=trust -v "$sql_dir:/sql:ro" "$image")
trap 'docker rm -fv "$container" >/dev/null' EXIT
docker start "$container" >/dev/null
for ((i=0; i<60; i++)); do
  if docker exec "$container" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 1
done
psql_admin() { docker exec -i "$container" psql -Xq -v ON_ERROR_STOP=1 -U postgres -d postgres "$@"; }
export LC_ALL=C
cat "$root"/packages/db/prisma/migrations/*/migration.sql | psql_admin > /dev/null
psql_admin -f /sql/fixture.sql
psql_admin -f /sql/install.sql
add_reader() {
  psql_admin -v reader=bitovp_grafana -v org=00000000-0000-4000-8000-000000000001 -f /sql/add-reader.sql
}
if add_reader >/dev/null 2>&1; then
  echo 'Expected default PUBLIC privileges to block the reader' >&2
  exit 1
fi
psql_admin -v runtime_role=bitovp_runtime -f /sql/harden-public.sql
# Verify the large-object check independently of all schema grants.
psql_admin -c 'GRANT EXECUTE ON FUNCTION pg_catalog.lo_from_bytea(oid, bytea) TO PUBLIC'
if add_reader >/dev/null 2>&1; then
  echo 'Expected a PUBLIC large-object creation grant to block the reader' >&2
  exit 1
fi
psql_admin -1 -v runtime_role=bitovp_runtime -f /sql/harden-large-objects.sql
add_reader
if add_reader >/dev/null 2>&1; then
  echo 'Expected reusing a login to fail' >&2
  exit 1
fi
docker exec "$container" psql -Xq -v ON_ERROR_STOP=1 -U bitovp_grafana -d postgres -f /sql/verify.sql
python3 "$sql_dir/../tests/test_dashboard_sql.py" "$container"
psql_admin -f /sql/stream-fixture.sql
python3 "$sql_dir/../tests/test_dashboard_sql.py" "$container" --reordered
psql_admin -c 'DELETE FROM public."LiveHeartbeat" WHERE id IN (SELECT id FROM dashboard_stream_fixture_rows)'
psql_admin -c 'DELETE FROM public."WebhookEvent" WHERE id IN (SELECT id FROM dashboard_stream_fixture_push_rows)'
bash "$sql_dir/../archive/test.sh" "$container"
psql_admin -f /sql/broadcast-summary-fixture.sql
python3 "$sql_dir/../tests/test_dashboard_sql.py" "$container" --summary

# Exercise the opt-in VOD grant after a Live-only reader has already been installed.
psql_admin -f /sql/install-vod.sql
reader_psql() { docker exec "$container" psql -Xq -v ON_ERROR_STOP=1 -U bitovp_grafana -d postgres "$@"; }
if reader_psql -c 'SELECT * FROM bitovp_monitor_vod.jobs' >/dev/null 2>&1; then
  echo 'Expected an existing Live reader to require an explicit VOD grant' >&2
  exit 1
fi
if psql_admin -v reader=bitovp_grafana -v org=00000000-0000-4000-8000-000000000002 \
    -f /sql/grant-vod-reader.sql >/dev/null 2>&1; then
  echo 'Expected a mismatched reader organization to be rejected' >&2
  exit 1
fi
# Role DDL holds ROW EXCLUSIVE on pg_authid. A grant must fail closed
# while a concurrent role transaction can change the name's meaning.
psql_admin <<'SQL'
BEGIN;
LOCK TABLE pg_catalog.pg_authid IN ROW EXCLUSIVE MODE;
\! psql -Xq -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -U postgres -d postgres -v reader=bitovp_grafana -v org=00000000-0000-4000-8000-000000000001 -f /sql/grant-vod-reader.sql 2>&1 | grep -q 55P03
\if :SHELL_ERROR
SELECT 1 / 0;
\endif
ROLLBACK;
SQL
if reader_psql -c 'SELECT * FROM bitovp_monitor_vod.jobs' >/dev/null 2>&1; then
  echo 'Expected a concurrent role transaction to leave VOD grants absent' >&2
  exit 1
fi
echo 'Confirmed a concurrent role catalog writer blocks the VOD grant.'
psql_admin -v reader=bitovp_grafana -v org=00000000-0000-4000-8000-000000000001 \
  -f /sql/grant-vod-reader.sql
psql_admin -f /sql/install-vod.sql
psql_admin -f /sql/vod-fixture.sql
reader_psql -f /sql/verify-vod.sql
python3 -B "$sql_dir/../tests/test_vod_dashboard_sql.py" "$container"
