#!/usr/bin/env bash
# 增量同步：把新代码目录按文件级差异同步到已部署实例的 src 挂载目录。
# 只覆盖变更文件、只删除确实被移除的文件；未变更文件的字节、mtime、权限保持不动。
# 不 rename/删除容器、不换镜像、不触碰 config/policy/quality 挂载。
set -euo pipefail

usage() {
  cat >&2 <<'EOF'
用法:
  incremental-sync.sh <新代码src目录> <已部署src挂载目录> [--dry-run] [--restart <容器名>]

参数:
  新代码src目录        本次构建出的完整 src 目录（源）
  已部署src挂载目录    运行实例 bind mount 的 src 宿主机目录（目标）
  --dry-run            仅打印将变更/新增/删除的文件，不落盘
  --restart <容器名>    同步后对容器执行原地 docker restart（保留容器身份/网络/卷）

退出码:
  0 成功（或 dry-run 完成）
  1 参数/目录错误
  2 同步前校验失败（拒绝执行）
EOF
}

[[ $# -ge 2 ]] || { usage; exit 1; }
SRC=$1
DST=$2
shift 2

DRY_RUN=0
RESTART=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --restart)
      [[ $# -ge 2 ]] || { usage; exit 1; }
      RESTART=$2; shift 2 ;;
    *) echo "未知参数: $1" >&2; usage; exit 1 ;;
  esac
done

[[ -d "$SRC" ]] || { echo "源目录不存在: $SRC" >&2; exit 1; }
[[ -d "$DST" ]] || { echo "目标目录不存在: $DST" >&2; exit 1; }

# 用 python 做逐文件 sha256 比对，避免依赖 rsync 版本差异；只输出三类动作。
# 同步前先生成计划，校验源/目标均为目录且无越界路径，再执行。
PLAN=$(python3 - "$SRC" "$DST" <<'PY'
import sys, os, hashlib

src, dst = os.path.abspath(sys.argv[1]), os.path.abspath(sys.argv[2])

def scan(root):
    out = {}
    for base, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if not os.path.islink(os.path.join(base, d))]
        for name in files:
            p = os.path.join(base, name)
            if os.path.islink(p):
                continue
            rel = os.path.relpath(p, root)
            h = hashlib.sha256()
            with open(p, 'rb') as f:
                for chunk in iter(lambda: f.read(1 << 20), b''):
                    h.update(chunk)
            out[rel] = (h.hexdigest(), os.stat(p).st_mode & 0o777)
    return out

s, d = scan(src), scan(dst)
changed  = sorted(k for k in s if k in d and (s[k][0] != d[k][0] or s[k][1] != d[k][1]))
added    = sorted(k for k in s if k not in d)
removed  = sorted(k for k in d if k not in s)

print(f"变更 {len(changed)} / 新增 {len(added)} / 删除 {len(removed)} / 未动 {len(set(d)-set(changed)-set(removed))}", file=sys.stderr)
for label, items in (("更新", changed), ("新增", added), ("删除", removed)):
    for k in items:
        print(f"{label}\t{k}")
PY
)

PLAN_FILE=$(mktemp)
printf '%s\n' "$PLAN" > "$PLAN_FILE"

if [[ $DRY_RUN -eq 1 ]]; then
  echo "=== dry-run：以下为将执行的增量动作（未落盘）==="
  grep -v '^$' "$PLAN_FILE" || echo "(无差异)"
  rm -f "$PLAN_FILE"
  exit 0
fi

# 备份将被覆盖/删除的目标文件，带时间戳，供回滚
STAMP=$(date +%Y%m%d-%H%M%S)
BACKUP="$DST/.incremental-backup/$STAMP"
mkdir -p "$BACKUP"

apply_count=0
while IFS=$'\t' read -r action rel; do
  [[ -z "${action:-}" ]] && continue
  # 防越界：拒绝任何绝对路径或 .. 段
  case "$rel" in
    /*|*'..'*) echo "拒绝越界路径: $rel" >&2; rm -f "$PLAN_FILE"; exit 2 ;;
  esac
  case "$action" in
    更新|删除)
      if [[ -f "$DST/$rel" ]]; then
        mkdir -p "$BACKUP/$(dirname "$rel")"
        cp -p "$DST/$rel" "$BACKUP/$rel"
      fi
      ;;
  esac
  case "$action" in
    更新|新增)
      mkdir -p "$DST/$(dirname "$rel")"
      cp -p "$SRC/$rel" "$DST/$rel"
      chmod --reference="$SRC/$rel" "$DST/$rel" 2>/dev/null || true
      apply_count=$((apply_count+1))
      ;;
    删除)
      rm -f "$DST/$rel"
      apply_count=$((apply_count+1))
      ;;
  esac
done < "$PLAN_FILE"
rm -f "$PLAN_FILE"

echo "已增量同步 $apply_count 个文件；备份目录: $BACKUP"

if [[ -n "$RESTART" ]]; then
  echo "原地重启容器 $RESTART（不重建、不换镜像）"
  docker restart "$RESTART" >/dev/null
  for try in $(seq 1 20); do
    if curl -fsS -m 3 -o /dev/null "http://127.0.0.1:12135/health" 2>/dev/null; then
      echo "健康检查通过"
      break
    fi
    sleep 1
  done
fi
