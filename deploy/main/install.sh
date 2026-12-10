#!/bin/sh
set -eu

test "$(id -u)" = 0 || { printf '%s\n' 'Run the installer with sudo on the deployment host.' >&2; exit 1; }
test "$#" = 1 || { printf '%s\n' 'Usage: install.sh /path/to/host-config.json' >&2; exit 2; }
config=$1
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
install -o root -g root -m 0600 "$config" /etc/bitovp-main-deploy/config.json
install -o root -g root -m 0644 "$source_dir"/update.py "$source_dir"/application.py \
  "$source_dir"/workload.py "$source_dir"/grafana.py "$source_dir"/probes.py \
  "$source_dir"/watch_admission.py "$source_dir"/web_admission.py "$operator"
install -o root -g root -m 0755 "$source_dir"/build.sh "$operator"
install -o root -g root -m 0644 "$source_dir"/bitovp-main-deploy.service "$units"

if test -f "$units/bitovp-main-deploy.timer"; then
  systemctl disable --now bitovp-main-deploy.timer
  unlink "$units/bitovp-main-deploy.timer"
fi

systemctl daemon-reload
printf '%s\n' 'Installed the on-demand native main deployment service.'
