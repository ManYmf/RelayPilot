use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};
const WINDOW: Duration = Duration::from_secs(300);

#[derive(Copy, Clone, Default, Debug)]
pub(super) struct Probe {
    pub primary: Option<u32>,
    pub secondary: Option<u32>,
}
impl Probe {
    pub fn rtt(self) -> Option<u32> {
        match (self.primary, self.secondary) {
            (Some(a), Some(b)) => Some((a + b) / 2),
            (Some(a), None) | (None, Some(a)) => Some(a),
            _ => None,
        }
    }
    pub fn cost(self) -> Option<u32> {
        self.rtt().map(|ms| ms + if self.misses() == 0 { 0 } else { 250 })
    }
    fn misses(self) -> usize {
        usize::from(self.primary.is_none()) + usize::from(self.secondary.is_none())
    }
}

#[derive(Default)]
pub(super) struct Quality {
    samples: VecDeque<(Instant, Probe)>,
    recent_failures: VecDeque<Instant>,
    restricted_until: Option<Instant>,
    first_recovery: Option<Instant>,
}
impl Quality {
    pub fn observe(&mut self, now: Instant, sample: Probe) {
        if self.samples.back().is_some_and(|(last, _)| *last > now) {
            return;
        }
        while self
            .samples
            .front()
            .is_some_and(|(t, _)| now.duration_since(*t) > WINDOW)
            || self.samples.len() >= 128
        {
            self.samples.pop_front();
        }
        self.samples.push_back((now, sample));
        if self.cooling(now) {
            return;
        }
        self.recent_failures
            .retain(|ts| now.duration_since(*ts) < Duration::from_secs(60));
        if sample.rtt().is_none() {
            self.first_recovery = None;
            if self
                .recent_failures
                .back()
                .is_none_or(|last| now.duration_since(*last) >= Duration::from_secs(1))
            {
                self.recent_failures.push_back(now);
            }
            if self.recent_failures.len() >= 3 {
                self.restricted_until = Some(now + Duration::from_secs(30));
                self.recent_failures.clear();
            }
        } else if self.restricted_until.is_some() {
            if let Some(first) = self.first_recovery
                && now.duration_since(first) <= WINDOW
            {
                if now.duration_since(first) >= Duration::from_secs(1) {
                    self.restricted_until = None;
                    self.first_recovery = None;
                    self.recent_failures.clear();
                }
            } else {
                self.first_recovery = Some(now);
            }
        }
    }
    pub fn cooling(&self, now: Instant) -> bool {
        self.restricted_until.is_some_and(|end| now < end)
    }
    pub fn eligible(&self) -> bool {
        self.restricted_until.is_none()
    }
    pub fn failure_rate(&self, now: Instant) -> Option<f64> {
        let (mut missed, mut total) = (0, 0);
        for (_, p) in self.samples.iter().filter(|(t, _)| now.duration_since(*t) <= WINDOW) {
            missed += p.misses();
            total += 2;
        }
        (total > 0).then(|| missed as f64 / total as f64)
    }
    pub fn score(&self, now: Instant) -> Option<u32> {
        let (t, last) = self.samples.back()?;
        if now.duration_since(*t) > WINDOW || last.rtt().is_none() {
            return None;
        }
        let mut values: Vec<_> = self
            .samples
            .iter()
            .filter(|(t, _)| now.duration_since(*t) <= WINDOW)
            .filter_map(|(_, p)| p.cost())
            .collect();
        values.sort_unstable();
        let n = values.len();
        Some(values[n / 2] + (values[n * 3 / 4] - values[n / 4]) / 2 + (1000.0 * self.failure_rate(now)?) as u32)
    }
}
pub(super) fn worthwhile(current: u32, candidate: u32) -> bool {
    let improvement = current.saturating_sub(candidate);
    improvement >= 20 && u64::from(improvement) * 100 >= u64::from(current) * 15
}

#[derive(Default)]
pub(super) struct Cadence {
    stable_since: Option<Instant>,
    last_seen: Option<Instant>,
    recent: VecDeque<u32>,
    slow_once: bool,
}
impl Cadence {
    pub fn observe(&mut self, now: Instant, primary: Option<u32>) -> (Duration, bool) {
        let fast = Duration::from_secs(10);
        let Some(ms) = primary else {
            *self = Self::default();
            return (fast, true);
        };
        if self
            .last_seen
            .is_some_and(|t| now.duration_since(t) > Duration::from_secs(15))
        {
            *self = Self::default();
        }
        self.last_seen = Some(now);
        let stable = now.duration_since(*self.stable_since.get_or_insert(now)).as_secs();
        let interval = Duration::from_secs(if self.recent.len() < 2 || stable < 30 {
            10
        } else if stable < 120 {
            30
        } else {
            60
        });
        if self.recent.len() >= 3 {
            let mut values: Vec<_> = self.recent.iter().copied().collect();
            values.sort_unstable();
            let base = values[values.len() / 2];
            if ms.saturating_sub(base) >= 50.max(base * 35 / 100) {
                if self.slow_once {
                    *self = Self::default();
                    return (fast, true);
                }
                self.slow_once = true;
                return (interval, false);
            }
        }
        self.slow_once = false;
        if self.recent.len() == 9 {
            self.recent.pop_front();
        }
        self.recent.push_back(ms);
        (interval, false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn reading(ms: Option<u32>) -> Probe {
        Probe {
            primary: ms,
            secondary: ms,
        }
    }
    #[test]
    fn both_targets_and_jitter_affect_score() {
        let t = Instant::now();
        let mut q = Quality::default();
        for ms in [None, Some(80), Some(90), Some(200), Some(80)] {
            q.observe(t, reading(ms));
        }
        assert!(q.score(t).unwrap() > 200);
        assert_eq!(q.failure_rate(t), Some(0.2));
        let later = t + WINDOW + Duration::from_secs(1);
        assert_eq!(q.score(later), None);
        q.observe(
            later,
            Probe {
                primary: None,
                secondary: Some(80),
            },
        );
        assert_eq!(q.failure_rate(later), Some(0.5));
    }
    #[test]
    fn cooling_and_recovery_need_spaced_probes() {
        let t = Instant::now();
        let mut q = Quality::default();
        let after = |sec| t + Duration::from_secs(sec);
        for sec in [0, 0, 1] {
            q.observe(after(sec), reading(None));
        }
        assert!(q.eligible());
        q.observe(after(2), reading(None));
        q.observe(after(20), reading(Some(10)));
        assert!(q.cooling(after(31)));
        for sec in [32, 32] {
            q.observe(after(sec), reading(Some(10)));
        }
        assert!(!q.eligible());
        q.observe(after(34), reading(None));
        q.observe(after(35), reading(Some(10)));
        assert!(!q.eligible());
        q.observe(after(36), reading(Some(10)));
        assert!(q.eligible());
    }
    #[test]
    fn stable_cadence_and_abnormal_health_trigger() {
        let t = Instant::now();
        let mut c = Cadence::default();
        for sec in (0..=120).step_by(4) {
            assert_eq!(
                c.observe(t + Duration::from_secs(sec), Some(100)),
                (
                    Duration::from_secs(if sec < 30 {
                        10
                    } else if sec < 120 {
                        30
                    } else {
                        60
                    }),
                    false
                )
            );
        }
        assert!(!c.observe(t + Duration::from_secs(124), Some(160)).1);
        assert_eq!(
            c.observe(t + Duration::from_secs(128), Some(160)),
            (Duration::from_secs(10), true)
        );
        assert!(c.observe(t + Duration::from_secs(132), None).1);
    }
    #[test]
    fn absolute_and_relative_margin() {
        assert!(!worthwhile(100, 85));
        assert!(!worthwhile(200, 178));
        assert!(worthwhile(200, 170));
    }

    #[test]
    fn old_failures_expire_and_waking_requires_fresh_stability() {
        let t = Instant::now();
        let mut q = Quality::default();
        for sec in [0, 20, 60] {
            q.observe(t + Duration::from_secs(sec), reading(None));
        }
        assert!(q.eligible());
        q.observe(t + Duration::from_secs(61), reading(None));
        assert!(!q.eligible());
        let mut cadence = Cadence::default();
        for sec in (0..=120).step_by(4) {
            cadence.observe(t + Duration::from_secs(sec), Some(100));
        }
        assert_eq!(
            cadence.observe(t + Duration::from_secs(140), Some(100)),
            (Duration::from_secs(10), false)
        );
    }
}
