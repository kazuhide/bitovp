#!/usr/bin/env bash
# Rotation changes the gateway credential, never the application keys.
set -euo pipefail
umask 077
cd /opt/bitovp
tenant=$(sed -n 's/^TENANT_CODE=//p' .env)
[[ "$tenant" =~ ^(dev|t)[0-9]{2,6}$ ]]
for delay in 1 2 4 8 16 32; do
  if secret=$(aws --region ap-northeast-1 ssm get-parameter --with-decryption \
    --name "/bitovp/$tenant/bootstrap/origin-verify" --query Parameter.Value --output text); then
    [[ "$secret" =~ ^[a-zA-Z0-9_-]{43}$ ]]
    file=$(mktemp .env.gateway.XXXXXXXX)
    printf 'ORIGIN_VERIFY=%s\n' "$secret" > "$file"
    mv -f "$file" .env.gateway
    exit 0
  fi
  sleep "$delay"
done
echo 'Gateway credential refresh failed' >&2
exit 1
