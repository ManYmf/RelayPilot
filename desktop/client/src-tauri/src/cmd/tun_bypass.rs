use super::{CmdResult, StringifyErr as _};
use crate::config::ProfileTunScope;
use crate::feat::{self, TunSettings};
use serde::Serialize;

#[tauri::command]
#[specta::specta]
pub async fn get_tun_settings() -> CmdResult<TunSettings> {
    feat::read_tun_settings().await.stringify_err()
}

#[tauri::command]
#[specta::specta]
pub async fn save_tun_settings(expected: TunSettings, settings: TunSettings) -> CmdResult {
    feat::save_tun_settings(&expected, &settings).await.stringify_err()
}

#[tauri::command]
#[specta::specta]
pub async fn save_profile_tun_scope(profile: String, expected: ProfileTunScope, scope: ProfileTunScope) -> CmdResult {
    feat::save_profile_tun_scope(profile, &expected, scope)
        .await
        .stringify_err()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, specta::Type)]
pub struct TunBypassApp {
    pub name: String,
    pub path: String,
}

#[tauri::command]
#[specta::specta]
#[allow(clippy::missing_const_for_fn)]
pub fn list_tun_bypass_apps() -> Vec<TunBypassApp> {
    collect_running_apps()
}

#[cfg(not(windows))]
const fn collect_running_apps() -> Vec<TunBypassApp> {
    Vec::new()
}

#[cfg(windows)]
fn query_process_image_path(pid: u32) -> Option<String> {
    use windows_sys::Win32::{
        Foundation::CloseHandle,
        System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW},
    };

    if pid <= 4 {
        return None;
    }
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return None;
    }
    scopeguard::defer! {
        unsafe {
            let _ = CloseHandle(handle);
        }
    };

    let mut buffer = [0u16; 1024];
    let mut len = u32::try_from(buffer.len()).ok()?;
    let ok = unsafe { QueryFullProcessImageNameW(handle, 0, buffer.as_mut_ptr(), &mut len) };
    if ok == 0 || len == 0 {
        return None;
    }
    Some(String::from_utf16_lossy(&buffer[..len as usize]))
}

#[cfg(windows)]
fn is_excluded_executable(name_lower: &str, path_lower: &str, system_root_prefix: Option<&str>) -> bool {
    if !name_lower.ends_with(".exe") {
        return true;
    }
    // Exclude RelayPilot's own binaries so users cannot route the proxy core through itself.
    if matches!(
        name_lower,
        "relaypilotdesk.exe"
            | "clash-verge.exe"
            | "verge-mihomo.exe"
            | "verge-mihomo-alpha.exe"
            | "clash-verge-service.exe"
            | "clash-verge-service-install.exe"
            | "clash-verge-service-uninstall.exe"
            | "enableloopback.exe"
    ) {
        return true;
    }
    system_root_prefix.is_some_and(|prefix| path_lower.starts_with(prefix))
}

#[cfg(windows)]
fn collect_running_apps() -> Vec<TunBypassApp> {
    use std::{collections::HashSet, mem, path::Path};
    use windows_sys::Win32::{
        Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
        System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
        },
    };

    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot.is_null() || snapshot == INVALID_HANDLE_VALUE {
        return Vec::new();
    }
    scopeguard::defer! {
        unsafe {
            let _ = CloseHandle(snapshot);
        }
    };

    let system_root_prefix = std::env::var("SystemRoot").ok().map(|root| {
        let mut lower = root.trim_end_matches(['\\', '/']).to_ascii_lowercase();
        lower.push('\\');
        lower
    });

    let mut entry: PROCESSENTRY32W = unsafe { mem::zeroed() };
    entry.dwSize = u32::try_from(mem::size_of::<PROCESSENTRY32W>()).unwrap_or(0);
    if unsafe { Process32FirstW(snapshot, &raw mut entry) } == 0 {
        return Vec::new();
    }

    let mut seen_paths = HashSet::new();
    let mut apps = Vec::new();
    loop {
        if let Some(path) = query_process_image_path(entry.th32ProcessID)
            && let Some(name) = Path::new(&path).file_name().and_then(|n| n.to_str())
        {
            let name_lower = name.to_ascii_lowercase();
            let path_lower = path.to_ascii_lowercase();
            if !is_excluded_executable(&name_lower, &path_lower, system_root_prefix.as_deref())
                && seen_paths.insert(path_lower)
            {
                apps.push(TunBypassApp {
                    name: name.to_owned(),
                    path,
                });
            }
        }
        if unsafe { Process32NextW(snapshot, &raw mut entry) } == 0 {
            break;
        }
    }

    apps.sort_by(|left, right| {
        left.name
            .to_ascii_lowercase()
            .cmp(&right.name.to_ascii_lowercase())
            .then_with(|| left.path.to_ascii_lowercase().cmp(&right.path.to_ascii_lowercase()))
    });
    apps
}
