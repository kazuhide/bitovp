#!/usr/bin/env bash
set -euo pipefail
cd /opt/bitovp
exec 9>/run/bitovp-safe-stop.lock
if ! flock -n 9; then
  echo '{"ok":false,"code":"STOP_BUSY","blockers":[]}'
  exit 1
fi
export NODE_PATH=/opt/bitovp/deploy/aws-cpu-demo/host-scripts/node_modules
exec /usr/bin/node --env-file=/opt/bitovp/.env deploy/aws-cpu-demo/host-scripts/safe-stop.mjs "$@"
