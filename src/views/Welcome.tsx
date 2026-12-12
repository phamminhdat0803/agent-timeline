// Màn chào lần đầu mở app (SPEC §5.9): quét máy tìm công cụ agent, cài luôn bằng mục
// "Cài vào agent", và bật khởi động cùng Windows. Mở lại được từ bảng lệnh Ctrl+K.
import { ScrollArea } from "@/components/ui/scroll-area";
import { useState } from "react";
import { Button, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Switch } from "@fluentui/react-components";
import { api, isTauri } from "../api";
import { useCommand } from "../commands";
import { useApp, useData } from "../context";
import { Logo } from "../components/bits";
import { IntegrationsSection } from "./IntegrationsSection";

const KEY = "atl.welcomed";

function seen(): boolean {
  try {
    return localStorage.getItem(KEY) === "1";
  } catch {
    return true;
  }
}

export function Welcome() {
  const { act } = useApp();
  const [open, setOpen] = useState(() => !seen());
  const autostart = useData(api.getAutostart);
  useCommand("welcome", () => setOpen(true));

  const close = () => {
    try {
      localStorage.setItem(KEY, "1");
    } catch {
      /* bỏ qua */
    }
    setOpen(false);
  };

  return (
    <Dialog open={open} onOpenChange={(_, d) => { if (!d.open) close(); }}>
      <DialogSurface style={{ maxWidth: 860, width: "calc(100vw - 48px)" }}>
        <DialogBody>
          <DialogTitle>
            <span className="row" style={{ gap: 10 }}>
              <Logo size={22} /> Chào mừng đến Agent Timeline
            </span>
          </DialogTitle>
          <DialogContent style={{ display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }}>
            <span>
              App ghi lại agent AI đã làm gì trên từng dự án: phiên, thao tác, file đã sửa, commit. Để bắt đầu, cài Agent
              Timeline vào các công cụ bạn dùng. App đã quét máy, công cụ nào có sẵn thì hiện ở dưới.
            </span>
            <ScrollArea className="welcome-list" style={{ maxHeight: "min(52vh, 460px)" }}>
              <IntegrationsSection />
            </ScrollArea>
            <div className="field" style={{ borderBottom: "none", paddingLeft: 0, paddingRight: 0 }}>
              <div className="lbl">
                Khởi động cùng Windows<small>App nằm sẵn ở khay khi đăng nhập, để không lỡ thao tác nào</small>
              </div>
              <span />
              <Switch
                checked={!!autostart.data}
                disabled={autostart.data === null}
                onChange={(_, v) => act(() => api.setAutostart(v.checked))}
                aria-label="Khởi động cùng Windows"
              />
            </div>
            <span className="muted" style={{ fontSize: 12 }}>
              Mở lại màn này bất cứ lúc nào bằng Ctrl+K → “Màn chào”. Cài thêm hoặc gỡ ở màn Kết nối MCP.
              {!isTauri && " (Bản xem trước: không ghi file thật.)"}
            </span>
          </DialogContent>
          <DialogActions>
            <Button appearance="secondary" onClick={close}>Để sau</Button>
            <Button appearance="primary" onClick={close}>Xong</Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
