---
name: pinboard
description: 打开和管理 agy-conductor 项目公告板与跨 AI / 跨会话上下文同步频道（Antigravity 与 Codex 实时共享 ~/.project-boards/*.md），支持同步当前任务进度、生成交接 .md 路径、记录自动化流程与一键沉淀云文档。
---

# agy-conductor（Agent CLI 编排器与跨 AI 共享项目公告板）

使用 agy-conductor 的 `pinboard` MCP 工具读写本地共享目录（`~/.project-boards/*.md`）中的项目公告与上下文频道，实现 Antigravity 与 Codex 实时同步：

- **打开公告板**：调用 `open_project_board`，传入当前工作区 `workspace`（如有）与会话上下文。
- **列出 / 读取公告**：执行 CLI `agy-conductor list` 或 `agy-conductor get --board <id>`。
- **总结并同步进度（输出交接 .md 路径）**：调用 `sync_context_progress`，提炼当前目标、已完成、进行中、关键决策与下一步，并把返回的本地 `.md` 路径与交接提示词直接发给用户。
- **跨项目关联**：执行 CLI `agy-conductor link`，将本机路径、GitLab 链接与说明写入置顶公告。
- **沉淀专题云文档**：执行 CLI `agy-conductor sync-cloud`（支持 `mode: "board"` 整篇公告，或 `mode: "topic"` 专题云文档并自动归档到参考文档）。
- **自动化流程记录**：完成发布/部署/批处理后执行 CLI `agy-conductor log` 追加精简记录。

## 极简 MCP、自动记忆与 CLI

默认模型只见 3 个 MCP 工具：`open_project_board`（唯一面板入口）、`delegate_to_codex`（blind/standard/full 上下文与强制主 Agent 审核）、`sync_context_progress`（进度及硬事实、约定红线按项 Upsert）。app-only 工具仅供面板内部调用，所有按钮功能保留。服务器启动环境设置 `AGY_FULL_MCP_TOOLS=1` 可恢复全部 12 个模型工具。

Antigravity SessionStart 自动按工作区精确匹配频道，注入公告硬事实、约定红线、当前进度及最近 5 条已验证命令；上下文最多 1500 字符，无匹配返回 `{}`，异常静默退出。路径与敏感内容过滤后注入。PostToolUse 被动捕获跑通命令到 `.verified-flows.json`，工作区哈希匹配，跨会话复用；Codex 安装保留其 PostToolUse 捕获。

其余操作统一使用全功能 CLI（未安装命令时用 `node <repo>/dist/cli.mjs`）：`agy-conductor list`、`get --board <id>`、`save --input <JSON文件>`（SaveBoardInput，含 title/content）、`bind --board <id> --conversation <会话ID> --workspace <目录>`、`delete --board <id>`、`log --board <id> --flow <流程> --result <结果>`、`link --board <id> --name <名称> --path <目录>`、`sync-cloud --board <id>`、`history --workspace <目录> --query build`、`flows --workspace <目录>`。专题云文档：`sync-cloud --mode topic --board <id> --title <标题> --content-file <Markdown文件>`；已有文档加 `--doc <URL或token>`。CLI 参数按 shell 规则引用，敏感信息不落盘。

## 主从分工与委派

派单前成本闸门：1~3 步轻活（如新建单表、改 1~2 个小文件且改动少于 50 行、简单 API/MCP 调用）由主 Agent 直接完成更省 Token。多文件改动、长文档、全仓扫描、多轮构建或测试、独立盲审再派给 Codex。

当前会话入口是主 Agent，负责对齐需求、拆解派单、审核 Diff 与质量、精简汇报。批量编码、重构、补单测和深度审计优先通过 `delegate_to_codex` 派给被控 CLI。

大任务用 `mode: "async"`，独立任务可并发派发，凭 `runId` 和 `action: "status"` 查询进度。续聊时传同一 `worker` 和 `resume: true`，按复杂度选 `effort: "low" | "medium" | "high"`。子 Agent 执行完毕只交付待审核结果，由主 Agent 核对 Diff 和验证结果后验收。


## 四层记忆、按项 Upsert 与盲审

- **📌 项目公告**：客观硬事实，内含关联项目与参考文档；`upsertFacts` 接收键值对象或 `{key,value}` 数组，按 Key 忽略大小写和中英文冒号原位更新，新项追加，未提及项保留；`removeFacts` 显式删除。
- **🧭 约定与红线**：长期约束、用户偏好、验收红线；`upsertConstraints` 接收 `{topic,rule}` 或字符串，保存为 `- [主题] 规则内容`，主题忽略大小写原位更新，无主题按完整文本去重；`removeConstraints` 按主题名或完整条目显式删除。刷新进度永不覆盖此层。
- **🚦 当前任务进度**：目标、完成项、进行项、卡点、决策与下一步。
- **⚙️ 自动化流程记录**：精简执行流水，保留最近 N 条；交接页脚独立于四层记忆。

`announcementNote` 与兼容字段 `pinnedNote` 中的 `Key: Value` 行也按键 Upsert。显式删除优先于同次 Upsert；旧文件缺少约定区无需迁移。调用前做反噪音过滤：寒暄、临时报错、未验证猜测不落盘；调用后检查工具返回的回读校验摘要。

委派时可传 `contextMode: "blind" | "standard" | "full"`（CLI：`--context-mode`）：`blind` 只注入公告硬事实、关联项目与参考文档；`standard` 再加约定与进度；`full` 注入全文。默认只读沙盒用 `blind`，其他用 `standard`。子 Agent 只读选定频道上下文，不读取被剥离的记忆层、不直接修改公告主体；主 Agent 审核验收后再落盘。此隔离控制提示词，文件权限仍由 sandbox 决定。
