// Kênh lệnh dùng chung: bảng lệnh Ctrl+K (SPEC §5.8) phát lệnh, màn hình nào đang mở thì xử lý.
import { useEffect, useRef } from "react";
import type { Selection } from "./views/projects/shared";

export type CommandId =
  | "expand-all"
  | "collapse-all"
  | "new-project"
  | "focus-search"
  | "export-md"
  | "export-csv"
  | "export-json"
  | "welcome"
  | "standup";

const EVENT = "atl:command";

export function runCommand(id: CommandId): void {
  window.dispatchEvent(new CustomEvent(EVENT, { detail: id }));
}

/** Đăng ký xử lý một lệnh trong lúc component còn hiển thị. */
export function useCommand(id: CommandId, handler: () => void): void {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    const on = (e: Event) => {
      if ((e as CustomEvent<CommandId>).detail === id) ref.current();
    };
    window.addEventListener(EVENT, on);
    return () => window.removeEventListener(EVENT, on);
  }, [id]);
}

// Chọn một phiên/thao tác (có thể ở dự án khác): màn Dự án xoá lựa chọn mỗi khi đổi dự án,
// nên lựa chọn chờ ở đây cho tới khi màn Dự án của đúng dự án đó lấy đi.
let pending: { sel: Selection; projectId: number | null } | null = null;
const SELECT_EVENT = "atl:select";

export function requestSelection(sel: Selection, projectId: number | null): void {
  pending = { sel, projectId };
  window.dispatchEvent(new Event(SELECT_EVENT));
}

/** Lấy lựa chọn đang chờ nếu nó thuộc `projectId`. */
export function takeSelection(projectId: number | null): Selection {
  if (!pending || pending.projectId !== projectId) return null;
  const { sel } = pending;
  pending = null;
  return sel;
}

/** Nhận lựa chọn gửi tới khi màn đang mở đúng dự án (không đổi dự án). */
export function useSelectionRequests(projectId: number | null, handler: (sel: Selection) => void): void {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    const on = () => {
      const sel = takeSelection(projectId);
      if (sel) ref.current(sel);
    };
    window.addEventListener(SELECT_EVENT, on);
    return () => window.removeEventListener(SELECT_EVENT, on);
  }, [projectId]);
}
