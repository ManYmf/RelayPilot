use crate::{
    cmd::{CmdResult, StringifyErr as _},
    config::{Config, IVerge, profiles::PROFILE_WRITE_LOCK},
    feat,
};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use serde_yaml_ng::{Mapping, Value};
use std::{
    collections::{BTreeMap, HashSet},
    net::IpAddr,
};

pub(crate) type ProfileRules = BTreeMap<String, Vec<VisualRoute>>;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum MatchKind {
    Domain,
    Suffix,
    Process,
    Network,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct VisualRoute {
    kind: MatchKind,
    value: String,
    target: String,
    enabled: bool,
}

pub(super) fn valid_domain(name: &str) -> bool {
    name.is_ascii()
        && name.len() <= 253
        && name.contains('.')
        && name.parse::<IpAddr>().is_err()
        && name
            .rsplit('.')
            .next()
            .is_some_and(|tld| tld.bytes().any(|b| b.is_ascii_alphabetic()))
        && name.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

pub(crate) fn network(value: &str) -> Option<(IpAddr, u32)> {
    let (address, bits) = value.split_once('/')?;
    let ip = address.parse::<IpAddr>().ok()?;
    let size = bits.parse::<u32>().ok()?;
    if size == 0 || size.to_string() != bits {
        return None;
    }
    let valid = match ip {
        IpAddr::V4(ip) => size <= 32 && u32::from(ip).trailing_zeros() >= 32 - size,
        IpAddr::V6(ip) => size <= 128 && u128::from(ip).trailing_zeros() >= 128 - size,
    };
    valid.then_some((ip, size))
}

fn groups(config: &Mapping) -> HashSet<&str> {
    config
        .get("proxy-groups")
        .and_then(Value::as_sequence)
        .into_iter()
        .flatten()
        .filter_map(|group| group.get("name")?.as_str())
        .collect()
}

fn literal(value: &str) -> bool {
    !value.is_empty()
        && value.trim() == value
        && value.len() <= 512
        && !value.contains([',', '(', ')'])
        && !value.chars().any(char::is_control)
}

pub(super) fn valid_process(value: &str) -> bool {
    value.len() > 4
        && value.to_ascii_lowercase().ends_with(".exe")
        && !value.contains(['/', '\\', ':', '*', '?', '<', '>', '|', '"'])
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum RouteIssue {
    Invalid,
    Duplicate,
    Limit,
    Probe,
}

#[derive(Deserialize, specta::Type)]
pub struct RouteProbe {
    kind: MatchKind,
    value: String,
}

#[derive(Debug, Serialize, specta::Type)]
pub struct RoutePreview {
    issue: Option<RouteIssue>,
    index: Option<u32>,
}

fn check(rules: &[VisualRoute]) -> Option<(RouteIssue, u32)> {
    if rules.len() > 128 {
        return Some((RouteIssue::Limit, 128));
    }
    let mut seen = HashSet::new();
    for (index, entry) in rules.iter().enumerate() {
        let value = entry.value.as_str();
        let valid = literal(&entry.target)
            && literal(value)
            && match entry.kind {
                MatchKind::Domain | MatchKind::Suffix => valid_domain(value),
                MatchKind::Network => network(value).is_some(),
                MatchKind::Process => valid_process(value),
            };
        if !valid {
            return Some((RouteIssue::Invalid, index as u32));
        }
        let key = network(value).map_or_else(|| value.to_lowercase(), |(ip, bits)| format!("{ip}/{bits}"));
        if entry.enabled && !seen.insert((entry.kind, key)) {
            return Some((RouteIssue::Duplicate, index as u32));
        }
    }
    None
}

fn validate(rules: &[VisualRoute]) -> Result<()> {
    ensure!(check(rules).is_none(), "Invalid or duplicate custom route");
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub fn preview_visual_routes(rules: Vec<VisualRoute>, probe: Option<RouteProbe>) -> RoutePreview {
    if let Some((issue, index)) = check(&rules) {
        return RoutePreview {
            issue: Some(issue),
            index: Some(index),
        };
    }
    let mut result = RoutePreview {
        issue: None,
        index: None,
    };
    let Some(probe) = probe else { return result };
    let value = probe.value.to_lowercase();
    let ip = value.parse::<IpAddr>().ok();
    if !literal(&value)
        || !match probe.kind {
            MatchKind::Domain | MatchKind::Suffix => valid_domain(&value),
            MatchKind::Network => ip.is_some(),
            MatchKind::Process => valid_process(&value),
        }
    {
        result.issue = Some(RouteIssue::Probe);
        return result;
    }
    result.index = rules
        .iter()
        .position(|rule| {
            if !rule.enabled {
                return false;
            }
            match (probe.kind, rule.kind) {
                (MatchKind::Process, MatchKind::Process) => value == rule.value.to_lowercase(),
                (MatchKind::Network, MatchKind::Network) => {
                    ip.is_some_and(|addr| super::coordination::covers(&rule.value, addr))
                }
                (MatchKind::Domain | MatchKind::Suffix, MatchKind::Domain) => value.eq_ignore_ascii_case(&rule.value),
                (MatchKind::Domain | MatchKind::Suffix, MatchKind::Suffix) => {
                    value.eq_ignore_ascii_case(&rule.value)
                        || value
                            .strip_suffix(&rule.value.to_ascii_lowercase())
                            .is_some_and(|head| head.ends_with('.'))
                }
                _ => false,
            }
        })
        .map(|index| index as u32);
    result
}

// Runtime-only overlay. Mesh protections are inserted ahead of this list by the caller.
pub(crate) fn merge(config: &mut Mapping, rules: &[VisualRoute]) -> Result<()> {
    validate(rules)?;
    let known = groups(config);
    let mut head = Vec::new();
    for entry in rules.iter().filter(|r| r.enabled) {
        let (kind, option) = match entry.kind {
            MatchKind::Domain => ("DOMAIN", ""),
            MatchKind::Suffix => ("DOMAIN-SUFFIX", ""),
            MatchKind::Process => ("PROCESS-NAME", ""),
            MatchKind::Network if entry.value.contains(':') => ("IP-CIDR6", ",no-resolve"),
            MatchKind::Network => ("IP-CIDR", ",no-resolve"),
        };
        // A provider can remove a group on refresh. Never silently redirect its traffic to DIRECT.
        let target = if known.contains(entry.target.as_str()) || matches!(entry.target.as_str(), "DIRECT" | "REJECT") {
            &entry.target
        } else {
            "REJECT"
        };
        head.push(Value::from(format!("{kind},{},{target}{option}", entry.value)));
    }
    if !head.is_empty() {
        let list = config
            .entry(Value::from("rules"))
            .or_insert_with(|| Value::Sequence(vec![]))
            .as_sequence_mut()
            .ok_or_else(|| anyhow::anyhow!("Expected a rule list"))?;
        list.splice(0..0, head);
    }
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn save_visual_routes(profile: String, expected: Vec<VisualRoute>, rules: Vec<VisualRoute>) -> CmdResult {
    validate(&rules).stringify_err()?;
    let _profile = PROFILE_WRITE_LOCK.try_lock().map_err(|_| "Profile is busy")?;
    let write = Config::try_lock_config_write().stringify_err()?;
    if profile.is_empty() || Config::profiles().await.data_arc().current.as_deref() != Some(profile.as_str()) {
        return Err("Active profile changed".into());
    }
    let before = Config::verge()
        .await
        .data_arc()
        .relay_visual_rules
        .clone()
        .unwrap_or_default();
    if before.get(&profile).map_or(&[][..], Vec::as_slice) != expected.as_slice() {
        return Err("Routing rules were updated elsewhere".into());
    }
    let runtime = Config::runtime().await.data_arc();
    let active = runtime.config.as_ref().ok_or("Runtime configuration is unavailable")?;
    let available = groups(active);
    for entry in rules.iter().filter(|r| r.enabled) {
        if !matches!(entry.target.as_str(), "DIRECT" | "REJECT")
            && !available.contains(entry.target.as_str())
            && !expected.contains(entry)
        {
            return Err("A selected proxy group is unavailable".into());
        }
    }
    let mut next = before.clone();
    if rules.is_empty() {
        next.remove(&profile);
    } else {
        next.insert(profile, rules);
    }
    if next == before {
        return Ok(());
    }
    let patch = |routes| IVerge {
        relay_visual_rules: Some(routes),
        ..IVerge::default()
    };
    if let Err(error) = feat::apply_verge_patch_locked(&write, &patch(next), false).await {
        // A failed disk commit can follow a successful Core reload.
        if !std::sync::Arc::ptr_eq(&runtime, &Config::runtime().await.data_arc()) {
            feat::apply_verge_patch_locked(&write, &patch(before), false)
                .await
                .stringify_err()?;
        }
        return Err(crate::cmd::CommandFailure::plain(error));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn route(kind: MatchKind, value: &str, target: &str, enabled: bool) -> VisualRoute {
        VisualRoute {
            kind,
            value: value.into(),
            target: target.into(),
            enabled,
        }
    }
    #[test]
    fn preview_respects_order_suffix_boundaries_and_networks() {
        let rules = vec![
            route(MatchKind::Domain, "abc.example.org", "REJECT", false),
            route(MatchKind::Suffix, "example.org", "DIRECT", true),
            route(MatchKind::Domain, "abc.example.org", "REJECT", true),
            route(MatchKind::Process, "Code.EXE", "DIRECT", true),
            route(MatchKind::Network, "2001:db8::/32", "REJECT", true),
        ];
        let find = |kind, value: &str| {
            preview_visual_routes(
                rules.clone(),
                Some(RouteProbe {
                    kind,
                    value: value.into(),
                }),
            )
        };
        assert_eq!(find(MatchKind::Domain, "ABC.example.org").index, Some(1));
        assert_eq!(find(MatchKind::Domain, "example.org").index, Some(1));
        assert_eq!(find(MatchKind::Domain, "myexample.org").index, None);
        assert_eq!(find(MatchKind::Process, "code.exe").index, Some(3));
        assert_eq!(find(MatchKind::Network, "2001:db8::12").index, Some(4));
        assert_eq!(find(MatchKind::Network, "2001:db9::11").index, None);
        assert_eq!(find(MatchKind::Network, "2001:db8::/32").issue, Some(RouteIssue::Probe));
        assert_eq!(
            find(MatchKind::Domain, "https://example.org").issue,
            Some(RouteIssue::Probe)
        );
    }

    #[test]
    fn upgrade_keeps_existing_home_menu_subscription_and_selected_nodes() {
        use crate::{config::IProfiles, network::control::LineStrategy};
        let old: IVerge = serde_yaml_ng::from_str(
            "language: zh\nmenu_order: [settings, profiles, proxies, home, tasks]\nhome_cards: {network: false, legacy: [1,2]}\nenable_system_proxy: true\nenable_tun_mode: false",
        ).unwrap();
        let profiles: IProfiles = serde_yaml_ng::from_str(
            "current: lab\nitems:\n  - uid: lab\n    type: remote\n    name: Lab\n    file: lab.yaml\n    url: https://subscriptions.example.org/demo\n    smart_group: Research\n    selected:\n      - name: Research\n        now: Server-A",
        ).unwrap();
        assert!(old.relay_visual_rules.is_none() && old.relay_strategy.is_none());
        let mut upgraded = old.clone();
        let active = profiles.current.as_deref().unwrap();
        let table = ProfileRules::from([(
            active.to_owned(),
            vec![route(MatchKind::Domain, "test.example", "Research", true)],
        )]);
        upgraded.patch_config(&IVerge {
            relay_strategy: Some(LineStrategy::Stable),
            relay_visual_rules: Some(table.clone()),
            ..IVerge::default()
        });
        let mut reloaded: IVerge = serde_yaml_ng::from_str(&serde_yaml_ng::to_string(&upgraded).unwrap()).unwrap();
        assert_eq!(reloaded.relay_strategy.take(), Some(LineStrategy::Stable));
        assert_eq!(reloaded.relay_visual_rules.take(), Some(table));
        assert_eq!(reloaded.enable_system_proxy, Some(true));
        assert_eq!(
            serde_json::to_value(reloaded).unwrap(),
            serde_json::to_value(old).unwrap()
        );
        let loaded: IProfiles = serde_yaml_ng::from_str(&serde_yaml_ng::to_string(&profiles).unwrap()).unwrap();
        let item = &loaded.items.as_ref().unwrap()[0];
        assert_eq!(item.uid.as_deref(), Some(active));
        assert_eq!(item.url.as_deref(), Some("https://subscriptions.example.org/demo"));
        assert_eq!(item.selected.as_ref().unwrap()[0].now.as_deref(), Some("Server-A"));
        assert_eq!(
            serde_json::to_value(loaded).unwrap(),
            serde_json::to_value(profiles).unwrap()
        );
    }

    #[test]
    #[ignore = "Requires RELAY_TEST_MIHOMO pointing to the bundled core. Syntax test only, never starts listeners."]
    fn compiled_rules_accepted_by_bundled_core() {
        let core = std::env::var_os("RELAY_TEST_MIHOMO").expect("missing test core");
        let dir = std::env::temp_dir().join(format!("relay-visual-test-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let mut config: Mapping = serde_yaml_ng::from_str(
            "mode: rule\nproxy-groups:\n  - name: Research\n    type: select\n    proxies: [DIRECT]\nrules:\n  - MATCH,Research",
        ).unwrap();
        merge(
            &mut config,
            &[
                route(MatchKind::Process, "Code.exe", "Research", true),
                route(MatchKind::Domain, "work.example.org", "DIRECT", true),
                route(MatchKind::Suffix, "example.org", "REJECT", true),
                route(MatchKind::Network, "192.0.2.0/24", "Research", true),
                route(MatchKind::Network, "2001:db8::/32", "REJECT", true),
                route(MatchKind::Domain, "old.example", "Missing", true),
            ],
        )
        .unwrap();
        let file = dir.join("config.yaml");
        std::fs::write(&file, serde_yaml_ng::to_string(&config).unwrap()).unwrap();
        let result = std::process::Command::new(core)
            .args(["-t", "-d"])
            .arg(&dir)
            .arg("-f")
            .arg(&file)
            .output()
            .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stdout));
    }

    fn config() -> Mapping {
        serde_yaml_ng::from_str("proxy-groups:\n  - name: Proxy\nrules:\n  - MATCH,Proxy").unwrap()
    }
    fn rules(config: &Mapping) -> Vec<String> {
        config
            .get("rules")
            .and_then(Value::as_sequence)
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect()
    }

    #[test]
    fn mesh_protection_precedes_overlapping_user_and_subscription_rules() {
        let mut config = config();
        config.insert(
            "tun".into(),
            serde_yaml_ng::from_str("{enable: true, auto-route: true}").unwrap(),
        );
        merge(
            &mut config,
            &[route(MatchKind::Network, "100.64.0.0/10", "Proxy", true)],
        )
        .unwrap();
        super::super::coordination::merge(&mut config, ["100.90.1.2".parse().unwrap()], None).unwrap();
        assert_eq!(
            rules(&config),
            [
                "IP-CIDR,100.90.1.2/32,REJECT,no-resolve",
                "IP-CIDR,100.64.0.0/10,Proxy,no-resolve",
                "MATCH,Proxy",
            ]
        );
        assert_eq!(
            config["tun"]["route-exclude-address"][0].as_str(),
            Some("100.90.1.2/32")
        );
    }

    #[test]
    fn enabled_rules_prepend_original_and_disabled_skipped() {
        let mut config = config();
        merge(
            &mut config,
            &[
                route(MatchKind::Domain, "Example.com", "Proxy", true),
                route(MatchKind::Suffix, "example.org", "DIRECT", false),
            ],
        )
        .unwrap();
        assert_eq!(rules(&config), ["DOMAIN,Example.com,Proxy", "MATCH,Proxy"]);
    }
    #[test]
    fn unknown_group_falls_back_to_reject_after_refresh() {
        let mut config = config();
        merge(
            &mut config,
            &[
                route(MatchKind::Domain, "a.example", "Proxy", true),
                route(MatchKind::Domain, "b.example", "DIRECT", true),
                route(MatchKind::Domain, "c.example", "RemovedGroup", true),
            ],
        )
        .unwrap();
        assert_eq!(
            rules(&config)[..3],
            [
                "DOMAIN,a.example,Proxy",
                "DOMAIN,b.example,DIRECT",
                "DOMAIN,c.example,REJECT"
            ]
        );
    }
    #[test]
    fn ipv4_and_ipv6_networks_add_no_resolve() {
        let mut config = config();
        merge(
            &mut config,
            &[
                route(MatchKind::Network, "10.0.0.0/8", "REJECT", true),
                route(MatchKind::Network, "2001:db8::/32", "REJECT", true),
            ],
        )
        .unwrap();
        assert_eq!(
            rules(&config)[..2],
            [
                "IP-CIDR,10.0.0.0/8,REJECT,no-resolve",
                "IP-CIDR6,2001:db8::/32,REJECT,no-resolve"
            ]
        );
    }
    #[test]
    fn cidr_mistakes_rejected() {
        let mut config = config();
        for value in [
            "10.0.0.0",
            "10.0.0.0/0",
            "10.0.0.0/33",
            "10.0.0.1/8",
            "10.0.0.0/08",
            "::1/129",
            "2001:db8::1/32",
        ] {
            assert!(
                merge(&mut config, &[route(MatchKind::Network, value, "REJECT", true)]).is_err(),
                "{value}"
            );
        }
    }
    #[test]
    fn injected_rule_fields_are_rejected() {
        let mut config = config();
        for rule in [
            route(MatchKind::Domain, "example.com", "REJECT,MATCH", true),
            route(MatchKind::Domain, "example.com,REJECT", "Proxy", true),
            route(MatchKind::Domain, "example.com\nMATCH,REJECT", "REJECT", true),
            route(MatchKind::Domain, "example.com", "REJECT ", true),
        ] {
            assert!(merge(&mut config, &[rule]).is_err());
        }
    }
    #[test]
    fn duplicate_equivalent_enabled_rejected_disabled_allowed() {
        let mut config = config();
        assert!(
            merge(
                &mut config,
                &[
                    route(MatchKind::Domain, "example.com", "Proxy", true),
                    route(MatchKind::Domain, "Example.COM", "DIRECT", true)
                ]
            )
            .is_err()
        );
        assert!(
            merge(
                &mut config,
                &[
                    route(MatchKind::Network, "2001:0db8::/32", "REJECT", true),
                    route(MatchKind::Network, "2001:db8::/32", "REJECT", true)
                ]
            )
            .is_err()
        );
        assert!(
            merge(
                &mut config,
                &[
                    route(MatchKind::Domain, "example.com", "Proxy", false),
                    route(MatchKind::Domain, "example.com", "Proxy", false)
                ]
            )
            .is_ok()
        );
    }
    #[test]
    fn unsafe_process_patterns_rejected() {
        let mut config = config();
        for value in ["/bin/sh.exe", "C:\\tool.exe", "*.exe", "app.exe ", "app.exe,x", "app"] {
            assert!(
                merge(&mut config, &[route(MatchKind::Process, value, "Proxy", true)]).is_err(),
                "{value}"
            );
        }
        assert!(merge(&mut config, &[route(MatchKind::Process, "app.exe", "Proxy", true)]).is_ok());
    }
}
