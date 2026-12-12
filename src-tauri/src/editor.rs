//! Mở file trong VS Code đúng dòng (SPEC §5.3): dùng lệnh `code -g file:dòng` nếu tìm thấy,
//! không thì mở liên kết `vscode://file/...` (VS Code tự đăng ký khi cài).

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use crate::error::{Result, invalid};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn no_window(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// `code.cmd` trên PATH, hoặc ở chỗ cài mặc định của VS Code cho người dùng.
fn find_code() -> Option<PathBuf> {
    let names: &[&str] = if cfg!(windows) { &["code.cmd"] } else { &["code"] };
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            for name in names {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from)?;
    let candidate = local.join("Programs").join("Microsoft VS Code").join("bin").join("code.cmd");
    candidate.is_file().then_some(candidate)
}

/// `vscode://file/D:/a%20b/x.ts:12`
pub fn vscode_url(file: &Path, line: u32) -> String {
    let path = file.to_string_lossy().replace('\\', "/");
    let mut out = String::from("vscode://file/");
    for b in path.trim_start_matches('/').bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'/' | b':' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out.push_str(&format!(":{line}"));
    out
}

/// Đường dẫn file của một thao tác: tuyệt đối giữ nguyên, tương đối thì tính từ thư mục dự án.
pub fn resolve(project_path: Option<&str>, file: &str) -> Result<PathBuf> {
    let p = Path::new(file);
    let full = if p.is_absolute() {
        p.to_path_buf()
    } else {
        let root = project_path.filter(|r| !r.trim().is_empty()).ok_or_else(|| invalid("Dự án chưa có thư mục, không biết file nằm ở đâu"))?;
        Path::new(root).join(p)
    };
    if !full.exists() {
        return Err(invalid(format!("File không còn trên máy: {}", full.display())));
    }
    Ok(full)
}

pub fn open(file: &Path, line: Option<u32>) -> Result<()> {
    let line = line.unwrap_or(1).max(1);
    if let Some(code) = find_code() {
        let target = format!("{}:{line}", file.display());
        let spawned = no_window(Command::new(&code).arg("-g").arg(&target))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
        if spawned.is_ok() {
            return Ok(());
        }
    }
    let url = vscode_url(file, line);
    #[cfg(windows)]
    let spawned = no_window(Command::new("rundll32").args(["url.dll,FileProtocolHandler", &url])).spawn();
    #[cfg(target_os = "macos")]
    let spawned = Command::new("open").arg(&url).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let spawned = Command::new("xdg-open").arg(&url).spawn();
    spawned.map(|_| ()).map_err(|e| invalid(format!("Không mở được VS Code: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_escapes_spaces_and_unicode() {
        assert_eq!(vscode_url(Path::new(r"D:\a b\kiểm.ts"), 12), "vscode://file/D:/a%20b/ki%E1%BB%83m.ts:12");
    }

    #[test]
    fn resolve_relative_needs_project_and_existing_file() {
        let dir = std::env::temp_dir();
        assert!(resolve(None, "x.ts").is_err());
        assert!(resolve(Some(&dir.to_string_lossy()), "khong-co-file-nay.ts").is_err());
        let f = dir.join(format!("atl-editor-{}.txt", std::process::id()));
        std::fs::write(&f, "x").unwrap();
        let name = f.file_name().unwrap().to_string_lossy().into_owned();
        assert_eq!(resolve(Some(&dir.to_string_lossy()), &name).unwrap(), dir.join(&name));
        let _ = std::fs::remove_file(f);
    }
}
