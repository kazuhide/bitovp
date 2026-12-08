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
BITOVP_ARCHIVE_SQL_DIR=$dir
export BITOVP_ARCHIVE_SQL_DIR
export PGSERVICE=bitovp_monitor_archive
if psql -X -w -v ON_ERROR_STOP=1 -v capture_source=1 -f "$dir/write.sql"; then
    exit 0
else
    transfer_status=$?
fi
# Failed captures/imports roll back the transfer. Enforce the local expiry
# policy independently and preserve the timestamp of the last successful copy.
psql -X -w --single-transaction -v ON_ERROR_STOP=1 -f "$dir/prune.sql"
exit "$transfer_status"
