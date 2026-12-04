---
name: pinboard
description: 打开和管理 agy-conductor 项目公告板与跨 AI / 跨会话上下文同步频道（Antigravity 与 Codex 实时共享 ~/.project-boards/*.md），支持同步当前任务进度、生成交接 .md 路径、记录自动化流程与一键沉淀云文档。
---

# agy-conductor（Agent CLI 编排器与跨 AI 共享项目公告板）

使用 agy-conductor 的 `pinboard` MCP 工具读写本地共享目录（`~/.project-boards/*.md`）中的项目公告与上下文频道，实现 Antigravity 与 Codex 实时同步：

- **打开公告板**：调用 `open_project_board`，传入当前工作区 `workspace`（如有）与会话上下文。
- **列出 / 读取公告**：调用 `list_project_boards` 或 `get_project_board`。
- **总结并同步进度（输出交接 .md 路径）**：调用 `sync_context_progress`，提炼当前目标、已完成、进行中、关键决策与下一步，并把返回的本地 `.md` 路径与交接提示词直接发给用户。
- **跨项目关联**：调用 `link_project_to_board`，将本机路径、GitLab 链接与说明写入置顶公告。
- **沉淀专题云文档**：调用 `sync_to_cloud_doc`（支持 `mode: "board"` 整篇公告，或 `mode: "topic"` 专题云文档并自动归档到参考文档）。
- **自动化流程记录**：完成发布/部署/批处理后调用 `log_workflow_event` 追加精简记录。
