import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

type Side = "left" | "right";
type Preference = { width: number; collapsed: boolean };
type Preferences = Record<Side, Preference>;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const defaults: Preferences = { left: { width: 272, collapsed: false }, right: { width: 292, collapsed: false } };

export function useWorkspacePanels(key = "projects", withLeft = true) {
  const storageKey = `atl.panels.${key}`;
  const [preferences, setPreferences] = useState<Preferences>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
      return Object.fromEntries((["left", "right"] as Side[]).map((side) => [side, {
        width: Number.isFinite(saved?.[side]?.width) ? clamp(saved[side].width, side === "left" ? 200 : 260, side === "left" ? 420 : 520) : defaults[side].width,
        collapsed: saved?.[side]?.collapsed === true,
      }])) as Preferences;
    } catch { return defaults; }
  });
  const frameRef = useRef<HTMLDivElement>(null);
  const [frameWidth, setFrameWidth] = useState(() => window.innerWidth - 48);
  const [overlay, setOverlay] = useState<Side | null>(null);
  useEffect(() => {
    try { localStorage.setItem(storageKey, JSON.stringify(preferences)); } catch { /* ổ đầy / lưu trữ bị chặn */ }
  }, [storageKey, preferences]);
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const observer = new ResizeObserver(([entry]) => setFrameWidth(Math.round(entry.contentRect.width)));
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);
  const leftDocked = withLeft && frameWidth >= 1072;
  const leftWidth = leftDocked && !preferences.left.collapsed ? preferences.left.width : 0;
  const rightDocked = frameWidth >= 1312 && frameWidth - leftWidth - preferences.right.width - 12 >= 620;
  useEffect(() => setOverlay(null), [leftDocked, rightDocked]);
  const panel = (side: Side) => {
    const docked = side === "left" ? leftDocked : rightDocked;
    const other = side === "left" ? (rightDocked && !preferences.right.collapsed ? preferences.right.width : 0) : leftWidth;
    const maximum = docked ? clamp(frameWidth - other - 632, side === "left" ? 200 : 260, side === "left" ? 420 : 520) : Math.min(side === "left" ? 420 : 520, frameWidth - 48);
    const open = docked ? !preferences[side].collapsed : overlay === side;
    const show = () => {
      setPreferences((prev) => ({ ...prev, [side]: { ...prev[side], collapsed: false } }));
      if (!docked) setOverlay(side);
    };
    const hide = () => {
      setPreferences((prev) => ({ ...prev, [side]: { ...prev[side], collapsed: true } }));
      setOverlay(null);
    };
    return {
      side, open, docked, width: Math.min(preferences[side].width, maximum), maximum,
      minimum: side === "left" ? 200 : 260,
      threshold: side === "left" ? 200 : 260,
      show, hide,
      toggle: () => open ? hide() : show(),
      resize: (width: number) => {
        if (width < (side === "left" ? 200 : 260)) { hide(); return; }
        setPreferences((prev) => ({ ...prev, [side]: { width: clamp(width, side === "left" ? 200 : 260, maximum), collapsed: false } }));
        if (!docked) setOverlay(side);
      },
    };
  };
  return { frameRef, left: panel("left"), right: panel("right"), closeOverlay: () => setOverlay(null), overlay };
}

export type PanelControl = ReturnType<typeof useWorkspacePanels>["left"];

/** Sidebar desktop không modal: giữ nguyên nội dung/selection khi chuyển giữa dock và overlay. */
export function WorkspacePanel({ control, label, children }: { control: PanelControl; label: string; children: ReactNode }) {
  const panelRef = useRef<HTMLElement>(null);
  const drag = useRef<{ x: number; start: number; raw: number; snapped: boolean; pointer: number; handle: HTMLDivElement; frame: number | null } | null>(null);
  const latest = useRef(control);
  latest.current = control;
  const apply = (width: number) => {
    if (panelRef.current) panelRef.current.style.width = `${Math.max(0, width)}px`;
  };
  useLayoutEffect(() => { if (!drag.current) apply(control.open ? control.width : 0); }, [control.width, control.open, control.docked]);
  const finish = useCallback((commit: boolean) => {
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    if (current.frame !== null) cancelAnimationFrame(current.frame);
    panelRef.current?.removeAttribute("data-resizing");
    panelRef.current?.removeAttribute("data-snap-collapsed");
    document.documentElement.classList.remove("resizing-sidebar");
    if (current.handle.hasPointerCapture(current.pointer)) current.handle.releasePointerCapture(current.pointer);
    const ctl = latest.current;
    if (commit) {
      const next = current.snapped ? 0 : clamp(current.raw, ctl.minimum, ctl.maximum);
      apply(next);
      ctl.resize(next);
    } else apply(ctl.open ? ctl.width : 0);
  }, []);
  useEffect(() => {
    const cancel = () => finish(false);
    const cancelKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && drag.current) { event.preventDefault(); event.stopPropagation(); cancel(); }
    };
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", cancelKey, true);
    return () => { cancel(); window.removeEventListener("blur", cancel); window.removeEventListener("keydown", cancelKey, true); };
  }, [finish]);

  return (
    <aside ref={panelRef} id={`workspace-${control.side}`} className={`workspace-panel ${control.side}${control.docked ? " docked" : " overlay"}`}
      data-open={control.open} aria-label={label}>
      <div className="workspace-panel-content" inert={!control.open}>{children}</div>
      <div className="panel-resizer" role="separator" tabIndex={0} aria-label={`Đổi độ rộng ${label}`}
        aria-orientation="vertical" aria-controls={`workspace-${control.side}`}
        aria-valuemin={0} aria-valuemax={Math.round(control.maximum)} aria-valuenow={control.open ? Math.round(control.width) : 0}
        aria-valuetext={control.open ? `${Math.round(control.width)} px` : "Đã thu gọn"}
        title="Kéo để đổi độ rộng; kéo sát mép để thu gọn. Nháy đúp để mở/đóng."
        onDoubleClick={control.toggle}
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0 || drag.current) return;
          event.preventDefault();
          event.currentTarget.focus({ preventScroll: true });
          event.currentTarget.setPointerCapture(event.pointerId);
          const start = control.open ? control.width : 0;
          drag.current = { x: event.clientX, start, raw: start, snapped: !control.open, pointer: event.pointerId, handle: event.currentTarget, frame: null };
          panelRef.current?.setAttribute("data-resizing", "true");
          document.documentElement.classList.add("resizing-sidebar");
        }}
        onPointerMove={(event) => {
          const current = drag.current;
          if (!current || event.pointerId !== current.pointer) return;
          current.raw = clamp(current.start + (event.clientX - current.x) * (control.side === "left" ? 1 : -1), 0, latest.current.maximum);
          // Vào vùng quá hẹp thì đóng ngay; chừa 24px khi kéo ngược để không nhấp nháy ở ranh giới.
          current.snapped = current.snapped ? current.raw < latest.current.threshold + 24 : current.raw < latest.current.threshold;
          if (current.frame === null) current.frame = requestAnimationFrame(() => {
            current.frame = null;
            panelRef.current?.setAttribute("data-snap-collapsed", String(current.snapped));
            apply(current.snapped ? 0 : Math.max(latest.current.minimum, current.raw));
          });
        }}
        onPointerUp={() => finish(true)} onPointerCancel={() => finish(false)} onLostPointerCapture={() => finish(false)}
        onKeyDown={(event) => {
          if (event.key === "Escape") { finish(false); return; }
          if (event.key === "Enter" || event.key === " ") { event.preventDefault(); control.toggle(); return; }
          if (event.key === "Home") { event.preventDefault(); control.hide(); return; }
          if (event.key === "End") { event.preventDefault(); control.show(); return; }
          if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            event.preventDefault();
            const delta = (event.key === "ArrowRight" ? 1 : -1) * (control.side === "left" ? 1 : -1) * (event.shiftKey ? 48 : 16);
            control.resize((control.open ? control.width : control.minimum) + delta);
          }
        }} />
    </aside>
  );
}
