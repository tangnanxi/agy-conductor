# agy-conductor

> **只和一个主 Agent（Antigravity）对话，由它统一指挥 Codex 等其他 Agent CLI 干活，并共享同一份低 Token 本地项目记忆。**

如果你平时同时在用 **Antigravity**、**Codex**、**Claude Code** 或 **Cursor**，大概率遇到过这 3 个痛点：
1. **窗口切到头晕**：要在多个 AI 窗口之间来回复制需求、代码进度和报错信息。
2. **上下文越聊越贵、越聊越笨**：单个对话聊久了 Token 暴涨，重开新会话又要从头把项目背景讲一遍。
3. **经验不互通**：在 Codex 旧会话里好不容易跑通的编译/烧录/测试命令，切到 Antigravity 后它不知道，又重新踩一遍坑。

**`agy-conductor`** 用一个轻量 MCP App + 本地 Markdown 共享层 + Hook 钩子，把这些一次性打通：

```text
                你（只需和一个主控对话）
                          │
                          ▼
             ┌─────────────────────────┐
             │   Antigravity（主控）    │  ← 规划需求、拆任务、审 Diff、最终验收
             └───────────┬─────────────┘
                         │ 共享本地目录 ~/.project-boards/
          ┌──────────────┼──────────────┐
          ▼              ▼              ▼
   📌 共享项目公告    ⚡ 派单给子 CLI    🔁 被动流程捕获
  (*.md 四层记忆)   (codex exec 干重活)  (PostToolUse 0 Token)
   • 客观硬事实      • 自动读 .md 省 Token • 自动记住跑通的构建/测试命令
   • 约定与红线      • 支持 worktree 隔离  • 跑不通时跨 Codex/Claude/
   • 当前进度        • 强制主 Agent 审核     Antigravity 历史会话反查
   • 执行流水
```

---

## 极简 MCP、自动记忆与 CLI

默认模型只见 3 个 MCP 工具：`open_project_board`（唯一面板入口）、`delegate_to_codex`（blind/standard/full 上下文与强制主 Agent 审核）、`sync_context_progress`（进度及硬事实、约定红线按项 Upsert）。app-only 工具仅供面板内部调用，所有按钮功能保留。服务器启动环境设置 `AGY_FULL_MCP_TOOLS=1` 可恢复全部 12 个模型工具。

Antigravity SessionStart 自动按工作区精确匹配频道，注入公告硬事实、约定红线、当前进度及最近 5 条已验证命令；上下文最多 1500 字符，无匹配返回 `{}`，异常静默退出。路径与敏感内容过滤后注入。PostToolUse 被动捕获跑通命令到 `.verified-flows.json`，工作区哈希匹配，跨会话复用；Codex 安装保留其 PostToolUse 捕获。

其余操作统一使用全功能 CLI（未安装命令时用 `node <repo>/dist/cli.mjs`）：`agy-conductor list`、`get --board <id>`、`save --input <JSON文件>`（SaveBoardInput，含 title/content）、`bind --board <id> --conversation <会话ID> --workspace <目录>`、`delete --board <id>`、`log --board <id> --flow <流程> --result <结果>`、`link --board <id> --name <名称> --path <目录>`、`sync-cloud --board <id>`、`history --workspace <目录> --query build`、`flows --workspace <目录>`。专题云文档：`sync-cloud --mode topic --board <id> --title <标题> --content-file <Markdown文件>`；已有文档加 `--doc <URL或token>`。CLI 参数按 shell 规则引用，敏感信息不落盘。

## 快速上手（3 分钟）

### 前置条件
- **Node.js >= 20**
- 至少安装了一个客户端：**Antigravity**、**Codex Desktop / CLI**、**Claude Code** 或 **Cursor**

### 1. 克隆并一键安装

```bash
git clone https://github.com/tangnanxi/agy-conductor.git
cd agy-conductor
npm install
npm run setup
```

`npm run setup` 会自动完成构建，并探测本机 `node` 路径，为已安装的平台生成配置与自动捕获钩子（也可按需指定平台，如 `node scripts/install.mjs --target antigravity,codex`）。

### 2. 重启或刷新客户端
- **Antigravity**：刷新 MCP Servers 或重启，在右侧边栏 `+` 菜单即可看到 **`agy-conductor`** 面板。
- **Codex Desktop**：重启后在插件列表中启用，对话里可直接调用工具或使用 `$pinboard`。

### 3. 立刻验证（命令行冒烟）

```bash
# 查看已安装的频道列表
node dist/cli.mjs list

# 预览派单给 Codex（不实际运行）
node dist/cli.mjs delegate --task "检查当前仓库结构" --sandbox read-only --dry-run
```

---

## 装完怎么用？（4 个高频场景）

### 场景 1：让 Antigravity 指挥 Codex 写代码，主 Agent 把关审核
派单前成本闸门：1~3 步轻活（如新建单表、改 1~2 个小文件且改动少于 50 行、简单 API/MCP 调用）由主 Agent 直接完成更省 Token。多文件改动、长文档、全仓扫描、多轮构建或测试、独立盲审再派给 Codex。

主 Agent（当前会话入口）负责对齐需求、拆解派单、审核 Diff 与质量、精简汇报。批量编码、重构、补单测与深度审计优先派给 Codex CLI，最终由主 Agent 验收。`delegate --dry-run` 显示本机派单历史的实测均值，`stats` 显示当前筛选范围的均值。Token 和额度各自只计有实测值的派单。

不用自己切到 Codex 窗口，直接在 Antigravity 对话里说：

> 「让 Codex 帮我重构 `src/auth` 并补齐单测，跑完由你审核 Diff 和构建。」

背后会自动发生：
1. Antigravity 调用 `delegate_to_codex`，在后台启动本地 `codex exec`；
2. Codex 自动从磁盘读取项目上下文，完整终端日志落盘到 `~/.project-boards/.runs/`（**不污染主会话 Token**）；
3. Codex 跑完返回精简摘要与 `git diff --stat`，标记为 **`⏳ 待审核`**；
4. Antigravity 审核 Diff、亲自跑一遍构建/测试确认无误后，才向你汇报完成。

> **防确认偏误（盲审模式）**：做只读 Code Review / 排查 Bug 时（`sandbox: "read-only"`），默认自动使用 `contextMode: "blind"`，只给子 Agent 喂客观硬事实，屏蔽主会话的主观猜测，避免子 Agent 顺着你的猜想编理由。
>
> **一主控多子会话（提速 + 共享上下文）**：`delegate_to_codex` 同时支持 **Antigravity 主控** 与 **Codex 主控**：
> - `mode: "async"`：默认后台派单，立即返回 `runId`。同工作区按提交顺序自动接力，排队时返回 `queued` 和从 1 开始的 `queuePosition`。用 `action: "status" | "list"` 查询进度。需要并发时传 `serial: false`（CLI 用 `--parallel`），需要等待完成时传 `mode: "sync"`（CLI 用 `--mode sync`）；
> - `--fork --session <UUID或线程名>` 从目标会话创建分支。续聊时默认 `--on-busy block`，检测到运行中的 Worker 或活跃会话日志就停止。使用 `--resume --on-busy fork` 可在遇忙时自动分叉，并行改代码时搭配 `--worktree`。
> - `worker: "<名>"` + `resume: true`：按角色名持久化 `session_id` 并续聊同一个子会话，免重复扫全仓；
> - `effort: "low" | "medium" | "high"`：简单任务降档到 `low` 提速，复杂重构用 `high`；
> - 所有 `standard`/`full` 子会话自动共享同一份频道 `.md` 与 `.verified-flows.json` 最近跑通命令。

---

### 场景 2：用共享项目公告板省 Token & 一键跨会话交接
每个项目/任务频道对应 `~/.project-boards/<id>.md`，结构像飞书群公告一样清爽，共分四层：

| 分区 | 放什么 | 更新方式 |
|---|---|---|
| **`📌 项目公告`** | 仓库地址、本机路径、PID、域名、参考文档等**客观硬事实** | 按 Key 原地更新（Upsert），未提及项永不误删 |
| **`🧭 约定与红线`** | 长期工程约束、用户偏好、验收红线（如 `- [发布] 禁止本机直推`） | 按 `[主题]` 原地更新或显式废止，刷新进度永不覆盖 |
| **`🚦 当前任务进度`** | 目标、已完成、进行中、卡点、关键决策、下一步 | 每次同步按当前阶段刷新 |
| **`⚙️ 自动化流程记录`** | Codex 派单、部署、脚本执行流水 | 倒序追加，自动保留最近 20 条 |

- **同步进度**：对 AI 说「同步当前进度」，或点击右侧面板 **「总结同步」**；
- **换新对话接力**：点击面板 **「复制交接」**，把生成的一句话 + `.md` 路径发给新会话（Antigravity 或 Codex），新会话读这一个文件即可秒速对齐全部上下文。

---

### 场景 3：自动记住跑通的命令，跑不通时跨 CLI 反查历史
- **被动捕获（0 手动、0 Token）**：安装后自动挂接 `PostToolUse` 钩子。你在 Codex / Claude Code / Antigravity 里跑通的编译、测试、烧录、部署命令（以及“先报错后来调通”的排坑命令），会自动去噪并写入 `~/.project-boards/.verified-flows.json`。
- **历史兜底（CLI `agy-conductor history`）**：当某个流程不熟悉或首次报错时，AI 会先查已验证索引，再只读反查 **Codex / Claude Code / Antigravity** 近期本地历史会话里跑通的命令，不再重复踩坑。

```bash
# 查看已捕获的跑通命令
node dist/cli.mjs flows --category build

# 跨 Codex / Claude / Antigravity 历史会话检索某条流程
node dist/cli.mjs history --query "test" --sources codex,claude,antigravity
```

---

### 场景 4：一键沉淀云文档（可插拔，不绑死平台）
点击面板 **「沉淀云文档」**，可将整篇公告或某个专题（如“本次改动说明 / 排查复盘”）一键同步到云文档，并自动把链接归档到 `### 📚 参考文档`：
- **飞书用户**：本机已登录 `lark-cli` 时自动识别启用，零配置即可同步飞书 Docx；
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

构建后可使用 `node dist/cli.mjs`（全局安装后支持 `agy-conductor` / `pinboard` / `project-board`）：

```bash
# 列出所有项目频道
agy-conductor list

# 获取频道 .md 路径与可直接发给新会话的交接提示词
agy-conductor path --board <id> --prompt

# 派单给本地 Codex（默认异步，同工作区串行；支持 --parallel、--mode sync、--worker/--resume 续聊、--effort low|medium|high 调速）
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

# 同步到云文档
agy-conductor sync-cloud --board <id>
```

---

## MCP 工具一览（除 3 个核心工具外须启用兼容开关）

| 工具名 | 作用 |
|---|---|
| `delegate_to_codex` | 派发任务给本地 Codex CLI（支持 `--worktree`、`contextMode: blind/standard/full`、日志落盘与强制审核门禁） |
| `search_agent_history` | 查询共享已验证流程索引，并跨 Codex / Claude / Antigravity 历史会话反查跑通的命令 |
| `open_project_board` | 打开可视化项目公告板面板 |
| `sync_context_progress` | 同步任务进度，支持 `upsertFacts`/`removeFacts`、`upsertConstraints`/`removeConstraints` 按项精准更新 |
| `link_project_to_board` | 将多个关联项目的本机路径与 Git 地址挂到同一个频道 |
| `log_workflow_event` | 向 `⚙️ 自动化流程记录` 追加一条精简流水 |
| `sync_to_cloud_doc` | 同步整篇公告或专题到飞书 Docx / 自定义云文档 CLI |
| `list_project_boards` / `get_project_board` / `save_project_board` / `bind_project_board` / `delete_project_board` | 频道基础管理与会话/目录绑定 |

---

## 数据存放与安全说明

- **100% 本地优先**：所有频道与索引存放在 `~/.project-boards/`（可通过 `--data-dir` 或 `PROJECT_BOARD_DATA_DIR` 自定义），不经过任何第三方中转服务。
- **隐私与脱敏**：被动流程捕获会自动丢弃包含 `password`、`token`、`secret`、`Bearer` 等敏感关键词的命令，并将绝对路径脱敏为 `<path>`。
- **开发构建**：运行 `npm run build` 生成三个单文件产物：`dist/server.mjs`（MCP Server）、`dist/app.html`（MCP App 界面）、`dist/cli.mjs`（CLI）。
