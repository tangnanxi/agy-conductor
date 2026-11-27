import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { BoardStorage, resolveDataDir } from "./storage.js";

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

function buildSnapshot(selectedId?: string) {
  const boards = storage.listBoards();
  const activeBoard = storage.getBoard(selectedId) || storage.getBoard();
  return {
    dataDir: storage.dataDir,
    revision: storage.getRevision(),
    boards,
    activeBoard,
  };
}

// Dual-client UI metadata: works in Antigravity (aux_pane + global) and Codex (thread + global)
const PANE_META = {
  ui: { resourceUri: APP_URI },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "项目公告" },
      { type: "global", title: "项目公告" },
    ],
  },
  "openai/ui": {
    entrypoints: [
      { type: "thread", title: "项目公告" },
      { type: "global", title: "项目公告" },
    ],
  },
};

const APP_ONLY_META = {
  ui: { visibility: ["app"] },
};

const server = new McpServer({
  name: "project-board",
  version: "1.0.0",
});

// Register MCP App HTML resource
server.registerResource(
  "project-board-app",
  APP_URI,
  {
    title: "项目公告板",
    description: "类似飞书群公告的项目信息板（支持 Antigravity 与 Codex 多端本地同步）",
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

// 1. Primary UI entrypoint tool (model + host entrypoints)
server.registerTool(
  "open_project_board",
  {
    title: "打开项目公告板",
    description:
      "打开类似飞书群公告的项目信息板界面，支持按项目切换、查看、编辑和一键复制重要信息（PID、Git 仓库、Wiki 文档、环境域名等）。",
    inputSchema: {
      boardId: z.string().optional().describe("可选：指定要打开的项目公告 ID 或标题关键词"),
    },
    _meta: PANE_META,
  },
  async ({ boardId }) => {
    const snapshot = buildSnapshot(boardId);
    const active = snapshot.activeBoard;
    const summary = active
      ? `已打开项目公告「${active.title}」（共 ${snapshot.boards.length} 个项目，目录：${snapshot.dataDir}）。\n\n${active.content}`
      : `当前共有 ${snapshot.boards.length} 个项目公告。`;
    return {
      content: [{ type: "text", text: summary }],
      structuredContent: snapshot,
    };
  }
);

// 2. Model tools for reading/updating boards from conversation
server.registerTool(
  "list_project_boards",
  {
    title: "列出所有项目公告",
    description: "列出所有已保存的项目公告标题、ID、标签、置顶状态和最近修改时间。",
    inputSchema: {
      tag: z.string().optional().describe("可选：按标签过滤"),
    },
  },
  async ({ tag }) => {
    let boards = storage.listBoards();
    if (tag && tag.trim()) {
      const q = tag.trim().toLowerCase();
      boards = boards.filter((b) => b.tags.some((t) => t.toLowerCase() === q));
    }
    const text =
      boards.length === 0
        ? "暂无匹配的项目公告。"
        : boards
            .map(
              (b) =>
                `- ${b.pinned ? "[置顶] " : ""}${b.title} (id: ${b.id})${b.tags.length ? ` [${b.tags.join(", ")}]` : ""} | 更新于 ${b.updatedAt}`
            )
            .join("\n");
    return {
      content: [{ type: "text", text }],
      structuredContent: { dataDir: storage.dataDir, revision: storage.getRevision(), boards },
    };
  }
);

server.registerTool(
  "get_project_board",
  {
    title: "读取项目公告内容",
    description: "读取指定项目公告的完整 Markdown 内容（如 PID、Git 地址、需求文档、技术方案、域名等）。",
    inputSchema: {
      boardId: z.string().describe("项目公告的 ID 或标题关键词"),
    },
  },
  async ({ boardId }) => {
    const board = storage.getBoard(boardId);
    if (!board) {
      return {
        isError: true,
        content: [{ type: "text", text: `未找到匹配「${boardId}」的项目公告。` }],
      };
    }
    return {
      content: [
        {
          type: "text",
          text: `# ${board.title}\n标签: ${board.tags.join(", ") || "无"}\n更新时间: ${board.updatedAt}\n文件: ${board.filePath}\n\n${board.content}`,
        },
      ],
      structuredContent: { board, revision: storage.getRevision() },
    };
  }
);

server.registerTool(
  "save_project_board",
  {
    title: "创建或更新项目公告",
    description:
      "创建新的项目公告，或更新已有公告（支持全量覆盖或 append 追加新条目）。保存后会实时同步到 Antigravity 和 Codex。",
    inputSchema: {
      id: z.string().optional().describe("已有公告 ID（更新时传入；新建时可省略，将按标题自动生成）"),
      title: z.string().describe("项目公告标题"),
      content: z.string().describe("Markdown 格式的公告正文内容"),
      tags: z.array(z.string()).optional().describe("标签列表，例如 ['硬件', '闹钟']"),
      pinned: z.boolean().optional().describe("是否置顶"),
      append: z.boolean().optional().describe("为 true 时将 content 追加到已有正文末尾，而不是覆盖"),
    },
    _meta: PANE_META,
  },
  async ({ id, title, content, tags, pinned, append }) => {
    const saved = storage.saveBoard({ id, title, content, tags, pinned, append });
    const snapshot = buildSnapshot(saved.id);
    return {
      content: [
        {
          type: "text",
          text: `已保存项目公告「${saved.title}」(id: ${saved.id})，文件路径：${saved.filePath}`,
        },
      ],
      structuredContent: snapshot,
    };
  }
);

server.registerTool(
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
    },
    _meta: APP_ONLY_META,
  },
  async ({ knownRevision, boardId }) => {
    const currentRevision = storage.getRevision();
    if (knownRevision && knownRevision === currentRevision) {
      return {
        content: [{ type: "text", text: "unchanged" }],
        structuredContent: { changed: false, revision: currentRevision },
      };
    }
    return {
      content: [{ type: "text", text: "updated" }],
      structuredContent: { changed: true, ...buildSnapshot(boardId) },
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
    },
    _meta: APP_ONLY_META,
  },
  async ({ boardId }) => {
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: buildSnapshot(boardId),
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
      content: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ id, title, tags, pinned, content }) => {
    const saved = storage.saveBoard({ id, title, tags, pinned, content });
    return {
      content: [{ type: "text", text: "saved" }],
      structuredContent: buildSnapshot(saved.id),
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
    },
    _meta: APP_ONLY_META,
  },
  async ({ boardId }) => {
    storage.togglePin(boardId);
    return {
      content: [{ type: "text", text: "pinned-toggled" }],
      structuredContent: buildSnapshot(boardId),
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
    },
    _meta: APP_ONLY_META,
  },
  async ({ boardId }) => {
    storage.deleteBoard(boardId);
    return {
      content: [{ type: "text", text: "deleted" }],
      structuredContent: buildSnapshot(),
    };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
