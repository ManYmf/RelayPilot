mod quality;

use crate::cmd::switch_history::{ProbeEvidence, SwitchEvent, SwitchReason, record_switch};
use crate::network::control::LineStrategy;
use crate::{
    cmd::{get_proxy_view, sync_tray_proxy_selection},
    config::{
        Config, IProfiles,
        profiles::{PROFILE_WRITE_LOCK, record_selected_node},
        runtime::IRuntime,
    },
    core::{
        CoreManager,
        handle::Handle,
        notify::{Refresh, announce},
        proxy_view::{ProxyMemberRef, ProxyNodeSource, ProxyViewV1},
    },
};
use clash_verge_draft::SharedDraft;
use futures::future::join_all;
use quality::{Cadence, LineQuality, Probe, Quality, worthwhile};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::{Duration, Instant},
};
use tauri_plugin_mihomo::{Mihomo, models::ProxyType};
use tokio::{
    sync::watch,
    time::{MissedTickBehavior, interval, sleep_until, timeout},
};

const PRIMARY: &str = "https://www.gstatic.com/generate_204";
const SECONDARY: &str = "https://cp.cloudflare.com/generate_204";
const PROBE_MS: u32 = 2500;
const ROUND_SIZE: usize = 8;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Node {
    name: String,
    provider: Option<String>,
}

struct Target {
    uid: String,
    group: String,
    profiles: SharedDraft<IProfiles>,
    runtime: SharedDraft<IRuntime>,
    core_generation: u64,
    strategy: LineStrategy,
}

impl Target {
    fn same_route(&self, other: &Self) -> bool {
        self.uid == other.uid
            && self.group == other.group
            && self.strategy == other.strategy
            && self.core_generation == other.core_generation
            && Arc::ptr_eq(&self.runtime, &other.runtime)
    }

    fn same_round(&self, other: &Self) -> bool {
        self.same_route(other) && Arc::ptr_eq(&self.profiles, &other.profiles)
    }
}

async fn target() -> Option<Target> {
    let profiles = Config::profiles().await.data_arc();
    let uid = profiles.current.as_ref()?;
    let group = profiles.get_item(uid).ok()?.smart_group.as_deref()?;
    if group.is_empty() || group == "GLOBAL" {
        return None;
    }
    Some(Target {
        uid: uid.to_string(),
        group: group.to_owned(),
        profiles,
        runtime: Config::runtime().await.data_arc(),
        strategy: Config::verge().await.data_arc().relay_strategy.unwrap_or_default(),
        core_generation: CoreManager::global().current_core_readiness_generation()?,
    })
}

struct Members {
    current: Node,
    others: Vec<Node>,
}

fn members(view: &ProxyViewV1, group_name: &str) -> Option<Members> {
    let group = view
        .groups
        .iter()
        .find(|g| g.name == group_name && g.proxy_type == ProxyType::Selector)?;
    let selected = group.now.as_ref()?;
    let mut names = HashSet::new();
    let duplicates: HashSet<_> = group
        .members
        .iter()
        .filter_map(|member| {
            let name = match member {
                ProxyMemberRef::Node { name, .. }
                | ProxyMemberRef::Group { name }
                | ProxyMemberRef::Unresolved { name, .. } => name,
            };
            (!names.insert(name)).then_some(name)
        })
        .collect();
    let mut current = None;
    let mut others = Vec::new();
    for member in &group.members {
        let ProxyMemberRef::Node { name, record_id } = member else {
            continue;
        };
        if duplicates.contains(name) {
            continue;
        }
        let Some(record) = view.records.get(record_id) else {
            continue;
        };
        if matches!(
            record.proxy_type,
            ProxyType::Direct
                | ProxyType::Reject
                | ProxyType::RejectDrop
                | ProxyType::Compatible
                | ProxyType::Pass
                | ProxyType::PassRule
                | ProxyType::Dns
        ) {
            continue;
        }
        let provider = match &record.source {
            ProxyNodeSource::Core { .. } => None,
            ProxyNodeSource::Provider { provider_name, .. } => Some(provider_name.clone()),
        };
        let node = Node {
            name: name.clone(),
            provider,
        };
        if name == selected {
            current = Some(node);
        } else {
            others.push(node);
        }
    }
    Some(Members {
        current: current?,
        others,
    })
}

async fn probe_url(mihomo: &Mihomo, node: &Node, url: &str) -> Option<u32> {
    let request = async {
        match &node.provider {
            None => mihomo.delay_proxy_by_name(&node.name, url, PROBE_MS).await,
            Some(provider) => {
                mihomo
                    .healthcheck_node_in_provider(provider, &node.name, url, PROBE_MS)
                    .await
            }
        }
    };
    timeout(Duration::from_secs(4), request)
        .await
        .ok()?
        .ok()
        .map(|r| r.delay)
        .filter(|ms| *ms > 0 && *ms <= PROBE_MS)
}

async fn probe(mihomo: &Mihomo, node: &Node, urls: [&str; 2]) -> Probe {
    let (primary, secondary) = tokio::join!(probe_url(mihomo, node, urls[0]), probe_url(mihomo, node, urls[1]));
    Probe { primary, secondary }
}

#[derive(Default)]
struct Monitor {
    history: HashMap<Node, Quality>,
    cursor: usize,
}

struct Choice {
    node: Node,
    reason: SwitchReason,
    previous: ProbeEvidence,
    selected: ProbeEvidence,
}

fn evidence(initial: Probe, confirm: Probe, quality: &Quality, now: Instant) -> ProbeEvidence {
    ProbeEvidence {
        initial_ms: initial.rtt(),
        confirm_ms: confirm.rtt(),
        failure_rate: quality.failure_rate(now),
    }
}

impl Monitor {
    async fn choose(
        &mut self,
        mihomo: &Mihomo,
        members: &Members,
        urls: [&str; 2],
        baseline: Probe,
        strategy: LineStrategy,
    ) -> Option<Choice> {
        let Members { current, others } = members;
        if others.is_empty() {
            return None;
        }
        let known: HashSet<_> = others.iter().chain([current]).collect();
        self.history.retain(|n, _| known.contains(n));
        let now = Instant::now();
        let outage = baseline.rtt().is_none();
        let available: Vec<_> = others
            .iter()
            .filter(|node| outage || !self.history.get(*node).is_some_and(|h| h.cooling(now)))
            .collect();
        if available.is_empty() {
            return None;
        }
        let count = available.len().min(ROUND_SIZE - 1);
        let batch: Vec<_> = (0..count)
            .map(|i| available[(self.cursor + i) % available.len()])
            .collect();
        self.cursor = (self.cursor + count) % available.len();
        let measurements = join_all(batch.iter().map(|node| probe(mihomo, node, urls))).await;
        let now = Instant::now();
        let mut best = None;
        for (node, sample) in batch.into_iter().zip(measurements) {
            let quality = self.history.entry(node.clone()).or_default();
            quality.observe(now, sample);
            if !outage && !quality.eligible() {
                continue;
            }
            if let Some(score) = quality.score(now, strategy) {
                let rank = (!quality.eligible(), score);
                if best.as_ref().is_none_or(|(_, _, prev)| rank < *prev) {
                    best = Some((node, sample, rank));
                }
            }
        }
        let (node, first, (_, score)) = best?;
        if self
            .history
            .get(current)?
            .score(now, strategy)
            .is_some_and(|old| !worthwhile(old, score))
        {
            return None;
        }
        let (a, b) = tokio::join!(probe(mihomo, current, urls), probe(mihomo, node, urls));
        let now = Instant::now();
        self.history.get_mut(current)?.observe(now, a);
        self.history.get_mut(node)?.observe(now, b);
        let current_q = self.history.get(current)?;
        let next_q = self.history.get(node)?;
        let reason = match (baseline.cost(), a.cost(), b.cost()) {
            (None, None, Some(_)) => SwitchReason::Failover,
            (Some(_), Some(a), Some(b))
                if next_q.eligible()
                    && worthwhile(a, b)
                    && worthwhile(current_q.score(now, strategy)?, next_q.score(now, strategy)?) =>
            {
                SwitchReason::Improvement
            }
            _ => return None,
        };
        Some(Choice {
            node: node.clone(),
            reason,
            previous: evidence(baseline, a, current_q, now),
            selected: evidence(first, b, next_q, now),
        })
    }
}

async fn read_members(group: &str) -> Option<Members> {
    let view = timeout(Duration::from_secs(3), get_proxy_view()).await.ok()?.ok()?;
    members(&view, group)
}

async fn apply(expected: &Target, previous: &Node, choice: Choice) -> bool {
    let next = &choice.node;
    // Profile switches, edits and core reloads may complete while probes are running.
    let Ok(_profile) = PROFILE_WRITE_LOCK.try_lock() else {
        return false;
    };
    let Ok(write) = Config::try_lock_config_write() else {
        return false;
    };
    let manager = CoreManager::global();
    let Ok(_update) = manager.claim_config_update(&write) else {
        return false;
    };
    let Ok(_lifecycle) = manager.lifecycle_lock.try_lock() else {
        return false;
    };
    if Handle::global().is_exiting() || !target().await.is_some_and(|live| expected.same_round(&live)) {
        return false;
    }
    let Some(live) = read_members(&expected.group).await else {
        return false;
    };
    let name = expected
        .profiles
        .get_item(&expected.uid)
        .ok()
        .and_then(|p| p.name.as_ref())
        .map(ToString::to_string);
    let event = choice.event(&expected.uid, name, &expected.group, previous);
    if !select_and_record(Handle::mihomo(), &live, previous, next, event).await {
        return false;
    }
    let _ = record_selected_node(&expected.group, &next.name).await;
    announce(Refresh::Proxies);
    let _ = sync_tray_proxy_selection().await;
    true
}

impl Choice {
    fn event(&self, profile: &str, profile_name: Option<String>, group: &str, previous: &Node) -> SwitchEvent {
        SwitchEvent {
            profile: profile.to_owned(),
            profile_name,
            group: group.to_owned(),
            from: previous.name.clone(),
            to: self.node.name.clone(),
            reason: self.reason,
            previous: self.previous,
            selected: self.selected,
        }
    }
}

async fn select_and_record(mihomo: &Mihomo, live: &Members, previous: &Node, next: &Node, event: SwitchEvent) -> bool {
    if live.current != *previous || !live.others.contains(next) {
        return false;
    }
    if !matches!(
        timeout(
            Duration::from_secs(2),
            mihomo.select_node_for_group(&event.group, &next.name)
        )
        .await,
        Ok(Ok(_))
    ) {
        return false;
    }
    record_switch(event).await;
    true
}

struct Health {
    quality: Option<LineQuality>,
    target: Target,
    members: Members,
    sample: Probe,
    at: Instant,
    interval: Duration,
    urgent: bool,
}

impl Health {
    fn fresh_for(&self, target: &Target, now: Instant) -> bool {
        now.duration_since(self.at) < Duration::from_secs(12) && self.target.same_round(target)
    }
}

#[derive(serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RelayMonitorStatus {
    strategy: LineStrategy,
    quality: Option<LineQuality>,
    survey_seconds: Option<u32>,
    profile_uid: Option<String>,
    group: Option<String>,
    stage: RelayMonitorStage,
    node: Option<String>,
}

#[derive(serde::Serialize, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum RelayMonitorStage {
    Idle,
    Waiting,
    Monitoring,
}

static HEALTH: std::sync::Mutex<Option<Arc<Health>>> = std::sync::Mutex::new(None);

#[tauri::command]
#[specta::specta]
pub async fn get_relay_monitor_status() -> RelayMonitorStatus {
    let profiles = Config::profiles().await.data_arc();
    let uid = profiles.current.as_ref();
    let group = uid
        .and_then(|uid| profiles.get_item(uid).ok()?.smart_group.as_ref())
        .filter(|group| !group.is_empty())
        .map(ToString::to_string);
    let active = target().await;
    let seen = HEALTH.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let live = seen.as_ref().filter(|row| {
        active.as_ref().is_some_and(|t| row.fresh_for(t, Instant::now()))
            && group.as_ref() == Some(&row.target.group)
            && uid.map(|v| v.as_str()) == Some(row.target.uid.as_str())
    });
    let stage = if group.is_none() {
        RelayMonitorStage::Idle
    } else if live.is_some() {
        RelayMonitorStage::Monitoring
    } else {
        RelayMonitorStage::Waiting
    };
    RelayMonitorStatus {
        strategy: Config::verge().await.data_arc().relay_strategy.unwrap_or_default(),
        quality: live.and_then(|h| h.quality),
        survey_seconds: live.map(|h| h.interval.as_secs() as u32),
        profile_uid: uid.map(ToString::to_string),
        group,
        stage,
        node: live.map(|h| h.members.current.name.clone()),
    }
}

async fn active_probe() -> Option<(Target, Members, Probe)> {
    let t = target().await?;
    let m = read_members(&t.group).await?;
    let sample = probe(Handle::mihomo(), &m.current, [PRIMARY, SECONDARY]).await;
    target()
        .await
        .is_some_and(|live| t.same_round(&live))
        .then_some((t, m, sample))
}

async fn health_loop(
    tx: watch::Sender<Option<Arc<Health>>>,
    gap: Duration,
    sample_current: impl AsyncFn() -> Option<(Target, Members, Probe)>,
) {
    let mut tick = interval(gap);
    tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut previous: Option<Arc<Health>> = None;
    let mut cadence = Cadence::default();
    let mut quality = Quality::default();
    loop {
        tick.tick().await;
        if Handle::global().is_exiting() {
            break;
        }
        let reading = sample_current().await.map(|(t, m, sample)| {
            let same_node = previous
                .as_ref()
                .is_some_and(|old| old.target.same_route(&t) && old.members.current == m.current);
            if !same_node {
                cadence = Cadence::default();
                quality = Quality::default();
            }
            let at = Instant::now();
            let (gap, urgent) = cadence.observe(at, sample.primary);
            let repeat_partial_failure = same_node
                && sample.primary.is_none()
                && sample.secondary.is_some()
                && previous.as_ref().is_some_and(|old| old.sample.primary.is_none());
            quality.observe(at, sample);
            // Only reduce routine candidate surveys. Keep live checks and urgent failover.
            let gap = if t.strategy == LineStrategy::Economy && !urgent && sample.secondary.is_some() {
                gap * 2
            } else {
                gap
            };
            Arc::new(Health {
                quality: quality.snapshot(at, t.strategy),
                target: t,
                members: m,
                sample,
                at,
                interval: gap,
                urgent: urgent && !repeat_partial_failure,
            })
        });
        *HEALTH.lock().unwrap_or_else(|e| e.into_inner()) = reading.clone();
        previous = reading.clone();
        if tx.send(reading).is_err() {
            break;
        }
    }
}

async fn compare(state: &mut Monitor, health: &Health) {
    if let Some(choice) = state
        .choose(
            Handle::mihomo(),
            &health.members,
            [PRIMARY, SECONDARY],
            health.sample,
            health.target.strategy,
        )
        .await
    {
        apply(&health.target, &health.members.current, choice).await;
    }
}

async fn surveys(mut rx: watch::Receiver<Option<Arc<Health>>>, compare: impl AsyncFnMut(&mut Monitor, &Health)) {
    let mut compare = compare;
    let mut previous: Option<Arc<Health>> = None;
    let mut last_survey: Option<Instant> = None;
    let mut state = Monitor::default();
    loop {
        let current = rx.borrow_and_update().clone();
        let Some(health) = current else {
            previous = None;
            last_survey = None;
            state = Monitor::default();
            if rx.changed().await.is_err() {
                return;
            }
            continue;
        };
        let same_route = previous
            .as_ref()
            .is_some_and(|old| old.target.same_route(&health.target));
        let same_node = same_route
            && previous
                .as_ref()
                .is_some_and(|old| old.members.current == health.members.current);
        let fresh = previous.as_ref().is_none_or(|old| !Arc::ptr_eq(old, &health));
        if !same_route {
            state = Monitor::default();
        }
        if !same_node {
            last_survey = None;
        }
        if fresh {
            // A comparison can finish after a concurrent health probe was started. Its later
            // confirmation takes precedence over an earlier health sample for the same node.
            state
                .history
                .entry(health.members.current.clone())
                .or_default()
                .observe(health.at, health.sample);
        }
        previous = Some(Arc::clone(&health));
        let due = last_survey.map_or(health.at, |last| last + health.interval);
        if health.at.elapsed() < Duration::from_secs(8) && (Instant::now() >= due || (health.urgent && fresh)) {
            last_survey = Some(Instant::now());
            compare(&mut state, &health).await;
            continue;
        }
        if health.at.elapsed() >= Duration::from_secs(8) {
            if rx.changed().await.is_err() {
                return;
            }
        } else {
            tokio::select! {
                result=rx.changed()=>if result.is_err(){return;},
                ()=sleep_until(due.into())=>{}
            }
        }
    }
}

pub(crate) async fn monitor() {
    let (tx, rx) = watch::channel(None);
    tokio::join!(
        health_loop(tx, Duration::from_secs(4), active_probe),
        surveys(rx, compare)
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::proxy_view::{ProxyViewBuilder, ProxyViewInput};
    use serde_json::json;

    #[tokio::test]
    async fn slow_standby_checks_do_not_delay_current_health_probes() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        let checking = AtomicBool::new(false);
        let active_checks = AtomicUsize::new(0);
        let observed = tokio::sync::Notify::new();
        let profiles = Arc::new(Box::default());
        let runtime = Arc::new(Box::default());
        let read = async || {
            if checking.load(Ordering::SeqCst) && active_checks.fetch_add(1, Ordering::SeqCst) >= 2 {
                observed.notify_one();
            }
            Some((
                Target {
                    uid: "test".into(),
                    group: "test".into(),
                    profiles: Arc::clone(&profiles),
                    runtime: Arc::clone(&runtime),
                    core_generation: 1,
                    strategy: LineStrategy::Balanced,
                },
                Members {
                    current: Node {
                        name: "A".into(),
                        provider: None,
                    },
                    others: vec![],
                },
                Probe {
                    primary: Some(100),
                    secondary: Some(110),
                },
            ))
        };
        let slow = async |_: &mut Monitor, _: &Health| {
            checking.store(true, Ordering::SeqCst);
            std::future::pending::<()>().await;
        };
        let (tx, rx) = watch::channel(None);
        tokio::select! {
            ()=health_loop(tx,Duration::from_millis(15),read)=>panic!("health loop exited"),
            ()=surveys(rx,slow)=>panic!("survey loop exited"),
            result=timeout(Duration::from_secs(3),observed.notified())=>assert!(result.is_ok()),
        }
    }

    #[tokio::test]
    #[ignore = "run verification/smart_group.py with the packaged core and release test binary"]
    async fn switch_isolated_mihomo() {
        use tauri_plugin_mihomo::{MihomoContext, models::Protocol};
        let port: u16 = std::env::var("POLICYDESK_TEST_API_PORT").unwrap().parse().unwrap();
        let secret = std::env::var("POLICYDESK_TEST_API_SECRET").unwrap();
        let group = "SmartFixture";
        let client = MihomoContext::build_client(&Protocol::Http, None).unwrap();
        let core = Mihomo::new(MihomoContext::new(
            Protocol::Http,
            Some("127.0.0.1".into()),
            Some(port),
            Some(secret),
            None,
            Duration::from_secs(3),
            client,
        ));
        let read = || async {
            members(
                &ProxyViewBuilder::build(ProxyViewInput {
                    proxies: core.get_proxies().await.unwrap(),
                    providers: Some(core.get_proxy_providers().await.unwrap()),
                    runtime_group_order: vec![group.to_owned()],
                    group_scopes: Default::default(),
                }),
                group,
            )
            .unwrap()
        };
        let before = read().await;
        let urls = ["http://127.0.0.1/health-a", "http://127.0.0.1/health-b"];
        let baseline = probe(&core, &before.current, urls).await;
        let mut state = Monitor::default();
        if std::env::var("POLICYDESK_TEST_COOLING").as_deref() == Ok("1") {
            for node in &before.others {
                let quality = state.history.entry(node.clone()).or_default();
                let now = Instant::now();
                for sec in [5, 3, 1] {
                    quality.observe(now - Duration::from_secs(sec), Probe::default());
                }
                assert!(quality.cooling(now));
            }
        }
        state
            .history
            .entry(before.current.clone())
            .or_default()
            .observe(Instant::now(), baseline);
        let choice = state
            .choose(&core, &before, urls, baseline, LineStrategy::Balanced)
            .await;
        if std::env::var("POLICYDESK_TEST_EXPECT").unwrap() == "unchanged" {
            assert!(choice.is_none());
            assert_eq!(read().await.current, before.current);
            return;
        }
        let choice = choice.unwrap();
        let live = read().await;
        assert!(std::env::var_os("RELAYPILOT_TEST_SWITCH_HISTORY_FILE").is_some());
        let fixture_event = choice.event("fixture", Some("Isolated fixture".into()), group, &before.current);
        let mut failed_event = fixture_event.clone();
        failed_event.group = "MissingFixture".into();
        assert!(!select_and_record(&core, &live, &before.current, &choice.node, failed_event).await);
        assert!(select_and_record(&core, &live, &before.current, &choice.node, fixture_event).await);
        assert_eq!(read().await.current, choice.node);
        assert!(choice.selected.initial_ms.is_some() && choice.selected.confirm_ms.is_some());
        if baseline.rtt().is_none() {
            assert!(matches!(choice.reason, SwitchReason::Failover));
            assert_eq!(choice.previous.confirm_ms, None);
        } else {
            assert!(matches!(choice.reason, SwitchReason::Improvement));
        }
        assert_eq!(
            core.get_proxy_by_name("ManualFixture").await.unwrap().now.as_deref(),
            Some("A")
        );
    }

    #[test]
    fn rejects_old_probes_when_profiles_reload_or_core_restarts() {
        let make = || Target {
            uid: "profile".to_owned(),
            group: "group".to_owned(),
            profiles: Arc::new(Box::default()),
            runtime: Arc::new(Box::default()),
            core_generation: 3,
            strategy: LineStrategy::Balanced,
        };
        let before = make();
        let mut after = make();
        assert!(!before.same_route(&after));
        after.runtime = Arc::clone(&before.runtime);
        assert!(before.same_route(&after));
        assert!(!before.same_round(&after));
        after.profiles = Arc::clone(&before.profiles);
        assert!(before.same_round(&after));
        after.strategy = LineStrategy::Stable;
        assert!(!before.same_round(&after));
        after.strategy = LineStrategy::Balanced;
        after.core_generation += 2;
        assert!(!before.same_round(&after));
    }

    #[test]
    fn excludes_manual_routes_automatic_groups_and_ambiguous_names() {
        let proxies = serde_json::from_value(json!({ "proxies": {
            "mixed": {"type": "Selector", "now": "A", "all": ["A","B","X","X","auto","DIRECT"]},
            "auto": {"type": "URLTest", "now": "A", "all": ["A","B"]},
            "manual-direct": {"type": "Selector", "now": "DIRECT", "all": ["DIRECT","A","B"]},
            "A": {"type": "Vless"}, "B": {"type": "Trojan"}, "X": {"type": "Trojan"}, "DIRECT": {"type": "Direct"}
        }}))
        .unwrap();
        let view = ProxyViewBuilder::build(ProxyViewInput {
            proxies,
            runtime_group_order: vec![],
            group_scopes: Default::default(),
            providers: None,
        });
        let chosen = members(&view, "mixed").unwrap();
        assert_eq!(chosen.current.name, "A");
        assert_eq!(chosen.others.iter().map(|n| &n.name).collect::<Vec<_>>(), ["B"]);
        assert!(members(&view, "manual-direct").is_none());
        assert!(members(&view, "auto").is_none());
        assert!(members(&view, "GLOBAL").is_none());
    }
}
