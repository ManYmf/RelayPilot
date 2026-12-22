"""Domestic DNS alternatives and atomic updates of three Mihomo domain providers."""

import concurrent.futures as futures
import http.client
import http.server
import ipaddress
import json
import socket
import ssl
import sys
import threading
from contextlib import contextmanager

from local_network import HOME, IDS, POOLS, PORT, RESOLVERS, atomic, matches, name

sys.path.insert(0, str(HOME / "lib"))
import dns.edns
import dns.flags
import dns.message
import dns.rcode

BOOK = HOME / "choices.json"
LIMIT = 128
SSL = ssl.create_default_context()


def eligible(host, core):
    return bool(
        host and name(host) == host and matches(host, core.domestic) and not matches(host, core.campus)
    )


def safe(ips, routes, quarantine):
    return (
        bool(ips)
        and any(ip.version == 4 for ip in ips)
        and all(
            ip.is_global
            and not ip.is_multicast
            and ip not in quarantine
            and not any(ip in n for n in routes)
            for ip in ips
        )
    )


def doh(host, prefix, addr):
    """Only send the same public names and synthetic ECS values already used by Mihomo."""
    if prefix not in POOLS or addr not in RESOLVERS or not host or host != name(host):
        raise ValueError("DoH scope")
    client = http.client.HTTPSConnection(addr, timeout=2.5, context=SSL)
    try:
        ips = set()
        for kind in ("A", "AAAA"):
            msg = dns.message.make_query(
                host + ".", kind, options=[dns.edns.ECSOption(prefix, 24)], payload=1232
            )
            client.request(
                "POST",
                "/dns-query",
                body=msg.to_wire(),
                headers={
                    "Accept": "application/dns-message",
                    "Content-Type": "application/dns-message",
                },
            )
            response = client.getresponse()
            if (
                response.status != 200
                or response.headers.get_content_type() != "application/dns-message"
            ):
                raise OSError("DoH response")
            answer = dns.message.from_wire(response.read(65536))
            if (
                not msg.is_response(answer)
                or answer.flags & dns.flags.TC
                or answer.rcode() != dns.rcode.NOERROR
            ):
                raise OSError("unusable DoH result")
            for row in answer.resolve_chaining().answer or []:
                ips.add(ipaddress.ip_address(row.address))
        return ips
    finally:
        client.close()


def probe(host, index, core, routes, quarantine):
    if not eligible(host, core) or index not in range(len(POOLS)):
        return False
    try:
        with futures.ThreadPoolExecutor(max_workers=2) as executor:
            replies = executor.map(lambda addr: doh(host, POOLS[index], addr), RESOLVERS)
            return all(safe(ips, routes, quarantine) for ips in replies)
    except (OSError, http.client.HTTPException, ValueError, dns.exception.DNSException):
        return False


def lists(choices):
    return {id_: sorted(h for h, pool in choices.items() if pool == i) for i, id_ in enumerate(IDS, 1)}


def checked(choices, core):
    if (
        not isinstance(choices, dict)
        or len(choices) > LIMIT
        or any(
            not eligible(h, core) or type(idx) is not int or idx not in range(1, len(POOLS))
            for h, idx in choices.items()
        )
    ):
        raise ValueError("invalid domestic list")
    return choices


def read_choices(core):
    if not BOOK.exists():
        return {}
    try:
        raw = json.loads(BOOK.read_bytes())
    except (ValueError, RecursionError):
        raw = None
    valid = {}
    if isinstance(raw, dict) and len(raw) <= LIMIT:
        valid = {
            h: i for h, i in raw.items() if eligible(h, core) and type(i) is int and 0 < i < len(POOLS)
        }
    if valid != raw:
        atomic(BOOK, json.dumps(valid, sort_keys=True).encode())
    return checked(valid, core)


class LocalHTTP(http.server.HTTPServer):
    allow_reuse_address = False

    def server_bind(self):
        self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()

    def get_request(self):
        conn, peer = super().get_request()
        conn.settimeout(1.5)
        return conn, peer

    def handle_error(self, *args):
        pass


class ListHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if (
            self.client_address[0] != "127.0.0.1"
            or self.headers.get("Host") != f"127.0.0.1:{PORT}"
            or self.path not in self.server.files
        ):
            self.send_error(404)
            return
        data = self.server.files[self.path]
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


@contextmanager
def serve(core, choices):
    """The core runs under a service account with its own provider cache. No permanent listener."""
    content = lists(checked(choices, core))
    with LocalHTTP(("127.0.0.1", PORT), ListHandler) as httpd:
        httpd.files = {
            f"/{k}.txt": ("# NJU Split\n" + "".join(h + "\n" for h in hosts)).encode("ascii")
            for k, hosts in content.items()
        }
        worker = threading.Thread(target=httpd.serve_forever, args=(0.05,), daemon=True)
        worker.start()
        try:
            yield
        finally:
            httpd.shutdown()
            worker.join(timeout=2)


def publish(core, choices, changed):
    with serve(core, choices):
        for i in changed:
            core.refresh(i)
    if core.verify() != list(map(len, lists(choices).values())):
        raise OSError("provider check")


class BadPool(Exception):
    """Both the previous provider contents and its cache policy have been restored."""


def commit(core, old, new, hosts, verify_hosts):
    """On a failed push or a bad live answer, restore the last known set, even after partial updates."""
    before, after = lists(checked(old, core)), lists(checked(new, core))
    dirty = [i for i in IDS if before[i] != after[i]]
    if not dirty:
        return 0
    core.verify()
    try:
        publish(core, new, dirty)
        cleared = core.flush(hosts)
        if not verify_hosts():
            raise BadPool("rejected live response")
        atomic(BOOK, json.dumps(new, sort_keys=True).encode())
        return cleared
    except Exception:
        publish(core, old, dirty)
        core.flush(hosts)
        raise
