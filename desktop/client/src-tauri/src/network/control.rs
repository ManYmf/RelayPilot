use crate::{
    campus,
    cmd::{
        CmdResult,
        proxy_owner::{RelayProxyOwner, get_relay_proxy_owner},
    },
    config::{Config, IVerge, ProfileTunScope},
    core::{CoreManager, manager::RunningMode, runstate::RUN_STATE},
    feat, mesh,
};
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, MutexGuard};

// A lightweight tray can recreate the webview. Consume the request after
// subscribing as well as on an event so opening the page survives a cold start.
static SCENES: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
pub(crate) fn request_scenes() {
    SCENES.store(true, std::sync::atomic::Ordering::Release);
}

#[tauri::command]
#[specta::specta]
pub fn take_scene_request() -> bool {
    SCENES.swap(false, std::sync::atomic::Ordering::AcqRel)
}

static ACTION: Mutex<()> = Mutex::const_new(());

pub(crate) fn try_reserve() -> CmdResult<MutexGuard<'static, ()>> {
    ACTION.try_lock().map_err(|_| "Network settings are busy".into())
}

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum LineStrategy {
    #[default]
    Balanced,
    Stable,
    Latency,
    Jitter,
    Economy,
    Custom {
        latency: u8,
        jitter: u8,
        failures: u8,
    },
}

impl LineStrategy {
    pub(crate) fn valid(self) -> bool {
        match self {
            Self::Custom {
                latency,
                jitter,
                failures,
            } => (1..=10).contains(&latency) && jitter <= 10 && (1..=10).contains(&failures),
            _ => true,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum MeshLink {
    Connected,
    Stopped,
    Conflict,
    Missing,
    Login,
    Busy,
    Unavailable,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum RoutingMode {
    Rule,
    Global,
    Direct,
}

impl RoutingMode {
    fn parse(value: &str) -> Option<Self> {
        match value.to_ascii_lowercase().as_str() {
            "rule" => Some(Self::Rule),
            "global" => Some(Self::Global),
            "direct" => Some(Self::Direct),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NetworkControls {
    profile: Option<String>,
    smart_group: bool,
    proxy: bool,
    owner: RelayProxyOwner,
    tun: bool,
    core_ready: bool,
    tun_ready: bool,
    mode: Option<RoutingMode>,
    strategy: LineStrategy,
    campus_auto: bool,
    campus_installed: bool,
    mesh: Option<MeshLink>,
    mesh_scope: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NetworkChange {
    proxy: Option<bool>,
    tun: Option<bool>,
    mode: Option<RoutingMode>,
    strategy: Option<LineStrategy>,
    campus_auto: Option<bool>,
    mesh: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum ChangeStatus {
    Applied,
    Busy,
    Outdated,
    Blocked,
    Restored,
    Review,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Step {
    Mode(RoutingMode),
    Strategy(LineStrategy),
    Proxy(bool),
    Tun(bool),
    Mesh(bool),
    Campus(bool),
}

pub(crate) const fn proxy_enabled(owner: RelayProxyOwner) -> Option<bool> {
    match owner {
        RelayProxyOwner::Merged => Some(true),
        RelayProxyOwner::Disabled => Some(false),
        RelayProxyOwner::Other | RelayProxyOwner::Unknown | RelayProxyOwner::Legacy => None,
    }
}

#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug)]
pub(crate) enum ConnectionSwitch {
    Proxy,
    Tun,
}

impl NetworkControls {
    #[cfg(any(windows, test))]
    fn toggle(&self, switch: ConnectionSwitch) -> Option<(NetworkChange, bool)> {
        let mut change = NetworkChange::default();
        let enabled = match switch {
            ConnectionSwitch::Proxy => {
                let requested = !proxy_enabled(self.owner)?;
                change.proxy = Some(requested);
                requested
            }
            ConnectionSwitch::Tun => {
                change.tun = Some(!self.tun);
                !self.tun
            }
        };
        Some((change, enabled))
    }

    fn reached(&self, after: &Self, change: NetworkChange) -> bool {
        self.profile == after.profile
            && self.mesh_scope == after.mesh_scope
            && (change.proxy != Some(true) || after.core_ready)
            && (change.tun != Some(true) || (after.core_ready && after.tun_ready))
            && after.plan(change).is_some_and(|steps| steps.is_empty())
    }

    fn plan(&self, change: NetworkChange) -> Option<Vec<(Step, Step)>> {
        let mut steps = Vec::new();
        if let Some(mode) = change.mode
            && Some(mode) != self.mode
        {
            if !self.core_ready || self.profile.is_none() {
                return None;
            }
            steps.push((Step::Mode(mode), Step::Mode(self.mode?)));
        }
        if let Some(tun) = change.tun
            && tun != self.tun
        {
            if tun && (!self.core_ready || !self.tun_ready || self.profile.is_none()) {
                return None;
            }
            steps.push((Step::Tun(tun), Step::Tun(self.tun)));
        }
        if let Some(strategy) = change.strategy
            && strategy != self.strategy
        {
            if !strategy.valid() {
                return None;
            }
            steps.push((Step::Strategy(strategy), Step::Strategy(self.strategy)));
        }
        if let Some(proxy) = change.proxy {
            let owned = proxy_enabled(self.owner)?;
            if self.proxy != proxy || owned != proxy {
                if proxy && (!self.core_ready || self.profile.is_none()) {
                    return None;
                }
                // Never re-enable a proxy that was already off in Windows.
                steps.push((Step::Proxy(proxy), Step::Proxy(owned)));
            }
        }
        if let Some(enabled) = change.mesh {
            self.mesh_scope.as_ref()?;
            let connected = match self.mesh? {
                MeshLink::Connected => true,
                MeshLink::Stopped => false,
                _ => return None,
            };
            if connected != enabled {
                steps.push((Step::Mesh(enabled), Step::Mesh(connected)));
            }
        }
        // Campus auto-launch is last. No rollback should try to terminate a user's VPN client.
        if let Some(auto) = change.campus_auto
            && self.campus_auto != auto
        {
            if auto && !self.campus_installed {
                return None;
            }
            steps.push((Step::Campus(auto), Step::Campus(self.campus_auto)));
        }
        Some(steps)
    }
}

async fn controls(include_mesh: bool) -> NetworkControls {
    let (owner, (link, mesh_scope)) = tokio::join!(get_relay_proxy_owner(), async {
        if include_mesh {
            let (state, scope) = mesh::scene_state().await;
            (Some(state), scope)
        } else {
            (None, None)
        }
    });
    let verge = Config::verge().await.data_arc();
    let mode = Config::clash().await.data_arc().get_mode();
    let profiles = Config::profiles().await.data_arc();
    let profile = profiles.current.as_deref().filter(|uid| !uid.is_empty());
    let state = RUN_STATE.state();
    let current = profile.and_then(|uid| profiles.get_item(uid).ok());
    NetworkControls {
        profile: current.and(profile).map(str::to_owned),
        smart_group: current.is_some_and(|p| {
            p.smart_group.as_ref().is_some_and(|g| !g.is_empty())
                || p.relay_groups.as_ref().is_some_and(|groups| !groups.is_empty())
        }),
        proxy: verge.enable_system_proxy.unwrap_or(false),
        owner,
        tun: verge.enable_tun_mode.unwrap_or(false),
        core_ready: !state.op_in_flight && !matches!(state.mode, RunningMode::NotRunning),
        tun_ready: state.tun_capable()
            && !state.op_in_flight
            && !profile.is_some_and(|uid| matches!(verge.tun_scope_for(uid), ProfileTunScope::Off)),
        mode: mode.as_deref().and_then(RoutingMode::parse),
        strategy: verge.relay_strategy.unwrap_or_default(),
        campus_auto: campus::enabled(),
        campus_installed: campus::installed(),
        mesh: link,
        mesh_scope,
    }
}

#[tauri::command]
#[specta::specta]
pub async fn get_network_controls(include_mesh: bool) -> NetworkControls {
    controls(include_mesh).await
}

async fn apply_tun(write: &MutexGuard<'_, ()>, enabled: bool) -> bool {
    let state = RUN_STATE.state();
    if state.op_in_flight {
        return false;
    }
    if matches!(state.mode, RunningMode::NotRunning) {
        // A normal TUN patch reloads the runtime and would start the stopped core.
        if enabled {
            return false;
        }
        let manager = CoreManager::global();
        let Ok(_update) = manager.claim_config_update(write) else {
            return false;
        };
        let _lifecycle = manager.lifecycle_lock.lock().await;
        return matches!(*manager.get_running_mode(), RunningMode::NotRunning)
            && Config::disable_tun_and_persist().await.is_ok();
    }
    if enabled && !state.tun_capable() {
        return false;
    }
    let patch = IVerge {
        enable_tun_mode: Some(enabled),
        ..IVerge::default()
    };
    if feat::apply_verge_patch_locked(write, &patch, false).await.is_err() {
        return false;
    }
    let runtime = Config::runtime().await.data_arc();
    let actual = runtime
        .config
        .as_ref()
        .and_then(|config| config.get("tun"))
        .and_then(|tun| tun.get("enable"))
        .and_then(serde_yaml_ng::Value::as_bool);
    actual == Some(enabled) && (!enabled || RUN_STATE.state().tun_capable())
}

async fn apply_step(
    write: &MutexGuard<'_, ()>,
    link: Option<&MutexGuard<'_, ()>>,
    scope: Option<&str>,
    step: Step,
    restoring: bool,
) -> bool {
    match step {
        Step::Mode(mode) => {
            let mut patch = serde_yaml_ng::Mapping::new();
            let Ok(value) = serde_yaml_ng::to_value(mode) else {
                return false;
            };
            patch.insert("mode".into(), value);
            feat::apply_clash_patch_locked(write, &patch).await.is_ok()
        }
        Step::Mesh(enabled) => {
            let Some(guard) = link else {
                return false;
            };
            let wanted = if enabled {
                MeshLink::Connected
            } else {
                MeshLink::Stopped
            };
            let (current, actual) = mesh::scene_state().await;
            if actual.as_deref() != scope || scope.is_none() {
                return false;
            }
            if current == wanted {
                return true;
            }
            if !matches!(current, MeshLink::Stopped | MeshLink::Connected) {
                return false;
            }
            if mesh::set_scene_link(guard, enabled).await.is_err() {
                return false;
            }
            for _ in 0..4 {
                let (state, actual) = mesh::scene_state().await;
                if actual.is_some() && actual.as_deref() != scope {
                    return false;
                }
                if state == wanted {
                    return true;
                }
                if !matches!(state, MeshLink::Unavailable | MeshLink::Stopped | MeshLink::Connected) {
                    return false;
                }
                tokio::time::sleep(std::time::Duration::from_millis(350)).await;
            }
            false
        }
        Step::Campus(auto) => campus::configure_automatic(auto).is_ok(),
        Step::Tun(enabled) => apply_tun(write, enabled).await,
        Step::Proxy(enabled) => {
            if proxy_enabled(get_relay_proxy_owner().await).is_none() {
                return false;
            }
            feat::apply_system_proxy_locked(write, enabled, restoring).await
                && proxy_enabled(get_relay_proxy_owner().await) == Some(enabled)
        }
        Step::Strategy(strategy) => {
            let patch = IVerge {
                relay_strategy: Some(strategy),
                ..IVerge::default()
            };
            feat::apply_verge_patch_locked(write, &patch, false).await.is_ok()
        }
    }
}

// A rejected write can still have changed OS or running Core state. Reconcile the
// attempted step too, and keep restoring earlier resources if one inverse fails.
async fn execute<F: Future<Output = bool>>(
    plan: &[(Step, Step)],
    mut apply: impl FnMut(Step, bool) -> F,
) -> ChangeStatus {
    for (index, (next, _)) in plan.iter().enumerate() {
        if !apply(*next, false).await {
            let mut restored = true;
            for (_, before) in plan[..=index].iter().rev() {
                restored &= apply(*before, true).await;
            }
            return if restored {
                ChangeStatus::Restored
            } else {
                ChangeStatus::Review
            };
        }
    }
    ChangeStatus::Applied
}

#[cfg(windows)]
pub(crate) async fn toggle_connection(switch: ConnectionSwitch) -> Result<bool, ChangeStatus> {
    let _reservation = try_reserve().map_err(|_| ChangeStatus::Busy)?;
    let before = controls(false).await;
    let (change, enabled) = before.toggle(switch).ok_or(ChangeStatus::Blocked)?;
    match apply_reserved(before, change).await {
        ChangeStatus::Applied => Ok(enabled),
        failure => Err(failure),
    }
}

#[tauri::command]
#[specta::specta]
pub async fn apply_network_change(expected: NetworkControls, change: NetworkChange) -> CmdResult<ChangeStatus> {
    let Ok(_reservation) = try_reserve() else {
        return Ok(ChangeStatus::Busy);
    };
    Ok(apply_reserved(expected, change).await)
}

async fn apply_reserved(expected: NetworkControls, change: NetworkChange) -> ChangeStatus {
    // Mesh already takes its operation lock before taking the config write lock.
    let link = if change.mesh.is_some() {
        let Ok(guard) = mesh::reserve_for_scene().await else {
            return ChangeStatus::Busy;
        };
        Some(guard)
    } else {
        None
    };
    let Ok(write) = Config::try_lock_config_write() else {
        return ChangeStatus::Busy;
    };
    let before = controls(expected.mesh.is_some()).await;
    if before != expected {
        return ChangeStatus::Outdated;
    }
    let Some(steps) = before.plan(change) else {
        return ChangeStatus::Blocked;
    };
    if change.tun.is_some() && RUN_STATE.state().op_in_flight {
        return ChangeStatus::Busy;
    }
    let mut result = execute(&steps, |step, restoring| {
        apply_step(&write, link.as_ref(), before.mesh_scope.as_deref(), step, restoring)
    })
    .await;
    // A later step or another OS proxy manager may have changed an earlier
    // result. Keep the recovery record unless the final state is verifiable.
    if matches!(result, ChangeStatus::Applied | ChangeStatus::Restored) {
        let after = controls(before.mesh.is_some()).await;
        if (result == ChangeStatus::Restored && after != before)
            || (result == ChangeStatus::Applied && !before.reached(&after, change))
        {
            result = ChangeStatus::Review;
        }
    }
    drop(write);
    drop(link);
    if change.tun.is_some() {
        feat::reconcile_tun_availability().await;
        if result == ChangeStatus::Applied
            && change.tun != Some(Config::verge().await.data_arc().enable_tun_mode.unwrap_or(false))
        {
            result = ChangeStatus::Review;
        }
    }
    if result == ChangeStatus::Applied && change.proxy == Some(false) && before.owner == RelayProxyOwner::Merged {
        feat::close_connections_after_disable().await;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> NetworkControls {
        NetworkControls {
            profile: Some("p".into()),
            smart_group: false,
            proxy: true,
            owner: RelayProxyOwner::Merged,
            tun: true,
            core_ready: true,
            tun_ready: true,
            mode: Some(RoutingMode::Rule),
            strategy: LineStrategy::Balanced,
            campus_auto: false,
            campus_installed: true,
            mesh: Some(MeshLink::Connected),
            mesh_scope: Some("scope".into()),
        }
    }

    #[test]
    fn native_toggles_use_observed_ownership_and_allow_stopped_disables() {
        let mut c = base();
        for owner in [
            RelayProxyOwner::Unknown,
            RelayProxyOwner::Other,
            RelayProxyOwner::Legacy,
        ] {
            c.owner = owner;
            assert!(c.toggle(ConnectionSwitch::Proxy).is_none());
            assert!(
                c.plan(NetworkChange {
                    proxy: Some(false),
                    ..Default::default()
                })
                .is_none()
            );
        }
        c.owner = RelayProxyOwner::Disabled;
        let (change, enabled) = c.toggle(ConnectionSwitch::Proxy).unwrap();
        assert!(enabled);
        assert_eq!(c.plan(change), Some(vec![(Step::Proxy(true), Step::Proxy(false))]));
        c.core_ready = false;
        c.tun_ready = false;
        c.profile = None;
        assert!(c.plan(change).is_none());
        c.owner = RelayProxyOwner::Merged;
        c.proxy = false;
        for switch in [ConnectionSwitch::Proxy, ConnectionSwitch::Tun] {
            let (change, enabled) = c.toggle(switch).unwrap();
            assert!(!enabled);
            assert_eq!(c.plan(change).unwrap().len(), 1);
        }
        c.tun = false;
        assert!(c.plan(c.toggle(ConnectionSwitch::Tun).unwrap().0).is_none());
    }

    #[test]
    fn plan_rejects_blocked_conditions() {
        let mut c = base();
        c.owner = RelayProxyOwner::Other;
        assert!(
            c.plan(NetworkChange {
                proxy: Some(true),
                ..Default::default()
            })
            .is_none()
        );
        let mut c = base();
        c.tun = false;
        c.tun_ready = false;
        assert!(
            c.plan(NetworkChange {
                tun: Some(true),
                ..Default::default()
            })
            .is_none()
        );
        for link in [MeshLink::Unavailable, MeshLink::Conflict] {
            let mut c = base();
            c.mesh = Some(link);
            assert!(
                c.plan(NetworkChange {
                    mesh: Some(true),
                    ..Default::default()
                })
                .is_none()
            );
        }
        let mut c = base();
        c.mesh = None;
        assert!(
            c.plan(NetworkChange {
                mesh: Some(true),
                ..Default::default()
            })
            .is_none()
        );
    }

    #[test]
    fn custom_preferences_have_stable_wire_and_disk_forms() {
        let strategy = LineStrategy::Custom {
            latency: 7,
            jitter: 0,
            failures: 2,
        };
        let wire = serde_json::json!({"custom":{"latency":7,"jitter":0,"failures":2}});
        assert_eq!(serde_json::to_value(strategy).unwrap(), wire);
        assert_eq!(serde_json::from_value::<LineStrategy>(wire).unwrap(), strategy);
        let settings = IVerge {
            relay_strategy: Some(strategy),
            ..IVerge::default()
        };
        let yaml = serde_yaml_ng::to_string(&settings).unwrap();
        let reloaded: IVerge = serde_yaml_ng::from_str(&yaml).unwrap();
        assert_eq!(reloaded.relay_strategy, Some(strategy));
        for (latency, jitter, failures) in [(0, 1, 1), (11, 0, 2), (1, 11, 1), (1, 3, 0), (1, 10, 11)] {
            assert!(
                base()
                    .plan(NetworkChange {
                        strategy: Some(LineStrategy::Custom {
                            latency,
                            jitter,
                            failures
                        }),
                        ..Default::default()
                    })
                    .is_none()
            );
        }
    }

    #[test]
    fn verification_refuses_external_takeovers_and_account_changes() {
        let a = base();
        let change = NetworkChange {
            proxy: Some(true),
            mesh: Some(true),
            ..Default::default()
        };
        assert!(a.reached(&a, change));
        assert!(!a.reached(
            &NetworkControls {
                mesh_scope: Some("other".into()),
                ..a.clone()
            },
            change
        ));
        assert!(!a.reached(
            &NetworkControls {
                owner: RelayProxyOwner::Other,
                ..a.clone()
            },
            change
        ));
        assert!(!a.reached(
            &NetworkControls {
                profile: None,
                ..a.clone()
            },
            change
        ));
        let mismatch = NetworkControls {
            owner: RelayProxyOwner::Disabled,
            ..a.clone()
        };
        assert_eq!(
            mismatch.plan(change),
            Some(vec![(Step::Proxy(true), Step::Proxy(false))])
        );
        assert!(!a.reached(&mismatch, change));
    }

    #[test]
    fn plan_omits_unchanged_steps() {
        let unchanged = NetworkChange {
            proxy: Some(true),
            tun: Some(true),
            mode: Some(RoutingMode::Rule),
            strategy: Some(LineStrategy::Balanced),
            campus_auto: Some(false),
            mesh: Some(true),
        };
        assert_eq!(base().plan(unchanged), Some(vec![]));
        assert_eq!(
            base().plan(NetworkChange {
                strategy: Some(LineStrategy::Stable),
                ..Default::default()
            }),
            Some(vec![(
                Step::Strategy(LineStrategy::Stable),
                Step::Strategy(LineStrategy::Balanced)
            )])
        );
    }

    #[tokio::test]
    async fn execute_rolls_back_in_reverse_and_keeps_restoring() {
        let plan = vec![
            (Step::Mode(RoutingMode::Global), Step::Mode(RoutingMode::Rule)),
            (
                Step::Strategy(LineStrategy::Stable),
                Step::Strategy(LineStrategy::Balanced),
            ),
            (Step::Proxy(true), Step::Proxy(false)),
        ];
        let mut calls = Vec::new();
        let result = execute(&plan, |step, _| {
            calls.push(step);
            std::future::ready(step != Step::Proxy(true) && step != Step::Strategy(LineStrategy::Balanced))
        })
        .await;
        assert_eq!(result, ChangeStatus::Review);
        assert_eq!(
            calls,
            vec![
                Step::Mode(RoutingMode::Global),
                Step::Strategy(LineStrategy::Stable),
                Step::Proxy(true),
                Step::Proxy(false),
                Step::Strategy(LineStrategy::Balanced),
                Step::Mode(RoutingMode::Rule),
            ]
        );
    }

    #[tokio::test]
    async fn failure_stops_later_steps_and_restores_the_attempted_step() {
        let plan = [
            (Step::Mode(RoutingMode::Global), Step::Mode(RoutingMode::Rule)),
            (Step::Proxy(true), Step::Proxy(false)),
            (Step::Campus(true), Step::Campus(false)),
        ];
        let mut calls = Vec::new();
        let result = execute(&plan, |step, _| {
            calls.push(step);
            std::future::ready(step != Step::Proxy(true))
        })
        .await;
        assert_eq!(result, ChangeStatus::Restored);
        assert_eq!(calls, [plan[0].0, plan[1].0, plan[1].1, plan[0].1]);
    }
}
