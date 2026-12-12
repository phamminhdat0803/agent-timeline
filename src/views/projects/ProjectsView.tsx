// Màn "Dự án & timeline": toolbar, danh sách dự án, nội dung giữa, cột chi tiết, hộp thoại (SPEC §5.3).
import { ScrollArea } from "@/components/ui/scroll-area";
import { useEffect, useState } from "react";
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Field,
  Input,
  Menu,
  MenuItemRadio,
  MenuList,
  MenuPopover,
  MenuTrigger,
  SearchBox,
  Select,
  Textarea,
  Tooltip,
} from "@fluentui/react-components";
import {
  AddRegular,
  AppsListRegular,
  ArrowClockwiseRegular,
  CheckmarkCircleRegular,
  DeleteRegular,
  EditRegular,
  FilterRegular,
  FlagRegular,
  FolderOpenRegular,
  PauseRegular,
  PanelLeftRegular,
  PanelRightRegular,
  ChevronLeftRegular,
  PlayRegular,
} from "@fluentui/react-icons";
import { api, isTauri, pickFolder } from "../../api";
import { useApp, useData } from "../../context";
import { ago, deadlineInfo } from "../../format";
import type { Kind, Milestone, Project, ProjectStatus, ReportScope } from "../../types";
import { AgentChip, KindFilter, LiveDot, StatusDot } from "../../components/bits";
import { CommandButton } from "../../components/CommandButton";
import { WorkspacePanel, useWorkspacePanels } from "../../components/WorkspacePanels";
import { AllProjects } from "./AllProjects";
import { ProjectDetailView } from "./ProjectDetail";
import { DetailPane } from "./DetailPane";
import { DateFilter, ExportMenu, dateBounds, rangeInvalid, useExporter, type DateRange } from "./ReportControls";
import { takeSelection, useCommand, useSelectionRequests } from "../../commands";
import { FILTERS, projectLook, type FilterKey, type OverviewTab, type SelectFn, type Selection } from "./shared";

type DialogKind = null | "new" | "edit" | "milestone" | "delete";

export function ProjectsView({ projectId }: { projectId: number | null }) {
  const { go, refresh, act } = useApp();
  const panels = useWorkspacePanels();
  const projects = useData(api.projects);
  const detail = useData(() => (projectId ? api.project(projectId) : Promise.resolve(null)), [projectId]);
  const [query, setQuery] = useState("");
  const [searchMode, setSearchMode] = useState<"auto" | "projects" | "events">("auto");
  const [overviewTab, setOverviewTab] = useState<OverviewTab>("events");
  const [range, setRange] = useState<DateRange>({ mode: "all", start: "", end: "" });
  const [kinds, setKinds] = useState<Set<Kind>>(new Set());
  const [filter, setFilter] = useState<FilterKey>("all");
  const [sel, setSel] = useState<Selection>(null);
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [editing, setEditing] = useState<Milestone | null>(null);

  // Đổi dự án thì bỏ lựa chọn cũ, trừ khi bảng lệnh Ctrl+K vừa yêu cầu chọn một dòng của dự án mới.
  useEffect(() => {
    const requested = takeSelection(projectId);
    setSel(requested);
    panels.closeOverlay();
    if (requested && !panels.right.open) panels.right.show();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);
  // Selection vẫn giữ khi cột Chi tiết ẩn: mở lại bằng toolbar là thấy ngay dòng đang chọn.
  const select: SelectFn = (value, { reveal = false } = {}) => {
    setSel(value);
    if (value && reveal && !panels.right.open) panels.right.show();
  };

  // Dữ liệu chi tiết có thể còn là của dự án trước trong lúc tải.
  const d = detail.data && detail.data.project.id === projectId ? detail.data : null;
  const current = d?.project ?? null;
  const eventSearch = query.startsWith("?") || searchMode === "events" ||
    (searchMode === "auto" && projectId === null && overviewTab === "events");
  const projectQuery = eventSearch ? "" : query.trim().toLowerCase();
  const scope: ReportScope = {
    projectId,
    query: eventSearch ? query.replace(/^\?/, "").trim() : "",
    kinds: [...kinds],
    ...dateBounds(range),
  };
  const invalidRange = rangeInvalid(range);
  const exporter = useExporter();

  // Lệnh từ bảng lệnh Ctrl+K (SPEC §5.8).
  useSelectionRequests(projectId, (value) => select(value, { reveal: true }));
  useCommand("new-project", () => setDialog("new"));
  useCommand("focus-search", () => {
    setSearchMode("events");
    requestAnimationFrame(() => document.querySelector<HTMLInputElement>(".workspace-search input")?.focus());
  });
  useCommand("export-md", () => { if (!invalidRange) void exporter(scope, "md"); });
  useCommand("export-csv", () => { if (!invalidRange) void exporter(scope, "csv"); });
  useCommand("export-json", () => { if (!invalidRange) void exporter(scope, "json"); });
  const filters = <><DateFilter value={range} onChange={setRange} /><KindFilter kinds={kinds} setKinds={setKinds} /></>;

  const list = (projects.data ?? [])
    .filter((p) => !projectQuery || `${p.name} ${p.path ?? ""} ${p.slug}`.toLowerCase().includes(projectQuery))
    .filter((p) => filter === "all" || (filter === "running" ? p.running : p.status === filter));

  const setStatus = (status: ProjectStatus) => {
    if (!current) return;
    const label = status === "paused" ? "Đã tạm dừng" : status === "done" ? "Đã đánh dấu hoàn thành" : "Đã tiếp tục";
    act(() => api.setProjectStatus(current.id, status), `${label} “${current.name}”`);
  };

  return (
    <div ref={panels.frameRef} className="pane projects-shell" style={{ flex: 1, background: "transparent" }}
      onKeyDown={(event) => { if (event.key === "Escape" && !event.defaultPrevented && panels.overlay) panels.closeOverlay(); }}>
      <div className="toolbar projects-toolbar">
        <Tooltip content={panels.left.open ? "Thu gọn danh sách dự án" : "Hiện danh sách dự án"} relationship="label">
          <Button appearance="subtle" size="small" icon={<PanelLeftRegular />} aria-label={panels.left.open ? "Thu gọn danh sách dự án" : "Hiện danh sách dự án"}
            aria-expanded={panels.left.open} aria-controls="workspace-left" onClick={panels.left.toggle} />
        </Tooltip>
        <div className="toolbar-actions">
        <CommandButton label="Dự án mới" icon={<AddRegular />} onClick={() => setDialog("new")} />
        <CommandButton label="Sửa" icon={<EditRegular />} disabled={!current} onClick={() => setDialog("edit")} />
        <CommandButton label="Thêm mốc"
          icon={<FlagRegular />}
          disabled={!current}
          onClick={() => {
            setEditing(null);
            setDialog("milestone");
          }}
        />
        <div className="tsep" />
        {current?.status === "active" ? (
          <CommandButton label="Tạm dừng" icon={<PauseRegular />} onClick={() => setStatus("paused")} />
        ) : (
          <CommandButton label="Tiếp tục"
            icon={<PlayRegular />}
            disabled={!current}
            onClick={() => setStatus("active")}
          />
        )}
        <CommandButton label="Hoàn thành"
          icon={<CheckmarkCircleRegular />}
          disabled={!current || current.status === "done"}
          onClick={() => setStatus("done")}
        />
        <CommandButton label="Xoá"
          icon={<DeleteRegular />}
          disabled={!current}
          onClick={() => setDialog("delete")}
        />
        <div className="tsep" />
        <Tooltip content="Làm mới (F5)" relationship="label">
          <Button appearance="subtle" size="small" icon={<ArrowClockwiseRegular />} onClick={refresh} aria-label="Làm mới" />
        </Tooltip>
        <ExportMenu scope={scope} disabled={invalidRange} toolbar />
        </div>
        <div className="spacer" />
        <div className="toolbar-search">
        <Select size="small" aria-label="Phạm vi tìm kiếm" value={searchMode}
          onChange={(_, d) => setSearchMode(d.value as typeof searchMode)}>
          <option value="auto">Tự động</option>
          <option value="projects">Dự án</option>
          <option value="events">Thao tác</option>
        </Select>
        <SearchBox
          size="small"
          placeholder={eventSearch ? "Tìm thao tác, nội dung hoặc file…" : "Tìm dự án, thư mục…"}
          value={query}
          onChange={(_, v) => setQuery(v.value)}
          aria-label={eventSearch ? "Tìm thao tác, nội dung hoặc file" : "Tìm dự án, thư mục"}
          className="workspace-search"
        />
        </div>
        <Tooltip content={panels.right.open ? "Thu gọn Chi tiết" : "Hiện Chi tiết"} relationship="label">
          <Button appearance="subtle" size="small" icon={<PanelRightRegular />} aria-label={panels.right.open ? "Thu gọn Chi tiết" : "Hiện Chi tiết"}
            aria-expanded={panels.right.open} aria-controls="workspace-right" onClick={panels.right.toggle} />
        </Tooltip>
      </div>

      <div className="main workspace-layout">
        <WorkspacePanel control={panels.left} label="Danh sách dự án">
        <section className="pane project-list-pane">
          <div className="phead">
            <span style={{ flex: 1 }}>
              Dự án{" "}
              <span className="muted" style={{ fontWeight: 400 }}>
                {list.length}
              </span>
            </span>
            <Menu
              checkedValues={{ f: [filter] }}
              onCheckedValueChange={(_, v) => setFilter(v.checkedItems[0] as FilterKey)}
            >
              <MenuTrigger disableButtonEnhancement>
                <Button size="small" appearance="subtle" icon={<FilterRegular />}>
                  {FILTERS[filter]}
                </Button>
              </MenuTrigger>
              <MenuPopover>
                <MenuList>
                  {(Object.keys(FILTERS) as FilterKey[]).map((k) => (
                    <MenuItemRadio key={k} name="f" value={k}>
                      {FILTERS[k]}
                    </MenuItemRadio>
                  ))}
                </MenuList>
              </MenuPopover>
            </Menu>
            <Tooltip content="Thu gọn danh sách dự án" relationship="label">
              <Button size="small" appearance="subtle" icon={<ChevronLeftRegular />} aria-label="Đóng danh sách dự án" onClick={panels.left.hide} />
            </Tooltip>
          </div>
          <ScrollArea className="pbody" role="listbox" aria-label="Dự án">
            <div
              className={"pitem" + (projectId === null ? " on" : "")}
              role="option"
              aria-selected={projectId === null}
              onClick={() => go({ view: "projects", projectId: null })}
            >
              <div className="l1">
                <AppsListRegular fontSize={16} />
                <span className="name">Tất cả dự án</span>
              </div>
              <span className="muted" style={{ fontSize: 12 }}>
                Mọi thao tác của mọi agent
              </span>
            </div>
            {list.map((p) => (
              <ProjectItem key={p.id} p={p} on={projectId === p.id} onClick={() => go({ view: "projects", projectId: p.id })} />
            ))}
            {list.length === 0 && <div className="empty">Không có dự án khớp bộ lọc.</div>}
          </ScrollArea>
        </section>
        </WorkspacePanel>

        {projectId === null ? (
          <AllProjects projects={projects.data ?? []} sel={sel} setSel={select} scope={scope}
            tab={scope.query ? "events" : overviewTab} filters={filters} invalidRange={invalidRange}
            setTab={(tab) => { if (scope.query) setQuery(""); setOverviewTab(tab); }} />
        ) : d ? (
          <ProjectDetailView
            key={d.project.id}
            d={d}
            sel={sel}
            setSel={select}
            scope={scope}
            filters={filters}
            invalidRange={invalidRange}
            kinds={kinds}
            clearSearch={() => setQuery("")}
            onEditMilestone={(m) => {
              setEditing(m);
              setDialog("milestone");
            }}
          />
        ) : (
          <section className="pane" style={{ flex: 1 }} />
        )}
        <WorkspacePanel control={panels.right} label="Chi tiết">
          <DetailPane d={d} sel={sel} setSel={select} projectId={projectId} onClose={panels.right.hide} />
        </WorkspacePanel>
      </div>

      <ProjectDialog
        open={dialog === "new"}
        onClose={(p) => {
          setDialog(null);
          if (p) go({ view: "projects", projectId: p.id });
        }}
      />
      {current && (
        <ProjectDialog key={`edit-${current.id}-${dialog}`} open={dialog === "edit"} project={current} onClose={() => setDialog(null)} />
      )}
      {current && (
        <MilestoneDialog
          key={`ms-${editing?.id ?? "new"}-${dialog}`}
          open={dialog === "milestone"}
          milestone={editing}
          onClose={() => setDialog(null)}
          onSave={async (title, due) => {
            const ok = editing
              ? await act(() => api.updateMilestone(editing.id, title, due), `Đã sửa mốc “${title}”`)
              : await act(() => api.addMilestone(current.id, title, due), `Đã thêm mốc “${title}”`);
            if (ok) setDialog(null);
          }}
        />
      )}
      {current && (
        <Dialog open={dialog === "delete"} onOpenChange={(_, v) => !v.open && setDialog(null)}>
          <DialogSurface style={{ maxWidth: 440 }}>
            <DialogBody>
              <DialogTitle>Xoá “{current.name}”?</DialogTitle>
              <DialogContent>
                Toàn bộ phiên, thao tác và mốc của dự án này sẽ bị xoá khỏi máy. Không thể hoàn tác.
                {current.path && (
                  <div className="muted" style={{ marginTop: 8 }}>
                    Agent còn làm việc trong <span className="mono">{current.path}</span> thì dự án sẽ được tạo lại tự động.
                  </div>
                )}
              </DialogContent>
              <DialogActions>
                <Button
                  appearance="primary"
                  style={{ background: "#C42B1C" }}
                  onClick={async () => {
                    const ok = await act(() => api.deleteProject(current.id), `Đã xoá dự án “${current.name}”`);
                    setDialog(null);
                    if (ok) go({ view: "projects", projectId: null });
                  }}
                >
                  Xoá
                </Button>
                <Button onClick={() => setDialog(null)}>Huỷ</Button>
              </DialogActions>
            </DialogBody>
          </DialogSurface>
        </Dialog>
      )}
    </div>
  );
}

function ProjectItem({ p, on, onClick }: { p: Project; on: boolean; onClick: () => void }) {
  const look = projectLook(p);
  const dl = deadlineInfo(p.deadline);
  return (
    <div className={"pitem" + (on ? " on" : "")} role="option" aria-selected={on} onClick={onClick}>
      <div className="l1">
        {p.running ? <LiveDot title={look.label} /> : <StatusDot color={look.color} title={look.label} />}
        <span className="name">{p.name}</span>
        {dl && (
          <span
            className="mono"
            style={{ fontSize: 11, color: dl.late ? "#C42B1C" : dl.soon ? "var(--warn)" : "var(--text-2)" }}
          >
            {dl.label}
          </span>
        )}
      </div>
      <span className="muted ell" style={{ fontSize: 12 }}>
        {p.last_event ? `${p.last_event.title} · ${ago(p.last_event.ts)}` : "Chưa có thao tác"}
      </span>
      <div className="row" style={{ gap: 6 }}>
        <span className="mini">
          <i
            style={{
              width: `${p.progress * 100}%`,
              background: dl?.late ? "#C42B1C" : dl?.soon ? "#CA5010" : undefined,
            }}
          />
        </span>
        <span className="muted mono" style={{ fontSize: 11, width: 30, textAlign: "right" }}>
          {Math.round(p.progress * 100)}%
        </span>
        {p.uncommitted_files > 0 && (
          <Tooltip content={`${p.uncommitted_files} file chưa commit`} relationship="label">
            <span className="mono" style={{ fontSize: 11, color: "var(--warn)" }}>
              ●{p.uncommitted_files}
            </span>
          </Tooltip>
        )}
        <span className="row" style={{ gap: 2 }}>
          {p.agents.slice(0, 3).map((a) => (
            <AgentChip key={a} agent={a} size={16} />
          ))}
        </span>
      </div>
    </div>
  );
}

interface ProjectForm {
  name: string;
  slug: string;
  path: string;
  deadline: string;
  description: string;
}

const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** Tạo dự án mới (không truyền `project`) hoặc sửa dự án có sẵn. */
function ProjectDialog({ open, project, onClose }: { open: boolean; project?: Project; onClose: (p?: Project) => void }) {
  const { act } = useApp();
  const blank: ProjectForm = { name: "", slug: "", path: "", deadline: "", description: "" };
  const initial: ProjectForm = project
    ? {
        name: project.name,
        slug: project.slug,
        path: project.path ?? "",
        deadline: project.deadline ?? "",
        description: project.description ?? "",
      }
    : blank;
  const [form, setForm] = useState<ProjectForm>(initial);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof ProjectForm) => (_: unknown, v: { value: string }) => setForm({ ...form, [k]: v.value });
  const slugBad = !!project && !SLUG_RE.test(form.slug.trim());
  const slugChanged = !!project && form.slug.trim() !== project.slug;

  const save = async () => {
    setBusy(true);
    let saved: Project | undefined;
    const ok = project
      ? await act(async () => {
          saved = await api.updateProject(project.id, {
            name: form.name.trim(),
            slug: form.slug.trim(),
            path: form.path.trim() || null,
            deadline: form.deadline || null,
            description: form.description.trim() || null,
          });
        }, "Đã lưu thông tin dự án")
      : await act(async () => {
          saved = await api.createProject({
            name: form.name.trim(),
            path: form.path.trim() || undefined,
            deadline: form.deadline || undefined,
            description: form.description.trim() || undefined,
          });
        });
    setBusy(false);
    if (ok) {
      setForm(blank);
      onClose(saved);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(_, v) => !v.open && onClose()}>
      <DialogSurface style={{ maxWidth: 520 }}>
        <DialogBody>
          <DialogTitle>{project ? "Sửa dự án" : "Dự án mới"}</DialogTitle>
          <DialogContent style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <Field label="Tên dự án" required>
              <Input value={form.name} onChange={set("name")} placeholder="vd: HRM Webhook Engine" autoFocus />
            </Field>
            {project && (
              <Field
                label="Mã dự án (ATL_PROJECT)"
                validationState={slugBad ? "error" : slugChanged ? "warning" : "none"}
                validationMessage={
                  slugBad
                    ? "Chỉ chữ thường không dấu, số và dấu gạch nối, vd: hrm-webhook"
                    : slugChanged
                      ? "Agent đang đặt ATL_PROJECT bằng mã cũ sẽ cần sửa cấu hình"
                      : undefined
                }
              >
                <Input className="mono" value={form.slug} onChange={set("slug")} />
              </Field>
            )}
            <Field label="Thư mục mã nguồn" hint="Agent làm việc trong thư mục này (hoặc thư mục con) sẽ tự được gắn vào dự án">
              <div className="row" style={{ gap: 6 }}>
                <Input
                  className="mono"
                  value={form.path}
                  onChange={set("path")}
                  placeholder="D:\code\ten-du-an"
                  style={{ flex: 1, minWidth: 0 }}
                />
                {isTauri && (
                  <Button
                    icon={<FolderOpenRegular />}
                    onClick={async () => {
                      const dir = await pickFolder(form.path);
                      if (dir) setForm((f) => ({ ...f, path: dir, name: f.name || dir.split(/[\\/]/).filter(Boolean).pop() || "" }));
                    }}
                  >
                    Chọn…
                  </Button>
                )}
              </div>
            </Field>
            <Field label="Hạn">
              <Input type="date" value={form.deadline} onChange={set("deadline")} />
            </Field>
            <Field label="Mô tả">
              <Textarea value={form.description} onChange={set("description")} />
            </Field>
          </DialogContent>
          <DialogActions>
            <Button appearance="primary" disabled={!form.name.trim() || slugBad || busy} onClick={save}>
              {project ? "Lưu" : "Tạo"}
            </Button>
            <Button onClick={() => onClose()}>Huỷ</Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

function MilestoneDialog({
  open,
  milestone,
  onClose,
  onSave,
}: {
  open: boolean;
  milestone: Milestone | null;
  onClose: () => void;
  onSave: (title: string, due: string | null) => void;
}) {
  const [title, setTitle] = useState(milestone?.title ?? "");
  const [due, setDue] = useState(milestone?.due_date ?? "");
  return (
    <Dialog open={open} onOpenChange={(_, v) => !v.open && onClose()}>
      <DialogSurface style={{ maxWidth: 420 }}>
        <DialogBody>
          <DialogTitle>{milestone ? "Sửa mốc" : "Thêm mốc dự án"}</DialogTitle>
          <DialogContent style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <Field label="Tên mốc" required>
              <Input
                value={title}
                onChange={(_, v) => setTitle(v.value)}
                onKeyDown={(e) => e.key === "Enter" && title.trim() && onSave(title.trim(), due || null)}
                autoFocus
              />
            </Field>
            <Field label="Ngày cần xong">
              <Input type="date" value={due} onChange={(_, v) => setDue(v.value)} />
            </Field>
          </DialogContent>
          <DialogActions>
            <Button appearance="primary" disabled={!title.trim()} onClick={() => onSave(title.trim(), due || null)}>
              {milestone ? "Lưu" : "Thêm"}
            </Button>
            <Button onClick={onClose}>Huỷ</Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
