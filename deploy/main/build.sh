#!/bin/sh
set -eu

archive=$1
commit=$2
aisa_sdk=$3
export PATH=/opt/bitovp/node/bin:/usr/bin:/bin
export LANG=C.UTF-8 NEXT_TELEMETRY_DISABLED=1 BITOVP_COMMIT="$commit"
export HOME=${4:-/var/cache/bitovp-main-build}
export COREPACK_HOME="$HOME/corepack"
export npm_config_userconfig=/dev/null npm_config_globalconfig=/dev/null
export NODE_OPTIONS=--max-old-space-size=4096
umask 022

mkdir source
tar -xf "$archive" -C source
cd source
test "$(node scripts/source-revision.mjs)" = "$commit"

corepack pnpm install --frozen-lockfile --prod=false --store-dir "$HOME/pnpm" \
  --package-import-method=copy \
  --config.virtual-store-type=project --config.virtual-store-dir=node_modules/.pnpm
corepack pnpm --filter @bitovp/db build
corepack pnpm --filter @bitovp/web build
corepack pnpm --filter @bitovp/worker exec tsc --noEmit --incremental false
if [ -n "$aisa_sdk" ]; then
  export BITOVP_AISA_LIVE_SDK_PATH="$aisa_sdk"
  node scripts/aisa-live-sdk-contract.mjs
  node scripts/aisa-live-built-sdk-check.mjs
fi
test -s apps/web/.next/BUILD_ID
tar --hard-dereference --exclude=./apps/web/.next/cache -cf ../runtime.tar .
