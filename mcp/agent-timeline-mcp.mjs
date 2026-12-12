#!/usr/bin/env node
// Agent Timeline bridge — một file, không phụ thuộc gói ngoài (Node ≥ 18). SPEC §4.4.
//
//   node agent-timeline-mcp.mjs          → MCP server qua stdio (agent tự gọi tool)
//   node agent-timeline-mcp.mjs hook     → hook của Claude Code: đọc JSON từ stdin, ghi thao tác
//   node agent-timeline-mcp.mjs codex-hook <thư mục> <mã dự án> [thư mục chat] → diff trước/sau của Codex
//   node agent-timeline-mcp.mjs check    → kiểm tra kết nối tới app
//
// Biến môi trường (đều tuỳ chọn):
//   ATL_PROJECT  mã dự án (slug); bỏ trống thì nhận theo thư mục đang làm việc
//   ATL_AGENT    tên agent hiển thị trên timeline
//   ATL_URL, ATL_TOKEN  địa chỉ và token; bỏ trống thì đọc bridge.json cạnh file này (app tự ghi)
//
// App Agent Timeline chép file này ra %APPDATA%\agent-timeline\ mỗi lần khởi động.

import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const VERSION = "0.1.0";
const HERE = dirname(fileURLToPath(import.meta.url));
const KINDS = ["feature", "fix", "refactor", "test", "command", "edit", "note"];
const env = (name) => {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : undefined;
};

// ---------------- Kết nối tới app ----------------

/** Lỗi khi app chưa chạy / không với tới được. */
export class OfflineError extends Error {}
/** App trả lỗi (400/401/404…). */
export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readBridge() {
  try {
    return JSON.parse(readFileSync(join(HERE, "bridge.json"), "utf8"));
  } catch {
    return {};
  }
}

/** URL và token: biến môi trường trước, sau đó bridge.json (đọc lại mỗi lần để nhận token/cổng mới). */
export function connection() {
  const b = readBridge();
  const url = (env("ATL_URL") ?? b.url ?? "http://127.0.0.1:47821").replace(/\/+$/, "").replace(/\/api$/, "");
  return { url, token: env("ATL_TOKEN") ?? b.token ?? "" };
}

export async function api(method, path, body, { timeout = 5000 } = {}) {
  const { url, token } = connection();
  let res;
  try {
    res = await fetch(`${url}/api${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
  } catch (e) {
    const why = e?.name === "TimeoutError" ? "không phản hồi" : "chưa chạy";
    throw new OfflineError(`Agent Timeline ${why} (${url})`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? `HTTP ${res.status}`);
  return data;
}

// ---------------- Tiện ích ----------------

const lines = (s) => (typeof s === "string" && s.length ? s.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n") : []);

/** Số dòng thêm/bớt giữa hai đoạn văn bản (so khớp theo dòng, không cần thứ tự). */
export function lineDelta(before, after) {
  const pool = new Map();
  for (const l of lines(before)) pool.set(l, (pool.get(l) ?? 0) + 1);
  let added = 0;
  for (const l of lines(after)) {
    const n = pool.get(l) ?? 0;
    if (n > 0) pool.set(l, n - 1);
    else added++;
  }
  let removed = 0;
  for (const n of pool.values()) removed += n;
  return { added, removed };
}

const clip = (s, n) => {
  const one = String(s ?? "").replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
};

/** Thư mục không nên tự tạo dự án (home, gốc ổ đĩa, thư mục hệ thống). */
export function isUnsafeCwd(cwd) {
  const p = resolve(cwd).replace(/[\\/]+$/, "").toLowerCase();
  const home = resolve(homedir()).replace(/[\\/]+$/, "").toLowerCase();
  if (p === home || p === parse(p).root.replace(/[\\/]+$/, "").toLowerCase() || p === "") return true;
  return /^[a-z]:[\\/](windows|program files)/.test(p) || /[\\/]system32([\\/]|$)/.test(p);
}

function gitBranch(cwd) {
  try {
    const out = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const b = out.toString().trim();
    return b && b !== "HEAD" ? b : undefined;
  } catch {
    return undefined;
  }
}

function logToFile(msg) {
  try {
    const file = join(HERE, "hook.log");
    try {
      // Quá 1 MB thì bắt đầu lại, để log không phình mãi.
      if (statSync(file).size > 1024 * 1024) writeFileSync(file, "");
    } catch {}
    appendFileSync(file, `${new Date().toISOString()} ${msg}\n`);
  } catch {}
}

// ---------------- Hook (Claude Code) ----------------

const TEST_CMD = /\b(test|tests|vitest|jest|pytest|mocha|phpunit|rspec)\b|cargo\s+test|go\s+test|npm\s+t\b/i;
const DIFF_LIMIT = 64 * 1024;

const diffText = (before, after) =>
  [...lines(before).map((l) => `-${l}`), ...lines(after).map((l) => `+${l}`)].join("\n").slice(0, DIFF_LIMIT);

/** Chuyển một lần gọi tool của Claude Code thành thao tác (null = bỏ qua). */
export function eventFromTool(tool, input = {}) {
  const file = input.file_path ?? input.notebook_path;
  switch (tool) {
    case "Edit": {
      const d = lineDelta(input.old_string, input.new_string);
      return {
        kind: "edit",
        title: `Sửa ${basename(file ?? "file")}`,
        files: file ? [{ path: file, ...d, diff: diffText(input.old_string, input.new_string) }] : [],
      };
    }
    case "MultiEdit": {
      const edits = Array.isArray(input.edits) ? input.edits : [];
      const d = edits.reduce(
        (acc, e) => {
          const x = lineDelta(e.old_string, e.new_string);
          return { added: acc.added + x.added, removed: acc.removed + x.removed };
        },
        { added: 0, removed: 0 },
      );
      const diff = edits.map((e) => diffText(e.old_string, e.new_string)).join("\n@@\n").slice(0, DIFF_LIMIT);
      return {
        kind: "edit",
        title: `Sửa ${basename(file ?? "file")} (${edits.length} chỗ)`,
        files: file ? [{ path: file, ...d, diff }] : [],
      };
    }
    case "Write":
      return {
        kind: "edit",
        title: `Ghi ${basename(file ?? "file")}`,
        files: file ? [{ path: file, added: lines(input.content).length, removed: 0 }] : [],
      };
    case "NotebookEdit":
      return { kind: "edit", title: `Sửa notebook ${basename(file ?? "")}`, files: file ? [{ path: file, added: 0, removed: 0 }] : [] };
    case "Bash": {
      const cmd = String(input.command ?? "").trim();
      if (!cmd) return null;
      return {
        kind: TEST_CMD.test(cmd) ? "test" : "command",
        title: clip(input.description || cmd, 80),
        detail: cmd.slice(0, 4000),
        files: [],
      };
    }
    default:
      return null;
  }
}

async function runHook() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  const input = JSON.parse(raw);
  const base = {
    agent: env("ATL_AGENT") ?? "Claude Code",
    project: env("ATL_PROJECT"),
    cwd: input.cwd,
    external_id: input.session_id,
  };
  switch (input.hook_event_name) {
    case "PreToolUse": {
      // Chụp nội dung trước khi tool chạy, để PostToolUse có diff thật (kể cả file sửa qua Bash).
      const { claudePreTool } = await import("./agent-timeline-claude-diff.mjs");
      claudePreTool(input);
      break;
    }
    case "PostToolUse": {
      const ev = eventFromTool(input.tool_name, input.tool_input);
      if (!ev) break;
      try {
        const { claudePostTool } = await import("./agent-timeline-claude-diff.mjs");
        const files = claudePostTool(input);
        // Bash: chỉ tin bản chụp (danh sách rỗng = lệnh không sửa gì). Edit/Write: bản chụp không thấy
        // thay đổi (file riêng tư, không đọc được) thì giữ diff dựng từ tham số tool.
        if (files && (files.length || input.tool_name === "Bash")) ev.files = files;
      } catch (e) {
        logToFile(`hook diff: ${e?.message ?? e}`);
      }
      await api("POST", "/events", { ...base, ...ev, source: "hook" }, { timeout: 3000 });
      break;
    }
    case "UserPromptSubmit": {
      const goal = clip(String(input.prompt ?? "").split("\n").find((l) => l.trim()) ?? "", 120);
      await api("POST", "/sessions/start", { ...base, goal: goal || undefined, branch: gitBranch(input.cwd) }, { timeout: 3000 });
      break;
    }
    case "SessionEnd":
      await api("POST", "/sessions/end", { agent: base.agent, external_id: base.external_id }, { timeout: 3000 });
      break;
  }
}

// ---------------- MCP server (stdio, JSON-RPC 2.0) ----------------

const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const fileSchema = {
  type: "object",
  properties: {
    path: { type: "string", description: "Đường dẫn file (tương đối so với dự án hoặc tuyệt đối)" },
    added: { type: "integer", minimum: 0, description: "Số dòng thêm" },
    removed: { type: "integer", minimum: 0, description: "Số dòng bớt" },
    diff: { type: "string", description: "Nội dung unified diff của file, nếu có" },
  },
  required: ["path"],
};

const CWD_HINT =
  "Đường dẫn tuyệt đối tới thư mục gốc dự án đang làm. Nên truyền: cấu hình MCP dùng chung cho mọi dự án không biết agent đang ở thư mục nào.";

export const TOOLS = [
  {
    name: "start_session",
    description:
      "Gọi khi bắt đầu một nhiệm vụ mới. Mở một phiên trên Agent Timeline; các log_event sau đó thuộc phiên này.",
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string", description: "Mục tiêu nhiệm vụ, một câu ngắn" },
        model: { type: "string", description: "Tên model đang dùng" },
        branch: { type: "string", description: "Nhánh git (bỏ trống thì tự đọc)" },
        cwd: { type: "string", description: CWD_HINT },
      },
      required: ["goal"],
    },
  },
  {
    name: "log_event",
    description:
      "Gọi sau MỖI thay đổi có ý nghĩa: thêm tính năng, sửa lỗi, refactor, chạy test, chạy lệnh, sửa file, ghi chú.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: KINDS, description: "Loại thao tác" },
        title: { type: "string", description: "Mô tả một câu" },
        detail: { type: "string", description: "Chi tiết thêm, ví dụ lệnh đã chạy hoặc kết quả test" },
        files: { type: "array", items: fileSchema, description: "Các file đã đổi" },
      },
      required: ["kind", "title"],
    },
  },
  {
    name: "end_session",
    description: "Gọi khi xong nhiệm vụ: tóm tắt kết quả và mã commit nếu đã commit.",
    inputSchema: {
      type: "object",
      properties: {
        summary: { type: "string", description: "Tóm tắt đã làm được gì" },
        commit_hash: { type: "string", description: "Mã commit (nếu có)" },
      },
      required: ["summary"],
    },
  },
  {
    name: "add_milestone",
    description: "Đặt một mốc của dự án, hoặc đánh dấu mốc đã xong (gọi lại cùng tên với done=true).",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Tên mốc" },
        due_date: { type: "string", description: "Hạn, dạng YYYY-MM-DD" },
        done: { type: "boolean", description: "Đã hoàn thành" },
        cwd: { type: "string", description: CWD_HINT },
      },
      required: ["title"],
    },
  },
  {
    name: "get_timeline",
    description: "Xem các phiên gần nhất trên dự án này (lần trước đã làm gì). Chỉ đọc.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 20, description: "Số phiên, mặc định 3" },
        cwd: { type: "string", description: CWD_HINT },
      },
    },
    annotations: { readOnlyHint: true },
  },
];

const hhmm = (iso) => {
  const d = new Date(iso);
  return `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** Trạng thái của một tiến trình MCP: phiên hiện tại và nơi làm việc. */
export function createMcp({ cwd = env("ATL_CWD") ?? process.cwd(), agent = env("ATL_AGENT") ?? "Agent", project = env("ATL_PROJECT") } = {}) {
  let sessionId = null;
  // Thư mục dự án agent báo qua tham số `cwd` (start_session…); dùng cho các lần gọi sau.
  let workspace = null;

  const where = (a = {}) => {
    const given = typeof a.cwd === "string" && a.cwd.trim() && isAbsolute(a.cwd.trim()) ? resolve(a.cwd.trim()) : null;
    if (given && !isUnsafeCwd(given)) workspace = given;
    const dir = workspace ?? cwd;
    if (project) return { project, cwd: dir };
    if (isUnsafeCwd(dir)) {
      throw new ApiError(
        400,
        `Không biết dự án: thư mục làm việc là ${dir}. Truyền cwd = thư mục gốc dự án khi gọi start_session, hoặc đặt ATL_PROJECT=<mã dự án> trong cấu hình MCP.`,
      );
    }
    return { cwd: dir };
  };

  const tools = {
    async start_session(a) {
      const w = where(a);
      const r = await api("POST", "/sessions/start", {
        ...w,
        agent,
        goal: a.goal,
        model: a.model,
        branch: a.branch ?? gitBranch(w.cwd),
      });
      sessionId = r.session_id;
      return `Đã mở phiên #${r.session_id} trên dự án ${r.project_slug}.`;
    },
    async log_event(a) {
      const body = { agent, kind: a.kind, title: a.title, detail: a.detail, files: a.files ?? [], source: "mcp" };
      let r;
      try {
        r = await api("POST", "/events", sessionId ? { ...body, session_id: sessionId } : { ...body, ...where() });
      } catch (e) {
        // Phiên đã bị xoá (cùng dự án) → ghi lại theo thư mục.
        if (!(e instanceof ApiError && e.status === 404 && sessionId)) throw e;
        sessionId = null;
        r = await api("POST", "/events", { ...body, ...where() });
      }
      sessionId = r.session_id;
      return `Đã ghi (#${r.event_id}, phiên #${r.session_id}).`;
    },
    async end_session(a) {
      if (!sessionId) return "Chưa có phiên nào đang mở trong tiến trình này — không có gì để kết thúc.";
      const r = await api("POST", "/sessions/end", { session_id: sessionId, summary: a.summary, commit_hash: a.commit_hash });
      sessionId = null;
      return `Đã kết thúc phiên #${r.session_id}.`;
    },
    async add_milestone(a) {
      const r = await api("POST", "/milestones", { ...where(a), title: a.title, due_date: a.due_date, done: a.done });
      return `Đã lưu mốc #${r.milestone_id}${a.done ? " (xong)" : ""}.`;
    },
    async get_timeline(a) {
      const w = where(a);
      const q = new URLSearchParams({ limit: String(Math.min(Math.max(a.limit ?? 3, 1), 20)) });
      if (w.project) q.set("project", w.project);
      else q.set("cwd", w.cwd);
      let r;
      try {
        r = await api("GET", `/timeline?${q}`);
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return "Dự án này chưa có thao tác nào được ghi.";
        throw e;
      }
      if (!r.sessions.length) return `Dự án ${r.project.name} chưa có phiên nào.`;
      const out = [`Dự án ${r.project.name} (${r.project.slug}) — ${r.sessions.length} phiên gần nhất, mới nhất trước:`];
      for (const s of r.sessions) {
        const end = s.ended_at ? hhmm(s.ended_at) : "đang mở";
        out.push(
          `\n## Phiên #${s.id} · ${s.agent} · ${hhmm(s.started_at)} → ${end}${s.commit_hash ? ` · commit ${s.commit_hash}` : ""}`,
        );
        if (s.goal) out.push(`Mục tiêu: ${s.goal}`);
        for (const e of s.events) {
          out.push(`- ${hhmm(e.ts)} [${e.kind}] ${e.title}${e.files.length ? ` (${e.files.join(", ")})` : ""}`);
        }
        if (s.summary) out.push(`Tóm tắt: ${s.summary}`);
      }
      return out.join("\n");
    },
  };

  /** Xử lý một thông điệp JSON-RPC; trả về phản hồi (hoặc null với notification). */
  async function handle(msg) {
    const { id, method, params = {} } = msg ?? {};
    const reply = (result) => (id === undefined ? null : { jsonrpc: "2.0", id, result });
    const fail = (code, message) => (id === undefined ? null : { jsonrpc: "2.0", id, error: { code, message } });
    switch (method) {
      case "initialize":
        return reply({
          protocolVersion: PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0],
          capabilities: { tools: {} },
          serverInfo: { name: "agent-timeline", version: VERSION },
          instructions:
            "Ghi lại tiến độ lên Agent Timeline: start_session khi bắt đầu nhiệm vụ, log_event sau mỗi thay đổi, end_session khi xong. get_timeline để xem lần trước đã làm gì.",
        });
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: TOOLS });
      case "tools/call": {
        const fn = tools[params.name];
        if (!fn) return fail(-32602, `Không có tool ${params.name}`);
        try {
          return reply({ content: [{ type: "text", text: await fn(params.arguments ?? {}) }] });
        } catch (e) {
          if (e instanceof OfflineError) {
            // Không làm agent dừng việc chỉ vì app timeline chưa mở.
            return reply({ content: [{ type: "text", text: `${e.message} — thao tác này không được ghi, cứ làm tiếp.` }] });
          }
          return reply({ content: [{ type: "text", text: `Lỗi: ${e.message}` }], isError: true });
        }
      }
      default:
        if (method?.startsWith("notifications/")) return null;
        return fail(-32601, `Không hỗ trợ ${method}`);
    }
  }

  return { handle, get sessionId() { return sessionId; } };
}

function runMcp() {
  const mcp = createMcp();
  const send = (obj) => obj && process.stdout.write(JSON.stringify(obj) + "\n");
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  // Xử lý lần lượt: start_session phải xong trước log_event gửi ngay sau nó.
  let queue = Promise.resolve();
  rl.on("line", (line) => {
    if (!line.trim()) return;
    queue = queue.then(async () => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON không hợp lệ" } });
        return;
      }
      for (const m of Array.isArray(msg) ? msg : [msg]) send(await mcp.handle(m));
    });
  });
  // Để Node đóng các handle HTTP/stdout sau phản hồi cuối, tránh lỗi libuv trên Windows.
  rl.on("close", () => queue.then(() => { process.exitCode = 0; }));
}

// ---------------- check ----------------

async function runCheck() {
  const { url, token } = connection();
  try {
    const r = await api("GET", "/health");
    console.log(`OK — Agent Timeline ${r.version} tại ${url}`);
    const project = env("ATL_PROJECT");
    console.log(project ? `Dự án: ${project}` : `Dự án: nhận theo thư mục (${process.cwd()})`);
    console.log(`Agent: ${env("ATL_AGENT") ?? "(chưa đặt ATL_AGENT)"}`);
    return 0;
  } catch (e) {
    console.error(`Lỗi: ${e.message}`);
    if (e instanceof OfflineError) console.error("→ Mở app Agent Timeline, hoặc kiểm tra ATL_URL / cổng trong Cài đặt.");
    else if (e instanceof ApiError && e.status === 401)
      console.error(token ? "→ Token đã đổi: sao chép token mới ở màn Kết nối MCP." : "→ Thiếu token: mở app một lần để tạo bridge.json, hoặc đặt ATL_TOKEN.");
    return 1;
  }
}

// ---------------- main ----------------

const samePath = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
const isMain = !!process.argv[1] && samePath(resolve(process.argv[1]), fileURLToPath(import.meta.url));
if (isMain) {
  const mode = process.argv[2] ?? "mcp";
  if (mode === "hook") {
    // Hook không bao giờ được làm hỏng agent: không in gì ra stdout, luôn thoát 0.
    runHook()
      .catch((e) => logToFile(`hook: ${e?.message ?? e}`))
      .finally(() => process.exit(0));
  } else if (mode === "codex-hook") {
    (async () => {
      const { runCodexDiff } = await import("./agent-timeline-codex-diff.mjs");
      let raw = "";
      for await (const chunk of process.stdin) raw += chunk;
      const [root, project, extraCwd] = process.argv.slice(3);
      await runCodexDiff(JSON.parse(raw), { root, project, extraCwd, api });
    })().catch((e) => logToFile(`codex-hook: ${e?.name ?? "Error"}`)).finally(() => process.exit(0));
  } else if (mode === "check") {
    runCheck().then((code) => process.exit(code));
  } else if (mode === "mcp") {
    runMcp();
  } else if (mode === "--version" || mode === "-v") {
    console.log(VERSION);
  } else {
    console.error(`Không rõ chế độ "${mode}". Dùng: (trống) | hook | codex-hook | check`);
    process.exit(2);
  }
}
