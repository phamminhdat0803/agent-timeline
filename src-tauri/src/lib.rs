//! Agent Timeline — vỏ Tauri.
//!
//! - SQLite + lệnh dữ liệu cho giao diện (`commands`).
//! - Máy chủ HTTP 127.0.0.1 nhận thao tác từ agent (`server`), báo giao diện qua `timeline:changed`.
//! - Bản debug dùng DB riêng (`timeline-dev.db`) và tự nạp dữ liệu mẫu khi DB trống;
//!   đặt `ATL_SEED=0` để bỏ qua.

mod commands;
mod db;
mod editor;
mod notify;
mod error;
mod git_commit;
mod ingest;
mod integrations;
mod model;
mod platform;
mod queries;
mod reports;
#[cfg(debug_assertions)]
mod seed;
mod server;
mod settings;
mod tray;
mod util;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager};

use commands::{AppState, ServerStatus};

const DB_FILE: &str = if cfg!(debug_assertions) { "timeline-dev.db" } else { "timeline.db" };
pub const MCP_SCRIPT_FILE: &str = "agent-timeline-mcp.mjs";
pub const BRIDGE_FILE: &str = "bridge.json";
/// Script bridge nằm trong binary, chép ra APPDATA mỗi lần khởi động (SPEC §4.4).
const MCP_SCRIPT: &str = include_str!("../../mcp/agent-timeline-mcp.mjs");
const CODEX_DIFF_FILE: &str = "agent-timeline-codex-diff.mjs";
const CODEX_DIFF_SCRIPT: &str = include_str!("../../mcp/agent-timeline-codex-diff.mjs");
const CLAUDE_DIFF_FILE: &str = "agent-timeline-claude-diff.mjs";
const CLAUDE_DIFF_SCRIPT: &str = include_str!("../../mcp/agent-timeline-claude-diff.mjs");

/// Chép script bridge nếu chưa có hoặc khác bản trong app (sau khi cập nhật app).
fn install_bridge_script(path: &std::path::Path, contents: &str) {
    if std::fs::read_to_string(path).ok().as_deref() != Some(contents) {
        if let Err(e) = std::fs::write(path, contents) {
            eprintln!("không chép được {}: {e}", path.display());
        }
    }
}
pub const CHANGED_EVENT: &str = "timeline:changed";
/// Tham số Windows truyền khi mở app cùng hệ thống (SPEC §5.5): app chỉ nằm ở khay.
const AUTOSTART_ARG: &str = "--autostart";

fn emit_changed(app: &AppHandle, project_id: Option<i64>) {
    let _ = app.emit(CHANGED_EVENT, serde_json::json!({ "project_id": project_id }));
    tray::refresh(app);
    notify::check(app);
}

/// Mỗi 30 giây đóng các phiên agent đã im lặng quá lâu, để chấm "đang chạy" tự tắt mà không cần bấm làm mới,
/// và cập nhật icon khay (phiên chuyển sang "im lặng" mà không có thao tác mới nào báo).
/// Dò commit gộp cho các phiên chưa commit (SPEC §4.5), chạy ngoài luồng async vì gọi git.
fn spawn_resolve_commits(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let db = app.state::<AppState>().db.clone();
        for project_id in git_commit::resolve_later(&db, None) {
            emit_changed(&app, Some(project_id));
        }
    });
}

async fn sweep_loop(app: AppHandle) {
    let mut tick = tokio::time::interval(Duration::from_secs(30));
    let mut ticks: u32 = 0;
    loop {
        tick.tick().await;
        // Lần đầu (khi khởi động) và mỗi 2 phút: người dùng có thể commit ngoài phiên agent.
        if ticks % 4 == 0 {
            spawn_resolve_commits(&app);
        }
        ticks = ticks.wrapping_add(1);
        let state = app.state::<AppState>();
        let closed = {
            let conn = state.db.conn();
            settings::load(&conn)
                .and_then(|s| ingest::sweep(&conn, chrono::Utc::now(), s.idle_minutes))
                .unwrap_or(0)
        };
        if closed > 0 {
            emit_changed(&app, None);
        } else {
            tray::refresh(&app);
            notify::check(&app);
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }));

    builder
        .plugin(tauri_plugin_dialog::init())
        // Bấm X ở cửa sổ chính: ẩn xuống khay (nếu bật) để hook vẫn ghi được thao tác (SPEC §5.5).
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() != "main" {
                    return;
                }
                let app = window.app_handle();
                let state = app.state::<AppState>();
                let (to_tray, hinted) = {
                    let conn = state.db.conn();
                    let to_tray = settings::load(&conn).map(|s| s.close_to_tray).unwrap_or(true);
                    let hinted = settings::flag(&conn, "tray_hint_shown");
                    if to_tray && !hinted {
                        let _ = settings::set(&conn, "tray_hint_shown", "1");
                    }
                    (to_tray, hinted)
                };
                if to_tray {
                    api.prevent_close();
                    let _ = window.hide();
                    if !hinted {
                        notify::hint(
                            app,
                            "Agent Timeline vẫn chạy ở khay",
                            "Vẫn ghi thao tác của agent. Thoát hẳn: chuột phải icon ở khay → Thoát. Đổi trong Cài đặt › Hệ thống.",
                        );
                    }
                } else {
                    // Thoát hẳn, kể cả khi cửa sổ Live còn mở.
                    app.exit(0);
                }
            }
        })
        .plugin(tauri_plugin_autostart::Builder::new().args([AUTOSTART_ARG]).build())
        .setup(|app| {
            // %APPDATA%\agent-timeline (SPEC §2.1)
            let dir = app.path().data_dir()?.join("agent-timeline");
            std::fs::create_dir_all(&dir)?;
            let db_path = dir.join(DB_FILE);
            let conn = db::open(&db_path)?;
            settings::ensure_defaults(&conn)?;

            #[cfg(debug_assertions)]
            if std::env::var("ATL_SEED").as_deref() != Ok("0") && seed::is_empty(&conn)? {
                seed::seed(&conn, chrono::Utc::now())?;
            }

            let mcp_script_path = dir.join(MCP_SCRIPT_FILE);
            install_bridge_script(&mcp_script_path, MCP_SCRIPT);
            install_bridge_script(&dir.join(CODEX_DIFF_FILE), CODEX_DIFF_SCRIPT);
            install_bridge_script(&dir.join(CLAUDE_DIFF_FILE), CLAUDE_DIFF_SCRIPT);

            let db = Arc::new(db::Db::new(conn));
            let handle = app.handle().clone();
            let server_ctx = Arc::new(server::Ctx {
                db: db.clone(),
                notify: Box::new(move |project_id| emit_changed(&handle, project_id)),
            });
            app.manage(AppState {
                db,
                db_path,
                mcp_script_path,
                server_ctx,
                server: Mutex::new(ServerStatus::default()),
                server_handle: tokio::sync::Mutex::new(None),
            });
            tray::setup(app.handle())?;

            // Mở cùng Windows thì chỉ nằm ở khay; mở tay thì hiện cửa sổ (tauri.conf: visible = false
            // để cửa sổ không loé lên rồi ẩn).
            if !std::env::args().any(|a| a == AUTOSTART_ARG) {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.set_focus();
                }
            }

            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                handle.state::<AppState>().restart_server().await;
                // Thanh trạng thái đã tải cài đặt trước khi máy chủ kịp mở cổng: báo tải lại.
                emit_changed(&handle, None);
                sweep_loop(handle).await;
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_stats,
            commands::list_projects,
            commands::get_project,
            commands::list_events,
            commands::search_events,
            commands::export_timeline,
            commands::list_agents,
            commands::create_project,
            commands::update_project,
            commands::update_milestone,
            commands::get_event_files,
            commands::update_project_status,
            commands::delete_project,
            commands::add_milestone,
            commands::toggle_milestone,
            commands::delete_milestone,
            commands::restore_milestone,
            commands::mark_session_committed,
            commands::get_settings,
            commands::regenerate_token,
            commands::set_store_diff,
            commands::set_port,
            commands::set_idle_minutes,
            commands::restart_server,
            commands::is_mica,
            commands::list_day_sessions,
            commands::get_activity_days,
            commands::open_live_window,
            commands::list_integrations,
            commands::preview_integration,
            commands::install_integration,
            commands::uninstall_integration,
            commands::get_autostart,
            commands::open_in_editor,
            commands::set_flag,
            commands::set_autostart,
        ])
        .run(tauri::generate_context!())
        .expect("không khởi động được Agent Timeline");
}
