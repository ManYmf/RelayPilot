use super::seq::SeqMap;
use anyhow::{Result, anyhow, ensure};
use serde::Deserialize;
use serde_yaml_ng::{Mapping, Value};
use std::collections::{HashMap, HashSet};

pub(super) fn add_selector_to_node_list(config: &mut Mapping) {
    if config.is_empty()
        || config
            .keys()
            .any(|key| !matches!(key.as_str(), Some("proxies" | "proxy-providers")))
    {
        return;
    }
    let mut name = String::from("节点选择");
    let nodes = config.get("proxies").and_then(Value::as_sequence);
    while nodes
        .into_iter()
        .flatten()
        .any(|node| node.get("name").and_then(Value::as_str) == Some(name.as_str()))
    {
        name.push('组');
    }
    let mut group = Mapping::new();
    group.insert("name".into(), name.clone().into());
    group.insert("type".into(), "select".into());
    group.insert("include-all".into(), true.into());
    config.insert("proxy-groups".into(), Value::Sequence(vec![Value::Mapping(group)]));
    config.insert(
        "rules".into(),
        Value::Sequence(vec![Value::from(format!("MATCH,{name}"))]),
    );
}

#[derive(Clone, Debug, Default, Deserialize)]
pub(super) struct GroupOverlay {
    #[serde(flatten)]
    pub sequence: SeqMap,
    #[serde(flatten)]
    pub policy: ImportedPolicy,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub(super) struct ImportedPolicy {
    #[serde(rename = "policy-replacements")]
    replacements: Vec<Mapping>,
    #[serde(rename = "policy-attachments")]
    attachments: Vec<Attachment>,
    #[serde(rename = "policy-imported")]
    imported: Vec<String>,
    #[serde(rename = "policy-routes")]
    routes: Vec<DomainRoute>,
}

#[derive(Clone, Debug, Deserialize)]
struct Attachment {
    parent: String,
    child: String,
}

#[derive(Clone, Debug, Deserialize)]
struct DomainRoute {
    #[serde(rename = "type")]
    kind: String,
    domain: String,
    target: String,
}

impl DomainRoute {
    fn matcher(&self) -> Result<String> {
        ensure!(
            matches!(self.kind.as_str(), "DOMAIN" | "DOMAIN-SUFFIX"),
            "域名分流规则类型无效"
        );
        ensure!(
            !self.target.is_empty() && self.target.trim() == self.target && !self.target.contains([',', '\r', '\n']),
            "域名规则目标组名无效"
        );
        ensure!(!self.domain.contains([',', '\r', '\n']), "域名不能包含逗号或换行");
        let raw = self.domain.trim();
        let domain = raw.strip_suffix('.').unwrap_or(raw).to_ascii_lowercase();
        ensure!(
            domain.len() <= 253
                && domain.split('.').all(|label| !label.is_empty()
                    && label.len() <= 63
                    && !label.starts_with('-')
                    && !label.ends_with('-')
                    && label.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-'))
                && domain
                    .rsplit('.')
                    .next()
                    .is_some_and(|tld| !tld.bytes().all(|c| c.is_ascii_digit())),
            "请输入有效域名，国际域名请使用 Punycode"
        );
        Ok(format!("{},{domain}", self.kind))
    }
}

impl ImportedPolicy {
    pub fn apply(&self, config: &mut Mapping) -> Result<HashSet<String>> {
        if self.imported.is_empty()
            && self.replacements.is_empty()
            && self.attachments.is_empty()
            && self.routes.is_empty()
        {
            return Ok(HashSet::new());
        }
        let providers: HashSet<String> = config
            .get("proxy-providers")
            .and_then(Value::as_mapping)
            .into_iter()
            .flat_map(Mapping::keys)
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        let groups = config
            .get_mut("proxy-groups")
            .and_then(Value::as_sequence_mut)
            .ok_or_else(|| anyhow!("策略组列表缺失，请检查当前订阅"))?;
        let by_name: HashMap<String, usize> = groups
            .iter()
            .enumerate()
            .filter_map(|(i, g)| Some((g.get("name")?.as_str()?.to_owned(), i)))
            .collect();
        for group in &self.replacements {
            let name = group
                .get("name")
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow!("覆盖组缺少名称"))?;
            let index = by_name
                .get(name)
                .ok_or_else(|| anyhow!("订阅已移除被覆盖的策略组：{name}"))?;
            groups[*index] = Value::Mapping(group.clone());
        }
        let mut roots = self.imported.clone();
        for link in &self.attachments {
            let index = by_name
                .get(&link.parent)
                .ok_or_else(|| anyhow!("订阅缺少上层策略组：{}", link.parent))?;
            ensure!(by_name.contains_key(&link.child), "导入的策略组不存在：{}", link.child);
            let parent = groups[*index].as_mapping_mut().ok_or_else(|| anyhow!("无效的策略组"))?;
            ensure!(
                parent.get("type").and_then(Value::as_str) == Some("select"),
                "上层组已不再是手选组：{}",
                link.parent
            );
            let members = parent
                .entry(Value::from("proxies"))
                .or_insert_with(|| Value::Sequence(Vec::new()))
                .as_sequence_mut()
                .ok_or_else(|| anyhow!("上层组的 proxies 不是列表：{}", link.parent))?;
            if !members.iter().any(|m| m.as_str() == Some(link.child.as_str())) {
                members.push(Value::from(link.child.as_str()));
            }
            roots.push(link.parent.clone());
        }
        let mut strict = HashSet::new();
        while let Some(name) = roots.pop() {
            if !strict.insert(name.clone()) {
                continue;
            }
            let idx = by_name
                .get(&name)
                .ok_or_else(|| anyhow!("导入的策略组已不存在：{name}"))?;
            let group = &groups[*idx];
            for provider in group
                .get("use")
                .and_then(Value::as_sequence)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                ensure!(
                    providers.contains(provider),
                    "策略组 {name} 引用了已移除的 provider：{provider}"
                );
            }
            roots.extend(
                group
                    .get("proxies")
                    .and_then(Value::as_sequence)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .filter(|n| by_name.contains_key(*n))
                    .map(str::to_owned),
            );
        }
        if !self.routes.is_empty() {
            let mut managed = Vec::with_capacity(self.routes.len());
            let mut matchers = HashSet::new();
            for route in &self.routes {
                ensure!(
                    self.imported.contains(&route.target) && by_name.contains_key(&route.target),
                    "域名规则的目标导入组已失效"
                );
                let matcher = route.matcher()?;
                ensure!(matchers.insert(matcher.clone()), "覆盖中存在重复域名匹配条件");
                managed.push(Value::from(format!("{matcher},{}", route.target)));
            }
            let rules = config
                .entry(Value::from("rules"))
                .or_insert_with(|| Value::Sequence(Vec::new()))
                .as_sequence_mut()
                .ok_or_else(|| anyhow!("订阅 rules 需要规则列表"))?;
            if !rules.starts_with(&managed) {
                rules.splice(0..0, managed);
            }
        }
        // Preserve references for Mihomo's validation instead of silently dropping missing members.
        Ok(strict)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attaches_to_new_subscription_members_in_place() -> Result<()> {
        let policy: ImportedPolicy =
            serde_yaml_ng::from_str("policy-imported: [Work]\npolicy-attachments: [{parent: Pick, child: Work}]")?;
        let mut config: Mapping = serde_yaml_ng::from_str(
            "proxy-groups: [{name: Pick, type: select, proxies: [A, B]}, {name: Work, type: select, proxies: [DIRECT]}]",
        )?;
        let strict = policy.apply(&mut config)?;
        assert!(strict.contains("Pick") && strict.contains("Work"));
        assert_eq!(
            config["proxy-groups"][0]["proxies"],
            serde_yaml_ng::from_str::<Value>("[A, B, Work]")?
        );
        policy.apply(&mut config)?;
        assert_eq!(
            config["proxy-groups"][0]["proxies"].as_sequence().map(Vec::len),
            Some(3)
        );
        Ok(())
    }

    #[test]
    fn missing_provider_blocks_managed_group() -> Result<()> {
        let mut config: Mapping =
            serde_yaml_ng::from_str("proxy-groups: [{name: Work, type: select, use: [removed]}]")?;
        let policy: ImportedPolicy = serde_yaml_ng::from_str("policy-imported: [Work]")?;
        assert!(policy.apply(&mut config).is_err());
        Ok(())
    }

    #[test]
    fn domain_rules_precede_existing_rules_once_and_survive_refresh() -> Result<()> {
        let policy: ImportedPolicy = serde_yaml_ng::from_str(
            "policy-imported: [Work]\npolicy-routes: [{type: DOMAIN, domain: API.Example., target: Work}]",
        )?;
        let original: Mapping = serde_yaml_ng::from_str(
            "proxy-groups: [{name: Work, type: select, proxies: [DIRECT]}]\nrules: ['DOMAIN-SUFFIX,example,DIRECT','MATCH,REJECT']",
        )?;
        let mut config = original.clone();
        policy.apply(&mut config)?;
        let once = config.clone();
        policy.apply(&mut config)?;
        assert_eq!(config, once);
        assert_eq!(
            config["rules"],
            serde_yaml_ng::from_str::<Value>(
                "['DOMAIN,api.example,Work','DOMAIN-SUFFIX,example,DIRECT','MATCH,REJECT']"
            )?
        );
        for invalid in [
            "type: DOMAIN, domain: 'example.org,DIRECT', target: Work",
            "type: DOMAIN-SUFFIX, domain: example.org, target: Missing",
        ] {
            let bad: ImportedPolicy =
                serde_yaml_ng::from_str(&format!("policy-imported: [Work]\npolicy-routes: [{{{invalid}}}]"))?;
            assert!(bad.apply(&mut original.clone()).is_err());
        }
        Ok(())
    }
}
