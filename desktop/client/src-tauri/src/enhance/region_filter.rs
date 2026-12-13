//! Apply the optional name-based policy to a derived Mihomo configuration.
use anyhow::{Result, anyhow};
use regex::Regex;
use serde_yaml_ng::{Mapping, Value};
use std::collections::HashSet;
use std::sync::LazyLock;

// Shared by Rust, Mihomo's provider/group filters and the provider override expression.
const HONG_KONG: &str =
    r"(?i)香[\s._-]*港|🇭🇰|hong[\s._-]*kong|(?:^|[^a-zａ-ｚ])[hｈ][kｋ](?:[gｇ]|[bｂ][nｎ])?(?:$|[^a-zａ-ｚ])";
const MACAU: &str = r"(?i)澳[\s._-]*[门門]|🇲🇴|(?:^|[^a-zａ-ｚ])(?:maca[ou]|[mｍ](?:[oｏ]|[fｆ][mｍ]))(?:$|[^a-zａ-ｚ])";
static HK: LazyLock<Regex> = LazyLock::new(|| Regex::new(HONG_KONG).expect("valid Hong Kong name pattern"));
static MO: LazyLock<Regex> = LazyLock::new(|| Regex::new(MACAU).expect("valid Macau name pattern"));
static BOTH: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!("{HONG_KONG}|{MACAU}")).expect("valid combined region pattern"));

fn string<'a>(item: &'a Value, key: &str) -> Option<&'a str> {
    item.get(key).and_then(Value::as_str)
}

fn add_filter(settings: &mut Mapping, pattern: &str) -> Result<()> {
    let key = Value::from("exclude-filter");
    let combined = match settings.get(&key) {
        None | Some(Value::Null) => pattern.to_owned(),
        Some(Value::String(existing)) if existing.is_empty() => pattern.to_owned(),
        Some(Value::String(existing)) => format!("{existing}`{pattern}"),
        _ => return Err(anyhow!("exclude-filter must be a string")),
    };
    settings.insert(key, combined.into());
    Ok(())
}

fn filter_provider(provider: &mut Mapping, pattern: &str) -> Result<()> {
    let has_payload = provider
        .get("payload")
        .and_then(Value::as_sequence)
        .is_some_and(|p| !p.is_empty());
    if !has_payload {
        add_filter(provider, pattern)?;
        if !provider.contains_key("override") {
            return Ok(());
        }
    }
    // Mihomo refuses a provider with an empty inline/fallback payload. Retain matching
    // names as rejects. Run after subscription overrides, which can also rename a node.
    let overrides = provider
        .entry("override".into())
        .or_insert_with(|| Value::Mapping(Mapping::new()))
        .as_mapping_mut()
        .ok_or_else(|| anyhow!("provider override must be a mapping"))?;
    let expressions = overrides
        .entry("override-expr".into())
        .or_insert_with(|| Value::Sequence(Vec::new()))
        .as_sequence_mut()
        .ok_or_else(|| anyhow!("provider override-expr must be a list"))?;
    let quoted_pattern = serde_json::to_string(pattern)?;
    expressions.push(format!(r#"(select(.name | test({quoted_pattern})) | .type) = "reject""#).into());
    Ok(())
}

fn rewrite_rules(rules: &mut [Value], blocked: &HashSet<String>) {
    for rule in rules {
        let Some(raw) = rule.as_str() else { continue };
        let mut fields: Vec<_> = raw.split(',').collect();
        let action = match fields[0].trim().to_ascii_uppercase().as_str() {
            "SUB-RULE" => continue, // Its target names a sub-rule, not an outbound.
            "MATCH" => 1,
            "AND" | "OR" | "NOT" | "DOMAIN-REGEX" | "PROCESS-NAME-REGEX" | "PROCESS-PATH-REGEX" => fields.len() - 1,
            _ => 2,
        };
        if fields.get(action).is_some_and(|s| blocked.contains(s.trim())) {
            fields[action] = "REJECT";
            *rule = fields.join(",").into();
        }
    }
}

// Preserve other outbound references, e.g. dialer-proxy, tunnel targets and DNS
// server URL fragments. A same-name reject has no original address or credentials.
fn referenced(value: &Value, blocked: &HashSet<String>, needed: &mut HashSet<String>) {
    match value {
        Value::Mapping(map) => {
            for item in map.values() {
                referenced(item, blocked, needed);
            }
        }
        Value::Sequence(items) => {
            for item in items {
                referenced(item, blocked, needed);
            }
        }
        Value::String(s) => {
            if blocked.contains(s) {
                needed.insert(s.clone());
            }
            if s.contains([',', '#']) {
                let decoded = percent_encoding::percent_decode_str(s).decode_utf8_lossy();
                for part in decoded.split([',', '#', '&']) {
                    if let Some(name) = blocked.get(part.trim()) {
                        needed.insert(name.clone());
                    }
                }
            }
        }
        _ => {}
    }
}

pub(super) fn apply(config: &mut Mapping, exclude_hong_kong: bool, exclude_macau: bool) -> Result<()> {
    let region: &Regex = match (exclude_hong_kong, exclude_macau) {
        (true, true) => &BOTH,
        (true, false) => &HK,
        (false, true) => &MO,
        (false, false) => return Ok(()),
    };
    let mut blocked = HashSet::new();
    let mut safe_fallbacks = HashSet::from(["REJECT".to_owned(), "REJECT-DROP".to_owned()]);
    if let Some(proxies) = config.get_mut("proxies").and_then(Value::as_sequence_mut) {
        proxies.retain(|proxy| {
            if let Some(name) = string(proxy, "name") {
                if region.is_match(name) {
                    blocked.insert(name.to_owned());
                    return false;
                }
                if !matches!(string(proxy, "type"), Some("direct" | "pass" | "pass-rule" | "dns")) {
                    safe_fallbacks.insert(name.to_owned());
                }
            }
            true
        });
    }
    let mut has_providers = false;
    if let Some(providers) = config.get_mut("proxy-providers").and_then(Value::as_mapping_mut) {
        has_providers = !providers.is_empty();
        for provider in providers.values_mut().filter_map(Value::as_mapping_mut) {
            filter_provider(provider, region.as_str())?;
        }
    }
    let mut explicit_global = false;
    let mut global_members = Vec::new();
    let mut fixed_members = Vec::new();
    if !blocked.is_empty() {
        for proxy in config.get("proxies").and_then(Value::as_sequence).into_iter().flatten() {
            if let Some(name) = string(proxy, "name") {
                match string(proxy, "type") {
                    Some("pass" | "pass-rule") => {}
                    Some("direct" | "reject" | "dns") => fixed_members.push(Value::from(name)),
                    _ => global_members.push(Value::from(name)),
                }
            }
        }
    }
    if let Some(groups) = config.get_mut("proxy-groups").and_then(Value::as_sequence_mut) {
        let region_groups: Vec<_> = groups
            .iter()
            .filter_map(|g| string(g, "name"))
            .filter(|n| region.is_match(n))
            .map(|n| regex::escape(n).replace('`', r"\x60"))
            .collect();
        let group_filter = if region_groups.is_empty() {
            region.as_str().to_owned()
        } else {
            // A group may have a geographic label but contain several regions.
            format!(r"^(?!(?:{})$).*?(?:{})", region_groups.join("|"), region.as_str())
        };
        for group in groups.iter_mut().filter_map(Value::as_mapping_mut) {
            if let Some(name) = group.get("name").and_then(Value::as_str) {
                explicit_global |= name == "GLOBAL";
                global_members.push(name.into());
            }
            let include = |key: &str| group.get(key).and_then(Value::as_bool) == Some(true);
            let dynamic = group
                .get("use")
                .and_then(Value::as_sequence)
                .is_some_and(|v| !v.is_empty())
                || include("include-all")
                || include("include-all-proxies")
                || (has_providers && include("include-all-providers"));
            let mut removed = false;
            let fallback = group
                .get("empty-fallback")
                .and_then(Value::as_str)
                .and_then(|name| safe_fallbacks.get(name))
                .map_or("REJECT", String::as_str);
            if let Some(members) = group.get_mut("proxies").and_then(Value::as_sequence_mut) {
                let before = members.len();
                members.retain(|m| !m.as_str().is_some_and(|name| blocked.contains(name)));
                removed = before != members.len();
                if removed && members.is_empty() && !dynamic {
                    members.push(fallback.into());
                }
            }
            if dynamic {
                add_filter(group, &group_filter)?;
            }
            if dynamic || removed {
                group.insert("empty-fallback".into(), fallback.into());
            }
        }
    }
    if blocked.is_empty() {
        return Ok(());
    }
    if let Some(rules) = config.get_mut("rules").and_then(Value::as_sequence_mut) {
        rewrite_rules(rules, &blocked);
    }
    if let Some(sub_rules) = config.get_mut("sub-rules").and_then(Value::as_mapping_mut) {
        for rules in sub_rules.values_mut().filter_map(Value::as_sequence_mut) {
            rewrite_rules(rules, &blocked);
        }
    }
    let mut needed = HashSet::new();
    for field in config.values() {
        referenced(field, &blocked, &mut needed);
    }
    if !needed.is_empty() {
        let proxies = config["proxies"].as_sequence_mut().expect("removed inline proxies");
        let mut names: Vec<_> = needed.into_iter().collect();
        names.sort();
        for name in names {
            proxies.push(Value::Mapping(Mapping::from_iter([
                ("name".into(), name.into()),
                ("type".into(), "reject".into()),
            ])));
        }
    }
    // The stock GLOBAL selector lists every top-level proxy, including named rejects.
    // Keep its explicit choices available and prevent a vanished selection falling through to DIRECT.
    if !explicit_global {
        global_members.extend([Value::from("REJECT"), Value::from("DIRECT")]);
        global_members.extend(fixed_members);
        let groups = config
            .entry("proxy-groups".into())
            .or_insert_with(|| Value::Sequence(Vec::new()))
            .as_sequence_mut()
            .ok_or_else(|| anyhow!("proxy-groups must be a list"))?;
        groups.push(Value::Mapping(Mapping::from_iter([
            ("name".into(), "GLOBAL".into()),
            ("type".into(), "select".into()),
            ("proxies".into(), Value::Sequence(global_members)),
        ])));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removes_macau_nodes_from_choices_and_rewrites_their_routes() -> Result<()> {
        let mut config: Mapping = serde_yaml_ng::from_str(
            r#"
proxies: [{name: '澳門 MO01', type: http}, {name: '日本', type: http}]
proxy-groups: [{name: '手动', type: select, proxies: ['澳門 MO01', '日本']}]
rules: ['MATCH,澳門 MO01']
"#,
        )?;
        apply(&mut config, false, true)?;
        assert_eq!(config["proxies"].as_sequence().unwrap().len(), 1);
        assert_eq!(
            config["proxy-groups"][0]["proxies"],
            serde_yaml_ng::from_str::<Value>("[日本]")?
        );
        assert_eq!(config["rules"][0].as_str(), Some("MATCH,REJECT"));
        Ok(())
    }

    #[test]
    fn filters_nodes_routes_and_global_without_changing_the_source() -> Result<()> {
        let source: Mapping = serde_yaml_ng::from_str(
            r#"
proxies:
  - {name: '香港 A', type: socks5, server: localhost, port: 1234}
  - {name: Tokyo, type: socks5, server: localhost, port: 1234, dialer-proxy: '香港 A'}
  - {name: Bathkeeper, type: socks5, server: localhost, port: 1234}
proxy-groups:
  - {name: Choice, type: select, proxies: ['香港 A', Tokyo]}
  - {name: HK-only, type: fallback, proxies: ['香港 A']}
rules: ['DOMAIN,test.invalid,Choice', 'IP-CIDR,127.0.0.0/8,香港 A,no-resolve', 'MATCH,HK-only']
sub-rules: { nested: ['MATCH,香港 A'] }
"#,
        )?;
        let mut config = source.clone();
        apply(&mut config, true, false)?;
        assert_eq!(source["proxies"][0]["type"].as_str(), Some("socks5"));
        assert_eq!(
            config["proxy-groups"][0]["proxies"],
            serde_yaml_ng::from_str::<Value>("[Tokyo]")?
        );
        assert_eq!(
            config["proxy-groups"][1]["proxies"],
            serde_yaml_ng::from_str::<Value>("[REJECT]")?
        );
        assert_eq!(
            config["proxy-groups"][2]["proxies"],
            serde_yaml_ng::from_str::<Value>("[Tokyo, Bathkeeper, Choice, HK-only, REJECT, DIRECT]")?
        );
        assert_eq!(
            config["proxies"][2],
            serde_yaml_ng::from_str::<Value>("{name: 香港 A, type: reject}")?
        );
        assert_eq!(
            config["rules"],
            serde_yaml_ng::from_str::<Value>(
                "['DOMAIN,test.invalid,Choice', 'IP-CIDR,127.0.0.0/8,REJECT,no-resolve', 'MATCH,HK-only']"
            )?
        );
        assert_eq!(config["sub-rules"]["nested"][0].as_str(), Some("MATCH,REJECT"));
        Ok(())
    }

    #[test]
    fn leaves_named_global_and_existing_provider_filters_in_place() -> Result<()> {
        let mut config: Mapping = serde_yaml_ng::from_str(
            r#"
proxies: [{name: HK01, type: http}, {name: US01, type: http}]
proxy-providers:
  remote: {type: file, path: nodes.yaml, exclude-filter: paid}
proxy-groups:
  - {name: GLOBAL, type: select, proxies: [HK01, US01]}
  - {name: Dynamic, type: select, use: [remote], exclude-filter: test}
"#,
        )?;
        apply(&mut config, true, false)?;
        assert_eq!(config["proxies"].as_sequence().map(Vec::len), Some(1));
        assert_eq!(config["proxy-groups"].as_sequence().map(Vec::len), Some(2));
        assert_eq!(
            config["proxy-groups"][0]["proxies"],
            serde_yaml_ng::from_str::<Value>("[US01]")?
        );
        assert!(
            config["proxy-providers"]["remote"]["exclude-filter"]
                .as_str()
                .unwrap()
                .starts_with("paid`")
        );
        assert!(
            config["proxy-groups"][1]["exclude-filter"]
                .as_str()
                .unwrap()
                .starts_with("test`")
        );
        assert_eq!(config["proxy-groups"][1]["empty-fallback"].as_str(), Some("REJECT"));
        Ok(())
    }

    #[test]
    fn avoids_direct_fallback_when_other_subscription_filters_empty_the_group() -> Result<()> {
        let mut config: Mapping = serde_yaml_ng::from_str(
            r#"
proxies: [{name: HK01, type: http}, {name: Japan, type: http}]
proxy-groups:
  - {name: Filtered, type: select, proxies: [HK01, Japan], exclude-filter: Japan, empty-fallback: DIRECT}
  - {name: Private, type: select, proxies: [HK01], empty-fallback: Japan}
"#,
        )?;
        apply(&mut config, true, false)?;
        assert_eq!(config["proxy-groups"][0]["empty-fallback"].as_str(), Some("REJECT"));
        assert_eq!(
            config["proxy-groups"][1]["proxies"],
            serde_yaml_ng::from_str::<Value>("[Japan]")?
        );
        Ok(())
    }

    #[test]
    fn identifies_node_labels_without_matching_letters_inside_words() {
        for name in [
            "香港",
            "香 港",
            "🇭🇰 Stream",
            "HK-1",
            "hkbn01",
            "hkG",
            "ＨＫ９",
            "Hong.Kong",
        ] {
            assert!(HK.is_match(name), "{name}");
        }
        for name in ["Bathkeeper", "shkola", "hkexample", "Tokyo", "Germany 5x"] {
            assert!(!HK.is_match(name), "{name}");
        }
        for name in [
            "澳门",
            "澳 門",
            "🇲🇴 01",
            "Macau",
            "mAcAo-02",
            "MO01",
            "日本_MO_02",
            "ＭＯ９",
            "MFM-1",
        ] {
            assert!(MO.is_match(name), "{name}");
        }
        for name in [
            "Tokyo",
            "Moscow",
            "PremiumOne",
            "🇦🇺 澳大利亚",
            "Macauley",
            "MOdE",
            "ＹＭＯ",
        ] {
            assert!(!MO.is_match(name), "{name}");
        }
    }

    #[test]
    fn uses_the_enabled_regions_for_nodes_and_dynamic_providers() -> Result<()> {
        let source: Mapping = serde_yaml_ng::from_str(
            r#"
proxies: [{name: HK01, type: http}, {name: MO01, type: http}, {name: Tokyo, type: http}]
proxy-providers: { remote: {type: file, path: nodes.yaml} }
proxy-groups: [{name: Auto, type: select, use: [remote]}]
"#,
        )?;
        for (hk, mo) in [(false, false), (true, false), (false, true), (true, true)] {
            let mut config = source.clone();
            apply(&mut config, hk, mo)?;
            if !hk && !mo {
                assert_eq!(config, source);
                continue;
            }
            let nodes = config["proxies"].as_sequence().unwrap();
            let filter = config["proxy-providers"]["remote"]["exclude-filter"].as_str().unwrap();
            assert_eq!(config["proxy-groups"][0]["exclude-filter"].as_str(), Some(filter));
            let filter = Regex::new(filter)?;
            for (name, blocked) in [("HK01", hk), ("MO01", mo), ("Tokyo", false)] {
                assert_eq!(nodes.iter().any(|n| string(n, "name") == Some(name)), !blocked);
                assert_eq!(filter.is_match(name), blocked);
            }
        }
        Ok(())
    }
}
