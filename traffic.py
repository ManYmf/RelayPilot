"""Session traffic and a bounded history of destinations observed by the private core."""
import http.client
import ipaddress
import json
import math
import re
import socket
import threading
import time
from contextlib import closing
from heapq import nlargest

import profiles
from engine import EngineError
from sites import site_for_host
from usage import UsageError
from usage_tracking import local_month


MAX_SITES = 200
_STREAM_ERRORS = (OSError, http.client.HTTPException, ValueError, EngineError)
_FORWARD = re.compile(
    r"^\[(?:TCP|UDP)\] (?:[\d.]+|\[[\da-fA-F:.%\w-]+\]):\d+(?:\([^\r\n]*?\))? --> "
    r"(\[[^\]\s]+\]|[^:\[\]\s]+):(\d{1,5}) (?:match [^\r\n]*? using |"
    r"doesn't match any rule using |using )([^\r\n]+)$"
)
_DNS_LABEL = re.compile(r"[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?")


def _host(target):
    host = target.strip("[]").rstrip(".").lower()
    if any(c in host for c in "/\\@?#%"):
        return None
    try:
        host = str(ipaddress.ip_address(host))
    except ValueError:
        try:
            host = host.encode("idna").decode("ascii")
        except UnicodeError:
            return None
        if len(host) > 253 or any(not _DNS_LABEL.fullmatch(label) for label in host.split(".")):
            return None
    return host


def _forwarded(event):
    """Read count-only route events from a stock core without the byte meter."""
    if event.get("type") != "info" or not isinstance(event.get("payload"), str):
        return None
    match = _FORWARD.fullmatch(event["payload"])
    if not match:
        return None
    target, port, route = match.groups()
    host = _host(target)
    if not host or not 0 < int(port) <= 65535:
        return None
    prefix = profiles.GROUP + "["
    if route.startswith(prefix) and route.endswith("]"):
        route = route[len(prefix):-1]
    if route in ("REJECT", "REJECT-DROP"):
        return None
    return host, ("直连" if route == "DIRECT" else route[:512])


def _bytes(value):
    return type(value) is int and value >= 0


_SITE_BYTES = ("direct_up", "direct_down", "proxy_up", "proxy_down")


def _usage_batch(payload, acknowledged):
    """Validate an entire batch before changing counters or acknowledging it."""
    if not isinstance(payload, dict):
        raise ValueError("Invalid site usage response")
    number, rows = payload.get("id"), payload.get("rows")
    if not _bytes(number) or number < acknowledged or not isinstance(rows, list):
        raise ValueError("Invalid site usage batch")
    if number == acknowledged and rows:
        raise ValueError("Unexpected site usage sequence")
    for row in rows:
        if (not isinstance(row, dict)
                or not all(_bytes(row.get(k)) for k in ("count", "upload", "download"))
                or type(row.get("direct")) is not bool
                or not isinstance(row.get("host"), str) or not isinstance(row.get("route"), str)
                or not re.fullmatch(r"[0-9]{4}-(?:0[1-9]|1[0-2])", str(row.get("month")))
                or type(row.get("last_seen")) not in (int, float) or not math.isfinite(row["last_seen"])):
            raise ValueError("Invalid site usage row")
    return number, rows


def _usage_rank(row):
    total = sum(row[k] for k in _SITE_BYTES) if "direct_up" in row else -1
    return total, row["last_seen"]


class _StreamReader(threading.Thread):
    def __init__(self, engine, path, cancel, receive, availability):
        super().__init__(daemon=True, name="relay-" + path.split("?")[0][1:])
        self.engine, self.path, self.cancel = engine, path, cancel
        self.receive, self.availability = receive, availability
        self.lock = threading.Lock()
        self.socket = None

    def interrupt(self):
        # Wake getresponse()/readline(), including an idle log stream with no first event.
        with self.lock:
            if self.socket is not None:
                try:
                    self.socket.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

    def run(self):
        while not self.cancel.is_set():
            try:
                with closing(self.engine.traffic_stream(self.path)) as conn:
                    with self.lock:
                        if self.cancel.is_set():
                            return
                        self.socket = conn.sock
                        self.socket.settimeout(4 if self.path == "/traffic" else None)
                    # With normal HTTP the core defers sending /logs headers until the
                    # first event; the request is already sent and subscribed while idle.
                    if self.path != "/traffic":
                        self.availability(True)
                    with conn.getresponse() as response:
                        if response.status != 200:
                            raise ValueError("Stream unavailable")
                        while not self.cancel.is_set():
                            line = response.readline(65537)
                            if not line or len(line) > 65536:
                                break
                            value = json.loads(line)
                            if isinstance(value, dict):
                                self.receive(value)
            except _STREAM_ERRORS:
                pass
            finally:
                with self.lock:
                    self.socket = None
                self.availability(False)
            self.cancel.wait(1)


class TrafficMonitor:
    """One instance per user connection. Its core-specific streams may be restarted."""

    def __init__(self, *, usage_store=None, session_id=None):
        self.sites = {}
        self.upload_total = self.download_total = 0
        self.usage_store, self.session_id = usage_store, session_id
        self.usage_totals = None
        self._previous_counts = (0, 0)
        self._previous_time = time.time()

    def run(self, engine, publish, cancel):
        base_up, base_down = self.upload_total, self.download_total
        state = dict(upload_bps=0, download_bps=0, rates_available=False, history_available=False)
        dirty = True
        lock = threading.Lock()
        visits = {}
        mode = "pending"
        acknowledged = 0

        def mark_available(key, available):
            nonlocal dirty
            with lock:
                if state[key] != available:
                    state[key] = available
                    dirty = True
                    if key == "rates_available" and not available:
                        state["upload_bps"] = state["download_bps"] = 0

        def receive_rates(event):
            nonlocal dirty
            values = [event.get(k) for k in ("up", "down", "upTotal", "downTotal")]
            if not all(_bytes(v) for v in values):
                raise ValueError("Invalid traffic sample")
            up, down, uploaded, downloaded = values
            with lock:
                if mode == "log":
                    self.upload_total = max(self.upload_total, base_up + uploaded)
                    self.download_total = max(self.download_total, base_down + downloaded)
                state.update(upload_bps=up, download_bps=down, rates_available=True)
                dirty = True

        def record(site, host, route, count, seen, month, byte_counts=None):
            """Called under lock. Replace changed rows so published snapshots stay immutable."""
            nonlocal dirty
            previous = self.sites.get(site)
            row = previous.copy() if previous else dict(site=site, count=0)
            if previous is None or seen >= previous["last_seen"]:
                row.update(host=host or "—", route=route, last_seen=seen)
            row["count"] += count
            self.sites[site] = row
            if byte_counts is not None:
                for key, increment in zip(_SITE_BYTES, byte_counts):
                    row[key] = row.get(key, 0) + increment
            if self.usage_store is not None:
                visit = visits.setdefault((month, site), dict(site=site, month=month, count=0, last_seen=seen))
                visit["count"] += count
                visit["last_seen"] = max(visit["last_seen"], seen)
                if byte_counts is not None:
                    for key, increment in zip(_SITE_BYTES, byte_counts):
                        visit[key] = visit.get(key, 0) + increment
            dirty = True

        def receive_log(event):
            forwarded = _forwarded(event)
            if forwarded:
                seen = time.time()
                host, route = forwarded
                site = site_for_host(host)
                with lock:
                    record(site, host, route, 1, seen, local_month(seen))

        def read_meter():
            nonlocal mode, acknowledged
            try:
                payload = engine.site_usage(acknowledged)
                if payload is None:
                    if mode != "pending":
                        raise ValueError("Site meter disappeared")
                    mode = "log"
                    reader = _StreamReader(engine, "/logs?level=info", cancel, receive_log,
                                           lambda valid: mark_available("history_available", valid))
                    readers.append(reader)
                    reader.start()
                    return False
                number, rows = _usage_batch(payload, acknowledged)
                classified = []
                for item in rows:
                    if item["route"] in ("REJECT", "REJECT-DROP"):
                        continue  # Synthetic bytes accepted by the core, never forwarded.
                    host = _host(item["host"])
                    site = site_for_host(host) if host else "未识别网站"
                    classified.append((site, host, item))
                with lock:
                    mode = "meter"
                    for site, host, item in classified:
                        up, down = item["upload"], item["download"]
                        direct = item["direct"]
                        amounts = (up, down, 0, 0) if direct else (0, 0, up, down)
                        route = "直连" if direct else item["route"]
                        record(site, host, route, item["count"], item["last_seen"], item["month"], amounts)
                        self.upload_total += up
                        self.download_total += down
                    acknowledged = number
                mark_available("history_available", True)
                return bool(rows)
            except _STREAM_ERRORS:
                mark_available("history_available", False)
                return False

        def emit():
            nonlocal dirty, visits
            with lock:
                if not dirty:
                    return
                snapshot = dict(**state, upload_total=self.upload_total, download_total=self.download_total,
                                destinations=nlargest(MAX_SITES, self.sites.values(), key=_usage_rank))
                batch, visits = visits, {}
                dirty = False
            if self.usage_store is not None:
                now = time.time()
                counts = snapshot["upload_total"], snapshot["download_total"]
                try:
                    if batch or counts != self._previous_counts:
                        self.usage_totals = self.usage_store.record_sample(
                            self.session_id, *counts, now, self._previous_time, batch)
                    elif self.usage_totals is None or self.usage_totals["month"] != local_month(now):
                        self.usage_totals = self.usage_store.totals(now=now)
                except UsageError:
                    # UsageHistory owns any queued batch and retries it on the next read/write.
                    self.usage_totals = None
                self._previous_counts, self._previous_time = counts, now
                snapshot.update(usage=self.usage_totals, usage_revision=self.usage_store.revision)
            publish(snapshot)

        readers = [_StreamReader(engine, "/traffic", cancel, receive_rates,
                                 lambda available: mark_available("rates_available", available))]
        for reader in readers:
            reader.start()
        try:
            next_read = 0
            while not cancel.is_set():
                if mode != "log" and time.monotonic() >= next_read:
                    read_meter()
                    next_read = time.monotonic() + 1
                emit()
                cancel.wait(.3)
        finally:
            if mode != "log" and read_meter():
                # A replayed outstanding batch may have a newer batch waiting behind it.
                read_meter()
            for reader in readers:
                reader.interrupt()
            for reader in readers:
                reader.join(.6)
            try:
                if mode == "log":
                    up, down = engine.traffic_totals()
                    if _bytes(up) and _bytes(down):
                        self.upload_total = max(self.upload_total, base_up + up)
                        self.download_total = max(self.download_total, base_down + down)
            except (*_STREAM_ERRORS, KeyError, TypeError):
                pass
            state.update(upload_bps=0, download_bps=0, rates_available=False, history_available=False)
            dirty = True
            emit()
