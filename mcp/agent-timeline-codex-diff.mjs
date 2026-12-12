import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

const OMIT_DIRS = new Set([".git", ".codex", "node_modules", "target", "dist", "build", "coverage", ".venv", ".next", "__pycache__"]);
const PRIVATE_FILE = /^(?:\.env(?:\.|$)|\.npmrc$|\.pypirc$|(?:credentials|secrets)\.(?:json|toml|ya?ml)$|id_(?:rsa|ed25519|ecdsa)(?:$|\.))|\.(?:pem|key|p12|pfx|kdbx|db|sqlite3?)(?:$|[-.])/i;
const FILE_BYTES = 512 * 1024;
export const SNAPSHOT_BYTES = 24 * 1024 * 1024;
export const FILE_LIMIT = 2500;
const DIFF_BYTES = 64 * 1024;
export const REQUEST_BYTES = 3 * 1024 * 1024;
const MAX_AGE_MS = 60 * 60 * 1000;
export const hash = (input) => createHash("sha256").update(input).digest("hex");
const string = (value) => (typeof value === "string" && value.trim()) || "";

export function within(root, path) {
  const incoming = relative(root, path);
  return incoming !== ".." && !incoming.startsWith(`..${sep}`) && !isAbsolute(incoming);
}

export function acceptable(root, file) {
  if (!within(root, file)) return false;
  const parts = relative(root, file).split(sep);
  return !parts.some((part) => OMIT_DIRS.has(part.toLowerCase())) && !PRIVATE_FILE.test(parts.at(-1));
}

export function readText(root, file) {
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.size > FILE_BYTES || !within(root, realpathSync(file))) return null;
    const bytes = readFileSync(file);
    if (bytes.length > FILE_BYTES) return null;
    let encoding = "utf-8";
    if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = "utf-16le";
    if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = "utf-16be";
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    return text.includes("\0") ? null : text.replaceAll("\r\n", "\n");
  } catch (error) {
    return error?.code === "ENOENT" || error?.code === "ENOTDIR" ? undefined : null;
  }
}

function patchFiles(root, input) {
  const cwd = string(input.tool_input?.workdir) || string(input.cwd);
  const patch = string(input.tool_input?.command);
  return [...new Set(Array.from(patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm), ([, file]) => {
    const value = file.trim();
    return isAbsolute(value) || cwd ? resolve(cwd || root, value) : "";
  }).filter((file) => file && acceptable(root, file)))];
}

function shellWithin(root, input, extraCwd) {
  const cwd = string(input.tool_input?.workdir) || string(input.tool_input?.cwd) || string(input.cwd);
  if (cwd && within(root, resolve(cwd))) return true;
  if (cwd && extraCwd && within(resolve(extraCwd), resolve(cwd))) return true;
  const normalized = (value) => value.replaceAll("\\", "/").toLowerCase();
  return normalized(string(input.tool_input?.command)).includes(normalized(root));
}

function snapshot(root, paths) {
  const files = Object.create(null);
  let bytes = 0;
  let count = 0;
  function record(file) {
    if (++count > FILE_LIMIT) return false;
    const text = readText(root, file);
    if (text !== undefined) files[relative(root, file).split(sep).join("/")] = text;
    if (typeof text === "string") bytes += Buffer.byteLength(text);
    return bytes <= SNAPSHOT_BYTES;
  }
  if (paths) return paths.every(record) ? files : null;
  const queue = [root];
  while (queue.length) {
    const dir = queue.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      // Không kết luận các file trong thư mục lỗi đọc vừa bị xoá.
      return null;
    }
    for (const entry of entries) {
      const file = join(dir, entry.name);
      if (!acceptable(root, file)) continue;
      if (entry.isDirectory()) queue.push(file);
      else if ((entry.isFile() || entry.isSymbolicLink()) && !record(file)) return null;
    }
  }
  return files;
}

export function remove(path) {
  try { unlinkSync(path); } catch { /* đã dọn */ }
}

export function prune(dir, now) {
  for (const entry of readdirSync(dir)) {
    if (!/^[\da-f]{64}\.json(?:\.\d+)?$/.test(entry)) continue;
    const path = join(dir, entry);
    try {
      if (now - statSync(path).mtimeMs > MAX_AGE_MS) remove(path);
    } catch { /* hook song song đã dọn */ }
  }
}

export function diffFile(work, path, previous, current) {
  const before = join(work, "before.txt");
  const after = join(work, "after.txt");
  writeFileSync(before, previous ?? "", { mode: 0o600 });
  writeFileSync(after, current ?? "", { mode: 0o600 });
  const result = spawnSync("git", ["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--no-color",
    "--text", "--unified=3", "--", before, after], { cwd: work, encoding: "utf8", timeout: 1600,
    windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  if (result.status !== 1) return { path, added: 0, removed: 0 };
  const output = result.stdout.replaceAll("\r\n", "\n");
  const first = output.indexOf("\n@@ ");
  if (first < 0) return { path, added: 0, removed: 0 };
  const body = output.slice(first + 1).replace(/\n$/, "");
  const lines = body.split("\n");
  const added = lines.filter((line) => line.startsWith("+")).length;
  const removed = lines.filter((line) => line.startsWith("-")).length;
  const buffer = Buffer.from(body);
  const diff = buffer.length <= DIFF_BYTES ? body :
    `${buffer.subarray(0, DIFF_BYTES - 80).toString("utf8").replace(/\ufffd$/, "")}\n… diff đã được rút gọn`;
  return { path, added, removed, diff };
}

/** Ghép PreToolUse/PostToolUse bằng ID của tool để chỉ ghi delta của thao tác đó. */
export async function runCodexDiff(input, { root: configuredRoot, project, extraCwd, api, stateDir }) {
  if (!configuredRoot || !isAbsolute(configuredRoot) || !project) return;
  const root = realpathSync(configuredRoot);
  const phase = input.hook_event_name;
  const id = string(input.tool_use_id);
  const session = string(input.session_id);
  if (!id || !session || (phase !== "PreToolUse" && phase !== "PostToolUse")) return;
  if (input.tool_name !== "Bash" && input.tool_name !== "apply_patch") return;
  const key = hash(JSON.stringify([root, project, session, input.turn_id, id]));
  const dir = stateDir || join(tmpdir(), `agent-timeline-codex-${hash(root).slice(0, 16)}`);
  const saved = join(dir, `${key}.json`);

  if (phase === "PreToolUse") {
    const paths = input.tool_name === "apply_patch" ? patchFiles(root, input) : undefined;
    if (paths ? !paths.length : !shellWithin(root, input, extraCwd)) return;
    const before = snapshot(root, paths);
    if (!before) return;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    prune(dir, Date.now());
    writeFileSync(saved, JSON.stringify({ paths, before }), { mode: 0o600 });
    return;
  }

  const owned = `${saved}.${process.pid}`;
  try { renameSync(saved, owned); } catch (error) { if (error?.code === "ENOENT") return; throw error; }
  let captured;
  try { captured = JSON.parse(readFileSync(owned, "utf8")); } finally { remove(owned); }
  const after = snapshot(root, captured.paths);
  if (!after) return;
  const before = captured.before;
  const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((path) => {
    // JSON.parse dùng object thường. Tên file trùng thuộc tính prototype vẫn là đường dẫn hợp lệ.
    const a = Object.hasOwn(before, path) ? before[path] : undefined;
    const b = after[path];
    return a !== null && b !== null && a !== b;
  });
  if (!paths.length) return;

  const work = mkdtempSync(join(dir, "diff-"));
  try {
    let files = [];
    let bytes = 0;
    const send = async () => {
      if (!files.length) return;
      await api("POST", "/events", {
        project, cwd: root, agent: "Codex", external_id: `codex:${session}:${project}`,
        kind: "edit", title: files.length === 1 ? `Sửa ${basename(files[0].path)}` : `Sửa ${files.length} file`,
        detail: input.tool_name === "apply_patch" ? "Codex apply_patch" : "Codex shell", files, source: "hook",
      }, { timeout: 1800 });
      files = [];
      bytes = 0;
    };
    for (const path of paths) {
      const previous = Object.hasOwn(before, path) ? before[path] : undefined;
      const file = diffFile(work, path, previous, after[path]);
      const size = Buffer.byteLength(JSON.stringify(file)) + 1;
      if (bytes + size > REQUEST_BYTES) await send();
      files.push(file);
      bytes += size;
    }
    await send();
  } finally {
    remove(join(work, "before.txt"));
    remove(join(work, "after.txt"));
    rmdirSync(work);
  }
}
