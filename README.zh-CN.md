# agy-conductor

<p align="left">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="left">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white" alt="Node.js >= 20" />
  <img src="https://img.shields.io/badge/Protocol-MCP-111827" alt="MCP Protocol" />
  <img src="https://img.shields.io/badge/Architecture-Local--First-0f766e" alt="Local-First" />
  <img src="https://img.shields.io/badge/Clients-Antigravity%20%7C%20Codex%20%7C%20Claude%20Code%20%7C%20Cursor-2563eb" alt="Supported Clients" />
</p>

> **单主控多 Agent 编排引擎**：只和一个主 Agent（Antigravity）对话，由它统一指挥 Codex 等其他 Agent CLI 干重活，共享同一份低 Token 本地项目记忆与强制审核门禁。

---

## 为什么需要 `agy-conductor`？

同时使用 **Antigravity**、**Codex**、**Claude Code** 或 **Cursor** 时，高频痛点往往集中在三处：

1. **窗口切换割裂**：需求、代码进度与报错信息需要在多个 AI 窗口间反复复制粘贴。
2. **上下文膨胀失真**：单会话越聊越贵、越聊越笨；重开新会话又要从头交代项目背景。
3. **排坑经验无法复用**：在 Codex 旧会话里跑通的编译 / 烧录 / 测试命令，切到另一个客户端后又得重新踩坑。

**`agy-conductor`** 通过 **轻量 MCP App + 本地 Markdown 四层记忆 + 生命周期 Hook** 一次性打通：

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
   • 约定与红线      • 支持 worktree 隔离  • 跑不通时跨 Codex / Claude /
   • 当前进度        • 强制主 Agent 审核     Antigravity 历史会话反查
   • 执行流水
```

---

## 核心工程特性

| 维度 | 设计方案 | 解决的问题 |
|---|---|---|
| **极简 MCP 暴露面** | 默认仅暴露 **3 个核心工具**（`open_project_board` / `delegate_to_codex` / `sync_context_progress`）；支持 `AGY_FULL_MCP_TOOLS=1` 展开全部 12 个工具 | 极大降低 Tool Schema 对主会话 Context Window 的占用 |
| **防确认偏误（盲审）** | 只读评审 / 排查（`sandbox: "read-only"`）默认启用 `contextMode: "blind"`，仅向子 Agent 注入客观硬事实 | 屏蔽主会话主观猜测，提升 Code Review 与 Bug 定位客观性 |
| **异步排队与隔离** | 默认后台异步派单（`mode: "async"`），同工作区自动**串行排队**；支持 `serial: false` 并发、`--worktree` 隔离及 `--on-busy fork` 自动分叉 | 防止多会话同时改写同一仓库造成文件竞争与状态覆盖 |
| **自动会话记忆** | `SessionStart` 钩子按工作区精确匹配频道，自动注入硬事实、红线、进度与最近 5 条已验证命令（≤ 1500 字符，自动脱敏） | 新开会话零成本恢复上下文，避免重复介绍项目 |
| **0 Token 被动捕获** | `PostToolUse` 钩子自动去噪记录跑通的构建 / 测试 / 部署命令至 `.verified-flows.json` | 跨 Antigravity / Codex / Claude Code 复用已验证命令，不消耗额外 Token |
| **全功能 CLI & 可观测** | 统一由 `agy-conductor` 承接管理、检索与 `stats`（最近 200 次派单耗时与 Token 统计） | 兼顾可视化面板操作与脚本化/自动化编排 |

---

## 3 分钟快速上手

### 前置条件
- **Node.js >= 20**
- 至少安装一个支持的客户端：**Antigravity**、**Codex Desktop / CLI**、**Claude Code** 或 **Cursor**

### 1. 克隆并一键配置

```bash
git clone https://github.com/tangnanxi/agy-conductor.git
cd agy-conductor
npm install
npm run setup
```

`npm run setup` 会自动完成构建、探测本机 `node` 路径，并为已安装的客户端生成 MCP 配置与自动捕获钩子。也可按需指定目标平台：

```bash
node scripts/install.mjs --target antigravity,codex
```

### 2. 启用客户端插件
- **Antigravity**：刷新 MCP Servers 或重启，在右侧边栏 `+` 菜单打开 **`agy-conductor`** 面板。
- **Codex Desktop**：重启后在插件列表中启用，对话中可直接调用工具或使用 `$pinboard`。

### 3. 命令行冒烟验证

```bash
# 查看已配置的频道列表
node dist/cli.mjs list

# 预览派单给 Codex（仅演练，不实际执行）
node dist/cli.mjs delegate --task "检查当前仓库结构" --sandbox read-only --dry-run
```

---

## 4 个核心工作流场景

### 场景 1：主控拆单 + Codex 干重活 + 强制审核门禁
为节省主会话 Token，主 Agent 聚焦于对齐需求、拆解派单、审核 Diff 与精简汇报；全仓扫描、批量编码、重构、补单测与深度审计优先派给 Codex CLI 执行。

在 Antigravity 对话中直接输入：
> 「让 Codex 帮我重构 `src/auth` 并补齐单测，跑完由你审核 Diff 和构建。」

**底层自动执行链路：**
1. 主控调用 `delegate_to_codex`，在后台拉起本地 `codex exec`；
2. Codex 直接从磁盘读取项目上下文，完整终端日志落盘至 `~/.project-boards/.runs/`（**不污染主会话 Token**）；
3. 执行完毕后仅返回精简摘要与 `git diff --stat`，状态标记为 **`⏳ 待审核`**；
4. 主控审核 Diff 并亲自验证构建 / 测试通过后，再向你汇报完成。

<details>
<summary>查看派单进阶控制能力（盲审 / 排队 / 续聊分叉 / 推理档位）</summary>

- **盲审模式**：`sandbox: "read-only"` 默认开启 `contextMode: "blind"`，只喂客观硬事实。
- **异步排队与并发**：默认 `mode: "async"` 立即返回 `runId`，同工作区按提交顺序自动串行接力（返回 `queued` 与 `queuePosition`）；并发传 `serial: false`（CLI 用 `--parallel`），同步等待传 `mode: "sync"`。
- **子会话续聊与分叉**：`worker: "<名>"` + `resume: true` 按角色持久化 `session_id` 续聊，免重复扫全仓；`--fork --session <UUID或线程名>` 可从指定会话分叉。续聊默认 `--on-busy block` 防冲突，`--resume --on-busy fork` 遇忙自动分叉（并行改代码建议搭配 `--worktree`）。
- **推理档位控制**：通过 `effort: "low" | "medium" | "high"` 按任务复杂度平衡速度与深度。

</details>

---

### 场景 2：四层 Markdown 共享记忆 & 一键跨会话交接
每个项目 / 任务频道对应 `~/.project-boards/<id>.md`，结构化分层避免信息互相覆盖：

| 分区 | 存储内容 | 更新策略 |
|---|---|---|
| **`📌 项目公告`** | 仓库地址、本机路径、PID、域名、参考文档等**客观硬事实** | 按 Key 原地 Upsert，未提及项永不误删 |
| **`🧭 约定与红线`** | 长期工程约束、用户偏好、验收红线（如 `- [发布] 禁止本机直推`） | 按 `[主题]` 原地更新或显式废止，刷新进度永不覆盖 |
| **`🚦 当前任务进度`** | 目标、已完成、进行中、卡点、关键决策、下一步 | 每次同步按当前阶段刷新 |
| **`⚙️ 自动化流程记录`** | Codex 派单、部署、脚本执行流水 | 倒序追加，自动保留最近 20 条 |

- **同步进度**：对 AI 说「同步当前进度」，或点击右侧面板 **「总结同步」**；
- **换新会话接力**：点击面板 **「复制交接」**，将生成的一句话 + `.md` 路径发给新会话（Antigravity / Codex），秒速对齐上下文。

---

### 场景 3：0 Token 自动记住跑通命令 & 跨 CLI 历史反查
- **被动捕获**：`PostToolUse` 钩子自动记录编译、测试、烧录、部署命令（含“先报错后调通”的排坑命令）到 `~/.project-boards/.verified-flows.json`。
- **历史兜底**：遇到首次报错或不熟悉的流程时，先查已验证索引，再只读反查 **Codex / Claude Code / Antigravity** 近期本地历史会话。

```bash
# 查看已捕获的构建类跑通命令
node dist/cli.mjs flows --category build

# 跨 Codex / Claude / Antigravity 历史会话检索流程
node dist/cli.mjs history --query "test" --sources codex,claude,antigravity
```

---

### 场景 4：可插拔云文档沉淀（不绑死平台）
点击面板 **「沉淀云文档」**（或执行 `sync-cloud`），可将整篇公告或单个专题（如“改动说明 / 排查复盘”）一键同步到云文档，并自动将链接归档至 `### 📚 参考文档`：

- **飞书用户**：本机已登录 `lark-cli` 时自动识别启用，零配置同步飞书 Docx。
- **Notion / 语雀 / 内部 Wiki**：在 `~/.project-boards/.sync-providers.json` 配置任意 CLI 模板即可接入（支持 `{{title}}`、`{{file}}`、`{{docId}}`、`{{docUrl}}`、`{{boardId}}` 占位符）。

<details>
<summary>查看自定义云文档 Provider 配置示例</summary>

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

</details>

---

## 常用 CLI 速查

构建后可使用 `node dist/cli.mjs`（全局安装后支持 `agy-conductor` / `pinboard` / `project-board`）：

```bash
# 1. 频道与交接
agy-conductor list
agy-conductor path --board <id> --prompt
agy-conductor progress --board <id> --goal "完成联调" --completed "接口开发" --next "回归测试" --prompt
agy-conductor link --board <id> --name "backend" --path "/path/to/backend" --git "https://github.com/org/backend"

# 2. 派单、Worker 状态与统计
agy-conductor delegate --board <id> --task "审查并优化错误处理" --worker audit --effort low --sandbox read-only --context-mode blind
agy-conductor delegate --board <id> --task "继续刚才的模块补齐单测" --worker audit --resume --mode async
agy-conductor workers --workspace /path/to/repo
agy-conductor stats [--board <id>] [--conversation <id>] [--worker <name>] [--workspace <dir>] [--days <n>] [--json]

# 3. 流程记忆、历史反查与云文档同步
agy-conductor flows --workspace /path/to/repo
agy-conductor history --query "build" --sources codex,claude,antigravity
agy-conductor sync-cloud --board <id>
agy-conductor sync-cloud --mode topic --board <id> --title "排查复盘" --content-file ./notes.md
```

---

## MCP 工具一览

### 默认暴露（3 个核心工具）
| 工具名 | 作用 |
|---|---|
| `open_project_board` | 打开可视化项目公告板面板 |
| `delegate_to_codex` | 派发任务给本地 Codex CLI（支持 `--worktree`、`blind`/`standard`/`full` 上下文、日志落盘与强制审核门禁） |
| `sync_context_progress` | 同步任务进度，支持 `upsertFacts`/`removeFacts`、`upsertConstraints`/`removeConstraints` 按项精准更新 |

<details>
<summary>展开查看扩展工具（需设置 <code>AGY_FULL_MCP_TOOLS=1</code>）</summary>

| 工具名 | 作用 |
|---|---|
| `search_agent_history` | 查询共享已验证流程索引，并跨 Codex / Claude / Antigravity 历史会话反查跑通的命令 |
| `link_project_to_board` | 将多个关联项目的本机路径与 Git 地址挂到同一个频道 |
| `log_workflow_event` | 向 `⚙️ 自动化流程记录` 追加一条精简流水 |
| `sync_to_cloud_doc` | 同步整篇公告或专题到飞书 Docx / 自定义云文档 CLI |
| `list_project_boards` / `get_project_board` / `save_project_board` / `bind_project_board` / `delete_project_board` | 频道基础管理与会话 / 目录绑定 |

</details>

---

## 数据安全与开发构建

- **100% 本地优先**：所有频道与索引存放在 `~/.project-boards/`（可通过 `--data-dir` 或 `PROJECT_BOARD_DATA_DIR` 自定义），不经过任何第三方中转服务。
- **隐私自动脱敏**：被动流程捕获自动丢弃包含 `password`、`token`、`secret`、`Bearer` 等敏感关键词的命令，并将绝对路径脱敏为 `<path>`。
- **单文件构建产物**：运行 `npm run build` 生成三个单文件产物：`dist/server.mjs`（MCP Server）、`dist/app.html`（MCP App 界面）、`dist/cli.mjs`（CLI）。
