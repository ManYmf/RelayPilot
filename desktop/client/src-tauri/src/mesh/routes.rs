use super::client::{MeshDevice, mesh_ip};
use serde::Deserialize;
use serde_yaml_ng::{Mapping, Value};
use std::{collections::HashMap, net::IpAddr};

#[derive(Deserialize, Default)]
pub(super) struct Observation {
    pub campus: String,
    pub ssh: String,
    pub paths: HashMap<String, String>,
    pub prefixes: Vec<String>,
    pub verified: bool,
}

#[cfg(windows)]
pub(super) async fn observe(local: Option<&MeshDevice>, peer: Option<&MeshDevice>) -> Option<Observation> {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use std::{sync::LazyLock, time::Duration};
    static SCRIPT: LazyLock<String> = LazyLock::new(|| {
        STANDARD.encode(
            include_str!("observe.ps1")
                .encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect::<Vec<_>>(),
        )
    });
    let ips = |d: Option<&MeshDevice>| d.map(|d| d.ips.join(",")).unwrap_or_default();
    let exe = super::client::windows_dir()
        .ok()?
        .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let output = tokio::time::timeout(
        Duration::from_secs(12),
        tokio::process::Command::new(exe)
            .args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &SCRIPT])
            .env("RELAY_MESH_LOCAL", ips(local))
            .env("RELAY_MESH_REMOTE", ips(peer))
            .creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW)
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    output
        .status
        .success()
        .then(|| serde_json::from_slice(&output.stdout).ok())
        .flatten()
}

#[cfg(not(windows))]
pub(super) async fn observe(_: Option<&MeshDevice>, _: Option<&MeshDevice>) -> Option<Observation> {
    None
}

pub(super) fn covers(cidr: &str, address: IpAddr) -> bool {
    let Some((net, bits)) = cidr.split_once('/') else {
        return false;
    };
    let (Ok(net), Ok(bits)) = (net.parse::<IpAddr>(), bits.parse::<u32>()) else {
        return false;
    };
    match (net, address) {
        (IpAddr::V4(network), IpAddr::V4(host)) if bits <= 32 => {
            (u32::from(network) ^ u32::from(host)).leading_zeros() >= bits
        }
        (IpAddr::V6(network), IpAddr::V6(host)) if bits <= 128 => {
            (u128::from(network) ^ u128::from(host)).leading_zeros() >= bits
        }
        _ => false,
    }
}

#[derive(Default, Debug)]
pub(super) struct Plan {
    pub targets: Vec<String>,
    pub usable: Option<String>,
    pub conflicts: Vec<String>,
}

pub(super) fn plan(peer: &MeshDevice, observation: &Observation, fake_ranges: &[String]) -> Plan {
    let mut plan = Plan::default();
    for ip in peer.ips.iter().filter_map(|ip| mesh_ip(ip)) {
        let key = ip.to_string();
        if observation
            .prefixes
            .iter()
            .chain(fake_ranges)
            .any(|prefix| covers(prefix, ip))
        {
            plan.conflicts.push(key);
            continue;
        }
        if !observation.verified {
            continue;
        }
        plan.targets
            .push(format!("{ip}/{}", if ip.is_ipv4() { 32 } else { 128 }));
        match observation.paths.get(&key).map(String::as_str) {
            Some("ok") if plan.usable.is_none() || ip.is_ipv4() => plan.usable = Some(key),
            Some("conflict") => plan.conflicts.push(key),
            _ => {}
        }
    }
    plan.targets.sort();
    plan.targets.dedup();
    plan
}

pub(super) fn daemon_path() -> Option<String> {
    #[cfg(windows)]
    {
        let exe = super::client::program_files().ok()?.join(r"Tailscale\tailscaled.exe");
        if exe.is_file() && !exe.to_str()?.contains(',') {
            return Some(exe.to_str()?.to_owned());
        }
    }
    None
}

// Add device-specific routes to the generated runtime only. The subscription and the user's
// TUN exclusions are authoritative and must survive pairing, disconnects and profile updates.
pub(super) fn merge(config: &mut Mapping, targets: &[String], daemon: Option<&str>) -> anyhow::Result<()> {
    if targets.is_empty() {
        return Ok(());
    }
    let Some(tun) = config.get_mut("tun").and_then(Value::as_mapping_mut) else {
        return Ok(());
    };
    if tun.get("enable").and_then(Value::as_bool) != Some(true) {
        return Ok(());
    }
    if tun.get("auto-route").and_then(Value::as_bool) != Some(false) {
        let exclusions = tun
            .entry(Value::from("route-exclude-address"))
            .or_insert_with(|| Value::Sequence(vec![]))
            .as_sequence_mut()
            .ok_or_else(|| anyhow::anyhow!("TUN route-exclude-address must be a list"))?;
        for cidr in targets {
            let value = Value::from(cidr.as_str());
            if !exclusions.contains(&value) {
                exclusions.push(value);
            }
        }
    }
    // Never let a mesh IP that fell back into the rule engine reach a subscription proxy.
    let rules = config
        .entry(Value::from("rules"))
        .or_insert_with(|| Value::Sequence(vec![]))
        .as_sequence_mut()
        .ok_or_else(|| anyhow::anyhow!("Mihomo rules must be a list"))?;
    let mut head: Vec<_> = targets
        .iter()
        .map(|cidr| {
            let kind = if cidr.contains(':') { "IP-CIDR6" } else { "IP-CIDR" };
            Value::from(format!("{kind},{cidr},REJECT,no-resolve"))
        })
        .collect();
    if let Some(path) = daemon {
        head.push(Value::from(format!("PROCESS-PATH,{path},DIRECT")));
    }
    if !rules.starts_with(&head) {
        rules.splice(0..0, head);
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn overlaps_select_a_verified_alternative_and_never_bypass_a_campus_prefix() {
        let peer = MeshDevice {
            ips: vec!["100.90.1.1".into(), "fd7a:115c:a1e0::1".into(), "8.8.8.8".into()],
            ..Default::default()
        };
        let mut observed = Observation {
            prefixes: vec!["100.90.0.0/16".into()],
            paths: peer.ips.iter().map(|ip| (ip.clone(), "ok".into())).collect(),
            verified: true,
            ..Default::default()
        };
        let chosen = plan(&peer, &observed, &[]);
        assert_eq!(chosen.usable.as_deref(), Some("fd7a:115c:a1e0::1"));
        assert_eq!(chosen.targets, ["fd7a:115c:a1e0::1/128"]);
        assert!(
            plan(&peer, &observed, &["fd7a:115c:a1e0::/48".into()])
                .targets
                .is_empty()
        );
        observed.verified = false;
        assert!(plan(&peer, &observed, &[]).usable.is_none());
        assert!(covers("0.0.0.0/0", "100.90.1.1".parse().unwrap()));
        assert!(!covers("100.90.1.0/32", "100.90.1.1".parse().unwrap()));
    }

    #[test]
    fn runtime_merge_respects_manual_routes_and_is_idempotent() {
        let mut config: Mapping = serde_yaml_ng::from_str(
            "tun: {enable: true, auto-route: true, route-exclude-address: [10.0.0.0/8]}\nrules: [MATCH]",
        )
        .unwrap();
        let targets = vec!["100.90.1.1/32".to_owned(), "fd7a:115c:a1e0::1/128".to_owned()];
        let base = config.clone();
        merge(&mut config, &[], None).unwrap();
        assert_eq!(config, base);
        merge(&mut config, &targets, Some("daemon")).unwrap();
        let once = config.clone();
        merge(&mut config, &targets, Some("daemon")).unwrap();
        assert_eq!(config, once);
        assert_eq!(config["tun"]["route-exclude-address"].as_sequence().unwrap().len(), 3);
        assert_eq!(config["rules"][0], "IP-CIDR,100.90.1.1/32,REJECT,no-resolve");
        assert_eq!(config["rules"][2], "PROCESS-PATH,daemon,DIRECT");
        assert_eq!(config["rules"][3], "MATCH");
        let mut off = base;
        off["tun"]["enable"] = Value::Bool(false);
        let before = off.clone();
        merge(&mut off, &targets, None).unwrap();
        assert_eq!(off, before);
    }
}
