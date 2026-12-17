#!/usr/bin/env bash
# The Worker probes its own container-local endpoint. Only inspect Docker on the host.
set -euo pipefail
cd /opt/bitovp
compose=(docker compose -f docker-compose.yml -f deploy/aws-cpu-demo/docker-compose.aws.yml)
gateway=/run/bitovp-gateway

healthy() {
  local containers id statuses status
  local -a ids=()
  containers=$("${compose[@]}" ps -q postgres redis worker web gateway) || return 1
  while read -r id; do
    [[ "$id" =~ ^[0-9a-f]{12,64}$ ]] || return 1
    ids+=("$id")
  done <<< "$containers"
  [[ ${#ids[@]} == 5 ]] || return 1
  statuses=$(docker inspect --format '{{ index .Config.Labels "com.docker.compose.service" }}:{{.State.Health.Status}}' "${ids[@]}" | LC_ALL=C sort) || return 1
  [[ "$statuses" == $'gateway:healthy\npostgres:healthy\nredis:healthy\nweb:healthy\nworker:healthy' ]] || return 1
  status=$(sed -n 's/^ORIGIN_VERIFY=/x-bitovp-origin-verify: /p' .env.gateway |
    curl -s --max-time 4 --output /dev/null --write-out '%{http_code}' \
      --header @- http://127.0.0.1/api/health) && [[ "$status" == 200 ]]
}

# Only systemd publishes readiness. Startup, status and recovery checks must not
# wait for Drain to clear, since recovery depends on those very checks.
case "${1:-}" in
  --invalidate)
    rm -f "$gateway"/launcher-ready-*
    exit 0
    ;;
  --publish)
    slot=$(($(date +%s) / 10))
    if [[ -f $gateway/draining ]] || ! healthy || [[ -f $gateway/draining ]]; then
      rm -f "$gateway"/launcher-ready-*
      exit 0
    fi
    # Current and next slots overlap so a clock boundary cannot create a false
    # negative. Unhealthy samples invalidate immediately, and a stalled sampler
    # cannot keep the gateway ready for 20 seconds or more.
    current="$gateway/launcher-ready-$slot"
    next="$gateway/launcher-ready-$((slot + 1))"
    umask 022
    : > "$current"
    : > "$next"
    for marker in "$gateway"/launcher-ready-*; do
      if [[ "$marker" != "$current" && "$marker" != "$next" ]]; then rm -f "$marker"; fi
    done
    exit 0
    ;;
  "") ;;
  *) exit 2 ;;
esac

deadline=$((SECONDS + 220))
while (( SECONDS < deadline )); do
  if healthy; then exit 0; fi
  sleep 3
done
echo "Timed out waiting for five healthy services and gateway /api/health" >&2
exit 1
