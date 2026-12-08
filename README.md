# agy-conductor

> 用 **Antigravity** 统一指挥 **Codex** 等其他 **Agent CLI** 干活的开源编排器 & 跨 AI 共享项目公告板（MCP App，兼容旧名 `project-board-mcp` / Pinboard）。

你只需要和主 Agent（Antigravity）对话，由它自动把重活派给本地 Agent CLI（如 `codex exec`），共享同一份本地 `.md` 项目公告上下文，在独立 `worktree` 里执行并把精简摘要与 `git diff` 交回主 Agent 审核定稿——告别在多个 AI 窗口之间来回复制进度。

## 核心特性

- **主从编排 Agent CLI + 强制审核门禁（`delegate_to_codex`）**：
  - 由 Antigravity 主 Agent 指挥本地 `codex exec` 非交互执行耗时任务（代码重构、测试、批量修复、安全审计等）。
  - 支持 `--worktree` 隔离改动、自动从磁盘读取同一份 `.md` 项目公告上下文、完整原始日志独立落盘到 `~/.project-boards/.runs/`（大幅节省主会话 Token）。
  - 子 Agent 完成后自动收集 `git status` / `git diff --stat` 与精简摘要，写入 `⏳ 待审核` 记录，**禁止子 Agent 自行闭环，必须由主 Agent 审核验收**。
- **跨 AI 共享的飞书群公告式项目信息板（低 Token 记忆）**：每个上下文频道对应 `~/.project-boards/<id>.md`，结构化沉淀四层记忆：
  - `📌 项目公告`：固定置顶的客观项目元信息（PID、文档、域名），以及内置的 `### 🔗 关联项目` 子区块（跨项目本机路径、GitLab 链接与说明，自动同步到 `workspaces`），按 Key 精准更新，刷新进度保留未提及项。
  - `🧭 约定与红线`：长期约束、用户偏好与验收红线，使用 `- [主题] 规则内容`，刷新进度永不覆盖。
  - `🚦 当前任务进度`：**显式触发**更新（目标、已完成、进行中、卡点、关键决策、下一步），用于跨会话交接。
  - `⚙️ 自动化流程记录`：**自动触发**追加，按时间倒序保留最近 N 条（默认 20 条，自动裁剪防 Token 膨胀）。
- **`.md` 路径一键跨会话接力**：通过 `sync_context_progress` 或侧边面板的「复制交接 / 复制路径」按钮，直接拿到本地 `.md` 文件路径，发给新会话（Antigravity 新对话、Codex 或任意本地 CLI）读取即可瞬间同步全部提炼上下文。
- **Conversation & Workspace 双绑定**：支持同一 IDE 多会话及跨工具（Antigravity ↔ Codex）按对话 ID 或项目目录自动命中频道。
- **轻量 CLI 支持 Hook / 自动化流程**：内置 `dist/cli.mjs`（提供 `agy-conductor` / `pinboard` / `project-board` 命令），自动化脚本跑完后可直接一行命令派单、追加流程记录或导出交接路径。

## MCP 工具一览

- `open_project_board` / `list_project_boards` / `get_project_board` / `save_project_board` / `bind_project_board` / `delete_project_board`
- `sync_context_progress`（显式触发）：提炼并更新当前任务进度（保留置顶公告），返回 `.md` 绝对路径与交接提示词。
- `log_workflow_event`（自动触发）：向 `⚙️ 自动化流程记录` 追加精简执行摘要并自动裁剪。
- `link_project_to_board`（跨项目关联）：将项目的本机路径、GitLab 链接与说明挂到指定频道。

- `sync_to_cloud_doc`（云文档同步）：将当前频道（`mode: "board"`）或自主勾选的专题（`mode: "topic"`）同步到飞书云文档（自动探测 `lark-cli`）或 `.sync-providers.json` 中配置的任意自定义文档 CLI，专题云文档会自动归档到 `### 📚 参考文档`。
- `delegate_to_codex`（主从编排 + 强制审核）：由主 Agent（如 Antigravity）指挥本地 `codex exec` 非交互执行重活（支持 `--worktree` 隔离、自动读 `.md` 上下文、独立落盘日志省主会话 Token），跑完返回 `git status` / `git diff --stat` 与精简摘要，标注 `⏳ 待审核` 交由主 Agent 验收放行。

## 按项更新与委派上下文

`sync_context_progress` 支持 `upsertFacts: {"项目PID": "demo_pid"}` 或 `[{"key": "项目PID", "value": "demo_pid"}]`；在公告主区按 Key（忽略大小写与中英文冒号）原位更新，新项追加，未提及项保留。`removeFacts: ["项目PID"]` 显式删除；`announcementNote` 与兼容字段 `pinnedNote` 中的 `Key: Value` 行同样 Upsert。

约定使用 `upsertConstraints: [{"topic": "验收", "rule": "构建必须通过"}]` 或 `["[验收] 构建必须通过", "保留旧接口"]`：同主题忽略大小写原位更新，无主题按完整文本去重。`removeConstraints` 按主题名或完整条目精确删除；同次调用删除优先。调用方须先过滤寒暄、临时报错和未验证猜测；工具写入后回读校验并返回摘要。旧 `.md` 无约定区也可继续使用。

`delegate_to_codex` 的 `contextMode`（CLI：`--context-mode`）控制注入的记忆层：

| 模式 | 注入内容 |
| --- | --- |
| `blind` | 仅项目公告、关联项目与参考文档，供独立盲审 |
| `standard` | 项目公告 + 约定与红线 + 当前进度，剥离流水与页脚 |
| `full` | 完整频道正文 |

未指定时，`sandbox: "read-only"` 默认 `blind`，其余默认 `standard`。子 Agent 只读所选频道上下文，不自行读取被剥离的记忆或改写公告主体；主 Agent 审核验收后落盘。模式属于提示词上下文隔离，文件访问权限仍由 sandbox 控制。

```bash
node dist/cli.mjs delegate --board my-channel --task "独立审查代码" --sandbox read-only --context-mode blind --dry-run
```

## 一键跨平台安装（Antigravity / Codex / Claude Code / Cursor）

```bash
npm install
npm run setup
# 或按需指定目标平台：
# node scripts/install.mjs --target antigravity,codex
```

安装脚本会自动探测本机 `node` 绝对路径与仓库路径，生成并部署各平台适配配置，所有工具共享同一份 `~/.project-boards/` 目录实时同步。

## 可插拔云文档同步（通用能力）

agy-conductor 不强依赖任何特定本地 CLI，也不写死个人路径，采用**自动探测 + 自定义命令模板**的通用同步架构：

1. **内置自动探测**：如果本机 `PATH` 中已安装并登录 `lark-cli`，自动激活 **`lark-doc`（飞书 Docx）** 同步器，首次点击面板「☁️ 同步云文档」自动创建并绑定链接，后续点击覆盖更新同一篇文档。
2. **接入任意其他云文档 CLI**：在 `~/.project-boards/.sync-providers.json`（或面板内点击「配置自定义 CLI」自动生成模板）中声明任意本地 CLI（Notion / 语雀 / Google Docs / 内部 Wiki 脚本等），支持 `{{title}}`、`{{file}}`、`{{docId}}`、`{{docUrl}}`、`{{boardId}}` 占位符：

```json
{
  "defaultProvider": "lark-doc",
  "providers": {
    "my-wiki": {
      "label": "内部 Wiki",
      "bin": "my-wiki-cli",
      "createCmd": "my-wiki-cli create --title {{title}} --file {{file}}",
      "updateCmd": "my-wiki-cli update --id {{docId}} --file {{file}}"
    }
  }
}
```

3. **零 CLI 兜底**：未安装任何云文档 CLI 时，仍支持在面板中「仅绑定链接」保存已有云文档快捷入口，或点击「🤖 让 AI 同步」委托当前会话中已安装的任意云文档 MCP/Skill 完成同步。

## 轻量 CLI 用法

```bash
# 查看本机可用的云文档同步器
node dist/cli.mjs providers

# 一键同步到云文档（飞书 Docx 或自定义 CLI）
node dist/cli.mjs sync-cloud --board my-channel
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

- **Antigravity**：部署在 `~/.gemini/config/plugins/project-board/`，在右侧边栏 `+` 菜单选择「agy-conductor」Tab 或对 AI 说“打开本对话公告 / 同步当前进度”。
- **Codex Desktop**：配置在 `~/.codex/config.toml` 的 `[mcp_servers.project-board]`，在对话侧边面板或全局侧边栏打开「agy-conductor」。

## 已验证流程与历史反查
执行不熟悉的构建、测试、烧录、部署流程前或首次报错时，优先调用 `search_agent_history`（query/workspace/sources/category/limit）。先返回共享已验证索引，再只读扫描 Codex、Claude、Antigravity 最近各 40 份历史；仅返回已成功命令，不执行历史命令。CLI：`agy-conductor flows --category build`、`agy-conductor history --query build --sources codex,claude`。
安装 Codex/Antigravity 时幂等合并 PostToolUse 捕获钩子；支持 Claude Bash payload，Claude 可手动注册同一钩子。索引位于数据目录 `.verified-flows.json`，每工作区 15 条、最多 60 工作区；工作区以哈希匹配，命令绝对路径替换为 `<path>`，敏感词命令整条丢弃。路径占位符需人工补全。
