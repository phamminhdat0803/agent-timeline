//! Mở SQLite, bật pragma, chạy migration theo `PRAGMA user_version`.

use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use rusqlite::Connection;

use crate::error::Result;

/// Các bước migration; phần tử thứ i đưa DB từ version i lên i+1.
const MIGRATIONS: &[&str] = &[
    include_str!("schema.sql"),
    include_str!("milestone_undo.sql"),
    include_str!("timeline_reports.sql"),
    include_str!("later_commit.sql"),
];

pub struct Db(Mutex<Connection>);

impl Db {
    pub fn new(conn: Connection) -> Self {
        Self(Mutex::new(conn))
    }

    pub fn conn(&self) -> MutexGuard<'_, Connection> {
        // Một lệnh panic giữa chừng không làm hỏng dữ liệu SQLite (giao dịch tự rollback),
        // nên dùng tiếp kết nối thay vì làm app chết theo.
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

pub fn open(path: &Path) -> Result<Connection> {
    let conn = Connection::open(path)?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    prepare(conn)
}

#[cfg(test)]
pub fn open_in_memory() -> Result<Connection> {
    prepare(Connection::open_in_memory()?)
}

fn prepare(mut conn: Connection) -> Result<Connection> {
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    migrate(&mut conn)?;
    Ok(conn)
}

fn migrate(conn: &mut Connection) -> Result<()> {
    let version: usize = conn.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))? as usize;
    for (i, sql) in MIGRATIONS.iter().enumerate().skip(version) {
        let tx = conn.transaction()?;
        tx.execute_batch(sql)?;
        tx.pragma_update(None, "user_version", (i + 1) as i64)?;
        tx.commit()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrates_once_and_is_idempotent() {
        let mut conn = open_in_memory().unwrap();
        let v: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0)).unwrap();
        assert_eq!(v as usize, MIGRATIONS.len());
        migrate(&mut conn).unwrap();
        let fk: i64 = conn.pragma_query_value(None, "foreign_keys", |r| r.get(0)).unwrap();
        assert_eq!(fk, 1);
    }

    #[test]
    fn upgrades_v2_and_indexes_existing_files() {
        let old = Connection::open_in_memory().unwrap();
        for migration in &MIGRATIONS[..2] {
            old.execute_batch(migration).unwrap();
        }
        old.execute_batch("PRAGMA user_version = 2;
            INSERT INTO projects(id,slug,name,created_at,updated_at) VALUES(1,'old','Dự án','2026-12-11','2026-12-11');
            INSERT INTO sessions(id,project_id,agent,started_at,last_activity_at) VALUES(1,1,'Codex','2026-12-11','2026-12-11');
            INSERT INTO events(id,session_id,project_id,ts,kind,title) VALUES(1,1,1,'2026-12-11','edit','Đổi chức năng');
            INSERT INTO event_files(event_id,path) VALUES(1,'src/kiểm-kê.ts');").unwrap();
        let upgraded = prepare(old).unwrap();
        let scope = crate::reports::ReportScope { query: "doi kiem-ke".into(), ..Default::default() };
        let found = crate::reports::search(&upgraded, &scope, None).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].files[0].path, "src/kiểm-kê.ts");
    }
}
