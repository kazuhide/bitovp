#!/usr/bin/env bash
# Check Docker's actual Worker status: its 3101 endpoint is container-local.
set -euo pipefail
cd /opt/bitovp
compose=(docker compose -f docker-compose.yml -f deploy/aws-cpu-demo/docker-compose.aws.yml)
declare -a ids
deadline=$((SECONDS + 220))
while (( SECONDS < deadline )); do
  ids=()
  for service in postgres redis worker web gateway; do
    id=$("${compose[@]}" ps -q "$service") || exit 1
    if [[ "$id" =~ ^[0-9a-f]{12,64}$ ]]; then ids+=("$id"); fi
  done
  if [[ ${#ids[@]} == 5 ]] &&
    statuses=$(docker inspect --format '{{.State.Health.Status}}' "${ids[@]}") &&
    [[ "$statuses" == $'healthy\nhealthy\nhealthy\nhealthy\nhealthy' ]] &&
    status=$(sed -n 's/^ORIGIN_VERIFY=/X-Bitovp-Origin-Verify: /p' .env.gateway |
      curl -s --max-time 4 --output /dev/null --write-out '%{http_code}' \
        --header @- http://127.0.0.1/api/health) && [[ "$status" == 200 ]]; then
    exit 0
  fi
  sleep 3
done
echo "Timed out waiting for five healthy services and gateway /api/health" >&2
exit 1
