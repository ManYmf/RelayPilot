import threading
import sys
import socket
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from connection import Connection
from engine import EngineError
from system_proxy import Settings


class ConnectionTests(unittest.TestCase):
    def supervised(self, on_event, *, restart_error=None, delays=(.02, .03), repeat_crash=False):
        stop, first_connected = threading.Event(), threading.Event()
        self.events, self.routes = [], []
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            self.port = sock.getsockname()[1]
        self.owned = Settings(3, f"127.0.0.1:{self.port}")
        self.settings = self.owned
        self.lease = Mock()
        self.lease.backend.read.side_effect = lambda: self.settings
        self.lease.acquire.side_effect = lambda port, token, protect: protect()
        self.guardian = SimpleNamespace(stdin=Mock())
        def engine_factory(*args):
            route = Mock()
            count = len(self.routes)
            route.start.side_effect = restart_error if count and restart_error else lambda: [str(count)]
            self.routes.append(route)
            return route
        def monitor(names, probe, select, publish, cancel):
            publish(dict(state="正在检测线路", current=None))
            publish(dict(state="已连接", current=names[0]))
            if names == ["0"]:
                first_connected.wait(2)
                raise RuntimeError("test controller hang")
            if repeat_crash:
                raise RuntimeError("test repeated core crash")
            cancel.wait(2)
        def publish(status):
            self.events.append(status)
            on_event(status, stop)
            if status.get("state") == "已连接":
                first_connected.set()
        session = Connection(Path("core"), Path("source"), self.port, publish, stop,
                             engine_factory=engine_factory, lease=self.lease, monitor=monitor,
                             watchdog=lambda token: self.guardian)
        session.RETRY_DELAYS = delays
        return session

    def test_supervised_restart_keeps_one_lease_and_clears_current_until_reverified(self):
        def on_event(status, stop):
            if status.get("current") == "1":
                stop.set()
            if not status.get("done"):
                self.lease.release.assert_not_called()
        session = self.supervised(on_event)
        session.run()
        self.assertEqual(len(self.routes), 2)
        self.lease.acquire.assert_called_once()
        self.lease.release.assert_called_once()
        self.guardian.stdin.close.assert_called_once()
        active = next(i for i,s in enumerate(self.events) if s.get("current") == "0")
        self.assertTrue(all(s["system"] for s in self.events[active:-1]))
        for status in self.events[active + 1:-2]:
            self.assertIn("current", status)
            self.assertIsNone(status["current"])
        for route in self.routes:
            route.close.assert_called_once()

    def test_concurrent_stop_interrupts_retry_and_releases_once(self):
        retry = threading.Event()
        def on_event(status, stop):
            if "重连" in status["state"]:
                retry.set()
        session = self.supervised(on_event, delays=(8,))
        worker = threading.Thread(target=session.run, daemon=True)
        worker.start()
        try:
            self.assertTrue(retry.wait(2))
            self.lease.release.assert_not_called()
        finally:
            session.stop.set()
            worker.join(2)
        self.assertFalse(worker.is_alive())
        self.assertEqual(len(self.routes), 1)
        self.lease.release.assert_called_once()

    def test_core_restart_preserves_node_history_and_cancels_old_scan_request(self):
        scan = threading.Event()
        histories = []
        marker = object()
        def on_event(status, stop):
            if status.get("current") == "1":
                stop.set()
        def monitor(names, probe, select, publish, cancel, *, scan_request, history):
            histories.append(history.get("retained"))
            if names == ["0"]:
                history["retained"] = marker
                scan_request.set()
                raise RuntimeError("replace the core")
            publish(dict(nodes=[], scan=dict(state="idle", checked=0, total=0)))
            publish(dict(state="已连接", current="1"))
            cancel.wait(2)
        session = self.supervised(on_event)
        session.scan_request = scan
        session.monitor = monitor
        session.run()
        self.assertEqual(histories, [None, marker])
        self.assertFalse(scan.is_set())
        self.assertTrue(any("nodes" in event and "state" not in event for event in self.events))

    def test_ownership_changed_during_backoff(self):
        def on_event(status, stop):
            if "重连" in status["state"]:
                self.settings = Settings(3, "another-proxy:99")
            if status.get("current") == "1":
                stop.set()
        session = self.supervised(on_event)
        session.run()
        self.assertEqual(len(self.routes), 1)
        self.lease.release.assert_called_once()
        self.assertIn("其他程序", self.events[-1]["state"])

    def test_stolen_port_ends_session_without_sending_traffic_to_it(self):
        with socket.socket() as foreign:
            def on_event(status, stop):
                if status.get("current") == "0":
                    foreign.bind(("127.0.0.1", self.port))
                    foreign.listen()
                if status.get("current") == "1":
                    stop.set()
            session = self.supervised(on_event)
            session.run()
        self.assertEqual(len(self.routes), 1)
        self.lease.release.assert_called_once()
        self.assertIn("端口", self.events[-1]["state"])
        self.assertFalse(self.events[-1]["system"])

    def test_transient_start_failures_have_a_bounded_retry_budget(self):
        def on_event(status, stop):
            if len(self.routes) >= 4:
                stop.set()
        session = self.supervised(on_event, restart_error=EngineError("暂时无法启动"), delays=(.01, .01))
        session.run()
        self.assertEqual(len(self.routes), 3)
        self.lease.release.assert_called_once()
        self.assertIn("暂时无法启动", self.events[-1]["state"])

    def test_immediately_crashing_replacements_cannot_loop_indefinitely(self):
        def on_event(status, stop):
            if len(self.routes) >= 4:
                stop.set()
        session = self.supervised(on_event, delays=(.01, .01), repeat_crash=True)
        session.run()
        self.assertEqual(len(self.routes), 3)
        self.lease.release.assert_called_once()
        self.assertIn("多次重启", self.events[-1]["state"])

    def test_backoff_reservation_prevents_takeover(self):
        def on_event(status, stop):
            if "重连" in status["state"]:
                with socket.socket() as contender:
                    with self.assertRaises(OSError):
                        contender.bind(("127.0.0.1", self.port))
                stop.set()
        session = self.supervised(on_event)
        session.run()
        self.assertEqual(len(self.routes), 1)
        self.assertEqual(self.events[-1]["state"], "已断开")
    def run_connection(self, monitor, alive=lambda: True, owner=None, start_error=False):
        stop, events = threading.Event(), []
        route = Mock()
        route.start.side_effect = ValueError() if start_error else lambda: ["test"]
        route.alive = alive
        lease = Mock()
        lease.backend.read.side_effect = owner or (lambda: Settings(3, "127.0.0.1:17897"))
        def publish(state):
            events.append(state)
            if state.get("state") == "已连接":
                stop.set()
        guardian = SimpleNamespace(stdin=Mock())
        lease.acquire.side_effect = lambda port, token, watch: watch()
        session = Connection(Path("core"), Path("source"), 17897, publish, stop,
                             engine_factory=lambda *args: route, lease=lease,
                             monitor=monitor, watchdog=lambda token: guardian)
        session.run()
        return route, lease, events

    def test_uses_system_proxy_only_after_confirmed_node(self):
        def monitor(names, probe, select, publish, stop):
            publish(dict(state="检测中", current=None))
            publish(dict(state="已连接", current="test", latency=10, switches=0))
            stop.wait(2)
        engine, lease, events = self.run_connection(monitor)
        self.assertEqual(lease.acquire.call_count, 1)
        self.assertTrue(next(s for s in events if s["state"] == "已连接")["system"])
        lease.release.assert_called_once()
        engine.close.assert_called_once()

    def test_invalid_profile_never_takes_system_proxy(self):
        engine, lease, events = self.run_connection(None, start_error=True)
        lease.acquire.assert_not_called()
        engine.close.assert_called_once()
        self.assertTrue(events[-1]["done"])
        self.assertFalse(events[-1]["system"])
