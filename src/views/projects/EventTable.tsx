import { Fragment } from "react";
import { api } from "../../api";
import { AgentChip, DiffCount, FileList, KindChip } from "../../components/bits";
import { useApp, useData, useNewIds } from "../../context";
import { dayKey, dayLabel, hhmm } from "../../format";
import type { ReportScope } from "../../types";
import type { Selection } from "./shared";

export function EventTable({ scope, sel, setSel, invalid = false }: {
  scope: ReportScope;
  sel: Selection;
  setSel: (selection: Selection) => void;
  invalid?: boolean;
}) {
  const { go } = useApp();
  const key = JSON.stringify(scope);
  const { data } = useData(async () => {
    if (invalid) return null;
    try {
      return { key, rows: await api.searchEvents(scope), error: null };
    } catch (error) {
      return { key, rows: [], error: String(error) };
    }
  }, [key, invalid]);
  const result = data?.key === key ? data : null;
  const rows = result?.rows;
  const fresh = useNewIds(rows?.map((e) => e.id));
  if (invalid) return <div className="empty" role="status">Ngày bắt đầu phải trước hoặc bằng ngày kết thúc.</div>;
  if (result?.error) return <div className="empty" role="alert">{result.error}</div>;
  if (!rows) return null;
  if (!rows.length) return <div className="empty">Không có thao tác trong phạm vi đã chọn.</div>;

  let lastDay = "";
  return (
    <table className="grid event-grid">
      <thead>
        <tr>
          <th className="event-time" style={{ width: 58 }}>Giờ</th>
          <th style={{ width: 38 }} aria-label="Agent" />
          {!scope.projectId && <th className="event-project" style={{ width: "19%" }}>Dự án</th>}
          <th className="event-kind" style={{ width: 96 }}>Loại</th>
          <th>Nội dung</th>
          <th className="event-files" style={{ width: "18%" }}>File</th>
          <th style={{ width: 84 }} className="r">+/−</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((e) => {
          const day = dayKey(e.ts);
          const newDay = day !== lastDay;
          lastDay = day;
          const selected = sel?.type === "event" && sel.id === e.id;
          const select = () => setSel({ type: "event", id: e.id, row: e });
          return (
            <Fragment key={e.id}>
              {newDay && <tr className="day"><td colSpan={scope.projectId ? 6 : 7}>{dayLabel(e.ts)}</td></tr>}
              <tr data-event-id={e.id} tabIndex={0} aria-selected={selected} className={`${selected ? "on" : ""}${fresh.has(e.id) ? " flash" : ""}`}
                onClick={select} onKeyDown={(key) => {
                  if (key.key === "Enter" || key.key === " ") { key.preventDefault(); select(); }
                }} onDoubleClick={() => !scope.projectId && go({ view: "projects", projectId: e.project_id })}>
                <td className="mono muted event-time">{hhmm(e.ts)}</td>
                <td style={{ paddingRight: 0 }}><AgentChip agent={e.agent} size={18} /></td>
                {!scope.projectId && <td className="event-project" title={e.project_name}>{e.project_name}</td>}
                <td className="event-kind"><KindChip kind={e.kind} /></td>
                <td className="seltext event-title" title={e.title}><span className="event-title-text">{e.title}</span></td>
                <td className="event-files"><FileList files={e.files} /></td>
                <td className="r"><DiffCount files={e.files} /></td>
              </tr>
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}
