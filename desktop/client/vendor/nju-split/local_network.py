"""Windows network observations and the small subset of the local Mihomo API we use."""

import ctypes as ct
import http.client
import io
import ipaddress
import json
import os
import re
import socket
import struct
import time
from contextlib import closing
from pathlib import Path

import psutil
import pywintypes
import win32con
import win32event
import win32file
import winerror
import yaml

BASE = Path(os.environ["APPDATA"]) / "app.relaypilot.preview"
LOGS = BASE.parent / "Sangfor" / "aTrust" / "logs"
HOME = Path(os.environ["LOCALAPPDATA"]) / "RelayPilot" / "NJU-Split"
CORE_EXE = Path(os.environ["ProgramData"]) / "relaypilot-preview-service" / "cores" / "verge-mihomo.exe"
PIPE_ROOT = "\\\\.\\pipe\\"
PORT = 19785
POOLS = ("223.5.5.0", "101.226.4.0", "119.29.29.0", "180.76.76.0")
RESOLVERS = ("223.5.5.5", "223.6.6.6")
IDS = [f"NJU-CDN-{i}" for i in range(1, len(POOLS))]
DNS_ROUTES = {"198.19.255.254/32", "fdfe:dcba:9876::2/128"}
LIB = ct.WinDLL("iphlpapi")
FLUSH = ct.WinDLL("dnsapi").DnsFlushResolverCacheEntry_W
FLUSH.argtypes = [ct.c_wchar_p]
FLUSH.restype = ct.c_int


def name(s):
    if not isinstance(s, str) or not s.isascii():
        return ""
    h = s.lower().removesuffix(".")
    if len(h) > 253 or "." not in h or not h.split(".")[-1].isalpha():
        return ""
    label = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
    return h if all(re.fullmatch(label, part) for part in h.split(".")) else ""


def matches(h, patterns):
    return any(h == p or (p.startswith("+.") and (h == p[2:] or h.endswith(p[1:]))) for p in patterns)


def campus_routes():
    """Read a single Windows forwarding table snapshot without spawning PowerShell."""
    luid = ct.c_uint64()
    code = LIB.ConvertInterfaceAliasToLuid(ct.c_wchar_p("aTrustVNIC"), ct.byref(luid))
    if code in (2, 87, 1168):
        return frozenset()
    if code:
        raise OSError(code, "interface")
    table = ct.c_void_p()
    code = LIB.GetIpForwardTable2(socket.AF_UNSPEC, ct.byref(table))
    if code:
        raise OSError(code, "routes")
    try:
        # MIB_IPFORWARD_TABLE2 on Win64, 8-byte header and 104-byte rows.
        if ct.sizeof(ct.c_void_p) != 8:
            raise RuntimeError("Win64 required")
        count = ct.c_uint32.from_address(table.value).value
        if count > 100000:
            raise ValueError("unexpected forwarding table size")
        buf = ct.string_at(table.value + 8, 104 * count)
        entries = set()
        for i in range(0, len(buf), 104):
            if struct.unpack_from("<Q", buf, i)[0] != luid.value:
                continue
            family = struct.unpack_from("<H", buf, i + 12)[0]
            size = buf[i + 40]
            if family == socket.AF_INET:
                packed = buf[i + 16 : i + 20]
            elif family == socket.AF_INET6:
                packed = buf[i + 20 : i + 36]
            else:
                raise ValueError("route family")
            entries.add(ipaddress.ip_network((packed, size), strict=False))
        return frozenset(entries)
    finally:
        LIB.FreeMibTable(table)


def load_yaml(file):
    return yaml.load(file.read_bytes(), Loader=yaml.CSafeLoader)


def atomic(path, data):
    import tempfile

    tmp = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
            tmp = Path(f.name)
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        if tmp:
            tmp.unlink(missing_ok=True)


def stamp():
    return tuple(
        (s.st_mtime_ns, s.st_size)
        for s in ((BASE / p).stat() for p in ("profiles.yaml", "clash-verge.yaml"))
    )


def bound_profile():
    binding = json.loads((HOME / "binding.json").read_bytes())
    profiles = load_yaml(BASE / "profiles.yaml")
    if binding["profile"] != profiles["current"]:
        return False
    return any(
        i.get("uid") == profiles["current"]
        and (i.get("option") or {}).get("script") == binding["script"]
        for i in profiles["items"]
    )


def upstream(prefix):
    return [f"https://{addr}/dns-query#ecs={prefix}/24&ecs-override=true" for addr in RESOLVERS]


def provider(id_):
    return {
        "type": "http",
        "format": "text",
        "behavior": "domain",
        "interval": 0,
        "proxy": "DIRECT",
        "path": f"./ruleset/{id_}.txt",
        "url": f"http://127.0.0.1:{PORT}/{id_}.txt",
    }


class Inactive(Exception):
    """A different profile or no matching live core. Never write in this state."""


class Stream(io.RawIOBase):
    """One request on a local byte-mode pipe. Bound both reads and writes."""

    def __init__(self, handle, seconds):
        super().__init__()
        self.handle = handle
        self.deadline = time.monotonic() + seconds
        self.ov = pywintypes.OVERLAPPED()
        self.ov.hEvent = win32event.CreateEvent(None, True, False, None)

    def readable(self):
        return True

    def wait(self, status):
        if status == winerror.ERROR_IO_PENDING:
            remaining = max(0, int(1000 * (self.deadline - time.monotonic())))
            if win32event.WaitForSingleObject(self.ov.hEvent, remaining) != win32event.WAIT_OBJECT_0:
                win32file.CancelIo(self.handle)
                try:
                    win32file.GetOverlappedResult(self.handle, self.ov, True)
                except pywintypes.error:
                    pass
                raise TimeoutError("Mihomo pipe deadline")
        return win32file.GetOverlappedResult(self.handle, self.ov, True)

    def write(self, data):
        win32event.ResetEvent(self.ov.hEvent)
        status, _ = win32file.WriteFile(self.handle, data, self.ov)
        return self.wait(status)

    def readinto(self, buf):
        win32event.ResetEvent(self.ov.hEvent)
        try:
            status, data = win32file.ReadFile(self.handle, len(buf), self.ov)
            n = self.wait(status)
            buf[:n] = data[:n]
            return n
        except pywintypes.error as err:
            if err.winerror == winerror.ERROR_BROKEN_PIPE:
                return 0
            raise

    def makefile(self, *args, **kwargs):
        return io.BufferedReader(self, 32768)


class Core:
    def __init__(self, cfg):
        pipes = [p for p in os.listdir(PIPE_ROOT) if p.startswith("verge-mihomo-relaypilot-preview-")]
        if len(pipes) != 1:
            raise Inactive("core")
        self.pipe = PIPE_ROOT + pipes[0]
        self._auth = cfg["secret"]
        if not self._auth or "\r" in self._auth or "\n" in self._auth:
            raise Inactive("auth")
        self.pid = None
        self.stamp = stamp()
        providers = cfg["rule-providers"]
        self.domestic = tuple(providers["CN-Shared-CDN"]["payload"])
        self.campus = ("+.nju.edu.cn", *providers["NJU-Library"]["payload"])
        self.mixed = cfg["mixed-port"]

    def exchange(self, path, method="GET", data=b""):
        if not re.fullmatch(r"/[A-Za-z0-9./?=&_-]+", path):
            raise ValueError("API path")
        for attempt in range(5):
            try:
                pipe = win32file.CreateFile(
                    self.pipe,
                    win32con.GENERIC_READ | win32con.GENERIC_WRITE,
                    0,
                    None,
                    win32con.OPEN_EXISTING,
                    win32con.FILE_FLAG_OVERLAPPED | win32con.SECURITY_SQOS_PRESENT,
                    None,
                )
                break
            except (OSError, pywintypes.error):
                if attempt == 4:
                    raise
                time.sleep(0.06 * (attempt + 1))
        with closing(pipe), Stream(pipe, 35 if data else 12) as f:
            pid = ct.c_ulong()
            handle = ct.c_void_p(int(pipe))
            if not ct.windll.kernel32.GetNamedPipeServerProcessId(handle, ct.byref(pid)):
                raise Inactive("pipe")
            if self.pid != pid.value:
                if self.pid is not None or Path(psutil.Process(pid.value).exe()) != CORE_EXE:
                    raise Inactive("identity")
                self.pid = pid.value
            if method != "GET" and self.stamp != stamp():
                raise Inactive("profile changed")
            header = (
                f"{method} {path} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {self._auth}\r\n"
                f"Content-Type: application/json\r\nContent-Length: {len(data)}\r\nConnection: close\r\n\r\n"
            ).encode()
            if f.write(header + data) != len(header) + len(data):
                raise OSError("short write")
            with http.client.HTTPResponse(f) as resp:
                resp.begin()
                body = resp.read()
                if resp.status != (200 if method == "GET" else 204):
                    raise OSError(f"HTTP {resp.status}")
                return json.loads(body) if body else None

    def verify(self, adaptive=True):
        if self.stamp != stamp():
            raise Inactive("profile changed")
        live = self.exchange("/configs")
        tun = live.get("tun") or {}
        if not (
            live["mode"] == "rule"
            and live["mixed-port"] == self.mixed
            and tun.get("enable")
            and tun.get("device") == "RelayPilotDNS"
            and set(tun["route-address"]) == DNS_ROUTES
        ):
            raise Inactive("mode")
        p = self.exchange("/providers/rules")["providers"]
        if (
            p.get("CN-Shared-CDN", {}).get("ruleCount") != len(self.domestic)
            or p.get("NJU-Library", {}).get("ruleCount") != len(self.campus) - 1
        ):
            raise Inactive("profile")
        if adaptive and not all(p.get(i, {}).get("vehicleType", "").lower() == "http" for i in IDS):
            raise Inactive("providers")
        return [p[i]["ruleCount"] for i in IDS] if adaptive else []

    def flush(self, hosts):
        self.verify()
        self.exchange("/cache/dns/flush", "POST")
        return sum(bool(FLUSH(h)) for h in set(hosts) if name(h) == h and h)

    def refresh(self, i):
        if i not in IDS:
            raise ValueError("provider")
        self.exchange("/providers/rules/" + i, "PUT")

    def addresses(self, host):
        if not host or name(host) != host:
            raise ValueError("hostname")
        ips, ttls = set(), []
        for kind in ("A", "AAAA"):
            ans = self.exchange(f"/dns/query?name={host}&type={kind}")
            if ans.get("Status") != 0:
                raise OSError("DNS status")
            for row in ans.get("Answer") or []:
                if row.get("type") in (1, 28):
                    ips.add(ipaddress.ip_address(row["data"]))
                if "TTL" in row:
                    ttls.append(int(row["TTL"]))
        return ips, min(ttls, default=60)
