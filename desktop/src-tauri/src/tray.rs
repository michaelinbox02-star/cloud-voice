//! System tray: go live, stop and switch realtime voices without opening the
//! window. The Realtime page owns the session; the tray only sends it events,
//! and the page sends back the voice list and live state to show.

use crate::AppState;
use serde::Deserialize;
use tauri::menu::{CheckMenuItem, Menu, MenuBuilder, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Wry};

const TRAY_ID: &str = "main";

#[derive(Deserialize, Clone)]
pub struct TrayVoice {
    id: String,
    name: String,
}

fn menu(app: &AppHandle, voices: &[TrayVoice], selected: Option<&str>, live: bool) -> tauri::Result<Menu<Wry>> {
    let toggle = MenuItem::with_id(
        app,
        "toggle-live",
        if live { "Stop live voice" } else { "Go live" },
        true,
        None::<&str>,
    )?;
    let checks = voices
        .iter()
        .take(9)
        .map(|voice| {
            // Switching voice means a new session, so it is offered only while idle.
            CheckMenuItem::with_id(
                app,
                format!("voice:{}", voice.id),
                voice.name.replace('&', "&&"),
                !live,
                selected == Some(voice.id.as_str()),
                None::<&str>,
            )
        })
        .collect::<tauri::Result<Vec<_>>>()?;
    let mut builder = MenuBuilder::new(app).item(&toggle).separator();
    for check in &checks {
        builder = builder.item(check);
    }
    if !checks.is_empty() {
        builder = builder.separator();
    }
    builder.text("show", "Open Cloud Voice Studio").text("quit", "Quit").build()
}

fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn create(app: &AppHandle) -> tauri::Result<()> {
    let initial = menu(app, &[], None, false)?;
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("Cloud Voice Studio")
        .menu(&initial)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => show_window(app),
            "toggle-live" => {
                let _ = app.emit("tray-toggle-live", ());
            }
            "quit" => {
                // Same rule as closing the window: never quit silently while a
                // rental is still billing.
                let billing = !app.state::<AppState>().running_rentals.lock().unwrap().is_empty();
                if billing {
                    show_window(app);
                    let _ = app.emit("confirm-close", ());
                } else {
                    app.exit(0);
                }
            }
            id => {
                if let Some(voice) = id.strip_prefix("voice:") {
                    let _ = app.emit("tray-voice", voice.to_string());
                }
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

/// Called by the Realtime page whenever its voices or live state change. Async
/// so it never runs on the main thread, where menu updates are dispatched.
#[tauri::command(async)]
pub fn tray_update(app: AppHandle, voices: Vec<TrayVoice>, selected: Option<String>, live: bool, live_name: Option<String>) -> Result<(), String> {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return Ok(());
    };
    let next = menu(&app, &voices, selected.as_deref(), live).map_err(|error| error.to_string())?;
    tray.set_menu(Some(next)).map_err(|error| error.to_string())?;
    let tooltip = match (live, live_name) {
        (true, Some(name)) => format!("Cloud Voice Studio · live as {name}"),
        (true, None) => "Cloud Voice Studio · live".to_string(),
        _ => "Cloud Voice Studio".to_string(),
    };
    tray.set_tooltip(Some(tooltip)).map_err(|error| error.to_string())
}
