// Màn hình Live (SPEC §5.6): bảng tin thao tác chạy liên tục.
// Trong app (rail) dùng cỡ chữ như các màn khác; cửa sổ riêng (`standalone`, mở từ nút "Cửa sổ riêng"
// hoặc menu khay) phóng to chữ để đặt trên màn hình phụ, nhìn từ xa.
import { ScrollArea } from "@/components/ui/scroll-area";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@fluentui/react-components";
import { ClockRegular, FullScreenMaximizeRegular, FullScreenMinimizeRegular, PulseRegular, WindowNewRegular } from "@fluentui/react-icons";
import { api, isTauri, toggleFullscreen } from "../api";
import { useApp, useData, useNewIds } from "../context";
import { ago, duration, hhmm } from "../format";
import type { DaySession } from "../types";
import { AgentChip, DiffCount, FileList, KindChip, LiveDot } from "../components/bits";

const MIN = 60_000;
/** Khớp `WAITING_MINUTES` ở Rust: phiên đang chạy mà im lặng từ chừng này thì có thể đang chờ người dùng. */
const WAITING_MS = 3 * MIN;
const FEED_SIZE = 80;

export function LiveView({ standalone = false }: { standalone?: boolean }) {
  const { notify } = useApp();
  const stats = useData(api.stats).data;
  const events = useData(() => api.events(FEED_SIZE)).data;
  const sessions = useData(() =>
    api.daySessions(new Date(Date.now() - 24 * 60 * MIN).toISOString(), new Date(Date.now() + MIN).toISOString()),
  ).data;
  const fresh = useNewIds(events?.map((e) => e.id));
  const [now, setNow] = useState(Date.now());
  const [full, setFull] = useState(false);

  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 5000);
    return () => window.clearInterval(t);
  }, []);

  const flip = useCallback(async () => {
    try {
      setFull(await toggleFullscreen());
    } catch (e) {
      notify(`Không chuyển được chế độ toàn màn hình: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
  }, [notify]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "F11" || (e.key === "Escape" && full && isTauri)) {
        e.preventDefault();
        void flip();
      }
    };
    // Trình duyệt tự thoát toàn màn hình bằng Esc: đồng bộ lại nút.
    const onChange = () => setFull(!!document.fullscreenElement);
    window.addEventListener("keydown", onKey);
    document.addEventListener("fullscreenchange", onChange);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("fullscreenchange", onChange);
    };
  }, [flip, full]);

  const running = (sessions ?? [])
    .filter((s) => s.running)
    .sort((a, b) => b.last_activity_at.localeCompare(a.last_activity_at));
  const waiting = running.filter((s) => now - Date.parse(s.last_activity_at) >= WAITING_MS).length;
  const clock = new Date(now);
  // Cỡ avatar theo chế độ: trong app khớp bảng thao tác (18px), cửa sổ riêng to hơn.
  const big = standalone;
  const btn = big ? ({} as const) : ({ size: "small", appearance: "subtle" } as const);

  return (
    <section className={"live" + (big ? " display" : "")} aria-label="Màn hình Live">
      <header className="live-head">
        <div className="live-who">
          <span className="live-badge"><LiveDot /> LIVE</span>
          <div className="live-clock">
            <span className="mono">{clock.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", hour12: false })}</span>
            <span className="muted">
              {clock.toLocaleDateString("vi-VN", { weekday: "long", day: "2-digit", month: "2-digit", year: "numeric" })}
            </span>
          </div>
        </div>
        <Kpi label="Đang làm" value={running.length - waiting} tone={running.length - waiting ? "ok" : undefined} />
        <Kpi label="Im lặng ≥ 3 phút" value={waiting} tone={waiting ? "warn" : undefined} />
        <Kpi label="Thao tác hôm nay" value={stats?.events_today} />
        <Kpi label="File chưa commit" value={stats?.uncommitted_files} tone={stats?.uncommitted_files ? "warn" : undefined} />
        <div className="live-actions">
          {!standalone && (
            <Button {...btn} icon={<WindowNewRegular />} onClick={() => void api.openLiveWindow().catch((e) => notify(String(e), "error"))}>
              Cửa sổ riêng
            </Button>
          )}
          <Button {...btn} icon={full ? <FullScreenMinimizeRegular /> : <FullScreenMaximizeRegular />} onClick={() => void flip()}
            title={`${full ? "Thoát toàn màn hình" : "Toàn màn hình"} (F11)`} aria-keyshortcuts="F11">
            {full ? "Thoát toàn màn hình" : "Toàn màn hình"}
          </Button>
        </div>
      </header>

      <div className="live-body">
        <ScrollArea className="live-agents-scroll">
          <aside className="live-agents" aria-label="Agent đang chạy">
            <div className="live-h">Agent đang chạy</div>
            {running.map((s) => <AgentCard key={s.id} s={s} now={now} avatar={big ? 32 : 24} />)}
            {sessions && !running.length && <div className="empty">Không có agent nào đang chạy.</div>}
          </aside>
        </ScrollArea>
        <ScrollArea className="live-feed" aria-label="Thao tác mới nhất" aria-live="polite">
          <div className="live-h">Thao tác mới nhất</div>
          {(events ?? []).map((e) => (
            <div key={e.id} className={"live-row" + (fresh.has(e.id) ? " flash" : "")}>
              <span className="mono live-time" title={ago(e.ts)}>{hhmm(e.ts)}</span>
              <AgentChip agent={e.agent} size={big ? 28 : 18} />
              <div className="live-main">
                <div className="live-title ell" title={e.title}>{e.title}</div>
                <div className="muted ell live-sub">
                  {e.agent} · {e.project_name}
                  {e.detail ? ` · ${e.detail}` : ""}
                </div>
              </div>
              <KindChip kind={e.kind} />
              <span className="live-files ell"><FileList files={e.files} /></span>
              <span className="live-diff"><DiffCount files={e.files} /></span>
            </div>
          ))}
          {events && !events.length && <div className="empty">Chưa có thao tác nào.</div>}
        </ScrollArea>
      </div>
    </section>
  );
}

function Kpi({ label, value, tone }: { label: string; value: number | undefined; tone?: "ok" | "warn" }) {
  return (
    <div className={"live-kpi" + (tone ? ` ${tone}` : "")}>
      <span className="v">{value ?? "–"}</span>
      <span className="k">{label}</span>
    </div>
  );
}

function AgentCard({ s, now, avatar }: { s: DaySession; now: number; avatar: number }) {
  const idle = Math.max(0, now - Date.parse(s.last_activity_at));
  const waiting = idle >= WAITING_MS;
  const last = s.events[0];
  return (
    <article className={"live-card" + (waiting ? " waiting" : "")}>
      <header className="live-card-head">
        <span className="live-avatar">
          <AgentChip agent={s.agent} size={avatar + 10} />
          <span className="live-presence" aria-hidden="true" />
        </span>
        <div className="live-card-who">
          <b className="ell">{s.agent}</b>
          <span className="muted ell">{s.project_name}</span>
        </div>
        {waiting ? (
          <span className="live-pill warn" title="Agent im lặng một lúc: có thể đang chờ bạn trả lời">
            Im lặng {Math.floor(idle / MIN)} phút
          </span>
        ) : (
          <span className="live-pill ok"><LiveDot /> Đang làm</span>
        )}
      </header>
      {s.goal && <div className="live-goal" title={s.goal}>{s.goal}</div>}
      {last && (
        <div className="live-last">
          <KindChip kind={last.kind} />
          <span className="ell" style={{ flex: 1 }} title={last.title}>{last.title}</span>
          <span className="muted" style={{ whiteSpace: "nowrap" }}>{ago(last.ts)}</span>
        </div>
      )}
      <footer className="muted live-meta">
        <span><ClockRegular /> {hhmm(s.started_at)} · {duration(s.started_at, null)}</span>
        <span><PulseRegular /> {s.event_count} thao tác</span>
      </footer>
    </article>
  );
}
