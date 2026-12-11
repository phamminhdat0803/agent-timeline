//! Dữ liệu mẫu cho bản debug (giống `src/mock.ts`), nạp khi DB trống.
//! Đi qua đúng các hàm ingest với `now` lùi về quá khứ, nên cũng là một lần chạy thử
//! luồng ghi dữ liệu thật.

use chrono::{DateTime, Duration, Local, TimeZone, Utc};
use rusqlite::{Connection, params};

use crate::error::Result;
use crate::ingest::{self, EndInput, EventInput, FileInput, StartInput};
use crate::util::{iso, slugify};

type Item = (&'static str, &'static str, &'static [&'static str]);

struct Def {
    name: &'static str,
    path: &'static str,
    description: Option<&'static str>,
    deadline: Option<i64>,
    created: i64,
    status: &'static str,
    agents: &'static [&'static str],
    test_cmd: &'static str,
    milestones: &'static [(&'static str, Option<i64>, bool)],
    days: &'static [i64],
    running: Option<(&'static str, i64, &'static str)>,
    items: &'static [Item],
}

const DEFS: &[Def] = &[
    Def {
        name: "HRM Webhook Engine",
        path: r"D:\code\hrm-webhook-engine",
        description: Some("Dịch vụ phát webhook cho hệ thống nhân sự: đăng ký, ký payload, retry."),
        deadline: Some(4),
        created: 30,
        status: "active",
        agents: &["Claude Code", "DeepSeek v4.1 flash"],
        test_cmd: "npm test -- webhook",
        milestones: &[
            ("Thiết kế schema webhook", Some(-18), true),
            ("Retry + backoff luỹ thừa", Some(-6), true),
            ("Ký HMAC cho payload", Some(2), false),
            ("Trang quản trị log gửi", Some(4), false),
        ],
        days: &[0, 1, 1, 2, 4, 5, 7, 9],
        running: Some(("Claude Code", 38, "Ký HMAC-SHA256 cho payload và kiểm tra chữ ký")),
        items: &[
            ("feature", "Thêm endpoint đăng ký webhook", &["src/routes/webhooks.ts", "src/db/subscriptions.ts"]),
            ("feature", "Ký HMAC-SHA256 cho payload gửi đi", &["src/delivery/sign.ts", "src/delivery/send.ts"]),
            ("feature", "Thêm header X-Signature-Timestamp", &["src/delivery/sign.ts"]),
            ("fix", "Sửa lỗi retry gửi trùng khi timeout", &["src/delivery/retry.ts"]),
            ("fix", "Sửa so sánh chữ ký không theo thời gian hằng", &["src/delivery/verify.ts"]),
            ("refactor", "Tách hàng đợi gửi ra module riêng", &["src/queue/index.ts", "src/queue/worker.ts", "src/delivery/send.ts"]),
            ("edit", "Cập nhật tài liệu API webhook", &["docs/webhooks.md"]),
            ("note", "Ghi chú: cần thống nhất múi giờ cho timestamp", &[]),
        ],
    },
    Def {
        name: "Shop Admin Dashboard",
        path: r"D:\code\shop-admin",
        description: Some("Trang quản trị đơn hàng, kho và khách hàng."),
        deadline: Some(18),
        created: 40,
        status: "active",
        agents: &["Cursor", "Claude Code"],
        test_cmd: "pnpm vitest run",
        milestones: &[
            ("Danh sách đơn hàng", Some(-20), true),
            ("Quản lý kho", Some(-8), true),
            ("Báo cáo doanh thu", Some(6), false),
            ("Phân quyền nhân viên", Some(12), false),
            ("Xuất hoá đơn PDF", Some(18), false),
        ],
        days: &[0, 1, 3, 3, 6, 8, 11],
        running: Some(("Cursor", 24, "Biểu đồ doanh thu theo tuần")),
        items: &[
            ("feature", "Thêm biểu đồ doanh thu theo tuần", &["src/pages/reports/Revenue.tsx", "src/api/reports.ts"]),
            ("feature", "Thêm bộ lọc đơn theo trạng thái", &["src/pages/orders/OrderFilters.tsx"]),
            ("feature", "Phân trang danh sách khách hàng", &["src/pages/customers/List.tsx", "src/hooks/usePaged.ts"]),
            ("fix", "Sửa tổng tiền làm tròn sai khi có giảm giá", &["src/lib/money.ts"]),
            ("fix", "Sửa bảng kho nhảy dòng khi cuộn", &["src/pages/stock/StockTable.tsx"]),
            ("refactor", "Gom gọi API vào một client", &["src/api/client.ts", "src/api/orders.ts", "src/api/stock.ts"]),
            ("edit", "Đổi màu trạng thái đơn hàng", &["src/theme/status.ts"]),
        ],
    },
    Def {
        name: "Agent Timeline",
        path: r"D:\Workspace\Tauri\agent-timeline",
        description: Some("Ứng dụng này: theo dõi timeline thao tác của AI agent."),
        deadline: Some(25),
        created: 2,
        status: "active",
        agents: &["Claude Code"],
        test_cmd: "cargo test",
        milestones: &[
            ("P0 — Khung", Some(0), true),
            ("P1 — Giao diện đọc", Some(1), true),
            ("P2 — DB + commands", Some(6), false),
            ("P3 — Ingest", Some(9), false),
            ("P4 — MCP bridge", Some(13), false),
        ],
        days: &[0, 1],
        running: None,
        items: &[
            ("feature", "Dựng khung Tauri + React + Fluent", &["package.json", "src-tauri/tauri.conf.json", "src/main.tsx"]),
            ("feature", "Thanh tiêu đề tự vẽ và rail điều hướng", &["src/components/Chrome.tsx"]),
            ("feature", "Lưu timeline vào SQLite", &["src-tauri/src/db/schema.sql", "src-tauri/src/queries.rs"]),
            ("edit", "Viết spec và kế hoạch", &["SPEC.md"]),
            ("refactor", "Tách lớp api chạy kép", &["src/api.ts", "src/mock.ts"]),
        ],
    },
    Def {
        name: "Kho tài liệu nội bộ",
        path: r"D:\code\docs-portal",
        description: Some("Cổng tài liệu nội bộ, tìm kiếm toàn văn."),
        deadline: Some(-2),
        created: 45,
        status: "active",
        agents: &["DeepSeek v4.1 flash", "Kiro"],
        test_cmd: "npm run test",
        milestones: &[
            ("Nhập tài liệu Markdown", Some(-25), true),
            ("Tìm kiếm toàn văn", Some(-2), false),
            ("Phân quyền theo phòng ban", Some(10), false),
        ],
        days: &[1, 2, 5, 9, 12],
        running: None,
        items: &[
            ("feature", "Chỉ mục tìm kiếm toàn văn", &["src/search/indexer.ts", "src/search/query.ts"]),
            ("fix", "Sửa lỗi tiếng Việt có dấu không khớp", &["src/search/normalize.ts"]),
            ("feature", "Trang kết quả tìm kiếm", &["src/pages/Search.tsx"]),
            ("refactor", "Đổi bộ đọc Markdown sang remark", &["src/import/markdown.ts", "package.json"]),
        ],
    },
    Def {
        name: "Data Sync Worker",
        path: r"D:\code\data-sync-worker",
        description: Some("Đồng bộ dữ liệu giữa ERP và kho."),
        deadline: None,
        created: 50,
        status: "paused",
        agents: &["Claude Code"],
        test_cmd: "go test ./...",
        milestones: &[("Đọc dữ liệu ERP", Some(-30), true), ("Ghi vào kho theo lô", None, false)],
        days: &[14, 16, 20],
        running: None,
        items: &[
            ("feature", "Đọc đơn hàng từ ERP theo trang", &["internal/erp/client.go"]),
            ("fix", "Sửa lỗi token ERP hết hạn giữa chừng", &["internal/erp/auth.go"]),
            ("refactor", "Tách cấu hình ra file YAML", &["config/config.go", "config.yaml"]),
        ],
    },
    Def {
        name: "Landing page v2",
        path: r"D:\code\landing-v2",
        description: None,
        deadline: Some(-10),
        created: 35,
        status: "done",
        agents: &["Cursor"],
        test_cmd: "npm run build",
        milestones: &[
            ("Thiết kế lại hero", Some(-20), true),
            ("Tối ưu ảnh", Some(-14), true),
            ("Phát hành", Some(-10), true),
        ],
        days: &[11, 13, 15, 19],
        running: None,
        items: &[
            ("feature", "Dựng lại phần hero", &["src/sections/Hero.astro"]),
            ("fix", "Sửa CLS do ảnh chưa có kích thước", &["src/sections/Gallery.astro"]),
            ("edit", "Cập nhật nội dung bảng giá", &["src/content/pricing.md"]),
        ],
    },
    Def {
        name: "Mobile Check-in",
        path: r"D:\code\mobile-checkin",
        description: Some("Ứng dụng chấm công bằng QR."),
        deadline: None,
        created: 12,
        status: "active",
        agents: &["Kiro", "Claude Code"],
        test_cmd: "npx expo test",
        milestones: &[],
        days: &[2, 6, 10],
        running: None,
        items: &[
            ("feature", "Quét QR chấm công", &["app/(tabs)/scan.tsx", "lib/checkin.ts"]),
            ("fix", "Sửa lỗi camera đen trên Android 15", &["app/(tabs)/scan.tsx"]),
            ("feature", "Lịch sử chấm công theo tháng", &["app/(tabs)/history.tsx"]),
        ],
    },
];

fn model_of(agent: &str) -> Option<String> {
    match agent {
        "Claude Code" => Some("claude-opus-5-5"),
        "Cursor" => Some("cursor-auto"),
        "DeepSeek v4.1 flash" => Some("deepseek-v4.1-flash"),
        "Kiro" => Some("kiro-default"),
        _ => None,
    }
    .map(str::to_string)
}

/// Bộ sinh số giả ngẫu nhiên cố định hạt giống, để dữ liệu mẫu lần nào cũng giống nhau.
struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn f(&mut self) -> f64 {
        (self.next() % 1_000_000) as f64 / 1_000_000.0
    }
    fn range(&mut self, a: i64, b: i64) -> i64 {
        a + (self.next() % ((b - a + 1) as u64)) as i64
    }
    fn pick<'a, T>(&mut self, xs: &'a [T]) -> &'a T {
        &xs[(self.next() % xs.len() as u64) as usize]
    }
    fn hex(&mut self, n: usize) -> String {
        (0..n).map(|_| format!("{:x}", self.next() % 16)).collect()
    }
}

pub fn is_empty(conn: &Connection) -> Result<bool> {
    Ok(conn.query_row("SELECT NOT EXISTS(SELECT 1 FROM projects)", [], |r| r.get(0))?)
}

fn branch(goal: &str) -> String {
    let slug = slugify(goal);
    format!("feat/{}", slug.get(..24).unwrap_or(&slug).trim_end_matches('-'))
}

fn ymd(now: DateTime<Utc>, days: i64) -> String {
    (now.with_timezone(&Local) + Duration::days(days)).format("%Y-%m-%d").to_string()
}

pub fn seed(conn: &Connection, now: DateTime<Utc>) -> Result<()> {
    let mut rng = Rng(0x2026_1211_dead_beef);
    let tx = conn.unchecked_transaction()?;
    for def in DEFS {
        let deadline = def.deadline.map(|d| ymd(now, d));
        let p = ingest::create_project(
            &tx,
            def.name,
            Some(def.path),
            deadline.as_deref(),
            def.description,
            now - Duration::days(def.created),
        )?;
        tx.execute("UPDATE projects SET status = ?2 WHERE id = ?1", params![p.id, def.status])?;
        for (i, (title, due, done)) in def.milestones.iter().enumerate() {
            let done_at = done.then(|| iso(now + Duration::days(due.unwrap_or(0)) - Duration::hours(rng.range(1, 30))));
            tx.execute(
                "INSERT INTO milestones(project_id, title, due_date, done, done_at, sort) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![p.id, title, due.map(|d| ymd(now, d)), done, done_at, i as i64 + 1],
            )?;
        }

        let mut days = def.days.to_vec();
        days.sort_by(|a, b| b.cmp(a));
        for d in days {
            let start = if d == 0 {
                now - Duration::minutes(rng.range(200, 300))
            } else {
                let day = (now.with_timezone(&Local) - Duration::days(d)).date_naive();
                let at = day.and_hms_opt(rng.range(8, 20) as u32, rng.range(0, 59) as u32, 0).expect("giờ hợp lệ");
                Local.from_local_datetime(&at).earliest().map(|t| t.with_timezone(&Utc)).unwrap_or(now)
            };
            let agent = *rng.pick(def.agents);
            let goal_items: Vec<&Item> = def.items.iter().filter(|i| i.0 != "note" && i.0 != "edit").collect();
            let goal = rng.pick(&goal_items).1;
            let (sid, _) = ingest::start_session(
                &tx,
                &StartInput {
                    project: Some(p.slug.clone()),
                    agent: agent.into(),
                    model: model_of(agent),
                    branch: Some(if rng.f() < 0.6 { branch(goal) } else { "main".into() }),
                    goal: Some(goal.into()),
                    ..Default::default()
                },
                20,
                start,
            )?;
            let n = rng.range(3, 9);
            let mut t = start + Duration::minutes(rng.range(1, 4));
            let mut last = t;
            for _ in 0..n {
                log(&tx, def, &mut rng, sid, t)?;
                last = t;
                t += Duration::minutes(rng.range(3, 14));
            }
            let committed = d > 1 || rng.f() < 0.4;
            ingest::end_session(
                &tx,
                &EndInput {
                    session_id: Some(sid),
                    summary: committed.then(|| format!("Hoàn thành: {}.", goal.to_lowercase())),
                    commit_hash: committed.then(|| rng.hex(7)),
                    ..Default::default()
                },
                last + Duration::minutes(rng.range(1, 5)),
            )?;
        }

        if let Some((agent, minutes, goal)) = def.running {
            let start = now - Duration::minutes(minutes);
            let (sid, _) = ingest::start_session(
                &tx,
                &StartInput {
                    project: Some(p.slug.clone()),
                    agent: agent.into(),
                    model: model_of(agent),
                    branch: Some(branch(goal)),
                    goal: Some(goal.into()),
                    ..Default::default()
                },
                20,
                start,
            )?;
            let n = rng.range(5, 8);
            let end = now - Duration::minutes(rng.range(1, 3));
            let first = start + Duration::minutes(2);
            let step = (end - first) / n as i32;
            for i in 0..n {
                log(&tx, def, &mut rng, sid, first + step * i as i32)?;
            }
        }
    }
    tx.commit()?;
    Ok(())
}

fn log(conn: &Connection, def: &Def, rng: &mut Rng, session_id: i64, at: DateTime<Utc>) -> Result<()> {
    let build_cmd = def.test_cmd.split(" test").next().unwrap_or(def.test_cmd).to_string() + " build";
    let (kind, title, detail, files): (&str, String, Option<String>, Vec<&str>) = if rng.f() < 0.68 {
        let (k, t, f) = *rng.pick(def.items);
        (k, t.to_string(), None, f.to_vec())
    } else {
        let r = rng.f();
        if r < 0.5 {
            ("test", format!("Chạy test — {} đạt", rng.range(12, 140)), Some(def.test_cmd.into()), vec![])
        } else if r < 0.8 {
            ("command", "Build kiểm tra".into(), Some(build_cmd), vec![])
        } else {
            ("command", "Cài thư viện".into(), Some("npm i zod".into()), vec!["package.json"])
        }
    };
    let files = files
        .into_iter()
        .map(|path| FileInput {
            path: format!("{}\\{}", def.path, path.replace('/', "\\")),
            added: rng.range(2, 90),
            removed: if rng.f() < 0.3 { 0 } else { rng.range(1, 35) },
            diff: None,
        })
        .collect();
    ingest::log_event(
        conn,
        &EventInput {
            session_id: Some(session_id),
            agent: String::new(),
            kind: kind.into(),
            title,
            detail,
            files,
            source: Some(if rng.f() < 0.3 { "hook" } else { "mcp" }.into()),
            ..Default::default()
        },
        false,
        20,
        at,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::open_in_memory;
    use crate::queries::{list_projects, running_threshold, stats};

    #[test]
    fn seed_builds_consistent_demo_data() {
        let c = open_in_memory().unwrap();
        let now = Utc::now();
        assert!(is_empty(&c).unwrap());
        seed(&c, now).unwrap();
        assert!(!is_empty(&c).unwrap());

        let th = running_threshold(now, 20);
        let projects = list_projects(&c, &th).unwrap();
        assert_eq!(projects.len(), DEFS.len());
        let running: Vec<_> = projects.iter().filter(|p| p.running).map(|p| p.slug.as_str()).collect();
        assert_eq!(running.len(), 2, "HRM + Shop Admin có phiên đang chạy: {running:?}");
        let s = stats(&c, now, &th).unwrap();
        assert_eq!(s.running_sessions, 2);
        assert!(s.uncommitted_files > 0);
        // File được lưu tương đối so với thư mục dự án.
        let abs: i64 = c.query_row("SELECT COUNT(*) FROM event_files WHERE path LIKE 'D:%'", [], |r| r.get(0)).unwrap();
        assert_eq!(abs, 0);
    }
}
