#[cfg(windows)]
mod admin;
mod client;
#[cfg(windows)]
mod exchange;
#[cfg(windows)]
mod provision;
mod routes;
mod setup;
#[cfg(windows)]
pub use admin::admin_entry;

use crate::{
    cmd::{CmdResult, StringifyErr as _},
    config::Config,
    core::{CoreManager, handle::Handle, manager::RunningMode, runstate::RUN_STATE},
    utils::dirs,
};
use client::{MeshDevice, Status};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_yaml_ng::{Mapping, Value};
use std::{
    path::PathBuf,
    time::{Duration, SystemTime, UNIX_EPOCH},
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

#[derive(Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct MeshSnapshot {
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

pub(crate) fn enhance(config: &mut Mapping) -> anyhow::Result<()> {
    let mut targets = RUNTIME.read().targets.clone();
    if targets.is_empty() {
        return Ok(());
    }
    // A profile switch may change Fake-IP before the next adapter observation.
    let (ranges, _, _, _) = runtime_details(Some(config));
    targets.retain(|cidr| {
        cidr.split_once('/')
            .and_then(|(ip, _)| client::mesh_ip(ip))
            .is_some_and(|ip| !ranges.iter().any(|range| routes::covers(range, ip)))
    });
    routes::merge(config, &targets, routes::daemon_path().as_deref())
}

fn runtime_details(config: Option<&Mapping>) -> (Vec<String>, bool, bool, Vec<String>) {
    let tun = config.and_then(|m| m.get("tun"));
    let auto = tun.and_then(|m| m.get("auto-route")).and_then(Value::as_bool) != Some(false);
    let strict = tun.and_then(|m| m.get("strict-route")).and_then(Value::as_bool) == Some(true);
    let fake = config
        .and_then(|m| m.get("dns"))
        .filter(|m| m.get("enhanced-mode").and_then(Value::as_str) == Some("fake-ip"));
    let ranges = ["fake-ip-range", "fake-ip-range6"]
        .into_iter()
        .filter_map(|k| fake?.get(k)?.as_str().map(str::to_owned))
        .collect();
    let applied = tun
        .and_then(|m| m.get("route-exclude-address"))
        .and_then(Value::as_sequence)
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect();
    (ranges, auto, strict, applied)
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
    let result = routes::observe(status.local.as_ref(), peer).await;
    let observed = result.unwrap_or_else(|| {
        diagnostics.push("无法读取 Windows 网卡与路由，暂停远程连接。".into());
        routes::Observation {
            campus: "unknown".into(),
            ssh: "unknown".into(),
            ..Default::default()
        }
    });
    let tun = Config::verge().await.data_arc().enable_tun_mode.unwrap_or(false);
    let (ranges, auto, strict, applied) = runtime_details(Config::runtime().await.data_arc().config.as_ref());
    let mut plan = peer.map(|p| routes::plan(p, &observed, &ranges)).unwrap_or_default();
    if status.exit_node {
        diagnostics.push("检测到 Tailscale 出口节点，请先取消出口节点，再启用双机互联。".into());
        plan = routes::Plan::default();
    }
    if prefs.peer_id.is_some() && status.state == "running" && peer.is_none() {
        diagnostics.push("本机身份已变化或对端已离开网络，请核实设备后重新配对。".into());
    }
    if observed.campus == "conflict" {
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
    let targets = if prefs.enabled { plan.targets } else { vec![] };
    let snapshot = MeshSnapshot {
        state: status.state,
        local: status.local,
        peers: status.peers,
        exit_node: status.exit_node,
        enabled: prefs.enabled,
        peer_id: prefs.peer_id.clone(),
        username: prefs.username.clone(),
        tun,
        campus: observed.campus,
        ssh_server: observed.ssh,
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
    Ok(())
}

pub(crate) async fn monitor() {
    loop {
        let enabled = {
            let _operation = OPERATION.lock().await;
            let prefs = Preferences::read().unwrap_or_default();
            if Handle::global().is_exiting() || setup::busy() {
                true
            } else if prefs.enabled || RUNTIME.read().pending || !RUNTIME.read().targets.is_empty() {
                let targets = if prefs.enabled { inspect(&prefs).await.1 } else { vec![] };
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

#[derive(Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum CampusRoute {
    Connected,
    Conflict,
    Inactive,
    Unknown,
}

#[tauri::command]
#[specta::specta]
pub async fn get_campus_route() -> CampusRoute {
    // No peer, Tailscale installation or off-campus network probes are needed here.
    match routes::observe(None, None)
        .await
        .as_ref()
        .map(|route| route.campus.as_str())
    {
        Some("connected") => CampusRoute::Connected,
        Some("conflict") => CampusRoute::Conflict,
        Some("inactive") => CampusRoute::Inactive,
        _ => CampusRoute::Unknown,
    }
}

#[tauri::command]
#[specta::specta]
pub async fn mesh_snapshot() -> CmdResult<MeshSnapshot> {
    let _operation = OPERATION.lock().await;
    Ok(inspect(&Preferences::read().stringify_err()?).await.0)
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
) -> CmdResult<setup::MeshSetupStatus> {
    Ok(setup::command(&action, peer_id, user).await?)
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
    let _operation = OPERATION.lock().await;
    let (ip, prefs) = destination(&peer_id).await?;
    if !client::valid_username(&prefs.username) {
        return Err("请先保存远端 SSH 用户名。".into());
    }
    Ok(client::launch(&kind, &ip, &prefs.username, prefs.credentials).await?)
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
        status.local = None;
        assert!(prefs.paired(&status).is_none());
    }
}
