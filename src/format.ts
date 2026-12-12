import type { Kind } from "./types";

export const KINDS: Record<
  Kind,
  { label: string; dot: string }
> = {
  feature: { label: "Tính năng", dot: "#0F6CBD" },
  fix: { label: "Sửa lỗi", dot: "#BC4B09" },
  refactor: { label: "Refactor", dot: "#8764B8" },
  test: { label: "Test", dot: "#107C10" },
  command: { label: "Lệnh", dot: "#616161" },
  edit: { label: "Sửa file", dot: "#8A8886" },
  note: { label: "Ghi chú", dot: "#A0A0A0" },
};
export const KIND_ORDER: Kind[] = ["feature", "fix", "refactor", "test", "command", "edit", "note"];

const AGENT_COLORS = ["#0F6CBD", "#8764B8", "#C239B3", "#0B6A0B", "#CA5010", "#038387", "#4F6BED", "#986F0B"];

export function agentColor(name: string): string {
  let h = 0;
  for (const ch of name.toLowerCase()) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return AGENT_COLORS[h % AGENT_COLORS.length];
}

/** "Claude Code" → "CC", "DeepSeek v4.1 flash" → "DS", "Kiro" → "KI". */
export function initials(name: string): string {
  const words = name.replace(/[^\p{L}\p{N} ]/gu, " ").trim().split(/\s+/);
  const caps = words[0].match(/\p{Lu}/gu);
  if (caps && caps.length >= 2) return caps.slice(0, 2).join("");
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

export function hhmm(ts: string): string {
  return new Date(ts).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", hour12: false });
}

export function ddmm(ts: string): string {
  const d = new Date(ts);
  return `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/** Khoá theo ngày (giờ địa phương), để tách nhóm ngày trong bảng. */
export function dayKey(ts: string): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

export function dayLabel(ts: string): string {
  const now = new Date();
  const yesterday = new Date();
  yesterday.setDate(now.getDate() - 1);
  const k = dayKey(ts);
  if (k === dayKey(now.toISOString())) return `Hôm nay · ${ddmm(ts)}`;
  if (k === dayKey(yesterday.toISOString())) return `Hôm qua · ${ddmm(ts)}`;
  const wd = new Date(ts).toLocaleDateString("vi-VN", { weekday: "long" });
  return `${wd.charAt(0).toUpperCase() + wd.slice(1)} · ${ddmm(ts)}`;
}

export function ago(ts: string): string {
  const s = Math.max(0, (Date.now() - new Date(ts).getTime()) / 1000);
  if (s < 60) return "vừa xong";
  if (s < 3600) return `${Math.floor(s / 60)} phút trước`;
  if (s < 86400) return `${Math.floor(s / 3600)} giờ trước`;
  return `${Math.floor(s / 86400)} ngày trước`;
}

export function duration(from: string, to: string | null): string {
  const m = Math.round(((to ? new Date(to) : new Date()).getTime() - new Date(from).getTime()) / 60000);
  return m < 60 ? `${m} phút` : `${Math.floor(m / 60)} giờ ${m % 60} phút`;
}

export interface DeadlineInfo {
  days: number;
  label: string;
  soon: boolean;
  late: boolean;
}

/** Hạn dạng YYYY-MM-DD → số ngày còn lại, nhãn dd/mm, sắp tới hạn (≤ 5 ngày) / trễ. */
export function deadlineInfo(date: string | null): DeadlineInfo | null {
  if (!date) return null;
  const days = Math.ceil((new Date(date + "T23:59:59").getTime() - Date.now()) / 86400000);
  return { days, label: ddmm(date + "T00:00:00"), soon: days >= 0 && days <= 5, late: days < 0 };
}

/** Ngày theo giờ máy dạng YYYY-MM-DD (khớp `date(ts, 'localtime')` của SQLite). */
export function localDay(t: string | Date): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Ngày dạng YYYY-MM-DD → dd/mm. */
export function dateLabel(date: string): string {
  return ddmm(date + "T00:00:00");
}

/**
 * Mã commit rút gọn 7 ký tự để hiển thị. Chỉ dùng ở giao diện: DB và bản xuất
 * giữ nguyên giá trị agent gửi lên, để `git show` vẫn tra đúng.
 */
export function shortHash(hash: string): string {
  return hash.trim().slice(0, 7);
}

/** Tooltip cho phiên được commit gộp về sau (`later_commit`). */
export function laterCommitTitle(s: { later_commit: string | null; later_commit_session: number | null }): string {
  if (!s.later_commit) return "";
  return `Thay đổi của phiên đã nằm trong commit ${s.later_commit}, commit sau khi phiên kết thúc` +
    (s.later_commit_session ? ` (ở phiên #${s.later_commit_session})` : "");
}

/** Dòng đầu tiên bị đổi trong diff (số dòng mới của hunk đầu `@@ -a,b +c,d @@`), để mở file đúng chỗ. */
export function firstChangedLine(diff: string | null | undefined): number | undefined {
  const m = diff?.match(/^@@ -\d+(?:,\d+)? \+(\d+)/m);
  return m ? Math.max(1, Number(m[1])) : undefined;
}

export function fileName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}
