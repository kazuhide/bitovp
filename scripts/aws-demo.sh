#!/usr/bin/env bash
# No CLI profiles or credentials are stored in the release tree.
set -euo pipefail
cd "$(dirname "$0")/.."
export AWS_REGION=ap-northeast-1 AWS_DEFAULT_REGION=ap-northeast-1 AWS_PAGER=
case "${1:-}" in
  ""|help|-h|--help|stack-shared) ;;
  *)
    if [[ ! ${2:-} =~ ^(dev|t)[0-9]{2,6}$ ]]; then
      echo 'Specify an abstract tenant code (e.g. dev01 or t01).' >&2
      exit 2
    fi
    export BITOVP_STACK_NAME="bitovp-$2"
    ;;
esac
case "${1:-}" in
  watch-*) exec node scripts/aws-demo-watch.mjs "$@" ;;
  *) exec node deploy/aws-cpu-demo/cli.mjs "$@" ;;
esac
