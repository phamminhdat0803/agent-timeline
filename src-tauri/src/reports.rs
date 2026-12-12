use std::collections::HashMap;
use std::fmt::Write;

use chrono::{DateTime, Local};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};

use crate::{
    error::{Result, invalid},
    model::EventRow,
    queries::load_events,
    util::{iso, parse_ts},
};

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ReportScope {
    pub query: String,
    pub project_id: Option<i64>,
    pub session_id: Option<i64>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub kinds: Vec<String>,
    pub file: Option<String>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExportFormat {
    Md,
    Csv,
    Json,
}

impl ExportFormat {
    pub fn extension(self) -> &'static str {
        match self {
            Self::Md => "md",
            Self::Csv => "csv",
            Self::Json => "json",
        }
    }
}

fn fts_query(text: &str) -> String {
    text.replace('đ', "d")
        .replace('Đ', "D")
        .split_whitespace()
        .filter(|term| term.chars().any(char::is_alphanumeric))
        .map(|term| format!("\"{}\"*", term.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" AND ")
}

pub fn search(conn: &Connection, scope: &ReportScope, limit: Option<i64>) -> Result<Vec<EventRow>> {
    let timestamp = |value: &str| {
        parse_ts(value).map(iso).ok_or_else(|| invalid("Khoảng ngày không hợp lệ"))
    };
    let from = scope.from.as_deref().map(timestamp).transpose()?;
    let to = scope.to.as_deref().map(timestamp).transpose()?;
    if matches!((&from, &to), (Some(from), Some(to)) if from >= to) {
        return Err(invalid("Ngày kết thúc phải sau ngày bắt đầu"));
    }
    let tokens = fts_query(&scope.query);
    if tokens.is_empty() && !scope.query.trim().is_empty() {
        return Ok(vec![]);
    }
    let query = (!tokens.is_empty()).then_some(tokens);
    let kinds = serde_json::to_string(&scope.kinds).map_err(|e| invalid(e.to_string()))?;
    let file = scope.file.as_deref().map(|path| path.replace('\\', "/"));
    load_events(
        conn,
        "(?1 IS NULL OR e.project_id = ?1) AND (?2 IS NULL OR e.session_id = ?2)
         AND (?3 IS NULL OR e.ts >= ?3) AND (?4 IS NULL OR e.ts < ?4)
         AND (?5 = '[]' OR e.kind IN (SELECT value FROM json_each(?5)))
         AND (?6 IS NULL OR EXISTS (SELECT 1 FROM event_files f WHERE f.event_id = e.id
             AND replace(f.path, char(92), '/') = ?6 COLLATE NOCASE))
         AND (?7 IS NULL OR e.id IN (SELECT rowid FROM event_search WHERE event_search MATCH ?7))",
        &[&scope.project_id, &scope.session_id, &from, &to, &kinds, &file, &query],
        limit,
    )
}

#[derive(Serialize)]
struct ReportEvent<'a> {
    #[serde(flatten)]
    event: &'a EventRow,
    commit_hash: Option<&'a str>,
}

pub fn export(conn: &Connection, scope: &ReportScope, format: ExportFormat) -> Result<String> {
    let events = search(conn, scope, None)?;
    let mut commits = HashMap::new();
    let mut stmt = conn.prepare_cached("SELECT COALESCE(commit_hash, later_commit) FROM sessions WHERE id = ?1")?;
    for event in &events {
        if let std::collections::hash_map::Entry::Vacant(entry) = commits.entry(event.session_id) {
            entry.insert(stmt.query_row(params![event.session_id], |row| row.get::<_, Option<String>>(0))?);
        }
    }
    let report: Vec<_> = events.iter().rev().map(|event| ReportEvent {
        event,
        commit_hash: commits.get(&event.session_id).and_then(|value| value.as_deref()),
    }).collect();

    match format {
        ExportFormat::Md => Ok(markdown(&report)),
        ExportFormat::Csv => Ok(csv(&report)),
        ExportFormat::Json => serde_json::to_string_pretty(&report).map_err(|e| invalid(e.to_string())),
    }
}

fn md_text(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace(['\n', '\r'], " ")
        .chars().flat_map(|c| {
            let escape = matches!(c, '\\' | '`' | '*' | '_' | '[' | ']' | '#' | '|');
            escape.then_some('\\').into_iter().chain(std::iter::once(c))
        }).collect()
}

fn local_date(event: &EventRow) -> Option<DateTime<Local>> {
    parse_ts(&event.ts).map(|date| date.with_timezone(&Local))
}

fn markdown(events: &[ReportEvent<'_>]) -> String {
    let mut result = String::from("# Báo cáo Agent Timeline\n\n");
    if events.is_empty() {
        result.push_str("Không có thao tác trong phạm vi đã chọn.\n");
        return result;
    }
    let mut days: std::collections::BTreeMap<Option<chrono::NaiveDate>, Vec<&ReportEvent<'_>>> = Default::default();
    for item in events {
        let day = local_date(item.event).map(|date| date.date_naive());
        days.entry(day).or_default().push(item);
    }
    for (day, items) in days {
        let heading = day.map(|date| date.format("%d/%m/%Y").to_string()).unwrap_or_else(|| "Chưa rõ ngày".into());
        let _ = writeln!(result, "## {heading}\n");
        let mut sessions = Vec::<(i64, Vec<&ReportEvent<'_>>)>::new();
        let mut indices = HashMap::new();
        for item in items {
            let id = item.event.session_id;
            let index = *indices.entry(id).or_insert_with(|| {
                let index = sessions.len();
                sessions.push((id, vec![]));
                index
            });
            sessions[index].1.push(item);
        }
        for (id, items) in sessions {
            let first = items[0];
            let _ = write!(result, "### Phiên #{id} · {} · {}", md_text(&first.event.project_name), md_text(&first.event.agent));
            if let Some(hash) = first.commit_hash {
                let _ = write!(result, " · commit {}", md_text(hash));
            }
            result.push_str("\n\n");
            for item in items {
                let e = item.event;
                let time = local_date(e).map(|d| d.format("%H:%M").to_string()).unwrap_or_default();
                let _ = write!(result, "- {time} · {} · {}", md_text(&e.kind), md_text(&e.title));
                if let Some(detail) = &e.detail {
                    let _ = write!(result, " — {}", md_text(detail));
                }
                result.push('\n');
                for f in &e.files {
                    let _ = writeln!(result, "  - {} (+{}/−{})", md_text(&f.path), f.added, f.removed);
                }
            }
            result.push('\n');
        }
    }
    result
}

fn csv(events: &[ReportEvent<'_>]) -> String {
    let mut result = String::from("\u{feff}Thời gian UTC,Dự án,Phiên,Agent,Loại,Tiêu đề,Chi tiết,File,Commit\r\n");
    let cell = |value: &str| {
        let marker = if value.trim_start().starts_with(['=', '+', '-', '@']) { "'" } else { "" };
        format!("\"{marker}{}\"", value.replace('"', "\"\""))
    };
    for item in events {
        let e = item.event;
        let files = e.files.iter().map(|f| format!("{} (+{}/−{})", f.path, f.added, f.removed)).collect::<Vec<_>>().join("\n");
        let values = [e.ts.as_str(), &e.project_name, &e.session_id.to_string(), &e.agent, &e.kind, &e.title,
                      e.detail.as_deref().unwrap_or(""), &files, item.commit_hash.unwrap_or("")];
        result.push_str(&values.into_iter().map(cell).collect::<Vec<_>>().join(","));
        result.push_str("\r\n");
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{db::open_in_memory, ingest::{EventInput, FileInput, create_project, log_event}, queries};

    #[test]
    fn search_and_export_share_accent_insensitive_date_kind_and_file_scope() {
        let conn = open_in_memory().unwrap();
        let now = parse_ts("2026-12-11T06:00:00Z").unwrap();
        let project = create_project(&conn, "Dự án báo cáo", None, None, None, now).unwrap();
        let report_event = EventInput {
            project: Some(project.slug.clone()), agent: "Codex".into(), kind: "fix".into(),
            title: "Đổi nhờn dấu".into(), detail: Some("Điện thoại có \"mô tả\"\nmới".into()),
            files: vec![FileInput { path: "src/đăng-nhập.ts".into(), added: 3, removed: 1, diff: None }],
            ..Default::default()
        };
        let (id, session) = log_event(&conn, &report_event, false, 20, now).unwrap();
        queries::mark_session_committed(&conn, session, "abc123").unwrap();
        let other = EventInput { kind: "note".into(), title: "Đổi lần sau".into(), ..report_event };
        log_event(&conn, &other, false, 20, now + chrono::Duration::days(2)).unwrap();

        let mut scope = ReportScope {
            query: "doi dien thoai dang-nhap".into(), project_id: Some(project.id),
            from: Some("2026-12-11T13:00:00+07:00".into()),
            to: Some("2026-12-12T00:00:00Z".into()), kinds: vec!["fix".into()],
            ..Default::default()
        };
        assert_eq!(search(&conn, &scope, None).unwrap().iter().map(|e| e.id).collect::<Vec<_>>(), [id]);
        let md = export(&conn, &scope, ExportFormat::Md).unwrap();
        assert!(md.contains("### Phiên #") && md.contains("commit abc123") && md.contains("src/đăng-nhập.ts"));
        assert!(!md.contains("Đổi lần sau"));
        let csv = export(&conn, &scope, ExportFormat::Csv).unwrap();
        assert!(csv.starts_with('\u{feff}') && csv.contains("\"\"mô tả\"\"\nmới"));
        let json: serde_json::Value = serde_json::from_str(&export(&conn, &scope, ExportFormat::Json).unwrap()).unwrap();
        assert_eq!(json.as_array().unwrap().len(), 1);
        assert_eq!(json[0]["commit_hash"], "abc123");

        scope = ReportScope { file: Some("src\\đăng-nhập.ts".into()), project_id: Some(project.id), ..Default::default() };
        assert_eq!(search(&conn, &scope, None).unwrap().len(), 2);
        scope = ReportScope { query: "\"OR*".into(), ..Default::default() };
        assert!(search(&conn, &scope, None).unwrap().is_empty());
        queries::delete_project(&conn, project.id).unwrap();
        assert_eq!(conn.query_row("SELECT count(*) FROM event_search", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
    }
}
