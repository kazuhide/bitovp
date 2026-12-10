#!/usr/bin/env bash
# Run a browser check with the shipped dashboard and a disposable scoped data source.
set -euo pipefail
root=$(cd "$(dirname "$0")/../../.." && pwd)
if [[ "$#" -eq 0 ]]; then
  echo 'Pass a command that reads BITOVP_GRAFANA_LAYOUT_URL.' >&2
  exit 2
fi

state=$(mktemp -d)
postgres=
grafana=
network=
cleanup() {
  set +e
  if [[ -n "$grafana" ]]; then docker rm -fv "$grafana" >/dev/null; fi
  if [[ -n "$postgres" ]]; then docker rm -fv "$postgres" >/dev/null; fi
  if [[ -n "$network" ]]; then docker network rm "$network" >/dev/null; fi
  rm -rf -- "$state"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

python3 -B - "$root" "$state" <<'PY'
import json
from pathlib import Path
import sys

root, state = map(Path, sys.argv[1:])
sys.path.insert(0, str(root / "deploy/main"))
from grafana import DASHBOARD_SOURCE, render

dashboard = render((root / DASHBOARD_SOURCE).read_text(), False)
(state / "bitovp-live.json").write_text(json.dumps(dashboard))
PY
network=$(docker network create "bitovp-grafana-layout-${state##*.}")
postgres=$(docker create --network "$network" --network-alias fixture-db \
  --tmpfs /var/lib/postgresql/data -e POSTGRES_HOST_AUTH_METHOD=trust \
  -v "$root/deploy/observability/sql:/sql:ro" \
  'postgres:17.11-alpine@sha256:e5d2edd28b1f8d40a0a6c0c9cdc545b19b56a0d5d88f94bc11a97d970d4700d0')
docker start "$postgres" >/dev/null
for ((i=0; i<60; i++)); do
  if docker exec "$postgres" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 1
done
psql_admin() { docker exec -i "$postgres" psql -Xq -v ON_ERROR_STOP=1 -U postgres -d postgres "$@"; }
cat "$root"/packages/db/prisma/migrations/*/migration.sql | psql_admin >/dev/null
psql_admin -f /sql/fixture.sql </dev/null
psql_admin -f /sql/install.sql </dev/null
psql_admin -v runtime_role=bitovp_runtime -f /sql/harden-public.sql </dev/null
psql_admin -1 -v runtime_role=bitovp_runtime -f /sql/harden-large-objects.sql </dev/null
psql_admin -v reader=bitovp_grafana -v org=00000000-0000-4000-8000-000000000001 -f /sql/add-reader.sql </dev/null >/dev/null
psql_admin -f /sql/broadcast-summary-fixture.sql </dev/null

grafana=$(docker create --network "$network" --publish 127.0.0.1::3000 \
  -e GF_AUTH_ANONYMOUS_ENABLED=true -e GF_USERS_ALLOW_SIGN_UP=false \
  -e GF_ANALYTICS_REPORTING_ENABLED=false -e GF_ANALYTICS_CHECK_FOR_UPDATES=false \
  -e GRAFANA_HEARTBEAT_DB_HOST=fixture-db:5432 -e GRAFANA_HEARTBEAT_DB_NAME=postgres \
  -e GRAFANA_HEARTBEAT_DB_USER=bitovp_grafana -e GRAFANA_HEARTBEAT_DB_PASSWORD=fixture \
  -e GRAFANA_HEARTBEAT_DB_SSLMODE=disable \
  -v "$state/bitovp-live.json:/var/lib/bitovp/dashboards/bitovp-live.json:ro" \
  -v "$root/deploy/observability/provisioning:/etc/grafana/provisioning:ro" \
  'grafana/grafana:13.3.0@sha256:488984b716c0862639f91a698adbe2862677a5a07bad42da5f03f3030883b205')
docker start "$grafana" >/dev/null
address=$(docker port "$grafana" 3000/tcp)
export BITOVP_GRAFANA_LAYOUT_URL="http://$address"
if ! curl --silent --fail --retry 15 --retry-all-errors --retry-delay 1 --max-time 10 \
    "$BITOVP_GRAFANA_LAYOUT_URL/api/dashboards/uid/bitovp-live" >/dev/null; then
  docker logs --tail 50 "$grafana" >&2
  echo "Grafana fixture did not serve the provisioned dashboard" >&2
  exit 1
fi
cd "$root"
"$@"
