import http.client
import json
import os
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

APP = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(APP))

try:
    import engine
except ModuleNotFoundError:
    engine = None


def core_path():
    candidates = [
        Path(os.environ.get("RELAYPILOT_TEST_CORE", "")),
        APP / "Windows" / "runtime" / "mihomo.exe",
        APP / "runtime" / "mihomo.exe",
        APP.parents[1] / "WindowsPolicyVPN" / "client" / "src-tauri" / "sidecar"
        / "verge-mihomo-x86_64-pc-windows-msvc.exe",
    ]
    return next((path for path in candidates if path.is_file()), None)


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class Proxy(socketserver.StreamRequestHandler):
    def handle(self):
        self.request.settimeout(3)
        for _ in range(2):
            line = self.rfile.readline()
            if not line:
                return
            while self.rfile.readline().strip():
                pass
            if not self.server.healthy:
                return
            if line.startswith(b"CONNECT "):
                self.wfile.write(b"HTTP/1.1 200 Connection established\r\n\r\n")
                continue
            if b"/health" in line:
                time.sleep(self.server.health_delay)
                try:
                    self.wfile.write(b"HTTP/1.1 " + self.server.health_status + b"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    pass
            else:
                self.wfile.write(b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\nConnection: close\r\n\r\n" + self.server.tag)
            return


@unittest.skipUnless(sys.platform == "win32" and core_path(), "需要本机 Mihomo")
class EngineTests(unittest.TestCase):
    def setUp(self):
        self.assertIsNotNone(engine, "engine and its profile dependency must be importable")
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.env = patch.dict(os.environ, {"LOCALAPPDATA": self.temp.name, "HTTP_PROXY": "http://127.0.0.1:1"})
        self.env.start()
        self.addCleanup(self.env.stop)
        self.directory = Path(self.temp.name)
        self.profile = self.directory / "source.json"
        self.nodes = []
        self.servers = []
        for tag in ("A", "B"):
            server = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Proxy)
            server.daemon_threads = True
            server.tag, server.healthy = tag.encode(), True
            server.health_status = b"204 No Content"
            server.health_delay = .015
            self.addCleanup(server.server_close)
            threading.Thread(target=server.serve_forever, daemon=True).start()
            self.addCleanup(server.shutdown)
            self.servers.append(server)
            self.nodes.append({"name": "美国 " + tag, "type": "http", "server": "127.0.0.1", "port": server.server_address[1]})
        self.profile.write_text(json.dumps({"proxies": self.nodes}), encoding="utf-8")
        self.port = free_port()
        self.client = engine.Engine(core_path(), self.profile, self.port)
        self.addCleanup(self.client.close)

    def test_failed_node_and_verified_traffic_switch(self):
        names = self.client.start()
        self.assertCountEqual(names, [n["name"] for n in self.nodes])
        self.assertTrue(self.client.alive())
        for name in names:
            self.client.select(name)
            conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=4)
            try:
                conn.request("GET", "http://198.51.100.5/result")
                self.assertEqual(conn.getresponse().read(), name[-1].encode())
            finally:
                conn.close()
            self.assertIsNotNone(self.client.probe(name, "http://198.51.100.5/health", 1600))
        self.servers[0].healthy = False
        self.assertIsNone(self.client.probe(self.nodes[0]["name"], "http://198.51.100.5/health", 1200))
        with self.assertRaises(ValueError):
            self.client.select("DIRECT")
        self.assertFalse(list(self.directory.glob("RelayPilot/runtime/*/config.yaml")))
        self.client.close()
        self.assertFalse(self.client.alive())
        self.assertFalse(list(self.directory.glob("RelayPilot/runtime/*")))

    def test_controller_failure_is_reported_separately_from_node_failure(self):
        name = self.client.start()[0]
        conn = http.client.HTTPConnection("127.0.0.1", self.client._api_port, timeout=2)
        try:
            conn.request("GET", "/version")
            self.assertEqual(conn.getresponse().status, 401)
        finally:
            conn.close()
        self.client._child.close()  # Unexpected death of the owned child.
        with self.assertRaisesRegex(engine.EngineError, "内核"):
            self.client.probe(name, "http://198.51.100.5/health", 500)

    def test_route_timeout_and_unresponsive_controller(self):
        name = self.client.start()[0]
        self.servers[0].health_delay = .5
        url = "http://198.51.100.5/health"
        self.assertIsNone(self.client.probe(name, url, 150))
        with self.assertRaises(engine.NodeProbeTimeout):
            self.client.probe_detailed(name, url, 150)
        self.servers[0].healthy = False
        self.assertIsNone(self.client.probe_detailed(name, url, 150))
        with socket.socket() as stalled_controller:
            stalled_controller.bind(("127.0.0.1", 0))
            stalled_controller.listen()
            self.client._api_port = stalled_controller.getsockname()[1]
            with self.assertRaisesRegex(engine.EngineError, "内核"):
                self.client.probe(name, url, 150)

    def test_rejects_captive_portal_or_http_error_with_a_measured_delay(self):
        name = self.client.start()[0]
        for response in (b"200 OK", b"302 Found", b"502 Bad Gateway", b"204 No Content"):
            with self.subTest(response=response):
                self.servers[0].health_status = response
                result = self.client.probe(name, "http://198.51.100.5/health", 1200)
                self.assertEqual(result is not None, response.startswith(b"204"))

    def test_occupied_proxy_port_does_not_start(self):
        with socket.socket() as other:
            other.bind(("127.0.0.1", self.port))
            other.listen()
            with self.assertRaisesRegex(Exception, "端口"):
                self.client.start()
            self.assertFalse(self.client.alive())
        self.assertFalse(list(self.directory.glob("RelayPilot/runtime/*")))

    def test_unexpected_parent_exit_stops_core_and_next_start_cleans_up(self):
        source = ("import sys,time; from pathlib import Path; from engine import Engine; "
                  "e=Engine(Path(sys.argv[1]),Path(sys.argv[2]),int(sys.argv[3])); "
                  "e.start(); print('ready',flush=True); time.sleep(20)")
        child = subprocess.Popen([sys.executable, "-c", source, str(core_path()), str(self.profile), str(self.port)],
                                 cwd=APP, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        try:
            self.assertEqual(child.stdout.readline().strip(), "ready")
        finally:
            child.kill()
            child.wait(timeout=5)
            child.stdout.close()
        deadline = time.monotonic() + 4
        while time.monotonic() < deadline:
            with socket.socket() as sock:
                sock.settimeout(.1)
                if sock.connect_ex(("127.0.0.1", self.port)) != 0:
                    break
            time.sleep(.05)
        self.assertTrue(list(self.directory.glob("RelayPilot/runtime/*")))
        self.client.start()
        self.assertEqual(len(list(self.directory.glob("RelayPilot/runtime/*"))), 1)


if __name__ == "__main__":
    unittest.main()
