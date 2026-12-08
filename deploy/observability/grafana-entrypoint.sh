#!/bin/sh
set -eu

invalid_secret() {
    echo "Grafana requires a readable administrator password file with a nonblank, non-default password." >&2
    exit 1
}

file=${GF_SECURITY_ADMIN_PASSWORD__FILE:-}
[ -f "$file" ] && [ -r "$file" ] || invalid_secret
if [ -n "${GF_SECURITY_ADMIN_PASSWORD:-}" ]; then
    echo "Configure the Grafana administrator password only through its secret file." >&2
    exit 1
fi

# Pass the value we actually read and validated to the upstream entrypoint.
password=$(cat -- "$file") || invalid_secret
trimmed=${password#"${password%%[![:space:]]*}"}
trimmed=${trimmed%"${trimmed##*[![:space:]]}"}
case "$trimmed" in
    ''|admin) invalid_secret ;;
esac
export GF_SECURITY_ADMIN_PASSWORD="$password"
unset GF_SECURITY_ADMIN_PASSWORD__FILE
exec /run.sh "$@"
