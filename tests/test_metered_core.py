"""Check the release core's byte source, including activity between samples."""
from contextlib import closing, ExitStack
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import socket
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from engine import Engine
from test_engine import core_path, free_port
from test_traffic_e2e import FixtureProxy, post_page


@unittest.skipUnless(sys.platform == "win32" and core_path(), "需要本机 Mihomo")
class MeteredCoreTest(unittest.TestCase):
    def test_one_socks_udp_association_reaches_two_hosts(self):
        with ExitStack() as stack:
            temp = stack.enter_context(tempfile.TemporaryDirectory())
            stack.enter_context(patch.dict(os.environ, {"LOCALAPPDATA": temp}))
            profile = Path(temp) / "fixture.json"
            profile.write_text(json.dumps({"proxies": [
                dict(name="unused", type="http", server="127.0.0.1", port=1)],
                "rules": ["MATCH,DIRECT"]}), encoding="utf-8")
            port = free_port()
            core = Engine(core_path(), profile, port)
            stack.callback(core.close)
            core.start()
            if core.site_usage() is None:
                self.skipTest("外部原版内核没有网站字节接口")
            # Keep the control association and the UDP source port fixed for both peers.
            tcp = stack.enter_context(socket.create_connection(("127.0.0.1", port), timeout=4))
            control = stack.enter_context(tcp.makefile("rb"))
            tcp.sendall(b"\x05\x01\x00")
            self.assertEqual(control.read(2), b"\x05\x00")
            tcp.sendall(b"\x05\x03\x00\x01" + bytes(6))
            self.assertEqual(control.read(4), b"\x05\x00\x00\x01")
            control.read(6)
            client = stack.enter_context(socket.socket(socket.AF_INET, socket.SOCK_DGRAM))
            client.settimeout(4)
            expected = {}
            for address, size in (("127.0.0.1", 19), ("127.0.0.2", 43)):
                origin = stack.enter_context(socket.socket(socket.AF_INET, socket.SOCK_DGRAM))
                origin.bind((address, 0))
                origin.settimeout(4)
                prefix = b"\x00\x00\x00\x01" + socket.inet_aton(address)
                destination = origin.getsockname()[1].to_bytes(2, "big")
                client.sendto(prefix + destination + bytes(size), ("127.0.0.1", port))
                packet, source = origin.recvfrom(1024)
                self.assertEqual(len(packet), size)
                origin.sendto(b"r" * (size + 3), source)
                packet, _ = client.recvfrom(1024)
                self.assertTrue(packet.endswith(b"r" * (size + 3)))
                expected[address] = (size, size + 3, 1, True)
            rows = core.site_usage()["rows"]
            actual = {r["host"]: (r["upload"], r["download"], r["count"], r["direct"]) for r in rows}
            self.assertEqual(actual, expected)
            self.assertEqual(core.traffic_totals(), (62, 68))

    def test_short_proxy_and_live_direct_bytes_reconcile_after_replayed_read(self):
        first_part, release = threading.Event(), threading.Event()
        class Download(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Length", "32768")
                self.end_headers()
                self.wfile.write(b"d" * 16384)
                first_part.set()
                release.wait(5)
                self.wfile.write(b"d" * 16384)

            def log_message(self, *args):
                pass

        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, {"LOCALAPPDATA": temp}), \
                ThreadingHTTPServer(("127.0.0.1", 0), FixtureProxy) as upstream, \
                ThreadingHTTPServer(("127.0.0.1", 0), Download) as website:
            servers = (upstream, website)
            for server in servers:
                threading.Thread(target=server.serve_forever, daemon=True).start()
            profile = Path(temp) / "profile.json"
            profile.write_text(json.dumps({
                "proxies": [dict(name="sample", type="http", server="127.0.0.1", port=upstream.server_port)],
                "rules": ["IP-CIDR,127.0.0.0/8,DIRECT,no-resolve", "MATCH,sample"],
            }), encoding="utf-8")
            port = free_port()
            core = Engine(core_path(), profile, port)
            try:
                core.select(core.start()[0])
                if core.site_usage() is None:
                    self.skipTest("外部原版内核没有网站字节接口")
                post_page(port, "sub.example.com")
                first = core.site_usage()
                proxied, = first["rows"]
                self.assertEqual((proxied["host"], proxied["direct"], proxied["route"], proxied["count"]),
                                 ("sub.example.com", False, "sample", 1))
                self.assertGreaterEqual(proxied["download"], 12000)
                with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=5)) as client:
                    client.request("GET", f"http://127.0.0.1:{website.server_port}/private?token=secret")
                    response = client.getresponse()
                    self.assertTrue(first_part.wait(1))
                    self.assertEqual(len(response.read(16384)), 16384)
                    self.assertEqual(core.site_usage(0), first)
                    live = core.site_usage(first["id"])
                    direct, = live["rows"]
                    self.assertEqual((direct["host"], direct["direct"], direct["route"], direct["count"]),
                                     ("127.0.0.1", True, "DIRECT", 1))
                    self.assertGreaterEqual(direct["download"], 16384)
                    release.set()
                    self.assertEqual(len(response.read()), 16384)
                final = core.site_usage(live["id"])
                tail, = final["rows"]
                self.assertEqual((tail["count"], tail["download"]), (0, 16384))
                rows = [proxied, direct, tail]
                self.assertEqual(core.traffic_totals(), (sum(r["upload"] for r in rows),
                                                        sum(r["download"] for r in rows)))
                self.assertEqual(core.site_usage(final["id"])["rows"], [])
                self.assertNotIn("secret", repr(rows))
            finally:
                release.set()
                core.close()
                for server in servers:
                    server.shutdown()
