"""离线安全检查与独立空 PG 数据库的合成数据集成测试。"""
import importlib.util
import json
import os
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

import migrate_sqlite_offline as migration
import store


class OfflineTests(unittest.TestCase):
    def test_sqlite_export_is_read_only_and_excludes_reviews(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "source.db"
            with closing(sqlite3.connect(source)) as db, db:
                db.execute("CREATE TABLE conversations (id,source_key,stage,cutoff,scope,summary,payload)")
                db.execute("INSERT INTO conversations VALUES ('synthetic','source','test','2026','{}','{}','{}')")
                db.execute("CREATE TABLE reviews (note)")
                db.execute("INSERT INTO reviews VALUES ('synthetic note')")
            before = source.read_bytes()
            rows = list(migration.records(source))
            self.assertEqual([r["table"] for r in rows], ["conversations"])
            self.assertEqual(source.read_bytes(), before)

    def test_runtime_does_not_import_sqlite(self):
        for name in ("serve.py", "store.py", "reviews.py", "media.py"):
            self.assertNotIn("sqlite", (Path(__file__).parent / name).read_text().lower())

    def test_no_runtime_data_or_private_prefix_in_static(self):
        public = store.ROOT / "web/out"
        self.assertTrue((public / "index.html").is_file())
        self.assertFalse(list(public.rglob("*.json")))
        self.assertFalse(list(public.rglob("*.txt")))
        for path in public.rglob("*"):
            if path.is_file():
                self.assertNotIn("/apps/learner-replay/", path.read_text(encoding="utf-8"))
                self.assertNotIn("3-1-0076", path.read_text(encoding="utf-8"))


@unittest.skipUnless(importlib.util.find_spec("psycopg") and os.environ.get("SCRM_REPLAY_TEST_PG") == "1",
                     "需要 psycopg3 以及显式选择隔离空 PG 数据库")
class PostgreSQLTests(unittest.TestCase):
    def test_synthetic_roundtrip_and_conflicts(self):
        import reviews
        store.initialize()
        reviews.initialize()
        with store.connect(writable=True) as db:
            for table in ("conversations", "reviews", "replays"):
                self.assertIsNone(db.execute(f"SELECT 1 FROM {table} LIMIT 1").fetchone(), "必须使用独立空测试库")
            document = {"conversation": {"id": "synthetic", "stage": "test", "snapshot": "2026-01-01"}, "messages": []}
            store.upsert(db, "synthetic-source", '{"start":""}', document)
            replay = {"conversation": "synthetic", "turns": [{"replyId": "synthetic-reply", "messageIds": ["synthetic-message"], "answer": "合成回复"}]}
            db.execute("INSERT INTO replays VALUES (%s,%s)", ("synthetic", store.dump(replay)))
        device = reviews.browser_key("00000000-0000-4000-8000-000000000001")
        data = {"teacher": "合成老师", "verdict": "send", "note": "", "replyId": "synthetic-reply", "revision": 0}
        saved = reviews.save_review("synthetic", device, data)
        self.assertEqual(saved["revision"], 1)
        self.assertEqual(reviews.save_review("synthetic", device, data), saved)
        with self.assertRaises(reviews.ReviewError) as error:
            reviews.save_review("synthetic", device, {**data, "verdict": "revise", "note": "合成备注"})
        self.assertEqual(error.exception.status, 409)
        edited = reviews.save_review("synthetic", device, {**data, "revision": 1, "note": "=synthetic"})
        self.assertEqual(edited["revision"], 2)
        self.assertEqual(len(reviews.list_reviews("synthetic", device)), 1)
        self.assertIn("'=synthetic", reviews.export_reviews("synthetic").decode("utf-8-sig"))
        with store.connect() as db:
            self.assertEqual(json.loads(db.execute("SELECT payload FROM conversations WHERE id=%s", ("synthetic",)).fetchone()[0]), document)
            with self.assertRaises(Exception):
                db.execute("DELETE FROM conversations")


if __name__ == "__main__":
    unittest.main()
