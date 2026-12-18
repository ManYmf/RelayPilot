use super::{
    Credentials, MeshSnapshot, Preferences,
    admin::{RecoveryBinding, Request, Worker},
    client::{self, Status},
    inspect, provision,
    setup::{Decision, MeshSetupPhase, phase, progress},
    sync_targets,
};
use anyhow::{Context as _, Result, bail, ensure};
use std::{net::Ipv4Addr, time::Duration};
use tokio::{
    sync::mpsc::UnboundedReceiver,
    time::{Instant, sleep, timeout_at},
};

const CANCELLED: &str = "已取消连接。";
const CHANGED: &str = "配对身份或地址已变化，已停止连接。请核对两台设备和 Tailscale 账户。";
const PEER_WAIT: &str = "对端仍离线。请确认对方电脑已开机、未休眠，且 Tailscale 已登录同一网络。";
const SERVER_WAIT: &str =
    "对端已上线，尚未通过 SSH 登录验证。请在对方电脑开启自动接收，并检查两机间的 TCP 22 访问权限。";

pub(super) fn binding(prefs: &Preferences) -> Result<RecoveryBinding> {
    let creds = prefs.credentials.as_ref().context("缺少托管的 SSH 配对。")?;
    ensure!(!prefs.scope.is_empty() && prefs.enabled, "未启用配对网络协调。");
    Ok(RecoveryBinding {
        local_id: prefs.local_id.clone().context(CHANGED)?,
        peer_id: prefs.peer_id.clone().context(CHANGED)?,
        peer_ip: creds.peer_ip.clone(),
        scope: prefs.scope.clone(),
    })
}

fn current(identity: &str) -> Result<Preferences> {
    let prefs = Preferences::read()?;
    ensure!(!identity.is_empty() && identity == prefs.identity(), "{CHANGED}");
    let _ = binding(&prefs)?;
    let creds = prefs.credentials.as_ref().context(CHANGED)?;
    provision::ssh_options(creds, &creds.peer_ip).context("请检查本机的配对密钥和主机公钥记录。")?;
    Ok(prefs)
}

fn check_network(prefs: &Preferences, status: &Status) -> Result<()> {
    ensure!(
        !status.exit_node && !status.needs_isolation,
        "请停用 Tailscale 出口节点、DNS 和子网接管后再试。"
    );
    if let Some(message) = &status.warning {
        bail!("{message}");
    }
    ensure!(
        status.scope == prefs.scope && !status.scope.is_empty() && status.node_id == prefs.local_id,
        "{CHANGED}"
    );
    Ok(())
}

async fn network(prefs: &Preferences) -> Result<()> {
    phase(MeshSetupPhase::Network, None);
    let mut connected = false;
    let until = Instant::now() + Duration::from_secs(25);
    loop {
        let status = client::status().await.map_err(anyhow::Error::msg)?;
        match status.state.as_str() {
            "running" if status.node_id.is_some() && status.local.is_some() => {
                check_network(prefs, &status)?;
                if status.peers.iter().any(|peer| Some(&peer.id) == prefs.peer_id.as_ref()) {
                    prefs.paired(&status).context(CHANGED)?;
                    if status.local.is_some_and(|d| d.online) {
                        return Ok(());
                    }
                } else {
                    ensure!(
                        Instant::now() < until,
                        "未在原网络找到配对设备，请检查对方是否仍在设备列表中。"
                    );
                }
            }
            "stopped" if !connected => {
                // Only a direct user action may bring a stopped network back up.
                check_network(prefs, &status)?;
                client::connect_paired(&prefs.scope, prefs.local_id.as_deref().context(CHANGED)?)
                    .await
                    .map_err(anyhow::Error::msg)?;
                connected = true;
            }
            "stopped" | "starting" | "running" => {}
            "login" => bail!("请先用原账户登录 Tailscale，原有 SSH 配对会保留。"),
            "missing" => bail!("请先在虚拟内网安装 Tailscale。"),
            _ => bail!("Tailscale 服务不可用，请检查本机网络和组件状态。"),
        }
        ensure!(Instant::now() < until, "Tailscale 尚未连接，请检查登录和设备审批状态。");
        sleep(Duration::from_secs(1)).await;
    }
}

fn route(prefs: &Preferences, snap: &MeshSnapshot) -> Result<(Ipv4Addr, bool)> {
    ensure!(
        snap.state == "running" && !snap.exit_node && !snap.needs_isolation,
        "Tailscale 连接或网络设置已变化，请检查虚拟内网。"
    );
    let local = snap.local.as_ref().context(CHANGED)?;
    let peer = snap
        .peers
        .iter()
        .find(|d| Some(&d.id) == prefs.peer_id.as_ref())
        .context(CHANGED)?;
    let expected = &prefs.credentials.as_ref().context(CHANGED)?.peer_ip;
    ensure!(
        Some(&local.id) == prefs.local_id.as_ref() && peer.ips.contains(expected),
        "{CHANGED}"
    );
    ensure!(
        snap.route == "ok" && snap.ip.as_ref() == Some(expected),
        "配对地址未通过路由核验。请检查 Tailscale 网卡、TUN 和校园网路由。"
    );
    Ok((provision::ip(local)?, peer.online))
}

async fn coordinate(prefs: &Preferences, signals: &mut UnboundedReceiver<Decision>) -> Result<MeshSnapshot> {
    phase(MeshSetupPhase::Routes, None);
    let until = Instant::now() + Duration::from_secs(18);
    let host = format!("{}/32", prefs.credentials.as_ref().context(CHANGED)?.peer_ip);
    loop {
        let (snap, targets) = tokio::select! {
            biased;
            _ = signals.recv() => bail!("{CANCELLED}"),
            sample = inspect(prefs) => sample,
        };
        if targets.contains(&host) {
            // Once started, a configuration transaction must run to completion.
            sync_targets(targets).await.map_err(|e| anyhow::anyhow!("{e}"))?;
            ensure!(signals.try_recv().is_err(), "{CANCELLED}");
            if snap.route == "ok" {
                if !snap.tun {
                    return Ok(snap);
                }
                // Applying the TUN exclusions can change the winning interface.
                let (current, verified) = inspect(prefs).await;
                if current.route == "ok" && verified.contains(&host) {
                    return Ok(current);
                }
            }
        } else if snap.route == "conflict" {
            bail!("配对地址与校园网或 Fake-IP 冲突，请检查网络诊断。");
        }
        ensure!(
            Instant::now() < until,
            "未确认安全的虚拟内网路由，请检查本机身份、TUN 和校园网设置。"
        );
        sleep(Duration::from_secs(1)).await;
    }
}

pub(super) async fn enable(identity: &str, mut signals: UnboundedReceiver<Decision>) -> Result<()> {
    let prefs = current(identity)?;
    network(&prefs).await?;
    route(&prefs, &coordinate(&prefs, &mut signals).await?)?;
    phase(MeshSetupPhase::Elevation, None);
    let mut worker = Worker::open().await?;
    phase(MeshSetupPhase::Recovery, None);
    worker
        .request(Request::EnableRecovery(binding(&current(identity)?)?))
        .await?;
    Ok(())
}

async fn wait_login(prefs: &Preferences, creds: &Credentials, mut snap: MeshSnapshot) -> Result<Ipv4Addr> {
    let until = Instant::now() + Duration::from_secs(90);
    let mut waiting = false;
    loop {
        let (source, online) = route(prefs, &snap)?;
        if online {
            phase(
                if waiting {
                    MeshSetupPhase::WaitingSsh
                } else {
                    MeshSetupPhase::Verification
                },
                None,
            );
            if timeout_at(until, provision::probe_login(creds, &prefs.username, source))
                .await
                .context(SERVER_WAIT)??
            {
                return Ok(source);
            }
        }
        waiting = online;
        phase(
            if online {
                MeshSetupPhase::WaitingSsh
            } else {
                MeshSetupPhase::WaitingPeer
            },
            None,
        );
        snap = timeout_at(until, async {
            sleep(Duration::from_secs(3)).await;
            inspect(prefs).await.0
        })
        .await
        .context(if online { SERVER_WAIT } else { PEER_WAIT })?;
    }
}

pub(super) async fn connect(identity: &str, mut signals: UnboundedReceiver<Decision>) -> Result<()> {
    let prefs = current(identity)?;
    let creds = prefs.credentials.as_ref().context(CHANGED)?;
    tokio::select! {
        biased;
        _ = signals.recv() => bail!("{CANCELLED}"),
        ready = network(&prefs) => ready?,
    }
    let snap = coordinate(&prefs, &mut signals).await?;
    let source = tokio::select! {
        biased;
        _ = signals.recv() => bail!("{CANCELLED}"),
        ready = wait_login(&prefs, creds, snap) => ready?,
    };
    let fresh = current(identity)?;
    let (last, online) = tokio::select! {
        biased;
        _ = signals.recv() => bail!("{CANCELLED}"),
        ready = inspect(&fresh) => route(&fresh, &ready.0)?,
    };
    let verified = fresh
        .credentials
        .as_ref()
        .is_some_and(|c| c.peer_ip == creds.peer_ip && c.host == creds.host);
    ensure!(last == source && online && verified, "{CHANGED}");
    progress("applying", None);
    ensure!(signals.try_recv().is_err(), "{CANCELLED}");
    phase(MeshSetupPhase::Opening, None);
    client::launch(
        "ssh",
        &creds.peer_ip,
        &fresh.username,
        fresh.credentials,
        None,
        Some(source),
    )
    .await
    .map_err(anyhow::Error::msg)
}
