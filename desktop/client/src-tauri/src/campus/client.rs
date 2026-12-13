use super::MONITOR;
use crate::{cmd::CmdResult, core::handle::Handle};
use std::{
    os::windows::fs::OpenOptionsExt as _,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use windows_sys::Win32::{Storage::FileSystem::FILE_SHARE_READ, System::Threading::CREATE_NO_WINDOW};
use winreg::{RegKey, enums::HKEY_LOCAL_MACHINE};

fn machine_dir(key: &RegKey, name: &str) -> Option<PathBuf> {
    let value: String = key.get_value(name).ok()?;
    let path = PathBuf::from(&value);
    (path.is_absolute() && !value.starts_with(r"\\")).then_some(path)
}

pub(super) fn powershell() -> Option<PathBuf> {
    let key = RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion")
        .ok()?;
    Some(machine_dir(&key, "SystemRoot")?.join(r"System32\WindowsPowerShell\v1.0\powershell.exe"))
}

pub(super) fn path() -> Option<PathBuf> {
    // Use the machine-installed tray binary, never a user-provided shortcut or command line.
    let key = RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey(r"SOFTWARE\Microsoft\Windows\CurrentVersion")
        .ok()?;
    ["ProgramFilesDir (x86)", "ProgramFilesDir"]
        .into_iter()
        .filter_map(|name| machine_dir(&key, name))
        .map(|root| root.join(r"Sangfor\aTrust\aTrustTray\aTrustTray.exe"))
        .find(|exe| exe.is_file())
}

pub(super) async fn launch(exe: &Path, generation: Option<u64>) -> CmdResult {
    static OPENING: AtomicBool = AtomicBool::new(false);
    if OPENING.swap(true, Ordering::AcqRel) {
        return Err("正在打开 aTrust，请稍候。".into());
    }
    scopeguard::defer! { OPENING.store(false, Ordering::Release); }

    // Prevent replacement between the publisher check and CreateProcess.
    let _image = std::fs::File::options()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(exe)
        .map_err(|_| "无法读取 aTrust，请检查客户端是否已安装。")?;
    let verifier = powershell().ok_or("无法定位 Windows PowerShell。")?;
    let signature = tokio::time::timeout(
        Duration::from_secs(10),
        tokio::process::Command::new(verifier)
            .args(["-NoProfile", "-NonInteractive", "-Command", include_str!("verify.ps1")])
            .env("RELAY_ATRUST_EXE", exe)
            .creation_flags(CREATE_NO_WINDOW)
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "aTrust 签名校验超时，请稍后重试。")?
    .map_err(|_| "无法校验 aTrust 的数字签名。")?;
    if !signature.status.success() {
        return Err("aTrust 发布者校验未通过，请从南京大学官方入口重新安装。".into());
    }
    if generation.is_some_and(|value| MONITOR.lock().generation != value) || Handle::global().is_exiting() {
        return Err("已取消启动 aTrust。".into());
    }
    std::process::Command::new(exe)
        .env_remove("ELECTRON_RUN_AS_NODE")
        .current_dir(exe.parent().ok_or("未找到 aTrust 安装目录。")?)
        .spawn()
        .map(|_| ())
        .map_err(|_| "无法启动 aTrust，请检查客户端是否已安装。".into())
}
