"""Verify proxy routes, recover from outages, and compare recent route quality."""

import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from math import ceil
from statistics import median
from typing import NamedTuple

from quality import NodeProbeTimeout, NodeQuality


DEFAULT_ENDPOINTS = (
    "https://www.gstatic.com/generate_204",
    "https://cp.cloudflare.com/generate_204",
)
SCOUT_BATCH = 8
AUTO_INTERVAL = 0
LATENCY_INTERVALS = (10, 30, 60, AUTO_INTERVAL)
CURRENT_CHECKS = ("active", "baseline", "incumbent")


@dataclass
class _Node:
    name: str
    quality: NodeQuality
    checked: float = 0
    checked_at: float | None = None
    last_full: float = 0
    last_success: float = 0
    retry_after: float = 0
    last_scout: float = 0
    reason: str = "等待本次连接的首次检测"
    selected_reason: str = ""

    def cost(self, sample, now):
        return sample.delay + self.quality.penalty_ms(now, sample.url, sample.delay)

    def row(self, now, current):
        stats = self.quality.snapshot(now)
        if self.checked_at is not None:
            stats["last_checked"] = self.checked_at
        stats["cooldown_remaining"] = ceil(stats["cooldown_remaining"])
        reason = self.reason
        if self.name != current and stats["recovering"]:
            seconds = stats["cooldown_remaining"]
            reason = (f"暂缓选用 · 冷却剩余 {seconds} 秒" if seconds > 0 else
                      f"暂缓选用 · 等待恢复验证（{stats['recovery_successes']}/2）")
        return dict(name=self.name, active=self.name == current, reason=reason,
                    median_ms=stats.pop("rtt_ms"), total=stats.pop("probes"), **stats)


class _Scan:
    """Track fresh full checks across changes of route and latency comparisons."""

    def __init__(self, nodes, request, publish):
        self.nodes = nodes
        self.request = request
        self.publish = publish
        self.state = "idle"
        self.remaining = {}
        self.samples = {}
        self.compare_next = False
        self.started = 0
        self.last_update = 0
        self.refresh = 0
        self.dirty = True
        self.urgent = True
        self.last_snapshot = None

    def read_request(self, now):
        if self.request is not None and self.request.is_set():
            self.request.clear()
            if self.state != "running":
                self.state = "running"
                self.started = now
                self.remaining = self.nodes.copy()
                self.samples.clear()
                self.compare_next = False
                self.urgent = True

    def observe(self, name, started, sample):
        if self.state == "running" and started >= self.started:
            self.remaining.pop(name, None)
            self.samples[name] = sample
            if not self.remaining:
                self.request.clear()  # Coalesce any click before completion is published.
                self.state = "done"
                self.compare_next = True
                self.urgent = True

    def order_candidates(self, current, available, now):
        """Use a completed full scan once, then resume the normal fair rotation."""
        available.sort(key=lambda node: node.last_scout)
        if self.compare_next:
            self.compare_next = False
            incumbent = self.samples.get(current)
            if incumbent is not None:
                def cost(node):
                    sample = self.samples.get(node.name)
                    if sample is None or sample.url != incumbent.url:
                        return float("inf")
                    return node.cost(sample, now)
                available.sort(key=cost)

    def report(self, now, current):
        if self.request is None or not self.urgent and now - self.last_update < .3:
            return
        if not self.urgent and not self.dirty and now < self.refresh:
            return
        self.last_update = now
        self.urgent = False
        self.dirty = False
        total = len(self.nodes)
        checked = 0 if self.state == "idle" else total - len(self.remaining)
        snapshot = dict(nodes=[node.row(now, current) for node in self.nodes.values()],
                        scan=dict(state=self.state, checked=checked, total=total))
        self.refresh = now + (1 if any(row["cooldown_remaining"] for row in snapshot["nodes"]) else 10)
        if snapshot != self.last_snapshot:
            self.publish(snapshot)
            self.last_snapshot = snapshot


class _Sample(NamedTuple):
    url: str
    delay: int


class _AdaptiveCadence:
    """Back off background work only while fresh primary-target checks stay healthy."""
    WARM_AFTER = 30
    SETTLED_AFTER = 120

    def __init__(self, primary):
        self.primary = primary
        self.reset()

    def reset(self):
        self.seconds = 10
        self.stable_since = self.last_seen = None
        self.recent = deque(maxlen=9)
        self.slow_once = False

    def observe(self, sample, now):
        if sample is None or sample.url != self.primary:
            self.reset()
            return
        if self.last_seen is not None and now - self.last_seen > 15:
            self.reset()  # Resuming after a gap needs fresh evidence of stability.
        if len(self.recent) >= 3:
            typical = median(self.recent)
            if sample.delay - typical >= max(50, typical * .35):
                if not self.slow_once:
                    self.slow_once = True
                    self.last_seen = now
                    return
                self.reset()
        self.slow_once = False
        self.last_seen = now
        self.recent.append(sample.delay)
        if self.stable_since is None:
            self.stable_since = now
        stable_for = now - self.stable_since
        if len(self.recent) >= 3:
            if stable_for >= self.SETTLED_AFTER:
                self.seconds = 60
            elif stable_for >= self.WARM_AFTER:
                self.seconds = 30


def _improves(old_cost, new_cost):
    gain = old_cost - new_cost
    return gain >= 20 and gain * 100 >= old_cost * 15


class _LatencyRound:
    """One bounded sweep followed by a fresh pair of measurements."""
    def __init__(self, incumbent, available):
        self.incumbent = incumbent
        self.baseline = None
        self.deadline = 0
        # Continue with the least recently tested nodes if a large pool spans rounds.
        self.remaining = deque(available[:SCOUT_BATCH])
        self.best = None
        self.best_cost = float("inf")
        self.confirming = False
        self.confirmed = {}

    def compare(self, node, old, new, now):
        if new is None or old is None or old.url != new.url:
            node.reason = "未能在同一检测目标取得有效延迟"
            return None
        old_cost = self.incumbent_cost(old, now)
        new_cost = node.cost(new, now)
        if self.incumbent.quality.eligible(now) and not _improves(old_cost, new_cost):
            node.reason = f"收益不足 · 当前评分 {old_cost:.0f}，此节点评分 {new_cost:.0f}"
            return None
        return new_cost

    def incumbent_cost(self, sample, now):
        # A single unusually fast candidate merits caution. A newly improved
        # incumbent stays in use unless failures, jitter or fresh RTT justify moving.
        return sample.delay + self.incumbent.quality.penalty_ms(now, sample.url)

    def observe(self, node, sample, now):
        cost = self.compare(node, self.baseline, sample, now)
        if cost is None:
            return
        if cost < self.best_cost:
            if self.best is not None:
                self.best.reason = "本轮有评分更低的候选节点"
            self.best, self.best_cost = node, cost
            node.reason = "本轮评分更低，等待同目标复测"
        else:
            node.reason = "本轮有评分更低的候选节点"

    def schedule_scouts(self, now, slots, submit):
        # The batch was drawn from idle nodes. Standby checks pause during a sweep.
        if now < self.deadline:
            for _ in range(min(slots, len(self.remaining))):
                node = self.remaining.popleft()
                submit(node, "scout", (self.baseline.url,), self)
                node.last_scout = now


class _Check(NamedTuple):
    node: _Node
    started: float
    kind: str
    survey: _LatencyRound | None


def run_monitor(names, probe, select, publish, stop, *, endpoints=DEFAULT_ENDPOINTS,
                active_interval=4.0, standby_interval=5.0, retry_interval=2.0,
                timeout_ms=2400, latency_interval=10.0, scan_request=None, history=None,
                read_latency_interval=None):
    """Keep four probe slots shared, reserving one for the current route.

    A probe returns milliseconds for a validated response, None for a route
    failure, or raises on a control-plane error. Only the coordinator selects.
    """
    if history is None:
        history = {}
    nodes = {name: _Node(name, history.setdefault(name, NodeQuality())) for name in names}
    endpoints = tuple(endpoints)
    if not nodes or len(endpoints) != 2 or endpoints[0] == endpoints[1]:
        raise ValueError("Need eligible nodes and two distinct health endpoints")
    if min(active_interval, standby_interval, retry_interval, timeout_ms) <= 0 or latency_interval < 0:
        raise ValueError("Health check intervals and timeouts must be positive")
    adaptive = _AdaptiveCadence(endpoints[0]) if latency_interval == AUTO_INTERVAL else None

    def survey_interval():
        return adaptive.seconds if adaptive is not None else latency_interval

    def check_route(name, targets):
        attempts = []
        timeouts = 0
        for url in targets:
            if stop.is_set():
                break
            try:
                delay = probe(name, url, timeout_ms)
            except NodeProbeTimeout:
                delay = None
                timeouts += 1
            if type(delay) is not int or delay < 0:
                delay = None
            attempts.append((url, delay))
            if delay is not None:
                return _Sample(url, delay), attempts, timeouts
        return None, attempts, timeouts

    current = selected = survey = None
    switches = 0
    search_batch = 0
    next_active = last_standby = next_search = last_survey = recovery_started = 0
    control_pause = 0
    probe_errors = select_errors = 0
    last_status = None
    scan = _Scan(nodes, scan_request, publish)

    def report(state, sample=None, reason=None):
        nonlocal last_status
        status = dict(current=current, state=state, latency=sample.delay if sample else None,
                      switches=switches, eligible=len(nodes))
        if adaptive is not None:
            status["adaptive_interval"] = adaptive.seconds
        if reason:
            status["reason"] = reason
        if status != last_status:
            last_status = status
            publish(status.copy())

    def activate(node, sample, now, reason=None):
        nonlocal current, selected, switches, select_errors, survey
        nonlocal next_active, last_standby, last_survey, control_pause, recovery_started, search_batch
        try:
            select(node.name)
        except Exception:
            # A PUT may have succeeded before its acknowledgement was lost.
            current = survey = None
            recovery_started = now
            search_batch = 0
            select_errors += 1
            control_pause = node.retry_after = now + retry_interval
            node.reason = "代理内核未确认选用，等待重试"
            if select_errors >= 3:
                raise RuntimeError("代理内核未能切换线路") from None
            report("正在重新连接代理内核")
            return
        select_errors = 0
        if selected is not None and selected != node.name:
            switches += 1
            if current is not None:
                nodes[current].reason = "同目标复测后改用其他线路"
        if reason:
            node.reason = "当前使用 · " + reason
        elif not node.quality.eligible(now):
            node.reason = "应急选用 · 冷却线路已重新测通"
        else:
            node.reason = "故障恢复 · 已重新测通" if selected else "首次连接 · 已测通"
        node.selected_reason = node.reason
        selected = current = node.name
        survey = None
        if adaptive is not None:
            adaptive.reset()
            adaptive.observe(sample, now)
        next_active = now + active_interval
        last_standby = last_survey = now
        report("已连接", sample, reason)

    pending = {}
    poll = min(.1, active_interval / 4, standby_interval / 4, retry_interval / 4, survey_interval() / 10)
    report("正在检测线路")
    scan.report(time.monotonic(), current)
    with ThreadPoolExecutor(max_workers=4, thread_name_prefix="relay-probe") as pool:
        def submit(node, kind, targets=endpoints, ticket=None):
            started = time.monotonic()
            pending[pool.submit(check_route, node.name, targets)] = _Check(node, started, kind, ticket)
            busy.add(node.name)

        def slots():
            return 3 - sum(check.kind not in CURRENT_CHECKS for check in pending.values())

        while not stop.is_set():
            if read_latency_interval is not None:
                setting = read_latency_interval()
                if setting != latency_interval:
                    adaptive = _AdaptiveCadence(endpoints[0]) if setting == AUTO_INTERVAL else None
                    latency_interval = setting
            scan.read_request(time.monotonic())
            recovery_wins = []
            for future in list(pending):
                if not future.done() or stop.is_set():
                    continue
                node, started, kind, ticket = pending.pop(future)
                now = time.monotonic()
                node.checked = now
                node.checked_at = time.time()
                scan.dirty = True
                full_check = kind not in ("scout", "challenger")
                if full_check:
                    node.last_full = now
                try:
                    sample, attempts, timeouts = future.result()
                except Exception:
                    node.reason = "代理内核未返回检测结果，等待重试"
                    node.retry_after = now + retry_interval
                    if full_check:
                        scan.observe(node.name, started, None)
                    if ticket is not None and ticket is survey:
                        survey = None
                    if now >= control_pause:
                        probe_errors += 1
                        control_pause = now + retry_interval
                    if probe_errors >= 3:
                        raise RuntimeError("无法连接代理内核") from None
                    report("正在重新连接代理内核")
                    continue

                probe_errors = 0
                node.quality.record(now, attempts, full_check=full_check,
                                    checked_at=node.checked_at, timeouts=timeouts)
                if full_check:
                    scan.observe(node.name, started, sample)
                if ticket is not None and ticket is not survey:
                    if node.name != current:
                        node.reason = "比较期间当前线路已变化，等待下一轮验证"
                    continue  # Diagnostics remain valid, the routing decision does not.
                if sample is not None:
                    node.last_success = now
                    node.retry_after = 0
                elif full_check:
                    node.last_success = 0
                    node.retry_after = now + retry_interval
                    node.reason = "两个检测目标均未连通，等待重试"

                if kind == "scout":
                    survey.observe(node, sample, now)
                elif kind == "challenger":
                    survey.confirmed[kind] = sample
                elif kind in CURRENT_CHECKS:
                    if node.name != current:
                        continue
                    if adaptive is not None:
                        old_interval = adaptive.seconds
                        adaptive.observe(sample, now)
                        if adaptive.seconds < old_interval and survey is None:
                            last_survey = now - adaptive.seconds
                    if sample is None:
                        current = survey = None
                        search_batch = 0
                        next_search = recovery_started = now
                        report("线路中断，正在重试")
                    else:
                        node.reason = node.selected_reason
                        if kind == "baseline":
                            survey.baseline = sample
                            survey.deadline = now + min(6.0, survey_interval() * .6)
                        if kind == "incumbent":
                            survey.confirmed["incumbent"] = sample
                        report("已连接", sample)
                        next_active = now + active_interval
                elif sample is not None:
                    node.reason = "备用可用，等待与当前线路同目标比较"
                    if current is None and started >= recovery_started:
                        recovery_wins.append((node, sample))
                elif current is None and started >= recovery_started:
                    if all(n.checked for n in nodes.values()):
                        report("线路中断，正在重试" if selected else "暂无可用线路，正在重试")

            now = time.monotonic()
            if recovery_wins and current is None:
                node, sample = min(recovery_wins, key=lambda win: (
                    not win[0].quality.eligible(now), endpoints.index(win[1].url),
                    win[0].cost(win[1], now)))
                activate(node, sample, now)
            if now < control_pause or stop.is_set():
                scan.report(now, current)
                stop.wait(poll)
                continue

            busy = {check.node.name for check in pending.values()}
            available = [n for n in nodes.values()
                         if n.name != current and n.name not in busy and n.retry_after <= now]
            if current is None:
                if now >= next_search and available and slots() > 0:
                    next_search = now + min(.75, retry_interval / 2)
                    available.sort(key=lambda n: (-n.last_success, n.last_full))
                    normal = [n for n in available if n.quality.eligible(now)]
                    restricted = [n for n in available if not n.quality.eligible(now)]
                    # Alternate one restricted probe into the search so a large offline
                    # pool cannot starve a recovered node that is still on probation.
                    candidates = normal or restricted
                    if normal and restricted and search_batch % 2:
                        candidates = [min(restricted, key=lambda n: n.last_full), *normal]
                    search_batch += 1
                    for node in candidates[:slots()]:
                        submit(node, "search")
            elif survey is None and (now - last_survey >= survey_interval() or scan.compare_next) and current not in busy:
                candidates = [n for n in available if n.quality.eligible(now)]
                scan.order_candidates(current, candidates, now)
                if candidates:
                    survey = _LatencyRound(nodes[current], candidates)
                    submit(nodes[current], "baseline", endpoints, survey)
                    last_survey = now
            if survey is not None and survey.baseline is not None:
                target = survey.baseline.url
                if not survey.confirming:
                    survey.schedule_scouts(now, slots(), submit)
                    scanning = any(c.survey is survey and c.kind == "scout" for c in pending.values())
                    if not scanning and (not survey.remaining or now >= survey.deadline):
                        if survey.best is None:
                            survey = None
                        elif current not in busy and survey.best.name not in busy and slots() > 0:
                            # The second pair starts together and uses the same target.
                            # If only the alternate target works, the incumbent remains healthy.
                            targets = (target, *[url for url in endpoints if url != target])
                            submit(nodes[current], "incumbent", targets, survey)
                            submit(survey.best, "challenger", (target,), survey)
                            survey.confirming = True
                elif len(survey.confirmed) == 2 and current not in busy:
                    old, new = survey.confirmed["incumbent"], survey.confirmed["challenger"]
                    new_cost = survey.compare(survey.best, old, new, now)
                    if new_cost is not None:
                        if not survey.incumbent.quality.eligible(now):
                            label = "冷却避让"
                        else:
                            label = "低延迟切换" if _improves(old.delay, new.delay) else "稳定性切换"
                        reason = f"{label} · {old.delay} → {new.delay} ms"
                        if label == "稳定性切换":
                            reason += f"，综合评分 {survey.incumbent_cost(old, now):.0f} → {new_cost:.0f}"
                        activate(survey.best, new, now, reason)
                    else:
                        survey.best.reason = "复测未通过 · " + survey.best.reason
                    survey = None
            elif current and survey is None and scan.state != "running" and slots() > 0 and available:
                standby_gap = standby_interval * (adaptive.seconds / 10) if adaptive is not None else standby_interval
                if now - last_standby >= standby_gap:
                    submit(min(available, key=lambda n: n.last_full), "standby")
                    last_standby = now

            if current and current not in busy and (now >= next_active or current in scan.remaining):
                submit(nodes[current], "active")
            if scan.state == "running" and survey is None:
                # Leave capacity for a fresh failover probe even if two manual checks stall.
                for name, node in scan.remaining.items():
                    if slots() <= 1:
                        break
                    if name != current and name not in busy:
                        submit(node, "manual")
            scan.report(now, current)
            stop.wait(poll)
