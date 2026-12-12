// Tab "Theo ngày" (SPEC §5.3): heatmap số thao tác theo ngày + swimlane các agent trong ngày đang chọn.
// Dùng ở "Tất cả dự án" (projectId = null) và trong từng dự án.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button, Tooltip } from "@fluentui/react-components";
import { ChevronLeftRegular, ChevronRightRegular } from "@fluentui/react-icons";
import { api } from "../../api";
import { useData } from "../../context";
import { KINDS, agentColor, dayLabel, duration, hhmm, localDay, shortHash } from "../../format";
import type { DaySession, EventRow } from "../../types";
import { AgentChip, LiveDot } from "../../components/bits";
import type { SelectFn, Selection } from "./shared";

const HOUR = 3_600_000;
const startOfDay = (t: Date | number) => {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d;
};
/** Cộng ngày theo lịch (đúng cả khi đổi giờ mùa hè). */
const addDays = (d: Date, n: number) => {
  const r = new Date(d);
  r.setDate(r.getDate() + n);
  return r;
};

export function DayView({ projectId, sel, setSel }: { projectId: number | null; sel: Selection; setSel: SelectFn }) {
  const [day, setDay] = useState(() => startOfDay(Date.now()));
  return (
    <div className="dayview">
      <Heatmap projectId={projectId} day={day} onPick={setDay} />
      <Swimlane projectId={projectId} day={day} setDay={setDay} sel={sel} setSel={setSel} />
    </div>
  );
}

// ---------------- Heatmap ----------------

const MAX_WEEKS = 53;
const CELL = 11;
const GAP = 3;
const WEEKDAYS = ["T2", "", "T4", "", "T6", "", ""];

function Heatmap({ projectId, day, onPick }: { projectId: number | null; day: Date; onPick: (d: Date) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [weeks, setWeeks] = useState(MAX_WEEKS);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const fit = (w: number) => setWeeks(Math.max(8, Math.min(MAX_WEEKS, Math.floor((w - 28) / (CELL + GAP)))));
    fit(el.clientWidth);
    const ro = new ResizeObserver(([e]) => fit(e.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const today = startOfDay(Date.now());
  const monday = addDays(today, -((today.getDay() + 6) % 7));
  // Luôn tải đủ 53 tuần; khung hẹp thì chỉ vẽ các tuần gần nhất.
  const loadFrom = addDays(monday, -(MAX_WEEKS - 1) * 7);
  const { data } = useData(() => api.activityDays(loadFrom.toISOString(), projectId), [loadFrom.getTime(), projectId]);
  const counts = useMemo(() => new Map((data ?? []).map((d) => [d.day, d.count])), [data]);
  const start = addDays(monday, -(weeks - 1) * 7);

  // Mức màu theo tứ phân vị của các ngày có thao tác, để vài ngày rất bận không làm nhạt cả bảng.
  const levels = useMemo(() => {
    const values = [...counts.values()].filter((n) => n > 0).sort((a, b) => a - b);
    const q = (p: number) => values[Math.min(values.length - 1, Math.floor(p * values.length))] ?? 0;
    return [q(0.25), q(0.5), q(0.75)];
  }, [counts]);
  const level = (n: number) => (n <= 0 ? 0 : n <= levels[0] ? 1 : n <= levels[1] ? 2 : n <= levels[2] ? 3 : 4);

  const selected = localDay(day);
  let total = 0;
  const months: { col: number; label: string }[] = [];
  const cells = [];
  for (let w = 0; w < weeks; w++) {
    const first = addDays(start, w * 7);
    if (w === 0 || first.getMonth() !== addDays(first, -7).getMonth()) {
      // Tháng lẻ ở đầu bảng chỉ có 1–2 cột thì nhường chỗ cho nhãn tháng kế tiếp.
      if (months.length && w - months[months.length - 1].col < 3) months.pop();
      months.push({ col: w, label: `Th${first.getMonth() + 1}` });
    }
    for (let d = 0; d < 7; d++) {
      const date = addDays(first, d);
      const key = localDay(date);
      const n = counts.get(key) ?? 0;
      const future = date > today;
      if (!future) total += n;
      cells.push(
        <div
          key={key}
          className={"heat-cell" + (key === selected ? " on" : "")}
          data-level={future ? undefined : level(n)}
          style={{ gridColumn: w + 1, gridRow: d + 1, visibility: future ? "hidden" : undefined }}
          title={`${dayLabel(date.toISOString())}: ${n ? `${n} thao tác` : "không có thao tác"}`}
          onClick={() => onPick(date)}
        />,
      );
    }
  }

  return (
    <section className="heat" ref={box} aria-label="Số thao tác theo ngày">
      <div className="heat-months" style={{ width: weeks * (CELL + GAP) }}>
        {months.map((m) => (
          <span key={m.col} style={{ left: m.col * (CELL + GAP) }}>{m.label}</span>
        ))}
      </div>
      <div className="heat-body">
        <div className="heat-wd" aria-hidden="true">
          {WEEKDAYS.map((label, i) => <span key={i}>{label}</span>)}
        </div>
        <div className="heat-grid" style={{ gridTemplateColumns: `repeat(${weeks}, ${CELL}px)` }}>{cells}</div>
      </div>
      <div className="heat-foot">
        <span className="muted">
          {total.toLocaleString("vi-VN")} thao tác trong {weeks} tuần qua · bấm một ô để xem ngày đó
        </span>
        <span className="row heat-legend" style={{ gap: 3 }} aria-hidden="true">
          <span className="muted">Ít</span>
          {[0, 1, 2, 3, 4].map((l) => <span key={l} className="heat-cell" data-level={l} />)}
          <span className="muted">Nhiều</span>
        </span>
      </div>
    </section>
  );
}

// ---------------- Swimlane ----------------

const ROW = 30;

interface Bar {
  s: DaySession;
  start: number;
  end: number;
  row: number;
}

function Swimlane({ projectId, day, setDay, sel, setSel }: {
  projectId: number | null;
  day: Date;
  setDay: (d: Date) => void;
  sel: Selection;
  setSel: SelectFn;
}) {
  const from = day.getTime();
  const to = addDays(day, 1).getTime();
  const { data } = useData(
    () => api.daySessions(new Date(from).toISOString(), new Date(to).toISOString(), projectId),
    [from, projectId],
  );
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(t);
  }, []);
  useEffect(() => setNow(Date.now()), [data]);

  // Selection mang dữ liệu phiên cũ (sau khi gắn commit…): thay bằng bản vừa tải.
  useEffect(() => {
    if (sel?.type !== "session" || !sel.row || !data) return;
    const fresh = data.find((s) => s.id === sel.id);
    if (fresh && fresh !== sel.row) setSel({ type: "session", id: fresh.id, row: fresh });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const isToday = from === startOfDay(now).getTime();
  const { lanes, lo, hi, eventCount } = useMemo(() => {
    const byAgent = new Map<string, Bar[]>();
    let lo = Infinity;
    let hi = -Infinity;
    let eventCount = 0;
    for (const s of data ?? []) {
      const end = s.ended_at ? Date.parse(s.ended_at) : s.running ? now : Date.parse(s.last_activity_at);
      const start = Math.max(from, Date.parse(s.started_at));
      const stop = Math.min(to, Math.max(end, start));
      if (stop < from) continue;
      lo = Math.min(lo, start);
      hi = Math.max(hi, stop);
      eventCount += s.events.filter((e) => {
        const t = Date.parse(e.ts);
        return t >= from && t < to;
      }).length;
      const list = byAgent.get(s.agent) ?? [];
      list.push({ s, start, end: stop, row: 0 });
      byAgent.set(s.agent, list);
    }
    // Phiên chồng giờ của cùng agent (song song ở hai dự án) xếp xuống hàng dưới.
    const lanes = [...byAgent].map(([agent, bars]) => {
      const rowEnds: number[] = [];
      for (const b of bars) {
        let r = rowEnds.findIndex((e) => e <= b.start);
        if (r < 0) r = rowEnds.push(0) - 1;
        b.row = r;
        rowEnds[r] = b.end;
      }
      const minutes = bars.reduce((m, b) => m + (b.end - b.start) / 60_000, 0);
      return { agent, bars, rows: Math.max(1, rowEnds.length), minutes, first: bars[0].start };
    }).sort((a, b) => a.first - b.first);
    if (!lanes.length) return { lanes, lo: from + 8 * HOUR, hi: from + 18 * HOUR, eventCount };
    // Trục giờ ôm vừa hoạt động trong ngày, tối thiểu 6 giờ.
    let a = Math.floor((lo - from) / HOUR);
    let b = Math.ceil((hi - from) / HOUR);
    while (b - a < 6) {
      if (a > 0) a--;
      if (b - a < 6 && b < 24) b++;
    }
    return { lanes, lo: from + a * HOUR, hi: from + b * HOUR, eventCount };
  }, [data, from, to, now]);

  const span = hi - lo;
  const pct = (t: number) => ((t - lo) / span) * 100;
  const hours = Math.round(span / HOUR);
  const step = hours > 12 ? 2 : 1;
  const ticks = Array.from({ length: Math.floor(hours / step) + 1 }, (_, i) => lo + i * step * HOUR);
  const sessionCount = lanes.reduce((n, l) => n + l.bars.length, 0);

  const pickSession = (s: DaySession, reveal = false) => setSel({ type: "session", id: s.id, row: s }, { reveal });
  const pickEvent = (e: EventRow, reveal = false) => setSel({ type: "event", id: e.id, row: e }, { reveal });

  return (
    <section className="swim" aria-label="Swimlane agent theo ngày">
      <div className="swim-head">
        <Tooltip content="Ngày trước" relationship="label">
          <Button size="small" appearance="subtle" icon={<ChevronLeftRegular />} onClick={() => setDay(addDays(day, -1))} />
        </Tooltip>
        <b className="swim-day">{dayLabel(day.toISOString())}</b>
        <Tooltip content="Ngày sau" relationship="label">
          <Button size="small" appearance="subtle" icon={<ChevronRightRegular />} disabled={isToday}
            onClick={() => setDay(addDays(day, 1))} />
        </Tooltip>
        {!isToday && <Button size="small" appearance="subtle" onClick={() => setDay(startOfDay(Date.now()))}>Hôm nay</Button>}
        <span className="muted swim-sum">
          {lanes.length} agent · {sessionCount} phiên · {eventCount} thao tác
        </span>
        <span className="muted swim-hint">{projectId === null ? "Màu theo dự án" : "Màu theo agent"} · vạch = thao tác</span>
      </div>

      {data && !lanes.length && <div className="empty">Không có phiên nào trong ngày này.</div>}
      {lanes.length > 0 && (
        <div className="swim-grid">
          <div className="swim-label swim-axis-label" />
          <div className="swim-axis">
            {ticks.map((t) => (
              <span key={t} className="mono" style={{ left: `${pct(t)}%` }}>{hhmm(new Date(t).toISOString())}</span>
            ))}
          </div>
          {lanes.map((lane) => (
            <Lane key={lane.agent} lane={lane} pct={pct} ticks={ticks} nowPct={isToday && now >= lo && now <= hi ? pct(now) : null}
              projectMode={projectId !== null} sel={sel} pickSession={pickSession} pickEvent={pickEvent} />
          ))}
        </div>
      )}
    </section>
  );
}

function Lane({ lane, pct, ticks, nowPct, projectMode, sel, pickSession, pickEvent }: {
  lane: { agent: string; bars: Bar[]; rows: number; minutes: number };
  pct: (t: number) => number;
  ticks: number[];
  nowPct: number | null;
  projectMode: boolean;
  sel: Selection;
  pickSession: (s: DaySession, reveal?: boolean) => void;
  pickEvent: (e: EventRow, reveal?: boolean) => void;
}) {
  const minutes = Math.round(lane.minutes);
  return (
    <>
      <div className="swim-label" style={{ height: lane.rows * ROW + 8 }}>
        <AgentChip agent={lane.agent} size={20} />
        <span className="ell" style={{ flex: 1 }}>
          <b style={{ fontWeight: 600 }}>{lane.agent}</b>
          <span className="muted swim-label-sub">
            {lane.bars.length} phiên · {minutes >= 60 ? `${Math.floor(minutes / 60)} giờ ${minutes % 60} phút` : `${minutes} phút`}
          </span>
        </span>
      </div>
      <div className="swim-track" style={{ height: lane.rows * ROW + 8 }}>
        {ticks.map((t) => <i key={t} className="swim-hour" style={{ left: `${pct(t)}%` }} />)}
        {nowPct !== null && <i className="swim-now" style={{ left: `${nowPct}%` }} title="Bây giờ" />}
        {lane.bars.map(({ s, start, end, row }) => {
          const color = agentColor(projectMode ? s.agent : s.project_name);
          const on = sel?.type === "session" && sel.id === s.id;
          const width = Math.max(end - start, 1);
          const label = projectMode ? (s.goal ?? `Phiên #${s.id}`) : s.project_name;
          return (
            <div
              key={s.id}
              role="button"
              tabIndex={0}
              aria-pressed={on}
              aria-label={`Phiên #${s.id} ${s.agent} · ${s.project_name}, ${hhmm(new Date(start).toISOString())} đến ${s.running ? "nay" : hhmm(new Date(end).toISOString())}`}
              className={"swim-bar" + (on ? " on" : "") + (s.running ? " running" : "")}
              style={{ left: `${pct(start)}%`, width: `${pct(end) - pct(start)}%`, top: 4 + row * ROW, ["--c" as string]: color }}
              title={[
                `Phiên #${s.id} · ${s.agent} · ${s.project_name}`,
                `${hhmm(s.started_at)} → ${s.running ? "đang chạy" : hhmm(s.ended_at ?? s.last_activity_at)} (${duration(s.started_at, s.ended_at ?? s.last_activity_at)})`,
                s.goal ? `Mục tiêu: ${s.goal}` : "",
                `${s.event_count} thao tác${s.commit_hash ? "" : s.later_commit ? ` · commit sau ${shortHash(s.later_commit)}` : s.file_count ? " · chưa commit" : ""}`,
              ].filter(Boolean).join("\n")}
              onClick={() => pickSession(s)}
              onDoubleClick={() => pickSession(s, true)}
              onKeyDown={(k) => {
                if (k.key === "Enter" || k.key === " ") {
                  k.preventDefault();
                  pickSession(s, true);
                }
              }}
            >
              <span className="swim-bar-label">{label}</span>
              {s.running && <LiveDot title="Đang chạy" />}
              {s.events.map((e) => {
                const t = Date.parse(e.ts);
                if (t < start || t > end) return null;
                const evOn = sel?.type === "event" && sel.id === e.id;
                return (
                  <i
                    key={e.id}
                    className={"swim-tick" + (evOn ? " on" : "")}
                    style={{ left: `${((t - start) / width) * 100}%`, ["--k" as string]: KINDS[e.kind].dot }}
                    title={`${hhmm(e.ts)} · ${KINDS[e.kind].label} · ${e.title}`}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      pickEvent(e);
                    }}
                    onDoubleClick={(ev) => {
                      ev.stopPropagation();
                      pickEvent(e, true);
                    }}
                  />
                );
              })}
            </div>
          );
        })}
      </div>
    </>
  );
}
