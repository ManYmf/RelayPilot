import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from quality import NodeQuality


FAILED = (("a", None), ("b", None))
GOOD = (("a", 32),)


class NodeQualityTests(unittest.TestCase):
    def setUp(self):
        self.node = NodeQuality()

    def quarantine(self):
        for now in (2, 5, 8):
            self.node.record(now, FAILED)
        self.assertFalse(self.node.eligible(8))

    def test_counts_individual_attempts_and_only_explicit_timeouts(self):
        self.node.record(0, FAILED, timeouts=1)
        self.node.record(3, (("a", None), ("b", 100)), timeouts=1)
        self.node.record(7, (("a", 30),), checked_at=1700000007)
        state = self.node.snapshot(7)
        self.assertEqual((state["failures"], state["probes"], state["timeouts"]), (3, 5, 2))
        self.assertAlmostEqual(state["failure_rate"], .6)
        self.assertEqual(state["last_checked"], 1700000007)
        self.assertTrue(self.node.eligible(7))

    def test_target_change_does_not_inflate_reported_rtt_or_jitter(self):
        for now, (target, delay) in enumerate((
                ("a", 20), ("b", 500), ("a", 11), ("b", 900),
                ("a", 14), ("a", 3000), ("a", 17))):
            self.node.record(now, ((target, delay),))
        state = self.node.snapshot(7)
        self.assertEqual((state["rtt_ms"], state["jitter_ms"]), (17, 3))
        self.assertEqual(self.node.penalty_ms(7, "a"), 3)
        self.assertEqual(self.node.penalty_ms(7, "unseen"), 0)

    def test_startup_and_transient_high_rtt_do_not_block_a_stable_target(self):
        self.node.record(0, (("a", 1000),))
        self.node.record(5, (("a", 170),))
        self.assertEqual(self.node.penalty_ms(5, "a"), 0)
        self.node.record(6, (("a", 170),))
        self.assertEqual(self.node.penalty_ms(6, "a"), 0)

    def test_same_target_failure_can_outweigh_a_single_fast_rtt(self):
        self.node.record(1, FAILED)
        self.node.record(4, (("a", 20),))
        self.node.record(6, (("a", 20),))
        self.assertGreater(20 + self.node.penalty_ms(6, "a"), 70)

    def test_one_lucky_rtt_on_a_usually_slow_route_gets_less_weight(self):
        for i, delay in enumerate((300, 300, 300, 20)):
            self.node.record(i, (("a", delay),))
        self.assertEqual(self.node.penalty_ms(4, "a", 20), 70)
        self.assertEqual(self.node.penalty_ms(4, "a", 330), 0)
        self.assertEqual(self.node.penalty_ms(4, "a"), 0)
        self.assertEqual(self.node.penalty_ms(4, "b", 20), 0)
        self.assertEqual(self.node.penalty_ms(305, "a", 20), 0)

    def test_sparse_failures_and_instant_repeated_failures_do_not_quarantine(self):
        for now in (1, 62, 63, 63.1, 63.9):
            self.node.record(now, FAILED)
        self.assertTrue(self.node.eligible(64))
        self.node.record(70, FAILED)
        self.assertFalse(self.node.eligible(70))

    def test_one_target_failures_and_rescued_routes_do_not_quarantine(self):
        for now in (2, 5, 9, 12):
            self.node.record(now, (("a", None),), full_check=False)
            self.node.record(now + .1, (("a", None), ("b", 80)))
        self.assertTrue(self.node.eligible(12.1))
        self.assertEqual(self.node.penalty_ms(12.1, "b"), 0)

    def test_rehabilitation_requires_two_spaced_full_checks_after_cooldown(self):
        self.quarantine()
        for now in (10, 36, 37):
            self.node.record(now, GOOD)
        self.assertEqual(self.node.cooldown_remaining(37), 1)
        self.assertFalse(self.node.eligible(38))
        self.node.record(38, GOOD, full_check=False)
        self.assertEqual(self.node.snapshot(38)["recovery_successes"], 0)
        self.node.record(39, GOOD)
        self.node.record(39.5, GOOD)
        self.assertFalse(self.node.eligible(40))
        self.assertEqual(self.node.snapshot(40)["recovery_successes"], 1)
        self.node.record(41, FAILED)
        self.node.record(44, GOOD)
        self.assertFalse(self.node.eligible(44))
        self.node.record(46, GOOD)
        self.assertTrue(self.node.eligible(46))
        self.node.record(48, FAILED)
        self.assertTrue(self.node.eligible(48))

    def test_recent_window_expires_but_keeps_last_check_and_recovery_requirement(self):
        self.quarantine()
        self.node.record(40, GOOD, checked_at=1711111111)
        state = self.node.snapshot(340)
        self.assertEqual((state["failures"], state["timeouts"], state["probes"]), (0, 0, 0))
        self.assertIsNone(state["failure_rate"])
        self.assertIsNone(state["rtt_ms"])
        self.assertIsNone(state["jitter_ms"])
        self.assertEqual(state["last_checked"], 1711111111)
        self.assertEqual(self.node.penalty_ms(340, "a"), 0)
        self.assertFalse(self.node.eligible(340))
        self.node.record(341, GOOD)
        self.assertFalse(self.node.eligible(341))
        self.node.record(344, GOOD)
        self.assertTrue(self.node.eligible(344))

    def test_burst_history_is_count_bounded_and_retains_newest_checks(self):
        self.node.record(1, FAILED)
        for i in range(1000):
            self.node.record(2 + i / 1000, GOOD)
        state = self.node.snapshot(3)
        self.assertGreater(state["probes"], 0)
        self.assertLessEqual(state["probes"], 512)
        self.assertEqual(state["failures"], 0)

    def test_empty_interrupted_check_creates_no_observation(self):
        self.node.record(0, (), checked_at=1700000000)
        state = self.node.snapshot(3)
        self.assertEqual(state["probes"], 0)
        self.assertIsNone(state["last_checked"])


if __name__ == "__main__":
    unittest.main()
