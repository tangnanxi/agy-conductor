import { searchAgentHistory } from "./agent-history.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { BoardStorage, buildHandoffPrompt, resolveDataDir } from "./storage.js";
import {
  ensureSampleProvidersConfig,
  listCloudProviders,
  makeCloudDocBinding,
  providersConfigPath,
  syncBoardToCloud,
} from "./cloud-sync.js";
import { delegateToCodex, getWorkerRun, listWorkerRuns, runnerNames, type AgentRunner } from "./codex-delegate.js";

import { summarizeTokenStats, formatBytes, formatTokenCount, tokenStatIdentifier, type CodexQuotaDelta, type TokenUsage } from "./token-stats.js";
import { formatMeasuredTokens, quotaWindowLabel, remainingQuotaPercent } from "./token-format.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_URI = "ui://project-board/app.html";

function parseCliDataDir(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--data-dir=")) {
      return arg.slice("--data-dir=".length);
    }
    if (arg === "--data-dir" && argv[i + 1]) {
      return argv[i + 1];
    }
  }
  return undefined;
}

const dataDir = resolveDataDir(parseCliDataDir(process.argv.slice(2)));
const storage = new BoardStorage(dataDir);

function loadAppHtml(): string {
  const overridePath = process.env.PROJECT_BOARD_APP_HTML;
  const htmlPath = overridePath || path.join(__dirname, "app.html");
  return fs.readFileSync(htmlPath, "utf8");
}

interface SnapshotOptions {
  includeLatestQuota?: boolean;
  boardId?: string;
  conversationId?: string;
  conversationTitle?: string;
  workspace?: string;
}

function buildSnapshot(opts: SnapshotOptions = {}) {
  const activeSession = !opts.conversationId || !opts.workspace ? storage.readActiveSession() : null;
  const effectiveConversationId = opts.conversationId?.trim() || activeSession?.conversationId;
  const effectiveWorkspace = opts.workspace?.trim() || activeSession?.workspace;

  const boards = storage.listBoards();
  const resolved = storage.resolveBoard({
    boardId: opts.boardId,
    conversationId: effectiveConversationId,
    workspace: effectiveWorkspace,
  });

  return {
    dataDir: storage.dataDir,
    revision: storage.getRevision(),
    boards,
    activeBoard: resolved.board,
    tokenStats: resolved.board ? summarizeTokenStats(dataDir, { boardId: resolved.board.id, includeLatestQuota: opts.includeLatestQuota }) : undefined,
    cloudProviders: listCloudProviders(storage.dataDir),
    cloudSuggestions: storage.readSessionSuggestions(effectiveConversationId),
    providersConfigPath: providersConfigPath(storage.dataDir),
    context: {
      conversationId: effectiveConversationId || undefined,
      conversationTitle: opts.conversationTitle?.trim() || undefined,
      workspace: effectiveWorkspace || undefined,
      matchedBoardId: resolved.matchedBoardId,
      matchedBy: resolved.matchedBy,
    },
  };
}

// Dual-client UI metadata: ONLY the primary open_project_board tool registers entrypoints
// so the host Plugins / "+" menu shows a single "项目公告" entry instead of duplicates.
const PANE_META = {
  ui: { resourceUri: APP_URI },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "agy-conductor" },
      { type: "global", title: "agy-conductor" },
    ],
  },
  "openai/ui": {
    entrypoints: [
      { type: "thread", title: "agy-conductor" },
      { type: "global", title: "agy-conductor" },
    ],
  },
};

// Other model tools that update/render the UI without adding duplicate menu entrypoints
const UI_RESULT_META = {
  ui: { resourceUri: APP_URI },
};

const APP_ONLY_META = {
  ui: { visibility: ["app"] },
};

const server = new McpServer({
  name: "project-board",
  version: "1.2.0",
});

// Register MCP App HTML resource
server.registerResource(
  "project-board-app",
  APP_URI,
  {
    title: "agy-conductor",
    description: "Antigravity 指挥 Agent CLI 的编排器与跨 AI 共享项目公告板（支持 Conversation/Workspace 绑定与多端实时同步）",
    mimeType: "text/html;profile=mcp-app",
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: "text/html;profile=mcp-app",
        text: loadAppHtml(),
      },
    ],
  })
);

if (process.env.AGY_FULL_MCP_TOOLS === "1") server.registerTool("search_agent_history", {
  title: "查询已验证流程与 CLI 历史",
  description: "在执行不熟悉的构建/测试/烧录/部署流程前或首次报错时，优先调用此工具查询已验证流程并跨 Codex/Claude/Antigravity 历史会话反查跑通的命令。路径以占位符返回，执行前需补全。",
  inputSchema: { query: z.string().optional(), workspace: z.string().optional(), sources: z.array(z.enum(["codex", "claude", "antigravity", "cli"])).optional(), category: z.enum(["build", "test", "flash", "deploy", "script", "recovered"]).optional(), limit: z.number().int().min(1).max(100).optional() },
}, async (options) => { const flows = searchAgentHistory(dataDir, options); return {content: [{type: "text", text: JSON.stringify(flows)}], structuredContent: {flows}}; });

// 1. Primary UI entrypoint tool (model + host entrypoints)
server.registerTool(
  "open_project_board",
  {
    title: "打开项目公告板",
    description:
      "打开类似飞书群公告的项目信息板。强烈建议传入当前对话的 conversationId（及可选 conversationTitle / workspace），系统会自动定位到该对话或项目目录绑定的专属公告。",
    inputSchema: {
      boardId: z.string().optional().describe("可选：指定要打开的项目公告 ID 或标题关键词"),
      conversationId: z.string().optional().describe("可选：当前对话的 ID，用于自动定位和绑定该对话的专属公告"),
      conversationTitle: z.string().optional().describe("可选：当前对话标题，便于在公告中直观展示关联的对话"),
      workspace: z.string().optional().describe("可选：当前工作区/项目绝对路径，便于跨 Antigravity 和 Codex 自动匹配"),
    },
    _meta: PANE_META,
  },
  async ({ boardId, conversationId, conversationTitle, workspace }) => {
    const snapshot = buildSnapshot({ boardId, conversationId, conversationTitle, workspace });
    const active = snapshot.activeBoard;
    const bindHint =
      snapshot.context.matchedBy === "conversation"
        ? "（已自动匹配当前对话绑定的公告）"
        : snapshot.context.matchedBy === "workspace"
        ? "（已自动匹配当前项目目录绑定的公告）"
        : snapshot.context.conversationId || snapshot.context.workspace
        ? "（当前对话/目录尚未绑定专属公告，可在面板中一键绑定或新建）"
        : "";

    const summary = active
      ? `已打开项目公告「${active.title}」${bindHint}（共 ${snapshot.boards.length} 个频道，文件：${active.filePath}）。\n\n${active.content}`
      : `当前共有 ${snapshot.boards.length} 个项目公告。`;
    return {
      content: [{ type: "text", text: summary }],
      structuredContent: snapshot,
    };
  }
);

// 2. Model tools for reading/updating/binding boards from conversation
if (process.env.AGY_FULL_MCP_TOOLS === "1") server.registerTool(
  "list_project_boards",
  {
    title: "列出所有项目公告",
    description: "列出所有已保存的项目公告标题、ID、标签、置顶状态、已绑定的对话/项目目录以及最近修改时间。",
    inputSchema: {
      tag: z.string().optional().describe("可选：按标签过滤"),
      conversationId: z.string().optional().describe("可选：只查看绑定了指定 conversationId 的公告"),
      workspace: z.string().optional().describe("可选：只查看匹配指定项目目录的公告"),
    },
  },
  async ({ tag, conversationId, workspace }) => {
    let boards = storage.listBoards();
    if (tag && tag.trim()) {
      const q = tag.trim().toLowerCase();
      boards = boards.filter((b) => b.tags.some((t) => t.toLowerCase() === q));
    }
    if (conversationId && conversationId.trim()) {
      const cid = conversationId.trim();
      boards = boards.filter((b) => b.conversations.some((c) => c.id === cid));
    }
    if (workspace && workspace.trim()) {
      const matched = storage.findBoardByWorkspace(workspace);
      boards = matched ? boards.filter((b) => b.id === matched.id) : [];
    }

    const text =
      boards.length === 0
        ? "暂无匹配的项目公告。"
        : boards
            .map((b) => {
              const convStr = b.conversations.length
                ? ` | 绑定对话: ${b.conversations.map((c) => c.title || c.id).join(", ")}`
                : "";
              const wsStr = b.workspaces.length ? ` | 绑定目录: ${b.workspaces.join(", ")}` : "";
              return `- ${b.pinned ? "[置顶] " : ""}${b.title} (id: ${b.id})${
                b.tags.length ? ` [${b.tags.join(", ")}]` : ""
              }${convStr}${wsStr} | 更新于 ${b.updatedAt}`;
            })
            .join("\n");
    return {
      content: [{ type: "text", text }],
      structuredContent: { dataDir: storage.dataDir, revision: storage.getRevision(), boards },
    };
  }
);

if (process.env.AGY_FULL_MCP_TOOLS === "1") server.registerTool(
  "get_project_board",
  {
    title: "读取项目公告内容",
    description: "读取指定项目公告的完整 Markdown 内容；支持按 boardId、当前 conversationId 或 workspace 自动查找。",
    inputSchema: {
      boardId: z.string().optional().describe("项目公告的 ID 或标题关键词"),
      conversationId: z.string().optional().describe("当前对话 ID（未传 boardId 时自动查找该对话绑定的公告）"),
      workspace: z.string().optional().describe("当前项目目录路径（作为跨端兜底匹配）"),
    },
  },
  async ({ boardId, conversationId, workspace }) => {
    const resolved = storage.resolveBoard({ boardId, conversationId, workspace });
    const board =
      resolved.matchedBy === "boardId" ||
      resolved.matchedBy === "conversation" ||
      resolved.matchedBy === "workspace"
        ? resolved.board
        : null;

    if (!board) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: boardId
              ? `未找到匹配「${boardId}」的项目公告。`
              : "当前对话或工作区尚未绑定任何项目公告。可以先调用 list_project_boards 查看已有公告，或用 save_project_board 新建并绑定。",
          },
        ],
      };
    }

    const convLine = board.conversations.length
      ? `绑定对话: ${board.conversations.map((c) => (c.title ? `${c.title} (${c.id})` : c.id)).join(", ")}\n`
      : "";
    const wsLine = board.workspaces.length ? `绑定目录: ${board.workspaces.join(", ")}\n` : "";
    const projLine = board.projects.length
      ? `关联项目: ${board.projects.map((p) => p.name).join(", ")}\n`
      : "";

    return {
      content: [
        {
          type: "text",
          text: `# ${board.title}\n标签: ${board.tags.join(", ") || "无"}\n${convLine}${wsLine}${projLine}更新时间: ${
            board.updatedAt
          }\n文件: ${board.filePath}\n交接提示: ${buildHandoffPrompt(board)}\n\n${board.content}`,
        },
      ],
      structuredContent: {
        board,
        filePath: board.filePath,
        handoffPrompt: buildHandoffPrompt(board),
        revision: storage.getRevision(),
        matchedBy: resolved.matchedBy,
      },
    };
  }
);

if (process.env.AGY_FULL_MCP_TOOLS === "1") server.registerTool(
  "save_project_board",
  {
    title: "创建或更新项目公告",
    description:
      "创建新的项目公告，或更新已有公告（支持全量覆盖或 append 追加新条目）。传入 conversationId 或 workspace 可自动将该公告绑定到当前对话/项目目录。",
    inputSchema: {
      id: z.string().optional().describe("已有公告 ID（更新时传入；新建时可省略，将按标题自动生成）"),
      title: z.string().describe("项目公告标题"),
      content: z.string().describe("Markdown 格式的公告正文内容"),
      tags: z.array(z.string()).optional().describe("标签列表，例如 ['硬件', '闹钟']"),
      pinned: z.boolean().optional().describe("是否置顶"),
      append: z.boolean().optional().describe("为 true 时将 content 追加到已有正文末尾，而不是覆盖"),
      conversationId: z.string().optional().describe("可选：保存后自动绑定此 conversationId 到该公告"),
      conversationTitle: z.string().optional().describe("可选：该对话的展示标题"),
      workspace: z.string().optional().describe("可选：保存后自动绑定此本地项目路径到该公告"),
    },
    _meta: UI_RESULT_META,
  },
  async ({ id, title, content, tags, pinned, append, conversationId, conversationTitle, workspace }) => {
    let saved = storage.saveBoard({ id, title, content, tags, pinned, append });
    if (conversationId && conversationId.trim()) {
      saved = storage.bindConversation(saved.id, { id: conversationId, title: conversationTitle }) || saved;
    }
    if (workspace && workspace.trim()) {
      saved = storage.bindWorkspace(saved.id, workspace) || saved;
    }
    const snapshot = buildSnapshot({ boardId: saved.id, conversationId, conversationTitle, workspace });
    return {
      content: [
        {
          type: "text",
          text: `已保存项目公告「${saved.title}」(id: ${saved.id})${
            conversationId ? `，并已绑定到当前对话` : ""
          }${workspace ? `，已绑定目录 ${workspace}` : ""}，文件路径：${saved.filePath}`,
        },
      ],
      structuredContent: snapshot,
    };
  }
);

if (process.env.AGY_FULL_MCP_TOOLS === "1") server.registerTool(
  "bind_project_board",
  {
    title: "绑定或解绑对话/项目目录到公告",
    description:
      "将指定的 conversationId 或 workspace 目录绑定到某篇项目公告（或解除绑定），类似飞书群聊与群公告的绑定关系。",
    inputSchema: {
      boardId: z.string().describe("目标项目公告的 ID 或标题关键词"),
      conversationId: z.string().optional().describe("要绑定/解绑的 conversationId"),
      conversationTitle: z.string().optional().describe("可选：对话标题（绑定时记录）"),
      workspace: z.string().optional().describe("要绑定/解绑的本地项目目录绝对路径"),
      action: z.enum(["bind", "unbind"]).optional().describe("默认 bind；传 unbind 表示解除绑定"),
    },
    _meta: UI_RESULT_META,
  },
  async ({ boardId, conversationId, conversationTitle, workspace, action = "bind" }) => {
    const target = storage.getBoard(boardId);
    if (!target) {
      return {
        isError: true,
        content: [{ type: "text", text: `未找到匹配「${boardId}」的项目公告。` }],
      };
    }

    let updated = target;
    if (conversationId && conversationId.trim()) {
      updated =
        (action === "unbind"
          ? storage.unbindConversation(updated.id, conversationId)
          : storage.bindConversation(updated.id, { id: conversationId, title: conversationTitle })) || updated;
    }
    if (workspace && workspace.trim()) {
      updated =
        (action === "unbind"
          ? storage.unbindWorkspace(updated.id, workspace)
          : storage.bindWorkspace(updated.id, workspace)) || updated;
    }

    const snapshot = buildSnapshot({
      boardId: updated.id,
      conversationId,
      conversationTitle,
      workspace,
    });

    return {
      content: [
        {
          type: "text",
          text: `已${action === "unbind" ? "解除" : "完成"}「${updated.title}」的绑定更新。当前关联对话 ${
            updated.conversations.length
          } 个，关联目录 ${updated.workspaces.length} 个。`,
        },
      ],
      structuredContent: snapshot,
    };
  }
);

server.registerTool(
  "sync_context_progress",
  {
    title: "同步当前任务进度并生成交接 .md 路径",
    description:
      "显式触发：同步精简进度，长期硬事实与约定按项 Upsert，仅显式移除指定项，保留未提及条目及关联项目/参考文档。调用前须做反噪音过滤：寒暄、临时报错、未验证猜测不落盘；硬事实、约定、进度、流水分层存放。写入后回读做落盘自检，返回校验摘要、本地 .md 路径与交接提示词。",
    inputSchema: {
      boardId: z.string().optional().describe("目标频道/公告 ID 或标题关键词（不传时按 conversationId / workspace 自动匹配）"),
      title: z.string().optional().describe("可选：若目标频道不存在，新建时使用的频道标题"),
      tags: z.array(z.string()).optional().describe("可选：补充标签"),
      conversationId: z.string().optional().describe("当前对话 ID"),
      conversationTitle: z.string().optional().describe("当前对话标题"),
      workspace: z.string().optional().describe("当前项目本机目录路径"),
      source: z.string().optional().describe("同步来源标识，例如 Antigravity、Codex、Claude Code"),
      goal: z.string().optional().describe("当前任务目标（精简一句话）"),
      summary: z.string().optional().describe("当前阶段一句话摘要"),
      completed: z.array(z.string()).optional().describe("已完成的关键事项列表（精简条目）"),
      inProgress: z.array(z.string()).optional().describe("正在进行中的事项列表"),
      blockers: z.array(z.string()).optional().describe("当前阻塞点或待确认问题"),
      decisions: z.array(z.string()).optional().describe("本会话达成的关键技术/产品决策"),
      nextSteps: z.array(z.string()).optional().describe("建议下一会话紧接着做的步骤"),
      announcementNote: z
        .string()
        .optional()
        .describe("长期重要信息：Key: Value 按键 Upsert；其他文本去重追加；未提及项保留"),
      pinnedNote: z.string().optional().describe("兼容旧字段；行为同 announcementNote"),
      upsertFacts: z.union([
        z.record(z.string()),
        z.array(z.object({ key: z.string(), value: z.string() })),
      ]).optional().describe("客观硬事实按 Key 原地更新（忽略大小写及中英文冒号）；新 Key 追加"),
      removeFacts: z.array(z.string()).optional().describe("显式移除硬事实 Key；与 Upsert 冲突时移除优先"),
      upsertConstraints: z.array(z.union([
        z.object({ topic: z.string(), rule: z.string() }), z.string(),
      ])).optional().describe("约定与红线：同主题原地更新；无主题字符串按完整文本去重追加"),
      removeConstraints: z.array(z.string()).optional().describe("按主题名（忽略大小写）或完整文本精确移除约定"),
      projects: z
        .array(
          z.object({
            name: z.string().describe("项目名称"),
            localPath: z.string().optional().describe("本机绝对路径"),
            gitUrl: z.string().optional().describe("GitLab / GitHub 仓库链接"),
            notes: z.string().optional().describe("项目说明或用途"),
          })
        )
        .optional()
        .describe("可选：顺便关联到「项目公告」的跨项目信息"),
      docs: z
        .array(
          z.object({
            title: z.string().describe("文档标题，例如：需求文档、技术方案、UI稿"),
            url: z.string().describe("文档链接或路径"),
            notes: z.string().optional().describe("可选备注"),
          })
        )
        .optional()
        .describe("可选：顺便沉淀到「项目公告」内的参考文档列表"),
    },
    _meta: UI_RESULT_META,
  },
  async (args) => {
    const saved = storage.syncProgress(args);
    const persisted = storage.getBoard(saved.id);
    if (!persisted || persisted.content.trim() !== saved.content.trim()) {
      throw new Error("落盘自检失败：回读内容与本次写入不一致");
    }
    const handoffPrompt = buildHandoffPrompt(saved);
    const snapshot = buildSnapshot({
      boardId: saved.id,
      conversationId: args.conversationId,
      conversationTitle: args.conversationTitle,
      workspace: args.workspace,
    });

    return {
      content: [
        {
          type: "text",
          text: [
            `已同步上下文进度到频道「${saved.title}」(id: ${saved.id})。`,
            `落盘校验：已回读，内容一致；硬事实与约定按项更新，未指定项保留。`,
            `本地 .md 路径：${saved.filePath}`,
            ``,
            `可直接发给新会话（Antigravity / Codex 等）的交接指令：`,
            handoffPrompt,
          ].join("\n"),
        },
      ],
      structuredContent: {
        ...snapshot,
        filePath: saved.filePath,
        handoffPrompt,
      },
    };
  }
);

if (process.env.AGY_FULL_MCP_TOOLS === "1") server.registerTool(
  "log_workflow_event",
  {
    title: "记录自动化流程执行摘要",
    description:
      "自动触发：在自动化流程（构建、发布、脚本执行、代码批量处理、提 MR/PR 等）完成后调用，向频道 .md 的「自动化流程记录」区追加一条精简记录，自动裁剪过旧日志以节省 Token。",
    inputSchema: {
      boardId: z.string().optional().describe("目标频道/公告 ID 或标题关键词（不传时按 conversationId / workspace 自动匹配）"),
      title: z.string().optional().describe("可选：若目标频道不存在，新建时使用的频道标题"),
      conversationId: z.string().optional().describe("当前对话 ID"),
      conversationTitle: z.string().optional().describe("当前对话标题"),
      workspace: z.string().optional().describe("当前项目本机目录路径"),
      flow: z.string().describe("执行的自动化流程名称，例如：构建并部署预发、同步跨仓接口"),
      result: z.string().describe("流程执行结果与核心产出摘要（建议 1 句话，精简省 Token）"),
      source: z.string().optional().describe("触发来源，例如 Antigravity、Codex、CLI、GitHook"),
      project: z.string().optional().describe("涉及的项目名或目录名"),
      maxEntries: z.number().int().min(1).max(50).optional().describe("最多保留的流程记录条数，默认 20"),
    },
    _meta: UI_RESULT_META,
  },
  async (args) => {
    const saved = storage.logWorkflowEvent(args);
    const snapshot = buildSnapshot({
      boardId: saved.id,
      conversationId: args.conversationId,
      conversationTitle: args.conversationTitle,
      workspace: args.workspace,
    });

    return {
      content: [
        {
          type: "text",
          text: `已记录流程「${args.flow}」到频道「${saved.title}」(id: ${saved.id})。\n本地 .md 路径：${saved.filePath}`,
        },
      ],
      structuredContent: {
        ...snapshot,
        filePath: saved.filePath,
        handoffPrompt: buildHandoffPrompt(saved),
      },
    };
  }
);

if (process.env.AGY_FULL_MCP_TOOLS === "1") server.registerTool(
  "link_project_to_board",
  {
    title: "跨项目关联到上下文频道",
    description:
      "将一个项目的本机路径、GitLab/Git 仓库链接与说明关联到指定上下文频道（或解除关联），自动写入置顶的「关联项目」区与 workspaces，方便跨项目共享上下文。",
    inputSchema: {
      boardId: z.string().describe("目标频道/公告的 ID 或标题关键词"),
      name: z.string().describe("项目名称"),
      localPath: z.string().optional().describe("项目在本机的绝对路径"),
      gitUrl: z.string().optional().describe("GitLab / GitHub 仓库链接"),
      notes: z.string().optional().describe("补充说明（如职责、分支、端口、相关文档）"),
      action: z.enum(["link", "unlink"]).optional().describe("默认 link；传 unlink 解除关联"),
      conversationId: z.string().optional().describe("当前对话 ID"),
      conversationTitle: z.string().optional().describe("当前对话标题"),
      workspace: z.string().optional().describe("当前项目目录路径"),
    },
    _meta: UI_RESULT_META,
  },
  async ({ boardId, name, localPath, gitUrl, notes, action = "link", conversationId, conversationTitle, workspace }) => {
    const updated =
      action === "unlink"
        ? storage.unlinkProject(boardId, localPath || gitUrl || name)
        : storage.linkProject(boardId, { name, localPath, gitUrl, notes });

    if (!updated) {
      return {
        isError: true,
        content: [{ type: "text", text: `未找到匹配「${boardId}」的项目公告/频道。` }],
      };
    }

    const snapshot = buildSnapshot({
      boardId: updated.id,
      conversationId,
      conversationTitle,
      workspace,
    });

    return {
      content: [
        {
          type: "text",
          text: `已${action === "unlink" ? "解除" : "关联"}项目「${name}」到频道「${updated.title}」(当前共关联 ${
            updated.projects.length
          } 个项目)。\n本地 .md 路径：${updated.filePath}`,
        },
      ],
      structuredContent: {
        ...snapshot,
        filePath: updated.filePath,
        handoffPrompt: buildHandoffPrompt(updated),
      },
    };
  }
);

if (process.env.AGY_FULL_MCP_TOOLS === "1") server.registerTool(
  "sync_to_cloud_doc",
  {
    title: "同步频道公告或专题总结到云文档（飞书 / 自定义 CLI）",
    description:
      "将频道整篇公告（mode: board）或某个专项主题总结（mode: topic，传入 customTitle 与 customContent）一键同步到云文档。默认自动探测本机 lark-cli（飞书 Docx），也支持 .sync-providers.json 自定义 CLI。专题模式生成的新云文档会自动把标题与链接回写归档到「📌 项目公告 -> ### 📚 参考文档」。",
    inputSchema: {
      boardId: z.string().optional().describe("目标频道 ID 或标题关键词（不传时按当前对话/目录自动匹配）"),
      mode: z.enum(["board", "topic"]).optional().describe("默认 board（同步整篇公告）；传 topic 表示沉淀独立专题云文档并自动归档链接到参考文档"),
      customTitle: z.string().optional().describe("专题模式必填：新云文档的标题，例如「XX 服务部署 SOP」「登录改造说明」"),
      customContent: z.string().optional().describe("专题模式必填：提炼好的结构化 Markdown 正文"),
      provider: z.string().optional().describe("可选：指定同步器 ID（默认 lark-doc 或 .sync-providers.json 中的默认同步器）"),
      docUrlOrId: z.string().optional().describe("可选：指定已有云文档的 URL 或 token（覆盖更新该文档）"),
      conversationId: z.string().optional().describe("当前对话 ID"),
      conversationTitle: z.string().optional().describe("当前对话标题"),
      workspace: z.string().optional().describe("当前项目目录路径"),
    },
    _meta: UI_RESULT_META,
  },
  async ({ boardId, mode = "board", customTitle, customContent, provider, docUrlOrId, conversationId, conversationTitle, workspace }) => {
    const resolved = storage.resolveBoard({ boardId, conversationId, workspace });
    const target = resolved.board;
    if (!target) {
      return {
        isError: true,
        content: [{ type: "text", text: "未找到可同步的项目公告频道。" }],
      };
    }

    const res = syncBoardToCloud(storage.dataDir, target, {
      provider,
      docUrlOrId,
      mode,
      customTitle,
      customContent,
    });
    if (!res.ok) {
      return {
        isError: true,
        content: [{ type: "text", text: res.message }],
        structuredContent: {
          ...buildSnapshot({ boardId: target.id, conversationId, conversationTitle, workspace }),
          cloudSyncResult: res,
        },
      };
    }

    let updated = target;
    if (mode === "topic") {
      if (res.docUrl) {
        updated =
          storage.addDoc(target.id, {
            title: customTitle?.trim() || `${target.title} 专题总结`,
            url: res.docUrl,
            notes: "专题云文档",
          }) || target;
      }
    } else {
      updated = storage.setCloudDoc(target.id, makeCloudDocBinding(res, target.cloudDoc)) || target;
    }

    const snapshot = buildSnapshot({ boardId: updated.id, conversationId, conversationTitle, workspace });
    return {
      content: [
        {
          type: "text",
          text: `${res.message}${
            mode === "topic" && res.docUrl ? "\n（已自动归档到项目公告「### 📚 参考文档」）" : ""
          }\n频道: ${updated.title} (${updated.id})\n本地 .md: ${updated.filePath}`,
        },
      ],
      structuredContent: {
        ...snapshot,
        cloudSyncResult: res,
      },
    };
  }
);

function delegationStatsLine(
  run: { runner?: AgentRunner; usage?: TokenUsage; quota?: CodexQuotaDelta; rawLogBytes?: number; summaryBytes?: number; status?: string },
  conversationKey?: string, boardId?: string,
): string {
  const usage = run.usage;
  const name = runnerNames[run.runner ?? "codex"];
  const parts = [];
  if (usage) {
    const details = [
      ["in", usage.inputTokens], ["cached", usage.cachedInputTokens], ["out", usage.outputTokens],
    ] as const;
    const breakdown = details.flatMap(([key, value]) => value === undefined ? [] : [`${key} ${formatTokenCount(value)}`]);
    parts.push(`${name} 实耗 ${formatTokenCount(usage.totalTokens)} tokens${breakdown.length ? `（${breakdown.join(" / ")}）` : ""}`);
  } else {
    parts.push(run.status === "running" ? `${name} 运行中，待返回 usage` : `${name} 未返回 usage`);
  }
  if (run.rawLogBytes !== undefined && run.summaryBytes !== undefined) {
    parts.push(`日志 ${formatBytes(run.rawLogBytes)} → ${formatBytes(run.summaryBytes)}`);
  } else {
    parts.push(run.status === "running" ? "日志待完成" : "日志字节未记录");
  }
  if (run.quota) {
    const { beforeUsedPercent, afterUsedPercent, deltaPercent, windowMinutes } = run.quota;
    const label = quotaWindowLabel(windowMinutes);
    const remaining = `剩余 ${remainingQuotaPercent(afterUsedPercent)}%`;
    parts.push(beforeUsedPercent !== undefined && deltaPercent !== undefined
      ? `${label} ${beforeUsedPercent}% → ${afterUsedPercent}%（+${deltaPercent} 个百分点，${remaining}）`
      : `当前${label}已用 ${afterUsedPercent}%（${remaining}）`);
  }
  if (conversationKey || boardId) {
    const stats = summarizeTokenStats(dataDir, conversationKey ? { conversationKey } : { boardId }, false);
    parts.push(`${conversationKey ? "本会话" : "本频道"}累计 ${stats.runCount} 次，${formatMeasuredTokens(stats)}`);
  }
  return parts.join(" · ");
}

const LARGE_DIFF_FILE_THRESHOLD = 6;

function largeDiffBlindReviewHint(changedFiles?: string[], workspace?: string): string {
  const count = changedFiles?.length ?? 0;
  if (count < LARGE_DIFF_FILE_THRESHOLD) return "";
  const wsArg = workspace ? `, workspace="${workspace}"` : "";
  return `\n> 💡 **大 Diff 盲审下沉建议（本次变更 ${count} 个文件）**：为避免把大量代码全文读进主会话耗尽 Token，请先调用 \`delegate_to_codex\` 派一个盲审 Worker（\`sandbox="read-only"\`, \`contextMode="blind"\`, \`worker="diff-reviewer"\`${wsArg}）审查当前 git diff 并输出精简风险报告，主 Agent 只看报告与关键片段做最终拍板。`;
}

server.registerTool(
  "delegate_to_codex",
  {
    title: "委派任务给本地 Codex 或 Claude CLI 并回写 agy-conductor",
    description:
      '派单前成本闸门：1~3 步轻活（如新建单表、改 1~2 个小文件且改动少于 50 行、简单 API/MCP 调用）由主 Agent 直接完成更省 Token。多文件改动、长文档、全仓扫描、多轮构建或测试、独立盲审再派给 Codex。主 Agent（当前会话入口）仅负责需求对齐、拆解派单、Diff 与质量审核、精简汇报。长文档、全仓扫描、批量编码、重构、补单测与深度审计优先委派给本地 Codex CLI；读大量代码或审大 Diff（变更 >=6 个文件）时，先派 sandbox="read-only" + contextMode="blind" 的盲审 Worker 出精简审查报告，主 Agent 只看报告和关键片段拍板。默认异步派单，同一工作区按提交顺序运行，按复杂度选 effort="low"|"medium"|"high"。自动读取频道上下文、记录摘要并单独保存完整日志。执行结果须由主 Agent 验收。',
    inputSchema: {
      task: z.string().optional().describe("action=run 时必填的任务指令"),
      action: z.enum(["run", "status", "list"]).optional(),
      runner: z.enum(["codex", "claude"]).optional().describe("派单使用的本地 CLI，默认 codex"),
      mode: z.enum(["sync", "async"]).default("async"),
      serial: z.boolean().optional().describe("异步派单默认串行，传 false 允许同工作区并发"),
      worker: z.string().optional(),
      resume: z.boolean().optional(),
      fork: z.boolean().optional().describe("从目标会话分叉，与 resume 互斥"),
      forkStrategy: z.enum(["auto", "native", "distill"]).optional().describe("分叉省 Token 策略：auto（默认，5 分钟热缓存或小上下文走原生 fork；冷缓存且 ≥50k tokens 自动切本地 0 Token distill 轻分叉起新会话）、native、distill"),
      ephemeral: z.boolean().optional().describe("可选：Codex 不落盘会话文件；一次性 read-only 派单默认开启"),
      onBusy: z.enum(["block", "fork"]).optional().describe("续聊遇忙时默认阻止，fork 可自动分叉"),
      sessionId: z.string().optional(),
      runId: z.string().optional(),
      effort: z.enum(["low", "medium", "high"]).optional(),
      status: z.enum(["queued", "running", "review_pending", "failed", "timed_out"]).optional(),
      limit: z.number().int().min(1).max(40).optional(),
      boardId: z.string().optional().describe("目标频道 ID 或标题关键词（不传时按当前对话/目录自动匹配）"),
      workspace: z.string().optional().describe("Codex 执行的目标项目本机绝对路径（不传时默认取频道关联的第一个目录）"),
      sandbox: z
        .enum(["read-only", "workspace-write", "danger-full-access"])
        .optional()
        .describe("Codex 沙盒权限：默认 workspace-write（可改代码）；纯 Code Review/排查建议用 read-only"),
      contextMode: z.enum(["blind", "standard", "full"]).optional()
        .describe("上下文模式：blind 仅客观硬事实；standard 加约定与进度；full 全文。默认 read-only 用 blind，其余用 standard"),
      model: z.string().optional().describe("可选：覆盖 Codex 默认模型"),
      useWorktree: z.boolean().optional().describe("可选：为 true 时启用 codex exec --worktree 独立工作树隔离（适合并行多任务）"),
      timeoutSec: z.number().int().min(30).max(900).optional().describe("超时秒数，默认 300 秒"),
      dryRun: z.boolean().optional().describe("探测所选 CLI 并预览命令与派单成本"),
      conversationId: z.string().optional().describe("当前对话 ID"),
      conversationTitle: z.string().optional().describe("当前对话标题"),
    },
    _meta: UI_RESULT_META,
  },
  async ({
    task, boardId, workspace, sandbox, contextMode, model, useWorktree, timeoutSec, dryRun, runner = "codex",
    conversationId, conversationTitle, action = "run", mode, serial, worker, resume, fork, forkStrategy, ephemeral, onBusy, sessionId, runId, effort, status, limit,
  }) => {
    if (action === "status") {
      const record = getWorkerRun(dataDir, { runId, worker });
      if (!record) return {
        isError: true,
        content: [{ type: "text", text: runId || worker ? "未找到匹配的 Worker 运行记录" : "请提供 runId 或 worker" }],
      };
      const run = { ...record, runner: record.runner ?? "codex" };
      const reviewHint = run.status === "review_pending" ? largeDiffBlindReviewHint(run.changedFiles, run.workspace) : "";
      return { content: [{ type: "text", text: JSON.stringify(run, null, 2) + "\n" + delegationStatsLine(run, run.conversationKey, run.boardId) + reviewHint }], structuredContent: { run } };
    }
    if (action === "list") {
      const filteredBoard = boardId ? storage.resolveBoard({ boardId }).board?.id : undefined;
      const workers = listWorkerRuns(dataDir, { workspace, boardId: filteredBoard ?? boardId, status })
        .filter(row => (!worker || row.worker === worker) && (!runId || row.runId === runId))
        .slice(0, limit ?? 40)
        .map(row => ({
          runId: row.runId, worker: row.worker, runner: row.runner ?? "codex", status: row.status, sessionId: row.sessionId, forkedFrom: row.forkedFrom,
          effort: row.effort, taskPreview: row.taskPreview, changedFiles: row.changedFileCount ?? row.changedFiles?.length ?? 0,
          durationMs: row.durationMs,
        }));
      return { content: [{ type: "text", text: JSON.stringify(workers, null, 2) }], structuredContent: { workers } };
    }
    if (!task?.trim()) return { isError: true, content: [{ type: "text", text: "action=run 时必须提供 task" }] };

    const resolved = storage.resolveBoard({ boardId, conversationId, workspace });
    const target =
      resolved.matchedBy === "boardId" ||
      resolved.matchedBy === "conversation" ||
      resolved.matchedBy === "workspace"
        ? resolved.board
        : null;

    const conversationKey = conversationId && tokenStatIdentifier(conversationId);
    const result = await delegateToCodex(storage.dataDir, target, {
      task,
      runner,
      workspace,
      sandbox,
      contextMode,
      model,
      useWorktree,
      timeoutSec,
      dryRun, mode, serial, worker, resume, fork, forkStrategy, ephemeral, onBusy, sessionId, effort,
      workflow: { conversationId, conversationTitle },
    });

    if (result.async) return {
      content: [{
        type: "text",
        text: `${result.summary} 调用 delegate_to_codex，传入 action="status" 和 runId="${result.runId}" 查询。\n${delegationStatsLine(result, conversationKey, target?.id)}`,
      }],
      structuredContent: { codexDelegation: result },
    };
    const updatedBoard = target && !dryRun && result.runId ? storage.getBoard(target.id) : null;
    const snapshot = buildSnapshot({
      boardId: updatedBoard?.id,
      includeLatestQuota: runner === "codex" && !dryRun,
      conversationId,
      conversationTitle,
      workspace: result.workspace,
    });

    const name = runnerNames[runner];
    const textLines = [
      `${dryRun && result.ok ? `${name} 命令预览` : result.ok ? `⏳ ${name} 执行完毕（待主 Agent 审核验收）` : `❌ ${name} 执行失败`}（耗时 ${Math.round(
        result.durationMs / 1000
      )}s，目录：${result.workspace}，sandbox：${result.sandbox}，contextMode：${result.contextMode}${useWorktree ? "，worktree 隔离" : ""}）`,
      updatedBoard ? `已记录执行状态到频道「${updatedBoard.title}」：${updatedBoard.filePath}` : "",
      result.logPath ? `完整执行日志：${result.logPath}` : "",
      result.sessionId ? `会话 ID：${result.sessionId}` : "",
      result.dryRunCommand ? `预览命令：${result.dryRunCommand}` : "",
      result.changedFiles && result.changedFiles.length > 0
        ? `\n### 变更文件清单 (git status)\n${result.changedFiles.map((f) => `- ${f}`).join("\n")}`
        : "",
      result.diffStat ? `\n### Diff 统计\n\`\`\`\n${result.diffStat}\n\`\`\`` : "",
      ``,
      `### ${name} 执行摘要`,
      result.summary,
      !dryRun && result.runId ? delegationStatsLine(result, conversationKey, target?.id) : "",
      result.reviewRequired
        ? `\n> ⚠️ **主 Agent 必做验收**：请先核查上述改动文件/Diff 并亲自跑一遍构建或验证，确认无误后再定稿并向用户汇报。${largeDiffBlindReviewHint(result.changedFiles, result.workspace)}`
        : "",
    ].filter((l, idx, arr) => l !== "" || (idx > 0 && arr[idx - 1] !== ""));

    return {
      isError: !result.ok,
      content: [{ type: "text", text: textLines.join("\n") }],
      structuredContent: {
        ...snapshot,
        codexDelegation: result,
      },
    };
  }
);

if (process.env.AGY_FULL_MCP_TOOLS === "1") server.registerTool(
  "delete_project_board",
  {
    title: "删除项目公告",
    description: "删除指定的项目公告 Markdown 文件。",
    inputSchema: {
      boardId: z.string().describe("要删除的项目公告 ID"),
    },
  },
  async ({ boardId }) => {
    const ok = storage.deleteBoard(boardId);
    if (!ok) {
      return {
        isError: true,
        content: [{ type: "text", text: `未找到 ID 为「${boardId}」的项目公告。` }],
      };
    }
    return {
      content: [{ type: "text", text: `已删除项目公告「${boardId}」。` }],
      structuredContent: buildSnapshot(),
    };
  }
);

// 3. App-only silent tools (never exposed to model; used by the UI iframe for live sync & edits)
server.registerTool(
  "app_sync_state",
  {
    title: "Sync board state",
    description: "App-only: check revision and optionally return full snapshot.",
    inputSchema: {
      knownRevision: z.string().optional(),
      boardId: z.string().optional(),
      conversationId: z.string().optional(),
      conversationTitle: z.string().optional(),
      workspace: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ knownRevision, boardId, conversationId, conversationTitle, workspace }) => {
    const currentRevision = storage.getRevision();
    if (knownRevision && knownRevision === currentRevision) {
      return {
        content: [{ type: "text", text: "unchanged" }],
        structuredContent: { changed: false, revision: currentRevision },
      };
    }
    return {
      content: [{ type: "text", text: "updated" }],
      structuredContent: {
        changed: true,
        ...buildSnapshot({ boardId, conversationId, conversationTitle, workspace }),
      },
    };
  }
);

server.registerTool(
  "app_get_board",
  {
    title: "Get board",
    description: "App-only: get a specific board.",
    inputSchema: {
      boardId: z.string(),
      conversationId: z.string().optional(),
      conversationTitle: z.string().optional(),
      workspace: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ boardId, conversationId, conversationTitle, workspace }) => {
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: buildSnapshot({ boardId, conversationId, conversationTitle, workspace }),
    };
  }
);

server.registerTool(
  "app_save_board",
  {
    title: "Save board",
    description: "App-only: save edits from the UI.",
    inputSchema: {
      id: z.string().optional(),
      title: z.string(),
      tags: z.array(z.string()).optional(),
      pinned: z.boolean().optional(),
      workspaces: z.array(z.string()).optional(),
      content: z.string(),
      bindConversationId: z.string().optional(),
      bindConversationTitle: z.string().optional(),
      conversationId: z.string().optional(),
      conversationTitle: z.string().optional(),
      workspace: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({
    id,
    title,
    tags,
    pinned,
    workspaces,
    content,
    bindConversationId,
    bindConversationTitle,
    conversationId,
    conversationTitle,
    workspace,
  }) => {
    let saved = storage.saveBoard({ id, title, tags, pinned, workspaces, content });
    if (bindConversationId && bindConversationId.trim()) {
      saved = storage.bindConversation(saved.id, { id: bindConversationId, title: bindConversationTitle }) || saved;
    }
    return {
      content: [{ type: "text", text: "saved" }],
      structuredContent: buildSnapshot({
        boardId: saved.id,
        conversationId: conversationId || bindConversationId,
        conversationTitle: conversationTitle || bindConversationTitle,
        workspace,
      }),
    };
  }
);

server.registerTool(
  "app_bind_context",
  {
    title: "Bind current context to board",
    description: "App-only: bind conversationId and/or workspace to a board.",
    inputSchema: {
      boardId: z.string(),
      conversationId: z.string().optional(),
      conversationTitle: z.string().optional(),
      workspace: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ boardId, conversationId, conversationTitle, workspace }) => {
    if (conversationId && conversationId.trim()) {
      storage.bindConversation(boardId, { id: conversationId, title: conversationTitle });
    }
    if (workspace && workspace.trim()) {
      storage.bindWorkspace(boardId, workspace);
    }
    return {
      content: [{ type: "text", text: "bound" }],
      structuredContent: buildSnapshot({ boardId, conversationId, conversationTitle, workspace }),
    };
  }
);

server.registerTool(
  "app_unbind_binding",
  {
    title: "Unbind conversation or workspace",
    description: "App-only: remove a conversationId or workspace binding from a board.",
    inputSchema: {
      boardId: z.string(),
      targetConversationId: z.string().optional(),
      targetWorkspace: z.string().optional(),
      conversationId: z.string().optional(),
      conversationTitle: z.string().optional(),
      workspace: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ boardId, targetConversationId, targetWorkspace, conversationId, conversationTitle, workspace }) => {
    if (targetConversationId) {
      storage.unbindConversation(boardId, targetConversationId);
    }
    if (targetWorkspace) {
      storage.unbindWorkspace(boardId, targetWorkspace);
    }
    return {
      content: [{ type: "text", text: "unbound" }],
      structuredContent: buildSnapshot({ boardId, conversationId, conversationTitle, workspace }),
    };
  }
);

server.registerTool(
  "app_toggle_pin",
  {
    title: "Toggle pin",
    description: "App-only: toggle board pinned status.",
    inputSchema: {
      boardId: z.string(),
      conversationId: z.string().optional(),
      conversationTitle: z.string().optional(),
      workspace: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ boardId, conversationId, conversationTitle, workspace }) => {
    storage.togglePin(boardId);
    return {
      content: [{ type: "text", text: "pinned-toggled" }],
      structuredContent: buildSnapshot({ boardId, conversationId, conversationTitle, workspace }),
    };
  }
);

server.registerTool(
  "app_link_project",
  {
    title: "Link project to board",
    description: "App-only: link a project (name, localPath, gitUrl, notes) to a board.",
    inputSchema: {
      boardId: z.string(),
      name: z.string(),
      localPath: z.string().optional(),
      gitUrl: z.string().optional(),
      notes: z.string().optional(),
      conversationId: z.string().optional(),
      conversationTitle: z.string().optional(),
      workspace: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ boardId, name, localPath, gitUrl, notes, conversationId, conversationTitle, workspace }) => {
    storage.linkProject(boardId, { name, localPath, gitUrl, notes });
    return {
      content: [{ type: "text", text: "linked" }],
      structuredContent: buildSnapshot({ boardId, conversationId, conversationTitle, workspace }),
    };
  }
);

server.registerTool(
  "app_unlink_project",
  {
    title: "Unlink project from board",
    description: "App-only: remove a linked project from a board.",
    inputSchema: {
      boardId: z.string(),
      identifier: z.string(),
      conversationId: z.string().optional(),
      conversationTitle: z.string().optional(),
      workspace: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ boardId, identifier, conversationId, conversationTitle, workspace }) => {
    storage.unlinkProject(boardId, identifier);
    return {
      content: [{ type: "text", text: "unlinked" }],
      structuredContent: buildSnapshot({ boardId, conversationId, conversationTitle, workspace }),
    };
  }
);

server.registerTool(
  "app_sync_progress",
  {
    title: "Sync progress from UI",
    description: "App-only: save quick progress update directly from the UI drawer.",
    inputSchema: {
      boardId: z.string(),
      goal: z.string().optional(),
      completed: z.array(z.string()).optional(),
      inProgress: z.array(z.string()).optional(),
      nextSteps: z.array(z.string()).optional(),
      announcementNote: z.string().optional(),
      conversationId: z.string().optional(),
      conversationTitle: z.string().optional(),
      workspace: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const saved = storage.syncProgress({
      ...args,
      source: "面板快捷同步",
    });
    return {
      content: [{ type: "text", text: "progress-synced" }],
      structuredContent: {
        ...buildSnapshot({
          boardId: saved.id,
          conversationId: args.conversationId,
          conversationTitle: args.conversationTitle,
          workspace: args.workspace,
        }),
        filePath: saved.filePath,
        handoffPrompt: buildHandoffPrompt(saved),
      },
    };
  }
);

server.registerTool(
  "app_sync_cloud_doc",
  {
    title: "Sync board to cloud doc",
    description: "App-only: sync current board to Feishu Docx or a custom CLI provider.",
    inputSchema: {
      boardId: z.string(),
      provider: z.string().optional(),
      docUrlOrId: z.string().optional(),
      conversationId: z.string().optional(),
      conversationTitle: z.string().optional(),
      workspace: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ boardId, provider, docUrlOrId, conversationId, conversationTitle, workspace }) => {
    const target = storage.getBoard(boardId);
    if (!target) {
      return {
        isError: true,
        content: [{ type: "text", text: "not-found" }],
      };
    }
    const res = syncBoardToCloud(storage.dataDir, target, { provider, docUrlOrId });
    if (res.ok) {
      storage.setCloudDoc(target.id, makeCloudDocBinding(res, target.cloudDoc));
    }
    return {
      content: [{ type: "text", text: res.message }],
      structuredContent: {
        ...buildSnapshot({ boardId: target.id, conversationId, conversationTitle, workspace }),
        cloudSyncResult: res,
      },
    };
  }
);

server.registerTool(
  "app_bind_cloud_doc",
  {
    title: "Bind existing cloud doc URL",
    description: "App-only: bind or clear an existing cloud document URL on a board.",
    inputSchema: {
      boardId: z.string(),
      provider: z.string().optional(),
      docUrl: z.string().optional(),
      clear: z.boolean().optional(),
      conversationId: z.string().optional(),
      conversationTitle: z.string().optional(),
      workspace: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ boardId, provider, docUrl, clear, conversationId, conversationTitle, workspace }) => {
    if (clear) {
      storage.setCloudDoc(boardId, null);
    } else if (docUrl && docUrl.trim()) {
      storage.setCloudDoc(boardId, {
        provider: provider?.trim() || "lark-doc",
        docUrl: docUrl.trim(),
        docId: docUrl.trim(),
      });
    }
    return {
      content: [{ type: "text", text: clear ? "cleared" : "bound" }],
      structuredContent: buildSnapshot({ boardId, conversationId, conversationTitle, workspace }),
    };
  }
);

server.registerTool(
  "app_init_providers_config",
  {
    title: "Create sample sync providers config",
    description: "App-only: create sample .sync-providers.json in dataDir.",
    inputSchema: {
      boardId: z.string().optional(),
      conversationId: z.string().optional(),
      conversationTitle: z.string().optional(),
      workspace: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ boardId, conversationId, conversationTitle, workspace }) => {
    const cfgPath = ensureSampleProvidersConfig(storage.dataDir);
    return {
      content: [{ type: "text", text: cfgPath }],
      structuredContent: {
        ...buildSnapshot({ boardId, conversationId, conversationTitle, workspace }),
        providersConfigPath: cfgPath,
      },
    };
  }
);

server.registerTool(
  "app_delete_board",
  {
    title: "Delete board",
    description: "App-only: delete a board from the UI.",
    inputSchema: {
      boardId: z.string(),
      conversationId: z.string().optional(),
      conversationTitle: z.string().optional(),
      workspace: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ boardId, conversationId, conversationTitle, workspace }) => {
    storage.deleteBoard(boardId);
    return {
      content: [{ type: "text", text: "deleted" }],
      structuredContent: buildSnapshot({ conversationId, conversationTitle, workspace }),
    };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
