//! Cài đặt lưu trong bảng `settings` (key/value).

use rusqlite::{Connection, OptionalExtension, params};

use crate::error::Result;
use crate::util::random_hex;

pub const DEFAULT_PORT: u16 = 47821;
pub const DEFAULT_IDLE_MINUTES: i64 = 20;
/// Giới hạn mỗi diff được lưu (SPEC §10).
pub const MAX_DIFF_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone)]
pub struct AppSettings {
    pub port: u16,
    pub token: String,
    pub store_diff: bool,
    pub idle_minutes: i64,
    /// Bấm X ở cửa sổ chính thì ẩn xuống khay thay vì thoát (SPEC §5.5).
    pub close_to_tray: bool,
    /// Thông báo Windows khi agent im lặng ≥ 3 phút / khi phiên kết thúc (SPEC §5.7).
    pub notify_waiting: bool,
    pub notify_done: bool,
}

/// Các công tắc bật/tắt giao diện được đổi (lệnh `set_flag`).
pub const FLAGS: [&str; 4] = ["close_to_tray", "notify_waiting", "notify_done", "tray_hint_shown"];

/// Ghi giá trị mặc định cho khoá nào chưa có. Token sinh ngẫu nhiên 32 byte.
pub fn ensure_defaults(conn: &Connection) -> Result<()> {
    let defaults = [
        ("port", DEFAULT_PORT.to_string()),
        ("token", random_hex(32)),
        ("store_diff", "0".to_string()),
        ("idle_minutes", DEFAULT_IDLE_MINUTES.to_string()),
        ("close_to_tray", "1".to_string()),
        ("notify_waiting", "1".to_string()),
        ("notify_done", "1".to_string()),
    ];
    for (k, v) in defaults {
        conn.execute("INSERT OR IGNORE INTO settings(key, value) VALUES (?1, ?2)", params![k, v])?;
    }
    Ok(())
}

fn get(conn: &Connection, key: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| r.get(0))
        .optional()?)
}

pub fn set(conn: &Connection, key: &str, value: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO settings(key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

pub fn load(conn: &Connection) -> Result<AppSettings> {
    let port = get(conn, "port")?.and_then(|v| v.parse().ok()).unwrap_or(DEFAULT_PORT);
    let idle_minutes = get(conn, "idle_minutes")?
        .and_then(|v| v.parse().ok())
        .filter(|m: &i64| *m > 0)
        .unwrap_or(DEFAULT_IDLE_MINUTES);
    Ok(AppSettings {
        port,
        token: get(conn, "token")?.unwrap_or_default(),
        store_diff: get(conn, "store_diff")?.as_deref() == Some("1"),
        idle_minutes,
        close_to_tray: get(conn, "close_to_tray")?.as_deref() != Some("0"),
        notify_waiting: get(conn, "notify_waiting")?.as_deref() != Some("0"),
        notify_done: get(conn, "notify_done")?.as_deref() != Some("0"),
    })
}

pub fn flag(conn: &Connection, key: &str) -> bool {
    get(conn, key).ok().flatten().as_deref() == Some("1")
}

pub fn regenerate_token(conn: &Connection) -> Result<String> {
    let token = random_hex(32);
    set(conn, "token", &token)?;
    Ok(token)
}
