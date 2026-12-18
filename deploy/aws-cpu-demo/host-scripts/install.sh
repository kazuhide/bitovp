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

"$stage/$scripts/sync-public-url.sh" --preflight "$stage/.resolved-public-url"

cd "$root"
pending=.deploy-pending
permit=/run/bitovp-install-start
dropin=/etc/systemd/system/bitovp-compose.service.d
managed=(deploy packages scripts docker-compose.yml tsconfig.base.json package.json)
for path in "${managed[@]}"; do [[ -e "$stage/$path" ]]; done
# Use the incoming recovery code before replacing any files. Keep fd 9 held
# through the last health check; a concurrent safe-stop must not take our gate.
control() {
  NODE_PATH="$1/$scripts/node_modules" node --env-file=.env "$1/$scripts/install-drain.mjs" "$2"
}
# Restart=no alone does not stop an enabled unit from starting at boot.
# Only the installer that recorded the actual, restart-disabled containers
# can start this candidate. Never recreate them behind the journal's back.
guard_candidate() {
  rm -f "$permit"
  install -d -m 0755 "$dropin"
  cat > "$dropin/bitovp-deploy.conf.tmp" <<EOF
[Unit]
ConditionPathExists=|!$root/$pending/journal.json
ConditionPathExists=|$permit
[Service]
Restart=no
ExecStart=
ExecStart=/usr/bin/docker compose -f docker-compose.yml -f deploy/aws-cpu-demo/docker-compose.aws.yml up -d --no-recreate --remove-orphans
EOF
  mv "$dropin/bitovp-deploy.conf.tmp" "$dropin/bitovp-deploy.conf"
  printf '%s\n' 'd /run/bitovp-gateway 0755 root root -' \
    'C /run/bitovp-gateway/draining 0644 root root - /opt/bitovp/.deploy-pending/draining' \
    > /etc/tmpfiles.d/bitovp-deploy.conf.tmp
  mv /etc/tmpfiles.d/bitovp-deploy.conf.tmp /etc/tmpfiles.d/bitovp-deploy.conf
  systemctl daemon-reload
}
check_unit() {
  # A timed-out SSM caller can leave an in-flight systemd start job.
  if [[ -f /etc/systemd/system/bitovp-compose.service ]]; then
    state=$(systemctl show bitovp-compose.service -p ActiveState --value)
    [[ "$state" == active || "$state" == inactive || "$state" == failed ]]
  fi
}
if [[ -f "$pending/healthy" && ! -e /run/bitovp-gateway/draining ]]; then
  # The last installer cleared its gate but exited before discarding the
  # backup. Require the normal live shutdown checks for this deployment.
  mv "$pending" "$stage/already-activated"
fi
if [[ -f "$pending/journal.json" ]]; then
  rm -f "$pending/healthy"
  guard_candidate
  check_unit
  # The read-only inventory check must not require the failed worker image.
  BITOVP_WORKER_IMAGE="$worker" control "$stage" retry
  if [[ -f /etc/systemd/system/bitovp-compose.service ]]; then
    systemctl stop bitovp-compose.service
  fi
else
  mode=fresh
  if [[ -e "$pending/legacy.json" ]]; then
    [[ -f "$stop" && ! -e "$scripts/install-drain.mjs" ]]
    [[ -f "$pending/legacy.json" && ! -L "$pending/legacy.json" ]]
    [[ "$(stat -c '%u:%a' "$pending/legacy.json")" == 0:600 ]]
    mode=legacy
  elif [[ -f "$stop" ]]; then
    # A failed pre-journal installer needs explicit recovery. Never invoke
    # its old shutdown code (it lacks the updated workload checks).
    if [[ ! -e "$scripts/install-drain.mjs" ]]; then
      [[ ! -e /run/bitovp-gateway/draining ]]
      install -d -m 0700 "$pending"
      control "$stage" upgrade
    else
      NODE_PATH="$stage/$scripts/node_modules" node --env-file=.env "$stage/$scripts/safe-stop.mjs"
    fi
    mode=stopped
  else
    [[ ! -e docker-compose.yml && ! -e deploy ]]
  fi
  # The CLI deletes its incoming directory even on failure. Keep an independent
  # backup of the last good release and its exact image references, never DB data.
  install -d -m 0700 "$pending/previous"
  for path in .env "${managed[@]}"; do
    if [[ -e "$path" || -L "$path" ]]; then cp -a "$path" "$pending/previous/"; fi
  done
  guard_candidate
  if [[ "$mode" == legacy ]]; then
    check_unit
    BITOVP_WORKER_IMAGE="$worker" control "$stage" legacy
    systemctl stop bitovp-compose.service
  else
    control "$stage" "$mode"
  fi
fi
if [[ -f /etc/systemd/system/bitovp-watch-route-sync.socket ]]; then
  systemctl stop bitovp-watch-route-reconcile.timer bitovp-watch-route-reconcile.service
  systemctl stop bitovp-watch-route-sync.socket bitovp-watch-route-sync.service
fi
rm -f /etc/systemd/system/bitovp-watch-route-sync.service.d/bitovp-deploy.conf

for path in "${managed[@]}"; do
  if [[ -e "$path" || -L "$path" ]]; then mv "$path" "$stage/displaced-$path"; fi
  mv "$stage/$path" "$path"
done
install -d -m 0750 -o 1000 -g 1000 verify-runs
envfile=$(mktemp .env.XXXXXXXX)
sed -E '/^BITOVP_(WEB|WORKER)_IMAGE=/d' .env > "$envfile"
if [[ -n $(tail -c 1 "$envfile") ]]; then printf '\n' >> "$envfile"; fi
printf 'BITOVP_WEB_IMAGE=%s\nBITOVP_WORKER_IMAGE=%s\n' "$web" "$worker" >> "$envfile"
mv -f "$envfile" .env
"$root/$scripts/sync-public-url.sh" --apply "$stage/.resolved-public-url"
install -m 0644 "$scripts"/*.service "$scripts"/*.socket "$scripts"/*.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now bitovp-watch-route-sync.socket
install -d -m 0700 -o 101 -g 101 /run/bitovp-activity
# Record never-started container identities, including for a first migration
# failure where no application tables exist yet.
"$scripts/refresh-origin.sh"
docker compose -f docker-compose.yml -f deploy/aws-cpu-demo/docker-compose.aws.yml up --no-start
control "$root" start
trap 'rm -f "$permit"' EXIT
touch "$permit"
systemctl start bitovp-compose.service
rm -f "$permit"
"$health"
if grep -q '^BITOVP_AWS_WATCH_LAMBDA_ARN=arn:' .env; then
  systemctl enable --now bitovp-watch-route-reconcile.timer
else
  systemctl disable --now bitovp-watch-route-reconcile.timer
fi
systemctl enable --now idle-watchdog.timer
systemctl enable bitovp-compose.service
touch "$pending/healthy"
control "$root" activate
mv "$pending" "$stage/activated"
rm "$dropin/bitovp-deploy.conf" /etc/tmpfiles.d/bitovp-deploy.conf
systemctl daemon-reload
echo "Five services healthy."
