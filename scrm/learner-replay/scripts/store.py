"""PostgreSQL 会话存储；连接凭据只从环境读取，不输出。"""
import hashlib
import json
import os
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ID = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}\Z")
SCHEMA = "learner-conversation.v1"


def dump(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def database_url():
    import psycopg.conninfo
    value = os.environ.get("SCRM_REPLAY_DATABASE_URL", "")
    try:
        options = psycopg.conninfo.conninfo_to_dict(value)
        # 禁止远端、DNS别名、多主机、hostaddr 绕过和 service 文件覆盖。
        if (not value.startswith(("postgresql://", "postgres://"))
                or options.get("host") not in {"127.0.0.1", "::1"}
                or any(k in options for k in ("hostaddr", "service", "servicefile", "options"))
                or not options.get("dbname") or not options.get("user")):
            raise ValueError()
    except Exception:
        raise ValueError("SCRM_REPLAY_DATABASE_URL 必须显式指定本机 PostgreSQL、数据库和用户") from None
    return value


def connect(*, writable=False, row_factory=None):
    import psycopg
    dsn = database_url()
    host = psycopg.conninfo.conninfo_to_dict(dsn)["host"]
    db = psycopg.connect(dsn, hostaddr=host, connect_timeout=5, row_factory=row_factory)
    db.read_only = not writable
    return db


def initialize():
    with connect(writable=True) as db:
        db.execute("""CREATE TABLE IF NOT EXISTS conversations (
            id TEXT PRIMARY KEY, source_key TEXT NOT NULL UNIQUE,
            stage TEXT NOT NULL, cutoff TEXT NOT NULL, scope TEXT NOT NULL,
            summary TEXT NOT NULL, payload TEXT NOT NULL)""")
        db.execute("""CREATE TABLE IF NOT EXISTS archive_media (
            conversation_id TEXT NOT NULL REFERENCES conversations(id),
            message_id TEXT NOT NULL, kind TEXT NOT NULL,
            url TEXT NOT NULL, md5 TEXT NOT NULL,
            PRIMARY KEY(conversation_id, message_id))""")
        db.execute("""CREATE TABLE IF NOT EXISTS archive_media_scan (
            conversation_id TEXT PRIMARY KEY REFERENCES conversations(id),
            cutoff TEXT NOT NULL, fingerprint TEXT NOT NULL)""")
        db.execute("""CREATE TABLE IF NOT EXISTS replays (
            conversation TEXT PRIMARY KEY REFERENCES conversations(id), payload TEXT NOT NULL)""")


def opaque(*parts):
    return hashlib.sha256(dump(parts).encode()).hexdigest()[:24]


def archive_ref(message):
    return str(message.get("msgid") or message["_id"])


def upsert(db, source_key, scope, data):
    s = data["conversation"]
    if not ID.fullmatch(s["id"]):
        raise ValueError("会话 ID 无效")
    with db.transaction():
        # 同一来源即使尚不存在，也必须串行执行范围校验和写入。
        db.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))", (source_key,))
        previous = db.execute("SELECT id, cutoff, scope FROM conversations WHERE source_key=%s FOR UPDATE", (source_key,)).fetchone()
        if previous:
            if previous[1] > s["snapshot"]:
                return
            previous_start, next_start = json.loads(previous[2])["start"], json.loads(scope)["start"]
            if next_start and (not previous_start or previous_start < next_start):
                raise ValueError("同步范围比已收录的历史更窄")
            s["id"] = previous[0]
        db.execute("""INSERT INTO conversations (id,source_key,stage,cutoff,scope,summary,payload)
            VALUES (%s,%s,%s,%s,%s,%s,%s)
            ON CONFLICT(source_key) DO UPDATE SET stage=excluded.stage,cutoff=excluded.cutoff,
                scope=excluded.scope,summary=excluded.summary,payload=excluded.payload""",
            (s["id"], source_key, s["stage"], s["snapshot"], scope, dump(s), dump(data)))
