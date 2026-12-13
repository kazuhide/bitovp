#!/bin/sh
set -eu

test "$(id -u)" = 0 || { printf '%s\n' 'Run the installer with sudo on the deployment host.' >&2; exit 1; }
config=${1:-}
enable_trigger=${2:-}
if test -z "$config" || test "$#" -gt 2 || {
  test "$#" = 2 && test "$enable_trigger" != --tailscale-trigger && test "$enable_trigger" != --github-webhook
}; then
  printf '%s\n' 'Usage: install.sh /path/to/host-config.json [--tailscale-trigger|--github-webhook]' >&2
  exit 2
fi
source_dir=$(CDPATH='' cd -P -- "$(dirname -- "$0")" && pwd -P)
operator=/usr/local/lib/bitovp-main-deploy
units=/etc/systemd/system
state=/var/lib/bitovp-main-deploy
builds=/var/lib/bitovp-main-build
cache=/var/cache/bitovp-main-build
builder=bitovp-main-build
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 022

python3 -EsB -c 'import sys, tarfile; assert hasattr(tarfile, "data_filter"); assert __import__("hashlib").file_digest; assert sys.version_info >= (3, 11)'
test -x /opt/bitovp/node/bin/node
test -x /opt/bitovp/node/bin/corepack
test -d /opt/bitovp/maintenance-releases

if test "$enable_trigger" = --tailscale-trigger; then
  tailnet_ip=$(tailscale ip -4)
  python3 -EsB -c 'import ipaddress, sys; ip = ipaddress.IPv4Address(sys.argv[1]); sys.exit(ip not in ipaddress.IPv4Network("100.64.0.0/10"))' "$tailnet_ip"
fi

if test "$enable_trigger" = --github-webhook; then
  python3 -IsB - <<'CHECK'
import re, sqlite3, stat
from pathlib import Path
key = Path("/etc/bitovp-main-deploy/github-webhook")
info = key.lstat()
if not (stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_mode & 0o077 == 0
        and info.st_size in (64, 65) and re.fullmatch(rb"[0-9a-f]{64}\n?", key.read_bytes())):
    raise SystemExit("Expected a private root-owned GitHub webhook credential")
CHECK
fi

install -d -o root -g root -m 0700 "$state" /etc/bitovp-main-deploy
install -d -o root -g root -m 0755 "$operator"
install -d -o root -g root -m 0711 "$builds"
for service in bitovp-web.service bitovp-worker.service; do
  drop_in="$units/$service.d"
  test ! -L "$drop_in"
  mkdir -p -- "$drop_in"
done
exec 9>>"$state/lock"
flock -n 9 || { printf '%s\n' 'A deployment is running. Try the installer again when it has finished.' >&2; exit 1; }

printf 'u %s - "bitovp native build" %s /usr/sbin/nologin\n' "$builder" "$cache" | systemd-sysusers -
install -d -o "$builder" -g "$builder" -m 0700 "$cache"
if ! test "$config" -ef /etc/bitovp-main-deploy/config.json; then
  install -o root -g root -m 0600 "$config" /etc/bitovp-main-deploy/config.json
fi
# The updater can enter Python before taking the installation lock. Publish
# each complete file by rename. The updater only loads local modules under
# the lock. Pause webhook delivery during receiver upgrades.
stage=$(mktemp -d "$operator/.install.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
install -o root -g root -m 0644 "$source_dir"/deploy_trigger.py \
  "$source_dir"/github_webhook.py "$source_dir"/qualify_event.py \
  "$source_dir"/update.py "$source_dir"/application.py \
  "$source_dir"/workload.py "$source_dir"/grafana.py "$source_dir"/probes.py \
  "$source_dir"/watch_admission.py "$source_dir"/web_admission.py "$stage"
install -o root -g root -m 0755 "$source_dir"/build.sh "$stage"
for staged_file in "$stage"/*; do
  mv -fT -- "$staged_file" "$operator/${staged_file##*/}"
done
rmdir "$stage"
trap - EXIT
install -o root -g root -m 0644 "$source_dir"/bitovp-main-deploy.service "$units"

if test -f "$units/bitovp-main-deploy.timer"; then
  systemctl disable --now bitovp-main-deploy.timer
  unlink "$units/bitovp-main-deploy.timer"
fi

if test -n "$enable_trigger"; then
  signal_user=bitovp-main-signal
  printf 'u %s - "bitovp deployment receiver" /nonexistent /usr/sbin/nologin\n' "$signal_user" | systemd-sysusers -
  install -d -o "$signal_user" -g "$signal_user" -m 0700 /var/lib/bitovp-main-deploy-inbox
  install -o root -g root -m 0644 "$source_dir"/bitovp-main-deploy.path \
    "$source_dir"/bitovp-main-deploy-resume.service "$units"
fi

if test "$enable_trigger" = --github-webhook; then
  socket=bitovp-main-webhook.socket
  install -o root -g root -m 0644 "$source_dir"/bitovp-main-webhook.socket \
    "$source_dir"/bitovp-main-webhook@.service "$units"
elif test "$enable_trigger" = --tailscale-trigger; then
  socket=bitovp-main-deploy-trigger.socket
  socket_config="$units/bitovp-main-deploy-trigger.socket.d"
  install -d -o root -g root -m 0755 "$socket_config"
  printf '[Socket]\nListenStream=%s:28415\n' "$tailnet_ip" > "$socket_config/10-address.conf"
  install -o root -g root -m 0644 "$source_dir"/bitovp-main-deploy-trigger.socket \
    "$source_dir"/bitovp-main-deploy-trigger@.service "$units"
fi

systemctl daemon-reload
if test -n "$enable_trigger"; then
  systemctl enable bitovp-main-deploy.path "$socket" \
    bitovp-main-deploy-resume.service
  systemctl start bitovp-main-deploy.path
  systemctl restart "$socket"
fi
printf '%s\n' 'Installed the on-demand native main deployment service.'
