# Project Board MCP（项目公告板 & 跨 AI 上下文同步频道）

类似飞书「群公告」的项目信息板与 **跨 AI / 跨会话上下文同步** MCP App，支持 **Antigravity** 与 **OpenAI Codex Desktop App** 双端原生侧边面板与全局入口，并支持通过**本地 `.md` 文件路径**在任意本地 AI 工具及同 IDE 不同会话间低 Token 无损交接上下文。

## 核心特性

- **飞书群公告式提炼记忆（省 Token）**：每个上下文频道对应 `~/.project-boards/<id>.md`，结构化沉淀三大核心区块：
  - `📌 项目公告`：固定置顶的项目元信息（PID、文档、域名、关键约定），以及内置的 `### 🔗 关联项目` 子区块（跨项目本机路径、GitLab 链接与说明，自动同步到 `workspaces`），更新进度时永不覆盖。
  - `🚦 当前任务进度`：**显式触发**更新（目标、已完成、进行中、卡点、关键决策、下一步），用于跨会话交接。
  - `⚙️ 自动化流程记录`：**自动触发**追加，按时间倒序保留最近 N 条（默认 20 条，自动裁剪防 Token 膨胀）。
- **`.md` 路径一键跨会话接力**：通过 `sync_context_progress` 或侧边面板的「复制交接 / 复制路径」按钮，直接拿到本地 `.md` 文件路径，发给新会话（Antigravity 新对话、Codex 或任意本地 CLI）读取即可瞬间同步全部提炼上下文。
- **Conversation & Workspace 双绑定**：支持同一 IDE 多会话及跨工具（Antigravity ↔ Codex）按对话 ID 或项目目录自动命中频道。
- **轻量 CLI 支持 Hook / 自动化流程**：内置 `dist/cli.mjs`，自动化脚本跑完后可直接一行命令追加流程记录或导出交接路径。

## MCP 工具一览

- `open_project_board` / `list_project_boards` / `get_project_board` / `save_project_board` / `bind_project_board` / `delete_project_board`
- `sync_context_progress`（显式触发）：提炼并更新当前任务进度（保留置顶公告），返回 `.md` 绝对路径与交接提示词。
- `log_workflow_event`（自动触发）：向 `⚙️ 自动化流程记录` 追加精简执行摘要并自动裁剪。
- `link_project_to_board`（跨项目关联）：将项目的本机路径、GitLab 链接与说明挂到指定频道。

## 轻量 CLI 用法

```bash
# 自动化流程完成后记录摘要
node dist/cli.mjs log --board my-channel --flow "构建并部署预发" --result "成功，版本号 v1.2.0" --source Hook

# 显式保存当前任务进度并输出交接提示词
node dist/cli.mjs progress --board my-channel --goal "完成跨会话同步" --completed "存储层;MCP工具" --next "联调测试" --prompt

# 跨项目关联本机路径与 GitLab 链接
node dist/cli.mjs link --board my-channel --name "frontend-web" --path "/Users/me/code/frontend" --git "https://gitlab.example.com/team/frontend"

# 获取频道 .md 绝对路径（加 --prompt 输出可直接发给新会话的引导语）
node dist/cli.mjs path --board my-channel
node dist/cli.mjs path --board my-channel --prompt
```

## 构建

```bash
npm install
npm run build
```

构建产物：
- `dist/server.mjs`：单文件打包的 MCP Server（Stdio）
- `dist/app.html`：单文件内联的 MCP App 前端界面
- `dist/cli.mjs`：单文件打包的轻量 CLI（供自动化脚本与 Hook 调用）

## 双端配置

- **Antigravity**：部署在 `~/.gemini/config/plugins/project-board/`，在右侧边栏 `+` 菜单选择「项目公告」Tab 或对 AI 说“打开本对话公告 / 同步当前进度”。
- **Codex Desktop**：配置在 `~/.codex/config.toml` 的 `[mcp_servers.project-board]`，在对话侧边面板或全局侧边栏打开「项目公告」。
