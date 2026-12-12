# Agent Timeline — Spec & kế hoạch (v0.1)

> Ứng dụng desktop Tauri để **giám sát, theo dõi và trích lục** trình tự thao tác mà các AI agent
> (Claude Code, Cursor, DeepSeek, Kiro, Windsurf…) thực hiện trên các dự án của bạn.
> Giao diện bám theo artifact *“Agent Timeline — bố cục desktop”* (claude.ai/artifact/DsuztWZuSkccACxbR6XLei).
> Thư mục dự án: `D:\Workspace\Tauri\agent-timeline`

---

## 1. Mục tiêu

| # | Mục tiêu | Đo bằng |
|---|---|---|
| G1 | Mọi thao tác có ý nghĩa của agent (sửa file, chạy lệnh, test, commit) được ghi lại **tự động**, kể cả khi agent không hợp tác | Hook PostToolUse của Claude Code ghi 100% Edit/Write/MultiEdit/Bash |
| G2 | Xem theo trình tự: dự án → phiên → thao tác, theo ngày | Tab "Timeline agent" |
| G3 | Biết ngay trạng thái: agent nào đang chạy, file nào chưa commit, dự án nào trễ hạn | Thanh KPI + thanh trạng thái |
| G4 | Trích lục lại: tìm, lọc, xuất báo cáo theo dự án / phiên / khoảng ngày | Tìm kiếm toàn văn + xuất MD/CSV/JSON |
| G5 | Dữ liệu chỉ nằm trên máy, API chỉ nghe `127.0.0.1`, có token | — |

Ngoài phạm vi v0.1: đồng bộ nhiều máy, đa người dùng, điều khiển agent từ app.

---

## 2. Kiến trúc

```
 ┌──────────────┐  stdio MCP   ┌────────────────────┐  HTTP + Bearer  ┌─────────────────────────────┐
 │ Agent        │─────────────▶│ agent-timeline-mcp │────────────────▶│ Tauri app (Rust)            │
 │ (Claude Code,│              │ .mjs (Node, 0 dep) │  127.0.0.1:PORT │  ├─ axum server /api/*      │
 │  Cursor, …)  │  hook (stdin)│  modes: mcp|hook|  │                 │  ├─ ingest (gom phiên,      │
 │              │─────────────▶│         check      │                 │  │   nhận dự án)            │
 └──────────────┘              └────────────────────┘                 │  ├─ SQLite (rusqlite)       │
                                                                      │  └─ emit "timeline:changed" │
                                                                      └──────────────┬──────────────┘
                                                                         invoke / listen
                                                                      ┌──────────────▼──────────────┐
                                                                      │ WebView: React 19 + Fluent  │
                                                                      │ UI v9 (giao diện artifact)  │
                                                                      └─────────────────────────────┘
```

### 2.1 Stack

| Lớp | Lựa chọn | Ghi chú |
|---|---|---|
| Shell | Tauri 2, Rust edition 2024 | Giống `dynamic-island-tauri` |
| Frontend | React 19 + TypeScript + Vite | |
| UI kit | `@fluentui/react-components` v9 + `@fluentui/react-icons` | Artifact dùng Fluent v9 (Button, Tab, Menu, Dialog, Combobox, Switch, Checkbox, Toast, Tooltip) |
| DB | `rusqlite` (feature `bundled`, có FTS5) | File `%APPDATA%\agent-timeline\timeline.db` |
| Ingest server | `axum` trên runtime tokio của Tauri | Chỉ bind `127.0.0.1` |
| MCP bridge | 1 file `agent-timeline-mcp.mjs`, **không phụ thuộc gói ngoài** | App chép ra `%APPDATA%\agent-timeline\` mỗi lần khởi động |
| Hiệu ứng cửa sổ | Mica (Win 11) qua `windowEffects`; Win 10 dùng nền gradient (“fake-mica”) | Lệnh `is_mica` |
| Package manager | npm | Giống dự án bên cạnh |

### 2.2 Chế độ chạy kép (giữ như artifact)

`api.ts` kiểm tra `"__TAURI_INTERNALS__" in window`:
- **Trong Tauri**: `invoke(cmd, args)`, lắng nghe event `timeline:changed`.
- **Trong trình duyệt** (`npm run dev`): dùng bảng mock trong `mock.ts`, có agent giả lập gửi thao tác mỗi 9 giây. Nhờ vậy làm UI không cần build Rust.

---

## 3. Mô hình dữ liệu

### 3.1 SQLite schema

```sql
CREATE TABLE projects (
  id            INTEGER PRIMARY KEY,
  slug          TEXT NOT NULL UNIQUE,        -- "mã MCP", dùng cho ATL_PROJECT
  name          TEXT NOT NULL,
  path          TEXT,                         -- thư mục mã nguồn (chuẩn hoá, lowercase trên Windows)
  description   TEXT,
  deadline      TEXT,                         -- YYYY-MM-DD
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','done')),
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE TABLE sessions (
  id                INTEGER PRIMARY KEY,
  project_id        INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  agent             TEXT NOT NULL,            -- "Claude Code", "Cursor", "DeepSeek v4.1 flash"…
  model             TEXT,
  branch            TEXT,
  goal              TEXT,
  summary           TEXT,
  external_id       TEXT,                     -- session_id của Claude Code hook, để gom đúng phiên
  started_at        TEXT NOT NULL,
  last_activity_at  TEXT NOT NULL,
  ended_at          TEXT,
  commit_hash       TEXT
);
CREATE INDEX ix_sessions_project ON sessions(project_id, started_at DESC);
CREATE UNIQUE INDEX ux_sessions_ext ON sessions(agent, external_id) WHERE external_id IS NOT NULL;

CREATE TABLE events (
  id          INTEGER PRIMARY KEY,
  session_id  INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  project_id  INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  ts          TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('feature','fix','refactor','test','command','edit','note')),
  title       TEXT NOT NULL,
  detail      TEXT,
  source      TEXT NOT NULL DEFAULT 'mcp' CHECK (source IN ('mcp','hook','manual'))
);
CREATE INDEX ix_events_ts ON events(ts DESC);
CREATE INDEX ix_events_project ON events(project_id, ts DESC);

CREATE TABLE event_files (
  id        INTEGER PRIMARY KEY,
  event_id  INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  path      TEXT NOT NULL,                   -- tương đối so với project.path nếu được
  added     INTEGER NOT NULL DEFAULT 0,
  removed   INTEGER NOT NULL DEFAULT 0,
  diff      TEXT                             -- chỉ lưu khi settings.store_diff = 1
);
CREATE INDEX ix_files_path ON event_files(path);

CREATE TABLE milestones (
  id          INTEGER PRIMARY KEY,
  project_id  INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  due_date    TEXT,
  done        INTEGER NOT NULL DEFAULT 0,
  done_at     TEXT,
  sort        INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- keys: port, token, store_diff, idle_minutes

-- Trích lục (bổ sung ngoài artifact)
CREATE VIRTUAL TABLE events_fts USING fts5(title, detail, files, content='', tokenize='unicode61 remove_diacritics 2');
```

Migration bằng `PRAGMA user_version`. Bật `journal_mode=WAL`, `foreign_keys=ON`.

### 3.2 Trường suy diễn (tính khi đọc, không lưu)

| Trường | Cách tính |
|---|---|
| `project.progress` | số mốc xong / tổng số mốc (0 nếu chưa có mốc; 1 nếu `status = done`) |
| `project.current_milestone` | mốc chưa xong có `due_date` sớm nhất, không có thì mốc chưa xong đầu tiên |
| `project.running` | có phiên `ended_at IS NULL` và `last_activity_at` trong `idle_minutes` |
| `project.uncommitted_files` | số path khác nhau trong `event_files` thuộc các phiên `commit_hash IS NULL` |
| `project.agents` | agent khác nhau, sắp theo lần hoạt động gần nhất |
| `project.last_event` | `{title, ts}` của thao tác mới nhất |
| Trạng thái hiển thị (`T4`) | paused → xám `#8A8886`; done → xanh lá `#107C10`; running → `#13A10E` + chấm nhấp nháy; trễ hạn → `#C42B1C`; ≤ 5 ngày tới hạn → cam `#CA5010`; còn lại → xanh `#0F6CBD` |
| `session.kinds` | `{kind: count}` |
| `session.event_count`, `file_count` | đếm |
| `agent.online` | `last_seen` trong 5 phút gần nhất |

### 3.3 Loại thao tác (kind)

| kind | Nhãn | Màu chấm | Badge Fluent |
|---|---|---|---|
| feature | Tính năng | `#0F6CBD` | brand |
| fix | Sửa lỗi | `#BC4B09` | warning |
| refactor | Refactor | `#8764B8` | important |
| test | Test | `#107C10` | success |
| command | Lệnh | `#616161` | informative |
| edit | Sửa file | `#8A8886` | subtle |
| note | Ghi chú | `#A0A0A0` | subtle |

Màu avatar agent: băm tên agent vào bảng `#0F6CBD #8764B8 #C239B3 #0B6A0B #CA5010 #038387 #4F6BED #986F0B`. Chữ viết tắt lấy 2 chữ hoa (vd `CC`, `DS`).

---

## 4. Ghi nhận dữ liệu (ingest)

### 4.1 HTTP API (Rust, axum)

Mọi request cần header `Authorization: Bearer <token>`; sai token → 401. Chỉ bind `127.0.0.1:<port>` (mặc định **47821**, đổi được trong settings; không mở được cổng thì thanh trạng thái hiện đỏ “Không mở được cổng …”).

| Method | Path | Body chính | Trả về |
|---|---|---|---|
| GET | `/api/health` | — | `{ok, version}` (dùng cho `check`) |
| POST | `/api/sessions/start` | `{project?, cwd?, agent, model?, branch?, goal?, external_id?}` | `{session_id, project_slug}` |
| POST | `/api/events` | `{session_id? \| external_id?, project?, cwd?, agent, kind, title, detail?, files?:[{path,added,removed,diff?}], source}` | `{event_id, session_id}` |
| POST | `/api/sessions/end` | `{session_id \| external_id, summary?, commit_hash?}` | `{ok}` |
| POST | `/api/milestones` | `{project, title, due_date?, done?}` | `{milestone_id}` |
| GET | `/api/timeline?project=&limit=` | — | các phiên gần nhất kèm thao tác (rút gọn) |

Sau mỗi lần ghi thành công: `app.emit("timeline:changed", {project_id})`.

Chi tiết đã chốt khi làm (P3):
- Ngoài token: header `Host` phải là loopback (chặn DNS rebinding); request có header `Origin` (từ trình duyệt) bị trả 403.
- Lỗi luôn là JSON `{ok:false, error}`: 400 dữ liệu sai, 401 token, 403 chặn, 404 không thấy; body tối đa 4 MB.
- `/api/milestones` cập nhật mốc trùng tên (không phân biệt hoa thường) thay vì tạo mốc mới, để agent gọi lại với `done:true`.
- `/api/timeline` nhận `?project=` hoặc `?cwd=`; `limit` mặc định 5, tối đa 50; thao tác xếp cũ → mới, chỉ kèm đường dẫn file.
- Đổi cổng: mở cổng mới trước, được rồi mới đóng cổng cũ, nên đổi hỏng không làm mất máy chủ đang chạy.
- Mỗi phút app tự đóng phiên im lặng quá `idle_minutes` và báo giao diện; giao diện gộp các thông báo trong 150 ms thành một lần tải lại.

### 4.2 Quy tắc nhận dự án

1. Có `project` (slug) → dùng dự án đó.
2. Không có → so `cwd` với `projects.path` (khớp tiền tố dài nhất, không phân biệt hoa thường trên Windows).
3. Vẫn không có → **tự tạo** dự án: `name` = tên thư mục, `slug` = kebab-case duy nhất, `path` = cwd.

### 4.3 Quy tắc gom phiên (agent quên `start_session` vẫn được gom)

- Có `session_id` → dùng.
- Có `external_id` (session_id của Claude Code) → tìm `(agent, external_id)`, chưa có thì tạo.
- Không có gì → lấy phiên mở gần nhất của `(project, agent)` nếu `last_activity_at` cách hiện tại < `idle_minutes` (mặc định 20); nếu không thì tự đóng phiên cũ (`ended_at = last_activity_at`) và mở phiên mới.
- Mỗi thao tác cập nhật `last_activity_at`.
- *(P4)* MCP và hook của cùng một agent trên cùng dự án ghi vào **một** phiên: thao tác hook (có `external_id`) nhận phiên đang mở do MCP tạo (không có `external_id`) và gắn mã vào đó; `start_session` từ MCP chuyển `external_id` của phiên cũ sang phiên mới. Hai cửa sổ cùng agent (khác `external_id`) vẫn tách phiên. `start_session` theo `external_id` đã có không ghi đè mục tiêu sẵn có.
- Phiên mang `external_id` đã đóng hoặc đã im lặng quá `idle_minutes`, trong khi cùng agent đang có phiên MCP chạy trên dự án (không có `external_id`) → thao tác hook vào phiên MCP đó, và `external_id` chuyển sang phiên này. Phiên cũ đóng lại và giữ nguyên các thao tác đã có. Trường hợp này gặp ở Codex: hook diff mang mã hội thoại, còn MCP mở mỗi việc một phiên không mang mã. Không có phiên MCP nào đang chạy thì vẫn mở lại phiên cũ như trước.

### 4.4 MCP bridge `agent-timeline-mcp.mjs`

Một file Node ≥ 18, tự viết JSON-RPC MCP qua stdio (không dùng SDK, để chép ra một file là chạy được). Đọc env: `ATL_URL`, `ATL_TOKEN`, `ATL_PROJECT`, `ATL_AGENT`.

**Chế độ** (tham số đầu):
- *(không có)* → MCP server stdio.
- `hook` → đọc JSON PostToolUse của Claude Code từ stdin, chuyển thành thao tác:
  - `Edit` / `MultiEdit` → kind `edit`, title “Sửa {file}”, số dòng +/− tính từ `old_string`/`new_string`.
  - `Write` → kind `edit`, title “Ghi {file}”, added = số dòng nội dung.
  - `Bash` → kind `command` (hoặc `test` nếu lệnh khớp `test|vitest|jest|pytest|cargo test`), title = mô tả hoặc 80 ký tự đầu của lệnh, detail = lệnh.
  - `external_id` = `session_id` của hook, `cwd` = `cwd` của hook.
  - Luôn thoát 0 và không in gì ra stdout, để **không bao giờ làm hỏng agent**; lỗi chỉ ghi vào `%APPDATA%\agent-timeline\hook.log`.
- `check` → gọi `/api/health`, in “OK” hoặc lỗi kèm gợi ý.

**MCP tools** (khớp bảng trong màn Kết nối MCP):

| Tool | Khi nào gọi | Tham số |
|---|---|---|
| `start_session` | Bắt đầu nhiệm vụ | `goal`, `model?`, `branch?` |
| `log_event` | Sau mỗi thay đổi, lệnh, lần chạy test | `kind`, `title`, `detail?`, `files?[{path,added,removed}]` |
| `end_session` | Xong nhiệm vụ | `summary`, `commit_hash?` |
| `add_milestone` | Đặt / hoàn thành mốc | `title`, `due_date?`, `done?` |
| `get_timeline` | Agent xem lần trước đã làm gì | `limit?` (chỉ đọc) |

Bridge giữ `session_id` hiện tại trong bộ nhớ tiến trình. Nếu app chưa chạy thì tool trả lời “Agent Timeline chưa chạy” (không ném lỗi).

Chi tiết đã chốt khi làm (P4):
- App ghi `bridge.json` (`{url, token}`) cạnh script, mỗi lần khởi động và mỗi khi đổi cổng/token. Script đọc biến môi trường trước, không có thì đọc file này (đọc lại mỗi request) → cấu hình agent trên cùng máy không cần `ATL_URL`/`ATL_TOKEN`, tạo token mới không làm hỏng agent.
- Hook xử lý thêm `UserPromptSubmit` (mở/nối phiên theo `session_id`, mục tiêu = dòng đầu prompt, tự đọc nhánh git) và `SessionEnd` (đóng phiên).
- MCP không có `ATL_PROJECT` mà thư mục làm việc là home / gốc ổ đĩa / thư mục hệ thống → báo lỗi yêu cầu đặt `ATL_PROJECT`, không tự tạo dự án rác.
- Test: `npm run test:mcp` (node:test, máy chủ giả).

---

## 5. Giao diện (bám artifact)

### 5.1 Khung cửa sổ

- `decorations: false`, `transparent: true`, Mica trên Win 11. Kích thước mặc định 1440×900, tối thiểu 1024×640.
- **Thanh tiêu đề** 32px, có `data-tauri-drag-region`: logo 16px + “Agent Timeline — {ngữ cảnh}”, ba nút caption 46×32 (nút đóng hover `#C42B1C`).
- **Rail** trái 48px: *Dự án & timeline* (icon Board), *Kết nối MCP* (PlugConnected), khoảng trống, *Cài đặt* (Settings) ở đáy. Nút đang chọn có vạch accent 3px bên trái và icon dạng Filled.
- **Thanh trạng thái** 26px: chấm xanh/đỏ “API 127.0.0.1:{port}” · “{n} phiên đang chạy” (chấm nhấp nháy) · “{n} thao tác hôm nay” · “{n} file chưa commit” (màu cảnh báo) · đường dẫn DB · `v0.1.0`.
- Font `"Segoe UI Variable Text", "Segoe UI"` 13px; mono `Cascadia Mono, Consolas` 12px. Chặn menu chuột phải trừ ô nhập. Tắt chọn chữ, trừ `.seltext`.
- **F5** = làm mới. Chủ đề: Theo hệ thống / Sáng / Tối, lưu ở `localStorage["atl.theme"]`.
- `prefers-reduced-motion` thì tắt animation.

### 5.2 Design tokens (CSS variables, lấy từ artifact)

| Token | Sáng | Tối |
|---|---|---|
| `--mica` | `#f3f3f3` | `#202020` |
| `--pane` | `#ffffff80` | `#ffffff06` |
| `--pane-solid` | `#fbfbfb` | `#272727` |
| `--head` | `#f6f6f6` | `#2b2b2b` |
| `--line` | `#00000016` | `#ffffff16` |
| `--hover` | `#0000000a` | `#ffffff0d` |
| `--sel` | `#0f6cbd1a` | `#60cdff21` |
| `--accent` | `#0f6cbd` | `#60cdff` |
| `--text-2` | `#5f5f5f` | `#a8a8a8` |
| `--warn` | `#bc4b09` | `#f7a26a` |
| `--code-bg` | `#1e1e1e` | `#141414` |

Kích thước: toolbar 40px, pane header 34px, tab bar 36px, dòng bảng 30px, tiêu đề bảng 28px (sticky), dòng ngày 26px, dòng nhóm phiên 32px. **Toàn bộ CSS của artifact được chép nguyên vào `src/styles.css`** để giữ đúng giao diện.

### 5.3 Màn “Dự án & timeline”

**Toolbar:** Dự án mới · Thêm mốc · | · Tạm dừng/Tiếp tục · Hoàn thành · Xoá · | · Làm mới (F5) · ⟶ ô tìm “Tìm dự án, thư mục…” (260px).

**Cột 1 — Danh sách dự án (272px):** tiêu đề “Dự án {n}” + menu lọc (Tất cả / Agent đang chạy / Đang làm / Tạm dừng / Hoàn thành). Mục đầu là “Tất cả dự án”. Mỗi dự án có 3 dòng:
1. chấm trạng thái (chấm nhấp nháy nếu agent đang chạy) · tên · hạn `dd/mm` (đỏ nếu trễ, cam nếu sắp tới hạn)
2. thao tác cuối · “x phút trước”
3. thanh tiến độ 3px · `%` · `●n` file chưa commit · tối đa 3 avatar agent

**Cột 2a — khi chọn “Tất cả dự án”:**
- Dải KPI: Dự án · Thao tác hôm nay · Phiên hôm nay · Đang chạy · File chưa commit (màu cảnh báo khi > 0). Vùng giữa ≤ 780px thì ẩn các ô `.opt`; dải luôn một hàng (xem §9, bố cục cửa sổ hẹp).
- Tab **Hoạt động**: bảng Giờ | Agent | Dự án | Loại | Nội dung | File | +/−; có dòng phân cách theo ngày (“Hôm nay · 11/12”, “Hôm qua · …”, “Thứ … · …”); dòng mới nháy nền 1,8 giây; chọn dòng theo quy tắc mở Chi tiết ở §9 (bố cục cửa sổ hẹp), nút “Mở dự án” trong Chi tiết của thao tác đưa tới dự án của nó; menu lọc theo loại.
- Tab **Theo ngày**: heatmap và swimlane (xem bên dưới), cho mọi dự án; màu thanh theo dự án.
- Tab **Timeline dự án** (Gantt): 8 cột tuần, bắt đầu từ thứ Hai của 2 tuần trước; thanh đi từ `created_at` đến `deadline` (không có hạn thì đến hôm nay); màu theo trạng thái; nhãn “{mốc hiện tại} · {hạn}”; vạch “hôm nay” màu `#CA5010`.
- Tab **Agent (n)**: Agent | Dự án | Lần cuối | Trạng thái (Đang hoạt động/Nghỉ).

**Cột 2b — khi chọn một dự án:**
- Dải KPI: tên + trạng thái + đường dẫn · slug | Tiến độ | Phiên hôm nay | Thao tác hôm nay | Tính năng / sửa lỗi | Chưa commit | Hạn (“trễ Nn”).
- Tab **Timeline agent**: theo ngày, mỗi phiên là một dòng nhóm có thể mở/đóng (nút mũi tên hoặc ←/→; nháy đúp dòng phiên chỉ mở Chi tiết): avatar, “Phiên #id”, agent, chấm đang chạy, “— mục tiêu”, `hh:mm→hh:mm · thời lượng`, “n thao tác”, “✓ hash” (7 ký tự đầu, rê chuột thấy mã đầy đủ) hoặc “chưa commit” (màu cảnh báo). Các phiên đã kết thúc, trừ phiên mới nhất, mặc định thu gọn. Dòng thao tác: Giờ | Loại | Nội dung (· detail mono) | File (tối đa 3, “+n”) | +/−.
- Tab **Theo ngày**: như ở 2a nhưng chỉ của dự án này; màu thanh theo agent.
- Tab **Mốc dự án (n)**: ô tích | Mốc (gạch ngang khi xong) | Hạn | Hoàn thành lúc | Xoá.
- Tab **File thay đổi**: file | số lần agent sửa trong 7 ngày (thanh ngang tương đối).

**Tab “Theo ngày”** (`DayView.tsx`, dùng ở cả 2a và 2b):
- **Heatmap** kiểu GitHub: mỗi ô là một ngày (giờ máy), cột là tuần bắt đầu thứ Hai, hàng T2→CN, tối đa 53 tuần (vừa bề rộng thì bớt tuần cũ). 5 mức màu theo tứ phân vị của các ngày có thao tác, để vài ngày rất bận không làm nhạt cả bảng. Nhãn tháng `Th1…Th12`; rê chuột thấy “Thứ … · dd/mm: n thao tác”; bấm một ô thì swimlane chuyển sang ngày đó. Chân: tổng thao tác trong khoảng đang hiện + chú giải Ít → Nhiều.
- **Swimlane** của ngày đang chọn: nút ‹ › đổi ngày (không đi quá hôm nay), nút “Hôm nay”, tóm tắt “n agent · n phiên · n thao tác”. Mỗi agent một làn (nhãn: avatar, tên, số phiên, tổng thời gian trong ngày); phiên chồng giờ của cùng agent xếp xuống hàng dưới trong làn. Trục giờ ôm vừa hoạt động trong ngày, tối thiểu 6 giờ, mỗi giờ một vạch (trên 12 giờ thì nhãn cách 2 giờ). Mỗi phiên là một thanh (cắt theo ngày; phiên đang chạy kéo tới hiện tại, viền phải nét đứt + chấm nhấp nháy), trong thanh có vạch màu theo loại cho từng thao tác. Hôm nay có vạch “bây giờ” màu `#CA5010`.
- Bấm thanh chọn phiên, bấm vạch chọn thao tác, theo đúng quy tắc mở Chi tiết ở §9; ở “Tất cả dự án” phiên chọn từ swimlane mang sẵn dữ liệu nên cột Chi tiết vẫn hiện được phiên (gắn commit, xuất báo cáo phiên).

**Cột 3 — Chi tiết (292px, chỉ hiện khi cửa sổ rộng ≥ 1180px):**
- Đang chọn thao tác: loại, tiêu đề, detail, Thời gian/Agent/Dự án/Phiên, danh sách file +/−.
- Đang chọn phiên (hoặc phiên của thao tác đang chọn): mục tiêu, Agent/Model/Nhánh/Thời gian/Thao tác/Commit (7 ký tự, tooltip và nút **Sao chép** cho mã đầy đủ), tóm tắt, số đếm theo loại, ô **“mã commit” + nút Gắn commit** nếu phiên chưa commit.
- Không chọn gì: Mã MCP, Thư mục, Hạn, Mốc hiện tại, mô tả; danh sách mốc `x/y`; Agent tham gia (số phiên · số giờ).

**Hộp thoại:** Dự án mới (Tên*, Thư mục mã nguồn, Hạn, Mô tả → toast “Đã tạo dự án … · mã MCP: slug”), Thêm mốc (Tên*, Ngày cần xong), Xoá dự án (nút đỏ, “Không thể hoàn tác”).

### 5.4 Màn “Kết nối MCP”

- Toolbar: Sao chép cấu hình · Sao chép token · Tạo token mới (toast nhắc cập nhật lại agent) · Làm mới.
- Nhóm **Máy chủ nhận sự kiện**: Địa chỉ `http://127.0.0.1:{port}/api` + trạng thái; Token (che `abcd••••wxyz`, nút hiện/ẩn); Script MCP (đường dẫn + nút sao chép); công tắc **Lưu nội dung diff**.
- Nhóm **Cấu hình cho agent**: combobox chọn dự án để điền `ATL_PROJECT`; 4 tab: *Claude Code* (lệnh `check`, `claude mcp add …`, khối `hooks.PostToolUse` cho `.claude/settings.json`), *Cursor* (`.cursor/mcp.json`), *DeepSeek / agent khác* (mcpServers chuẩn), *Hướng dẫn cho agent* (đoạn dán vào AGENTS.md / CLAUDE.md / .cursorrules). Khối code nền tối, chọn được chữ.
- Cột phải 360px: **Agent đã kết nối** (avatar, tên, dự án · lần cuối, chấm trạng thái) và bảng **Tool MCP**.

### 5.5 Màn “Cài đặt”

Giao diện (chủ đề màu) · Dữ liệu (Tự gom phiên: số phút; Cơ sở dữ liệu: đường dẫn) · Thông tin (phiên bản, “Dữ liệu chỉ nằm trên máy này.”).
*Bổ sung:* sửa cổng, sửa `idle_minutes`, mở thư mục dữ liệu, sao lưu DB.

### 5.6 Màn hình Live

Bảng tin thao tác chạy liên tục (`LiveView.tsx`). Trong app, màn này dùng đúng cỡ chữ của các màn khác (đồng hồ và số KPI 16px như dải KPI, dòng 13px như bảng thao tác, avatar 18px). Cửa sổ riêng phóng to để đặt trên màn hình phụ, nhìn từ xa (đồng hồ 30px, số KPI 24px, tiêu đề dòng 16px, avatar 28px). Mở bằng nút **Màn hình Live** trên rail, hoặc ở **cửa sổ riêng** (nút “Cửa sổ riêng” trên màn Live, hay mục “Màn hình Live” ở menu khay). Cửa sổ riêng có nhãn `live`, viền cửa sổ của Windows, chỉ vẽ màn Live (không rail, không thanh trạng thái); trên trình duyệt là trang `#live`.
- Đầu trang, bố cục như dải KPI: nhãn **LIVE**, đồng hồ `hh:mm` + thứ/ngày, 4 ô số: Đang làm · Im lặng ≥ 3 phút (cam) · Thao tác hôm nay · File chưa commit (cam khi > 0), nút **Toàn màn hình** (F11; Esc để thoát).
- Cột trái “Agent đang chạy”: mỗi phiên đang chạy một thẻ: avatar, agent, dự án, mục tiêu, thao tác cuối (loại · tiêu đề · “x phút trước”), “Từ hh:mm · thời lượng · n thao tác”. Viền trái xanh + “Đang làm”, hoặc cam + “Im lặng n phút” khi agent im lặng ≥ 3 phút (thường là đang chờ người dùng trả lời).
- Bên phải “Thao tác mới nhất”: 80 thao tác gần nhất, mới nhất trên cùng; mỗi dòng giờ · avatar · tiêu đề và “agent · dự án · detail” · loại · file · +/−. Dòng mới nháy nền. Tự tải lại theo `timeline:changed`; đồng hồ và trạng thái im lặng tự cập nhật mỗi 5 giây.
- Vùng hẹp (< 900px): thẻ agent lên trên, bảng tin chỉ còn giờ · avatar · tiêu đề · chấm loại.

### 5.7 Icon khay hệ thống

Icon app ở khay hệ thống, thêm huy hiệu tròn màu ở góc dưới phải kèm số (`tray.rs`, vẽ bằng Rust từ icon app, 32×32):
- **Xanh** `#13A10E` + số phiên đang làm: có phiên đang chạy, hoạt động trong 3 phút gần đây.
- **Cam** `#CA5010` + số phiên im lặng: có phiên đang chạy mà agent im lặng ≥ 3 phút (`WAITING_MINUTES`), thường là agent chờ bạn. Cam ưu tiên hơn xanh.
- **Đỏ** `#C42B1C` + “!”: máy chủ nhận dữ liệu không mở được cổng, thao tác của agent đang bị mất. Ưu tiên cao nhất.
- Không có phiên nào: icon app bình thường. Số > 9 hiện “9+”.
- Tooltip (≤ 120 ký tự): “Agent Timeline” + từng dòng trạng thái (lỗi API, n phiên đang chạy, n phiên im lặng).
- Bấm trái: mở cửa sổ chính. Menu chuột phải: Mở Agent Timeline · Màn hình Live · Thoát.
- Cập nhật sau mỗi lần dữ liệu đổi (`timeline:changed`), sau khi đổi cổng / khởi động lại máy chủ, và mỗi 30 giây theo nhịp quét phiên (để phiên chuyển sang “im lặng” mà không cần thao tác mới). Chỉ vẽ lại khi trạng thái đổi.

---

## 6. Tauri commands (frontend ↔ Rust)

Giữ đúng tên và tham số mà UI của artifact gọi:

| Command | Args | Trả về |
|---|---|---|
| `get_stats` | — | `{projects, active_projects, paused_projects, events_today, sessions_today, running_sessions, uncommitted_files}` |
| `list_projects` | — | `ProjectSummary[]` (gồm các trường suy diễn) |
| `get_project` | `id` | `{project, sessions[{…, events[]}], milestones[], top_files[{path,count}], agent_stats[{agent,sessions,minutes}]}` |
| `list_events` | `limit, projectId?` | `EventRow[]` (kèm `project_name`, `agent`, `files[]`) |
| `list_agents` | — | `[{agent, projects[], last_seen, online}]` |
| `create_project` | `input{name,path?,deadline?,description?}` | `Project` |
| `update_project_status` | `id, status` | — |
| `delete_project` | `id` | — |
| `add_milestone` | `projectId, title, dueDate?` | — |
| `toggle_milestone` | `id` | — |
| `delete_milestone` | `id` | — |
| `mark_session_committed` | `id, commitHash` | — |
| `get_settings` | — | `{port, token, server_running, mcp_script_path, store_diff, idle_minutes, db_path}` |
| `regenerate_token` | — | — |
| `set_store_diff` | `value` | — |
| `is_mica` | — | `bool` (Windows build ≥ 22000) |
| `search_events` | `scope{query?, projectId?, sessionId?, from?, to?, kinds?, file?}` | `EventRow[]` (FTS5, `from` gồm biên, `to` loại biên) |
| `list_day_sessions` | `projectId?, from, to` (ISO) | phiên có hoạt động trong `[from, to)`, cũ nhất trước: `Session` + `project_name`, `running`; phiên còn mở coi như kéo tới hiện tại |
| `get_activity_days` | `projectId?, from` (ISO) | `[{day: "YYYY-MM-DD", count}]` theo giờ máy, chỉ ngày có thao tác |
| `open_live_window` | — | mở hoặc đưa lên trước cửa sổ “Màn hình Live” |
| `export_timeline` | `scope{query?, projectId?, sessionId?, from?, to?, kinds?, file?}, format: md\|csv\|json` | đường dẫn đã lưu qua hộp thoại hệ điều hành, hoặc `null` nếu huỷ |

Kiểu dữ liệu dùng chung: Rust struct `#[derive(Serialize)] #[serde(rename_all="snake_case")]` và TS interface trong `src/types.ts` (viết tay; có thể sinh bằng `ts-rs` sau).

---

## 7. Trích lục (bổ sung ngoài artifact)

Artifact chưa có phần này, nhưng đây là phần cốt lõi của nhu cầu “trích lục lại thông tin”:
1. **Tìm toàn văn** trên tiêu đề, detail và đường dẫn file (FTS5, bỏ dấu tiếng Việt). Ô tìm trong toolbar chuyển sang chế độ tìm thao tác khi gõ tiền tố `?` hoặc khi đang ở tab Hoạt động.
2. **Lọc khoảng ngày** (Hôm nay / 7 ngày / 30 ngày / tuỳ chọn) bên cạnh menu lọc loại.
3. **Xuất**: nút “Xuất…” trên toolbar → Markdown (báo cáo theo ngày → phiên → thao tác, kèm commit), CSV (mỗi dòng một thao tác), JSON (dữ liệu thô). Dùng `tauri-plugin-dialog` để chọn nơi lưu.
4. **Lịch sử file**: bấm một file ở cột Chi tiết → danh sách mọi thao tác từng chạm vào file đó.
5. **Tự phát hiện commit**: khi kết thúc phiên mà không có `commit_hash`, Rust chạy `git log -1 --since=<started_at> --format=%h` trong `project.path` để gợi ý hash.

---

## 8. Cấu trúc thư mục

```
D:\Workspace\Tauri\agent-timeline\
├─ SPEC.md
├─ package.json, vite.config.ts, tsconfig.json, index.html
├─ mcp/
│  └─ agent-timeline-mcp.mjs        # được include_str! vào binary và chép ra APPDATA lúc khởi động
├─ src/
│  ├─ main.tsx, App.tsx              # FluentProvider, context (route, rev, notify, theme)
│  ├─ api.ts                         # invoke / mock + onChanged()
│  ├─ mock.ts                        # dữ liệu minh hoạ + agent giả lập
│  ├─ types.ts, kinds.ts, format.ts  # kiểu, bảng kind, định dạng giờ/ngày tiếng Việt
│  ├─ styles.css                     # CSS từ artifact
│  ├─ components/                    # TitleBar, Rail, StatusBar, AgentChip, KindChip, FileList, DiffCount, KindFilter
│  └─ views/
│     ├─ projects/ProjectsView.tsx   # toolbar + list + dialogs
│     ├─ projects/AllProjects.tsx    # KPI + Hoạt động / Gantt / Agent
│     ├─ projects/ProjectDetail.tsx  # KPI + Timeline / Mốc / File
│     ├─ projects/DetailPane.tsx
│     ├─ projects/Gantt.tsx
│     ├─ McpView.tsx
│     └─ SettingsView.tsx
└─ src-tauri/
   ├─ Cargo.toml, tauri.conf.json, capabilities/default.json
   └─ src/
      ├─ main.rs, lib.rs             # setup: db, settings, chép script, start server, đăng ký commands
      ├─ db/{mod.rs, schema.sql, migrate.rs}
      ├─ model.rs                    # struct dùng chung
      ├─ queries.rs                  # đọc + tính trường suy diễn
      ├─ ingest.rs                   # nhận dự án, gom phiên, ghi thao tác
      ├─ server.rs                   # axum routes + auth
      ├─ commands.rs                 # #[tauri::command]
      ├─ export.rs                   # md/csv/json
      └─ platform.rs                 # is_mica, đường dẫn APPDATA
```

Crate Rust: `tauri 2`, `tauri-plugin-dialog`, `tauri-plugin-opener`, `tauri-plugin-single-instance`, `rusqlite (bundled)`, `axum`, `tokio`, `serde/serde_json`, `chrono`, `rand` (token 32 byte hex), `thiserror`.

---

## 9. Kế hoạch triển khai

| Giai đoạn | Nội dung | Xong khi |
|---|---|---|
| **P0 — Khung** | `create-tauri-app` (React-TS) vào `agent-timeline`; cài Fluent v9; chép CSS từ artifact; cửa sổ không viền + Mica; TitleBar/Rail/StatusBar; `api.ts` chạy kép + `mock.ts` | `npm run dev` trong trình duyệt hiện đủ khung với dữ liệu mock; `npm run tauri dev` mở cửa sổ Mica |
| **P1 — Giao diện đọc** | Dựng 3 màn theo §5 từ mock: danh sách dự án, Tất cả dự án (3 tab), Chi tiết dự án (3 tab), cột Chi tiết, Gantt | So từng màn với artifact, sáng/tối khớp |
| **P2 — DB + commands** | Schema, migration, `queries.rs` với các trường suy diễn, toàn bộ commands ở §6 (trừ phần bổ sung); có seed khi build debug | UI trong Tauri chạy trên SQLite thật; test Rust cho gom phiên và trường suy diễn |
| **P3 — Ingest** | axum server, token, quy tắc nhận dự án/gom phiên, emit `timeline:changed`, trạng thái cổng | `curl` POST một thao tác → dòng mới nháy trong UI ≤ 1 giây |
| **P4 — MCP bridge** | `agent-timeline-mcp.mjs` (mcp/hook/check), chép ra APPDATA, màn Kết nối MCP sinh cấu hình | Claude Code thật trên một dự án: hook ghi đủ Edit/Write/Bash; `start_session`/`end_session` hoạt động; Cursor kết nối được |
| **P5 — Quản lý dự án** | Dự án mới / mốc / trạng thái / xoá / gắn commit / token mới / lưu diff | Mọi nút trên toolbar và dialog có tác dụng thật |
| **P6 — Trích lục** | FTS5, lọc ngày, xuất MD/CSV/JSON, lịch sử file, gợi ý commit từ git | Xuất báo cáo một dự án trong 1 tuần ra Markdown đọc được |
| **P7 — Đóng gói** | single-instance, icon, NSIS installer, icon khay theo trạng thái (§5.7, đã có), (tuỳ chọn) chạy cùng Windows + đóng cửa sổ thì thu xuống khay | Cài trên máy sạch, agent ghi được dữ liệu |

Thứ tự P0 → P1 cho thấy giao diện sớm; P2–P4 là phần lõi; P5–P7 có thể đảo thứ tự tuỳ ưu tiên.

Chi tiết đã chốt khi làm (P5):

- **Sửa dự án** (nút "Sửa" trên toolbar, lệnh `update_project {id, input}`): đổi tên, mã (`ATL_PROJECT`), thư mục, hạn, mô tả. Mã phải khớp `^[a-z0-9]+(-[a-z0-9]+)*$` và không trùng dự án khác. Đổi mã thì hộp thoại cảnh báo rằng agent đang dùng mã cũ cần sửa cấu hình.
- **Một thư mục chỉ thuộc một dự án.** Khi tạo hoặc sửa, đường dẫn được chuẩn hoá (bỏ khoảng trắng, bỏ `\`/`/` cuối, không phân biệt hoa thường, `\` ≡ `/`) rồi so với các dự án khác. Trùng thì báo lỗi kèm tên dự án đang giữ thư mục đó.
- **Chọn thư mục** bằng hộp thoại của Windows (`tauri-plugin-dialog`, quyền `dialog:allow-open`). Nếu tên còn trống thì lấy tên thư mục làm tên dự án.
- **Sửa mốc** (`update_milestone {id, title, dueDate}`): bằng nút bút chì hoặc nháy đúp vào tên mốc.
- **Xem diff** (`get_event_files {id}`): chọn một thao tác thì cột Chi tiết tải file kèm diff. File nào có diff thì có nút "Xem diff" (dòng `+` xanh, `-` đỏ). Diff chỉ có ở thao tác ghi lúc đang bật "Lưu nội dung diff".
- **Báo lỗi thống nhất:** mọi thao tác sửa dữ liệu đi qua `act(job, ok?)` trong context của App. Lỗi hiện toast đỏ (hộp thoại vẫn mở để sửa tiếp), thành công thì hiện toast xanh (nếu có thông báo), rồi tải lại dữ liệu.
- Dòng phiên và dòng thao tác trong timeline dự án chọn được bằng bàn phím (Tab, Enter/Space; ←/→ để thu gọn/mở phiên).

Chi tiết đã chốt khi làm (bố cục cửa sổ hẹp):

- Toolbar dự án luôn một hàng; phạm vi và ô tìm kiếm ở cùng một nhóm. Khi vùng làm việc ≤ 1280px, các lệnh chuyển sang icon có tooltip và tên truy cập bằng bàn phím.
- Danh sách dự án tự chuyển khỏi bố cục dock khi cửa sổ < 1120px; Chi tiết chuyển khỏi dock khi cửa sổ < 1360px hoặc không còn đủ 620px cho timeline. Luôn có nút mở lại trên toolbar; Chi tiết mở được cả khi cửa sổ hẹp, vẫn xem diff/lịch sử file/gắn commit được.
- Chọn dòng thao tác/phiên (timeline dự án, tab Hoạt động, kết quả lọc): khi Chi tiết đang hiện, bấm một lần là đổi nội dung ngay. Khi Chi tiết đã ẩn (dock thu gọn hoặc overlay đóng), bấm một lần chỉ chọn và tô sáng dòng, không mở lại cột; nháy đúp hoặc Enter/Space thì chọn và mở Chi tiết. Selection giữ nguyên khi cột ẩn, mở lại bằng toolbar là thấy ngay dòng đang chọn.
- Hai sidebar kéo đổi độ rộng được: trái 200–420px, phải 260–520px, giới hạn thêm theo chỗ còn lại của timeline. Kéo dưới độ rộng tối thiểu thì snap về 0 ngay khi còn giữ chuột; kéo ngược phải vượt thêm 24px để mở lại, tránh nhấp nháy ở ranh giới. Nút mở lại giữ độ rộng trước khi thu gọn.
- Tay nắm hỗ trợ ←/→ (16px), Shift+←/→ (48px), Home thu gọn, End mở lại, Enter/Space bật/tắt; Escape huỷ lượt kéo. Pointer cancel, mất capture hoặc cửa sổ mất focus phải dọn trạng thái kéo. Độ rộng và lựa chọn thu gọn lưu trên máy, riêng cho màn dự án và MCP.
- Dải KPI (tên dự án + các ô số) luôn một hàng, co theo độ rộng vùng giữa chứ không theo cửa sổ. Vùng giữa ≤ 780px thì ẩn các ô phụ (`opt`). ≤ 760px thì thu padding. Tên và đường dẫn co lại có dấu "…" (tối thiểu 120px). Chỉ khi vẫn không đủ chỗ mới cuộn ngang, không bao giờ xuống dòng.
- Chi tiết giữ nguyên selection và diff đang mở khi đổi giữa dock/overlay. Timeline ưu tiên nội dung bằng cách thu gọn nhãn loại và dùng tối đa hai dòng ở vùng hẹp. Gantt dùng ScrollArea hai chiều, cố định cột tên dự án khi cuộn ngang.

---

## 10. Rủi ro & quyết định

| Vấn đề | Hướng xử lý |
|---|---|
| Hook làm chậm hoặc làm hỏng agent | Hook timeout 2 giây, luôn `exit 0`, không in ra stdout, log lỗi ra file |
| Lộ token / API | Chỉ bind 127.0.0.1, so token theo thời gian hằng, token mới vô hiệu token cũ |
| DB phình do diff | `store_diff` mặc định **tắt**; giới hạn 64 KB/diff |
| Trùng cổng | Báo đỏ trên thanh trạng thái; cho đổi cổng trong Cài đặt |
| Cần Node trên máy để chạy bridge | Chấp nhận ở v0.1 (agent đều có Node); về sau có thể thay bằng binary Rust `atl-mcp.exe` sidecar |
| Đường dẫn Windows không đồng nhất | Chuẩn hoá: `\` → `/`, chữ thường, bỏ `/` cuối trước khi so khớp |
