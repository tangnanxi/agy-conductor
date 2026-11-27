# Project Board MCP（项目公告板）

类似飞书「群公告」的项目信息板 MCP App，支持 **Antigravity** 与 **OpenAI Codex Desktop App** 双端原生侧边面板与全局入口，并共享同一份本地 Markdown 目录实现多端实时同步。

## 目录结构

- 源码目录：`/Users/tangnanxi/Desktop/project-board-mcp`
- 共享数据目录（默认）：`~/.project-boards/*.md`（可通过 `--data-dir` 或 `PROJECT_BOARD_DATA_DIR` 环境变量自定义，例如指向 iCloud Drive 或 Git 仓库实现跨电脑同步）

## 构建

```bash
npm install
npm run build
```

构建产物：
- `dist/server.mjs`：单文件打包的 MCP Server（Stdio）
- `dist/app.html`：单文件内联的 MCP App 前端界面

## 双端配置

- **Antigravity**：已自动部署到 `~/.gemini/config/plugins/project-board/`，可在右侧边栏 `+` 菜单选择「项目公告」Tab 或从左侧边栏打开。
- **Codex Desktop**：已添加到 `~/.codex/config.toml` 的 `[mcp_servers.project-board]`，可在对话侧边面板或全局侧边栏打开「项目公告」。
