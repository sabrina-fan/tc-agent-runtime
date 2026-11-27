import argparse
from pathlib import Path
from shutil import copy2, copytree

parser = argparse.ArgumentParser(description="生成同域名 HTTPS 工作台静态文件。")
parser.add_argument("destination", type=Path)
args = parser.parse_args()

source = Path(__file__).resolve().parents[2] / "workbench"
links = {
    "/apps/2-1": ("http://127.0.0.1:12118/apps/2-1",),
    "/agent/agents": ("http://127.0.0.1:12111/agents", "/agents"),
    "/langfuse": ("http://127.0.0.1:12084/",),
}
index = (source / "index.html").read_text(encoding="utf-8")
for company, legacy in links.items():
    candidates = (company, *legacy)
    if sum(index.count(f'href="{value}"') for value in candidates) != 1:
        parser.error(f"首页应恰好包含一个 {company} 或兼容旧入口链接")
    for value in legacy:
        index = index.replace(f'href="{value}"', f'href="{company}"')

args.destination.mkdir(parents=True, exist_ok=True)
(args.destination / "index.html").write_text(index, encoding="utf-8", newline="\n")
copy2(source / "styles.css", args.destination)
copytree(source / "skills", args.destination / "skills", dirs_exist_ok=True)
