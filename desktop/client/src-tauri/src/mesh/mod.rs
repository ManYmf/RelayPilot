#[cfg(windows)]
mod admin;
mod client;
#[cfg(windows)]
mod exchange;
#[cfg(windows)]
mod provision;
#[cfg(windows)]
mod quick;
mod routes;
mod setup;
#[cfg(windows)]
pub use admin::admin_entry;

use crate::network::{self, Sample, coordination::RuntimeRoutes};
use crate::{
    cmd::{CmdResult, StringifyErr as _},
    config::Config,
    core::{CoreManager, handle::Handle, manager::RunningMode, runstate::RUN_STATE},
    utils::dirs,
};
use client::{MeshDevice, Status};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_yaml_ng::Mapping;
use std::{
    path::PathBuf,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{Mutex, Notify};

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Preferences {
    enabled: bool,
    #[serde(default)]
    scope: String,
    local_id: Option<String>,
    peer_id: Option<String>,
    username: String,
    #[serde(default)]
    credentials: Option<Credentials>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Credentials {
    key_id: String,
    peer_ip: String,
    host: String,
}

impl Preferences {
    // No account identifiers, paths, or key material are stored in a workspace.
    fn identity(&self) -> String {
        use sha2::{Digest as _, Sha256};
        if self.scope.is_empty() || self.peer_id.is_none() || self.local_id.is_none() {
            return String::new();
        }
        let binding = (
            &self.scope,
            &self.local_id,
            &self.peer_id,
            &self.username,
            self.credentials.as_ref().map(|c| &c.key_id),
        );
        let Ok(encoded) = serde_json::to_vec(&binding) else {
            return String::new();
        };
        use std::fmt::Write as _;
        Sha256::digest(encoded)
            .iter()
            .fold(String::with_capacity(64), |mut s, b| {
                let _ = write!(s, "{b:02x}");
                s
            })
    }

    fn path() -> anyhow::Result<PathBuf> {
        Ok(dirs::app_home_dir()?.join("mesh-pair.json"))
    }

    fn read() -> anyhow::Result<Self> {
        match std::fs::read(Self::path()?) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(e.into()),
        }
    }

    fn save(&self) -> anyhow::Result<()> {
        use std::io::Write as _;
        let file = Self::path()?;
        let temp = file.with_extension(format!("{}.tmp", nanoid::nanoid!()));
        let mut out = std::fs::File::create_new(&temp)?;
        let result = (|| -> anyhow::Result<()> {
            out.write_all(&serde_json::to_vec(self)?)?;
            out.sync_all()?;
            drop(out);
            std::fs::rename(&temp, file)?;
            Ok(())
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(temp);
        }
        if result.is_ok() {
            reset_display(Some(self.enabled));
        }
        result
    }

    fn paired<'a>(&self, status: &'a Status) -> Option<&'a MeshDevice> {
        if self.scope.is_empty()
            || self.scope != status.scope
            || status.state != "running"
            || self.local_id.as_ref()? != &status.local.as_ref()?.id
        {
            return None;
        }
        let id = self.peer_id.as_ref()?;
        let local = status.local.as_ref()?;
        let peer = status.peers.iter().find(|p| &p.id == id)?;
        if &local.id == id
            || status.peers.iter().filter(|p| &p.id == id).count() != 1
            || self.credentials.as_ref().is_some_and(|c| {
                !matches!(client::mesh_ip(&c.peer_ip), Some(std::net::IpAddr::V4(_)))
                    || !peer.ips.contains(&c.peer_ip)
                    || peer
                        .ips
                        .iter()
                        .filter(|ip| ip.parse::<std::net::Ipv4Addr>().is_ok())
                        .count()
                        != 1
            })
            || peer
                .ips
                .iter()
                .any(|ip| local.ips.contains(ip) || status.peers.iter().filter(|p| p.ips.contains(ip)).count() != 1)
        {
            return None;
        }
        Some(peer)
    }
}

#[derive(Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct MeshSnapshot {
    identity: String,
    state: String,
    local: Option<MeshDevice>,
    peers: Vec<MeshDevice>,
    exit_node: bool,
    enabled: bool,
    peer_id: Option<String>,
    username: String,
    tun: bool,
    campus: String,
    ssh_server: String,
    recovery: String,
    unattended: bool,
    paired_ssh: bool,
    local_user: String,
    managed: bool,
    needs_isolation: bool,
    diagnostics: Vec<String>,
    route: String,
    ip: Option<String>,
    exclusions: Vec<String>,
    updated_at: f64,
}

#[derive(Default)]
struct Runtime {
    targets: Vec<String>,
    pending: bool,
    error: Option<String>,
}

static OPERATION: Mutex<()> = Mutex::const_new(());
static RUNTIME: RwLock<Runtime> = RwLock::new(Runtime {
    targets: vec![],
    pending: false,
    error: None,
});
static WAKE: Notify = Notify::const_new();

struct Display {
    enabled: bool,
    generation: u64,
    snapshot: Option<Sample<MeshSnapshot>>,
}

static DISPLAY: RwLock<Display> = RwLock::new(Display {
    enabled: false,
    generation: 0,
    snapshot: None,
});

fn reset_display(enabled: Option<bool>) {
    let mut display = DISPLAY.write();
    if let Some(enabled) = enabled {
        display.enabled = enabled;
    }
    display.generation = display.generation.wrapping_add(1);
    display.snapshot = None;
}

pub(crate) fn overview() -> (bool, Option<network::MeshSummary>) {
    let display = DISPLAY.read();
    let status = display
        .snapshot
        .as_ref()
        .filter(|s| s.recent(network::OVERVIEW_TTL))
        .map(|s| network::MeshSummary {
            state: s.value.state.clone(),
            route: s.value.route.clone(),
            online: s.value.peers.iter().filter(|p| p.online).count() as u32,
            observed_at: s.value.updated_at,
        });
    (display.enabled, status)
}

// Only periodic monitoring and UI queries populate the display. Pairing may
// inspect provisional preferences that must never be presented as committed.
async fn sample_display(prefs: &Preferences) -> (MeshSnapshot, Vec<String>) {
    let generation = DISPLAY.read().generation;
    let started = Instant::now();
    let result = inspect(prefs).await;
    let mut display = DISPLAY.write();
    if display.generation == generation {
        display.enabled = prefs.enabled;
        display.snapshot = Some(Sample::new(started, result.0.clone()));
    }
    result
}

pub(crate) fn enhance(config: &mut Mapping) -> anyhow::Result<()> {
    let targets = RUNTIME.read().targets.clone();
    if targets.is_empty() {
        return Ok(());
    }
    routes::merge(config, &targets, routes::daemon_path().as_deref())
}

async fn inspect(prefs: &Preferences) -> (MeshSnapshot, Vec<String>) {
    let mut diagnostics = vec![];
    let status = client::status().await.unwrap_or_else(|message| {
        diagnostics.push(message);
        Status {
            state: "offline".into(),
            ..Default::default()
        }
    });
    if let Some(message) = &status.warning {
        diagnostics.push(message.clone());
    }
    let peer = prefs.paired(&status);
    let started = Instant::now();
    let result = routes::observe(status.local.as_ref(), peer).await;
    let observed = result.unwrap_or_else(|| {
        diagnostics.push("无法读取 Windows 网卡与路由，暂停远程连接。".into());
        routes::Observation {
            ssh: "unknown".into(),
            recovery: "unknown".into(),
            ..Default::default()
        }
    });
    let campus = network::record_campus(started, observed.campus);
    let configured = Config::verge().await.data_arc().enable_tun_mode.unwrap_or(false);
    let state = RUN_STATE.state();
    let tun =
        configured && state.tun_capable() && !state.op_in_flight && !matches!(state.mode, RunningMode::NotRunning);
    let RuntimeRoutes {
        fake_ranges: ranges,
        auto_route: auto,
        strict_route: strict,
        applied,
    } = RuntimeRoutes::from_config(Config::runtime().await.data_arc().config.as_ref());
    let plan = if status.exit_node {
        diagnostics.push("检测到 Tailscale 出口节点，请先取消出口节点，再启用双机互联。".into());
        routes::Plan::default()
    } else {
        peer.map(|p| routes::plan(p, &observed, &ranges)).unwrap_or_default()
    };
    if prefs.peer_id.is_some() && status.state == "running" && peer.is_none() {
        diagnostics.push("本机身份已变化或对端已离开网络，请核实设备后重新配对。".into());
    }
    if campus == network::CampusRoute::Conflict {
        diagnostics.push("aTrust 网卡已启动，但南大代表地址没有经它路由。请在官方客户端检查连接。".into());
    }
    if tun && strict {
        diagnostics.push("严格路由可能影响校园 DNS。远程连接使用已验证的虚拟 IP。".into());
    }
    if tun && prefs.enabled && !auto {
        diagnostics.push("TUN 已关闭自动路由，保留现有手动路由。".into());
    }
    if !plan.conflicts.is_empty() {
        diagnostics.push(format!(
            "地址与校园网、Fake-IP 或系统最佳路由冲突：{}",
            plan.conflicts.join("、")
        ));
    }
    if peer.is_some() && !observed.verified {
        diagnostics.push("无法将本机 Tailscale 地址与活动网卡匹配。".into());
    }
    if prefs.enabled && tun && routes::daemon_path().is_none() {
        diagnostics.push("未找到标准目录的 tailscaled.exe，未添加进程直连规则。".into());
    }
    let route = if prefs.peer_id.is_none() {
        "unpaired"
    } else if status.exit_node {
        "conflict"
    } else if plan.usable.is_some() {
        "ok"
    } else if !plan.conflicts.is_empty() {
        "conflict"
    } else {
        "unknown"
    };
    let runtime = RUNTIME.read();
    if let Some(error) = &runtime.error {
        diagnostics.push(error.clone());
    }
    let exclusions = runtime
        .targets
        .iter()
        .filter(|s| tun && applied.contains(s))
        .cloned()
        .collect();
    drop(runtime);
    let targets = if prefs.enabled { plan.targets } else { vec![] };
    let snapshot = MeshSnapshot {
        identity: prefs.identity(),
        state: status.state,
        local: status.local,
        peers: status.peers,
        exit_node: status.exit_node,
        enabled: prefs.enabled,
        peer_id: prefs.peer_id.clone(),
        username: prefs.username.clone(),
        tun,
        campus: campus.as_str().into(),
        ssh_server: observed.ssh,
        recovery: observed.recovery,
        unattended: status.unattended,
        paired_ssh: prefs.credentials.is_some(),
        local_user: setup::local_user(),
        managed: prefs.credentials.is_some() || setup::managed(),
        needs_isolation: status.needs_isolation,
        diagnostics,
        route: route.into(),
        ip: plan.usable,
        exclusions,
        updated_at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs_f64(),
    };
    (snapshot, targets)
}

// Every subscription rebuild also goes through enhance(). Never write managed exclusions
// into the user's Clash settings or use a stale snapshot to patch a new subscription.
async fn sync_targets(targets: Vec<String>) -> CmdResult {
    let write = Config::lock_config_write().await;
    {
        let mut state = RUNTIME.write();
        if targets == state.targets && !state.pending {
            return Ok(());
        }
        state.targets = targets;
        state.pending = true;
    }
    let active = Config::verge().await.data_arc().enable_tun_mode.unwrap_or(false)
        && !matches!(RUN_STATE.state().mode, RunningMode::NotRunning);
    if active {
        reset_display(None);
        let result = CoreManager::global().update_config_checked().await;
        if result.is_err() {
            let message = "已保存配对设置，TUN 规则暂未应用。请检查内核运行状态，后台将重试。";
            RUNTIME.write().error = Some(message.into());
            return Err(message.into());
        }
        Handle::refresh_clash();
    }
    drop(write);
    let mut state = RUNTIME.write();
    state.pending = false;
    state.error = None;
    drop(state);
    Ok(())
}

#[cfg(any(windows, test))]
fn validate_removal(
    id: crate::components::ExternalComponentId,
    prefs: &Preferences,
    managed: bool,
    current: &Runtime,
) -> CmdResult {
    if prefs.credentials.is_some() || managed {
        return Err("请先在虚拟内网页撤销本机 SSH 授权，再卸载相关组件。".into());
    }
    if id == crate::components::ExternalComponentId::Tailscale
        && (prefs.enabled || prefs.peer_id.is_some() || current.pending || !current.targets.is_empty())
    {
        return Err("请先在虚拟内网页取消设备选择并关闭路由协调，待规则恢复后再卸载 Tailscale。".into());
    }
    Ok(())
}

#[cfg(windows)]
pub(crate) async fn component_guard(
    id: crate::components::ExternalComponentId,
    action: crate::components::ComponentAction,
) -> CmdResult<tokio::sync::MutexGuard<'static, ()>> {
    use crate::components::ComponentAction;
    let guard = OPERATION.lock().await;
    if setup::busy() {
        return Err("请先完成正在进行的 SSH 配对或撤销操作。".into());
    }
    if action == ComponentAction::Uninstall {
        let prefs = Preferences::read().stringify_err()?;
        validate_removal(id, &prefs, setup::managed(), &RUNTIME.read())?;
    }
    reset_display(None);
    WAKE.notify_one();
    Ok(guard)
}

#[cfg(windows)]
pub(crate) async fn change_ssh(
    id: crate::components::ExternalComponentId,
    action: crate::components::ComponentAction,
) -> CmdResult<crate::components::ComponentOutcome> {
    let mut worker = admin::Worker::open().await.stringify_err()?;
    let reply = worker
        .request(admin::Request::Capability(id, action))
        .await
        .stringify_err()?;
    serde_json::from_value(reply).stringify_err()
}

pub(crate) async fn monitor() {
    loop {
        let enabled = {
            let _operation = OPERATION.lock().await;
            let prefs = Preferences::read().unwrap_or_default();
            if DISPLAY.read().enabled != prefs.enabled {
                reset_display(Some(prefs.enabled));
            }
            if Handle::global().is_exiting() || setup::busy() {
                true
            } else if prefs.enabled || RUNTIME.read().pending || !RUNTIME.read().targets.is_empty() {
                let targets = if prefs.enabled {
                    sample_display(&prefs).await.1
                } else {
                    vec![]
                };
                let _ = sync_targets(targets).await;
                true
            } else {
                false
            }
        };
        if enabled {
            tokio::select! {
                () = WAKE.notified() => {},
                () = tokio::time::sleep(Duration::from_secs(20)) => {},
            }
        } else {
            WAKE.notified().await;
        }
    }
}

pub(crate) async fn reserve_for_scene() -> CmdResult<tokio::sync::MutexGuard<'static, ()>> {
    let guard = tokio::time::timeout(Duration::from_secs(12), OPERATION.lock())
        .await
        .map_err(|_| "Mesh operation still running")?;
    if setup::busy() {
        return Err("SSH setup still running".into());
    }
    Ok(guard)
}

fn scene_link(status: Status) -> (crate::network::control::MeshLink, Option<String>) {
    use crate::network::control::MeshLink;
    // A stopped client may have lost its account information. Let the user
    // handle that in the device page rather than silently joining a new network.
    if status.exit_node || status.needs_isolation {
        return (MeshLink::Conflict, None);
    }
    match status.state.as_str() {
        "running" if !status.scope.is_empty() => (MeshLink::Connected, Some(status.scope)),
        "stopped" if !status.scope.is_empty() => (MeshLink::Stopped, Some(status.scope)),
        "missing" => (MeshLink::Missing, None),
        "login" => (MeshLink::Login, None),
        _ => (MeshLink::Unavailable, None),
    }
}

pub(crate) async fn scene_state() -> (crate::network::control::MeshLink, Option<String>) {
    use crate::network::control::MeshLink;
    if setup::busy() {
        return (MeshLink::Busy, None);
    }
    client::status()
        .await
        .map(scene_link)
        .unwrap_or((MeshLink::Unavailable, None))
}

pub(crate) async fn set_scene_link(_guard: &tokio::sync::MutexGuard<'_, ()>, enabled: bool) -> CmdResult {
    reset_display(None);
    let result = client::control(if enabled { "connect" } else { "disconnect" }, None).await;
    WAKE.notify_one();
    Ok(result?)
}

#[tauri::command]
#[specta::specta]
pub async fn mesh_snapshot(refresh: Option<bool>) -> CmdResult<MeshSnapshot> {
    let _operation = OPERATION.lock().await;
    if refresh != Some(true)
        && let Some(sample) = DISPLAY.read().snapshot.as_ref().filter(|s| {
            s.recent(network::DISPLAY_TTL)
                && network::recent_campus().is_none_or(|route| route.as_str() == s.value.campus)
        })
    {
        return Ok(sample.value.clone());
    }
    Ok(sample_display(&Preferences::read().stringify_err()?).await.0)
}

#[tauri::command]
#[specta::specta]
pub async fn mesh_configure(enabled: bool, peer_id: Option<String>, username: String) -> CmdResult {
    let _operation = OPERATION.lock().await;
    if setup::busy() || setup::managed() || Preferences::read().stringify_err()?.credentials.is_some() {
        return Err("请先完成配对或撤销本机的 SSH 授权。".into());
    }
    if !username.is_empty() && !client::valid_username(&username) {
        return Err("请填写有效的远端 SSH 用户名。".into());
    }
    if enabled && peer_id.is_none() {
        return Err("请先选择一台可信设备。".into());
    }
    let mut prefs = Preferences::read().stringify_err()?;
    if let Some(id) = &peer_id {
        if enabled || prefs.peer_id.as_ref() != Some(id) {
            let status = client::status().await?;
            if status.state != "running" || status.exit_node || !status.peers.iter().any(|p| &p.id == id) {
                return Err("请连接 Tailscale、停用出口节点并确认对端仍在设备列表中。".into());
            }
            if status.scope.is_empty() {
                return Err(status
                    .warning
                    .unwrap_or_else(|| "无法确认控制服务器和路由设置。".into())
                    .into());
            }
            prefs.scope = status.scope;
            prefs.local_id = Some(status.local.ok_or("无法验证本机设备身份。")?.id);
        }
    } else {
        prefs.local_id = None;
        prefs.scope.clear();
    }
    prefs.enabled = enabled;
    prefs.peer_id = peer_id;
    prefs.username = username;
    prefs.save().stringify_err()?;
    WAKE.notify_one();
    let targets = if enabled { inspect(&prefs).await.1 } else { vec![] };
    sync_targets(targets).await
}

#[tauri::command]
#[specta::specta]
pub async fn mesh_control(action: String, server: Option<String>) -> CmdResult {
    let _operation = OPERATION.lock().await;
    if setup::busy() {
        return Err("请先完成正在进行的 SSH 配置。".into());
    }
    reset_display(None);
    client::control(&action, server.as_deref()).await?;
    WAKE.notify_one();
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn mesh_setup(
    action: String,
    peer_id: Option<String>,
    user: Option<String>,
    recovery: Option<bool>,
    identity: Option<String>,
) -> CmdResult<setup::MeshSetupStatus> {
    Ok(setup::command(&action, peer_id, user, recovery.unwrap_or_default(), identity).await?)
}

async fn destination(id: &str) -> CmdResult<(String, Preferences)> {
    if setup::busy() {
        return Err("请先完成 SSH 配对。".into());
    }
    let prefs = Preferences::read().stringify_err()?;
    if prefs.peer_id.as_deref() != Some(id) {
        return Err("仅限已配对的可信设备。".into());
    }
    let (snap, _) = inspect(&prefs).await;
    if snap.route != "ok" || !snap.peers.iter().any(|p| p.id == id && p.online) {
        return Err("设备离线或路由未经核验，请刷新后重试。".into());
    }
    let ip = snap.ip.ok_or("未找到可用地址。")?;
    if prefs.credentials.as_ref().is_some_and(|c| c.peer_ip != ip) {
        return Err("对端虚拟 IPv4 已变化，需核对后重新配对。".into());
    }
    Ok((ip, prefs))
}

#[tauri::command]
#[specta::specta]
pub async fn mesh_launch(kind: String, peer_id: String) -> CmdResult {
    if !matches!(kind.as_str(), "ssh" | "sftp" | "code") {
        return Err("Unknown remote application.".into());
    }
    let _operation = OPERATION.lock().await;
    let (ip, prefs) = destination(&peer_id).await?;
    if !client::valid_username(&prefs.username) {
        return Err("请先保存远端 SSH 用户名。".into());
    }
    Ok(client::launch(&kind, &ip, &prefs.username, prefs.credentials, None, None).await?)
}

#[tauri::command]
#[specta::specta]
pub async fn open_remote_project(peer_id: String, identity: String, tool: String, folder: Option<String>) -> CmdResult {
    if !matches!(tool.as_str(), "ssh" | "sftp" | "code" | "rdp") || (tool != "code" && folder.is_some()) {
        return Err("Unknown workspace tool or unexpected argument.".into());
    }
    if let Some(path) = &folder {
        client::project_folder(path)?;
    }
    let _operation = OPERATION.lock().await;
    let (ip, prefs) = destination(&peer_id).await?;
    if identity.is_empty() || identity != prefs.identity() {
        return Err("The paired device or account changed. Confirm this workspace again.".into());
    }
    Ok(client::launch(&tool, &ip, &prefs.username, prefs.credentials, folder, None).await?)
}

#[tauri::command]
#[specta::specta]
pub async fn mesh_ping(peer_id: String) -> CmdResult<String> {
    let _operation = OPERATION.lock().await;
    let (ip, _) = destination(&peer_id).await?;
    Ok(client::ping(&ip).await?)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scene_link_requires_verified_account_and_no_isolation_conflict() {
        use crate::network::control::MeshLink;
        for (state, link) in [("running", MeshLink::Connected), ("stopped", MeshLink::Stopped)] {
            let sample = || Status {
                state: state.into(),
                ..Default::default()
            };
            assert_eq!(scene_link(sample()), (MeshLink::Unavailable, None));
            let valid = || Status {
                scope: "account".into(),
                ..sample()
            };
            assert_eq!(scene_link(valid()), (link, Some("account".into())));
            assert_eq!(
                scene_link(Status {
                    needs_isolation: true,
                    ..valid()
                }),
                (MeshLink::Conflict, None)
            );
            assert_eq!(
                scene_link(Status {
                    exit_node: true,
                    ..valid()
                }),
                (MeshLink::Conflict, None)
            );
        }
    }

    #[test]
    fn existing_pair_keeps_its_scope_and_credentials_after_upgrade() {
        let fixture = serde_json::json!({
            "enabled": true,
            "scope": "lab",
            "localId": "local",
            "peerId": "paired",
            "username": "user",
            "credentials": { "key_id": "managed-01", "peer_ip": "100.64.1.2", "host": "lab-pc" }
        });
        let pair: Preferences = serde_json::from_value(fixture.clone()).unwrap();
        assert_eq!(pair.identity().len(), 64);
        assert_eq!(serde_json::to_value(&pair).unwrap(), fixture);
        let old: Preferences =
            serde_json::from_str(r#"{"enabled":false,"localId":"host","peerId":"peer","username":"alice"}"#).unwrap();
        assert!(old.identity().is_empty());
        assert_eq!(old.peer_id.as_deref(), Some("peer"));
    }

    #[test]
    fn workspace_binding_follows_the_verified_pair() {
        let mut prefs = Preferences::default();
        assert!(prefs.identity().is_empty());
        prefs.scope = "test-scope".into();
        prefs.local_id = Some("local".into());
        prefs.peer_id = Some("remote".into());
        prefs.username = "worker".into();
        let id = prefs.identity();
        assert_eq!(id.len(), 64);
        assert!(!id.contains("worker"));
        prefs.enabled = true;
        assert_eq!(id, prefs.identity());
        prefs.username = "new-account".into();
        assert_ne!(id, prefs.identity());
        prefs.username = "worker".into();
        prefs.peer_id = Some("other-peer".into());
        assert_ne!(id, prefs.identity());
        prefs.peer_id = Some("remote".into());
        prefs.scope = "other-network".into();
        assert_ne!(id, prefs.identity());
    }
    #[test]
    fn uninstall_waits_for_pairing_and_runtime_route_cleanup() {
        use crate::components::ExternalComponentId::*;
        let mut prefs = Preferences::default();
        let mut current = Runtime::default();
        for id in [Tailscale, SshClient, SshServer] {
            assert!(validate_removal(id, &prefs, true, &current).is_err());
            assert!(validate_removal(id, &prefs, false, &current).is_ok());
        }
        prefs.peer_id = Some("peer".into());
        assert!(validate_removal(Tailscale, &prefs, false, &current).is_err());
        prefs.peer_id = None;
        current.pending = true;
        assert!(validate_removal(Tailscale, &prefs, false, &current).is_err());
        current.pending = false;
        current.targets.push("100.64.0.3/32".into());
        assert!(validate_removal(Tailscale, &prefs, false, &current).is_err());
        current.targets.clear();
        assert!(validate_removal(Tailscale, &prefs, false, &current).is_ok());
    }

    #[test]
    fn trust_is_bound_to_both_ids_not_hostname_or_ip() {
        let mut status = Status {
            scope: "test".into(),
            state: "running".into(),
            local: Some(MeshDevice {
                id: "here".into(),
                ..Default::default()
            }),
            peers: vec![MeshDevice {
                id: "there".into(),
                ..Default::default()
            }],
            ..Default::default()
        };
        let prefs = Preferences {
            enabled: true,
            scope: "test".into(),
            local_id: Some("here".into()),
            peer_id: Some("there".into()),
            ..Default::default()
        };
        assert!(prefs.paired(&status).is_some());
        status.scope = "other".into();
        assert!(prefs.paired(&status).is_none());
        status.scope = "test".into();
        status.peers[0].id = "replacement".into();
        assert!(prefs.paired(&status).is_none());
        status.peers[0].id = "there".into();
        status.peers[0].ips.push("100.64.4.4".into());
        status.peers.push(MeshDevice {
            id: "other".into(),
            ips: vec!["100.64.4.4".into()],
            ..Default::default()
        });
        assert!(prefs.paired(&status).is_none());
        status.peers.pop();
        let managed = Preferences {
            credentials: Some(Credentials {
                peer_ip: "100.64.4.4".into(),
                key_id: "test".into(),
                host: "host".into(),
            }),
            ..prefs.clone()
        };
        assert!(managed.paired(&status).is_some());
        status.peers[0].ips = vec!["100.64.4.5".into()];
        assert!(managed.paired(&status).is_none());
        assert!(prefs.paired(&status).is_some());
        status.peers[0].ips.push("100.64.4.4".into());
        assert!(managed.paired(&status).is_none());
        status.local = None;
        assert!(prefs.paired(&status).is_none());
    }
}
