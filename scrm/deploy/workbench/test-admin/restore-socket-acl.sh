#!/bin/sh
set -eu

# Limit root ACL changes to the existing SCRM ingress sockets.
failed=0
for sock in \
  /etc/nginx/ssl/ai.tctazhuyi.cn/platform.sock \
  /etc/nginx/ssl/ai.tctazhuyi.cn/studio.sock \
  /etc/nginx/ssl/ai.tctazhuyi.cn/talk-match.sock \
  /etc/nginx/ssl/ai.tongchongpet.cn/knowledge-api.sock \
  /etc/nginx/ssl/ai.tongchongpet.cn/langfuse-media.sock \
  /etc/nginx/ssl/ai.tongchongpet.cn/langfuse-web.sock \
  /etc/nginx/ssl/ai.tongchongpet.cn/sidebar-origin.sock \
  /etc/nginx/ssl/ai.tongchongpet.cn/talk-match.sock \
  /etc/nginx/ssl/scrm-development-studio/public-trial.sock \
  /etc/nginx/ssl/scrm-development-studio/studio.sock
do
  [ ! -L "$sock" ] || { echo "Refusing socket symlink: $sock" >&2; failed=1; continue; }
  [ -S "$sock" ] || continue
  acl=$(getfacl -cp -- "$sock") || { failed=1; continue; }
  current=$(printf '%s\n' "$acl" | grep '^user:www-data:' || true)
  [ "$current" != 'user:www-data:rw-' ] || continue
  mask=$(printf '%s\n' "$acl" | grep '^mask::' || true)
  if [ -z "$mask" ]; then
    group=$(printf '%s\n' "$acl" | grep '^group::' || true)
    mask="mask::${group#group::}"
  fi
  case "$mask" in
    mask::rw-|mask::rwx) ;;
    *) echo "Refusing to widen a restrictive ACL mask: $sock" >&2; failed=1; continue ;;
  esac
  if setfacl -n -m "u:www-data:rw-,m::${mask#mask::}" -- "$sock"; then
    echo "Restored nginx socket access: $sock"
  else
    failed=1
  fi
done
exit "$failed"
