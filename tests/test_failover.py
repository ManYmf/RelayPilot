"""Exercise automatic route changes through the real mixed listener at production timings."""

import http.client
from contextlib import closing
from functools import partial
import json
import os
from pathlib import Path
import socketserver
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from monitor import run_monitor
from test_engine import Proxy, core_path, free_port


ENDPOINTS = ("http://127.0.0.1:1/health/a", "http://127.0.0.2:1/health/b")


class FaultInjectingProxy(Proxy):
    def handle(self):
        if self.server.drop_packets.is_set():
            # Leave the socket open beyond the production 2.4-second check.
            self.server.release_sockets.wait(6)
            return
        super().handle()


@unittest.skipUnless(sys.platform == "win32" and core_path(), "需要已安装的 Mihomo")
class AutomaticFailoverTest(unittest.TestCase):
    def setUp(self):
        from engine import Engine

        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        env = patch.dict(os.environ, {"LOCALAPPDATA": directory.name})
        env.start()
        self.addCleanup(env.stop)
        self.servers, nodes = {}, []
        for tag in ("A", "B"):
            server = socketserver.ThreadingTCPServer(("127.0.0.1", 0), FaultInjectingProxy)
            server.daemon_threads = True
            server.tag, server.healthy = tag.encode(), True
            server.health_status = b"204 No Content"
            server.health_delay = .015
            server.drop_packets = threading.Event()
            server.release_sockets = threading.Event()
            self.servers[tag] = server
            self.addCleanup(server.server_close)
            threading.Thread(target=server.serve_forever, daemon=True).start()
            self.addCleanup(server.shutdown)
            self.addCleanup(server.release_sockets.set)
            nodes.append({"type": "http", "name": tag, "server": "127.0.0.1",
                          "port": server.server_address[1]})
        profile = Path(directory.name) / "fixture.json"
        profile.write_text(json.dumps({"proxies": nodes}), encoding="utf-8")
        self.port = free_port()
        self.client = Engine(core_path(), profile, self.port)
        self.addCleanup(self.client.close)
        self.names = self.client.start()
        self.changed = threading.Condition()
        self.states, self.checks, self.errors = [], [], []

    def transfer(self):
        with closing(http.client.HTTPConnection("127.0.0.1", self.port, timeout=4)) as conn:
            conn.request("GET", "http://127.0.0.1:1/marker")
            response = conn.getresponse()
            self.assertEqual(response.status, 200)
            return response.read().decode()

    def start_monitor(self, measure=None, **settings):
        stop = threading.Event()
        measure = measure or self.client.probe

        def publish(state):
            with self.changed:
                self.states.append(state)
                self.changed.notify_all()

        def probe(name, url, timeout_ms):
            started = time.monotonic()
            delay = measure(name, url, timeout_ms)
            with self.changed:
                self.checks.append((started, name, url, delay))
                self.changed.notify_all()
            return delay

        def run():
            try:
                run_monitor(self.names, probe, self.client.select, publish, stop,
                            endpoints=ENDPOINTS, **settings)
            except Exception as exc:
                with self.changed:
                    self.errors.append(exc)
                    self.changed.notify_all()

        thread = threading.Thread(target=run, daemon=True)
        thread.start()

        def stop_monitor():
            stop.set()
            thread.join(8)
            self.assertFalse(thread.is_alive())

        self.addCleanup(stop_monitor)

    def wait_for(self, predicate, timeout=20):
        with self.changed:
            self.assertTrue(self.changed.wait_for(lambda: self.errors or predicate(), timeout),
                            f"Expected change within {timeout}s; states={self.states}; checks={self.checks}")
            if self.errors:
                raise self.errors[0]

    def wait_for_node(self, name, timeout=20):
        self.wait_for(lambda: self.states and self.states[-1]["current"] == name, timeout)

    def failed_targets(self, name, since):
        return {url for when, node, url, delay in self.checks
                if when >= since and node == name and delay is None}

    def test_stable_route_receives_traffic_after_repeated_real_timeouts(self):
        from quality import NodeProbeTimeout

        a, b = self.servers["A"], self.servers["B"]
        a.health_delay, b.health_delay = .075, .110
        failures = 0
        degrade = threading.Event()
        def measure(name, url, timeout_ms):
            nonlocal failures
            # A still answers the fallback target, so it stays up and accumulates
            # same-target quality evidence. Later both target checks succeed again.
            if degrade.is_set() and name == "A" and url == ENDPOINTS[0] and failures < 3:
                a.health_delay = .45
                try:
                    return self.client.probe_detailed(name, url, timeout_ms)
                except NodeProbeTimeout:
                    failures += 1
                    raise
                finally:
                    a.health_delay = .075
            return self.client.probe_detailed(name, url, timeout_ms)
        self.start_monitor(measure, active_interval=.15, latency_interval=2.7, timeout_ms=250)
        self.wait_for_node("A", timeout=5)
        self.assertEqual(self.transfer(), "A")
        degrade.set()
        self.wait_for_node("B", timeout=8)
        self.assertEqual(self.transfer(), "B")
        self.assertEqual(failures, 3)
        reason = next(s["reason"] for s in self.states if s["current"] == "B" and s.get("reason"))
        self.assertIn("稳定", reason)
        self.assertFalse(any(s["state"].startswith("线路中断") for s in self.states))
        print(f"Real mixed-port A→B with both routes reachable: {reason}, {failures} earlier timeouts")

    def test_connection_full_scan_distinguishes_real_timeout_and_recovery(self):
        from connection import Connection
        from system_proxy import Settings

        self.servers["B"].health_delay = .08
        stop, scan = threading.Event(), threading.Event()
        snapshots = []
        def publish(event):
            with self.changed:
                (snapshots if "nodes" in event else self.states).append(event)
                self.changed.notify_all()
        # The supervisor and actual Mihomo serve traffic through the mixed port.
        # The Windows proxy lease is private to this test.
        lease = SimpleNamespace(
            acquire=lambda port, token, protect: protect(), release=lambda token: None,
            backend=SimpleNamespace(read=lambda: Settings(3, f"127.0.0.1:{self.port}")))
        conn = Connection(self.client.core, self.client.profile, self.port, publish, stop,
                          engine_factory=lambda *_: self.client, lease=lease, scan_request=scan,
                          monitor=partial(run_monitor, endpoints=ENDPOINTS, timeout_ms=240),
                          watchdog=lambda _: SimpleNamespace(stdin=SimpleNamespace(close=lambda: None)))
        worker = threading.Thread(target=conn.run, daemon=True)
        worker.start()
        def finished():
            return [s for s in snapshots if s["scan"]["state"] == "done"]
        try:
            self.wait_for_node("A", timeout=5)
            self.wait_for(lambda: snapshots and all(n["total"] for n in snapshots[-1]["nodes"]), timeout=5)
            self.servers["B"].drop_packets.set()
            scan.set()
            self.wait_for(finished, timeout=8)
            rows = {row["name"]: row for row in finished()[0]["nodes"]}
            self.assertEqual(finished()[0]["scan"]["checked"], 2)
            self.assertGreater(rows["B"]["timeouts"], 0)
            self.assertGreaterEqual(rows["B"]["failures"], rows["B"]["timeouts"])
            self.assertGreater(rows["A"]["median_ms"], 0)
            self.assertEqual(rows["A"]["timeouts"], 0)
            self.assertEqual(self.transfer(), "A")
            completed_at = rows["B"]["last_checked"]
            self.servers["B"].drop_packets.clear()
            scan.set()
            self.wait_for(lambda: any(s["scan"]["state"] == "done" and
                             any(n["name"] == "B" and n["last_checked"] > completed_at for n in s["nodes"])
                             for s in snapshots), timeout=8)
            self.assertEqual(self.transfer(), "A")
        finally:
            stop.set()
            self.servers["B"].release_sockets.set()
            worker.join(8)
            self.assertFalse(worker.is_alive())

    def test_mixed_listener_moves_to_faster_healthy_route_at_production_cadence(self):
        a, b = self.servers["A"], self.servers["B"]
        a.health_delay, b.health_delay = .025, .320
        self.start_monitor()
        self.wait_for_node("A")
        # Change latencies only after both real initial probes have completed.
        self.wait_for(lambda: any(n == "B" and d is not None for _, n, _, d in self.checks))
        start = time.monotonic()
        a.health_delay, b.health_delay = .320, .025
        before = self.transfer()
        self.assertEqual(before, "A")
        self.wait_for_node("B", timeout=15)
        after = self.transfer()
        elapsed = time.monotonic() - start
        self.assertEqual(after, "B")
        self.assertEqual(self.states[-1]["switches"], 1)
        self.assertTrue(all(d is not None for _, _, _, d in self.checks))
        samples = {name: [d for when, n, _, d in self.checks if n == name and when >= start]
                   for name in ("A", "B")}
        self.assertTrue(samples["A"], samples)
        self.assertGreaterEqual(len(samples["B"]), 2, samples)
        self.assertGreater(min(samples["A"]), max(samples["B"]) + 20, samples)
        self.assertGreater(elapsed, 7)
        print(f"\nMihomo loopback two healthy routes: mixed marker {before}→{after} in {elapsed:.2f}s, "
              f"actual A RTT {samples['A']} ms, B RTT {samples['B']} ms")

    def test_real_transfer_recovers_and_sticks_to_healthy_backup(self):
        a, b = self.servers["A"], self.servers["B"]
        b.healthy = False
        self.start_monitor()
        self.wait_for_node("A")
        self.assertEqual(self.transfer(), "A")
        b.healthy = True
        start = time.monotonic()
        a.healthy = False
        self.wait_for_node("B")
        self.assertEqual(self.transfer(), "B")
        elapsed = time.monotonic() - start
        self.assertEqual(self.failed_targets("A", start), set(ENDPOINTS))

        restored = time.monotonic()
        a.health_delay = .150  # Healthy again, still slower than B.
        a.healthy = True
        self.wait_for(lambda: any(t >= restored and n == "A" and d is not None
                                  for t, n, _, d in self.checks))
        self.assertEqual(self.transfer(), "B")
        self.assertEqual(self.states[-1]["switches"], 1)

        all_down = time.monotonic()
        a.healthy = b.healthy = False
        self.wait_for_node(None)
        self.wait_for(lambda: self.failed_targets("A", all_down) == set(ENDPOINTS))
        recovery_start = time.monotonic()
        a.healthy = True
        self.wait_for_node("A")
        self.assertEqual(self.transfer(), "A")
        recovery = time.monotonic() - recovery_start
        self.assertEqual(self.states[-1]["switches"], 2)

        b.healthy = True
        silent_start = time.monotonic()
        a.drop_packets.set()
        self.wait_for_node("B")
        self.assertEqual(self.transfer(), "B")
        silent_elapsed = time.monotonic() - silent_start
        self.assertEqual(self.failed_targets("A", silent_start), set(ENDPOINTS))
        self.assertEqual(self.states[-1]["switches"], 3)
        print(f"\nMihomo loopback hard loss A→B {elapsed:.2f}s; "
              f"all-down recovery→A {recovery:.2f}s; silent loss A→B {silent_elapsed:.2f}s")


if __name__ == "__main__":
    unittest.main()
