use crate::{
    cmd::CmdResult,
    config::{Config, IVerge},
    enhance::tun_bypass,
    mesh,
};
use serde::Serialize;
use serde_yaml_ng::{Mapping, Value};

#[derive(Debug, Serialize, specta::Type, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum RuleSource {
    Mode,
    Mesh,
    Custom,
    Bypass,
    Profile,
    Unknown,
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PathPreview {
    source: RuleSource,
    position: Option<u32>,
    kind: String,
    target: Option<String>,
    partial: bool,
}

// Reconstruct only the prepended rows, without running any subscription scripts.
// If the overlay has changed since activation the origin of a rule is unknown.
fn layers(config: &Mapping, profile: &str, verge: &IVerge) -> Option<[usize; 3]> {
    let mut head = Mapping::new();
    for key in ["tun", "proxy-groups"] {
        if let Some(value) = config.get(key) {
            head.insert(key.into(), value.clone());
        }
    }
    let count = |m: &Mapping| m.get("rules").and_then(Value::as_sequence).map_or(0, Vec::len);
    tun_bypass::apply(&mut head, verge.relay_tun_bypass_apps.as_deref().unwrap_or_default()).ok()?;
    let bypass = count(&head);
    if let Some(custom) = verge.relay_visual_rules.as_ref().and_then(|rules| rules.get(profile)) {
        super::visual::merge(&mut head, custom).ok()?;
    }
    let user = count(&head);
    mesh::enhance(&mut head).ok()?;
    let total = count(&head);
    if total > 0
        && !config
            .get("rules")?
            .as_sequence()?
            .starts_with(head.get("rules")?.as_sequence()?)
    {
        return None;
    }
    Some([total - user, total - bypass, total])
}

fn suffix(host: &str, pattern: &str) -> bool {
    host == pattern || host.strip_suffix(pattern).is_some_and(|rest| rest.ends_with('.'))
}

fn inline(config: &Mapping, name: &str, host: &str) -> Option<bool> {
    let provider = config.get("rule-providers")?.get(name)?;
    if provider.get("type")?.as_str()? != "inline" || provider.get("behavior")?.as_str()? != "domain" {
        return None;
    }
    let mut uncertain = false;
    for entry in provider.get("payload")?.as_sequence()? {
        let pattern = entry.as_str()?.to_ascii_lowercase();
        if pattern.contains('*') || pattern.starts_with('.') {
            uncertain = true;
        } else if pattern
            .strip_prefix("+.")
            .map_or(host == pattern, |domain| suffix(host, domain))
        {
            return Some(true);
        }
    }
    (!uncertain).then_some(false)
}

fn predict(config: &Mapping, mode: &str, value: &str, process: bool, layers: Option<[usize; 3]>) -> PathPreview {
    let mut result = PathPreview {
        source: RuleSource::Unknown,
        position: None,
        kind: String::new(),
        target: None,
        partial: false,
    };
    if mode != "rule" {
        if matches!(mode, "direct" | "global") {
            result.source = RuleSource::Mode;
            result.kind = mode.to_owned();
            result.target = Some(mode.to_ascii_uppercase());
        }
        return result;
    }
    let rows = config.get("rules").and_then(Value::as_sequence);
    for (index, row) in rows.into_iter().flatten().enumerate() {
        let Some(raw) = row.as_str() else {
            result.partial = true;
            continue;
        };
        let mut parts = raw.split(',').map(str::trim);
        let kind = parts.next().unwrap_or_default().to_ascii_uppercase();
        let payload = parts.next().unwrap_or_default();
        let target = if kind == "MATCH" {
            payload
        } else {
            parts.next().unwrap_or_default()
        };
        let matched = match kind.as_str() {
            "MATCH" => Some(true),
            "PROCESS-NAME" if process => Some(value.eq_ignore_ascii_case(payload)),
            "DOMAIN" if !process => Some(value.eq_ignore_ascii_case(payload)),
            "DOMAIN-SUFFIX" if !process => Some(suffix(value, &payload.to_ascii_lowercase())),
            "DOMAIN-KEYWORD" if !process => Some(value.contains(&payload.to_ascii_lowercase())),
            "RULE-SET" if !process => inline(config, payload, value),
            _ => None,
        };
        if matched.is_none() || target.is_empty() {
            result.partial = true;
            continue;
        }
        if matched == Some(true) {
            result.source = match layers {
                None => RuleSource::Unknown,
                Some([end, _, _]) if index < end => RuleSource::Mesh,
                Some([_, end, _]) if index < end => RuleSource::Custom,
                Some([_, _, end]) if index < end => RuleSource::Bypass,
                Some(_) => RuleSource::Profile,
            };
            result.position = u32::try_from(index + 1).ok();
            result.kind = kind;
            result.target = Some(target.to_owned());
            break;
        }
    }
    result
}

#[tauri::command]
#[specta::specta]
pub async fn preview_network_path(profile: String, query: String, process: bool) -> CmdResult<PathPreview> {
    let valid = if process {
        super::visual::valid_process(&query)
    } else {
        super::visual::valid_domain(&query)
    };
    if !valid {
        return Err("Invalid path query".into());
    }
    let _write = Config::try_lock_config_write().map_err(|_| "Network settings are busy")?;
    if Config::profiles().await.data_arc().current.as_deref() != Some(profile.as_str()) {
        return Err("Active profile changed".into());
    }
    let runtime = Config::runtime().await.data_arc();
    let config = runtime.config.as_ref().ok_or("Runtime unavailable")?;
    let mode = Config::clash().await.data_arc().get_mode().unwrap_or_default();
    let verge = Config::verge().await.data_arc();
    Ok(predict(
        config,
        &mode.to_ascii_lowercase(),
        &query.to_lowercase(),
        process,
        layers(config, &profile, &verge),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    // The lab consumes only the rules built by the client. It constructs all listeners itself.
    #[test]
    #[ignore = "Run via desktop/build/test-network-lab.ps1 in an empty lab directory"]
    fn compile_isolated_paths() -> anyhow::Result<()> {
        use crate::network::visual::{self, VisualRoute};
        use serde_json::json;
        use std::fs;

        let rows: Vec<serde_json::Value> = serde_json::from_slice(&fs::read("requests.json")?)?;
        let requests: Vec<VisualRoute> = serde_json::from_value(rows.clone().into())?;
        let groups: Vec<_> = rows
            .iter()
            .map(|item| json!({"name": item["target"], "type": "select"}))
            .collect();
        let mut config: Mapping = serde_json::from_value(json!({
            "proxy-groups": groups, "rules": ["MATCH,REJECT"], "tun": {"enable": false}
        }))?;
        visual::merge(&mut config, &requests)?;
        let verge = IVerge {
            relay_visual_rules: Some(visual::ProfileRules::from([("lab".into(), requests)])),
            ..IVerge::default()
        };
        let boundary = layers(&config, "lab", &verge);
        let mut results = serde_json::Map::new();
        for row in rows {
            let host = row["value"].as_str().unwrap();
            let path = predict(&config, "rule", host, false, boundary);
            assert_eq!(path.source, RuleSource::Custom);
            assert!(!path.partial);
            assert_eq!(path.target.as_deref(), row["target"].as_str());
            results.insert(host.to_owned(), serde_json::to_value(path)?);
        }
        let other = predict(&config, "rule", "unlisted.invalid", false, boundary);
        assert_eq!(other.target.as_deref(), Some("REJECT"));
        let file = fs::File::create_new("plan.json")?;
        serde_json::to_writer(
            file,
            &json!({
                "version": env!("CARGO_PKG_VERSION"), "rules": config["rules"], "predictions": results,
            }),
        )?;
        Ok(())
    }

    #[test]
    fn explains_first_match_and_flags_unresolved_precedence() {
        let cfg: Mapping = serde_yaml_ng::from_str(
            r#"
tun: {enable: true}
rule-providers:
  Library: {type: inline, behavior: domain, payload: ['+.school.example', 'only.example']}
rules:
  - PROCESS-NAME,app.exe,DIRECT
  - RULE-SET,Library,Campus
  - DOMAIN-SUFFIX,example,Other
  - MATCH,Default
"#,
        )
        .unwrap();
        let verge = IVerge {
            relay_tun_bypass_apps: Some(vec!["app.exe".into()]),
            ..Default::default()
        };
        let boundary = layers(&cfg, "lab", &verge);
        let app = predict(&cfg, "rule", "app.exe", true, boundary);
        assert_eq!(app.source, RuleSource::Bypass);
        assert!(!app.partial);
        let site = predict(&cfg, "rule", "lib.school.example", false, boundary);
        assert!(site.partial);
        assert_eq!(site.target.as_deref(), Some("Campus"));
        assert_eq!(site.position, Some(2));
        assert_eq!(site.source, RuleSource::Profile);
        for other in ["evilschool.example", "sub.only.example"] {
            assert_eq!(
                predict(&cfg, "rule", other, false, boundary).target.as_deref(),
                Some("Other")
            );
        }
        assert_eq!(
            predict(&cfg, "direct", "only.example", false, boundary).source,
            RuleSource::Mode
        );
    }
}
