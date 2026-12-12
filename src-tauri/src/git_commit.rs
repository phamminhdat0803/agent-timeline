//! Hỏi git về commit của phiên (SPEC §4.5):
//! - `since`: commit nằm trong khung giờ phiên, để gợi ý khi kết thúc phiên;
//! - `resolve_later`: phiên chưa có commit nhưng thay đổi đã được commit gộp về sau.

use std::{
    collections::{HashMap, HashSet},
    io::Read,
    path::Path,
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};

use rusqlite::params;

use crate::db::Db;
use crate::util::parse_ts;

const MAX_OUTPUT: u64 = 16 * 1024 * 1024;

/// Chạy git trong `dir`, trả stdout khi thoát thành công trước `timeout`.
fn git(dir: &str, args: &[&str], timeout: Duration) -> Option<String> {
    if !Path::new(dir).is_dir() {
        return None;
    }
    let mut cmd = Command::new("git");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = cmd
        .current_dir(dir)
        .args(["--no-pager", "--literal-pathspecs", "-c", "core.quotepath=off"])
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let stdout = child.stdout.take()?;
    // Đọc song song: đầu ra lớn hơn bộ đệm ống thì git sẽ đứng chờ nếu chỉ đọc sau khi nó thoát.
    let reader = thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout.take(MAX_OUTPUT).read_to_end(&mut buf);
        buf
    });
    let deadline = Instant::now() + timeout;
    let ok = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break false;
            }
        }
    };
    let buf = reader.join().ok()?;
    if !ok {
        return None;
    }
    String::from_utf8(buf).ok()
}

fn valid_hash(hash: &str) -> bool {
    hash.len() >= 4 && hash.len() <= 64 && hash.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn since(path: &str, started: &str, ended: &str) -> Option<String> {
    let out = git(
        path,
        &["log", "-1", "--no-show-signature", "--format=%h", &format!("--since={started}"), &format!("--until={ended}")],
        Duration::from_secs(2),
    )?;
    let hash = out.trim();
    valid_hash(hash).then(|| hash.to_owned())
}

struct Candidate {
    id: i64,
    /// (đường dẫn như agent gửi, giây Unix của lần sửa cuối trong phiên)
    files: Vec<(String, i64)>,
}

/// Đường dẫn file của phiên → khoá so khớp với đầu ra git (tính từ gốc repo, `/`, chữ thường).
/// `None` nếu file nằm ngoài thư mục dự án.
fn repo_key(project_path: &str, prefix: &str, file: &str) -> Option<String> {
    let file = file.replace('\\', "/");
    let rel = if Path::new(&file).is_absolute() || file.starts_with('/') {
        let root = project_path.replace('\\', "/");
        let root = root.trim_end_matches('/');
        let head = file.get(..root.len())?;
        let rest = file.get(root.len()..)?;
        if !head.eq_ignore_ascii_case(root) || !(rest.is_empty() || rest.starts_with('/')) {
            return None;
        }
        rest.trim_start_matches('/').to_owned()
    } else {
        file.trim_start_matches("./").to_owned()
    };
    if rel.is_empty() || rel.split('/').any(|seg| seg == "..") {
        return None;
    }
    Some(format!("{prefix}{rel}").to_lowercase())
}

/// Commit trong repo kể từ `since`, cũ trước mới sau: (mã đầy đủ, giờ commit, các file chạm tới).
fn commits_since(path: &str, since: &str) -> Option<Vec<(String, i64, HashSet<String>)>> {
    let out = git(
        path,
        &["log", "--no-renames", "--name-only", "--no-show-signature", "--format=%x1e%H %ct", &format!("--since={since}")],
        Duration::from_secs(10),
    )?;
    let mut commits: Vec<_> = out
        .split('\x1e')
        .skip(1)
        .filter_map(|rec| {
            let mut lines = rec.lines();
            let (hash, ct) = lines.next()?.split_once(' ')?;
            let files = lines.map(str::trim).filter(|l| !l.is_empty()).map(str::to_lowercase).collect();
            Some((hash.to_owned(), ct.trim().parse().ok()?, files))
        })
        .collect();
    commits.reverse();
    Some(commits)
}

/// File còn thay đổi chưa commit (kể cả file mới chưa theo dõi), tính từ gốc repo.
fn dirty_files(path: &str) -> Option<HashSet<String>> {
    let out = git(path, &["status", "--porcelain=v1", "-z", "-uall", "--no-renames"], Duration::from_secs(5))?;
    Some(out.split('\0').filter_map(|e| e.get(3..)).filter(|p| !p.is_empty()).map(str::to_lowercase).collect())
}

/// Commit gộp thay đổi của phiên. Với từng file (khoá repo, giây sửa cuối):
/// - có commit chạm file từ lúc sửa cuối trở đi → lần sửa của phiên đã nằm trong commit đó
///   (file bẩn lúc này là do phiên sau sửa tiếp, không liên quan);
/// - không có commit nào như vậy mà git vẫn thấy file thay đổi → còn treo, phiên chưa commit;
/// - không có commit, cũng không thay đổi → không còn gì để commit (file nháp đã xoá,
///   file bị ignore, sửa rồi hoàn tác): bỏ qua file đó.
///
/// Kết quả là commit muộn nhất trong số commit đầu tiên của từng file; `None` nếu không file nào được commit.
fn later_commit_of(files: &[(String, i64)], dirty: &HashSet<String>, commits: &[(String, i64, HashSet<String>)]) -> Option<String> {
    let mut last: Option<usize> = None;
    for (key, edited) in files {
        match commits.iter().position(|(_, ct, touched)| ct >= edited && touched.contains(key)) {
            Some(i) => last = Some(last.map_or(i, |l| l.max(i))),
            None if dirty.contains(key) => return None,
            None => {}
        }
    }
    last.map(|i| commits[i].0.clone())
}

static RUNNING: AtomicBool = AtomicBool::new(false);

/// Dò commit gộp cho các phiên đã kết thúc, có sửa file, chưa có commit (cả `commit_hash` lẫn
/// `later_commit`). Không giữ khoá DB trong lúc chạy git. Trả về các dự án vừa có phiên được đánh dấu.
pub fn resolve_later(db: &Db, project: Option<i64>) -> Vec<i64> {
    if RUNNING.swap(true, Ordering::AcqRel) {
        return vec![];
    }
    let changed = resolve_inner(db, project).unwrap_or_default();
    RUNNING.store(false, Ordering::Release);
    changed
}

fn resolve_inner(db: &Db, project: Option<i64>) -> crate::error::Result<Vec<i64>> {
    // project_id → (đường dẫn, phiên)
    let mut work: HashMap<i64, (String, Vec<Candidate>)> = HashMap::new();
    {
        let conn = db.conn();
        let mut stmt = conn.prepare(
            "SELECT s.id, s.project_id, p.path, f.path, MAX(e.ts)
               FROM sessions s JOIN projects p ON p.id = s.project_id
               JOIN events e ON e.session_id = s.id JOIN event_files f ON f.event_id = e.id
              WHERE s.commit_hash IS NULL AND s.later_commit IS NULL AND s.ended_at IS NOT NULL
                AND p.path IS NOT NULL AND p.path <> '' AND (?1 IS NULL OR s.project_id = ?1)
              GROUP BY s.id, f.path
              ORDER BY s.id",
        )?;
        let rows = stmt.query_map([project], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?))
        })?;
        for row in rows {
            let (sid, pid, path, file, edited) = row?;
            let Some(edited) = parse_ts(&edited) else { continue };
            let entry = (file, edited.timestamp());
            let (_, list) = work.entry(pid).or_insert_with(|| (path, vec![]));
            match list.last_mut() {
                Some(c) if c.id == sid => c.files.push(entry),
                _ => list.push(Candidate { id: sid, files: vec![entry] }),
            }
        }
    }

    let mut found: Vec<(i64, i64, String)> = vec![];
    for (pid, (path, list)) in &work {
        let Some(prefix) = git(path, &["rev-parse", "--show-prefix"], Duration::from_secs(2)) else { continue };
        let prefix = prefix.trim().to_lowercase();
        let Some(dirty) = dirty_files(path) else { continue };
        let Some(oldest) = list.iter().flat_map(|c| c.files.iter().map(|f| f.1)).min() else { continue };
        let since = chrono::DateTime::from_timestamp(oldest, 0).map(crate::util::iso).unwrap_or_default();
        let Some(commits) = commits_since(path, &since) else { continue };
        for c in list {
            // File ngoài thư mục dự án: không tra được bằng git của dự án → để phiên chưa commit.
            let keys: Option<Vec<(String, i64)>> =
                c.files.iter().map(|(f, t)| repo_key(path, &prefix, f).map(|k| (k, *t))).collect();
            let Some(keys) = keys else { continue };
            if let Some(hash) = later_commit_of(&keys, &dirty, &commits) {
                found.push((*pid, c.id, hash));
            }
        }
    }

    let conn = db.conn();
    let mut changed = vec![];
    for (pid, sid, hash) in found {
        let n = conn.execute(
            "UPDATE sessions SET later_commit = ?2 WHERE id = ?1 AND commit_hash IS NULL AND later_commit IS NULL",
            params![sid, hash],
        )?;
        if n > 0 && !changed.contains(&pid) {
            changed.push(pid);
        }
    }
    Ok(changed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ingest::{self, EndInput, EventInput, FileInput};
    use chrono::{Duration as Dur, Utc};
    use std::path::PathBuf;

    fn run(dir: &Path, args: &[&str]) {
        let ok = Command::new("git")
            .current_dir(dir)
            .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false"])
            .args(args)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap()
            .success();
        assert!(ok, "git {args:?}");
    }

    fn repo(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("atl-later-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("app/src")).unwrap();
        run(&dir, &["init", "-q"]);
        std::fs::write(dir.join("README.md"), "x").unwrap();
        run(&dir, &["add", "."]);
        run(&dir, &["commit", "-qm", "init"]);
        dir
    }

    fn head(dir: &Path) -> String {
        let out = Command::new("git").current_dir(dir).args(["rev-parse", "HEAD"]).output().unwrap();
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    }

    /// Phiên sửa `files` (đường dẫn tương đối với dự án ở `root/app`) lệch `minutes` so với bây giờ, rồi kết thúc.
    fn session(db: &Db, root: &Path, files: &[&str], minutes: i64) -> i64 {
        let conn = db.conn();
        let now = Utc::now() + Dur::minutes(minutes);
        let input = EventInput {
            cwd: Some(root.join("app").to_string_lossy().into_owned()),
            agent: "Codex".into(),
            kind: "edit".into(),
            title: "Sửa".into(),
            files: files.iter().map(|p| FileInput { path: (*p).into(), ..Default::default() }).collect(),
            ..Default::default()
        };
        let (_, sid) = ingest::log_event(&conn, &input, false, 30, now).unwrap();
        ingest::end_session(&conn, &EndInput { session_id: Some(sid), ..Default::default() }, now).unwrap();
        sid
    }

    fn later(db: &Db, sid: i64) -> Option<String> {
        db.conn().query_row("SELECT later_commit FROM sessions WHERE id = ?1", [sid], |r| r.get(0)).unwrap()
    }

    #[test]
    fn marks_session_once_its_files_are_committed_later() {
        let root = repo("basic");
        let db = Db::new(crate::db::open_in_memory().unwrap());
        // a.ts, b.ts thật; nhap.txt là file nháp agent tạo rồi xoá, không bao giờ được commit.
        let a = session(&db, &root, &["src/a.ts", "src\\b.ts", "src/nhap.txt"], -5);
        let b = session(&db, &root, &["src/c.ts"], -5);
        std::fs::write(root.join("app/src/a.ts"), "a").unwrap();
        std::fs::write(root.join("app/src/b.ts"), "b").unwrap();
        std::fs::write(root.join("app/src/c.ts"), "c").unwrap();

        assert!(resolve_later(&db, None).is_empty(), "file chưa commit thì chưa đánh dấu");

        run(&root, &["add", "app/src/a.ts"]);
        run(&root, &["commit", "-qm", "a"]);
        assert!(resolve_later(&db, None).is_empty(), "b.ts vẫn chưa commit");

        run(&root, &["add", "."]);
        run(&root, &["commit", "-qm", "b c"]);
        let all = head(&root);
        assert_eq!(resolve_later(&db, None).len(), 1);
        assert_eq!(later(&db, a).as_deref(), Some(all.as_str()), "lấy commit muộn nhất phủ hết file");
        assert_eq!(later(&db, b).as_deref(), Some(all.as_str()));

        // Phiên sau sửa lại c.ts mà chưa commit: phiên đó vẫn chưa commit, phiên cũ giữ nguyên.
        let c = session(&db, &root, &["src/c.ts"], 1);
        std::fs::write(root.join("app/src/c.ts"), "c2").unwrap();
        // Phiên cũ sửa c.ts trước commit "b c", đến giờ mới được xét: c.ts đang bẩn vì phiên sau,
        // nhưng lần sửa của phiên cũ đã nằm trong commit.
        let old = session(&db, &root, &["src/c.ts"], -5);
        resolve_later(&db, None);
        assert_eq!(later(&db, c), None);
        assert_eq!(later(&db, b).as_deref(), Some(all.as_str()));
        assert_eq!(later(&db, old).as_deref(), Some(all.as_str()));

        let pid: i64 = db.conn().query_row("SELECT project_id FROM sessions WHERE id = ?1", [c], |r| r.get(0)).unwrap();
        let pr = crate::queries::get_project(&db.conn(), pid, Utc::now(), "").unwrap();
        assert_eq!(pr.project.uncommitted_files, 1, "chỉ còn c.ts của phiên mới");
        let s = pr.sessions.iter().find(|s| s.id == a).unwrap();
        assert_eq!(s.later_commit.as_deref(), Some(all.as_str()));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn skips_files_outside_project_and_non_git_folders() {
        let root = repo("outside");
        let db = Db::new(crate::db::open_in_memory().unwrap());
        let s = session(&db, &root, &["../README.md"], -5);
        assert!(resolve_later(&db, None).is_empty());
        assert_eq!(later(&db, s), None);
        assert_eq!(repo_key("D:\\w\\app", "app/", "D:/W/App/src/x.ts").as_deref(), Some("app/src/x.ts"));
        assert_eq!(repo_key("D:\\w\\app", "", "D:/w/apple/x.ts"), None);
        let _ = std::fs::remove_dir_all(&root);
    }
}
