// Hộp thoại báo cáo standup (SPEC §5.10). Mở bằng Ctrl+K → "Báo cáo standup" hoặc menu Xuất….
import { useEffect, useState } from "react";
import {
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Radio,
  RadioGroup,
} from "@fluentui/react-components";
import { CopyRegular } from "@fluentui/react-icons";
import { api } from "../api";
import { useCommand } from "../commands";
import { useApp } from "../context";
import { buildStandup, standupRange, type StandupRange } from "../standup";
import type { DaySession, Project } from "../types";

export function StandupDialog() {
  const { route, notify } = useApp();
  const [open, setOpen] = useState(false);
  const [range, setRange] = useState<StandupRange>("yesterday");
  const [onlyCurrent, setOnlyCurrent] = useState(true);
  const [sessions, setSessions] = useState<DaySession[] | null>(null);
  const [project, setProject] = useState<Project | null>(null);
  useCommand("standup", () => setOpen(true));

  const currentId = route.view === "projects" ? route.projectId : null;
  const projectId = onlyCurrent ? currentId : null;
  const { from, to, label } = standupRange(range);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setSessions(null);
    api.daySessions(from.toISOString(), to.toISOString(), projectId).then(
      (rows) => alive && setSessions(rows),
      () => alive && setSessions([]),
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, range, projectId]);

  useEffect(() => {
    if (!open || !currentId) return setProject(null);
    api.projects().then((ps) => setProject(ps.find((p) => p.id === currentId) ?? null), () => setProject(null));
  }, [open, currentId]);

  const text = sessions ? buildStandup(sessions, label, projectId ? project?.name : undefined) : "Đang tải…";

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      notify("Đã sao chép báo cáo standup", "success");
    } catch (e) {
      notify(`Không sao chép được: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
  };

  return (
    <Dialog open={open} onOpenChange={(_, d) => setOpen(d.open)}>
      <DialogSurface style={{ maxWidth: 720, width: "calc(100vw - 48px)" }}>
        <DialogBody>
          <DialogTitle>Báo cáo standup</DialogTitle>
          <DialogContent style={{ display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }}>
            <div className="row" style={{ flexWrap: "wrap", gap: 12 }}>
              <RadioGroup layout="horizontal" value={range} onChange={(_, d) => setRange(d.value as StandupRange)} aria-label="Khoảng thời gian">
                <Radio value="today" label="Hôm nay" />
                <Radio value="yesterday" label="Hôm qua" />
                <Radio value="week" label="7 ngày" />
              </RadioGroup>
              {currentId !== null && (
                <Checkbox
                  checked={onlyCurrent}
                  onChange={(_, d) => setOnlyCurrent(!!d.checked)}
                  label={`Chỉ ${project?.name ?? "dự án đang xem"}`}
                />
              )}
            </div>
            <textarea className="standup-text" readOnly value={text} aria-label="Nội dung báo cáo standup" spellCheck={false} />
            <span className="muted" style={{ fontSize: 12 }}>
              Ghép từ mục tiêu, tóm tắt và commit của từng phiên. Dán thẳng vào Slack, Teams hoặc email.
            </span>
          </DialogContent>
          <DialogActions>
            <Button appearance="secondary" onClick={() => setOpen(false)}>Đóng</Button>
            <Button appearance="primary" icon={<CopyRegular />} disabled={!sessions} onClick={() => void copy()}>
              Sao chép
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
