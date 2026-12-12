//! Lệnh Tauri cho giao diện (SPEC §6). Tên và tham số khớp `src/api.ts`;
//! Tauri tự đổi tham số snake_case ↔ camelCase (`project_id` ↔ `projectId`).

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use chrono::{DateTime, Utc};
use rusqlite::Connection;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;

use crate::db::Db;
use crate::error::{Result, invalid};
use crate::model::*;
use crate::queries::{self, running_threshold};
use crate::{ingest, integrations, platform, server, settings};

#[derive(Debug, Default, Clone)]
pub struct ServerStatus {
    pub running: bool,
    pub error: Option<String>,
}

pub struct AppState {
    pub db: Arc<Db>,
    pub db_path: PathBuf,
    pub mcp_script_path: PathBuf,
    pub server_ctx: Arc<server::Ctx>,
    pub server: Mutex<ServerStatus>,
    /// Máy chủ đang chạy. Khoá async để đổi cổng không chạy chồng lên nhau.
    pub server_handle: tokio::sync::Mutex<Option<server::Handle>>,
}

impl AppState {
    fn set_status(&self, status: ServerStatus) {
        *self.server.lock().unwrap_or_else(|e| e.into_inner()) = status;
    }

    /// Ghi `bridge.json` (URL + token) cạnh script MCP, để agent trên máy này không cần chép token
    /// vào cấu hình và tự nhận token / cổng mới. Gọi lại mỗi khi cổng hoặc token đổi.
    pub fn write_bridge(&self) {
        let Some(dir) = self.mcp_script_path.parent() else { return };
        let Ok(s) = settings::load(&self.db.conn()) else { return };
        let body = serde_json::json!({ "url": format!("http://127.0.0.1:{}", s.port), "token": s.token });
        if let Ok(text) = serde_json::to_string_pretty(&body) {
            let _ = std::fs::write(dir.join(crate::BRIDGE_FILE), text);
        }
    }

    /// (Khởi động lại) máy chủ trên cổng trong cài đặt.
    pub async fn restart_server(&self) {
        let mut slot = self.server_handle.lock().await;
        if let Some(h) = slot.take() {
            h.stop().await;
        }
        let port = settings::load(&self.db.conn()).map(|s| s.port).unwrap_or(settings::DEFAULT_PORT);
        match server::start(self.server_ctx.clone(), port).await {
            Ok(h) => {
                *slot = Some(h);
                self.set_status(ServerStatus { running: true, error: None });
            }
            Err(e) => self.set_status(ServerStatus { running: false, error: Some(e) }),
        }
        self.write_bridge();
    }

    /// Chuyển máy chủ sang cổng mới. Mở cổng mới trước; mở không được thì giữ nguyên cổng cũ.
    async fn move_server(&self, port: u16) -> Result<()> {
        let mut slot = self.server_handle.lock().await;
        if slot.as_ref().is_some_and(|h| h.port == port) {
            return Ok(());
        }
        let new = server::start(self.server_ctx.clone(), port).await.map_err(invalid)?;
        if let Some(old) = slot.replace(new) {
            old.stop().await;
        }
        settings::set(&self.db.conn(), "port", &port.to_string())?;
        self.set_status(ServerStatus { running: true, error: None });
        self.write_bridge();
        Ok(())
    }
}

/// Chạy `f` với kết nối, thời điểm hiện tại và mốc "đang chạy"; đóng phiên im lặng quá lâu trước.
fn with_db<T>(state: &AppState, f: impl FnOnce(&Connection, DateTime<Utc>, &str) -> Result<T>) -> Result<T> {
    let conn = state.db.conn();
    let now = Utc::now();
    let idle = settings::load(&conn)?.idle_minutes;
    ingest::sweep(&conn, now, idle)?;
    f(&conn, now, &running_threshold(now, idle))
}

#[tauri::command]
pub async fn get_stats(state: State<'_, AppState>) -> Result<Stats> {
    with_db(&state, |c, now, th| queries::stats(c, now, th))
}

#[tauri::command]
pub async fn list_projects(state: State<'_, AppState>) -> Result<Vec<Project>> {
    with_db(&state, |c, _, th| queries::list_projects(c, th))
}

#[tauri::command]
pub async fn get_project(state: State<'_, AppState>, id: i64) -> Result<ProjectDetail> {
    with_db(&state, |c, now, th| queries::get_project(c, id, now, th))
}

#[tauri::command]
pub async fn list_events(state: State<'_, AppState>, limit: Option<i64>, project_id: Option<i64>) -> Result<Vec<EventRow>> {
    with_db(&state, |c, _, _| queries::list_events(c, limit.unwrap_or(100), project_id))
}

#[tauri::command]
pub async fn search_events(state: State<'_, AppState>, scope: crate::reports::ReportScope) -> Result<Vec<EventRow>> {
    let recent_only = scope.query.trim().is_empty() && scope.file.is_none() && scope.from.is_none()
        && scope.to.is_none() && scope.session_id.is_none() && scope.kinds.is_empty();
    with_db(&state, |c, _, _| crate::reports::search(c, &scope, recent_only.then_some(500)))
}

/// Mốc thời gian giao diện gửi lên (`Date.toISOString()`), chuẩn hoá về dạng lưu trong DB để so chuỗi.
fn ts_arg(value: &str, name: &str) -> Result<String> {
    crate::util::parse_ts(value).map(crate::util::iso).ok_or_else(|| invalid(format!("Mốc thời gian {name} không hợp lệ")))
}

/// Swimlane "Theo ngày": các phiên có hoạt động trong `[from, to)`.
#[tauri::command]
pub async fn list_day_sessions(
    state: State<'_, AppState>,
    project_id: Option<i64>,
    from: String,
    to: String,
) -> Result<Vec<DaySession>> {
    let (from, to) = (ts_arg(&from, "from")?, ts_arg(&to, "to")?);
    with_db(&state, |c, _, th| queries::day_sessions(c, project_id, &from, &to, th))
}

/// Heatmap: số thao tác theo ngày (giờ máy) kể từ `from`.
#[tauri::command]
pub async fn get_activity_days(state: State<'_, AppState>, project_id: Option<i64>, from: String) -> Result<Vec<DayCount>> {
    let from = ts_arg(&from, "from")?;
    with_db(&state, |c, _, _| queries::activity_days(c, project_id, &from))
}

/// Mở (hoặc đưa lên trước) cửa sổ "Màn hình Live". Lệnh async: tạo cửa sổ trong lệnh đồng bộ bị treo trên Windows.
#[tauri::command]
pub async fn open_live_window(app: AppHandle) -> Result<()> {
    crate::tray::open_live(&app).map_err(|e| invalid(format!("Không mở được Màn hình Live: {e}")))
}

#[tauri::command]
pub async fn export_timeline(
    app: AppHandle,
    state: State<'_, AppState>,
    scope: crate::reports::ReportScope,
    format: crate::reports::ExportFormat,
) -> Result<Option<String>> {
    let extension = format.extension();
    let default_name = format!("agent-timeline-{}.{}", chrono::Local::now().format("%Y-%m-%d"), extension);
    let (send, receive) = tokio::sync::oneshot::channel();
    let mut dialog = app.dialog().file().set_title("Xuất báo cáo Agent Timeline")
        .add_filter(extension.to_ascii_uppercase(), &[extension])
        .set_file_name(default_name);
    if let Some(window) = app.get_webview_window("main") {
        dialog = dialog.set_parent(&window);
    }
    dialog.save_file(move |file| { let _ = send.send(file); });
    let Some(selected) = receive.await.map_err(|e| invalid(e.to_string()))? else { return Ok(None) };
    let path = selected.into_path().map_err(|e| invalid(e.to_string()))?;
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || {
        use std::io::Write;
        let contents = crate::reports::export(&db.conn(), &scope, format)?;
        let temporary = path.with_file_name(format!(".agent-timeline-{}.tmp", crate::util::random_hex(8)));
        let write = || -> std::io::Result<()> {
            let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&temporary)?;
            file.write_all(contents.as_bytes())?;
            file.sync_all()?;
            drop(file);
            std::fs::rename(&temporary, &path)
        };
        if let Err(error) = write() {
            let _ = std::fs::remove_file(&temporary);
            return Err(invalid(format!("Không lưu được báo cáo: {error}")));
        }
        Ok(Some(path.display().to_string()))
    }).await.map_err(|e| invalid(e.to_string()))?
}

#[tauri::command]
pub async fn list_agents(state: State<'_, AppState>) -> Result<Vec<AgentInfo>> {
    with_db(&state, |c, now, _| queries::list_agents(c, now))
}

#[tauri::command]
pub async fn create_project(state: State<'_, AppState>, input: NewProjectInput) -> Result<Project> {
    with_db(&state, |c, now, th| {
        let p = ingest::create_project(
            c,
            &input.name,
            input.path.as_deref(),
            input.deadline.as_deref(),
            input.description.as_deref(),
            now,
        )?;
        queries::project(c, p.id, th)
    })
}

#[tauri::command]
pub async fn update_project(state: State<'_, AppState>, id: i64, input: ProjectUpdate) -> Result<Project> {
    with_db(&state, |c, now, th| {
        queries::update_project(c, id, &input, now)?;
        queries::project(c, id, th)
    })
}

#[tauri::command]
pub async fn update_milestone(state: State<'_, AppState>, id: i64, title: String, due_date: Option<String>) -> Result<()> {
    with_db(&state, |c, _, _| queries::update_milestone(c, id, &title, due_date.as_deref()))
}

#[tauri::command]
pub async fn get_event_files(state: State<'_, AppState>, id: i64) -> Result<Vec<FileDiff>> {
    with_db(&state, |c, _, _| queries::event_files(c, id))
}

#[tauri::command]
pub async fn update_project_status(state: State<'_, AppState>, id: i64, status: String) -> Result<()> {
    with_db(&state, |c, now, _| queries::update_project_status(c, id, &status, now))
}

#[tauri::command]
pub async fn delete_project(state: State<'_, AppState>, id: i64) -> Result<()> {
    with_db(&state, |c, _, _| queries::delete_project(c, id))
}

#[tauri::command]
pub async fn add_milestone(
    state: State<'_, AppState>,
    project_id: i64,
    title: String,
    due_date: Option<String>,
) -> Result<()> {
    with_db(&state, |c, _, _| queries::add_milestone(c, project_id, &title, due_date.as_deref()).map(|_| ()))
}

#[tauri::command]
pub async fn toggle_milestone(state: State<'_, AppState>, id: i64) -> Result<()> {
    with_db(&state, |c, now, _| queries::toggle_milestone(c, id, now))
}

#[tauri::command]
pub async fn delete_milestone(state: State<'_, AppState>, id: i64) -> Result<String> {
    with_db(&state, |c, _, _| queries::delete_milestone(c, id))
}

#[tauri::command]
pub async fn restore_milestone(state: State<'_, AppState>, id: i64, token: String) -> Result<()> {
    with_db(&state, |c, _, _| queries::restore_milestone(c, id, &token))
}

#[tauri::command]
pub async fn mark_session_committed(state: State<'_, AppState>, id: i64, commit_hash: String) -> Result<()> {
    with_db(&state, |c, _, _| queries::mark_session_committed(c, id, &commit_hash))
}

#[tauri::command]
pub async fn get_settings(state: State<'_, AppState>) -> Result<Settings> {
    let s = settings::load(&state.db.conn())?;
    let server = state.server.lock().unwrap_or_else(|e| e.into_inner()).clone();
    // Agent chạy bên ngoài app đóng gói cần đường dẫn vật lý sau khi Windows chuyển hướng AppData.
    let mcp_script_path = dunce::canonicalize(&state.mcp_script_path).unwrap_or_else(|_| state.mcp_script_path.clone());
    Ok(Settings {
        port: s.port,
        token: s.token,
        server_running: server.running,
        server_error: server.error,
        mcp_script_path: mcp_script_path.display().to_string(),
        store_diff: s.store_diff,
        idle_minutes: s.idle_minutes,
        db_path: state.db_path.display().to_string(),
        close_to_tray: s.close_to_tray,
        notify_waiting: s.notify_waiting,
        notify_done: s.notify_done,
    })
}

#[tauri::command]
pub async fn regenerate_token(state: State<'_, AppState>) -> Result<()> {
    settings::regenerate_token(&state.db.conn())?;
    state.write_bridge();
    Ok(())
}

/// Công tắc trong Cài đặt: thu xuống khay, thông báo (SPEC §5.5).
#[tauri::command]
pub async fn set_flag(state: State<'_, AppState>, key: String, value: bool) -> Result<()> {
    if !settings::FLAGS.contains(&key.as_str()) {
        return Err(invalid(format!("Không có cài đặt “{key}”")));
    }
    settings::set(&state.db.conn(), &key, if value { "1" } else { "0" })
}

#[tauri::command]
pub async fn set_store_diff(state: State<'_, AppState>, value: bool) -> Result<()> {
    settings::set(&state.db.conn(), "store_diff", if value { "1" } else { "0" })
}

#[tauri::command]
pub async fn set_port(app: AppHandle, state: State<'_, AppState>, port: u16) -> Result<()> {
    if port < 1024 {
        return Err(invalid("Cổng phải từ 1024 đến 65535"));
    }
    let result = state.move_server(port).await;
    crate::tray::refresh(&app);
    result
}

#[tauri::command]
pub async fn set_idle_minutes(state: State<'_, AppState>, minutes: i64) -> Result<()> {
    if !(1..=1440).contains(&minutes) {
        return Err(invalid("Số phút phải từ 1 đến 1440"));
    }
    settings::set(&state.db.conn(), "idle_minutes", &minutes.to_string())
}

#[tauri::command]
pub async fn restart_server(app: AppHandle, state: State<'_, AppState>) -> Result<()> {
    state.restart_server().await;
    crate::tray::refresh(&app);
    Ok(())
}

#[tauri::command]
pub fn is_mica() -> bool {
    platform::supports_mica()
}

// ---------------- Cài vào agent (SPEC §4.6) ----------------

fn integration_env(state: &AppState) -> Result<integrations::Env> {
    // Agent chạy ngoài app cần đường dẫn vật lý của script (Windows có thể chuyển hướng AppData).
    let script = dunce::canonicalize(&state.mcp_script_path).unwrap_or_else(|_| state.mcp_script_path.clone());
    let conn = state.db.conn();
    let mut stmt = conn.prepare("SELECT path FROM projects WHERE path IS NOT NULL AND path <> ''")?;
    let paths = stmt.query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(integrations::Env::detect(script.to_string_lossy().into_owned(), paths))
}

#[tauri::command]
pub async fn list_integrations(state: State<'_, AppState>) -> Result<Vec<integrations::Integration>> {
    Ok(integrations::list(&integration_env(&state)?))
}

#[tauri::command]
pub async fn preview_integration(state: State<'_, AppState>, id: String) -> Result<integrations::Preview> {
    integrations::preview(&integration_env(&state)?, &id)
}

#[tauri::command]
pub async fn install_integration(state: State<'_, AppState>, id: String) -> Result<integrations::Integration> {
    integrations::install(&integration_env(&state)?, &id)
}

#[tauri::command]
pub async fn uninstall_integration(state: State<'_, AppState>, id: String) -> Result<integrations::Integration> {
    integrations::uninstall(&integration_env(&state)?, &id)
}

// ---------------- Khởi động cùng Windows (SPEC §5.5) ----------------

#[tauri::command]
pub async fn get_autostart(app: AppHandle) -> Result<bool> {
    use tauri_plugin_autostart::ManagerExt;
    app.autolaunch().is_enabled().map_err(|e| invalid(format!("Không đọc được cài đặt khởi động: {e}")))
}

#[tauri::command]
pub async fn set_autostart(app: AppHandle, enabled: bool) -> Result<()> {
    use tauri_plugin_autostart::ManagerExt;
    let launcher = app.autolaunch();
    let result = if enabled { launcher.enable() } else { launcher.disable() };
    result.map_err(|e| invalid(format!("Không đổi được cài đặt khởi động: {e}")))
}

// ---------------- Mở file trong VS Code (SPEC §5.3) ----------------

#[tauri::command]
pub async fn open_in_editor(state: State<'_, AppState>, project_id: i64, path: String, line: Option<u32>) -> Result<()> {
    use rusqlite::OptionalExtension;
    let root: Option<String> = state
        .db
        .conn()
        .query_row("SELECT path FROM projects WHERE id = ?1", [project_id], |r| r.get(0))
        .optional()?
        .flatten();
    let file = crate::editor::resolve(root.as_deref(), &path)?;
    crate::editor::open(&file, line)
}
