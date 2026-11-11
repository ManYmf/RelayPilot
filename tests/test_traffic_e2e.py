"""Traffic shown for short HTTP requests and encrypted browser tunnels via real Mihomo."""

from contextlib import closing
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import ssl
import sys
import sysconfig
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from engine import Engine
from test_engine import core_path, free_port
from traffic import TrafficMonitor


CERTS = Path(sysconfig.get_path("stdlib")) / "test" / "certdata"
UPLOAD = b"u" * 5_000
DOWNLOAD = b"d" * 12_000
PRIVATE_PATH = "/private-entry?opaque=only-the-origin-should-see-this"


class LocalPage(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_HEAD(self):
        time.sleep(.015)  # Return a measurable nonzero delay on a fast loopback.
        self.send_response(204 if self.path.endswith("/health") else 404)
        self.end_headers()

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        if body != UPLOAD or not self.path.endswith(PRIVATE_PATH):
            self.send_error(400)
            return
        self.send_response(200)
        self.send_header("Content-Length", str(len(DOWNLOAD)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(DOWNLOAD)

    def do_GET(self):
        if not self.path.endswith("/stream"):
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Length", str(2 * len(DOWNLOAD)))
        self.end_headers()
        self.wfile.write(DOWNLOAD)
        self.wfile.flush()
        self.server.release_transfer.wait(8)
        self.wfile.write(DOWNLOAD)


class FixtureProxy(LocalPage):
    """Terminate the fixture's outbound proxy hop, serving synthetic domains locally."""

    def do_CONNECT(self):
        self.send_response_only(200, "Connection established")
        self.end_headers()
        if self.path.endswith(":443"):
            with self.server.tls.wrap_socket(self.connection, server_side=True) as tunnel:
                LocalPage(tunnel, self.client_address, self.server)
        else:
            LocalPage(self.connection, self.client_address, self.server)
        self.close_connection = True


def post_page(port, host, *, encrypted=False):
    if encrypted:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.check_hostname = False
        context.verify_mode = ssl.CERT_NONE  # Loopback-only fixture certificate.
        client = http.client.HTTPSConnection("127.0.0.1", port, timeout=4, context=context)
        client.set_tunnel(host, 443)
        target = PRIVATE_PATH
    else:
        client = http.client.HTTPConnection("127.0.0.1", port, timeout=4)
        target = f"http://{host}{PRIVATE_PATH}"
    with closing(client):
        client.request("POST", target, body=UPLOAD, headers={"Connection": "close"})
        reply = client.getresponse()
        assert reply.status == 200 and reply.read() == DOWNLOAD


@unittest.skipUnless(sys.platform == "win32" and core_path(), "需要本机 Mihomo")
class TrafficEndToEndTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        env = patch.dict(os.environ, {"LOCALAPPDATA": temp.name})
        env.start()
        self.addCleanup(env.stop)
        self.origin = ThreadingHTTPServer(("127.0.0.1", 0), FixtureProxy)
        self.addCleanup(self.origin.server_close)
        threading.Thread(target=self.origin.serve_forever, daemon=True).start()
        self.addCleanup(self.origin.shutdown)
        self.profile = Path(temp.name) / "fixture.json"
        self.profile.write_text(json.dumps({"proxies": [{
            "name": "fixture route", "type": "http", "server": "127.0.0.1",
            "port": self.origin.server_port,
        }], "rules": ["DOMAIN,localhost,DIRECT", "MATCH,fixture route"]}), encoding="utf-8")
        self.port = free_port()
        self.client = Engine(core_path(), self.profile, self.port)
        self.addCleanup(self.client.close)
        self.client.select(self.client.start()[0])
        self.changed = threading.Condition()
        self.states = []

    def start_monitor(self):
        stop = threading.Event()

        def publish(snapshot):
            with self.changed:
                self.states.append(snapshot)
                self.changed.notify_all()

        worker = threading.Thread(target=TrafficMonitor().run, args=(self.client, publish, stop), daemon=True)
        worker.start()

        def finish():
            stop.set()
            self.client.close()
            worker.join(4)
            self.assertFalse(worker.is_alive())
        self.addCleanup(finish)
        self.wait_snapshot(lambda snapshot: snapshot["history_available"] and snapshot["rates_available"])

    def wait_snapshot(self, predicate):
        with self.changed:
            self.assertTrue(self.changed.wait_for(
                lambda: self.states and predicate(self.states[-1]), timeout=8),
                "未收到预期的流量记录")
            return self.states[-1]

    def test_active_and_completed_transfers_are_attributed_to_their_actual_routes(self):
        if self.client.site_usage(0) is None:
            self.skipTest("需要附带网站用量接口的内核")
        self.start_monitor()
        post_page(self.port, "news.example.com")
        proxy_up, proxy_down = self.client.traffic_totals()
        self.assertGreaterEqual(proxy_down, len(DOWNLOAD))
        self.origin.release_transfer = threading.Event()
        with closing(http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)) as browser:
            browser.request("GET", f"http://localhost:{self.origin.server_port}/stream")
            response = browser.getresponse()
            try:
                self.assertEqual(response.read(len(DOWNLOAD)), DOWNLOAD)
                self.wait_snapshot(lambda snapshot: any(row["site"] == "localhost"
                                   and row.get("direct_down", 0) >= len(DOWNLOAD)
                                   for row in snapshot["destinations"]))
            finally:
                self.origin.release_transfer.set()
            self.assertEqual(response.read(), DOWNLOAD)
        total_up, total_down = self.client.traffic_totals()
        final = self.wait_snapshot(lambda s: s["download_total"] == total_down)
        rows = {row["site"]: row for row in final["destinations"]}
        fields = ("direct_up", "direct_down", "proxy_up", "proxy_down")
        self.assertEqual(tuple(rows["localhost"][k] for k in fields),
                         (total_up - proxy_up, total_down - proxy_down, 0, 0))
        self.assertEqual(tuple(rows["example.com"][k] for k in fields), (0, 0, proxy_up, proxy_down))
        self.assertEqual(final["upload_total"], total_up)

    def test_short_requests_group_subdomains_and_count_completed_traffic(self):
        self.start_monitor()
        self.assertIsNotNone(self.client.probe("fixture route", "http://health.example.net/health", 1500))
        # All requests finish before the next total/speed update.
        for host in ("news.example.com", "assets.example.com", "news.example.com"):
            post_page(self.port, host)

        def complete(snapshot):
            return (snapshot["upload_total"] >= 3 * len(UPLOAD)
                    and snapshot["download_total"] >= 3 * len(DOWNLOAD)
                    and any(row["site"] == "example.com" and row["count"] == 3
                            for row in snapshot["destinations"]))

        result = self.wait_snapshot(complete)
        self.assertEqual(len(result["destinations"]), 1)
        row = result["destinations"][0]
        self.assertEqual(row["host"], "news.example.com")
        self.assertIn("fixture route", row["route"])
        self.assertNotIn(PRIVATE_PATH, repr(self.states))

    @unittest.skipUnless((CERTS / "ssl_key.pem").is_file(), "需要 CPython 本地 TLS 测试证书")
    def test_encrypted_page_exposes_domain_without_path(self):
        self.origin.tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.origin.tls.load_cert_chain(CERTS / "ssl_cert.pem", CERTS / "ssl_key.pem")
        self.start_monitor()
        post_page(self.port, "account.example.org", encrypted=True)
        state = self.wait_snapshot(lambda snapshot: any(row["host"] == "account.example.org"
                                   for row in snapshot["destinations"])
                                   and snapshot["download_total"] >= len(DOWNLOAD))
        self.assertGreaterEqual(state["upload_total"], len(UPLOAD))
        self.assertNotIn(PRIVATE_PATH, repr(self.states))
