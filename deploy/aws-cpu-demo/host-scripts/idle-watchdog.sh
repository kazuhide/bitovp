#!/usr/bin/env bash
set -euo pipefail
cd /opt/bitovp
# Fail closed on missing activity evidence, clock changes or a failed boot.
[[ ${IDLE_SHUTDOWN_MINUTES:-} =~ ^[1-9][0-9]{1,3}$ ]]
systemctl is-active --quiet bitovp-compose.service || exit 0
read -r uptime _ </proc/uptime
last=$(stat --format=%Y /run/bitovp-activity/access.log)
now=$(date +%s)
timeout=$((IDLE_SHUTDOWN_MINUTES * 60))
if (( ${uptime%.*} >= timeout && now - last >= timeout )); then
  exec ./deploy/aws-cpu-demo/host-scripts/bitovp-aws-safe-stop.sh --poweroff
fi
