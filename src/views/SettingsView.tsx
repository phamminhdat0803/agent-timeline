// Màn "Cài đặt" (SPEC §5.5).
import { ScrollArea } from "@/components/ui/scroll-area";
import { useEffect, useState } from "react";
import { Button, Input, Radio, RadioGroup, Switch } from "@fluentui/react-components";
import { ArrowClockwiseRegular } from "@fluentui/react-icons";
import { api, isTauri, serverLabel } from "../api";
import { useApp, useData, type Density, type ThemeMode } from "../context";
import { StatusDot } from "../components/bits";

/** Ô số kèm nút Lưu; nút chỉ bật khi giá trị đổi và hợp lệ. */
function NumberSetting({
  value,
  min,
  max,
  suffix,
  label,
  onSave,
}: {
  value: number | undefined;
  min: number;
  max: number;
  suffix?: string;
  label: string;
  onSave: (v: number) => Promise<void>;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => setText(value === undefined ? "" : String(value)), [value]);
  const n = Number(text);
  const valid = /^\d+$/.test(text) && n >= min && n <= max;
  const dirty = value !== undefined && n !== value;
  const save = async () => {
    if (!valid || !dirty) return;
    setBusy(true);
    try {
      await onSave(n);
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="row" style={{ gap: 8 }}>
      <Input
        size="small"
        value={text}
        onChange={(_, d) => setText(d.value.trim())}
        onKeyDown={(e) => e.key === "Enter" && save()}
        contentAfter={suffix ? <span className="muted">{suffix}</span> : undefined}
        style={{ width: 130 }}
        aria-label={label}
        aria-invalid={!valid}
      />
      <Button size="small" disabled={!valid || !dirty || busy} onClick={save}>
        Lưu
      </Button>
      {!valid && (
        <span style={{ color: "var(--danger, #C42B1C)", fontSize: 12 }}>
          Từ {min} đến {max}
        </span>
      )}
    </span>
  );
}

export function SettingsView() {
  const { themeMode, setThemeMode, density, setDensity, notify, refresh } = useApp();
  const { data: s, reload } = useData(api.settings);
  const autostart = useData(api.getAutostart);

  const run = async (job: () => Promise<void>, ok: string) => {
    try {
      await job();
      notify(ok, "success");
    } catch (e) {
      notify(String(e), "error");
    }
    reload();
    refresh();
  };

  return (
    <div className="pane" style={{ flex: 1, background: "transparent" }}>
      <div className="toolbar">
        <span style={{ fontWeight: 600, paddingLeft: 8 }}>Cài đặt</span>
      </div>
      <div className="pane" style={{ flex: 1 }}>
        <ScrollArea className="pbody">
          <div className="grouph">Giao diện</div>
          <div className="field">
            <div className="lbl">
              Chủ đề màu<small>Sáng, tối hoặc theo Windows</small>
            </div>
            <RadioGroup
              layout="horizontal"
              value={themeMode}
              onChange={(_, v) => setThemeMode(v.value as ThemeMode)}
              aria-label="Chủ đề màu"
            >
              <Radio value="system" label="Theo hệ thống" />
              <Radio value="light" label="Sáng" />
              <Radio value="dark" label="Tối" />
            </RadioGroup>
            <span />
          </div>
          <div className="field">
            <div className="lbl">
              Mật độ dòng<small>Gọn: dòng thấp hơn, xem được nhiều phiên hơn trên màn nhỏ</small>
            </div>
            <RadioGroup
              layout="horizontal"
              value={density}
              onChange={(_, v) => setDensity(v.value as Density)}
              aria-label="Mật độ dòng"
            >
              <Radio value="normal" label="Thường" />
              <Radio value="compact" label="Gọn" />
            </RadioGroup>
            <span />
          </div>

          <div className="grouph">Hệ thống</div>
          <div className="field">
            <div className="lbl">
              Khởi động cùng Windows<small>Mở sẵn ở khay khi đăng nhập, để không lỡ thao tác nào của agent</small>
            </div>
            <span className="muted">{autostart.data ? "Bật: app chạy nền ở khay hệ thống" : "Tắt"}</span>
            <Switch
              checked={!!autostart.data}
              disabled={autostart.data === null}
              onChange={(_, v) =>
                run(
                  () => api.setAutostart(v.checked),
                  v.checked ? "Agent Timeline sẽ mở cùng Windows (nằm ở khay)" : "Đã tắt khởi động cùng Windows",
                )
              }
              aria-label="Khởi động cùng Windows"
            />
          </div>
          <div className="field">
            <div className="lbl">
              Đóng cửa sổ thì thu xuống khay<small>Bấm X chỉ ẩn cửa sổ, app vẫn ghi thao tác. Thoát hẳn: chuột phải icon ở khay → Thoát</small>
            </div>
            <span className="muted">{s ? (s.close_to_tray ? "Bật" : "Tắt: bấm X là thoát hẳn") : ""}</span>
            <Switch
              checked={!!s?.close_to_tray}
              disabled={!s}
              onChange={(_, v) => run(() => api.setFlag("close_to_tray", v.checked), v.checked ? "Bấm X sẽ thu xuống khay" : "Bấm X sẽ thoát hẳn app")}
              aria-label="Đóng cửa sổ thì thu xuống khay"
            />
          </div>

          <div className="grouph">Thông báo</div>
          <div className="field">
            <div className="lbl">
              Agent đang chờ bạn<small>Báo khi phiên đang chạy mà agent im lặng ≥ 3 phút (thường là đang hỏi bạn)</small>
            </div>
            <span />
            <Switch
              checked={!!s?.notify_waiting}
              disabled={!s}
              onChange={(_, v) => run(() => api.setFlag("notify_waiting", v.checked), v.checked ? "Đã bật thông báo agent chờ" : "Đã tắt thông báo agent chờ")}
              aria-label="Thông báo khi agent đang chờ bạn"
            />
          </div>
          <div className="field">
            <div className="lbl">
              Phiên đã xong<small>Báo khi agent kết thúc phiên. Bấm thông báo để mở đúng phiên. Không báo khi bạn đang xem app</small>
            </div>
            <span />
            <Switch
              checked={!!s?.notify_done}
              disabled={!s}
              onChange={(_, v) => run(() => api.setFlag("notify_done", v.checked), v.checked ? "Đã bật thông báo phiên xong" : "Đã tắt thông báo phiên xong")}
              aria-label="Thông báo khi phiên kết thúc"
            />
          </div>

          <div className="grouph">Máy chủ nhận sự kiện</div>
          <div className="field">
            <div className="lbl">
              Trạng thái<small>Agent gửi thao tác tới http://127.0.0.1:{s?.port ?? "…"}/api</small>
            </div>
            <span className="row" style={{ gap: 6 }}>
              {s && <StatusDot color={s.server_running ? "#13A10E" : "#C42B1C"} />}
              {s ? (s.server_error ?? serverLabel(s)) : "…"}
            </span>
            <Button
              size="small"
              appearance="subtle"
              icon={<ArrowClockwiseRegular />}
              onClick={() => run(api.restartServer, "Đã khởi động lại máy chủ")}
            >
              Khởi động lại
            </Button>
          </div>
          <div className="field">
            <div className="lbl">
              Cổng<small>Đổi xong nhớ cập nhật ATL_URL ở các agent</small>
            </div>
            <NumberSetting
              value={s?.port}
              min={1024}
              max={65535}
              label="Cổng"
              onSave={(port) => run(() => api.setPort(port), `Máy chủ đã chuyển sang cổng ${port}`)}
            />
            <span />
          </div>

          <div className="grouph">Dữ liệu</div>
          <div className="field">
            <div className="lbl">
              Tự gom phiên<small>Thao tác cách nhau quá số phút này tính là phiên mới</small>
            </div>
            <NumberSetting
              value={s?.idle_minutes}
              min={1}
              max={1440}
              suffix="phút"
              label="Số phút gom phiên"
              onSave={(m) => run(() => api.setIdleMinutes(m), `Đã đặt gom phiên ${m} phút`)}
            />
            <span />
          </div>
          <div className="field">
            <div className="lbl">
              Cơ sở dữ liệu<small>SQLite, lưu trên máy</small>
            </div>
            <span className="mono seltext ell">{s?.db_path}</span>
            <span />
          </div>

          <div className="grouph">Thông tin</div>
          <div className="field">
            <div className="lbl">
              Agent Timeline 0.1.0<small>{isTauri ? "Ứng dụng Tauri" : "Bản xem trước trên trình duyệt"}</small>
            </div>
            <span className="muted">
              {isTauri
                ? "Dữ liệu chỉ nằm trên máy này."
                : "Dữ liệu minh hoạ; một agent giả lập gửi thao tác mỗi 9 giây."}
            </span>
            <span />
          </div>
        </ScrollArea>
      </div>
    </div>
  );
}
