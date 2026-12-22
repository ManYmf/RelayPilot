"""Offline regression tests. No real IP, DNS requests, desktop settings or aTrust files are modified."""

import datetime as dt
import ipaddress
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import cdn_pools as pools
import guard
import local_network as local

H = "cdn.site.example"
S = "library.school.example"
IP = ipaddress.ip_address
NET = ipaddress.ip_network
CLAIM = IP("223.5.5.5")
ALT = IP("119.29.29.29")
V6 = IP("2400:3200::1")
ROUTES = frozenset([NET(str(CLAIM) + "/32"), NET("2400:3200::/48")])


class SyntheticCore:
    campus = ("+.school.example", "academic.site.example")
    domestic = ("+.site.example", "one.example")

    def __init__(self):
        self.verify = Mock(return_value=[0, 0, 0])
        self.flush = Mock(return_value=1)
        self.addresses = Mock(return_value=({CLAIM}, 90))


class LocalCases(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.d = Path(tmp.name)
        self.core = SyntheticCore()
        self.app = guard.Guard(self.core, {})
        self.app.routes = ROUTES
        self.app.gate.current = ROUTES
        self.stub(guard, "MARK", self.d / "gen")
        self.stub(guard, "LOGS", self.d)
        self.stub(guard, "STOP", self.d / "stop")
        self.stub(guard, "HOME", self.d)
        self.stub(guard, "PAUSED", self.d / "paused-v2")
        self.stub(guard, "REQUEST", self.d / "control-v2.json")
        self.stub(pools, "BOOK", self.d / "book.json")
        self.stub(guard, "campus_routes", Mock(return_value=ROUTES))
        self.stub(guard, "FLUSH", Mock(return_value=1))
        self.stub(guard.socket, "getaddrinfo", Mock(return_value=[(0, 0, 0, "", (str(ALT), 443))]))

    def stub(self, where, prop, value):
        p = patch.object(where, prop, value)
        p.start()
        self.addCleanup(p.stop)
        return value

    def test_guard_controls_are_scoped_and_acknowledged(self):
        (self.d / "binding.json").write_text('{"profile":"test"}')
        self.core.stamp = ("a",)
        self.app.choices = {H: 2}
        def send(action, **extra):
            req = dict(profile="test", token="a" * 32, session="session", issued=guard.time.time(), action=action)
            guard.REQUEST.write_text(json.dumps({**req, **extra}))
            return guard.control(self.app, "session")
        with patch.object(guard, "bound_profile", return_value=True), patch.object(guard, "stamp", return_value=("a",)), patch.object(pools, "publish") as publish:
            self.assertIsNone(send("fixed", session="old"))
            self.assertFalse(send("fixed", issued=0)["ok"])
            self.assertFalse(send("fixed", profile="other")["ok"])
            self.assertTrue(send("pause")["ok"])
            self.assertTrue(guard.PAUSED.exists())
            self.assertTrue(send("resume")["ok"])
            self.assertFalse(guard.PAUSED.exists())
            self.assertFalse(send("fixed")["ok"])
            self.assertFalse(guard.PAUSED.exists())
            publish.assert_not_called()
            self.core.verify.side_effect = [[0, 1, 0], [0, 1, 0], [0, 0, 0]]
            self.assertTrue(send("fixed")["ok"])
            self.assertTrue(guard.PAUSED.exists())
            self.assertEqual(json.loads(pools.BOOK.read_bytes()), {})
            self.assertEqual(publish.call_args.args[1], {})

    def test_names_and_suffixes(self):
        self.assertEqual(local.name("API.Example."), "api.example")
        self.assertEqual(local.name("a" * 63 + ".example"), "a" * 63 + ".example")
        for h in [
            "a" * 64 + ".example",
            "api example.example",
            "192.0.2.1",
            "2001:db8::1",
            "_srv.a.example",
            "*.api.example",
            "api.example..",
            ".",
            "",
            "api.example\n",
            None,
        ]:
            self.assertFalse(local.name(h))
        for h in ["site.example", "a.b.site.example", "one.example"]:
            self.assertTrue(pools.eligible(h, self.core))
        for h in [
            "xsite.example",
            "site.example.evil",
            "a.one.example",
            S,
            "academic.site.example",
            "other.example",
        ]:
            self.assertFalse(pools.eligible(h, self.core))

    def test_dual_stack_and_unsafe_alternatives(self):
        self.assertTrue(pools.safe({ALT}, ROUTES, {}))
        for ips in [
            set(),
            {V6},
            {CLAIM, ALT},
            {ALT, V6},
            {ALT, IP("127.0.0.1")},
            {ALT, IP("198.18.1.2")},
        ]:
            self.assertFalse(pools.safe(ips, ROUTES, {}))
        self.assertFalse(pools.safe({ALT}, ROUTES, {ALT: 999}))
        self.assertTrue(guard.risk({V6, ALT}, ROUTES, {}))
        self.assertFalse(guard.campus_online(frozenset()))
        self.assertFalse(guard.campus_online(ROUTES | {NET("0.0.0.0/0")}))

    def test_read_only_dns_policy(self):
        with patch.object(pools, "doh", return_value={ALT}) as doh:
            self.assertFalse(pools.probe("outside.example", 1, self.core, ROUTES, {}))
            self.assertFalse(pools.probe(S, 1, self.core, ROUTES, {}))
            doh.assert_not_called()
            self.assertTrue(pools.probe(H, 1, self.core, ROUTES, {}))
            self.assertEqual(doh.call_count, 2)
        with patch.object(pools, "doh", side_effect=[{ALT}, {ALT, V6}]):
            self.assertFalse(pools.probe(H, 1, self.core, ROUTES, {}))

    def test_malformed_book_and_retired_hosts(self):
        pools.BOOK.write_bytes(b"{")
        self.assertEqual(pools.read_choices(self.core), {})
        pools.BOOK.write_bytes(
            json.dumps({H: 1, S: 2, "outside.example": 3, "one.example": True}).encode()
        )
        self.assertEqual(pools.read_choices(self.core), {H: 1})
        self.assertEqual(json.loads(pools.BOOK.read_bytes()), {H: 1})

    def test_debounce_and_identical_routes(self):
        gate = self.app.gate
        self.assertFalse(gate.observe(ROUTES, False, 0))
        self.assertFalse(gate.observe(ROUTES, True, 2))
        self.assertFalse(gate.observe(ROUTES, True, 4))
        self.assertFalse(gate.observe(ROUTES, False, 9))
        self.assertTrue(gate.observe(ROUTES, False, 10))
        gate.done(10)
        self.assertFalse(gate.observe(frozenset(), False, 15))
        self.assertFalse(gate.observe(ROUTES, False, 25))
        self.assertFalse(gate.observe(ROUTES, False, 39))
        self.assertTrue(gate.observe(ROUTES, False, 40))

    def test_log_rotation_and_partial_record(self):
        p = self.d / "fixture.log"
        p.write_bytes(b"old\n")
        reader = guard.LogTail()
        self.assertEqual(reader.read(p), [])
        with p.open("ab") as f:
            f.write(b"line 1\nli")
        self.assertEqual(reader.read(p), [b"line 1"])
        with p.open("ab") as f:
            f.write(b"ne 2\n")
        self.assertEqual(reader.read(p), [b"line 2"])
        p.rename(self.d / "old.log")
        p.write_bytes(b"after rotation\n")
        self.assertEqual(reader.read(p), [b"after rotation"])

    def test_resource_change_during_reconnect(self):
        p = self.d / f"aTrustTray.{dt.date.today():%Y%m%d}.log"
        p.write_bytes(b"statusEvent|resourceChanged 1\n")
        self.app.connect(0)
        self.app.refresh_campus(7)
        same = guard.Guard(self.core, {})
        same.connect(8)
        self.assertIsNone(same.gate.due)
        with p.open("ab") as f:
            f.write(b"statusEvent|resourceChanged 2\n")
        new = guard.Guard(self.core, {})
        new.connect(10)
        self.assertEqual(new.gate.due, 16)

    def test_school_rejection_is_never_treated_as_domestic(self):
        self.app.rejection(CLAIM, S, 5)
        self.assertIn(S, self.app.rejected)
        self.assertNotIn(S, self.app.due)
        self.app.refresh_campus(9)
        self.app.verify_campus(10)
        self.assertIn(S, self.app.campus_failed)
        self.core.addresses.return_value = ({ALT}, 100)
        self.app.verify_campus(71)
        self.assertNotIn(S, self.app.campus_failed)
        self.assertEqual(self.core.flush.call_count, 1)
        self.assertFalse(self.app.choices)

    def test_outer_dns_answer_and_secondary_windows_check(self):
        raw = {
            "domain": H,
            "res": {"answers": [f"{H}. 90 IN A {CLAIM}", f"{H}. 30 IN AAAA {V6}"]},
            "dt": "existInnerDNS|existWL|outer",
        }
        host, ips, _ = guard.scan_answers(json.dumps(raw))
        self.assertEqual(ips, {CLAIM, V6})
        self.app.observe_host(host, ips, 1, True)
        self.app.observe_host(host, ips, 2, True)
        guard.FLUSH.assert_called_once_with(H)
        self.assertIn(H, self.app.windows_due)
        self.core.addresses.return_value = ({ALT}, 30)
        self.app.check_host(H, 3)
        self.assertFalse(self.app.windows_due)
        self.assertEqual(self.app.count["windows_verified"], 1)
        self.assertFalse(self.app.choices)

    def test_no_alternative_keeps_existing_paths(self):
        with patch.object(guard, "probe", return_value=False) as test:
            self.app.check_host(H, 10)
            self.app.check_host(H, 20)
            self.assertEqual(test.call_count, 3)
            self.assertIn(H, self.app.problem)
            self.assertEqual(self.app.choices, {})
            self.core.flush.assert_not_called()

    def test_partial_provider_update_rolls_back(self):
        with patch.object(pools, "publish", side_effect=[OSError("interrupted"), None]) as push:
            with self.assertRaises(OSError):
                pools.commit(self.core, {H: 1}, {H: 2}, [H], lambda: True)
            self.assertEqual(push.call_args_list[-1].args[1:], ({H: 1}, local.IDS[:2]))
            self.assertFalse(pools.BOOK.exists())

    def test_unusable_windows_result_rolls_back_then_next_pool(self):
        self.core.addresses.side_effect = [({CLAIM}, 60), ({ALT}, 60), ({CLAIM}, 60), ({ALT}, 60)]
        guard.socket.getaddrinfo.return_value = [(0, 0, 0, "", (str(CLAIM), 443))]
        with patch.object(guard, "probe", return_value=True), patch.object(pools, "publish") as push:
            self.app.check_host(H, 10)
            self.assertFalse(self.app.choices)
            self.assertEqual([c.args[1] for c in push.call_args_list], [{H: 1}, {}])
            guard.socket.getaddrinfo.return_value = [(0, 0, 0, "", (str(ALT), 443))]
            self.app.check_host(H, 26)
            self.assertEqual(self.app.choices, {H: 2})
            self.assertEqual(json.loads(pools.BOOK.read_bytes()), {H: 2})

    def test_clean_default_requires_two_checks(self):
        self.app.choices = {H: 1}
        self.core.addresses.return_value = ({ALT}, 30)
        with patch.object(guard, "probe", return_value=True) as test, patch.object(pools, "publish"):
            self.app.check_host(H, 20)
            self.app.check_host(H, 21)
            self.assertEqual(test.call_count, 1)
            self.assertEqual(self.app.choices, {H: 1})
            self.app.check_host(H, 20 + guard.RECHECK)
            self.assertFalse(self.app.choices)
            self.assertEqual(self.app.count["recoveries"], 1)

    def test_route_churn_aborts_switch(self):
        guard.campus_routes.return_value = frozenset()
        self.assertFalse(self.app.switch(H, 1, 20))
        self.core.flush.assert_not_called()

    def test_all_or_nothing_validation(self):
        for data in [{H: 1, S: 2}, {H: 0}, {H: -1}, {H: True}, {H: 9}, {"*.site.example": 1}]:
            with self.assertRaises(ValueError):
                pools.checked(data, self.core)

    def test_profile_swap_prevents_writes(self):
        self.core.stamp = ("a",)
        with patch.object(guard, "stamp", return_value=("b",)):
            with self.assertRaises(local.Inactive):
                self.app.tick(100)
        self.core.verify.assert_not_called()
        self.core.flush.assert_not_called()


if __name__ == "__main__":
    unittest.main()
