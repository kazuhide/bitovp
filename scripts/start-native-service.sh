#!/bin/sh
set -eu

service=${1:-}
node=${2:-node}
case "$service" in
	web) entry="runtime/ingress.ts" ;;
	worker) entry="src/index.ts" ;;
	*) printf '%s\n' 'Choose the native web or worker service.' >&2; exit 2 ;;
esac
if [ "$#" -gt 2 ]; then
	printf '%s\n' 'Use the service name and optional Node executable path.' >&2
	exit 2
fi
package=$(CDPATH='' cd -P -- "$(dirname -- "$0")/.." && pwd -P)
cd "$package/apps/$service"
identity=$("$node" "$package/scripts/post-deploy-native.mjs" --launch-argument "$service" "$package")
PRISMA_QUERY_ENGINE_LIBRARY="$package/packages/db/generated/client/${identity##*/}"
export PRISMA_QUERY_ENGINE_LIBRARY
if [ "$service" = worker ]; then
	"$node" "$package/scripts/qualify-local-avc.mjs" --check-runtime
fi
exec "$node" --import tsx "$package/apps/$service/$entry" "$identity"
