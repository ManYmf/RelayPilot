import http.client
from contextlib import closing
from pathlib import Path
import sys
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import test_engine as fixture
from traffic import TrafficMonitor, _forwarded


class TrafficTests(unittest.TestCase):
    def test_extracts_only_destinations_and_routes(self):
        def parsed(target, route="DIRECT", source="127.0.0.1:1(浏览器.exe)", kind="info"):
            return _forwarded({"type": kind, "payload": f"[TCP] {source} --> {target} match Match using {route}"})

        self.assertEqual(parsed("CDN.Example.COM.:443"), ("cdn.example.com", "直连"))
        self.assertEqual(parsed("[2001:db8::1]:443", "RelayPilot 自动线路[线路 1]"), ("2001:db8::1", "线路 1"))
        for bad in ("a.example/path:443", "pw@host:80", "a?token=1:443", "host..com:80"):
            self.assertIsNone(parsed(bad))
        self.assertIsNone(parsed("example.com:443", source="mihomo"))
        self.assertIsNone(parsed("example.com:443", kind="warning"))
        self.assertIsNone(parsed("example.com:443", "REJECT"))

    @unittest.skipUnless(sys.platform == "win32" and fixture.core_path(), "需要本机 Mihomo")
    def test_fast_closed_connections_and_core_restart_preserve_totals(self):
        case = fixture.EngineTests("test_failed_node_and_verified_traffic_switch")
        case.setUp()
        self.addCleanup(case.doCleanups)
        monitor = TrafficMonitor()
        previous_total = previous_count = 0
        for _ in range(2):
            case.client.start()
            snapshots = []
            ready = threading.Event()
            saw_access = threading.Event()
            cancel = threading.Event()
            def publish(data):
                snapshots.append(data)
                if data["rates_available"] and data["history_available"]:
                    ready.set()
                if (data["destinations"] and data["destinations"][0]["count"] > previous_count
                        and data["download_total"] > previous_total):
                    saw_access.set()

            worker = threading.Thread(target=monitor.run, args=(case.client, publish, cancel), daemon=True)
            worker.start()
            try:
                self.assertTrue(ready.wait(4), snapshots)
                with closing(http.client.HTTPConnection("127.0.0.1", case.port, timeout=4)) as conn:
                    conn.request("GET", "http://www.bilibili.com/private?token=secret")
                    self.assertEqual(conn.getresponse().read(), b"A")
                self.assertTrue(saw_access.wait(4), snapshots)
            finally:
                cancel.set()
                worker.join(2)
                case.client.close()
            self.assertFalse(worker.is_alive())
            final = snapshots[-1]
            self.assertFalse(final["rates_available"])
            self.assertGreater(final["download_total"], previous_total)
            row, = final["destinations"]
            self.assertEqual((row["host"], row["route"], row["count"]),
                             ("www.bilibili.com", "美国 A", previous_count + 1))
            self.assertIn("B站", row["site"])
            self.assertNotIn("secret", str(final))
            previous_total, previous_count = final["download_total"], row["count"]
