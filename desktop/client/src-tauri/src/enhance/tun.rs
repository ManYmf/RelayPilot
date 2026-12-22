use crate::config::ProfileTunScope;
use anyhow::Result;
use serde_yaml_ng::{Mapping, Value};

macro_rules! revise {
    ($map: expr, $key: expr, $val: expr) => {
        let ret_key = Value::String($key.into());
        $map.insert(ret_key, Value::from($val));
    };
}

pub fn use_tun(mut config: Mapping, enable: bool) -> Mapping {
    let tun_key = Value::from("tun");
    let tun_val = config.get(&tun_key);
    let mut tun_val = tun_val.map_or_else(Mapping::new, |val| {
        val.as_mapping().cloned().unwrap_or_else(Mapping::new)
    });

    if enable {
        let dns_key = Value::from("dns");
        let dns_val = config.get(&dns_key);
        let mut dns_val = dns_val.map_or_else(Mapping::new, |val| {
            val.as_mapping().cloned().unwrap_or_else(Mapping::new)
        });
        let ipv6_key = Value::from("ipv6");
        let ipv6_val = config.get(&ipv6_key).and_then(|v| v.as_bool()).unwrap_or(false);

        let current_mode = dns_val
            .get(Value::from("enhanced-mode"))
            .and_then(|v| v.as_str())
            .unwrap_or("fake-ip");

        if current_mode == "fake-ip" || !dns_val.contains_key(Value::from("enhanced-mode")) {
            revise!(dns_val, "enable", true);
            revise!(dns_val, "ipv6", ipv6_val);

            if !dns_val.contains_key(Value::from("enhanced-mode")) {
                revise!(dns_val, "enhanced-mode", "fake-ip");
            }

            if !dns_val.contains_key(Value::from("fake-ip-range")) {
                revise!(dns_val, "fake-ip-range", "198.18.0.1/16");
            }

            if ipv6_val && !dns_val.contains_key(Value::from("fake-ip-range6")) {
                revise!(dns_val, "fake-ip-range6", "2001:2::0/64");
            }
        }

        revise!(config, "dns", dns_val);
    }

    revise!(tun_val, "enable", enable);
    revise!(config, "tun", tun_val);

    config
}

/// Apply after both scripts and GUI overrides, before mesh exclusions and rule insertion.
pub(super) fn apply_profile_scope(config: &mut Mapping, scope: &ProfileTunScope) -> Result<()> {
    let enabled = config
        .get("tun")
        .and_then(|tun| tun.get("enable"))
        .and_then(Value::as_bool)
        == Some(true);
    // Mihomo accepts independent TUN inbounds even when the top-level interface is off.
    if matches!(
        scope,
        ProfileTunScope::Off | ProfileTunScope::Dns | ProfileTunScope::Custom { .. }
    ) && let Some(Value::Sequence(listeners)) = config.get_mut("listeners")
    {
        listeners.retain(|listener| listener.get("type").and_then(Value::as_str) != Some("tun"));
    }
    if !enabled || matches!(scope, ProfileTunScope::Inherit | ProfileTunScope::Off) {
        return Ok(());
    }
    scope.validate()?;
    let mut tun = super::take_mapping(config, "tun");
    for key in [
        "route-address",
        "route-address-set",
        "inet4-route-address",
        "inet6-route-address",
    ] {
        tun.remove(key);
    }
    revise!(tun, "auto-route", true);
    if !matches!(scope, ProfileTunScope::Global) {
        let mut dns = super::take_mapping(config, "dns");
        let ipv6 = config.get("ipv6").and_then(Value::as_bool) != Some(false);
        revise!(dns, "enable", true);
        revise!(dns, "ipv6", ipv6);
        revise!(dns, "enhanced-mode", "redir-host");
        revise!(dns, "fake-ip-range", "198.19.255.253/30");
        revise!(config, "dns", dns);

        // Give each address family an explicit route, even for single-stack custom lists.
        let mut routes = ProfileTunScope::DNS_ROUTES.to_vec();
        if let ProfileTunScope::Custom { routes: extra } = scope {
            routes.extend(extra.iter().map(String::as_str));
        }
        revise!(tun, "device", "RelayPilotDNS");
        revise!(tun, "dns-mode", "native");
        revise!(tun, "dns-hijack", crate::constants::tun::DNS_HIJACK);
        revise!(tun, "strict-route", false);
        revise!(tun, "auto-redirect", false);
        tun.remove("inet4-address");
        revise!(tun, "inet6-address", vec!["fdfe:dcba:9876::1/126"]);
        revise!(tun, "route-address", routes);
    }
    revise!(config, "tun", tun);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scoped(scope: &ProfileTunScope, master: bool) -> Result<Mapping> {
        let profile = serde_yaml_ng::from_str(
            "ipv6: true\n\
             dns: {enhanced-mode: fake-ip, nameserver-policy: {campus.example: [system]}}\n\
             listeners: [{type: tun}, {type: socks}]\n\
             tun: {auto-route: false, strict-route: true, route-address: [10.0.0.0/8], route-address-set: [test],
                   inet4-route-address: [192.0.2.0/24], inet6-route-address: ['2001:db8::/32'],
                   route-exclude-address: [192.168.0.0/16]}\n\
             rules: ['MATCH,DIRECT']",
        )?;
        let mut config = use_tun(profile, scope.enabled(master));
        apply_profile_scope(&mut config, scope)?;
        Ok(config)
    }

    #[test]
    fn profile_tun_scope_dns_replaces_only_capture_routes_and_preserves_mesh() -> Result<()> {
        let mut config = scoped(&ProfileTunScope::Dns, true)?;
        crate::network::coordination::merge(&mut config, ["100.90.1.2".parse()?], None)?;
        let tun = &config["tun"];
        assert_eq!(config["listeners"][0]["type"].as_str(), Some("socks"));
        assert_eq!(tun["enable"].as_bool(), Some(true));
        assert_eq!(tun["device"].as_str(), Some("RelayPilotDNS"));
        assert_eq!(tun["auto-route"].as_bool(), Some(true));
        assert_eq!(tun["strict-route"].as_bool(), Some(false));
        assert_eq!(tun["dns-mode"].as_str(), Some("native"));
        assert_eq!(tun["inet6-address"][0].as_str(), Some("fdfe:dcba:9876::1/126"));
        assert_eq!(
            tun["route-address"],
            serde_yaml_ng::to_value(ProfileTunScope::DNS_ROUTES)?
        );
        assert_eq!(tun["route-exclude-address"][0].as_str(), Some("192.168.0.0/16"));
        assert_eq!(tun["route-exclude-address"][1].as_str(), Some("100.90.1.2/32"));
        assert_eq!(config["dns"]["enhanced-mode"].as_str(), Some("redir-host"));
        assert_eq!(config["dns"]["fake-ip-range"].as_str(), Some("198.19.255.253/30"));
        assert_eq!(
            config["dns"]["nameserver-policy"]["campus.example"][0].as_str(),
            Some("system")
        );
        assert_eq!(
            config["rules"][0].as_str(),
            Some("IP-CIDR,100.90.1.2/32,REJECT,no-resolve")
        );
        assert_eq!(config["rules"][1].as_str(), Some("MATCH,DIRECT"));
        Ok(())
    }

    #[test]
    fn profile_tun_scope_custom_and_global_clear_old_script_routes_only_when_enabled() -> Result<()> {
        let custom = ProfileTunScope::Custom {
            routes: vec!["203.0.113.0/24".into()],
        };
        let inherited = scoped(&ProfileTunScope::Inherit, true)?;
        assert_eq!(inherited["listeners"][0]["type"].as_str(), Some("tun"));
        assert_eq!(inherited["tun"]["route-address"][0].as_str(), Some("10.0.0.0/8"));
        assert_eq!(inherited["tun"]["auto-route"].as_bool(), Some(false));
        let disabled = scoped(&ProfileTunScope::Off, true)?;
        assert_eq!(disabled["listeners"][0]["type"].as_str(), Some("socks"));
        assert_eq!(
            scoped(&ProfileTunScope::Inherit, false)?["listeners"][0]["type"].as_str(),
            Some("tun")
        );
        assert_eq!(disabled["tun"]["enable"].as_bool(), Some(false));
        for scope in [ProfileTunScope::Global, custom, ProfileTunScope::Dns] {
            let inactive = scoped(&scope, false)?;
            assert_eq!(inactive["tun"], disabled["tun"]);
            assert_eq!(inactive["dns"], disabled["dns"]);
            let config = scoped(&scope, true)?;
            let tun = &config["tun"];
            for key in ["route-address-set", "inet4-route-address", "inet6-route-address"] {
                assert!(tun.get(key).is_none());
            }
            if scope == ProfileTunScope::Global {
                assert!(tun.get("route-address").is_none());
                assert_eq!(tun["auto-route"].as_bool(), Some(true));
            } else if matches!(scope, ProfileTunScope::Custom { .. }) {
                assert_eq!(tun["route-address"][2].as_str(), Some("203.0.113.0/24"));
            }
        }
        Ok(())
    }
}
