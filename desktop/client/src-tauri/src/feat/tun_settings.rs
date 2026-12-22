//! Settings shared by the TUN editor and the process-bypass list.
use super::{
    effects::{Effect, Effects},
    executor::{self, Patch},
};
use crate::{
    config::{Config, IVerge, ProfileTunScope, profiles::PROFILE_WRITE_LOCK},
    constants::tun,
};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use serde_yaml_ng::{Mapping, Value};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(default, rename_all = "kebab-case")]
pub struct TunOptions {
    stack: String,
    device: String,
    auto_route: bool,
    auto_redirect: bool,
    auto_detect_interface: bool,
    dns_hijack: Vec<String>,
    dns_mode: String,
    route_exclude_address: Vec<String>,
    strict_route: bool,
    mtu: u32,
}

impl Default for TunOptions {
    fn default() -> Self {
        Self {
            stack: tun::DEFAULT_STACK.to_owned(),
            device: if cfg!(target_os = "macos") {
                "utun1024"
            } else {
                "Mihomo"
            }
            .to_owned(),
            auto_route: true,
            auto_redirect: false,
            auto_detect_interface: true,
            dns_hijack: tun::DNS_HIJACK.iter().map(|s| (*s).to_owned()).collect(),
            dns_mode: String::new(),
            route_exclude_address: vec![],
            strict_route: false,
            mtu: 1500,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TunSettings {
    tun: TunOptions,
    bypass_apps: Vec<String>,
}

// Never read the enhanced runtime here. It may contain transient mesh routes,
// subscription defaults and other fields that don't belong in user settings.
fn saved_settings(clash: &Mapping, verge: &IVerge) -> Result<TunSettings> {
    Ok(TunSettings {
        tun: clash
            .get("tun")
            .cloned()
            .map(serde_yaml_ng::from_value)
            .transpose()?
            .unwrap_or_default(),
        bypass_apps: verge
            .relay_tun_bypass_apps
            .iter()
            .flatten()
            .map(ToString::to_string)
            .collect(),
    })
}

pub async fn read_tun_settings() -> Result<TunSettings> {
    let _write = Config::lock_config_write().await;
    let clash = Config::clash().await.data_arc();
    let verge = Config::verge().await.data_arc();
    saved_settings(&clash.0, &verge)
}

fn changes(
    clash: &Mapping,
    verge: &IVerge,
    expected: &TunSettings,
    settings: &TunSettings,
) -> Result<(Mapping, IVerge)> {
    ensure!(
        saved_settings(clash, verge)? == *expected,
        "TUN settings changed. Reopen the editor and retry."
    );
    let mut patch = Mapping::new();
    if expected.tun != settings.tun {
        let mut tun = clash
            .get("tun")
            .and_then(Value::as_mapping)
            .cloned()
            .unwrap_or_default();
        let before = serde_yaml_ng::to_value(&expected.tun)?;
        let after = serde_yaml_ng::to_value(&settings.tun)?;
        // Keep unknown keys and never persist defaults for untouched fields.
        for (key, value) in after.as_mapping().into_iter().flatten() {
            if before.get(key) != Some(value) {
                tun.insert(key.clone(), value.clone());
            }
        }
        patch.insert("tun".into(), Value::Mapping(tun));
    }
    let apps = IVerge {
        relay_tun_bypass_apps: (expected.bypass_apps != settings.bypass_apps)
            .then(|| settings.bypass_apps.iter().map(|s| s.as_str().into()).collect()),
        ..IVerge::default()
    };
    Ok((patch, apps))
}

pub async fn save_tun_settings(expected: &TunSettings, settings: &TunSettings) -> Result<()> {
    let write = Config::try_lock_config_write()?;
    let clash = Config::clash().await.data_arc();
    let verge = Config::verge().await.data_arc();
    let (patch, apps) = changes(&clash.0, &verge, expected, settings)?;
    match (!patch.is_empty(), apps.relay_tun_bypass_apps.is_some()) {
        (false, false) => Ok(()),
        (true, false) => super::apply_clash_patch_locked(&write, &patch).await,
        (false, true) => super::apply_verge_patch_locked(&write, &apps, false).await,
        (true, true) => {
            executor::apply(
                &write,
                Patch::Tun {
                    clash: &patch,
                    verge: &apps,
                },
                Effects::from([Effect::ClashConfig]),
            )
            .await
        }
    }
}

fn scope_patch(verge: &IVerge, profile: String, expected: &ProfileTunScope, scope: ProfileTunScope) -> Result<IVerge> {
    ensure!(
        verge.tun_scope_for(&profile) == *expected,
        "TUN scope changed. Reopen the editor."
    );
    scope.validate()?;
    if scope == *expected {
        return Ok(IVerge::default());
    }
    let mut scopes = verge.relay_tun_scopes.clone().unwrap_or_default();
    if scope == ProfileTunScope::Inherit {
        scopes.remove(&profile);
    } else {
        scopes.insert(profile, scope);
    }
    Ok(IVerge {
        relay_tun_scopes: Some(scopes),
        ..IVerge::default()
    })
}

pub async fn save_profile_tun_scope(profile: String, expected: &ProfileTunScope, scope: ProfileTunScope) -> Result<()> {
    let _profile = PROFILE_WRITE_LOCK
        .try_lock()
        .map_err(|_| anyhow::anyhow!("Profile is busy"))?;
    let write = Config::try_lock_config_write()?;
    ensure!(
        !profile.is_empty() && Config::profiles().await.data_arc().current.as_deref() == Some(profile.as_str()),
        "Active profile changed"
    );
    let verge = Config::verge().await.data_arc();
    let patch = scope_patch(&verge, profile, expected, scope)?;
    if patch.relay_tun_scopes.is_none() {
        return Ok(());
    }
    let runtime = Config::runtime().await.data_arc();
    if let Err(error) = super::apply_verge_patch_locked(&write, &patch, false).await {
        // Persistence can fail after the core has already applied a wider route set.
        if !std::sync::Arc::ptr_eq(&runtime, &Config::runtime().await.data_arc()) {
            let restore = IVerge {
                relay_tun_scopes: Some(verge.relay_tun_scopes.clone().unwrap_or_default()),
                ..IVerge::default()
            };
            super::apply_verge_patch_locked(&write, &restore, false).await?;
        }
        return Err(error);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::IClashTemp;

    #[test]
    fn stopped_tun_scope_resave_needs_no_config_update() -> Result<()> {
        use ProfileTunScope::{Inherit, Off};
        let mut verge = IVerge::default();
        let inherited = scope_patch(&verge, "profile".into(), &Inherit, Inherit)?;
        assert!(inherited.relay_tun_scopes.is_none());
        verge.relay_tun_scopes = Some([("profile".to_owned(), Off)].into());
        let disabled = scope_patch(&verge, "profile".into(), &Off, Off)?;
        assert!(disabled.relay_tun_scopes.is_none());
        Ok(())
    }

    #[test]
    fn profile_tun_scope_survives_refresh_and_does_not_change_the_master() -> Result<()> {
        use ProfileTunScope::{Dns, Inherit, Off};
        let mut verge: IVerge = serde_yaml_ng::from_str("enable_tun_mode: true")?;
        assert_eq!(verge.tun_scope_for("lab"), Inherit);
        for (uid, scope) in [("lab", Dns), ("other", Off)] {
            let patch = scope_patch(&verge, uid.into(), &Inherit, scope)?;
            verge.patch_config(&patch);
            verge = serde_yaml_ng::from_str(&serde_yaml_ng::to_string(&verge)?)?;
        }
        assert_eq!(verge.tun_scope_for("lab"), Dns);
        assert_eq!(verge.tun_scope_for("other"), Off);
        assert_eq!(verge.tun_scope_for("new"), Inherit);
        assert!(scope_patch(&verge, "lab".into(), &Inherit, Off).is_err());
        let reset = scope_patch(&verge, "lab".into(), &Dns, Inherit)?;
        verge.patch_config(&reset);
        assert_eq!(verge.tun_scope_for("lab"), Inherit);
        assert_eq!(verge.tun_scope_for("other"), Off);
        assert_eq!(verge.enable_tun_mode, Some(true));
        Ok(())
    }

    #[test]
    fn profile_tun_scope_rejects_ambiguous_or_default_routes() {
        for routes in [
            vec![],
            vec!["0.0.0.0/0"],
            vec!["::/0"],
            vec!["10.0.0.1/8"],
            vec!["2001:db8::/32", "2001:db8:0::/32"],
            vec!["fdfe:dcba:9876::2/128"],
        ] {
            let scope = ProfileTunScope::Custom {
                routes: routes.into_iter().map(str::to_owned).collect(),
            };
            assert!(scope.validate().is_err());
        }
    }

    #[test]
    fn application_edits_preserve_both_upgrade_paths() -> Result<()> {
        for existing in [
            "relay_tun_bypass_apps: [ToDesk.exe]\nenable_tun_mode: true",
            "relay_strategy: stable\nrelay_visual_rules:\n  lab:\n    - {kind: process, value: test.exe, target: REJECT, enabled: true}",
        ] {
            let mut verge: IVerge = serde_yaml_ng::from_str(existing)?;
            let clash: Mapping = serde_yaml_ng::from_str("tun: {route-exclude-address: [192.0.2.0/24]}")?;
            let original = verge.clone();
            for apps in [vec![r"D:\Apps\Work, Lab\tool.exe".to_owned()], vec![]] {
                let before = saved_settings(&clash, &verge)?;
                let mut after = before.clone();
                after.bypass_apps.clone_from(&apps);
                let (patch, change) = changes(&clash, &verge, &before, &after)?;
                assert!(patch.is_empty());
                assert!(change.relay_tun_bypass_apps.is_some());
                verge.patch_config(&change);
                verge = serde_yaml_ng::from_str(&serde_yaml_ng::to_string(&verge)?)?;
                assert_eq!(saved_settings(&clash, &verge)?, after);
                assert_eq!(verge.relay_strategy, original.relay_strategy);
                assert_eq!(verge.relay_visual_rules, original.relay_visual_rules);
                assert_eq!(verge.enable_tun_mode, original.enable_tun_mode);
                assert!(changes(&clash, &verge, &before, &after).is_err());
            }
        }
        Ok(())
    }

    #[test]
    fn combined_edit_preserves_unknown_tun_keys_and_skips_unmodified_defaults() -> Result<()> {
        let mut clash = IClashTemp(serde_yaml_ng::from_str(
            "tun: {enable: false, stack: system, route-exclude-address: [192.0.2.0/24], udp-timeout: 90}",
        )?);
        let mut verge = IVerge::default();
        let before = saved_settings(&clash.0, &verge)?;
        let wire = serde_json::to_value(&before)?;
        assert_eq!(wire["tun"]["auto-route"], true);
        assert_eq!(wire["bypassApps"], serde_json::json!([]));
        assert_eq!(serde_json::from_value::<TunSettings>(wire)?, before);

        let mut after = before.clone();
        after.tun.strict_route = true;
        after.bypass_apps.push("client.exe".to_owned());
        let (patch, apps) = changes(&clash.0, &verge, &before, &after)?;
        clash.patch_config(&patch);
        assert!(changes(&clash.0, &verge, &before, &after).is_err());
        verge.patch_config(&apps);
        assert_eq!(saved_settings(&clash.0, &verge)?, after);
        assert_eq!(clash.0["tun"]["enable"].as_bool(), Some(false));
        assert_eq!(clash.0["tun"]["udp-timeout"].as_i64(), Some(90));
        assert_eq!(
            clash.0["tun"]["route-exclude-address"][0].as_str(),
            Some("192.0.2.0/24")
        );
        assert!(clash.0["tun"].get("mtu").is_none());
        let (patch, apps) = changes(&clash.0, &verge, &after, &after)?;
        assert!(patch.is_empty() && apps.relay_tun_bypass_apps.is_none());
        Ok(())
    }
}
