use crate::core::notify::{Refresh, announce};
#[cfg(windows)]
use crate::network::control::{ConnectionSwitch, toggle_connection};
use crate::{
    config::{Config, IVerge, MixedPort},
    core::{
        handle,
        notification::{self, FailedOperation},
    },
    utils::{
        notification::{NotificationEvent, needs_system_notification, notify_event},
        window_manager::WindowManager,
    },
};
use anyhow::Context as _;
use clash_verge_logging::{Type, logging};
use std::env;
use tauri_plugin_clipboard_manager::ClipboardExt as _;
use tokio::sync::MutexGuard;

#[cfg(windows)]
async fn toggle_from_desktop(switch: ConnectionSwitch) -> Option<bool> {
    match toggle_connection(switch).await {
        Ok(enabled) => Some(enabled),
        Err(status) => {
            logging!(warn, Type::ProxyMode, "Toggle {switch:?} rejected: {status:?}");
            // CheckMenuItem changes before the native menu callback runs.
            announce(Refresh::Verge);
            let tray = crate::core::tray::Tray::global();
            tray.update_menu_and_icon().await;
            let _ = tray.update_tooltip().await;
            None
        }
    }
}

#[cfg(windows)]
pub async fn toggle_system_proxy() -> Option<bool> {
    toggle_from_desktop(ConnectionSwitch::Proxy).await
}

#[cfg(windows)]
pub async fn toggle_tun_mode() -> Option<bool> {
    toggle_from_desktop(ConnectionSwitch::Tun).await
}

pub(crate) async fn close_connections_after_disable() {
    if Config::verge().await.data_arc().auto_close_connection.unwrap_or(false)
        && let Err(err) = handle::Handle::mihomo().close_all_connections().await
    {
        logging!(
            error,
            Type::ProxyMode,
            "toggle system proxy: failed to close all connections: {err}"
        );
    }
}

pub(crate) async fn apply_system_proxy_locked(write: &MutexGuard<'_, ()>, enabled: bool, restoring: bool) -> bool {
    let patch = IVerge {
        enable_system_proxy: Some(enabled),
        ..IVerge::default()
    };
    // A rollback must not retire a pending privilege request from the failed write.
    let operation = if restoring {
        FailedOperation::SystemProxyRestore
    } else {
        toggle_operation(enabled)
    };
    let result = notification::asking_for(
        operation,
        Box::pin(super::apply_verge_patch_locked(write, &patch, false)),
    )
    .await;
    if let Err(error) = result {
        logging!(error, Type::ProxyMode, "System proxy change failed: {error:#}");
        if !restoring {
            report_toggle_failure(&error).await;
        }
        return false;
    }
    true
}

#[cfg(not(windows))]
pub async fn toggle_system_proxy() -> Option<bool> {
    let requested = !Config::verge().await.data_arc().enable_system_proxy.unwrap_or(false);
    let patch_result = notification::asking_for(
        toggle_operation(requested),
        Box::pin(super::patch_verge(
            &IVerge {
                enable_system_proxy: Some(requested),
                ..IVerge::default()
            },
            false,
        )),
    )
    .await;

    match patch_result {
        Ok(_) => {
            if !requested {
                close_connections_after_disable().await;
            }
            Some(requested)
        }
        Err(err) => {
            logging!(error, Type::ProxyMode, "toggle system proxy failed: {err:#}");
            report_toggle_failure(&err).await;
            None
        }
    }
}

async fn report_toggle_failure(error: &anyhow::Error) {
    let recorded = crate::core::proxy_control::is_reportable(error);

    if recorded && needs_system_notification(WindowManager::get_main_window_state()) {
        notify_event(NotificationEvent::SystemProxyFailed).await;
    }
}

const fn toggle_operation(requested: bool) -> FailedOperation {
    if requested {
        FailedOperation::SystemProxyEnable
    } else {
        FailedOperation::SystemProxyDisable
    }
}

#[cfg(not(windows))]
pub async fn toggle_tun_mode() -> Option<bool> {
    let current = Config::verge().await.latest_arc().enable_tun_mode.unwrap_or(false);
    let enable = !current;

    match super::patch_verge(
        &IVerge {
            enable_tun_mode: Some(enable),
            ..IVerge::default()
        },
        false,
    )
    .await
    {
        Ok(_) => {
            announce(Refresh::Verge);
            // Reconciliation may immediately disable unavailable TUN; report the resulting state.
            Some(Config::verge().await.latest_arc().enable_tun_mode.unwrap_or(false))
        }
        Err(err) => {
            logging!(error, Type::ProxyMode, "toggle tun mode failed: {err:#}");
            None
        }
    }
}

pub async fn copy_clash_env() -> anyhow::Result<()> {
    let env_ip = env::var("CLASH_VERGE_REV_IP").ok();
    let verge_cfg = Config::verge().await.latest_arc();
    let ip = env_ip
        .as_deref()
        .unwrap_or_else(|| verge_cfg.proxy_host.as_deref().unwrap_or("127.0.0.1"));

    let app_handle = handle::Handle::app_handle();
    // Clipboard output must use the core's live port, including merge-config overrides.
    let port = MixedPort::effective().await;
    let http_proxy = format!("http://{ip}:{port}");
    let socks5_proxy = format!("socks5://{ip}:{port}");

    let clipboard = app_handle.clipboard();

    let default_env = {
        #[cfg(not(target_os = "windows"))]
        {
            "bash"
        }
        #[cfg(target_os = "windows")]
        {
            "powershell"
        }
    };
    let env_type = verge_cfg.env_type.as_deref().unwrap_or(default_env);

    let export_text = match env_type {
        "bash" => format!("export https_proxy={http_proxy} http_proxy={http_proxy} all_proxy={socks5_proxy}"),
        "cmd" => format!("set http_proxy={http_proxy}\r\nset https_proxy={http_proxy}"),
        "powershell" => {
            format!("$env:HTTP_PROXY=\"{http_proxy}\"; $env:HTTPS_PROXY=\"{http_proxy}\"")
        }
        "nushell" => {
            format!("load-env {{ http_proxy: \"{http_proxy}\", https_proxy: \"{http_proxy}\" }}")
        }
        "fish" => format!("set -x http_proxy {http_proxy}; set -x https_proxy {http_proxy}"),
        _ => {
            anyhow::bail!("Invalid environment variable format: {env_type}");
        }
    };

    clipboard
        .write_text(export_text)
        .context("Failed to write proxy environment variables to clipboard")
}
