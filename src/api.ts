// Lớp gọi dữ liệu chạy kép (SPEC §2.2):
//  - Trong Tauri: mọi lệnh đi qua `invoke` tới Rust (SQLite).
//  - Trong trình duyệt: dùng mock (`mock.ts`), có agent giả lập gửi thao tác mỗi 9 giây.

import type {
  AgentInfo,
  DayCount,
  DaySession,
  EventRow,
  ExportFormat,
  FileDiff,
  Integration,
  IntegrationPreview,
  NewProjectInput,
  Project,
  ProjectDetail,
  ProjectStatus,
  ProjectUpdate,
  ReportScope,
  Settings,
  Stats, SettingFlag } from "./types";

export const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

// Mock chỉ được nạp khi chạy trên trình duyệt, để bản Tauri không mang theo agent giả lập.
const mock = isTauri ? null : import("./mock");

async function call<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  if (isTauri) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<T>(cmd, args);
  }
  return (await mock!).mockCall(cmd, args) as Promise<T>;
}

export const api = {
  stats: () => call<Stats>("get_stats"),
  projects: () => call<Project[]>("list_projects"),
  project: (id: number) => call<ProjectDetail>("get_project", { id }),
  events: (limit = 100, projectId: number | null = null) => call<EventRow[]>("list_events", { limit, projectId }),
  searchEvents: (scope: ReportScope) => call<EventRow[]>("search_events", { scope }),
  exportTimeline: (scope: ReportScope, format: ExportFormat) => isTauri
    ? call<string | null>("export_timeline", { scope, format })
    : Promise.reject(new Error("Mở ứng dụng Agent Timeline để lưu báo cáo")),
  agents: () => call<AgentInfo[]>("list_agents"),
  createProject: (input: NewProjectInput) => call<Project>("create_project", { input }),
  updateProject: (id: number, input: ProjectUpdate) => call<Project>("update_project", { id, input }),
  updateMilestone: (id: number, title: string, dueDate: string | null) =>
    call<void>("update_milestone", { id, title, dueDate }),
  eventFiles: (id: number) => call<FileDiff[]>("get_event_files", { id }),
  openInEditor: (projectId: number, path: string, line?: number) =>
    call<void>("open_in_editor", { projectId, path, line: line ?? null }),
  setProjectStatus: (id: number, status: ProjectStatus) => call<void>("update_project_status", { id, status }),
  deleteProject: (id: number) => call<void>("delete_project", { id }),
  addMilestone: (projectId: number, title: string, dueDate: string | null) =>
    call<void>("add_milestone", { projectId, title, dueDate }),
  toggleMilestone: (id: number) => call<void>("toggle_milestone", { id }),
  deleteMilestone: (id: number) => call<string>("delete_milestone", { id }),
  restoreMilestone: (id: number, token: string) => call<void>("restore_milestone", { id, token }),
  markCommitted: (id: number, commitHash: string) => call<void>("mark_session_committed", { id, commitHash }),
  settings: () => call<Settings>("get_settings"),
  integrations: () => call<Integration[]>("list_integrations"),
  previewIntegration: (id: string) => call<IntegrationPreview>("preview_integration", { id }),
  installIntegration: (id: string) => call<Integration>("install_integration", { id }),
  uninstallIntegration: (id: string) => call<Integration>("uninstall_integration", { id }),
  getAutostart: () => call<boolean>("get_autostart"),
  setAutostart: (enabled: boolean) => call<void>("set_autostart", { enabled }),
  regenerateToken: () => call<void>("regenerate_token"),
  setStoreDiff: (value: boolean) => call<void>("set_store_diff", { value }),
  setFlag: (key: SettingFlag, value: boolean) => call<void>("set_flag", { key, value }),
  setPort: (port: number) => call<void>("set_port", { port }),
  setIdleMinutes: (minutes: number) => call<void>("set_idle_minutes", { minutes }),
  restartServer: () => call<void>("restart_server"),
  isMica: () => call<boolean>("is_mica"),
  /** Phiên có hoạt động trong `[from, to)` (ISO), cũ nhất trước. */
  daySessions: (from: string, to: string, projectId: number | null = null) =>
    call<DaySession[]>("list_day_sessions", { projectId, from, to }),
  /** Số thao tác theo ngày (giờ máy) kể từ `from` (ISO). */
  activityDays: (from: string, projectId: number | null = null) =>
    call<DayCount[]>("get_activity_days", { projectId, from }),
  /** Mở Màn hình Live ở cửa sổ riêng (trên trình duyệt: tab mới). */
  openLiveWindow: async () => {
    if (isTauri) return call<void>("open_live_window");
    window.open(`${location.pathname}#live`, "atl-live");
  },
};

/** Đang ở cửa sổ "Màn hình Live": trong Tauri là cửa sổ nhãn `live`, trên trình duyệt là trang `#live`. */
export async function isLiveWindow(): Promise<boolean> {
  if (!isTauri) return location.hash === "#live";
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  return getCurrentWindow().label === "live";
}

/** Bật/tắt toàn màn hình cho cửa sổ hiện tại. Trả về trạng thái mới. */
export async function toggleFullscreen(): Promise<boolean> {
  if (isTauri) {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const w = getCurrentWindow();
    const next = !(await w.isFullscreen());
    await w.setFullscreen(next);
    return next;
  }
  if (document.fullscreenElement) {
    await document.exitFullscreen();
    return false;
  }
  await document.documentElement.requestFullscreen();
  return true;
}

/** Gộp các thông báo đến dồn dập (hook ghi nhiều thao tác liền nhau) thành một lần tải lại. */
const COALESCE_MS = 150;

/** Gọi `cb` mỗi khi dữ liệu timeline thay đổi. Trả về hàm huỷ đăng ký. */
export function onChanged(cb: () => void): () => void {
  let disposed = false;
  let unsub: (() => void) | undefined;
  let timer: number | undefined;
  const fire = () => {
    if (timer === undefined) {
      timer = window.setTimeout(() => {
        timer = undefined;
        if (!disposed) cb();
      }, COALESCE_MS);
    }
  };
  const keep = (u: () => void) => (disposed ? u() : (unsub = u));
  if (isTauri) {
    import("@tauri-apps/api/event").then(({ listen }) => listen("timeline:changed", fire).then(keep));
  } else {
    mock!.then((m) => keep(m.mockSubscribe(fire)));
  }
  return () => {
    disposed = true;
    window.clearTimeout(timer);
    unsub?.();
  };
}

/** Người dùng bấm thông báo Windows của một phiên (SPEC §5.7). Trả về hàm huỷ đăng ký. */
export function onOpenSession(cb: (projectId: number, sessionId: number) => void): () => void {
  if (!isTauri) return () => {};
  let disposed = false;
  let unsub: (() => void) | undefined;
  import("@tauri-apps/api/event").then(({ listen }) =>
    listen<{ project_id: number; session_id: number }>("atl:open-session", (e) => cb(e.payload.project_id, e.payload.session_id))
      .then((u) => (disposed ? u() : (unsub = u))),
  );
  return () => {
    disposed = true;
    unsub?.();
  };
}

export async function currentWindow() {
  if (!isTauri) return null;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  return getCurrentWindow();
}

/** Hộp thoại chọn thư mục của Windows (chỉ có trong Tauri). Trả về null nếu huỷ. */
export async function pickFolder(defaultPath?: string): Promise<string | null> {
  if (!isTauri) return null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const r = await open({ directory: true, multiple: false, defaultPath: defaultPath || undefined, title: "Chọn thư mục mã nguồn" });
  return typeof r === "string" ? r : null;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Dòng trạng thái máy chủ nhận sự kiện, dùng chung cho thanh trạng thái và màn MCP. */
export function serverLabel(s: Settings, withAddress = true): string {
  if (s.server_running) return withAddress ? `API 127.0.0.1:${s.port}` : "Đang chạy";
  if (s.server_error) return `Không mở được cổng ${s.port}`;
  return "API chưa bật";
}
