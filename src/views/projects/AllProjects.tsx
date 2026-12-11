// Nội dung giữa khi chọn "Tất cả dự án": KPI + Hoạt động / Timeline dự án / Agent.
import { ScrollArea } from "@/components/ui/scroll-area";
import type { ReactNode } from "react";
import { Tab, TabList } from "@fluentui/react-components";
import { api } from "../../api";
import { useData } from "../../context";
import { ago } from "../../format";
import type { Project, ReportScope } from "../../types";
import { AgentChip, LiveDot, StatusDot } from "../../components/bits";
import { DayView } from "./DayView";
import { EventTable } from "./EventTable";
import { Gantt } from "./Gantt";
import type { OverviewTab, SelectFn, Selection } from "./shared";

export function AllProjects({
  projects,
  sel,
  setSel,
  tab,
  setTab,
  scope,
  filters,
  invalidRange,
}: {
  projects: Project[];
  sel: Selection;
  setSel: SelectFn;
  tab: OverviewTab;
  setTab: (tab: OverviewTab) => void;
  scope: ReportScope;
  filters: ReactNode;
  invalidRange: boolean;
}) {
  const stats = useData(api.stats).data;
  const agents = useData(api.agents);

  return (
    <section className="pane project-content" style={{ flex: 1 }}>
      <ScrollArea className="strip-scroll" axes="horizontal"><div className="strip">
        <div className="who">
          <span style={{ fontSize: 15, fontWeight: 600 }}>Tất cả dự án</span>
          <span className="muted" style={{ fontSize: 12 }}>
            {stats ? `${stats.active_projects} đang làm · ${stats.paused_projects} tạm dừng` : "…"}
          </span>
        </div>
        <Kv k="Dự án" v={stats?.projects} />
        <Kv k="Thao tác hôm nay" v={stats?.events_today} />
        <Kv k="Phiên hôm nay" v={stats?.sessions_today} opt />
        <Kv k="Đang chạy" v={stats?.running_sessions} />
        <Kv k="File chưa commit" v={stats?.uncommitted_files} warn={!!stats?.uncommitted_files} />
      </div></ScrollArea>

      <div className="tabbar">
        <TabList size="small" selectedValue={tab} onTabSelect={(_, d) => setTab(d.value as OverviewTab)}>
          <Tab value="events">Hoạt động</Tab>
          <Tab value="days">Theo ngày</Tab>
          <Tab value="gantt">Timeline dự án</Tab>
          <Tab value="agents">Agent ({agents.data?.length ?? 0})</Tab>
        </TabList>
        <div style={{ flex: 1 }} />
        {tab === "events" && filters}
      </div>

      <ScrollArea className="pbody" axes={tab === "gantt" ? "both" : "vertical"}>
        {tab === "events" && <EventTable scope={scope} sel={sel} setSel={setSel} invalid={invalidRange} />}

        {tab === "days" && <DayView projectId={null} sel={sel} setSel={setSel} />}

        {tab === "gantt" && <Gantt projects={projects} />}

        {tab === "agents" && (
          <table className="grid">
            <thead>
              <tr>
                <th style={{ width: 220 }}>Agent</th>
                <th>Dự án</th>
                <th style={{ width: 160 }}>Lần cuối</th>
                <th style={{ width: 140 }}>Trạng thái</th>
              </tr>
            </thead>
            <tbody>
              {(agents.data ?? []).map((a) => (
                <tr key={a.agent}>
                  <td>
                    <span className="row" style={{ gap: 8 }}>
                      <AgentChip agent={a.agent} size={18} />
                      {a.agent}
                    </span>
                  </td>
                  <td className="ell">{a.projects.join(", ")}</td>
                  <td className="muted">{ago(a.last_seen)}</td>
                  <td>
                    <span className="row" style={{ gap: 6 }}>
                      {a.online ? <LiveDot /> : <StatusDot color="#8A8886" />}
                      {a.online ? "Đang hoạt động" : "Nghỉ"}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </ScrollArea>
    </section>
  );
}

export function Kv({
  k,
  v,
  opt,
  warn,
}: {
  k: string;
  v: React.ReactNode | undefined;
  opt?: boolean;
  warn?: boolean;
}) {
  return (
    <div className={"kv" + (opt ? " opt" : "") + (warn ? " warn" : "")}>
      <span className="k">{k}</span>
      <span className="v">{v ?? "–"}</span>
    </div>
  );
}
