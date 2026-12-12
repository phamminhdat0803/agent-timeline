// Cột Chi tiết giữ nguyên nội dung khi dock/overlay hoặc thu gọn.
import { ScrollArea } from "@/components/ui/scroll-area";
import { Fragment, useMemo, useState } from "react";
import { Button, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Input, Tooltip } from "@fluentui/react-components";
import { CodeRegular, CopyRegular, DismissRegular, OpenRegular } from "@fluentui/react-icons";
import { api, copyText } from "../../api";
import { useApp, useData } from "../../context";
import { dateLabel, ddmm, firstChangedLine, hhmm, laterCommitTitle, shortHash } from "../../format";
import type { Kind, ProjectDetail } from "../../types";
import { AgentChip, KindChip, useOpenInEditor } from "../../components/bits";
import { EventTable } from "./EventTable";
import { ExportMenu } from "./ReportControls";
import type { SelectFn, Selection } from "./shared";

/** Diff dạng dòng: "+" xanh, "-" đỏ. */
function DiffBox({ text }: { text: string }) {
  return (
    <ScrollArea axes="both" className="diff-scroll">
      <pre className="codebox mono seltext" style={{ margin: 0, fontSize: 11, padding: "6px 8px" }}>
        {text.split("\n").map((l, i) => (
          <div key={i} className={l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : undefined}>
            {l || " "}
          </div>
        ))}
      </pre>
    </ScrollArea>
  );
}

export function DetailPane({
  d,
  sel,
  setSel,
  projectId,
  onClose,
}: {
  d: ProjectDetail | null;
  sel: Selection;
  setSel: SelectFn;
  projectId: number | null;
  onClose: () => void;
}) {
  const { act, go, notify } = useApp();
  const allEvents = useData(() => (projectId === null ? api.events(500) : Promise.resolve([])), [projectId]);
  const [hash, setHash] = useState("");
  const [openDiff, setOpenDiff] = useState<string | null>(null);
  const [history, setHistory] = useState<{ projectId: number; file: string } | null>(null);
  const openInEditor = useOpenInEditor();
  const sessions = d?.sessions ?? [];

  const event = useMemo(() => {
    if (sel?.type !== "event") return null;
    return (
      sel.row ??
      sessions.flatMap((s) => s.events).find((e) => e.id === sel.id) ??
      allEvents.data?.find((e) => e.id === sel.id) ??
      null
    );
  }, [sel, sessions, allEvents.data]);
  const eventId = event?.id ?? null;
  // Diff chỉ tải khi chọn một thao tác (có thể lớn, nên không gửi kèm danh sách).
  const files = useData(async () => eventId ? { eventId, rows: await api.eventFiles(eventId) } : null, [eventId]);
  const shownFiles = files.data?.eventId === eventId ? files.data?.rows : null;

  const session =
    sel?.type === "session"
      ? (sessions.find((s) => s.id === sel.id) ?? sel.row)
      : event
        ? sessions.find((s) => s.id === event.session_id)
        : undefined;

  return (
    <div className="pane detail-pane">
      <div className="phead"><span style={{ flex: 1 }}>Chi tiết</span>
        <Tooltip content="Thu gọn Chi tiết" relationship="label">
          <Button size="small" appearance="subtle" icon={<DismissRegular />} aria-label="Đóng Chi tiết" onClick={onClose} />
        </Tooltip>
      </div>
      <ScrollArea className="pbody">
        {event && (
          <div className="sec">
            <div className="h">Thao tác</div>
            <KindChip kind={event.kind} />
            <div className="seltext" style={{ fontSize: 14, fontWeight: 600 }}>
              {event.title}
            </div>
            {event.detail && (
              <div className="mono seltext" style={{ whiteSpace: "pre-wrap" }}>
                {event.detail}
              </div>
            )}
            <div className="prop">
              <span className="k">Thời gian</span>
              <span>
                {ddmm(event.ts)} {hhmm(event.ts)}
              </span>
              <span className="k">Agent</span>
              <span>{event.agent}</span>
              <span className="k">Dự án</span>
              <span>{event.project_name}</span>
              <span className="k">Phiên</span>
              <span>#{event.session_id}</span>
            </div>
            {/* Thay cho nháy đúp ở "Tất cả dự án" (nay nháy đúp chỉ mở Chi tiết). */}
            {event.project_id !== projectId && (
              <Button size="small" appearance="subtle" icon={<OpenRegular />} style={{ alignSelf: "flex-start" }}
                onClick={() => go({ view: "projects", projectId: event.project_id })}>
                Mở dự án
              </Button>
            )}
          </div>
        )}
        {event && event.files.length > 0 && (
          <div className="sec">
            <div className="h">File ({event.files.length})</div>
            {(shownFiles ?? event.files.map((f) => ({ ...f, diff: null }))).map((f, i) => {
              const key = `${eventId}:${i}`;
              return (
                <Fragment key={key}>
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <Button size="small" appearance="transparent" className="mono file-history-link" title={f.path}
                      aria-label={`Lịch sử file ${f.path}`} onClick={() => setHistory({ projectId: event.project_id, file: f.path })}>
                      {f.path}
                    </Button>
                    <span className="row mono" style={{ whiteSpace: "nowrap", gap: 4 }}>
                      {f.added > 0 && <span className="add">+{f.added}</span>}
                      {f.removed > 0 && <span className="del">−{f.removed}</span>}
                      <Tooltip content={`Mở trong VS Code${firstChangedLine(f.diff) ? ` (dòng ${firstChangedLine(f.diff)})` : ""}`} relationship="label">
                        <Button size="small" appearance="subtle" icon={<CodeRegular />} style={{ minWidth: 0, width: 24, height: 22, padding: 0 }}
                          onClick={() => void openInEditor(event.project_id, f.path, firstChangedLine(f.diff))} />
                      </Tooltip>
                    </span>
                  </div>
                  {f.diff && (
                    <Button
                      size="small"
                      appearance="transparent"
                      style={{ alignSelf: "flex-start", minWidth: 0, padding: 0 }}
                      onClick={() => setOpenDiff(openDiff === key ? null : key)}>
                      {openDiff === key ? "Ẩn diff" : "Xem diff"}
                    </Button>
                  )}
                  {f.diff && openDiff === key && <DiffBox text={f.diff} />}
                </Fragment>
              );
            })}
            {shownFiles && !shownFiles.some((f) => f.diff) && (
              <span className="muted" style={{ fontSize: 12 }}>
                Không có nội dung diff (bật “Lưu nội dung diff” ở màn Kết nối MCP để lưu cho các thao tác sau).
              </span>
            )}
          </div>
        )}

        {session && (
          <div className="sec">
            <div className="h">Phiên #{session.id}</div>
            {session.goal && <div className="seltext">{session.goal}</div>}
            <div className="prop">
              <span className="k">Agent</span>
              <span>{session.agent}</span>
              {session.model && (
                <>
                  <span className="k">Model</span>
                  <span className="mono">{session.model}</span>
                </>
              )}
              {session.branch && (
                <>
                  <span className="k">Nhánh</span>
                  <span className="mono">{session.branch}</span>
                </>
              )}
              <span className="k">Thời gian</span>
              <span>
                {hhmm(session.started_at)} → {session.ended_at ? hhmm(session.ended_at) : "đang chạy"}
              </span>
              <span className="k">Thao tác</span>
              <span>
                {session.event_count} · {session.file_count} file
              </span>
              <span className="k">Commit</span>
              {session.commit_hash || session.later_commit ? (
                <span className="row" style={{ gap: 6, minWidth: 0 }}>
                  {session.commit_hash ? (
                    <span className="mono add seltext" title={session.commit_hash}>{shortHash(session.commit_hash)}</span>
                  ) : (
                    <span className="mono add seltext" title={laterCommitTitle(session)}>↳ {shortHash(session.later_commit ?? "")}</span>
                  )}
                  <Button
                    size="small"
                    appearance="transparent"
                    icon={<CopyRegular />}
                    title={`Sao chép mã đầy đủ ${session.commit_hash ?? session.later_commit}`}
                    style={{ minWidth: 0, height: 18, padding: "0 2px", fontSize: 12 }}
                    onClick={async () => {
                      const h = session.commit_hash ?? session.later_commit ?? "";
                      notify((await copyText(h)) ? `Đã sao chép mã commit ${shortHash(h)}` : "Không sao chép được", "info");
                    }}
                  >
                    Sao chép
                  </Button>
                  {!session.commit_hash && (
                    <span className="muted ell" style={{ minWidth: 0 }} title={laterCommitTitle(session)}>
                      commit sau{session.later_commit_session ? ` · phiên #${session.later_commit_session}` : ""}
                    </span>
                  )}
                </span>
              ) : (
                <span className="muted">chưa có</span>
              )}
            </div>
            {session.summary && (
              <div className="seltext">
                <span className="muted">Tóm tắt: </span>
                {session.summary}
              </div>
            )}
            <div className="row" style={{ flexWrap: "wrap", gap: 10 }}>
              {(Object.keys(session.kinds) as Kind[]).map((k) => (
                <KindChip key={k} kind={k} count={session.kinds[k]} />
              ))}
            </div>
            {!session.commit_hash && !session.later_commit && (session.file_count > 0 || session.suggested_commit) && (
              <div className="row" style={{ marginTop: 4 }}>
                <Input
                  size="small"
                  className="mono"
                  placeholder="mã commit"
                  value={hash}
                  onChange={(_, v) => setHash(v.value)}
                  style={{ flex: 1, minWidth: 0 }}
                  aria-label="Mã commit"
                />
                <Button
                  size="small"
                  disabled={!hash.trim()}
                  onClick={async () => {
                    const h = hash.trim();
                    if (await act(() => api.markCommitted(session.id, h), `Đã gắn commit ${shortHash(h)} cho phiên #${session.id}`)) {
                      setHash("");
                    }
                  }}
                >
                  Gắn commit
                </Button>
              </div>
            )}
            {!session.commit_hash && !session.later_commit && session.suggested_commit && (
              <Button appearance="subtle" size="small" title={session.suggested_commit}
                onClick={() => setHash(session.suggested_commit ?? "")}>
                Dùng gợi ý {shortHash(session.suggested_commit)}
              </Button>
            )}
            <ExportMenu scope={{ sessionId: session.id, projectId: session.project_id }} disabled={false} />
          </div>
        )}

        {!event && !session && d && (
          <>
            <div className="sec">
              <div className="h">Dự án</div>
              <div className="prop">
                <span className="k">Mã MCP</span>
                <span className="mono seltext">{d.project.slug}</span>
                <span className="k">Thư mục</span>
                <span className="mono ell seltext" title={d.project.path ?? ""}>
                  {d.project.path ?? "—"}
                </span>
                <span className="k">Hạn</span>
                <span>{d.project.deadline ? dateLabel(d.project.deadline) : "—"}</span>
                <span className="k">Mốc hiện tại</span>
                <span>{d.project.current_milestone ?? "—"}</span>
              </div>
              {d.project.description && <div className="muted">{d.project.description}</div>}
            </div>
            <div className="sec">
              <div className="h">
                Mốc · {d.milestones.filter((m) => m.done).length}/{d.milestones.length}
              </div>
              {d.milestones.map((m) => (
                <div key={m.id} className="row">
                  <span
                    className="sdot"
                    style={{
                      background: m.done ? "#107C10" : "transparent",
                      border: m.done ? 0 : "1.5px solid var(--text-2)",
                    }}
                  />
                  <span className="ell" style={{ flex: 1, color: m.done ? "var(--text-2)" : undefined }}>
                    {m.title}
                  </span>
                  <span className="mono muted">{m.due_date ? dateLabel(m.due_date) : ""}</span>
                </div>
              ))}
            </div>
            <div className="sec">
              <div className="h">Agent tham gia</div>
              {d.agent_stats.map((a) => (
                <div key={a.agent} className="row">
                  <AgentChip agent={a.agent} size={18} />
                  <span className="ell" style={{ flex: 1 }}>
                    {a.agent}
                  </span>
                  <span className="muted">
                    {a.sessions} phiên · {a.minutes >= 60 ? `${Math.round(a.minutes / 60)} giờ` : `${a.minutes} phút`}
                  </span>
                </div>
              ))}
              {d.agent_stats.length === 0 && <span className="muted">Chưa có</span>}
            </div>
          </>
        )}

        {!event && !session && !d && (
          <div className="empty">Chọn một thao tác để xem chi tiết; nút “Mở dự án” ở đây đưa tới dự án của thao tác đó.</div>
        )}
      </ScrollArea>
      <Dialog open={!!history} onOpenChange={(_, d) => { if (!d.open) setHistory(null); }}>
        <DialogSurface style={{ maxWidth: 850 }}>
          <DialogBody>
            <DialogTitle>Lịch sử file</DialogTitle>
            <DialogContent>
              {history && <>
                <p className="mono seltext" style={{ overflowWrap: "anywhere" }}>{history.file}</p>
                <ScrollArea style={{ height: "min(55vh, 440px)" }}>
                  <EventTable scope={history} sel={sel} setSel={(value, options) => { setSel(value, options); setHistory(null); }} />
                </ScrollArea>
              </>}
            </DialogContent>
            <DialogActions><Button onClick={() => setHistory(null)}>Đóng</Button></DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </div>
  );
}
