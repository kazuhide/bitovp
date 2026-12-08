#!/bin/sh
# Reconcile one organization's retained monitoring projections. No app credentials.
set -eu
umask 077
dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
trap 'exit 1' HUP INT TERM
cd "$stage"
export PGCONNECT_TIMEOUT=10
PGSERVICE=bitovp_monitor_source psql -X -w -v ON_ERROR_STOP=1 -f "$dir/read.sql"
PGSERVICE=bitovp_monitor_archive psql -X -w -v ON_ERROR_STOP=1 -f "$dir/write.sql"
