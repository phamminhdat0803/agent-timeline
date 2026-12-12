import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { Milestone } from "./types";

export type Route =
  | { view: "projects"; projectId: number | null }
  | { view: "live" }
  | { view: "mcp" }
  | { view: "settings" };

export type ThemeMode = "system" | "light" | "dark";
export type Density = "normal" | "compact";
export type ToastIntent = "info" | "success" | "warning" | "error";

export interface AppCtx {
  route: Route;
  go: (r: Route) => void;
  /** Tăng mỗi khi cần tải lại dữ liệu (F5, thao tác mới, sau khi sửa). */
  rev: number;
  refresh: () => void;
  notify: (msg: string, intent?: ToastIntent) => void;
  /** Chạy một thao tác sửa dữ liệu: lỗi thì báo, xong thì (báo `ok` và) tải lại. Trả về true nếu thành công. */
  act: (job: () => Promise<unknown>, ok?: string) => Promise<boolean>;
  deleteMilestone: (milestone: Milestone) => Promise<boolean>;
  deletedMilestone: Milestone | undefined;
  undoMilestoneDeletion: () => Promise<void>;
  themeMode: ThemeMode;
  setThemeMode: (m: ThemeMode) => void;
  /** Mật độ dòng: "compact" thu chiều cao dòng để xem được nhiều phiên hơn (SPEC §5.5). */
  density: Density;
  setDensity: (d: Density) => void;
}

export const AppContext = createContext<AppCtx | null>(null);

export function useApp(): AppCtx {
  const c = useContext(AppContext);
  if (!c) throw new Error("useApp ngoài AppContext");
  return c;
}

/** Tải dữ liệu, tự tải lại khi `rev` hoặc `deps` đổi. Giữ dữ liệu cũ trong lúc tải. */
export function useData<T>(load: () => Promise<T>, deps: unknown[] = []) {
  const { rev } = useApp();
  const [data, setData] = useState<T | null>(null);
  const ref = useRef(load);
  const request = useRef(0);
  ref.current = load;
  const reload = useCallback(() => {
    const id = ++request.current;
    ref.current().then((result) => {
      if (request.current === id) setData(result);
    }, (e) => {
      if (request.current === id) console.error("Không tải được dữ liệu:", e);
    });
  }, []);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    reload();
    return () => { request.current++; };
  }, [rev, ...deps]);
  return { data, reload };
}

/** Trả về các id mới xuất hiện kể từ lần render trước, để nháy dòng mới. Lần đầu không nháy. */
export function useNewIds(ids: number[] | undefined): Set<number> {
  const seen = useRef<Set<number> | null>(null);
  const [fresh, setFresh] = useState<Set<number>>(new Set());
  const key = ids?.join(",");
  useEffect(() => {
    if (!ids) return;
    if (seen.current) setFresh(new Set(ids.filter((id) => !seen.current!.has(id))));
    else seen.current = new Set();
    ids.forEach((id) => seen.current!.add(id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return fresh;
}
