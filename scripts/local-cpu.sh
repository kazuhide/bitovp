#!/usr/bin/env bash
# Docker-only local evaluation. Never source the customer's environment files.
set -euo pipefail
umask 077
root=$(cd "$(dirname "$0")/.." && pwd -P)
cd "$root"
local_dir=deploy/local-cpu-eval
node_image='node:24.22.3-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54'
lock=.env.local-cpu.lock
usage() {
  cat <<'EOF'
scripts/local-cpu.sh init [--profile local|quick-tunnel|lan-tls] [--port 3100] [--webhook]
  LAN options: --lan-bind-ip IP --lan-cidrs CIDR[,CIDR] --lan-host DNS
               [--lan-port 8443] [--lan-subnet 172.31.0.0/24] [--host-fw-confirmed]
scripts/local-cpu.sh lan-cert import <fullchain.pem> <privkey.pem>
scripts/local-cpu.sh up [--build | --prebuilt output/verified-images.yml]
scripts/local-cpu.sh setup-code | status | doctor | down [--force]
scripts/local-cpu.sh webhook enable [--force] | disable | status | recover [--disable]
EOF
}
fail() { echo "bitovp: $*" >&2; exit 1; }
case ${1:-help} in
  -h|--help|help) usage; exit 0 ;;
  init|up|lan-cert|setup-code|doctor|status|webhook|down) command_name=$1; shift ;;
  *) usage >&2; exit 2 ;;
esac

# Docker credentials and the local context come from HOME. Compose variables
# (and inline app settings) must never take precedence over this project.
clean=("HOME=$HOME" "PATH=$PATH")
for key in HTTP_PROXY HTTPS_PROXY NO_PROXY http_proxy https_proxy no_proxy; do
  [[ -z ${!key:-} ]] || clean+=("$key=${!key}")
done
engine() { env -i "${clean[@]}" docker "$@"; }
endpoint=$(engine context inspect --format '{{.Endpoints.docker.Host}}')
[[ $endpoint == unix://* ]] || fail 'Select a local Docker context.'
os=linux
case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux) if grep -qi microsoft /proc/version; then os=wsl; fi ;;
  *) fail 'Use Bash on macOS/Linux/WSL 2, or scripts/local-cpu.ps1 on Windows.' ;;
esac
if [[ $os == wsl && $root == /mnt/[A-Za-z]/* ]]; then
  fail 'Use a checkout inside your WSL home, or use native PowerShell on Windows.'
fi
version=$(engine compose version --short)
info=$(engine info --format '{"OperatingSystem":{{json .OperatingSystem}},"SecurityOptions":{{json .SecurityOptions}},"OSType":{{json .OSType}},"Architecture":{{json .Architecture}},"ServerVersion":{{json .ServerVersion}},"MemTotal":{{json .MemTotal}}}')
mounts=(-v "$root:/src:ro")
config() {
  local action=$1
  shift
  engine run --rm --log-driver none --network none --read-only "${mounts[@]}" -w /src "$node_image" \
    node "$local_dir/config.mjs" "$action" "$root" "$os" "$info" "$version" "$@"
}
value() { sed -n "s/^$1=//p" "${2:-.env}"; }

# One lock across init, configuration changes, recovery and stop. Keep staging
# under an ignored .env.* path so atomic renames stay on the same filesystem.
mkdir "$lock" 2>/dev/null || fail "Another local operation holds $lock. Check for an interrupted command."
helper_pid='' stop_pid='' restore_ids='' rollback=0
recover_stop() {
  set +e
  if [[ -n $helper_pid ]]; then
    # Some shells keep a duplicate FIFO descriptor until an EXIT trap
    # returns. Ask the helper to roll back without waiting for that EOF.
    trap '' PIPE
    printf '%s\n' ABORT >&7 2>/dev/null || :
    exec 7>&-
    wait "$helper_pid"
    exec 8<&-
    trap - PIPE
  fi
  # An outstanding stop must finish before recovery starts.
  if [[ -n $stop_pid ]]; then wait "$stop_pid"; fi
  if [[ -n $restore_ids ]]; then
    echo 'Stop interrupted. Restoring previously running services.' >&2
    for id in $restore_ids; do engine start "$id" >/dev/null || echo "Could not restart $id" >&2; done
    for id in $restore_ids; do wait_running "$id" || echo "Recovery incomplete for $id" >&2; done
  fi
}
cleanup() {
  local code=$?
  trap - EXIT INT TERM HUP PIPE
  recover_stop
  if [[ $rollback == 1 ]]; then
    if [[ -f $lock/original ]]; then mv "$lock/original" .env.local-cpu.recovery; fi
    echo 'Recovery incomplete. Check status and the saved environment before retrying.' >&2
  fi
  rm -f "$lock"/{new,admin,original,initial,in,out}
  rmdir "$lock"
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP PIPE

check_private() {
  local perms
  if [[ $os == darwin ]]; then perms=$(stat -f %Lp "$1"); else perms=$(stat -c %a "$1"); fi
  [[ $perms == 600 ]] || fail "Restrict $1 to mode 600. In WSL use your Linux home, or run PowerShell on Windows."
}
# Check the effective umask on this filesystem before writing any secrets.
: >"$lock/initial"
check_private "$lock/initial"

check_nic() {
  local address
  address=$(value LAN_BIND_IP "$1")
  [[ -n $address ]] || return 0
  case "$os" in
    darwin) ifconfig -a | awk '$1=="inet"{print $2}' | grep -Fx "$address" >/dev/null ;;
    linux) if command -v ip >/dev/null; then
             ip -4 -o address show | awk '{split($4,a,"/");print a[1]}' | grep -Fx "$address" >/dev/null
           else
             grep -F -A 1 " $address" /proc/net/fib_trie | grep 'host LOCAL' >/dev/null
           fi ;;
    wsl) echo 'Check the Windows LAN adapter address and inbound firewall rules before sharing.' >&2 ;;
  esac || fail "The LAN bind IP is not assigned to this host."
}
if [[ $command_name == init ]]; then
  for file in .env .env.migrate; do
    [[ ! -e $file && ! -L $file ]] || fail "Refusing to replace $file. Use a separate checkout."
  done
  config init "$@" >"$lock/initial"
  sed '/^---$/,$d' "$lock/initial" >"$lock/new"
  sed '1,/^---$/d' "$lock/initial" >"$lock/admin"
  [[ -s $lock/admin && -s $lock/new ]] || fail "Missing settings."
  check_nic "$lock/new"
  chmod 600 "$lock/new" "$lock/admin"
  check_private "$lock/new"
  check_private "$lock/admin"
  # Hard links create the files exclusively without overwriting a racing init.
  ln "$lock/admin" .env.migrate
  ln "$lock/new" .env
  echo "Created $(value COMPOSE_PROJECT_NAME). Keep both .env files private and backed up."
  if [[ $(value LOCAL_CPU_PROFILE) == lan-tls ]]; then echo 'Next: lan-cert import <fullchain.pem> <privkey.pem>'; fi
  exit 0
fi
for file in .env .env.migrate; do
  [[ -f $file && ! -L $file ]] || fail "Missing $file. Run init in a fresh checkout."
  check_private "$file"
done
config validate
project=$(value COMPOSE_PROJECT_NAME)
profile=$(value LOCAL_CPU_PROFILE)
base_url=$(value PUBLIC_BASE_URL)
if [[ $profile == lan-tls && $(value LAN_GATEWAY_CIDR_FILTER) == host-fw ]]; then
  echo "Host firewall required. Only permit $(value LAN_ALLOWED_CIDRS) to reach $(value LAN_BIND_IP):$(value LAN_HTTPS_PORT)." >&2
fi
revision=$(tr -d '\r\n' <SOURCE_REVISION)
if [[ ! $revision =~ ^[0-9a-f]{40}$ ]]; then
  revision=unknown
  if [[ -e .git ]] && command -v git >/dev/null; then revision=$(git rev-parse --verify HEAD); fi
fi
clean+=("GIT_COMMIT=$revision")
compose_args=()
apps=()
reload() {
  local images
  images=$(value LOCAL_CPU_IMAGES)
  mode=$(value LOCAL_CPU_WEBHOOK)
  compose_args=(--project-directory "$root" --env-file "$root/.env" -p "$project" -f docker-compose.yml -f "$local_dir/docker-compose.local-cpu.yml")
  apps=(web worker)
  if [[ $profile == lan-tls ]]; then compose_args+=(-f "$local_dir/docker-compose.lan-tls.yml"); apps+=(lan-gateway); fi
  if [[ $mode == quick-tunnel ]]; then compose_args+=(--profile quick-tunnel); apps+=(ingress); fi
  if [[ $images != build ]]; then compose_args+=(-f "$images"); fi
}
compose() { engine compose "${compose_args[@]}" "$@"; }
reload
compose config --quiet
container_id() {
  local ids
  ids=$(engine ps --no-trunc -q --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=$1" --filter label=com.docker.compose.oneoff=False) || return 1
  [[ -z $ids || $ids =~ ^[0-9a-f]{64}$ ]] || return 1
  echo "$ids"
}
helper() {
  compose run --rm --no-deps --pull never -T --workdir /app/apps/worker worker \
    node --import tsx "/app/$local_dir/local-safe-stop-helper.mjs" "$@"
}
wait_running() {
  local id=$1 state end=$((SECONDS+180))
  while (( SECONDS < end )); do
    state=$(engine inspect -f '{{if .State.Running}}{{if .State.Health}}{{.State.Health.Status}}{{else}}running{{end}}{{else}}stopped{{end}}' "$id") || return 1
    case "$state" in
      running|healthy) return 0 ;;
      stopped) return 1 ;;
    esac
    sleep 2
  done
  return 1
}
running_apps() {
  local service id
  for service in "$@"; do
    id=$(container_id "$service") || return 1
    [[ -n $id ]] && wait_running "$id" || return 1
  done
}
require_application() {
  running_apps web worker postgres redis || fail 'Not all application services are healthy. Check status.'
  if [[ $profile == lan-tls ]]; then running_apps lan-gateway || fail 'Check the LAN gateway.'; fi
}

read_helper() {
  local line
  IFS= read -r -t 75 line <&8 || fail "No reply from the stop helper. Keeping the database running."
  case "$line" in
    "$1") return ;;
    BLOCKED\ *)
      echo "Stop deferred. $line" >&2
      echo "Stop cloud work in the dashboard, wait for queues and cleanup, then retry." >&2
      exit 3 ;;
    *) fail "Stop refused ($line). Check database, queues and service health." ;;
  esac
}
exchange() {
  printf '%s\n' "$1" >&7
  read_helper "$2"
}
stop_one() {
  local service=$1 id=$2 timeout=30 started now next addr logs state
  [[ -n $id ]] || return 0
  exchange VERIFY VERIFIED
  [[ $(container_id "$service") == "$id" ]] || fail "Changed container for $service."
  restore_ids="$id $restore_ids"
  started=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  next=$((SECONDS+10))
  if [[ $service == worker ]]; then timeout=120; fi
  engine stop -t "$timeout" "$id" >/dev/null &
  stop_pid=$!
  while kill -0 "$stop_pid" 2>/dev/null; do
    sleep 1
    exchange VERIFY VERIFIED
    now=$SECONDS
    if [[ $service == worker && $now -ge $next ]]; then
      next=$((now+2))
      logs=$(engine logs --since "$started" --tail 200 "$id" 2>&1)
      if printf '%s\n' "$logs" | awk '/^\[worker\] SIGTERM received, closing workers/{signal=1}
        signal && /^\[worker\] shutdown pending disconnect after [0-9]+ms$/{found=1} END{exit !found}'; then
        if [[ $(container_id worker) == "$id" ]]; then
          addr=$(engine inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$id")
          if [[ $addr =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then exchange "STOPPING_WORKER $addr" VERIFIED; fi
        fi
      fi
    fi
  done
  wait "$stop_pid"
  stop_pid=
  state=$(engine inspect -f '{{.State.Status}} {{.State.OOMKilled}} {{.State.ExitCode}}' "$id")
  [[ $state == "exited false "* ]] || fail "$service exited abnormally."
  if [[ $service == worker || $service == web ]]; then
    [[ $state == "exited false 0" || $state == "exited false 143" ]] || fail "$service $state"
  fi
  exchange VERIFY VERIFIED
}
assert_inventory() {
  local expected actual
  expected=$(printf '%s\n' "$@" | sed '/^$/d' | sort)
  actual=$(engine ps --no-trunc -q --filter "label=com.docker.compose.project=$project" | sort)
  [[ $expected == "$actual" ]] || fail "Unexpected or changed containers. Inspect the project before retrying."
}
safe_stop() {
  local web worker gateway ingress pg redis
  web=$(container_id web)
  worker=$(container_id worker)
  gateway=$(container_id lan-gateway)
  ingress=$(container_id ingress)
  pg=$(container_id postgres)
  redis=$(container_id redis)
  assert_inventory "$pg" "$redis" "$web" "$worker" "$gateway" "$ingress"
  if [[ -z $pg$redis$web$worker$gateway$ingress ]]; then return; fi
  [[ -n $pg && -n $redis ]] || fail "Restore Postgres and Redis before safe stop."
  mkfifo "$lock/in" "$lock/out"
  helper stop <"$lock/in" >"$lock/out" &
  helper_pid=$!
  exec 7>"$lock/in"
  exec 8<"$lock/out"
  read_helper FENCE_READY
  stop_one web "$web"
  stop_one worker "$worker"
  stop_one lan-gateway "$gateway"
  stop_one ingress "$ingress"
  exchange RELEASE_AND_RESCAN RESCAN_OK
  exec 7>&-
  wait "$helper_pid"
  helper_pid=
  exec 8<&-
  rm -f "$lock/in" "$lock/out"
  assert_inventory "$pg" "$redis"
  restore_ids=
}
start_apps() {
  compose up -d --no-build --no-deps --wait --wait-timeout 210 "${apps[@]}" || return 1
  running_apps "${apps[@]}"
}
remove_ingress() {
  compose --profile quick-tunnel rm -s -f ingress || return 1
  local left
  left=$(engine ps -aq --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=ingress) || return 1
  [[ -z $left ]]
}
undo_switch() {
  echo 'Webhook setup failed. Restoring the previous configuration.' >&2
  local before
  before=$(date +%s)
  # If admission reopened during the probe, do not interrupt newly started work.
  # A new fence is needed before replacing running containers.
  safe_stop
  cp "$lock/original" "$lock/new" || return 1
  mv "$lock/new" .env || return 1
  reload || return 1
  if [[ $mode == none ]]; then remove_ingress || return 1; fi
  start_apps || return 1
  if [[ $mode == none ]]; then helper off "$before" || return 1; else helper probe "$before" || return 1; fi
  rollback=0
}
activate_switch() {
  reload || return 1
  start_apps || return 1
  if [[ $1 == disable ]]; then
    remove_ingress || return 1
    helper off "$2" || return 1
    echo "New registrations are disabled. Check existing provider registrations in Settings > Webhooks."
  else
    helper probe "$2" || return 1
    echo "The tunnel is for webhook delivery only. Verify signed receipts separately in Settings > Webhooks."
  fi
}
recover_webhook() {
  local backup=.env.local-cpu.recovery started
  [[ -f $backup && ! -L $backup ]] || fail "No regular recovery snapshot."
  check_private "$backup"
  check_nic .env
  config recover "$@" >"$lock/new"
  # A failed probe may have admitted fresh work. There is no forced recovery.
  safe_stop
  started=$(date +%s)
  mv "$lock/new" .env
  reload
  if [[ $mode == none ]]; then remove_ingress; fi
  start_apps
  if [[ $mode == none ]]; then helper off "$started"; else helper probe "$started"; fi
  rm "$backup"
  echo "Recovery verified. Dashboard: $base_url"
}
change_webhook() {
  local action=$1 force=$2 started
  [[ ! -e .env.local-cpu.recovery && ! -L .env.local-cpu.recovery ]] || fail "Use webhook recover for the interrupted switch before retrying."
  # A failed or missing tunnel must never be a prerequisite for disabling it.
  require_application
  if [[ $action == enable && $mode == quick-tunnel ]]; then helper probe "$(date +%s)"; return; fi
  if [[ $action == disable && $mode == none ]]; then remove_ingress; helper off "$(date +%s)"; return; fi
  config switch "$action" >"$lock/new"
  cp .env "$lock/original"
  if [[ $force == --force ]]; then
    echo "Forced restart. Cloud billing and external jobs can continue." >&2
    compose stop web worker
  else
    safe_stop
  fi
  rollback=1
  started=$(date +%s)
  mv "$lock/new" .env
  if ! activate_switch "$action" "$started"; then
    undo_switch
    fail "Previous profile restored. Check the network before retrying."
  fi
  rollback=0
  echo "Dashboard: $base_url"
}
show_setup() {
  local id code
  id=$(container_id web)
  [[ -n $id ]] || fail "Web is not running."
  code=$(engine logs --since 59m "$id" 2>&1 | sed -n 's/.*\[auth\] setup-code: \([^ ]*\).*/\1/p' | tail -1)
  [[ -n $code ]] || fail "Open $base_url/setup first. Only a fresh installation issues a setup code."
  printf '%s\n' "$code"
}
case $command_name in
  doctor)
    [[ $# == 0 ]] || fail "Usage: doctor"
    check_nic .env
    echo "Configuration OK. $project $base_url, CPU only, Webhook $mode, Compose $version"
    compose ps --all ;;
  status)
    [[ $# == 0 ]] || fail "Usage: status"
    echo "$project $base_url, CPU only, Webhook $mode"
    compose ps --all
    worker_id=$(container_id worker) || fail "Cannot identify the worker."
    if [[ -n $worker_id ]]; then helper status; fi ;;
  setup-code)
    [[ $# == 0 ]] || fail "Usage: setup-code"
    show_setup ;;
  lan-cert)
    [[ $# == 3 && $1 == import && $profile == lan-tls && -f $2 && -f $3 ]] || fail "Use lan-cert import <fullchain.pem> <privkey.pem> in a LAN profile."
    key_path=$(cd "$(dirname "$3")" && pwd -P)/$(basename "$3")
    [[ $key_path != "$root/"* && ! -L $3 ]] || fail "Keep the private key outside the Docker build context."
    gateway_id=$(container_id lan-gateway) || fail "Cannot identify the LAN gateway."
    [[ -z $gateway_id ]] || fail "Run down before replacing the certificate."
    volume=${project}_lan-tls
    engine volume create --label "com.docker.compose.project=$project" --label com.docker.compose.volume=lan-tls "$volume" >/dev/null
    mounts+=(-v "$(cd "$(dirname "$2")" && pwd -P)/$(basename "$2"):/cert:ro" -v "$key_path:/key:ro" -v "$volume:/tls")
    config cert
    echo "Certificate installed. Start with up." ;;
  up)
    check_nic .env
    images=$(value LOCAL_CPU_IMAGES)
    case ${1:-} in
      '') [[ $# == 0 ]] || fail 'Usage: up [--build]' ;;
      --build) [[ $# == 1 ]] || fail 'Usage: up [--build]'; images=build ;;
      --prebuilt) [[ $# == 2 && $2 != build ]] || fail "Specify the verified image overlay."
        images=$2 ;;
      *) fail 'Usage: up [--build | --prebuilt output/verified-images.yml]' ;;
    esac
    web_id=$(container_id web) || fail "Cannot identify the web container."
    worker_id=$(container_id worker) || fail "Cannot identify the worker."
    [[ -z $web_id$worker_id ]] || fail "Already running. Use status or safely run down first."
    if [[ $(value LOCAL_CPU_IMAGES) != "$images" ]]; then
      config images "$images" >"$lock/new"
      mv "$lock/new" .env
      reload
    fi
    if [[ $mode == none ]]; then remove_ingress || fail "Could not remove old ingress."; fi
    if [[ $images == build ]]; then
      compose build
    else
      compose pull web worker migrate
    fi
    started=$(date +%s)
    ready=1
    compose up -d --no-build --wait --wait-timeout 240 || ready=0
    require_application
    if [[ $mode == quick-tunnel ]]; then
      # A missing tunnel permits fallback. An ambiguous inventory does not.
      id=$(container_id ingress) || fail 'Cannot identify the tunnel.'
      if [[ -z $id ]]; then
        ready=0
      elif [[ $ready == 0 ]]; then
        state=$(engine inspect -f '{{.State.Status}}' "$id")
        [[ $state == restarting || $state == exited ]] || fail 'Startup failed. Check status.'
      elif ! helper probe "$started"; then
        ready=0
      fi
    fi
    if [[ $ready == 0 ]]; then
      [[ $mode == quick-tunnel ]] || fail 'Startup failed. Check status.'
      echo 'Tunnel unavailable. Trying local polling mode.' >&2
      change_webhook disable ''
      fail "Using polling. Check the network and try webhook enable."
    fi
    echo "Open $base_url/setup for first use, then run scripts/local-cpu.sh setup-code." ;;
  webhook)
    case ${1:-} in
      recover)
        shift
        [[ $# == 0 || ( $# == 1 && $1 == --disable ) ]] || fail 'Usage: webhook recover [--disable]'
        recover_webhook "$@" ;;
      status) [[ $# == 1 ]] || fail 'Usage: webhook status'; helper status ;;
      enable|disable)
        [[ $# == 1 || ( $# == 2 && $1 == enable && $2 == --force ) ]] || fail 'Usage: webhook enable [--force] | disable'
        change_webhook "$1" "${2:-}" ;;
      *) fail "Use webhook enable, disable, recover or status." ;;
    esac ;;
  down)
    if [[ $# == 1 && $1 == --force ]]; then
      echo 'Forced local stop. External resources may still be billed.' >&2
    elif [[ $# == 0 ]]; then
      safe_stop
    else fail 'Usage: down [--force]'; fi
    compose --profile quick-tunnel down
    echo 'Stopped. Named volumes and settings retained.' ;;
esac
