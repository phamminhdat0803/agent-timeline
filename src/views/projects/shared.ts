import type { EventRow, Project, Session } from "../../types";
import { deadlineInfo } from "../../format";

/** `row` mang sẵn dữ liệu khi dòng không nằm trong chi tiết dự án đang mở (tab Hoạt động, swimlane ở Tất cả dự án). */
export type Selection = { type: "event"; id: number; row?: EventRow } | { type: "session"; id: number; row?: Session } | null;
/**
 * Chọn một dòng. `reveal` mở cột Chi tiết nếu đang ẩn (nháy đúp, Enter/Space);
 * bấm một lần chỉ chọn và tô sáng, không bật lại cột người dùng đã ẩn.
 */
export type SelectFn = (selection: Selection, options?: { reveal?: boolean }) => void;
export type OverviewTab = "events" | "days" | "gantt" | "agents";

/** Màu và nhãn trạng thái hiển thị của dự án (SPEC §3.2). */
export function projectLook(p: Project): { color: string; label: string } {
  const d = deadlineInfo(p.deadline);
  if (p.status === "paused") return { color: "#8A8886", label: "Tạm dừng" };
  if (p.status === "done") return { color: "#107C10", label: "Hoàn thành" };
  if (p.running) return { color: "#13A10E", label: "Agent đang chạy" };
  if (d?.late) return { color: "#C42B1C", label: "Trễ hạn" };
  if (d?.soon) return { color: "#CA5010", label: "Sắp đến hạn" };
  return { color: "#0F6CBD", label: "Đang làm" };
}

export const FILTERS = {
  all: "Tất cả",
  running: "Agent đang chạy",
  active: "Đang làm",
  paused: "Tạm dừng",
  done: "Hoàn thành",
} as const;
export type FilterKey = keyof typeof FILTERS;
