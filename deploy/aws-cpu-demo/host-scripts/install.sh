#!/usr/bin/env bash
# Invoked only from a SHA-256 checked release directory by AWS Run Command.
set -euo pipefail
umask 022
stage=$PWD
root=/opt/bitovp
scripts=deploy/aws-cpu-demo/host-scripts
health="$root/$scripts/wait-healthy.sh"
stop="$root/$scripts/bitovp-aws-safe-stop.sh"
[[ "$stage" == /opt/bitovp-incoming.* && $EUID == 0 ]]
[[ "$(uname -m)" == aarch64 && -f /var/lib/bitovp-bootstrap-ready ]]
[[ -f $root/.env.migrate && -f $root/.env && -f $root/.env.gateway ]]
[[ -x $scripts/bitovp-aws-safe-stop.sh && -x $scripts/wait-healthy.sh ]]
exec 8>/run/bitovp-deploy.lock
flock -n 8
exec 9>/run/bitovp-safe-stop.lock
flock -n 9
# Preflight dependencies and images before disturbing a running evaluation.
npm ci --omit=dev --ignore-scripts --no-audit --no-fund --prefix "$stage/$scripts"
(
  cd "$scripts"
  NODE_PATH="$PWD/node_modules" node --import tsx -e 'require("../../../packages/core/src/live/aisa-finalization.ts")'
)
if [[ $# == 2 ]]; then
  web=$1
  worker=$2
  [[ "$web" =~ ^ghcr.io/[a-zA-Z0-9_-]+/bitovp-web@sha256:[a-f0-9]{64}$ ]]
  [[ "$worker" =~ ^ghcr.io/[a-zA-Z0-9_-]+/bitovp-worker@sha256:[a-f0-9]{64}$ ]]
  for image in "$web" "$worker"; do
    docker pull --platform linux/arm64 "$image"
    [[ "$(docker inspect --format '{{.Architecture}}' "$image")" == arm64 ]]
  done
elif [[ $# == 1 ]]; then
  [[ "$1" == unknown || "$1" =~ ^[0-9a-f]{40}$ ]]
  project="bitovp-build-$(date +%s)"
  touch .env.migrate
  GIT_COMMIT=$1 docker compose -p "$project" -f docker-compose.yml build worker web
  web="$project-web:latest"
  worker="$project-worker:latest"
  docker image inspect "$web" "$worker" >/dev/null
else
  exit 2
fi

if [[ -f "$stop" ]]; then
  flock -u 9
  "$stop"
  flock -w 30 9
  systemctl stop bitovp-watch-route-reconcile.timer bitovp-watch-route-reconcile.service
  systemctl stop bitovp-watch-route-sync.socket bitovp-watch-route-sync.service
fi
cd "$root"
# Only replace managed files. Keep DB volumes, secrets and local state outside the release.
for path in deploy packages scripts docker-compose.yml tsconfig.base.json package.json; do
  if [[ -e "$path" || -L "$path" ]]; then
    mv "$path" "$stage/old-$path"
  fi
  mv "$stage/$path" "$path"
done
install -d -m 0750 -o 1000 -g 1000 verify-runs
envfile=$(mktemp .env.XXXXXXXX)
sed -E '/^BITOVP_(WEB|WORKER)_IMAGE=/d' .env > "$envfile"
printf 'BITOVP_WEB_IMAGE=%s\nBITOVP_WORKER_IMAGE=%s\n' "$web" "$worker" >> "$envfile"
mv -f "$envfile" .env
install -m 0644 "$scripts"/*.service "$scripts"/*.socket "$scripts"/*.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now bitovp-watch-route-sync.socket
systemctl enable bitovp-compose.service
systemctl start bitovp-compose.service
"$health"
flock -u 9
if [[ -f /run/bitovp-gateway/draining ]]; then "$stop" --resume; fi
if grep -q '^BITOVP_AWS_WATCH_LAMBDA_ARN=arn:' .env; then
  systemctl enable --now bitovp-watch-route-reconcile.timer
else
  systemctl disable --now bitovp-watch-route-reconcile.timer
fi
systemctl enable --now idle-watchdog.timer
echo "Five services healthy."
