#!/usr/bin/env bash
# Run a browser check with the shipped dashboard and disposable data sources.
set -euo pipefail
root=$(cd "$(dirname "$0")/../../.." && pwd)
analytics_enabled=false
vod_enabled=false
if [[ ${1:-} == --analytics ]]; then
  analytics_enabled=true
  shift
elif [[ ${1:-} == --vod ]]; then
  vod_enabled=true
  shift
fi
if [[ "$#" -eq 0 ]]; then
  echo 'Pass an optional --analytics or --vod flag and a command that reads BITOVP_GRAFANA_LAYOUT_URL.' >&2
  exit 2
fi

state=$(mktemp -d)
postgres=
grafana=
analytics=
fixture_image=
network=
cleanup() {
  set +e
  if [[ -n "$grafana" ]]; then docker rm -fv "$grafana" >/dev/null; fi
  if [[ -n "$analytics" ]]; then docker rm -fv "$analytics" >/dev/null; fi
  if [[ -n "$postgres" ]]; then docker rm -fv "$postgres" >/dev/null; fi
  if [[ -n "$network" ]]; then docker network rm "$network" >/dev/null; fi
  if [[ -n "$fixture_image" ]]; then docker image rm "$fixture_image" >/dev/null; fi
  rm -rf -- "$state"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

grafana_image='grafana/grafana:13.3.0@sha256:488984b716c0862639f91a698adbe2862677a5a07bad42da5f03f3030883b205'
if [[ "$analytics_enabled" == true ]]; then
  fixture_image="bitovp-grafana-layout-fixture:${state##*.}"
  docker build --quiet --tag "$fixture_image" "$root/deploy/observability" >/dev/null
  grafana_image=$fixture_image
fi
grafana_fixture_user='admin'
grafana_fixture_password='grafana-layout-fixture'
printf '%s\n' "$grafana_fixture_password" > "$state/grafana-password"
chmod 0444 "$state/grafana-password"

python3 -B - "$root" "$state" "$analytics_enabled" <<'PY'
import json
from pathlib import Path
import sys

root, state = map(Path, sys.argv[1:3])
sys.path.insert(0, str(root / "deploy/main"))
from grafana import DASHBOARD_SOURCE, render

dashboard = render((root / DASHBOARD_SOURCE).read_text(), sys.argv[3] == "true")
(state / "dashboards/vod").mkdir(parents=True)
(state / "dashboards/bitovp-live.json").write_text(json.dumps(dashboard))
PY
network=$(docker network create "bitovp-grafana-layout-${state##*.}")
postgres=$(docker create --network "$network" --network-alias fixture-db \
  --tmpfs /var/lib/postgresql/data -e POSTGRES_HOST_AUTH_METHOD=trust \
  -v "$root/deploy/observability/sql:/sql:ro" \
  'postgres:17.12-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325')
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

dashboard_mounts=(-v "$state/dashboards:/var/lib/bitovp/dashboards:ro")
anonymous=true
if [[ "$vod_enabled" == true ]]; then
  psql_admin -f /sql/install-vod.sql </dev/null
  psql_admin -v reader=bitovp_grafana -v org=00000000-0000-4000-8000-000000000001 \
    -f /sql/grant-vod-reader.sql </dev/null >/dev/null
  psql_admin -f /sql/vod-fixture.sql </dev/null
  python3 -B "$root/deploy/observability/tests/test_vod_dashboard_sql.py" "$postgres"
  python3 -B "$root/deploy/observability/render-vod.py" https://web.example.org/console/ > "$state/dashboards/vod/bitovp-vod-ops.json"
  anonymous=false
  export BITOVP_GRAFANA_LAYOUT_FIXTURE_USER="$grafana_fixture_user"
  export BITOVP_GRAFANA_LAYOUT_FIXTURE_PASSWORD="$grafana_fixture_password"
fi

if [[ "$analytics_enabled" == true ]]; then
  encoding_id=$(psql_admin -At <<'SQL'
SELECT "bitmovinEncodingId" FROM public."LiveChannelRun"
WHERE id = '00000000-0000-4000-8000-000000025001';
SQL
  )
  [[ -n "$encoding_id" ]]
  analytics=$(docker create --network "$network" --network-alias analytics \
    --user 65534:65534 --entrypoint python \
    -v "$root/deploy/observability/analytics/gateway.py:/fixture/gateway.py:ro" \
    -v "$root/deploy/observability/tests/analytics-playback-fixture.py:/fixture/analytics-playback-fixture.py:ro" \
    'python:3.13-alpine@sha256:758d04216452bb905dc25d2c34792b88c111eb4306b754a4cabb655293fca8a5' \
    -B /fixture/analytics-playback-fixture.py "$encoding_id")
  docker start "$analytics" >/dev/null
fi

grafana=$(docker create --network "$network" --publish 127.0.0.1::3000 \
  -e "GF_AUTH_ANONYMOUS_ENABLED=$anonymous" -e GF_USERS_ALLOW_SIGN_UP=false \
  -e GF_ANALYTICS_REPORTING_ENABLED=false -e GF_ANALYTICS_CHECK_FOR_UPDATES=false \
  -e GF_ANALYTICS_CHECK_FOR_PLUGIN_UPDATES=false -e GF_PLUGINS_PREINSTALL_DISABLED=true \
  -e GF_SECURITY_ADMIN_PASSWORD__FILE=/run/secrets/grafana_password \
  -v "$state/grafana-password:/run/secrets/grafana_password:ro" \
  -e GRAFANA_HEARTBEAT_DB_HOST=fixture-db:5432 -e GRAFANA_HEARTBEAT_DB_NAME=postgres \
  -e GRAFANA_HEARTBEAT_DB_USER=bitovp_grafana -e GRAFANA_HEARTBEAT_DB_PASSWORD=fixture \
  -e GRAFANA_HEARTBEAT_DB_SSLMODE=disable \
  "${dashboard_mounts[@]}" \
  -v "$root/deploy/observability/provisioning:/etc/grafana/provisioning:ro" \
  "$grafana_image")
docker start "$grafana" >/dev/null
address=$(docker port "$grafana" 3000/tcp)
export BITOVP_GRAFANA_LAYOUT_URL="http://$address"
export BITOVP_GRAFANA_LAYOUT_ANALYTICS=0
if ! curl --silent --fail --retry 45 --retry-all-errors --retry-delay 1 --max-time 10 \
    --user "$grafana_fixture_user:$grafana_fixture_password" "$BITOVP_GRAFANA_LAYOUT_URL/api/dashboards/uid/bitovp-live" >/dev/null; then
  docker logs --tail 50 "$grafana" >&2
  echo "Grafana fixture did not serve the provisioned dashboard" >&2
  exit 1
fi
if [[ "$analytics_enabled" == true ]]; then
  if ! curl --silent --fail --retry 6 --retry-all-errors --retry-delay 1 --max-time 10 \
      "$BITOVP_GRAFANA_LAYOUT_URL/api/datasources/proxy/uid/bitovp-analytics/analytics/licenses" >/dev/null; then
    docker logs --tail 50 "$analytics" >&2
    docker logs --tail 50 "$grafana" >&2
    echo "Grafana fixture could not reach its synthetic analytics gateway" >&2
    exit 1
  fi
  export BITOVP_GRAFANA_LAYOUT_ANALYTICS=1
fi
cd "$root"
"$@"
