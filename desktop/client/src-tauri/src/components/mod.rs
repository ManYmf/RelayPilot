#[cfg(any(windows, test))]
mod manage;
#[cfg(windows)]
mod marketplace;
#[cfg(windows)]
pub(crate) mod paths;
#[cfg(windows)]
mod portal;
#[cfg(any(windows, test))]
mod probe;
mod updates;
#[cfg(windows)]
mod windows;

use crate::cmd::CmdResult;
use serde::{Deserialize, Serialize};
#[cfg(any(windows, test))]
use std::collections::HashSet;
use updates::{ComponentUpdates, WindowsSshUpdates};

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum ExternalComponentId {
    Tailscale,
    Campus,
    SshClient,
    SshServer,
    Code,
    Extension,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum ComponentState {
    Installed,
    Missing,
    Partial,
    Unknown,
}

#[derive(Clone, Debug, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ExternalComponent {
    id: ExternalComponentId,
    state: ComponentState,
    version: Option<String>,
    running: Option<bool>,
    standalone: bool,
}

#[cfg(any(windows, test))]
fn inventory(data: &[u8]) -> Option<Vec<ExternalComponent>> {
    let rows: Vec<ExternalComponent> = serde_json::from_slice(data).ok()?;
    let mut seen = HashSet::new();
    (rows.len() == 6 && rows.iter().all(|row| seen.insert(row.id))).then_some(rows)
}

#[cfg(windows)]
static INVENTORY: probe::Probe<CmdResult<Vec<ExternalComponent>>> = probe::Probe::new();

#[cfg(windows)]
static SSH_UPDATES: probe::Probe<Option<WindowsSshUpdates>> = probe::Probe::new();

#[cfg(windows)]
async fn inspect() -> CmdResult<Vec<ExternalComponent>> {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use std::time::Duration;

    let script = include_str!("inspect.ps1");
    let encoded = STANDARD.encode(script.encode_utf16().flat_map(u16::to_le_bytes).collect::<Vec<_>>());
    let output = tokio::time::timeout(
        Duration::from_secs(15),
        tokio::process::Command::new(paths::powershell()?)
            .args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &encoded])
            .env("RELAY_TS_CLI", paths::tailscale()?)
            .env("RELAY_ATRUST", paths::atrust().unwrap_or_default())
            .env("RELAY_SSH_DIR", paths::ssh_dir()?)
            .env("RELAY_STANDALONE_DIR", paths::standalone_dir()?)
            .env("RELAY_VSCODE", paths::vscode().unwrap_or_default())
            .env("RELAY_EXTENSION_DIR", paths::extensions().unwrap_or_default())
            .creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW)
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "Component inspection timed out")?
    .map_err(|_| "Could not start component inspection")?;
    if !output.status.success() {
        return Err("Could not inspect local components".into());
    }
    inventory(&output.stdout).ok_or_else(|| "Invalid component inventory".into())
}

#[tauri::command]
#[specta::specta]
pub async fn get_external_components() -> CmdResult<Vec<ExternalComponent>> {
    #[cfg(windows)]
    return INVENTORY.read(|_, _| false, inspect).await;
    #[cfg(not(windows))]
    Err("Component inspection requires Windows".into())
}

#[tauri::command]
#[specta::specta]
pub async fn check_component_updates() -> ComponentUpdates {
    updates::check().await
}

#[tauri::command]
#[specta::specta]
pub async fn check_windows_ssh_updates() -> WindowsSshUpdates {
    updates::windows_ssh().await
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, Eq, PartialEq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum ComponentAction {
    Install,
    Update,
    Uninstall,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, Eq, PartialEq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum ComponentOutcome {
    Completed,
    RestartRequired,
    Cancelled,
    OpenedSettings,
    UpToDate,
}

#[cfg(windows)]
pub(crate) struct ComponentChange {
    _guard: tokio::sync::MutexGuard<'static, ()>,
}

#[cfg(windows)]
fn invalidate_probes() {
    INVENTORY.invalidate();
    SSH_UPDATES.invalidate();
}

#[cfg(windows)]
impl Drop for ComponentChange {
    fn drop(&mut self) {
        // Installers may have modified the machine even on error or cancellation.
        invalidate_probes();
    }
}

#[cfg(windows)]
pub(crate) fn begin_change() -> CmdResult<ComponentChange> {
    static CHANGE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let guard = CHANGE.try_lock().map_err(|_| "已有组件正在处理，请等待完成后再试。")?;
    invalidate_probes();
    Ok(ComponentChange { _guard: guard })
}

#[tauri::command]
#[specta::specta]
pub async fn manage_external_component(
    app: tauri::AppHandle,
    id: ExternalComponentId,
    action: ComponentAction,
    local_package: Option<bool>,
) -> CmdResult<ComponentOutcome> {
    #[cfg(windows)]
    {
        let _change = begin_change()?;
        windows::run(&app, id, action, local_package.unwrap_or(false)).await
    }
    #[cfg(not(windows))]
    {
        let _ = (app, id, action, local_package);
        Err("Managing external components requires Windows".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[tokio::test]
    async fn component_changes_are_exclusive_and_invalidate_prior_and_intermediate_scans() {
        let read = |result| INVENTORY.read(|_, _| true, || async move { result });
        assert!(read(Ok(vec![])).await.is_ok());
        let guard = begin_change().unwrap();
        assert!(begin_change().is_err());
        assert!(read(Err("in progress".into())).await.is_err());
        drop(guard);
        assert!(read(Ok(vec![])).await.is_ok());
        assert!(begin_change().is_ok());
    }

    #[test]
    fn require_one_row_per_component() {
        let mut rows = ["tailscale","campus","sshClient","sshServer","code","extension"].map(|id| {
            serde_json::json!({"id": id, "state": "unknown", "standalone": false, "version": null, "running": null})
        });
        let valid = inventory(&serde_json::to_vec(&rows).unwrap()).unwrap();
        assert!(matches!(valid[1].state, ComponentState::Unknown));
        assert!(valid[1].version.is_none());
        assert!(inventory(&serde_json::to_vec(&rows[..5]).unwrap()).is_none());
        rows[1] = rows[0].clone();
        assert!(inventory(&serde_json::to_vec(&rows).unwrap()).is_none());
        rows[1]["id"] = "other".into();
        assert!(inventory(&serde_json::to_vec(&rows).unwrap()).is_none());
        assert!(inventory(b"").is_none());
    }

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "read-only smoke test against local Windows installation"]
    async fn inspect_local_windows() {
        let rows = inspect().await.unwrap();
        assert_eq!(rows.len(), 6);
    }
}
