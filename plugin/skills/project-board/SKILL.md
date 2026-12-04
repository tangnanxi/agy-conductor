---
name: project-board
description: 使用 agy-conductor 管理类似飞书群公告的项目信息板与跨 AI / 跨会话上下文同步频道（记录跨项目的本机路径、GitLab 链接、PID、文档、域名、当前任务进度与自动化流程记录），并支持输出本地 .md 路径供新会话（Antigravity / Codex 等）一键接力。当用户提到“打开项目公告”“本对话公告”“群公告”“绑定公告”“关联项目到频道”“同步当前进度”“保存上下文”“生成交接文档/md路径”“总结并转发”或发来 `~/.project-boards/*.md` 路径时激活。
---

# agy-conductor（Agent CLI 编排器与跨 AI 共享项目公告板）

使用 agy-conductor 的 `project-board` MCP 工具读写本地共享目录（`~/.project-boards/*.md`）中的项目公告/上下文频道。每个频道对应一个结构化、省 Token 的本地 `.md` 文件，包含置顶「📌 项目公告」「🔗 关联项目」「🚦 当前任务进度」「⚙️ 自动化流程记录」与「🔁 跨会话接力说明」。

## 关键约定：始终传入当前对话与工作区上下文
调用 `open_project_board`、`get_project_board`、`save_project_board`、`bind_project_board`、`sync_context_progress`、`log_workflow_event`、`link_project_to_board` 时，**务必传入当前对话的 `conversationId`**（即系统上下文中的 Conversation ID），如果当前有活动工作区目录，同时传入 `workspace` 绝对路径。

## 四大核心场景

### 1. 显式保存当前任务进度与生成交接 `.md` 路径
当用户说“同步进度”“保存上下文”“总结并转发”“生成交接”，或点击面板「⚡ 同步进度」按钮时：
- 调用 `sync_context_progress`，提炼当前会话的 `goal`、`completed`、`inProgress`、`blockers`、`decisions`、`nextSteps`（保持精简以节省 Token），并传入 `source: "Antigravity"`（或其他当前客户端名）。
- 如果本会话新增了需要长期记住的项目信息（PID、本机路径、GitLab 链接、参考文档、预发/线上域名等），一并通过 `projects`、`docs` 或 `announcementNote`（推荐扁平 `Key: Value` 飞书群公告风格）写入置顶「📌 项目公告」内（绝不覆盖已有公告）。
- **必须向用户直接输出返回的本地 `.md` 绝对路径与交接提示词**，方便用户发给新会话（Antigravity 新对话或 Codex）。

### 2. 自动化流程完成后自动记录
每当完成一项自动化流程（如构建发布、脚本批处理、跨仓同步、提 MR/PR、自动化测试/部署等）：
- 主动调用 `log_workflow_event`，用精简的一句话记录 `flow`（流程名）与 `result`（核心产出），传入 `source` 与 `project`。
- 外部脚本或 Hook 也可直接调用 `pinboard log --board <id> --flow "<流程名>" --result "<结果>"`（或 `node <repo>/dist/cli.mjs log ...`）。

### 3. 跨项目手动关联到同一个上下文频道
当用户希望将多个项目挂到同一个频道（记录本机路径、GitLab 链接与说明）时：
- 调用 `link_project_to_board({ boardId, name, localPath, gitUrl, notes, conversationId, workspace })`，系统会自动写入置顶「关联项目」区并同步到 `workspaces`。

### 4. 新会话收到 `.md` 路径接力
当用户直接发来一个 `~/.project-boards/<id>.md` 路径时：
- 先读取该 `.md` 文件对齐全部提炼上下文（项目公告、关联项目、当前进度、流程记录）。
- 顺手调用 `bind_project_board({ boardId, conversationId, workspace })` 将当前新会话绑定到该频道，确保后续进度与流程记录无缝回写到同一份 `.md`。

### 5. 指挥 Codex 执行 + Antigravity 强制审核验收（禁止纯 Codex 闭环）
当用户说“让 Codex 去改 / 派给 Codex / 叫 Codex review / 交给 Codex 跑测试”时：
- **派活**：调用 `delegate_to_codex`，传入清晰精简的 `task`、`boardId`（或当前 `conversationId`）、`workspace`、`sandbox`（改代码用 `workspace-write`，纯 Review 用 `read-only`）以及并行隔离时传 `useWorktree: true`。
- **强制审核闭环（CRITICAL）**：`delegate_to_codex` 返回的状态只是 `⏳ 待审核`，**严禁直接把 Codex 的摘要当成最终完成结果转述给用户**！主 Agent（Antigravity）必须完成以下 3 步验收：
  1. **审 Diff**：查看返回的变更文件清单与关键改动（必要时读改过的文件或 `git diff`），确认没有越界改动、安全隐患或风格偏差。
  2. **亲测验证**：亲自执行构建/测试或核对关键输出。
  3. **定夺放行**：审核通过后再调用 `sync_context_progress` 盖章定稿并向用户汇报；若不通过，由 Antigravity 亲自微调修复或明确指出问题打回给 Codex 重做。
