// Test cho bridge: `node --test mcp/` (hoặc `npm run test:mcp`).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { createMcp, eventFromTool, isUnsafeCwd, lineDelta, TOOLS } from "./agent-timeline-mcp.mjs";

const SCRIPT = fileURLToPath(new URL("./agent-timeline-mcp.mjs", import.meta.url));
const LOG = join(dirname(SCRIPT), "hook.log");

// Máy chủ giả: ghi lại request, trả lời giống app thật.
const seen = [];
let server;
let nextSession = 100;
before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = body ? JSON.parse(body) : null;
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, origin: req.headers.origin, body: json });
      const send = (status, obj) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.headers.authorization !== "Bearer tk") return send(401, { ok: false, error: "Token sai" });
      if (req.url === "/api/health") return send(200, { ok: true, app: "agent-timeline", version: "0.1.0" });
      if (req.url === "/api/sessions/start") return send(200, { ok: true, session_id: ++nextSession, project_slug: "demo" });
      if (req.url === "/api/events") return send(200, { ok: true, event_id: 7, session_id: json.session_id ?? 55 });
      if (req.url === "/api/sessions/end") return send(200, { ok: true, session_id: json.session_id ?? 55 });
      if (req.url.startsWith("/api/timeline"))
        return send(200, {
          ok: true,
          project: { id: 1, slug: "demo", name: "Demo" },
          sessions: [
            {
              id: 9,
              agent: "Claude Code",
              goal: "Ký HMAC",
              summary: "Xong",
              started_at: "2026-12-11T01:00:00Z",
              ended_at: "2026-12-11T02:00:00Z",
              commit_hash: "abc1234",
              events: [{ ts: "2026-12-11T01:30:00Z", kind: "fix", title: "Sửa retry", files: ["src/retry.ts"] }],
            },
          ],
        });
      send(404, { ok: false, error: "không có" });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  process.env.ATL_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.ATL_TOKEN = "tk";
});
after(() => {
  server.close();
  if (existsSync(LOG)) rmSync(LOG);
});
const last = () => seen[seen.length - 1];

test("đếm dòng thêm/bớt theo dòng", () => {
  assert.deepEqual(lineDelta("a\nb\nc\n", "a\nB\nc\nd\n"), { added: 2, removed: 1 });
  assert.deepEqual(lineDelta(undefined, "x"), { added: 1, removed: 0 });
  assert.deepEqual(lineDelta("x\r\ny", "x\ny"), { added: 0, removed: 0 });
});

test("chuyển tool của Claude Code thành thao tác", () => {
  const edit = eventFromTool("Edit", { file_path: "D:\\p\\src\\a.ts", old_string: "x", new_string: "x\ny" });
  assert.equal(edit.kind, "edit");
  assert.equal(edit.title, "Sửa a.ts");
  assert.deepEqual([edit.files[0].added, edit.files[0].removed], [1, 0]);

  const multi = eventFromTool("MultiEdit", {
    file_path: "b.ts",
    edits: [
      { old_string: "1", new_string: "2" },
      { old_string: "3", new_string: "3\n4" },
    ],
  });
  assert.equal(multi.title, "Sửa b.ts (2 chỗ)");
  assert.deepEqual([multi.files[0].added, multi.files[0].removed], [2, 1]);

  assert.equal(eventFromTool("Write", { file_path: "c.md", content: "a\nb\nc" }).files[0].added, 3);
  assert.equal(eventFromTool("Bash", { command: "cargo test --lib" }).kind, "test");
  assert.equal(eventFromTool("Bash", { command: "npm run build", description: "Build kiểm tra" }).title, "Build kiểm tra");
  assert.equal(eventFromTool("Bash", { command: "git status" }).kind, "command");
  assert.equal(eventFromTool("Read", { file_path: "x" }), null);
  assert.equal(eventFromTool("Bash", { command: "  " }), null);
});

test("không tự tạo dự án ở thư mục home / gốc ổ đĩa", () => {
  assert.equal(isUnsafeCwd(homedir()), true);
  assert.equal(isUnsafeCwd("C:\\"), true);
  assert.equal(isUnsafeCwd("C:\\Windows\\System32"), true);
  assert.equal(isUnsafeCwd("D:\\Workspace\\Tauri\\agent-timeline"), false);
});

test("MCP: initialize, tools/list, notification", async () => {
  const mcp = createMcp({ cwd: "D:\\code\\demo", agent: "Cursor" });
  const init = await mcp.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.equal(init.result.serverInfo.name, "agent-timeline");
  const list = await mcp.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.deepEqual(
    list.result.tools.map((t) => t.name),
    TOOLS.map((t) => t.name),
  );
  assert.equal(await mcp.handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  const bad = await mcp.handle({ jsonrpc: "2.0", id: 3, method: "resources/list" });
  assert.equal(bad.error.code, -32601);
});

const callTool = (mcp, name, args) => mcp.handle({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: args } });

test("MCP cài chung cho mọi dự án: agent báo cwd qua start_session", async () => {
  const mcp = createMcp({ cwd: homedir(), agent: "Codex" });
  const refused = await callTool(mcp, "log_event", { kind: "note", title: "x" });
  assert.match(refused.result.content[0].text, /Truyền cwd/);
  const relative = await callTool(mcp, "start_session", { goal: "Việc", cwd: "relative\\dir" });
  assert.match(relative.result.content[0].text, /Truyền cwd/, "bỏ qua đường dẫn tương đối");
  await callTool(mcp, "start_session", { goal: "Việc", branch: "main", cwd: "D:\\code\\shop" });
  assert.equal(last().body.cwd, "D:\\code\\shop");
  await callTool(mcp, "end_session", { summary: "Xong" });
  await callTool(mcp, "log_event", { kind: "note", title: "Sau đó" });
  assert.equal(last().body.cwd, "D:\\code\\shop", "nhớ thư mục cho các lần gọi sau");
});

test("MCP: phiên đi qua start → log → end", async () => {
  const mcp = createMcp({ cwd: "D:\\code\\demo", agent: "Cursor", project: "demo" });
  const start = await callTool(mcp, "start_session", { goal: "Ký HMAC", branch: "main" });
  assert.match(start.result.content[0].text, /phiên #\d+/);
  assert.equal(last().body.project, "demo");
  assert.equal(last().auth, "Bearer tk");
  assert.equal(last().origin, undefined, "không gửi Origin (app chặn request từ trình duyệt)");
  const sid = mcp.sessionId;

  await callTool(mcp, "log_event", { kind: "fix", title: "Sửa retry", files: [{ path: "src/retry.ts", added: 3, removed: 1 }] });
  assert.equal(last().body.session_id, sid);
  assert.equal(last().body.source, "mcp");

  const end = await callTool(mcp, "end_session", { summary: "Xong", commit_hash: "abc1234" });
  assert.match(end.result.content[0].text, new RegExp(`#${sid}`));
  assert.equal(mcp.sessionId, null);

  // Sau khi kết thúc, log_event gửi theo dự án để app tự gom phiên.
  await callTool(mcp, "log_event", { kind: "note", title: "Ghi chú" });
  assert.equal(last().body.session_id, undefined);
  assert.equal(last().body.project, "demo");
});

test("MCP: get_timeline trả về văn bản dễ đọc", async () => {
  const mcp = createMcp({ cwd: "D:\\code\\demo", agent: "Cursor" });
  const r = await callTool(mcp, "get_timeline", { limit: 2 });
  const text = r.result.content[0].text;
  assert.match(last().url, /cwd=D%3A%5Ccode%5Cdemo/);
  assert.match(text, /Phiên #9/);
  assert.match(text, /\[fix\] Sửa retry \(src\/retry\.ts\)/);
  assert.match(text, /commit abc1234/);
});

test("MCP: thiếu dự án ở thư mục home → báo lỗi rõ ràng, không gửi gì", async () => {
  const before = seen.length;
  const mcp = createMcp({ cwd: homedir(), agent: "Cursor" });
  const r = await callTool(mcp, "log_event", { kind: "note", title: "x" });
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /ATL_PROJECT/);
  assert.equal(seen.length, before);
});

test("MCP: app chưa chạy → không báo lỗi cho agent", async () => {
  const url = process.env.ATL_URL;
  process.env.ATL_URL = "http://127.0.0.1:1";
  try {
    const mcp = createMcp({ cwd: "D:\\code\\demo", agent: "Cursor", project: "demo" });
    const r = await callTool(mcp, "log_event", { kind: "note", title: "x" });
    assert.equal(r.result.isError, undefined);
    assert.match(r.result.content[0].text, /chưa chạy/);
  } finally {
    process.env.ATL_URL = url;
  }
});

function runScript(args, stdin, envExtra = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env, ...envExtra } });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => resolve({ code, out, err }));
    p.stdin.end(stdin ?? "");
  });
}

test("Codex apply_patch ghi diff theo từng tool, kể cả file cũ và file mới ngoài Git", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "atl-codex-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const updated = join(root, "tệp cũ.txt");
  const created = join(root, "tệp mới.txt");
  writeFileSync(updated, "giữ\r\ndòng cũ\r\ncuối\r\n");
  const input = {
    session_id: "test-codex", turn_id: "turn-patch", tool_use_id: "patch-1", tool_name: "apply_patch",
    cwd: homedir(), tool_input: { command: `*** Begin Patch\n*** Update File: ${updated}\n*** Add File: ${created}\n*** End Patch` },
  };
  const run = (hook_event_name) => runScript(["codex-hook", root, "demo"], JSON.stringify({ ...input, hook_event_name }));
  const initial = seen.length;
  assert.equal((await run("PreToolUse")).code, 0);
  assert.equal(seen.length, initial);
  writeFileSync(updated, "giữ\ndòng mới  \ncuối\n");
  writeFileSync(created, "một\nhai\n");
  const result = await run("PostToolUse");
  assert.deepEqual(result, { code: 0, out: "", err: "" });
  assert.equal(seen.length, initial + 1);
  const { agent, project, cwd, external_id, kind, source, files } = last().body;
  assert.deepEqual([agent, project, cwd, external_id, kind, source], ["Codex", "demo", root, "codex:test-codex:demo", "edit", "hook"]);
  assert.deepEqual(files.map((file) => [file.path, file.added, file.removed]), [["tệp cũ.txt", 1, 1], ["tệp mới.txt", 2, 0]]);
  assert.match(files[0].diff, /-dòng cũ\n\+dòng mới {2}\n/);
  assert.match(files[1].diff, /\+một\n\+hai/);
  await run("PostToolUse");
  assert.equal(seen.length, initial + 1);
});

test("Codex Bash ghi file bị xoá, bỏ qua file riêng tư và lệnh chỉ đọc", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "atl-codex-shell-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const deleted = join(root, "delete.txt");
  writeFileSync(deleted, "một\nhai\n");
  writeFileSync(join(root, ".env.local"), "DUMMY=before\n");
  mkdirSync(join(root, "node_modules"));
  const run = (tool_use_id, hook_event_name, cwd = root) => runScript(["codex-hook", root, "demo"], JSON.stringify({
    session_id: "test-codex", turn_id: "turn-shell", tool_use_id, tool_name: "Bash", cwd, hook_event_name,
    tool_input: { command: "fixture shell command without the root path" },
  }));
  const initial = seen.length;
  await run("readonly", "PreToolUse");
  await run("readonly", "PostToolUse");
  await run("outside", "PreToolUse", homedir());
  writeFileSync(join(root, "outside.txt"), "changed elsewhere\n");
  await run("outside", "PostToolUse", homedir());
  assert.equal(seen.length, initial);
  await run("delete", "PreToolUse");
  unlinkSync(deleted);
  writeFileSync(join(root, ".env.local"), "DUMMY=after\n");
  writeFileSync(join(root, "node_modules", "generated.txt"), "ignored\n");
  await run("delete", "PostToolUse");
  assert.equal(seen.length, initial + 1);
  const [file] = last().body.files;
  assert.equal(last().body.files.length, 1);
  assert.deepEqual([file.path, file.added, file.removed], ["delete.txt", 0, 2]);
  assert.match(file.diff, /-một\n-hai/);
});

function gitInit(root) {
  const run = (...args) => spawnSync("git", args, { cwd: root, windowsHide: true });
  run("init", "-q");
  run("config", "user.email", "t@example.com");
  run("config", "user.name", "t");
  run("config", "core.autocrlf", "false");
  run("add", "-A");
  run("commit", "-qm", "init");
}

async function claudeTool(tool_use_id, tool_name, tool_input, cwd) {
  const base = { session_id: "cc-diff", tool_use_id, tool_name, tool_input, cwd };
  await runScript(["hook"], JSON.stringify({ ...base, hook_event_name: "PreToolUse" }), { ATL_AGENT: "Claude Code" });
  return async () => {
    const before = seen.length;
    const r = await runScript(["hook"], JSON.stringify({ ...base, hook_event_name: "PostToolUse" }), { ATL_AGENT: "Claude Code" });
    assert.deepEqual([r.code, r.out], [0, ""]);
    assert.equal(seen.length, before + 1);
    return last().body;
  };
}

test("hook Claude Code: Bash sửa file → diff thật, so với HEAD hoặc bản đang sửa dở", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "atl-cc-bash-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "sạch.ts"), "một\nhai\nba\n");
  writeFileSync(join(root, "dở.ts"), "x\n");
  writeFileSync(join(root, "yên.ts"), "giữ\n");
  gitInit(root);
  writeFileSync(join(root, "dở.ts"), "x\ny\n"); // đang sửa dở trước lệnh
  writeFileSync(join(root, "yên.ts"), "giữ\nđổi trước\n"); // dở nhưng lệnh không đụng
  mkdirSync(join(root, "node_modules"));
  const sub = join(root, "src");
  mkdirSync(sub);

  // Lệnh chạy từ thư mục cha qua `cd`: vẫn tìm ra repo.
  const post = await claudeTool("bash-1", "Bash", { command: `cd "${root}" && python sửa.py`, description: "Sửa bằng script" }, tmpdir());
  writeFileSync(join(root, "sạch.ts"), "một\nHAI\nba\n");
  writeFileSync(join(root, "dở.ts"), "x\ny\nz\n");
  writeFileSync(join(sub, "mới.ts"), "a\nb\n");
  writeFileSync(join(root, "node_modules", "rác.js"), "x\n");
  const ev = await post();
  assert.equal(ev.kind, "command");
  const files = Object.fromEntries(ev.files.map((f) => [f.path.split(/[\\/]/).slice(-1)[0], f]));
  assert.deepEqual(Object.keys(files).sort(), ["dở.ts", "mới.ts", "sạch.ts"]);
  assert.deepEqual([files["sạch.ts"].added, files["sạch.ts"].removed], [1, 1]);
  assert.match(files["sạch.ts"].diff, /^@@ -1,3 \+1,3 @@/);
  assert.match(files["sạch.ts"].diff, /-hai\n\+HAI/);
  assert.deepEqual([files["dở.ts"].added, files["dở.ts"].removed], [1, 0]); // chỉ phần lệnh thêm, không tính phần dở trước đó
  assert.deepEqual([files["mới.ts"].added, files["mới.ts"].removed], [2, 0]);
  assert.ok(isAbsolute(files["mới.ts"].path));

  // Lệnh chỉ đọc: không gắn file nào.
  const readonly = await claudeTool("bash-2", "Bash", { command: "git status" }, root);
  assert.deepEqual((await readonly()).files, []);
});

test("hook Claude Code: Edit có số dòng thật, Write đè file có diff", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "atl-cc-edit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "a.ts");
  writeFileSync(file, "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n");
  const edit = await claudeTool("edit-1", "Edit", { file_path: file, old_string: "8", new_string: "tám" }, root);
  writeFileSync(file, "1\n2\n3\n4\n5\n6\n7\ntám\n9\n10\n");
  const e = await edit();
  assert.equal(e.files.length, 1);
  assert.match(e.files[0].diff, /^@@ -5,6 \+5,6 @@/); // dòng thật, để mở VS Code đúng chỗ
  assert.deepEqual([e.files[0].added, e.files[0].removed], [1, 1]);

  const write = await claudeTool("write-1", "Write", { file_path: file, content: "mới\n" }, root);
  writeFileSync(file, "mới\n");
  const w = await write();
  assert.deepEqual([w.files[0].added, w.files[0].removed], [1, 10]);
  assert.match(w.files[0].diff, /\+mới/);

  // Không có bản chụp (hook cũ chỉ có PostToolUse): giữ cách cũ.
  const r = await runScript(["hook"], JSON.stringify({ session_id: "cc-diff", tool_use_id: "no-pre", cwd: root, hook_event_name: "PostToolUse",
    tool_name: "Edit", tool_input: { file_path: file, old_string: "mới", new_string: "cũ" } }), { ATL_AGENT: "Claude Code" });
  assert.equal(r.code, 0);
  assert.deepEqual([last().body.files[0].added, last().body.files[0].removed], [1, 1]);
});

test("hook: PostToolUse ghi thao tác, im lặng, thoát 0", async () => {
  const r = await runScript(
    ["hook"],
    JSON.stringify({
      session_id: "cc-42",
      cwd: "D:\\code\\demo",
      hook_event_name: "PostToolUse",
      tool_name: "Edit",
      tool_input: { file_path: "D:\\code\\demo\\src\\a.ts", old_string: "a", new_string: "b" },
    }),
    { ATL_AGENT: "Claude Code" },
  );
  assert.deepEqual([r.code, r.out], [0, ""]);
  const req = last();
  assert.equal(req.url, "/api/events");
  assert.deepEqual([req.body.external_id, req.body.source, req.body.agent, req.body.cwd], ["cc-42", "hook", "Claude Code", "D:\\code\\demo"]);
});

test("hook: UserPromptSubmit đặt mục tiêu, SessionEnd đóng phiên", async () => {
  await runScript(["hook"], JSON.stringify({ session_id: "cc-42", cwd: "D:\\code\\demo", hook_event_name: "UserPromptSubmit", prompt: "\n  Thêm ký HMAC cho webhook\nchi tiết..." }));
  assert.equal(last().url, "/api/sessions/start");
  assert.equal(last().body.goal, "Thêm ký HMAC cho webhook");
  await runScript(["hook"], JSON.stringify({ session_id: "cc-42", cwd: "D:\\code\\demo", hook_event_name: "SessionEnd", reason: "exit" }));
  assert.equal(last().url, "/api/sessions/end");
  assert.equal(last().body.external_id, "cc-42");
});

test("hook: app tắt hoặc JSON hỏng vẫn thoát 0, không in gì", async () => {
  const off = await runScript(["hook"], JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "ls" } }), {
    ATL_URL: "http://127.0.0.1:1",
  });
  assert.deepEqual([off.code, off.out], [0, ""]);
  const broken = await runScript(["hook"], "{không phải json");
  assert.deepEqual([broken.code, broken.out], [0, ""]);
  assert.ok(existsSync(LOG), "lỗi được ghi vào hook.log");
});

test("check: báo OK hoặc lỗi token", async () => {
  const ok = await runScript(["check"]);
  assert.equal(ok.code, 0);
  assert.match(ok.out, /^OK/);
  const bad = await runScript(["check"], "", { ATL_TOKEN: "sai" });
  assert.equal(bad.code, 1);
  assert.match(bad.err, /Token/);
});

test("MCP qua stdio: trả lời đúng thứ tự từng dòng", async () => {
  const lines = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "start_session", arguments: { goal: "x" } } },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "log_event", arguments: { kind: "note", title: "y" } } },
  ];
  const r = await runScript([], lines.map((l) => JSON.stringify(l)).join("\n") + "\n", { ATL_PROJECT: "demo" });
  assert.deepEqual([r.code, r.err], [0, ""], "MCP đóng stdin phải thoát sạch sau khi trả hết phản hồi");
  const replies = r.out.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(
    replies.map((x) => x.id),
    [1, 2, 3],
  );
  const sid = Number(/#(\d+)/.exec(replies[1].result.content[0].text)[1]);
  assert.equal(last().body.session_id, sid, "log_event dùng phiên vừa mở");
});
