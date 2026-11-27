import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export interface BoardMeta {
  id: string;
  title: string;
  tags: string[];
  pinned: boolean;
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
  content: string;
  append?: boolean;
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
> 点击右上角「编辑」可直接修改本公告；也可直接让 Antigravity 或 Codex 帮你读取、追加链接或更新内容。
> 所有项目公告以 Markdown 形式保存在本地共享目录中，Antigravity 与 Codex 自动实时同步。
`;

export function resolveDataDir(cliArg?: string): string {
  const raw = cliArg || process.env.PROJECT_BOARD_DATA_DIR || path.join(os.homedir(), ".project-boards");
  if (raw.startsWith("~/")) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return path.resolve(raw);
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

function parseFrontmatter(raw: string, fallbackId: string, fileStat: fs.Stats): Omit<Board, "filePath" | "preview"> {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return {
      id: fallbackId,
      title: fallbackId,
      tags: [],
      pinned: false,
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
      tags = parseTagsValue(val);
    }
  }

  return { id, title, tags, pinned, updatedAt, content: body };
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

function parseTagsValue(val: string): string[] {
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

function serializeBoard(board: {
  id: string;
  title: string;
  tags: string[];
  pinned: boolean;
  updatedAt: string;
  content: string;
}): string {
  const fm = [
    "---",
    `id: ${JSON.stringify(board.id)}`,
    `title: ${JSON.stringify(board.title)}`,
    `tags: ${JSON.stringify(board.tags)}`,
    `pinned: ${board.pinned ? "true" : "false"}`,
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
        const raw = fs.readFileSync(filePath, "utf8");
        const stat = fs.statSync(filePath);
        const fallbackId = path.basename(filePath, ".md");
        const parsed = parseFrontmatter(raw, fallbackId, stat);
        boards.push({
          id: parsed.id,
          title: parsed.title,
          tags: parsed.tags,
          pinned: parsed.pinned,
          updatedAt: parsed.updatedAt,
          filePath,
          preview: makePreview(parsed.content),
        });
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
    const raw = fs.readFileSync(targetMeta.filePath, "utf8");
    const stat = fs.statSync(targetMeta.filePath);
    const parsed = parseFrontmatter(raw, path.basename(targetMeta.filePath, ".md"), stat);
    return {
      ...parsed,
      filePath: targetMeta.filePath,
      preview: makePreview(parsed.content),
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

  togglePin(id: string): Board | null {
    const existing = this.getBoard(id);
    if (!existing) return null;
    return this.saveBoard({
      id: existing.id,
      title: existing.title,
      tags: existing.tags,
      pinned: !existing.pinned,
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
