// Màn "Kết nối MCP" (SPEC §5.4).
import { ScrollArea } from "@/components/ui/scroll-area";
import { useState } from "react";
import { Button, Combobox, Option, Switch, Tab, TabList, Tooltip } from "@fluentui/react-components";
import {
  ArrowClockwiseRegular,
  CopyRegular,
  EyeOffRegular,
  EyeRegular,
  KeyRegular,
  KeyResetRegular,
  PanelRightRegular,
  DismissRegular,
} from "@fluentui/react-icons";
import { api, copyText, serverLabel } from "../api";
import { useApp, useData } from "../context";
import { ago } from "../format";
import { AgentChip, LiveDot, StatusDot } from "../components/bits";
import { CommandButton } from "../components/CommandButton";
import { WorkspacePanel, useWorkspacePanels } from "../components/WorkspacePanels";
import { IntegrationsSection } from "./IntegrationsSection";

const TOOLS: [string, string, string][] = [
  ["start_session", "Bắt đầu nhiệm vụ", "Mục tiêu, agent, model, nhánh git"],
  ["log_event", "Sau mỗi thay đổi, lệnh, lần chạy test", "Loại, mô tả, file, số dòng +/−"],
  ["end_session", "Xong nhiệm vụ", "Tóm tắt, mã commit"],
  ["add_milestone", "Đặt / hoàn thành mốc", "Tên mốc, hạn, trạng thái"],
  ["get_timeline", "Agent xem lần trước đã làm gì", "Không ghi — trả về các phiên gần nhất"],
];

type TabKey = "claude" | "codex" | "cursor" | "other" | "rules";

export function McpView() {
  const { notify, refresh, act } = useApp();
  const panels = useWorkspacePanels("mcp", false);
  const settings = useData(api.settings);
  const agents = useData(api.agents);
  const projects = useData(api.projects);
  const [tab, setTab] = useState<TabKey>("claude");
  const [slug, setSlug] = useState("");
  const [showToken, setShowToken] = useState(false);
  const s = settings.data;
  if (!s) return <div ref={panels.frameRef} className="pane projects-shell" style={{ flex: 1 }} />;

  const url = `http://127.0.0.1:${s.port}`;
  const jsonPath = s.mcp_script_path.replace(/\\/g, "\\\\");
  // Không chọn dự án thì bỏ ATL_PROJECT: dự án được nhận theo thư mục agent đang mở.
  const envJson = (agent: string, indent: string) =>
    [slug && `"ATL_PROJECT": "${slug}"`, `"ATL_AGENT": "${agent}"`].filter(Boolean).join(`,\n${indent}`);
  const mcpJson = (agent: string) => `{
  "mcpServers": {
    "agent-timeline": {
      "command": "node",
      "args": ["${jsonPath}"],
      "env": {
        ${envJson(agent, "        ")}
      }
    }
  }
}`;
  // Dấu "/" chạy được cả khi Claude Code gọi hook qua Git Bash lẫn cmd.
  const hookCmd = `{ "type": "command", "command": "node \\"${s.mcp_script_path.replace(/\\/g, "/")}\\" hook", "timeout": 10 }`;
  const configs: Record<TabKey, string> = {
    claude: `# Kiểm tra kết nối (PowerShell)
node "${s.mcp_script_path}" check

# Cách 1 — tự ghi MỌI lần sửa file / chạy lệnh, không cần agent hợp tác (nên dùng)
# Thêm vào .claude/settings.json của dự án (hoặc ~/.claude/settings.json cho mọi dự án):
{
  "hooks": {
    "UserPromptSubmit": [ { "hooks": [ ${hookCmd} ] } ],
    "PreToolUse": [ { "matcher": "Edit|Write|MultiEdit|NotebookEdit|Bash", "hooks": [ ${hookCmd} ] } ],
    "PostToolUse": [ { "matcher": "Edit|Write|MultiEdit|NotebookEdit|Bash", "hooks": [ ${hookCmd} ] } ],
    "SessionEnd": [ { "hooks": [ ${hookCmd} ] } ]
  },
  "env": { ${envJson("Claude Code", " ")} }
}

# Cách 2 — thêm tool để agent tự ghi mục tiêu, tóm tắt, mốc (dùng chung được với cách 1, cùng một phiên)
claude mcp add agent-timeline${slug ? ` -e ATL_PROJECT=${slug}` : ""} -e ATL_AGENT="Claude Code" -- node "${s.mcp_script_path}"`,
    codex: `# Chạy trong PowerShell để thêm Agent Timeline vào Codex
codex mcp add agent-timeline${slug ? ` --env ATL_PROJECT=${slug}` : ""} --env ATL_AGENT=Codex -- node '${s.mcp_script_path.replace(/'/g, "''")}'

# Kiểm tra cấu hình
codex mcp get agent-timeline`,
    cursor: `// .cursor/mcp.json trong thư mục dự án\n${mcpJson("Cursor")}`,
    other: `// Cấu hình MCP chuẩn (stdio): DeepSeek, Kiro, Windsurf, Trae…\n// Đổi ATL_AGENT thành tên agent để timeline hiển thị đúng\n${mcpJson("DeepSeek v4.1 flash")}`,
    rules: `## Agent Timeline (dán vào AGENTS.md / CLAUDE.md / .cursorrules)
- Khi bắt đầu một nhiệm vụ: gọi tool \`start_session\` với goal là mục tiêu ngắn gọn
  và cwd là đường dẫn tuyệt đối tới thư mục gốc dự án.
- Sau MỖI thay đổi có ý nghĩa (thêm tính năng, sửa lỗi, refactor, chạy test, chạy lệnh build/cài đặt):
  gọi \`log_event\` với kind phù hợp (feature | fix | refactor | test | command | edit | note),
  title một câu tiếng Việt, và danh sách files kèm số dòng thêm/bớt.
- Trước khi bắt đầu, có thể gọi \`get_timeline\` để biết lần trước đã làm gì.
- Khi xong: gọi \`end_session\` với summary; nếu đã commit thì truyền commit hash.`,
  };

  const copy = async (text: string, what: string) =>
    notify((await copyText(text)) ? `Đã sao chép ${what}` : "Không sao chép được", "info");

  return (
    <div ref={panels.frameRef} className="pane projects-shell" style={{ flex: 1, background: "transparent" }}
      onKeyDown={(event) => { if (event.key === "Escape" && !event.defaultPrevented) panels.closeOverlay(); }}>
      <div className="toolbar projects-toolbar">
        <CommandButton label="Sao chép cấu hình" icon={<CopyRegular />} onClick={() => copy(configs[tab], "cấu hình")} />
        <CommandButton label="Sao chép token" icon={<KeyRegular />} onClick={() => copy(s.token, "token")} />
        <CommandButton label="Tạo token mới"
          icon={<KeyResetRegular />}
          onClick={() =>
            act(
              api.regenerateToken,
              "Đã tạo token mới. Agent dùng cấu hình mẫu tự nhận; nơi nào tự đặt ATL_TOKEN thì cần sửa lại",
            )
          }
        />
        <div className="spacer" />
        <Tooltip content="Làm mới" relationship="label">
          <Button appearance="subtle" size="small" icon={<ArrowClockwiseRegular />} onClick={refresh} aria-label="Làm mới" />
        </Tooltip>
        <Tooltip content={panels.right.open ? "Thu gọn Agent và tool MCP" : "Hiện Agent và tool MCP"} relationship="label">
          <Button appearance="subtle" size="small" icon={<PanelRightRegular />} aria-label={panels.right.open ? "Thu gọn Agent và tool MCP" : "Hiện Agent và tool MCP"}
            aria-expanded={panels.right.open} onClick={panels.right.toggle} />
        </Tooltip>
      </div>

      <div className="main workspace-layout">
        <section className="pane mcp-content" style={{ flex: 1 }}>
          <ScrollArea className="pbody">
            <div className="grouph">Máy chủ nhận sự kiện</div>
            <div className="field">
              <div className="lbl">
                Địa chỉ<small>Chỉ nghe trên máy này</small>
              </div>
              <span className="mono seltext">{url}/api</span>
              <span className="row" style={{ gap: 6 }} title={s.server_error ?? undefined}>
                <StatusDot color={s.server_running ? "#13A10E" : "#C42B1C"} />
                {serverLabel(s, false)}
                {!s.server_running && (
                  <Button
                    size="small"
                    appearance="subtle"
                    onClick={() => act(api.restartServer)}
                  >
                    Thử lại
                  </Button>
                )}
              </span>
            </div>
            <div className="field">
              <div className="lbl">
                Token<small>Agent gửi kèm trong ATL_TOKEN</small>
              </div>
              <span className="mono seltext ell">
                {showToken ? s.token : s.token.slice(0, 4) + "•".repeat(14) + s.token.slice(-4)}
              </span>
              <Button
                size="small"
                appearance="subtle"
                icon={showToken ? <EyeOffRegular /> : <EyeRegular />}
                onClick={() => setShowToken(!showToken)}
                aria-label={showToken ? "Ẩn token" : "Hiện token"}
              />
            </div>
            <div className="field">
              <div className="lbl">
                Script MCP<small>App chép ra mỗi lần khởi động</small>
              </div>
              <span className="mono seltext ell" title={s.mcp_script_path}>
                {s.mcp_script_path}
              </span>
              <Button
                size="small"
                appearance="subtle"
                icon={<CopyRegular />}
                onClick={() => copy(s.mcp_script_path, "đường dẫn")}
                aria-label="Sao chép đường dẫn"
              />
            </div>
            <div className="field">
              <div className="lbl">
                Lưu nội dung diff<small>Tắt: chỉ lưu tên file và số dòng</small>
              </div>
              <span />
              <Switch
                checked={s.store_diff}
                onChange={(_, v) =>
                  act(
                    () => api.setStoreDiff(v.checked),
                    v.checked ? "Từ giờ lưu nội dung diff của các thao tác mới" : "Đã tắt lưu diff",
                  )
                }
                aria-label="Lưu nội dung diff"
              />
            </div>

            <IntegrationsSection />

            <div className="grouph mcp-project-picker">
              <span style={{ flex: 1 }}>Cấu hình thủ công</span>
              <Combobox
                size="small"
                placeholder="Chọn dự án để điền ATL_PROJECT"
                value={projects.data?.find((p) => p.slug === slug)?.name ?? ""}
                onOptionSelect={(_, v) => setSlug(v.optionValue ?? "")}
                className="mcp-project-selector"
                aria-label="Dự án"
              >
                {(projects.data ?? []).map((p) => (
                  <Option key={p.id} value={p.slug} text={p.name}>
                    {p.name} · {p.slug}
                  </Option>
                ))}
              </Combobox>
            </div>
            <ScrollArea axes="horizontal" style={{ borderBottom: "1px solid var(--line)", padding: "0 6px" }}>
              <TabList size="small" selectedValue={tab} onTabSelect={(_, v) => setTab(v.value as TabKey)}>
                <Tab value="claude">Claude Code</Tab>
                <Tab value="codex">Codex</Tab>
                <Tab value="cursor">Cursor</Tab>
                <Tab value="other">DeepSeek / agent khác</Tab>
                <Tab value="rules">Hướng dẫn cho agent</Tab>
              </TabList>
            </ScrollArea>
            <ScrollArea axes="horizontal">
              <pre className="codebox mono seltext">{configs[tab]}</pre>
            </ScrollArea>
            <div className="field" style={{ gridTemplateColumns: "1fr" }}>
              <span className="muted" style={{ fontSize: 12 }}>
                Bỏ trống ATL_PROJECT thì dự án được nhận theo thư mục agent đang mở; dự án chưa có sẽ được tạo tự động.
                Địa chỉ và token script tự đọc từ bridge.json do app ghi cạnh nó; chỉ cần đặt ATL_URL / ATL_TOKEN khi
                agent chạy ở nơi không đọc được file này.
              </span>
            </div>
          </ScrollArea>
        </section>

        <WorkspacePanel control={panels.right} label="Agent và tool MCP">
        <section className="pane mcp-info">
          <div className="phead">
            Agent đã kết nối{" "}
            <span className="muted" style={{ fontWeight: 400 }}>
              {agents.data?.length ?? 0}
            </span>
            <span style={{ flex: 1 }} />
            <Tooltip content="Thu gọn Agent và tool MCP" relationship="label">
              <Button appearance="subtle" size="small" icon={<DismissRegular />} aria-label="Đóng Agent và tool MCP" onClick={panels.right.hide} />
            </Tooltip>
          </div>
          <ScrollArea className="pbody" style={{ flex: "none", maxHeight: "45%" }}>
            {(agents.data ?? []).map((a) => (
              <div key={a.agent} className="pitem" style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                <AgentChip agent={a.agent} size={24} />
                <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
                  <b style={{ fontWeight: 600 }}>{a.agent}</b>
                  <span className="muted ell" style={{ fontSize: 12 }}>
                    {a.projects.join(", ")} · {ago(a.last_seen)}
                  </span>
                </div>
                {a.online ? <LiveDot title="Đang hoạt động" /> : <StatusDot color="#8A8886" title="Nghỉ" />}
              </div>
            ))}
            {agents.data?.length === 0 && <div className="empty">Chưa có agent nào gửi dữ liệu.</div>}
          </ScrollArea>
          <div className="phead" style={{ borderTop: "1px solid var(--line)" }}>
            Tool MCP
          </div>
          <ScrollArea className="pbody">
            <table className="grid">
              <thead>
                <tr>
                  <th style={{ width: 120 }}>Tool</th>
                  <th>Khi nào gọi</th>
                </tr>
              </thead>
              <tbody>
                {TOOLS.map(([name, when, args]) => (
                  <tr key={name} title={args}>
                    <td className="mono">{name}</td>
                    <td className="ell">{when}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollArea>
        </section>
        </WorkspacePanel>
      </div>
    </div>
  );
}
