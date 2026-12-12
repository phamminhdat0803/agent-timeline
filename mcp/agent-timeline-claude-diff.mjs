// Diff thật cho hook Claude Code (SPEC §4.4): PreToolUse chụp nội dung, PostToolUse so lại.
// - Edit / MultiEdit / Write / NotebookEdit: chụp đúng file đích.
// - Bash: lệnh shell có thể sửa bất kỳ file nào, nên dựa vào Git: chụp các file đang thay đổi
//   (`git status`) trước lệnh; sau lệnh, file nào mới đổi thì so với bản chụp, hoặc với HEAD nếu
//   trước đó nó còn sạch. Không quét cả thư mục (quá chậm cho mỗi lệnh). Ngoài Git thì bỏ qua.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { FILE_LIMIT, SNAPSHOT_BYTES, acceptable, diffFile, hash, prune, readText, remove } from "./agent-timeline-codex-diff.mjs";

const FILE_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
/** File mới bị đổi trong một lệnh (trước đó còn sạch) phải đọc HEAD từng file: giới hạn để hook không chậm. */
const HEAD_LOOKUPS = 60;
const FILE_BYTES = 512 * 1024;
const string = (value) => (typeof value === "string" && value.trim()) || "";

function git(cwd, args, { buffer = false } = {}) {
  const r = spawnSync("git", ["--no-pager", "-c", "core.quotepath=off", ...args], {
    cwd, timeout: 2000, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: buffer ? "buffer" : "utf8",
  });
  return r.status === 0 ? r.stdout : null;
}

/** `/d/Work/x` (Git Bash) → `D:/Work/x` trên Windows. */
function nativePath(p) {
  const m = process.platform === "win32" && /^\/([a-zA-Z])(\/.*)?$/.exec(p);
  return m ? `${m[1].toUpperCase()}:${m[2] ?? "/"}` : p;
}

/** Thư mục lệnh thực sự chạy: `cd <dir> && …` ở đầu lệnh thắng cwd của phiên. */
export function commandDir(cwd, command) {
  const m = /^\s*(?:cd|pushd|Set-Location)\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))\s*(?:&&|;|\|\|)/i.exec(command ?? "");
  const target = m && (m[1] ?? m[2] ?? m[3]);
  if (!target) return cwd;
  const native = nativePath(target);
  return isAbsolute(native) ? native : cwd ? resolve(cwd, native) : "";
}

function gitRoot(dir) {
  if (!dir) return null;
  const out = git(dir, ["rev-parse", "--show-toplevel"]);
  return out ? resolve(out.trim()) : null;
}

/** File đang khác HEAD (đã sửa, mới, đã xoá), đường dẫn tương đối gốc repo dạng `a/b.ts`. */
function dirtyPaths(root) {
  const out = git(root, ["status", "--porcelain=v1", "-z", "-uall", "--no-renames"]);
  if (out === null) return null;
  const paths = [];
  for (const entry of out.split("\0")) {
    if (entry.length > 3) paths.push(entry.slice(3));
  }
  return paths.filter((p) => acceptable(root, join(root, ...p.split("/"))));
}

/** Nội dung file ở HEAD: undefined nếu chưa có trong HEAD, null nếu nhị phân / quá lớn. */
function headText(root, head, path) {
  if (!head) return undefined;
  const bytes = git(root, ["cat-file", "blob", `${head}:${path}`], { buffer: true });
  if (bytes === null) return undefined;
  if (bytes.length > FILE_BYTES) return null;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return text.includes("\0") ? null : text.replaceAll("\r\n", "\n");
  } catch {
    return null;
  }
}

function stateFile(input, stateDir) {
  const id = string(input.tool_use_id);
  const session = string(input.session_id);
  if (!id || !session) return null;
  const dir = stateDir || join(tmpdir(), "agent-timeline-claude");
  return { dir, file: join(dir, `${hash(JSON.stringify([session, id]))}.json`) };
}

/** PreToolUse: chụp trước. Không bao giờ ném lỗi ra ngoài hook. */
export function claudePreTool(input, { stateDir } = {}) {
  const state = stateFile(input, stateDir);
  if (!state) return;
  const tool = input.tool_name;
  const ti = input.tool_input ?? {};
  let saved;
  if (FILE_TOOLS.has(tool)) {
    const file = string(ti.file_path) || string(ti.notebook_path);
    if (!file || !isAbsolute(file)) return;
    const abs = resolve(file);
    const root = dirname(abs);
    if (!acceptable(root, abs)) return;
    const text = readText(root, abs);
    saved = { mode: "file", file: abs, before: text ?? null, exists: text !== undefined };
  } else if (tool === "Bash") {
    const root = gitRoot(commandDir(string(input.cwd), string(ti.command)));
    if (!root) return;
    const dirty = dirtyPaths(root);
    if (!dirty || dirty.length > FILE_LIMIT) return;
    const before = Object.create(null);
    let bytes = 0;
    for (const p of dirty) {
      const text = readText(root, join(root, ...p.split("/")));
      before[p] = text === undefined ? "\u0000deleted" : text;
      if (typeof text === "string" && (bytes += Buffer.byteLength(text)) > SNAPSHOT_BYTES) return;
    }
    saved = { mode: "git", root, head: (git(root, ["rev-parse", "--verify", "-q", "HEAD"]) ?? "").trim(), before };
  } else {
    return;
  }
  mkdirSync(state.dir, { recursive: true, mode: 0o700 });
  prune(state.dir, Date.now());
  writeFileSync(state.file, JSON.stringify(saved), { mode: 0o600 });
}

/** Danh sách file thật sự đổi `[{path, added, removed, diff}]`, hoặc null nếu không có bản chụp. */
export function claudePostTool(input, { stateDir } = {}) {
  const state = stateFile(input, stateDir);
  if (!state) return null;
  const owned = `${state.file}.${process.pid}`;
  try {
    renameSync(state.file, owned);
  } catch {
    return null;
  }
  let saved;
  try {
    saved = JSON.parse(readFileSync(owned, "utf8"));
  } catch {
    return null;
  } finally {
    remove(owned);
  }

  /** [đường dẫn gửi đi, trước, sau]; undefined = file không tồn tại, null = không đọc được. */
  const changes = [];
  if (saved.mode === "file") {
    const root = dirname(saved.file);
    const before = saved.exists ? saved.before : undefined;
    const after = readText(root, saved.file);
    if (before !== null && after !== null && before !== after) changes.push([saved.file, before, after]);
  } else if (saved.mode === "git") {
    const { root, head } = saved;
    const before = saved.before ?? {};
    const now = dirtyPaths(root);
    if (now === null) return null;
    let lookups = 0;
    for (const p of new Set([...Object.keys(before), ...now])) {
      const abs = join(root, ...p.split("/"));
      let prev;
      if (Object.hasOwn(before, p)) {
        prev = before[p] === "\u0000deleted" ? undefined : before[p];
      } else {
        if (++lookups > HEAD_LOOKUPS) break;
        prev = headText(root, head, p);
      }
      const cur = readText(root, abs);
      if (prev === null || cur === null || prev === cur) continue;
      changes.push([abs.split("/").join(sep), prev, cur]);
    }
  }
  if (!changes.length) return [];

  mkdirSync(state.dir, { recursive: true, mode: 0o700 });
  const work = mkdtempSync(join(state.dir, "diff-"));
  try {
    return changes.map(([path, prev, cur]) => diffFile(work, path, prev, cur));
  } finally {
    remove(join(work, "before.txt"));
    remove(join(work, "after.txt"));
    try {
      rmdirSync(work);
    } catch {
      /* đã dọn */
    }
  }
}

