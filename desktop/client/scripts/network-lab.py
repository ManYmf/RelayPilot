"""Windows lab for the RelayPilot backend. Use desktop/build/test-network-lab.ps1."""

import base64
import http.client as http
import ipaddress
import json
import os
import secrets
import socket
import socketserver
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import ExitStack, closing, contextmanager
from pathlib import Path

import psutil
import win32api
import win32con
import win32event
import win32job
import win32process

LAB = Path(__file__).resolve().parents[2] / ".buildcache" / "network-lab"
CORE = LAB / "bin" / "rp-lab-core.exe"
TESTS = LAB / "bin" / "rp-lab-tests.exe"
LOCAL = "127.0.0.1"
FIXTURES = {"smart.test": "SmartFixture", "manual.test": "ManualFixture"}
PUBLIC = {"www.nju.edu.cn": "Campus", "www.baidu.com": "Domestic", "example.com": "International"}


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


@contextmanager
def mixed_port():
    # The core binds UDP as well as TCP on its mixed port. A free TCP port alone is insufficient.
    for _ in range(12):
        with socket.socket() as tcp, socket.socket(type=socket.SOCK_DGRAM) as udp:
            for sock in (tcp, udp):
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            tcp.bind((LOCAL, 0))
            try:
                udp.bind(tcp.getsockname())
            except OSError:
                continue
            yield tcp.getsockname()[1]
            return
    raise RuntimeError("No free loopback port for both TCP and UDP")


def child_env(root):
    env = {name: os.environ[name] for name in ("SYSTEMROOT", "WINDIR", "SYSTEMDRIVE") if name in os.environ}
    env["PATH"] = str(Path(env["SYSTEMROOT"]) / "System32")
    for key in ("APPDATA", "LOCALAPPDATA", "USERPROFILE", "TEMP", "TMP"):
        folder = root / key
        folder.mkdir()
        env[key] = str(folder)
    return env


@contextmanager
def start_core(root, env):
    # Assign before the first instruction. Closing the job also stops the process if Python is interrupted.
    job = win32job.CreateJobObject(None, "Local\\RelayPilotLab-" + secrets.token_hex(16))
    info = win32job.QueryInformationJobObject(job, win32job.JobObjectExtendedLimitInformation)
    info["BasicLimitInformation"]["LimitFlags"] = win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    win32job.SetInformationJobObject(job, win32job.JobObjectExtendedLimitInformation, info)
    args = [str(CORE), "-d", str(root), "-f", str(root / "config.yaml")]
    handle, thread, pid, _ = win32process.CreateProcess(
        str(CORE),
        subprocess.list2cmdline(args),
        None,
        None,
        False,
        win32con.CREATE_NO_WINDOW | win32con.CREATE_SUSPENDED | win32con.CREATE_UNICODE_ENVIRONMENT,
        env,
        str(root),
        win32process.STARTUPINFO(),
    )
    try:
        try:
            win32job.AssignProcessToJobObject(job, handle)
        except BaseException:
            win32api.TerminateProcess(handle, 1)
            raise
        win32process.ResumeThread(thread)
        yield psutil.Process(pid)
    finally:
        job.Close()
        thread.Close()
        try:
            require(
                win32event.WaitForSingleObject(handle, 5000) == win32event.WAIT_OBJECT_0,
                "Lab core did not exit",
            )
        finally:
            handle.Close()


class Fixture(socketserver.StreamRequestHandler):
    """Terminate synthetic HTTP locally, including clients which CONNECT first. Never dial upstream."""

    def handle(self):
        self.connection.settimeout(4)
        try:
            for _ in range(2):
                line = self.rfile.readline(8192)
                if not line:
                    return
                while self.rfile.readline(8192).strip():
                    pass
                if not self.server.healthy:
                    return
                if line.startswith(b"CONNECT "):
                    self.wfile.write(b"HTTP/1.1 200 Connection established\r\n\r\n")
                    continue
                if b"/health-" in line:
                    time.sleep(self.server.delay)
                    self.wfile.write(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                else:
                    self.wfile.write(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\nConnection: close\r\n\r\n" + self.server.tag
                    )
                return
        except OSError:
            return


def fixture(stack, tag):
    server = stack.enter_context(socketserver.ThreadingTCPServer((LOCAL, 0), Fixture))
    server.daemon_threads = True
    server.healthy, server.delay, server.tag = True, 0.025, tag.encode()
    threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
    stack.callback(server.shutdown)
    return server


def backend(root, env, test, **extra):
    result = subprocess.run(
        [TESTS, "--ignored", "--exact", test],
        cwd=root,
        env=env | extra,
        capture_output=True,
        timeout=30,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )
    if result.returncode or b"1 passed" not in result.stdout:
        output = (result.stdout + result.stderr).decode(errors="replace")
        for key in ("POLICYDESK_TEST_API_SECRET",):
            if key in extra:
                output = output.replace(extra[key], "<redacted>")
        raise RuntimeError(f"Lab test {test} failed ({result.returncode}): {output[-900:]}")


def compile_plan(root, env, targets):
    rows = [dict(kind="domain", value=name, target=group, enabled=True) for name, group in targets.items()]
    (root / "requests.json").write_text(json.dumps(rows))
    backend(root, env, "network::trace::tests::compile_isolated_paths")
    plan = json.loads((root / "plan.json").read_bytes())
    expected = [f"DOMAIN,{host},{name}" for host, name in targets.items()] + ["MATCH,REJECT"]
    require(plan["rules"] == expected and plan["version"].startswith("4."), "Unexpected lab rules")
    for host, name in targets.items():
        require(plan["predictions"][host]["target"] == name, "Incorrect client path prediction")
    return plan


class Lab:
    def __init__(self, root, env, online, stack, upstream=None):
        self.root, self.env = root, env
        self.upstream = upstream
        targets = PUBLIC if online else FIXTURES
        if upstream:
            targets = {"example.com": "SmartFixture", "manual.test": "ManualFixture"}
        self.plan = compile_plan(root, env, targets)
        self.secret = secrets.token_hex(32)
        self.password = secrets.token_hex(24)
        credentials = f"lab:{self.password}"
        self.headers = {"Proxy-Authorization": "Basic " + base64.b64encode(credentials.encode()).decode()}
        tags = ("A",) if upstream else () if online else ("A", "B")
        self.nodes = {tag: fixture(stack, tag) for tag in tags}
        proxies = [
            {"name": name, "type": "http", "server": LOCAL, "port": node.server_address[1]}
            for name, node in self.nodes.items()
        ]
        if upstream:
            self.nodes["A"].healthy = False
            proxies.append(
                {
                    "name": "B",
                    "type": "http",
                    "server": LOCAL,
                    "port": upstream.port,
                    "username": "lab",
                    "password": upstream.password,
                }
            )
        choices = ["A", "B"] if proxies else ["DIRECT", "REJECT"]
        with mixed_port() as port, socket.socket() as api:
            api.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            api.bind((LOCAL, 0))
            self.port, self.api = port, api.getsockname()[1]
            config = {
                "mode": "rule",
                "mixed-port": self.port,
                "allow-lan": False,
                "bind-address": LOCAL,
                "authentication": [credentials],
                "skip-auth-prefixes": [],
                "external-controller": f"{LOCAL}:{self.api}",
                "secret": self.secret,
                "tun": {"enable": False, "auto-route": False, "auto-redirect": False},
                "dns": {"enable": False},
                "ipv6": False,
                "find-process-mode": "off",
                "log-level": "silent",
                "geo-auto-update": False,
                "profile": {"store-selected": False},
                "proxies": proxies,
                "proxy-groups": [
                    {"name": group, "type": "select", "proxies": choices} for group in targets.values()
                ],
                "rules": self.plan["rules"],
            }
            (root / "config.yaml").write_text(json.dumps(config), encoding="ascii")
        self.process = stack.enter_context(start_core(root, env))
        self.check_listeners()
        require(self.control("/version", auth=False)[0] == 401, "Controller accepted anonymous access")
        cfg = self.read("/configs")
        require(
            cfg["mixed-port"] == self.port
            and not cfg["allow-lan"]
            and not cfg["tun"]["enable"]
            and cfg["mode"] == "rule"
            and not any(cfg.get(k) for k in ("port", "socks-port", "tproxy-port", "redir-port")),
            "Unsafe runtime config",
        )
        with closing(http.HTTPConnection(LOCAL, self.port, timeout=3)) as client:
            client.request("GET", "http://unlisted.invalid/")
            require(client.getresponse().status == 407, "Mixed port accepted anonymous access")
        self.version = self.read("/version")["version"]
        with closing(http.HTTPConnection(LOCAL, self.port, timeout=3)) as client:
            try:
                client.request("GET", "http://unlisted.invalid/", headers=self.headers)
                status = client.getresponse().status
                require(status >= 400, "Unlisted traffic was forwarded")
            except (http.RemoteDisconnected, ConnectionResetError):
                pass
        print(
            f"PASS 4.0 rules, isolated Mihomo {self.version}, loopback only, both ports authenticated",
            flush=True,
        )

    def check_listeners(self):
        expected = {self.port, self.api}
        for _ in range(80):
            require(self.process.is_running(), "Isolated core exited at startup")
            endpoints = self.process.net_connections(kind="inet")
            listening = {
                c.laddr for c in endpoints if c.status == psutil.CONN_LISTEN or c.type == socket.SOCK_DGRAM
            }
            require(
                all(
                    ipaddress.ip_address(addr.ip).is_loopback and addr.port in expected for addr in listening
                ),
                "Unexpected lab listener",
            )
            tcp = {c.laddr.port for c in endpoints if c.status == psutil.CONN_LISTEN}
            udp = {c.laddr.port for c in endpoints if c.type == socket.SOCK_DGRAM}
            if tcp == expected and udp == {self.port}:
                return
            time.sleep(0.1)
        raise RuntimeError(
            f"Lab listeners not ready: API={self.api in tcp} TCP={self.port in tcp} UDP={self.port in udp}"
        )

    def control(self, path, auth=True, selection=None):
        headers = {"Authorization": f"Bearer {self.secret}"} if auth else {}
        with closing(http.HTTPConnection(LOCAL, self.api, timeout=4)) as client:
            body = json.dumps({"name": selection}) if selection else None
            client.request("PUT" if selection else "GET", path, body=body, headers=headers)
            response = client.getresponse()
            return response.status, response.read()

    def read(self, path):
        status, body = self.control(path)
        require(status == 200, f"Controller returned {status} on {path}")
        return json.loads(body)

    def choose(self, group, node):
        path = "/proxies/" + group
        require(
            self.control(path, selection=node)[0] == 204 and self.read(path)["now"] == node,
            "Selection readback failed",
        )

    def tag(self, domain):
        with closing(http.HTTPConnection(LOCAL, self.port, timeout=4)) as client:
            client.request("GET", f"http://{domain}/result", headers=self.headers)
            response = client.getresponse()
            require(response.status == 200, "Missing local proxy response")
            return response.read(2).decode()

    def loopback(self):
        moved = []
        for case in ("hold", "locked", "outage", "improvement", "cooling", "similar"):
            self.nodes["A"].healthy = case not in ("locked", "outage")
            self.nodes["A"].delay = 0.025 if case == "similar" else 0.19
            self.choose("SmartFixture", "A")
            self.choose("ManualFixture", "A")
            history = self.root / f"{case}.json"
            switch = case in ("outage", "improvement")
            extra = {"RELAYPILOT_TEST_POLICY": case} if case in ("hold", "locked", "outage") else {}
            backend(
                self.root,
                self.env,
                "core::smart_group::tests::switch_isolated_mihomo",
                POLICYDESK_TEST_API_PORT=str(self.api),
                POLICYDESK_TEST_API_SECRET=self.secret,
                POLICYDESK_TEST_COOLING="1" if case == "cooling" else "0",
                POLICYDESK_TEST_EXPECT="changed" if switch else "unchanged",
                RELAYPILOT_TEST_SWITCH_HISTORY_FILE=str(history),
                **extra,
            )
            self.nodes["A"].healthy = True
            tags = [self.tag(host) for host in FIXTURES]
            require(tags == (["B", "A"] if switch else ["A", "A"]), "Unexpected group traffic")
            require(history.exists() == switch, "Unexpected history write")
            if switch:
                records = json.loads(history.read_bytes())
                event = records[0]["event"]
                require(
                    len(records) == 1
                    and event["from"] == "A"
                    and event["to"] == "B"
                    and event["reason"] == ("failover" if case == "outage" else "improvement"),
                    "Switch evidence does not match the observed traffic",
                )
            moved.append({"case": case, "smart": tags[0], "manual": tags[1], "history": switch})
            print(f"PASS {case}: smart={tags[0]} manual={tags[1]} history={int(switch)}", flush=True)
        return moved

    def failover(self):
        history = self.root / "network-switch.json"
        require(self.read("/proxies/SmartFixture")["now"] == "A", "Wrong initial selector")
        backend(
            self.root,
            self.env,
            "core::smart_group::tests::switch_isolated_mihomo",
            POLICYDESK_TEST_API_PORT=str(self.api),
            POLICYDESK_TEST_API_SECRET=self.secret,
            RELAYPILOT_TEST_POLICY="outage",
            RELAYPILOT_LAB_ONLINE="1",
            POLICYDESK_TEST_EXPECT="changed",
            RELAYPILOT_TEST_SWITCH_HISTORY_FILE=str(history),
        )
        records = json.loads(history.read_bytes())
        event = records[0]["event"]
        require(
            len(records) == 1
            and event["reason"] == "failover"
            and event["from"] == "A"
            and event["to"] == "B"
            and self.read("/proxies/ManualFixture")["now"] == "A",
            "Live failover verification failed",
        )
        print("PASS A unavailable, B verified twice through the upstream, manual group unchanged", flush=True)
        return event

    def live_chain(self, host, port=None):
        target = self.plan["predictions"][host]["target"]
        rows = self.read("/connections").get("connections") or []
        matched = [
            c
            for c in rows
            if c["metadata"].get("host") == host
            and (port is None or str(c["metadata"].get("sourcePort")) == str(port))
        ]
        require(len(matched) == 1, f"Expected one live connection for {host}")
        flow = matched[0]
        chain = list(reversed(flow["chains"]))
        exit_name = "B" if self.upstream else "DIRECT"
        require(
            flow["rule"].lower() == "domain" and flow["rulePayload"] == host and chain == [target, exit_name],
            f"Unexpected route for {host}",
        )
        return chain

    def public_head(self, host):
        target = self.plan["predictions"][host]["target"]
        start = time.monotonic()
        with closing(
            http.HTTPSConnection(LOCAL, self.port, timeout=9, context=ssl.create_default_context())
        ) as client:
            client.set_tunnel(host, 443, headers=self.headers)
            client.connect()
            elapsed = round((time.monotonic() - start) * 1000)
            port = client.sock.getsockname()[1]
            chain = self.live_chain(host, port)
            if self.upstream:
                chain.extend(self.upstream.live_chain(host))
            client.request("HEAD", "/", headers={"Host": host, "Connection": "close"})
            status = client.getresponse().status
            require(200 <= status < 400, f"HTTP {status} for {host}")
        print(f"PASS {host} via {' -> '.join(chain)}: TLS {elapsed} ms, HTTP {status}", flush=True)
        return dict(host=host, predicted=target, observed=chain, tlsConnectMs=elapsed, status=status)

    def online(self, relay):
        rows = []
        for host in PUBLIC:
            try:
                if host == "example.com":
                    event = relay.failover()
                    rows.append(dict(relay.public_head(host), switch=event))
                else:
                    rows.append(self.public_head(host))
            except (OSError, http.HTTPException, RuntimeError) as error:
                reason = str(error) if type(error) is RuntimeError else type(error).__name__
                rows.append(dict(host=host, error=reason))
                print(f"FAIL {host}: {reason}", flush=True)
        return rows


def verify_host(pwsh, baseline):
    helper = LAB.parents[1] / "build" / "network-lab-state.ps1"
    state = subprocess.run(
        [pwsh, "-NoProfile", "-NonInteractive", "-File", helper], capture_output=True, timeout=18, check=True
    )
    require(json.loads(state.stdout) == baseline, "Network state changed while lab core was running")
    print("PASS running lab matches host baseline", flush=True)


def main(run, phase, pwsh):
    require(run.resolve().parent == LAB.resolve() and run.name.startswith("run-"), "Invalid lab directory")
    require(phase in ("loopback", "online"), "Invalid lab phase")
    if phase == "online":
        previous = json.loads((run / "report.json").read_bytes())["phases"]["loopback"]
        require(
            previous["hostMatchedDuringAndAfter"] and previous["cleanup"],
            "Loopback verification must pass first",
        )
    baseline = json.loads(sys.stdin.readline())
    with tempfile.TemporaryDirectory(dir=run) as directory:
        root = Path(directory)
        with ExitStack() as stack:
            lab = Lab(root, child_env(root), phase == "online", stack)
            cores = [lab]
            if phase == "online":
                front = root / "relay"
                front.mkdir()
                relay = Lab(front, child_env(front), True, stack, upstream=lab)
                cores.append(relay)
            verify_host(pwsh, baseline)
            checks = lab.loopback() if phase == "loopback" else lab.online(relay)
            for core in cores:
                core.check_listeners()
            report = {"client": lab.plan["version"], "core": lab.version, "checks": checks}
        require(all(not instance.process.is_running() for instance in cores), "Lab process survived shutdown")
    report["cleanup"] = not root.exists()
    (run / f"{phase}.json").write_text(json.dumps(report, indent=2) + "\n", encoding="ascii")
    require(all("error" not in check for check in checks), "Incomplete network verification")
    print("PASS lab process exited and temporary files removed", flush=True)


if __name__ == "__main__":
    main(Path(sys.argv[1]), sys.argv[2], sys.argv[3])
