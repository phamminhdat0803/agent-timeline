// Dữ liệu minh hoạ + một agent giả lập, dùng khi chạy trên trình duyệt (và trong Tauri
// cho tới khi Rust có lệnh tương ứng, xem api.ts). Các hàm suy diễn ở đây là bản JS
// của queries.rs sẽ viết ở P2 (SPEC §3.2), nên giữ đúng quy tắc trong spec.

import type {
  Integration,
  AgentInfo,
  EventRow,
  FileChange,
  Kind,
  Milestone,
  NewProjectInput,
  Project,
  ProjectDetail,
  ProjectStatus,
  ProjectUpdate,
  Session,
  Settings,
  Stats,
  ReportScope,
} from "./types";
import { dayKey, localDay } from "./format";

// ---------- Bảng thô (giống schema SQLite) ----------

interface RawProject {
  id: number;
  slug: string;
  name: string;
  path: string | null;
  description: string | null;
  deadline: string | null;
  status: ProjectStatus;
  created_at: string;
}
interface RawSession {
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
  later_commit?: string | null;
}
interface RawEvent {
  id: number;
  session_id: number;
  project_id: number;
  ts: string;
  kind: Kind;
  title: string;
  detail: string | null;
  files: FileChange[];
}

const db = {
  projects: [] as RawProject[],
  sessions: [] as RawSession[],
  events: [] as RawEvent[],
  milestones: [] as Milestone[],
  milestoneDeletions: new Map<number, string>(),
  settings: {
    port: 47821,
    token: "",
    store_diff: false,
    idle_minutes: 20,
    close_to_tray: true,
    notify_waiting: true,
    notify_done: true,
  },
  seq: { project: 0, session: 0, event: 0, milestone: 0 },
};

// ---------- Tiện ích ----------

const MIN = 60_000;
const DAY = 86_400_000;
const iso = (t: number) => new Date(t).toISOString();
const ymd = (offsetDays: number) => {
  const d = new Date(Date.now() + offsetDays * DAY);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

function mulberry32(a: number) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
let rand = mulberry32(20261211);
const ri = (a: number, b: number) => a + Math.floor(rand() * (b - a + 1));
const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
const hex = (n: number) => Array.from({ length: n }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

export function slugify(name: string): string {
  return (
    name
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "du-an"
  );
}

const MODELS: Record<string, string> = {
  "Claude Code": "claude-opus-5-5",
  Cursor: "cursor-auto",
  "DeepSeek v4.1 flash": "deepseek-v4.1-flash",
  Kiro: "kiro-default",
};

// ---------- Kịch bản dữ liệu minh hoạ ----------

type Item = [Kind, string, string[]];

interface Def {
  name: string;
  path: string | null;
  description: string | null;
  deadline: number | null; // số ngày so với hôm nay
  created: number; // số ngày trước
  status: ProjectStatus;
  agents: string[];
  testCmd: string;
  milestones: [string, number | null, boolean][]; // tên, hạn (ngày so với hôm nay), xong
  days: number[]; // các ngày (số ngày trước) có phiên đã kết thúc
  running?: { agent: string; minutes: number; goal: string };
  items: Item[];
}

const DEFS: Def[] = [
  {
    name: "HRM Webhook Engine",
    path: "D:\\code\\hrm-webhook-engine",
    description: "Dịch vụ phát webhook cho hệ thống nhân sự: đăng ký, ký payload, retry.",
    deadline: 4,
    created: 30,
    status: "active",
    agents: ["Claude Code", "DeepSeek v4.1 flash"],
    testCmd: "npm test -- webhook",
    milestones: [
      ["Thiết kế schema webhook", -18, true],
      ["Retry + backoff luỹ thừa", -6, true],
      ["Ký HMAC cho payload", 2, false],
      ["Trang quản trị log gửi", 4, false],
    ],
    days: [0, 1, 1, 2, 4, 5, 7, 9],
    running: { agent: "Claude Code", minutes: 38, goal: "Ký HMAC-SHA256 cho payload và kiểm tra chữ ký" },
    items: [
      ["feature", "Thêm endpoint đăng ký webhook", ["src/routes/webhooks.ts", "src/db/subscriptions.ts"]],
      ["feature", "Ký HMAC-SHA256 cho payload gửi đi", ["src/delivery/sign.ts", "src/delivery/send.ts"]],
      ["feature", "Thêm header X-Signature-Timestamp", ["src/delivery/sign.ts"]],
      ["fix", "Sửa lỗi retry gửi trùng khi timeout", ["src/delivery/retry.ts"]],
      ["fix", "Sửa so sánh chữ ký không theo thời gian hằng", ["src/delivery/verify.ts"]],
      ["refactor", "Tách hàng đợi gửi ra module riêng", ["src/queue/index.ts", "src/queue/worker.ts", "src/delivery/send.ts"]],
      ["edit", "Cập nhật tài liệu API webhook", ["docs/webhooks.md"]],
      ["note", "Ghi chú: cần thống nhất múi giờ cho timestamp", []],
    ],
  },
  {
    name: "Shop Admin Dashboard",
    path: "D:\\code\\shop-admin",
    description: "Trang quản trị đơn hàng, kho và khách hàng.",
    deadline: 18,
    created: 40,
    status: "active",
    agents: ["Cursor", "Claude Code"],
    testCmd: "pnpm vitest run",
    milestones: [
      ["Danh sách đơn hàng", -20, true],
      ["Quản lý kho", -8, true],
      ["Báo cáo doanh thu", 6, false],
      ["Phân quyền nhân viên", 12, false],
      ["Xuất hoá đơn PDF", 18, false],
    ],
    days: [0, 1, 3, 3, 6, 8, 11],
    running: { agent: "Cursor", minutes: 24, goal: "Biểu đồ doanh thu theo tuần" },
    items: [
      ["feature", "Thêm biểu đồ doanh thu theo tuần", ["src/pages/reports/Revenue.tsx", "src/api/reports.ts"]],
      ["feature", "Thêm bộ lọc đơn theo trạng thái", ["src/pages/orders/OrderFilters.tsx"]],
      ["feature", "Phân trang danh sách khách hàng", ["src/pages/customers/List.tsx", "src/hooks/usePaged.ts"]],
      ["fix", "Sửa tổng tiền làm tròn sai khi có giảm giá", ["src/lib/money.ts"]],
      ["fix", "Sửa bảng kho nhảy dòng khi cuộn", ["src/pages/stock/StockTable.tsx"]],
      ["refactor", "Gom gọi API vào một client", ["src/api/client.ts", "src/api/orders.ts", "src/api/stock.ts"]],
      ["edit", "Đổi màu trạng thái đơn hàng", ["src/theme/status.ts"]],
    ],
  },
  {
    name: "Agent Timeline",
    path: "D:\\Workspace\\Tauri\\agent-timeline",
    description: "Ứng dụng này: theo dõi timeline thao tác của AI agent.",
    deadline: 25,
    created: 2,
    status: "active",
    agents: ["Claude Code"],
    testCmd: "cargo test",
    milestones: [
      ["P0 — Khung", 0, false],
      ["P1 — Giao diện đọc", 1, false],
      ["P2 — DB + commands", 6, false],
      ["P3 — Ingest", 9, false],
      ["P4 — MCP bridge", 13, false],
    ],
    days: [0, 1],
    items: [
      ["feature", "Dựng khung Tauri + React + Fluent", ["package.json", "src-tauri/tauri.conf.json", "src/main.tsx"]],
      ["feature", "Thanh tiêu đề tự vẽ và rail điều hướng", ["src/components/TitleBar.tsx", "src/components/Rail.tsx"]],
      ["feature", "Bảng timeline theo phiên", ["src/views/projects/ProjectDetail.tsx"]],
      ["edit", "Viết spec và kế hoạch", ["SPEC.md"]],
      ["refactor", "Tách lớp api chạy kép", ["src/api.ts", "src/mock.ts"]],
    ],
  },
  {
    name: "Kho tài liệu nội bộ",
    path: "D:\\code\\docs-portal",
    description: "Cổng tài liệu nội bộ, tìm kiếm toàn văn.",
    deadline: -2,
    created: 45,
    status: "active",
    agents: ["DeepSeek v4.1 flash", "Kiro"],
    testCmd: "npm run test",
    milestones: [
      ["Nhập tài liệu Markdown", -25, true],
      ["Tìm kiếm toàn văn", -2, false],
      ["Phân quyền theo phòng ban", 10, false],
    ],
    days: [1, 2, 5, 9, 12],
    items: [
      ["feature", "Chỉ mục tìm kiếm toàn văn", ["src/search/indexer.ts", "src/search/query.ts"]],
      ["fix", "Sửa lỗi tiếng Việt có dấu không khớp", ["src/search/normalize.ts"]],
      ["feature", "Trang kết quả tìm kiếm", ["src/pages/Search.tsx"]],
      ["refactor", "Đổi bộ đọc Markdown sang remark", ["src/import/markdown.ts", "package.json"]],
    ],
  },
  {
    name: "Data Sync Worker",
    path: "D:\\code\\data-sync-worker",
    description: "Đồng bộ dữ liệu giữa ERP và kho.",
    deadline: null,
    created: 50,
    status: "paused",
    agents: ["Claude Code"],
    testCmd: "go test ./...",
    milestones: [
      ["Đọc dữ liệu ERP", -30, true],
      ["Ghi vào kho theo lô", null, false],
    ],
    days: [14, 16, 20],
    items: [
      ["feature", "Đọc đơn hàng từ ERP theo trang", ["internal/erp/client.go"]],
      ["fix", "Sửa lỗi token ERP hết hạn giữa chừng", ["internal/erp/auth.go"]],
      ["refactor", "Tách cấu hình ra file YAML", ["config/config.go", "config.yaml"]],
    ],
  },
  {
    name: "Landing page v2",
    path: "D:\\code\\landing-v2",
    description: null,
    deadline: -10,
    created: 35,
    status: "done",
    agents: ["Cursor"],
    testCmd: "npm run build",
    milestones: [
      ["Thiết kế lại hero", -20, true],
      ["Tối ưu ảnh", -14, true],
      ["Phát hành", -10, true],
    ],
    days: [11, 13, 15, 19],
    items: [
      ["feature", "Dựng lại phần hero", ["src/sections/Hero.astro"]],
      ["fix", "Sửa CLS do ảnh chưa có kích thước", ["src/sections/Gallery.astro"]],
      ["edit", "Cập nhật nội dung bảng giá", ["src/content/pricing.md"]],
    ],
  },
  {
    name: "Mobile Check-in",
    path: "D:\\code\\mobile-checkin",
    description: "Ứng dụng chấm công bằng QR.",
    deadline: null,
    created: 12,
    status: "active",
    agents: ["Kiro", "Claude Code"],
    testCmd: "npx expo test",
    milestones: [],
    days: [2, 6, 10],
    items: [
      ["feature", "Quét QR chấm công", ["app/(tabs)/scan.tsx", "lib/checkin.ts"]],
      ["fix", "Sửa lỗi camera đen trên Android 15", ["app/(tabs)/scan.tsx"]],
      ["feature", "Lịch sử chấm công theo tháng", ["app/(tabs)/history.tsx"]],
    ],
  },
];

function addEvent(s: RawSession, ts: number, item: Item, def: Def) {
  const [kind, title, files] = item;
  db.events.push({
    id: ++db.seq.event,
    session_id: s.id,
    project_id: s.project_id,
    ts: iso(ts),
    kind,
    title,
    detail: kind === "note" ? null : rand() < 0.25 ? `${def.testCmd.split(" ")[0]} · ${files.length} file` : null,
    files: files.map((path) => ({ path, added: ri(2, 90), removed: rand() < 0.3 ? 0 : ri(1, 35) })),
  });
}

function genericItem(): Item {
  const r = rand();
  if (r < 0.5) return ["test", "Chạy test", []];
  if (r < 0.8) return ["command", "Build kiểm tra", []];
  return ["command", "Cài thư viện", ["package.json"]];
}

function pushSessionEvents(s: RawSession, def: Def, start: number, count: number, endAt?: number) {
  let t = start + ri(1, 4) * MIN;
  const step = endAt ? Math.max(MIN, (endAt - t) / count) : 0;
  for (let i = 0; i < count; i++) {
    const item = rand() < 0.68 ? pick(def.items) : genericItem();
    const ev: Item =
      item[0] === "test"
        ? ["test", `Chạy test — ${ri(12, 140)} đạt`, []]
        : item[0] === "command" && item[1] === "Build kiểm tra"
          ? ["command", "Build kiểm tra", []]
          : item;
    addEvent(s, t, ev, def);
    const last = db.events[db.events.length - 1];
    if (ev[0] === "test") last.detail = def.testCmd;
    if (ev[0] === "command") last.detail = ev[1] === "Cài thư viện" ? "npm i zod" : def.testCmd.replace(/test.*/, "build");
    t += endAt ? step : ri(3, 14) * MIN;
  }
  s.last_activity_at = db.events[db.events.length - 1].ts;
}

function seed() {
  rand = mulberry32(20261211);
  db.settings.token = hex(32);
  const now = Date.now();
  for (const def of DEFS) {
    const p: RawProject = {
      id: ++db.seq.project,
      slug: slugify(def.name),
      name: def.name,
      path: def.path,
      description: def.description,
      deadline: def.deadline === null ? null : ymd(def.deadline),
      status: def.status,
      created_at: iso(now - def.created * DAY),
    };
    db.projects.push(p);
    for (const [title, due, done] of def.milestones) {
      db.milestones.push({
        id: ++db.seq.milestone,
        project_id: p.id,
        title,
        due_date: due === null ? null : ymd(due),
        done,
        done_at: done ? iso(now + (due ?? 0) * DAY - ri(1, 30) * 3600_000) : null,
      });
    }
    // Các phiên đã kết thúc, cũ trước.
    for (const d of [...def.days].sort((a, b) => b - a)) {
      const day = new Date(now - d * DAY);
      let start: number;
      if (d === 0) start = now - ri(150, 300) * MIN;
      else {
        day.setHours(ri(8, 20), ri(0, 59), 0, 0);
        start = day.getTime();
      }
      const agent = pick(def.agents);
      const goalItem = pick(def.items.filter((i) => i[0] !== "note" && i[0] !== "edit")) ?? def.items[0];
      const s: RawSession = {
        id: ++db.seq.session,
        project_id: p.id,
        agent,
        model: MODELS[agent] ?? null,
        branch: rand() < 0.6 ? `feat/${slugify(goalItem[1]).slice(0, 24)}` : "main",
        goal: goalItem[1],
        summary: null,
        started_at: iso(start),
        last_activity_at: iso(start),
        ended_at: null,
        commit_hash: null,
      };
      db.sessions.push(s);
      pushSessionEvents(s, def, start, ri(3, 9));
      s.ended_at = iso(new Date(s.last_activity_at).getTime() + ri(1, 5) * MIN);
      const recent = d <= 1;
      if (!recent || rand() < 0.4) {
        s.commit_hash = hex(7);
        s.summary = `Hoàn thành: ${goalItem[1].toLowerCase()}.`;
      } else if (d === 1) {
        s.later_commit = hex(40); // hôm qua chưa commit trong phiên, commit gộp về sau
      }
    }
    if (def.running) {
      const { agent, minutes, goal } = def.running;
      const start = now - minutes * MIN;
      const s: RawSession = {
        id: ++db.seq.session,
        project_id: p.id,
        agent,
        model: MODELS[agent] ?? null,
        branch: `feat/${slugify(goal).slice(0, 24)}`,
        goal,
        summary: null,
        started_at: iso(start),
        last_activity_at: iso(start),
        ended_at: null,
        commit_hash: null,
      };
      db.sessions.push(s);
      pushSessionEvents(s, def, start, ri(5, 8), now - ri(1, 3) * MIN);
    }
  }
}

// ---------- Suy diễn (SPEC §3.2) ----------

const idleMs = () => db.settings.idle_minutes * MIN;
const isRunning = (s: RawSession) => !s.ended_at && Date.now() - new Date(s.last_activity_at).getTime() < idleMs();

/** Phiên mở mà agent im lặng quá idle_minutes thì đóng lại (SPEC §4.3). */
function sweep() {
  for (const s of db.sessions) if (!s.ended_at && !isRunning(s)) s.ended_at = s.last_activity_at;
}

const byTsDesc = <T extends { ts: string }>(a: T, b: T) => b.ts.localeCompare(a.ts);

function eventRow(e: RawEvent): EventRow {
  const s = db.sessions.find((x) => x.id === e.session_id)!;
  const p = db.projects.find((x) => x.id === e.project_id)!;
  return { ...e, agent: s.agent, project_name: p.name, files: e.files.map((f) => ({ ...f })) };
}

function uncommittedPaths(projectId?: number): Set<string> {
  const open = new Set(
    db.sessions.filter((s) => !s.commit_hash && !s.later_commit && (projectId === undefined || s.project_id === projectId)).map((s) => s.id),
  );
  const paths = new Set<string>();
  for (const e of db.events) if (open.has(e.session_id)) for (const f of e.files) paths.add(`${e.project_id}:${f.path}`);
  return paths;
}

function summarize(p: RawProject): Project {
  const ms = db.milestones.filter((m) => m.project_id === p.id && !db.milestoneDeletions.has(m.id));
  const sessions = db.sessions.filter((s) => s.project_id === p.id);
  const events = db.events.filter((e) => e.project_id === p.id).sort(byTsDesc);
  const pending = ms
    .filter((m) => !m.done)
    .sort((a, b) => (a.due_date ?? "9999").localeCompare(b.due_date ?? "9999"));
  const agents = [...sessions]
    .sort((a, b) => b.last_activity_at.localeCompare(a.last_activity_at))
    .map((s) => s.agent)
    .filter((a, i, xs) => xs.indexOf(a) === i);
  return {
    ...p,
    progress: p.status === "done" ? 1 : ms.length ? ms.filter((m) => m.done).length / ms.length : 0,
    current_milestone: pending[0]?.title ?? null,
    running: sessions.some(isRunning),
    uncommitted_files: uncommittedPaths(p.id).size,
    agents,
    last_event: events[0] ? { title: events[0].title, ts: events[0].ts } : null,
  };
}

function sessionView(s: RawSession): Session {
  const events = db.events.filter((e) => e.session_id === s.id).sort(byTsDesc).map(eventRow);
  const kinds: Session["kinds"] = {};
  const files = new Set<string>();
  for (const e of events) {
    kinds[e.kind] = (kinds[e.kind] ?? 0) + 1;
    e.files.forEach((f) => files.add(f.path));
  }
  return { ...s, suggested_commit: null, later_commit: s.later_commit ?? null, later_commit_session: null, event_count: events.length, file_count: files.size, kinds, events };
}

function projectDetail(id: number): ProjectDetail {
  const p = db.projects.find((x) => x.id === id);
  if (!p) throw new Error(`Không có dự án #${id}`);
  const sessions = db.sessions
    .filter((s) => s.project_id === id)
    .sort((a, b) => b.started_at.localeCompare(a.started_at))
    .map(sessionView);
  const weekAgo = Date.now() - 7 * DAY;
  const counts = new Map<string, number>();
  for (const e of db.events)
    if (e.project_id === id && new Date(e.ts).getTime() >= weekAgo)
      for (const f of e.files) counts.set(f.path, (counts.get(f.path) ?? 0) + 1);
  const top_files = [...counts]
    .map(([path, count]) => ({ path, count }))
    .sort((a, b) => b.count - a.count || a.path.localeCompare(b.path))
    .slice(0, 12);
  const stats = new Map<string, { sessions: number; minutes: number }>();
  for (const s of sessions) {
    const st = stats.get(s.agent) ?? { sessions: 0, minutes: 0 };
    st.sessions++;
    st.minutes += Math.round(
      (new Date(s.ended_at ?? s.last_activity_at).getTime() - new Date(s.started_at).getTime()) / MIN,
    );
    stats.set(s.agent, st);
  }
  return {
    project: summarize(p),
    sessions,
    milestones: db.milestones.filter((m) => m.project_id === id && !db.milestoneDeletions.has(m.id)),
    top_files,
    agent_stats: [...stats].map(([agent, v]) => ({ agent, ...v })).sort((a, b) => b.minutes - a.minutes),
  };
}

function stats(): Stats {
  const today = dayKey(new Date().toISOString());
  return {
    projects: db.projects.length,
    active_projects: db.projects.filter((p) => p.status === "active").length,
    paused_projects: db.projects.filter((p) => p.status === "paused").length,
    events_today: db.events.filter((e) => dayKey(e.ts) === today).length,
    sessions_today: db.sessions.filter((s) => dayKey(s.started_at) === today).length,
    running_sessions: db.sessions.filter(isRunning).length,
    uncommitted_files: uncommittedPaths().size,
  };
}

function agents(): AgentInfo[] {
  const map = new Map<string, { projects: Set<string>; last: string }>();
  for (const s of db.sessions) {
    const p = db.projects.find((x) => x.id === s.project_id)!;
    const a = map.get(s.agent) ?? { projects: new Set<string>(), last: s.last_activity_at };
    a.projects.add(p.name);
    if (s.last_activity_at > a.last) a.last = s.last_activity_at;
    map.set(s.agent, a);
  }
  return [...map]
    .map(([agent, a]) => ({
      agent,
      projects: [...a.projects],
      last_seen: a.last,
      online: Date.now() - new Date(a.last).getTime() < 5 * MIN,
    }))
    .sort((a, b) => b.last_seen.localeCompare(a.last_seen));
}

function settings(): Settings {
  return {
    port: db.settings.port,
    token: db.settings.token,
    server_running: true,
    server_error: null,
    mcp_script_path: "C:\\Users\\ban\\AppData\\Roaming\\agent-timeline\\agent-timeline-mcp.mjs",
    store_diff: db.settings.store_diff,
    idle_minutes: db.settings.idle_minutes,
    db_path: "C:\\Users\\ban\\AppData\\Roaming\\agent-timeline\\timeline.db",
    close_to_tray: db.settings.close_to_tray,
    notify_waiting: db.settings.notify_waiting,
    notify_done: db.settings.notify_done,
  };
}

// ---------- Lệnh ----------

type Args = Record<string, unknown>;

const searchText = (value: string) => value.toLowerCase().normalize("NFD").replace(/\p{Mark}/gu, "").replaceAll("đ", "d");

let mockAutostart = false;
const mockIntegrations: Integration[] = [
  { id: "claude-code", name: "Claude Code", agent: "Claude Code", config_path: "C:\\Users\\ban\\.claude.json", state: "outdated", detail: "MCP: đã cài · Hook: chưa cài", warning: null, hooks: true },
  { id: "codex", name: "Codex", agent: "Codex", config_path: "C:\\Users\\ban\\.codex\\config.toml", state: "installed", detail: "đang ghim dự án “shop-admin-dashboard” (ATL_PROJECT)", warning: null, hooks: false },
  { id: "cursor", name: "Cursor", agent: "Cursor", config_path: "C:\\Users\\ban\\.cursor\\mcp.json", state: "missing", detail: null, warning: null, hooks: false },
  { id: "vscode", name: "VS Code (Copilot)", agent: "GitHub Copilot", config_path: "C:\\Users\\ban\\AppData\\Roaming\\Code\\User\\mcp.json", state: "error", detail: "File có chú thích, hãy dùng Sao chép cấu hình.", warning: null, hooks: false },
  { id: "opencode", name: "OpenCode", agent: "OpenCode", config_path: "C:\\Users\\ban\\.config\\opencode\\opencode.json", state: "missing", detail: null, warning: null, hooks: false },
  { id: "gemini-cli", name: "Gemini CLI", agent: "Gemini CLI", config_path: "C:\\Users\\ban\\.gemini\\settings.json", state: "absent", detail: null, warning: null, hooks: false },
  { id: "antigravity", name: "Antigravity", agent: "Antigravity", config_path: "C:\\Users\\ban\\.gemini\\config\\mcp_config.json", state: "missing", detail: null, warning: null, hooks: false },
  { id: "windsurf", name: "Windsurf", agent: "Windsurf", config_path: "C:\\Users\\ban\\.codeium\\windsurf\\mcp_config.json", state: "absent", detail: null, warning: null, hooks: false },
  { id: "claude-desktop", name: "Claude Desktop", agent: "Claude Desktop", config_path: "C:\\Users\\ban\\AppData\\Roaming\\Claude\\claude_desktop_config.json", state: "absent", detail: null, warning: null, hooks: false },
];

const handlers: Record<string, (a: Args) => unknown> = {
  get_stats: () => stats(),
  list_projects: () =>
    db.projects
      .map(summarize)
      .sort((a, b) => (b.last_event?.ts ?? b.created_at).localeCompare(a.last_event?.ts ?? a.created_at)),
  get_project: (a) => projectDetail(a.id as number),
  list_events: (a) =>
    db.events
      .filter((e) => a.projectId == null || e.project_id === a.projectId)
      .sort(byTsDesc)
      .slice(0, (a.limit as number) ?? 100)
      .map(eventRow),
  search_events: (a) => {
    const s = a.scope as ReportScope;
    const terms = searchText(s.query ?? "").match(/[\p{L}\p{N}]+/gu) ?? [];
    const file = s.file?.replaceAll("\\", "/").toLowerCase();
    if (s.query?.trim() && !terms.length) return [];
    return db.events.filter((e) => {
      if ((s.projectId && e.project_id !== s.projectId) || (s.sessionId && e.session_id !== s.sessionId)) return false;
      if ((s.from && e.ts < s.from) || (s.to && e.ts >= s.to) || (s.kinds?.length && !s.kinds.includes(e.kind))) return false;
      if (file && !e.files.some((f) => f.path.replaceAll("\\", "/").toLowerCase() === file)) return false;
      const words = searchText([e.title, e.detail, ...e.files.map((f) => f.path)].join(" ")).match(/[\p{L}\p{N}]+/gu) ?? [];
      return terms.every((term) => words.some((word) => word.startsWith(term)));
    }).sort(byTsDesc).map(eventRow);
  },
  list_agents: () => agents(),
  list_day_sessions: (a) => {
    const [from, to, pid] = [a.from as string, a.to as string, a.projectId as number | null | undefined];
    return db.sessions
      .filter((s) => (pid == null || s.project_id === pid) && s.started_at < to && (!s.ended_at || s.ended_at >= from))
      .sort((x, y) => x.started_at.localeCompare(y.started_at) || x.id - y.id)
      .slice(0, 500)
      .map((s) => ({
        ...sessionView(s),
        project_name: db.projects.find((p) => p.id === s.project_id)!.name,
        running: isRunning(s),
      }));
  },
  get_activity_days: (a) => {
    const counts = new Map<string, number>();
    for (const e of db.events) {
      if (e.ts < (a.from as string) || (a.projectId != null && e.project_id !== a.projectId)) continue;
      const day = localDay(e.ts);
      counts.set(day, (counts.get(day) ?? 0) + 1);
    }
    return [...counts].sort(([x], [y]) => x.localeCompare(y)).map(([day, count]) => ({ day, count }));
  },
  create_project: (a) => {
    const input = a.input as NewProjectInput;
    const base = slugify(input.name);
    let slug = base;
    for (let i = 2; db.projects.some((p) => p.slug === slug); i++) slug = `${base}-${i}`;
    const p: RawProject = {
      id: ++db.seq.project,
      slug,
      name: input.name,
      path: input.path?.trim() || null,
      description: input.description?.trim() || null,
      deadline: input.deadline || null,
      status: "active",
      created_at: iso(Date.now()),
    };
    db.projects.push(p);
    return summarize(p);
  },
  update_project: (a) => {
    const input = a.input as ProjectUpdate;
    const p = db.projects.find((x) => x.id === a.id);
    if (!p) throw new Error(`Không tìm thấy dự án #${a.id}`);
    if (!input.name.trim()) throw new Error("Tên dự án không được trống");
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(input.slug)) throw new Error("Mã dự án chỉ gồm chữ thường không dấu, số và dấu gạch nối");
    const other = db.projects.find((x) => x.slug === input.slug && x.id !== p.id);
    if (other) throw new Error(`Mã “${input.slug}” đã thuộc dự án “${other.name}”`);
    Object.assign(p, {
      name: input.name.trim(),
      slug: input.slug,
      path: input.path?.trim() || null,
      deadline: input.deadline || null,
      description: input.description?.trim() || null,
    });
    return summarize(p);
  },
  update_milestone: (a) => {
    const m = db.milestones.find((x) => x.id === a.id && !db.milestoneDeletions.has(x.id));
    if (!m) throw new Error(`Không tìm thấy mốc #${a.id}`);
    m.title = (a.title as string).trim();
    m.due_date = (a.dueDate as string | null) || null;
  },
  get_event_files: (a) => (db.events.find((e) => e.id === a.id)?.files ?? []).map((f) => ({ ...f, diff: null })),
  update_project_status: (a) => {
    const p = db.projects.find((x) => x.id === a.id);
    if (p) p.status = a.status as ProjectStatus;
  },
  delete_project: (a) => {
    db.projects = db.projects.filter((p) => p.id !== a.id);
    db.sessions = db.sessions.filter((s) => s.project_id !== a.id);
    db.events = db.events.filter((e) => e.project_id !== a.id);
    for (const m of db.milestones) {
      if (m.project_id === a.id) db.milestoneDeletions.delete(m.id);
    }
    db.milestones = db.milestones.filter((m) => m.project_id !== a.id);
  },
  add_milestone: (a) => {
    db.milestones.push({
      id: ++db.seq.milestone,
      project_id: a.projectId as number,
      title: a.title as string,
      due_date: (a.dueDate as string | null) ?? null,
      done: false,
      done_at: null,
    });
  },
  toggle_milestone: (a) => {
    const m = db.milestones.find((x) => x.id === a.id && !db.milestoneDeletions.has(x.id));
    if (m) {
      m.done = !m.done;
      m.done_at = m.done ? iso(Date.now()) : null;
    }
  },
  delete_milestone: (a) => {
    const id = a.id as number;
    if (db.milestoneDeletions.has(id) || !db.milestones.some((m) => m.id === id)) {
      throw new Error(`Không tìm thấy mốc #${id}`);
    }
    const token = hex(16);
    db.milestoneDeletions.set(id, token);
    return token;
  },
  restore_milestone: (a) => {
    const id = a.id as number;
    if (!db.milestoneDeletions.has(id) || db.milestoneDeletions.get(id) !== a.token) {
      throw new Error("Không thể hoàn tác lần xoá mốc này");
    }
    db.milestoneDeletions.delete(id);
  },
  mark_session_committed: (a) => {
    const s = db.sessions.find((x) => x.id === a.id);
    if (s) s.commit_hash = a.commitHash as string;
  },
  get_settings: () => settings(),
  regenerate_token: () => {
    db.settings.token = hex(32);
  },
  list_integrations: () => mockIntegrations.map((i) => ({ ...i })),
  preview_integration: (a) => {
    const it = mockIntegrations.find((i) => i.id === a.id)!;
    return {
      files: [it.config_path],
      snippet: JSON.stringify({ mcpServers: { "agent-timeline": { command: "node", args: [settings().mcp_script_path], env: { ATL_AGENT: it.name } } } }, null, 2),
      notes: ["Chỉ thêm hoặc sửa mục “agent-timeline”, giữ nguyên các cấu hình khác.", "Bản xem trước: không ghi file thật."],
    };
  },
  install_integration: (a) => {
    const it = mockIntegrations.find((i) => i.id === a.id)!;
    Object.assign(it, { state: "installed", detail: it.hooks ? "MCP: đã cài · Hook: đã cài" : null });
    return { ...it };
  },
  uninstall_integration: (a) => {
    const it = mockIntegrations.find((i) => i.id === a.id)!;
    Object.assign(it, { state: "missing", detail: null });
    return { ...it };
  },
  get_autostart: () => mockAutostart,
  open_in_editor: (a) => {
    throw new Error(`Bản xem trước không mở được VS Code (${a.path}${a.line ? `:${a.line}` : ""})`);
  },
  set_autostart: (a) => {
    mockAutostart = a.enabled as boolean;
  },
  set_store_diff: (a) => {
    db.settings.store_diff = a.value as boolean;
  },
  set_flag: (a) => {
    (db.settings as Record<string, unknown>)[a.key as string] = a.value as boolean;
  },
  set_port: (a) => {
    db.settings.port = a.port as number;
  },
  set_idle_minutes: (a) => {
    db.settings.idle_minutes = a.minutes as number;
  },
  restart_server: () => undefined,
  is_mica: () => false,
};

const READS = new Set([
  "get_stats",
  "list_projects",
  "get_project",
  "list_events",
  "search_events",
  "list_agents",
  "get_settings",
  "get_event_files",
  "is_mica",
  "list_day_sessions",
  "get_activity_days",
]);

export async function mockCall(cmd: string, args: Args): Promise<unknown> {
  const h = handlers[cmd];
  if (!h) throw new Error(`Lệnh không tồn tại: ${cmd}`);
  sweep();
  const result = structuredClone(h(args));
  if (!READS.has(cmd)) notify();
  return result;
}

// ---------- Agent giả lập ----------

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

function simulateTick() {
  sweep();
  // Ưu tiên phiên đang chạy; thỉnh thoảng một agent khác mở phiên mới.
  const running = db.sessions.filter(isRunning);
  // Tối đa 3 phiên chạy cùng lúc, để thanh trạng thái không phình ra khi để app chạy lâu.
  const openNew = running.length === 0 || (running.length < 3 && Math.random() < 0.05);
  let s = openNew ? null : running[Math.floor(Math.random() * running.length)];
  if (!s) {
    const candidates = db.projects.filter((p) => p.status === "active");
    if (!candidates.length) return;
    const p = candidates[Math.floor(Math.random() * candidates.length)];
    const def = DEFS.find((d) => d.name === p.name);
    const agent = def ? def.agents[Math.floor(Math.random() * def.agents.length)] : "Claude Code";
    const goal = def ? def.items[0][1] : "Làm việc trên dự án";
    s = {
      id: ++db.seq.session,
      project_id: p.id,
      agent,
      model: MODELS[agent] ?? null,
      branch: "main",
      goal,
      summary: null,
      started_at: iso(Date.now()),
      last_activity_at: iso(Date.now()),
      ended_at: null,
      commit_hash: null,
    };
    db.sessions.push(s);
  }
  const p = db.projects.find((x) => x.id === s!.project_id)!;
  const def = DEFS.find((d) => d.name === p.name);
  const item: Item = def ? (Math.random() < 0.75 ? def.items[Math.floor(Math.random() * def.items.length)] : ["test", "Chạy test", []]) : ["edit", "Sửa file", ["README.md"]];
  const now = Date.now();
  db.events.push({
    id: ++db.seq.event,
    session_id: s.id,
    project_id: s.project_id,
    ts: iso(now),
    kind: item[0],
    title: item[0] === "test" ? `Chạy test — ${20 + Math.floor(Math.random() * 120)} đạt` : item[1],
    detail: item[0] === "test" ? (def?.testCmd ?? "npm test") : null,
    files: item[2].map((path) => ({
      path,
      added: 1 + Math.floor(Math.random() * 60),
      removed: Math.random() < 0.4 ? 0 : 1 + Math.floor(Math.random() * 20),
    })),
  });
  s.last_activity_at = iso(now);
  notify();
}

let timer: number | undefined;

export function mockSubscribe(cb: () => void): () => void {
  listeners.add(cb);
  if (timer === undefined) timer = window.setInterval(simulateTick, 9000);
  return () => {
    listeners.delete(cb);
    if (!listeners.size && timer !== undefined) {
      window.clearInterval(timer);
      timer = undefined;
    }
  };
}

seed();
