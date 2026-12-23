---
name: project-board
description: 使用 agy-conductor 管理类似飞书群公告的项目信息板与跨 AI / 跨会话上下文同步频道（记录跨项目的本机路径、GitLab 链接、PID、文档、域名、当前任务进度与自动化流程记录），并支持输出本地 .md 路径供新会话（Antigravity / Codex 等）一键接力。当用户提到“打开项目公告”“本对话公告”“群公告”“绑定公告”“关联项目到频道”“同步当前进度”“保存上下文”“生成交接文档/md路径”“总结并转发”或发来 `~/.project-boards/*.md` 路径时激活。
---

# agy-conductor（Agent CLI 编排器与跨 AI 共享项目公告板）

使用 agy-conductor 的 `project-board` MCP 工具读写本地共享目录（`~/.project-boards/*.md`）中的项目公告/上下文频道。每个频道对应一个结构化、省 Token 的本地 `.md` 文件，包含四层「📌 项目公告（含关联项目与参考文档）」「🧭 约定与红线」「🚦 当前任务进度」「⚙️ 自动化流程记录」及交接页脚。

## 极简 MCP、自动记忆与 CLI

默认模型只见 3 个 MCP 工具：`open_project_board`（唯一面板入口）、`delegate_to_codex`（blind/standard/full 上下文与强制主 Agent 审核）、`sync_context_progress`（进度及硬事实、约定红线按项 Upsert）。app-only 工具仅供面板内部调用，所有按钮功能保留。服务器启动环境设置 `AGY_FULL_MCP_TOOLS=1` 可恢复全部 12 个模型工具。

Antigravity SessionStart 自动按工作区精确匹配频道，注入公告硬事实、约定红线、当前进度及最近 5 条已验证命令；上下文最多 1500 字符，无匹配返回 `{}`，异常静默退出。路径与敏感内容过滤后注入。PostToolUse 被动捕获跑通命令到 `.verified-flows.json`，工作区哈希匹配，跨会话复用；Codex 安装保留其 PostToolUse 捕获。

其余操作统一使用全功能 CLI（未安装命令时用 `node <repo>/dist/cli.mjs`）：`agy-conductor list`、`get --board <id>`、`save --input <JSON文件>`（SaveBoardInput，含 title/content）、`bind --board <id> --conversation <会话ID> --workspace <目录>`、`delete --board <id>`、`log --board <id> --flow <流程> --result <结果>`、`link --board <id> --name <名称> --path <目录>`、`sync-cloud --board <id>`、`history --workspace <目录> --query build`、`flows --workspace <目录>`。专题云文档：`sync-cloud --mode topic --board <id> --title <标题> --content-file <Markdown文件>`；已有文档加 `--doc <URL或token>`。CLI 参数按 shell 规则引用，敏感信息不落盘。

## 关键约定：始终传入当前对话与工作区上下文
调用 3 个核心 MCP 工具时，**务必传入当前对话的 `conversationId`**（即系统上下文中的 Conversation ID），如果当前有活动工作区目录，同时传入 `workspace` 绝对路径。

## 四大核心场景

### 1. 显式保存当前任务进度与生成交接 `.md` 路径
当用户说“同步进度”“保存上下文”“总结并转发”“生成交接”，或点击面板「⚡ 同步进度」按钮时：
- 调用 `sync_context_progress`，提炼当前会话的 `goal`、`completed`、`inProgress`、`blockers`、`decisions`、`nextSteps`（保持精简以节省 Token），并传入 `source: "Antigravity"`（或其他当前客户端名）。
- 如果本会话新增了需要长期记住的项目信息（PID、本机路径、GitLab 链接、参考文档、预发/线上域名等），一并通过 `projects`、`docs` 或 `upsertFacts`（推荐；兼容 `announcementNote` 的扁平 `Key: Value`）按项写入「📌 项目公告」，未提及项原样保留。
- **必须向用户直接输出返回的本地 `.md` 绝对路径与交接提示词**，方便用户发给新会话（Antigravity 新对话或 Codex）。

### 2. 自动化流程完成后自动记录
每当完成一项自动化流程（如构建发布、脚本批处理、跨仓同步、提 MR/PR、自动化测试/部署等）：
- 执行 CLI `agy-conductor log`，用精简的一句话记录 `flow`（流程名）与 `result`（核心产出），传入 `source` 与 `project`。
- 外部脚本或 Hook 也可直接调用 `pinboard log --board <id> --flow "<流程名>" --result "<结果>"`（或 `node <repo>/dist/cli.mjs log ...`）。

### 3. 跨项目手动关联到同一个上下文频道
当用户希望将多个项目挂到同一个频道（记录本机路径、GitLab 链接与说明）时：
- 执行 CLI `agy-conductor link --board <id> --name <名称> --path <目录> --git <地址> --notes <说明>`，系统会自动写入置顶「关联项目」区并同步到 `workspaces`。

### 4. 新会话收到 `.md` 路径接力
当用户直接发来一个 `~/.project-boards/<id>.md` 路径时：
- 先读取该 `.md` 文件对齐全部提炼上下文（项目公告、关联项目、当前进度、流程记录）。
- 顺手执行 CLI `agy-conductor bind --board <id> --conversation <会话ID> --workspace <目录>` 将当前新会话绑定到该频道，确保后续进度与流程记录无缝回写到同一份 `.md`。

### 5. 指挥 Codex / Claude 执行 + Antigravity 静默后台唤醒与强制审核
派单前成本闸门：1~3 步轻活（如新建单表、改 1~2 个小文件且改动少于 50 行、简单 API/MCP 调用）由主 Agent 直接完成更省 Token。多文件改动、长文档、全仓扫描、多轮构建或测试、独立盲审再派给外部 CLI。

当前会话入口是主 Agent，负责对齐需求、拆解派单、审核 Diff 与质量、精简汇报。

- **Antigravity 推荐派单方式（零刷屏 + 完成自动唤醒）**：
  - 优先用 `run_command` 后台执行 `agy-conductor delegate --mode sync --workspace <目录> --sandbox <read-only|workspace-write> --task "<清晰精简指令>"`（`WaitMsBeforeAsync: 500`，需要联网访问模型时按规则放行网络，可按需加 `--runner claude`、`--effort low|medium|high`、`--fork --session <id>`）。
  - **执行期间保持静默**：命令转入后台后，主 Agent 最多用 **1 句话** 确认已派单并立刻结束本轮，**严禁用 `schedule` 定时轮询、严禁反复播报“仍在执行/等待中”**。
  - **完成瞬间自动唤醒**：子进程一退出，Antigravity 运行时会立刻唤醒主 Agent；主 Agent 随即执行审核并**主动发消息**，开头第一行明确告知用户完成状态（如 `✅ Codex 已完成并审核通过` / `❌ 执行失败`）。
- **队列/并发或 MCP 派单**：需要同工作区自动排单或无终端环境时，调用 `delegate_to_codex`（默认异步返回 `runId`，同工作区 FIFO 串行，传 `serial: false` 允许并发；支持 `forkStrategy: "auto" | "native" | "distill"` 与 `ephemeral`）。
- **强制审核验收**：子 Agent 执行成功后仅交付待审核结果，严禁子 Agent 自行闭环。主 Agent 必须完成以下 3 步验收：
  1. **审 Diff**：查看返回的变更文件清单与关键改动（必要时读改过的文件或 `git diff`），确认没有越界改动、安全隐患或风格偏差。
  2. **亲测验证**：亲自执行构建/测试或核对关键输出。
  3. **定夺放行**：审核通过后调用 `sync_context_progress` 同步结论并向用户精简汇报。未通过则列明问题，交回子 CLI 修正后复审。

## 四层记忆、按项 Upsert 与盲审

- **📌 项目公告**：客观硬事实，内含关联项目与参考文档；`upsertFacts` 接收键值对象或 `{key,value}` 数组，按 Key 忽略大小写和中英文冒号原位更新，新项追加，未提及项保留；`removeFacts` 显式删除。
- **🧭 约定与红线**：长期约束、用户偏好、验收红线；`upsertConstraints` 接收 `{topic,rule}` 或字符串，保存为 `- [主题] 规则内容`，主题忽略大小写原位更新，无主题按完整文本去重；`removeConstraints` 按主题名或完整条目显式删除。刷新进度永不覆盖此层。
- **🚦 当前任务进度**：目标、完成项、进行项、卡点、决策与下一步。
- **⚙️ 自动化流程记录**：精简执行流水，保留最近 N 条；交接页脚独立于四层记忆。

`announcementNote` 与兼容字段 `pinnedNote` 中的 `Key: Value` 行也按键 Upsert。显式删除优先于同次 Upsert；旧文件缺少约定区无需迁移。调用前做反噪音过滤：寒暄、临时报错、未验证猜测不落盘；调用后检查工具返回的回读校验摘要。

委派时可传 `contextMode: "blind" | "standard" | "full"`（CLI：`--context-mode`）：`blind` 只注入公告硬事实、关联项目与参考文档；`standard` 再加约定与进度；`full` 注入全文。默认只读沙盒用 `blind`，其他用 `standard`。子 Agent 只读选定频道上下文，不读取被剥离的记忆层、不直接修改公告主体；主 Agent 审核验收后再落盘。此隔离控制提示词，文件权限仍由 sandbox 决定。

## 已验证流程与历史反查
执行不熟悉的构建、测试、烧录、部署流程前或首次报错时，优先执行 CLI `agy-conductor history`（--query/--workspace/--sources/--category/--limit）。先返回共享已验证索引，再只读扫描 Codex、Claude、Antigravity 最近各 40 份历史；仅返回已成功命令，不执行历史命令。CLI：`agy-conductor flows --category build`、`agy-conductor history --query build --sources codex,claude`。
安装 Codex/Antigravity 时幂等合并 PostToolUse 捕获钩子；支持 Claude Bash payload，Claude 可手动注册同一钩子。索引位于数据目录 `.verified-flows.json`，每工作区 15 条、最多 60 工作区；工作区以哈希匹配，命令绝对路径替换为 `<path>`，敏感词命令整条丢弃。路径占位符需人工补全。
