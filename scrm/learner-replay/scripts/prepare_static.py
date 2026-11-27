"""从已审查的静态导出生成净化资源，不复制任何 JSON 或文本运行结果。"""
import argparse
import re
from pathlib import Path


def prepare(source, output):
    paths = [source / "index.html", *sorted((source / "_next/static").rglob("*"))]
    for path in paths:
        if not path.is_file() or path.suffix not in {".html", ".js", ".css"}:
            continue
        text = path.read_text(encoding="utf-8")
        text = re.sub(r"/apps/learner-replay/[a-zA-Z0-9_-]+", "__REPLAY_BASE_PATH__", text)
        # 移除旧版试点会话常量，所有合规回放使用同一评价接口。
        text = text.replace('ip="3-1-0076"', 'ip=""').replace('ei=et===ip', 'ei=!!et')
        if re.search(r"(?:cos\.[a-z0-9-]+\.myqcloud\.com|/apps/learner-replay/|[A-Z]:[\\/](?:Users|project))", text):
            raise ValueError("静态资源仍含私人链接或绝对路径")
        target = output / path.relative_to(source)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("\n".join(line.rstrip() for line in text.splitlines()) + "\n", encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    prepare(args.source, args.output)
