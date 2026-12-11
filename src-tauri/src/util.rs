//! Tiện ích thời gian, chuỗi, đường dẫn.

use chrono::{DateTime, Local, SecondsFormat, TimeZone, Utc};

/// Dạng lưu trong DB: `2026-12-11T08:15:30.123Z`. Cùng độ dài, cùng múi giờ,
/// nên so sánh chuỗi cũng là so sánh thời gian.
pub fn iso(t: DateTime<Utc>) -> String {
    t.to_rfc3339_opts(SecondsFormat::Millis, true)
}

#[allow(dead_code)] // máy chủ HTTP (P3) dùng để đọc mốc thời gian agent gửi lên
pub fn parse_ts(s: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(s).ok().map(|t| t.with_timezone(&Utc))
}

/// 0h hôm nay theo giờ máy, đổi sang UTC — mốc cho "hôm nay".
pub fn local_midnight(now: DateTime<Utc>) -> DateTime<Utc> {
    let day = now.with_timezone(&Local).date_naive();
    Local
        .from_local_datetime(&day.and_hms_opt(0, 0, 0).expect("0h hợp lệ"))
        .earliest()
        .map(|t| t.with_timezone(&Utc))
        .unwrap_or(now)
}

/// "Kho tài liệu nội bộ" → "kho-tai-lieu-noi-bo".
pub fn slugify(name: &str) -> String {
    let ascii = deunicode::deunicode(name).to_lowercase();
    let mut out = String::with_capacity(ascii.len());
    for ch in ascii.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let s = out.trim_matches('-').to_string();
    if s.is_empty() { "du-an".into() } else { s }
}

/// Chuẩn hoá để so khớp: `\` → `/`, chữ thường, bỏ `/` cuối (SPEC §10).
pub fn norm_path(p: &str) -> String {
    p.trim().replace('\\', "/").trim_end_matches('/').to_lowercase()
}

/// Tên thư mục cuối của một đường dẫn.
pub fn dir_name(p: &str) -> String {
    p.trim()
        .replace('\\', "/")
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or("")
        .to_string()
}

/// Đường dẫn file tương đối so với thư mục dự án nếu nằm trong đó; luôn dùng `/`.
pub fn relativize(file: &str, root: Option<&str>) -> String {
    let f = file.trim().replace('\\', "/");
    if let Some(root) = root {
        let r = norm_path(root);
        if !r.is_empty() && f.to_lowercase().starts_with(&(r.clone() + "/")) {
            return f[r.len() + 1..].to_string();
        }
    }
    f
}

pub fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    getrandom::fill(&mut buf).expect("không lấy được số ngẫu nhiên từ hệ điều hành");
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugify_vietnamese() {
        assert_eq!(slugify("Kho tài liệu nội bộ"), "kho-tai-lieu-noi-bo");
        assert_eq!(slugify("HRM Webhook Engine"), "hrm-webhook-engine");
        assert_eq!(slugify("Đồng bộ — ERP!"), "dong-bo-erp");
        assert_eq!(slugify("!!!"), "du-an");
    }

    #[test]
    fn paths() {
        assert_eq!(norm_path(r"D:\Code\Shop\"), "d:/code/shop");
        assert_eq!(dir_name(r"D:\code\shop-admin\"), "shop-admin");
        assert_eq!(relativize(r"D:\Code\Shop\src\a.ts", Some(r"d:\code\shop")), "src/a.ts");
        assert_eq!(relativize("src/a.ts", Some(r"d:\code\shop")), "src/a.ts");
        assert_eq!(relativize(r"E:\other\b.ts", Some(r"d:\code\shop")), "E:/other/b.ts");
    }

    #[test]
    fn iso_roundtrip_sorts() {
        let a = parse_ts("2026-12-11T08:00:00Z").unwrap();
        let b = parse_ts("2026-12-11T15:00:00+07:00").unwrap();
        assert_eq!(iso(a), "2026-12-11T08:00:00.000Z");
        assert_eq!(iso(a), iso(b));
    }
}
