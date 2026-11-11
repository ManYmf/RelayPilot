from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from usage import UsageError, UsageStore
from usage_tracking import UsageHistory


class LocalUsageTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "stats" / "usage.sqlite3"
        self.store = UsageStore(self.path)
        self.midnight = datetime(2026, 12, 1).timestamp()

    def visit(self, name, count, timestamp):
        month = datetime.fromtimestamp(timestamp).strftime("%Y-%m")
        return dict(site=name, count=count, month=month, last_seen=timestamp)

    def test_cross_month_bytes_and_sites_survive_duplicate_samples_and_reopening(self):
        boundary = self.midnight
        before, after = boundary - 1, boundary + 2
        self.assertFalse(self.path.exists())
        self.assertEqual(self.store.totals(before)["lifetime_download"], 0)
        self.store.record("first", 8, 18, before - 600)
        self.store.record("first", 38, 81, after, since=before, batch_id=1, sites=[
            self.visit("example.com", 1, before), self.visit("example.com", 2, after)])
        # The same durable batch and a stale counter cannot be charged a second time.
        self.store.record("first", 8, 81, after + 1, batch_id=1,
                          sites=[self.visit("example.com", 2, after)])
        reopened = UsageStore(self.path)
        self.assertEqual(reopened.totals(before), dict(month="2026-11", month_upload=18, month_download=39,
            lifetime_upload=38, lifetime_download=81))
        reopened.record("second", 7, 23, after + 2)
        self.assertEqual(reopened.totals(after), dict(month="2026-12", month_upload=27, month_download=65,
            lifetime_upload=45, lifetime_download=104))
        self.assertEqual(reopened.site_page("month", now=before)["rows"][0]["count"], 1)
        self.assertEqual(reopened.site_page("month", now=after)["rows"][0]["count"], 2)
        self.assertEqual(reopened.site_page("lifetime", now=after), {
            "total": 1, "rows": [dict(site="example.com", count=3, last_seen=after)]})

    def test_page_over_200_sites_is_stable_and_old_site_revisits_accumulate(self):
        now = self.midnight
        events = [self.visit(f"{i:03}.example", 1, now) for i in range(230)]
        self.store.record("one", 0, 0, now, batch_id=1, sites=events)
        self.store.record("one", 0, 0, now + 10, batch_id=2, sites=[self.visit("229.example", 4, now + 10)])
        first = self.store.site_page("month", limit=2, now=now)
        self.assertEqual(first["total"], 230)
        self.assertEqual(first["rows"], [dict(site="229.example", count=5, last_seen=now + 10),
                                        dict(site="000.example", count=1, last_seen=now)])
        tail = self.store.site_page("lifetime", offset=228, now=now)
        self.assertEqual([row["site"] for row in tail["rows"]], ["227.example", "228.example"])

    def test_observed_site_bytes_assign_transfers_to_their_actual_calendar_month(self):
        before, after = self.midnight - 1, self.midnight + 1
        changes = [
            dict(self.visit("stream.example", 1, before), direct_up=0, direct_down=0, proxy_up=50, proxy_down=93),
            dict(self.visit("stream.example", 0, after), direct_up=0, direct_down=0, proxy_up=0, proxy_down=7),
        ]
        for _ in range(2):
            self.store.record("active", 50, 100, after, since=before, batch_id=1, sites=changes)
        self.assertEqual(self.store.totals(before)["month_download"], 93)
        self.assertEqual(self.store.totals(after)["month_download"], 7)
        self.assertEqual(self.store.totals(after)["month_upload"], 0)
        self.assertEqual(self.store.site_page("month", now=after)["rows"][0]["count"], 0)

    def test_route_bytes_upgrade_replay_and_rank_across_pages(self):
        now = self.midnight
        self.path.parent.mkdir()
        with closing(sqlite3.connect(self.path)) as legacy, legacy:
            legacy.execute("""CREATE TABLE site_counts (period TEXT NOT NULL, site TEXT NOT NULL,
                               count INTEGER NOT NULL, last_seen REAL NOT NULL,
                               PRIMARY KEY (period, site)) WITHOUT ROWID""")
            legacy.executemany("INSERT INTO site_counts VALUES (?, 'old.example', 5, ?)",
                               (("lifetime", now - 1), ("2026-11", now - 1)))
        # These previously saved visits have byte counts unknown, including before the first new transfer.
        self.assertNotIn("proxy_up", self.store.site_page("lifetime", now=now)["rows"][0])
        rows = [
            dict(self.visit("older-busy.example", 1, now), direct_up=30, direct_down=15, proxy_up=4, proxy_down=5),
            dict(self.visit("newer-small.example", 1, now + 3), direct_up=0, direct_down=1, proxy_up=0, proxy_down=0),
            dict(self.visit("no-bytes.example", 1, now), direct_up=0, direct_down=0, proxy_up=0, proxy_down=0),
        ]
        self.store.record("session", 34, 21, now + 3, batch_id=1, sites=rows)
        extra = [dict(self.visit("older-busy.example", 0, now + 4), direct_up=0, direct_down=0,
                      proxy_up=7, proxy_down=201)]
        for _ in range(2):
            self.store.record("session", 41, 222, now + 4, batch_id=2, sites=extra)
        reopened = UsageStore(self.path)
        self.assertEqual(reopened.site_page("month", limit=1, now=now)["rows"], [
            dict(site="older-busy.example", count=1, last_seen=now+4, direct_up=30, direct_down=15,
                 proxy_up=11, proxy_down=206)])
        page = reopened.site_page("lifetime", offset=1, now=now)
        self.assertEqual([r["site"] for r in page["rows"]], ["newer-small.example", "no-bytes.example", "old.example"])
        self.assertEqual(page["rows"][1]["direct_up"], 0)
        self.assertNotIn("direct_up", page["rows"][2])
        reopened.record("later", 4, 10, now + 5, batch_id=1, sites=[
            dict(self.visit("old.example", 1, now + 5), direct_up=4, direct_down=10, proxy_up=0, proxy_down=0)])
        historical = reopened.site_page("lifetime", offset=1, limit=1, now=now)["rows"][0]
        self.assertEqual((historical["count"], historical["direct_down"]), (6, 10))
        self.assertNotIn("direct_down", reopened.site_page("month", now=now - 1)["rows"][0])

    def test_first_sample_uses_known_session_start_and_late_event_keeps_time_checkpoint(self):
        before, after = self.midnight - 1, self.midnight + 2
        self.store.record("first", 30, 60, after, since=before)
        self.store.record("first", 0, 0, before - 1, batch_id=1,
                          sites=[self.visit("example.org", 1, before - 1)])
        self.store.record("first", 50, 80, after + 2)
        self.assertEqual(self.store.totals(before)["month_upload"], 10)
        self.assertEqual(self.store.totals(before)["month_download"], 20)
        self.assertEqual(self.store.totals(after)["month_upload"], 40)
        self.assertEqual(self.store.totals(after)["month_download"], 60)

    def test_write_failure_rolls_back_bytes_and_all_sites_and_retry_commits_once(self):
        now = self.midnight
        first = self.visit("example.com", 1, now)
        with self.assertRaises(ValueError):
            self.store.record("one", 7, 9, now, batch_id=1, sites=[first, self.visit("secret/url", 1, now)])
        with closing(sqlite3.connect(self.path)) as busy:
            busy.execute("BEGIN IMMEDIATE")
            with self.assertRaises(UsageError):
                self.store.record("one", 7, 9, now, batch_id=1, sites=[first])
            busy.rollback()
        self.assertEqual(self.store.totals(now)["lifetime_download"], 0)
        self.assertEqual(self.store.site_page("lifetime")["total"], 0)
        # Two writer objects can race to retry the same checkpoint.
        writers = [self.store, UsageStore(self.path)]
        def write(store):
            return store.record("one", 7, 9, now, batch_id=1, sites=[first])
        with ThreadPoolExecutor(max_workers=2) as pool:
            totals = list(pool.map(write, writers))
        self.assertEqual([result["lifetime_download"] for result in totals], [9, 9])
        self.assertEqual(self.store.site_page("lifetime")["rows"][0]["count"], 1)

    def test_corrupt_existing_database_is_not_silently_replaced(self):
        self.path.parent.mkdir()
        existing = b"broken previous database"
        self.path.write_bytes(existing)
        with self.assertRaises(UsageError):
            self.store.totals()
        with self.assertRaises(UsageError):
            self.store.record("one", 15, 12)
        self.assertEqual(self.path.read_bytes(), existing)

    def test_history_retries_after_disconnect_without_repeating_a_committed_batch(self):
        history = UsageHistory(self.store)
        now = self.midnight + 60
        when = dict(self.visit("example.org", 1, now), direct_up=1, direct_down=2, proxy_up=3, proxy_down=4)
        visits = {(when["month"], when["site"]): when}
        real_record = self.store.record
        def lost_ack(*args, **kwargs):
            real_record(*args, **kwargs)
            raise UsageError("write acknowledgement lost")

        with patch.object(self.store, "record", side_effect=lost_ack):
            with self.assertRaises(UsageError):
                history.record_sample("first", 12, 23, now, now - 1, visits)
        with patch.object(self.store, "record", side_effect=UsageError("busy")):
            for args in (("first", 20, 30), ("second", 1, 3), ("second", 5, 7)):
                with self.assertRaises(UsageError):
                    history.record_sample(*args, now + 1, now, visits)
        # Even with no active connection, the next read flushes both sessions.
        self.assertEqual(history.totals(now)["lifetime_upload"], 25)
        self.assertEqual(history.totals(now)["month_download"], 37)
        site = history.site_page("lifetime")["rows"][0]
        self.assertEqual((site["count"], site["direct_up"], site["direct_down"],
                          site["proxy_up"], site["proxy_down"]), (4, 4, 8, 12, 16))
