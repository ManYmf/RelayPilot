use serde_yaml_ng::{Mapping, Value};
use std::{collections::HashMap, net::IpAddr};

pub(crate) struct RuntimeRoutes {
    pub fake_ranges: Vec<String>,
    pub auto_route: bool,
    pub strict_route: bool,
    pub applied: Vec<String>,
}

impl RuntimeRoutes {
    pub(crate) fn from_config(config: Option<&Mapping>) -> Self {
        let tun = config.and_then(|m| m.get("tun"));
        Self {
            fake_ranges: fake_ranges(config).map(str::to_owned).collect(),
            auto_route: tun.and_then(|m| m.get("auto-route")).and_then(Value::as_bool) != Some(false),
            strict_route: tun.and_then(|m| m.get("strict-route")).and_then(Value::as_bool) == Some(true),
            applied: tun
                .and_then(|m| m.get("route-exclude-address"))
                .and_then(Value::as_sequence)
                .into_iter()
                .flatten()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect(),
        }
    }
}

fn fake_ranges(config: Option<&Mapping>) -> impl Iterator<Item = &str> {
    let fake = config
        .and_then(|m| m.get("dns"))
        .filter(|m| m.get("enhanced-mode").and_then(Value::as_str) == Some("fake-ip"));
    ["fake-ip-range", "fake-ip-range6"]
        .into_iter()
        .filter_map(move |k| fake?.get(k)?.as_str())
}

fn host_cidr(ip: IpAddr) -> String {
    format!("{ip}/{}", if ip.is_ipv4() { 32 } else { 128 })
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
pub(crate) struct Plan {
    pub targets: Vec<String>,
    pub usable: Option<String>,
    pub conflicts: Vec<String>,
}

pub(crate) fn plan(
    addresses: impl IntoIterator<Item = IpAddr>,
    verified: bool,
    paths: &HashMap<String, String>,
    protected_prefixes: &[String],
    fake_ranges: &[String],
) -> Plan {
    let mut plan = Plan::default();
    for ip in addresses {
        let key = ip.to_string();
        if protected_prefixes
            .iter()
            .chain(fake_ranges)
            .any(|prefix| covers(prefix, ip))
        {
            plan.conflicts.push(key);
            continue;
        }
        if !verified {
            continue;
        }
        plan.targets.push(host_cidr(ip));
        match paths.get(&key).map(String::as_str) {
            Some("ok") if plan.usable.is_none() || ip.is_ipv4() => plan.usable = Some(key),
            Some("conflict") => plan.conflicts.push(key),
            _ => {}
        }
    }
    plan.targets.sort();
    plan.targets.dedup();
    plan
}

// Add device-specific routes to the generated runtime only. The subscription and the user's
// TUN exclusions are authoritative and must survive pairing, disconnects and profile updates.
pub(crate) fn merge(
    config: &mut Mapping,
    addresses: impl IntoIterator<Item = IpAddr>,
    daemon: Option<&str>,
) -> anyhow::Result<()> {
    // A profile switch may change Fake-IP before the next adapter observation.
    let ranges: Vec<_> = fake_ranges(Some(config)).collect();
    let targets: Vec<_> = addresses
        .into_iter()
        .filter(|ip| !ranges.iter().any(|range| covers(range, *ip)))
        .map(host_cidr)
        .collect();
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
        for cidr in &targets {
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

    fn addresses() -> [IpAddr; 2] {
        ["100.90.1.1", "fd7a:115c:a1e0::1"].map(|ip| ip.parse().unwrap())
    }

    #[test]
    fn overlaps_select_a_verified_alternative_and_never_bypass_a_campus_prefix() {
        let paths = HashMap::from(addresses().map(|ip| (ip.to_string(), "ok".into())));
        let campus = ["100.90.0.0/16".into()];
        let chosen = plan(addresses(), true, &paths, &campus, &[]);
        assert_eq!(chosen.usable.as_deref(), Some("fd7a:115c:a1e0::1"));
        assert_eq!(chosen.targets, ["fd7a:115c:a1e0::1/128"]);
        let blocked = plan(addresses(), true, &paths, &campus, &["fd7a:115c:a1e0::/48".into()]);
        assert!(blocked.targets.is_empty());
        assert!(blocked.usable.is_none());
        let unverified = plan(addresses(), false, &paths, &[], &[]);
        assert!(unverified.targets.is_empty());
        assert!(unverified.usable.is_none());
        assert!(covers("0.0.0.0/0", "100.90.1.1".parse().unwrap()));
        assert!(!covers("100.90.1.0/32", "100.90.1.1".parse().unwrap()));
    }

    #[test]
    fn route_conflict_never_marks_a_peer_reachable_while_waiting_for_tun() {
        let paths = HashMap::from([("100.90.1.1".into(), "conflict".into())]);
        let pending = plan(addresses(), true, &paths, &[], &[]);
        assert!(pending.usable.is_none());
        assert_eq!(pending.conflicts, ["100.90.1.1"]);
        assert_eq!(pending.targets, ["100.90.1.1/32", "fd7a:115c:a1e0::1/128"]);
    }

    #[test]
    fn runtime_merge_respects_manual_routes_and_is_idempotent() {
        let mut config: Mapping = serde_yaml_ng::from_str(
            "tun: {enable: true, auto-route: true, route-exclude-address: [10.0.0.0/8]}\nrules: [MATCH]",
        )
        .unwrap();
        let base = config.clone();
        merge(&mut config, [], None).unwrap();
        assert_eq!(config, base);
        merge(&mut config, addresses(), Some("daemon")).unwrap();
        let once = config.clone();
        merge(&mut config, addresses(), Some("daemon")).unwrap();
        assert_eq!(config, once);
        assert_eq!(config["tun"]["route-exclude-address"].as_sequence().unwrap().len(), 3);
        assert_eq!(config["rules"][0], "IP-CIDR,100.90.1.1/32,REJECT,no-resolve");
        assert_eq!(config["rules"][2], "PROCESS-PATH,daemon,DIRECT");
        assert_eq!(config["rules"][3], "MATCH");
        let mut off = base;
        off["tun"]["enable"] = Value::Bool(false);
        let before = off.clone();
        merge(&mut off, addresses(), None).unwrap();
        assert_eq!(off, before);
    }

    #[test]
    fn manual_route_exclusions_survive_when_auto_route_is_disabled() {
        let mut config: Mapping = serde_yaml_ng::from_str(
            "tun: {enable: true, auto-route: false, route-exclude-address: [10.0.0.0/8, 172.16.0.0/12]}\n\
             rules: ['IP-CIDR,192.168.0.0/16,DIRECT,no-resolve', MATCH]",
        )
        .unwrap();
        let tun = config["tun"].clone();
        merge(&mut config, addresses(), None).unwrap();
        assert_eq!(config["tun"], tun);
        assert_eq!(config["rules"][0], "IP-CIDR,100.90.1.1/32,REJECT,no-resolve");
        assert_eq!(config["rules"][1], "IP-CIDR6,fd7a:115c:a1e0::1/128,REJECT,no-resolve");
        assert_eq!(config["rules"][2], "IP-CIDR,192.168.0.0/16,DIRECT,no-resolve");
        assert_eq!(config["rules"][3], "MATCH");
    }

    #[test]
    fn profile_switch_rechecks_fake_ip_before_applying_a_previous_plan() {
        let mut config: Mapping = serde_yaml_ng::from_str(
            "tun: {enable: true, strict-route: true}\n\
             dns: {enhanced-mode: fake-ip, fake-ip-range: 100.90.0.0/16, fake-ip-range6: 'fd7a:115c:a1e0::/48'}",
        )
        .unwrap();
        let before = config.clone();
        merge(&mut config, addresses(), Some("daemon")).unwrap();
        assert_eq!(config, before);
        config["dns"]["enhanced-mode"] = Value::from("redir-host");
        merge(&mut config, addresses(), None).unwrap();
        let active = RuntimeRoutes::from_config(Some(&config));
        assert!(active.auto_route && active.strict_route);
        assert!(active.fake_ranges.is_empty());
        assert_eq!(active.applied, ["100.90.1.1/32", "fd7a:115c:a1e0::1/128"]);
    }
}
