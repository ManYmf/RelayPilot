"""Own the current user's default Windows proxy for one connected session."""
import ctypes as C
from ctypes import wintypes as W
from contextlib import contextmanager
from dataclasses import asdict, dataclass
import json
import msvcrt
import os
from pathlib import Path
import subprocess
import sys


DATA = Path(os.environ["LOCALAPPDATA"]) / "RelayPilot"


@dataclass(frozen=True)
class Settings:
    flags: int
    server: str


class Value(C.Union):
    _fields_ = [("number", W.DWORD), ("text", C.c_void_p), ("time", W.FILETIME)]


class Option(C.Structure):
    _fields_ = [("option", W.DWORD), ("value", Value)]


class OptionList(C.Structure):
    _fields_ = [("size", W.DWORD), ("connection", W.LPWSTR), ("count", W.DWORD),
                ("error", W.DWORD), ("options", C.POINTER(Option))]


def _api(dll, name, restype, *argtypes):
    fn = getattr(dll, name)
    fn.restype = restype
    fn.argtypes = list(argtypes)
    return fn


_inet = C.WinDLL("wininet", use_last_error=True)
_kernel = C.WinDLL("kernel32", use_last_error=True)
_query = _api(_inet, "InternetQueryOptionW", W.BOOL, W.HANDLE, W.DWORD, C.c_void_p, C.POINTER(W.DWORD))
_set = _api(_inet, "InternetSetOptionW", W.BOOL, W.HANDLE, W.DWORD, C.c_void_p, W.DWORD)
_free = _api(_kernel, "GlobalFree", W.HANDLE, W.HANDLE)
_event = _api(_kernel, "CreateEventW", W.HANDLE, C.c_void_p, W.BOOL, W.BOOL, W.LPCWSTR)
_signal = _api(_kernel, "SetEvent", W.BOOL, W.HANDLE)
_wait = _api(_kernel, "WaitForSingleObject", W.DWORD, W.HANDLE, W.DWORD)
_close = _api(_kernel, "CloseHandle", W.BOOL, W.HANDLE)
_stdin = _api(_kernel, "GetStdHandle", W.HANDLE, W.DWORD)
_read = _api(_kernel, "ReadFile", W.BOOL, W.HANDLE, C.c_void_p, W.DWORD, C.POINTER(W.DWORD), C.c_void_p)


class WindowsProxy:
    """Use WinINet's LAN connection. Only proxy flags and server are changed."""
    def read(self):
        options = (Option * 2)()
        options[0].option = 10  # INTERNET_PER_CONN_FLAGS_UI includes the saved WPAD preference.
        options[1].option = 2
        info = OptionList(C.sizeof(OptionList), None, 2, 0, options)
        size = W.DWORD(C.sizeof(info))
        if not _query(None, 75, C.byref(info), C.byref(size)):
            raise OSError("无法读取 Windows 系统代理")
        address = options[1].value.text
        try:
            return Settings(options[0].value.number, C.wstring_at(address) if address else "")
        finally:
            if address:
                _free(address)

    def write(self, settings):
        options = (Option * 2)()
        options[0].option = 1
        options[0].value.number = settings.flags
        address = C.create_unicode_buffer(settings.server)
        options[1].option = 2
        options[1].value.text = C.cast(address, C.c_void_p).value
        info = OptionList(C.sizeof(OptionList), None, 2, 0, options)
        if not _set(None, 75, C.byref(info), C.sizeof(info)):
            raise OSError("Windows 拒绝修改系统代理，请检查系统策略")
        notified = _set(None, 39, None, 0)  # INTERNET_OPTION_SETTINGS_CHANGED
        _set(None, 37, None, 0)  # Request an immediate refresh where available.
        if not notified:
            raise OSError("Windows 未确认系统代理变更通知。")


@contextmanager
def file_lock(path, wait=True):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a+b") as handle:
        handle.seek(0)
        msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK if wait else msvcrt.LK_NBLCK, 1)
        try:
            yield
        finally:
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)


def save_json(path, data):
    tmp = path.with_suffix(".tmp")
    with tmp.open("w", encoding="utf-8") as out:
        json.dump(data, out, ensure_ascii=False)
        out.flush()
        os.fsync(out.fileno())
    os.replace(tmp, path)


class ProxyLease:
    def __init__(self, directory=DATA, backend=None):
        self.directory = directory
        self.backend = backend or WindowsProxy()
        self.journal = directory / "proxy-session.json"
        self.lock = directory / "proxy.lock"

    def acquire(self, port, token, start_watchdog):
        with file_lock(self.lock):
            self._release(None)
            before = self.backend.read()
            owned = Settings(3, f"127.0.0.1:{port}")
            start_watchdog()
            record = dict(token=token, before=asdict(before), owned=asdict(owned), phase="applying")
            save_json(self.journal, record)
            try:
                self.backend.write(owned)
                record["phase"] = "active"
                save_json(self.journal, record)
                if self.backend.read() != owned:
                    raise OSError("系统代理已被其他程序修改")
            except BaseException:
                self._release(token)
                raise

    def release(self, token):
        with file_lock(self.lock):
            self._release(token)

    def _release(self, token):
        if not self.journal.exists():
            return
        record = json.loads(self.journal.read_text(encoding="utf-8"))
        if token is not None and record["token"] != token:
            return
        owned = Settings(**record["owned"])
        before = Settings(**record["before"])
        current = self.backend.read()
        phase = record.get("phase", "active")
        restore = None
        if current.server == owned.server:
            # Windows retains the address when users disable manual proxy or enable PAC.
            # Return their saved address while respecting their newly selected mode.
            flags = before.flags if current.flags == owned.flags else current.flags
            restore = Settings(flags, before.server)
        elif current.server == before.server:
            # A two-option WinINet update can fail after applying only one option.
            if phase == "applying" and current.flags == owned.flags:
                restore = before
            elif phase == "restoring" and current.flags in (owned.flags, record["restore_flags"]):
                restore = Settings(record["restore_flags"], before.server)
        if restore is not None and (current != restore or phase == "restoring"):
            # Keep the intended result until both the settings and their notification succeed.
            record.update(phase="restoring", restore_flags=restore.flags)
            save_json(self.journal, record)
            self.backend.write(restore)
            if self.backend.read() != restore:
                raise OSError("未能恢复先前的 Windows 系统代理")
        self.journal.unlink()


def _ready_event(token):
    handle = _event(None, True, False, "Local\\RelayPilot-Watch-" + token)
    if not handle:
        raise C.WinError(C.get_last_error())
    return handle


def launch_watchdog(token):
    """The inherited pipe reaches EOF even if Windows terminates the GUI."""
    command = [sys.executable]
    if not getattr(sys, "frozen", False):
        command.append(str(Path(__file__).with_name("app.py")))
    ready = _ready_event(token)
    try:
        child = subprocess.Popen([*command, "--watch", token], stdin=subprocess.PIPE,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                 creationflags=subprocess.CREATE_NO_WINDOW)
        if _wait(ready, 8000) != 0 or child.poll() is not None:
            child.stdin.close()
            raise OSError("系统代理恢复进程启动失败")
        return child
    finally:
        _close(ready)


def watch_parent(token):
    ready = _ready_event(token)
    try:
        _signal(ready)
    finally:
        _close(ready)
    data, count = C.create_string_buffer(1), W.DWORD()
    _read(_stdin(0xfffffff6), data, 1, C.byref(count), None)
    ProxyLease().release(token)
