use super::{
    ComponentAction, ComponentOutcome, ExternalComponentId, inspect,
    manage::{self, Plan},
    marketplace, paths, portal,
};
use crate::cmd::CmdResult;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use deelevate::{PrivilegeLevel, Token};
use std::{path::PathBuf, process::Stdio, time::Duration};
use tauri_plugin_dialog::DialogExt as _;
use tokio::process::Command;
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

const USER_SCRIPT: &str = r#"
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$WarningPreference='SilentlyContinue'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$env:PSModulePath="$PSHOME\Modules"
$env:Path="$env:SystemRoot\System32;$env:SystemRoot;$PSHOME"
"#;

fn require_normal_user() -> CmdResult {
    if !matches!(
        Token::with_current_process().and_then(|t| t.privilege_level()),
        Ok(PrivilegeLevel::NotPrivileged)
    ) {
        return Err("请以普通用户身份启动 RelayPilot，再管理当前用户的应用。".into());
    }
    Ok(())
}

async fn pick_installer(app: &tauri::AppHandle) -> CmdResult<Option<PathBuf>> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("aTrust · Windows")
        .add_filter("aTrust", &["exe"])
        .pick_file(move |file| {
            let _ = tx.send(file);
        });
    let Some(file) = rx.await.map_err(|_| "无法打开文件选择窗口。")? else {
        return Ok(None);
    };
    let path = file.into_path().map_err(|_| "仅支持本机的 aTrust 安装程序。")?;
    if !paths::local(&path) || !path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("exe")) {
        return Err("请选择本机的 aTrust 官方 EXE 安装包。".into());
    }
    Ok(Some(path))
}

fn settings(uri: &'static str) -> CmdResult<ComponentOutcome> {
    Command::new(paths::windows_dir()?.join("explorer.exe"))
        .arg(uri)
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|_| "无法打开 Windows 设置。")?;
    Ok(ComponentOutcome::OpenedSettings)
}

enum CampusPackage {
    Local(PathBuf),
    Portal(portal::Download),
}

enum ActionInput<'a> {
    None,
    Campus(&'a CampusPackage, Option<&'a str>),
    Extension(&'a str),
}

pub(super) fn extension_target(installed: Option<&str>, offered: Option<String>) -> CmdResult<Option<String>> {
    let before = installed
        .and_then(marketplace::version)
        .ok_or("无法读取 Remote - SSH 本机版本，已停止更新。")?;
    let target = offered
        .as_deref()
        .and_then(marketplace::version)
        .ok_or("无法确认与本机 VS Code 兼容的 Remote - SSH 稳定版，未下载扩展。请检查扩展市场连接和编辑器版本。")?;
    Ok(offered.filter(|_| target > before))
}

async fn user_action(
    script: &str,
    id: ExternalComponentId,
    action: ComponentAction,
    input: ActionInput<'_>,
) -> CmdResult<ComponentOutcome> {
    let source = format!("{USER_SCRIPT}\n{script}");
    let encoded = STANDARD.encode(source.encode_utf16().flat_map(u16::to_le_bytes).collect::<Vec<_>>());
    let name = match id {
        ExternalComponentId::Code => "code",
        ExternalComponentId::Tailscale => "tailscale",
        ExternalComponentId::Extension => "extension",
        ExternalComponentId::Campus => "campus",
        _ => return Err("不支持此组件操作。".into()),
    };
    let verb = match action {
        ComponentAction::Install => "install",
        ComponentAction::Update => "update",
        ComponentAction::Uninstall => "uninstall",
    };
    let mut command = Command::new(paths::powershell()?);
    match input {
        ActionInput::None => {}
        ActionInput::Extension(target) => {
            command.env("RELAY_EXTENSION_TARGET", target);
        }
        ActionInput::Campus(package, current) => {
            let (source, path, expected) = match package {
                CampusPackage::Local(file) => ("local", file.as_path(), None),
                CampusPackage::Portal(download) => ("portal", download.path(), download.expected.as_deref()),
            };
            command
                .env("RELAY_CAMPUS_INSTALLER", path)
                .env("RELAY_CAMPUS_SOURCE", source)
                .env("RELAY_CAMPUS_EXPECTED", expected.unwrap_or_default())
                .env("RELAY_CAMPUS_CURRENT", current.unwrap_or_default());
        }
    }
    command
        .args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &encoded])
        .current_dir(paths::system_dir()?)
        .env("RELAY_COMPONENT_ID", name)
        .env("RELAY_ATRUST", paths::atrust().unwrap_or_default())
        .env("RELAY_COMPONENT_ACTION", verb)
        .env("RELAY_VSCODE", paths::vscode().unwrap_or_default())
        .stdin(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .kill_on_drop(true);
    // Keep the installer interactive. Only the PowerShell host has no console.
    let result = tokio::time::timeout(Duration::from_secs(1200), command.output())
        .await
        .map_err(|_| "等待组件超时，安装程序可能仍在运行。请先检查安装状态。")?
        .map_err(|_| "无法启动组件管理程序。")?;
    if !result.status.success() {
        let message = match id {
            ExternalComponentId::Extension => {
                "无法管理扩展。请确认已安装受支持的微软 VS Code 稳定版，并检查扩展市场连接。"
            }
            ExternalComponentId::Campus if action == ComponentAction::Uninstall => {
                "aTrust 卸载未完成，请检查厂商提示或使用 Windows 已安装的应用。"
            }
            ExternalComponentId::Campus
                if String::from_utf8_lossy(&result.stderr).contains("RELAY_CAMPUS_VERSION_MISMATCH") =>
            {
                "安装包与南大门户公布的 aTrust 稳定版本不一致，已停止更新。请稍后重新检查。"
            }
            ExternalComponentId::Campus
                if String::from_utf8_lossy(&result.stderr).contains("RELAY_CAMPUS_VERSION_UNKNOWN") =>
            {
                "无法比较 aTrust 的安装包和本机版本，已停止更新。请核对学校发布的版本或选择本地安装包。"
            }
            ExternalComponentId::Campus => {
                "无法验证或启动 aTrust 安装包。请使用学校提供、带深信服有效签名的 Windows 安装程序。"
            }
            _ => "WinGet 操作未完成。请检查 Windows 应用安装程序、软件源和安装范围，关闭相关程序后重试。",
        };
        return Err(message.into());
    }
    serde_json::from_slice(&result.stdout).map_err(|_| "未能确认组件操作结果，请刷新本机状态。".into())
}

pub(super) async fn run(
    app: &tauri::AppHandle,
    id: ExternalComponentId,
    action: ComponentAction,
    local_package: bool,
) -> CmdResult<ComponentOutcome> {
    use ExternalComponentId::*;
    if local_package && (id != Campus || action == ComponentAction::Uninstall) {
        return Err("仅限 aTrust 安装或更新时选择本地安装包。".into());
    }
    let _mesh = if matches!(id, Tailscale | SshClient | SshServer) {
        Some(crate::mesh::component_guard(id, action).await?)
    } else {
        None
    };
    let rows = inspect().await?;
    let plan = manage::plan(&rows, id, action)?;
    if plan != Plan::Capability {
        require_normal_user()?;
    }
    match plan {
        Plan::Capability => crate::mesh::change_ssh(id, action).await,
        Plan::CampusUninstaller => {
            match user_action(include_str!("campus-remove.ps1"), id, action, ActionInput::None).await? {
                ComponentOutcome::OpenedSettings => settings("ms-settings:appsfeatures"),
                outcome => Ok(outcome),
            }
        }
        Plan::WindowsUpdate => settings("ms-settings:windowsupdate"),
        Plan::Package => user_action(include_str!("package.ps1"), id, action, ActionInput::None).await,
        Plan::Extension => {
            let target;
            let input = if action == ComponentAction::Update {
                let installed = |id| {
                    rows.iter()
                        .find(|item| item.id == id)
                        .and_then(|item| item.version.as_deref())
                };
                let editor = installed(Code).ok_or("无法读取 VS Code 版本，已停止扩展更新。")?;
                let latest = marketplace::latest(Some(editor)).await;
                let Some(newer) = extension_target(installed(Extension), latest)? else {
                    return Ok(ComponentOutcome::UpToDate);
                };
                target = newer;
                ActionInput::Extension(&target)
            } else {
                ActionInput::None
            };
            user_action(include_str!("extension.ps1"), id, action, input).await
        }
        Plan::CampusInstaller => {
            let version = |rows: Vec<super::ExternalComponent>| {
                rows.into_iter()
                    .find(|row| row.id == Campus)
                    .and_then(|row| row.version)
            };
            let previous = version(rows);
            let package = if local_package {
                let Some(file) = pick_installer(app).await? else {
                    return Ok(ComponentOutcome::Cancelled);
                };
                CampusPackage::Local(file)
            } else {
                let target = if action == ComponentAction::Update {
                    let Some(release) = portal::check_update(previous.as_deref()).await? else {
                        return Ok(ComponentOutcome::UpToDate);
                    };
                    Some(release)
                } else {
                    None
                };
                CampusPackage::Portal(portal::download(target).await?)
            };
            // A large download or file picker can outlive a change made by another installer.
            let fresh = inspect().await?;
            manage::plan(&fresh, id, action)?;
            if version(fresh) != previous {
                return Err("下载或选择文件期间 aTrust 版本发生变化，请刷新后重试。".into());
            }
            user_action(
                include_str!("campus.ps1"),
                id,
                action,
                ActionInput::Campus(&package, previous.as_deref()),
            )
            .await
        }
    }
}

#[cfg(test)]
#[test]
fn only_offer_newer_stable_extensions() {
    let offer = |current, available: &str| extension_target(current, Some(available.to_owned()));
    assert_eq!(offer(Some("0.99.0"), "0.128.0").unwrap().as_deref(), Some("0.128.0"));
    assert!(offer(Some("0.128.0"), "0.128.0").unwrap().is_none());
    assert!(offer(Some("0.129.1"), "0.128.0").unwrap().is_none());
    assert!(offer(None, "0.128.0").is_err());
    assert!(offer(Some("0.99.0"), "0.128.0 --force").is_err());
    assert!(extension_target(Some("0.99.0"), None).is_err());
}

#[cfg(test)]
#[tokio::test]
#[ignore = "downloads the full public NJU Windows installer and checks its signature without launching it"]
async fn verify_nju_download() {
    use sha2::{Digest as _, Sha256};
    use std::io::Read as _;

    let current = inspect()
        .await
        .unwrap()
        .into_iter()
        .find(|item| item.id == ExternalComponentId::Campus)
        .and_then(|item| item.version);
    let target = portal::latest().await.expect("read NJU Windows stable version");
    let file = portal::download(Some(target))
        .await
        .expect("download from the NJU portal");
    let path = file.path().to_owned();
    let mut hash = Sha256::new();
    {
        let mut stream = std::fs::File::open(&path).unwrap();
        let mut block = vec![0; 256 * 1024];
        loop {
            let n = stream.read(&mut block).unwrap();
            if n == 0 {
                break;
            }
            hash.update(&block[..n]);
        }
        print!("NJU download: {} bytes, SHA256 ", stream.metadata().unwrap().len());
        for byte in hash.finalize() {
            print!("{byte:02x}");
        }
        println!();
    }

    // Remove the launch statement entirely, leaving the staging, signature and version checks intact.
    let script = include_str!("campus.ps1");
    let launch = script
        .lines()
        .find(|line| line.contains("$process = Start-Process"))
        .unwrap();
    let verify = script.replace(launch, "$process = [pscustomobject]@{ExitCode=1602}");
    assert!(!verify.contains("Start-Process"));
    let action = if current.is_some() {
        ComponentAction::Update
    } else {
        ComponentAction::Install
    };
    let package = CampusPackage::Portal(file);
    let outcome = user_action(
        &verify,
        ExternalComponentId::Campus,
        action,
        ActionInput::Campus(&package, current.as_deref()),
    )
    .await
    .expect("validate product and Authenticode signature");
    println!("Local version: {current:?}, verification result: {outcome:?}");
    assert!(matches!(
        outcome,
        ComponentOutcome::UpToDate | ComponentOutcome::Cancelled
    ));
    drop(package);
    assert!(!path.exists());
    assert!(!path.parent().unwrap().exists());
}
