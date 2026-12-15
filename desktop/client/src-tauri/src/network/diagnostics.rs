use crate::cmd::CmdResult;
use serde::{Deserialize, Serialize};
use std::{
    net::IpAddr,
    time::{Duration, Instant},
};

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DnsCheck {
    ipv4: bool,
    ipv6: bool,
    elapsed_ms: u32,
}

// Explicit user action only. Do not open a connection or retain the answer in logs.
#[tauri::command]
#[specta::specta]
pub async fn diagnose_dns(host: String) -> CmdResult<DnsCheck> {
    if !super::visual::valid_domain(&host) {
        return Err("Invalid host name".into());
    }
    let start = Instant::now();
    let answers = tokio::time::timeout(Duration::from_secs(6), tokio::net::lookup_host((host.as_str(), 443)))
        .await
        .map_err(|_| "DNS timed out")?
        .map_err(|_| "DNS lookup failed")?;
    let mut result = DnsCheck {
        ipv4: false,
        ipv6: false,
        elapsed_ms: start.elapsed().as_millis() as u32,
    };
    for item in answers {
        match item.ip() {
            IpAddr::V4(_) => result.ipv4 = true,
            IpAddr::V6(_) => result.ipv6 = true,
        }
    }
    Ok(result)
}

#[derive(Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NetworkContext {
    names: Vec<String>,
    code_open: bool,
}

#[tauri::command]
#[specta::specta]
pub async fn network_context(networks: bool, editor: bool) -> CmdResult<NetworkContext> {
    if !(networks || editor) {
        return Ok(NetworkContext {
            names: vec![],
            code_open: false,
        });
    }
    #[cfg(windows)]
    {
        use crate::components::paths;
        use std::process::Stdio;
        let output = tokio::time::timeout(
            Duration::from_secs(9),
            tokio::process::Command::new(paths::powershell()?)
                .current_dir(paths::system_dir()?)
                .args(["-NoProfile", "-NonInteractive", "-Command", include_str!("context.ps1")])
                .env("RP_PROFILES", if networks { "1" } else { "0" })
                .env("RP_EDITOR", if editor { "1" } else { "0" })
                .stdin(Stdio::null())
                .creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW)
                .kill_on_drop(true)
                .output(),
        )
        .await
        .map_err(|_| "Network observation timed out")?
        .map_err(|_| "Network observation unavailable")?;
        if !output.status.success() || output.stdout.len() > 16384 {
            return Err("Network observation failed".into());
        }
        let mut result: NetworkContext = serde_json::from_slice(&output.stdout).map_err(|_| "Invalid observation")?;
        result
            .names
            .retain(|s| !s.is_empty() && s.len() <= 256 && !s.chars().any(char::is_control));
        result.names.sort();
        result.names.dedup();
        Ok(result)
    }
    #[cfg(not(windows))]
    Err("Windows network profiles required".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn disabled_triggers_and_invalid_dns_names_do_no_io() {
        let empty = network_context(false, false).await.unwrap();
        assert!(empty.names.is_empty() && !empty.code_open);
        for host in [
            "http://host.example",
            "unsafe.example:22",
            "host.example/path",
            "a@b.example",
            "127.0.0.1",
            "a..b",
        ] {
            assert!(diagnose_dns(host.into()).await.is_err());
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "read-only verification without logging network names"]
    async fn local_observation() {
        let ctx = network_context(true, true).await.unwrap();
        assert!(ctx.names.len() <= 12);
    }
}
