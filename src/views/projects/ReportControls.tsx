import { Button, Input, Menu, MenuDivider, MenuItem, MenuList, MenuPopover, MenuTrigger, Select, Tooltip } from "@fluentui/react-components";
import { runCommand } from "../../commands";
import { ArrowDownloadRegular } from "@fluentui/react-icons";
import { api } from "../../api";
import { useApp } from "../../context";
import type { ExportFormat, ReportScope } from "../../types";

export type DateRange = { mode: "all" | "today" | "7" | "30" | "custom"; start: string; end: string };

export function dateBounds({ mode, start, end }: DateRange): Pick<ReportScope, "from" | "to"> {
  if (mode === "all") return {};
  if (mode === "custom") {
    const from = start ? new Date(`${start}T00:00:00`) : undefined;
    const to = end ? new Date(`${end}T00:00:00`) : undefined;
    to?.setDate(to.getDate() + 1);
    return { from: from?.toISOString(), to: to?.toISOString() };
  }
  const from = new Date();
  from.setHours(0, 0, 0, 0);
  const to = new Date(from);
  to.setDate(to.getDate() + 1);
  from.setDate(from.getDate() - (mode === "today" ? 0 : Number(mode) - 1));
  return { from: from.toISOString(), to: to.toISOString() };
}

export const rangeInvalid = ({ mode, start, end }: DateRange) => mode === "custom" && !!start && !!end && start > end;

export function DateFilter({ value, onChange }: { value: DateRange; onChange: (value: DateRange) => void }) {
  const invalid = rangeInvalid(value);
  return (
    <div className="report-dates">
      <Select size="small" aria-label="Khoảng ngày" value={value.mode}
        onChange={(_, { value: mode }) => onChange({ ...value, mode: mode as DateRange["mode"] })}>
        <option value="all">Mọi ngày</option>
        <option value="today">Hôm nay</option>
        <option value="7">7 ngày qua</option>
        <option value="30">30 ngày qua</option>
        <option value="custom">Tuỳ chọn</option>
      </Select>
      {value.mode === "custom" && (
        <>
          <Input size="small" type="date" aria-label="Từ ngày" aria-invalid={invalid} value={value.start}
            onChange={(_, { value: start }) => onChange({ ...value, start })} />
          <Input size="small" type="date" aria-label="Đến ngày" aria-invalid={invalid} value={value.end}
            onChange={(_, { value: end }) => onChange({ ...value, end })} />
        </>
      )}
    </div>
  );
}

const FORMATS: Record<ExportFormat, string> = { md: "Markdown (.md)", csv: "CSV (.csv)", json: "JSON (.json)" };

/** Xuất báo cáo ra file (hộp thoại Lưu). Dùng chung cho menu Xuất… và bảng lệnh Ctrl+K. */
export function useExporter() {
  const { act, notify } = useApp();
  return (scope: ReportScope, format: ExportFormat) => act(async () => {
    const file = await api.exportTimeline(scope, format);
    if (file) notify(`Đã lưu ${file.split(/[\\/]/).pop()}`, "success");
  });
}

export function ExportMenu({ scope, disabled, toolbar = false }: { scope: ReportScope; disabled: boolean; toolbar?: boolean }) {
  const exporter = useExporter();
  const save = (format: ExportFormat) => exporter(scope, format);
  return (
    <Menu>
      <MenuTrigger disableButtonEnhancement>
        <Tooltip content="Xuất báo cáo" relationship="label">
          <Button appearance="subtle" size="small" icon={<ArrowDownloadRegular />} disabled={disabled} aria-label="Xuất báo cáo" className={toolbar ? "toolbar-command" : undefined}>
            <span className={toolbar ? "toolbar-label" : undefined}>Xuất…</span>
          </Button>
        </Tooltip>
      </MenuTrigger>
      <MenuPopover>
        <MenuList>
          {Object.entries(FORMATS).map(([format, label]) => (
            <MenuItem key={format} onClick={() => void save(format as ExportFormat)}>{label}</MenuItem>
          ))}
          <MenuDivider />
          <MenuItem onClick={() => runCommand("standup")}>Báo cáo standup (sao chép)…</MenuItem>
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}
