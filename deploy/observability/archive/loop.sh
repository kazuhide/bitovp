#!/bin/sh
set -eu
case "${ARCHIVE_INTERVAL_SECONDS:-}" in
    ''|*[!0-9]*) echo "ARCHIVE_INTERVAL_SECONDS must be a positive integer" >&2; exit 2 ;;
esac
[ "$ARCHIVE_INTERVAL_SECONDS" -gt 0 ] || exit 2
while true; do
    if ! sh /opt/bitovp/archive/sync.sh; then
        echo "Archive transfer failed. Retained source rows will be retried." >&2
    fi
    sleep "$ARCHIVE_INTERVAL_SECONDS"
done
