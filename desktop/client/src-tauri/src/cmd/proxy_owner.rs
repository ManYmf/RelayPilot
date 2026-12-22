#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum RelayProxyOwner {
    Merged,
    Legacy,
    Other,
    Disabled,
    Unknown,
}

#[cfg(windows)]
mod windows;

#[cfg(any(windows, test))]
fn targets(
    manual: Option<&str>,
    pac: Option<&str>,
    detect: bool,
    mut owner: impl FnMut(&reqwest::Url, bool) -> RelayProxyOwner,
) -> RelayProxyOwner {
    use RelayProxyOwner::*;
    if manual.is_none() && pac.is_none() {
        return if detect { Unknown } else { Disabled };
    }
    let mut result = None;
    let mut add = |value| {
        result = Some(if result.is_none_or(|previous| previous == value) {
            value
        } else {
            Unknown
        });
    };
    if let Some(manual) = manual {
        if manual.trim_matches([';', ' ']).is_empty() {
            add(Unknown);
        }
        for entry in manual.split(';').map(str::trim).filter(|s| !s.is_empty()) {
            let address = entry.split_once('=').map_or(entry, |(_, value)| value).trim();
            let endpoint = if address.contains("://") {
                address.to_owned()
            } else {
                format!("http://{address}")
            };
            add(reqwest::Url::parse(&endpoint)
                .ok()
                .map_or(Unknown, |url| owner(&url, false)));
        }
    }
    if let Some(pac) = pac {
        add(reqwest::Url::parse(pac).ok().map_or(Unknown, |url| owner(&url, true)));
    }
    result.unwrap_or(Unknown)
}

#[tauri::command]
#[specta::specta]
pub async fn get_relay_proxy_owner() -> RelayProxyOwner {
    #[cfg(windows)]
    {
        let mixed = crate::config::MixedPort::desired().await;
        // A settings edit may already have staged the next host or PAC mode.
        let committed = crate::config::Config::verge().await.data_arc();
        let host = committed.proxy_host.clone();
        let pac = committed.proxy_auto_config.unwrap_or_default();
        tokio::task::spawn_blocking(move || windows::observe(mixed, host.as_deref(), pac))
            .await
            .unwrap_or(RelayProxyOwner::Unknown)
    }
    #[cfg(not(windows))]
    RelayProxyOwner::Unknown
}

#[cfg(test)]
mod tests {
    use super::{RelayProxyOwner::*, targets};

    #[test]
    fn compare_all_active_manual_and_pac_targets() {
        let owner = |url: &reqwest::Url, pac: bool| {
            if url.port() == Some(30123) && !pac {
                Legacy
            } else {
                Other
            }
        };
        assert_eq!(targets(None, None, false, owner), Disabled);
        assert_eq!(targets(None, None, true, owner), Unknown);
        assert_eq!(
            targets(Some("http=127.0.0.1:30123;https=127.0.0.1:30123"), None, false, owner),
            Legacy
        );
        assert_eq!(
            targets(Some("127.0.0.1:30123"), Some("https://example.com/pac"), false, owner),
            Unknown
        );
        assert_eq!(targets(None, Some("http://127.0.0.1:30123/pac"), true, owner), Other);
        assert_eq!(targets(Some(" "), None, false, owner), Unknown);
    }
}
