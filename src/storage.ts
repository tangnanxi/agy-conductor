import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export interface ConversationBinding {
  id: string;
  title?: string;
}

export interface ProjectLink {
  name: string;
  localPath?: string;
  gitUrl?: string;
  notes?: string;
}

export interface DocLink {
  title: string;
  url: string;
  notes?: string;
}

export interface CloudDocBinding {
  provider: string;
  docId?: string;
  docUrl?: string;
  lastSyncedAt?: string;
}

export interface BoardMeta {
  id: string;
  title: string;
  tags: string[];
  pinned: boolean;
  conversations: ConversationBinding[];
  workspaces: string[];
  projects: ProjectLink[];
  docs: DocLink[];
  cloudDoc?: CloudDocBinding;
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
  projects?: ProjectLink[];
  docs?: DocLink[];
  cloudDoc?: CloudDocBinding | null;
  content: string;
  append?: boolean;
}

export interface ContextQuery {
  boardId?: string;
  conversationId?: string;
  workspace?: string;
}

export interface ActiveSessionHint {
  conversationId?: string;
  workspace?: string;
  updatedAt?: number;
}

export interface CloudSuggestion {
  id: string;
  kind: "deploy" | "feature" | "troubleshoot" | "custom";
  title: string;
  docStyle: string;
  evidence: string;
  updatedAt?: number;
}

export interface ResolvedBoardResult {
  board: Board | null;
  matchedBoardId: string | null;
  matchedBy: "boardId" | "conversation" | "workspace" | "default" | "none";
}

export interface SyncProgressInput {
  boardId?: string;
  title?: string;
  tags?: string[];
  conversationId?: string;
  conversationTitle?: string;
  workspace?: string;
  source?: string;
  goal?: string;
  completed?: string[];
  inProgress?: string[];
  blockers?: string[];
  decisions?: string[];
  nextSteps?: string[];
  summary?: string;
  announcementNote?: string;
  pinnedNote?: string;
  upsertFacts?: Record<string, string> | Array<{ key: string; value: string }>;
  removeFacts?: string[];
  upsertConstraints?: Array<{ topic: string; rule: string } | string>;
  removeConstraints?: string[];
  projects?: ProjectLink[];
  docs?: DocLink[];
}

export interface LogWorkflowInput {
  boardId?: string;
  title?: string;
  conversationId?: string;
  conversationTitle?: string;
  workspace?: string;
  flow: string;
  result: string;
  source?: string;
  project?: string;
  maxEntries?: number;
}

const SECTION_PINNED = "## 📌 项目公告";
export const SECTION_CONSTRAINTS = "## 🧭 约定与红线";
const SUBSECTION_PROJECTS = "### 🔗 关联项目";
const SUBSECTION_DOCS = "### 📚 参考文档";
const LEGACY_SECTION_PROJECTS = "## 🔗 关联项目";
const SECTION_PROGRESS = "## 🚦 当前任务进度";
const SECTION_WORKFLOW = "## ⚙️ 自动化流程记录";
const SECTION_HANDOFF = "## 🔁 跨会话接力说明";

const HANDOFF_FOOTER_BODY =
  "> 本文件为跨 AI / 跨会话共享上下文频道。接手时请先对齐以上「项目公告（含关联项目与参考文档）」「当前任务进度」与「自动化流程记录」；推进任务或完成自动化流程后，请同步更新本文件（或调用 `sync_context_progress` / `log_workflow_event`）。";

const DEFAULT_SAMPLE_CONTENT = `## 📌 项目公告
项目PID: demo_pid_123456
预发: https://staging.example.com
线上: https://prod.example.com

${SUBSECTION_PROJECTS}
**示例仓库**
git仓库: https://github.com/your-org/your-repo

${SUBSECTION_DOCS}
需求文档: https://wiki.example.com/prd
技术方案: https://wiki.example.com/tech-design
UI稿: https://mastergo.com/file/example

${SECTION_CONSTRAINTS}

${SECTION_PROGRESS}
- **当前目标**: 示例频道，可点击顶部「⚡ 同步进度」或直接对 AI 说「同步当前进度」更新
- **下一步**: 将本频道的 \`.md\` 文件路径发给新会话（Antigravity / Codex）即可一键同步上下文

${SECTION_WORKFLOW}
- 暂无自动化流程记录

${SECTION_HANDOFF}
${HANDOFF_FOOTER_BODY}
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
  const safe = id
    .trim()
    .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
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

function parseProjectsValue(val: string): ProjectLink[] {
  if (!val || val === "[]") return [];
  try {
    const parsed = JSON.parse(val);
    if (!Array.isArray(parsed)) return [];
    const rawList: ProjectLink[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const name = typeof item.name === "string" ? item.name.trim() : "";
      const localPath = typeof item.localPath === "string" && item.localPath.trim() ? item.localPath.trim() : undefined;
      const gitUrl = typeof item.gitUrl === "string" && item.gitUrl.trim() ? item.gitUrl.trim() : undefined;
      const notes = typeof item.notes === "string" && item.notes.trim() ? item.notes.trim() : undefined;
      if (name || localPath || gitUrl) {
        rawList.push({
          name: name || (localPath ? path.basename(localPath) : gitUrl || "未命名项目"),
          ...(localPath ? { localPath } : {}),
          ...(gitUrl ? { gitUrl } : {}),
          ...(notes ? { notes } : {}),
        });
      }
    }
    return normalizeProjects(rawList);
  } catch {
    return [];
  }
}

function parseDocsValue(val: string): DocLink[] {
  if (!val || val === "[]") return [];
  try {
    const parsed = JSON.parse(val);
    if (!Array.isArray(parsed)) return [];
    const rawList: DocLink[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const title = typeof item.title === "string" ? item.title.trim() : "";
      const url = typeof item.url === "string" ? item.url.trim() : "";
      const notes = typeof item.notes === "string" && item.notes.trim() ? item.notes.trim() : undefined;
      if (title || url) {
        rawList.push({
          title: title || url,
          url: url || title,
          ...(notes ? { notes } : {}),
        });
      }
    }
    return normalizeDocs(rawList);
  } catch {
    return [];
  }
}

function normalizeDocs(list: DocLink[]): DocLink[] {
  const out: DocLink[] = [];
  for (const raw of list) {
    const title = raw.title?.trim() || "";
    const url = raw.url?.trim() || "";
    const notes = raw.notes?.trim() || undefined;
    if (!title && !url) continue;

    const existingIdx = out.findIndex(
      (d) =>
        (url && d.url.toLowerCase() === url.toLowerCase()) ||
        (title && d.title.toLowerCase() === title.toLowerCase())
    );

    if (existingIdx >= 0) {
      const prev = out[existingIdx];
      out[existingIdx] = {
        title: title || prev.title,
        url: url || prev.url,
        ...(notes || prev.notes ? { notes: notes || prev.notes } : {}),
      };
    } else {
      out.push({
        title: title || url,
        url: url || title,
        ...(notes ? { notes } : {}),
      });
    }
  }
  return out;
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

function normalizeProjects(list: ProjectLink[]): ProjectLink[] {
  const out: ProjectLink[] = [];
  for (const raw of list) {
    const localPath = raw.localPath?.trim() ? normalizeWorkspacePath(raw.localPath) : undefined;
    const gitUrl = raw.gitUrl?.trim() || undefined;
    const notes = raw.notes?.trim() || undefined;
    const name = raw.name?.trim() || (localPath ? path.basename(localPath) : gitUrl || "");
    if (!name && !localPath && !gitUrl) continue;

    const existingIdx = out.findIndex(
      (p) =>
        (localPath && p.localPath && p.localPath === localPath) ||
        (gitUrl && p.gitUrl && p.gitUrl.toLowerCase() === gitUrl.toLowerCase()) ||
        (name && p.name.toLowerCase() === name.toLowerCase())
    );

    if (existingIdx >= 0) {
      const prev = out[existingIdx];
      out[existingIdx] = {
        name: name || prev.name,
        ...(localPath || prev.localPath ? { localPath: localPath || prev.localPath } : {}),
        ...(gitUrl || prev.gitUrl ? { gitUrl: gitUrl || prev.gitUrl } : {}),
        ...(notes || prev.notes ? { notes: notes || prev.notes } : {}),
      };
    } else {
      out.push({
        name,
        ...(localPath ? { localPath } : {}),
        ...(gitUrl ? { gitUrl } : {}),
        ...(notes ? { notes } : {}),
      });
    }
  }
  return out;
}

function formatLocalTimestamp(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

function findSectionRange(content: string, heading: string): { start: number; end: number } | null {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  let startLine = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === heading) {
      startLine = i;
      break;
    }
  }
  if (startLine === -1) return null;

  let endLine = lines.length;
  for (let i = startLine + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) {
      endLine = i;
      break;
    }
  }
  return { start: startLine, end: endLine };
}

function getSectionBody(content: string, heading: string): string | null {
  const normalized = content.replace(/\r\n/g, "\n");
  const range = findSectionRange(normalized, heading);
  if (!range) return null;
  const lines = normalized.split("\n");
  return lines
    .slice(range.start + 1, range.end)
    .join("\n")
    .trim();
}

/** Select only approved memory layers; never include frontmatter or the handoff footer. */
export function extractBoardContext(content: string, mode: "blind" | "standard" | "full"): string {
  if (mode === "full") return content;
  const allowed = new Set<string>([SECTION_PINNED, LEGACY_SECTION_PROJECTS]);
  if (mode === "standard") {
    allowed.add(SECTION_CONSTRAINTS);
    allowed.add(SECTION_PROGRESS);
  }
  const result: string[] = [];
  let include = false;
  let fence: string | null = null;
  for (const line of content.replace(/\r\n/g, "\n").split("\n")) {
    const marker = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
    }
    if (!fence && /^#{1,2}\s+/.test(line)) {
      include = allowed.has(line.trim());
    }
    if (include) result.push(line);
  }
  return result.join("\n").trim();
}

function memoryKey(text: string): string {
  return text.trim().replace(/[:：]\s*$/, "").trim().toLowerCase();
}

function singleLine(text: string): string {
  if (/[\r\n]/.test(text)) throw new Error("记忆条目必须为单行文本");
  return text.trim();
}

function parseFact(line: string): { key: string; value: string; prefix: string } | null {
  const match = line.match(/^(\s*(?:[-*]\s+)?)([^#\s][^:：]*?)[:：]\s*(.*)$/);
  if (!match || /^https?$/i.test(match[2])) return null;
  const key = match[2].trim().replace(/^\*\*(.*?)\*\*$/, "$1");
  return { key, value: match[3], prefix: match[1] };
}

function upsertPinnedMemory(content: string, input: SyncProgressInput): string {
  const body = getSectionBody(content, SECTION_PINNED) ?? "";
  const lines = body.split("\n");
  // Facts belong only to the top-level announcement, never to project/doc rows.
  const subStart = lines.findIndex((line) => /^###\s+/.test(line));
  let facts = subStart < 0 ? lines : lines.slice(0, subStart);
  const tail = subStart < 0 ? [] : lines.slice(subStart);
  const updates = new Map<string, { key: string; value: string }>();
  const notes: string[] = [];
  for (const note of [input.announcementNote, input.pinnedNote]) {
    for (const line of (note ?? "").split(/\r?\n/)) {
      const fact = parseFact(line);
      if (fact) updates.set(memoryKey(fact.key), fact);
      else if (line.trim()) notes.push(line);
    }
  }
  const entries = Array.isArray(input.upsertFacts)
    ? input.upsertFacts
    : Object.entries(input.upsertFacts ?? {}).map(([key, value]) => ({ key, value }));
  for (const entry of entries) {
    const key = singleLine(entry.key).replace(/[:：]\s*$/, "").trim();
    const value = singleLine(entry.value);
    if (!key) continue;
    if (/[:：]/.test(key) || /^[#*-]/.test(key)) throw new Error("硬事实 Key 不能包含冒号或 Markdown 前缀");
    updates.set(memoryKey(key), { key, value });
  }
  const removals = new Set((input.removeFacts ?? []).map(memoryKey));
  const applied = new Set<string>();
  facts = facts.flatMap((line) => {
    const fact = parseFact(line);
    if (!fact) return [line];
    const key = memoryKey(fact.key);
    if (removals.has(key)) return [];
    const update = updates.get(key);
    if (!update) return [line];
    if (applied.has(key)) return [];
    applied.add(key);
    return [`${fact.prefix}${fact.key}: ${update.value}`];
  });
  while (facts.length && !facts[facts.length - 1].trim()) facts.pop();
  for (const [key, fact] of updates) {
    if (!applied.has(key) && !removals.has(key)) facts.push(`${fact.key}: ${fact.value}`);
  }
  for (const note of notes) {
    if (!facts.some((line) => line.trim() === note.trim())) facts.push(note);
  }
  const merged = [facts.join("\n"), tail.join("\n")].filter(Boolean).join("\n\n");
  return upsertMarkdownSection(content, SECTION_PINNED, merged, [
    SECTION_CONSTRAINTS, SECTION_PROGRESS, SECTION_WORKFLOW, SECTION_HANDOFF,
  ]);
}

function constraintParts(text: string): { topic?: string; text: string } {
  const clean = text.trim().replace(/^[-*]\s+/, "");
  const match = clean.match(/^\[([^\]]+)\]\s*(.*)$/);
  return { ...(match ? { topic: memoryKey(match[1]) } : {}), text: clean };
}

function upsertConstraintMemory(content: string, input: SyncProgressInput): string {
  const existing = getSectionBody(content, SECTION_CONSTRAINTS);
  if (existing !== null && !input.upsertConstraints?.length && !input.removeConstraints?.length) return content;
  let lines = existing ? existing.split("\n") : [];
  for (const entry of input.upsertConstraints ?? []) {
    let text: string;
    if (typeof entry === "string") text = singleLine(entry).replace(/^[-*]\s+/, "");
    else {
      const topic = singleLine(entry.topic);
      const rule = singleLine(entry.rule);
      if (!topic || /[\[\]]/.test(topic)) throw new Error("约定主题不能为空或包含方括号");
      text = `[${topic}] ${rule}`;
    }
    if (!text) continue;
    const item = constraintParts(text);
    const matches = (line: string) => {
      if (!/^\s*[-*]\s+/.test(line)) return false;
      const prev = constraintParts(line);
      return item.topic ? prev.topic === item.topic : prev.text === item.text;
    };
    const index = lines.findIndex(matches);
    if (index < 0) lines.push(`- ${text}`);
    else lines = lines.flatMap((line, i) => i === index ? [`- ${text}`] : matches(line) ? [] : [line]);
  }
  lines = lines.filter((line) => {
    if (!/^\s*[-*]\s+/.test(line)) return true;
    const item = constraintParts(line);
    return !(input.removeConstraints ?? []).some((raw) => {
      const remove = constraintParts(singleLine(raw));
      return item.text === remove.text || Boolean(item.topic && (
        item.topic === memoryKey(remove.text) || item.topic === remove.topic && /^\[[^\]]+\]$/.test(remove.text)
      ));
    });
  });
  return upsertMarkdownSection(content, SECTION_CONSTRAINTS, lines.join("\n"), [
    SECTION_PROGRESS, SECTION_WORKFLOW, SECTION_HANDOFF,
  ]);
}

function upsertMarkdownSection(
  content: string,
  heading: string,
  body: string,
  insertBeforeHeadings: string[] = []
): string {
  const normalized = content.replace(/\r\n/g, "\n").trimEnd();
  const sectionBlock = `${heading}\n${body.trim()}`;
  const range = findSectionRange(normalized, heading);

  if (range) {
    const lines = normalized.split("\n");
    const before = lines.slice(0, range.start).join("\n").trimEnd();
    const after = lines.slice(range.end).join("\n").trimStart();
    return [before, sectionBlock, after].filter(Boolean).join("\n\n");
  }

  // Insert before the first matching anchor heading if present
  const lines = normalized.split("\n");
  let anchorLine = -1;
  for (const anchor of insertBeforeHeadings) {
    const anchorRange = findSectionRange(normalized, anchor);
    if (anchorRange && (anchorLine === -1 || anchorRange.start < anchorLine)) {
      anchorLine = anchorRange.start;
    }
  }

  if (anchorLine !== -1) {
    const before = lines.slice(0, anchorLine).join("\n").trimEnd();
    const after = lines.slice(anchorLine).join("\n").trimStart();
    return [before, sectionBlock, after].filter(Boolean).join("\n\n");
  }

  return normalized ? `${normalized}\n\n${sectionBlock}` : sectionBlock;
}

function removeMarkdownSection(content: string, heading: string): string {
  const normalized = content.replace(/\r\n/g, "\n").trimEnd();
  const range = findSectionRange(normalized, heading);
  if (!range) return normalized;
  const lines = normalized.split("\n");
  const before = lines.slice(0, range.start).join("\n").trimEnd();
  const after = lines.slice(range.end).join("\n").trimStart();
  return [before, after].filter(Boolean).join("\n\n");
}

function findSubsectionRange(sectionBody: string, subheading: string): { start: number; end: number } | null {
  const lines = sectionBody.replace(/\r\n/g, "\n").split("\n");
  let startLine = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === subheading) {
      startLine = i;
      break;
    }
  }
  if (startLine === -1) return null;

  let endLine = lines.length;
  for (let i = startLine + 1; i < lines.length; i++) {
    if (/^#{2,3}\s+/.test(lines[i])) {
      endLine = i;
      break;
    }
  }
  return { start: startLine, end: endLine };
}

function upsertSubsectionInsidePinned(
  content: string,
  subheading: string,
  body: string | null,
  insertBeforeSubheadings: string[] = []
): string {
  const existingPinned = getSectionBody(content, SECTION_PINNED);

  if (!body || !body.trim()) {
    if (existingPinned === null) return content;
    const range = findSubsectionRange(existingPinned, subheading);
    if (!range) return content;
    const lines = existingPinned.split("\n");
    const before = lines.slice(0, range.start).join("\n").trimEnd();
    const after = lines.slice(range.end).join("\n").trimStart();
    const nextPinnedBody = [before, after].filter(Boolean).join("\n\n");
    return upsertMarkdownSection(content, SECTION_PINNED, nextPinnedBody, [
      SECTION_CONSTRAINTS,
      SECTION_PROGRESS,
      SECTION_WORKFLOW,
      SECTION_HANDOFF,
    ]);
  }

  const block = `${subheading}\n${body.trim()}`;

  if (existingPinned !== null) {
    const range = findSubsectionRange(existingPinned, subheading);
    let nextPinnedBody: string;
    if (range) {
      const lines = existingPinned.split("\n");
      const before = lines.slice(0, range.start).join("\n").trimEnd();
      const after = lines.slice(range.end).join("\n").trimStart();
      nextPinnedBody = [before, block, after].filter(Boolean).join("\n\n");
    } else {
      let anchorLine = -1;
      for (const anchor of insertBeforeSubheadings) {
        const r = findSubsectionRange(existingPinned, anchor);
        if (r && (anchorLine === -1 || r.start < anchorLine)) {
          anchorLine = r.start;
        }
      }
      if (anchorLine !== -1) {
        const lines = existingPinned.split("\n");
        const before = lines.slice(0, anchorLine).join("\n").trimEnd();
        const after = lines.slice(anchorLine).join("\n").trimStart();
        nextPinnedBody = [before, block, after].filter(Boolean).join("\n\n");
      } else {
        nextPinnedBody = existingPinned ? `${existingPinned.trimEnd()}\n\n${block}` : block;
      }
    }
    return upsertMarkdownSection(content, SECTION_PINNED, nextPinnedBody, [
      SECTION_CONSTRAINTS,
      SECTION_PROGRESS,
      SECTION_WORKFLOW,
      SECTION_HANDOFF,
    ]);
  }

  return upsertMarkdownSection(content, SECTION_PINNED, block, [
    SECTION_CONSTRAINTS,
    SECTION_PROGRESS,
    SECTION_WORKFLOW,
    SECTION_HANDOFF,
  ]);
}

function upsertProjectsInsidePinned(content: string, projects: ProjectLink[]): string {
  const work = removeMarkdownSection(content, LEGACY_SECTION_PROJECTS);
  return upsertSubsectionInsidePinned(
    work,
    SUBSECTION_PROJECTS,
    projects.length > 0 ? renderProjectsSection(projects) : null,
    [SUBSECTION_DOCS]
  );
}

function upsertDocsInsidePinned(content: string, docs: DocLink[]): string {
  return upsertSubsectionInsidePinned(
    content,
    SUBSECTION_DOCS,
    docs.length > 0 ? renderDocsSection(docs) : null
  );
}

function renderProjectsSection(projects: ProjectLink[]): string {
  return projects
    .map((p) => {
      const lines: string[] = [`**${p.name}**${p.notes ? `（${p.notes}）` : ""}`];
      if (p.localPath) lines.push(`本机路径: \`${p.localPath}\``);
      if (p.gitUrl) lines.push(`git仓库: ${p.gitUrl}`);
      return lines.join("\n");
    })
    .join("\n\n");
}

function renderDocsSection(docs: DocLink[]): string {
  return docs
    .map((d) => {
      const base = `${d.title}: ${d.url}`;
      return d.notes ? `${base}（${d.notes}）` : base;
    })
    .join("\n");
}

function ensureHandoffFooter(content: string): string {
  return upsertMarkdownSection(content, SECTION_HANDOFF, HANDOFF_FOOTER_BODY);
}

function parseCloudDocValue(val: string): CloudDocBinding | undefined {
  if (!val || val === "null" || val === "{}") return undefined;
  try {
    const parsed = JSON.parse(val);
    if (!parsed || typeof parsed !== "object") return undefined;
    const provider = typeof parsed.provider === "string" && parsed.provider.trim() ? parsed.provider.trim() : "";
    const docId = typeof parsed.docId === "string" && parsed.docId.trim() ? parsed.docId.trim() : undefined;
    const docUrl = typeof parsed.docUrl === "string" && parsed.docUrl.trim() ? parsed.docUrl.trim() : undefined;
    const lastSyncedAt =
      typeof parsed.lastSyncedAt === "string" && parsed.lastSyncedAt.trim() ? parsed.lastSyncedAt.trim() : undefined;
    if (!provider && !docId && !docUrl) return undefined;
    return {
      provider: provider || "lark-doc",
      ...(docId ? { docId } : {}),
      ...(docUrl ? { docUrl } : {}),
      ...(lastSyncedAt ? { lastSyncedAt } : {}),
    };
  } catch {
    return undefined;
  }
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
      projects: [],
      docs: [],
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
      projects: [],
      docs: [],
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
  let projects: ProjectLink[] = [];
  let docs: DocLink[] = [];
  let cloudDoc: CloudDocBinding | undefined;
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
    } else if (key === "projects") {
      projects = parseProjectsValue(val);
    } else if (key === "docs") {
      docs = parseDocsValue(val);
    } else if (key === "cloudDoc") {
      cloudDoc = parseCloudDocValue(val);
    }
  }

  return { id, title, tags, pinned, conversations, workspaces, projects, docs, ...(cloudDoc ? { cloudDoc } : {}), updatedAt, content: body };
}

function serializeBoard(board: {
  id: string;
  title: string;
  tags: string[];
  pinned: boolean;
  conversations: ConversationBinding[];
  workspaces: string[];
  projects: ProjectLink[];
  docs: DocLink[];
  cloudDoc?: CloudDocBinding;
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
    `projects: ${JSON.stringify(board.projects)}`,
    `docs: ${JSON.stringify(board.docs)}`,
    ...(board.cloudDoc ? [`cloudDoc: ${JSON.stringify(board.cloudDoc)}`] : []),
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

export function buildHandoffPrompt(board: Pick<BoardMeta, "title" | "filePath">): string {
  return `请先读取本地上下文频道文件 ${board.filePath}，对齐「${board.title}」的项目公告、关联项目、当前任务进度与自动化流程记录后再继续。`;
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
        projects: [],
        docs: [],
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

  readActiveSession(): ActiveSessionHint | null {
    try {
      const filePath = path.join(this.dataDir, ".active-session.json");
      if (!fs.existsSync(filePath)) return null;
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (!parsed || typeof parsed !== "object") return null;
      const conversationId =
        typeof parsed.conversationId === "string" && parsed.conversationId.trim()
          ? parsed.conversationId.trim()
          : undefined;
      const workspace =
        typeof parsed.workspace === "string" && parsed.workspace.trim()
          ? parsed.workspace.trim()
          : undefined;
      if (!conversationId && !workspace) return null;
      return {
        conversationId,
        workspace,
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : undefined,
      };
    } catch {
      return null;
    }
  }

  readSessionSuggestions(conversationId?: string): CloudSuggestion[] {
    if (!conversationId || !conversationId.trim()) return [];
    try {
      const filePath = path.join(this.dataDir, ".session-suggestions.json");
      if (!fs.existsSync(filePath)) return [];
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      const list = parsed?.conversations?.[conversationId.trim()];
      if (!Array.isArray(list)) return [];
      return list
        .filter((x) => x && typeof x === "object" && typeof x.title === "string")
        .map((x) => ({
          id: String(x.id || x.title),
          kind: x.kind === "deploy" || x.kind === "feature" || x.kind === "troubleshoot" ? x.kind : "custom",
          title: String(x.title),
          docStyle: String(x.docStyle || "专题文档"),
          evidence: String(x.evidence || ""),
          updatedAt: typeof x.updatedAt === "number" ? x.updatedAt : undefined,
        }));
    } catch {
      return [];
    }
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
    for (const metaFile of [".active-session.json", ".session-suggestions.json", ".token-stats.json"]) {
      try {
        const full = path.join(this.dataDir, metaFile);
        if (fs.existsSync(full)) {
          const stat = fs.statSync(full);
          hash.update(`${metaFile}:${stat.mtimeMs}:${stat.size}|`);
        }
      } catch {
        // Ignore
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
      const candidatePaths = normalizeWorkspaces([
        ...meta.workspaces,
        ...meta.projects.map((p) => p.localPath || "").filter(Boolean),
      ]);
      for (const ws of candidatePaths) {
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

    if (query.conversationId) {
      return {
        board: null,
        matchedBoardId: wsMatch?.id ?? null,
        matchedBy: "none",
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
      matchedBy: query.workspace ? "none" : "default",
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
    const projects = normalizeProjects(input.projects ?? existing?.projects ?? []);
    const docs = normalizeDocs(input.docs ?? existing?.docs ?? []);
    const cloudDoc = input.cloudDoc === null ? undefined : input.cloudDoc ?? existing?.cloudDoc;
    const workspaces = normalizeWorkspaces([
      ...(input.workspaces ?? existing?.workspaces ?? []),
      ...projects.map((p) => p.localPath || "").filter(Boolean),
    ]);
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
      projects,
      docs,
      ...(cloudDoc ? { cloudDoc } : {}),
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

  linkProject(boardId: string, project: ProjectLink): Board | null {
    const target = this.getBoard(boardId);
    if (!target) return null;

    const nextProjects = normalizeProjects([...target.projects, project]);
    const nextWorkspaces = normalizeWorkspaces([
      ...target.workspaces,
      ...nextProjects.map((p) => p.localPath || "").filter(Boolean),
    ]);

    let nextContent = upsertProjectsInsidePinned(target.content, nextProjects);
    nextContent = ensureHandoffFooter(nextContent);

    return this.saveBoard({
      id: target.id,
      title: target.title,
      tags: target.tags,
      pinned: target.pinned,
      conversations: target.conversations,
      workspaces: nextWorkspaces,
      projects: nextProjects,
      docs: target.docs,
      content: nextContent,
    });
  }

  unlinkProject(boardId: string, identifier: string): Board | null {
    const target = this.getBoard(boardId);
    if (!target) return null;
    const q = identifier.trim().toLowerCase();
    const normPath = normalizeWorkspacePath(identifier).toLowerCase();

    const nextProjects = target.projects.filter((p) => {
      if (p.name.toLowerCase() === q) return false;
      if (p.gitUrl && p.gitUrl.toLowerCase() === q) return false;
      if (p.localPath && (p.localPath.toLowerCase() === q || p.localPath.toLowerCase() === normPath)) return false;
      return true;
    });

    const nextContent = upsertProjectsInsidePinned(target.content, nextProjects);

    return this.saveBoard({
      id: target.id,
      title: target.title,
      tags: target.tags,
      pinned: target.pinned,
      conversations: target.conversations,
      workspaces: target.workspaces,
      projects: nextProjects,
      content: nextContent,
    });
  }

  syncProgress(input: SyncProgressInput): Board {
    const resolved = this.resolveBoard({
      boardId: input.boardId,
      conversationId: input.conversationId,
      workspace: input.workspace,
    });

    let target: Board | null =
      resolved.matchedBy === "boardId" ||
      resolved.matchedBy === "conversation" ||
      resolved.matchedBy === "workspace"
        ? resolved.board
        : null;

    if (!target) {
      const wsFallback = input.workspace ? path.basename(normalizeWorkspacePath(input.workspace)) : "";
      const title =
        input.title?.trim() ||
        input.conversationTitle?.trim() ||
        input.goal?.trim().slice(0, 28) ||
        wsFallback ||
        input.boardId?.trim() ||
        "新项目公告";
      target = this.saveBoard({
        id: input.boardId,
        title,
        tags: input.tags ?? ["上下文频道"],
        content: `## 📌 项目公告\n- 创建时间: ${formatLocalTimestamp()}\n`,
      });
    }

    let nextProjects = target.projects;
    if (input.projects && input.projects.length > 0) {
      nextProjects = normalizeProjects([...target.projects, ...input.projects]);
    }

    let nextDocs = target.docs;
    if (input.docs && input.docs.length > 0) {
      nextDocs = normalizeDocs([...target.docs, ...input.docs]);
    }

    let nextWorkspaces = normalizeWorkspaces([
      ...target.workspaces,
      ...(input.workspace ? [input.workspace] : []),
      ...nextProjects.map((p) => p.localPath || "").filter(Boolean),
    ]);

    let nextContent = target.content;

    // Only explicitly mentioned items change; explicit removals win over upserts.
    if (input.announcementNote || input.pinnedNote || input.upsertFacts || input.removeFacts) {
      nextContent = upsertPinnedMemory(nextContent, input);
    }
    nextContent = upsertConstraintMemory(nextContent, input);

    if (nextProjects.length > 0) {
      nextContent = upsertProjectsInsidePinned(nextContent, nextProjects);
    }

    if (nextDocs.length > 0) {
      nextContent = upsertDocsInsidePinned(nextContent, nextDocs);
    }

    // Build concise progress block
    const progressLines: string[] = [];
    const sourceLabel = input.source?.trim() ? `（来源: ${input.source.trim()}）` : "";
    progressLines.push(`- **最近同步**: ${formatLocalTimestamp()}${sourceLabel}`);
    if (input.goal?.trim()) {
      progressLines.push(`- **当前目标**: ${input.goal.trim()}`);
    }
    if (input.summary?.trim()) {
      progressLines.push(`- **阶段摘要**: ${input.summary.trim()}`);
    }
    if (input.completed && input.completed.length > 0) {
      progressLines.push(`- **已完成**:`);
      for (const item of input.completed.map((s) => s.trim()).filter(Boolean)) {
        progressLines.push(`  - [x] ${item}`);
      }
    }
    if (input.inProgress && input.inProgress.length > 0) {
      progressLines.push(`- **进行中**:`);
      for (const item of input.inProgress.map((s) => s.trim()).filter(Boolean)) {
        progressLines.push(`  - [ ] ${item}`);
      }
    }
    if (input.blockers && input.blockers.length > 0) {
      progressLines.push(`- **卡点/待确认**:`);
      for (const item of input.blockers.map((s) => s.trim()).filter(Boolean)) {
        progressLines.push(`  - ${item}`);
      }
    }
    if (input.decisions && input.decisions.length > 0) {
      progressLines.push(`- **关键决策**:`);
      for (const item of input.decisions.map((s) => s.trim()).filter(Boolean)) {
        progressLines.push(`  - ${item}`);
      }
    }
    if (input.nextSteps && input.nextSteps.length > 0) {
      progressLines.push(`- **下一步**:`);
      for (const item of input.nextSteps.map((s) => s.trim()).filter(Boolean)) {
        progressLines.push(`  - ${item}`);
      }
    }

    nextContent = upsertMarkdownSection(nextContent, SECTION_PROGRESS, progressLines.join("\n"), [
      SECTION_WORKFLOW,
      SECTION_HANDOFF,
    ]);
    nextContent = ensureHandoffFooter(nextContent);

    let saved = this.saveBoard({
      id: target.id,
      title: input.title?.trim() || target.title,
      tags: input.tags ? Array.from(new Set([...target.tags, ...input.tags])) : target.tags,
      pinned: target.pinned,
      conversations: target.conversations,
      workspaces: nextWorkspaces,
      projects: nextProjects,
      docs: nextDocs,
      content: nextContent,
    });

    if (input.conversationId && input.conversationId.trim()) {
      saved =
        this.bindConversation(saved.id, {
          id: input.conversationId,
          title: input.conversationTitle,
        }) || saved;
    }

    return saved;
  }

  logWorkflowEvent(input: LogWorkflowInput): Board {
    const resolved = this.resolveBoard({
      boardId: input.boardId,
      conversationId: input.conversationId,
      workspace: input.workspace,
    });

    let target: Board | null =
      resolved.matchedBy === "boardId" ||
      resolved.matchedBy === "conversation" ||
      resolved.matchedBy === "workspace"
        ? resolved.board
        : null;

    if (!target) {
      const title = input.title?.trim() || input.boardId?.trim() || "未命名上下文频道";
      target = this.saveBoard({
        id: input.boardId,
        title,
        tags: ["上下文频道"],
        content: `## 📌 项目公告\n- 创建时间: ${formatLocalTimestamp()}\n`,
      });
    }

    const maxEntries = Math.max(1, Math.min(50, input.maxEntries ?? 20));
    const existingBody = getSectionBody(target.content, SECTION_WORKFLOW) || "";
    const existingEntries = existingBody
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith("- ") && !l.includes("暂无自动化流程记录"));

    const metaParts: string[] = [];
    if (input.source?.trim()) metaParts.push(input.source.trim());
    if (input.project?.trim()) metaParts.push(input.project.trim());
    const metaTag = metaParts.length > 0 ? ` (${metaParts.join(" / ")})` : "";
    const newEntry = `- [${formatLocalTimestamp()}] **${input.flow.trim()}**${metaTag}: ${input.result
      .trim()
      .replace(/\s+/g, " ")}`;

    const trimmedEntries = [newEntry, ...existingEntries].slice(0, maxEntries);

    let nextContent = upsertMarkdownSection(target.content, SECTION_WORKFLOW, trimmedEntries.join("\n"), [
      SECTION_HANDOFF,
    ]);
    nextContent = ensureHandoffFooter(nextContent);

    const nextWorkspaces = normalizeWorkspaces([
      ...target.workspaces,
      ...(input.workspace ? [input.workspace] : []),
    ]);

    let saved = this.saveBoard({
      id: target.id,
      title: target.title,
      tags: target.tags,
      pinned: target.pinned,
      conversations: target.conversations,
      workspaces: nextWorkspaces,
      projects: target.projects,
      content: nextContent,
    });

    if (input.conversationId && input.conversationId.trim()) {
      saved =
        this.bindConversation(saved.id, {
          id: input.conversationId,
          title: input.conversationTitle,
        }) || saved;
    }

    return saved;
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
          projects: other.projects,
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
      projects: target.projects,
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
      projects: target.projects,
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
      projects: target.projects,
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
      projects: target.projects,
      content: target.content,
    });
  }

  addDoc(boardId: string, doc: DocLink): Board | null {
    const target = this.getBoard(boardId);
    if (!target) return null;
    const nextDocs = normalizeDocs([...target.docs, doc]);
    let nextContent = upsertDocsInsidePinned(target.content, nextDocs);
    nextContent = ensureHandoffFooter(nextContent);
    return this.saveBoard({
      id: target.id,
      title: target.title,
      tags: target.tags,
      pinned: target.pinned,
      conversations: target.conversations,
      workspaces: target.workspaces,
      projects: target.projects,
      docs: nextDocs,
      cloudDoc: target.cloudDoc,
      content: nextContent,
    });
  }

  setCloudDoc(boardId: string, cloudDoc: CloudDocBinding | null): Board | null {
    const existing = this.getBoard(boardId);
    if (!existing) return null;
    return this.saveBoard({
      id: existing.id,
      title: existing.title,
      tags: existing.tags,
      pinned: existing.pinned,
      conversations: existing.conversations,
      workspaces: existing.workspaces,
      projects: existing.projects,
      docs: existing.docs,
      cloudDoc,
      content: existing.content,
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
      projects: existing.projects,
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
