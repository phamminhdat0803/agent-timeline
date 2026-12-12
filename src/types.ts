// Kiểu dữ liệu dùng chung giữa giao diện và lệnh Tauri (xem SPEC.md §3, §6).
// Tên trường theo snake_case để khớp serde của Rust ở P2.

export type Kind = "feature" | "fix" | "refactor" | "test" | "command" | "edit" | "note";
export type ProjectStatus = "active" | "paused" | "done";

export interface FileChange {
  path: string;
  added: number;
  removed: number;
}

export interface Project {
  id: number;
  slug: string;
  name: string;
  path: string | null;
  description: string | null;
  deadline: string | null; // YYYY-MM-DD
  status: ProjectStatus;
  created_at: string;
  // Trường suy diễn
  progress: number; // 0..1
  current_milestone: string | null;
  running: boolean;
  uncommitted_files: number;
  agents: string[];
  last_event: { title: string; ts: string } | null;
}

export interface EventRow {
  id: number;
  session_id: number;
  project_id: number;
  project_name: string;
  agent: string;
  ts: string;
  kind: Kind;
  title: string;
  detail: string | null;
  files: FileChange[];
}

export interface ReportScope {
  query?: string;
  projectId?: number | null;
  sessionId?: number | null;
  from?: string;
  to?: string;
  kinds?: Kind[];
  file?: string;
}

export type ExportFormat = "md" | "csv" | "json";

export interface Session {
  id: number;
  project_id: number;
  agent: string;
  model: string | null;
  branch: string | null;
  goal: string | null;
  summary: string | null;
  started_at: string;
  last_activity_at: string;
  ended_at: string | null;
  commit_hash: string | null;
  suggested_commit: string | null;
  /** Commit đã gộp thay đổi của phiên về sau (app tự dò từ git). */
  later_commit: string | null;
  /** Phiên đã báo commit đó, nếu có. */
  later_commit_session: number | null;
  event_count: number;
  file_count: number;
  kinds: Partial<Record<Kind, number>>;
  events: EventRow[]; // mới nhất trước
}

/** Phiên trên swimlane "Theo ngày" (lệnh `list_day_sessions`). */
export interface DaySession extends Session {
  project_name: string;
  running: boolean;
}

/** Số thao tác trong một ngày (giờ máy), cho heatmap. */
export interface DayCount {
  day: string; // YYYY-MM-DD
  count: number;
}

export interface Milestone {
  id: number;
  project_id: number;
  title: string;
  due_date: string | null;
  done: boolean;
  done_at: string | null;
}

export interface ProjectDetail {
  project: Project;
  sessions: Session[]; // mới nhất trước
  milestones: Milestone[];
  top_files: { path: string; count: number }[];
  agent_stats: { agent: string; sessions: number; minutes: number }[];
}

export interface Stats {
  projects: number;
  active_projects: number;
  paused_projects: number;
  events_today: number;
  sessions_today: number;
  running_sessions: number;
  uncommitted_files: number;
}

export interface AgentInfo {
  agent: string;
  projects: string[];
  last_seen: string;
  online: boolean;
}

export interface Settings {
  port: number;
  token: string;
  server_running: boolean;
  /** Lý do máy chủ không chạy (cổng bận…); null khi đang chạy hoặc chưa bật. */
  server_error: string | null;
  mcp_script_path: string;
  store_diff: boolean;
  idle_minutes: number;
  db_path: string;
  /** Bấm X thì ẩn xuống khay thay vì thoát. */
  close_to_tray: boolean;
  /** Thông báo Windows khi agent im lặng ≥ 3 phút / khi phiên kết thúc. */
  notify_waiting: boolean;
  notify_done: boolean;
}

export type SettingFlag = "close_to_tray" | "notify_waiting" | "notify_done";

export interface NewProjectInput {
  name: string;
  path?: string;
  deadline?: string;
  description?: string;
}

/** Sửa dự án: gửi đủ mọi trường; chuỗi trống = xoá giá trị. */
export interface ProjectUpdate {
  name: string;
  slug: string;
  path: string | null;
  deadline: string | null;
  description: string | null;
}

export interface FileDiff extends FileChange {
  /** Chỉ có khi lúc ghi đang bật "Lưu nội dung diff". */
  diff: string | null;
}

/** Một công cụ agent trong mục "Cài vào agent" (SPEC §4.6). */
export interface Integration {
  id: string;
  name: string;
  /** Tên agent trên timeline (ATL_AGENT). */
  agent: string;
  config_path: string;
  state: "absent" | "missing" | "installed" | "outdated" | "error";
  detail: string | null;
  warning: string | null;
  /** Ghi tự động bằng hook (Claude Code) hay chỉ MCP. */
  hooks: boolean;
}

export interface IntegrationPreview {
  files: string[];
  snippet: string;
  notes: string[];
}
