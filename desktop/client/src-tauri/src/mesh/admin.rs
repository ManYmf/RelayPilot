//! Only the short-lived helper is elevated. No downloaded scripts, command text or
//! filesystem paths are accepted from the UI or from the peer.
use super::{
    exchange::{Endpoint, nonce, read_frame, valid_key, valid_nonce, write_frame},
    setup::{self, MeshSetupPhase},
};
use crate::components::paths;
use anyhow::{Context as _, Result, bail, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    os::windows::{
        ffi::OsStrExt as _,
        io::{AsRawHandle as _, FromRawHandle as _, OwnedHandle},
    },
    path::PathBuf,
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt as _, AsyncWriteExt as _, BufReader},
    net::windows::named_pipe::{ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions},
    process::Command,
    time::timeout,
};
use windows_sys::Win32::{
    System::{
        Com::{COINIT_APARTMENTTHREADED, CoInitializeEx, CoUninitialize},
        Pipes::{GetNamedPipeClientProcessId, GetNamedPipeServerProcessId},
        Threading::{
            CREATE_NO_WINDOW, GetProcessId, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
        },
    },
    UI::Shell::{SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW, ShellExecuteExW},
};

#[derive(Serialize, Deserialize, Debug)]
pub(super) enum Request {
    Install,
    Capability(
        crate::components::ExternalComponentId,
        crate::components::ComponentAction,
    ),
    Start,
    Undo,
    EnableRecovery(RecoveryBinding),
    DisableRecovery,
    Prepare(Endpoint, bool),
    Commit(String),
    Abort,
    Finish(Option<RecoveryBinding>),
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(super) struct RecoveryBinding {
    pub(super) local_id: String,
    pub(super) peer_id: String,
    pub(super) peer_ip: String,
    pub(super) scope: String,
}

const MANAGED: &str = concat!(
    include_str!("standalone.ps1"),
    "\n",
    include_str!("recovery.ps1"),
    "\n",
    include_str!("managed.ps1")
);

#[cfg(feature = "mesh-recovery")]
const RECOVERY: &[u8] = include_bytes!("../../sidecar/mesh-recovery.exe");

#[cfg(not(feature = "mesh-recovery"))]
const RECOVERY: &[u8] = &[];

async fn enable_recovery(binding: RecoveryBinding) -> Result<Value> {
    ensure!(
        !RECOVERY.is_empty(),
        "当前构建未包含 SSH 恢复服务。请使用完整的 Windows 安装包。"
    );
    let mut data = serde_json::to_value(binding)?;
    data["action"] = json!("enable-recovery");
    // Only the elevated executable supplies service bytes, never the calling
    // webview, a mutable file next to the app or an IPC payload.
    data["image"] = Value::String(STANDARD.encode(RECOVERY));
    invoke(MANAGED, data, None).await
}

#[derive(Serialize, Deserialize, Debug)]
struct Update {
    phase: MeshSetupPhase,
    percent: Option<u8>,
}

#[derive(Serialize, Deserialize, Debug)]
enum Reply {
    Progress(Update),
    Complete(Result<Value, String>),
}

fn pipe_name(session: &str) -> String {
    format!(r"\\.\pipe\RelayPilot-Setup-{session}")
}

fn executable() -> Result<PathBuf> {
    Ok(dunce::simplified(&std::env::current_exe()?).to_owned())
}

fn elevate(session: &str) -> Result<OwnedHandle> {
    let file = executable()?.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
    let args = format!("--mesh-setup-worker {} {session}\0", std::process::id())
        .encode_utf16()
        .collect::<Vec<_>>();
    let mut info = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC,
        lpVerb: windows_sys::w!("runas"),
        lpFile: file.as_ptr(),
        lpParameters: args.as_ptr(),
        ..Default::default()
    };
    // SAFETY: the null-terminated buffers outlive the synchronous shell call. Keep
    // the returned process handle live until the named-pipe client PID is verified.
    unsafe {
        let com = CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32);
        let ok = ShellExecuteExW(&mut info);
        if com >= 0 {
            CoUninitialize();
        }
        ensure!(
            ok != 0 && !info.hProcess.is_null(),
            "未获得 Windows 管理员授权，请确认 UAC 提示后重试。"
        );
        Ok(OwnedHandle::from_raw_handle(info.hProcess))
    }
}

pub(super) struct Worker {
    pipe: NamedPipeServer,
}

impl Worker {
    pub async fn open() -> Result<Self> {
        let session = nonce()?;
        let pipe = ServerOptions::new()
            .first_pipe_instance(true)
            .max_instances(1)
            .reject_remote_clients(true)
            .create(pipe_name(&session))?;
        let child = tokio::task::spawn_blocking(move || elevate(&session)).await??;
        timeout(Duration::from_secs(25), pipe.connect())
            .await
            .context("启动管理员助手超时。")??;
        let mut pid = 0;
        // SAFETY: both handles are still owned by this function.
        unsafe {
            ensure!(
                GetNamedPipeClientProcessId(pipe.as_raw_handle(), &mut pid) != 0
                    && pid != 0
                    && pid == GetProcessId(child.as_raw_handle()),
                "管理员助手身份不符。"
            );
        }
        Ok(Self { pipe })
    }

    pub async fn request(&mut self, req: Request) -> Result<Value> {
        write_frame(&mut self.pipe, &req).await?;
        // A progress frame must not reset the deadline for the operation.
        timeout(Duration::from_secs(1250), async {
            loop {
                match read_frame(&mut self.pipe).await? {
                    Reply::Progress(update) => setup::phase(update.phase, update.percent),
                    Reply::Complete(result) => return result.map_err(anyhow::Error::msg),
                }
            }
        })
        .await
        .context("等待 Windows 组件超时。")?
    }
}

fn verify_parent(pipe: &NamedPipeClient, parent: u32) -> Result<()> {
    let mut pid = 0;
    let mut path = vec![0_u16; 32768];
    let mut size = path.len() as u32;
    // SAFETY: read-only process query with a bounded path buffer and live handles.
    unsafe {
        ensure!(
            GetNamedPipeServerProcessId(pipe.as_raw_handle(), &mut pid) != 0 && pid == parent && pid != 0,
            "Invalid setup parent"
        );
        let raw = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        ensure!(!raw.is_null(), "Missing parent");
        let process = OwnedHandle::from_raw_handle(raw);
        ensure!(
            QueryFullProcessImageNameW(process.as_raw_handle(), 0, path.as_mut_ptr(), &mut size) != 0,
            "Parent image unavailable"
        );
    }
    ensure!(
        std::path::Path::new(&String::from_utf16(&path[..size as usize])?) == executable()?,
        "Unexpected parent image"
    );
    Ok(())
}

// The data and the compiled-in script are transported separately. Never source
// files from an unelevated directory and never insert input into PowerShell text.
const DRIVER: &str = r#"
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$env:PSModulePath="$PSHOME\Modules"
$env:Path="$env:SystemRoot\System32;$env:SystemRoot;$PSHOME;$env:SystemRoot\System32\OpenSSH"
try {
    $parts=[Console]::In.ReadToEnd().Split('.')
    $request=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($parts[0])) | ConvertFrom-Json
    $source=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($parts[1]))
    & ([ScriptBlock]::Create($source))
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
"#;

async fn invoke(source: &str, data: Value, mut pipe: Option<&mut NamedPipeClient>) -> Result<Value> {
    let system = paths::system_dir().map_err(anyhow::Error::msg)?;
    let mut child = Command::new(paths::powershell().map_err(anyhow::Error::msg)?)
        .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", DRIVER])
        .current_dir(&system)
        .creation_flags(CREATE_NO_WINDOW)
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let bytes = format!(
        "{}.{}",
        STANDARD.encode(serde_json::to_vec(&data)?),
        STANDARD.encode(source)
    );
    let mut input = child.stdin.take().context("缺少系统组件输入流。")?;
    input.write_all(bytes.as_bytes()).await?;
    drop(input);
    let stdout = child.stdout.take().context("缺少系统组件输出流。")?;
    let collect = async {
        let mut lines = BufReader::new(stdout).lines();
        let mut json = String::new();
        while let Some(line) = lines.next_line().await? {
            if let Some(record) = line.strip_prefix("@mesh:") {
                if let (Some(channel), Ok(update)) = (pipe.as_deref_mut(), serde_json::from_str::<Update>(record)) {
                    // If the UI exits, let Windows finish servicing and run the rollback below.
                    if write_frame(channel, &Reply::Progress(update)).await.is_err() {
                        pipe = None;
                    }
                }
            } else {
                json.push_str(&line);
            }
        }
        Ok::<_, std::io::Error>(json)
    };
    let (out, json) = timeout(Duration::from_secs(1200), async {
        tokio::try_join!(child.wait_with_output(), collect)
    })
    .await
    .context("系统组件操作超时。")??;
    if !out.status.success() {
        let text = String::from_utf8_lossy(&out.stderr)
            .trim()
            .chars()
            .take(600)
            .collect::<String>();
        bail!("Windows 配置失败。{text}");
    }
    serde_json::from_str(&json).context("Windows 组件返回了无效状态。")
}

async fn managed(
    action: &str,
    session: &str,
    endpoint: Option<(&Endpoint, bool)>,
    key: Option<&str>,
    pipe: Option<&mut NamedPipeClient>,
) -> Result<Value> {
    let mut data = match endpoint {
        Some((node, standalone)) => {
            node.validate()?;
            let mut fields = serde_json::to_value(node)?;
            fields["program"] = json!(executable()?);
            fields["listener"] = json!(node.listener());
            fields["standalone"] = json!(standalone);
            fields
        }
        None => json!({}),
    };
    data["action"] = json!(action);
    data["session"] = json!(session);
    if let Some(key) = key {
        ensure!(valid_key(key), "Invalid peer key");
        data["peerKey"] = json!(key);
    }
    invoke(MANAGED, data, pipe).await
}

async fn receive(pipe: &mut NamedPipeClient) -> Result<Request> {
    timeout(Duration::from_secs(480), read_frame(pipe)).await?
}

async fn reply(pipe: &mut NamedPipeClient, result: Result<Value>) -> Result<()> {
    let message = Reply::Complete(result.map_err(|e| e.to_string()));
    write_frame(pipe, &message).await
}

// Abort on disconnect, including when the UI exits while waiting for the other PC.
async fn pairing(pipe: &mut NamedPipeClient, session: &str, endpoint: &Endpoint, standalone: bool) -> Result<Value> {
    let selected = Some((endpoint, standalone));
    let host = managed("prepare", session, selected, None, Some(pipe)).await?;
    reply(pipe, Ok(host)).await?;
    match receive(pipe).await? {
        Request::Commit(key) => {
            let done = managed("commit", session, selected, Some(&key), None).await?;
            reply(pipe, Ok(done)).await?;
        }
        Request::Abort => bail!("cancel"),
        _ => bail!("Invalid setup transition"),
    }
    let Request::Finish(recovery) = receive(pipe).await? else {
        bail!("cancel");
    };
    // Both keys and the verified login are already committed. A policy blocking
    // unattended mode must not tear down a working pair on just one computer.
    if let Some(binding) = recovery
        && let Err(err) = enable_recovery(binding).await
    {
        return Ok(json!({"recoveryError": err.to_string()}));
    }
    Ok(json!({}))
}

pub async fn admin_entry() -> Result<()> {
    let args = std::env::args().collect::<Vec<_>>();
    ensure!(args.len() == 4 && valid_nonce(&args[3]), "Invalid setup arguments");
    let session = &args[3];
    // Tokio defaults to SECURITY_IDENTIFICATION, preventing the pipe server
    // from impersonating this elevated process.
    let mut pipe = ClientOptions::new().open(pipe_name(session))?;
    verify_parent(&pipe, args[2].parse()?)?;
    let result = match receive(&mut pipe).await? {
        Request::Install => invoke(include_str!("install.ps1"), json!({}), None).await,
        Request::Capability(id, action) => {
            use crate::components::{
                ComponentAction::{Install, Uninstall},
                ExternalComponentId::{SshClient, SshServer},
            };
            ensure!(
                matches!((id, action), (SshClient | SshServer, Install | Uninstall)),
                "Unsupported Windows capability"
            );
            invoke(
                include_str!("../components/openssh.ps1"),
                json!({ "id": id, "action": action }),
                None,
            )
            .await
        }
        Request::Undo => managed("undo", session, None, None, None).await,
        Request::Start => managed("start", session, None, None, None).await,
        Request::EnableRecovery(binding) => enable_recovery(binding).await,
        Request::DisableRecovery => managed("disable-recovery", session, None, None, None).await,
        Request::Prepare(endpoint, standalone) => match pairing(&mut pipe, session, &endpoint, standalone).await {
            Err(err) => {
                let rollback = managed("abort", session, None, None, None).await;
                match rollback {
                    Ok(_) if err.to_string() == "cancel" => Ok(json!({})),
                    Ok(_) => Err(err),
                    Err(e) => Err(anyhow::anyhow!("{err}；请核对撤销状态。{e}")),
                }
            }
            Ok(info) => Ok(info),
        },
        _ => bail!("Invalid setup request"),
    };
    reply(&mut pipe, result).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn native_driver_treats_data_as_data() -> Result<()> {
        let data = json!({"field":"测试 '; throw 'bad'; #\n\\\"" });
        let r = invoke("$request | ConvertTo-Json -Compress", data.clone(), None).await?;
        assert_eq!(r, data);
        assert!(invoke("throw '拒绝测试'", json!({}), None).await.is_err());
        Ok(())
    }
    #[tokio::test]
    async fn local_pipe_has_verified_parent_and_bounded_protocol() -> Result<()> {
        let name = pipe_name(&nonce()?);
        let mut server = ServerOptions::new()
            .first_pipe_instance(true)
            .reject_remote_clients(true)
            .create(&name)?;
        let mut client = ClientOptions::new().open(&name)?;
        server.connect().await?;
        verify_parent(&client, std::process::id())?;
        assert!(verify_parent(&client, 0).is_err());
        let sample = r#"
[Console]::Out.WriteLine('@mesh:{"phase":"server","percent":47}')
[Console]::Out.WriteLine('@mesh:{"phase":"keys","percent":null}')
Write-Output '{}'
"#;
        let result = invoke(sample, json!({}), Some(&mut client)).await?;
        assert_eq!(result, json!({}));
        let frames = timeout(Duration::from_secs(5), async {
            Ok::<_, anyhow::Error>((read_frame(&mut server).await?, read_frame(&mut server).await?))
        })
        .await??;
        let (Reply::Progress(first), Reply::Progress(second)) = frames else {
            bail!("expected only progress frames before the result");
        };
        assert_eq!((first.phase, first.percent), (MeshSetupPhase::Server, Some(47)));
        assert_eq!((second.phase, second.percent), (MeshSetupPhase::Keys, None));
        write_frame(&mut server, &Request::Finish(None)).await?;
        assert!(matches!(receive(&mut client).await?, Request::Finish(None)));
        Ok(())
    }
}
