"""In-memory, per-node observations from completed Mihomo route checks."""

import time
from collections import deque
from statistics import median
from typing import NamedTuple


WINDOW_SECONDS = 300
MAX_CHECKS = 256
FAILURE_WINDOW = 60
FAILURES_TO_COOLDOWN = 3
COOLDOWN_SECONDS = 30
MIN_CHECK_SPACING = 1


class NodeProbeTimeout(Exception):
    """Mihomo explicitly timed out a node's request to a health target."""


class _Check(NamedTuple):
    when: float
    attempts: tuple[tuple[str, int | None], ...]
    timeouts: int


def _rtt_stats(delays):
    if not delays:
        return None, None
    typical = median(delays)
    # Two points alone cannot distinguish a startup outlier from sustained jitter.
    jitter = median(abs(ms - typical) for ms in delays) if len(delays) >= 3 else None
    return typical, jitter


class NodeQuality:
    """Owned by the monitor coordinator. All interval arguments use monotonic time."""

    def __init__(self):
        self._checks = deque(maxlen=MAX_CHECKS)
        self._failures = deque(maxlen=FAILURES_TO_COOLDOWN)
        self._cooldown_until = None
        self._first_recovery = None
        self._last_checked = None

    def _expire(self, now):
        while self._checks and self._checks[0].when <= now - WINDOW_SECONDS:
            self._checks.popleft()
        while self._failures and self._failures[0] <= now - FAILURE_WINDOW:
            self._failures.popleft()
        if self._first_recovery is not None and self._first_recovery <= now - WINDOW_SECONDS:
            self._first_recovery = None

    def record(self, now, attempts, *, full_check=True, checked_at=None, timeouts=0):
        """Commit one completed check atomically, with a per-URL result for each request.

        A success carries a validated RTT. A route failure carries None. Discard
        the entire check at the caller if the controller fails or the check is
        cancelled. Only checks allowing fallback may change routing eligibility.
        """
        attempts = tuple(attempts)
        if not attempts:
            return
        self._expire(now)
        self._checks.append(_Check(now, attempts, timeouts))
        self._last_checked = time.time() if checked_at is None else checked_at
        if not full_check or self.cooldown_remaining(now) > 0:
            return

        if all(delay is None for _, delay in attempts):
            self._first_recovery = None
            if not self._failures or now - self._failures[-1] >= MIN_CHECK_SPACING:
                self._failures.append(now)
            if len(self._failures) == FAILURES_TO_COOLDOWN:
                self._cooldown_until = now + COOLDOWN_SECONDS
                self._failures.clear()
        elif self._cooldown_until is not None:
            if self._first_recovery is None:
                self._first_recovery = now
            elif now - self._first_recovery >= MIN_CHECK_SPACING:
                self._cooldown_until = self._first_recovery = None
                self._failures.clear()

    def eligible(self, now):
        """May this route be selected while a healthy alternative exists?"""
        return self._cooldown_until is None

    def cooldown_remaining(self, now):
        if self._cooldown_until is None:
            return 0
        return max(0, self._cooldown_until - now)

    def penalty_ms(self, now, url, fresh_ms=None):
        """Cost to add when comparing fresh RTTs to this specific target."""
        self._expire(now)
        observations = [delay for check in self._checks for target, delay in check.attempts
                        if target == url]
        if not observations:
            return 0
        delays = [delay for delay in observations if delay is not None]
        typical, jitter = _rtt_stats(delays)
        failure_rate = (len(observations) - len(delays)) / len(observations)
        history_penalty = 0
        if fresh_ms is not None and len(delays) >= 3:
            # Discount a lucky RTT gradually. Sustained improvements move the median.
            history_penalty = min(250, max(0, typical - fresh_ms) // 4)
        return 240 * failure_rate + min(500, jitter or 0) + history_penalty

    def snapshot(self, now):
        """Return display statistics. RTT and jitter follow the last successful target."""
        self._expire(now)
        probes = failures = timeouts = 0
        latest_target = None
        successes = {}
        for check in self._checks:
            timeouts += check.timeouts
            for target, delay in check.attempts:
                probes += 1
                if delay is None:
                    failures += 1
                else:
                    latest_target = target
                    successes.setdefault(target, []).append(delay)
        rtt, jitter = _rtt_stats(successes.get(latest_target, []))
        return dict(
            rtt_ms=rtt, jitter_ms=jitter, failures=failures, probes=probes,
            timeouts=timeouts, failure_rate=failures / probes if probes else None,
            last_checked=self._last_checked, cooldown_remaining=self.cooldown_remaining(now),
            recovering=not self.eligible(now), recovery_successes=int(self._first_recovery is not None),
        )
