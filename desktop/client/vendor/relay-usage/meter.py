"""Durably acknowledge per-process Mihomo site batches in RelayPilot's SQLite format."""
from contextlib import closing
from http.client import HTTPResponse
import ipaddress
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import sys
import tempfile
import time

from sites import site_for_host
from usage import UsageStore, _ADD_BYTES, _ADD_SITES, _ADD_SITE_BYTES, _site_updates


def initialize(path, legacy):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() or not legacy.is_file():
        return
    with tempfile.NamedTemporaryFile(dir=path.parent, suffix=".sqlite3", delete=False) as new:
        temporary = Path(new.name)
    try:
        with closing(sqlite3.connect(legacy.resolve().as_uri() + "?mode=ro", uri=True)) as src:
            with closing(sqlite3.connect(temporary)) as dst:
                src.backup(dst)
        # Fail if another instance already initialized a working ledger.
        try:
            os.link(temporary, path)
        except FileExistsError:
            pass
        except OSError:
            # Windows rename also refuses to overwrite an existing destination.
            if os.name != "nt":
                raise
            try:
                temporary.rename(path)
            except FileExistsError:
                pass
    finally:
        temporary.unlink(missing_ok=True)


def site_name(host):
    if not isinstance(host, str):
        raise ValueError("Invalid host")
    try:
        return str(ipaddress.ip_address(host))
    except ValueError:
        pass
    if len(host) > 253 or not all(re.fullmatch(r"[A-Za-z0-9_-]{1,63}", s) for s in host.split(".")):
        return "未识别网站"
    return site_for_host(host)


class MeterStore(UsageStore):
    def checkpoint(self, token):
        with self._open() as db:
            row = db.execute("SELECT batch FROM session_counts WHERE token=?", (token,)).fetchone()
            return row[0] if row else 0

    def read_meter_batch(self, token, ack, number, rows):
        if type(number) is not int or not isinstance(rows, list) or number < 0 or number > ack + 1:
            raise ValueError("Invalid batch sequence")
        if number <= ack:
            return
        amounts = {}
        updates = []
        for row in rows:
            if (not isinstance(row, dict) or type(row["direct"]) is not bool
                    or not isinstance(row["route"], str)
                    or any(type(row[k]) is not int or row[k] < 0 for k in ("count", "upload", "download"))
                    or not re.fullmatch(r"[0-9]{4}-(?:0[1-9]|1[0-2])", row["month"])
                    or not math.isfinite(row["last_seen"])):
                raise ValueError("Invalid meter row")
            if row["route"] in ("REJECT", "REJECT-DROP"):
                continue
            up, down = row["upload"], row["download"]
            by_month = amounts.setdefault(row["month"], [0, 0])
            by_month[0] += up
            by_month[1] += down
            du, dd, pu, pd = (up, down, 0, 0) if row["direct"] else (0, 0, up, down)
            updates.append(dict(site=site_name(row["host"]), month=row["month"], count=row["count"],
                                last_seen=row["last_seen"], direct_up=du, direct_down=dd, proxy_up=pu, proxy_down=pd))
        sites = list(_site_updates(updates))
        with self._open() as db:
            db.execute("BEGIN IMMEDIATE")
            old = db.execute("SELECT batch FROM session_counts WHERE token=?", (token,)).fetchone()
            if old and old[0] >= number:
                return
            if (old[0] if old else 0) != ack:
                raise ValueError("Stale checkpoint")
            db.executemany(_ADD_SITES, (item[:4] for item in sites))
            db.executemany(_ADD_SITE_BYTES, ((item[0], item[1], *item[4:]) for item in sites))
            db.executemany(_ADD_BYTES, ((month, *pair) for month, pair in amounts.items()))
            db.execute("""INSERT INTO session_counts VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(token) DO UPDATE SET upload=upload+excluded.upload, download=download+excluded.download,
                observed=excluded.observed, batch=excluded.batch""",
                (token, sum(p[0] for p in amounts.values()), sum(p[1] for p in amounts.values()), time.time(), number))


def system_process_creation(pid):
    # A LocalSystem core may grant access to its controller pipe without
    # granting OpenProcess to the desktop user. SystemProcessInformation
    # exposes its PID and creation time from the same kernel timestamp.
    import ctypes
    from ctypes import wintypes as w

    class ProcessPrefix(ctypes.Structure):
        _fields_ = [
            ("next", w.ULONG), ("threads", w.ULONG), ("reserved", ctypes.c_byte * 24),
            ("created", ctypes.c_uint64), ("cpu", ctypes.c_byte * 16),
            ("name_length", w.USHORT), ("name_max", w.USHORT), ("name", ctypes.c_void_p),
            ("priority", w.LONG), ("pid", ctypes.c_void_p),
        ]

    query = ctypes.WinDLL("ntdll").NtQuerySystemInformation
    query.argtypes = [w.ULONG, ctypes.c_void_p, w.ULONG, ctypes.POINTER(w.ULONG)]
    size = 512 * 1024
    while size <= 64 * 1024 * 1024:
        buffer = ctypes.create_string_buffer(size)
        used = w.ULONG()
        status = query(5, buffer, size, ctypes.byref(used))
        if status == -1073741820:  # STATUS_INFO_LENGTH_MISMATCH
            size = max(size * 2, used.value + 65536)
            continue
        if status:
            raise OSError("Cannot read core start time")
        offset = 0
        while offset + ctypes.sizeof(ProcessPrefix) <= used.value:
            item = ProcessPrefix.from_buffer(buffer, offset)
            if item.pid == pid:
                return item.created
            if not item.next:
                break
            offset += item.next
        break
    raise OSError("Core process ended")


def pipe_token(channel):
    import ctypes
    from ctypes import wintypes as w
    import msvcrt
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    pid = w.DWORD()
    kernel.GetNamedPipeServerProcessId.argtypes = [w.HANDLE, ctypes.POINTER(w.DWORD)]
    if not kernel.GetNamedPipeServerProcessId(msvcrt.get_osfhandle(channel.fileno()), ctypes.byref(pid)):
        raise ctypes.WinError(ctypes.get_last_error())
    kernel.OpenProcess.argtypes = [w.DWORD, w.BOOL, w.DWORD]
    kernel.OpenProcess.restype = w.HANDLE
    handle = kernel.OpenProcess(0x1000, False, pid.value)
    if not handle:
        if ctypes.get_last_error() == 5:  # ERROR_ACCESS_DENIED
            stamp = system_process_creation(pid.value)
            return f"relay-meter-{pid.value}-{stamp:016x}"
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        stamps = [w.FILETIME() for _ in range(4)]
        kernel.GetProcessTimes.argtypes = [w.HANDLE] + [ctypes.POINTER(w.FILETIME)] * 4
        if not kernel.GetProcessTimes(handle, *(ctypes.byref(s) for s in stamps)):
            raise ctypes.WinError(ctypes.get_last_error())
        stamp = (stamps[0].dwHighDateTime << 32) | stamps[0].dwLowDateTime
        return f"relay-meter-{pid.value}-{stamp:016x}"
    finally:
        kernel.CloseHandle.argtypes = [w.HANDLE]
        kernel.CloseHandle(handle)


class PipeSocket:
    def __init__(self, pipe):
        self.pipe = pipe

    def makefile(self, mode):
        import io
        return io.BufferedReader(self.pipe)


def sample(store, path):
    with open(path, "r+b", buffering=0) as pipe:
        token = pipe_token(pipe)
        ack = store.checkpoint(token)
        pipe.write(f"GET /site-usage?ack={ack} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n".encode("ascii"))
        with HTTPResponse(PipeSocket(pipe)) as response:
            response.begin()
            if response.status == 404:
                return "unsupported"
            if response.status != 200:
                raise OSError("Controller unavailable")
            data = response.read(32 * 1024 * 1024 + 1)
            if len(data) > 32 * 1024 * 1024:
                raise ValueError("Oversized meter batch")
            batch = json.loads(data)
            store.read_meter_batch(token, ack, batch["id"], batch["rows"])
    return "ok"


def main():
    path = Path(sys.argv[1]) / "site-usage.sqlite3"
    legacy = Path(os.environ["LOCALAPPDATA"]) / "RelayPilot" / "usage.sqlite3"
    store = MeterStore(path)
    for line in sys.stdin.buffer:
        try:
            req = json.loads(line)
            initialize(path, legacy)
            if req["op"] == "sample":
                value = sample(store, req["pipe"])
            elif req["op"] == "query":
                value = {**store.totals(), **store.site_page(req["period"], req["offset"], 50)}
            else:
                raise ValueError("Unknown request")
            result = {"ok": value}
        except Exception as exc:
            # No domains, user paths or connection details in error diagnostics.
            result = {"error": type(exc).__name__}
        print(json.dumps(result, allow_nan=False), flush=True)


if __name__ == "__main__":
    main()
