/// Mica cần Windows 11 (build 22000 trở lên). Trên Windows 10 cửa sổ trong suốt
/// nhưng không có hiệu ứng, nên giao diện tự vẽ nền gradient ("fake-mica").
#[cfg(windows)]
pub fn supports_mica() -> bool {
    windows_version::OsVersion::current().build >= 22000
}

#[cfg(not(windows))]
pub fn supports_mica() -> bool {
    false
}
