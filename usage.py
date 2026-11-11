"""Durable client usage. Persist aggregate counters and site names only."""
from contextlib import closing, contextmanager
from datetime import datetime
from math import isfinite
from pathlib import Path
import re
import sqlite3
import time


class UsageError(RuntimeError):
    """The current sample can be retried without changing its token or batch number."""


SITE_BYTE_FIELDS = ("direct_up", "direct_down", "proxy_up", "proxy_down")

_SCHEMA = """
    CREATE TABLE IF NOT EXISTS session_counts (
        token TEXT PRIMARY KEY, upload INTEGER NOT NULL, download INTEGER NOT NULL,
        observed REAL NOT NULL, batch INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS month_bytes (
        month TEXT PRIMARY KEY, upload INTEGER NOT NULL, download INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS site_counts (
        period TEXT NOT NULL, site TEXT NOT NULL, count INTEGER NOT NULL,
        last_seen REAL NOT NULL, PRIMARY KEY (period, site)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS site_recency ON site_counts (period, last_seen DESC, site);
    CREATE TABLE IF NOT EXISTS site_bytes (
        period TEXT NOT NULL, site TEXT NOT NULL,
        direct_up INTEGER NOT NULL, direct_down INTEGER NOT NULL,
        proxy_up INTEGER NOT NULL, proxy_down INTEGER NOT NULL,
        PRIMARY KEY (period, site)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS site_usage_rank ON site_bytes
        (period, (direct_up + direct_down + proxy_up + proxy_down) DESC, site);
"""
_ADD_BYTES = """
    INSERT INTO month_bytes VALUES (?, ?, ?) ON CONFLICT(month) DO UPDATE SET
        upload = upload + excluded.upload, download = download + excluded.download
"""
_ADD_SITES = """
    INSERT INTO site_counts VALUES (?, ?, ?, ?) ON CONFLICT(period, site) DO UPDATE SET
        count = count + excluded.count, last_seen = max(last_seen, excluded.last_seen)
"""
_ADD_SITE_BYTES = """
    INSERT INTO site_bytes VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(period, site) DO UPDATE SET
        direct_up = direct_up + excluded.direct_up, direct_down = direct_down + excluded.direct_down,
        proxy_up = proxy_up + excluded.proxy_up, proxy_down = proxy_down + excluded.proxy_down
"""


def _month(timestamp):
    return datetime.fromtimestamp(timestamp).strftime("%Y-%m")


def _monthly_delta(previous, now, uploaded, downloaded):
    """Apportion a short sample spanning local midnight by time, keeping integer totals."""
    month = _month(now)
    if 0 < now - previous <= 60 and _month(previous) != month:
        end = datetime.fromtimestamp(now)
        boundary = datetime(end.year, end.month, 1).timestamp()
        span = round((now - previous) * 1_000_000)
        before = round((boundary - previous) * 1_000_000)
        if span > 0:
            old_up, old_down = uploaded * before // span, downloaded * before // span
            yield _month(previous), old_up, old_down
            uploaded -= old_up
            downloaded -= old_down
    yield month, uploaded, downloaded


def _summary(db, month):
    values = db.execute("""
        SELECT coalesce(sum(CASE WHEN month = ? THEN upload END), 0),
               coalesce(sum(CASE WHEN month = ? THEN download END), 0),
               coalesce(sum(upload), 0), coalesce(sum(download), 0)
        FROM month_bytes
    """, (month, month)).fetchone()
    return dict(month=month, month_upload=values[0], month_download=values[1],
                lifetime_upload=values[2], lifetime_download=values[3])


def _site_updates(sites):
    for row in sites:
        month, site = row["month"], row["site"]
        count, last_seen = row["count"], row["last_seen"]
        measured = any(key in row for key in SITE_BYTE_FIELDS)
        amounts = tuple(row.get(key) for key in SITE_BYTE_FIELDS)
        if (not re.fullmatch(r"[0-9]{4}-(?:0[1-9]|1[0-2])", month)
                or not site or len(site) > 253 or any(ch in site for ch in "/\\@?#\x00")
                or type(count) is not int or count < 0 or not isfinite(last_seen)
                or (not measured and count == 0)
                or (measured and any(type(n) is not int or n < 0 for n in amounts))):
            raise ValueError("Invalid aggregate site record")
        yield month, site, count, last_seen, *amounts
        yield "lifetime", site, count, last_seen, *amounts


def _byte_updates(updates, previous, now, uploaded, downloaded):
    # The metered core buckets application bytes at transfer time. Use those
    # months when the batch accounts for the entire increase in core counters.
    by_month = {}
    for period, _, _, _, direct_up, direct_down, proxy_up, proxy_down in updates:
        if period != "lifetime" and direct_up is not None:
            amounts = by_month.setdefault(period, [0, 0])
            amounts[0] += direct_up + proxy_up
            amounts[1] += direct_down + proxy_down
    if (by_month and sum(up for up, down in by_month.values()) == uploaded
            and sum(down for up, down in by_month.values()) == downloaded):
        return [(month, up, down) for month, (up, down) in by_month.items()]
    return _monthly_delta(previous, now, uploaded, downloaded)


class UsageStore:
    def __init__(self, path):
        self.path = Path(path)

    @contextmanager
    def _open(self):
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            with closing(sqlite3.connect(self.path, timeout=.08)) as db, db:
                db.executescript(_SCHEMA)
                yield db
        except (OSError, sqlite3.Error, OverflowError) as exc:
            raise UsageError("无法读写本机流量统计") from exc

    def totals(self, now=None):
        month = _month(time.time() if now is None else now)
        with self._open() as db:
            return _summary(db, month)

    def record(self, session_id, upload_total, download_total, now=None, *,
               batch_id=None, sites=(), since=None):
        """Commit session high-water marks and a numbered group of new site events atomically.

        A session keeps its token through core restarts. Retry the same batch on
        failure. When known, since is the sample time of the previous byte counters.
        """
        now = time.time() if now is None else now
        if not session_id or any(type(v) is not int or v < 0 for v in (upload_total, download_total)):
            raise ValueError("Invalid cumulative usage")
        if (batch_id is not None and (type(batch_id) is not int or batch_id < 1)) or (sites and batch_id is None):
            raise ValueError("Site updates require a positive batch number")
        with self._open() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT upload, download, observed, batch FROM session_counts WHERE token = ?",
                             (session_id,)).fetchone()
            up, down, previous, batch = row or (0, 0, now, 0)
            add_up = max(0, upload_total - up)
            add_down = max(0, download_total - down)
            new_batch = batch_id is not None and batch_id > batch
            updates = list(_site_updates(sites)) if new_batch else []
            if add_up or add_down:
                if since is not None and since <= now and (row is None or previous < since):
                    previous = since
                db.executemany(_ADD_BYTES, _byte_updates(updates, previous, now, add_up, add_down))
            if new_batch:
                db.executemany(_ADD_SITES, (row[:4] for row in updates))
                db.executemany(_ADD_SITE_BYTES, ((row[0], row[1], *row[4:]) for row in updates
                                                 if row[4] is not None))
            if row is None or add_up or add_down or new_batch:
                observed = max(row[2], now) if row is not None else now
                db.execute("INSERT OR REPLACE INTO session_counts VALUES (?, ?, ?, ?, ?)",
                           (session_id, up + add_up, down + add_down, observed, batch_id if new_batch else batch))
            return _summary(db, _month(now))

    def site_page(self, period, offset=0, limit=100, now=None):
        if period not in ("month", "lifetime") or offset < 0 or limit < 1:
            raise ValueError("Invalid usage period or page")
        key = _month(time.time() if now is None else now) if period == "month" else "lifetime"
        with self._open() as db:
            db.execute("BEGIN")
            total, = db.execute("SELECT count(*) FROM site_counts WHERE period = ?", (key,)).fetchone()
            # Read the largest measured sites through the usage index before filling
            # any remaining places with older visits whose bytes were never sampled.
            records = db.execute("""
                SELECT b.site, c.count, c.last_seen, b.direct_up, b.direct_down, b.proxy_up, b.proxy_down
                FROM site_bytes b INDEXED BY site_usage_rank CROSS JOIN site_counts c
                WHERE b.period = ? AND c.period = b.period AND c.site = b.site
                ORDER BY b.direct_up + b.direct_down + b.proxy_up + b.proxy_down DESC, c.last_seen DESC, b.site
                LIMIT ? OFFSET ?
            """, (key, limit, offset))
            rows = [dict(site=site, count=count, last_seen=seen, direct_up=du, direct_down=dd, proxy_up=pu, proxy_down=pd)
                    for site, count, seen, du, dd, pu, pd in records]
            if len(rows) < limit and offset + len(rows) < total:
                measured, = db.execute("SELECT count(*) FROM site_bytes WHERE period = ?", (key,)).fetchone()
                unknown = db.execute("""
                    SELECT c.site, c.count, c.last_seen FROM site_counts c
                    WHERE c.period = ? AND NOT EXISTS (
                        SELECT 1 FROM site_bytes b WHERE b.period = c.period AND b.site = c.site)
                    ORDER BY c.last_seen DESC, c.site LIMIT ? OFFSET ?
                """, (key, limit - len(rows), max(0, offset - measured)))
                rows.extend(dict(site=site, count=count, last_seen=seen) for site, count, seen in unknown)
            return dict(rows=rows, total=total)
