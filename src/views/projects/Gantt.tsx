// Tab "Timeline dự án": 8 cột tuần, bắt đầu từ thứ Hai của 2 tuần trước.
import { Fragment } from "react";
import { useApp } from "../../context";
import { dateLabel, ddmm, deadlineInfo } from "../../format";
import type { Project } from "../../types";

const DAY = 86_400_000;
const WEEKS = 8;

export function Gantt({ projects }: { projects: Project[] }) {
  const { go } = useApp();
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7) - 14);
  const span = WEEKS * 7 * DAY;
  const pos = (t: number) => Math.min(1, Math.max(0, (t - start.getTime()) / span));
  const today = pos(Date.now());

  return (
    <div className="gantt">
      <div className="lbl" style={{ height: 28, position: "sticky", top: 0 }} />
      {Array.from({ length: WEEKS }, (_, i) => (
        <div key={i} className="wk mono">
          {ddmm(new Date(start.getTime() + i * 7 * DAY).toISOString())}
        </div>
      ))}
      {projects.map((p) => {
        const from = pos(new Date(p.created_at).getTime());
        const to = p.deadline ? pos(new Date(p.deadline + "T23:59:59").getTime()) : Math.max(today, from + 0.02);
        const dl = deadlineInfo(p.deadline);
        const [bg, fg] =
          p.status === "paused"
            ? ["var(--colorNeutralBackground5)", "var(--colorNeutralForeground2)"]
            : p.status === "done"
              ? ["var(--colorPaletteGreenBackground2)", "var(--colorPaletteGreenForeground2)"]
              : dl?.late || dl?.soon
                ? ["var(--colorPaletteDarkOrangeBackground2)", "var(--colorPaletteDarkOrangeForeground2)"]
                : ["var(--colorBrandBackground2)", "var(--colorBrandForeground2)"];
        return (
          <Fragment key={p.id}>
            <div className="lbl ell" onDoubleClick={() => go({ view: "projects", projectId: p.id })} title={p.name}>
              {p.name}
            </div>
            <div className="lane">
              {to > from && (
                <div
                  className="bar"
                  style={{ left: `${from * 100}%`, width: `${(to - from) * 100}%`, background: bg, color: fg }}
                >
                  {p.current_milestone ?? (p.status === "done" ? "Hoàn thành" : p.name)} ·{" "}
                  {p.deadline ? dateLabel(p.deadline) : "chưa đặt hạn"}
                </div>
              )}
            </div>
          </Fragment>
        );
      })}
      <div
        className="today"
        style={{ left: `calc(200px + (100% - 200px) * ${today})`, height: "auto", border: 0 }}
        aria-hidden="true"
      />
    </div>
  );
}
