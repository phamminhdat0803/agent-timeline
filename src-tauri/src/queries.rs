//! Đọc dữ liệu cho giao diện và tính các trường suy diễn (SPEC §3.2, §6).
//! Bản JS tương ứng (dùng khi xem trên trình duyệt) nằm ở `src/mock.ts`.

use std::collections::{BTreeMap, HashMap, HashSet};

use chrono::{DateTime, Duration, Utc};
use rusqlite::{Connection, OptionalExtension, Row, ToSql, params, params_from_iter};

use crate::error::{Error, Result, invalid};
use crate::model::*;
use crate::util::{iso, local_midnight};

/// Số phiên gần nhất trả về trong `get_project` (đủ cho xem lại; cũ hơn thì dùng tìm kiếm ở P6).
pub const SESSION_LIMIT: i64 = 200;
const ONLINE_MINUTES: i64 = 5;

/// Mốc "còn đang chạy": phiên mở có hoạt động sau mốc này.
pub fn running_threshold(now: DateTime<Utc>, idle_minutes: i64) -> String {
    iso(now - Duration::minutes(idle_minutes))
}

// ---------------- Dự án ----------------

const PROJECT_COLS: &str = "id, slug, name, path, description, deadline, status, created_at";

fn project_base(r: &Row) -> rusqlite::Result<Project> {
    Ok(Project {
        id: r.get(0)?,
        slug: r.get(1)?,
        name: r.get(2)?,
        path: r.get(3)?,
        description: r.get(4)?,
        deadline: r.get(5)?,
        status: r.get(6)?,
        created_at: r.get(7)?,
        progress: 0.0,
        current_milestone: None,
        running: false,
        uncommitted_files: 0,
        agents: vec![],
        last_event: None,
    })
}

fn fill_derived(conn: &Connection, p: &mut Project, threshold: &str) -> Result<()> {
    let (total, done): (i64, i64) = conn.query_row(
        "SELECT COUNT(*), COALESCE(SUM(done), 0) FROM milestones WHERE project_id = ?1 AND deletion_token IS NULL",
        [p.id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    p.progress = if p.status == "done" {
        1.0
    } else if total > 0 {
        done as f64 / total as f64
    } else {
        0.0
    };
    p.current_milestone = conn
        .query_row(
            "SELECT title FROM milestones WHERE project_id = ?1 AND done = 0 AND deletion_token IS NULL
             ORDER BY due_date IS NULL, due_date, sort, id LIMIT 1",
            [p.id],
            |r| r.get(0),
        )
        .optional()?;
    p.running = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sessions WHERE project_id = ?1 AND ended_at IS NULL AND last_activity_at >= ?2)",
        params![p.id, threshold],
        |r| r.get(0),
    )?;
    p.uncommitted_files = conn.query_row(
        "SELECT COUNT(DISTINCT f.path) FROM event_files f
         JOIN events e ON e.id = f.event_id
         JOIN sessions s ON s.id = e.session_id
         WHERE e.project_id = ?1 AND s.commit_hash IS NULL AND s.later_commit IS NULL",
        [p.id],
        |r| r.get(0),
    )?;
    let mut stmt = conn.prepare_cached(
        "SELECT agent FROM sessions WHERE project_id = ?1 GROUP BY agent ORDER BY MAX(last_activity_at) DESC",
    )?;
    p.agents = stmt.query_map([p.id], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
    p.last_event = conn
        .query_row(
            "SELECT title, ts FROM events WHERE project_id = ?1 ORDER BY ts DESC, id DESC LIMIT 1",
            [p.id],
            |r| Ok(LastEvent { title: r.get(0)?, ts: r.get(1)? }),
        )
        .optional()?;
    Ok(())
}

pub fn project(conn: &Connection, id: i64, threshold: &str) -> Result<Project> {
    let mut p = conn
        .query_row(&format!("SELECT {PROJECT_COLS} FROM projects WHERE id = ?1"), [id], project_base)
        .optional()?
        .ok_or_else(|| Error::NotFound(format!("dự án #{id}")))?;
    fill_derived(conn, &mut p, threshold)?;
    Ok(p)
}

/// Mọi dự án, dự án có hoạt động gần nhất lên đầu.
pub fn list_projects(conn: &Connection, threshold: &str) -> Result<Vec<Project>> {
    let mut stmt = conn.prepare(&format!("SELECT {PROJECT_COLS} FROM projects"))?;
    let mut list: Vec<Project> = stmt.query_map([], project_base)?.collect::<rusqlite::Result<_>>()?;
    for p in &mut list {
        fill_derived(conn, p, threshold)?;
    }
    list.sort_by(|a, b| {
        let ka = a.last_event.as_ref().map_or(&a.created_at, |e| &e.ts);
        let kb = b.last_event.as_ref().map_or(&b.created_at, |e| &e.ts);
        kb.cmp(ka)
    });
    Ok(list)
}

// ---------------- Thao tác ----------------

/// Đọc thao tác theo một điều kiện WHERE (alias `e`), mới nhất trước, kèm danh sách file.
pub(crate) fn load_events(conn: &Connection, filter: &str, args: &[&dyn ToSql], limit: Option<i64>) -> Result<Vec<EventRow>> {
    let sql = format!(
        "SELECT e.id, e.session_id, e.project_id, p.name, s.agent, e.ts, e.kind, e.title, e.detail
         FROM events e
         JOIN sessions s ON s.id = e.session_id
         JOIN projects p ON p.id = e.project_id
         WHERE {filter}
         ORDER BY e.ts DESC, e.id DESC
         {}",
        limit.map(|n| format!("LIMIT {}", n.clamp(1, 10_000))).unwrap_or_default()
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut events: Vec<EventRow> = stmt
        .query_map(args, |r| {
            Ok(EventRow {
                id: r.get(0)?,
                session_id: r.get(1)?,
                project_id: r.get(2)?,
                project_name: r.get(3)?,
                agent: r.get(4)?,
                ts: r.get(5)?,
                kind: r.get(6)?,
                title: r.get(7)?,
                detail: r.get(8)?,
                files: vec![],
            })
        })?
        .collect::<rusqlite::Result<_>>()?;

    let mut files: HashMap<i64, Vec<FileChange>> = HashMap::new();
    for chunk in events.iter().map(|e| e.id).collect::<Vec<_>>().chunks(500) {
        let marks = vec!["?"; chunk.len()].join(",");
        let mut stmt = conn.prepare(&format!(
            "SELECT event_id, path, added, removed FROM event_files WHERE event_id IN ({marks}) ORDER BY id"
        ))?;
        let rows = stmt.query_map(params_from_iter(chunk.iter()), |r| {
            Ok((r.get::<_, i64>(0)?, FileChange { path: r.get(1)?, added: r.get(2)?, removed: r.get(3)? }))
        })?;
        for row in rows {
            let (id, f) = row?;
            files.entry(id).or_default().push(f);
        }
    }
    for e in &mut events {
        if let Some(f) = files.remove(&e.id) {
            e.files = f;
        }
    }
    Ok(events)
}

pub fn list_events(conn: &Connection, limit: i64, project_id: Option<i64>) -> Result<Vec<EventRow>> {
    load_events(conn, "(?1 IS NULL OR e.project_id = ?1)", &[&project_id], Some(limit))
}

// ---------------- Chi tiết dự án ----------------

/// Cột của phiên theo thứ tự `session_row` đọc (alias `s`).
const SESSION_COLS: &str = "s.id, s.project_id, s.agent, s.model, s.branch, s.goal, s.summary, s.started_at, \
     s.last_activity_at, s.ended_at, s.commit_hash, s.suggested_commit, s.later_commit, \
     (SELECT s2.id FROM sessions s2 WHERE s.later_commit IS NOT NULL AND s2.project_id = s.project_id \
        AND s2.id <> s.id AND length(s2.commit_hash) >= 7 \
        AND lower(substr(s.later_commit, 1, length(s2.commit_hash))) = lower(s2.commit_hash) ORDER BY s2.id LIMIT 1)";
const SESSION_COL_COUNT: usize = 14;

fn session_row(r: &Row) -> rusqlite::Result<Session> {
    Ok(Session {
        id: r.get(0)?,
        project_id: r.get(1)?,
        agent: r.get(2)?,
        model: r.get(3)?,
        branch: r.get(4)?,
        goal: r.get(5)?,
        summary: r.get(6)?,
        started_at: r.get(7)?,
        last_activity_at: r.get(8)?,
        ended_at: r.get(9)?,
        commit_hash: r.get(10)?,
        suggested_commit: r.get(11)?,
        later_commit: r.get(12)?,
        later_commit_session: r.get(13)?,
        event_count: 0,
        file_count: 0,
        kinds: BTreeMap::new(),
        events: vec![],
    })
}

/// Các phiên gần nhất của một dự án (mới nhất trước), kèm thao tác và số liệu từng phiên.
pub fn recent_sessions(conn: &Connection, id: i64, limit: i64) -> Result<Vec<Session>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {SESSION_COLS} FROM sessions s WHERE s.project_id = ?1 ORDER BY s.started_at DESC, s.id DESC LIMIT ?2"
    ))?;
    let mut sessions: Vec<Session> = stmt.query_map(params![id, limit], session_row)?.collect::<rusqlite::Result<_>>()?;
    attach_events(conn, &mut sessions)?;
    Ok(sessions)
}

/// Gắn thao tác (mới nhất trước), số đếm theo loại và số file vào từng phiên.
fn attach_events(conn: &Connection, sessions: &mut [Session]) -> Result<()> {
    let ids: Vec<i64> = sessions.iter().map(|s| s.id).collect();
    let mut by_session: HashMap<i64, Vec<EventRow>> = HashMap::new();
    for chunk in ids.chunks(500) {
        let marks = vec!["?"; chunk.len()].join(",");
        let args: Vec<&dyn ToSql> = chunk.iter().map(|id| id as &dyn ToSql).collect();
        for e in load_events(conn, &format!("e.session_id IN ({marks})"), &args, None)? {
            by_session.entry(e.session_id).or_default().push(e);
        }
    }
    for s in sessions.iter_mut() {
        let evs = by_session.remove(&s.id).unwrap_or_default();
        let mut paths = HashSet::new();
        for e in &evs {
            *s.kinds.entry(e.kind.clone()).or_default() += 1;
            for f in &e.files {
                paths.insert(f.path.clone());
            }
        }
        s.event_count = evs.len() as i64;
        s.file_count = paths.len() as i64;
        s.events = evs;
    }
    Ok(())
}

// ---------------- Theo ngày (swimlane, heatmap) ----------------

/// Số phiên tối đa trả về cho một khoảng ngày trên swimlane.
pub const DAY_SESSION_LIMIT: i64 = 500;

/// Phiên có hoạt động trong `[from, to)`, cũ nhất trước. Phiên còn mở (đã qua `sweep`) được coi
/// là kéo dài tới hiện tại. `threshold` là mốc "đang chạy" (`running_threshold`).
pub fn day_sessions(
    conn: &Connection,
    project_id: Option<i64>,
    from: &str,
    to: &str,
    threshold: &str,
) -> Result<Vec<DaySession>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {SESSION_COLS}, p.name, (s.ended_at IS NULL AND s.last_activity_at >= ?4)
         FROM sessions s JOIN projects p ON p.id = s.project_id
         WHERE s.started_at < ?2 AND (s.ended_at IS NULL OR s.ended_at >= ?1) AND (?3 IS NULL OR s.project_id = ?3)
         ORDER BY s.started_at, s.id LIMIT {DAY_SESSION_LIMIT}"
    ))?;
    let rows: Vec<(Session, String, bool)> = stmt
        .query_map(params![from, to, project_id, threshold], |r| {
            Ok((session_row(r)?, r.get(SESSION_COL_COUNT)?, r.get(SESSION_COL_COUNT + 1)?))
        })?
        .collect::<rusqlite::Result<_>>()?;
    let (mut sessions, extra): (Vec<Session>, Vec<(String, bool)>) =
        rows.into_iter().map(|(s, name, running)| (s, (name, running))).unzip();
    attach_events(conn, &mut sessions)?;
    Ok(sessions
        .into_iter()
        .zip(extra)
        .map(|(session, (project_name, running))| DaySession { session, project_name, running })
        .collect())
}

/// Số thao tác theo ngày (giờ máy) kể từ `from`, tăng dần theo ngày; ngày không có thao tác thì không có dòng.
pub fn activity_days(conn: &Connection, project_id: Option<i64>, from: &str) -> Result<Vec<DayCount>> {
    let mut stmt = conn.prepare(
        "SELECT date(ts, 'localtime') AS d, COUNT(*) FROM events
         WHERE ts >= ?1 AND (?2 IS NULL OR project_id = ?2)
         GROUP BY d ORDER BY d",
    )?;
    let days = stmt
        .query_map(params![from, project_id], |r| Ok(DayCount { day: r.get(0)?, count: r.get(1)? }))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(days)
}

/// Phiên đang chạy mà agent im lặng từ chừng này phút: thường là agent đang chờ người dùng trả lời.
pub const WAITING_MINUTES: i64 = 3;

/// (số phiên đang chạy, trong đó bao nhiêu phiên im lặng ≥ `WAITING_MINUTES`), cho icon khay.
pub fn live_counts(conn: &Connection, now: DateTime<Utc>, threshold: &str) -> Result<(i64, i64)> {
    Ok(conn.query_row(
        "SELECT COUNT(*), COALESCE(SUM(last_activity_at < ?2), 0) FROM sessions
         WHERE ended_at IS NULL AND last_activity_at >= ?1",
        params![threshold, iso(now - Duration::minutes(WAITING_MINUTES))],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?)
}

pub fn get_project(conn: &Connection, id: i64, now: DateTime<Utc>, threshold: &str) -> Result<ProjectDetail> {
    let project = project(conn, id, threshold)?;
    let sessions = recent_sessions(conn, id, SESSION_LIMIT)?;

    let mut stmt = conn.prepare(
        "SELECT id, project_id, title, due_date, done, done_at FROM milestones
         WHERE project_id = ?1 AND deletion_token IS NULL ORDER BY sort, id",
    )?;
    let milestones = stmt
        .query_map([id], |r| {
            Ok(Milestone {
                id: r.get(0)?,
                project_id: r.get(1)?,
                title: r.get(2)?,
                due_date: r.get(3)?,
                done: r.get(4)?,
                done_at: r.get(5)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;

    let mut stmt = conn.prepare(
        "SELECT f.path, COUNT(*) AS c FROM event_files f JOIN events e ON e.id = f.event_id
         WHERE e.project_id = ?1 AND e.ts >= ?2
         GROUP BY f.path ORDER BY c DESC, f.path LIMIT 12",
    )?;
    let top_files = stmt
        .query_map(params![id, iso(now - Duration::days(7))], |r| Ok(TopFile { path: r.get(0)?, count: r.get(1)? }))?
        .collect::<rusqlite::Result<_>>()?;

    let mut stmt = conn.prepare(
        "SELECT agent, COUNT(*),
           CAST(ROUND(SUM((julianday(COALESCE(ended_at, last_activity_at)) - julianday(started_at)) * 1440)) AS INTEGER) AS m
         FROM sessions WHERE project_id = ?1 GROUP BY agent ORDER BY m DESC",
    )?;
    let agent_stats = stmt
        .query_map([id], |r| Ok(AgentStat { agent: r.get(0)?, sessions: r.get(1)?, minutes: r.get(2)? }))?
        .collect::<rusqlite::Result<_>>()?;

    Ok(ProjectDetail { project, sessions, milestones, top_files, agent_stats })
}

// ---------------- Tổng quan ----------------

pub fn stats(conn: &Connection, now: DateTime<Utc>, threshold: &str) -> Result<Stats> {
    let today = iso(local_midnight(now));
    let one = |sql: &str, p: &[&dyn ToSql]| -> Result<i64> { Ok(conn.query_row(sql, p, |r| r.get(0))?) };
    Ok(Stats {
        projects: one("SELECT COUNT(*) FROM projects", &[])?,
        active_projects: one("SELECT COUNT(*) FROM projects WHERE status = 'active'", &[])?,
        paused_projects: one("SELECT COUNT(*) FROM projects WHERE status = 'paused'", &[])?,
        events_today: one("SELECT COUNT(*) FROM events WHERE ts >= ?1", &[&today])?,
        sessions_today: one("SELECT COUNT(*) FROM sessions WHERE started_at >= ?1", &[&today])?,
        running_sessions: one(
            "SELECT COUNT(*) FROM sessions WHERE ended_at IS NULL AND last_activity_at >= ?1",
            &[&threshold],
        )?,
        uncommitted_files: one(
            "SELECT COUNT(*) FROM (SELECT DISTINCT e.project_id, f.path FROM event_files f
               JOIN events e ON e.id = f.event_id JOIN sessions s ON s.id = e.session_id
               WHERE s.commit_hash IS NULL AND s.later_commit IS NULL)",
            &[],
        )?,
    })
}

pub fn list_agents(conn: &Connection, now: DateTime<Utc>) -> Result<Vec<AgentInfo>> {
    let online_after = iso(now - Duration::minutes(ONLINE_MINUTES));
    let mut stmt = conn.prepare("SELECT agent, MAX(last_activity_at) AS m FROM sessions GROUP BY agent ORDER BY m DESC")?;
    let agents: Vec<(String, String)> =
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?;
    let mut stmt = conn.prepare(
        "SELECT p.name FROM sessions s JOIN projects p ON p.id = s.project_id
         WHERE s.agent = ?1 GROUP BY p.id ORDER BY MAX(s.last_activity_at) DESC",
    )?;
    agents
        .into_iter()
        .map(|(agent, last_seen)| {
            let projects = stmt.query_map([&agent], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
            Ok(AgentInfo { online: last_seen >= online_after, agent, projects, last_seen })
        })
        .collect()
}

// ---------------- Sửa ----------------

pub fn update_project_status(conn: &Connection, id: i64, status: &str, now: DateTime<Utc>) -> Result<()> {
    if !STATUSES.contains(&status) {
        return Err(invalid(format!("Trạng thái không hợp lệ: {status}")));
    }
    let n = conn.execute(
        "UPDATE projects SET status = ?2, updated_at = ?3 WHERE id = ?1",
        params![id, status, iso(now)],
    )?;
    if n == 0 { Err(Error::NotFound(format!("dự án #{id}"))) } else { Ok(()) }
}

/// Mã dự án hợp lệ: chữ thường không dấu, số, gạch nối ở giữa (vd `hrm-webhook`).
fn valid_slug(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.split('-').all(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()))
}

pub fn update_project(conn: &Connection, id: i64, u: &ProjectUpdate, now: DateTime<Utc>) -> Result<()> {
    let name = u.name.trim();
    if name.is_empty() {
        return Err(invalid("Tên dự án không được trống"));
    }
    let slug = u.slug.trim();
    if !valid_slug(slug) {
        return Err(invalid("Mã dự án chỉ gồm chữ thường không dấu, số và dấu gạch nối, vd: hrm-webhook"));
    }
    let taken: Option<String> = conn
        .query_row("SELECT name FROM projects WHERE slug = ?1 AND id <> ?2", params![slug, id], |r| r.get(0))
        .optional()?;
    if let Some(other) = taken {
        return Err(invalid(format!("Mã “{slug}” đã thuộc dự án “{other}”")));
    }
    let deadline = crate::ingest::check_date(u.deadline.as_deref())?;
    let path = crate::ingest::clean_path(u.path.as_deref());
    crate::ingest::ensure_path_free(conn, path.as_deref(), Some(id))?;
    let description = u.description.as_deref().map(str::trim).filter(|d| !d.is_empty());
    let n = conn.execute(
        "UPDATE projects SET name = ?2, slug = ?3, path = ?4, deadline = ?5, description = ?6, updated_at = ?7 WHERE id = ?1",
        params![id, name, slug, path, deadline, description, iso(now)],
    )?;
    if n == 0 { Err(Error::NotFound(format!("dự án #{id}"))) } else { Ok(()) }
}

pub fn update_milestone(conn: &Connection, id: i64, title: &str, due_date: Option<&str>) -> Result<()> {
    let title = title.trim();
    if title.is_empty() {
        return Err(invalid("Tên mốc không được trống"));
    }
    let due = crate::ingest::check_date(due_date)?;
    let n = conn.execute(
        "UPDATE milestones SET title = ?2, due_date = ?3 WHERE id = ?1 AND deletion_token IS NULL",
        params![id, title, due],
    )?;
    if n == 0 { Err(Error::NotFound(format!("mốc #{id}"))) } else { Ok(()) }
}

/// File của một thao tác kèm diff (nếu đã lưu).
pub fn event_files(conn: &Connection, event_id: i64) -> Result<Vec<FileDiff>> {
    let mut stmt = conn.prepare("SELECT path, added, removed, diff FROM event_files WHERE event_id = ?1 ORDER BY id")?;
    let files = stmt
        .query_map([event_id], |r| Ok(FileDiff { path: r.get(0)?, added: r.get(1)?, removed: r.get(2)?, diff: r.get(3)? }))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(files)
}

/// Xoá dự án; phiên, thao tác, file, mốc đi theo nhờ ON DELETE CASCADE.
pub fn delete_project(conn: &Connection, id: i64) -> Result<()> {
    conn.execute("DELETE FROM projects WHERE id = ?1", [id])?;
    Ok(())
}

pub fn add_milestone(conn: &Connection, project_id: i64, title: &str, due_date: Option<&str>) -> Result<i64> {
    let title = title.trim();
    if title.is_empty() {
        return Err(invalid("Tên mốc không được trống"));
    }
    let due = due_date.map(str::trim).filter(|d| !d.is_empty());
    if let Some(d) = due {
        chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d").map_err(|_| invalid(format!("Ngày không hợp lệ: {d}")))?;
    }
    conn.execute(
        "INSERT INTO milestones(project_id, title, due_date, sort)
         VALUES (?1, ?2, ?3, (SELECT COALESCE(MAX(sort), 0) + 1 FROM milestones WHERE project_id = ?1))",
        params![project_id, title, due],
    )?;
    Ok(conn.last_insert_rowid())
}

pub fn toggle_milestone(conn: &Connection, id: i64, now: DateTime<Utc>) -> Result<()> {
    conn.execute(
        "UPDATE milestones SET done = 1 - done, done_at = CASE WHEN done = 0 THEN ?2 ELSE NULL END
         WHERE id = ?1 AND deletion_token IS NULL",
        params![id, iso(now)],
    )?;
    Ok(())
}

pub fn delete_milestone(conn: &Connection, id: i64) -> Result<String> {
    // Giữ dòng gốc để không đổi thứ tự, hạn hoặc thời điểm hoàn thành khi hoàn tác.
    let token = crate::util::random_hex(16);
    let changed = conn.execute(
        "UPDATE milestones SET deletion_token = ?2 WHERE id = ?1 AND deletion_token IS NULL",
        params![id, token],
    )?;
    if changed == 0 {
        return Err(Error::NotFound(format!("mốc #{id}")));
    }
    Ok(token)
}

pub fn restore_milestone(conn: &Connection, id: i64, token: &str) -> Result<()> {
    let changed = conn.execute(
        "UPDATE milestones SET deletion_token = NULL WHERE id = ?1 AND deletion_token = ?2",
        params![id, token],
    )?;
    if changed == 0 {
        return Err(invalid("Không thể hoàn tác lần xoá mốc này"));
    }
    Ok(())
}

pub fn mark_session_committed(conn: &Connection, id: i64, commit_hash: &str) -> Result<()> {
    let hash = commit_hash.trim();
    if hash.is_empty() || hash.len() > 64 || !hash.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err(invalid("Mã commit không hợp lệ"));
    }
    let n = conn.execute("UPDATE sessions SET commit_hash = ?2, suggested_commit = NULL WHERE id = ?1", params![id, hash])?;
    if n == 0 { Err(Error::NotFound(format!("phiên #{id}"))) } else { Ok(()) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::open_in_memory;
    use crate::ingest::{EndInput, EventInput, FileInput, create_project, end_session, log_event};
    use crate::util::parse_ts;

    fn t(s: &str) -> DateTime<Utc> {
        parse_ts(s).unwrap()
    }

    #[test]
    fn undo_milestone_deletion_restores_position_deadline_and_completion() {
        let conn = open_in_memory().unwrap();
        let now = t("2026-12-11T02:00:00Z");
        let project_id = create_project(&conn, "Dự án", None, None, None, now).unwrap().id;
        let first = add_milestone(&conn, project_id, "P1", None).unwrap();
        let second = add_milestone(&conn, project_id, "P2", Some("2026-12-17")).unwrap();
        let third = add_milestone(&conn, project_id, "P3", None).unwrap();
        toggle_milestone(&conn, second, now).unwrap();

        let load = || get_project(&conn, project_id, now, &iso(now)).unwrap();
        let previous = load();
        let token = delete_milestone(&conn, second).unwrap();
        let deleted = load();
        assert_eq!(deleted.milestones.iter().map(|m| m.id).collect::<Vec<_>>(), [first, third]);
        assert_eq!(deleted.project.progress, 0.0);

        let fourth = add_milestone(&conn, project_id, "P4", None).unwrap();
        restore_milestone(&conn, second, &token).unwrap();
        let restored = load();
        assert_eq!(restored.milestones.iter().map(|m| m.id).collect::<Vec<_>>(), [first, second, third, fourth]);
        let (before, after) = (&previous.milestones[1], &restored.milestones[1]);
        assert_eq!(after.title, before.title);
        assert_eq!(after.due_date, before.due_date);
        assert_eq!(after.done, before.done);
        assert_eq!(after.done_at, before.done_at);
        assert_eq!(restored.project.progress, 0.25);
    }

    fn edit(agent: &str, cwd: &str, files: &[&str]) -> EventInput {
        EventInput {
            agent: agent.into(),
            cwd: Some(cwd.into()),
            kind: "edit".into(),
            title: "Sửa".into(),
            files: files.iter().map(|p| FileInput { path: p.to_string(), added: 3, removed: 1, diff: None }).collect(),
            ..Default::default()
        }
    }

    #[test]
    fn derived_fields_progress_running_uncommitted() {
        let c = open_in_memory().unwrap();
        let now = t("2026-12-11T08:00:00Z");
        let p = create_project(&c, "HRM", Some(r"D:\hrm"), Some("2026-12-15"), None, now).unwrap();
        add_milestone(&c, p.id, "A", Some("2026-12-20")).unwrap();
        let b = add_milestone(&c, p.id, "B", Some("2026-12-12")).unwrap();
        add_milestone(&c, p.id, "C", None).unwrap();
        toggle_milestone(&c, b, now).unwrap();

        let (_, s1) = log_event(&c, &edit("Claude Code", r"D:\hrm", &["a.ts", "b.ts"]), false, 20, now).unwrap();
        end_session(&c, &EndInput { session_id: Some(s1), commit_hash: Some("abc1234".into()), ..Default::default() }, now).unwrap();
        log_event(&c, &edit("Cursor", r"D:\hrm", &["b.ts", "c.ts"]), false, 20, now + Duration::minutes(30)).unwrap();
        log_event(&c, &edit("Cursor", r"D:\hrm", &["c.ts"]), false, 20, now + Duration::minutes(31)).unwrap();

        let later = now + Duration::minutes(35);
        let pr = project(&c, p.id, &running_threshold(later, 20)).unwrap();
        assert!((pr.progress - 1.0 / 3.0).abs() < 1e-9);
        assert_eq!(pr.current_milestone.as_deref(), Some("A"), "mốc chưa xong có hạn sớm nhất");
        assert!(pr.running);
        assert_eq!(pr.uncommitted_files, 2, "b.ts và c.ts thuộc phiên chưa commit");
        assert_eq!(pr.agents, vec!["Cursor", "Claude Code"]);

        let much_later = now + Duration::hours(3);
        assert!(!project(&c, p.id, &running_threshold(much_later, 20)).unwrap().running);

        update_project_status(&c, p.id, "done", now).unwrap();
        assert_eq!(project(&c, p.id, "").unwrap().progress, 1.0);
        assert!(update_project_status(&c, p.id, "archived", now).is_err());
    }

    #[test]
    fn project_detail_groups_events_and_counts() {
        let c = open_in_memory().unwrap();
        let now = t("2026-12-11T08:00:00Z");
        let (_, sid) = log_event(&c, &edit("Claude Code", r"D:\hrm", &["a.ts", "b.ts"]), false, 20, now).unwrap();
        let mut f = edit("Claude Code", r"D:\hrm", &["a.ts"]);
        f.kind = "fix".into();
        log_event(&c, &f, false, 20, now + Duration::minutes(2)).unwrap();
        let pid: i64 = c.query_row("SELECT id FROM projects", [], |r| r.get(0)).unwrap();

        let d = get_project(&c, pid, now + Duration::minutes(3), &running_threshold(now, 20)).unwrap();
        assert_eq!(d.sessions.len(), 1);
        let s = &d.sessions[0];
        assert_eq!((s.id, s.event_count, s.file_count), (sid, 2, 2));
        assert_eq!(s.kinds.get("fix"), Some(&1));
        assert_eq!(s.events[0].kind, "fix", "mới nhất trước");
        assert_eq!(d.top_files[0].path, "a.ts");
        assert_eq!(d.top_files[0].count, 2);
        assert_eq!(d.agent_stats[0].minutes, 2);

        let all = list_events(&c, 10, None).unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[1].files.len(), 2);
        assert_eq!(list_events(&c, 10, Some(pid + 99)).unwrap().len(), 0);
    }

    #[test]
    fn stats_agents_and_cascade_delete() {
        let c = open_in_memory().unwrap();
        let now = Utc::now();
        log_event(&c, &edit("Claude Code", r"D:\a", &["x.ts"]), false, 20, now).unwrap();
        log_event(&c, &edit("Kiro", r"D:\b", &["y.ts"]), false, 20, now - Duration::hours(30)).unwrap();
        let th = running_threshold(now, 20);
        let s = stats(&c, now, &th).unwrap();
        assert_eq!((s.projects, s.active_projects, s.running_sessions, s.uncommitted_files), (2, 2, 1, 2));
        assert_eq!(s.events_today, 1);

        let agents = list_agents(&c, now).unwrap();
        assert_eq!(agents[0].agent, "Claude Code");
        assert!(agents[0].online && !agents[1].online);

        let pid: i64 = c.query_row("SELECT id FROM projects WHERE slug = 'a'", [], |r| r.get(0)).unwrap();
        delete_project(&c, pid).unwrap();
        let left: i64 = c.query_row("SELECT COUNT(*) FROM event_files", [], |r| r.get(0)).unwrap();
        assert_eq!(left, 1, "file của dự án đã xoá đi theo");
    }

    #[test]
    fn update_project_validates_slug_path_and_date() {
        let c = open_in_memory().unwrap();
        let now = Utc::now();
        let a = create_project(&c, "HRM", Some(r"D:\hrm\"), None, None, now).unwrap();
        let b = create_project(&c, "Shop", Some(r"D:\shop"), None, None, now).unwrap();
        assert!(create_project(&c, "HRM 2", Some(r"d:/HRM"), None, None, now).is_err(), "trùng thư mục khi tạo");

        let upd = |slug: &str, path: Option<&str>, deadline: Option<&str>| ProjectUpdate {
            name: " HRM Webhook ".into(),
            slug: slug.into(),
            path: path.map(Into::into),
            deadline: deadline.map(Into::into),
            description: Some("  ".into()),
        };
        update_project(&c, a.id, &upd("hrm-webhook", Some(r"D:\hrm\"), Some("2026-12-31")), now).unwrap();
        let (name, slug, path, deadline, desc): (String, String, String, String, Option<String>) = c
            .query_row("SELECT name, slug, path, deadline, description FROM projects WHERE id = ?1", [a.id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            })
            .unwrap();
        assert_eq!((name.as_str(), slug.as_str(), path.as_str(), deadline.as_str(), desc), ("HRM Webhook", "hrm-webhook", r"D:\hrm", "2026-12-31", None));

        assert!(update_project(&c, a.id, &upd("shop", None, None), now).is_err(), "mã đã có");
        assert!(update_project(&c, a.id, &upd("Có Dấu", None, None), now).is_err(), "mã sai dạng");
        assert!(update_project(&c, a.id, &upd("a--b", None, None), now).is_err());
        assert!(update_project(&c, a.id, &upd("hrm", Some("D:/shop/"), None), now).is_err(), "thư mục của dự án khác");
        assert!(update_project(&c, a.id, &upd("hrm", None, Some("31/12")), now).is_err());
        update_project(&c, b.id, &upd("shop", Some(r"D:\shop"), None), now).unwrap();
    }

    #[test]
    fn update_milestone_and_event_files() {
        let c = open_in_memory().unwrap();
        let now = Utc::now();
        let p = create_project(&c, "HRM", Some(r"D:\hrm"), None, None, now).unwrap();
        let m = add_milestone(&c, p.id, "A", None).unwrap();
        update_milestone(&c, m, " B ", Some("2026-12-20")).unwrap();
        let (t, d): (String, String) = c.query_row("SELECT title, due_date FROM milestones WHERE id = ?1", [m], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!((t.as_str(), d.as_str()), ("B", "2026-12-20"));
        assert!(update_milestone(&c, m, "", None).is_err());
        assert!(update_milestone(&c, 999, "x", None).is_err());

        let mut e = edit("A", r"D:\hrm", &["a.ts"]);
        e.files[0].diff = Some("-x\n+y".into());
        let (eid, _) = log_event(&c, &e, true, 20, now).unwrap();
        let files = event_files(&c, eid).unwrap();
        assert_eq!(files[0].diff.as_deref(), Some("-x\n+y"));
        let (eid2, _) = log_event(&c, &e, false, 20, now).unwrap();
        assert_eq!(event_files(&c, eid2).unwrap()[0].diff, None, "tắt lưu diff thì không lưu");
    }

    #[test]
    fn commit_hash_validation() {
        let c = open_in_memory().unwrap();
        let (_, sid) = log_event(&c, &edit("A", r"D:\a", &[]), false, 20, Utc::now()).unwrap();
        assert!(mark_session_committed(&c, sid, "abc; DROP").is_err());
        mark_session_committed(&c, sid, " 7d4bcad ").unwrap();
        assert!(mark_session_committed(&c, 9999, "abc").is_err());
    }

    #[test]
    fn day_sessions_overlap_range_and_carry_events() {
        let c = open_in_memory().unwrap();
        let t0 = t("2026-12-10T09:00:00Z");
        log_event(&c, &edit("Claude Code", r"D:\a", &["x.ts"]), false, 20, t0).unwrap();
        log_event(&c, &edit("Claude Code", r"D:\a", &["y.ts"]), false, 20, t0 + Duration::minutes(10)).unwrap();
        let t1 = t("2026-12-11T09:00:00Z");
        log_event(&c, &edit("Kiro", r"D:\b", &["z.ts"]), false, 20, t1).unwrap();
        let later = t("2026-12-11T12:00:00Z");
        crate::ingest::sweep(&c, later, 20).unwrap();
        let th = running_threshold(later, 20);

        let day1 = day_sessions(&c, None, "2026-12-10T00:00:00.000Z", "2026-12-11T00:00:00.000Z", &th).unwrap();
        assert_eq!(day1.len(), 1);
        let s = &day1[0];
        assert_eq!((s.session.agent.as_str(), s.project_name.as_str(), s.running), ("Claude Code", "a", false));
        assert_eq!((s.session.event_count, s.session.file_count, s.session.events.len()), (2, 2, 2));
        assert_eq!(s.session.ended_at.as_deref(), Some("2026-12-10T09:10:00.000Z"), "sweep đóng phiên ở lần hoạt động cuối");

        let both = day_sessions(&c, None, "2026-12-10T00:00:00.000Z", "2026-12-12T00:00:00.000Z", &th).unwrap();
        assert_eq!(both.iter().map(|s| s.session.agent.as_str()).collect::<Vec<_>>(), ["Claude Code", "Kiro"], "cũ nhất trước");
        let kiro_project = both[1].session.project_id;
        let only_b = day_sessions(&c, Some(kiro_project), "2026-12-10T00:00:00.000Z", "2026-12-12T00:00:00.000Z", &th).unwrap();
        assert_eq!(only_b.len(), 1);
        assert!(day_sessions(&c, None, "2026-12-11T09:30:00.000Z", "2026-12-12T00:00:00.000Z", &th).unwrap().is_empty(),
            "phiên đã đóng trước khoảng thì không tính");

        // Phiên còn chạy: kéo dài tới hiện tại nên khoảng nào sau lúc bắt đầu cũng thấy.
        let now = t("2026-12-11T15:00:00Z");
        log_event(&c, &edit("Cursor", r"D:\a", &[]), false, 20, now - Duration::minutes(5)).unwrap();
        let live = day_sessions(&c, None, &iso(now - Duration::minutes(1)), &iso(now + Duration::minutes(1)), &running_threshold(now, 20)).unwrap();
        assert_eq!(live.len(), 1);
        assert!(live[0].running && live[0].session.ended_at.is_none());
    }

    #[test]
    fn activity_days_counts_by_local_day() {
        use chrono::Local;
        let c = open_in_memory().unwrap();
        let times = [t("2026-12-09T23:30:00Z"), t("2026-12-10T09:00:00Z"), t("2026-12-10T09:05:00Z"), t("2026-12-11T09:00:00Z")];
        for (i, at) in times.iter().enumerate() {
            let cwd = if i == 3 { r"D:\b" } else { r"D:\a" };
            log_event(&c, &edit("Claude Code", cwd, &[]), false, 20, *at).unwrap();
        }
        let local_day = |at: &DateTime<Utc>| at.with_timezone(&Local).format("%Y-%m-%d").to_string();
        let mut expected: BTreeMap<String, i64> = BTreeMap::new();
        for at in &times {
            *expected.entry(local_day(at)).or_default() += 1;
        }
        let got = activity_days(&c, None, "2026-12-01T00:00:00.000Z").unwrap();
        assert_eq!(got.iter().map(|d| (d.day.clone(), d.count)).collect::<BTreeMap<_, _>>(), expected);
        assert!(got.windows(2).all(|w| w[0].day < w[1].day), "tăng dần theo ngày");

        let b: i64 = c.query_row("SELECT id FROM projects WHERE slug = 'b'", [], |r| r.get(0)).unwrap();
        assert_eq!(activity_days(&c, Some(b), "2026-12-01T00:00:00.000Z").unwrap(), [DayCount { day: local_day(&times[3]), count: 1 }]);
        let from_last = activity_days(&c, None, &iso(times[3])).unwrap();
        assert_eq!(from_last.iter().map(|d| d.count).sum::<i64>(), 1, "chỉ tính từ `from`");
    }

    #[test]
    fn live_counts_split_running_and_waiting() {
        let c = open_in_memory().unwrap();
        let now = t("2026-12-11T10:00:00Z");
        log_event(&c, &edit("Claude Code", r"D:\a", &[]), false, 20, now - Duration::minutes(1)).unwrap();
        log_event(&c, &edit("Kiro", r"D:\b", &[]), false, 20, now - Duration::minutes(WAITING_MINUTES + 2)).unwrap();
        log_event(&c, &edit("Cursor", r"D:\c", &[]), false, 20, now - Duration::minutes(40)).unwrap();
        crate::ingest::sweep(&c, now, 20).unwrap();
        assert_eq!(live_counts(&c, now, &running_threshold(now, 20)).unwrap(), (2, 1));
        assert_eq!(live_counts(&c, now + Duration::hours(1), &running_threshold(now + Duration::hours(1), 20)).unwrap(), (0, 0));
    }
}
