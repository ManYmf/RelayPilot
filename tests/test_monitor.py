import sys
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from monitor import AUTO_INTERVAL, _AdaptiveCadence, _Sample, run_monitor


TARGETS = ("http://127.0.0.1:18001/204", "http://127.0.0.1:18002/204")


class AdaptiveCadenceTests(unittest.TestCase):
    def test_stable_fallback_and_persistent_slow_primary(self):
        cadence = _AdaptiveCadence("primary")
        normal = _Sample("primary", 100)
        slow = _Sample("primary", 170)
        for now in range(0, 121, 4):
            cadence.observe(normal, now)
            expected = 10 if now < 30 else (30 if now < 120 else 60)
            self.assertEqual(cadence.seconds, expected)
        cadence.observe(slow, 124)
        cadence.observe(normal, 128)
        self.assertEqual(cadence.seconds, 60)
        cadence.observe(slow, 132)
        cadence.observe(slow, 136)
        self.assertEqual(cadence.seconds, 10)
        for now in range(140, 265, 4):
            cadence.observe(slow, now)
        self.assertEqual(cadence.seconds, 60)
        cadence.observe(_Sample("fallback", 20), 268)
        self.assertEqual(cadence.seconds, 10)
        # A long sleep cannot qualify the route as continuously healthy.
        cadence.observe(normal, 272)
        cadence.observe(normal, 604)
        self.assertEqual(cadence.seconds, 10)


class RunningMonitor:
    def __init__(self, nodes, probe, select=None, **intervals):
        self.stop = threading.Event()
        self.condition = threading.Condition()
        self.states = []
        self.selections = []
        self.error = None

        def record_selection(name):
            if select:
                select(name)
            self.selections.append(name)

        def publish(state):
            with self.condition:
                self.states.append(state)
                self.condition.notify_all()

        def run():
            try:
                timing = dict(active_interval=.055, standby_interval=.025, retry_interval=.05)
                timing.update(intervals)
                run_monitor(nodes, probe, record_selection, publish, self.stop,
                            endpoints=TARGETS, timeout_ms=200, **timing)
            except Exception as exc:
                with self.condition:
                    self.error = exc
                    self.condition.notify_all()

        self.thread = threading.Thread(target=run, daemon=True)
        self.thread.start()

    def wait_state(self, predicate, timeout=2):
        with self.condition:
            found = self.condition.wait_for(
                lambda: self.error or any(predicate(s) for s in self.states), timeout)
            if self.error:
                raise self.error
            return found

    def close(self):
        self.stop.set()
        self.thread.join(2)
        if self.thread.is_alive():
            raise AssertionError("Monitor did not stop")


class MonitorTests(unittest.TestCase):
    def start(self, nodes, probe, select=None, **intervals):
        monitor = RunningMonitor(nodes, probe, select, **intervals)
        self.addCleanup(monitor.close)
        return monitor

    def start_on_primary(self, nodes, probe, *, latency_interval=.12, **intervals):
        selected = threading.Event()

        def startup_probe(name, url, timeout_ms):
            if name != "primary" and not selected.is_set():
                selected.wait(1)
                return 1000
            return probe(name, url, timeout_ms)

        intervals.setdefault("standby_interval", 3.0)
        monitor = self.start(nodes, startup_probe, lambda _: selected.set(),
                             latency_interval=latency_interval, **intervals)
        self.assertTrue(monitor.wait_state(lambda s: s.get("current") == "primary"))
        return monitor

    def test_confirms_and_switches_to_a_faster_route_in_one_scheduled_round(self):
        delays = {"primary": 200, "backup": 170}
        monitor = self.start_on_primary(["primary", "backup"], lambda name, *_: delays[name],
                                        latency_interval=.45)
        self.assertFalse(monitor.wait_state(lambda s: s["current"] == "backup", .26))
        self.assertTrue(monitor.wait_state(lambda s: s["current"] == "backup"
                                          and s["latency"] == 170 and s["switches"] == 1, .50))
        self.assertEqual(monitor.selections, ["primary", "backup"])

    def test_live_interval_change_delays_then_advances_next_comparison(self):
        interval = .35
        healthy = threading.Event()
        primary_checks = 0

        def probe(name, url, timeout_ms):
            nonlocal primary_checks
            if name == "primary":
                primary_checks += 1
                if primary_checks >= 3:
                    healthy.set()
                return 180
            return 50

        monitor = self.start_on_primary(["primary", "backup"], probe,
                                        read_latency_interval=lambda: interval)
        interval = 60
        self.assertTrue(healthy.wait(1))
        self.assertFalse(monitor.wait_state(lambda s: s["current"] == "backup", .4))
        interval = .10
        self.assertTrue(monitor.wait_state(lambda s: s["current"] == "backup", .5))
        self.assertEqual(monitor.selections, ["primary", "backup"])

    def test_auto_paces_standby_but_promptly_compares_or_recovers_when_degraded(self):
        for issue in ("slow", "fallback", "outage"):
            with self.subTest(issue=issue), patch.object(_AdaptiveCadence, "WARM_AFTER", .08), \
                    patch.object(_AdaptiveCadence, "SETTLED_AFTER", .18):
                degraded = threading.Event()
                checked = []
                def probe(name, url, timeout_ms):
                    checked.append((name, time.monotonic()))
                    if name != "primary":
                        return 150
                    if not degraded.is_set():
                        return 90
                    if issue == "outage" or (issue == "fallback" and url == TARGETS[0]):
                        return None
                    return 280

                monitor = self.start_on_primary(["primary", "backup"], probe, latency_interval=AUTO_INTERVAL,
                                                active_interval=.03, standby_interval=.04)
                self.assertTrue(monitor.wait_state(lambda s: s.get("adaptive_interval") == 60, 1))
                since = time.monotonic()
                self.assertFalse(monitor.wait_state(lambda s: s.get("current") == "backup", .31))
                # 60s mode also spaces routine backup checks six times farther apart.
                recent = [name for name, stamp in checked if stamp >= since]
                self.assertLessEqual(recent.count("backup"), 2)
                self.assertGreaterEqual(recent.count("primary"), 4)
                degraded.set()
                self.assertTrue(monitor.wait_state(lambda s: s.get("current") == "backup"
                                                   and s.get("adaptive_interval") == 10, 1))
                self.assertEqual(monitor.selections, ["primary", "backup"])
                monitor.close()

    def test_requires_both_absolute_and_relative_latency_improvements(self):
        for current, just_short, enough in [(100, 81, 80), (200, 171, 170)]:
            with self.subTest(current=current):
                improved = threading.Event()

                def probe(name, url, timeout_ms):
                    if name == "primary":
                        return current
                    return enough if improved.is_set() else just_short

                monitor = self.start_on_primary(["primary", "backup"], probe)
                self.assertFalse(monitor.wait_state(lambda s: s["current"] == "backup", .35))
                improved.set()
                self.assertTrue(monitor.wait_state(lambda s: s["current"] == "backup"))
                self.assertEqual(monitor.selections, ["primary", "backup"])
                monitor.close()

    def test_drops_a_win_if_either_route_changes_before_confirmation(self):
        for changed in ("primary", "backup"):
            with self.subTest(changed=changed):
                first_win = threading.Event()
                repeated = threading.Event()

                def probe(name, url, timeout_ms):
                    if name == changed and first_win.is_set():
                        repeated.set()
                        return 25 if name == "primary" else 95
                    if name == "backup":
                        first_win.set()
                        return 20
                    return 100

                monitor = self.start_on_primary(["primary", "backup"], probe, active_interval=3.0)
                self.assertTrue(repeated.wait(1))
                self.assertFalse(monitor.wait_state(lambda s: s["current"] == "backup", .18))
                self.assertEqual(monitor.selections, ["primary"])
                monitor.close()

    def test_compares_like_targets_and_can_switch_using_the_alternate(self):
        use_alternate = threading.Event()

        def probe(name, url, timeout_ms):
            if name == "primary":
                healthy_url = TARGETS[1] if use_alternate.is_set() else TARGETS[0]
                return 150 if url == healthy_url else None
            return 15 if url == TARGETS[1] else None

        monitor = self.start_on_primary(["primary", "backup"], probe)
        self.assertFalse(monitor.wait_state(lambda s: s["current"] == "backup", .35))
        use_alternate.set()
        self.assertTrue(monitor.wait_state(lambda s: s["current"] == "backup" and s["latency"] == 15))
        self.assertEqual(monitor.selections, ["primary", "backup"])

    def test_a_second_win_on_a_different_target_requires_its_own_confirmation(self):
        first_win = threading.Event()

        def probe(name, url, timeout_ms):
            if url == TARGETS[0]:
                if first_win.is_set():
                    return None
                if name == "backup":
                    first_win.set()
            return 20 if name == "backup" else 150

        monitor = self.start_on_primary(["primary", "backup"], probe, latency_interval=.45)
        self.assertTrue(first_win.wait(1))
        self.assertFalse(monitor.wait_state(lambda s: s["current"] == "backup", .22))
        self.assertTrue(monitor.wait_state(lambda s: s["current"] == "backup"))
        self.assertEqual(monitor.selections, ["primary", "backup"])

    def test_inflight_latency_win_cannot_select_a_route_after_an_outage(self):
        confirmation = threading.Event()
        finish_confirmation = threading.Event()
        primary_down = threading.Event()
        rescue_ready = threading.Event()
        armed = threading.Event()
        contender_samples = 0

        def probe(name, url, timeout_ms):
            nonlocal contender_samples
            if name == "primary":
                return None if primary_down.is_set() else 150
            if name == "rescue":
                return 90 if rescue_ready.is_set() else None
            if primary_down.is_set():
                return None
            if armed.is_set():
                contender_samples += 1
                if contender_samples == 2:
                    confirmation.set()
                    finish_confirmation.wait(2)
            return 20

        monitor = self.start_on_primary(["primary", "contender", "rescue"], probe)
        self.addCleanup(finish_confirmation.set)
        armed.set()
        self.assertTrue(confirmation.wait(1))
        primary_down.set()
        self.assertTrue(monitor.wait_state(lambda s: s["current"] is None
                                          and s["state"] == "线路中断，正在重试", 1))
        finish_confirmation.set()
        self.assertFalse(monitor.wait_state(lambda s: s["current"] == "contender", .18))
        rescue_ready.set()
        self.assertTrue(monitor.wait_state(lambda s: s["current"] == "rescue" and s["switches"] == 1))
        self.assertEqual(monitor.selections, ["primary", "rescue"])

    def test_rotating_comparisons_reach_the_fast_route_at_the_end_of_a_long_list(self):
        nodes = ["primary", *(f"standby-{n}" for n in range(20)), "last"]
        first_probe = {}
        lock = threading.Lock()
        busy = set()
        peak = 0
        duplicate = threading.Event()

        def probe(name, url, timeout_ms):
            nonlocal peak
            with lock:
                first_probe.setdefault(name, time.monotonic())
                if name in busy:
                    duplicate.set()
                busy.add(name)
                peak = max(peak, len(busy - {"primary"}))
            try:
                time.sleep(.007)
                return 15 if name == "last" else 120
            finally:
                with lock:
                    busy.discard(name)

        monitor = self.start_on_primary(nodes, probe, latency_interval=.10)
        self.assertTrue(monitor.wait_state(lambda s: s["current"] == "last", 3))
        with lock:
            # At most eight scouts plus the original three startup checks in this window.
            cutoff = first_probe["primary"] + .195
            self.assertLessEqual(sum(t < cutoff for t in first_probe.values()), 11)
            self.assertLessEqual(peak, 3)
        self.assertFalse(duplicate.is_set())
        self.assertEqual(monitor.selections, ["primary", "last"])

    def test_fast_start_and_active_checks_while_other_probes_are_pending(self):
        release_slow = threading.Event()
        self.addCleanup(release_slow.set)
        checked_again = threading.Event()
        active_checks = []

        def probe(name, url, timeout_ms):
            if name != "quick":
                release_slow.wait(.9)
                return 500
            active_checks.append(url)
            if len(active_checks) >= 3:
                checked_again.set()
            return 20

        monitor = self.start(["slow", "quick", "also slow", "another slow"], probe)
        self.assertTrue(monitor.wait_state(lambda s: s["current"] == "quick", .65))
        self.assertTrue(checked_again.wait(.65))
        self.assertEqual(monitor.selections, ["quick"])
        release_slow.set()

    def test_stable_slower_route_wins_a_confirmed_quality_comparison(self):
        from quality import NodeQuality
        history = {"primary": NodeQuality()}
        now = time.monotonic()
        for i in range(6):
            history["primary"].record(now - 10 + i, [(TARGETS[0], None)], full_check=False)
        monitor = self.start_on_primary(
            ["primary", "stable"], lambda name, *_: 80 if name == "primary" else 110,
            latency_interval=.13, active_interval=2, history=history)
        self.assertTrue(monitor.wait_state(lambda s: s["current"] == "stable" and s["latency"] == 110))
        self.assertIn("稳定", next(s["reason"] for s in monitor.states if s["current"] == "stable"))
        self.assertEqual(monitor.selections, ["primary", "stable"])

    def test_verified_cooling_route_is_used_when_the_healthy_route_drops(self):
        from quality import NodeQuality
        chilled = NodeQuality()
        now = time.monotonic()
        for age in [9, 6, 3]:
            chilled.record(now - age, [(target, None) for target in TARGETS])
        self.assertFalse(chilled.eligible(now))
        down = threading.Event()

        def probe(name, *_):
            if name == "primary":
                return None if down.is_set() else 200
            return 10

        monitor = self.start_on_primary(["primary", "chilled"], probe,
                                        history={"chilled": chilled}, standby_interval=.16)
        self.assertFalse(monitor.wait_state(lambda s: s["current"] == "chilled", .35))
        down.set()
        self.assertTrue(monitor.wait_state(lambda s: s["current"] == "chilled" and s["switches"] == 1))
        self.assertFalse(chilled.eligible(time.monotonic()))

    def test_manual_scan_finishes_during_failover_with_a_free_recovery_slot(self):
        from quality import NodeQuality
        chilled = NodeQuality()
        for age in [9, 6, 3]:
            chilled.record(time.monotonic() - age, [(target, None) for target in TARGETS])
        click = threading.Event()
        down = threading.Event()
        blockers_ready = threading.Event()
        release = threading.Event()
        lock = threading.Lock()
        blocked = set()
        calls = []
        nodes = ["primary", "rescue", "offline", "slow-a", "slow-b", "chilled", "alternate"]

        def probe(name, url, _):
            with lock:
                calls.append((time.time(), name, url))
                if name.startswith("slow"):
                    blocked.add(name)
                    if len(blocked) == 2:
                        blockers_ready.set()
            if name.startswith("slow"):
                release.wait(2)
            if name == "rescue":
                time.sleep(.01)
            if name == "primary" and down.is_set() or name == "offline":
                return None
            if name == "alternate" and url == TARGETS[0]:
                return None
            return 60

        monitor = self.start(nodes, probe, scan_request=click, history={"chilled": chilled},
                             latency_interval=5, standby_interval=5)
        self.addCleanup(release.set)
        self.assertTrue(monitor.wait_state(lambda s: s.get("current") == "primary"))
        self.assertTrue(monitor.wait_state(lambda s: s.get("scan", {}).get("state") == "idle"))
        started = time.time()
        click.set()
        self.assertTrue(blockers_ready.wait(1))
        for _ in range(5):
            click.set()
        down.set()
        self.assertTrue(monitor.wait_state(lambda s: s.get("current") == "rescue", 1))
        release.set()
        self.assertTrue(monitor.wait_state(lambda s: s.get("scan", {}).get("state") == "done"))
        done = next(s for s in monitor.states if s.get("scan", {}).get("state") == "done")
        self.assertNotIn("state", done)
        self.assertEqual(done["scan"], {"state": "done", "checked": len(nodes), "total": len(nodes)})
        rows = {row["name"]: row for row in done["nodes"]}
        self.assertEqual(set(rows), set(nodes))
        self.assertTrue(all(row["last_checked"] >= started and row["reason"] for row in rows.values()))
        self.assertTrue(rows["rescue"]["active"])
        self.assertIsNone(rows["offline"]["median_ms"])
        self.assertEqual(rows["alternate"]["median_ms"], 60)
        for name in ["offline", "alternate"]:
            self.assertEqual({url for stamp, n, url in calls if n == name and stamp >= started}, set(TARGETS))
        time.sleep(.10)
        states = [s["scan"]["state"] for s in monitor.states if "scan" in s]
        self.assertNotIn("running", states[states.index("done") + 1:])

    def test_manual_scan_completes_with_every_route_offline(self):
        from quality import NodeProbeTimeout
        request = threading.Event()
        nodes = [str(index) for index in range(12)]
        def fail(name, url, _):
            if url == TARGETS[0]:
                raise NodeProbeTimeout()
            return None
        monitor = self.start(nodes, fail, scan_request=request)
        self.assertTrue(monitor.wait_state(lambda s: s.get("scan", {}).get("state") == "idle"))
        request.set()
        self.assertTrue(monitor.wait_state(lambda s: s.get("scan", {}).get("state") == "done"))
        done = next(s for s in monitor.states if s.get("scan", {}).get("state") == "done")
        self.assertEqual(done["scan"]["checked"], len(nodes))
        for row in done["nodes"]:
            self.assertGreaterEqual(row["timeouts"], 1)
            self.assertEqual(row["failures"], row["total"])
            self.assertEqual(row["timeouts"] * 2, row["failures"])
        self.assertEqual(monitor.selections, [])

    def test_full_scan_promptly_compares_its_best_route_beyond_the_first_eight(self):
        click = threading.Event()
        nodes = ["primary", *(str(n) for n in range(15)), "fastest"]
        monitor = self.start_on_primary(nodes, lambda name, *_: 20 if name == "fastest" else 200,
                                        latency_interval=10, scan_request=click)
        click.set()
        self.assertTrue(monitor.wait_state(lambda s: s.get("current") == "fastest"))
        self.assertTrue(monitor.wait_state(lambda s: s.get("scan", {}).get("state") == "done"))
        self.assertEqual(monitor.selections, ["primary", "fastest"])

    def test_outage_rotates_restricted_peers_amid_many_offline_ordinary_peers(self):
        from quality import NodeQuality
        chilled = NodeQuality()
        for age in [9, 6, 3]:
            chilled.record(time.monotonic() - age, [(url, None) for url in TARGETS])
        nodes = [*(str(n) for n in range(150)), "chilled"]
        monitor = self.start(nodes, lambda name, *_: 80 if name == "chilled" else None,
                             history={"chilled": chilled}, retry_interval=.15)
        self.assertTrue(monitor.wait_state(lambda s: s["current"] == "chilled", 1))

    def test_emergency_cooling_route_yields_to_verified_ordinary_route(self):
        from quality import NodeQuality
        chilled = NodeQuality()
        for age in [9, 6, 3]:
            chilled.record(time.monotonic() - age, [(url, None) for url in TARGETS])
        ready = threading.Event()
        def probe(name, *_):
            if name == "chilled":
                return 10
            return 400 if ready.is_set() else None
        monitor = self.start(["ordinary", "chilled"], probe, history={"chilled": chilled},
                             latency_interval=.15)
        self.assertTrue(monitor.wait_state(lambda s: s["current"] == "chilled"))
        ready.set()
        self.assertTrue(monitor.wait_state(lambda s: s["current"] == "ordinary", 1))

    def test_scan_finishes_and_identifies_a_controller_error_without_charging_the_route(self):
        request = threading.Event()
        def probe(name, *_):
            if name == "bad-result":
                raise OSError()
            return 30
        monitor = self.start(["good", "bad-result"], probe, scan_request=request,
                             latency_interval=5, standby_interval=5)
        self.assertTrue(monitor.wait_state(lambda s: s.get("current") == "good"))
        request.set()
        self.assertTrue(monitor.wait_state(lambda s: s.get("scan", {}).get("state") == "done"))
        done = next(s for s in monitor.states if s.get("scan", {}).get("state") == "done")
        row = next(row for row in done["nodes"] if row["name"] == "bad-result")
        self.assertEqual(row["total"], 0)
        self.assertIn("内核", row["reason"])

    def test_active_check_uses_the_alternate_target_when_the_first_fails(self):
        alternate_passed = threading.Event()
        first = threading.Event()

        def probe(name, url, timeout_ms):
            if name == "backup":
                first.wait(.5)
                time.sleep(.02)
                return 1
            if not first.is_set():
                first.set()
                return 60
            if url == TARGETS[0]:
                return None
            alternate_passed.set()
            return 70

        monitor = self.start(["primary", "backup"], probe)
        self.assertTrue(alternate_passed.wait(1))
        self.assertTrue(monitor.wait_state(lambda s: s["latency"] == 70))
        self.assertEqual(monitor.selections, ["primary"])

    def test_outage_never_selects_stale_backup_and_recovers_after_two_target_failure(self):
        primary_down = threading.Event()
        backup_healthy = threading.Event()
        warm_read = threading.Event()
        failed_targets = set()

        def probe(name, url, timeout_ms):
            if name == "primary":
                if primary_down.is_set():
                    failed_targets.add(url)
                    return None
                return 20
            time.sleep(.015)
            warm_read.set()
            return 40 if (backup_healthy.is_set() or not primary_down.is_set()) else None

        monitor = self.start(["primary", "backup"], probe)
        self.assertTrue(monitor.wait_state(lambda s: s["current"] == "primary"))
        self.assertTrue(warm_read.wait(1))
        primary_down.set()
        self.assertTrue(monitor.wait_state(lambda s: s["current"] is None and s["state"] == "线路中断，正在重试"))
        self.assertEqual(failed_targets, set(TARGETS))
        self.assertEqual(monitor.selections, ["primary"])
        backup_healthy.set()
        self.assertTrue(monitor.wait_state(lambda s: s["current"] == "backup" and s["switches"] == 1))
        self.assertEqual(monitor.selections, ["primary", "backup"])

    def test_select_failure_retries_without_publishing_unselected_node(self):
        allow_select = threading.Event()
        first_attempt = threading.Event()

        def select(name):
            first_attempt.set()
            if not allow_select.is_set():
                raise OSError("unreachable")

        monitor = self.start(["a"], lambda *args: 12, select)
        self.assertTrue(first_attempt.wait(1))
        self.assertFalse(any(s["current"] for s in monitor.states))
        allow_select.set()
        self.assertTrue(monitor.wait_state(lambda s: s["current"] == "a" and s["switches"] == 0))

    def test_persistent_control_errors_exit_to_supervisor(self):
        def probe(*args):
            raise OSError("unreachable")

        monitor = self.start(["a"], probe)
        monitor.thread.join(2)
        self.assertFalse(monitor.thread.is_alive())
        self.assertIsInstance(monitor.error, RuntimeError)
        self.assertEqual(monitor.selections, [])

    def test_immediate_rejections_do_not_trigger_a_subscription_wide_probe_storm(self):
        samples = []
        first_probe = threading.Event()
        stop = threading.Event()

        def probe(name, url, timeout_ms):
            samples.append((name, time.monotonic()))
            first_probe.set()
            return None

        def run():
            run_monitor([str(n) for n in range(100)], probe, lambda name: None,
                        lambda state: None, stop, endpoints=TARGETS, retry_interval=.4)

        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        try:
            self.assertTrue(first_probe.wait(1))
            time.sleep(.29)
        finally:
            stop.set()
            thread.join(2)
        cutoff = samples[0][1] + .28
        distinct = {name for name, timestamp in samples if timestamp <= cutoff}
        self.assertGreaterEqual(len(distinct), 3)
        self.assertLessEqual(len(distinct), 6)


if __name__ == "__main__":
    unittest.main()
