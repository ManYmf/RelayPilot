use crate::{
    config::{Config, ProfileTunScope},
    core::handle::Handle,
};
use serde_yaml_ng::{Mapping, Value};
use tauri_plugin_dialog::{DialogExt as _, MessageDialogButtons, MessageDialogKind};

#[derive(PartialEq, Eq)]
pub(crate) struct TunExpansion {
    from: Option<String>,
    to: Option<String>,
    scope: ProfileTunScope,
    pub(crate) listeners_only: bool,
}

pub(crate) fn has_tun_listener(config: Option<&Mapping>) -> bool {
    config
        .and_then(|cfg| cfg.get("listeners"))
        .and_then(Value::as_sequence)
        .into_iter()
        .flatten()
        .any(|listener| listener.get("type").and_then(Value::as_str) == Some("tun"))
}

// Inherited scripts can already restrict the running profile. The destination's
// script has not run at confirmation time, so treat inheritance as potentially global.
fn may_expand(runtime: Option<&Mapping>, next: &ProfileTunScope) -> bool {
    if *next == ProfileTunScope::Off {
        return false;
    }
    let Some(tun) = runtime.and_then(|config| config.get("tun")) else {
        return true;
    };
    if tun.get("enable").and_then(Value::as_bool) != Some(true)
        || tun.get("auto-route").and_then(Value::as_bool) == Some(false)
    {
        return true;
    }
    let routes: Vec<_> = ["route-address", "inet4-route-address", "inet6-route-address"]
        .iter()
        .filter_map(|key| tun.get(*key)?.as_sequence())
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    if routes.is_empty() {
        // A named rule set can restrict capture without any literal network entries.
        // Its contents are not known until the core resolves the provider.
        return tun
            .get("route-address-set")
            .is_some_and(|sets| sets.as_sequence().is_none_or(|items| !items.is_empty()));
    }
    let extra = match next {
        ProfileTunScope::Dns => &[][..],
        ProfileTunScope::Custom { routes } => routes.as_slice(),
        _ => return true,
    };
    ProfileTunScope::DNS_ROUTES
        .into_iter()
        .chain(extra.iter().map(String::as_str))
        .any(|route| !routes.contains(&route))
}

pub(crate) async fn requested_tun_expansion(from: Option<&str>, to: Option<&str>) -> Option<TunExpansion> {
    if from == to {
        return None;
    }
    let verge = Config::verge().await.data_arc();
    let scope = verge.tun_scope_for(to.unwrap_or_default());
    let listeners_only = verge.enable_tun_mode != Some(true);
    if listeners_only
        && !(matches!(scope, ProfileTunScope::Inherit | ProfileTunScope::Global)
            && matches!(
                verge.tun_scope_for(from.unwrap_or_default()),
                ProfileTunScope::Off | ProfileTunScope::Dns | ProfileTunScope::Custom { .. }
            ))
    {
        return None;
    }
    (listeners_only || may_expand(Config::runtime().await.data_arc().config.as_ref(), &scope)).then(|| TunExpansion {
        from: from.map(str::to_owned),
        to: to.map(str::to_owned),
        scope,
        listeners_only,
    })
}

async fn chinese() -> bool {
    let verge = Config::verge().await.data_arc();
    clash_verge_i18n::current_language(verge.language.as_deref()).starts_with("zh")
}

impl TunExpansion {
    pub(crate) async fn confirm(&self) -> bool {
        let zh = chinese().await;
        let message = match (&self.scope, zh) {
            (_, true) if self.listeners_only => {
                "切换后订阅或脚本可单独创建 TUN 网卡，即使总开关关闭也可能改变路由。继续切换吗？"
            }
            (_, false) if self.listeners_only => {
                "The profile or its scripts may create independent TUN interfaces even while the master switch is off. Switch profiles?"
            }
            (ProfileTunScope::Dns, true) => "切换后 TUN 将接管两个 DNS 端点，可能改变域名解析结果。继续切换吗？",
            (ProfileTunScope::Dns, false) => {
                "The new profile will route two DNS endpoints through TUN. DNS answers may change. Switch profiles?"
            }
            (ProfileTunScope::Custom { .. }, true) => {
                "切换后 TUN 将接管 DNS 和新的自定义地址段，可能影响校园 VPN。继续切换吗？"
            }
            (ProfileTunScope::Custom { .. }, false) => {
                "The new profile will route DNS and additional networks through TUN. This may affect your campus VPN. Switch profiles?"
            }
            (_, true) => {
                "切换后订阅或脚本可能添加独立 TUN 网卡、接管 Windows 默认路由，影响校园 VPN 和其他应用。继续切换吗？"
            }
            (_, false) => {
                "The new profile or its scripts may add TUN interfaces or route all traffic through TUN, affecting your campus VPN and other apps. Switch profiles?"
            }
        };
        let (tx, rx) = tokio::sync::oneshot::channel();
        Handle::app_handle()
            .dialog()
            .message(message)
            .title(if zh {
                "确认扩大 TUN 接管范围"
            } else {
                "Expand TUN coverage?"
            })
            .buttons(MessageDialogButtons::OkCancel)
            .kind(MessageDialogKind::Warning)
            .show(move |ok| {
                let _ = tx.send(ok);
            });
        rx.await.unwrap_or(false)
    }

    pub(crate) async fn blocked_message() -> &'static str {
        if chinese().await {
            "已阻止可能扩大 TUN 接管范围的自动切换。请先关闭 TUN 总开关，或手动选择订阅并确认范围。"
        } else {
            "The profile change could expand TUN coverage. Turn off the TUN master switch or select the profile manually to confirm."
        }
    }

    pub(crate) async fn listener_message() -> &'static str {
        if chinese().await {
            "新订阅包含独立 TUN 监听器，请先导入但不启用，再手动选择订阅并确认。"
        } else {
            "This profile adds independent TUN listeners. Import without activating and select the profile manually to confirm."
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_tun_scope_notices_restricted_routes_from_legacy_scripts() -> anyhow::Result<()> {
        use ProfileTunScope::{Custom, Dns, Global, Inherit, Off};
        let dns: Mapping = serde_yaml_ng::from_str(
            "tun: {enable: true, route-address: ['198.19.255.254/32', 'fdfe:dcba:9876::2/128']}",
        )?;
        let custom = Custom {
            routes: vec!["192.0.2.0/24".into()],
        };
        assert!(!may_expand(Some(&dns), &Dns));
        assert!(!may_expand(Some(&dns), &Off));
        assert!(may_expand(Some(&dns), &custom));
        assert!(may_expand(Some(&dns), &Global));
        assert!(may_expand(Some(&dns), &Inherit));
        let off = serde_yaml_ng::from_str("tun: {enable: false}")?;
        assert!(may_expand(Some(&off), &Dns));
        let global = serde_yaml_ng::from_str("tun: {enable: true, auto-route: true}")?;
        assert!(!may_expand(Some(&global), &Inherit));
        let named = serde_yaml_ng::from_str("tun: {enable: true, route-address-set: [campus]}")?;
        assert!(may_expand(Some(&named), &Global));
        assert!(may_expand(Some(&named), &Inherit));
        assert!(!may_expand(Some(&named), &Off));
        let extra = serde_yaml_ng::from_str("listeners: [{type: tun}]")?;
        assert!(has_tun_listener(Some(&extra)));
        assert!(!has_tun_listener(Some(&global)));
        Ok(())
    }
}
