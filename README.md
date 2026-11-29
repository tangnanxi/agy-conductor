# Project Board MCP（项目公告板）

类似飞书「群公告」的项目信息板 MCP App，支持 **Antigravity** 与 **OpenAI Codex Desktop App** 双端原生侧边面板与全局入口，支持 **Conversation 对话绑定**、**Workspace 项目目录绑定**，并共享同一份本地 Markdown 目录实现多端实时同步。

## 核心特性

- **飞书群公告式体验**：顶部项目 Tab 切换、置顶、标签筛选、搜索、链接直达、Key: Value 一键复制。
- **Conversation 绑定**：每篇公告可绑定一个或多个对话（`conversations`），AI 调用时传入 `conversationId` 自动定位并显示 `🔗 已绑定当前对话` 标识。
- **Workspace 跨端绑定**：支持绑定本地项目路径（`workspaces`），在 Antigravity 和 Codex 打开同一项目时自动命中对应公告。
- **本地 Markdown 实时同步**：每项目一个 `.md` 文件，默认存储在 `~/.project-boards/`（可通过 `--data-dir` 或 `PROJECT_BOARD_DATA_DIR` 自定义为 iCloud / Git 目录）。

## 构建

```bash
npm install
npm run build
```

构建产物：
- `dist/server.mjs`：单文件打包的 MCP Server（Stdio）
- `dist/app.html`：单文件内联的 MCP App 前端界面

## 双端配置

- **Antigravity**：部署在 `~/.gemini/config/plugins/project-board/`，在右侧边栏 `+` 菜单选择「项目公告」Tab 或对 AI 说“打开本对话公告”。
- **Codex Desktop**：配置在 `~/.codex/config.toml` 的 `[mcp_servers.project-board]`，在对话侧边面板或全局侧边栏打开「项目公告」。
