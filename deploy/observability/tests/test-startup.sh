#!/usr/bin/env bash
# Exercise the final image at its default UID without publishing any ports.
set -euo pipefail
image=${1:?Pass the bundled Grafana image built by Docker Compose}
data=$(docker volume create)
secrets=
container=
cleanup() {
  if [[ -n $container ]]; then docker rm -fv "$container" >/dev/null; fi
  if [[ -n $secrets ]]; then docker volume rm "$secrets" >/dev/null; fi
  docker volume rm "$data" >/dev/null
}
trap cleanup EXIT
secrets=$(docker volume create)
docker run --rm --network none --user 0 --entrypoint sh -v "$secrets:/fixture" "$image" -ec '
  umask 022
  : > /fixture/empty
  printf " \t\r\n\n" > /fixture/blank
  echo admin > /fixture/default
  echo smoke-valid-password > /fixture/valid
  cp /fixture/valid /fixture/unreadable
  chmod 000 /fixture/unreadable
'
start() {
  container=$(docker run -d --network none -v "$data:/var/lib/grafana" -v "$secrets:/fixture:ro" \
    -e "GF_SECURITY_ADMIN_PASSWORD__FILE=/fixture/$1" "$image" "${@:2}")
}
for secret in missing empty blank default unreadable; do
  start "$secret"
  for _ in {1..10}; do
    [[ $(docker inspect -f '{{.State.Running}}' "$container") == false ]] && break
    sleep 1
  done
  [[ $(docker inspect -f '{{.State.Status}} {{.State.ExitCode}}' "$container") == "exited 1" ]]
  docker logs "$container" 2>&1 | grep -Fq 'requires a readable administrator password file'
  docker run --rm --network none --entrypoint sh -v "$data:/var/lib/grafana:ro" "$image" \
    -c 'test ! -e /var/lib/grafana/grafana.db'
  echo "$secret: refused before Grafana database initialization"
  docker rm -v "$container" >/dev/null
  container=
done

# The custom port also proves that the wrapper forwarded arguments to Grafana.
start valid cfg:server.http_port=3300
for _ in {1..45}; do
  if docker exec "$container" wget -qO /dev/null http://127.0.0.1:3300/api/health 2>/dev/null; then break; fi
  sleep 1
done
# Basic auth explicitly uses the fixture password. /api/user requires authentication.
docker exec "$container" sh -ec '
  auth=$(printf %s admin:smoke-valid-password | base64)
  wget -qO- --header "Authorization: Basic $auth" http://127.0.0.1:3300/api/user
' | grep -q '"login":"admin"'
docker exec "$container" cat /opt/bitovp/grafana/plugins/bitmovin-analytics-datasource/module.js \
  | node "$(dirname "$0")/test-plugin-range.mjs"
docker stop -t 10 "$container" >/dev/null
[[ $(docker inspect -f '{{.State.ExitCode}}' "$container") == 0 ]]
echo 'valid: authenticated administrator on forwarded port, Grafana stopped cleanly'
