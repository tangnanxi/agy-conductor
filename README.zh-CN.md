<h1 align="center">agy-conductor</h1>

<p align="center"><a href="./README.md">English</a> · <b>简体中文</b></p>

<p align="center"><b>只和一个主 Agent 对话，统一指挥所有编码 CLI。</b><br>由 Antigravity 规划、派单给本地 Codex 干重活并强制把关审核，背后共享低 Token 本地 Markdown 项目记忆。</p>

<p align="center">支持 <b>Antigravity</b>、<b>Codex</b>、<b>Claude Code</b> 与 <b>Cursor</b>。</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D20-80abcf" alt="Node.js >= 20">
  <img src="https://img.shields.io/badge/MCP%20App%20%2B%20CLI-697e92" alt="MCP App + CLI">
  <img src="https://img.shields.io/badge/100%25%20%E6%9C%AC%E5%9C%B0%E4%BC%98%E5%85%88-9ac7dc" alt="100% 本地优先">
  <a href="https://github.com/tangnanxi/agy-conductor/stargazers"><img src="https://img.shields.io/github/stars/tangnanxi/agy-conductor?style=flat&amp;color=80abcf" alt="GitHub stars"></a>
</p>

<p align="center">
  <a href="docs/media/hero-architecture.jpg"><img src="docs/media/hero-architecture.jpg" width="760" alt="agy-conductor 架构图：你只需和 Antigravity 主控对话，背后协同四层项目公告板、隔离的 Codex CLI Worker 与 0 Token 被动流程捕获。"></a>
</p>

<p align="center">
  <b>一个主对话，零上下文膨胀，跨 CLI 共享排坑经验。</b><br>
  <sub>Antigravity 专注规划与审 Diff，本地 Markdown 公告板与自动钩子让多客户端始终对齐。 <a href="#让-antigravity-指挥-codex-写代码强制审核把关">查看工作原理</a></sub>
</p>

<p align="center"><a href="#快速安装"><b>快速安装</b></a>：克隆仓库，一条命令完成配置。</p>

如果你平时同时在用 **Antigravity**、**Codex**、**Claude Code** 和 **Cursor**，一定遇到过在多个窗口间来回复制需求、长对话 Token 暴涨、以及在旧会话里跑通的构建/测试命令换个工具又重新踩坑的问题。**`agy-conductor`** 用一个轻量 MCP App + 本地 Markdown 共享层 + 生命周期钩子，把它们一次性打通。

- **极简 MCP 暴露面。** 默认只向模型暴露 3 个核心工具（`open_project_board`、`delegate_to_codex`、`sync_context_progress`），极大降低 Token 开销。
- **强制审核门禁。** Codex 在后台独立执行且日志落盘，主 Agent 审核 Diff 并验证构建通过后才验收汇报。
- **自动会话记忆。** `SessionStart` 钩子按工作区匹配频道，自动注入硬事实、红线约束、当前进度与最近 5 条已验证命令（上限 1500 字符）。
- **0 Token 被动捕获。** `PostToolUse` 钩子静默记录跑通的构建、测试与部署命令，在 Antigravity、Codex、Claude Code 之间跨会话复用。
- **100% 本地优先。** 所有数据保存在 `~/.project-boards/`，自动脱敏路径与密钥，不经过任何第三方中转服务。

## 快速安装

**前置条件：** Node.js >= 20，以及至少安装了一个客户端（**Antigravity**、**Codex**、**Claude Code** 或 **Cursor**）。

```bash
git clone https://github.com/tangnanxi/agy-conductor.git
cd agy-conductor
npm install
npm run setup
```

`npm run setup` 会自动构建产物、探测本机 `node` 路径，并为已检测到的客户端安装 MCP 配置与捕获钩子。安装完成后刷新或重启客户端：
- **Antigravity：** 在右侧边栏 `+` 菜单打开 **`agy-conductor`** 面板。
- **Codex Desktop：** 在插件列表中启用，对话里可直接调用工具或使用 `$pinboard`。

<details>
<summary><b>指定安装平台与命令行冒烟验证</b></summary>

```bash
# 仅针对指定客户端安装
node scripts/install.mjs --target antigravity,codex

# 查看已配置的频道列表
node dist/cli.mjs list

# 预览派单给 Codex（不实际运行）
node dist/cli.mjs delegate --task "检查当前仓库结构" --sandbox read-only --dry-run
```

</details>

## 让 Antigravity 指挥 Codex 写代码，强制审核把关

<p align="center">
  <a href="docs/media/review-gate-workflow.jpg"><img src="docs/media/review-gate-workflow.jpg" width="760" alt="4 步派单与强制审核门禁流程：派单、隔离执行、待审核摘要、主 Agent 验收。"></a>
</p>

让主对话始终保持清爽——主 Agent 专注需求对齐、任务拆解与 Diff 审核，把全仓扫描、批量编码、重构、补单测等重活派给本地 `codex exec` Worker。

直接在 Antigravity 里说：

> 「让 Codex 帮我重构 `src/auth` 并补齐单测，跑完由你审核 Diff 和构建。」

Codex 会直接从磁盘读取项目上下文，把完整终端日志落盘到 `~/.project-boards/.runs/`（**不污染主会话 Token**），跑完后只返回精简摘要和 `git diff --stat` 并标记为 **`⏳ 待审核`**。Antigravity 审核 Diff 并验证构建后，才向你汇报完成。

<details>
<summary><b>内置护栏：盲审模式、异步排队、子会话续聊与推理档位</b></summary>

- **盲审模式 & 大 Diff 下沉审查：** 只读 Code Review（`sandbox: "read-only"`）默认启用 `contextMode: "blind"`，只喂客观硬事实以避免确认偏误。单次改动涉及 >=6 个文件时，`delegate_to_codex` 自动建议先派 `read-only` + `blind` 盲审 Worker 出精简风险报告。
- **异步排队与并发：** 默认 `mode: "async"` 后台派单并立即返回 `runId`，同工作区自动串行接力。并发传 `serial: false`（`--parallel`），同步等待传 `mode: "sync"`。
- **子会话续聊与分叉：** 使用 `worker: "<名>"` + `resume: true` 复用 `session_id` 免重复扫仓；使用 `--fork --session <UUID或线程名>`（或 `--resume --on-busy fork` 搭配 `--worktree`）安全分叉。
- **推理档位控制：** 通过 `effort: "low" | "medium" | "high"` 按任务复杂度平衡速度与深度。

</details>

## 四层共享项目公告板 & 一键跨会话交接

<p align="center">
  <a href="docs/media/four-layer-memory.jpg"><img src="docs/media/four-layer-memory.jpg" width="640" alt="agy-conductor MCP App 侧边栏面板：展示项目硬事实、约定红线、当前进度与自动化流水。"></a>
</p>

每个项目 / 任务频道对应 `~/.project-boards/<id>.md`，分为四层结构。点击面板上的 **「总结同步」** 或 **「复制交接」**，任意新开的 Antigravity 或 Codex 会话都能秒速对齐全部上下文。

| 分区 | 存放内容 | 更新语义 |
| :--- | :--- | :--- |
| **`📌 项目公告`** | 仓库地址、本机路径、PID、域名、参考文档等**客观硬事实** | 按 Key 原地更新（Upsert），未提及项永不误删 |
| **`🧭 约定与红线`** | 长期工程约束、用户偏好、验收红线 | 按 `[主题]` 原地更新，刷新进度永不覆盖 |
| **`🚦 当前任务进度`** | 目标、已完成、进行中、卡点、关键决策、下一步 | 每次同步按当前阶段刷新 |
| **`⚙️ 自动化流程记录`** | Codex 派单、部署、脚本执行流水 | 倒序追加，自动保留最近 20 条 |

## 被动命令记忆 & 跨 CLI 历史反查

`PostToolUse` 钩子会以 **0 Token 开销**自动记录跑通的编译、测试、烧录与部署命令（包括“先报错后调通”的排坑命令）到 `~/.project-boards/.verified-flows.json`。遇到不熟悉或报错的流程时，`agy-conductor history` 可一键反查已验证索引及 **Codex / Claude Code / Antigravity** 本地历史会话。

```bash
# 查看已捕获的跑通命令
node dist/cli.mjs flows --category build

# 跨 Codex / Claude / Antigravity 历史会话检索某条流程
node dist/cli.mjs history --query "test" --sources codex,claude,antigravity
```

## 可插拔一键沉淀云文档

点击面板 **「沉淀云文档」**（或运行 `sync-cloud`），可将整篇公告或单个专题（如改动说明 / 排查复盘）一键同步到云文档，并自动把链接归档到 `### 📚 参考文档`。本机已登录 `lark-cli` 时**飞书 Docx** 零配置自动启用；Notion、语雀、内部 Wiki 等平台均可通过 CLI 模板接入。

<details>
<summary><b>配置自定义云文档平台（~/.project-boards/.sync-providers.json）</b></summary>

```json
{
  "defaultProvider": "my-wiki",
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

支持占位符：`{{title}}`、`{{file}}`、`{{docId}}`、`{{docUrl}}`、`{{boardId}}`。

</details>

## 速查参考

<details>
<summary><b>常用 CLI 命令速查</b>（<code>agy-conductor</code> / <code>node dist/cli.mjs</code>）</summary>

```bash
# 列出所有项目频道
agy-conductor list

# 获取频道 .md 路径与可直接发给新会话的交接提示词
agy-conductor path --board <id> --prompt

# 派单给本地 Codex（默认异步、同工作区串行）
agy-conductor delegate --board <id> --task "审查并优化错误处理" --worker audit --effort low --sandbox read-only --context-mode blind
agy-conductor delegate --board <id> --task "继续刚才的模块补齐单测" --worker audit --resume --mode async

# 查看所有后台 / 历史子会话状态与摘要
agy-conductor workers --workspace /path/to/repo

# 汇总最近保留的 200 次已完成派单，可组合筛选；Token 仅累计有 usage 的派单
agy-conductor stats [--board <id>] [--conversation <id>] [--worker <name>] [--workspace <dir>] [--days <n>] [--json]

# 显式同步进度
agy-conductor progress --board <id> --goal "完成联调" --completed "接口开发" --next "回归测试" --prompt

# 关联跨项目本机路径与 Git 仓库
agy-conductor link --board <id> --name "backend" --path "/path/to/backend" --git "https://github.com/org/backend"

# 查看已验证流程 / 跨 CLI 历史反查
agy-conductor flows --workspace /path/to/repo
agy-conductor history --query "build" --sources codex,claude,antigravity

# 同步整篇公告或专题到云文档
agy-conductor sync-cloud --board <id>
agy-conductor sync-cloud --mode topic --board <id> --title "排查复盘" --content-file ./notes.md
```

</details>

<details>
<summary><b>MCP 工具一览</b>（默认暴露 3 个核心工具 · 设置 <code>AGY_FULL_MCP_TOOLS=1</code> 开放全部 12 个）</summary>

**默认暴露（3 个核心工具）**

| 工具名 | 作用 |
| :--- | :--- |
| `open_project_board` | 打开可视化项目公告板面板 |
| `delegate_to_codex` | 派发任务给本地 Codex CLI（支持 `--worktree`、`blind`/`standard`/`full` 上下文、日志落盘与强制审核门禁） |
| `sync_context_progress` | 同步任务进度，支持 `upsertFacts`/`removeFacts`、`upsertConstraints`/`removeConstraints` 按项精准更新 |

**扩展工具（`AGY_FULL_MCP_TOOLS=1`）**

| 工具名 | 作用 |
| :--- | :--- |
| `search_agent_history` | 查询共享已验证流程索引，并跨 Codex / Claude / Antigravity 历史会话反查跑通的命令 |
| `link_project_to_board` | 将多个关联项目的本机路径与 Git 地址挂到同一个频道 |
| `log_workflow_event` | 向 `⚙️ 自动化流程记录` 追加一条精简流水 |
| `sync_to_cloud_doc` | 同步整篇公告或专题到飞书 Docx / 自定义云文档 CLI |
| `list_project_boards` / `get_project_board` / `save_project_board` / `bind_project_board` / `delete_project_board` | 频道基础管理与会话 / 目录绑定 |

</details>

<details>
<summary><b>数据存放、隐私脱敏与构建产物</b></summary>

- **100% 本地优先：** 所有频道与索引存放在 `~/.project-boards/`（可通过 `--data-dir` 或 `PROJECT_BOARD_DATA_DIR` 自定义），不经过任何第三方中转服务。
- **隐私与脱敏：** 被动流程捕获会自动丢弃包含 `password`、`token`、`secret`、`Bearer` 等敏感关键词的命令，并将绝对路径脱敏为 `<path>`。
- **开发构建：** 运行 `npm run build` 生成三个单文件产物：`dist/server.mjs`（MCP Server）、`dist/app.html`（MCP App 界面）、`dist/cli.mjs`（CLI）。

</details>

<p align="center">⭐ 如果这个项目对你有帮助，<b>点个 Star 让更多人看到它。</b></p>
