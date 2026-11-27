#!/usr/bin/env python3
"""准备同一 main 提交的三角色镜像；默认仅打印本地计划，不连接测试机。"""

import argparse
import gzip
import hashlib
import json
from pathlib import Path
import shlex
import subprocess


ROOT = Path(__file__).resolve().parents[3]
ROLES = {
    "management": "local/scrm-management",
    "platform": "local/scrm-ai-platform",
    "studio": "local/scrm-ai-platform-studio",
}
COMMANDS = {
    "management": ["node", "--import", "tsx", "src/studio-server.ts"],
    "platform": ["node", "--import", "tsx", "src/platform-server.ts"],
    "studio": ["node", "--import", "tsx", "src/platform-studio.ts"],
}


def git(*args):
    return subprocess.check_output(["git", "-C", str(ROOT), *args], text=True).strip()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--execute", action="store_true", help="实际构建并归档；仅接受干净 main")
    parser.add_argument("--output", type=Path, help="已存在的仓库外输出目录；执行模式必填")
    args = parser.parse_args()
    revision = git("rev-parse", "HEAD")
    images = {role: f"{name}:{revision[:12]}" for role, name in ROLES.items()}
    commands = [
        ["docker", "buildx", "build", "--platform", "linux/amd64", "--load",
         "-f", "scrm/runtime/platform.Dockerfile", "--target", role,
         "--build-arg", f"VCS_REF={revision}", "-t", image, "."]
        for role, image in images.items()
    ]
    for command in commands:
        print(shlex.join(command), flush=True)
    if not args.execute:
        print("仅计划：尚未构建、部署或核实 main 已合并；输出 SHA 只是当前 HEAD。")
        return
    if git("branch", "--show-current") != "main" or git("status", "--porcelain", "--untracked-files=all"):
        parser.error("实际构建要求干净 main；先由发布负责人合并并验证。")
    if args.output is None:
        parser.error("执行模式需要 --output。")
    output = args.output.resolve()
    if not output.is_dir() or output == ROOT or ROOT in output.parents:
        parser.error("输出目录必须已存在且位于仓库外。")
    release = output / f"scrm-unified-{revision[:12]}"
    release.mkdir(mode=0o700)
    manifest = {"schemaVersion": 1, "revision": revision, "images": {},
                "deploymentStatus": "not-deployed", "runtimeConfigSummary": None,
                "rollbackPoint": None}
    for (role, image), command in zip(images.items(), commands):
        subprocess.run(command, cwd=ROOT, check=True)
        info = json.loads(subprocess.check_output(["docker", "image", "inspect", image], text=True))[0]
        if (info["Config"].get("Labels") or {}).get("org.opencontainers.image.revision") != revision:
            raise RuntimeError(f"镜像 revision 不匹配：{role}")
        if info["Config"].get("Cmd") != COMMANDS[role]:
            raise RuntimeError(f"镜像启动入口不匹配：{role}")
        manifest["images"][role] = {"tag": image, "imageId": info["Id"],
                                    "repoDigests": info.get("RepoDigests", []),
                                    "command": COMMANDS[role]}
    if git("rev-parse", "HEAD") != revision or git("status", "--porcelain", "--untracked-files=all"):
        raise RuntimeError("构建期间工作树变化，禁止归档为统一发布。")
    archive = release / "image.tar.gz"
    with archive.open("xb") as destination:
        with gzip.GzipFile(filename="", mode="wb", fileobj=destination, mtime=0) as compressed:
            process = subprocess.Popen(["docker", "save", *images.values()], stdout=subprocess.PIPE)
            try:
                while chunk := process.stdout.read(1024 * 1024):
                    compressed.write(chunk)
            finally:
                process.stdout.close()
            if process.wait() != 0:
                raise RuntimeError("镜像归档失败，不可发布该目录。")
    digest = hashlib.sha256()
    with archive.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    (release / "SHA256SUMS").write_text(f"{digest.hexdigest()}  image.tar.gz\n", encoding="utf-8")
    manifest["archiveSha256"] = digest.hexdigest()
    (release / "release-manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"本地准备完成：{release}；运行配置、回滚点及远端验收仍须发布负责人登记。")


if __name__ == "__main__":
    main()
