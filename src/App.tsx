import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FluentProvider,
  Toast,
  Toaster,
  ToastTitle,
  useId,
  useToastController,
  webDarkTheme,
  webLightTheme,
  type Theme,
} from "@fluentui/react-components";
import { api, isTauri, onChanged, onOpenSession } from "./api";
import { requestSelection } from "./commands";
import { AppContext, type AppCtx, type Density, type Route, type ThemeMode, type ToastIntent } from "./context";
import type { Milestone, Project, Settings, Stats } from "./types";
import { Rail, StatusBar, TitleBar } from "./components/Chrome";
import { ProjectsView } from "./views/projects/ProjectsView";
import { McpView } from "./views/McpView";
import { SettingsView } from "./views/SettingsView";
import { LiveView } from "./views/LiveView";
import { Welcome } from "./views/Welcome";
import { CommandPalette } from "./components/CommandPalette";
import { StandupDialog } from "./components/StandupDialog";

const FONT = `"Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif`;
const tune = (t: Theme): Theme => ({ ...t, fontFamilyBase: FONT, fontSizeBase300: "13px", fontSizeBase200: "12px" });
const LIGHT = tune(webLightTheme);
const DARK = tune(webDarkTheme);

const savedTheme = (): ThemeMode => {
  try {
    return (localStorage.getItem("atl.theme") as ThemeMode) || "system";
  } catch {
    return "system";
  }
};

const savedDensity = (): Density => {
  try {
    return localStorage.getItem("atl.density") === "compact" ? "compact" : "normal";
  } catch {
    return "normal";
  }
};

/** `live`: cửa sổ "Màn hình Live" riêng, chỉ vẽ màn Live (không rail, không thanh tiêu đề tự vẽ). */
export default function App({ live = false }: { live?: boolean }) {
  const [themeMode, setThemeModeState] = useState<ThemeMode>(savedTheme);
  const [density, setDensityState] = useState<Density>(savedDensity);
  const [systemDark, setSystemDark] = useState(() => window.matchMedia("(prefers-color-scheme: dark)").matches);
  const [route, go] = useState<Route>({ view: "projects", projectId: null });
  const [rev, setRev] = useState(0);
  const [mica, setMica] = useState(false);
  const [stats, setStats] = useState<Stats | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [milestoneDeletions, setMilestoneDeletions] = useState<{ milestone: Milestone; token: string }[]>([]);
  const restoringMilestone = useRef(false);
  const toasterId = useId("toaster");
  const { dispatchToast } = useToastController(toasterId);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onScheme = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener("change", onScheme);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "F5") {
        e.preventDefault();
        setRev((r) => r + 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      mq.removeEventListener("change", onScheme);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  useEffect(() => {
    api.isMica().then(setMica, () => setMica(false));
  }, []);

  useEffect(() => {
    if (live) document.title = "Agent Timeline — Live";
  }, [live]);
  // Bấm thông báo Windows của một phiên: mở dự án và chọn phiên đó (SPEC §5.7).
  useEffect(() => {
    if (live) return;
    return onOpenSession((projectId, sessionId) => {
      requestSelection({ type: "session", id: sessionId }, projectId);
      go({ view: "projects", projectId });
    });
  }, [live]);

  useEffect(() => onChanged(() => setRev((r) => r + 1)), []);

  useEffect(() => {
    api.stats().then(setStats, () => undefined);
    api.settings().then(setSettings, () => undefined);
    api.projects().then(setProjects, () => undefined);
  }, [rev]);

  const dark = themeMode === "dark" || (themeMode === "system" && systemDark);
  // Token màu cũng đặt trên body cho hộp thoại (portal nằm ngoài .app).
  useEffect(() => {
    document.body.classList.toggle("dark", dark);
  }, [dark]);

  const notify = useCallback(
    (msg: string, intent: ToastIntent = "info") =>
      dispatchToast(
        <Toast>
          <ToastTitle>{msg}</ToastTitle>
        </Toast>,
        { intent, timeout: 3000 },
      ),
    [dispatchToast],
  );

  const act = useCallback(
    async (job: () => Promise<unknown>, ok?: string) => {
      try {
        await job();
        if (ok) notify(ok, "success");
        return true;
      } catch (e) {
        notify(e instanceof Error ? e.message : String(e), "error");
        return false;
      } finally {
        setRev((r) => r + 1);
      }
    },
    [notify],
  );

  const pendingDeletion =
    route.view === "projects"
      ? milestoneDeletions.find(({ milestone }) => milestone.project_id === route.projectId)
      : undefined;

  const deleteMilestone = useCallback(
    (milestone: Milestone) => act(async () => {
      const token = await api.deleteMilestone(milestone.id);
      setMilestoneDeletions((items) => [{ milestone, token }, ...items]);
    }),
    [act],
  );

  const undoMilestoneDeletion = useCallback(async () => {
    if (!pendingDeletion || restoringMilestone.current) return;
    const { milestone, token } = pendingDeletion;
    restoringMilestone.current = true;
    try {
      await act(async () => {
        await api.restoreMilestone(milestone.id, token);
        setMilestoneDeletions((items) => items.filter((item) => item.token !== token));
      }, `Đã khôi phục mốc “${milestone.title}”`);
    } finally {
      restoringMilestone.current = false;
    }
  }, [act, pendingDeletion]);

  const ctx = useMemo<AppCtx>(
    () => ({
      route,
      go,
      rev,
      refresh: () => setRev((r) => r + 1),
      notify,
      act,
      deleteMilestone,
      deletedMilestone: pendingDeletion?.milestone,
      undoMilestoneDeletion,
      themeMode,
      setThemeMode: (m) => {
        setThemeModeState(m);
        try {
          localStorage.setItem("atl.theme", m);
        } catch {
          /* bỏ qua */
        }
      },
      density,
      setDensity: (d) => {
        setDensityState(d);
        try {
          localStorage.setItem("atl.density", d);
        } catch {
          /* bỏ qua */
        }
      },
    }),
    [route, rev, notify, act, deleteMilestone, pendingDeletion, undoMilestoneDeletion, themeMode, density],
  );

  const projectName =
    route.view === "projects" && route.projectId ? projects.find((p) => p.id === route.projectId)?.name : null;
  const where =
    route.view === "mcp"
      ? "Kết nối MCP"
      : route.view === "settings"
        ? "Cài đặt"
        : route.view === "live"
          ? "Màn hình Live"
          : (projectName ?? "Tất cả dự án");

  return (
    <FluentProvider theme={dark ? DARK : LIGHT} style={{ height: "100%", background: "transparent" }}>
      <AppContext.Provider value={ctx}>
        <div className={"app" + (dark ? " dark" : "") + (density === "compact" ? " compact" : "") + (live ? " live-window" : mica ? " mica" : isTauri ? "" : " fake-mica")}>
          {live ? (
            <LiveView standalone />
          ) : (
            <>
              <TitleBar title={`Agent Timeline — ${where}`} />
              <div className="main">
                <Rail />
                {route.view === "projects" && <ProjectsView projectId={route.projectId} />}
                {route.view === "live" && <LiveView />}
                {route.view === "mcp" && <McpView />}
                {route.view === "settings" && <SettingsView />}
              </div>
              <StatusBar stats={stats} settings={settings} />
              <Welcome />
              <CommandPalette />
              <StandupDialog />
            </>
          )}
        </div>
        <Toaster toasterId={toasterId} position="bottom-end" />
      </AppContext.Provider>
    </FluentProvider>
  );
}
