#!/usr/bin/env bash
# No inherited Compose files/profiles, shell secrets, or repository .env.
set -euo pipefail

usage() {
  echo 'Usage: bash scripts/customer-compose.sh CUSTOMER PRIVATE_APP_ENV_FILE PRIVATE_MIGRATION_ENV_FILE [--nvenc DEVICE_ID | --vaapi RENDER_NODE GID] COMMAND [ARGS...]' >&2
  exit 2
}

if [[ $# -lt 4 || ! "$1" =~ ^[a-z0-9][a-z0-9-]{0,39}$ || ! -f "$2" || ! -f "$3" ]]; then
  usage
fi
customer="$1"
settings="$(cd "$(dirname "$2")" && pwd)/$(basename "$2")"
migrations="$(cd "$(dirname "$3")" && pwd)/$(basename "$3")"
if [[ "$settings" == "$migrations" ]]; then
  echo 'Application and migration credentials require separate private files.' >&2
  exit 2
fi
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
shift 3
# HOME preserves the explicitly selected local Docker context, not app secrets.
# --env-file drives app settings; only postgres/migrate read the admin file.
compose_env=("PATH=$PATH" "HOME=$HOME" "CUSTOMER_APP_ENV_FILE=$settings" "CUSTOMER_MIGRATION_ENV_FILE=$migrations")
files=(-f "$repo/docker-compose.customer.yml")

# The two reviewed overlays grant a single worker device. Both preserve the
# verified images and require no additional build context or host bind mount.
case "$1" in
  --nvenc)
    gpu_uuid='^GPU-[[:xdigit:]]{8}-[[:xdigit:]]{4}-[[:xdigit:]]{4}-[[:xdigit:]]{4}-[[:xdigit:]]{12}$'
    [[ $# -ge 3 ]] || usage
    [[ "$2" =~ ^(0|[1-9][0-9]*)$ || "$2" =~ $gpu_uuid ]] || usage
    compose_env+=("BITOVP_NVENC_DEVICE_ID=$2")
    files+=(-f "$repo/deploy/local-avc/compose.nvenc.yaml")
    shift 2
    ;;
  --vaapi)
    [[ $# -ge 4 ]] || usage
    [[ "$2" =~ ^/dev/dri/renderD(0|[1-9][0-9]*)$ ]] || usage
    [[ "$3" =~ ^[1-9][0-9]{0,9}$ ]] || usage
    (( 10#$3 <= 4294967294 )) || usage
    compose_env+=("BITOVP_VAAPI_RENDER_INDEX=${2#/dev/dri/renderD}" "BITOVP_VAAPI_RENDER_GID=$3")
    files+=(-f "$repo/deploy/local-avc/compose.vaapi.yaml")
    shift 3
    ;;
esac
# Require a subcommand here so callers cannot inject global -f or --env-file
# arguments, override the customer project, or combine GPU selectors.
[[ "$1" =~ ^[a-z][a-z0-9-]*$ ]] || usage
exec env -i "${compose_env[@]}" docker compose \
  --project-directory "$repo" --env-file "$settings" \
  -p "bitovp-customer-$customer" "${files[@]}" "$@"
