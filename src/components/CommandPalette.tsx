// Bảng lệnh Ctrl+K (SPEC §5.8): nhảy tới dự án / phiên, tìm thao tác, chạy lệnh.
import { useEffect, useMemo, useRef, useState } from "react";
import { Dialog, DialogSurface } from "@fluentui/react-components";
import { SearchRegular } from "@fluentui/react-icons";
import { api } from "../api";
import { requestSelection, runCommand, type CommandId } from "../commands";
import { useApp, type Route } from "../context";
import { ago, ddmm, hhmm } from "../format";
import type { DaySession, EventRow, Project } from "../types";
import { AgentChip, KindChip } from "./bits";

type Group = "Lệnh" | "Dự án" | "Phiên" | "Thao tác";
interface Item {
  key: string;
  group: Group;
  label: string;
  hint?: string;
  icon?: React.ReactNode;
  /** Chữ thêm để tìm (không hiện). */
  keywords?: string;
  run: () => void;
}

/** Bỏ dấu, chữ thường: "Thu gọn" khớp "thu gon". */
const norm = (s: string) => s.normalize("NFD").replace(/\p{Diacritic}/gu, "").replace(/đ/g, "d").replace(/Đ/g, "d").toLowerCase();
const matches = (item: Item, tokens: string[]) => {
  const hay = norm(`${item.label} ${item.hint ?? ""} ${item.keywords ?? ""}`);
  return tokens.every((t) => hay.includes(t));
};
const GROUP_LIMIT = 8;

export function CommandPalette() {
  const app = useApp();
  const { go, route, setThemeMode, density, setDensity, refresh } = app;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [projects, setProjects] = useState<Project[]>([]);
  const [sessions, setSessions] = useState<DaySession[]>([]);
  const [events, setEvents] = useState<EventRow[]>([]);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Mỗi lần mở: tải dự án và phiên 14 ngày gần nhất.
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActive(0);
    setEvents([]);
    api.projects().then(setProjects, () => setProjects([]));
    const from = new Date();
    from.setHours(0, 0, 0, 0);
    from.setDate(from.getDate() - 13);
    const to = new Date();
    to.setDate(to.getDate() + 1);
    api.daySessions(from.toISOString(), to.toISOString()).then(
      (rows) => setSessions([...rows].sort((a, b) => b.last_activity_at.localeCompare(a.last_activity_at))),
      () => setSessions([]),
    );
  }, [open]);

  // Tìm thao tác (FTS) khi gõ từ 2 ký tự, chờ người dùng ngừng gõ 200ms.
  useEffect(() => {
    const q = query.trim().replace(/^[>#?]/, "").trim();
    if (!open || q.length < 2 || query.trim().startsWith(">")) {
      setEvents([]);
      return;
    }
    const timer = window.setTimeout(() => {
      api.searchEvents({ query: q }).then((rows) => setEvents(rows.slice(0, GROUP_LIMIT)), () => setEvents([]));
    }, 200);
    return () => window.clearTimeout(timer);
  }, [query, open]);

  const close = () => setOpen(false);
  const currentProject = route.view === "projects" ? route.projectId : null;
  /** Lệnh chỉ chạy ở màn Dự án: chuyển sang đó trước, chờ màn vẽ xong rồi phát lệnh. */
  const onProjects = (id: CommandId) => () => {
    if (route.view !== "projects") go({ view: "projects", projectId: currentProject });
    window.setTimeout(() => runCommand(id), route.view === "projects" ? 0 : 80);
  };
  const nav = (r: Route) => () => go(r);
  const scopeHint = currentProject ? projects.find((p) => p.id === currentProject)?.name ?? "dự án đang xem" : "tất cả dự án";

  const items = useMemo<Item[]>(() => {
    const commands: Item[] = [
      { key: "c:projects", group: "Lệnh", label: "Tất cả dự án", hint: "Đi tới", keywords: "trang chu tong quan", run: nav({ view: "projects", projectId: null }) },
      { key: "c:live", group: "Lệnh", label: "Màn hình Live", hint: "Đi tới", run: nav({ view: "live" }) },
      { key: "c:mcp", group: "Lệnh", label: "Kết nối MCP · Cài vào agent", hint: "Đi tới", keywords: "claude codex cursor vscode opencode cai dat", run: nav({ view: "mcp" }) },
      { key: "c:settings", group: "Lệnh", label: "Cài đặt", hint: "Đi tới", keywords: "settings", run: nav({ view: "settings" }) },
      { key: "c:search", group: "Lệnh", label: "Tìm thao tác…", hint: "Ô tìm kiếm", keywords: "search", run: onProjects("focus-search") },
      { key: "c:new", group: "Lệnh", label: "Dự án mới…", keywords: "tao them", run: onProjects("new-project") },
      { key: "c:expand", group: "Lệnh", label: "Mở tất cả phiên", hint: "Timeline dự án", keywords: "bung expand", run: onProjects("expand-all") },
      { key: "c:collapse", group: "Lệnh", label: "Thu gọn tất cả phiên", hint: "Timeline dự án", keywords: "dong collapse", run: onProjects("collapse-all") },
      { key: "c:standup", group: "Lệnh", label: "Báo cáo standup…", hint: "Hôm qua / hôm nay / 7 ngày", keywords: "standup bao cao tom tat slack", run: () => runCommand("standup") },
      { key: "c:md", group: "Lệnh", label: "Xuất báo cáo Markdown", hint: scopeHint, keywords: "export md", run: onProjects("export-md") },
      { key: "c:csv", group: "Lệnh", label: "Xuất báo cáo CSV", hint: scopeHint, keywords: "export", run: onProjects("export-csv") },
      { key: "c:json", group: "Lệnh", label: "Xuất báo cáo JSON", hint: scopeHint, keywords: "export", run: onProjects("export-json") },
      {
        key: "c:density", group: "Lệnh", label: density === "compact" ? "Tắt chế độ dòng gọn" : "Bật chế độ dòng gọn",
        keywords: "mat do compact", run: () => setDensity(density === "compact" ? "normal" : "compact"),
      },
      { key: "c:light", group: "Lệnh", label: "Chủ đề sáng", keywords: "theme light", run: () => setThemeMode("light") },
      { key: "c:dark", group: "Lệnh", label: "Chủ đề tối", keywords: "theme dark", run: () => setThemeMode("dark") },
      { key: "c:system", group: "Lệnh", label: "Chủ đề theo hệ thống", keywords: "theme system", run: () => setThemeMode("system") },
      { key: "c:refresh", group: "Lệnh", label: "Làm mới", hint: "F5", keywords: "reload", run: refresh },
      { key: "c:welcome", group: "Lệnh", label: "Màn chào", hint: "Cài vào agent, khởi động cùng Windows", keywords: "welcome bat dau", run: () => runCommand("welcome") },
    ];
    const projectItems: Item[] = projects.map((p) => ({
      key: `p:${p.id}`,
      group: "Dự án",
      label: p.name,
      hint: p.last_event ? ago(p.last_event.ts) : "Chưa có thao tác",
      keywords: `${p.slug} ${p.path ?? ""}`,
      run: nav({ view: "projects", projectId: p.id }),
    }));
    const sessionItems: Item[] = sessions.map((s) => ({
      key: `s:${s.id}`,
      group: "Phiên",
      label: `Phiên #${s.id}${s.goal ? ` — ${s.goal}` : ""}`,
      hint: `${s.project_name} · ${ddmm(s.started_at)} ${hhmm(s.started_at)}`,
      icon: <AgentChip agent={s.agent} size={16} />,
      keywords: `#${s.id} ${s.agent}`,
      run: () => {
        requestSelection({ type: "session", id: s.id, row: s }, s.project_id);
        go({ view: "projects", projectId: s.project_id });
      },
    }));
    const eventItems: Item[] = events.map((e) => ({
      key: `e:${e.id}`,
      group: "Thao tác",
      label: e.title,
      hint: `${e.project_name} · ${e.agent} · ${ddmm(e.ts)} ${hhmm(e.ts)}`,
      icon: <KindChip kind={e.kind} />,
      keywords: e.files.map((f) => f.path).join(" ") + ` ${e.detail ?? ""}`,
      run: () => {
        requestSelection({ type: "event", id: e.id, row: e }, e.project_id);
        go({ view: "projects", projectId: e.project_id });
      },
    }));
    return [...commands, ...projectItems, ...sessionItems, ...eventItems];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects, sessions, events, density, route, scopeHint]);

  // Tiền tố: ">" chỉ lệnh, "#" chỉ phiên, "?" chỉ thao tác. Trống: lệnh + 5 dự án + 5 phiên gần nhất.
  const shown = useMemo(() => {
    const raw = query.trim();
    const prefix = raw[0];
    const only: Group | null = prefix === ">" ? "Lệnh" : prefix === "#" ? "Phiên" : prefix === "?" ? "Thao tác" : null;
    const text = only ? raw.slice(1) : raw;
    const tokens = norm(text).split(/\s+/).filter(Boolean);
    const out: Item[] = [];
    for (const group of ["Lệnh", "Dự án", "Phiên", "Thao tác"] as Group[]) {
      if (only && group !== only) continue;
      const inGroup = items.filter((i) => i.group === group);
      // Thao tác đã được FTS lọc sẵn theo từ khoá; các nhóm khác lọc tại chỗ.
      const hits = group === "Thao tác" ? inGroup : inGroup.filter((i) => matches(i, tokens));
      const limit = tokens.length || only ? GROUP_LIMIT : group === "Lệnh" ? GROUP_LIMIT : 5;
      out.push(...hits.slice(0, limit));
    }
    return out;
  }, [items, query]);

  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const choose = (item: Item | undefined) => {
    if (!item) return;
    close();
    item.run();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => (shown.length ? (a + 1) % shown.length : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => (shown.length ? (a - 1 + shown.length) % shown.length : 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(shown[active]);
    }
  };

  let lastGroup: Group | null = null;
  return (
    <Dialog open={open} onOpenChange={(_, d) => setOpen(d.open)}>
      <DialogSurface className="palette" aria-label="Bảng lệnh">
        <div className="palette-input">
          <SearchRegular />
          <input
            autoFocus
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-activedescendant={shown[active] ? `palette-${shown[active].key}` : undefined}
            aria-label="Tìm lệnh, dự án, phiên hoặc thao tác"
            placeholder="Tìm lệnh, dự án, phiên, thao tác…  (> lệnh · # phiên · ? thao tác)"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
          />
          <kbd>Esc</kbd>
        </div>
        <div className="palette-list" id="palette-list" role="listbox" ref={listRef}>
          {shown.map((item, i) => {
            const head = item.group !== lastGroup;
            lastGroup = item.group;
            return (
              <div key={item.key}>
                {head && <div className="palette-group">{item.group}</div>}
                <div
                  id={`palette-${item.key}`}
                  data-index={i}
                  role="option"
                  aria-selected={i === active}
                  className={"palette-item" + (i === active ? " on" : "")}
                  onMouseMove={() => setActive(i)}
                  onClick={() => choose(item)}
                >
                  {item.icon && <span className="palette-icon">{item.icon}</span>}
                  <span className="ell" style={{ flex: 1 }}>{item.label}</span>
                  {item.hint && <span className="muted ell palette-hint">{item.hint}</span>}
                </div>
              </div>
            );
          })}
          {shown.length === 0 && <div className="empty">Không có kết quả.</div>}
        </div>
        <div className="palette-foot muted">
          <span><kbd>↑</kbd><kbd>↓</kbd> chọn</span>
          <span><kbd>Enter</kbd> mở</span>
          <span><kbd>Ctrl</kbd>+<kbd>K</kbd> mở/đóng</span>
        </div>
      </DialogSurface>
    </Dialog>
  );
}
