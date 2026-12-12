// Báo cáo standup (SPEC §5.10): tóm tắt agent đã làm gì theo dự án, ghép từ dữ liệu sẵn có, không cần AI.
import { ddmm, shortHash } from "./format";
import type { DaySession } from "./types";

export type StandupRange = "today" | "yesterday" | "week";

const WEEKDAYS = ["Chủ nhật", "Thứ Hai", "Thứ Ba", "Thứ Tư", "Thứ Năm", "Thứ Sáu", "Thứ Bảy"];

/** Khoảng `[from, to)` theo giờ máy và nhãn đầu báo cáo. */
export function standupRange(range: StandupRange, now = new Date()): { from: Date; to: Date; label: string } {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const tomorrow = new Date(start);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const day = (d: Date) => `${WEEKDAYS[d.getDay()]} ${ddmm(d.toISOString())}`;
  if (range === "yesterday") {
    const from = new Date(start);
    from.setDate(from.getDate() - 1);
    return { from, to: start, label: `Hôm qua (${day(from)})` };
  }
  if (range === "week") {
    const from = new Date(start);
    from.setDate(from.getDate() - 6);
    return { from, to: tomorrow, label: `7 ngày qua (${ddmm(from.toISOString())} – ${ddmm(start.toISOString())})` };
  }
  return { from: start, to: tomorrow, label: `Hôm nay (${day(start)})` };
}

const clip = (s: string, max: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
};
const plural = (n: number, unit: string) => `${n} ${unit}`;

function sessionLine(s: DaySession): string {
  const what = s.goal?.trim() || s.events.at(-1)?.title || "(không ghi mục tiêu)";
  const parts = [`${s.agent}${s.running ? " (đang làm)" : ""}: ${clip(what, 90)}`];
  if (s.summary?.trim() && s.summary.trim() !== s.goal?.trim()) parts.push(clip(s.summary, 120));
  let status = "";
  if (s.commit_hash) status = `✓ ${shortHash(s.commit_hash)}`;
  else if (s.later_commit) status = `↳ ${shortHash(s.later_commit)}`;
  else if (!s.running && s.file_count > 0) status = "chưa commit";
  return `• ${parts.join(" — ")}${status ? ` · ${status}` : ""}`;
}

/** Văn bản dán Slack/Teams: mỗi dự án một khối, mỗi phiên một dòng, cuối là dòng tổng. */
export function buildStandup(sessions: DaySession[], label: string, scopeName?: string): string {
  const head = `Standup · ${label}${scopeName ? ` · ${scopeName}` : ""}`;
  if (!sessions.length) return `${head}\n\nKhông có phiên agent nào trong khoảng này.`;
  const byProject = new Map<string, DaySession[]>();
  for (const s of [...sessions].sort((a, b) => a.started_at.localeCompare(b.started_at))) {
    const list = byProject.get(s.project_name) ?? [];
    list.push(s);
    byProject.set(s.project_name, list);
  }
  // Dự án nhiều thao tác lên trước.
  const total = (list: DaySession[]) => list.reduce((n, s) => n + s.event_count, 0);
  const blocks = [...byProject.entries()]
    .sort((a, b) => total(b[1]) - total(a[1]))
    .map(([name, list]) => {
      const files = list.reduce((n, s) => n + s.file_count, 0);
      const stats = [plural(list.length, "phiên"), plural(total(list), "thao tác"), files ? plural(files, "file") : ""].filter(Boolean);
      return [`${name} — ${stats.join(" · ")}`, ...list.map(sessionLine)].join("\n");
    });
  const agents = new Set(sessions.map((s) => s.agent)).size;
  const sum = [
    plural(sessions.length, "phiên"),
    plural(agents, "agent"),
    plural(byProject.size, "dự án"),
    plural(sessions.reduce((n, s) => n + s.event_count, 0), "thao tác"),
  ];
  return [head, ...blocks, `Tổng: ${sum.join(" · ")}`].join("\n\n");
}
