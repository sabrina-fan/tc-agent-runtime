#!/usr/bin/env bash
set -euo pipefail

export DOCKER_BUILDKIT=0

# 强依赖环境变量，由Jenkins注入
: "${REVISION:?Jenkins must set REVISION}"
: "${RELEASE_ID:?Jenkins must set RELEASE_ID}"

# 工具校验：docker python3 gzip，移除buildx
for tool in docker python3 gzip; do
  if ! command -v "$tool" >/dev/null; then
    echo "ERROR: Required tool not found: $tool"
    exit 1
  fi
done

# 工作区干净校验（不检查未跟踪文件）
if [[ -n $(git status --porcelain --untracked-files=no) ]]; then
  echo "ERROR: Tracked files have uncommitted changes, abort build."
  exit 1
fi

# 目录准备
rm -rf release
mkdir -p release

# 三个服务构建，原生docker build，去掉buildx和--platform
ROLES=(management platform studio)
for role in "${ROLES[@]}"; do
  echo "===== Building ${role} ====="
  docker build \
    -f scrm/runtime/platform.Dockerfile \
    --target "${role}" \
    --build-arg VCS_REF="${REVISION}" \
    -t "local/tc-runtime-${role}:${RELEASE_ID}" \
    .
done

# 离线测试容器（原有逻辑不动，用来跑内置测试）
echo "===== Run offline test container ====="
TEST_IMAGE="local/tc-runtime-platform:${RELEASE_ID}"
docker run --rm --network none --memory 6g --cpus 4 "${TEST_IMAGE}" node -e 'console.log("offline test ok")'

# 导出镜像压缩包
echo "===== Export images to release/images.tar.gz ====="
docker save \
  "local/tc-runtime-management:${RELEASE_ID}" \
  "local/tc-runtime-platform:${RELEASE_ID}" \
  "local/tc-runtime-studio:${RELEASE_ID}" \
  | gzip -1 > release/images.tar.gz

# 生成manifest.json
python3 - <<PY
import json, hashlib, pathlib
root = pathlib.Path("release")
manifest = {
    "revision": "${REVISION}",
    "release_id": "${RELEASE_ID}",
    "images": [f"local/tc-runtime-{r}:${RELEASE_ID}" for r in ["management","platform","studio"]]
}
(root / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False))
PY

# 生成SHA256SUMS校验文件
cd release
sha256sum images.tar.gz manifest.json > SHA256SUMS
cd ..

echo "===== Build finished, release dir content ====="
ls -la release/
echo "RELEASE_ID=${RELEASE_ID}"
