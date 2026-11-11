"""Own one private Windows Mihomo process and its loopback controller."""

import ctypes as C
import http.client
import json
import os
import re
import secrets
import shutil
import socket
import stat
import subprocess
import threading
import time
import uuid
from ctypes import wintypes as W
from pathlib import Path
from urllib.parse import quote, urlencode

import profiles
from quality import NodeProbeTimeout


class EngineError(RuntimeError):
    """A diagnostic safe to show without exposing subscription data."""


class _BasicLimits(C.Structure):
    _fields_ = [
        ("process_time", C.c_int64), ("job_time", C.c_int64), ("flags", W.DWORD),
        ("min_working_set", C.c_size_t), ("max_working_set", C.c_size_t),
        ("active_process_limit", W.DWORD), ("affinity", C.c_size_t),
        ("priority_class", W.DWORD), ("scheduling_class", W.DWORD),
    ]


class _ExtendedLimits(C.Structure):
    _fields_ = [
        ("basic", _BasicLimits), ("io_counters", C.c_uint64 * 6),
        ("process_memory_limit", C.c_size_t), ("job_memory_limit", C.c_size_t),
        ("peak_process_memory", C.c_size_t), ("peak_job_memory", C.c_size_t),
    ]


class _StartupInfo(C.Structure):
    _fields_ = [
        ("cb", W.DWORD), ("reserved", W.LPWSTR), ("desktop", W.LPWSTR),
        ("title", W.LPWSTR), ("x", W.DWORD), ("y", W.DWORD),
        ("x_size", W.DWORD), ("y_size", W.DWORD), ("x_chars", W.DWORD),
        ("y_chars", W.DWORD), ("fill", W.DWORD), ("flags", W.DWORD),
        ("show", W.WORD), ("reserved_size", W.WORD), ("reserved_ptr", W.LPVOID),
        ("stdin", W.HANDLE), ("stdout", W.HANDLE), ("stderr", W.HANDLE),
        ("attributes", W.LPVOID),
    ]


class _ProcessInfo(C.Structure):
    _fields_ = [("process", W.HANDLE), ("thread", W.HANDLE),
                ("pid", W.DWORD), ("tid", W.DWORD)]


def _bind(library, name, result, *args):
    function = getattr(library, name)
    function.restype = result
    function.argtypes = args
    return function


if os.name == "nt":
    _kernel = C.WinDLL("kernel32", use_last_error=True)
    _ip = C.WinDLL("iphlpapi", use_last_error=True)
    _create_job = _bind(_kernel, "CreateJobObjectW", W.HANDLE, W.LPVOID, W.LPCWSTR)
    _set_job = _bind(_kernel, "SetInformationJobObject", W.BOOL,
                     W.HANDLE, C.c_int, W.LPVOID, W.DWORD)
    _init_attributes = _bind(_kernel, "InitializeProcThreadAttributeList", W.BOOL,
                             W.LPVOID, W.DWORD, W.DWORD, C.POINTER(C.c_size_t))
    _update_attribute = _bind(_kernel, "UpdateProcThreadAttribute", W.BOOL, W.LPVOID,
                              W.DWORD, C.c_size_t, W.LPVOID, C.c_size_t, W.LPVOID, W.LPVOID)
    _delete_attributes = _bind(_kernel, "DeleteProcThreadAttributeList", None, W.LPVOID)
    _create_process = _bind(_kernel, "CreateProcessW", W.BOOL, W.LPCWSTR, W.LPWSTR,
                            W.LPVOID, W.LPVOID, W.BOOL, W.DWORD, W.LPVOID, W.LPCWSTR,
                            C.POINTER(_StartupInfo), C.POINTER(_ProcessInfo))
    _close_handle = _bind(_kernel, "CloseHandle", W.BOOL, W.HANDLE)
    _wait = _bind(_kernel, "WaitForSingleObject", W.DWORD, W.HANDLE, W.DWORD)
    _open_lock = _bind(_kernel, "CreateFileW", W.HANDLE, W.LPCWSTR, W.DWORD, W.DWORD,
                       W.LPVOID, W.DWORD, W.DWORD, W.HANDLE)
    _tcp_table = _bind(_ip, "GetExtendedTcpTable", W.DWORD, W.LPVOID,
                       C.POINTER(W.DWORD), W.BOOL, W.ULONG, C.c_int, W.ULONG)


def _checked(value):
    if not value:
        raise C.WinError(C.get_last_error())
    return value


class _Child:
    """Assign the kill-on-close job at process creation, including on GUI crashes."""

    def __init__(self, executable: Path, directory: Path, config: Path):
        self.process = None
        self.job = _checked(_create_job(None, None))
        try:
            limits = _ExtendedLimits()
            limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            _checked(_set_job(self.job, 9, C.byref(limits), C.sizeof(limits)))
            size = C.c_size_t()
            _init_attributes(None, 1, 0, C.byref(size))
            attributes = C.create_string_buffer(size.value)
            _checked(_init_attributes(attributes, 1, 0, C.byref(size)))
            try:
                jobs = (W.HANDLE * 1)(self.job)
                _checked(_update_attribute(attributes, 0, 0x2000D, jobs, C.sizeof(jobs), None, None))
                info, started = _StartupInfo(), _ProcessInfo()
                info.cb = C.sizeof(info)
                info.attributes = C.cast(attributes, W.LPVOID)
                args = [executable, "-d", directory, "-f", config]
                command = C.create_unicode_buffer(subprocess.list2cmdline(args))
                # Mihomo needs Windows paths. Keep unrelated tokens and proxy environment
                # variables out of its environment / avoid forwarding its own probes.
                keys = ("APPDATA", "LOCALAPPDATA", "SystemDrive", "SystemRoot", "TEMP",
                        "TMP", "USERPROFILE", "WINDIR")
                environ = C.create_unicode_buffer("\0".join(f"{k}={os.environ[k]}" for k in keys if k in os.environ) + "\0\0")
                flags = 0x08000000 | 0x00080000 | 0x00000400  # NO_WINDOW, EXTENDED_STARTUPINFO, UNICODE_ENVIRONMENT
                _checked(_create_process(str(executable), command, None, None, False, flags, environ,
                                         str(directory), C.byref(info), C.byref(started)))
                self.process, self.pid = started.process, started.pid
                _close_handle(started.thread)
            finally:
                _delete_attributes(attributes)
        except BaseException:
            self.close()
            raise

    def alive(self):
        return bool(self.process and _wait(self.process, 0) == 258)  # WAIT_TIMEOUT

    def close(self):
        if self.job:
            _close_handle(self.job)
            self.job = None
        if self.process:
            _wait(self.process, 5000)
            _close_handle(self.process)
            self.process = None


def _is_reparse(path):
    return bool(path.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def _runtime_lock(directory, create):
    # No sharing; creation/acquisition are one atomic Win32 call.
    lock = _open_lock(str(directory / "owner.lock"), 0x80000000, 0, None,
                      1 if create else 3, 0x00200080, None)  # OPEN_REPARSE_POINT | NORMAL
    if lock == W.HANDLE(-1).value:
        raise C.WinError(C.get_last_error())
    return lock


class _Runtime:
    def __init__(self):
        app = Path(os.environ["LOCALAPPDATA"]) / "RelayPilot"
        self.root = app / "runtime"
        for directory in (app, self.root):
            directory.mkdir(exist_ok=True)
            if _is_reparse(directory):
                raise EngineError("运行目录不能是链接。")
        for old in self.root.iterdir():
            if not re.fullmatch("[0-9a-f]{32}", old.name):
                continue
            try:
                if _is_reparse(old) or not old.is_dir() or _is_reparse(old / "owner.lock"):
                    continue
                previous = _runtime_lock(old, False)
                _close_handle(previous)
                # Only remove immediate, UUID-named runtime directories carrying our marker.
                shutil.rmtree(old)
            except OSError:
                continue
        self.path = self.root / uuid.uuid4().hex
        self.path.mkdir()
        try:
            self.lock = _runtime_lock(self.path, True)
        except BaseException:
            self.path.rmdir()
            raise

    def close(self):
        _close_handle(self.lock)
        shutil.rmtree(self.path, ignore_errors=True)


def _loopback_listeners(pid, ports):
    """Mihomo can leave its controller up when its proxy port failed to bind."""
    size = W.DWORD()
    table_class = 3  # TCP_TABLE_OWNER_PID_LISTENER
    _tcp_table(None, C.byref(size), False, socket.AF_INET, table_class, 0)
    table = C.create_string_buffer(size.value)
    if _tcp_table(table, C.byref(size), False, socket.AF_INET, table_class, 0):
        return False  # Table grew; readiness loop will retry.
    rows = (W.DWORD * 6 * W.DWORD.from_buffer(table).value).from_buffer(table, 4)
    loopback = int.from_bytes(socket.inet_aton("127.0.0.1"), "little")
    endpoints = {(socket.ntohs(row[2] & 0xffff), row[1]) for row in rows if row[5] == pid}
    return endpoints == {(port, loopback) for port in ports}


def _reserve(port):
    sock = socket.socket()
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        sock.bind(("127.0.0.1", port))
        return sock
    except BaseException:
        sock.close()
        raise


class Engine:
    def __init__(self, core: Path, profile: Path, mixed_port: int):
        self.core, self.profile = Path(core), Path(profile)
        self.mixed_port = mixed_port
        self._lifecycle = threading.RLock()
        self._child = self._runtime = None
        self._api_port = 0
        self._secret = ""
        self._names = ()

    def start(self) -> list[str]:
        with self._lifecycle:
            if self.alive():
                return list(self._names)
            self.close()
            if os.name != "nt":
                raise EngineError("此客户端需要 Windows 10 或更新版本。")
            if not self.core.is_file():
                raise EngineError("未找到 Mihomo 内核，请检查内核文件位置。")
            if not isinstance(self.mixed_port, int) or not 1 <= self.mixed_port <= 65535:
                raise EngineError("代理端口应在 1 到 65535 之间。")
            try:
                try:
                    proxy_reservation = _reserve(self.mixed_port)
                except OSError:
                    raise EngineError("本机代理端口已占用或不可用，请更换端口。") from None
                with proxy_reservation, _reserve(0) as api_reservation:
                    self._api_port = api_reservation.getsockname()[1]
                    self._secret = secrets.token_urlsafe(32)
                    self._runtime = _Runtime()
                    config, names = profiles.build_config(self.profile, self.mixed_port, self._api_port,
                                                          self._secret, self._runtime.path)
                    self._names = tuple(names)
                    path = self._runtime.path / "config.yaml"
                    path.write_text(json.dumps(config, ensure_ascii=False), encoding="utf-8")
                self._child = _Child(self.core.resolve(), self._runtime.path, path)
                self._await_ready()
                # All outbound credentials are now loaded in the core's memory.
                path.unlink()
                return list(self._names)
            except (EngineError, profiles.ProfileError):
                self.close()
                raise
            except Exception:
                self.close()
                raise EngineError("无法启动独立内核，请检查文件和运行目录权限。") from None

    def _await_ready(self):
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline:
            if not self.alive():
                raise EngineError("内核未能加载配置，请检查节点参数与内核版本。")
            if _loopback_listeners(self._child.pid, {self.mixed_port, self._api_port}):
                try:
                    status, group = self._request("GET", self._group_path(), timeout=.5)
                    if status == 200 and group.get("type") == "Selector" and group.get("all") == list(self._names):
                        return
                except (OSError, ValueError, http.client.HTTPException):
                    pass
            time.sleep(.08)
        raise EngineError("本机代理或控制端口未就绪，请检查端口占用与配置。")

    def _group_path(self):
        return "/proxies/" + quote(profiles.GROUP, safe="")

    def _request(self, method, path, *, body=None, timeout=2):
        # Direct socket to the loopback controller; never reads HTTP_PROXY or follows redirects.
        conn = http.client.HTTPConnection("127.0.0.1", self._api_port, timeout=timeout)
        headers = {"Authorization": "Bearer " + self._secret, "Content-Type": "application/json"}
        try:
            conn.request(method, path, body=json.dumps(body) if body is not None else None, headers=headers)
            response = conn.getresponse()
            data = response.read()
            if response.status == 404:
                # A stock core uses a plain-text router response for unknown APIs.
                return response.status, {}
            return response.status, json.loads(data) if data else {}
        finally:
            conn.close()

    def traffic_stream(self, path):
        """Send the request without waiting for the first streaming JSON line."""
        if path not in ("/traffic", "/logs?level=info"):
            raise ValueError("Unknown traffic stream")
        with self._lifecycle:
            if not self.alive():
                raise EngineError("代理内核已停止。")
            port, secret = self._api_port, self._secret
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=.5)
        try:
            conn.request("GET", path, headers={"Authorization": "Bearer " + secret})
            return conn
        except BaseException:
            conn.close()
            raise

    def traffic_totals(self):
        """Read the final core counters, even between its one-second traffic ticks."""
        status, body = self._request("GET", "/connections", timeout=.35)
        if status != 200:
            raise EngineError("无法读取流量统计。")
        return body["uploadTotal"], body["downloadTotal"]

    def site_usage(self, ack=0):
        """Fetch a retryable batch from the local metered core. Stock cores return None."""
        if type(ack) is not int or ack < 0:
            raise ValueError("Invalid site usage acknowledgement")
        try:
            status, body = self._request("GET", f"/site-usage?ack={ack}", timeout=.7)
            if status == 404:
                return None
            if (status == 200 and isinstance(body, dict) and type(body.get("id")) is int
                    and body["id"] >= ack and isinstance(body.get("rows"), list)):
                return body
        except (OSError, ValueError, http.client.HTTPException):
            pass
        raise EngineError("无法读取网站流量统计。")

    def probe(self, name: str, url: str, timeout_ms: int) -> int | None:
        try:
            return self.probe_detailed(name, url, timeout_ms)
        except NodeProbeTimeout:
            return None

    def probe_detailed(self, name: str, url: str, timeout_ms: int) -> int | None:
        """Preserve route timeouts for the node history; controller faults raise EngineError."""
        if not self.alive():
            raise EngineError("代理内核已停止。")
        if name not in self._names:
            raise EngineError("所测节点不在当前内核配置中。")
        query = urlencode({"url": url, "timeout": timeout_ms, "expected": "204"})
        node_path = "/proxies/" + quote(name, safe="")
        try:
            status, result = self._request("GET", node_path + "/delay?" + query, timeout=timeout_ms / 1000 + 1)
            # These two controller statuses are Mihomo's per-route delay/timeout results.
            if status == 504:
                raise NodeProbeTimeout()
            if status == 503:
                return None
            delay = result.get("delay") if isinstance(result, dict) else None
            if status == 200 and type(delay) is int and delay > 0:
                # /delay also returns a latency for unexpected HTTP status codes.
                # The per-URL state is where Mihomo records whether the 204 matched.
                status, state = self._request("GET", node_path, timeout=1)
                if status == 200:
                    healthy = state.get("extra", {}).get(url, {}).get("alive")
                    if type(healthy) is bool:
                        return delay if healthy else None
        except (OSError, ValueError, http.client.HTTPException):
            pass
        raise EngineError("代理内核未能完成健康探测。")

    def select(self, name: str):
        with self._lifecycle:
            if name not in self._names:
                raise ValueError("所选节点不在可用候选中。")
            try:
                status, _ = self._request("PUT", self._group_path(), body={"name": name})
                if status == 204:
                    status, state = self._request("GET", self._group_path())
                    if status == 200 and state.get("now") == name:
                        return
            except (OSError, ValueError, http.client.HTTPException):
                pass
            raise EngineError("内核未确认切换到所选节点。")

    def alive(self) -> bool:
        with self._lifecycle:
            return bool(self._child and self._child.alive())

    def close(self):
        with self._lifecycle:
            if self._child:
                self._child.close()
                self._child = None
            if self._runtime:
                self._runtime.close()
                self._runtime = None
            self._names, self._api_port, self._secret = (), 0, ""
