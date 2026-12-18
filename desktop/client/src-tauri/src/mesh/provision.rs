use super::{
    Credentials, Preferences,
    admin::{Request, Worker},
    client::{self, MeshDevice},
    exchange::{self, Endpoint, Offer, read_frame, write_frame},
    inspect,
    setup::{self, Decision, MeshOperation, MeshSetupPhase, phase, progress},
    sync_targets,
};
use crate::components::paths;
use crate::utils::retry::{RetryError, RetryPolicy, retry};
use anyhow::{Context as _, Result, bail, ensure};
use std::{
    fs,
    io::Write as _,
    net::Ipv4Addr,
    num::NonZeroUsize,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt as _, AsyncWriteExt as _},
    net::TcpStream,
    process::Command,
    sync::mpsc::UnboundedReceiver,
    time::timeout,
};
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

fn system_tool(path: Result<PathBuf, String>) -> Result<Command> {
    let path = path.map_err(anyhow::Error::msg)?;
    let mut cmd = Command::new(path);
    cmd.creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .kill_on_drop(true);
    Ok(cmd)
}

fn directory(id: &str) -> Result<PathBuf> {
    ensure!(exchange::valid_nonce(id), "配对密钥标识无效。");
    #[cfg(not(test))]
    let home = ::dirs::data_local_dir().context("无法定位 Windows 用户目录。")?;
    #[cfg(test)]
    let home = std::env::temp_dir();
    let path = home.join(format!("RelayPilot-SSH-{id}"));
    ensure!(
        path.is_absolute()
            && !path.to_string_lossy().starts_with(r"\\")
            && !path.to_string_lossy().contains(['%', '\n', '\r', '"', '$']),
        "请使用本地 Windows 用户目录。"
    );
    Ok(path)
}

fn verify_directory(path: &Path) -> Result<()> {
    use std::os::windows::fs::MetadataExt as _;
    let metadata = fs::symlink_metadata(path)?;
    ensure!(
        metadata.is_dir() && metadata.file_attributes() & 0x400 == 0,
        "配对密钥目录异常。"
    );
    Ok(())
}

fn remove_keys(id: &str) -> Result<()> {
    let path = directory(id)?;
    if !path.try_exists()? {
        return Ok(());
    }
    verify_directory(&path)?;
    for file in ["identity", "identity.pub", "known_hosts"] {
        let item = path.join(file);
        if item.try_exists()? {
            fs::remove_file(item)?;
        }
    }
    fs::remove_dir(path)?;
    Ok(())
}

// Run in the original interactive user's security context even when the UAC
// credentials belong to a different administrator. No private key crosses IPC.
const PROTECT: &str = r"
$ErrorActionPreference='Stop'
$folder=$env:RELAYPILOT_KEY_DIR
if(Test-Path -LiteralPath $folder){ throw 'Already present' }
$me=[Security.Principal.WindowsIdentity]::GetCurrent().User
$acl=[Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true,$false)
$acl.SetOwner($me)
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($me,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
[IO.DirectoryInfo]::new($folder).Create($acl)
$check=[IO.DirectoryInfo]::new($folder).GetAccessControl()
if(!$check.AreAccessRulesProtected -or $check.GetOwner([Security.Principal.SecurityIdentifier]) -ne $me -or $check.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]).Count -ne 1){throw 'Unexpected key directory permissions'}
";

async fn generate(id: &str) -> Result<String> {
    let dir = directory(id)?;
    let protected = timeout(
        Duration::from_secs(20),
        system_tool(paths::powershell())?
            .args(["-NoProfile", "-NonInteractive", "-Command", PROTECT])
            .env("RELAYPILOT_KEY_DIR", &dir)
            .output(),
    )
    .await??;
    ensure!(protected.status.success(), "无法为当前用户创建受保护的配对密钥目录。");
    verify_directory(&dir)?;
    let out = timeout(
        Duration::from_secs(15),
        system_tool(paths::ssh_keygen())?
            .args(["-q", "-t", "ed25519", "-N", "", "-C", "RelayPilot", "-f"])
            .arg(dir.join("identity"))
            .output(),
    )
    .await??;
    ensure!(out.status.success(), "无法生成专用登录密钥。");
    let text = fs::read_to_string(dir.join("identity.pub"))?;
    let key = text
        .strip_suffix('\n')
        .unwrap_or(&text)
        .trim_end_matches('\r')
        .strip_suffix(" RelayPilot")
        .context("登录公钥格式异常。")?;
    ensure!(exchange::valid_key(key), "登录公钥无效。");
    Ok(key.to_owned())
}

fn pinned_line(creds: &Credentials, ip: &str) -> Result<String> {
    ensure!(
        creds.peer_ip == ip
            && matches!(client::mesh_ip(ip), Some(std::net::IpAddr::V4(_)))
            && exchange::valid_key(&creds.host),
        "SSH 对端密钥或地址不符，请重新配对。"
    );
    Ok(format!("{ip} {}\n", creds.host))
}

pub(super) fn ssh_options(creds: &Credentials, ip: &str) -> Result<Vec<String>> {
    let dir = directory(&creds.key_id)?;
    verify_directory(&dir)?;
    let identity = dir.join("identity");
    let hosts = dir.join("known_hosts");
    ensure!(
        identity.is_file() && fs::read_to_string(&hosts)? == pinned_line(creds, ip)?,
        "配对文件已变化，请核实并重新配对。"
    );
    Ok(vec![
        "-F".into(),
        "none".into(),
        "-i".into(),
        identity.to_str().context("密钥路径无效。")?.to_owned(),
        "-o".into(),
        "IdentitiesOnly=yes".into(),
        "-o".into(),
        "IdentityAgent=none".into(),
        "-o".into(),
        "PreferredAuthentications=publickey".into(),
        "-o".into(),
        "BatchMode=yes".into(),
        "-o".into(),
        "StrictHostKeyChecking=yes".into(),
        "-o".into(),
        "GlobalKnownHostsFile=none".into(),
        "-o".into(),
        "UpdateHostKeys=no".into(),
        "-o".into(),
        format!(
            "UserKnownHostsFile=\"{}\"",
            hosts.display().to_string().replace('\\', "/")
        ),
    ])
}

pub(super) fn ip(device: &MeshDevice) -> Result<Ipv4Addr> {
    let ips = device
        .ips
        .iter()
        .filter_map(|s| s.parse::<Ipv4Addr>().ok())
        .collect::<Vec<_>>();
    ensure!(
        device.online && ips.len() == 1,
        "两台设备必须在线，各自拥有唯一的 Tailscale IPv4。"
    );
    Ok(ips[0])
}

async fn endpoint(id: &str, user: &str) -> Result<(Preferences, Endpoint)> {
    let status = client::status().await.map_err(anyhow::Error::msg)?;
    ensure!(
        !status.exit_node && !status.scope.is_empty(),
        "请先连接虚拟内网，关闭出口节点、子网和 DNS 接管。"
    );
    let local = status.local.as_ref().context("未识别本机设备。")?;
    let prefs = Preferences {
        enabled: true,
        scope: status.scope.clone(),
        local_id: Some(local.id.clone()),
        peer_id: Some(id.to_owned()),
        ..Default::default()
    };
    let peer = prefs.paired(&status).context("未识别唯一的对端设备。")?;
    let node = Endpoint {
        user: user.to_owned(),
        local_id: local.id.clone(),
        local_ip: ip(local)?,
        peer_id: peer.id.clone(),
        peer_ip: ip(peer)?,
    };
    node.validate()?;
    Ok((prefs, node))
}

async fn check(prefs: &Preferences, node: &Endpoint) -> Result<()> {
    let (snap, _) = inspect(prefs).await;
    ensure!(
        snap.local.as_ref().and_then(|d| ip(d).ok()) == Some(node.local_ip)
            && snap.route == "ok"
            && snap.ip.as_deref() == Some(&node.peer_ip.to_string())
            && snap.peers.iter().any(|p| p.id == node.peer_id && p.online),
        "设备、虚拟 IPv4 或路由校验失败。请检查 TUN、校园网与 Tailscale 的网络诊断。"
    );
    Ok(())
}

async fn approve(
    stream: &mut TcpStream,
    own: &Offer,
    remote: &Offer,
    code: String,
    signals: &mut UnboundedReceiver<Decision>,
) -> Result<()> {
    progress("verify", Some((remote.node.user.clone(), code)));
    confirmations(stream, &own.nonce, &remote.nonce, own.node.listener(), signals).await
}

async fn confirmations<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send>(
    stream: &mut S,
    own: &str,
    other: &str,
    listener: bool,
    signals: &mut UnboundedReceiver<Decision>,
) -> Result<()> {
    let (mut rd, mut wr) = tokio::io::split(stream);
    {
        let remote = read_frame::<_, String>(&mut rd);
        tokio::pin!(remote);
        let (mut sent, mut received) = (false, false);
        while !(sent && received) {
            tokio::select! {
                biased;
                signal=signals.recv()=>{
                    ensure!(!sent && signal==Some(Decision::Confirm),"已取消配对。");
                    write_frame(&mut wr, &other).await?;
                    sent=true;
                }
                answer=&mut remote, if !received=>{
                    ensure!(answer.context("对端已取消或断开配对。")?==own,"对端确认会话不符。");
                    received=true;
                }
            }
        }
    }
    // Close the cancellation window before indicating readiness. A peer that
    // cancelled after pressing Confirm will never send the second receipt.
    progress("applying", None);
    ensure!(signals.try_recv().is_err(), "已取消配对。");
    write_frame(&mut wr, &format!("ready:{other}")).await?;
    let ready: String = read_frame(&mut rd).await.context("对端已取消配对。")?;
    ensure!(ready == format!("ready:{own}"), "配对回执不匹配。");
    // Dialer closes first so TIME_WAIT is on its ephemeral port, never on
    // the listener's port 22, which is needed immediately by sshd.
    if !listener {
        wr.shutdown().await?;
    }
    let mut extra = [0; 1];
    ensure!(rd.read(&mut extra).await? == 0, "对端确认异常。");
    if listener {
        wr.shutdown().await?;
    }
    Ok(())
}

async fn agree(own: &Offer, signals: &mut UnboundedReceiver<Decision>) -> Result<Offer> {
    progress("waiting", None);
    let mut stream = tokio::select! {
        _=signals.recv()=>bail!("已取消配对。"),
        result=own.node.connect()=>result?,
    };
    let (remote, code) = tokio::select! {
        _=signals.recv()=>bail!("已取消配对。"),
        result=timeout(Duration::from_secs(20),exchange::exchange(&mut stream,own))=>result.context("公钥交换超时。")??,
    };
    timeout(
        Duration::from_secs(150),
        approve(&mut stream, own, &remote, code, signals),
    )
    .await
    .context("两端确认超时，已取消配对。")??;
    Ok(remote)
}

// A green Tailscale ping is insufficient. Test a real BatchMode public-key
// login against the exchanged host key, without modifying personal known_hosts.
pub(super) async fn probe_login(creds: &Credentials, user: &str, source: Ipv4Addr) -> Result<bool> {
    ensure!(exchange::valid_account(user), "对端账户无效。");
    let options = ssh_options(creds, &creds.peer_ip)?;
    let challenge = format!("relaypilot-{}", exchange::nonce()?);
    let target = format!("{user}@{}", creds.peer_ip);
    let result = timeout(
        Duration::from_secs(15),
        system_tool(paths::ssh())?
            .args(&options)
            .args([
                "-n",
                "-T",
                "-b",
                &source.to_string(),
                "-o",
                "ConnectTimeout=5",
                &target,
                "echo",
                &challenge,
            ])
            .output(),
    )
    .await;
    let Ok(output) = result else { return Ok(false) };
    let out = output.context("无法运行 Windows OpenSSH 客户端，请检查组件管理。")?;
    login_result(out.status.success(), &out.stdout, &out.stderr, &challenge)
}

fn login_result(success: bool, stdout: &[u8], stderr: &[u8], challenge: &str) -> Result<bool> {
    if success {
        ensure!(
            String::from_utf8_lossy(stdout).lines().any(|s| s.trim() == challenge),
            "SSH 已返回，但未收到本次验证的随机回显，请检查对方的默认终端。"
        );
        return Ok(true);
    }
    let error = String::from_utf8_lossy(stderr).to_ascii_lowercase();
    if error.contains("host key verification failed") || error.contains("remote host identification has changed") {
        bail!("SSH 主机密钥与配对记录不符，已停止连接。请在两台电脑上核对身份，切勿直接接受新密钥。");
    }
    if error.contains("permission denied") || error.contains("load key") || error.contains("bad permissions") {
        bail!("SSH 公钥认证失败，请核对本机配对密钥和对端 Windows 账户授权。");
    }
    if [
        "connection refused",
        "timed out",
        "connection reset",
        "connection closed",
        "network is unreachable",
        "no route to host",
        "connection aborted",
    ]
    .iter()
    .any(|reason| error.contains(reason))
    {
        return Ok(false);
    }
    bail!("Windows OpenSSH 未能完成验证，请检查本机 SSH 客户端、配对文件及对方的默认终端。")
}

async fn verify_login(creds: &Credentials, user: &str, source: Ipv4Addr) -> Result<()> {
    let policy = RetryPolicy::fixed(NonZeroUsize::MIN.saturating_add(34), Duration::from_secs(2));
    let attempts = retry(policy, |_| async {
        match probe_login(creds, user, source).await {
            Ok(true) => Ok(()),
            Ok(false) => Err(RetryError::Retry(anyhow::anyhow!("对端 SSH 暂未就绪。"))),
            Err(err) => Err(RetryError::Stop(err)),
        }
    });
    timeout(Duration::from_secs(70), attempts)
        .await
        .context("未能验证对端 SSH 登录。请确认两端均完成配置、双向 TCP 22 可达。")?
}

async fn pair(
    worker: &mut Worker,
    mut prefs: Preferences,
    node: Endpoint,
    standalone: bool,
    recovery: bool,
    id: &str,
    mut signals: UnboundedReceiver<Decision>,
) -> Result<()> {
    phase(MeshSetupPhase::Routes, None);
    let (_, targets) = inspect(&prefs).await;
    sync_targets(targets).await.map_err(|e| anyhow::anyhow!("{e}"))?;
    check(&prefs, &node).await?;
    phase(MeshSetupPhase::Checking, None);
    let host = worker.request(Request::Prepare(node.clone(), standalone)).await?;
    phase(MeshSetupPhase::Keys, None);
    let own = Offer {
        node,
        host: host["hostKey"]
            .as_str()
            .context("未获得本机 SSH 主机公钥。")?
            .to_owned(),
        nonce: exchange::nonce()?,
        key: generate(id).await?,
    };
    phase(MeshSetupPhase::Routes, None);
    check(&prefs, &own.node).await?;
    let remote = agree(&own, &mut signals).await?;
    check(&prefs, &own.node).await?;
    let creds = Credentials {
        key_id: id.into(),
        peer_ip: own.node.peer_ip.to_string(),
        host: remote.host,
    };
    let mut hosts = fs::File::create_new(directory(id)?.join("known_hosts"))?;
    hosts.write_all(pinned_line(&creds, &creds.peer_ip)?.as_bytes())?;
    hosts.sync_all()?;
    drop(hosts);
    worker.request(Request::Commit(remote.key)).await?;
    phase(MeshSetupPhase::Verification, None);
    check(&prefs, &own.node).await?;
    verify_login(&creds, &remote.node.user, own.node.local_ip).await?;
    prefs.username = remote.node.user;
    prefs.credentials = Some(creds);
    prefs.save()?;
    let binding = if recovery {
        phase(MeshSetupPhase::Recovery, None);
        Some(super::quick::binding(&prefs)?)
    } else {
        None
    };
    let result = worker.request(Request::Finish(binding)).await?;
    if let Some(message) = result["recoveryError"].as_str() {
        setup::warn(format!(
            "配对已完成，本机自动接收未开启。可稍后在虚拟内网重试。{message}"
        ));
    }
    Ok(())
}

pub(super) async fn run(
    action: MeshOperation,
    peer: Option<String>,
    user: Option<String>,
    standalone: bool,
    recovery: bool,
    signals: UnboundedReceiver<Decision>,
) -> Result<()> {
    if matches!(action, MeshOperation::Undo | MeshOperation::DisableRecovery) {
        let undo = action == MeshOperation::Undo;
        let request = if undo { Request::Undo } else { Request::DisableRecovery };
        let result = Worker::open().await?.request(request).await?;
        if result["cleanupIncomplete"] == true {
            setup::warn(
                "本机 SSH 授权已撤销。自动恢复文件或服务归属异常，未清理的项目和管理记录已保留，请核对后再撤销一次。"
                    .into(),
            );
        }
        if result["checkUnattended"] == true {
            setup::warn("已移除自动接收服务，暂时无法确认 Tailscale 无人值守是否恢复，请在原账户中核对。".into());
        }
        if !undo {
            return Ok(());
        }
        let prefs = Preferences::read()?;
        Preferences::default().save()?;
        if let Some(creds) = prefs.credentials {
            remove_keys(&creds.key_id).context("本机入站授权已撤销，清理用户密钥失败。")?;
        }
        sync_targets(vec![]).await.map_err(|e| anyhow::anyhow!("{e}"))?;
        return Ok(());
    }
    if action == MeshOperation::Start {
        Worker::open().await?.request(Request::Start).await?;
        return Ok(());
    }
    ensure!(action == MeshOperation::Pair, "无效的配对操作。");
    let previous = Preferences::read()?;
    ensure!(
        !setup::managed() && previous.credentials.is_none(),
        "请先撤销上一组 SSH 授权。"
    );
    let (prefs, node) = endpoint(
        peer.as_deref().context("缺少对端设备。")?,
        user.as_deref().context("缺少本机账户。")?,
    )
    .await?;
    let id = exchange::nonce()?;
    phase(MeshSetupPhase::Elevation, None);
    let mut worker = Worker::open().await?;
    if let Err(err) = pair(&mut worker, prefs, node, standalone, recovery, &id, signals).await {
        progress("applying", None);
        phase(MeshSetupPhase::Rollback, None);
        let _ = worker.request(Request::Abort).await;
        let _ = remove_keys(&id);
        if Preferences::read()?.credentials.is_some_and(|c| c.key_id == id) {
            previous.save()?;
        }
        let targets = if previous.enabled {
            inspect(&previous).await.1
        } else {
            vec![]
        };
        let _ = sync_targets(targets).await;
        if setup::managed() {
            bail!("{err:#}。本机仍有托管配置，请点击撤销并检查状态。");
        }
        return Err(err);
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc::unbounded_channel;
    #[test]
    fn require_the_current_echo_and_never_retry_identity_failures() -> Result<()> {
        assert!(login_result(true, b"banner\r\nfresh\r\n", b"", "fresh")?);
        assert!(login_result(true, b"stale", b"", "fresh").is_err());
        assert!(login_result(false, b"", b"Host key verification failed.", "fresh").is_err());
        assert!(login_result(false, b"", b"Permission denied (publickey).", "fresh").is_err());
        assert!(!login_result(false, b"fresh", b"Connection refused", "fresh")?);
        assert!(!login_result(false, b"", b"Connection timed out", "fresh")?);
        assert!(login_result(false, b"", b"Bad configuration option: foo", "fresh").is_err());
        Ok(())
    }

    #[tokio::test]
    async fn two_confirmations_and_receipts_release_the_listener() -> Result<()> {
        let (mut a, mut b) = tokio::io::duplex(4096);
        let (tx, mut rx) = unbounded_channel();
        let (tx2, mut rx2) = unbounded_channel();
        tx.send(Decision::Confirm)?;
        tx2.send(Decision::Confirm)?;
        let (left, right) = timeout(Duration::from_secs(3), async {
            tokio::join!(
                confirmations(&mut a, "left", "right", true, &mut rx),
                confirmations(&mut b, "right", "left", false, &mut rx2)
            )
        })
        .await?;
        left?;
        right?;
        Ok(())
    }

    #[tokio::test]
    async fn cancellation_after_local_confirm_stops_both_sides() -> Result<()> {
        let (mut a, mut b) = tokio::io::duplex(4096);
        let (tx, mut rx) = unbounded_channel();
        tx.send(Decision::Confirm)?;
        let local = async move { confirmations(&mut a, "one", "two", true, &mut rx).await };
        let remote = async {
            assert_eq!(read_frame::<_, String>(&mut b).await?, "two");
            tx.send(Decision::Cancel)?;
            assert!(read_frame::<_, String>(&mut b).await.is_err());
            Ok::<_, anyhow::Error>(())
        };
        let (ours, theirs) = timeout(Duration::from_secs(3), async { tokio::join!(local, remote) }).await?;
        assert!(ours.is_err());
        theirs?;
        Ok(())
    }

    #[tokio::test]
    async fn production_keygen_and_pinning_in_isolated_temp() -> Result<()> {
        if !paths::ssh_keygen().map_err(anyhow::Error::msg)?.is_file() {
            return Ok(());
        }
        let id = exchange::nonce()?;
        let dir = directory(&id)?;
        assert!(dir.starts_with(std::env::temp_dir()));
        let result = async {
            let key = generate(&id).await?;
            let creds = Credentials {
                key_id: id.clone(),
                peer_ip: "100.64.0.9".into(),
                host: key,
            };
            let hosts = dir.join("known_hosts");
            fs::write(&hosts, pinned_line(&creds, &creds.peer_ip)?)?;
            let args = ssh_options(&creds, &creds.peer_ip)?;
            assert!(args.iter().any(|s| s == "StrictHostKeyChecking=yes"));
            let out = system_tool(paths::ssh())?
                .args(&args)
                .args(["-G", "test@100.64.0.9"])
                .output()
                .await?;
            ensure!(out.status.success(), "ssh -G: {}", String::from_utf8_lossy(&out.stderr));
            assert!(ssh_options(&creds, "100.64.0.10").is_err());
            fs::write(&hosts, "changed")?;
            assert!(ssh_options(&creds, &creds.peer_ip).is_err());
            assert!(directory("..\\somewhere").is_err());
            Ok::<_, anyhow::Error>(())
        }
        .await;
        remove_keys(&id)?;
        assert!(!dir.exists());
        result
    }
}
