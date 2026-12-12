// Nội dung giữa khi chọn một dự án: KPI + Timeline agent / Mốc dự án / File thay đổi.
import { ScrollArea } from "@/components/ui/scroll-area";
import { Fragment, useEffect, useState, type ReactNode } from "react";
import { Button, Checkbox, MessageBar, MessageBarActions, MessageBarBody, Tab, TabList } from "@fluentui/react-components";
import { ArrowCollapseAllRegular, ArrowExpandAllRegular, ArrowUndoRegular, ChevronDownRegular, ChevronRightRegular, DeleteRegular, EditRegular } from "@fluentui/react-icons";
import { api } from "../../api";
import { useCommand } from "../../commands";
import { useApp, useNewIds } from "../../context";
import { dateLabel, dayKey, dayLabel, ddmm, deadlineInfo, duration, hhmm, laterCommitTitle, shortHash } from "../../format";
import type { Kind, Milestone, ProjectDetail, ReportScope } from "../../types";
import { AgentChip, DiffCount, FileList, KindChip, LiveDot, StatusDot } from "../../components/bits";
import { DayView } from "./DayView";
import { EventTable } from "./EventTable";
import { Kv } from "./AllProjects";
import { projectLook, type SelectFn, type Selection } from "./shared";

type TabKey = "timeline" | "days" | "milestones" | "files";

export function ProjectDetailView({
  d,
  sel,
  setSel,
  scope,
  filters,
  invalidRange,
  kinds,
  clearSearch,
  onEditMilestone,
}: {
  d: ProjectDetail;
  sel: Selection;
  setSel: SelectFn;
  scope: ReportScope;
  filters: ReactNode;
  invalidRange: boolean;
  kinds: Set<Kind>;
  clearSearch: () => void;
  onEditMilestone: (m: Milestone) => void;
}) {
  const { act, deleteMilestone, deletedMilestone, undoMilestoneDeletion } = useApp();
  const p = d.project;
  const [selectedTab, setTab] = useState<TabKey>("timeline");
  const tab = scope.query ? "timeline" : selectedTab;
  const filtered = !!(scope.query || scope.from || scope.to || invalidRange);
  // Mặc định thu gọn các phiên đã kết thúc, trừ phiên mới nhất.
  const [collapsed, setCollapsed] = useState<Set<number>>(
    () => new Set(d.sessions.filter((s, i) => s.ended_at && i > 0).map((s) => s.id)),
  );
  const fresh = useNewIds(d.sessions.flatMap((s) => s.events.map((e) => e.id)));

  useEffect(() => {
    if (tab !== "milestones" || !deletedMilestone) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.isComposing || e.shiftKey || e.altKey) return;
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "z") return;
      const target = e.target;
      if (target instanceof HTMLElement && (
        target.isContentEditable ||
        target.closest("input:not([type=checkbox]):not([type=radio]), textarea, select, [role='textbox'], [role='dialog']")
      )) return;
      e.preventDefault();
      void undoMilestoneDeletion();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tab, deletedMilestone, undoMilestoneDeletion]);

  const look = projectLook(p);
  const dl = deadlineInfo(p.deadline);
  const todayKey = dayKey(new Date().toISOString());
  const today = d.sessions.filter((s) => dayKey(s.started_at) === todayKey);
  const sum = (f: (s: (typeof today)[number]) => number) => today.reduce((n, s) => n + f(s), 0);

  const toggle = (id: number) => {
    const next = new Set(collapsed);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setCollapsed(next);
  };
  // Lọc theo agent: bấm chip để ẩn/hiện phiên của agent đó (SPEC §5.3).
  const [hiddenAgents, setHiddenAgents] = useState<Set<string>>(new Set());
  const agentCounts = new Map<string, number>();
  for (const s of d.sessions) agentCounts.set(s.agent, (agentCounts.get(s.agent) ?? 0) + 1);
  const sessions = d.sessions.filter((s) => !hiddenAgents.has(s.agent));
  const toggleAgent = (agent: string) => {
    const next = new Set(hiddenAgents);
    if (next.has(agent)) next.delete(agent);
    else next.add(agent);
    setHiddenAgents(next);
  };
  const allCollapsed = sessions.every((s) => collapsed.has(s.id));
  const allExpanded = sessions.every((s) => !collapsed.has(s.id));
  const expandAll = () => setCollapsed(new Set());
  const collapseAll = () => setCollapsed(new Set(d.sessions.map((s) => s.id)));
  useCommand("expand-all", expandAll);
  useCommand("collapse-all", collapseAll);

  // Thao tác được chọn (từ bảng lệnh, Chi tiết…) nằm trong phiên đang thu gọn thì mở phiên đó, rồi cuộn tới.
  const selEventSession = sel?.type === "event" ? d.sessions.find((s) => s.events.some((e) => e.id === sel.id))?.id : undefined;
  useEffect(() => {
    if (selEventSession !== undefined && collapsed.has(selEventSession)) {
      setCollapsed((c) => {
        const next = new Set(c);
        next.delete(selEventSession);
        return next;
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selEventSession]);
  useEffect(() => {
    if (!sel) return;
    const el = document.querySelector(sel.type === "event" ? `[data-event-id="${sel.id}"]` : `[data-session-id="${sel.id}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [sel, collapsed]);

  let lastDay = "";
  return (
    <section className="pane project-content" style={{ flex: 1 }}>
      <ScrollArea className="strip-scroll" axes="horizontal"><div className="strip">
        <div className="who">
          <span className="row" style={{ gap: 8 }}>
            <span style={{ fontSize: 15, fontWeight: 600 }} className="ell">
              {p.name}
            </span>
            <span className="row muted" style={{ gap: 5, fontSize: 12, whiteSpace: "nowrap" }}>
              {p.running ? <LiveDot /> : <StatusDot color={look.color} />}
              {look.label}
            </span>
          </span>
          <span className="mono muted ell seltext">
            {p.path ?? "chưa có thư mục"} · {p.slug}
          </span>
        </div>
        <Kv k="Tiến độ" v={`${Math.round(p.progress * 100)}%`} />
        <Kv k="Phiên hôm nay" v={today.length} opt />
        <Kv k="Thao tác hôm nay" v={sum((s) => s.event_count)} />
        <Kv k="Tính năng / sửa lỗi" v={`${sum((s) => s.kinds.feature ?? 0)} / ${sum((s) => s.kinds.fix ?? 0)}`} opt />
        <Kv k="Chưa commit" v={p.uncommitted_files} warn={!!p.uncommitted_files} />
        <Kv k="Hạn" v={dl ? (dl.late ? `trễ ${-dl.days}n` : dl.label) : "—"} warn={!!(dl?.late || dl?.soon)} />
      </div></ScrollArea>

      <div className="tabbar">
        <TabList size="small" selectedValue={tab} onTabSelect={(_, v) => {
          if (scope.query && v.value !== "timeline") clearSearch();
          setTab(v.value as TabKey);
        }}>
          <Tab value="timeline">Timeline agent</Tab>
          <Tab value="days">Theo ngày</Tab>
          <Tab value="milestones">Mốc dự án ({d.milestones.length})</Tab>
          <Tab value="files">File thay đổi</Tab>
        </TabList>
        <div style={{ flex: 1 }} />
        {tab === "timeline" && !filtered && sessions.length > 0 && (
          <span className="row" style={{ gap: 2, flex: "none" }}>
            <Button
              size="small"
              appearance="subtle"
              icon={<ArrowExpandAllRegular />}
              title="Mở tất cả phiên"
              aria-label="Mở tất cả phiên"
              disabled={allExpanded}
              onClick={expandAll}
            />
            <Button
              size="small"
              appearance="subtle"
              icon={<ArrowCollapseAllRegular />}
              title="Thu gọn tất cả phiên"
              aria-label="Thu gọn tất cả phiên"
              disabled={allCollapsed}
              onClick={collapseAll}
            />
          </span>
        )}
        {tab === "timeline" && filters}
      </div>

      {tab === "milestones" && deletedMilestone && (
        <MessageBar style={{ margin: "8px 10px", flex: "none" }}>
          <MessageBarBody>
            <span role="status">Đã xoá mốc “{deletedMilestone.title}”</span>
          </MessageBarBody>
          <MessageBarActions>
            <Button
              size="small"
              appearance="subtle"
              icon={<ArrowUndoRegular />}
              title="Hoàn tác (Ctrl+Z)"
              aria-keyshortcuts="Control+Z"
              onClick={() => void undoMilestoneDeletion()}
            >
              Hoàn tác
            </Button>
          </MessageBarActions>
        </MessageBar>
      )}

      {tab === "timeline" && !filtered && agentCounts.size > 1 && (
        <div className="agent-chips" role="toolbar" aria-label="Lọc theo agent">
          <span className="muted">Agent:</span>
          {[...agentCounts].map(([agent, n]) => {
            const on = !hiddenAgents.has(agent);
            return (
              <button key={agent} type="button" className={"agent-chip" + (on ? " on" : "")} aria-pressed={on}
                title={on ? `Ẩn phiên của ${agent}` : `Hiện phiên của ${agent}`} onClick={() => toggleAgent(agent)}>
                <AgentChip agent={agent} size={16} />
                {agent}
                <span className="muted">{n}</span>
              </button>
            );
          })}
          {hiddenAgents.size > 0 && (
            <Button size="small" appearance="transparent" onClick={() => setHiddenAgents(new Set())}>Hiện tất cả</Button>
          )}
        </div>
      )}

      <ScrollArea className="pbody">
        {tab === "timeline" && filtered && <EventTable scope={scope} sel={sel} setSel={setSel} invalid={invalidRange} />}
        {tab === "timeline" && !filtered && (
          <table className="grid event-grid session-grid">
            <thead>
              <tr>
                <th className="event-time" style={{ width: 92 }}>Giờ</th>
                <th className="event-kind" style={{ width: 104 }}>Loại</th>
                <th>Nội dung</th>
                <th className="event-files" style={{ width: "26%" }}>File</th>
                <th style={{ width: 90 }} className="r">
                  +/−
                </th>
              </tr>
            </thead>
            <tbody>
              {sessions.length === 0 && (
                <tr>
                  <td colSpan={5} className="empty">Đang ẩn phiên của mọi agent. Bấm một chip ở trên để hiện lại.</td>
                </tr>
              )}
              {sessions.map((s) => {
                const day = dayKey(s.started_at);
                const newDay = day !== lastDay;
                lastDay = day;
                const open = !collapsed.has(s.id);
                const evs = s.events.filter((e) => kinds.size === 0 || kinds.has(e.kind));
                return (
                  <Fragment key={s.id}>
                    {newDay && (
                      <tr className="day">
                        <td colSpan={5}>{dayLabel(s.started_at)}</td>
                      </tr>
                    )}
                    <tr
                      data-session-id={s.id}
                      className={"grp" + (sel?.type === "session" && sel.id === s.id ? " on" : "")}
                      onClick={() => setSel({ type: "session", id: s.id })}
                      onDoubleClick={() => setSel({ type: "session", id: s.id }, { reveal: true })}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setSel({ type: "session", id: s.id }, { reveal: true });
                        } else if (e.key === "ArrowRight" && !open) toggle(s.id);
                        else if (e.key === "ArrowLeft" && open) toggle(s.id);
                      }}
                      tabIndex={0}
                      aria-selected={sel?.type === "session" && sel.id === s.id}
                      aria-label={`Phiên #${s.id} ${s.agent}${s.goal ? ` — ${s.goal}` : ""}`}
                      aria-expanded={open}
                    >
                      <td colSpan={5}>
                        <span className="row session-summary" style={{ gap: 8 }}>
                          <Button
                            size="small"
                            appearance="transparent"
                            icon={open ? <ChevronDownRegular /> : <ChevronRightRegular />}
                            aria-label={open ? "Thu gọn phiên" : "Mở phiên"}
                            onClick={(e) => {
                              e.stopPropagation();
                              toggle(s.id);
                            }}
                            // Bấm nhanh nút mũi tên hai lần chỉ mở/thu gọn phiên, không mở Chi tiết.
                            onDoubleClick={(e) => e.stopPropagation()}
                            style={{ minWidth: 20, width: 20, height: 20, padding: 0 }}
                          />
                          <AgentChip agent={s.agent} size={18} />
                          <b style={{ fontWeight: 600 }}>Phiên #{s.id}</b>
                          <span className="session-agent-label">{s.agent}</span>
                          {!s.ended_at && <LiveDot title="Đang chạy" />}
                          <span className="muted ell" style={{ flex: 1 }}>
                            {s.goal ? `— ${s.goal}` : ""}
                          </span>
                          <span className="mono muted">
                            {hhmm(s.started_at)}→{s.ended_at ? hhmm(s.ended_at) : "nay"} ·{" "}
                            {duration(s.started_at, s.ended_at ?? s.last_activity_at)}
                          </span>
                          <span className="mono muted session-count" style={{ width: 92, textAlign: "right" }} title={`${s.event_count} thao tác`}>
                            {s.event_count}<span className="session-count-label"> thao tác</span>
                          </span>
                          <span
                            className="mono"
                            style={{
                              width: 96,
                              textAlign: "right",
                              color: s.commit_hash || s.later_commit ? undefined : s.file_count ? "var(--warn)" : "var(--text-2)",
                            }}
                          >
                            {s.commit_hash ? (
                              <span className="add" title={s.commit_hash}>✓ {shortHash(s.commit_hash)}</span>
                            ) : s.later_commit ? (
                              <span className="add" title={laterCommitTitle(s)}>↳ {shortHash(s.later_commit)}</span>
                            ) : s.file_count ? (
                              "chưa commit"
                            ) : (
                              "—"
                            )}
                          </span>
                        </span>
                      </td>
                    </tr>
                    {open &&
                      evs.map((e) => (
                        <tr
                          key={e.id}
                          data-event-id={e.id}
                          className={(sel?.type === "event" && sel.id === e.id ? "on" : "") + (fresh.has(e.id) ? " flash" : "")}
                          onClick={() => setSel({ type: "event", id: e.id })}
                          onDoubleClick={() => setSel({ type: "event", id: e.id }, { reveal: true })}
                          onKeyDown={(k) => {
                            if (k.key === "Enter" || k.key === " ") {
                              k.preventDefault();
                              setSel({ type: "event", id: e.id }, { reveal: true });
                            }
                          }}
                          tabIndex={0}
                          aria-selected={sel?.type === "event" && sel.id === e.id}
                        >
                          <td className="mono muted event-time" style={{ paddingLeft: 38 }}>
                            {hhmm(e.ts)}
                          </td>
                          <td className="event-kind">
                            <KindChip kind={e.kind} />
                          </td>
                          <td className="seltext event-title" title={e.detail ? `${e.title}\n${e.detail}` : e.title}>
                            <span className="event-title-text">{e.title}
                            {e.detail && <span className="muted mono event-detail"> · {e.detail}</span>}</span>
                          </td>
                          <td className="event-files">
                            <FileList files={e.files} projectId={e.project_id} />
                          </td>
                          <td className="r">
                            <DiffCount files={e.files} />
                          </td>
                        </tr>
                      ))}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        )}
        {tab === "timeline" && !filtered && d.sessions.length === 0 && (
          <div className="empty">
            Chưa có phiên nào. Khi agent gọi MCP với mã <span className="mono">{p.slug}</span> hoặc làm việc trong thư mục
            của dự án, thao tác sẽ hiện ở đây ngay.
          </div>
        )}

        {tab === "days" && <DayView projectId={p.id} sel={sel} setSel={setSel} />}

        {tab === "milestones" && (
          <table className="grid">
            <thead>
              <tr>
                <th style={{ width: 44 }} aria-label="Xong" />
                <th>Mốc</th>
                <th style={{ width: 110 }}>Hạn</th>
                <th style={{ width: 150 }}>Hoàn thành</th>
                <th style={{ width: 80 }} aria-label="Sửa, xoá" />
              </tr>
            </thead>
            <tbody>
              {d.milestones.map((m) => {
                const due = deadlineInfo(m.due_date);
                return (
                  <tr key={m.id}>
                    <td style={{ paddingLeft: 6 }}>
                      <Checkbox
                        checked={m.done}
                        onChange={() => act(() => api.toggleMilestone(m.id))}
                        aria-label={`Hoàn thành ${m.title}`}
                      />
                    </td>
                    <td
                      style={{
                        textDecoration: m.done ? "line-through" : undefined,
                        color: m.done ? "var(--text-2)" : undefined,
                        cursor: "pointer",
                      }}
                      title="Nháy đúp để sửa"
                      onDoubleClick={() => onEditMilestone(m)}
                    >
                      {m.title}
                    </td>
                    <td className="mono" style={{ color: !m.done && due?.late ? "#C42B1C" : undefined }}>
                      {m.due_date ? dateLabel(m.due_date) : "—"}
                    </td>
                    <td className="mono muted">{m.done_at ? `${ddmm(m.done_at)} ${hhmm(m.done_at)}` : "—"}</td>
                    <td style={{ whiteSpace: "nowrap" }}>
                      <Button
                        size="small"
                        appearance="subtle"
                        icon={<EditRegular />}
                        aria-label={`Sửa mốc ${m.title}`}
                        onClick={() => onEditMilestone(m)}
                      />
                      <Button
                        size="small"
                        appearance="subtle"
                        icon={<DeleteRegular />}
                        aria-label={`Xoá mốc ${m.title}`}
                        onClick={() => void deleteMilestone(m)}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {tab === "milestones" && d.milestones.length === 0 && (
          <div className="empty">Chưa có mốc. Dùng “Thêm mốc” trên thanh lệnh.</div>
        )}

        {tab === "files" && (
          <table className="grid">
            <thead>
              <tr>
                <th>File</th>
                <th style={{ width: "35%" }}>Số lần agent sửa (7 ngày)</th>
              </tr>
            </thead>
            <tbody>
              {d.top_files.map((f) => (
                <tr key={f.path}>
                  <td className="mono seltext">{f.path}</td>
                  <td>
                    <span className="row">
                      <span className="mini" style={{ height: 6 }}>
                        <i style={{ width: `${(f.count / d.top_files[0].count) * 100}%` }} />
                      </span>
                      <span className="mono" style={{ width: 28, textAlign: "right" }}>
                        {f.count}
                      </span>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {tab === "files" && d.top_files.length === 0 && <div className="empty">Chưa có file nào được ghi nhận.</div>}
      </ScrollArea>
    </section>
  );
}
