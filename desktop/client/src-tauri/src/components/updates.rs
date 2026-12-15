use serde::Serialize;
use serde_json::Value;
use std::time::Duration;

const TAILSCALE: &str = "https://pkgs.tailscale.com/stable/?mode=json&os=windows";
const CODE: &str = "https://update.code.visualstudio.com/api/releases/stable?released=true";

#[derive(Default, Serialize, specta::Type)]
pub struct ComponentUpdates {
    tailscale: Option<String>,
    code: Option<String>,
    campus: Option<String>,
    extension: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, serde::Deserialize, Serialize, specta::Type, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SshUpdateStatus {
    Available,
    NotListed,
    #[default]
    Unavailable,
}

#[derive(Clone, Debug, Default, serde::Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WindowsSshUpdates {
    pub(super) ssh_client: SshUpdateStatus,
    pub(super) ssh_server: SshUpdateStatus,
}

#[cfg(windows)]
async fn search_windows_updates() -> Option<WindowsSshUpdates> {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use std::process::Stdio;

    // Both capabilities share one read-only WUA search. Let the other feeds
    // complete independently of a slow or policy-disabled Windows Update service.
    static SEARCH: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = SEARCH.try_lock().ok()?;
    let script = include_str!("ssh-updates.ps1");
    let encoded = STANDARD.encode(script.encode_utf16().flat_map(u16::to_le_bytes).collect::<Vec<_>>());
    let output = tokio::time::timeout(
        Duration::from_secs(40),
        tokio::process::Command::new(super::paths::powershell().ok()?)
            .args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &encoded])
            .current_dir(super::paths::system_dir().ok()?)
            .stdin(Stdio::null())
            .creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW)
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    if !output.status.success() {
        return None;
    }
    serde_json::from_slice(&output.stdout).ok()
}

pub(super) async fn windows_ssh() -> WindowsSshUpdates {
    #[cfg(windows)]
    return super::SSH_UPDATES
        .read(|_, _| false, search_windows_updates)
        .await
        .unwrap_or_default();
    #[cfg(not(windows))]
    WindowsSshUpdates::default()
}

async fn extension() -> Option<String> {
    #[cfg(windows)]
    {
        // Only the version suggestion can use a recent display scan. Installation always rechecks.
        let inventory = super::INVENTORY
            .read(|rows, age| rows.is_ok() && age < Duration::from_secs(5), super::inspect)
            .await
            .ok()?;
        let editor = inventory
            .iter()
            .find(|row| row.id == super::ExternalComponentId::Code)?;
        let code = match editor.state {
            super::ComponentState::Installed => Some(editor.version.as_deref()?),
            super::ComponentState::Missing => None,
            _ => return None,
        };
        super::marketplace::latest(code).await
    }
    #[cfg(not(windows))]
    None
}

fn version(value: &Value) -> Option<String> {
    let text = value.as_str()?;
    let mut parts = text.split('.');
    for _ in 0..3 {
        let part = parts.next()?;
        if part.is_empty() || part.len() > 9 || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
    }
    parts.next().is_none().then(|| text.to_owned())
}

fn parse(tailscale: Option<Value>, code: Option<Value>) -> ComponentUpdates {
    ComponentUpdates {
        tailscale: tailscale.and_then(|data| version(data.get("Version")?)),
        code: code.and_then(|data| version(data.get(0)?)),
        ..ComponentUpdates::default()
    }
}

pub(super) async fn fetch(client: &reqwest::Client, url: &'static str) -> Option<Value> {
    read_json(client.get(url).send().await.ok()?).await
}

pub(super) async fn read_json(mut response: reqwest::Response) -> Option<Value> {
    const LIMIT: usize = 64 * 1024;
    if !response.status().is_success() || response.content_length().is_some_and(|size| size > LIMIT as u64) {
        return None;
    }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if chunk.len() > LIMIT - data.len() {
            return None;
        }
        data.extend_from_slice(&chunk);
    }
    #[cfg(test)]
    eprintln!("{}: {} JSON bytes", response.url().path(), data.len());
    serde_json::from_slice(&data).ok()
}

pub(super) async fn check() -> ComponentUpdates {
    let Ok(client) = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(8))
        .build()
    else {
        return ComponentUpdates::default();
    };
    // Only metadata is fetched here. No local versions leave the device.
    let campus = async {
        #[cfg(windows)]
        return super::portal::latest().await.map(|r| r.version);
        #[cfg(not(windows))]
        None
    };
    let (tailscale, code, campus, extension) =
        tokio::join!(fetch(&client, TAILSCALE), fetch(&client, CODE), campus, extension());
    ComponentUpdates {
        campus,
        extension,
        ..parse(tailscale, code)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn select_stable_releases_independently() {
        let ts = json!({"Version":"1.2.3", "URL":"ignored"});
        let code = json!(["1.101.0", "1.99.0"]);
        let both = parse(Some(ts.clone()), Some(code.clone()));
        assert_eq!(both.tailscale.as_deref(), Some("1.2.3"));
        assert_eq!(both.code.as_deref(), Some("1.101.0"));
        assert!(parse(Some(ts), None).tailscale.is_some());
        let single = parse(Some(json!({})), Some(code));
        assert!(single.tailscale.is_none());
        assert!(single.code.is_some());
        assert!(parse(None, Some(json!([]))).code.is_none());
    }

    #[test]
    fn reject_unexpected_version_metadata() {
        for bad in [
            "",
            "0.1",
            "1.2.3.4",
            "v1.2.3",
            "1.2.3-pre",
            "1.2.",
            "1.-2.3",
            "https://example.org",
        ] {
            assert!(version(&json!(bad)).is_none());
        }
        assert!(version(&json!(123)).is_none());
    }

    #[test]
    fn ssh_results_distinguish_unlisted_from_failed_checks() {
        let status: WindowsSshUpdates = serde_json::from_value(json!({
            "sshClient": "available", "sshServer": "notListed"
        }))
        .unwrap();
        assert_eq!(status.ssh_client, SshUpdateStatus::Available);
        assert_eq!(status.ssh_server, SshUpdateStatus::NotListed);
        assert_eq!(
            serde_json::to_value(WindowsSshUpdates::default()).unwrap(),
            json!({"sshClient": "unavailable", "sshServer": "unavailable"})
        );
        assert!(serde_json::from_value::<WindowsSshUpdates>(json!({"sshClient":"available"})).is_err());
    }

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "reads the component inventory, stable feeds and Windows Update metadata, never downloads packages"]
    async fn verify_ssh_metadata() {
        use super::super::{ExternalComponentId, check_component_updates, check_windows_ssh_updates, inspect, windows};
        use std::time::Instant;

        let inventory = inspect().await.unwrap();
        for item in &inventory {
            if matches!(
                item.id,
                ExternalComponentId::Code
                    | ExternalComponentId::Extension
                    | ExternalComponentId::SshClient
                    | ExternalComponentId::SshServer
            ) {
                println!(
                    "Inventory: {:?} {:?} {:?} standalone={}",
                    item.id, item.state, item.version, item.standalone
                );
            }
        }
        let start = Instant::now();
        let (feeds, ssh) = tokio::join!(
            async {
                let result = check_component_updates().await;
                println!(
                    "Release metadata in {} ms: {}",
                    start.elapsed().as_millis(),
                    serde_json::to_string(&result).unwrap()
                );
                result
            },
            async {
                let result = check_windows_ssh_updates().await;
                println!(
                    "Windows Update in {} ms: {}",
                    start.elapsed().as_millis(),
                    serde_json::to_string(&result).unwrap()
                );
                result
            }
        );
        assert_ne!(ssh.ssh_client, SshUpdateStatus::Unavailable);
        assert_ne!(ssh.ssh_server, SshUpdateStatus::Unavailable);
        let release = feeds.extension.expect("Compatible Remote - SSH metadata");
        let current = inventory
            .iter()
            .find(|row| row.id == ExternalComponentId::Extension)
            .and_then(|row| row.version.as_deref());
        if let Some(installed) = current {
            let offer = windows::extension_target(Some(installed), Some(release.clone())).unwrap();
            println!("Remote - SSH newer compatible version: {offer:?}");
        }
        assert!(
            windows::extension_target(Some(&release), Some(release.clone()))
                .unwrap()
                .is_none()
        );
        assert_eq!(
            windows::extension_target(Some("0.0.0"), Some(release.clone())).unwrap(),
            Some(release)
        );
    }

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "checks the live NJU stable Windows feed and update decision without requesting any installer"]
    async fn verify_nju_version_check() {
        use super::super::{ExternalComponentId, inspect, portal};
        let current = inspect()
            .await
            .unwrap()
            .into_iter()
            .find(|row| row.id == ExternalComponentId::Campus)
            .and_then(|row| row.version);
        let updates = check().await;
        let stable = updates.campus.expect("missing NJU Windows metadata");
        println!("Component check: local {current:?}, NJU stable {stable}");
        assert!(portal::check_update(Some(&stable)).await.unwrap().is_none());
        println!("Matching version: UpToDate, no package requested");
        if let Some(local) = current.filter(|v| *v != stable) {
            let offer = portal::check_update(Some(&local)).await.unwrap();
            println!("Local update offer: {:?}", offer.map(|release| release.version));
        }
        let offer = portal::check_update(Some("0.0.0.0")).await.unwrap().unwrap();
        assert_eq!(offer.version, stable);
        println!("Older version: stable update available, no package requested");
    }

    #[tokio::test]
    #[ignore = "requests public release metadata from Tailscale, Microsoft and NJU"]
    async fn check_public_feeds() {
        let updates = check().await;
        assert!(updates.tailscale.is_some(), "Tailscale feed unavailable");
        assert!(updates.code.is_some(), "VS Code feed unavailable");
    }
}
