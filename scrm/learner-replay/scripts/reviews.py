"""Local, version-specific teacher feedback for archived AI replies."""
import csv
import hashlib
import io
import json
import re
from psycopg.rows import dict_row
from store import connect, dump
from datetime import datetime, timezone
from uuid import UUID

LABELS = {"send": "可直接发", "revise": "需修改", "reject": "不建议发"}


class ReviewError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def initialize():
    with connect(writable=True) as db:
        db.execute("""CREATE TABLE IF NOT EXISTS reviews (
          id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          conversation TEXT NOT NULL REFERENCES conversations(id), reply TEXT NOT NULL,
          anchor TEXT NOT NULL, answer TEXT NOT NULL, device TEXT NOT NULL, teacher TEXT NOT NULL,
          verdict TEXT NOT NULL CHECK (verdict IN ('send','revise','reject')),
          note TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision > 0), updated TEXT NOT NULL,
          UNIQUE(conversation, reply, device, teacher))""")


def browser_key(header):
    try:
        key = str(UUID(header or ""))
    except ValueError:
        raise ReviewError(400, "请刷新页面后再评价")
    return hashlib.sha256(key.encode()).hexdigest()


def record(row, device):
    return {"id": row["id"], "replyId": row["reply"], "teacher": row["teacher"],
            "verdict": row["verdict"], "note": row["note"], "revision": row["revision"],
            "updated": row["updated"], "mine": row["device"] == device}


def list_reviews(group, device):
    with connect(row_factory=dict_row) as db:
        return [record(r, device) for r in db.execute(
            "SELECT * FROM reviews WHERE conversation=%s ORDER BY id", (group,))]


def save_review(group, device, data):
    if not isinstance(data, dict):
        raise ReviewError(400, "评价格式无效")
    teacher, verdict, note, reply = (data.get(k) for k in ("teacher", "verdict", "note", "replyId"))
    if not all(isinstance(v, str) for v in (teacher, verdict, note, reply)):
        raise ReviewError(400, "请填写评价老师和评价内容")
    teacher, note = teacher.strip(), note.strip()
    if not teacher or len(teacher) > 40 or verdict not in LABELS or len(note) > 2000:
        raise ReviewError(400, "请检查署名、评价选项和备注长度")
    if verdict != "send" and not note:
        raise ReviewError(400, "请写明哪里需要改，或给出建议回复")
    revision = data.get("revision")
    if type(revision) is not int or revision < 0:
        raise ReviewError(400, "评价版本无效")
    key = (group, reply, device, teacher)
    with connect(writable=True, row_factory=dict_row) as db:
        db.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))", (dump(key),))
        source_row = db.execute("SELECT payload FROM replays WHERE conversation=%s FOR SHARE", (group,)).fetchone()
        source = json.loads(source_row["payload"]) if source_row else {}
        turn = next((item for item in source.get("turns", []) if item.get("replyId") == reply), None)
        if not turn or source.get("conversation") != group:
            raise ReviewError(409, "这条 AI 回复已更新，请刷新页面重新评价")
        find = "SELECT * FROM reviews WHERE conversation=%s AND reply=%s AND device=%s AND teacher=%s"
        previous = db.execute(find + " FOR UPDATE", key).fetchone()
        if previous and previous["verdict"] == verdict and previous["note"] == note:
            return record(previous, device)
        if revision != (previous["revision"] if previous else 0):
            raise ReviewError(409, "评价已在其他窗口更新，请重新载入后再修改")
        stamp = datetime.now(timezone.utc).isoformat(timespec="seconds")
        if previous:
            db.execute("UPDATE reviews SET verdict=%s,note=%s,revision=revision+1,updated=%s WHERE id=%s",
                       (verdict, note, stamp, previous["id"]))
        else:
            db.execute("""INSERT INTO reviews(conversation,reply,device,teacher,anchor,answer,verdict,note,revision,updated)
                          VALUES (%s,%s,%s,%s,%s,%s,%s,%s,1,%s)""", (*key, turn["messageIds"][0], turn["answer"], verdict, note, stamp))
        return record(db.execute(find, key).fetchone(), device)


def spreadsheet_text(value):
    return "'" + value if re.match(r"^[\s]*[=+@-]", value) else value


def export_reviews(group):
    buf = io.StringIO(newline="")
    writer = csv.writer(buf)
    writer.writerow(["会话", "原消息 ID", "AI 回复版本", "AI 回复", "评价老师", "评价", "改善建议或备注", "更新时间（UTC）"])
    with connect() as db:
        for conversation, anchor, reply, answer, teacher, verdict, note, updated in db.execute(
                "SELECT conversation,anchor,reply,answer,teacher,verdict,note,updated FROM reviews WHERE conversation=%s ORDER BY id", (group,)):
            writer.writerow(map(spreadsheet_text, [conversation, anchor, reply, answer, teacher, LABELS[verdict], note, updated]))
    return buf.getvalue().encode("utf-8-sig")
