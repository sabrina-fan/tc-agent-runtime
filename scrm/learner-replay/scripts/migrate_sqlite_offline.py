"""仅供离线迁移：只读 SQLite 导出 JSONL 或导入本机 PG；不读取历史评价。"""
import argparse
import json
import os
import sqlite3
from contextlib import closing
from pathlib import Path

TABLES = {
    "conversations": ("id", "source_key", "stage", "cutoff", "scope", "summary", "payload"),
    "archive_media": ("conversation_id", "message_id", "kind", "url", "md5"),
    "archive_media_scan": ("conversation_id", "cutoff", "fingerprint"),
}


def records(source):
    if not source.is_file():
        raise ValueError("只读源数据库不存在")
    with closing(sqlite3.connect(source.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("PRAGMA query_only=ON")
        tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "conversations" not in tables:
            raise ValueError("源数据库缺少会话表")
        for table, columns in TABLES.items():
            if table not in tables:
                continue
            for row in db.execute(f"SELECT {','.join(columns)} FROM {table}"):
                yield {"table": table, "row": dict(zip(columns, row))}


def import_pg(rows):
    from store import connect, initialize
    import reviews
    initialize()
    reviews.initialize()
    with connect(writable=True) as db:
        # 只允许全新目标，避免覆盖现有业务与评价数据。
        db.execute("LOCK TABLE conversations,archive_media,archive_media_scan,replays,reviews IN EXCLUSIVE MODE")
        for table in (*TABLES, "replays", "reviews"):
            if db.execute(f"SELECT 1 FROM {table} LIMIT 1").fetchone():
                raise ValueError("PG 迁移目标必须为空库")
        for item in rows:
            table = item["table"]
            columns = TABLES[table]
            query = f"INSERT INTO {table} ({','.join(columns)}) VALUES ({','.join(['%s'] * len(columns))})"
            db.execute(query, [item["row"][k] for k in columns])


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument("--output", type=Path, help="新建私有 JSONL 文件，拒绝覆盖")
    target.add_argument("--import-pg", action="store_true")
    args = parser.parse_args()
    try:
        if args.import_pg:
            import_pg(records(args.source))
        else:
            with args.output.open("x", encoding="utf-8") as out:
                for item in records(args.source):
                    out.write(json.dumps(item, ensure_ascii=False, separators=(",", ":")) + "\n")
    except Exception:
        parser.exit(1, "离线迁移失败；请检查源文件、空目标及本地 PostgreSQL 配置（不输出凭据或内容）\n")


if __name__ == "__main__":
    main()
