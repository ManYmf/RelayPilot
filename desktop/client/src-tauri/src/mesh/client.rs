use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest as _, Sha256};
use std::{
    net::IpAddr,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{process::Command, time::timeout};

#[derive(Clone, Debug, Default, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct MeshDevice {
    pub id: String,
    pub name: String,
    pub os: String,
    pub ips: Vec<String>,
    pub online: bool,
    pub path: String,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub state: String,
    pub local: Option<MeshDevice>,
    pub peers: Vec<MeshDevice>,
    pub exit_node: bool,
    pub needs_isolation: bool,
    pub unattended: bool,
    #[serde(skip)]
    pub node_id: Option<String>,
    #[serde(skip)]
    pub scope: String,
    pub warning: Option<String>,
}

pub(super) fn mesh_ip(ip: &str) -> Option<IpAddr> {
    if matches!(ip, "100.100.100.100" | "fd7a:115c:a1e0::53") {
        return None;
    }
    match ip.parse().ok()? {
        IpAddr::V4(v4) if v4.octets()[0] == 100 && (64..128).contains(&v4.octets()[1]) => Some(v4.into()),
        IpAddr::V6(v6) if v6.segments()[..3] == [0xfd7a, 0x115c, 0xa1e0] => Some(v6.into()),
        _ => None,
    }
}

fn device(node: &Value, running: bool) -> Option<MeshDevice> {
    let id = node["ID"].as_str().filter(|id| !id.is_empty())?;
    let ips = node["TailscaleIPs"]
        .as_array()?
        .iter()
        .filter_map(|ip| mesh_ip(ip.as_str()?).map(|ip| ip.to_string()))
        .collect::<Vec<_>>();
    if ips.is_empty() {
        return None;
    }
    let name = node["HostName"].as_str().filter(|s| !s.is_empty()).unwrap_or(id);
    let online = running && node["Online"] == true && node["Expired"] != true;
    let has = |key: &str| node[key].as_str().is_some_and(|s| !s.is_empty());
    // Relay also names the node's home DERP region when there is no active route.
    let path = if !online || node["Active"] != true {
        "unknown"
    } else if has("PeerRelay") {
        "relay"
    } else if has("CurAddr") {
        "direct"
    } else if has("Relay") {
        "relay"
    } else {
        "unknown"
    };
    Some(MeshDevice {
        id: id.into(),
        name: name.into(),
        os: node["OS"].as_str().unwrap_or_default().into(),
        ips,
        online,
        path: path.into(),
    })
}

fn parse_status(raw: &Value) -> Result<Status, String> {
    let state = match raw["BackendState"].as_str().ok_or("Missing Tailscale status")? {
        "Running" => "running",
        "NeedsLogin" => "login",
        "Stopped" => "stopped",
        "NoState" | "Starting" | "NeedsMachineAuth" => "starting",
        _ => "offline",
    };
    let mut status = Status {
        state: state.into(),
        node_id: raw["Self"]["ID"]
            .as_str()
            .filter(|id| !id.is_empty())
            .map(str::to_owned),
        local: device(&raw["Self"], state == "running"),
        exit_node: !raw["ExitNodeStatus"].is_null(),
        ..Status::default()
    };
    if let Some(peers) = raw["Peer"].as_object() {
        for node in peers.values() {
            status.exit_node |= node["ExitNode"] == true;
            if let Some(peer) = device(node, state == "running") {
                status.peers.push(peer);
            }
        }
    }
    status.peers.sort_by(|a, b| (&a.name, &a.id).cmp(&(&b.name, &b.id)));
    Ok(status)
}

#[cfg(windows)]
use crate::components::paths::{self, tailscale};

#[cfg(not(windows))]
fn tailscale() -> Result<PathBuf, String> {
    Err("RelayPilot mesh requires Windows".into())
}

fn hidden(exe: &Path) -> Command {
    let mut command = Command::new(exe);
    #[cfg(windows)]
    command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    command.stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true);
    command
}

async fn run(exe: &Path, args: &[&str], seconds: u64) -> Result<Vec<u8>, String> {
    let output = timeout(Duration::from_secs(seconds), hidden(exe).args(args).output())
        .await
        .map_err(|_| "Tailscale timed out")?
        .map_err(|_| "Cannot start the Tailscale CLI")?;
    if !output.status.success() {
        return Err("Tailscale command failed. Check the service, permissions and account in Tailscale.".into());
    }
    Ok(output.stdout)
}

pub async fn status() -> Result<Status, String> {
    let exe = tailscale()?;
    if !exe.is_file() {
        return Ok(Status {
            state: "missing".into(),
            ..Status::default()
        });
    }
    let raw: Value =
        serde_json::from_slice(&run(&exe, &["status", "--json"], 5).await?).map_err(|_| "Invalid Tailscale status")?;
    let mut status = parse_status(&raw)?;
    if matches!(status.state.as_str(), "running" | "stopped") {
        let checked = async {
            let prefs = read_preferences(&run(&exe, &["debug", "prefs"], 5).await?)?;
            status.needs_isolation = prefs.needs_isolation();
            status.unattended = prefs.unattended;
            if status.state == "stopped" {
                let profiles = if raw["CurrentTailnet"]["Name"].as_str().is_none_or(str::is_empty) {
                    let bytes = run(&exe, &["switch", "--list", "--json"], 5).await?;
                    serde_json::from_slice(&bytes).map_err(|_| "Cannot read the selected Tailscale profile")?
                } else {
                    Value::Null
                };
                let (id, account, network) = stopped_identity(&raw, &prefs, &profiles)?;
                status.node_id = Some(id);
                return scope_for(account, &network, &prefs.checked_controller()?);
            }
            identity_scope(&raw, &prefs.checked_controller()?)
        }
        .await;
        match checked {
            Ok(scope) => status.scope = scope,
            Err(message) => status.warning = Some(message),
        }
    }
    Ok(status)
}

fn identity_scope(status: &Value, controller: &str) -> Result<String, String> {
    let account = status["Self"]["UserID"].as_u64();
    let network = status["CurrentTailnet"]["Name"].as_str().unwrap_or_default();
    scope_for(account, network, controller)
}

fn scope_for(account: Option<u64>, network: &str, controller: &str) -> Result<String, String> {
    let controller = controller.trim_end_matches('/');
    if controller.is_empty() || (account.is_none() && network.is_empty()) {
        return Err("Cannot verify the controller and account. Pairing is unavailable.".into());
    }
    // Independent Headscale instances can reuse the same numeric node IDs.
    let identity = format!("{controller}\0{account:?}\0{network}");
    Ok(Sha256::digest(identity.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

fn server_url(value: &str) -> Option<Url> {
    let authority = value.strip_prefix("https://")?;
    let authority = authority.strip_suffix('/').unwrap_or(authority);
    if authority.is_empty()
        || authority.ends_with(':')
        || authority.contains(['/', '\\', '@', '?', '#', '%'])
        || authority.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return None;
    }
    let url = Url::parse(value).ok()?;
    (url.has_host() && url.port() != Some(0)).then_some(url)
}

fn auth_url(value: &str, server: &Url) -> Option<Url> {
    let url = Url::parse(value).ok()?;
    (url.origin() == server.origin() && url.username().is_empty() && url.password().is_none()).then_some(url)
}

#[cfg(windows)]
fn browse(url: &str) -> Result<(), String> {
    hidden(&paths::windows_dir()?.join("explorer.exe"))
        .arg(url)
        .kill_on_drop(false)
        .spawn()
        .map(|_| ())
        .map_err(|_| "Could not open the browser".into())
}

#[cfg(not(windows))]
fn browse(_: &str) -> Result<(), String> {
    Err("RelayPilot mesh requires Windows".into())
}

async fn login(exe: &Path, server: Option<&str>) -> Result<(), String> {
    use tokio::io::{AsyncBufReadExt as _, BufReader};
    let server = server.filter(|s| !s.is_empty());
    let origin = server_url(server.unwrap_or("https://login.tailscale.com")).ok_or("Invalid HTTPS control server")?;
    if status().await?.state != "login" {
        return Err("Sign out in Tailscale before enrolling another account.".into());
    }
    let mut cmd = hidden(exe);
    cmd.args(["login", "--accept-dns=false", "--accept-routes=false", "--timeout=180s"]);
    if server.is_some() {
        cmd.arg(format!("--login-server={}", origin.as_str().trim_end_matches('/')));
    }
    let mut child = cmd
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| "Cannot start login")?;
    let mut lines = BufReader::new(child.stderr.take().ok_or("Missing Tailscale login stream")?).lines();
    timeout(Duration::from_secs(25), async {
        while let Some(line) = lines
            .next_line()
            .await
            .map_err(|_| "Could not read the login response")?
        {
            if let Some(url) = auth_url(line.trim(), &origin) {
                browse(url.as_str())?;
                // Keep stderr open until the daemon confirms the login or the CLI times out.
                tokio::spawn(async move {
                    let _lines = lines;
                    let _ = timeout(Duration::from_secs(185), child.wait()).await;
                });
                return Ok(());
            }
        }
        if child.wait().await.is_ok_and(|s| s.success()) {
            Ok(())
        } else {
            Err("Login did not return a trusted URL. Check the control server and Tailscale client.".into())
        }
    })
    .await
    .map_err(|_| "Timed out waiting for the Tailscale login URL")?
}

#[derive(Deserialize)]
struct Preferences {
    #[serde(rename = "Config", default)]
    profile: Option<StoredProfile>,
    #[serde(rename = "ForceDaemon", default)]
    unattended: bool,
    #[serde(rename = "ControlURL")]
    controller: String,
    #[serde(rename = "RouteAll")]
    routes: bool,
    #[serde(rename = "CorpDNS")]
    dns: bool,
    #[serde(rename = "ExitNodeID")]
    exit_id: String,
    #[serde(rename = "ExitNodeIP")]
    exit_ip: String,
    #[serde(rename = "AutoExitNode", default)]
    auto_exit: String,
    #[serde(rename = "AdvertiseRoutes")]
    advertised: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct StoredProfile {
    #[serde(rename = "NodeID", default)]
    node: String,
    #[serde(rename = "UserProfile")]
    user: Option<StoredUser>,
}

#[derive(Deserialize)]
struct StoredUser {
    #[serde(rename = "ID")]
    id: Option<u64>,
}

// A stopped Windows client may omit Self and all of its IPs. Cross-check any
// remaining identity fields with the selected profile before requesting "up".
fn stopped_identity(
    raw: &Value,
    prefs: &Preferences,
    profiles: &Value,
) -> Result<(String, Option<u64>, String), String> {
    let unknown = "无法核验已断开的 Tailscale 账户，请先在虚拟内网连接原账户。";
    let node = raw["Self"]["ID"].as_str().filter(|s| !s.is_empty());
    let account = raw["Self"]["UserID"].as_u64().filter(|id| *id != 0);
    let stored = prefs.profile.as_ref();
    let saved_id = stored.map(|p| p.node.as_str()).filter(|s| !s.is_empty());
    let saved_user = stored.and_then(|p| p.user.as_ref()?.id).filter(|id| *id != 0);
    if node.zip(saved_id).is_some_and(|(a, b)| a != b) || account.zip(saved_user).is_some_and(|(a, b)| a != b) {
        return Err(unknown.into());
    }
    let network = match raw["CurrentTailnet"]["Name"].as_str().filter(|s| !s.is_empty()) {
        Some(name) => name,
        None => {
            let mut selected = profiles
                .as_array()
                .ok_or(unknown)?
                .iter()
                .filter(|p| p["selected"] == true);
            let name = selected.next().and_then(|p| p["tailnet"].as_str()).ok_or(unknown)?;
            if selected.next().is_some() {
                return Err(unknown.into());
            }
            name
        }
    };
    Ok((
        node.or(saved_id).ok_or(unknown)?.into(),
        account.or(saved_user),
        network.into(),
    ))
}

fn read_preferences(bytes: &[u8]) -> Result<Preferences, String> {
    serde_json::from_slice(bytes).map_err(|_| "Could not verify Tailscale route settings".into())
}

impl Preferences {
    const fn needs_isolation(&self) -> bool {
        self.routes || self.dns
    }

    fn checked_controller(self) -> Result<String, String> {
        if !self.exit_id.is_empty()
            || !self.exit_ip.is_empty()
            || !self.auto_exit.is_empty()
            || self.advertised.as_ref().is_some_and(|routes| !routes.is_empty())
        {
            return Err("Turn off exit nodes and route advertisements in Tailscale before connecting.".into());
        }
        if self.needs_isolation() {
            return Err("请先关闭 Tailscale 接收 DNS 和子网路由的选项，再进行配对。".into());
        }
        Ok(self.controller)
    }
}

fn check_preferences(bytes: &[u8]) -> Result<String, String> {
    read_preferences(bytes)?.checked_controller()
}

pub(super) async fn connect_paired(scope: &str, node_id: &str) -> Result<(), String> {
    let snapshot = status().await?;
    if snapshot.scope != scope
        || snapshot.node_id.as_deref() != Some(node_id)
        || snapshot.exit_node
        || snapshot.needs_isolation
        || !matches!(snapshot.state.as_str(), "running" | "stopped")
    {
        return Err("当前 Tailscale 账户或设备已变化，请核对后再连接。".into());
    }
    if snapshot.state == "stopped" {
        run(&tailscale()?, &["up"], 20).await?;
    }
    Ok(())
}

pub async fn control(action: &str, server: Option<&str>) -> Result<(), String> {
    if action == "install" {
        return super::setup::install().await;
    }
    let exe = tailscale()?;
    let args: &[&str] = match action {
        "login" => return login(&exe, server).await,
        "isolate" => {
            // Only change the two options explicitly confirmed in the UI.
            // 'set' preserves the enrolled server and all unrelated preferences.
            let current = status().await?;
            if !matches!(current.state.as_str(), "running" | "stopped") {
                return Err("Sign in to Tailscale first.".into());
            }
            run(&exe, &["set", "--accept-dns=false", "--accept-routes=false"], 20).await?;
            if read_preferences(&run(&exe, &["debug", "prefs"], 5).await?)?.needs_isolation() {
                return Err("Tailscale DNS or subnet settings are managed by policy and could not be changed.".into());
            }
            return Ok(());
        }
        "disconnect" => &["down"],
        "manual" => &["set", "--unattended=false"],
        "connect" | "autostart" => {
            let current = status().await?;
            if current.exit_node || !matches!(current.state.as_str(), "running" | "stopped") {
                return Err("Sign in and turn off the Tailscale exit node before connecting.".into());
            }
            check_preferences(&run(&exe, &["debug", "prefs"], 5).await?)?;
            if action == "connect" {
                // No flags: preserve the enrolled control server and unrelated preferences.
                &["up"]
            } else {
                &["set", "--unattended=true"]
            }
        }
        _ => return Err("Unknown Tailscale operation".into()),
    };
    run(&exe, args, 20).await.map(|_| ())
}

fn parse_ping(output: &[u8]) -> Option<String> {
    std::str::from_utf8(output).ok()?.lines().rev().find_map(|line| {
        let (_, result) = line.strip_prefix("pong from ")?.rsplit_once(" via ")?;
        let (via, duration) = result.rsplit_once(" in ")?;
        let path = if via.starts_with("DERP(") || via.starts_with("peer-relay(") {
            "relay"
        } else if via.parse::<std::net::SocketAddr>().is_ok() {
            "direct"
        } else {
            return None;
        };
        let number = duration.strip_suffix("ms").or_else(|| duration.strip_suffix('s'))?;
        if !number.parse::<f32>().is_ok_and(|n| n.is_finite() && n >= 0.0) {
            return None;
        }
        Some(format!("{path} · {duration}"))
    })
}

pub async fn ping(ip: &str) -> Result<String, String> {
    let ip = mesh_ip(ip).ok_or("Invalid mesh IP")?.to_string();
    let output = run(
        &tailscale()?,
        &["ping", "--until-direct=false", "--timeout=3s", "-c", "2", &ip],
        11,
    )
    .await?;
    parse_ping(&output).ok_or_else(|| "No Tailscale response".into())
}

pub fn valid_username(username: &str) -> bool {
    username.len() <= 64
        && username
            .as_bytes()
            .first()
            .is_some_and(|c| c.is_ascii_alphanumeric() || *c == b'_')
        && username
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'-'))
}

#[cfg(windows)]
fn code_path() -> Result<PathBuf, String> {
    use deelevate::{PrivilegeLevel, Token};

    // A per-user protocol handler must never be started as administrator.
    if !matches!(
        Token::with_current_process().and_then(|t| t.privilege_level()),
        Ok(PrivilegeLevel::NotPrivileged)
    ) {
        return Err("Start RelayPilot without elevation to open VS Code.".into());
    }
    paths::vscode().ok_or_else(|| "Install Visual Studio Code and its Remote - SSH extension.".into())
}

// A project is a single absolute remote folder, never an option, URI or UNC path.
pub(super) fn project_folder(value: &str) -> Result<String, String> {
    let path = value.replace('\\', "/");
    let drive = path.as_bytes().get(1..3) == Some(b":/") && path.as_bytes()[0].is_ascii_alphabetic();
    let body = if drive { &path[2..] } else { path.as_str() };
    if path.len() > 512
        || !body.starts_with('/')
        || body.starts_with("//")
        || path.chars().any(char::is_control)
        || path.trim() != path
        || body.contains([':', '*', '?', '"', '|', '<', '>'])
        || body
            .split('/')
            .any(|s| s == "." || s == ".." || s.ends_with(' ') || s.ends_with('.'))
    {
        return Err("Use an absolute remote folder path".into());
    }
    Ok(path)
}

// A --folder-uri argument keeps VS Code from resolving POSIX paths against
// the local Windows drive or treating a dotted folder as a file.
#[cfg(any(windows, test))]
fn project_uri(authority: &str, folder: &str) -> Result<String, String> {
    use std::fmt::Write as _;
    let path = project_folder(folder)?;
    let mut uri = format!("vscode-remote://{authority}/");
    for byte in path.trim_start_matches('/').bytes() {
        if byte.is_ascii_alphanumeric() || b"/:-._~".contains(&byte) {
            uri.push(byte as char);
        } else {
            let _ = write!(uri, "%{byte:02X}");
        }
    }
    Ok(uri)
}

#[cfg(windows)]
fn launch_session(
    kind: &str,
    ip: IpAddr,
    user: &str,
    credentials: Option<super::Credentials>,
    folder: Option<&str>,
    source: Option<std::net::Ipv4Addr>,
) -> Result<(), String> {
    use std::{os::windows::process::CommandExt as _, process::Command as StdCommand};
    use windows_sys::Win32::System::Threading::CREATE_NEW_CONSOLE;

    if kind == "code" {
        let host = if ip.is_ipv6() {
            format!("[{ip}]")
        } else {
            ip.to_string()
        };
        let authority = format!("ssh-remote+{user}@{host}");
        let mut cmd = StdCommand::new(code_path()?);
        cmd.env_remove("ELECTRON_RUN_AS_NODE").arg("--new-window");
        if let Some(path) = folder {
            cmd.arg("--folder-uri").arg(project_uri(&authority, path)?);
        } else {
            cmd.args(["--remote", &authority]);
        }
        return cmd
            .spawn()
            .map(|_| ())
            .map_err(|_| "Cannot start Visual Studio Code".into());
    }
    if kind == "rdp" {
        let host = if ip.is_ipv6() {
            format!("[{ip}]")
        } else {
            ip.to_string()
        };
        return StdCommand::new(paths::system_dir()?.join("mstsc.exe"))
            .arg(format!("/v:{host}"))
            .spawn()
            .map(|_| ())
            .map_err(|_| "Remote Desktop is unavailable".into());
    }
    let ssh = paths::ssh()?;
    let mut cmd = match kind {
        "ssh" => StdCommand::new(&ssh),
        "sftp" => {
            let mut sftp = StdCommand::new(ssh.with_file_name("sftp.exe"));
            sftp.arg("-S").arg(&ssh);
            sftp
        }
        _ => return Err("Unknown remote application".into()),
    };
    let host = if kind == "sftp" && ip.is_ipv6() {
        format!("[{ip}]")
    } else {
        ip.to_string()
    };
    if let Some(ref creds) = credentials {
        cmd.args(super::provision::ssh_options(creds, &ip.to_string()).map_err(|e| e.to_string())?);
        if let Some(bind) = source {
            cmd.arg("-o").arg(format!("BindAddress={bind}"));
        }
    } else if let Some(identity) = dirs::home_dir()
        .map(|p| p.join(r".ssh\relaypilot"))
        .filter(|p| p.is_file())
    {
        cmd.arg("-i").arg(identity).args(["-o", "IdentitiesOnly=yes"]);
    }
    // Do not let wildcard Host/ProxyCommand settings redirect a verified mesh destination.
    if credentials.is_none() {
        cmd.args([
            "-F",
            "none",
            "-o",
            "PreferredAuthentications=publickey",
            "-o",
            "StrictHostKeyChecking=ask",
        ]);
    }
    cmd.creation_flags(CREATE_NEW_CONSOLE)
        .arg(format!("{user}@{host}"))
        .spawn()
        .map(|_| ())
        .map_err(|_| "Cannot launch the Windows OpenSSH Client. Check Optional Features.".into())
}

pub(super) async fn launch(
    kind: &str,
    ip: &str,
    username: &str,
    credentials: Option<super::Credentials>,
    folder: Option<String>,
    source: Option<std::net::Ipv4Addr>,
) -> Result<(), String> {
    let ip = mesh_ip(ip).ok_or("Invalid mesh IP")?;
    if kind != "rdp" && !valid_username(username) {
        return Err("Enter a valid SSH username.".into());
    }
    #[cfg(windows)]
    {
        let kind = kind.to_owned();
        let user = username.to_owned();
        tokio::task::spawn_blocking(move || launch_session(&kind, ip, &user, credentials, folder.as_deref(), source))
            .await
            .map_err(|_| "Unable to launch the remote application")?
    }
    #[cfg(not(windows))]
    {
        let _ = (kind, ip, credentials, folder, source);
        Err("RelayPilot mesh requires Windows".into())
    }
}

#[cfg(test)]
mod tests {
    use super::{
        auth_url, check_preferences, mesh_ip, parse_ping, parse_status, project_folder, server_url, valid_username,
    };
    use serde_json::json;

    #[test]
    fn project_paths_are_data_only() {
        let authority = "ssh-remote+test@100.64.0.1";
        assert_eq!(
            super::project_uri(authority, r"C:\work\a.b #1").unwrap(),
            "vscode-remote://ssh-remote+test@100.64.0.1/C:/work/a.b%20%231"
        );
        assert_eq!(
            super::project_uri(authority, "/srv/图/%2E").unwrap(),
            "vscode-remote://ssh-remote+test@100.64.0.1/srv/%E5%9B%BE/%252E"
        );
        assert_eq!(project_folder(r"C:\工作区\Project 1").unwrap(), "C:/工作区/Project 1");
        assert_eq!(project_folder("/srv/my project").unwrap(), "/srv/my project");
        for path in [
            "",
            "--remote=other",
            "relative",
            "https://other",
            "/a/../b",
            r"\\server\folder",
            "C:local",
            "/a\nb",
            "/x:x",
        ] {
            assert!(project_folder(path).is_err(), "{path:?}");
        }
    }

    #[test]
    fn stopped_client_uses_only_the_selected_profile_without_ip_addresses() -> Result<(), String> {
        let prefs = super::read_preferences(
            &serde_json::to_vec(&json!({
                "ControlURL": "https://control.example/", "RouteAll": false, "CorpDNS": false,
                "ExitNodeID": "", "ExitNodeIP": "", "ForceDaemon": true,
                "Config": {"NodeID":"saved", "UserProfile":{"ID":7}}
            }))
            .map_err(|e| e.to_string())?,
        )?;
        assert!(prefs.unattended);
        let profiles = json!([{"selected":false,"tailnet":"other"}, {"selected":true,"tailnet":"lab.example"}]);
        let stopped = json!({"BackendState":"Stopped","Self":null});
        let (id, account, network) = super::stopped_identity(&stopped, &prefs, &profiles)?;
        assert_eq!(id, "saved");
        assert_eq!(
            super::scope_for(account, &network, &prefs.controller)?,
            "6312eb616feb99d9ad9b26375dda17b6247d2f2338292ba924646bdbc991e32a"
        );
        assert!(super::stopped_identity(&stopped, &prefs, &json!([])).is_err());
        assert!(super::stopped_identity(&json!({"Self":{"ID":"other"}}), &prefs, &profiles).is_err());
        assert!(super::stopped_identity(&json!({"Self":{"UserID":8}}), &prefs, &profiles).is_err());
        Ok(())
    }

    #[test]
    fn status_exposes_only_mesh_addresses_and_an_active_path() -> Result<(), String> {
        let raw = json!({
            "BackendState": "Running",
            "AuthURL": "never-export",
            "Self": { "ID": "self", "TailscaleIPs": ["100.64.0.1"] },
            "Peer": {
                "nodekey:never-export": {
                    "ID": "abc", "HostName": "laptop", "OS": "windows", "Online": true,
                    "TailscaleIPs": ["100.127.0.1", "fd7a:115c:a1e0::5", "10.1.1.1"],
                    "Active": true, "CurAddr": "192.0.2.1:1234", "Relay": "ord"
                },
                "second": {
                    "ID": "def", "HostName": "tablet", "TailscaleIPs": ["100.64.0.3"],
                    "Online": true, "Expired": true, "Relay": "ord", "ExitNode": true
                }
            }
        });
        let status = parse_status(&raw)?;
        assert_eq!(status.state, "running");
        assert!(status.exit_node);
        assert_eq!(status.peers[0].id, "abc");
        assert_eq!(status.peers[0].ips, ["100.127.0.1", "fd7a:115c:a1e0::5"]);
        assert_eq!(status.peers[0].path, "direct");
        assert_eq!(status.peers[1].path, "unknown");
        assert!(!status.peers[1].online);
        let public = serde_json::to_string(&status).map_err(|e| e.to_string())?;
        assert!(!public.contains("never-export") && !public.contains("192.0.2.1"));
        assert_eq!(
            parse_status(&json!({"BackendState":"NeedsLogin","Peer":null}))?.state,
            "login"
        );
        assert_eq!(parse_status(&json!({"BackendState":"NoState"}))?.state, "starting");
        assert!(parse_status(&json!({})).is_err());
        let account = json!({"Self":{"UserID":27}});
        let scope = super::identity_scope(&account, "https://a.example/")?;
        assert_eq!(scope, super::identity_scope(&account, "https://a.example")?);
        assert_ne!(scope, super::identity_scope(&account, "https://b.example")?);
        assert!(super::identity_scope(&json!({}), "https://a.example").is_err());
        Ok(())
    }

    #[test]
    fn refuses_route_conflicts_and_incomplete_preferences() {
        let base = json!({"ControlURL":"https://a.example","RouteAll":false,"CorpDNS":false,"ExitNodeID":"","ExitNodeIP":"","AdvertiseRoutes":null});
        assert!(check_preferences(base.to_string().as_bytes()).is_ok());
        assert!(check_preferences(b"{}").is_err());
        for (field, value) in [
            ("ExitNodeID", json!("node")),
            ("ExitNodeIP", json!("100.64.0.2")),
            ("AutoExitNode", json!("any")),
            ("AdvertiseRoutes", json!(["10.0.0.0/8"])),
            ("RouteAll", json!(true)),
            ("CorpDNS", json!(true)),
        ] {
            let mut changed = base.clone();
            changed[field] = value;
            assert_eq!(
                super::read_preferences(changed.to_string().as_bytes()).is_ok_and(|prefs| prefs.needs_isolation()),
                matches!(field, "RouteAll" | "CorpDNS"),
                "{field}"
            );
            assert!(check_preferences(changed.to_string().as_bytes()).is_err(), "{field}");
        }
    }

    #[test]
    fn only_opens_an_authentication_url_from_the_selected_https_origin() -> Result<(), String> {
        let origin = server_url("https://mesh.example:8443/").ok_or("Missing server")?;
        assert!(auth_url("https://mesh.example:8443/register/123", &origin).is_some());
        for value in [
            "https://mesh.example/other",
            "https://mesh.example:8443@other.example",
            "file:///tmp",
        ] {
            assert!(auth_url(value, &origin).is_none());
        }
        for value in [
            "http://host",
            "https://",
            "https://user:secret@host",
            "https://host/path",
            "https://host?x",
            "https://host#f",
            "https://host\\",
            "https://host:65536",
            "https://host:",
        ] {
            assert!(server_url(value).is_none(), "{value}");
        }
        Ok(())
    }

    #[test]
    fn validation_rejects_options_and_non_mesh_destinations() {
        assert!(valid_username("_x.y-9") && valid_username(&"a".repeat(64)));
        for invalid in ["", "-o", ".name", "user@host", "a b", "x|y", "user:22", &"a".repeat(65)] {
            assert!(!valid_username(invalid));
        }
        for invalid in ["100.63.0.0", "100.128.0.1", "127.0.0.1", "fd7a:115c:a1e1::1", "--help"] {
            assert!(mesh_ip(invalid).is_none());
        }
    }

    #[test]
    fn ping_distinguishes_a_relay_from_the_latest_direct_pong_without_exporting_endpoints() {
        let relay = "pong from laptop (100.64.0.1) via DERP(ord) in 39ms\n";
        assert_eq!(parse_ping(relay.as_bytes()).as_deref(), Some("relay · 39ms"));
        let both = format!("{relay}pong from laptop (100.64.0.1) via [2001:db8::2]:41641 in 3ms\n");
        assert_eq!(parse_ping(both.as_bytes()).as_deref(), Some("direct · 3ms"));
        assert!(parse_ping(b"ping timed out").is_none());
    }
}
