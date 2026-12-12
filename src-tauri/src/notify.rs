//! Thông báo Windows (SPEC §5.7): agent im lặng ≥ `WAITING_MINUTES` phút (thường là đang chờ bạn) và
//! phiên vừa kết thúc. Bấm thông báo mở cửa sổ chính, chọn đúng phiên.
//!
//! `check` chạy theo nhịp quét 30 giây và sau mỗi lần dữ liệu đổi. Lần đầu chỉ ghi nhận trạng thái,
//! không báo, để mở app không dội một loạt thông báo cũ.

use std::collections::HashMap;
use std::sync::Mutex;

use chrono::{DateTime, Duration, Utc};
use rusqlite::{Connection, params};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::commands::AppState;
use crate::error::Result;
use crate::queries::{WAITING_MINUTES, running_threshold};
use crate::settings;
use crate::util::iso;

/// Sự kiện gửi cửa sổ chính khi người dùng bấm thông báo.
pub const OPEN_SESSION_EVENT: &str = "atl:open-session";

#[derive(Debug, Clone, PartialEq)]
pub struct Row {
    pub session_id: i64,
    pub project_id: i64,
    pub project: String,
    pub agent: String,
    pub goal: Option<String>,
    /// Im lặng: lần hoạt động cuối; xong: lúc kết thúc.
    pub at: String,
    pub last_title: Option<String>,
    pub summary: Option<String>,
    pub event_count: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Toast {
    pub session_id: i64,
    pub project_id: i64,
    pub title: String,
    pub line1: String,
    pub line2: Option<String>,
}

#[derive(Debug, Default)]
pub struct Tracker {
    primed: bool,
    /// Phiên im lặng đã báo, theo lần hoạt động cuối: hoạt động lại rồi im tiếp thì báo lần nữa.
    waiting: HashMap<i64, String>,
    /// Phiên kết thúc sau mốc này mới báo.
    done_since: Option<String>,
}

fn clip(s: &str, max: usize) -> String {
    let s = s.trim();
    if s.chars().count() <= max {
        s.to_owned()
    } else {
        format!("{}…", s.chars().take(max - 1).collect::<String>())
    }
}

impl Tracker {
    /// Mốc để lấy các phiên kết thúc mới (lần đầu: bây giờ).
    pub fn done_since(&self, now: DateTime<Utc>) -> String {
        self.done_since.clone().unwrap_or_else(|| iso(now))
    }

    /// Quyết định báo gì. `waiting` = các phiên đang im lặng, `done` = các phiên kết thúc sau `done_since`.
    pub fn decide(&mut self, now: DateTime<Utc>, waiting: &[Row], done: &[Row], want_waiting: bool, want_done: bool) -> Vec<Toast> {
        let mut out = vec![];
        let primed = self.primed;
        self.primed = true;
        self.waiting.retain(|id, _| waiting.iter().any(|r| r.session_id == *id));
        for r in waiting {
            if self.waiting.get(&r.session_id) == Some(&r.at) {
                continue;
            }
            self.waiting.insert(r.session_id, r.at.clone());
            if primed && want_waiting {
                let mins = DateTime::parse_from_rfc3339(&r.at)
                    .map(|t| (now - t.with_timezone(&Utc)).num_minutes().max(WAITING_MINUTES))
                    .unwrap_or(WAITING_MINUTES);
                out.push(Toast {
                    session_id: r.session_id,
                    project_id: r.project_id,
                    title: format!("{} đang chờ bạn?", r.agent),
                    line1: format!("{} · im lặng {mins} phút", r.project),
                    line2: r.last_title.as_deref().or(r.goal.as_deref()).map(|t| clip(t, 120)),
                });
            }
        }
        for r in done {
            if primed && want_done {
                let goal = r.goal.as_deref().map(|g| format!(" — {}", clip(g, 80))).unwrap_or_default();
                out.push(Toast {
                    session_id: r.session_id,
                    project_id: r.project_id,
                    title: format!("{} đã xong phiên #{}", r.agent, r.session_id),
                    line1: format!("{}{goal}", r.project),
                    line2: Some(match r.summary.as_deref().filter(|s| !s.trim().is_empty()) {
                        Some(s) => clip(s, 120),
                        None => format!("{} thao tác", r.event_count),
                    }),
                });
            }
        }
        if let Some(latest) = done.iter().map(|r| r.at.clone()).max() {
            self.done_since = Some(latest);
        } else if self.done_since.is_none() {
            self.done_since = Some(iso(now));
        }
        out
    }
}

const ROW_COLS: &str = "s.id, s.project_id, p.name, s.agent, s.goal,
    (SELECT e.title FROM events e WHERE e.session_id = s.id ORDER BY e.ts DESC, e.id DESC LIMIT 1),
    s.summary, (SELECT COUNT(*) FROM events e WHERE e.session_id = s.id)";

fn rows(conn: &Connection, sql: &str, args: impl rusqlite::Params) -> Result<Vec<Row>> {
    let mut stmt = conn.prepare(sql)?;
    let out = stmt
        .query_map(args, |r| {
            Ok(Row {
                session_id: r.get(0)?,
                project_id: r.get(1)?,
                project: r.get(2)?,
                agent: r.get(3)?,
                goal: r.get(4)?,
                last_title: r.get(5)?,
                summary: r.get(6)?,
                event_count: r.get(7)?,
                at: r.get(8)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(out)
}

/// Phiên đang chạy mà im lặng ≥ `WAITING_MINUTES` phút.
pub fn waiting_rows(conn: &Connection, now: DateTime<Utc>, idle_minutes: i64) -> Result<Vec<Row>> {
    rows(
        conn,
        &format!(
            "SELECT {ROW_COLS}, s.last_activity_at FROM sessions s JOIN projects p ON p.id = s.project_id
             WHERE s.ended_at IS NULL AND s.last_activity_at >= ?1 AND s.last_activity_at < ?2"
        ),
        params![running_threshold(now, idle_minutes), iso(now - Duration::minutes(WAITING_MINUTES))],
    )
}

/// Phiên kết thúc sau `since`. Phiên bị gom vì im lặng quá lâu có `ended_at` = lần hoạt động cuối (đã cũ),
/// nên không lọt vào đây: chỉ phiên agent tự kết thúc mới được báo "đã xong".
pub fn done_rows(conn: &Connection, since: &str) -> Result<Vec<Row>> {
    rows(
        conn,
        &format!(
            "SELECT {ROW_COLS}, s.ended_at FROM sessions s JOIN projects p ON p.id = s.project_id
             WHERE s.ended_at IS NOT NULL AND s.ended_at > ?1 ORDER BY s.ended_at"
        ),
        params![since],
    )
}

static TRACKER: Mutex<Option<Tracker>> = Mutex::new(None);

#[derive(Clone, Serialize)]
struct OpenSession {
    project_id: i64,
    session_id: i64,
}

/// Không được gọi khi đang giữ khoá DB.
pub fn check(app: &AppHandle) {
    let Some(state) = app.try_state::<AppState>() else { return };
    let now = Utc::now();
    let toasts = {
        let conn = state.db.conn();
        let Ok(s) = settings::load(&conn) else { return };
        let mut guard = TRACKER.lock().unwrap_or_else(|e| e.into_inner());
        let tracker = guard.get_or_insert_with(Tracker::default);
        let since = tracker.done_since(now);
        let (Ok(waiting), Ok(done)) = (waiting_rows(&conn, now, s.idle_minutes), done_rows(&conn, &since)) else { return };
        tracker.decide(now, &waiting, &done, s.notify_waiting, s.notify_done)
    };
    if toasts.is_empty() {
        return;
    }
    // Đang nhìn cửa sổ chính thì không cần thông báo.
    if let Some(w) = app.get_webview_window("main") {
        if w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false) {
            return;
        }
    }
    for t in toasts {
        show(app, t);
    }
}

/// Mở cửa sổ chính và chọn phiên (bấm thông báo).
pub fn open_session(app: &AppHandle, project_id: i64, session_id: i64) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        let _ = w.emit(OPEN_SESSION_EVENT, OpenSession { project_id, session_id });
    }
}

/// Thông báo nhỏ không gắn phiên (vd. "app vẫn chạy ở khay").
pub fn hint(app: &AppHandle, title: &str, line: &str) {
    show(app, Toast { session_id: 0, project_id: 0, title: title.to_owned(), line1: line.to_owned(), line2: None });
}

#[cfg(windows)]
fn show(app: &AppHandle, t: Toast) {
    use tauri_winrt_notification::Toast as WinToast;
    // App đã cài có AppUserModelID = identifier; bản dev chưa đăng ký nên mượn ID của PowerShell.
    let app_id = if cfg!(debug_assertions) {
        WinToast::POWERSHELL_APP_ID.to_owned()
    } else {
        app.config().identifier.clone()
    };
    let app = app.clone();
    std::thread::spawn(move || {
        let mut toast = WinToast::new(&app_id).title(&t.title).text1(&t.line1);
        if let Some(l2) = &t.line2 {
            toast = toast.text2(l2);
        }
        let (pid, sid) = (t.project_id, t.session_id);
        let handle = app.clone();
        let toast = toast.on_activated(move |_| {
            if sid > 0 {
                open_session(&handle, pid, sid);
            } else if let Some(w) = handle.get_webview_window("main") {
                let _ = w.show();
                let _ = w.set_focus();
            }
            Ok(())
        });
        if let Err(e) = toast.show() {
            eprintln!("không hiện được thông báo: {e}");
        }
    });
}

#[cfg(not(windows))]
fn show(_app: &AppHandle, t: Toast) {
    eprintln!("thông báo: {} — {}", t.title, t.line1);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: i64, at: &str) -> Row {
        Row {
            session_id: id,
            project_id: 1,
            project: "Agent Timeline".into(),
            agent: "Claude Code".into(),
            goal: Some("Commit và push".into()),
            at: at.into(),
            last_title: Some("Push main to GitHub".into()),
            summary: None,
            event_count: 10,
        }
    }

    #[test]
    fn first_check_only_primes_then_reports_each_quiet_spell_once() {
        let now = DateTime::parse_from_rfc3339("2026-12-12T07:20:00Z").unwrap().with_timezone(&Utc);
        let mut t = Tracker::default();
        // Lúc mở app đã có phiên im lặng: không báo.
        assert!(t.decide(now, &[row(1, "2026-12-12T07:10:00Z")], &[], true, true).is_empty());
        // Phiên khác vừa im lặng: báo một lần.
        let out = t.decide(now, &[row(1, "2026-12-12T07:10:00Z"), row(2, "2026-12-12T07:15:00Z")], &[], true, true);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].session_id, 2);
        assert_eq!(out[0].title, "Claude Code đang chờ bạn?");
        assert_eq!(out[0].line1, "Agent Timeline · im lặng 5 phút");
        assert_eq!(out[0].line2.as_deref(), Some("Push main to GitHub"));
        assert!(t.decide(now, &[row(2, "2026-12-12T07:15:00Z")], &[], true, true).is_empty());
        // Hoạt động lại (hết im lặng) rồi im tiếp: báo lại.
        assert!(t.decide(now, &[], &[], true, true).is_empty());
        assert_eq!(t.decide(now, &[row(2, "2026-12-12T07:16:00Z")], &[], true, true).len(), 1);
        // Tắt thông báo im lặng: không báo nhưng vẫn ghi nhận.
        assert!(t.decide(now, &[row(3, "2026-12-12T07:16:00Z")], &[], false, true).is_empty());
    }

    #[test]
    fn done_sessions_reported_once_with_summary_or_count() {
        let now = DateTime::parse_from_rfc3339("2026-12-12T07:20:00Z").unwrap().with_timezone(&Utc);
        let mut t = Tracker::default();
        assert!(t.decide(now, &[], &[], true, true).is_empty());
        assert_eq!(t.done_since(now), "2026-12-12T07:20:00.000Z");
        let mut done = row(5, "2026-12-12T07:21:00Z");
        done.summary = Some("Đã push lên main".into());
        let out = t.decide(now, &[], &[done.clone(), row(6, "2026-12-12T07:22:00Z")], true, true);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].title, "Claude Code đã xong phiên #5");
        assert_eq!(out[0].line1, "Agent Timeline — Commit và push");
        assert_eq!(out[0].line2.as_deref(), Some("Đã push lên main"));
        assert_eq!(out[1].line2.as_deref(), Some("10 thao tác"));
        assert_eq!(t.done_since(now), "2026-12-12T07:22:00Z");
        assert!(t.decide(now, &[], &[], true, false).is_empty());
    }

    #[test]
    fn queries_pick_quiet_running_and_explicitly_ended_sessions() {
        use crate::ingest::{EventInput, log_event};
        let c = crate::db::open_in_memory().unwrap();
        let now = Utc::now();
        let ev = |agent: &str, cwd: &str| EventInput {
            cwd: Some(cwd.into()),
            agent: agent.into(),
            kind: "edit".into(),
            title: "Sửa a.ts".into(),
            ..Default::default()
        };
        log_event(&c, &ev("Claude Code", r"D:\a"), false, 20, now - Duration::minutes(5)).unwrap();
        log_event(&c, &ev("Codex", r"D:\b"), false, 20, now - Duration::minutes(1)).unwrap();
        let waiting = waiting_rows(&c, now, 20).unwrap();
        assert_eq!(waiting.iter().map(|r| r.agent.as_str()).collect::<Vec<_>>(), ["Claude Code"]);
        assert_eq!(waiting[0].last_title.as_deref(), Some("Sửa a.ts"));
        assert_eq!(waiting[0].event_count, 1);
        let since = iso(now - Duration::seconds(30));
        assert!(done_rows(&c, &since).unwrap().is_empty());
        c.execute("UPDATE sessions SET ended_at = ?1 WHERE agent = 'Codex'", [iso(now)]).unwrap();
        assert_eq!(done_rows(&c, &since).unwrap().len(), 1);
    }
}
