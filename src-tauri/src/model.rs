//! Kiểu dữ liệu trả cho giao diện — khớp `src/types.ts`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

pub const KINDS: [&str; 7] = ["feature", "fix", "refactor", "test", "command", "edit", "note"];
pub const STATUSES: [&str; 3] = ["active", "paused", "done"];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct FileChange {
    pub path: String,
    #[serde(default)]
    pub added: i64,
    #[serde(default)]
    pub removed: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct LastEvent {
    pub title: String,
    pub ts: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Project {
    pub id: i64,
    pub slug: String,
    pub name: String,
    pub path: Option<String>,
    pub description: Option<String>,
    pub deadline: Option<String>,
    pub status: String,
    pub created_at: String,
    // Trường suy diễn (SPEC §3.2)
    pub progress: f64,
    pub current_milestone: Option<String>,
    pub running: bool,
    pub uncommitted_files: i64,
    pub agents: Vec<String>,
    pub last_event: Option<LastEvent>,
}

#[derive(Debug, Clone, Serialize)]
pub struct EventRow {
    pub id: i64,
    pub session_id: i64,
    pub project_id: i64,
    pub project_name: String,
    pub agent: String,
    pub ts: String,
    pub kind: String,
    pub title: String,
    pub detail: Option<String>,
    pub files: Vec<FileChange>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Session {
    pub id: i64,
    pub project_id: i64,
    pub agent: String,
    pub model: Option<String>,
    pub branch: Option<String>,
    pub goal: Option<String>,
    pub summary: Option<String>,
    pub started_at: String,
    pub last_activity_at: String,
    pub ended_at: Option<String>,
    pub commit_hash: Option<String>,
    pub suggested_commit: Option<String>,
    /// Commit (mã đầy đủ) đã gộp thay đổi của phiên về sau, do app dò từ git.
    pub later_commit: Option<String>,
    /// Phiên đã báo commit đó, nếu có.
    pub later_commit_session: Option<i64>,
    pub event_count: i64,
    pub file_count: i64,
    pub kinds: BTreeMap<String, i64>,
    pub events: Vec<EventRow>,
}

/// Phiên trên swimlane "Theo ngày": phiên đầy đủ kèm tên dự án và cờ đang chạy.
#[derive(Debug, Clone, Serialize)]
pub struct DaySession {
    #[serde(flatten)]
    pub session: Session,
    pub project_name: String,
    pub running: bool,
}

/// Số thao tác trong một ngày (giờ máy), cho heatmap.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct DayCount {
    /// `YYYY-MM-DD`
    pub day: String,
    pub count: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Milestone {
    pub id: i64,
    pub project_id: i64,
    pub title: String,
    pub due_date: Option<String>,
    pub done: bool,
    pub done_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TopFile {
    pub path: String,
    pub count: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct AgentStat {
    pub agent: String,
    pub sessions: i64,
    pub minutes: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProjectDetail {
    pub project: Project,
    pub sessions: Vec<Session>,
    pub milestones: Vec<Milestone>,
    pub top_files: Vec<TopFile>,
    pub agent_stats: Vec<AgentStat>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Stats {
    pub projects: i64,
    pub active_projects: i64,
    pub paused_projects: i64,
    pub events_today: i64,
    pub sessions_today: i64,
    pub running_sessions: i64,
    pub uncommitted_files: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct AgentInfo {
    pub agent: String,
    pub projects: Vec<String>,
    pub last_seen: String,
    pub online: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct Settings {
    pub port: u16,
    pub token: String,
    pub server_running: bool,
    /// Lý do máy chủ không chạy (cổng bận…); `None` khi đang chạy hoặc chưa bật.
    pub server_error: Option<String>,
    pub mcp_script_path: String,
    pub store_diff: bool,
    pub idle_minutes: i64,
    pub db_path: String,
    pub close_to_tray: bool,
    pub notify_waiting: bool,
    pub notify_done: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct NewProjectInput {
    pub name: String,
    pub path: Option<String>,
    pub deadline: Option<String>,
    pub description: Option<String>,
}

/// Sửa thông tin dự án: thay toàn bộ các trường (trường trống = xoá giá trị).
#[derive(Debug, Clone, Deserialize)]
pub struct ProjectUpdate {
    pub name: String,
    pub slug: String,
    pub path: Option<String>,
    pub deadline: Option<String>,
    pub description: Option<String>,
}

/// File của một thao tác, kèm diff nếu lúc ghi đang bật "Lưu nội dung diff".
#[derive(Debug, Clone, Serialize)]
pub struct FileDiff {
    pub path: String,
    pub added: i64,
    pub removed: i64,
    pub diff: Option<String>,
}
