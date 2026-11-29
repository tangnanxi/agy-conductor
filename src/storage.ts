import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export interface ConversationBinding {
  id: string;
  title?: string;
}

export interface BoardMeta {
  id: string;
  title: string;
  tags: string[];
  pinned: boolean;
  conversations: ConversationBinding[];
  workspaces: string[];
  updatedAt: string;
  filePath: string;
  preview: string;
}

export interface Board extends BoardMeta {
  content: string;
}

export interface SaveBoardInput {
  id?: string;
  title: string;
  tags?: string[];
  pinned?: boolean;
  conversations?: ConversationBinding[];
  workspaces?: string[];
  content: string;
  append?: boolean;
}

export interface ContextQuery {
  boardId?: string;
  conversationId?: string;
  workspace?: string;
}

export interface ResolvedBoardResult {
  board: Board | null;
  matchedBoardId: string | null;
  matchedBy: "boardId" | "conversation" | "workspace" | "default" | "none";
}

const DEFAULT_SAMPLE_CONTENT = `## 常用入口
- Git 仓库: https://github.com/your-org/your-repo
- 需求文档: https://wiki.example.com/prd
- 技术方案: https://wiki.example.com/tech-design
- UI 设计稿: https://mastergo.com/file/example

## 关键标识与环境
- 项目 PID: demo_pid_123456
- 预发环境: https://staging.example.com
- 线上环境: https://prod.example.com

## 备注
> 点击右上角「编辑」可直接修改本公告；也可直接对 AI 说「绑定当前对话到这个公告」或「打开本对话公告」。
> 所有项目公告以 Markdown 形式保存在本地共享目录中，Antigravity 与 Codex 自动实时同步。
`;

export function resolveDataDir(cliArg?: string): string {
  const raw = cliArg || process.env.PROJECT_BOARD_DATA_DIR || path.join(os.homedir(), ".project-boards");
  if (raw.startsWith("~/")) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return path.resolve(raw);
}

function normalizeWorkspacePath(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";
  const expanded = trimmed.startsWith("~/") ? path.join(os.homedir(), trimmed.slice(2)) : trimmed;
  return path.resolve(expanded).replace(/\/+$/, "");
}

function slugify(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (cleaned) {
    return cleaned.slice(0, 64);
  }
  return `board-${Date.now().toString(36)}`;
}

function sanitizeId(id: string): string {
  const safe = id.trim().replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return safe || `board-${Date.now().toString(36)}`;
}

function unquote(val: string): string {
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    try {
      return JSON.parse(val);
    } catch {
      return val.slice(1, -1);
    }
  }
  return val;
}

function parseStringArrayValue(val: string): string[] {
  if (!val || val === "[]") return [];
  if (val.startsWith("[") && val.endsWith("]")) {
    try {
      const parsed = JSON.parse(val);
      if (Array.isArray(parsed)) {
        return parsed.map((x) => String(x).trim()).filter(Boolean);
      }
    } catch {
      return val
        .slice(1, -1)
        .split(",")
        .map((s) => unquote(s.trim()))
        .filter(Boolean);
    }
  }
  return val
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseConversationsValue(val: string): ConversationBinding[] {
  if (!val || val === "[]") return [];
  try {
    const parsed = JSON.parse(val);
    if (!Array.isArray(parsed)) return [];
    const out: ConversationBinding[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (typeof item === "string" && item.trim()) {
        const id = item.trim();
        if (!seen.has(id)) {
          seen.add(id);
          out.push({ id });
        }
      } else if (item && typeof item === "object" && typeof item.id === "string" && item.id.trim()) {
        const id = item.id.trim();
        if (!seen.has(id)) {
          seen.add(id);
          const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : undefined;
          out.push(title ? { id, title } : { id });
        }
      }
    }
    return out;
  } catch {
    return [];
  }
}

function normalizeConversations(list: ConversationBinding[]): ConversationBinding[] {
  const map = new Map<string, ConversationBinding>();
  for (const item of list) {
    const id = item.id?.trim();
    if (!id) continue;
    const title = item.title?.trim();
    const prev = map.get(id);
    map.set(id, title ? { id, title } : prev ?? { id });
  }
  return Array.from(map.values());
}

function normalizeWorkspaces(list: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    const norm = normalizeWorkspacePath(raw);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

function parseFrontmatter(raw: string, fallbackId: string, fileStat: fs.Stats): Omit<Board, "filePath" | "preview"> {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return {
      id: fallbackId,
      title: fallbackId,
      tags: [],
      pinned: false,
      conversations: [],
      workspaces: [],
      updatedAt: fileStat.mtime.toISOString(),
      content: normalized.trim(),
    };
  }

  const endIndex = normalized.indexOf("\n---\n", 4);
  if (endIndex === -1) {
    return {
      id: fallbackId,
      title: fallbackId,
      tags: [],
      pinned: false,
      conversations: [],
      workspaces: [],
      updatedAt: fileStat.mtime.toISOString(),
      content: normalized.trim(),
    };
  }

  const fmBlock = normalized.slice(4, endIndex);
  const body = normalized.slice(endIndex + 5).replace(/^\n+/, "");

  let id = fallbackId;
  let title = fallbackId;
  let tags: string[] = [];
  let pinned = false;
  let conversations: ConversationBinding[] = [];
  let workspaces: string[] = [];
  let updatedAt = fileStat.mtime.toISOString();

  for (const line of fmBlock.split("\n")) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    const val = line.slice(colon + 1).trim();

    if (key === "id" && val) {
      id = unquote(val);
    } else if (key === "title" && val) {
      title = unquote(val);
    } else if (key === "pinned") {
      pinned = val === "true";
    } else if (key === "updatedAt" && val) {
      updatedAt = unquote(val);
    } else if (key === "tags") {
      tags = parseStringArrayValue(val);
    } else if (key === "conversations") {
      conversations = parseConversationsValue(val);
    } else if (key === "workspaces") {
      workspaces = normalizeWorkspaces(parseStringArrayValue(val));
    }
  }

  return { id, title, tags, pinned, conversations, workspaces, updatedAt, content: body };
}

function serializeBoard(board: {
  id: string;
  title: string;
  tags: string[];
  pinned: boolean;
  conversations: ConversationBinding[];
  workspaces: string[];
  updatedAt: string;
  content: string;
}): string {
  const fm = [
    "---",
    `id: ${JSON.stringify(board.id)}`,
    `title: ${JSON.stringify(board.title)}`,
    `tags: ${JSON.stringify(board.tags)}`,
    `pinned: ${board.pinned ? "true" : "false"}`,
    `conversations: ${JSON.stringify(board.conversations)}`,
    `workspaces: ${JSON.stringify(board.workspaces)}`,
    `updatedAt: ${JSON.stringify(board.updatedAt)}`,
    "---",
    "",
  ].join("\n");
  return `${fm}${board.content.replace(/\r\n/g, "\n").trimEnd()}\n`;
}

function makePreview(content: string): string {
  const lines = content
    .split("\n")
    .map((l) => l.replace(/^#+\s*/, "").replace(/^[-*>\s]+/, "").trim())
    .filter(Boolean);
  return (lines[0] || "暂无内容").slice(0, 80);
}

function atomicWrite(filePath: string, data: string): void {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, data, "utf8");
  fs.renameSync(tmpPath, filePath);
}

export class BoardStorage {
  readonly dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.ensureReady();
  }

  ensureReady(): void {
    if (!fs.existsSync(this.dataDir)) {
      fs.mkdirSync(this.dataDir, { recursive: true });
    }
    const mdFiles = this.getMarkdownFiles();
    if (mdFiles.length === 0) {
      const sampleId = "sample-project";
      const filePath = this.filePathForId(sampleId);
      const payload = {
        id: sampleId,
        title: "示例项目-信息同步",
        tags: ["示例", "项目公告"],
        pinned: true,
        conversations: [],
        workspaces: [],
        updatedAt: new Date().toISOString(),
        content: DEFAULT_SAMPLE_CONTENT,
      };
      atomicWrite(filePath, serializeBoard(payload));
    }
  }

  private getMarkdownFiles(): string[] {
    if (!fs.existsSync(this.dataDir)) return [];
    return fs
      .readdirSync(this.dataDir)
      .filter((name) => name.endsWith(".md") && !name.startsWith("."))
      .map((name) => path.join(this.dataDir, name));
  }

  private filePathForId(id: string): string {
    return path.join(this.dataDir, `${sanitizeId(id)}.md`);
  }

  private readBoardFile(filePath: string): Board {
    const raw = fs.readFileSync(filePath, "utf8");
    const stat = fs.statSync(filePath);
    const parsed = parseFrontmatter(raw, path.basename(filePath, ".md"), stat);
    return {
      ...parsed,
      filePath,
      preview: makePreview(parsed.content),
    };
  }

  getRevision(): string {
    const files = this.getMarkdownFiles().sort();
    const hash = crypto.createHash("sha1");
    for (const file of files) {
      try {
        const stat = fs.statSync(file);
        hash.update(`${path.basename(file)}:${stat.mtimeMs}:${stat.size}|`);
      } catch {
        // Ignore concurrent delete
      }
    }
    return hash.digest("hex").slice(0, 16);
  }

  listBoards(): BoardMeta[] {
    this.ensureReady();
    const boards: BoardMeta[] = [];
    for (const filePath of this.getMarkdownFiles()) {
      try {
        const full = this.readBoardFile(filePath);
        const { content: _content, ...meta } = full;
        boards.push(meta);
      } catch {
        // Skip unreadable files
      }
    }

    boards.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
    });
    return boards;
  }

  getBoard(idOrTitle?: string): Board | null {
    this.ensureReady();
    const all = this.listBoards();
    if (all.length === 0) return null;

    let targetMeta: BoardMeta | undefined;
    if (!idOrTitle || !idOrTitle.trim()) {
      targetMeta = all[0];
    } else {
      const q = idOrTitle.trim().toLowerCase();
      targetMeta =
        all.find((b) => b.id.toLowerCase() === q) ||
        all.find((b) => b.title.toLowerCase() === q) ||
        all.find((b) => b.title.toLowerCase().includes(q) || b.id.toLowerCase().includes(q));
    }

    if (!targetMeta) return null;
    return this.readBoardFile(targetMeta.filePath);
  }

  findBoardByConversation(conversationId: string): BoardMeta | null {
    const q = conversationId.trim();
    if (!q) return null;
    const all = this.listBoards();
    return all.find((b) => b.conversations.some((c) => c.id === q)) ?? null;
  }

  findBoardByWorkspace(workspace: string): BoardMeta | null {
    const norm = normalizeWorkspacePath(workspace);
    if (!norm) return null;
    const all = this.listBoards();

    let best: { meta: BoardMeta; score: number } | null = null;
    for (const meta of all) {
      for (const ws of meta.workspaces) {
        if (norm === ws) {
          return meta;
        }
        if (norm.startsWith(ws + path.sep)) {
          const score = ws.length;
          if (!best || score > best.score) {
            best = { meta, score };
          }
        }
      }
    }
    return best?.meta ?? null;
  }

  resolveBoard(query: ContextQuery): ResolvedBoardResult {
    this.ensureReady();
    const all = this.listBoards();
    if (all.length === 0) {
      return { board: null, matchedBoardId: null, matchedBy: "none" };
    }

    const convMatch = query.conversationId ? this.findBoardByConversation(query.conversationId) : null;
    const wsMatch = query.workspace ? this.findBoardByWorkspace(query.workspace) : null;
    const contextMatch = convMatch || wsMatch;

    if (query.boardId && query.boardId.trim()) {
      const found = this.getBoard(query.boardId);
      if (found) {
        return {
          board: found,
          matchedBoardId: contextMatch?.id ?? null,
          matchedBy: "boardId",
        };
      }
    }

    if (convMatch) {
      return {
        board: this.readBoardFile(convMatch.filePath),
        matchedBoardId: convMatch.id,
        matchedBy: "conversation",
      };
    }

    if (wsMatch) {
      return {
        board: this.readBoardFile(wsMatch.filePath),
        matchedBoardId: wsMatch.id,
        matchedBy: "workspace",
      };
    }

    return {
      board: this.readBoardFile(all[0].filePath),
      matchedBoardId: null,
      matchedBy: query.conversationId || query.workspace ? "none" : "default",
    };
  }

  saveBoard(input: SaveBoardInput): Board {
    if (!fs.existsSync(this.dataDir)) {
      fs.mkdirSync(this.dataDir, { recursive: true });
    }

    const existing = input.id ? this.getBoard(input.id) : null;
    const id = existing ? existing.id : sanitizeId(input.id || slugify(input.title));
    const filePath = existing ? existing.filePath : this.filePathForId(id);

    const tags = (input.tags ?? existing?.tags ?? [])
      .map((t) => t.trim())
      .filter(Boolean);
    const uniqueTags = Array.from(new Set(tags));
    const pinned = input.pinned ?? existing?.pinned ?? false;
    const conversations = normalizeConversations(input.conversations ?? existing?.conversations ?? []);
    const workspaces = normalizeWorkspaces(input.workspaces ?? existing?.workspaces ?? []);
    const updatedAt = new Date().toISOString();

    let nextContent = input.content;
    if (input.append && existing?.content) {
      nextContent = `${existing.content.trimEnd()}\n\n${input.content.trim()}`;
    }

    const payload = {
      id,
      title: input.title.trim() || existing?.title || id,
      tags: uniqueTags,
      pinned,
      conversations,
      workspaces,
      updatedAt,
      content: nextContent,
    };

    atomicWrite(filePath, serializeBoard(payload));

    return {
      ...payload,
      filePath,
      preview: makePreview(payload.content),
    };
  }

  bindConversation(boardId: string, binding: ConversationBinding): Board | null {
    const convId = binding.id.trim();
    if (!convId) return null;
    const target = this.getBoard(boardId);
    if (!target) return null;

    // One conversation maps to one primary board (like Feishu group <-> announcement):
    // move binding from any other board to this target board.
    for (const meta of this.listBoards()) {
      if (meta.id !== target.id && meta.conversations.some((c) => c.id === convId)) {
        const other = this.readBoardFile(meta.filePath);
        this.saveBoard({
          id: other.id,
          title: other.title,
          tags: other.tags,
          pinned: other.pinned,
          conversations: other.conversations.filter((c) => c.id !== convId),
          workspaces: other.workspaces,
          content: other.content,
        });
      }
    }

    const updatedConvs = normalizeConversations([
      ...target.conversations.filter((c) => c.id !== convId),
      { id: convId, title: binding.title?.trim() || undefined },
    ]);

    return this.saveBoard({
      id: target.id,
      title: target.title,
      tags: target.tags,
      pinned: target.pinned,
      conversations: updatedConvs,
      workspaces: target.workspaces,
      content: target.content,
    });
  }

  unbindConversation(boardId: string, conversationId: string): Board | null {
    const target = this.getBoard(boardId);
    if (!target) return null;
    const convId = conversationId.trim();
    return this.saveBoard({
      id: target.id,
      title: target.title,
      tags: target.tags,
      pinned: target.pinned,
      conversations: target.conversations.filter((c) => c.id !== convId),
      workspaces: target.workspaces,
      content: target.content,
    });
  }

  bindWorkspace(boardId: string, workspace: string): Board | null {
    const norm = normalizeWorkspacePath(workspace);
    if (!norm) return null;
    const target = this.getBoard(boardId);
    if (!target) return null;

    return this.saveBoard({
      id: target.id,
      title: target.title,
      tags: target.tags,
      pinned: target.pinned,
      conversations: target.conversations,
      workspaces: normalizeWorkspaces([...target.workspaces, norm]),
      content: target.content,
    });
  }

  unbindWorkspace(boardId: string, workspace: string): Board | null {
    const norm = normalizeWorkspacePath(workspace);
    const target = this.getBoard(boardId);
    if (!target) return null;
    return this.saveBoard({
      id: target.id,
      title: target.title,
      tags: target.tags,
      pinned: target.pinned,
      conversations: target.conversations,
      workspaces: target.workspaces.filter((w) => w !== norm),
      content: target.content,
    });
  }

  togglePin(id: string): Board | null {
    const existing = this.getBoard(id);
    if (!existing) return null;
    return this.saveBoard({
      id: existing.id,
      title: existing.title,
      tags: existing.tags,
      pinned: !existing.pinned,
      conversations: existing.conversations,
      workspaces: existing.workspaces,
      content: existing.content,
    });
  }

  deleteBoard(id: string): boolean {
    const existing = this.getBoard(id);
    if (!existing) return false;
    if (fs.existsSync(existing.filePath)) {
      fs.unlinkSync(existing.filePath);
      return true;
    }
    return false;
  }
}
