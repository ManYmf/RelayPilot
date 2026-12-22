mod quality;

use crate::cmd::switch_history::{ProbeEvidence, SwitchEvent, SwitchReason, record_switch};
use crate::network::control::LineStrategy;
use crate::{
    cmd::{CmdResult, WithErrorCode as _, get_proxy_view, sync_tray_proxy_selection},
    config::{
        Config, IProfiles, MAX_RELAY_GROUPS, RelayGroupPolicy,
        profiles::{
            NODE_SELECTION_LOCK, PROFILE_WRITE_LOCK, record_selected_node, restoring_selected_node,
            save_relay_group_policy,
        },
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
use clash_verge_logging::{Type, logging};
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
    slot: usize,
    profiles: SharedDraft<IProfiles>,
    runtime: SharedDraft<IRuntime>,
    core_generation: Option<u64>,
    strategy: LineStrategy,
    policy: Option<RelayGroupPolicy>,
}

impl Target {
    fn locked(&self) -> bool {
        self.policy.is_some_and(|policy| policy.locked || !policy.valid())
    }

    fn same_route(&self, other: &Self) -> bool {
        self.uid == other.uid
            && self.group == other.group
            && self.strategy == other.strategy
            && self.policy == other.policy
            && self.core_generation == other.core_generation
            && Arc::ptr_eq(&self.runtime, &other.runtime)
    }

    fn same_round(&self, other: &Self) -> bool {
        self.same_route(other) && Arc::ptr_eq(&self.profiles, &other.profiles)
    }
}

struct Plan {
    profile_uid: Option<String>,
    default_group: Option<String>,
    strategy: LineStrategy,
    targets: Vec<Target>,
}

impl Plan {
    fn build(
        profiles: SharedDraft<IProfiles>,
        runtime: SharedDraft<IRuntime>,
        strategy: LineStrategy,
        core_generation: Option<u64>,
    ) -> Self {
        let uid = profiles.current.as_deref();
        let current = uid.and_then(|uid| profiles.get_item(uid).ok());
        let default_group = current
            .and_then(|profile| profile.smart_group.as_deref())
            .filter(|group| !group.is_empty() && *group != "GLOBAL");
        let policies = current.and_then(|profile| profile.relay_groups.as_ref());
        let extra = policies
            .into_iter()
            .flat_map(|groups| groups.keys().map(String::as_str))
            .filter(|group| !group.trim().is_empty() && *group != "GLOBAL" && Some(*group) != default_group)
            .take(MAX_RELAY_GROUPS);
        let targets = default_group
            .into_iter()
            .chain(extra)
            .enumerate()
            .map(|(slot, group)| {
                let policy = policies.and_then(|groups| groups.get(group)).copied();
                Target {
                    uid: uid.unwrap_or_default().to_owned(),
                    group: group.to_owned(),
                    slot,
                    profiles: Arc::clone(&profiles),
                    runtime: Arc::clone(&runtime),
                    strategy: policy.and_then(|p| p.strategy).unwrap_or(strategy),
                    core_generation,
                    policy,
                }
            })
            .collect();
        Self {
            profile_uid: uid.map(str::to_owned),
            default_group: default_group.map(str::to_owned),
            strategy,
            targets,
        }
    }

    async fn current() -> Self {
        Self::build(
            Config::profiles().await.data_arc(),
            Config::runtime().await.data_arc(),
            Config::verge().await.data_arc().relay_strategy.unwrap_or_default(),
            CoreManager::global().current_core_readiness_generation(),
        )
    }

    fn contains(&self, expected: &Target) -> bool {
        self.targets.iter().any(|live| expected.same_round(live))
    }
}

#[tauri::command]
#[specta::specta]
pub async fn set_relay_group_policy(profile_uid: String, group: String, policy: Option<RelayGroupPolicy>) -> CmdResult {
    if policy.is_some() {
        let plan = Plan::current().await;
        if plan.profile_uid.as_deref() != Some(profile_uid.as_str()) {
            return Err("The active subscription changed".into());
        }
        if !plan.targets.iter().any(|target| target.group == group) {
            let view = timeout(Duration::from_secs(3), get_proxy_view())
                .await
                .map_err(|_| "Timed out checking the selected group")??;
            let eligible = selector_nodes(&view, &group)
                .is_some_and(|(current, others)| usize::from(current.is_some()) + others.len() >= 2);
            if !eligible {
                return Err("Choose a selector group with at least two distinct proxy nodes".into());
            }
        }
    }
    save_relay_group_policy(&profile_uid, &group, policy)
        .await
        .with_error_code("PROFILE_UPDATE_FAILED")?;
    announce(Refresh::Profiles);
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn select_relay_group_node(profile_uid: String, group: String, node: String) -> CmdResult {
    let _profile = PROFILE_WRITE_LOCK.lock().await;
    let _selection = NODE_SELECTION_LOCK.lock().await;
    // Ordinary selectors and smart groups share one profile-bound mutation. The core
    // validates membership, including DIRECT, nested and GLOBAL selections.
    if Handle::global().is_exiting()
        || Config::profiles().await.data_arc().current.as_deref() != Some(profile_uid.as_str())
        || CoreManager::global().current_core_readiness_generation().is_none()
    {
        return Err("The active subscription changed or the core is not ready".into());
    }
    Handle::mihomo()
        .select_node_for_group(&group, &node)
        .await
        .with_error_code("PROXY_SELECTION_FAILED")?;
    persist_selection(&group, &node).await;
    Ok(())
}

async fn persist_selection(group: &str, node: &str) {
    if let Err(error) = record_selected_node(group, node).await {
        logging!(
            warn,
            Type::Config,
            "Could not save the active group selection: {error:#}"
        );
    }
    announce(Refresh::Proxies);
}

struct Members {
    current: Node,
    others: Vec<Node>,
}

fn members(view: &ProxyViewV1, group_name: &str) -> Option<Members> {
    let (current, others) = selector_nodes(view, group_name)?;
    Some(Members {
        current: current?,
        others,
    })
}

fn selector_nodes(view: &ProxyViewV1, group_name: &str) -> Option<(Option<Node>, Vec<Node>)> {
    if group_name == "GLOBAL" {
        return None;
    }
    let group = view
        .groups
        .iter()
        .find(|g| g.name == group_name && g.proxy_type == ProxyType::Selector)?;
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
        if Some(name) == group.now.as_ref() {
            current = Some(node);
        } else {
            others.push(node);
        }
    }
    Some((current, others))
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
        candidate_limit: usize,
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
        let count = available.len().min(candidate_limit);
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
    let Ok(_selection) = NODE_SELECTION_LOCK.try_lock() else {
        return false;
    };
    if expected.locked()
        || restoring_selected_node(&expected.group)
        || Handle::global().is_exiting()
        || !Plan::current().await.contains(expected)
    {
        return false;
    }
    let Some(live) = read_members(&expected.group).await else {
        return false;
    };
    if !Plan::current().await.contains(expected) {
        return false;
    }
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
    persist_selection(&expected.group, &next.name).await;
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
    hold_until: Instant,
    candidate_limit: usize,
}

impl Health {
    fn fresh_for(&self, target: &Target, now: Instant) -> bool {
        now.duration_since(self.at) < Duration::from_secs(12) && self.target.same_round(target)
    }

    fn can_compare(&self, now: Instant) -> bool {
        !self.target.locked() && (self.sample.rtt().is_none() || now >= self.hold_until)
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
    groups: Vec<RelayGroupStatus>,
}

#[derive(serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RelayGroupStatus {
    group: String,
    policy: Option<RelayGroupPolicy>,
    node: Option<String>,
    quality: Option<LineQuality>,
    survey_seconds: Option<u32>,
    hold_remaining: u32,
    stage: RelayMonitorStage,
}

#[derive(Clone, Copy, serde::Serialize, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum RelayMonitorStage {
    Idle,
    Waiting,
    Monitoring,
}

type Readings = Vec<Arc<Health>>;
static HEALTH: std::sync::Mutex<Readings> = std::sync::Mutex::new(Vec::new());

#[tauri::command]
#[specta::specta]
pub async fn get_relay_monitor_status() -> RelayMonitorStatus {
    let plan = Plan::current().await;
    let seen = HEALTH.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let now = Instant::now();
    let groups: Vec<_> = plan
        .targets
        .iter()
        .map(|target| {
            let live = seen.iter().find(|row| row.fresh_for(target, now));
            let switching = live.filter(|_| !target.locked());
            RelayGroupStatus {
                group: target.group.clone(),
                policy: target.policy,
                node: live.map(|h| h.members.current.name.clone()),
                quality: live.and_then(|h| h.quality),
                survey_seconds: switching.map(|h| h.interval.as_secs() as u32),
                hold_remaining: switching.map_or(0, |h| h.hold_until.saturating_duration_since(now).as_secs() as u32),
                stage: if live.is_some() {
                    RelayMonitorStage::Monitoring
                } else {
                    RelayMonitorStage::Waiting
                },
            }
        })
        .collect();
    let default = groups.iter().find(|g| Some(&g.group) == plan.default_group.as_ref());
    RelayMonitorStatus {
        strategy: plan.strategy,
        quality: default.and_then(|g| g.quality),
        survey_seconds: default.and_then(|g| g.survey_seconds),
        profile_uid: plan.profile_uid,
        group: plan.default_group,
        stage: default.map_or(RelayMonitorStage::Idle, |g| g.stage),
        node: default.and_then(|g| g.node.clone()),
        groups,
    }
}

type Sample = (Target, Members, Probe);

async fn active_probes() -> Vec<Sample> {
    let plan = Plan::current().await;
    if !plan.targets.iter().any(|t| t.core_generation.is_some()) {
        return Vec::new();
    }
    let Ok(Ok(view)) = timeout(Duration::from_secs(3), get_proxy_view()).await else {
        return Vec::new();
    };
    let routes: Vec<_> = plan
        .targets
        .into_iter()
        .filter_map(|t| members(&view, &t.group).map(|m| (t, m)))
        .collect();
    let nodes: HashSet<_> = routes.iter().map(|(_, m)| m.current.clone()).collect();
    let readings: HashMap<_, _> = join_all(nodes.into_iter().map(|node| async move {
        let sample = probe(Handle::mihomo(), &node, [PRIMARY, SECONDARY]).await;
        (node, sample)
    }))
    .await
    .into_iter()
    .collect();
    let active = Plan::current().await;
    routes
        .into_iter()
        .filter(|(t, _)| active.contains(t))
        .filter_map(|(t, m)| readings.get(&m.current).copied().map(|sample| (t, m, sample)))
        .collect()
}

#[derive(Default)]
struct Tracker {
    previous: Option<Arc<Health>>,
    cadence: Cadence,
    quality: Quality,
}

impl Tracker {
    fn observe(&mut self, (t, m, sample): Sample, at: Instant, candidate_limit: usize) -> Arc<Health> {
        let same_node = self
            .previous
            .as_ref()
            .filter(|old| old.target.same_route(&t) && old.members.current == m.current);
        if same_node.is_none() {
            self.cadence = Cadence::default();
            self.quality = Quality::default();
        }
        let hold_until = same_node.map_or_else(
            || at + Duration::from_secs(t.policy.map_or(0, |p| u64::from(p.hold_seconds))),
            |old| old.hold_until,
        );
        let (gap, urgent) = self.cadence.observe(at, sample.primary);
        let repeat_partial_failure = sample.primary.is_none()
            && sample.secondary.is_some()
            && same_node.is_some_and(|old| old.sample.primary.is_none());
        self.quality.observe(at, sample);
        // Only reduce routine candidate surveys. Keep live checks and urgent failover.
        let gap = if t.strategy == LineStrategy::Economy && !urgent && sample.secondary.is_some() {
            gap * 2
        } else {
            gap
        };
        let health = Arc::new(Health {
            quality: self.quality.snapshot(at, t.strategy),
            target: t,
            members: m,
            sample,
            at,
            interval: gap,
            urgent: urgent && !repeat_partial_failure,
            hold_until,
            candidate_limit,
        });
        self.previous = Some(Arc::clone(&health));
        health
    }
}

async fn health_loop(tx: watch::Sender<Readings>, gap: Duration, sample_current: impl AsyncFn() -> Vec<Sample>) {
    let mut tick = interval(gap);
    tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut trackers = HashMap::<String, Tracker>::new();
    loop {
        tick.tick().await;
        if Handle::global().is_exiting() {
            break;
        }
        let samples = sample_current().await;
        // A selection in one group can invalidate an in-flight profile snapshot for all groups.
        trackers.retain(|_, tracker| {
            tracker
                .previous
                .as_ref()
                .is_some_and(|h| h.at.elapsed() < Duration::from_secs(12))
        });
        let active = samples.iter().filter(|(t, _, _)| !t.locked()).count();
        let candidate_limit = (ROUND_SIZE - 1) / active.max(1);
        let at = Instant::now();
        let readings: Readings = samples
            .into_iter()
            .map(|sample| {
                let tracker = trackers.entry(sample.0.group.clone()).or_default();
                tracker.observe(sample, at, candidate_limit)
            })
            .collect();
        *HEALTH.lock().unwrap_or_else(|e| e.into_inner()) = readings.clone();
        if tx.send(readings).is_err() {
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
            health.candidate_limit,
        )
        .await
    {
        apply(&health.target, &health.members.current, choice).await;
    }
}

async fn surveys(mut rx: watch::Receiver<Readings>, slot: usize, compare: impl AsyncFnMut(&mut Monitor, &Health)) {
    let mut compare = compare;
    let mut previous: Option<Arc<Health>> = None;
    let mut last_survey: Option<Instant> = None;
    let mut state = Monitor::default();
    loop {
        let current = rx.borrow_and_update().iter().find(|h| h.target.slot == slot).cloned();
        let Some(health) = current else {
            if previous
                .as_ref()
                .is_some_and(|h| h.at.elapsed() >= Duration::from_secs(12))
            {
                previous = None;
                last_survey = None;
                state = Monitor::default();
            }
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
        if !health.can_compare(Instant::now()) || health.at.elapsed() >= Duration::from_secs(8) {
            if rx.changed().await.is_err() {
                return;
            }
        } else if Instant::now() >= due || (health.urgent && fresh) {
            last_survey = Some(Instant::now());
            compare(&mut state, &health).await;
        } else {
            tokio::select! {
                result=rx.changed()=>if result.is_err(){return;},
                ()=sleep_until(due.into())=>{}
            }
        }
    }
}

pub(crate) async fn monitor() {
    let (tx, rx) = watch::channel(Vec::new());
    tokio::join!(
        health_loop(tx, Duration::from_secs(4), active_probes),
        join_all((0..=MAX_RELAY_GROUPS).map(|slot| surveys(rx.clone(), slot, compare)))
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::proxy_view::{ProxyViewBuilder, ProxyViewInput};
    use serde_json::json;

    #[test]
    fn default_and_independent_groups_resolve_once_per_subscription() {
        let mut profiles: IProfiles = serde_json::from_value(json!({
            "current":"a",
            "items":[
                {"uid":"a","smart_group":"Web","relay_groups":{
                    "Web":{"strategy":"stable","locked":false,"holdSeconds":30},
                    "Work":{"strategy":null,"locked":true,"holdSeconds":120}
                }},
                {"uid":"b","smart_group":"Web"},
                {"uid":"c"}
            ]
        }))
        .unwrap();
        let plan = |profiles: &IProfiles| {
            Plan::build(
                Arc::new(Box::new(profiles.clone())),
                Arc::new(Box::default()),
                LineStrategy::Economy,
                Some(1),
            )
        };
        let a = plan(&profiles);
        assert_eq!(a.targets.len(), 2);
        assert_eq!(a.targets[0].group, "Web");
        assert_eq!(a.targets[0].strategy, LineStrategy::Stable);
        assert_eq!(a.targets[1].strategy, LineStrategy::Economy);
        assert!(a.targets[1].locked());
        profiles.current = Some("b".into());
        let b = plan(&profiles);
        assert_eq!(b.targets.len(), 1);
        assert_eq!(b.targets[0].strategy, LineStrategy::Economy);
        assert!(b.targets[0].policy.is_none());
        profiles.current = Some("c".into());
        assert!(plan(&profiles).targets.is_empty());
    }

    #[test]
    fn hold_restarts_on_selection_and_only_outages_bypass_it_but_never_a_lock() {
        let profiles = Arc::new(Box::default());
        let runtime = Arc::new(Box::default());
        let sample = |name: &str, primary, secondary, locked| {
            (
                Target {
                    uid: "a".into(),
                    group: "Work".into(),
                    slot: 0,
                    profiles: Arc::clone(&profiles),
                    runtime: Arc::clone(&runtime),
                    core_generation: Some(1),
                    strategy: LineStrategy::Stable,
                    policy: Some(RelayGroupPolicy {
                        strategy: Some(LineStrategy::Stable),
                        hold_seconds: 120,
                        locked,
                    }),
                },
                Members {
                    current: Node {
                        name: name.into(),
                        provider: None,
                    },
                    others: vec![],
                },
                Probe { primary, secondary },
            )
        };
        let start = Instant::now();
        let at = |sec| start + Duration::from_secs(sec);
        let mut track = Tracker::default();
        let first = track.observe(sample("A", Some(100), Some(120), false), start, 3);
        assert!(!first.can_compare(at(119)));
        let partial = track.observe(sample("A", None, Some(120), false), at(115), 3);
        assert!(!partial.can_compare(at(119)));
        assert!(partial.can_compare(at(120)));
        let manual = track.observe(sample("B", Some(90), Some(95), false), at(120), 3);
        assert!(!manual.can_compare(at(121)));
        let outage = track.observe(sample("B", None, None, false), at(124), 3);
        assert!(outage.can_compare(at(124)));
        let locked = track.observe(sample("B", None, None, true), at(128), 3);
        assert!(!locked.can_compare(at(360)));
        assert!(!locked.target.same_round(&outage.target));
        assert!(locked.quality.is_some());
    }

    #[tokio::test]
    async fn slow_standby_checks_do_not_delay_health_probes_or_other_groups() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        let checking = AtomicBool::new(false);
        let other_group = AtomicBool::new(false);
        let active_checks = AtomicUsize::new(0);
        let observed = tokio::sync::Notify::new();
        let profiles = Arc::new(Box::default());
        let runtime = Arc::new(Box::default());
        let read = async || {
            if checking.load(Ordering::SeqCst)
                && other_group.load(Ordering::SeqCst)
                && active_checks.fetch_add(1, Ordering::SeqCst) >= 2
            {
                observed.notify_one();
            }
            (0..2)
                .map(|slot| {
                    (
                        Target {
                            uid: "test".into(),
                            group: format!("test-{slot}"),
                            slot,
                            profiles: Arc::clone(&profiles),
                            runtime: Arc::clone(&runtime),
                            core_generation: Some(1),
                            strategy: LineStrategy::Balanced,
                            policy: None,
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
                    )
                })
                .collect()
        };
        let slow = async |_: &mut Monitor, _: &Health| {
            checking.store(true, Ordering::SeqCst);
            std::future::pending::<()>().await;
        };
        let fast = async |_: &mut Monitor, health: &Health| {
            assert_eq!(health.target.group, "test-1");
            assert_eq!(health.candidate_limit, 3);
            other_group.store(true, Ordering::SeqCst);
        };
        let (tx, rx) = watch::channel(Vec::new());
        tokio::select! {
            ()=health_loop(tx,Duration::from_millis(15),read)=>panic!("health loop exited"),
            ()=surveys(rx.clone(),0,slow)=>panic!("survey loop exited"),
            ()=surveys(rx,1,fast)=>panic!("second survey loop exited"),
            result=timeout(Duration::from_secs(3),observed.notified())=>assert!(result.is_ok()),
        }
    }

    #[tokio::test]
    #[ignore = "Run via desktop/build/test-network-lab.ps1 with the isolated core"]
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
        let urls = if std::env::var("RELAYPILOT_LAB_ONLINE").as_deref() == Ok("1") {
            ["https://www.nju.edu.cn/", "https://www.baidu.com/"]
        } else {
            ["http://127.0.0.1/health-a", "http://127.0.0.1/health-b"]
        };
        let baseline = probe(&core, &before.current, urls).await;
        // Verify the actual policy gate with live observations before exercising failover.
        if let Ok(policy) = std::env::var("RELAYPILOT_TEST_POLICY") {
            let profiles: IProfiles = serde_json::from_value(json!({
                "current": "fixture",
                "items": [{"uid": "fixture", "smart_group": "ManualFixture", "relay_groups": {
                    "SmartFixture": {"strategy": "balanced", "locked": policy == "locked", "holdSeconds": 120}
                }}]
            }))
            .unwrap();
            let plan = Plan::build(
                Arc::new(Box::new(profiles)),
                Arc::new(Box::default()),
                LineStrategy::Stable,
                Some(1),
            );
            let target = plan.targets.into_iter().find(|t| t.group == group).unwrap();
            let now = Instant::now();
            let health = Tracker::default().observe((target, read().await, baseline), now, ROUND_SIZE - 1);
            assert_eq!(health.target.strategy, LineStrategy::Balanced);
            assert_eq!(health.sample.rtt().is_some(), policy == "hold");
            assert_eq!(health.can_compare(now), policy == "outage");
            if !health.can_compare(now) {
                assert_eq!(read().await.current, before.current);
                return;
            }
        }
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
            .choose(&core, &before, urls, baseline, LineStrategy::Balanced, ROUND_SIZE - 1)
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
            slot: 0,
            profiles: Arc::new(Box::default()),
            runtime: Arc::new(Box::default()),
            core_generation: Some(3),
            strategy: LineStrategy::Balanced,
            policy: None,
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
        after.core_generation = Some(5);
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
