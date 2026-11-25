from contextlib import closing
import sqlite3
import tempfile
import time
import unittest
from pathlib import Path

from meter import MeterStore, initialize


class UsageMigrationTest(unittest.TestCase):
    def test_replays_restarts_and_legacy_snapshot(self):
        with tempfile.TemporaryDirectory() as root:
            old = MeterStore(Path(root) / "old.db")
            now = time.time()
            month = time.strftime("%Y-%m", time.localtime(now))
            old.record("old-client", 23, 14, now, batch_id=1, sites=[
                dict(month=month, site="old.site", count=2, last_seen=now)
            ])
            store = MeterStore(Path(root) / "new.db")
            initialize(store.path, old.path)
            row = dict(host="img.bilibili.com", route="DIRECT", direct=True, count=2,
                       last_seen=now, month=month, upload=30, download=70)
            store.read_meter_batch("core-a", 0, 1, [row])
            store.read_meter_batch("core-a", 0, 1, [row])
            initialize(store.path, old.path)
            reopened = MeterStore(store.path)
            self.assertEqual(reopened.checkpoint("core-a"), 1)
            self.assertEqual(reopened.checkpoint("core-b"), 0)
            reopened.read_meter_batch("core-b", 0, 1, [
                {**row, "host": "video.hdslb.com", "route": "node", "direct": False},
                {**row, "route": "REJECT"},
            ])
            with self.assertRaises(ValueError):
                reopened.read_meter_batch("core-b", 1, 2, [row, {**row, "download": -1}])
            self.assertEqual(reopened.checkpoint("core-b"), 1)
            for period in ("month", "lifetime"):
                result = reopened.site_page(period)
                self.assertEqual(result["total"], 2)
                current, legacy = result["rows"]
                self.assertEqual(current["site"], "哔哩哔哩（B站）")
                self.assertEqual([current[k] for k in ("direct_up", "direct_down", "proxy_up", "proxy_down", "count")],
                                 [30, 70, 30, 70, 4])
                self.assertNotIn("direct_up", legacy)
                self.assertEqual(legacy["site"], "old.site")
            self.assertEqual(reopened.totals()["month_upload"], 83)
            self.assertEqual(old.totals()["month_upload"], 23)

    def test_commit_failure_is_retryable_without_ack(self):
        with tempfile.TemporaryDirectory() as root:
            store = MeterStore(Path(root) / "stats")
            store.totals()
            with closing(sqlite3.connect(store.path)) as db, db:
                db.execute("CREATE TRIGGER fail BEFORE INSERT ON site_bytes BEGIN SELECT RAISE(ABORT, 'test'); END")
            row = dict(host="test.example", month="2026-01", count=1, upload=12, download=7,
                       route="DIRECT", direct=True, last_seen=1_701_000_000.0)
            from usage import UsageError
            with self.assertRaises(UsageError):
                store.read_meter_batch("t", 0, 1, [row])
            self.assertEqual(store.checkpoint("t"), 0)
            self.assertEqual(store.site_page("lifetime")["total"], 0)
            with closing(sqlite3.connect(store.path)) as db, db:
                db.execute("DROP TRIGGER fail")
            store.read_meter_batch("t", 0, 1, [row])
            self.assertEqual(store.totals()["lifetime_download"], 7)


if __name__ == "__main__":
    unittest.main()
