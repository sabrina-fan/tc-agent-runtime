#!/usr/bin/env python3
"""从干净 main 准备精简发布上下文；不构建、不连接服务器，不调用模型。"""

import argparse
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import shlex
import subprocess
import tarfile

ROOT = Path(__file__).resolve().parents[3]
BASE = "317af01f"
DEPENDENCY_IMAGE = "local/scrm-platform:317af01f"
DEPENDENCY_IMAGE_ID = "sha256:2b0dc0dce7fa7b133856c99a5636d95a3b63435a1b6089fe58a87286162e7604"
ROLES = {"platform": "local/scrm-ai-platform", "management": "local/scrm-management",
         "studio": "local/scrm-ai-platform-studio"}
APPLICATION = ("scrm/runtime/src/", "scrm/runtime/fixtures/", "scrm/runtime/prompts/",
               "scrm/runtime/web/", "scrm/course-skills/skills/")


def git(*args):
    return subprocess.check_output(["git", "-C", str(ROOT), *args])


def sha(data):
    return hashlib.sha256(data).hexdigest()


def excluded(name):
    return name.endswith((".test.ts", ".test.mjs", ".map"))


def add_file(archive, name, data, mode=0o644):
    info = tarfile.TarInfo(name)
    info.size = len(data)
    info.mode = mode
    info.mtime = 0
    archive.addfile(info, io.BytesIO(data))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--prepare", action="store_true", help="核对固定依赖镜像并写出上下文，不构建")
    parser.add_argument("--output", type=Path, help="已存在且位于本工作树外的输出目录")
    parser.add_argument("--playground-dist", type=Path, help="本次 main 已构建的本机前端目录")
    parser.add_argument("--dependency-image-inspect", type=Path,
                        help="服务器 docker image inspect 保存的 JSON；仅替代本机检查，远端构建仍校验固定 ID 和平台")
    args = parser.parse_args()
    revision = git("rev-parse", "HEAD").decode().strip()
    base_revision = git("rev-parse", BASE).decode().strip()
    tracked = git("ls-tree", "-r", "--name-only", revision).decode().splitlines()
    # 所有框架 workspace 的完整内容均须未变，不仅核对 package.json。
    dependency_paths = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "patches",
                        "scrm/runtime/package.json"]
    dependency_paths += sorted({str(PurePosixPath(name).parent) for name in tracked
                                if name.endswith("/package.json")
                                and not name.startswith(("scrm/", "packages/playground/", "examples/", "templates/"))})
    changed = git("diff", "--name-only", base_revision, revision, "--", *dependency_paths).decode().strip()
    if changed:
        parser.error("依赖源码发生变化，不能复用基线镜像：\n" + changed)
    if not args.prepare:
        print(f"仅计划：main {revision}；依赖基线 {base_revision}；固定镜像 {DEPENDENCY_IMAGE_ID}")
        print("使用 --prepare --output <已存在目录> --playground-dist <本次main前端目录> 生成 context.tar；不会构建或部署。")
        return
    if git("branch", "--show-current").decode().strip() != "main" or git("status", "--porcelain", "--untracked-files=all").strip():
        parser.error("准备要求干净 main；新增发布定义须先由负责人提交。")
    if args.output is None or args.playground_dist is None:
        parser.error("准备需要 --output 和 --playground-dist。")
    output = args.output.resolve()
    frontend = args.playground_dist.resolve()
    if not output.is_dir() or output == ROOT or ROOT in output.parents:
        parser.error("输出目录须已存在且位于本工作树外。")
    if not (frontend / "index.html").is_file():
        parser.error("前端目录缺少 index.html。")
    try:
        inspection = json.loads(args.dependency_image_inspect.read_text(encoding="utf-8-sig")
                                if args.dependency_image_inspect else subprocess.check_output(
                                    ["docker", "image", "inspect", DEPENDENCY_IMAGE], text=True))
        if not isinstance(inspection, list) or len(inspection) != 1 or not isinstance(inspection[0], dict):
            parser.error("镜像检查结果必须是包含单个镜像的 docker image inspect JSON 数组。")
        info = inspection[0]
        if (info.get("Id") != DEPENDENCY_IMAGE_ID or info.get("Os") != "linux"
                or info.get("Architecture") != "amd64" or info.get("Variant", "") not in ("", None)):
            parser.error("固定依赖镜像 Image ID 或平台不匹配，拒绝准备。")
    except (OSError, ValueError, subprocess.CalledProcessError):
        parser.error("无法读取有效的依赖镜像检查结果；不输出镜像配置或环境变量。")
    files = {}
    source_hashes = {}
    dependency_hashes = {}
    snapshot = git("archive", "--format=tar", revision)
    with tarfile.open(fileobj=io.BytesIO(snapshot), mode="r:") as archive:
        for entry in archive:
            name = entry.name
            application = name.startswith(APPLICATION) or name in ("scrm/runtime/package.json", "scrm/runtime/agents.json")
            dependency = any(name == path or name.startswith(path + "/") for path in dependency_paths)
            if not application and not dependency:
                continue
            if not entry.isfile():
                if entry.issym() or entry.islnk():
                    if application:
                        raise RuntimeError(f"应用源码白名单不接受链接：{name}")
                    # 依赖清单中的仓库链接仅记录链接目标，不读取目标、不打入应用。
                    dependency_hashes[name] = sha(("symlink:" + entry.linkname).encode())
                continue
            data = archive.extractfile(entry).read()
            if dependency:
                dependency_hashes[name] = sha(data)
            if application and not excluded(name):
                files["application/" + name] = (data, entry.mode)
                source_hashes[name] = sha(data)
    frontend_hashes = {}
    for item in sorted(frontend.rglob("*")):
        if item.is_symlink():
            raise RuntimeError(f"前端目录不接受链接：{item}")
        if item.is_file() and not item.name.endswith(".map"):
            name = item.relative_to(frontend).as_posix()
            data = item.read_bytes()
            files["playground-dist/" + name] = (data, 0o644)
            frontend_hashes[name] = sha(data)
    encode = lambda value: json.dumps(value, sort_keys=True, separators=(",", ":")).encode()
    manifest = {"schemaVersion": 1, "releaseMode": "fixed-dependency-reuse",
                "revision": revision, "baseRevision": base_revision,
                "dependencyImage": DEPENDENCY_IMAGE, "dependencyImageId": DEPENDENCY_IMAGE_ID,
                "dependencyPlatform": "linux/amd64",
                "frontendSourceTree": git("rev-parse", f"{revision}:packages/playground/src").decode().strip(),
                "baseSourceDependenciesUnchanged": True, "dependencyFiles": dependency_hashes,
                "dependencyManifestSha256": sha(encode(dependency_hashes)),
                "sourceFiles": source_hashes, "sourceSha256": sha(encode(source_hashes)),
                "frontendFiles": frontend_hashes, "frontendSha256": sha(encode(frontend_hashes)),
                "deploymentStatus": "not-built-not-deployed"}
    dockerfile = git("show", f"{revision}:scrm/deploy/studio/lean.Dockerfile")
    manifest_data = json.dumps(manifest, ensure_ascii=False, indent=2).encode() + b"\n"
    files["Dockerfile"] = (dockerfile, 0o644)
    files["release-manifest.json"] = (manifest_data, 0o644)
    release = output / f"scrm-lean-{revision[:12]}"
    release.mkdir(mode=0o700)
    context = release / "context.tar"
    with context.open("xb") as destination, tarfile.open(fileobj=destination, mode="w") as archive:
        for name, (data, mode) in sorted(files.items()):
            add_file(archive, name, data, mode)
    (release / "release-manifest.json").write_bytes(manifest_data)
    (release / "SHA256SUMS").write_text(f"{sha(context.read_bytes())}  context.tar\n", encoding="utf-8")
    if git("rev-parse", "HEAD").decode().strip() != revision or git("status", "--porcelain", "--untracked-files=all").strip():
        raise RuntimeError("准备期间工作树变化，禁止使用本次上下文。")
    for role, image in ROLES.items():
        command = ["docker", "build", "--platform", "linux/amd64", "--target", role,
                   "--build-arg", f"VCS_REF={revision}", "--build-arg", f"BASE_REVISION={base_revision}",
                   "--build-arg", f"DEPENDENCY_IMAGE_ID={DEPENDENCY_IMAGE_ID}",
                   "--build-arg", f"SOURCE_SHA256={manifest['sourceSha256']}",
                   "--build-arg", f"DEPENDENCY_MANIFEST_SHA256={manifest['dependencyManifestSha256']}",
                   "-t", f"{image}:{revision[:12]}", "-"]
        guard = (f'test "$(docker image inspect --format \'{{{{.Id}}}} {{{{.Os}}}}/{{{{.Architecture}}}}\' '
                 f'{DEPENDENCY_IMAGE})" = {shlex.quote(DEPENDENCY_IMAGE_ID + " linux/amd64")}')
        print(guard + " && " + shlex.join(command) + " < " + shlex.quote(str(context)))
    print(f"上下文已准备：{release}；上方为带 Image ID 校验的构建命令，尚未执行。")


if __name__ == "__main__":
    main()
