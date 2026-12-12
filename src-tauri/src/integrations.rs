//! Cài / gỡ Agent Timeline vào các công cụ agent phổ biến (SPEC §4.6): ghi mục MCP
//! `agent-timeline` vào file cấu hình toàn máy của từng công cụ, riêng Claude Code thêm hook.
//!
//! Nguyên tắc: chỉ đụng tới mục của mình, giữ nguyên mọi thứ khác; sao lưu file trước khi ghi
//! (`<file>.agent-timeline.bak`), ghi qua file tạm rồi đổi tên; file không đọc được (JSON có
//! chú thích, TOML lỗi) thì báo lỗi chứ không ghi đè.

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::error::{Result, invalid};

pub const SERVER: &str = "agent-timeline";
const SCRIPT_FILE: &str = "agent-timeline-mcp.mjs";
const BACKUP_SUFFIX: &str = ".agent-timeline.bak";
const CLAUDE_MATCHER: &str = "Edit|Write|MultiEdit|NotebookEdit|Bash";
/// PreToolUse chụp nội dung file trước khi tool chạy để PostToolUse có diff thật, kể cả file sửa qua Bash.
const CLAUDE_EVENTS: [&str; 4] = ["UserPromptSubmit", "PreToolUse", "PostToolUse", "SessionEnd"];

/// Môi trường máy: thư mục người dùng, đường dẫn script, lệnh node.
#[derive(Debug, Clone)]
pub struct Env {
    pub home: PathBuf,
    /// %APPDATA% (Roaming)
    pub appdata: PathBuf,
    /// %LOCALAPPDATA%
    pub local_appdata: PathBuf,
    /// Đường dẫn vật lý tới `agent-timeline-mcp.mjs`.
    pub script: String,
    /// `node` hoặc đường dẫn tuyệt đối tới node.exe.
    pub node: String,
    /// Thư mục các dự án, để phát hiện hook Claude Code riêng của dự án (ghi trùng).
    pub project_paths: Vec<String>,
}

impl Env {
    pub fn detect(script: String, project_paths: Vec<String>) -> Env {
        let var = |k: &str| std::env::var_os(k).map(PathBuf::from);
        let home = var("USERPROFILE").or_else(|| var("HOME")).unwrap_or_default();
        Env {
            appdata: var("APPDATA").unwrap_or_else(|| home.join("AppData").join("Roaming")),
            local_appdata: var("LOCALAPPDATA").unwrap_or_else(|| home.join("AppData").join("Local")),
            home,
            script,
            node: find_node().unwrap_or_else(|| "node".into()),
            project_paths,
        }
    }
}

/// Đường dẫn node.exe trên PATH, để agent mở từ Start menu (PATH khác terminal) vẫn chạy được.
fn find_node() -> Option<String> {
    let path = std::env::var_os("PATH")?;
    let names: &[&str] = if cfg!(windows) { &["node.exe"] } else { &["node"] };
    for dir in std::env::split_paths(&path) {
        for name in names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(dunce::canonicalize(&candidate).unwrap_or(candidate).to_string_lossy().into_owned());
            }
        }
    }
    None
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Format {
    /// `{"mcpServers": {name: {command, args, env}}}`: Cursor, Gemini CLI, Antigravity, Windsurf, Claude Desktop.
    McpServers,
    /// `~/.claude.json` (mcpServers, `type: "stdio"`) + hook trong `~/.claude/settings.json`.
    ClaudeCode,
    /// `{"servers": {name: {type: "stdio", command, args, env}}}`
    VsCode,
    /// `{"mcp": {name: {type: "local", command: [..], environment}}}` (hoặc `mcp.servers` ở schema 2.x)
    OpenCode,
    /// `~/.codex/config.toml`: `[mcp_servers.<name>]`
    Codex,
}

struct Target {
    id: &'static str,
    name: &'static str,
    agent: &'static str,
    format: Format,
}

const TARGETS: &[Target] = &[
    Target { id: "claude-code", name: "Claude Code", agent: "Claude Code", format: Format::ClaudeCode },
    Target { id: "codex", name: "Codex", agent: "Codex", format: Format::Codex },
    Target { id: "cursor", name: "Cursor", agent: "Cursor", format: Format::McpServers },
    Target { id: "vscode", name: "VS Code (Copilot)", agent: "GitHub Copilot", format: Format::VsCode },
    Target { id: "opencode", name: "OpenCode", agent: "OpenCode", format: Format::OpenCode },
    Target { id: "gemini-cli", name: "Gemini CLI", agent: "Gemini CLI", format: Format::McpServers },
    Target { id: "antigravity", name: "Antigravity", agent: "Antigravity", format: Format::McpServers },
    Target { id: "windsurf", name: "Windsurf", agent: "Windsurf", format: Format::McpServers },
    Target { id: "claude-desktop", name: "Claude Desktop", agent: "Claude Desktop", format: Format::McpServers },
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    /// Không thấy công cụ trên máy.
    Absent,
    /// Có công cụ, chưa cài.
    Missing,
    Installed,
    /// Đã cài nhưng trỏ tới script cũ hoặc thiếu một phần (vd. hook).
    Outdated,
    /// File cấu hình không đọc được.
    Error,
}

#[derive(Debug, Clone, Serialize)]
pub struct Integration {
    pub id: &'static str,
    pub name: &'static str,
    /// Tên agent ghi trên timeline (ATL_AGENT), để giao diện ghép với "lần cuối thấy".
    pub agent: &'static str,
    pub config_path: String,
    pub state: State,
    /// Chi tiết ngắn: "MCP: đã cài · Hook: chưa cài", "đang ghim dự án x"…
    pub detail: Option<String>,
    /// Cảnh báo, vd. dự án có hook riêng sẽ ghi trùng.
    pub warning: Option<String>,
    /// Ghi tự động được (hook) hay chỉ MCP (agent phải tự gọi tool).
    pub hooks: bool,
}

/// Bản xem trước: file nào sẽ đổi, nội dung mục sẽ ghi.
#[derive(Debug, Clone, Serialize)]
pub struct Preview {
    pub files: Vec<String>,
    pub snippet: String,
    pub notes: Vec<String>,
}

fn target(id: &str) -> Result<&'static Target> {
    TARGETS.iter().find(|t| t.id == id).ok_or_else(|| invalid(format!("Không biết công cụ “{id}”")))
}

fn config_path(t: &Target, env: &Env) -> PathBuf {
    let h = &env.home;
    match t.id {
        "claude-code" => h.join(".claude.json"),
        "codex" => h.join(".codex").join("config.toml"),
        "cursor" => h.join(".cursor").join("mcp.json"),
        "vscode" => env.appdata.join("Code").join("User").join("mcp.json"),
        "opencode" => h.join(".config").join("opencode").join("opencode.json"),
        "gemini-cli" => h.join(".gemini").join("settings.json"),
        "antigravity" => {
            let current = h.join(".gemini").join("config").join("mcp_config.json");
            let legacy = h.join(".gemini").join("antigravity").join("mcp_config.json");
            if !current.exists() && legacy.exists() { legacy } else { current }
        }
        "windsurf" => h.join(".codeium").join("windsurf").join("mcp_config.json"),
        "claude-desktop" => claude_desktop_dir(env).join("claude_desktop_config.json"),
        _ => unreachable!("mọi id đều có trong TARGETS"),
    }
}

/// Claude Desktop bản Microsoft Store/MSIX lưu cấu hình trong thư mục ảo của gói.
fn claude_desktop_dir(env: &Env) -> PathBuf {
    let packages = env.local_appdata.join("Packages");
    if let Ok(entries) = fs::read_dir(&packages) {
        for e in entries.flatten() {
            if e.file_name().to_string_lossy().starts_with("Claude_") {
                let dir = e.path().join("LocalCache").join("Roaming").join("Claude");
                if dir.is_dir() {
                    return dir;
                }
            }
        }
    }
    env.appdata.join("Claude")
}

fn detected(t: &Target, env: &Env, path: &Path) -> bool {
    let h = &env.home;
    path.exists()
        || match t.id {
            "claude-code" => h.join(".claude").is_dir(),
            "codex" => h.join(".codex").is_dir(),
            "cursor" => h.join(".cursor").is_dir(),
            "vscode" => env.appdata.join("Code").join("User").is_dir(),
            "opencode" => h.join(".config").join("opencode").is_dir(),
            "gemini-cli" => false,
            "antigravity" => ["antigravity", "antigravity-ide", "antigravity-cli"].iter().any(|d| h.join(".gemini").join(d).is_dir()),
            "windsurf" => h.join(".codeium").join("windsurf").is_dir(),
            "claude-desktop" => path.parent().is_some_and(Path::is_dir),
            _ => false,
        }
}

// ---------------- Đọc / ghi file ----------------

fn read_text(path: &Path) -> Result<Option<String>> {
    match fs::read_to_string(path) {
        Ok(s) => Ok(Some(s.trim_start_matches('\u{feff}').to_owned())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(invalid(format!("Không đọc được {}: {e}", path.display()))),
    }
}

fn read_json(path: &Path) -> Result<Value> {
    let Some(text) = read_text(path)? else { return Ok(Value::Object(Map::new())) };
    if text.trim().is_empty() {
        return Ok(Value::Object(Map::new()));
    }
    match serde_json::from_str::<Value>(&text) {
        Ok(v @ Value::Object(_)) => Ok(v),
        Ok(_) => Err(invalid(format!("{} không phải một object JSON", path.display()))),
        Err(e) => Err(invalid(format!(
            "Không đọc được {} ({e}). File có chú thích hoặc dấu phẩy thừa thì app không ghi đè được, hãy dùng Sao chép cấu hình.",
            path.display()
        ))),
    }
}

/// Sao lưu (nếu file đã có) rồi ghi qua file tạm cùng thư mục và đổi tên.
fn write_atomic(path: &Path, content: &str) -> Result<()> {
    let io = |e: std::io::Error| invalid(format!("Không ghi được {}: {e}", path.display()));
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(io)?;
    }
    if path.exists() {
        let mut backup = path.as_os_str().to_owned();
        backup.push(BACKUP_SUFFIX);
        fs::copy(path, PathBuf::from(backup)).map_err(io)?;
    }
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(format!(".tmp{}", std::process::id()));
    let tmp = PathBuf::from(tmp);
    fs::write(&tmp, content).map_err(io)?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        io(e)
    })
}

fn write_json(path: &Path, value: &Value) -> Result<()> {
    let mut text = serde_json::to_string_pretty(value).map_err(|e| invalid(e.to_string()))?;
    text.push('\n');
    write_atomic(path, &text)
}

fn same_path(a: &str, b: &str) -> bool {
    let n = |s: &str| s.trim().replace('/', "\\").to_lowercase();
    n(a) == n(b)
}

fn is_node(cmd: &str) -> bool {
    Path::new(cmd.trim()).file_stem().is_some_and(|s| s.eq_ignore_ascii_case("node"))
}

// ---------------- JSON: mục MCP ----------------

/// Đường tới object chứa các server trong file.
fn container_keys(t: &Target, root: &Value) -> Vec<&'static str> {
    match t.format {
        Format::VsCode => vec!["servers"],
        Format::OpenCode => {
            if root.pointer("/mcp/servers").is_some_and(Value::is_object) { vec!["mcp", "servers"] } else { vec!["mcp"] }
        }
        _ => vec!["mcpServers"],
    }
}

fn container<'a>(root: &'a Value, keys: &[&str]) -> Option<&'a Map<String, Value>> {
    let mut v = root;
    for k in keys {
        v = v.get(*k)?;
    }
    v.as_object()
}

fn container_mut<'a>(root: &'a mut Value, keys: &[&str]) -> Result<&'a mut Map<String, Value>> {
    let mut v = root;
    for k in keys {
        let obj = v.as_object_mut().ok_or_else(|| invalid(format!("Mục “{k}” trong file cấu hình không phải object")))?;
        v = obj.entry(k.to_string()).or_insert_with(|| Value::Object(Map::new()));
    }
    v.as_object_mut().ok_or_else(|| invalid("Mục chứa danh sách server không phải object"))
}

/// Các chuỗi lệnh của một mục (command + args) để tìm đường dẫn script.
fn entry_strings(t: &Target, entry: &Value) -> Vec<String> {
    let arr = |v: Option<&Value>| -> Vec<String> {
        v.and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_owned)).collect()).unwrap_or_default()
    };
    match t.format {
        Format::OpenCode => arr(entry.get("command")),
        _ => {
            let mut out = arr(entry.get("args"));
            if let Some(c) = entry.get("command").and_then(Value::as_str) {
                out.push(c.to_owned());
            }
            out
        }
    }
}

fn env_key(t: &Target) -> &'static str {
    if t.format == Format::OpenCode { "environment" } else { "env" }
}

fn entry_state(t: &Target, env: &Env, entry: Option<&Value>) -> (State, Option<String>) {
    let Some(entry) = entry else { return (State::Missing, None) };
    let strings = entry_strings(t, entry);
    let state = if strings.iter().any(|s| same_path(s, &env.script)) { State::Installed } else { State::Outdated };
    let pinned = entry.get(env_key(t)).and_then(|e| e.get("ATL_PROJECT")).and_then(Value::as_str);
    let detail = match (state, pinned) {
        (State::Outdated, _) => Some("trỏ tới script cũ, bấm Cập nhật".to_owned()),
        (_, Some(p)) => Some(format!("đang ghim dự án “{p}” (ATL_PROJECT)")),
        _ => None,
    };
    (state, detail)
}

/// Mục mới, hoặc cập nhật mục cũ: đổi lệnh/script, giữ các khoá và biến môi trường khác.
fn merged_entry(t: &Target, env: &Env, old: Option<&Value>) -> Value {
    let mut entry = old.and_then(Value::as_object).cloned().unwrap_or_default();
    let old_cmd = match t.format {
        Format::OpenCode => entry.get("command").and_then(Value::as_array).and_then(|a| a.first()).and_then(Value::as_str),
        _ => entry.get("command").and_then(Value::as_str),
    };
    let node = old_cmd.filter(|c| is_node(c)).map(str::to_owned).unwrap_or_else(|| env.node.clone());
    match t.format {
        Format::OpenCode => {
            entry.insert("type".into(), json!("local"));
            entry.insert("command".into(), json!([node, env.script]));
            if root_is_v2(t, old) {
                entry.remove("enabled");
            } else {
                entry.insert("enabled".into(), json!(true));
            }
        }
        Format::ClaudeCode | Format::VsCode => {
            entry.insert("type".into(), json!("stdio"));
            entry.insert("command".into(), json!(node));
            entry.insert("args".into(), json!([env.script]));
        }
        _ => {
            entry.insert("command".into(), json!(node));
            entry.insert("args".into(), json!([env.script]));
        }
    }
    let key = env_key(t);
    let vars = entry.entry(key.to_string()).or_insert_with(|| Value::Object(Map::new()));
    if let Some(vars) = vars.as_object_mut() {
        vars.entry("ATL_AGENT".to_string()).or_insert_with(|| json!(t.agent));
    } else {
        *vars = json!({ "ATL_AGENT": t.agent });
    }
    // Thứ tự dễ đọc: type, command, args, env.
    let mut ordered = Map::new();
    for k in ["type", "command", "args", key, "enabled"] {
        if let Some(v) = entry.remove(k) {
            ordered.insert(k.to_owned(), v);
        }
    }
    ordered.extend(entry);
    Value::Object(ordered)
}

/// OpenCode 2.x dùng `disabled` thay cho `enabled`; mục cũ có `disabled` thì coi như schema 2.x.
fn root_is_v2(t: &Target, old: Option<&Value>) -> bool {
    t.format == Format::OpenCode && old.is_some_and(|o| o.get("disabled").is_some())
}

// ---------------- Claude Code: hook ----------------

fn claude_settings_path(env: &Env) -> PathBuf {
    env.home.join(".claude").join("settings.json")
}

fn fwd(s: &str) -> String {
    s.replace('\\', "/")
}

/// Lệnh hook: dấu "/" chạy được cả khi Claude Code gọi qua Git Bash lẫn cmd.
fn hook_command(env: &Env) -> String {
    let node = if env.node == "node" { "node".to_owned() } else { format!("\"{}\"", fwd(&env.node)) };
    format!("{node} \"{}\" hook", fwd(&env.script))
}

fn is_our_hook(h: &Value) -> bool {
    h.get("command").and_then(Value::as_str).is_some_and(|c| {
        let c = c.to_lowercase();
        c.contains(SCRIPT_FILE) && c.trim_end().ends_with(" hook")
    })
}

fn hooks_state(env: &Env, settings: &Value) -> State {
    let mut ours = 0;
    let mut current = 0;
    let script = fwd(&env.script).to_lowercase();
    for event in CLAUDE_EVENTS {
        let groups = settings.pointer(&format!("/hooks/{event}")).and_then(Value::as_array);
        let hooks = groups.into_iter().flatten().filter_map(|g| g.get("hooks").and_then(Value::as_array)).flatten();
        let mut has_current = false;
        for h in hooks.filter(|h| is_our_hook(h)) {
            ours += 1;
            let cmd = h.get("command").and_then(Value::as_str).unwrap_or_default();
            has_current |= fwd(cmd).to_lowercase().contains(&script);
        }
        current += has_current as usize;
    }
    match (ours, current) {
        (0, _) => State::Missing,
        (_, c) if c == CLAUDE_EVENTS.len() => State::Installed,
        _ => State::Outdated,
    }
}

/// Bỏ mọi hook của Agent Timeline (nhóm rỗng sau khi bỏ cũng xoá); `add` thì thêm nhóm mới.
fn rewrite_hooks(env: &Env, settings: &mut Value, add: bool) -> Result<()> {
    let root = settings.as_object_mut().ok_or_else(|| invalid("~/.claude/settings.json không phải object"))?;
    let hooks = root.entry("hooks".to_string()).or_insert_with(|| Value::Object(Map::new()));
    let hooks = hooks.as_object_mut().ok_or_else(|| invalid("Mục “hooks” không phải object"))?;
    for event in CLAUDE_EVENTS {
        let mut groups: Vec<Value> = hooks.get(event).and_then(Value::as_array).cloned().unwrap_or_default();
        groups.retain_mut(|g| {
            let Some(list) = g.get_mut("hooks").and_then(Value::as_array_mut) else { return true };
            let before = list.len();
            list.retain(|h| !is_our_hook(h));
            !(list.is_empty() && before > 0)
        });
        if add {
            let hook = json!({ "type": "command", "command": hook_command(env), "timeout": 10 });
            groups.push(if event == "PreToolUse" || event == "PostToolUse" {
                json!({ "matcher": CLAUDE_MATCHER, "hooks": [hook] })
            } else {
                json!({ "hooks": [hook] })
            });
        }
        if groups.is_empty() {
            hooks.remove(event);
        } else {
            hooks.insert(event.to_owned(), Value::Array(groups));
        }
    }
    if hooks.is_empty() {
        root.remove("hooks");
    }
    Ok(())
}

/// Dự án có hook Agent Timeline riêng (sẽ ghi trùng khi đã có hook toàn máy).
fn projects_with_hooks(env: &Env) -> Vec<String> {
    let mut out = vec![];
    for p in &env.project_paths {
        let dir = Path::new(p).join(".claude");
        let has = ["settings.json", "settings.local.json"].iter().any(|f| {
            read_json(&dir.join(f)).is_ok_and(|v| {
                v.get("hooks").and_then(Value::as_object).is_some_and(|h| {
                    h.values().filter_map(Value::as_array).flatten().filter_map(|g| g.get("hooks").and_then(Value::as_array)).flatten().any(is_our_hook)
                })
            })
        });
        if has {
            out.push(p.clone());
        }
    }
    out
}

// ---------------- Codex: TOML ----------------

fn read_toml(path: &Path) -> Result<toml_edit::DocumentMut> {
    let text = read_text(path)?.unwrap_or_default();
    text.parse::<toml_edit::DocumentMut>()
        .map_err(|e| invalid(format!("Không đọc được {} (TOML lỗi: {}). App không ghi đè.", path.display(), e.message())))
}

fn codex_entry(doc: &toml_edit::DocumentMut) -> Option<&dyn toml_edit::TableLike> {
    doc.get("mcp_servers")?.as_table_like()?.get(SERVER)?.as_table_like()
}

fn codex_state(env: &Env, doc: &toml_edit::DocumentMut) -> (State, Option<String>) {
    let Some(entry) = codex_entry(doc) else { return (State::Missing, None) };
    let mut strings: Vec<String> = entry
        .get("args")
        .and_then(|a| a.as_array())
        .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect())
        .unwrap_or_default();
    if let Some(c) = entry.get("command").and_then(|c| c.as_str()) {
        strings.push(c.to_owned());
    }
    let state = if strings.iter().any(|s| same_path(s, &env.script)) { State::Installed } else { State::Outdated };
    let pinned = entry.get("env").and_then(|e| e.as_table_like()).and_then(|e| e.get("ATL_PROJECT")).and_then(|v| v.as_str());
    let detail = match (state, pinned) {
        (State::Outdated, _) => Some("trỏ tới script cũ, bấm Cập nhật".to_owned()),
        (_, Some(p)) => Some(format!("đang ghim dự án “{p}” (ATL_PROJECT)")),
        _ => None,
    };
    (state, detail)
}

fn codex_install(env: &Env, doc: &mut toml_edit::DocumentMut, t: &Target) -> Result<()> {
    use toml_edit::{Array, Item, Table, value};
    let servers = doc.entry("mcp_servers").or_insert_with(|| {
        let mut t = Table::new();
        t.set_implicit(true);
        Item::Table(t)
    });
    let servers = servers.as_table_like_mut().ok_or_else(|| invalid("Mục mcp_servers trong config.toml không phải bảng"))?;
    let entry = servers.entry(SERVER).or_insert(Item::Table(Table::new()));
    let entry = entry.as_table_like_mut().ok_or_else(|| invalid("Mục mcp_servers.agent-timeline không phải bảng"))?;
    let node = entry.get("command").and_then(|c| c.as_str()).filter(|c| is_node(c)).map(str::to_owned).unwrap_or_else(|| env.node.clone());
    entry.insert("command", value(node));
    let mut args = Array::new();
    args.push(env.script.as_str());
    entry.insert("args", value(args));
    if entry.get("env").and_then(|e| e.as_table_like()).is_none() {
        entry.insert("env", Item::Table(Table::new()));
    }
    let vars = entry.get_mut("env").and_then(|e| e.as_table_like_mut()).ok_or_else(|| invalid("Mục env không phải bảng"))?;
    if vars.get("ATL_AGENT").is_none() {
        vars.insert("ATL_AGENT", value(t.agent));
    }
    Ok(())
}

fn codex_uninstall(doc: &mut toml_edit::DocumentMut) {
    if let Some(servers) = doc.get_mut("mcp_servers").and_then(|s| s.as_table_like_mut()) {
        servers.remove(SERVER);
    }
}

// ---------------- API ----------------

fn status_of(t: &'static Target, env: &Env) -> Integration {
    let path = config_path(t, env);
    let mut it = Integration {
        id: t.id,
        name: t.name,
        agent: t.agent,
        config_path: path.to_string_lossy().into_owned(),
        state: State::Absent,
        detail: None,
        warning: None,
        hooks: t.format == Format::ClaudeCode,
    };
    if !detected(t, env, &path) {
        return it;
    }
    let result: Result<(State, Option<String>)> = (|| match t.format {
        Format::Codex => Ok(codex_state(env, &read_toml(&path)?)),
        Format::ClaudeCode => {
            let root = read_json(&path)?;
            let (mcp, pinned) = entry_state(t, env, container(&root, &["mcpServers"]).and_then(|c| c.get(SERVER)));
            let hooks = hooks_state(env, &read_json(&claude_settings_path(env))?);
            let label = |s: State| match s {
                State::Installed => "đã cài",
                State::Outdated => "cần cập nhật",
                _ => "chưa cài",
            };
            let state = match (mcp, hooks) {
                (State::Installed, State::Installed) => State::Installed,
                (State::Missing, State::Missing) => State::Missing,
                _ => State::Outdated,
            };
            let mut detail = format!("MCP: {} · Hook: {}", label(mcp), label(hooks));
            if let Some(p) = pinned.filter(|_| mcp == State::Installed) {
                detail.push_str(&format!(" · {p}"));
            }
            Ok((state, Some(detail)))
        }
        _ => {
            if t.format == Format::OpenCode && !path.exists() && path.with_extension("jsonc").exists() {
                return Err(invalid("OpenCode đang dùng opencode.jsonc (có chú thích): hãy dùng Sao chép cấu hình."));
            }
            let root = read_json(&path)?;
            Ok(entry_state(t, env, container(&root, &container_keys(t, &root)).and_then(|c| c.get(SERVER))))
        }
    })();
    match result {
        Ok((state, detail)) => {
            it.state = state;
            it.detail = detail;
        }
        Err(e) => {
            it.state = State::Error;
            it.detail = Some(e.to_string());
        }
    }
    if t.format == Format::ClaudeCode {
        let dup = projects_with_hooks(env);
        if !dup.is_empty() {
            it.warning = Some(format!(
                "{} có hook Agent Timeline riêng trong .claude/settings.json: khi đã cài hook toàn máy, mỗi thao tác sẽ bị ghi hai lần. Nên xoá khối hooks ở dự án.",
                dup.join(", ")
            ));
        }
    }
    it
}

pub fn list(env: &Env) -> Vec<Integration> {
    TARGETS.iter().map(|t| status_of(t, env)).collect()
}

pub fn preview(env: &Env, id: &str) -> Result<Preview> {
    let t = target(id)?;
    let path = config_path(t, env);
    let mut files = vec![path.to_string_lossy().into_owned()];
    let mut notes = vec![
        "Chỉ thêm hoặc sửa mục “agent-timeline”, giữ nguyên các cấu hình khác.".to_owned(),
        format!("File cũ được sao lưu thành …{BACKUP_SUFFIX} cạnh nó."),
    ];
    let snippet = match t.format {
        Format::Codex => {
            let doc = read_toml(&path)?;
            let mut fresh = toml_edit::DocumentMut::new();
            if let Some(entry) = codex_entry(&doc) {
                let mut table = toml_edit::Table::new();
                for (k, v) in entry.iter() {
                    table.insert(k, v.clone());
                }
                let servers = fresh.entry("mcp_servers").or_insert(toml_edit::Item::Table(toml_edit::Table::new()));
                if let Some(s) = servers.as_table_mut() {
                    s.set_implicit(true);
                    s.insert(SERVER, toml_edit::Item::Table(table));
                }
            }
            codex_install(env, &mut fresh, t)?;
            fresh.to_string().trim().to_owned()
        }
        _ => {
            let root = read_json(&path)?;
            let keys = if t.format == Format::ClaudeCode { vec!["mcpServers"] } else { container_keys(t, &root) };
            let entry = merged_entry(t, env, container(&root, &keys).and_then(|c| c.get(SERVER)));
            let mut out = json!({ SERVER: entry });
            for k in keys.iter().rev() {
                out = json!({ *k: out });
            }
            let mut s = serde_json::to_string_pretty(&out).unwrap_or_default();
            if t.format == Format::ClaudeCode {
                let settings = claude_settings_path(env);
                files.push(settings.to_string_lossy().into_owned());
                let mut hooks = json!({});
                rewrite_hooks(env, &mut hooks, true)?;
                s.push_str(&format!("\n\n// {}\n{}", settings.display(), serde_json::to_string_pretty(&hooks).unwrap_or_default()));
                notes.push("Hook toàn máy: mọi lần sửa file / chạy lệnh của Claude Code đều được ghi, dự án nhận theo thư mục.".to_owned());
            }
            s
        }
    };
    if t.format != Format::ClaudeCode {
        notes.push("Công cụ này chỉ có MCP: agent phải tự gọi tool (thêm Hướng dẫn cho agent vào AGENTS.md của dự án).".to_owned());
    }
    notes.push("Khởi động lại công cụ (hoặc mở phiên mới) để nhận cấu hình.".to_owned());
    Ok(Preview { files, snippet, notes })
}

pub fn install(env: &Env, id: &str) -> Result<Integration> {
    let t = target(id)?;
    let path = config_path(t, env);
    match t.format {
        Format::Codex => {
            let mut doc = read_toml(&path)?;
            codex_install(env, &mut doc, t)?;
            write_atomic(&path, &doc.to_string())?;
        }
        Format::ClaudeCode => {
            // Đọc cả hai trước khi ghi: một file lỗi thì không ghi file nào.
            let mut root = read_json(&path)?;
            let settings_path = claude_settings_path(env);
            let mut settings = read_json(&settings_path)?;
            let c = container_mut(&mut root, &["mcpServers"])?;
            let entry = merged_entry(t, env, c.get(SERVER));
            c.insert(SERVER.to_owned(), entry);
            rewrite_hooks(env, &mut settings, true)?;
            write_json(&path, &root)?;
            write_json(&settings_path, &settings)?;
        }
        _ => {
            let mut root = read_json(&path)?;
            let keys = container_keys(t, &root);
            let c = container_mut(&mut root, &keys)?;
            let entry = merged_entry(t, env, c.get(SERVER));
            c.insert(SERVER.to_owned(), entry);
            if t.format == Format::OpenCode {
                if let Some(obj) = root.as_object_mut() {
                    obj.entry("$schema".to_string()).or_insert_with(|| json!("https://opencode.ai/config.json"));
                }
            }
            write_json(&path, &root)?;
        }
    }
    Ok(status_of(t, env))
}

pub fn uninstall(env: &Env, id: &str) -> Result<Integration> {
    let t = target(id)?;
    let path = config_path(t, env);
    match t.format {
        Format::Codex => {
            if path.exists() {
                let mut doc = read_toml(&path)?;
                if codex_entry(&doc).is_some() {
                    codex_uninstall(&mut doc);
                    write_atomic(&path, &doc.to_string())?;
                }
            }
        }
        _ => {
            if path.exists() {
                let mut root = read_json(&path)?;
                let keys = if t.format == Format::ClaudeCode { vec!["mcpServers"] } else { container_keys(t, &root) };
                if container(&root, &keys).is_some_and(|c| c.contains_key(SERVER)) {
                    container_mut(&mut root, &keys)?.remove(SERVER);
                    write_json(&path, &root)?;
                }
            }
            if t.format == Format::ClaudeCode {
                let settings_path = claude_settings_path(env);
                if settings_path.exists() {
                    let mut settings = read_json(&settings_path)?;
                    if hooks_state(env, &settings) != State::Missing {
                        rewrite_hooks(env, &mut settings, false)?;
                        write_json(&settings_path, &settings)?;
                    }
                }
            }
        }
    }
    Ok(status_of(t, env))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(name: &str) -> Env {
        let root = std::env::temp_dir().join(format!("atl-integ-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        Env {
            appdata: root.join("Roaming"),
            local_appdata: root.join("Local"),
            home: root,
            script: r"C:\App Data\agent-timeline\agent-timeline-mcp.mjs".into(),
            node: r"C:\nodejs\node.exe".into(),
            project_paths: vec![],
        }
    }

    fn get(env: &Env, id: &str) -> Integration {
        list(env).into_iter().find(|i| i.id == id).unwrap()
    }

    #[test]
    fn json_tool_install_keeps_other_servers_and_uninstall_removes_only_ours() {
        let env = env("cursor");
        assert_eq!(get(&env, "cursor").state, State::Absent);
        let path = env.home.join(".cursor").join("mcp.json");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, r#"{"mcpServers":{"other":{"command":"x"}},"zeta":1,"alpha":2}"#).unwrap();
        assert_eq!(get(&env, "cursor").state, State::Missing);

        let it = install(&env, "cursor").unwrap();
        assert_eq!(it.state, State::Installed);
        let v: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(v["mcpServers"]["other"]["command"], "x");
        assert_eq!(v["mcpServers"][SERVER]["args"][0], env.script);
        assert_eq!(v["mcpServers"][SERVER]["env"]["ATL_AGENT"], "Cursor");
        let keys: Vec<_> = v.as_object().unwrap().keys().cloned().collect();
        assert_eq!(keys, ["mcpServers", "zeta", "alpha"], "giữ thứ tự khoá");
        assert!(path.with_file_name(format!("mcp.json{BACKUP_SUFFIX}")).exists(), "có bản sao lưu");

        // Script đổi chỗ (cài lại app) → cần cập nhật; cập nhật giữ biến môi trường người dùng thêm.
        let mut moved = env.clone();
        moved.script = r"D:\new\agent-timeline-mcp.mjs".into();
        let mut v2 = v.clone();
        v2["mcpServers"][SERVER]["env"]["ATL_PROJECT"] = json!("shop");
        fs::write(&path, serde_json::to_string(&v2).unwrap()).unwrap();
        assert_eq!(get(&moved, "cursor").state, State::Outdated);
        install(&moved, "cursor").unwrap();
        let v3: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(v3["mcpServers"][SERVER]["args"][0], moved.script);
        assert_eq!(v3["mcpServers"][SERVER]["env"]["ATL_PROJECT"], "shop");
        assert!(get(&moved, "cursor").detail.unwrap().contains("shop"));

        let it = uninstall(&moved, "cursor").unwrap();
        assert_eq!(it.state, State::Missing);
        let v4: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert!(v4["mcpServers"].get(SERVER).is_none());
        assert_eq!(v4["mcpServers"]["other"]["command"], "x");
        let _ = fs::remove_dir_all(&env.home);
    }

    #[test]
    fn refuses_to_overwrite_json_with_comments() {
        let env = env("vscode");
        let path = env.appdata.join("Code").join("User").join("mcp.json");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let original = "{\n  // của tôi\n  \"servers\": {}\n}";
        fs::write(&path, original).unwrap();
        assert_eq!(get(&env, "vscode").state, State::Error);
        assert!(install(&env, "vscode").is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), original);
        let _ = fs::remove_dir_all(&env.home);
    }

    #[test]
    fn claude_code_installs_mcp_and_hooks_and_detects_project_duplicates() {
        let mut env = env("claude");
        fs::create_dir_all(env.home.join(".claude")).unwrap();
        fs::write(env.home.join(".claude.json"), r#"{"numStartups":3,"mcpServers":{"x":{"command":"y"}}}"#).unwrap();
        let other_hook = json!({"hooks":{"PostToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"echo hi"}]}]},"theme":"dark"});
        fs::write(env.home.join(".claude").join("settings.json"), other_hook.to_string()).unwrap();
        assert_eq!(get(&env, "claude-code").state, State::Missing);

        let it = install(&env, "claude-code").unwrap();
        assert_eq!(it.state, State::Installed, "{:?}", it.detail);
        let s: Value = serde_json::from_str(&fs::read_to_string(env.home.join(".claude/settings.json")).unwrap()).unwrap();
        assert_eq!(s["theme"], "dark");
        let post = s["hooks"]["PostToolUse"].as_array().unwrap();
        assert_eq!(post.len(), 2, "giữ hook của người dùng");
        assert_eq!(post[1]["matcher"], CLAUDE_MATCHER);
        assert_eq!(post[1]["hooks"][0]["command"], r#""C:/nodejs/node.exe" "C:/App Data/agent-timeline/agent-timeline-mcp.mjs" hook"#);
        // Cài lại không nhân đôi.
        install(&env, "claude-code").unwrap();
        let s: Value = serde_json::from_str(&fs::read_to_string(env.home.join(".claude/settings.json")).unwrap()).unwrap();
        assert_eq!(s["hooks"]["PostToolUse"].as_array().unwrap().len(), 2);
        assert_eq!(s["hooks"]["SessionEnd"].as_array().unwrap().len(), 1);

        // Dự án có hook riêng → cảnh báo ghi trùng.
        let proj = env.home.join("proj");
        fs::create_dir_all(proj.join(".claude")).unwrap();
        fs::write(proj.join(".claude/settings.json"), json!({"hooks": {"PostToolUse": [{"hooks": [{"type":"command","command":"node \"x/agent-timeline-mcp.mjs\" hook"}]}]}}).to_string()).unwrap();
        env.project_paths = vec![proj.to_string_lossy().into_owned()];
        assert!(get(&env, "claude-code").warning.is_some());

        let it = uninstall(&env, "claude-code").unwrap();
        assert_eq!(it.state, State::Missing);
        let s: Value = serde_json::from_str(&fs::read_to_string(env.home.join(".claude/settings.json")).unwrap()).unwrap();
        assert_eq!(s["hooks"], json!({"PostToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"echo hi"}]}]}));
        let c: Value = serde_json::from_str(&fs::read_to_string(env.home.join(".claude.json")).unwrap()).unwrap();
        assert_eq!(c["numStartups"], 3);
        assert!(c["mcpServers"].get(SERVER).is_none());
        let _ = fs::remove_dir_all(&env.home);
    }

    #[test]
    fn codex_toml_keeps_formatting_and_custom_env() {
        let env = env("codex");
        let path = env.home.join(".codex").join("config.toml");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let original = "model = \"gpt\" # ghi chú\n\n[mcp_servers.other]\ncommand = 'x'\n\n[mcp_servers.agent-timeline]\ncommand = 'C:\\nvm\\node.exe'\nargs = ['C:\\old\\agent-timeline-mcp.mjs']\n\n[mcp_servers.agent-timeline.env]\nATL_PROJECT = \"shop\"\n";
        fs::write(&path, original).unwrap();
        assert_eq!(get(&env, "codex").state, State::Outdated);
        install(&env, "codex").unwrap();
        let text = fs::read_to_string(&path).unwrap();
        assert!(text.starts_with("model = \"gpt\" # ghi chú\n"), "{text}");
        assert!(text.contains("[mcp_servers.other]"));
        let doc: toml_edit::DocumentMut = text.parse().unwrap();
        let e = &doc["mcp_servers"][SERVER];
        assert_eq!(e["command"].as_str(), Some(r"C:\nvm\node.exe"), "giữ node người dùng chọn");
        assert_eq!(e["args"][0].as_str(), Some(env.script.as_str()));
        assert_eq!(e["env"]["ATL_PROJECT"].as_str(), Some("shop"));
        assert_eq!(e["env"]["ATL_AGENT"].as_str(), Some("Codex"));
        assert_eq!(get(&env, "codex").state, State::Installed);
        uninstall(&env, "codex").unwrap();
        let text = fs::read_to_string(&path).unwrap();
        assert!(!text.contains("agent-timeline"), "{text}");
        assert!(text.contains("[mcp_servers.other]"));
        let _ = fs::remove_dir_all(&env.home);
    }

    #[test]
    fn opencode_uses_command_array_and_environment() {
        let env = env("opencode");
        fs::create_dir_all(env.home.join(".config").join("opencode")).unwrap();
        install(&env, "opencode").unwrap();
        let v: Value = serde_json::from_str(&fs::read_to_string(env.home.join(".config/opencode/opencode.json")).unwrap()).unwrap();
        assert_eq!(v["$schema"], "https://opencode.ai/config.json");
        assert_eq!(v["mcp"][SERVER]["type"], "local");
        assert_eq!(v["mcp"][SERVER]["command"], json!([env.node, env.script]));
        assert_eq!(v["mcp"][SERVER]["environment"]["ATL_AGENT"], "OpenCode");
        assert_eq!(get(&env, "opencode").state, State::Installed);
        let p = preview(&env, "opencode").unwrap();
        assert!(p.snippet.contains("\"local\""));
        let _ = fs::remove_dir_all(&env.home);
    }
}

#[cfg(test)]
mod machine {
    /// Chỉ đọc cấu hình thật trên máy: `cargo test machine_status -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn machine_status() {
        let script = std::env::var("ATL_SCRIPT").unwrap_or_else(|_| "agent-timeline-mcp.mjs".into());
        let env = super::Env::detect(script, vec![r"D:\Workspace\Tauri\agent-timeline".into()]);
        println!("node = {}", env.node);
        for it in super::list(&env) {
            println!("{:<16} {:<10?} {} | {}", it.id, it.state, it.detail.unwrap_or_default(), it.warning.unwrap_or_default());
        }
        println!("{}", super::preview(&env, "codex").map(|p| p.snippet).unwrap_or_else(|e| e.to_string()));
    }
}
