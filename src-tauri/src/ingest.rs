//! Ghi dữ liệu từ agent: nhận dự án, gom phiên, ghi thao tác (SPEC §4.2, §4.3).
//!
//! Mọi hàm nhận `now` từ bên ngoài để test được và để seed có thể "phát lại" quá khứ.
//! Máy chủ HTTP (P3) gọi thẳng các hàm này.

use chrono::{DateTime, Duration, NaiveDate, Utc};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;

use crate::error::{Error, Result, invalid};
use crate::model::KINDS;
use crate::settings::MAX_DIFF_BYTES;
use crate::util::{dir_name, iso, norm_path, relativize, slugify};

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct StartInput {
    pub project: Option<String>,
    pub cwd: Option<String>,
    pub agent: String,
    pub model: Option<String>,
    pub branch: Option<String>,
    pub goal: Option<String>,
    pub external_id: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct FileInput {
    pub path: String,
    pub added: i64,
    pub removed: i64,
    pub diff: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct EventInput {
    pub session_id: Option<i64>,
    pub external_id: Option<String>,
    pub project: Option<String>,
    pub cwd: Option<String>,
    pub agent: String,
    pub kind: String,
    pub title: String,
    pub detail: Option<String>,
    pub files: Vec<FileInput>,
    pub source: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct EndInput {
    pub session_id: Option<i64>,
    pub external_id: Option<String>,
    pub agent: Option<String>,
    pub summary: Option<String>,
    pub commit_hash: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProjectRef {
    pub id: i64,
    pub slug: String,
    pub path: Option<String>,
}

/// Giao dịch chỉ mở khi chưa nằm trong một giao dịch khác (seed gọi các hàm này
/// bên trong một giao dịch lớn); khi lồng thì `commit` không làm gì.
enum Tx<'a> {
    Own(rusqlite::Transaction<'a>),
    Nested(&'a Connection),
}

impl<'a> Tx<'a> {
    fn begin(conn: &'a Connection) -> Result<Self> {
        Ok(if conn.is_autocommit() { Tx::Own(conn.unchecked_transaction()?) } else { Tx::Nested(conn) })
    }

    fn commit(self) -> Result<()> {
        if let Tx::Own(t) = self {
            t.commit()?;
        }
        Ok(())
    }
}

impl std::ops::Deref for Tx<'_> {
    type Target = Connection;
    fn deref(&self) -> &Connection {
        match self {
            Tx::Own(t) => t,
            Tx::Nested(c) => c,
        }
    }
}

fn clean(s: &Option<String>) -> Option<String> {
    s.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

fn agent_name(a: &str) -> String {
    let a = a.trim();
    if a.is_empty() { "Agent".into() } else { a.to_string() }
}

// ---------------- Dự án ----------------

fn unique_slug(conn: &Connection, base: &str) -> Result<String> {
    let mut slug = base.to_string();
    let mut i = 2;
    while conn.query_row("SELECT EXISTS(SELECT 1 FROM projects WHERE slug = ?1)", [&slug], |r| r.get::<_, bool>(0))? {
        slug = format!("{base}-{i}");
        i += 1;
    }
    Ok(slug)
}

/// Ngày dạng YYYY-MM-DD (trống → None).
pub fn check_date(d: Option<&str>) -> Result<Option<&str>> {
    match d.map(str::trim).filter(|d| !d.is_empty()) {
        Some(d) => {
            NaiveDate::parse_from_str(d, "%Y-%m-%d").map_err(|_| invalid(format!("Ngày không hợp lệ (cần YYYY-MM-DD): {d}")))?;
            Ok(Some(d))
        }
        None => Ok(None),
    }
}

/// Đường dẫn đã bỏ khoảng trắng và dấu phân cách cuối (giữ nguyên "D:\").
pub fn clean_path(p: Option<&str>) -> Option<String> {
    let p = p.map(str::trim).filter(|p| !p.is_empty())?;
    let t = p.trim_end_matches(['\\', '/']);
    Some(if t.is_empty() || t.ends_with(':') { p.to_string() } else { t.to_string() })
}

/// Hai dự án cùng một thư mục thì không biết thao tác của agent thuộc dự án nào → chặn.
pub fn ensure_path_free(conn: &Connection, path: Option<&str>, except_id: Option<i64>) -> Result<()> {
    let Some(path) = path else { return Ok(()) };
    let target = norm_path(path);
    let mut stmt = conn.prepare("SELECT id, name, path FROM projects WHERE path IS NOT NULL")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))?;
    for row in rows {
        let (id, name, p) = row?;
        if Some(id) != except_id && norm_path(&p) == target {
            return Err(invalid(format!("Thư mục này đã thuộc dự án “{name}”")));
        }
    }
    Ok(())
}

/// Tạo dự án; slug sinh từ tên, thêm hậu tố nếu trùng.
pub fn create_project(
    conn: &Connection,
    name: &str,
    path: Option<&str>,
    deadline: Option<&str>,
    description: Option<&str>,
    now: DateTime<Utc>,
) -> Result<ProjectRef> {
    let name = name.trim();
    if name.is_empty() {
        return Err(invalid("Tên dự án không được trống"));
    }
    let deadline = check_date(deadline)?;
    let path = clean_path(path);
    ensure_path_free(conn, path.as_deref(), None)?;
    let path = path.as_deref();
    let slug = unique_slug(conn, &slugify(name))?;
    let ts = iso(now);
    conn.execute(
        "INSERT INTO projects(slug, name, path, description, deadline, status, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 'active', ?6, ?6)",
        params![slug, name, path, description.map(str::trim).filter(|d| !d.is_empty()), deadline, ts],
    )?;
    Ok(ProjectRef { id: conn.last_insert_rowid(), slug, path: path.map(str::to_string) })
}

/// Dự án khớp thư mục `cwd` (tiền tố dài nhất), nếu có.
pub fn project_by_cwd(conn: &Connection, cwd: &str) -> Result<Option<ProjectRef>> {
    let target = norm_path(cwd);
    if target.is_empty() {
        return Ok(None);
    }
    let mut stmt = conn.prepare("SELECT id, slug, path FROM projects WHERE path IS NOT NULL AND path <> ''")?;
    let rows = stmt.query_map([], |r| Ok(ProjectRef { id: r.get(0)?, slug: r.get(1)?, path: r.get(2)? }))?;
    let mut best: Option<(usize, ProjectRef)> = None;
    for p in rows {
        let p = p?;
        let root = norm_path(p.path.as_deref().unwrap_or(""));
        if target == root || target.starts_with(&(root.clone() + "/")) {
            if best.as_ref().is_none_or(|(len, _)| root.len() > *len) {
                best = Some((root.len(), p));
            }
        }
    }
    Ok(best.map(|(_, p)| p))
}

/// Quy tắc nhận dự án (SPEC §4.2): slug → thư mục → tự tạo.
pub fn resolve_project(conn: &Connection, slug: Option<&str>, cwd: Option<&str>, now: DateTime<Utc>) -> Result<ProjectRef> {
    let slug = slug.map(str::trim).filter(|s| !s.is_empty());
    let cwd = cwd.map(str::trim).filter(|s| !s.is_empty());
    if let Some(slug) = slug {
        let found = conn
            .query_row("SELECT id, slug, path FROM projects WHERE slug = ?1", [slug], |r| {
                Ok(ProjectRef { id: r.get(0)?, slug: r.get(1)?, path: r.get(2)? })
            })
            .optional()?;
        if let Some(p) = found {
            return Ok(p);
        }
        // Slug chưa có: tạo dự án mang đúng slug đó để cấu hình của agent dùng được ngay.
        let wanted = slugify(slug);
        let ts = iso(now);
        let final_slug = unique_slug(conn, &wanted)?;
        conn.execute(
            "INSERT INTO projects(slug, name, path, status, created_at, updated_at) VALUES (?1, ?2, ?3, 'active', ?4, ?4)",
            params![final_slug, slug, cwd, ts],
        )?;
        return Ok(ProjectRef { id: conn.last_insert_rowid(), slug: final_slug, path: cwd.map(str::to_string) });
    }
    if let Some(cwd) = cwd {
        if let Some(p) = project_by_cwd(conn, cwd)? {
            return Ok(p);
        }
        let name = dir_name(cwd);
        let name = if name.is_empty() { "Dự án chưa đặt tên".to_string() } else { name };
        return create_project(conn, &name, Some(cwd), None, None, now);
    }
    Err(invalid("Cần ATL_PROJECT (mã dự án) hoặc thư mục làm việc để biết thao tác thuộc dự án nào"))
}

fn project_ref(conn: &Connection, id: i64) -> Result<ProjectRef> {
    conn.query_row("SELECT id, slug, path FROM projects WHERE id = ?1", [id], |r| {
        Ok(ProjectRef { id: r.get(0)?, slug: r.get(1)?, path: r.get(2)? })
    })
    .optional()?
    .ok_or_else(|| Error::NotFound(format!("dự án #{id}")))
}

// ---------------- Phiên ----------------

/// Đóng các phiên đang mở mà agent im lặng quá `idle_minutes` (ended_at = lần hoạt động cuối).
pub fn sweep(conn: &Connection, now: DateTime<Utc>, idle_minutes: i64) -> Result<usize> {
    let threshold = iso(now - Duration::minutes(idle_minutes));
    Ok(conn.execute(
        "UPDATE sessions SET ended_at = last_activity_at WHERE ended_at IS NULL AND last_activity_at < ?1",
        [threshold],
    )?)
}

fn insert_session(
    conn: &Connection,
    project_id: i64,
    agent: &str,
    model: Option<String>,
    branch: Option<String>,
    goal: Option<String>,
    external_id: Option<String>,
    now: DateTime<Utc>,
) -> Result<i64> {
    let ts = iso(now);
    conn.execute(
        "INSERT INTO sessions(project_id, agent, model, branch, goal, external_id, started_at, last_activity_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
        params![project_id, agent, model, branch, goal, external_id, ts],
    )?;
    Ok(conn.last_insert_rowid())
}

fn session_by_external(conn: &Connection, agent: &str, external_id: &str) -> Result<Option<(i64, i64)>> {
    Ok(conn
        .query_row(
            "SELECT id, project_id FROM sessions WHERE agent = ?1 AND external_id = ?2",
            params![agent, external_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

/// Phiên để ghi thao tác khi agent không nói rõ phiên nào (SPEC §4.3).
fn find_or_open_session(
    conn: &Connection,
    project_id: i64,
    agent: &str,
    external_id: Option<String>,
    now: DateTime<Utc>,
    idle_minutes: i64,
) -> Result<i64> {
    let threshold = iso(now - Duration::minutes(idle_minutes));
    if let Some(ext) = &external_id {
        if let Some((id, _)) = session_by_external(conn, agent, ext)? {
            let (ended, last): (Option<String>, String) = conn.query_row(
                "SELECT ended_at, last_activity_at FROM sessions WHERE id = ?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            if ended.is_some() || last < threshold {
                // Phiên cũ của hội thoại đã nghỉ, trong khi agent đã mở việc mới bằng MCP
                // (không có external_id, vd Codex chỉ biết mã hội thoại ở hook) → mã hội thoại
                // chuyển sang phiên MCP đang chạy, để thao tác nằm đúng dưới việc hiện tại.
                let current: Option<i64> = conn
                    .query_row(
                        "SELECT id FROM sessions
                         WHERE project_id = ?1 AND agent = ?2 AND ended_at IS NULL AND external_id IS NULL
                           AND last_activity_at >= ?3 AND id <> ?4
                         ORDER BY last_activity_at DESC LIMIT 1",
                        params![project_id, agent, threshold, id],
                        |r| r.get(0),
                    )
                    .optional()?;
                if let Some(current) = current {
                    conn.execute(
                        "UPDATE sessions SET external_id = NULL, ended_at = COALESCE(ended_at, last_activity_at) WHERE id = ?1",
                        [id],
                    )?;
                    conn.execute("UPDATE sessions SET external_id = ?2 WHERE id = ?1", params![current, ext])?;
                    return Ok(current);
                }
            }
            // Cùng một phiên của agent (vd session_id của Claude Code) → gom về đó, mở lại nếu đã đóng.
            conn.execute("UPDATE sessions SET ended_at = NULL WHERE id = ?1", [id])?;
            return Ok(id);
        }
    }
    // Phiên đang mở gần nhất của cùng agent trên dự án này, bất kể có external_id hay không:
    // agent vừa dùng MCP (không có external_id) vừa có hook (có external_id) vẫn ghi vào một phiên.
    let open: Option<(i64, String, Option<String>)> = conn
        .query_row(
            "SELECT id, last_activity_at, external_id FROM sessions
             WHERE project_id = ?1 AND agent = ?2 AND ended_at IS NULL
             ORDER BY last_activity_at DESC LIMIT 1",
            params![project_id, agent],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    if let Some((id, last, open_ext)) = open {
        if last < threshold {
            conn.execute("UPDATE sessions SET ended_at = last_activity_at WHERE id = ?1", [id])?;
        } else if external_id.is_none() || open_ext.is_none() {
            if open_ext.is_none() && external_id.is_some() {
                // Phiên mở bằng MCP nhận luôn mã phiên của agent từ hook.
                conn.execute("UPDATE sessions SET external_id = ?2 WHERE id = ?1", params![id, external_id])?;
            }
            return Ok(id);
        }
        // Còn lại: phiên đang mở thuộc một cuộc hội thoại khác của cùng agent (hai cửa sổ song song) → để yên.
    }
    insert_session(conn, project_id, agent, None, None, None, external_id, now)
}

/// `start_session`: mở phiên mới (đóng phiên đang mở của cùng agent + dự án).
/// Có `external_id` đã biết thì dùng lại phiên đó (giữ mục tiêu cũ nếu đã có).
/// Không có `external_id` (gọi từ MCP) thì phiên mới kế thừa `external_id` của phiên vừa đóng,
/// để thao tác hook gửi sau đó rơi vào đúng phiên mới.
pub fn start_session(conn: &Connection, input: &StartInput, idle_minutes: i64, now: DateTime<Utc>) -> Result<(i64, String)> {
    let agent = agent_name(&input.agent);
    let ext = clean(&input.external_id);
    let tx = Tx::begin(conn)?;
    if let Some(ext) = &ext {
        if let Some((id, project_id)) = session_by_external(&tx, &agent, ext)? {
            tx.execute(
                "UPDATE sessions SET ended_at = NULL, last_activity_at = MAX(last_activity_at, ?2),
                   goal = COALESCE(goal, ?3), model = COALESCE(?4, model), branch = COALESCE(?5, branch)
                 WHERE id = ?1",
                params![id, iso(now), clean(&input.goal), clean(&input.model), clean(&input.branch)],
            )?;
            let slug = project_ref(&tx, project_id)?.slug;
            tx.commit()?;
            return Ok((id, slug));
        }
    }
    let project = resolve_project(&tx, input.project.as_deref(), input.cwd.as_deref(), now)?;
    let carried: Option<String> = if ext.is_none() {
        tx.query_row(
            "SELECT external_id FROM sessions
             WHERE project_id = ?1 AND agent = ?2 AND ended_at IS NULL AND external_id IS NOT NULL
               AND last_activity_at >= ?3
             ORDER BY last_activity_at DESC LIMIT 1",
            params![project.id, agent, iso(now - Duration::minutes(idle_minutes))],
            |r| r.get(0),
        )
        .optional()?
    } else {
        None
    };
    if let Some(c) = &carried {
        tx.execute("UPDATE sessions SET external_id = NULL WHERE agent = ?1 AND external_id = ?2", params![agent, c])?;
    }
    tx.execute(
        "UPDATE sessions SET ended_at = last_activity_at
         WHERE project_id = ?1 AND agent = ?2 AND ended_at IS NULL",
        params![project.id, agent],
    )?;
    let id = insert_session(
        &tx,
        project.id,
        &agent,
        clean(&input.model),
        clean(&input.branch),
        clean(&input.goal),
        ext.or(carried),
        now,
    )?;
    tx.commit()?;
    Ok((id, project.slug))
}

/// `log_event`: ghi một thao tác. Trả về (event_id, session_id).
pub fn log_event(
    conn: &Connection,
    input: &EventInput,
    store_diff: bool,
    idle_minutes: i64,
    now: DateTime<Utc>,
) -> Result<(i64, i64)> {
    let kind = input.kind.trim();
    if !KINDS.contains(&kind) {
        return Err(invalid(format!("Loại thao tác không hợp lệ: {kind} (cần một trong {})", KINDS.join(", "))));
    }
    let title = input.title.trim();
    if title.is_empty() {
        return Err(invalid("Thiếu tiêu đề thao tác"));
    }
    let source = input.source.as_deref().unwrap_or("mcp");
    if !["mcp", "hook", "manual"].contains(&source) {
        return Err(invalid(format!("Nguồn không hợp lệ: {source}")));
    }
    let agent = agent_name(&input.agent);
    let tx = Tx::begin(conn)?;

    let (session_id, project) = match input.session_id {
        Some(id) => {
            let project_id: i64 = tx
                .query_row("SELECT project_id FROM sessions WHERE id = ?1", [id], |r| r.get(0))
                .optional()?
                .ok_or_else(|| Error::NotFound(format!("phiên #{id}")))?;
            // Agent vẫn ghi vào phiên đã bị tự đóng vì im lặng lâu → mở lại.
            tx.execute("UPDATE sessions SET ended_at = NULL WHERE id = ?1 AND ended_at IS NOT NULL", [id])?;
            (id, project_ref(&tx, project_id)?)
        }
        None => {
            let ext = clean(&input.external_id);
            let known = match &ext {
                Some(e) => session_by_external(&tx, &agent, e)?,
                None => None,
            };
            let project = match known {
                Some((_, pid)) => project_ref(&tx, pid)?,
                None => resolve_project(&tx, input.project.as_deref(), input.cwd.as_deref(), now)?,
            };
            let sid = find_or_open_session(&tx, project.id, &agent, ext, now, idle_minutes)?;
            (sid, project)
        }
    };

    let ts = iso(now);
    tx.execute(
        "INSERT INTO events(session_id, project_id, ts, kind, title, detail, source) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![session_id, project.id, ts, kind, title, clean(&input.detail), source],
    )?;
    let event_id = tx.last_insert_rowid();
    for f in &input.files {
        if f.path.trim().is_empty() {
            continue;
        }
        let diff = if store_diff {
            f.diff.as_ref().map(|d| truncate_utf8(d, MAX_DIFF_BYTES))
        } else {
            None
        };
        tx.execute(
            "INSERT INTO event_files(event_id, path, added, removed, diff) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                event_id,
                relativize(&f.path, project.path.as_deref()),
                f.added.max(0),
                f.removed.max(0),
                diff
            ],
        )?;
    }
    tx.execute("UPDATE sessions SET last_activity_at = ?2 WHERE id = ?1", params![session_id, ts])?;
    tx.commit()?;
    Ok((event_id, session_id))
}

/// `end_session`: kết thúc phiên, ghi tóm tắt và mã commit (nếu có).
pub fn end_session(conn: &Connection, input: &EndInput, now: DateTime<Utc>) -> Result<i64> {
    let id = match (input.session_id, clean(&input.external_id)) {
        (Some(id), _) => id,
        (None, Some(ext)) => {
            let agent = agent_name(input.agent.as_deref().unwrap_or(""));
            session_by_external(conn, &agent, &ext)?
                .map(|(id, _)| id)
                .ok_or_else(|| Error::NotFound(format!("phiên {ext} của {agent}")))?
        }
        (None, None) => return Err(invalid("Cần session_id hoặc external_id")),
    };
    let n = conn.execute(
        "UPDATE sessions SET ended_at = ?2, last_activity_at = MAX(last_activity_at, ?2),
           summary = COALESCE(?3, summary), commit_hash = COALESCE(?4, commit_hash),
           suggested_commit = CASE WHEN ?4 IS NULL THEN suggested_commit ELSE NULL END
         WHERE id = ?1",
        params![id, iso(now), clean(&input.summary), clean(&input.commit_hash)],
    )?;
    if n == 0 {
        return Err(Error::NotFound(format!("phiên #{id}")));
    }
    Ok(id)
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct MilestoneInput {
    pub project: Option<String>,
    pub cwd: Option<String>,
    pub title: String,
    pub due_date: Option<String>,
    pub done: Option<bool>,
}

/// `add_milestone` của agent: mốc cùng tên (không phân biệt hoa thường) trong dự án thì cập nhật,
/// chưa có thì tạo. Nhờ vậy agent gọi lại với `done: true` để đánh dấu xong mà không sinh mốc trùng.
/// Trả về (milestone_id, project_id).
pub fn upsert_milestone(conn: &Connection, input: &MilestoneInput, now: DateTime<Utc>) -> Result<(i64, i64)> {
    let title = input.title.trim();
    if title.is_empty() {
        return Err(invalid("Thiếu tên mốc"));
    }
    let due = clean(&input.due_date);
    if let Some(d) = &due {
        NaiveDate::parse_from_str(d, "%Y-%m-%d").map_err(|_| invalid(format!("Ngày không hợp lệ (cần YYYY-MM-DD): {d}")))?;
    }
    let tx = Tx::begin(conn)?;
    let project = resolve_project(&tx, input.project.as_deref(), input.cwd.as_deref(), now)?;
    let existing: Option<(i64, bool)> = tx
        .query_row(
            "SELECT id, done FROM milestones WHERE project_id = ?1 AND lower(title) = lower(?2)
             AND deletion_token IS NULL ORDER BY id LIMIT 1",
            params![project.id, title],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let ts = iso(now);
    let id = match existing {
        Some((id, was_done)) => {
            let done = input.done.unwrap_or(was_done);
            tx.execute(
                "UPDATE milestones SET due_date = COALESCE(?2, due_date), done = ?3,
                   done_at = CASE WHEN ?3 = 0 THEN NULL WHEN done = 1 THEN done_at ELSE ?4 END
                 WHERE id = ?1",
                params![id, due, done, ts],
            )?;
            id
        }
        None => {
            let done = input.done.unwrap_or(false);
            tx.execute(
                "INSERT INTO milestones(project_id, title, due_date, done, done_at, sort)
                 VALUES (?1, ?2, ?3, ?4, ?5, (SELECT COALESCE(MAX(sort), 0) + 1 FROM milestones WHERE project_id = ?1))",
                params![project.id, title, due, done, done.then_some(&ts)],
            )?;
            tx.last_insert_rowid()
        }
    };
    tx.commit()?;
    Ok((id, project.id))
}

fn truncate_utf8(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n… (đã cắt, quá {} KB)", &s[..end], max / 1024)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::open_in_memory;
    use crate::util::parse_ts;

    fn t(s: &str) -> DateTime<Utc> {
        parse_ts(s).unwrap()
    }

    fn ev(agent: &str, cwd: &str, title: &str) -> EventInput {
        EventInput {
            agent: agent.into(),
            cwd: Some(cwd.into()),
            kind: "edit".into(),
            title: title.into(),
            ..Default::default()
        }
    }

    fn count(conn: &Connection, sql: &str) -> i64 {
        conn.query_row(sql, [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn auto_creates_project_from_cwd_then_matches_subfolder() {
        let c = open_in_memory().unwrap();
        let now = t("2026-12-11T08:00:00Z");
        let p = resolve_project(&c, None, Some(r"D:\code\Shop-Admin\"), now).unwrap();
        assert_eq!(p.slug, "shop-admin");
        let again = resolve_project(&c, None, Some(r"d:/code/shop-admin/src/pages"), now).unwrap();
        assert_eq!(again.id, p.id);
        let other = resolve_project(&c, None, Some(r"D:\code\shop-admin-v2"), now).unwrap();
        assert_ne!(other.id, p.id, "chỉ khớp theo ranh giới thư mục");
    }

    #[test]
    fn longest_prefix_wins_and_slug_has_priority() {
        let c = open_in_memory().unwrap();
        let now = t("2026-12-11T08:00:00Z");
        let mono = create_project(&c, "Mono", Some(r"D:\mono"), None, None, now).unwrap();
        let api = create_project(&c, "API", Some(r"D:\mono\services\api"), None, None, now).unwrap();
        assert_eq!(resolve_project(&c, None, Some(r"D:\mono\services\api\src"), now).unwrap().id, api.id);
        assert_eq!(resolve_project(&c, None, Some(r"D:\mono\web"), now).unwrap().id, mono.id);
        assert_eq!(resolve_project(&c, Some("mono"), Some(r"D:\mono\services\api"), now).unwrap().id, mono.id);
        assert!(resolve_project(&c, None, None, now).is_err());
    }

    #[test]
    fn groups_events_into_sessions_by_idle_gap() {
        let c = open_in_memory().unwrap();
        let cwd = r"D:\code\hrm";
        let (_, s1) = log_event(&c, &ev("Claude Code", cwd, "a"), false, 20, t("2026-12-11T08:00:00Z")).unwrap();
        let (_, s1b) = log_event(&c, &ev("Claude Code", cwd, "b"), false, 20, t("2026-12-11T08:19:00Z")).unwrap();
        assert_eq!(s1, s1b, "cách 19 phút vẫn cùng phiên");
        let (_, s2) = log_event(&c, &ev("Claude Code", cwd, "c"), false, 20, t("2026-12-11T08:40:00Z")).unwrap();
        assert_ne!(s1, s2, "cách 21 phút là phiên mới");
        let ended: Option<String> =
            c.query_row("SELECT ended_at FROM sessions WHERE id = ?1", [s1], |r| r.get(0)).unwrap();
        assert_eq!(ended.as_deref(), Some("2026-12-11T08:19:00.000Z"), "phiên cũ đóng tại lần hoạt động cuối");
        let (_, s3) = log_event(&c, &ev("Cursor", cwd, "d"), false, 20, t("2026-12-11T08:41:00Z")).unwrap();
        assert_ne!(s2, s3, "agent khác có phiên riêng");
    }

    #[test]
    fn external_id_keeps_one_session_even_after_long_gap() {
        let c = open_in_memory().unwrap();
        let mut e = ev("Claude Code", r"D:\code\hrm", "a");
        e.external_id = Some("cc-123".into());
        let (_, s1) = log_event(&c, &e, false, 20, t("2026-12-11T08:00:00Z")).unwrap();
        sweep(&c, t("2026-12-11T10:00:00Z"), 20).unwrap();
        let (_, s2) = log_event(&c, &e, false, 20, t("2026-12-11T10:00:00Z")).unwrap();
        assert_eq!(s1, s2);
        let open = count(&c, "SELECT COUNT(*) FROM sessions WHERE ended_at IS NULL");
        assert_eq!(open, 1, "phiên được mở lại");
    }

    #[test]
    fn start_log_end_flow_relativizes_files_and_respects_store_diff() {
        let c = open_in_memory().unwrap();
        let now = t("2026-12-11T08:00:00Z");
        let (sid, slug) = start_session(
            &c,
            &StartInput { agent: "Claude Code".into(), cwd: Some(r"D:\code\hrm".into()), goal: Some("Ký HMAC".into()), ..Default::default() },
            20,
            now,
        )
        .unwrap();
        assert_eq!(slug, "hrm");
        let mut e = ev("Claude Code", r"D:\code\hrm", "Ký payload");
        e.session_id = Some(sid);
        e.kind = "feature".into();
        e.files = vec![FileInput { path: r"D:\code\hrm\src\sign.ts".into(), added: 12, removed: -3, diff: Some("+x".into()) }];
        log_event(&c, &e, false, 20, now + Duration::minutes(5)).unwrap();
        let (path, removed, diff): (String, i64, Option<String>) = c
            .query_row("SELECT path, removed, diff FROM event_files", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap();
        assert_eq!((path.as_str(), removed, diff), ("src/sign.ts", 0, None));

        end_session(&c, &EndInput { session_id: Some(sid), commit_hash: Some(" abc1234 ".into()), ..Default::default() }, now + Duration::minutes(9)).unwrap();
        let (ended, hash): (String, String) =
            c.query_row("SELECT ended_at, commit_hash FROM sessions WHERE id = ?1", [sid], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!((ended.as_str(), hash.as_str()), ("2026-12-11T08:09:00.000Z", "abc1234"));
    }

    #[test]
    fn start_session_closes_previous_open_session_of_same_agent() {
        let c = open_in_memory().unwrap();
        let input = StartInput { agent: "Cursor".into(), project: Some("shop".into()), ..Default::default() };
        let (a, _) = start_session(&c, &input, 20, t("2026-12-11T08:00:00Z")).unwrap();
        let (b, _) = start_session(&c, &input, 20, t("2026-12-11T08:05:00Z")).unwrap();
        assert_ne!(a, b);
        assert_eq!(count(&c, "SELECT COUNT(*) FROM sessions WHERE ended_at IS NULL"), 1);
    }

    #[test]
    fn rejects_bad_kind_and_empty_title() {
        let c = open_in_memory().unwrap();
        let now = t("2026-12-11T08:00:00Z");
        let mut e = ev("A", r"D:\x", "ok");
        e.kind = "deploy".into();
        assert!(log_event(&c, &e, false, 20, now).is_err());
        let e2 = ev("A", r"D:\x", "  ");
        assert!(log_event(&c, &e2, false, 20, now).is_err());
        assert_eq!(count(&c, "SELECT COUNT(*) FROM events"), 0);
    }

    #[test]
    fn mcp_and_hook_of_same_agent_share_one_session() {
        let c = open_in_memory().unwrap();
        let cwd = r"D:\code\hrm";
        let at = |m: i64| t("2026-12-11T08:00:00Z") + Duration::minutes(m);
        let hook = |title: &str| {
            let mut e = ev("Claude Code", cwd, title);
            e.external_id = Some("cc-1".into());
            e.source = Some("hook".into());
            e
        };
        // MCP mở phiên trước, hook ghi sau → hook nhận phiên của MCP.
        let mcp = StartInput { agent: "Claude Code".into(), cwd: Some(cwd.into()), goal: Some("Việc A".into()), ..Default::default() };
        let (a, _) = start_session(&c, &mcp, 20, at(0)).unwrap();
        let (_, s) = log_event(&c, &hook("sửa 1"), false, 20, at(1)).unwrap();
        assert_eq!(s, a);
        // MCP mở việc mới trong cùng hội thoại → hook chuyển theo phiên mới.
        let mcp_b = StartInput { goal: Some("Việc B".into()), ..mcp.clone() };
        let (b, _) = start_session(&c, &mcp_b, 20, at(5)).unwrap();
        assert_ne!(a, b);
        let (_, s) = log_event(&c, &hook("sửa 2"), false, 20, at(6)).unwrap();
        assert_eq!(s, b);
        // Prompt mới (UserPromptSubmit) không ghi đè mục tiêu MCP đã đặt.
        let prompt = StartInput { agent: "Claude Code".into(), cwd: Some(cwd.into()), goal: Some("prompt".into()), external_id: Some("cc-1".into()), ..Default::default() };
        start_session(&c, &prompt, 20, at(7)).unwrap();
        let goal: String = c.query_row("SELECT goal FROM sessions WHERE id = ?1", [b], |r| r.get(0)).unwrap();
        assert_eq!(goal, "Việc B");
        // Một cửa sổ Claude Code khác (external_id khác) trên cùng dự án có phiên riêng.
        let mut other = hook("cửa sổ 2");
        other.external_id = Some("cc-2".into());
        let (_, s2) = log_event(&c, &other, false, 20, at(8)).unwrap();
        assert_ne!(s2, b);
        let (_, s) = log_event(&c, &hook("sửa 3"), false, 20, at(9)).unwrap();
        assert_eq!(s, b, "cửa sổ 1 vẫn về phiên của nó");
    }

    #[test]
    fn hook_of_idle_conversation_moves_into_current_mcp_session() {
        // Tái hiện Codex: hook diff mang mã hội thoại, còn MCP mở việc mới không có mã đó.
        let c = open_in_memory().unwrap();
        let cwd = r"D:\code\hrm";
        let at = |m: i64| t("2026-12-11T04:00:00Z") + Duration::minutes(m);
        let hook = |title: &str| {
            let mut e = ev("Codex", cwd, title);
            e.external_id = Some("codex:chat-1:hrm".into());
            e.source = Some("hook".into());
            e
        };
        let (_, old) = log_event(&c, &hook("sửa trước"), false, 20, at(0)).unwrap();
        sweep(&c, at(60), 20).unwrap();

        let mcp = |goal: &str| StartInput { agent: "Codex".into(), cwd: Some(cwd.into()), goal: Some(goal.into()), ..Default::default() };
        let (a, _) = start_session(&c, &mcp("Việc A"), 20, at(120)).unwrap();
        let (_, s) = log_event(&c, &hook("sửa trong A"), false, 20, at(121)).unwrap();
        assert_eq!(s, a, "thao tác hook nằm dưới việc MCP đang chạy");
        end_session(&c, &EndInput { session_id: Some(a), ..Default::default() }, at(125)).unwrap();

        // Việc mới bắt đầu sau khi phiên trước đã đóng → mã hội thoại đi tiếp sang phiên mới.
        let (b, _) = start_session(&c, &mcp("Việc B"), 20, at(170)).unwrap();
        let (_, s) = log_event(&c, &hook("sửa trong B"), false, 20, at(171)).unwrap();
        assert_eq!(s, b);
        let per = |id: i64| count(&c, &format!("SELECT COUNT(*) FROM events WHERE session_id = {id}"));
        assert_eq!((per(old), per(a), per(b)), (1, 1, 1), "phiên cũ giữ nguyên thao tác của nó");
        assert_eq!(count(&c, "SELECT COUNT(*) FROM sessions WHERE external_id = 'codex:chat-1:hrm'"), 1);
        assert_eq!(count(&c, &format!("SELECT COUNT(*) FROM sessions WHERE ended_at IS NULL AND id <> {b}")), 0);

        // Không có việc MCP nào đang chạy → vẫn mở lại phiên của hội thoại như trước.
        end_session(&c, &EndInput { session_id: Some(b), ..Default::default() }, at(175)).unwrap();
        let (_, s) = log_event(&c, &hook("sửa lẻ"), false, 20, at(300)).unwrap();
        assert_eq!(s, b);
    }

    #[test]
    fn milestone_upsert_by_title() {
        let c = open_in_memory().unwrap();
        let now = t("2026-12-11T08:00:00Z");
        let input = MilestoneInput { project: Some("hrm".into()), title: "Ký HMAC".into(), due_date: Some("2026-12-13".into()), ..Default::default() };
        let (a, _) = upsert_milestone(&c, &input, now).unwrap();
        let done = MilestoneInput { project: Some("hrm".into()), title: "ký hmac".into(), done: Some(true), ..Default::default() };
        let (b, _) = upsert_milestone(&c, &done, now + Duration::hours(1)).unwrap();
        assert_eq!(a, b, "cùng tên thì cập nhật, không tạo mốc trùng");
        let (due, is_done, done_at): (String, bool, String) = c
            .query_row("SELECT due_date, done, done_at FROM milestones WHERE id = ?1", [a], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap();
        assert_eq!((due.as_str(), is_done, done_at.as_str()), ("2026-12-13", true, "2026-12-11T09:00:00.000Z"));
        let bad = MilestoneInput { project: Some("hrm".into()), title: "X".into(), due_date: Some("13/12".into()), ..Default::default() };
        assert!(upsert_milestone(&c, &bad, now).is_err());
    }

    #[test]
    fn diff_is_truncated_on_char_boundary() {
        let s = "ă".repeat(40_000); // 80 000 byte
        let out = truncate_utf8(&s, MAX_DIFF_BYTES);
        assert!(out.len() < 80_000 && out.contains("đã cắt"));
    }
}
