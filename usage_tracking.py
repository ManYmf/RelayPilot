"""Keep unsaved usage available for retry across manual connections in this process."""
from collections import deque
from dataclasses import dataclass, field
from itertools import count
import threading
import time

from usage import SITE_BYTE_FIELDS


def local_month(timestamp):
    return time.strftime("%Y-%m", time.localtime(timestamp))


@dataclass
class _Batch:
    session: str
    number: int
    since: float
    when: float
    upload: int = 0
    download: int = 0
    sites: dict = field(default_factory=dict)
    attempted: bool = False

    def extend(self, when, upload, download, visits):
        self.when, self.upload, self.download = when, upload, download
        for key, visit in visits.items():
            if key in self.sites:
                stored = self.sites[key]
                stored["count"] += visit["count"]
                stored["last_seen"] = max(stored["last_seen"], visit["last_seen"])
                for field_name in SITE_BYTE_FIELDS:
                    if field_name in visit:
                        stored[field_name] = stored.get(field_name, 0) + visit[field_name]
            else:
                self.sites[key] = visit.copy()


class UsageHistory:
    def __init__(self, store):
        self.store = store
        self.revision = 0
        self._pending = deque()
        self._numbers = count(1)
        self._lock = threading.Lock()

    def record_sample(self, session, upload, download, when, since, visits):
        with self._lock:
            tail = self._pending[-1] if self._pending else None
            # A failed COMMIT might have succeeded. Retry that exact batch number
            # and payload, coalescing only observations that have never been sent.
            if (tail is None or tail.attempted or tail.session != session
                    or local_month(tail.since) != local_month(when)
                    or local_month(tail.when) != local_month(when)):
                tail = _Batch(session, next(self._numbers), since, when)
                self._pending.append(tail)
            tail.extend(when, upload, download, visits)
            return self._flush()

    def _flush(self):
        summary = None
        while self._pending:
            batch = self._pending[0]
            batch.attempted = True
            summary = self.store.record(batch.session, batch.upload, batch.download, batch.when,
                                        since=batch.since, batch_id=batch.number, sites=batch.sites.values())
            if batch.sites:
                self.revision += 1
            self._pending.popleft()
        return summary

    def totals(self, now=None):
        with self._lock:
            self._flush()
            return self.store.totals(now=now)

    def site_page(self, period, offset=0, limit=100, now=None):
        with self._lock:
            self._flush()
            return self.store.site_page(period, offset=offset, limit=limit, now=now)
