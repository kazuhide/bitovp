#!/usr/bin/env bash
# Resolve before draining. The second phase must not need SSM.
set -euo pipefail
umask 077
export LC_ALL=C
[[ $# == 2 && ( $1 == --preflight || $1 == --apply ) && $2 == /* ]]
phase=$1
receipt=$2
cd /opt/bitovp

fail() {
  echo "Public endpoint: $1" >&2
  exit 1
}

# The bootstrap emits plain assignments. Do not evaluate secrets or silently
# accept an alternate spelling that could shadow a value seen by Compose.
[[ -f .env && ! -L .env ]] || fail 'missing application environment'
tenant='' mode='' url='' host=''
field='^[[:space:]]*(export[[:space:]]+)?(TENANT_CODE|DOMAIN_MODE|PUBLIC_BASE_URL|PUBLIC_HOST)([[:space:]=:]|$)'
while IFS= read -r line || [[ -n "$line" ]]; do
  [[ $line =~ $field ]] || continue
  key=${BASH_REMATCH[2]}
  value=${line#*=}
  [[ $line == "$key="* && -n $value ]] || fail 'invalid endpoint assignment'
  case $key in
    TENANT_CODE) [[ -z $tenant ]] || fail 'duplicate tenant'; tenant=$value ;;
    DOMAIN_MODE) [[ -z $mode ]] || fail 'duplicate domain mode'; mode=$value ;;
    PUBLIC_BASE_URL) [[ -z $url ]] || fail 'duplicate public URL'; url=$value ;;
    PUBLIC_HOST) [[ -z $host ]] || fail 'duplicate public host'; host=$value ;;
  esac
done < .env

[[ $tenant =~ ^(dev|t)[0-9]{2,6}$ ]] || fail 'invalid tenant'
[[ ( -z $url && -z $host ) || ( -n $url && -n $host ) ]] || fail 'incomplete URL and host pair'
mode=${mode:-custom}
[[ $mode == "${EXPECTED_DOMAIN_MODE-$mode}" ]] || fail 'domain mode differs from stack'
case $mode in
  custom)
    [[ -n $url && $url == "https://$host" ]] || fail 'invalid custom endpoint'
    [[ $url == "${EXPECTED_PUBLIC_BASE_URL-$url}" ]] || fail 'unexpected custom endpoint'
    exit 0 ;;
  cloudfront) ;;
  *) fail 'unknown domain mode' ;;
esac

if [[ $phase == --preflight ]]; then
  # JSON quotes preserve whitespace inside the value, including trailing
  # newlines that command substitution would strip from --output text.
  response=
  for delay in 1 2 4 8 16 32; do
    if response=$(aws --region ap-northeast-1 ssm get-parameter \
      --name "/bitovp/$tenant/endpoint/public-base-url" --query Parameter.Value --output json); then
      break
    fi
    response=
    sleep "$delay"
  done
  [[ $response == '"'*'"' ]] || fail 'could not resolve URL from SSM'
  resolved=${response:1:${#response}-2}
else
  [[ -f $receipt && ! -L $receipt ]] || fail 'missing preflight result'
  IFS= read -r resolved < "$receipt" || fail 'invalid preflight result'
  [[ $(wc -c < "$receipt") -eq $((${#resolved} + 1)) ]] || fail 'invalid preflight result'
fi

[[ $resolved =~ ^https://([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.cloudfront\.net)$ ]] || fail 'invalid CloudFront URL'
resolved_host=${BASH_REMATCH[1]}
[[ $resolved == "${EXPECTED_PUBLIC_BASE_URL-$resolved}" ]] || fail 'URL differs from stack output'
[[ -z $url || ( $url == "$resolved" && $host == "$resolved_host" ) ]] || fail 'URL or host differs from deployment'

if [[ $phase == --preflight ]]; then
  (set -C; printf '%s\n' "$resolved" > "$receipt")
  chmod 0600 "$receipt"
elif [[ -z $url ]]; then
  file=$(mktemp .env.XXXXXXXX)
  trap 'rm -f "$file"' EXIT
  cat .env > "$file"
  if [[ -n $(tail -c 1 .env) ]]; then printf '\n' >> "$file"; fi
  printf 'PUBLIC_BASE_URL=%s\nPUBLIC_HOST=%s\n' "$resolved" "$resolved_host" >> "$file"
  chmod 0600 "$file"
  mv -f "$file" .env
  trap - EXIT
fi
