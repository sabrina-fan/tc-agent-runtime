#!/usr/bin/env bash
set -euo pipefail

revision=${1:-}
if [[ ! "$revision" =~ ^[0-9a-f]{12}(-[0-9a-f]{12})?$ || $# -lt 2 ]]; then
  printf 'Usage: %s <release-id> <verification-command> [args...]\n' "$0" >&2
  exit 2
fi
shift

"$@"
ssh -o BatchMode=yes -o ConnectTimeout=7 tc-vps-124.223.54.81 \
  "sudo -n /usr/local/sbin/scrm-release-archives finalize '$revision'"
