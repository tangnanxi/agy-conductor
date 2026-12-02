import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

interface ConversationBinding {
  id: string;
  title?: string;
}

interface ProjectLink {
  name: string;
  localPath?: string;
  gitUrl?: string;
  notes?: string;
}

interface CloudDocBinding {
  provider: string;
  docId?: string;
  docUrl?: string;
  lastSyncedAt?: string;
}

interface CloudProviderInfo {
  id: string;
  label: string;
  kind: "builtin" | "custom";
  available: boolean;
  hint?: string;
}

interface CloudSuggestion {
  id: string;
  kind: "deploy" | "feature" | "troubleshoot" | "custom";
  title: string;
  docStyle: string;
  evidence: string;
  updatedAt?: number;
}

interface BoardMeta {
  id: string;
  title: string;
  tags: string[];
  pinned: boolean;
  conversations: ConversationBinding[];
  workspaces: string[];
  projects?: ProjectLink[];
  cloudDoc?: CloudDocBinding;
  updatedAt: string;
  filePath: string;
  preview: string;
}

interface Board extends BoardMeta {
  content: string;
}

interface ActiveContext {
  conversationId?: string;
  conversationTitle?: string;
  workspace?: string;
  matchedBoardId?: string | null;
  matchedBy?: "boardId" | "conversation" | "workspace" | "default" | "none";
}

interface Snapshot {
  dataDir: string;
  revision: string;
  boards: BoardMeta[];
  activeBoard: Board | null;
  cloudProviders?: CloudProviderInfo[];
  cloudSuggestions?: CloudSuggestion[];
  providersConfigPath?: string;
  context?: ActiveContext;
}

const app = new App({ name: "Pinboard", version: "1.2.0" }, {});

let state: Snapshot = {
  dataDir: "",
  revision: "",
  boards: [],
  activeBoard: null,
  context: {},
};

let activeContext: ActiveContext = {};
let isEditing = false;
let isCreating = false;
let dirty = false;
let searchQuery = "";
let activeTagFilter = "";
let pendingExternalSnapshot: Snapshot | null = null;
let canUpdateContext = false;
let canOpenLinks = false;
let canSendMessage = false;
let showQuickSync = false;
let showCloudSync = false;
let showMoreMenu = false;
let cloudSyncing = false;
let syncInFlight = false;
let autoSaveTimer: number | undefined;
let autoSaveStatus = "";

const tabsListEl = document.getElementById("tabsList")!;
const searchInputEl = document.getElementById("searchInput") as HTMLInputElement;
const newBoardBtnEl = document.getElementById("newBoardBtn")!;
const contextBannerEl = document.getElementById("contextBanner")!;
const syncBannerEl = document.getElementById("syncBanner")!;
const applyExternalBtnEl = document.getElementById("applyExternalBtn")!;
const boardHeaderEl = document.getElementById("boardHeader")!;
const quickSyncDrawerEl = document.getElementById("quickSyncDrawer")!;
const boardBodyEl = document.getElementById("boardBody")!;
const syncStatusTextEl = document.getElementById("syncStatusText")!;
const dataDirTextEl = document.getElementById("dataDirText")!;
const toastEl = document.getElementById("toast")!;

let toastTimer: number | undefined;
function showToast(msg: string) {
  toastEl.textContent = msg;
  toastEl.classList.add("show");
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toastEl.classList.remove("show"), 2200);
}

async function copyText(val: string, toastMsg = "已复制") {
  try {
    await navigator.clipboard.writeText(val);
    showToast(toastMsg);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = val;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    showToast(toastMsg);
  }
}

function buildHandoffPrompt(board: Pick<BoardMeta, "title" | "filePath">): string {
  return `请先读取本地上下文频道文件 ${board.filePath}，对齐「${board.title}」的项目公告（含关联项目与参考文档）、当前任务进度与自动化流程记录后再继续。`;
}

function buildAiSyncTriggerPrompt(board: Pick<BoardMeta, "id" | "title" | "filePath">): string {
  return `请帮我总结当前对话并同步进度到 Pinboard 频道「${board.title}」(boardId: "${board.id}")：\n1. 调用 sync_context_progress 更新当前目标、已完成、进行中、关键决策与下一步（如有新增项目路径/GitLab/参考文档一并沉淀到置顶公告）。\n2. 在回复中输出精简的中文阶段总结，并附带本地 .md 文件路径（${board.filePath}）与可直接转发给新会话的交接指令。`;
}

function buildTopicCloudSyncPrompt(
  board: Pick<BoardMeta, "id" | "title" | "filePath">,
  topics: Array<{ title: string; docStyle?: string; evidence?: string }>,
  provider: string,
  docUrlOrId?: string
): string {
  const topicLines = topics
    .map(
      (t, idx) =>
        `${idx + 1}. 「${t.title}」${t.docStyle ? `（建议体裁：${t.docStyle}）` : ""}${
          t.evidence ? ` — 参考线索：${t.evidence}` : ""
        }`
    )
    .join("\n");
  const targetHint = docUrlOrId?.trim()
    ? `覆盖更新已有云文档（docUrlOrId: "${docUrlOrId.trim()}"）`
    : "新建独立专题云文档并自动归档到项目公告的参考文档中";
  return `请结合当前会话的实际过程与细节，只聚焦以下我勾选的主题，提炼成一篇结构清晰、可直接给团队阅读的 Markdown 文档：\n${topicLines}\n\n提炼完成后，请调用 project-board 的 sync_to_cloud_doc 工具（mode: "topic", boardId: "${board.id}", provider: "${provider}"，传入合适的 customTitle 和 customContent，${targetHint}），并把生成的云文档链接发给我。`;
}

function buildAiCloudSyncPrompt(board: Pick<BoardMeta, "id" | "title" | "filePath" | "cloudDoc">): string {
  const existing = board.cloudDoc?.docUrl ? `（已绑定云文档：${board.cloudDoc.docUrl}，请直接更新该文档）` : "";
  return `请将本地上下文频道「${board.title}」(boardId: "${board.id}", 文件: ${board.filePath}) 的内容同步到云文档${existing}。可优先调用 project-board 的 sync_to_cloud_doc，或使用当前环境已安装的云文档 Skill/MCP 完成同步，并把云文档链接发给我。`;
}

function buildSummarizeConvPrompt(board: Pick<BoardMeta, "title" | "filePath">): string {
  return `请帮我一键总结当前对话，按以下三部分输出精简清晰的中文总结：\n1. 核心目标与最终结论\n2. 关键改动与产出（涉及的文件/命令/链接）\n3. 遗留问题与下一步建议\n\n最后附带当前上下文频道「${board.title}」的本地文件路径（${board.filePath}），方便直接转发给新会话。`;
}

function buildLocateCurrentConvPrompt(): string {
  return `请调用 project-board 的 open_project_board 工具，务必传入当前对话的 conversationId、简短的 conversationTitle 以及当前 workspace（如有），帮我定位本对话对应的项目公告。`;
}

function buildBindCurrentConvPrompt(board: Pick<BoardMeta, "id" | "title">): string {
  return `请将当前对话绑定到项目公告「${board.title}」(boardId: "${board.id}")：调用 project-board 的 bind_project_board 工具，传入当前 conversationId、简短的 conversationTitle（概括本对话主题）以及当前 workspace（如有）。`;
}

async function openFileInNativeEditor(filePath: string) {
  try {
    const uri = filePath.startsWith("file://") ? filePath : `file://${encodeURI(filePath)}`;
    const res = (await app.request(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri },
      } as unknown as Parameters<typeof app.request>[0],
      { parse: (v: unknown) => v } as never
    )) as { isError?: boolean } | undefined;
    if (!res?.isError) {
      showToast("已在编辑器中打开 .md 文件");
      return;
    }
  } catch {
    // Host doesn't support toggle-aux-pane
  }
  await copyText(filePath, "已复制 .md 路径，可直接用任意编辑器打开");
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function shortWorkspaceName(ws: string): string {
  const parts = ws.split("/").filter(Boolean);
  return parts[parts.length - 1] || ws;
}

function shortConvLabel(conv: ConversationBinding): string {
  if (conv.title && conv.title.trim()) return conv.title.trim();
  return conv.id.length > 10 ? `${conv.id.slice(0, 8)}…` : conv.id;
}

function formatRelativeTime(iso: string): string {
  const ts = new Date(iso).getTime();
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, "0")}:${String(
    d.getMinutes()
  ).padStart(2, "0")}`;
}

function boardMatchesCurrentConversation(board: BoardMeta | null): boolean {
  if (!board || !activeContext.conversationId) return false;
  return board.conversations.some((c) => c.id === activeContext.conversationId);
}

function boardMatchesCurrentWorkspace(board: BoardMeta | null): boolean {
  if (!board || !activeContext.workspace) return false;
  const ws = activeContext.workspace.replace(/\/+$/, "");
  return board.workspaces.some((w) => ws === w || ws.startsWith(w + "/"));
}

function renderInlineMarkdown(text: string): string {
  const codeSegments: string[] = [];
  let work = text.replace(/`([^`]+)`/g, (_m, code) => {
    const idx = codeSegments.length;
    codeSegments.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  const linkSegments: string[] = [];
  work = work.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, url) => {
    const idx = linkSegments.length;
    linkSegments.push(
      `<a class="md-link" data-url="${escapeHtml(url)}" href="${escapeHtml(url)}">${escapeHtml(label)}</a>`
    );
    return `\u0000LINK${idx}\u0000`;
  });

  work = escapeHtml(work);

  work = work.replace(/(https?:\/\/[^\s<]+)/g, (url) => {
    const clean = url.replace(/[),.;!?]+$/, "");
    const tail = url.slice(clean.length);
    return `<a class="md-link" data-url="${clean}" href="${clean}">${clean}</a>${tail}`;
  });

  work = work.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  work = work.replace(/\u0000LINK(\d+)\u0000/g, (_m, idx) => linkSegments[Number(idx)] || "");
  work = work.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx) => codeSegments[Number(idx)] || "");

  return work;
}

function maybeAppendCopyChip(rawLine: string, renderedHtml: string): string {
  const match = rawLine.match(/^([^:：]{1,24})[:：]\s*(.+)$/);
  if (!match) return renderedHtml;
  const val = match[2].trim();
  if (!val || val.length > 300) return renderedHtml;
  const mdLinkMatch = val.match(/^\[[^\]]+\]\((https?:\/\/[^\s)]+)\)$/);
  const copyVal = mdLinkMatch ? mdLinkMatch[1] : val.replace(/^`|`$/g, "");
  return `${renderedHtml}<button class="copy-chip" data-copy="${escapeHtml(copyVal)}" title="复制内容">复制</button>`;
}

function renderMarkdown(md: string): string {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inList = false;
  let inCode = false;
  let codeLines: string[] = [];

  const closeList = () => {
    if (inList) {
      out.push("</ul>");
      inList = false;
    }
  };

  for (const rawLine of lines) {
    if (rawLine.trim().startsWith("```")) {
      closeList();
      if (!inCode) {
        inCode = true;
        codeLines = [];
      } else {
        out.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
        inCode = false;
      }
      continue;
    }

    if (inCode) {
      codeLines.push(rawLine);
      continue;
    }

    const trimmed = rawLine.trim();
    if (!trimmed) {
      closeList();
      continue;
    }

    if (/^---+$/.test(trimmed) || /^\*\*\*+$/.test(trimmed)) {
      closeList();
      out.push("<hr />");
      continue;
    }

    const heading = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      closeList();
      const level = heading[1].length;
      out.push(`<h${level}>${renderInlineMarkdown(heading[2])}</h${level}>`);
      continue;
    }

    if (trimmed.startsWith("> ")) {
      closeList();
      out.push(`<blockquote>${renderInlineMarkdown(trimmed.slice(2))}</blockquote>`);
      continue;
    }

    const listMatch = rawLine.match(/^(\s*)[-*]\s+(.+)$/);
    if (listMatch) {
      if (!inList) {
        out.push("<ul>");
        inList = true;
      }
      const indent = listMatch[1].length >= 2;
      let itemText = listMatch[2];
      let prefix = "";
      if (itemText.startsWith("[x] ") || itemText.startsWith("[X] ")) {
        prefix = "✅ ";
        itemText = itemText.slice(4);
      } else if (itemText.startsWith("[ ] ")) {
        prefix = "⬜ ";
        itemText = itemText.slice(4);
      }
      const style = indent ? ' style="margin-left:16px;list-style-type:circle"' : "";
      out.push(`<li${style}>${prefix}${maybeAppendCopyChip(itemText, renderInlineMarkdown(itemText))}</li>`);
      continue;
    }

    closeList();
    out.push(`<p>${maybeAppendCopyChip(trimmed, renderInlineMarkdown(trimmed))}</p>`);
  }

  closeList();
  if (inCode) {
    out.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
  }
  return out.join("\n");
}

function getFilteredBoards(): BoardMeta[] {
  return state.boards.filter((b) => {
    if (activeTagFilter && !b.tags.includes(activeTagFilter)) {
      return false;
    }
    if (searchQuery.trim()) {
      const q = searchQuery.trim().toLowerCase();
      return (
        b.title.toLowerCase().includes(q) ||
        b.id.toLowerCase().includes(q) ||
        b.tags.some((t) => t.toLowerCase().includes(q)) ||
        b.conversations.some(
          (c) => c.id.toLowerCase().includes(q) || (c.title || "").toLowerCase().includes(q)
        ) ||
        b.workspaces.some((w) => w.toLowerCase().includes(q)) ||
        (b.projects || []).some(
          (p) =>
            p.name.toLowerCase().includes(q) ||
            (p.localPath || "").toLowerCase().includes(q) ||
            (p.gitUrl || "").toLowerCase().includes(q)
        ) ||
        b.preview.toLowerCase().includes(q)
      );
    }
    return true;
  });
}

function renderTabs() {
  const boards = getFilteredBoards();
  tabsListEl.innerHTML = "";

  if (boards.length === 0) {
    const empty = document.createElement("span");
    empty.style.fontSize = "12px";
    empty.style.color = "var(--text-tertiary)";
    empty.textContent = "无匹配项目";
    tabsListEl.appendChild(empty);
    return;
  }

  for (const b of boards) {
    const btn = document.createElement("button");
    const isActive = !isCreating && state.activeBoard?.id === b.id;
    const isBoundHere = boardMatchesCurrentConversation(b) || boardMatchesCurrentWorkspace(b);
    const convNames = b.conversations.map((c) => shortConvLabel(c));
    const convTagHtml =
      b.conversations.length > 0
        ? `<span class="tab-conv-tag" title="关联对话: ${escapeHtml(convNames.join(", "))}">💬 ${escapeHtml(
            b.conversations.length === 1 ? convNames[0] : `${convNames[0]} +${b.conversations.length - 1}`
          )}</span>`
        : "";
    btn.className = `tab-item${isActive ? " active" : ""}`;
    btn.title = [
      b.title,
      isBoundHere ? "(当前对话/目录已绑定)" : "",
      convNames.length ? `关联对话: ${convNames.join(", ")}` : "未绑定对话",
      b.tags.length ? `标签: ${b.tags.join(", ")}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    const badges = [
      isBoundHere ? '<span class="tab-badge" title="已绑定当前对话/目录">🔗</span>' : "",
      b.pinned ? '<span class="tab-badge">📌</span>' : "",
    ].join("");
    btn.innerHTML = `${badges}<span>${escapeHtml(b.title)}</span>${convTagHtml}`;
    btn.addEventListener("click", () => {
      if (isEditing && dirty && !window.confirm("当前修改尚未保存，确定切换项目吗？")) {
        return;
      }
      void selectBoard(b.id);
    });
    tabsListEl.appendChild(btn);
  }
}

function renderContextBanner() {
  const hasCtx = Boolean(activeContext.conversationId || activeContext.workspace);
  if (isEditing || isCreating || !state.activeBoard) {
    contextBannerEl.classList.remove("visible", "bound");
    contextBannerEl.innerHTML = "";
    return;
  }

  const active = state.activeBoard;

  // Opened directly from "+" menu without conversationId: show one-click locate / bind bar
  if (!hasCtx) {
    if (!canSendMessage) {
      contextBannerEl.classList.remove("visible", "bound");
      contextBannerEl.innerHTML = "";
      return;
    }
    contextBannerEl.className = "context-banner visible";
    contextBannerEl.innerHTML = `
      <span>未自动识别当前对话（手动打开面板时宿主未传对话 ID）</span>
      <div class="context-banner-actions">
        <button id="locateCurrentConvBtn" class="icon-btn primary">🔍 定位当前对话公告</button>
        <button id="bindUnidentifiedConvBtn" class="icon-btn">🔗 绑定到此公告</button>
      </div>
    `;
    document.getElementById("locateCurrentConvBtn")?.addEventListener("click", async () => {
      try {
        const res = await app.sendMessage({
          role: "user",
          content: [{ type: "text", text: buildLocateCurrentConvPrompt() }],
        });
        if (!res?.isError) {
          showToast("正在定位当前对话对应的公告…");
          return;
        }
      } catch {
        // ignore
      }
      await copyText(buildLocateCurrentConvPrompt(), "已复制定位指令，发给当前对话即可");
    });
    document.getElementById("bindUnidentifiedConvBtn")?.addEventListener("click", async () => {
      try {
        const res = await app.sendMessage({
          role: "user",
          content: [{ type: "text", text: buildBindCurrentConvPrompt(active) }],
        });
        if (!res?.isError) {
          showToast(`正在把当前对话绑定到「${active.title}」…`);
          return;
        }
      } catch {
        // ignore
      }
      await copyText(buildBindCurrentConvPrompt(active), "已复制绑定指令，发给当前对话即可");
    });
    return;
  }

  const boundToConv = boardMatchesCurrentConversation(active);
  const boundToWs = boardMatchesCurrentWorkspace(active);
  const otherBoundBoard = activeContext.matchedBoardId
    ? state.boards.find((b) => b.id === activeContext.matchedBoardId && b.id !== active.id)
    : undefined;

  const ctxName =
    activeContext.conversationTitle ||
    (activeContext.conversationId ? `对话 ${activeContext.conversationId.slice(0, 8)}…` : "") ||
    (activeContext.workspace ? shortWorkspaceName(activeContext.workspace) : "");

  if (boundToConv || (boundToWs && !activeContext.conversationId)) {
    contextBannerEl.className = "context-banner visible bound";
    contextBannerEl.innerHTML = `
      <span>🔗 已绑定当前${boundToConv ? "对话" : "项目目录"}：<strong>${escapeHtml(ctxName)}</strong></span>
      <div class="context-banner-actions">
        ${
          activeContext.workspace && !boundToWs
            ? `<button id="bindWsOnlyBtn" class="icon-btn">顺便绑定当前目录</button>`
            : ""
        }
      </div>
    `;
    document.getElementById("bindWsOnlyBtn")?.addEventListener("click", async () => {
      await callAppTool("app_bind_context", {
        boardId: active.id,
        workspace: activeContext.workspace,
        conversationId: activeContext.conversationId,
        conversationTitle: activeContext.conversationTitle,
      });
      showToast("已绑定当前项目目录");
    });
    return;
  }

  contextBannerEl.className = "context-banner visible";
  contextBannerEl.innerHTML = `
    <span>${
      otherBoundBoard
        ? `当前对话已绑定到「<strong>${escapeHtml(otherBoundBoard.title)}</strong>」`
        : `当前对话（${escapeHtml(ctxName)}）尚未绑定到此公告`
    }</span>
    <div class="context-banner-actions">
      ${
        otherBoundBoard
          ? `<button id="jumpBoundBoardBtn" class="icon-btn">回到本对话公告</button>`
          : ""
      }
      <button id="bindCurrentBtn" class="icon-btn primary">绑定到此公告</button>
      <button id="createBoundBtn" class="icon-btn">新建专属公告</button>
    </div>
  `;

  document.getElementById("jumpBoundBoardBtn")?.addEventListener("click", () => {
    if (otherBoundBoard) void selectBoard(otherBoundBoard.id);
  });

  document.getElementById("bindCurrentBtn")?.addEventListener("click", async () => {
    await callAppTool("app_bind_context", {
      boardId: active.id,
      conversationId: activeContext.conversationId,
      conversationTitle: activeContext.conversationTitle,
      workspace: activeContext.workspace,
    });
    showToast(`已绑定到「${active.title}」`);
  });

  document.getElementById("createBoundBtn")?.addEventListener("click", startCreate);
}

function renderHeaderAndBody() {
  dataDirTextEl.textContent = state.dataDir ? `共享目录: ${state.dataDir}` : "";
  renderContextBanner();

  if (isCreating || (isEditing && state.activeBoard)) {
    renderEditor();
    return;
  }

  const board = state.activeBoard;
  if (!board) {
    showQuickSync = false;
    showCloudSync = false;
    renderQuickSyncDrawer(null);
    boardHeaderEl.innerHTML = "";
    boardBodyEl.innerHTML = `
      <div class="empty-state">
        <p>还没有项目公告</p>
        <button id="emptyCreateBtn" class="icon-btn primary">+ 创建第一个项目公告</button>
      </div>`;
    document.getElementById("emptyCreateBtn")?.addEventListener("click", startCreate);
    return;
  }

  const tagsHtml = board.tags
    .map(
      (t) =>
        `<span class="tag-pill${activeTagFilter === t ? " active-filter" : ""}" data-tag="${escapeHtml(t)}">#${escapeHtml(t)}</span>`
    )
    .join("");

  const convChips = board.conversations
    .map((c) => {
      const isCurrent = Boolean(activeContext.conversationId && c.id === activeContext.conversationId);
      const copyTarget = c.title?.trim() || c.id;
      return `<span class="binding-chip${isCurrent ? " current" : ""}" title="点击复制对话名/ID: ${escapeHtml(
        c.title ? `${c.title} (${c.id})` : c.id
      )}">
        <span class="binding-chip-text" data-copy-conv="${escapeHtml(copyTarget)}" style="cursor:pointer">💬 ${escapeHtml(
        shortConvLabel(c)
      )}${isCurrent ? " (当前)" : ""}</span>
        <button class="binding-remove" data-unbind-conv="${escapeHtml(c.id)}" title="解除对话绑定">×</button>
      </span>`;
    })
    .join("");

  const wsChips = board.workspaces
    .map((ws) => {
      const isCurrent = Boolean(
        activeContext.workspace &&
          (activeContext.workspace.replace(/\/+$/, "") === ws ||
            activeContext.workspace.replace(/\/+$/, "").startsWith(ws + "/"))
      );
      return `<span class="binding-chip${isCurrent ? " current" : ""}" title="项目目录: ${escapeHtml(ws)}">
        <span class="binding-chip-text">📁 ${escapeHtml(shortWorkspaceName(ws))}</span>
        <button class="binding-remove" data-unbind-ws="${escapeHtml(ws)}" title="解除目录绑定">×</button>
      </span>`;
    })
    .join("");

  const projChips = (board.projects || [])
    .map((p) => {
      const tip = [p.localPath, p.gitUrl, p.notes].filter(Boolean).join(" | ");
      return `<span class="binding-chip" title="${escapeHtml(tip || p.name)}">
        <span class="binding-chip-text">🧩 ${escapeHtml(p.name)}</span>
        <button class="binding-remove" data-unlink-proj="${escapeHtml(p.localPath || p.gitUrl || p.name)}" title="解除项目关联">×</button>
      </span>`;
    })
    .join("");

  const isAlreadyBoundToCurrent = boardMatchesCurrentConversation(board);
  const bindBtnHtml =
    !isAlreadyBoundToCurrent && (activeContext.conversationId || canSendMessage)
      ? `<button id="quickBindConvBtn" class="tag-pill" title="把当前对话绑定到此公告，方便一眼识别对应关系">🔗 绑定当前对话</button>`
      : "";

  const convSummaryHtml =
    convChips || bindBtnHtml
      ? `<span class="bindings-label">关联对话:</span>${convChips}${bindBtnHtml}`
      : `<span class="bindings-label">关联对话: 暂无</span>`;

  const bindingsRow = `<div class="bindings-row">${convSummaryHtml}${wsChips}${projChips}</div>`;

  const cloudDocPill = board.cloudDoc?.docUrl
    ? `<button id="openCloudDocBtn" class="tag-pill active-filter" title="打开绑定的云文档: ${escapeHtml(
        board.cloudDoc.docUrl
      )}">☁️ 打开云文档</button>`
    : "";

  const suggestionCount = (state.cloudSuggestions || []).length;
  const cloudBtnLabel = suggestionCount > 0 ? `☁️ 沉淀云文档 (${suggestionCount})` : "☁️ 沉淀云文档";

  boardHeaderEl.innerHTML = `
    <div class="board-title-group">
      <h1 class="board-title">${board.pinned ? "📌 " : ""}${escapeHtml(board.title)}</h1>
      <div class="board-meta">
        <span>最近修改: ${escapeHtml(formatRelativeTime(board.updatedAt))}</span>
        <button id="copyPathInlineBtn" class="tag-pill" title="点击复制本地 .md 路径: ${escapeHtml(board.filePath)}">📄 ${escapeHtml(board.id)}.md</button>
        ${cloudDocPill}
        ${tagsHtml}
        <button id="addTagBtn" class="tag-pill" title="添加标签">+ 标签</button>
        ${activeTagFilter ? `<button id="clearTagBtn" class="tag-pill">清除筛选 ✕</button>` : ""}
      </div>
      ${bindingsRow}
    </div>
    <div class="header-actions">
      <button id="syncProgressBtn" class="icon-btn accent-outline" title="一键总结当前对话、同步进度到 .md 并输出交接路径">📝 总结同步</button>
      <button id="cloudSyncBtn" class="icon-btn" title="自主选择本会话专题或整篇公告沉淀到云文档（飞书 / 自定义 CLI）">${cloudBtnLabel}</button>
      <button id="copyHandoffBtn" class="icon-btn" title="复制交接指令与 .md 路径，直接发给新会话或 Codex">复制交接</button>
      <button id="editBtn" class="icon-btn primary" title="进入无边框自由直写模式（自动保存，也可双击正文进入）">✍️ 直写</button>
      <div class="more-menu-wrap">
        <button id="moreMenuBtn" class="icon-btn" title="更多操作">···</button>
        <div id="moreMenu" class="more-menu${showMoreMenu ? " open" : ""}">
          <button id="openInEditorBtn" class="more-menu-item">📄 在编辑器中打开 (.md)</button>
          ${canSendMessage ? `<button id="startNewConvBtn" class="more-menu-item">🚀 基于此公告开新对话</button>` : ""}
          ${canUpdateContext ? `<button id="attachCtxBtn" class="more-menu-item">📎 带入下一条对话上下文</button>` : ""}
          <div class="more-menu-divider"></div>
          <button id="pinBtn" class="more-menu-item">📌 ${board.pinned ? "取消置顶" : "置顶此公告"}</button>
          <button id="refreshBtn" class="more-menu-item">🔄 立即刷新</button>
          <div class="more-menu-divider"></div>
          <button id="menuDeleteBtn" class="more-menu-item danger">🗑️ 删除此公告</button>
        </div>
      </div>
    </div>
  `;

  boardHeaderEl.querySelectorAll(".tag-pill[data-tag]").forEach((el) => {
    el.addEventListener("click", () => {
      const tag = (el as HTMLElement).dataset.tag || "";
      activeTagFilter = activeTagFilter === tag ? "" : tag;
      renderAll();
    });
  });

  boardHeaderEl.querySelectorAll<HTMLElement>("[data-copy-conv]").forEach((el) => {
    el.addEventListener("click", () => {
      const val = el.dataset.copyConv || "";
      if (val) void copyText(val, "已复制对话名称，可在左侧搜索定位");
    });
  });

  document.getElementById("moreMenuBtn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    showMoreMenu = !showMoreMenu;
    document.getElementById("moreMenu")?.classList.toggle("open", showMoreMenu);
  });

  document.getElementById("openInEditorBtn")?.addEventListener("click", () => {
    showMoreMenu = false;
    document.getElementById("moreMenu")?.classList.remove("open");
    void openFileInNativeEditor(board.filePath);
  });

  document.getElementById("addTagBtn")?.addEventListener("click", async () => {
    const raw = window.prompt("输入新标签（多个用逗号分隔）：");
    if (!raw || !raw.trim()) return;
    const added = raw
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (added.length === 0) return;
    const nextTags = Array.from(new Set([...board.tags, ...added]));
    await callAppTool("app_save_board", {
      id: board.id,
      title: board.title,
      tags: nextTags,
      pinned: board.pinned,
      workspaces: board.workspaces,
      content: board.content,
      conversationId: activeContext.conversationId,
      conversationTitle: activeContext.conversationTitle,
      workspace: activeContext.workspace,
    });
    showToast("已添加标签");
  });

  document.getElementById("menuDeleteBtn")?.addEventListener("click", async () => {
    showMoreMenu = false;
    if (!window.confirm(`确定删除项目公告「${board.title}」吗？对应的 Markdown 文件也会被删除。`)) {
      return;
    }
    await callAppTool("app_delete_board", {
      boardId: board.id,
      conversationId: activeContext.conversationId,
      conversationTitle: activeContext.conversationTitle,
      workspace: activeContext.workspace,
    });
    showToast("已删除");
  });

  document.getElementById("startNewConvBtn")?.addEventListener("click", async () => {
    showMoreMenu = false;
    const handoffPrompt = buildHandoffPrompt(board);
    try {
      const res = (await app.sendMessage({
        role: "user",
        content: [{ type: "text", text: handoffPrompt }],
        _meta: { "com.google.antigravity/message": { target: "new" } },
      } as Parameters<typeof app.sendMessage>[0])) as {
        isError?: boolean;
        _meta?: Record<string, { conversationId?: string }>;
      };

      if (!res?.isError) {
        const newConvId = res?._meta?.["com.google.antigravity/message"]?.conversationId;
        if (newConvId) {
          await callAppTool("app_bind_context", {
            boardId: board.id,
            conversationId: newConvId,
            conversationTitle: `${board.title} · 新对话`,
            workspace: activeContext.workspace,
          });
          showToast("已基于此公告拉起新对话并自动绑定");
        } else {
          showToast("已基于此公告拉起新对话");
        }
        return;
      }
    } catch {
      // Fall through to clipboard handoff
    }
    await copyText(handoffPrompt, "已复制交接指令，请粘贴到新对话继续");
  });

  boardHeaderEl.querySelectorAll<HTMLButtonElement>("[data-unbind-conv]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const cid = btn.dataset.unbindConv || "";
      await callAppTool("app_unbind_binding", {
        boardId: board.id,
        targetConversationId: cid,
        conversationId: activeContext.conversationId,
        conversationTitle: activeContext.conversationTitle,
        workspace: activeContext.workspace,
      });
      showToast("已解除对话绑定");
    });
  });

  boardHeaderEl.querySelectorAll<HTMLButtonElement>("[data-unbind-ws]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const ws = btn.dataset.unbindWs || "";
      await callAppTool("app_unbind_binding", {
        boardId: board.id,
        targetWorkspace: ws,
        conversationId: activeContext.conversationId,
        conversationTitle: activeContext.conversationTitle,
        workspace: activeContext.workspace,
      });
      showToast("已解除目录绑定");
    });
  });

  boardHeaderEl.querySelectorAll<HTMLButtonElement>("[data-unlink-proj]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const identifier = btn.dataset.unlinkProj || "";
      await callAppTool("app_unlink_project", {
        boardId: board.id,
        identifier,
        conversationId: activeContext.conversationId,
        conversationTitle: activeContext.conversationTitle,
        workspace: activeContext.workspace,
      });
      showToast("已解除项目关联");
    });
  });

  document.getElementById("quickBindConvBtn")?.addEventListener("click", async () => {
    if (activeContext.conversationId) {
      await callAppTool("app_bind_context", {
        boardId: board.id,
        conversationId: activeContext.conversationId,
        conversationTitle: activeContext.conversationTitle,
        workspace: activeContext.workspace,
      });
      showToast(`已绑定当前对话到「${board.title}」`);
      return;
    }
    if (canSendMessage) {
      try {
        const res = await app.sendMessage({
          role: "user",
          content: [{ type: "text", text: buildBindCurrentConvPrompt(board) }],
        });
        if (!res?.isError) {
          showToast("已请求当前对话绑定此公告");
          return;
        }
      } catch {
        // Fall through to copy prompt
      }
    }
    await copyText(buildBindCurrentConvPrompt(board), "已复制绑定指令，发给目标对话即可绑定");
  });

  document.getElementById("openCloudDocBtn")?.addEventListener("click", () => {
    const url = board.cloudDoc?.docUrl;
    if (!url) return;
    if (canOpenLinks) {
      void app.openLink({ url });
    } else {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  });

  document.getElementById("cloudSyncBtn")?.addEventListener("click", () => {
    showCloudSync = !showCloudSync;
    if (showCloudSync) showQuickSync = false;
    renderQuickSyncDrawer(board);
  });

  document.getElementById("syncProgressBtn")?.addEventListener("click", async () => {
    showCloudSync = false;
    const triggerPrompt = buildAiSyncTriggerPrompt(board);
    if (canSendMessage) {
      try {
        const res = await app.sendMessage({
          role: "user",
          content: [{ type: "text", text: triggerPrompt }],
        });
        if (!res?.isError) {
          showToast("已触发当前 AI 提炼并同步进度");
          return;
        }
      } catch {
        // Fall through to inline quick-sync drawer
      }
    }
    showQuickSync = !showQuickSync;
    renderQuickSyncDrawer(board);
  });

  document.getElementById("copyPathInlineBtn")?.addEventListener("click", () => {
    void copyText(board.filePath, "已复制本地 .md 路径");
  });

  document.getElementById("copyPathBtn")?.addEventListener("click", () => {
    void copyText(board.filePath, "已复制本地 .md 路径");
  });

  document.getElementById("copyHandoffBtn")?.addEventListener("click", () => {
    void copyText(buildHandoffPrompt(board), "已复制交接指令，可直接发给新会话");
  });

  document.getElementById("clearTagBtn")?.addEventListener("click", () => {
    activeTagFilter = "";
    renderAll();
  });

  document.getElementById("editBtn")?.addEventListener("click", () => {
    isEditing = true;
    isCreating = false;
    dirty = false;
    renderHeaderAndBody();
  });

  document.getElementById("pinBtn")?.addEventListener("click", async () => {
    await callAppTool("app_toggle_pin", {
      boardId: board.id,
      conversationId: activeContext.conversationId,
      conversationTitle: activeContext.conversationTitle,
      workspace: activeContext.workspace,
    });
    showToast(board.pinned ? "已取消置顶" : "已置顶该项目");
  });

  document.getElementById("refreshBtn")?.addEventListener("click", async () => {
    await syncNow(true);
    showToast("已同步最新内容");
  });

  document.getElementById("summarizeConvBtn")?.addEventListener("click", async () => {
    const prompt = buildSummarizeConvPrompt(board);
    if (canSendMessage) {
      try {
        const res = await app.sendMessage({
          role: "user",
          content: [{ type: "text", text: prompt }],
        });
        if (!res?.isError) {
          showToast("已触发当前对话一键总结");
          return;
        }
      } catch {
        // fallback copy
      }
    }
    await copyText(prompt, "已复制总结对话指令，粘贴发送即可");
  });

  document.getElementById("attachCtxBtn")?.addEventListener("click", async () => {
    try {
      await app.updateModelContext({
        content: [
          {
            type: "text",
            text: `【项目公告：${board.title}】\n${board.content}`,
          },
        ],
      });
      showToast("已附到下一条消息上下文");
    } catch {
      showToast("当前界面不支持附带上下文");
    }
  });

  renderQuickSyncDrawer(board);

  boardBodyEl.innerHTML = `<div class="md-view" title="双击空白处直接进入无边框写作">${renderMarkdown(board.content)}</div>`;

  boardBodyEl.querySelector(".md-view")?.addEventListener("dblclick", (e) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest("a, button")) return;
    isEditing = true;
    isCreating = false;
    dirty = false;
    showMoreMenu = false;
    renderHeaderAndBody();
  });

  boardBodyEl.querySelectorAll<HTMLAnchorElement>(".md-link").forEach((a) => {
    a.addEventListener("click", (e) => {
      e.preventDefault();
      const url = a.dataset.url || a.href;
      if (canOpenLinks) {
        void app.openLink({ url });
      } else {
        window.open(url, "_blank", "noopener,noreferrer");
      }
    });
  });

  boardBodyEl.querySelectorAll<HTMLButtonElement>(".copy-chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      void copyText(btn.dataset.copy || "", "已复制");
    });
  });
}

function renderQuickSyncDrawer(board: Board | null) {
  if ((!showQuickSync && !showCloudSync) || !board || isEditing || isCreating) {
    quickSyncDrawerEl.classList.remove("visible");
    quickSyncDrawerEl.innerHTML = "";
    return;
  }

  if (showCloudSync) {
    const providers = state.cloudProviders || [];
    const suggestions = state.cloudSuggestions || [];
    const selectedProvider =
      board.cloudDoc?.provider || providers.find((p) => p.available)?.id || providers[0]?.id || "lark-doc";
    const optionsHtml = providers
      .map(
        (p) =>
          `<option value="${escapeHtml(p.id)}"${p.id === selectedProvider ? " selected" : ""}>${escapeHtml(
            `${p.label} (${p.available ? "可用" : "未检测到 CLI"})`
          )}</option>`
      )
      .join("");
    const syncedAtHint = board.cloudDoc?.lastSyncedAt
      ? `主公告上次同步：${escapeHtml(formatRelativeTime(board.cloudDoc.lastSyncedAt))}`
      : "勾选想沉淀的主题，专题文档会自动归档到参考文档";

    const kindIcon = (k: CloudSuggestion["kind"]) =>
      k === "deploy" ? "🚀" : k === "feature" ? "🛠️" : k === "troubleshoot" ? "🧪" : "📝";

    const suggestionItemsHtml = suggestions
      .map(
        (s, idx) => `
        <label class="topic-option">
          <input type="checkbox" class="cs-topic-check" data-topic-idx="${idx}" ${idx === 0 ? "checked" : ""} />
          <div class="topic-option-body">
            <div class="topic-option-top">
              <span class="topic-title">${kindIcon(s.kind)} ${escapeHtml(s.title)}</span>
              <span class="topic-style-badge">${escapeHtml(s.docStyle)}</span>
            </div>
            ${s.evidence ? `<div class="topic-evidence">${escapeHtml(s.evidence)}</div>` : ""}
          </div>
        </label>`
      )
      .join("");

    quickSyncDrawerEl.classList.add("visible");
    quickSyncDrawerEl.innerHTML = `
      <div class="quick-sync-header">
        <span>☁️ 选择要沉淀到云文档的内容</span>
        <span style="font-size:11.5px;font-weight:400;color:var(--text-tertiary)">${syncedAtHint}</span>
      </div>
      <div class="quick-sync-grid">
        <div class="topic-list">
          ${suggestionItemsHtml}
          <label class="topic-option">
            <input type="checkbox" id="csFullBoardCheck" ${suggestions.length === 0 ? "checked" : ""} />
            <div class="topic-option-body">
              <div class="topic-option-top">
                <span class="topic-title">📌 完整项目公告与当前进度</span>
                <span class="topic-style-badge">直接同步当前 .md</span>
              </div>
              <div class="topic-evidence">将「${escapeHtml(board.title)}」整篇同步到主云文档</div>
            </div>
          </label>
        </div>
        <input id="csCustomTopic" class="text-input" placeholder="✏️ 或输入自定义专题（例如：把刚才排查接口超时的过程总结成复盘文档）" />
        <select id="csProvider" class="text-input">${optionsHtml}</select>
        <input id="csDocUrl" class="text-input" placeholder="可选：已有云文档 URL / Token（留空则自动新建）" value="${escapeHtml(
          suggestions.length === 0 ? board.cloudDoc?.docUrl || "" : ""
        )}" />
      </div>
      <div class="quick-sync-actions">
        <button id="csInitCfgBtn" class="icon-btn" title="生成 .sync-providers.json 模板，接入任意自定义文档 CLI">配置自定义 CLI</button>
        <button id="csBindOnlyBtn" class="icon-btn" title="仅保存主云文档链接作为快捷入口，不执行 CLI">仅绑定主链接</button>
        <button id="csCancelBtn" class="icon-btn">关闭</button>
        <button id="csRunBtn" class="icon-btn primary"${cloudSyncing ? " disabled" : ""}>${
          cloudSyncing ? "同步中…" : "☁️ 生成并同步云文档"
        }</button>
      </div>
    `;

    document.getElementById("csCancelBtn")?.addEventListener("click", () => {
      showCloudSync = false;
      renderQuickSyncDrawer(board);
    });

    document.getElementById("csInitCfgBtn")?.addEventListener("click", async () => {
      const res = await callAppTool("app_init_providers_config", {
        boardId: board.id,
        conversationId: activeContext.conversationId,
        conversationTitle: activeContext.conversationTitle,
        workspace: activeContext.workspace,
      });
      const cfgPath =
        (res.structuredContent as { providersConfigPath?: string } | undefined)?.providersConfigPath ||
        state.providersConfigPath ||
        "~/.project-boards/.sync-providers.json";
      await copyText(cfgPath, `已生成并复制配置文件路径：${cfgPath}`);
    });

    document.getElementById("csBindOnlyBtn")?.addEventListener("click", async () => {
      const provider = (document.getElementById("csProvider") as HTMLSelectElement).value;
      const docUrl = (document.getElementById("csDocUrl") as HTMLInputElement).value.trim();
      if (!docUrl) {
        await callAppTool("app_bind_cloud_doc", {
          boardId: board.id,
          clear: true,
          conversationId: activeContext.conversationId,
          conversationTitle: activeContext.conversationTitle,
          workspace: activeContext.workspace,
        });
        showToast("已清除主云文档绑定");
        return;
      }
      await callAppTool("app_bind_cloud_doc", {
        boardId: board.id,
        provider,
        docUrl,
        conversationId: activeContext.conversationId,
        conversationTitle: activeContext.conversationTitle,
        workspace: activeContext.workspace,
      });
      showCloudSync = false;
      renderQuickSyncDrawer(board);
      showToast("已绑定主云文档链接");
    });

    document.getElementById("csRunBtn")?.addEventListener("click", async () => {
      if (cloudSyncing) return;
      const provider = (document.getElementById("csProvider") as HTMLSelectElement).value;
      const docUrlOrId = (document.getElementById("csDocUrl") as HTMLInputElement).value.trim();
      const customTopic = (document.getElementById("csCustomTopic") as HTMLInputElement).value.trim();
      const fullBoardChecked = (document.getElementById("csFullBoardCheck") as HTMLInputElement).checked;

      const selectedTopics: Array<{ title: string; docStyle?: string; evidence?: string }> = [];
      quickSyncDrawerEl.querySelectorAll<HTMLInputElement>(".cs-topic-check:checked").forEach((cb) => {
        const idx = Number(cb.dataset.topicIdx);
        const item = suggestions[idx];
        if (item) {
          selectedTopics.push({ title: item.title, docStyle: item.docStyle, evidence: item.evidence });
        }
      });
      if (customTopic) {
        selectedTopics.push({ title: customTopic, docStyle: "专题总结" });
      }

      if (selectedTopics.length === 0 && !fullBoardChecked) {
        showToast("请至少勾选一个主题或输入自定义专题");
        return;
      }

      // If any specific topic(s) or custom topic selected: delegate to current conversation AI to distill ONLY those topics!
      if (selectedTopics.length > 0) {
        const prompt = buildTopicCloudSyncPrompt(board, selectedTopics, provider, docUrlOrId || undefined);
        if (canSendMessage) {
          try {
            const res = await app.sendMessage({
              role: "user",
              content: [{ type: "text", text: prompt }],
            });
            if (!res?.isError) {
              showCloudSync = false;
              renderQuickSyncDrawer(board);
              showToast(`已触发 AI 提炼 ${selectedTopics.length} 个专题并同步云文档`);
              return;
            }
          } catch {
            // fallback copy
          }
        }
        await copyText(prompt, "已复制专题云文档生成指令，发给当前对话即可");
        return;
      }

      // Full board direct CLI sync
      cloudSyncing = true;
      renderQuickSyncDrawer(board);
      try {
        const res = await callAppTool("app_sync_cloud_doc", {
          boardId: board.id,
          provider,
          docUrlOrId: docUrlOrId || undefined,
          conversationId: activeContext.conversationId,
          conversationTitle: activeContext.conversationTitle,
          workspace: activeContext.workspace,
        });
        const syncRes = (
          res.structuredContent as { cloudSyncResult?: { ok: boolean; message: string; docUrl?: string } } | undefined
        )?.cloudSyncResult;
        if (syncRes?.ok) {
          showCloudSync = false;
          showToast("已同步完整公告到云文档");
        } else {
          showToast(syncRes?.message || "云同步失败，请检查 CLI 登录状态");
        }
      } catch {
        showToast("云同步请求失败");
      } finally {
        cloudSyncing = false;
        renderQuickSyncDrawer(state.activeBoard);
      }
    });
    return;
  }

  quickSyncDrawerEl.classList.add("visible");
  quickSyncDrawerEl.innerHTML = `
    <div class="quick-sync-header">
      <span>⚡ 快速同步当前进度到「${escapeHtml(board.title)}」</span>
      <button id="copyAiTriggerBtn" class="icon-btn" title="复制给 AI 自动总结并同步的提示词">复制 AI 总结指令</button>
    </div>
    <div class="quick-sync-grid">
      <input id="qsGoal" class="text-input" placeholder="当前目标（一句话）" />
      <input id="qsCompleted" class="text-input" placeholder="已完成事项（多项用分号 ; 分隔）" />
      <input id="qsNext" class="text-input" placeholder="下一步计划（多项用分号 ; 分隔）" />
      <input id="qsNote" class="text-input" placeholder="可选：补充到置顶「项目公告」的信息（如：需求文档: https://...）" />
    </div>
    <div class="quick-sync-actions">
      <button id="qsCancelBtn" class="icon-btn">关闭</button>
      <button id="qsSaveBtn" class="icon-btn primary">保存并复制交接指令</button>
    </div>
  `;

  document.getElementById("copyAiTriggerBtn")?.addEventListener("click", () => {
    void copyText(buildAiSyncTriggerPrompt(board), "已复制 AI 总结同步指令");
  });

  document.getElementById("qsCancelBtn")?.addEventListener("click", () => {
    showQuickSync = false;
    renderQuickSyncDrawer(board);
  });

  document.getElementById("qsSaveBtn")?.addEventListener("click", async () => {
    const goal = (document.getElementById("qsGoal") as HTMLInputElement).value.trim();
    const completedRaw = (document.getElementById("qsCompleted") as HTMLInputElement).value.trim();
    const nextRaw = (document.getElementById("qsNext") as HTMLInputElement).value.trim();
    const note = (document.getElementById("qsNote") as HTMLInputElement).value.trim();

    if (!goal && !completedRaw && !nextRaw && !note) {
      showToast("请至少填写一项进度或公告补充");
      return;
    }

    const splitItems = (s: string) =>
      s
        .split(/[;；]/)
        .map((x) => x.trim())
        .filter(Boolean);

    await callAppTool("app_sync_progress", {
      boardId: board.id,
      goal: goal || undefined,
      completed: completedRaw ? splitItems(completedRaw) : undefined,
      nextSteps: nextRaw ? splitItems(nextRaw) : undefined,
      announcementNote: note || undefined,
      conversationId: activeContext.conversationId,
      conversationTitle: activeContext.conversationTitle,
      workspace: activeContext.workspace,
    });
    showQuickSync = false;
    renderQuickSyncDrawer(board);
    await copyText(buildHandoffPrompt(board), "已同步进度并复制交接指令");
  });
}

function renderEditor() {
  showQuickSync = false;
  showCloudSync = false;
  showMoreMenu = false;
  quickSyncDrawerEl.classList.remove("visible");
  quickSyncDrawerEl.innerHTML = "";
  const board = isCreating ? null : state.activeBoard;
  const initTitle =
    board?.title ||
    (isCreating && activeContext.conversationTitle ? activeContext.conversationTitle : "未命名公告");
  const initContent =
    board?.content ||
    `## 📌 项目公告
项目PID: 
git仓库: 
本机路径: ${isCreating && activeContext.workspace ? `\`${activeContext.workspace}\`` : ""}
需求文档: 
预发: 
线上: 

## 🚦 当前任务进度
- **当前目标**: 
- **下一步**: 
`;

  boardHeaderEl.innerHTML = `
    <div class="board-title-group">
      <input id="editTitle" class="inline-title-input" placeholder="输入公告标题..." value="${escapeHtml(initTitle)}" />
      <div class="board-meta">
        <span id="autoSaveHint">${
          isCreating ? "输入内容后自动创建并同步到 .md" : autoSaveStatus || "自由直写模式 · 停顿自动保存"
        }</span>
      </div>
    </div>
    <div class="header-actions">
      ${
        !isCreating && board
          ? `<button id="openEditorInIdeBtn" class="icon-btn" title="用原生编辑器打开原始 .md 文件">📄 在编辑器中打开</button>`
          : ""
      }
      <button id="doneEditBtn" class="icon-btn primary">👁️ 完成</button>
    </div>
  `;

  boardBodyEl.innerHTML = `
    <div class="open-editor-wrap">
      <textarea id="editContent" class="open-editor" placeholder="直接自由输入或粘贴飞书群公告、链接、笔记...">${escapeHtml(
        initContent
      )}</textarea>
      <div class="open-editor-tip">
        <span>支持直接粘贴飞书公告、链接与 Markdown · 停顿 0.8s 自动落盘</span>
        <span>⌘S / Esc 返回预览</span>
      </div>
    </div>
  `;

  const titleInput = document.getElementById("editTitle") as HTMLInputElement;
  const contentArea = document.getElementById("editContent") as HTMLTextAreaElement;
  const hintEl = document.getElementById("autoSaveHint")!;
  let currentBoardId = board?.id;

  const persist = async (exitAfter = false) => {
    if (autoSaveTimer) {
      window.clearTimeout(autoSaveTimer);
      autoSaveTimer = undefined;
    }
    const title = titleInput.value.trim() || "未命名公告";
    const content = contentArea.value;
    hintEl.textContent = "保存中…";

    const shouldBindConv = Boolean((isCreating || boardMatchesCurrentConversation(board)) && activeContext.conversationId);
    const result = await app.callServerTool({
      name: "app_save_board",
      arguments: {
        id: currentBoardId,
        title,
        tags: board?.tags ?? [],
        pinned: board?.pinned ?? false,
        workspaces: board?.workspaces ?? (activeContext.workspace ? [activeContext.workspace] : []),
        content,
        bindConversationId: shouldBindConv ? activeContext.conversationId : undefined,
        bindConversationTitle: shouldBindConv ? activeContext.conversationTitle : undefined,
        conversationId: activeContext.conversationId,
        conversationTitle: activeContext.conversationTitle,
        workspace: activeContext.workspace,
      },
    });
    const sc = result.structuredContent as Partial<Snapshot> | undefined;
    if (sc && Array.isArray(sc.boards)) {
      mergeContext(sc.context);
      state = sc as Snapshot;
      if (state.activeBoard?.id) currentBoardId = state.activeBoard.id;
    }

    dirty = false;
    isCreating = false;
    pendingExternalSnapshot = null;
    syncBannerEl.classList.remove("visible");
    autoSaveStatus = `已自动保存 (${new Date().toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })})`;
    hintEl.textContent = autoSaveStatus;

    if (exitAfter) {
      isEditing = false;
      renderAll();
    } else {
      renderTabs();
    }
  };

  const scheduleAutoSave = () => {
    dirty = true;
    hintEl.textContent = "编辑中…";
    if (autoSaveTimer) window.clearTimeout(autoSaveTimer);
    autoSaveTimer = window.setTimeout(() => {
      void persist(false);
    }, 800);
  };

  titleInput.addEventListener("input", scheduleAutoSave);
  contentArea.addEventListener("input", scheduleAutoSave);

  document.getElementById("doneEditBtn")?.addEventListener("click", () => {
    if (dirty || isCreating) {
      void persist(true);
    } else {
      isEditing = false;
      isCreating = false;
      renderAll();
    }
  });

  document.getElementById("openEditorInIdeBtn")?.addEventListener("click", async () => {
    if (dirty) await persist(false);
    if (state.activeBoard?.filePath) {
      await openFileInNativeEditor(state.activeBoard.filePath);
    }
  });

  const onKeyDown = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void persist(true);
    } else if (e.key === "Escape") {
      e.preventDefault();
      if (dirty || isCreating) {
        void persist(true);
      } else {
        isEditing = false;
        isCreating = false;
        renderAll();
      }
    }
  };
  titleInput.addEventListener("keydown", onKeyDown);
  contentArea.addEventListener("keydown", onKeyDown);

  if (isCreating) {
    titleInput.focus();
    titleInput.select();
  } else {
    contentArea.focus();
  }
}

function renderAll() {
  renderTabs();
  renderHeaderAndBody();
}

function mergeContext(nextCtx?: ActiveContext) {
  if (!nextCtx) return;
  activeContext = {
    conversationId: nextCtx.conversationId || activeContext.conversationId,
    conversationTitle: nextCtx.conversationTitle || activeContext.conversationTitle,
    workspace: nextCtx.workspace || activeContext.workspace,
    matchedBoardId: nextCtx.matchedBoardId !== undefined ? nextCtx.matchedBoardId : activeContext.matchedBoardId,
    matchedBy: nextCtx.matchedBy || activeContext.matchedBy,
  };
}

function applySnapshot(next: Snapshot) {
  mergeContext(next.context);
  state = next;
  syncStatusTextEl.textContent = `已同步 (${new Date().toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  })})`;
  renderAll();
}

function startCreate() {
  if (isEditing && dirty && !window.confirm("当前修改尚未保存，确定新建项目吗？")) {
    return;
  }
  isCreating = true;
  isEditing = true;
  dirty = false;
  renderAll();
}

async function callAppTool(name: string, args: Record<string, unknown>) {
  const result = await app.callServerTool({ name, arguments: args });
  const sc = result.structuredContent as Partial<Snapshot> | undefined;
  if (sc && Array.isArray(sc.boards)) {
    applySnapshot(sc as Snapshot);
  }
  return result;
}

async function selectBoard(boardId: string) {
  isEditing = false;
  isCreating = false;
  dirty = false;
  await callAppTool("app_get_board", {
    boardId,
    conversationId: activeContext.conversationId,
    conversationTitle: activeContext.conversationTitle,
    workspace: activeContext.workspace,
  });
}

async function syncNow(force = false) {
  if (syncInFlight) return;
  syncInFlight = true;
  try {
    const result = await app.callServerTool({
      name: "app_sync_state",
      arguments: {
        knownRevision: force ? "" : state.revision,
        boardId: state.activeBoard?.id,
        conversationId: activeContext.conversationId,
        conversationTitle: activeContext.conversationTitle,
        workspace: activeContext.workspace,
      },
    });
    const sc = result.structuredContent as (Partial<Snapshot> & { changed?: boolean }) | undefined;
    if (sc && sc.changed && Array.isArray(sc.boards)) {
      const next: Snapshot = {
        dataDir: sc.dataDir || state.dataDir,
        revision: sc.revision || state.revision,
        boards: sc.boards,
        activeBoard: sc.activeBoard ?? null,
        cloudProviders: sc.cloudProviders ?? state.cloudProviders,
        cloudSuggestions: sc.cloudSuggestions ?? state.cloudSuggestions,
        providersConfigPath: sc.providersConfigPath ?? state.providersConfigPath,
        context: sc.context,
      };
      if (isEditing && dirty) {
        pendingExternalSnapshot = next;
        syncBannerEl.classList.add("visible");
      } else {
        applySnapshot(next);
      }
    }
  } catch {
    // Ignore transient sync errors
  } finally {
    syncInFlight = false;
  }
}

searchInputEl.addEventListener("input", () => {
  searchQuery = searchInputEl.value;
  renderTabs();
});

document.addEventListener("click", () => {
  if (showMoreMenu) {
    showMoreMenu = false;
    document.getElementById("moreMenu")?.classList.remove("open");
  }
});

newBoardBtnEl.addEventListener("click", startCreate);

applyExternalBtnEl.addEventListener("click", () => {
  if (pendingExternalSnapshot) {
    isEditing = false;
    isCreating = false;
    dirty = false;
    applySnapshot(pendingExternalSnapshot);
    pendingExternalSnapshot = null;
    syncBannerEl.classList.remove("visible");
    showToast("已同步外部更新");
  }
});

app.ontoolresult = (result) => {
  const sc = result.structuredContent as Partial<Snapshot> | undefined;
  if (sc && Array.isArray(sc.boards)) {
    if (isEditing && dirty) {
      pendingExternalSnapshot = sc as Snapshot;
      syncBannerEl.classList.add("visible");
    } else {
      applySnapshot(sc as Snapshot);
    }
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function bootstrap() {
  await app.connect();

  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = app.getHostCapabilities();
  canUpdateContext = Boolean(caps?.updateModelContext);
  canOpenLinks = Boolean(caps?.openLinks);
  canSendMessage = Boolean((caps as Record<string, unknown> | undefined)?.message);

  if (!state.revision) {
    await syncNow(true);
  }

  window.addEventListener("focus", () => void syncNow(false));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void syncNow(false);
  });
  window.setInterval(() => {
    if (document.visibilityState === "visible") {
      void syncNow(false);
    }
  }, 2500);
}

void bootstrap();
