"""Local, per-user reconciliation of the active NJU split profile. No scheduled job."""

import collections
import datetime as dt
import hashlib
import ipaddress
import json
import os
import re
import secrets
import socket
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import psutil
import win32api
import win32event
import winerror
from cdn_pools import (
    BadPool,
    LIMIT,
    checked,
    commit,
    eligible,
    lists,
    probe,
    publish,
    read_choices,
    safe,
)
from local_network import (
    BASE,
    FLUSH,
    HOME,
    IDS,
    LOGS,
    POOLS,
    Core,
    Inactive,
    atomic,
    bound_profile,
    campus_routes,
    load_yaml,
    matches,
    name,
    provider,
    stamp,
    upstream,
)

ESSENTIAL = ("accounts.feishu.cn", "www.feishu.cn", "www.xiaohongshu.com", "creator.xiaohongshu.com")
SCHOOL = (
    "www.nju.edu.cn",
    "lib.nju.edu.cn",
    "libdb.nju.edu.cn",
    "www.cnki.net",
    "www.wanfangdata.com.cn",
    "ieeexplore.ieee.org",
    "www.nature.com",
    "link.springer.com",
    "pubs.acs.org",
    "www.sciencedirect.com",
)
PAUSED = HOME / "paused-v2"
REQUEST = HOME / "control-v2.json"
STATUS = HOME / "status.json"
STOP = HOME / "stop"
MARK = HOME / "generation.txt"
REJECT = re.compile(rb"ip\(([\da-fA-F:.]+)\) is not a analyse ip from ([a-zA-Z.0-9_-]+)")
RECORD = re.compile(r"\sIN\s+(?:A|AAAA)\s+([\da-fA-F:.]+)$")
TICK = 3
RECHECK = 600
QUARANTINE = 3600


def generation(routes):
    return hashlib.sha256("\n".join(sorted(str(n) for n in routes)).encode()).hexdigest()


def campus_online(routes):
    return not any(n.prefixlen == 0 for n in routes) and any(
        n.network_address.is_global and not n.network_address.is_multicast for n in routes
    )


def risk(ips, routes, denied):
    return any(ip in denied or any(ip in n for n in routes) for ip in ips)


def scan_answers(line):
    try:
        obj = json.loads(line)
        host = name(obj.get("domain"))
        if not host or not obj.get("res"):
            return None
        answers = obj["res"].get("answers") or []
        ips = {ipaddress.ip_address(m[1]) for r in answers if (m := RECORD.search(r))}
        return host, ips, obj.get("dt", "")
    except (ValueError, TypeError, AttributeError):
        return None


class LogTail:
    """Read only complete, newly appended lines. Reopen to avoid blocking log rotation."""

    def __init__(self):
        self.pos = None
        self.ident = None

    def read(self, path, initial=0):
        try:
            with path.open("rb") as f:
                st = os.fstat(f.fileno())
                ident = (path, st.st_ino, st.st_birthtime_ns)
                if self.pos is None:
                    self.pos = max(0, st.st_size - initial)
                elif self.ident != ident or st.st_size < self.pos:
                    self.pos = 0
                self.ident = ident
                limit = max(initial, 2**20)
                self.pos = max(self.pos, st.st_size - limit)
                f.seek(self.pos)
                block = f.read(limit)
                size = block.rfind(b"\n") + 1
                self.pos += size
                return block[:size].splitlines()
        except OSError:
            self.pos = 0
            return []


def attach():
    opened = stamp()
    if not bound_profile():
        raise Inactive("different profile")
    cfg = load_yaml(BASE / "clash-verge.yaml")
    c = Core(cfg)
    if c.stamp != opened:
        raise Inactive("reload")
    policy = cfg["dns"]["nameserver-policy"]
    keys = list(policy)
    domestic = ",".join(c.domestic)
    campus = ",".join(c.campus)
    if (
        policy.get(campus) != ["system"]
        or policy.get(domestic) != upstream(POOLS[0])
        or "geosite:cn" not in keys
        or keys.index(domestic) > keys.index("geosite:cn")
    ):
        raise Inactive("policy")
    for i, key in enumerate(IDS, 1):
        entry = cfg["rule-providers"].get(key, {})
        d = "rule-set:" + key
        if (
            any(entry.get(k) != v for k, v in provider(key).items() if k != "path")
            or policy.get(d) != upstream(POOLS[i])
            or not keys.index(campus) < keys.index(d) < keys.index(domestic)
        ):
            raise Inactive("rule set")
    counts = c.verify()
    choices = read_choices(c)
    if choices or counts != [0] * len(IDS):
        publish(c, choices, IDS)
        if counts != list(map(len, lists(choices).values())):
            c.flush(set(choices) | set(ESSENTIAL))
    return c, choices


class ChangeGate:
    """Coalesce aTrust online, resource list and route changes into one stable generation."""

    def __init__(self):
        self.current = None
        self.due = None
        self.last = -1000

    def observe(self, routes, changed, now):
        if self.current != routes or changed:
            self.current = routes
            self.due = now + 6
        return self.due is not None and now >= max(self.due, self.last + 30)

    def done(self, now):
        self.last, self.due = now, None


class Guard:
    def __init__(self, core, choices):
        self.c = core
        self.choices = checked(choices, core)
        self.gate = ChangeGate()
        self.tray, self.tunnel, self.dns = LogTail(), LogTail(), LogTail()
        self.routes = frozenset()
        self.denied = {}
        self.active = {}
        self.academic = {}
        self.campus_due = {}
        self.campus_failed = set()
        self.last_event = ""
        self.due = {}
        self.pinned = {}
        self.windows_due = set()
        self.windows_failed = set()
        self.clean = set()
        self.cooldown = {}
        self.bad_pool = {}
        self.recheck = {}
        self.limits = collections.deque()
        self.count = collections.Counter()
        self.last_live = self.last_verify = 0
        self.last_flush = -1000
        self.rejected = set()
        self.problem = set()
        self.logs_ok = True

    def marker(self):
        return generation(self.routes) + ":" + self.last_event

    def connect(self, now):
        self.routes = campus_routes()
        self.gate.current = self.routes
        self.logs(now, initial=True)
        saved = MARK.read_bytes() if MARK.exists() else b""
        if saved != self.marker().encode("ascii"):
            self.gate.due = now + 6
        self.enqueue(now)

    def enqueue(self, now):
        for h in (*ESSENTIAL, *self.active, *self.choices):
            if eligible(h, self.c):
                self.due[h] = now

    def observe_host(self, h, ips, now, system=False):
        if matches(h, self.c.campus):
            if len(self.academic) < 512 or h in self.academic:
                self.academic[h] = now + 86400
        elif eligible(h, self.c) and (len(self.active) < 256 or h in self.active):
            if h not in self.active:
                self.due[h] = now
            self.active[h] = now + 600
            self.due.setdefault(h, now)
            if risk(ips, self.routes, self.denied) and self.cooldown.get(h, 0) <= now:
                self.due[h] = now
                # Parallel adapter DNS can disagree with the core. Drop only that
                # Windows record and check the core before considering a pool change.
                if system and self.pinned.get(h, 0) <= now:
                    self.count["windows_evicted"] += int(bool(FLUSH(h)))
                    self.windows_due.add(h)
                    self.pinned[h] = now + 300

    def rejection(self, ip, resource, now):
        self.count["rejections"] += 1
        if ip.is_global and not ip.is_multicast:
            if len(self.denied) < 2048:
                self.denied[ip] = now + QUARANTINE
            self.enqueue(now)
        # The resource named in this error belongs to aTrust. It is never evidence
        # that this is the domestic application's hostname.
        if matches(resource, self.c.campus) and self.pinned.get(resource, 0) <= now:
            self.rejected.add(resource)
            self.pinned[resource] = now + 300

    def logs(self, now, initial=False):
        tray = LOGS / f"aTrustTray.{dt.date.today():%Y%m%d}.log"
        tunnel = LOGS / "xtunnel" / "xtunnel.log"
        dns = LOGS / "xtunnel" / "dnsproxyAccess.log"
        self.logs_ok = all(p.is_file() for p in (tray, tunnel, dns))
        last = self.last_event
        for line in self.tray.read(tray, 4 * 2**20 if initial else 0):
            if b"statusEvent|resourceChanged" in line:
                self.last_event = hashlib.sha256(tray.name.encode() + line).hexdigest()
        for line in self.tunnel.read(tunnel, 2**20 if initial else 0):
            if m := REJECT.search(line):
                try:
                    ip = ipaddress.ip_address(m[1].decode())
                    if initial:
                        when = dt.datetime.fromisoformat(line[1:24].decode())
                        age = (dt.datetime.now() - when).total_seconds()
                        if 0 <= age < QUARANTINE and ip.is_global and len(self.denied) < 2048:
                            self.denied[ip] = now + QUARANTINE - age
                        continue
                    self.rejection(ip, name(m[2].decode()), now)
                except ValueError:
                    pass
        for line in self.dns.read(dns, 2**19 if initial else 0):
            if b'"res"' in line and (r := scan_answers(line)):
                h, ips, kind = r
                if initial:
                    try:
                        date = dt.datetime.fromisoformat(json.loads(line)["date"])
                        if (dt.datetime.now() - date).total_seconds() > 300:
                            continue
                    except (KeyError, TypeError, ValueError):
                        continue
                self.observe_host(h, ips, now, system=not initial and kind.endswith("|outer"))
        return self.last_event != last

    def connections(self, now):
        for item in self.c.exchange("/connections").get("connections") or []:
            m = item["metadata"]
            h = name(m.get("host"))
            if h and (matches(h, self.c.campus) or eligible(h, self.c)):
                try:
                    ip = ipaddress.ip_address(m.get("remoteDestination") or m.get("destinationIP"))
                except (ValueError, TypeError):
                    self.observe_host(h, set(), now)
                else:
                    self.observe_host(h, {ip}, now)
        self.last_live = now

    def refresh_campus(self, now):
        known = set(SCHOOL) | set(self.academic) | {p.removeprefix("+.") for p in self.c.campus}
        known.update((*ESSENTIAL, *self.active, *self.choices, *self.rejected))
        self.count["windows_evicted"] += self.c.flush(known)
        self.count["resource_refreshes"] += 1
        self.campus_failed.clear()
        self.campus_due.clear()
        warm = ("lib.nju.edu.cn", "libdb.nju.edu.cn", "www.cnki.net", "ieeexplore.ieee.org")
        for h in (*self.rejected, *warm, *self.academic):
            if matches(h, self.c.campus):
                self.campus_due[h] = (now, 0)
        atomic(MARK, self.marker().encode("ascii"))
        self.gate.done(now)
        self.rejected.clear()
        self.last_flush = now
        self.enqueue(now)

    def verify_campus(self, now):
        """Warm the existing system resolver, never send a university name to public DoH."""
        for h in sorted(self.campus_due, key=self.campus_due.get)[:3]:
            due, retry = self.campus_due[h]
            if due > now or STOP.exists():
                break
            del self.campus_due[h]
            try:
                ips, _ = self.c.addresses(h)
            except OSError:
                ips = set()
            if ips and not ips.intersection(self.denied):
                self.campus_failed.discard(h)
                self.count["campus_resolved"] += 1
            else:
                self.count["campus_retries"] += 1
                self.campus_failed.add(h)
                delays = (60, 300, 900, QUARANTINE)
                if retry < len(delays):
                    self.campus_due[h] = (now + delays[retry], retry + 1)

    def windows_safe(self, h):
        """Verify the same Windows resolver used by clients that ignore the system proxy."""
        if not eligible(h, self.c):
            return False
        self.windows_due.discard(h)
        for attempt in range(2):
            if attempt:
                self.count["windows_evicted"] += int(bool(FLUSH(h)))
            try:
                rows = socket.getaddrinfo(h, 443, type=socket.SOCK_STREAM)
                ips = {ipaddress.ip_address(row[4][0]) for row in rows}
            except (OSError, ValueError):
                continue
            if safe(ips, self.routes, self.denied):
                self.windows_failed.discard(h)
                self.count["windows_verified"] += 1
                return True
        self.windows_failed.add(h)
        self.count["windows_retries"] += 1
        return False

    def switch(self, h, new_idx, now):
        before = self.choices
        after = dict(before)
        if new_idx:
            after[h] = new_idx
        else:
            after.pop(h, None)
        if len(after) > LIMIT or len(self.limits) >= 4:
            self.problem.add(h)
            self.cooldown[h] = now + 180
            return False
        # Re-read Windows state immediately before committing a DNS decision.
        if campus_routes() != self.routes or self.gate.due is not None:
            self.due[h] = now + 9
            return False

        def valid():
            ips, _ = self.c.addresses(h)
            return (
                safe(ips, self.routes, self.denied)
                and self.windows_safe(h)
                and self.routes == campus_routes()
            )

        self.limits.append(now)
        self.cooldown[h] = now + 90
        try:
            cleared = commit(self.c, before, after, [h], valid)
        except BadPool:
            self.windows_due.add(h)
            self.problem.add(h)
            self.count["failed_switches"] += 1
            self.bad_pool[(h, new_idx)] = now + 600
            self.due[h] = self.cooldown[h] = now + 15
            return False
        self.count["windows_evicted"] += cleared
        self.count["switches" if new_idx else "recoveries"] += 1
        self.problem.discard(h)
        self.choices = after
        self.clean.discard(h)
        self.recheck[h] = now + RECHECK
        self.due[h] = now + 35
        self.last_flush = now
        return True

    def check_host(self, h, now):
        if not eligible(h, self.c):
            return
        try:
            ips, ttl = self.c.addresses(h)
        except OSError:
            self.count["dns_errors"] += 1
            self.due[h] = now + 90
            return
        self.count["dns_checks"] += 1
        self.due[h] = now + (4 if ttl <= 1 else max(25, min(ttl + 2, 180)))
        current = self.choices.get(h, 0)
        if self.cooldown.get(h, 0) > now:
            return
        if not ips:
            self.due[h] = now + 120
            return
        if risk(ips, self.routes, self.denied):
            self.count["conflicts"] += 1
            self.clean.discard(h)
            for idx in [*range(1, len(POOLS)), 0]:
                if (
                    idx != current
                    and self.bad_pool.get((h, idx), 0) <= now
                    and probe(h, idx, self.c, self.routes, self.denied)
                ):
                    self.switch(h, idx, now)
                    return
            self.count["no_safe_pool"] += 1
            self.cooldown[h] = now + 180
            self.problem.add(h)
        else:
            self.problem.discard(h)
            if h in self.windows_due or h in self.windows_failed:
                if not self.windows_safe(h):
                    self.due[h] = now + 120
                    self.cooldown[h] = now + 110
                    return
            if current and self.recheck.get(h, 0) <= now:
                self.recheck[h] = now + RECHECK
                if probe(h, 0, self.c, self.routes, self.denied):
                    if h in self.clean:
                        self.switch(h, 0, now)
                    else:
                        self.clean.add(h)
                else:
                    self.clean.discard(h)

    def verify_binding(self, now):
        if self.c.stamp != stamp():
            raise Inactive("changed")
        if now - self.last_verify >= 20:
            counts = self.c.verify()
            if counts != list(map(len, lists(self.choices).values())):
                raise Inactive("provider reset")
            self.last_verify = now

    def expire(self, now):
        for mapping in (
            self.denied,
            self.pinned,
            self.academic,
            self.active,
            self.cooldown,
            self.bad_pool,
        ):
            for k in list(mapping):
                if mapping[k] <= now:
                    del mapping[k]
        while self.limits and now - self.limits[0] > 300:
            self.limits.popleft()

    def tick(self, now):
        self.verify_binding(now)
        self.expire(now)
        self.routes = campus_routes()
        changed = self.logs(now)
        if self.gate.observe(self.routes, changed, now):
            self.refresh_campus(now)
        if self.gate.due is not None or not campus_online(self.routes):
            return
        if self.rejected and now - self.last_flush > 30:
            self.count["windows_evicted"] += self.c.flush(self.rejected)
            self.count["reject_refreshes"] += 1
            for h in self.rejected:
                self.campus_due[h] = (now, 0)
            self.rejected.clear()
            self.last_flush = now
        if now - self.last_live >= 12:
            self.connections(now)
        self.verify_campus(now)
        self.review_domestic(now)

    def review_domestic(self, now):
        for h in list(self.due):
            if h not in self.active and h not in self.choices and h not in ESSENTIAL:
                del self.due[h]
                self.recheck.pop(h, None)
                self.clean.discard(h)
                self.problem.discard(h)
                self.windows_due.discard(h)
                self.windows_failed.discard(h)
        # Prioritize recently seen names and overrides. Idle canaries run every 15 minutes.
        budget = time.monotonic() + 4
        for h in sorted(self.due, key=self.due.get)[:5]:
            if now < self.due[h] or time.monotonic() > budget or STOP.exists():
                break
            self.check_host(h, now)
            if (
                h in ESSENTIAL
                and h not in self.active
                and h not in self.choices
                and h not in self.problem
                and h not in self.windows_failed
            ):
                self.due[h] = now + 900

    def report(self):
        return dict(
            routes=len(self.routes),
            campus_online=campus_online(self.routes),
            providers=len(self.choices),
            unresolved=len(self.problem),
            windows_unresolved=len(self.windows_failed),
            logs_available=self.logs_ok,
            campus_unresolved=len(self.campus_failed),
            campus_pending=len(self.campus_due),
            monitored=len(self.due),
            pending=self.gate.due is not None,
            quarantined=len(self.denied),
            counters=dict(self.count),
        )


def control(app, session):
    if not REQUEST.exists():
        return None
    try:
        request = json.loads(REQUEST.read_bytes())
    except (ValueError, OSError):
        return None
    REQUEST.unlink(missing_ok=True)
    if not isinstance(request, dict) or request.get("session") != session:
        return None
    token, action = request.get("token"), request.get("action")
    if not isinstance(token, str) or not re.fullmatch("[0-9a-f]{32}", token):
        return None
    ack = {"token": token, "ok": False}
    try:
        if not 0 <= time.time() - request["issued"] <= 15 or not bound_profile():
            return ack
        if request["profile"] != json.loads((HOME / "binding.json").read_bytes())["profile"]:
            return ack
        if action == "resume":
            PAUSED.unlink(missing_ok=True)
        elif action == "pause":
            PAUSED.touch()
        elif action == "fixed":
            if not app or app.c.stamp != stamp():
                return ack
            if app.c.verify() != list(map(len, lists(app.choices).values())):
                return ack
            # Pause before applying. Even a lost reply must not re-enable adaptive writes.
            PAUSED.touch()
            commit(app.c, app.choices, {}, list(app.choices), lambda: app.c.verify() == [0] * len(IDS))
            app.choices = {}
        else:
            return ack
        ack["ok"] = True
    except Exception:
        # The normal attach path re-verifies the core before resuming.
        pass
    return ack


def run():
    mutex = win32event.CreateMutex(None, True, "Local\\RelayPilot.NJU.Split.Guard")
    if win32api.GetLastError() == winerror.ERROR_ALREADY_EXISTS:
        return
    pid = os.getpid()
    started = psutil.Process(pid).create_time()
    app, last, retry = None, -100, 0
    session, ack = secrets.token_hex(16), None
    state, error = "starting", ""
    try:
        while not STOP.exists():
            now = time.monotonic()
            try:
                response = control(app, session)
                if response:
                    ack, last = response, -100
                if PAUSED.exists():
                    app, state, error = None, "paused", ""
                elif app is None and now >= retry:
                    app = Guard(*attach())
                    app.connect(now)
                if app:
                    app.tick(now)
                    state, error = "active", ""
            except Exception as exc:
                app = None
                state = "idle" if isinstance(exc, (Inactive, FileNotFoundError)) else "retry"
                error = type(exc).__name__
                retry = now + 12
            if now - last >= 20 or state != getattr(run, "state", None):
                data = dict(
                    protocol=2, session=session, ack=ack,
                    pid=pid,
                    started=started,
                    state=state,
                    error=error,
                    updated=dt.datetime.now().isoformat(timespec="seconds"),
                )
                if app:
                    data.update(app.report())
                try:
                    atomic(STATUS, json.dumps(data, ensure_ascii=True).encode("ascii"))
                    last, run.state = now, state
                except OSError:
                    pass
            for _ in range(TICK * 2):
                if STOP.exists():
                    break
                time.sleep(0.5)
    finally:
        STATUS.unlink(missing_ok=True)
        win32api.CloseHandle(mutex)


if __name__ == "__main__" and sys.argv[1:] == ["run"]:
    run()
