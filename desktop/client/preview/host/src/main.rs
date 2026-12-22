#![windows_subsystem = "windows"]

use std::{borrow::Cow, error::Error, io::Cursor, path::PathBuf};
use tao::{
    dpi::{LogicalSize, PhysicalPosition},
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder},
    platform::windows::WindowBuilderExtWindows,
    window::{Icon, WindowBuilder},
};
use tray_icon::{
    MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent,
    menu::{Menu, MenuEvent, MenuItem},
};
use wry::{NewWindowResponse, WebContext, WebViewBuilder, WebViewBuilderExtWindows, http::Response};

include!(concat!(env!("OUT_DIR"), "/web.rs"));

const TITLE: &str = "RelayPilot 4.0 · 独立预览";
const CSP: &str = "default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; connect-src 'none'; form-action 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; worker-src 'self' blob:";

#[link(name = "shell32")]
unsafe extern "system" {
    fn SetCurrentProcessExplicitAppUserModelID(id: *const u16) -> i32;
}

fn response(path: &str) -> Response<Cow<'static, [u8]>> {
    let key = path.trim_start_matches('/');
    // React Router may reload a page by its extensionless, same-origin URL.
    let entry = asset(if key.contains('.') { key } else { "index.html" });
    let (mime, bytes) = entry.unwrap_or(("text/plain", b"Not found"));
    Response::builder()
        .status(if entry.is_some() { 200 } else { 404 })
        .header("Content-Type", mime)
        .header("Content-Security-Policy", CSP)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store")
        .body(Cow::Borrowed(bytes))
        .unwrap()
}

#[derive(Clone, Copy)]
enum Action {
    Show,
    Quit,
}

fn main() -> Result<(), Box<dyn Error>> {
    let app_id: Vec<u16> = "RelayPilot.Desktop.OfflinePreview4\0".encode_utf16().collect();
    // The buffer is NUL-terminated and lives through the call. Only this process is affected.
    unsafe {
        SetCurrentProcessExplicitAppUserModelID(app_id.as_ptr());
    }
    let events = EventLoopBuilder::<Action>::with_user_event().build();
    let logo = ico::IconDir::read(Cursor::new(include_bytes!("../../../src-tauri/icons/icon.ico")))?;
    let image = logo
        .entries()
        .iter()
        .min_by_key(|entry| entry.width().abs_diff(48))
        .ok_or("Icon missing")?
        .decode()?;
    let icon = Icon::from_rgba(image.rgba_data().to_vec(), image.width(), image.height())?;
    let monitor = events.primary_monitor();
    let size = monitor
        .as_ref()
        .map(|screen| screen.size().to_logical::<f64>(screen.scale_factor()))
        .unwrap_or(LogicalSize::new(1400., 950.));
    let window = WindowBuilder::new()
        .with_title(TITLE)
        .with_window_classname("RelayPilotOfflinePreview4")
        .with_window_icon(Some(icon.clone()))
        .with_taskbar_icon(Some(icon))
        .with_visible(false)
        .with_inner_size(LogicalSize::new(
            (size.width * 0.89).min(1320.),
            (size.height * 0.85).min(900.),
        ))
        .with_min_inner_size(LogicalSize::new(840., 520.))
        .build(&events)?;
    if let Some(screen) = monitor {
        let bounds = screen.size();
        let origin = screen.position();
        let outer = window.outer_size();
        window.set_outer_position(PhysicalPosition::new(
            origin.x + bounds.width.saturating_sub(outer.width) as i32 / 2,
            origin.y + bounds.height.saturating_sub(outer.height) as i32 / 3,
        ));
    }

    let data = PathBuf::from(std::env::var_os("LOCALAPPDATA").ok_or("LOCALAPPDATA not set")?)
        .join("RelayPilot4Preview/WebView");
    let mut context = WebContext::new(Some(data));
    let webview = WebViewBuilder::new_with_web_context(&mut context)
        .with_custom_protocol("rp4".into(), |_, req| response(req.uri().path()))
        .with_url("rp4://localhost/")
        .with_navigation_handler(|url| url.starts_with("http://rp4.localhost/") || url.starts_with("rp4://localhost/"))
        .with_download_started_handler(|_,_|false)
        .with_new_window_req_handler(|_,_|NewWindowResponse::Deny)
        .with_devtools(false).with_browser_accelerator_keys(false)
        .with_additional_browser_args(r#"--disable-background-networking --disable-component-update --disable-sync --disable-extensions --no-proxy-server --host-resolver-rules="MAP * ~NOTFOUND""#)
        .build(&window)?;

    let show = MenuItem::new("打开 4.0 预览", true, None);
    let quit = MenuItem::new("退出预览", true, None);
    let menu = Menu::with_items(&[&show, &quit])?;
    let tray = TrayIconBuilder::new()
        .with_id("relaypilot-offline-4")
        .with_tooltip(TITLE)
        .with_menu_on_left_click(false)
        .with_menu(Box::new(menu))
        .with_icon(tray_icon::Icon::from_rgba(
            image.rgba_data().to_vec(),
            image.width(),
            image.height(),
        )?)
        .build()?;
    let proxy = events.create_proxy();
    let quit_id = quit.id().clone();
    MenuEvent::set_event_handler(Some(move |ev: MenuEvent| {
        let _ = proxy.send_event(if ev.id == quit_id { Action::Quit } else { Action::Show });
    }));
    let proxy = events.create_proxy();
    TrayIconEvent::set_event_handler(Some(move |ev| {
        if matches!(
            ev,
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
        ) {
            let _ = proxy.send_event(Action::Show);
        }
    }));
    window.set_visible(true);
    window.set_focus();
    events.run(move |event, _, flow| {
        let _alive = (&webview, &tray);
        *flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            }
            | Event::UserEvent(Action::Quit) => *flow = ControlFlow::Exit,
            Event::UserEvent(Action::Show) => {
                window.set_minimized(false);
                window.set_focus();
            }
            _ => {}
        }
    })
}
