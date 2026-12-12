# antigravity-conductor

[English](./README.md) | **简体中文**

> **只和一个主 Agent（Antigravity）对话，由它统一指挥 Codex 等其他 Agent CLI 干活，并共享同一份低 Token 本地项目记忆与强制审核门禁。**

如果你平时同时在用 **Antigravity**、**Codex**、**Claude Code** 或 **Cursor**，大概率遇到过这 3 个痛点：
1. **窗口切到头晕**：要在多个 AI 窗口之间来回复制需求、代码进度和报错信息。
2. **上下文越聊越贵、越聊越笨**：单个对话聊久了 Token 暴涨，重开新会话又要从头把项目背景讲一遍。
3. **经验不互通**：在 Codex 旧会话里好不容易跑通的编译 / 烧录 / 测试命令，切到 Antigravity 后它不知道，又重新踩一遍坑。

**`antigravity-conductor`** 用一个轻量 **MCP App + 本地 Markdown 共享层 + Hook 钩子**，把这些一次性打通：

```text
                你（只需和一个主控对话）
                          │
                          ▼
             ┌─────────────────────────┐
             │   Antigravity（主控）    │ ← 规划需求、拆任务、审 Diff、最终验收
             └───────────┬─────────────┘
                         │ 共享本地目录 ~/.project-boards/
          ┌──────────────┼──────────────┐
          ▼              ▼              ▼
   📌 共享项目公告    ⚡ 派单给子 CLI    🔁 被动流程捕获
  (*.md 四层记忆)   (codex exec 干重活)  (PostToolUse · 0 Token)
   • 客观硬事实      • 自动读 .md 省 Token • 自动记住跑通的构建/测试命令
   • 约定与红线      • 支持 worktree 隔离  • 跑不通时跨 Codex/Claude/
   • 当前进度        • 强制主 Agent 审核     Antigravity 历史会话反查
   • 执行流水
```

---

## 核心设计

- **极简 MCP 暴露面（低 Token 开销）**：默认只向模型暴露 **3 个核心工具**——`open_project_board`（面板入口）、`delegate_to_codex`（支持 `blind`/`standard`/`full` 上下文与强制审核门禁）、`sync_context_progress`（进度与硬事实 / 约定红线按项 Upsert）。app-only 工具仅供面板内部调用，所有按钮功能完整保留；如需恢复全部 12 个模型工具，启动时设置 `AGY_FULL_MCP_TOOLS=1`。
- **自动会话记忆（`SessionStart` 钩子）**：Antigravity 启动会话时按工作区精确匹配频道，自动注入硬事实、约定红线、当前进度与最近 5 条已验证命令（上限 1500 字符，路径与敏感内容自动脱敏；无匹配返回 `{}`，异常静默退出）。
- **0 Token 被动捕获（`PostToolUse` 钩子）**：在 Antigravity、Codex 或 Claude Code 中跑通的构建 / 测试 / 部署命令，自动去噪写入 `~/.project-boards/.verified-flows.json`（按工作区哈希匹配），跨会话直接复用。
- **全功能 CLI**：其余管理与检索操作统一由 `antigravity-conductor`（兼容别名 `agy-conductor` / `pinboard` / `project-board`；未全局安装时用 `node <repo>/dist/cli.mjs`）承接，参数按 shell 规则引用，敏感信息不落盘。

---

## 快速上手（3 分钟）

### 前置条件
- **Node.js >= 20**
- 至少安装了一个客户端：**Antigravity**、**Codex Desktop / CLI**、**Claude Code** 或 **Cursor**

### 1. 克隆并一键安装

```bash
git clone https://github.com/tangnanxi/antigravity-conductor.git
cd antigravity-conductor
npm install
npm run setup
```

`npm run setup` 会自动完成构建、探测本机 `node` 路径，并为已安装的平台生成配置与自动捕获钩子。也可按需指定平台：

```bash
node scripts/install.mjs --target antigravity,codex
```

### 2. 重启或刷新客户端
- **Antigravity**：刷新 MCP Servers 或重启，在右侧边栏 `+` 菜单即可打开 **`agy-conductor`** 面板。
- **Codex Desktop**：重启后在插件列表中启用，对话里可直接调用工具或使用 `$pinboard`。

### 3. 命令行冒烟验证

```bash
# 查看已安装的频道列表
node dist/cli.mjs list

# 预览派单给 Codex（不实际运行）
node dist/cli.mjs delegate --task "检查当前仓库结构" --sandbox read-only --dry-run
```

---

## 4 个高频场景

### 场景 1：让 Antigravity 指挥 Codex 写代码，主 Agent 把关审核
为节省主会话 Token，主 Agent 仅负责对齐需求、拆解派单、审核 Diff 与精简汇报；写长文档、全仓扫描、批量编码、重构、补单测与深度审计均优先派给 Codex CLI，最终由主 Agent 验收。

直接在 Antigravity 对话里说：

> 「让 Codex 帮我重构 `src/auth` 并补齐单测，跑完由你审核 Diff 和构建。」

背后会自动发生：
1. Antigravity 调用 `delegate_to_codex`，在后台启动本地 `codex exec`；
2. Codex 自动从磁盘读取项目上下文，完整终端日志落盘到 `~/.project-boards/.runs/`（**不污染主会话 Token**）；
3. Codex 跑完返回精简摘要与 `git diff --stat`，标记为 **`⏳ 待审核`**；
4. Antigravity 审核 Diff 并亲自验证构建 / 测试后，才向你汇报完成。

**内置机制与进阶能力：**
- **盲审模式 & 大 Diff 下沉审查**：只读 Code Review / 排查 Bug（`sandbox: "read-only"`）默认启用 `contextMode: "blind"`，只给子 Agent 喂客观硬事实，避免确认偏误。当单次改动涉及 >=6 个文件时，`delegate_to_codex` 会自动提示先派 `read-only` + `blind` 盲审 Worker 出精简风险报告，主 Agent 只看报告与关键片段拍板，避免大文件撑爆主会话 Token。
- **异步排队与并发**：默认 `mode: "async"` 后台派单并立即返回 `runId`，同工作区按提交顺序自动串行接力（返回 `queued` 与从 1 开始的 `queuePosition`）。并发传 `serial: false`（CLI 用 `--parallel`），同步等待传 `mode: "sync"`。
- **子会话续聊与分叉**：`worker: "<名>"` + `resume: true` 按角色持久化 `session_id` 续聊，免重复扫全仓；`--fork --session <UUID或线程名>` 可从目标会话分叉。续聊默认 `--on-busy block` 防止冲突，`--resume --on-busy fork` 可遇忙自动分叉（并行改代码时搭配 `--worktree`）。
- **推理档位控制**：通过 `effort: "low" | "medium" | "high"` 按任务复杂度平衡速度与深度。

---

### 场景 2：用共享项目公告板省 Token & 一键跨会话交接
每个项目 / 任务频道对应 `~/.project-boards/<id>.md`，共分四层：

| 分区 | 放什么 | 更新方式 |
|---|---|---|
| **`📌 项目公告`** | 仓库地址、本机路径、PID、域名、参考文档等**客观硬事实** | 按 Key 原地更新（Upsert），未提及项永不误删 |
| **`🧭 约定与红线`** | 长期工程约束、用户偏好、验收红线（如 `- [发布] 禁止本机直推`） | 按 `[主题]` 原地更新或显式废止，刷新进度永不覆盖 |
| **`🚦 当前任务进度`** | 目标、已完成、进行中、卡点、关键决策、下一步 | 每次同步按当前阶段刷新 |
| **`⚙️ 自动化流程记录`** | Codex 派单、部署、脚本执行流水 | 倒序追加，自动保留最近 20 条 |

- **同步进度**：对 AI 说「同步当前进度」，或点击右侧面板 **「总结同步」**；
- **换新对话接力**：点击面板 **「复制交接」**，把生成的一句话 + `.md` 路径发给新会话（Antigravity 或 Codex），秒速对齐全部上下文。

---

### 场景 3：自动记住跑通的命令，跑不通时跨 CLI 反查历史
- **被动捕获（0 手动、0 Token）**：`PostToolUse` 钩子自动记录编译、测试、烧录、部署命令（含“先报错后调通”的排坑命令）到 `~/.project-boards/.verified-flows.json`。
- **历史兜底（`antigravity-conductor history`）**：遇到不熟悉或首次报错的流程时，先查已验证索引，再只读反查 **Codex / Claude Code / Antigravity** 近期本地历史会话，不再重复踩坑。

```bash
# 查看已捕获的跑通命令
node dist/cli.mjs flows --category build

# 跨 Codex / Claude / Antigravity 历史会话检索某条流程
node dist/cli.mjs history --query "test" --sources codex,claude,antigravity
```

---

### 场景 4：一键沉淀云文档（可插拔，不绑死平台）
点击面板 **「沉淀云文档」**（或使用 `sync-cloud`），可将整篇公告或单个专题（如“本次改动说明 / 排查复盘”）一键同步到云文档，并自动把链接归档到 `### 📚 参考文档`：
- **飞书用户**：本机已登录 `lark-cli` 时自动识别启用，零配置同步飞书 Docx；
- **其他平台（Notion / 语雀 / 内部 Wiki 等）**：在 `~/.project-boards/.sync-providers.json` 配置任意 CLI 模板即可接入（支持 `{{title}}`、`{{file}}`、`{{docId}}`、`{{docUrl}}`、`{{boardId}}` 占位符）：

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

---

## 常用 CLI 命令速查

构建后可使用 `node dist/cli.mjs`（全局安装后支持 `antigravity-conductor` / `agy-conductor` / `pinboard` / `project-board`）：

```bash
# 列出所有项目频道
antigravity-conductor list

# 获取频道 .md 路径与可直接发给新会话的交接提示词
antigravity-conductor path --board <id> --prompt

# 派单给本地 Codex（默认异步、同工作区串行）
antigravity-conductor delegate --board <id> --task "审查并优化错误处理" --worker audit --effort low --sandbox read-only --context-mode blind
antigravity-conductor delegate --board <id> --task "继续刚才的模块补齐单测" --worker audit --resume --mode async

# 查看所有后台 / 历史子会话状态与摘要
antigravity-conductor workers --workspace /path/to/repo

# 汇总最近保留的 200 次已完成派单，可组合筛选；Token 仅累计有 usage 的派单
antigravity-conductor stats [--board <id>] [--conversation <id>] [--worker <name>] [--workspace <dir>] [--days <n>] [--json]

# 显式同步进度
antigravity-conductor progress --board <id> --goal "完成联调" --completed "接口开发" --next "回归测试" --prompt

# 关联跨项目本机路径与 Git 仓库
antigravity-conductor link --board <id> --name "backend" --path "/path/to/backend" --git "https://github.com/org/backend"

# 查看已验证流程 / 跨 CLI 历史反查
antigravity-conductor flows --workspace /path/to/repo
antigravity-conductor history --query "build" --sources codex,claude,antigravity

# 同步整篇公告或专题到云文档
antigravity-conductor sync-cloud --board <id>
antigravity-conductor sync-cloud --mode topic --board <id> --title "排查复盘" --content-file ./notes.md
```

---

## MCP 工具一览

### 默认暴露（3 个核心工具）
| 工具名 | 作用 |
|---|---|
| `open_project_board` | 打开可视化项目公告板面板 |
| `delegate_to_codex` | 派发任务给本地 Codex CLI（支持 `--worktree`、`blind`/`standard`/`full` 上下文、日志落盘与强制审核门禁） |
| `sync_context_progress` | 同步任务进度，支持 `upsertFacts`/`removeFacts`、`upsertConstraints`/`removeConstraints` 按项精准更新 |

### 扩展工具（需设置 `AGY_FULL_MCP_TOOLS=1`）
| 工具名 | 作用 |
|---|---|
| `search_agent_history` | 查询共享已验证流程索引，并跨 Codex / Claude / Antigravity 历史会话反查跑通的命令 |
| `link_project_to_board` | 将多个关联项目的本机路径与 Git 地址挂到同一个频道 |
| `log_workflow_event` | 向 `⚙️ 自动化流程记录` 追加一条精简流水 |
| `sync_to_cloud_doc` | 同步整篇公告或专题到飞书 Docx / 自定义云文档 CLI |
| `list_project_boards` / `get_project_board` / `save_project_board` / `bind_project_board` / `delete_project_board` | 频道基础管理与会话 / 目录绑定 |

---

## 数据存放与安全说明

- **100% 本地优先**：所有频道与索引存放在 `~/.project-boards/`（可通过 `--data-dir` 或 `PROJECT_BOARD_DATA_DIR` 自定义），不经过任何第三方中转服务。
- **隐私与脱敏**：被动流程捕获会自动丢弃包含 `password`、`token`、`secret`、`Bearer` 等敏感关键词的命令，并将绝对路径脱敏为 `<path>`。
- **开发构建**：运行 `npm run build` 生成三个单文件产物：`dist/server.mjs`（MCP Server）、`dist/app.html`（MCP App 界面）、`dist/cli.mjs`（CLI）。
