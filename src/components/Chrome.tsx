// Khung cửa sổ: thanh tiêu đề tự vẽ, rail điều hướng, thanh trạng thái (SPEC §5.1).
import { useEffect, useState, type ReactElement } from "react";
import { Tooltip } from "@fluentui/react-components";
import {
  BoardFilled,
  BoardRegular,
  LiveFilled,
  LiveRegular,
  PlugConnectedFilled,
  PlugConnectedRegular,
  SettingsFilled,
  SettingsRegular,
} from "@fluentui/react-icons";
import { currentWindow, isTauri, serverLabel } from "../api";
import { useApp, type Route } from "../context";
import type { Settings, Stats } from "../types";
import { Logo, LiveDot, StatusDot } from "./bits";

export function TitleBar({ title }: { title: string }) {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    let off: (() => void) | undefined;
    let disposed = false;
    currentWindow().then(async (w) => {
      if (!w) return;
      document.title = title;
      setMaximized(await w.isMaximized());
      const un = await w.onResized(async () => setMaximized(await w.isMaximized()));
      if (disposed) un();
      else off = un;
    });
    return () => {
      disposed = true;
      off?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    document.title = title;
  }, [title]);

  const act = async (a: "min" | "max" | "close") => {
    const w = await currentWindow();
    if (!w) return;
    if (a === "min") w.minimize();
    if (a === "max") w.toggleMaximize();
    if (a === "close") w.close();
  };

  return (
    <div className="titlebar" data-tauri-drag-region>
      <div className="t" data-tauri-drag-region>
        <Logo />
        <span data-tauri-drag-region>{title}</span>
      </div>
      {isTauri && (
        <>
          <button className="capbtn" aria-label="Thu nhỏ" onClick={() => act("min")}>
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <path d="M0 5h10" stroke="currentColor" />
            </svg>
          </button>
          <button className="capbtn" aria-label={maximized ? "Khôi phục" : "Phóng to"} onClick={() => act("max")}>
            {maximized ? (
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" aria-hidden="true">
                <rect x="0.5" y="2.5" width="7" height="7" rx="1" />
                <path d="M2.5 2.5v-1a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-1" />
              </svg>
            ) : (
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" aria-hidden="true">
                <rect x="0.5" y="0.5" width="9" height="9" rx="1" />
              </svg>
            )}
          </button>
          <button className="capbtn close" aria-label="Đóng" onClick={() => act("close")}>
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <path d="M.5.5l9 9M9.5.5l-9 9" stroke="currentColor" />
            </svg>
          </button>
        </>
      )}
    </div>
  );
}

export function Rail() {
  const { route, go } = useApp();
  const btn = (to: Route, label: string, on: boolean, icon: ReactElement, iconOn: ReactElement) => (
    <Tooltip content={label} relationship="label" positioning="after">
      <button className={"railbtn" + (on ? " on" : "")} onClick={() => go(to)} aria-current={on ? "page" : undefined}>
        {on ? iconOn : icon}
      </button>
    </Tooltip>
  );
  return (
    <nav className="rail" aria-label="Điều hướng">
      {btn(
        { view: "projects", projectId: route.view === "projects" ? route.projectId : null },
        "Dự án & timeline",
        route.view === "projects",
        <BoardRegular fontSize={20} />,
        <BoardFilled fontSize={20} />,
      )}
      {btn(
        { view: "live" },
        "Màn hình Live",
        route.view === "live",
        <LiveRegular fontSize={20} />,
        <LiveFilled fontSize={20} />,
      )}
      {btn(
        { view: "mcp" },
        "Kết nối MCP",
        route.view === "mcp",
        <PlugConnectedRegular fontSize={20} />,
        <PlugConnectedFilled fontSize={20} />,
      )}
      <div style={{ flex: 1 }} />
      {btn(
        { view: "settings" },
        "Cài đặt",
        route.view === "settings",
        <SettingsRegular fontSize={20} />,
        <SettingsFilled fontSize={20} />,
      )}
    </nav>
  );
}

export function StatusBar({ stats, settings }: { stats: Stats | null; settings: Settings | null }) {
  return (
    <footer className="statusbar">
      <span>
        <StatusDot color={settings?.server_running ? "#13A10E" : "#C42B1C"} />
        {settings ? serverLabel(settings) : "…"}
      </span>
      {stats && (
        <>
          <span>
            {stats.running_sessions > 0 && <LiveDot />}
            {stats.running_sessions} phiên đang chạy
          </span>
          <span>{stats.events_today} thao tác hôm nay</span>
          <span style={{ color: stats.uncommitted_files ? "var(--warn)" : undefined }}>
            {stats.uncommitted_files} file chưa commit
          </span>
        </>
      )}
      <span className="grow" />
      <span className="mono ell" style={{ fontSize: 11 }} title={settings?.db_path}>
        {isTauri ? settings?.db_path : "Bản xem trước · dữ liệu minh hoạ"}
      </span>
      <span>v0.1.0</span>
    </footer>
  );
}
