// Mục "Cài vào agent" trong màn Kết nối MCP (SPEC §4.6): ghi cấu hình MCP (và hook của
// Claude Code) vào file cấu hình toàn máy của từng công cụ, có bản xem trước trước khi ghi.
import { ScrollArea } from "@/components/ui/scroll-area";
import { useState } from "react";
import { Button, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle } from "@fluentui/react-components";
import { ArrowSyncRegular, DeleteRegular, PlugConnectedRegular } from "@fluentui/react-icons";
import { api } from "../api";
import { useApp, useData } from "../context";
import type { AgentInfo, Integration, IntegrationPreview } from "../types";
import { ago } from "../format";
import { StatusDot } from "../components/bits";

const STATE: Record<Integration["state"], { label: string; color: string }> = {
  installed: { label: "Đã cài", color: "#13A10E" },
  outdated: { label: "Cần cập nhật", color: "#CA5010" },
  missing: { label: "Chưa cài", color: "#8A8886" },
  error: { label: "Không đọc được cấu hình", color: "#C42B1C" },
  absent: { label: "Không thấy trên máy", color: "#8A8886" },
};

type Pending = { it: Integration; mode: "install" | "uninstall"; preview?: IntegrationPreview };

/** Hook đã cài mà im lặng quá số ngày này thì cảnh báo (SPEC §4.6). */
const STALE_DAYS = 3;

/** "Lần cuối thấy" của công cụ, và cảnh báo khi hook đã cài mà lâu không gửi gì. */
function seenInfo(it: Integration, agents: AgentInfo[] | null): { text: string | null; warn: string | null } {
  if (!agents) return { text: null, warn: null };
  const a = agents.find((x) => x.agent.toLowerCase() === it.agent.toLowerCase());
  const installed = it.state === "installed" || it.state === "outdated";
  if (!a) {
    return { text: installed ? "Chưa nhận được thao tác nào" : null, warn: null };
  }
  const days = (Date.now() - new Date(a.last_seen).getTime()) / 86_400_000;
  const text = `Lần cuối thấy: ${a.online ? "đang hoạt động" : ago(a.last_seen)}`;
  const warn = installed && it.hooks && days >= STALE_DAYS
    ? `Hook đã cài nhưng ${Math.floor(days)} ngày nay không gửi gì. Thử “node <script> check” và xem hook.log cạnh script.`
    : null;
  return { text, warn };
}

export function IntegrationsSection() {
  const { act, notify } = useApp();
  const list = useData(api.integrations);
  const agents = useData(api.agents);
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [showAbsent, setShowAbsent] = useState(false);
  const items = list.data ?? [];
  const absent = items.filter((i) => i.state === "absent");
  const shown = items.filter((i) => i.state !== "absent" || showAbsent);

  const askInstall = async (it: Integration) => {
    try {
      setPending({ it, mode: "install", preview: await api.previewIntegration(it.id) });
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), "error");
    }
  };

  const confirm = async () => {
    if (!pending) return;
    const { it, mode } = pending;
    setBusy(true);
    const ok = await act(
      () => (mode === "install" ? api.installIntegration(it.id) : api.uninstallIntegration(it.id)),
      mode === "install"
        ? `Đã cài vào ${it.name}. Khởi động lại ${it.name} (hoặc mở phiên mới) để nhận cấu hình`
        : `Đã gỡ Agent Timeline khỏi ${it.name}`,
    );
    setBusy(false);
    if (ok) setPending(null);
  };

  return (
    <>
      <div className="grouph row" style={{ gap: 8 }}>
        <span style={{ flex: 1 }}>Cài vào agent</span>
        {absent.length > 0 && (
          <Button size="small" appearance="transparent" style={{ fontWeight: 400 }} onClick={() => setShowAbsent(!showAbsent)}>
            {showAbsent ? "Ẩn công cụ không thấy trên máy" : `Hiện ${absent.length} công cụ không thấy trên máy`}
          </Button>
        )}
      </div>
      {shown.map((it) => {
        const st = STATE[it.state];
        const seen = seenInfo(it, agents.data);
        return (
          <div key={it.id} className="field integration-row">
            <div className="lbl" style={{ minWidth: 0 }}>
              <span>{it.name}</span>
              <small className="mono ell seltext" title={it.config_path}>{it.config_path}</small>
            </div>
            <div style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}>
              <span className="row" style={{ gap: 6 }}>
                <StatusDot color={st.color} />
                <span>{st.label}</span>
                <span className="muted" style={{ fontSize: 12 }}>
                  · {it.hooks ? "hook + MCP, tự ghi mọi thao tác" : "MCP, agent tự gọi tool"}
                </span>
              </span>
              {(it.detail || seen.text) && (
                <span className="muted ell" style={{ fontSize: 12 }} title={[it.detail, seen.text].filter(Boolean).join(" · ")}>
                  {[it.detail, seen.text].filter(Boolean).join(" · ")}
                </span>
              )}
              {it.warning && <span style={{ fontSize: 12, color: "var(--warn)" }}>{it.warning}</span>}
              {seen.warn && <span style={{ fontSize: 12, color: "var(--warn)" }}>{seen.warn}</span>}
            </div>
            <span className="row" style={{ gap: 4 }}>
              {it.state === "error" ? (
                <Button size="small" appearance="subtle" icon={<ArrowSyncRegular />} onClick={list.reload}>Đọc lại</Button>
              ) : it.state === "installed" ? null : (
                <Button size="small" appearance={it.state === "absent" ? "subtle" : "primary"}
                  icon={it.state === "outdated" ? <ArrowSyncRegular /> : <PlugConnectedRegular />}
                  onClick={() => askInstall(it)}>
                  {it.state === "outdated" ? "Cập nhật" : "Cài"}
                </Button>
              )}
              {(it.state === "installed" || it.state === "outdated") && (
                <Button size="small" appearance="subtle" icon={<DeleteRegular />} onClick={() => setPending({ it, mode: "uninstall" })}>
                  Gỡ
                </Button>
              )}
            </span>
          </div>
        );
      })}
      {list.data && shown.length === 0 && (
        <div className="field" style={{ gridTemplateColumns: "1fr" }}>
          <span className="muted">Không thấy công cụ agent nào trên máy.</span>
        </div>
      )}

      <Dialog open={!!pending} onOpenChange={(_, d) => { if (!d.open && !busy) setPending(null); }}>
        <DialogSurface style={{ maxWidth: 720 }}>
          <DialogBody>
            <DialogTitle>
              {pending?.mode === "install"
                ? `${pending.it.state === "outdated" ? "Cập nhật" : "Cài"} Agent Timeline vào ${pending.it.name}`
                : `Gỡ Agent Timeline khỏi ${pending?.it.name ?? ""}`}
            </DialogTitle>
            <DialogContent style={{ display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }}>
              <div>
                <div className="muted" style={{ fontSize: 12 }}>File sẽ thay đổi</div>
                {(pending?.preview?.files ?? [pending?.it.config_path ?? ""]).map((f) => (
                  <div key={f} className="mono seltext" style={{ fontSize: 12, wordBreak: "break-all" }}>{f}</div>
                ))}
              </div>
              {pending?.preview && (
                <ScrollArea axes="both" style={{ maxHeight: 280 }}>
                  <pre className="codebox mono seltext" style={{ borderRadius: 4 }}>{pending.preview.snippet}</pre>
                </ScrollArea>
              )}
              <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12 }} className="muted">
                {(pending?.preview?.notes ?? [
                  "Chỉ xoá mục “agent-timeline” (và hook của Agent Timeline với Claude Code), giữ nguyên các cấu hình khác.",
                  "File cũ được sao lưu thành …agent-timeline.bak cạnh nó.",
                ]).map((n) => <li key={n}>{n}</li>)}
              </ul>
            </DialogContent>
            <DialogActions>
              <Button appearance="secondary" disabled={busy} onClick={() => setPending(null)}>Huỷ</Button>
              <Button appearance="primary" disabled={busy} onClick={confirm}>
                {pending?.mode === "install" ? (pending.it.state === "outdated" ? "Cập nhật" : "Cài") : "Gỡ"}
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </>
  );
}
