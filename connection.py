import queue
import socket
import threading
import time
import uuid

from engine import Engine, EngineError
from monitor import LATENCY_INTERVALS, run_monitor
from profiles import ProfileError
from system_proxy import ProxyLease, Settings, launch_watchdog
from traffic import TrafficMonitor


class SystemProxyError(RuntimeError):
    pass


class CoreInterrupted(RuntimeError):
    pass


class Connection:
    RETRY_DELAYS = (1, 2, 4)
    STABLE_SECONDS = 30

    def __init__(self, core, profile, port, publish, stop, *, engine_factory=Engine,
                 lease=None, monitor=run_monitor, watchdog=launch_watchdog, scan_request=None,
                 latency_interval=10, traffic_monitoring=False, usage_store=None):
        self.core, self.profile, self.port = core, profile, port
        self.publish, self.stop = publish, stop
        self.engine_factory, self.monitor = engine_factory, monitor
        self.lease = lease or ProxyLease()
        self.watchdog = watchdog
        self.scan_request = scan_request
        self.token = uuid.uuid4().hex
        self.traffic = TrafficMonitor(usage_store=usage_store, session_id=self.token) if traffic_monitoring else None
        self.set_latency_interval(latency_interval)
        self.history = {}
        self.system = False
        self.started = False
        self.guardian = None
        self.retries = 0
        self.last_node = None
        self.switches = 0

    def set_latency_interval(self, seconds):
        if type(seconds) is not int or seconds not in LATENCY_INTERVALS:
            raise ValueError("请选择自动、10 秒、30 秒或 1 分钟")
        self._latency_interval = seconds

    def _check_ownership(self):
        if not self.system:
            return
        try:
            owned = self.lease.backend.read() == Settings(3, f"127.0.0.1:{self.port}")
        except Exception:
            raise SystemProxyError("无法确认 Windows 系统代理设置，连接已结束") from None
        if not owned:
            raise SystemProxyError("系统代理已被其他程序更改，本次连接已结束")

    def _wait_to_restart(self, delay):
        self._check_ownership()
        # While Windows still points here, reserve the port without listening.
        # During backoff, traffic fails closed and another listener cannot take it.
        with socket.socket() as reservation:
            try:
                reservation.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
                reservation.bind(("127.0.0.1", self.port))
            except OSError:
                raise SystemProxyError("本机代理端口已被占用或不可用，已结束重连") from None
            self.publish(dict(state=f"内核重连中 · {delay} 秒后重试", current=None,
                              system=self.system, switches=self.switches))
            deadline = time.monotonic() + delay
            while not self.stop.is_set():
                self._check_ownership()
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                self.stop.wait(min(.25, remaining))

    def _start_watchdog(self):
        self.guardian = self.watchdog(self.token)

    def run(self):
        final = "已断开"
        try:
            while not self.stop.is_set():
                try:
                    self._serve()
                    break
                except (EngineError, CoreInterrupted) as exc:
                    if self.stop.is_set():
                        break
                    if not self.started or self.retries >= len(self.RETRY_DELAYS):
                        if isinstance(exc, CoreInterrupted):
                            raise EngineError("多次重启后内核仍无响应，连接已结束") from None
                        raise
                    delay = self.RETRY_DELAYS[self.retries]
                    self.retries += 1
                    self._wait_to_restart(delay)
        except (ProfileError, EngineError, SystemProxyError) as exc:
            final = str(exc)
        except Exception:
            final = "连接失败，请检查配置文件、内核和本地端口"
        finally:
            if self.guardian is not None or self.system:
                try:
                    self.lease.release(self.token)
                    self.system = False
                except Exception:
                    final = "恢复系统代理失败，请检查 Windows 代理设置"
                finally:
                    if self.guardian is not None:
                        try:
                            self.guardian.stdin.close()
                        except OSError:
                            pass
            self.publish(dict(state=final, system=self.system, current=None, done=True))

    def _serve(self):
        engine = self.engine_factory(self.core, self.profile, self.port)
        updates = queue.Queue()
        cancel = threading.Event()
        worker = None
        traffic_worker = None

        def monitor_nodes(names):
            try:
                if self.scan_request is None and self.monitor is not run_monitor:
                    self.monitor(names, engine.probe, engine.select, updates.put, cancel)
                else:
                    timing = {"read_latency_interval": lambda: self._latency_interval} if self.monitor is run_monitor else {}
                    self.monitor(names, engine.probe_detailed, engine.select, updates.put, cancel,
                                 scan_request=self.scan_request, history=self.history, **timing)
            except Exception:
                pass
            finally:
                if not cancel.is_set():
                    updates.put(None)

        try:
            self._check_ownership()
            self.publish(dict(state="正在启动内核", system=self.system, current=None))
            names = engine.start()
            self.started = True
            if self.stop.is_set():
                return
            self._check_ownership()
            if self.traffic is not None:
                def publish_traffic(snapshot):
                    updates.put({"traffic": snapshot})

                traffic_worker = threading.Thread(target=self.traffic.run,
                                                  args=(engine, publish_traffic, cancel),
                                                  name="relay-traffic", daemon=True)
                traffic_worker.start()
            worker = threading.Thread(target=monitor_nodes, args=(names,), daemon=True)
            worker.start()
            check_at = 0
            stable_since = None
            while not self.stop.is_set():
                try:
                    status = updates.get(timeout=.2)
                except queue.Empty:
                    status = {}
                if self.stop.is_set():
                    break
                if status is None or not engine.alive():
                    raise CoreInterrupted()
                if self.system and time.monotonic() >= check_at:
                    check_at = time.monotonic() + 1
                    self._check_ownership()
                if "nodes" in status or "traffic" in status:
                    self.publish(status)
                elif status:
                    if status.get("current") and status["state"] == "已连接":
                        if not self.system:
                            try:
                                self.lease.acquire(self.port, self.token, self._start_watchdog)
                            except Exception:
                                raise SystemProxyError("无法启用系统代理，请检查 Windows 代理设置及系统策略") from None
                            self.system = True
                        if self.last_node is not None and self.last_node != status["current"]:
                            self.switches += 1
                        self.last_node = status["current"]
                        if stable_since is None:
                            stable_since = time.monotonic()
                    elif not status.get("current"):
                        stable_since = None
                    self.publish(dict(status, system=self.system, switches=self.switches))
                if self.retries and stable_since is not None and time.monotonic() - stable_since >= self.STABLE_SECONDS:
                    self.retries = 0
        finally:
            cancel.set()
            if self.scan_request is not None:
                self.scan_request.clear()
            if traffic_worker is not None:
                # Give the sampler a moment to take final counters while the core is alive.
                traffic_worker.join(.8)
            engine.close()  # Also wakes waiters on the old controller.
            if worker is not None:
                worker.join(.25)
            if traffic_worker is not None:
                traffic_worker.join(1)
                # The session loop has stopped consuming events. Deliver the final counters.
                last_traffic = None
                while True:
                    try:
                        event = updates.get_nowait()
                    except queue.Empty:
                        break
                    if event and "traffic" in event:
                        last_traffic = event
                if last_traffic is not None:
                    self.publish(last_traffic)
