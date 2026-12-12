//! Máy chủ HTTP nhận dữ liệu từ agent (SPEC §4.1). Chỉ nghe trên 127.0.0.1.
//!
//! Bảo vệ:
//! - Bearer token bắt buộc ở mọi đường dẫn (so sánh thời gian hằng).
//! - Header `Host` phải là địa chỉ loopback, chặn DNS rebinding từ trang web lạ.
//! - Request có header `Origin` (tức là từ trình duyệt) bị từ chối; agent/Node không gửi header này.

use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;

use axum::extract::rejection::JsonRejection;
use axum::extract::{DefaultBodyLimit, FromRequest, Query, Request, State};
use axum::http::{StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::Utc;
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::oneshot;

use crate::db::Db;
use crate::error::Error;
use crate::ingest::{self, EndInput, EventInput, MilestoneInput, StartInput};
use crate::{queries, settings};

/// Một request tối đa 4 MB (diff mỗi file đã bị cắt ở 64 KB khi lưu).
const BODY_LIMIT: usize = 4 * 1024 * 1024;

/// Dữ liệu dùng chung của máy chủ. `notify` báo giao diện tải lại (`timeline:changed`).
pub struct Ctx {
    pub db: Arc<Db>,
    pub notify: Box<dyn Fn(Option<i64>) + Send + Sync>,
}

type Shared = Arc<Ctx>;

// ---------------- Lỗi ----------------

pub struct ApiError(StatusCode, String);

impl ApiError {
    fn new(status: StatusCode, msg: impl Into<String>) -> Self {
        Self(status, msg.into())
    }
}

impl From<Error> for ApiError {
    fn from(e: Error) -> Self {
        let status = match e {
            Error::Invalid(_) => StatusCode::BAD_REQUEST,
            Error::NotFound(_) => StatusCode::NOT_FOUND,
            Error::Sql(_) => StatusCode::INTERNAL_SERVER_ERROR,
        };
        Self(status, e.to_string())
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "ok": false, "error": self.1 }))).into_response()
    }
}

type ApiResult = Result<Json<Value>, ApiError>;

/// `Json<T>` nhưng lỗi đọc body trả về 400 kèm lời giải thích tiếng Việt, dạng JSON như mọi lỗi khác.
pub struct Body<T>(T);

impl<S, T> FromRequest<S> for Body<T>
where
    Json<T>: FromRequest<S, Rejection = JsonRejection>,
    S: Send + Sync,
{
    type Rejection = ApiError;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        match Json::<T>::from_request(req, state).await {
            Ok(Json(v)) => Ok(Body(v)),
            Err(JsonRejection::MissingJsonContentType(_)) => {
                Err(ApiError::new(StatusCode::BAD_REQUEST, "Cần header Content-Type: application/json"))
            }
            Err(e) => Err(ApiError::new(StatusCode::BAD_REQUEST, format!("JSON không hợp lệ: {}", e.body_text()))),
        }
    }
}

/// Chạy việc với SQLite ngoài luồng async (rusqlite là đồng bộ).
async fn with_conn<T: Send + 'static>(
    ctx: &Shared,
    f: impl FnOnce(&Connection) -> crate::error::Result<T> + Send + 'static,
) -> Result<T, ApiError> {
    let db = ctx.db.clone();
    tokio::task::spawn_blocking(move || f(&db.conn()))
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, format!("Lỗi nội bộ: {e}")))?
        .map_err(ApiError::from)
}

// ---------------- Kiểm tra request ----------------

fn is_loopback_host(host: &str) -> bool {
    let name = match host.rsplit_once(':') {
        // "[::1]:47821" hoặc "127.0.0.1:47821"; "::1" không cổng thì không có ']' trước ':'
        Some((name, port)) if port.chars().all(|c| c.is_ascii_digit()) && !name.ends_with(':') => name,
        _ => host,
    };
    matches!(name.to_ascii_lowercase().as_str(), "127.0.0.1" | "localhost" | "[::1]")
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

async fn guard(State(ctx): State<Shared>, req: Request, next: Next) -> Response {
    let headers = req.headers();
    let hosts = headers.get_all(header::HOST);
    let host_ok = hosts.iter().next().is_some()
        && hosts.iter().all(|h| h.to_str().is_ok_and(is_loopback_host));
    if !host_ok {
        return ApiError::new(StatusCode::FORBIDDEN, "Chỉ nhận kết nối tới 127.0.0.1").into_response();
    }
    if headers.contains_key(header::ORIGIN) {
        return ApiError::new(StatusCode::FORBIDDEN, "Không nhận request từ trình duyệt").into_response();
    }
    let given = headers
        .get(header::AUTHORIZATION)
        .and_then(|h| h.to_str().ok())
        .and_then(|h| h.strip_prefix("Bearer "))
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let token = match with_conn(&ctx, |c| Ok(settings::load(c)?.token)).await {
        Ok(t) => t,
        Err(e) => return e.into_response(),
    };
    if given.is_empty() || token.is_empty() || !constant_time_eq(given.as_bytes(), token.as_bytes()) {
        let msg = if given.is_empty() {
            "Thiếu header Authorization: Bearer <token> (ATL_TOKEN)"
        } else {
            "Token sai — lấy token mới ở màn Kết nối MCP"
        };
        return ApiError::new(StatusCode::UNAUTHORIZED, msg).into_response();
    }
    next.run(req).await
}

// ---------------- Đường dẫn ----------------

pub fn router(ctx: Shared) -> Router {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/sessions/start", post(start_session))
        .route("/api/events", post(log_event))
        .route("/api/sessions/end", post(end_session))
        .route("/api/milestones", post(add_milestone))
        .route("/api/timeline", get(timeline))
        .fallback(|| async { ApiError::new(StatusCode::NOT_FOUND, "Không có đường dẫn này") })
        .layer(middleware::from_fn_with_state(ctx.clone(), guard))
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        .with_state(ctx)
}

async fn health() -> Json<Value> {
    Json(json!({ "ok": true, "app": "agent-timeline", "version": env!("CARGO_PKG_VERSION") }))
}

fn project_of_session(c: &Connection, session_id: i64) -> crate::error::Result<Option<i64>> {
    Ok(c.query_row("SELECT project_id FROM sessions WHERE id = ?1", [session_id], |r| r.get(0)).optional()?)
}

async fn start_session(State(ctx): State<Shared>, Body(input): Body<StartInput>) -> ApiResult {
    let (session_id, slug, project_id) = with_conn(&ctx, move |c| {
        let idle = settings::load(c)?.idle_minutes;
        let (sid, slug) = ingest::start_session(c, &input, idle, Utc::now())?;
        Ok((sid, slug, project_of_session(c, sid)?))
    })
    .await?;
    (ctx.notify)(project_id);
    Ok(Json(json!({ "ok": true, "session_id": session_id, "project_slug": slug })))
}

async fn log_event(State(ctx): State<Shared>, Body(input): Body<EventInput>) -> ApiResult {
    let (event_id, session_id, project_id) = with_conn(&ctx, move |c| {
        let s = settings::load(c)?;
        let now = Utc::now();
        ingest::sweep(c, now, s.idle_minutes)?;
        let (eid, sid) = ingest::log_event(c, &input, s.store_diff, s.idle_minutes, now)?;
        Ok((eid, sid, project_of_session(c, sid)?))
    })
    .await?;
    (ctx.notify)(project_id);
    Ok(Json(json!({ "ok": true, "event_id": event_id, "session_id": session_id })))
}

async fn end_session(State(ctx): State<Shared>, Body(input): Body<EndInput>) -> ApiResult {
    let (session_id, project_id, candidate) = with_conn(&ctx, move |c| {
        let sid = ingest::end_session(c, &input, Utc::now())?;
        let candidate = c.query_row(
            "SELECT p.path, s.started_at, s.ended_at FROM sessions s JOIN projects p ON p.id = s.project_id
             WHERE s.id = ?1 AND s.commit_hash IS NULL AND p.path IS NOT NULL",
            [sid],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)),
        ).optional()?;
        Ok((sid, project_of_session(c, sid)?, candidate))
    })
    .await?;
    (ctx.notify)(project_id);
    if let Some((path, started, ended)) = candidate {
        tokio::task::spawn_blocking(move || {
            if let Some(hash) = crate::git_commit::since(&path, &started, &ended) {
                let updated = ctx.db.conn().execute(
                    "UPDATE sessions SET suggested_commit = ?2 WHERE id = ?1 AND ended_at = ?3 AND commit_hash IS NULL",
                    rusqlite::params![session_id, hash, ended],
                );
                if matches!(updated, Ok(1)) {
                    (ctx.notify)(project_id);
                }
            }
            // Phiên này có thể vừa commit gộp luôn thay đổi của các phiên trước (SPEC §4.5).
            if let Some(pid) = project_id {
                for changed in crate::git_commit::resolve_later(&ctx.db, Some(pid)) {
                    (ctx.notify)(Some(changed));
                }
            }
        });
    }
    Ok(Json(json!({ "ok": true, "session_id": session_id })))
}

async fn add_milestone(State(ctx): State<Shared>, Body(input): Body<MilestoneInput>) -> ApiResult {
    let (milestone_id, project_id) = with_conn(&ctx, move |c| ingest::upsert_milestone(c, &input, Utc::now())).await?;
    (ctx.notify)(Some(project_id));
    Ok(Json(json!({ "ok": true, "milestone_id": milestone_id })))
}

#[derive(Debug, Deserialize)]
struct TimelineQuery {
    project: Option<String>,
    cwd: Option<String>,
    limit: Option<i64>,
}

/// Bản rút gọn cho agent đọc lại "lần trước đã làm gì" (không kèm diff, không kèm số dòng).
#[derive(Serialize)]
struct TimelineSession {
    id: i64,
    agent: String,
    goal: Option<String>,
    summary: Option<String>,
    started_at: String,
    ended_at: Option<String>,
    commit_hash: Option<String>,
    events: Vec<TimelineEvent>,
}

#[derive(Serialize)]
struct TimelineEvent {
    ts: String,
    kind: String,
    title: String,
    files: Vec<String>,
}

async fn timeline(State(ctx): State<Shared>, query: Result<Query<TimelineQuery>, axum::extract::rejection::QueryRejection>) -> ApiResult {
    let Query(q) = query.map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e.body_text()))?;
    let limit = q.limit.unwrap_or(5).clamp(1, 50);
    with_conn(&ctx, move |c| {
        let project = match (q.project.as_deref().map(str::trim).filter(|s| !s.is_empty()), q.cwd.as_deref()) {
            (Some(slug), _) => c
                .query_row("SELECT id, slug, name FROM projects WHERE slug = ?1", [slug], |r| {
                    Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
                })
                .optional()?,
            (None, Some(cwd)) => match ingest::project_by_cwd(c, cwd)? {
                Some(p) => Some((
                    p.id,
                    p.slug,
                    c.query_row("SELECT name FROM projects WHERE id = ?1", [p.id], |r| r.get(0))?,
                )),
                None => None,
            },
            (None, None) => return Err(crate::error::invalid("Cần ?project=<mã dự án> hoặc ?cwd=<thư mục>")),
        };
        let Some((id, slug, name)) = project else {
            return Err(Error::NotFound("dự án (chưa có thao tác nào được ghi)".into()));
        };
        let sessions: Vec<TimelineSession> = queries::recent_sessions(c, id, limit)?
            .into_iter()
            .map(|s| TimelineSession {
                id: s.id,
                agent: s.agent,
                goal: s.goal,
                summary: s.summary,
                started_at: s.started_at,
                ended_at: s.ended_at,
                commit_hash: s.commit_hash,
                // Cũ trước, mới sau: agent đọc như nhật ký.
                events: s
                    .events
                    .into_iter()
                    .rev()
                    .map(|e| TimelineEvent {
                        ts: e.ts,
                        kind: e.kind,
                        title: e.title,
                        files: e.files.into_iter().map(|f| f.path).collect(),
                    })
                    .collect(),
            })
            .collect();
        Ok(Json(json!({ "ok": true, "project": { "id": id, "slug": slug, "name": name }, "sessions": sessions })))
    })
    .await
}

// ---------------- Chạy / dừng ----------------

/// Máy chủ đang chạy; thả (drop) hoặc gọi `stop` để dừng.
pub struct Handle {
    pub port: u16,
    shutdown: Option<oneshot::Sender<()>>,
    task: tokio::task::JoinHandle<()>,
}

impl Handle {
    pub async fn stop(mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
        let _ = (&mut self.task).await;
    }
}

impl Drop for Handle {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
    }
}

/// Mở cổng `127.0.0.1:port` và phục vụ trong nền. Lỗi trả về là câu hiển thị được cho người dùng.
pub async fn start(ctx: Shared, port: u16) -> Result<Handle, String> {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let listener = TcpListener::bind(addr).await.map_err(|e| match e.kind() {
        std::io::ErrorKind::AddrInUse => format!("Cổng {port} đang bị ứng dụng khác dùng"),
        std::io::ErrorKind::PermissionDenied => format!("Không có quyền mở cổng {port}"),
        _ => format!("Không mở được cổng {port}: {e}"),
    })?;
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(port);
    let (tx, rx) = oneshot::channel::<()>();
    let app = router(ctx);
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async {
                let _ = rx.await;
            })
            .await;
    });
    Ok(Handle { port, shutdown: Some(tx), task })
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use axum::body::Body as HttpBody;
    use axum::http::Request as HttpRequest;
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    use super::*;
    use crate::db::open_in_memory;

    const TOKEN: &str = "t0ken";

    fn ctx() -> (Shared, Arc<AtomicUsize>) {
        let conn = open_in_memory().unwrap();
        settings::ensure_defaults(&conn).unwrap();
        settings::set(&conn, "token", TOKEN).unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let h = hits.clone();
        let ctx = Arc::new(Ctx {
            db: Arc::new(Db::new(conn)),
            notify: Box::new(move |_| {
                h.fetch_add(1, Ordering::SeqCst);
            }),
        });
        (ctx, hits)
    }

    async fn call(ctx: &Shared, method: &str, uri: &str, body: Option<Value>, token: Option<&str>) -> (StatusCode, Value) {
        let mut req = HttpRequest::builder().method(method).uri(uri).header(header::HOST, "127.0.0.1:47821");
        if let Some(t) = token {
            req = req.header(header::AUTHORIZATION, format!("Bearer {t}"));
        }
        let req = match body {
            Some(b) => req.header(header::CONTENT_TYPE, "application/json").body(HttpBody::from(b.to_string())),
            None => req.body(HttpBody::empty()),
        }
        .unwrap();
        let res = router(ctx.clone()).oneshot(req).await.unwrap();
        let status = res.status();
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    #[tokio::test]
    async fn requires_token() {
        let (ctx, _) = ctx();
        let (s, body) = call(&ctx, "GET", "/api/health", None, None).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED);
        assert!(body["error"].as_str().unwrap().contains("Authorization"));
        assert_eq!(call(&ctx, "GET", "/api/health", None, Some("sai")).await.0, StatusCode::UNAUTHORIZED);
        let (s, body) = call(&ctx, "GET", "/api/health", None, Some(TOKEN)).await;
        assert_eq!((s, body["ok"].as_bool()), (StatusCode::OK, Some(true)));
    }

    #[tokio::test]
    async fn rejects_browser_and_foreign_host() {
        let (ctx, _) = ctx();
        for (name, value) in [("origin", "https://evil.example"), ("host", "evil.example:47821")] {
            let req = HttpRequest::builder()
                .uri("/api/health")
                .header(header::HOST, "127.0.0.1:47821")
                .header(header::AUTHORIZATION, format!("Bearer {TOKEN}"))
                .header(name, value)
                .body(HttpBody::empty())
                .unwrap();
            let res = router(ctx.clone()).oneshot(req).await.unwrap();
            assert_eq!(res.status(), StatusCode::FORBIDDEN, "{name}");
        }
    }

    #[test]
    fn loopback_hosts() {
        for h in ["127.0.0.1:47821", "localhost:47821", "LOCALHOST", "[::1]:47821", "127.0.0.1"] {
            assert!(is_loopback_host(h), "{h}");
        }
        for h in ["evil.com", "127.0.0.1.evil.com:80", "", "0.0.0.0:47821"] {
            assert!(!is_loopback_host(h), "{h}");
        }
    }

    #[tokio::test]
    async fn full_flow_and_notifications() {
        let (ctx, hits) = ctx();
        let (s, start) = call(
            &ctx,
            "POST",
            "/api/sessions/start",
            Some(json!({"agent": "Claude Code", "cwd": "D:\\code\\hrm", "goal": "Ký HMAC"})),
            Some(TOKEN),
        )
        .await;
        assert_eq!(s, StatusCode::OK, "{start}");
        assert_eq!(start["project_slug"], "hrm");
        let sid = start["session_id"].as_i64().unwrap();

        let (s, ev) = call(
            &ctx,
            "POST",
            "/api/events",
            Some(json!({"session_id": sid, "agent": "Claude Code", "kind": "feature", "title": "Ký payload",
                        "files": [{"path": "D:\\code\\hrm\\src\\sign.ts", "added": 10, "removed": 2}], "source": "hook"})),
            Some(TOKEN),
        )
        .await;
        assert_eq!(s, StatusCode::OK, "{ev}");
        assert_eq!(ev["session_id"].as_i64(), Some(sid));

        let (s, m) = call(&ctx, "POST", "/api/milestones", Some(json!({"project": "hrm", "title": "Ký HMAC", "done": true})), Some(TOKEN)).await;
        assert_eq!(s, StatusCode::OK, "{m}");

        let (s, _) = call(&ctx, "POST", "/api/sessions/end", Some(json!({"session_id": sid, "summary": "Xong", "commit_hash": "abc1234"})), Some(TOKEN)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(hits.load(Ordering::SeqCst), 4, "mỗi lần ghi báo giao diện một lần");

        let (s, tl) = call(&ctx, "GET", "/api/timeline?cwd=D:/code/hrm/src&limit=3", None, Some(TOKEN)).await;
        assert_eq!(s, StatusCode::OK, "{tl}");
        assert_eq!(tl["project"]["slug"], "hrm");
        let session = &tl["sessions"][0];
        assert_eq!(session["commit_hash"], "abc1234");
        assert_eq!(session["events"][0]["files"][0], "src/sign.ts");
    }

    #[tokio::test]
    async fn bad_input_gives_400_json() {
        let (ctx, hits) = ctx();
        let (s, body) = call(&ctx, "POST", "/api/events", Some(json!({"agent": "A", "cwd": "D:\\x", "kind": "deploy", "title": "x"})), Some(TOKEN)).await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        assert!(body["error"].as_str().unwrap().contains("deploy"));

        let req = HttpRequest::builder()
            .method("POST")
            .uri("/api/events")
            .header(header::HOST, "127.0.0.1")
            .header(header::AUTHORIZATION, format!("Bearer {TOKEN}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(HttpBody::from("{not json"))
            .unwrap();
        let res = router(ctx.clone()).oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);

        let (s, _) = call(&ctx, "POST", "/api/sessions/end", Some(json!({"session_id": 999})), Some(TOKEN)).await;
        assert_eq!(s, StatusCode::NOT_FOUND);
        let (s, _) = call(&ctx, "GET", "/api/timeline", None, Some(TOKEN)).await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        let (s, _) = call(&ctx, "GET", "/api/nope", None, Some(TOKEN)).await;
        assert_eq!(s, StatusCode::NOT_FOUND);
        assert_eq!(hits.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn binds_and_reports_busy_port() {
        let (ctx, _) = ctx();
        let first = start(ctx.clone(), 0).await.unwrap();
        let err = start(ctx.clone(), first.port).await.err().unwrap();
        assert!(err.contains(&first.port.to_string()), "{err}");
        first.stop().await;
    }
}
