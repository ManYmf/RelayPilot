//! Inject DIRECT process and Fake-IP bypass rules for selected applications when TUN is active.
use anyhow::{Result, anyhow};
use serde_yaml_ng::{Mapping, Value};
use smartstring::alias::String;
use std::collections::HashSet;

struct CompanionHints {
    processes: &'static [&'static str],
    domain_suffixes: &'static [&'static str],
}

const EMPTY_HINTS: CompanionHints = CompanionHints {
    processes: &[],
    domain_suffixes: &[],
};

// Remote-desktop and P2P clients often split signaling across helper daemons and resolve
// endpoints through the OS DNS service before opening sockets, so Fake-IP must also be skipped.
fn companion_hints(stem_lower: &str) -> CompanionHints {
    match stem_lower {
        "todesk" | "todesk_service" | "zagent" => CompanionHints {
            processes: &["ToDesk.exe", "zagent.exe"],
            domain_suffixes: &["todesk.com"],
        },
        "awesun" | "sunloginclient" => CompanionHints {
            processes: &["AweSun.exe", "SunloginClient.exe"],
            domain_suffixes: &["oray.com", "oray.net", "orayimg.com"],
        },
        "rustdesk" => CompanionHints {
            processes: &["rustdesk.exe"],
            domain_suffixes: &["rustdesk.com"],
        },
        "parsecd" | "pservice" => CompanionHints {
            processes: &["parsecd.exe", "pservice.exe"],
            domain_suffixes: &["parsec.app"],
        },
        _ => EMPTY_HINTS,
    }
}

// Mihomo splits rule strings on literal commas, so commas in regex payloads must use hex escapes.
fn escape_rule_regex(text: &str, unify_separators: bool) -> std::string::String {
    let mut out = std::string::String::with_capacity(text.len() + 16);
    for ch in text.chars() {
        match ch {
            '\\' | '/' if unify_separators => out.push_str(r"[\\/]"),
            ',' => out.push_str(r"\x2c"),
            '.' | '+' | '*' | '?' | '(' | ')' | '|' | '[' | ']' | '{' | '}' | '^' | '$' | '\\' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out
}

fn extract_stem_lower(name_or_path: &str) -> std::string::String {
    let trimmed = name_or_path.trim_end_matches(['\\', '/', '*']);
    let base = trimmed.rsplit(['\\', '/']).next().unwrap_or(trimmed);
    let stem = base.rsplit_once('.').map_or(base, |(prefix, ext)| {
        if ext.eq_ignore_ascii_case("exe") || ext.eq_ignore_ascii_case("app") {
            prefix
        } else {
            base
        }
    });
    stem.to_ascii_lowercase()
}

fn push_unique(
    items: &mut Vec<std::string::String>,
    seen: &mut HashSet<std::string::String>,
    item: std::string::String,
) {
    if seen.insert(item.clone()) {
        items.push(item);
    }
}

fn collect_entry_rules(
    raw: &str,
    rules: &mut Vec<std::string::String>,
    seen_rules: &mut HashSet<std::string::String>,
    fake_ip_filters: &mut Vec<&'static str>,
) {
    let entry = raw.trim();
    if entry.is_empty() {
        return;
    }

    let is_dir = entry.ends_with('\\') || entry.ends_with('/') || entry.ends_with(r"\*") || entry.ends_with("/*");

    if is_dir {
        let dir = entry.trim_end_matches('*').trim_end_matches(['\\', '/']);
        if dir.is_empty() {
            return;
        }
        let pattern = escape_rule_regex(dir, true);
        push_unique(
            rules,
            seen_rules,
            format!(r"PROCESS-PATH-REGEX,(?i)^{pattern}[\\/].+,DIRECT"),
        );
    } else if entry.contains(['\\', '/']) {
        if entry.contains(',') {
            let pattern = escape_rule_regex(entry, true);
            push_unique(rules, seen_rules, format!("PROCESS-PATH-REGEX,(?i)^{pattern}$,DIRECT"));
        } else {
            push_unique(rules, seen_rules, format!("PROCESS-PATH,{entry},DIRECT"));
        }
    } else if entry.contains(',') {
        let pattern = escape_rule_regex(entry, false);
        push_unique(rules, seen_rules, format!("PROCESS-NAME-REGEX,(?i)^{pattern}$,DIRECT"));
    } else {
        push_unique(rules, seen_rules, format!("PROCESS-NAME,{entry},DIRECT"));
    }

    let hints = companion_hints(&extract_stem_lower(entry));
    for proc_name in hints.processes {
        push_unique(rules, seen_rules, format!("PROCESS-NAME,{proc_name},DIRECT"));
    }
    for domain in hints.domain_suffixes {
        push_unique(rules, seen_rules, format!("DOMAIN-SUFFIX,{domain},DIRECT"));
        if !fake_ip_filters.contains(domain) {
            fake_ip_filters.push(domain);
        }
    }
}

pub(crate) fn apply(config: &mut Mapping, apps: &[String]) -> Result<()> {
    let tun_enabled = config
        .get("tun")
        .and_then(Value::as_mapping)
        .and_then(|tun| tun.get("enable"))
        .and_then(Value::as_bool)
        == Some(true);
    if !tun_enabled {
        return Ok(());
    }

    let mut head_rules = Vec::new();
    let mut seen_rules = HashSet::new();
    let mut fake_ip_filters = Vec::new();

    for app in apps {
        collect_entry_rules(app.as_str(), &mut head_rules, &mut seen_rules, &mut fake_ip_filters);
    }

    if head_rules.is_empty() {
        return Ok(());
    }

    if config
        .get("find-process-mode")
        .and_then(Value::as_str)
        .is_some_and(|mode| mode.trim().eq_ignore_ascii_case("off"))
    {
        config.insert(Value::from("find-process-mode"), Value::from("strict"));
    }

    if !fake_ip_filters.is_empty()
        && let Some(dns) = config.get_mut("dns").and_then(Value::as_mapping_mut)
    {
        let is_redir_host = dns
            .get("enhanced-mode")
            .and_then(Value::as_str)
            .is_some_and(|mode| mode.eq_ignore_ascii_case("redir-host"));
        let mode = dns
            .get("fake-ip-filter-mode")
            .and_then(Value::as_str)
            .unwrap_or("blacklist");
        let rule_mode = mode.eq_ignore_ascii_case("rule");

        if !is_redir_host && !mode.eq_ignore_ascii_case("whitelist") {
            let filters = dns
                .entry(Value::from("fake-ip-filter"))
                .or_insert_with(|| Value::Sequence(Vec::new()))
                .as_sequence_mut()
                .ok_or_else(|| anyhow!("dns.fake-ip-filter must be a list"))?;
            // Rule-mode filters are evaluated top-down and may end in MATCH.
            // Plain domain patterns are invalid in that mode.
            let entries: Vec<_> = fake_ip_filters
                .into_iter()
                .map(|domain| {
                    Value::from(if rule_mode {
                        format!("DOMAIN-SUFFIX,{domain},real-ip")
                    } else {
                        format!("+.{domain}")
                    })
                })
                .collect();
            if rule_mode {
                filters.retain(|existing| !entries.contains(existing));
                filters.splice(0..0, entries);
            } else {
                for entry in entries {
                    if !filters.contains(&entry) {
                        filters.push(entry);
                    }
                }
            }
        }
    }

    let rules = config
        .entry(Value::from("rules"))
        .or_insert_with(|| Value::Sequence(Vec::new()))
        .as_sequence_mut()
        .ok_or_else(|| anyhow!("Mihomo rules must be a list"))?;

    rules.retain(|existing| existing.as_str().is_none_or(|text| !seen_rules.contains(text)));
    rules.splice(0..0, head_rules.into_iter().map(Value::from));

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prepends_direct_rules_and_fake_ip_filters_idempotently_when_tun_is_active() -> Result<()> {
        let mut config: Mapping = serde_yaml_ng::from_str(
            r"
find-process-mode: off
tun:
  enable: true
dns:
  enable: true
  enhanced-mode: fake-ip
  fake-ip-filter:
    - '*.lan'
rules:
  - GEOIP,CN,DIRECT
  - MATCH,Proxy
",
        )?;
        let apps = vec![
            String::from(r"D:\Toolkits\ToDesk\ToDesk.exe"),
            String::from(r"D:\Apps\CustomDir\"),
            String::from("plain.exe"),
        ];

        apply(&mut config, &apps)?;
        let once = config.clone();
        apply(&mut config, &apps)?;
        assert_eq!(config, once);

        assert_eq!(config["find-process-mode"].as_str(), Some("strict"));
        let filters = config["dns"]["fake-ip-filter"]
            .as_sequence()
            .ok_or_else(|| anyhow!("missing fake-ip-filter"))?;
        assert!(filters.contains(&Value::from("+.todesk.com")));

        let rules = config["rules"].as_sequence().ok_or_else(|| anyhow!("missing rules"))?;
        assert_eq!(
            rules[0].as_str(),
            Some(r"PROCESS-PATH,D:\Toolkits\ToDesk\ToDesk.exe,DIRECT")
        );
        assert_eq!(rules[1].as_str(), Some("PROCESS-NAME,ToDesk.exe,DIRECT"));
        assert_eq!(rules[2].as_str(), Some("PROCESS-NAME,zagent.exe,DIRECT"));
        assert_eq!(rules[3].as_str(), Some("DOMAIN-SUFFIX,todesk.com,DIRECT"));
        assert_eq!(
            rules[4].as_str(),
            Some(r"PROCESS-PATH-REGEX,(?i)^D:[\\/]Apps[\\/]CustomDir[\\/].+,DIRECT")
        );
        assert_eq!(rules[5].as_str(), Some("PROCESS-NAME,plain.exe,DIRECT"));
        assert_eq!(rules[6].as_str(), Some("GEOIP,CN,DIRECT"));
        Ok(())
    }

    #[test]
    fn leaves_configuration_untouched_when_tun_is_disabled_or_apps_are_empty() -> Result<()> {
        let base: Mapping = serde_yaml_ng::from_str(
            r"
tun:
  enable: false
rules:
  - MATCH,Proxy
",
        )?;
        let mut disabled = base.clone();
        apply(&mut disabled, &[String::from("ToDesk.exe")])?;
        assert_eq!(disabled, base);

        let mut enabled_empty: Mapping = serde_yaml_ng::from_str(
            r"
tun:
  enable: true
rules:
  - MATCH,Proxy
",
        )?;
        let snapshot = enabled_empty.clone();
        apply(&mut enabled_empty, &[String::from("   ")])?;
        assert_eq!(enabled_empty, snapshot);
        Ok(())
    }

    #[test]
    fn companion_dns_filters_respect_rule_whitelist_and_redir_host_modes() -> Result<()> {
        for (mode, enhanced, expected) in [
            (
                "rule",
                "fake-ip",
                &["DOMAIN-SUFFIX,todesk.com,real-ip", "MATCH,fake-ip"][..],
            ),
            ("whitelist", "fake-ip", &["+.example.org"][..]),
            ("blacklist", "redir-host", &["+.example.org"][..]),
        ] {
            let original = if mode == "rule" {
                "MATCH,fake-ip"
            } else {
                "+.example.org"
            };
            let mut config: Mapping = serde_yaml_ng::from_str(&format!(
                "tun: {{enable: true}}\ndns:\n  enhanced-mode: {enhanced}\n  fake-ip-filter-mode: {mode}\n  fake-ip-filter: ['{original}']"
            ))?;
            for _ in 0..2 {
                apply(&mut config, &["ToDesk.exe".into(), "zagent.exe".into()])?;
                assert_eq!(config["dns"]["fake-ip-filter"], serde_yaml_ng::to_value(expected)?);
            }
        }
        Ok(())
    }

    #[test]
    fn escapes_commas_in_paths_so_mihomo_rule_fields_do_not_split() -> Result<()> {
        let mut config: Mapping = serde_yaml_ng::from_str(
            r"
tun:
  enable: true
rules:
  - MATCH,Proxy
",
        )?;
        apply(&mut config, &[String::from(r"D:\Apps\Foo, Bar\client.exe")])?;
        let first = config["rules"][0].as_str().ok_or_else(|| anyhow!("missing rule"))?;
        assert_eq!(first.split(',').count(), 3);
        assert!(first.starts_with("PROCESS-PATH-REGEX,"));
        assert!(first.ends_with(",DIRECT"));
        Ok(())
    }
}
