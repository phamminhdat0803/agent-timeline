// Các mảnh giao diện nhỏ dùng nhiều nơi.
import {
  Button,
  Menu,
  MenuItem,
  MenuItemCheckbox,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Tooltip,
} from "@fluentui/react-components";
import { FilterRegular } from "@fluentui/react-icons";
import { Fragment } from "react";
import { api } from "../api";
import { useApp } from "../context";
import type { FileChange, Kind } from "../types";
import { KIND_ORDER, KINDS, agentColor, fileName, initials } from "../format";

export function Logo({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      <rect width="16" height="16" rx="4" fill="#0F6CBD" />
      <path d="M4 5h8M4 8h5M4 11h6" stroke="#fff" strokeWidth="1.4" strokeLinecap="round" />
      <circle cx="11.8" cy="8" r="1.3" fill="#9CD4FF" />
    </svg>
  );
}

export function AgentChip({ agent, size = 20 }: { agent: string; size?: number }) {
  return (
    <Tooltip content={agent} relationship="label">
      <span
        className="agentchip"
        style={{ background: agentColor(agent), width: size, height: size, fontSize: Math.round(size * 0.45) }}
      >
        {initials(agent)}
      </span>
    </Tooltip>
  );
}

export function KindChip({ kind, count }: { kind: Kind; count?: number }) {
  const k = KINDS[kind];
  return (
    <span className="kchip" title={k.label} aria-label={k.label}>
      <i style={{ background: k.dot }} />
      <span className="kind-label">{k.label}</span>
      {count !== undefined && <span className="muted">×{count}</span>}
    </span>
  );
}

/** Mở file trong VS Code; báo lỗi bằng toast (file đã xoá, dự án chưa có thư mục…). */
export function useOpenInEditor() {
  const { notify } = useApp();
  return async (projectId: number, path: string, line?: number) => {
    try {
      await api.openInEditor(projectId, path, line);
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), "error");
    }
  };
}

/**
 * Tên các file của một thao tác. Có `projectId` thì Ctrl+bấm vào tên file để mở trong VS Code
 * (bấm thường vẫn chọn dòng như cũ).
 */
export function FileList({ files, max = 3, projectId }: { files: FileChange[]; max?: number; projectId?: number }) {
  const open = useOpenInEditor();
  if (!files.length) return <span className="muted">—</span>;
  const shown = files.slice(0, max);
  return (
    <span className="mono">
      {shown.map((f, i) => (
        <Fragment key={`${f.path}:${i}`}>
          {i > 0 && ", "}
          {projectId === undefined ? (
            fileName(f.path)
          ) : (
            <span className="file-open" title={`${f.path}\nCtrl+bấm để mở trong VS Code`}
              onClick={(e) => {
                if (!(e.ctrlKey || e.metaKey)) return;
                e.stopPropagation();
                void open(projectId, f.path);
              }}>
              {fileName(f.path)}
            </span>
          )}
        </Fragment>
      ))}
      {files.length > max && <span className="muted"> +{files.length - max}</span>}
    </span>
  );
}

export function DiffCount({ files }: { files: FileChange[] }) {
  const added = files.reduce((n, f) => n + f.added, 0);
  const removed = files.reduce((n, f) => n + f.removed, 0);
  if (!added && !removed) return <span className="muted">—</span>;
  return (
    <span className="mono">
      {added > 0 && <span className="add">+{added}</span>} {removed > 0 && <span className="del">−{removed}</span>}
    </span>
  );
}

export function KindFilter({ kinds, setKinds }: { kinds: Set<Kind>; setKinds: (k: Set<Kind>) => void }) {
  return (
    <Menu
      checkedValues={{ k: [...kinds] }}
      onCheckedValueChange={(_, d) => setKinds(new Set(d.checkedItems as Kind[]))}
    >
      <MenuTrigger disableButtonEnhancement>
        <Button size="small" appearance="subtle" icon={<FilterRegular />}>
          {kinds.size === 0 ? "Mọi loại thao tác" : `${kinds.size} loại`}
        </Button>
      </MenuTrigger>
      <MenuPopover>
        <MenuList>
          {KIND_ORDER.map((k) => (
            <MenuItemCheckbox key={k} name="k" value={k}>
              <KindChip kind={k} />
            </MenuItemCheckbox>
          ))}
          {kinds.size > 0 && <MenuItem onClick={() => setKinds(new Set())}>Bỏ lọc</MenuItem>}
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}

export function LiveDot({ title }: { title?: string }) {
  return <span className="livedot" role="img" aria-label={title ?? "Đang chạy"} title={title} />;
}

export function StatusDot({ color, title }: { color: string; title?: string }) {
  return <span className="sdot" role="img" aria-label={title} title={title} style={{ background: color }} />;
}
