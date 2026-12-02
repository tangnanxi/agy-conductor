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
let cloudSyncing = false;
let syncInFlight = false;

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

function buildAiSyncTriggerPrompt(board: Pick<BoardMeta, "id" | "title">): string {
  return `请提炼当前会话进展（当前目标、已完成、进行中、关键决策、下一步，以及新增的项目路径/GitLab/参考文档），调用 project-board 的 sync_context_progress 工具同步到频道「${board.title}」(boardId: "${board.id}")，并直接把本地 .md 路径和交接提示词输出给我。`;
}

function buildAiCloudSyncPrompt(board: Pick<BoardMeta, "id" | "title" | "filePath" | "cloudDoc">): string {
  const existing = board.cloudDoc?.docUrl ? `（已绑定云文档：${board.cloudDoc.docUrl}，请直接更新该文档）` : "";
  return `请将本地上下文频道「${board.title}」(boardId: "${board.id}", 文件: ${board.filePath}) 的内容同步到云文档${existing}。可优先调用 project-board 的 sync_to_cloud_doc，或使用当前环境已安装的云文档 Skill/MCP 完成同步，并把云文档链接发给我。`;
}

function buildLocateCurrentConvPrompt(): string {
  return `请调用 project-board 的 open_project_board 工具，务必传入当前对话的 conversationId、简短的 conversationTitle 以及当前 workspace（如有），帮我定位本对话对应的项目公告。`;
}

function buildBindCurrentConvPrompt(board: Pick<BoardMeta, "id" | "title">): string {
  return `请将当前对话绑定到项目公告「${board.title}」(boardId: "${board.id}")：调用 project-board 的 bind_project_board 工具，传入当前 conversationId、简短的 conversationTitle（概括本对话主题）以及当前 workspace（如有）。`;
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

  boardHeaderEl.innerHTML = `
    <div class="board-title-group">
      <h1 class="board-title">${board.pinned ? "📌 " : ""}${escapeHtml(board.title)}</h1>
      <div class="board-meta">
        <span>最近修改: ${escapeHtml(formatRelativeTime(board.updatedAt))}</span>
        <button id="copyPathInlineBtn" class="tag-pill" title="点击复制本地 .md 路径: ${escapeHtml(board.filePath)}">📄 ${escapeHtml(board.id)}.md</button>
        ${cloudDocPill}
        ${tagsHtml}
        ${activeTagFilter ? `<button id="clearTagBtn" class="tag-pill">清除筛选 ✕</button>` : ""}
      </div>
      ${bindingsRow}
    </div>
    <div class="header-actions">
      <button id="syncProgressBtn" class="icon-btn accent-outline" title="一键让当前会话 AI 提炼并同步进度到本频道（无需手动找 MCP）">⚡ 同步进度</button>
      <button id="cloudSyncBtn" class="icon-btn" title="同步到飞书云文档或自定义文档 CLI（可配置 .sync-providers.json）">☁️ 同步云文档</button>
      ${
        canSendMessage
          ? `<button id="startNewConvBtn" class="icon-btn" title="基于本公告 .md 上下文拉起新对话并自动绑定">🚀 开新对话</button>`
          : ""
      }
      <button id="copyHandoffBtn" class="icon-btn" title="复制交接指令与 .md 路径，直接发给新会话或 Codex">复制交接</button>
      <button id="copyPathBtn" class="icon-btn" title="复制本地 .md 文件绝对路径">复制路径</button>
      ${canUpdateContext ? `<button id="attachCtxBtn" class="icon-btn" title="附到下一条消息上下文发给 AI">带入对话</button>` : ""}
      <button id="pinBtn" class="icon-btn" title="置顶/取消置顶">${board.pinned ? "取消置顶" : "置顶"}</button>
      <button id="editBtn" class="icon-btn primary">编辑</button>
      <button id="refreshBtn" class="icon-btn" title="立即从共享目录同步">刷新</button>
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

  document.getElementById("startNewConvBtn")?.addEventListener("click", async () => {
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

  boardBodyEl.innerHTML = `<div class="md-view">${renderMarkdown(board.content)}</div>`;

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
    const anyAvailable = providers.some((p) => p.available);
    const syncedAtHint = board.cloudDoc?.lastSyncedAt
      ? `上次同步：${escapeHtml(formatRelativeTime(board.cloudDoc.lastSyncedAt))}`
      : "首次同步将自动新建云文档并绑定链接";

    quickSyncDrawerEl.classList.add("visible");
    quickSyncDrawerEl.innerHTML = `
      <div class="quick-sync-header">
        <span>☁️ 同步「${escapeHtml(board.title)}」到云文档</span>
        <span style="font-size:11.5px;font-weight:400;color:var(--text-tertiary)">${syncedAtHint}</span>
      </div>
      <div class="quick-sync-grid">
        <select id="csProvider" class="text-input">${optionsHtml}</select>
        <input id="csDocUrl" class="text-input" placeholder="可选：粘贴已有云文档 URL 或 Token（留空则自动新建）" value="${escapeHtml(
          board.cloudDoc?.docUrl || ""
        )}" />
      </div>
      <div class="quick-sync-actions">
        <button id="csInitCfgBtn" class="icon-btn" title="生成 .sync-providers.json 模板，接入任意自定义文档 CLI">配置自定义 CLI</button>
        ${
          canSendMessage
            ? `<button id="csAiSyncBtn" class="icon-btn" title="委托当前对话 AI 使用已安装的云文档 Skill/MCP 同步">🤖 让 AI 同步</button>`
            : ""
        }
        <button id="csBindOnlyBtn" class="icon-btn" title="仅保存云文档链接作为快捷入口，不执行 CLI">仅绑定链接</button>
        <button id="csCancelBtn" class="icon-btn">关闭</button>
        <button id="csRunBtn" class="icon-btn primary"${cloudSyncing ? " disabled" : ""}>${
          cloudSyncing ? "同步中…" : anyAvailable ? "☁️ 立即同步" : "☁️ 尝试同步"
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

    document.getElementById("csAiSyncBtn")?.addEventListener("click", async () => {
      const prompt = buildAiCloudSyncPrompt(board);
      try {
        const res = await app.sendMessage({
          role: "user",
          content: [{ type: "text", text: prompt }],
        });
        if (!res?.isError) {
          showCloudSync = false;
          renderQuickSyncDrawer(board);
          showToast("已委托当前 AI 同步到云文档");
          return;
        }
      } catch {
        // fallback copy
      }
      await copyText(prompt, "已复制云同步指令，发给 AI 即可执行");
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
        showToast("已清除云文档绑定");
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
      showToast("已绑定云文档链接");
    });

    document.getElementById("csRunBtn")?.addEventListener("click", async () => {
      if (cloudSyncing) return;
      const provider = (document.getElementById("csProvider") as HTMLSelectElement).value;
      const docUrlOrId = (document.getElementById("csDocUrl") as HTMLInputElement).value.trim();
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
          showToast("已同步到云文档");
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
  quickSyncDrawerEl.classList.remove("visible");
  quickSyncDrawerEl.innerHTML = "";
  const board = isCreating ? null : state.activeBoard;
  const initTitle =
    board?.title ||
    (isCreating && activeContext.conversationTitle ? activeContext.conversationTitle : "");
  const initTags = board?.tags.join(", ") || "";
  const initWorkspaces =
    board?.workspaces.join(", ") || (isCreating && activeContext.workspace ? activeContext.workspace : "");
  const initContent =
    board?.content ||
    `## 📌 项目公告
项目PID: 
git仓库: 
本机路径: ${isCreating && activeContext.workspace ? `\`${activeContext.workspace}\`` : ""}
需求文档: 
技术方案: 
UI稿: 
预发: 
线上: 

## 🚦 当前任务进度
- **当前目标**: 
- **下一步**: 

## ⚙️ 自动化流程记录
- 暂无自动化流程记录

## 🔁 跨会话接力说明
> 本文件为跨 AI / 跨会话共享上下文频道。接手时请先对齐以上「项目公告（含关联项目与参考文档）」「当前任务进度」与「自动化流程记录」；推进任务或完成自动化流程后，请同步更新本文件（或调用 \`sync_context_progress\` / \`log_workflow_event\`）。
`;

  boardHeaderEl.innerHTML = `
    <div class="board-title-group">
      <h1 class="board-title">${isCreating ? "新建项目公告" : `编辑：${escapeHtml(initTitle)}`}</h1>
      <div class="board-meta"><span>Markdown 格式 · 保存后自动同步到 Antigravity 与 Codex</span></div>
    </div>
    <div class="header-actions">
      ${!isCreating && board ? `<button id="deleteBtn" class="icon-btn danger">删除</button>` : ""}
      <button id="cancelEditBtn" class="icon-btn">取消</button>
      <button id="saveEditBtn" class="icon-btn primary">保存 (⌘S)</button>
    </div>
  `;

  const bindConvCheckbox = activeContext.conversationId
    ? `<label class="checkbox-row">
         <input id="bindCurrentConvCheck" type="checkbox" ${
           isCreating || boardMatchesCurrentConversation(board) ? "checked" : ""
         } />
         <span>绑定到当前对话（${escapeHtml(
           activeContext.conversationTitle || activeContext.conversationId.slice(0, 8) + "…"
         )}）</span>
       </label>`
    : "";

  boardBodyEl.innerHTML = `
    <div class="edit-form">
      <div class="edit-row">
        <input id="editTitle" class="text-input" placeholder="项目名称，例如：卫力闹钟-开发群" value="${escapeHtml(initTitle)}" />
      </div>
      <div class="edit-row">
        <input id="editTags" class="text-input" placeholder="标签（用逗号分隔），例如：硬件, 闹钟, 开发" value="${escapeHtml(initTags)}" />
      </div>
      <div class="edit-row">
        <input id="editWorkspaces" class="text-input" placeholder="可选：绑定本地项目目录（多个用逗号分隔，便于 Codex/Antigravity 跨端自动匹配）" value="${escapeHtml(initWorkspaces)}" />
      </div>
      ${bindConvCheckbox}
      <textarea id="editContent" class="md-textarea" placeholder="输入 Markdown 公告内容，链接会自动可点击，Key: Value 行会自动提供复制按钮...">${escapeHtml(initContent)}</textarea>
      <div class="edit-hint">
        <span>支持 Markdown 标题、列表、代码块、引用及自动识别链接</span>
        <span>快捷键：⌘S / Ctrl+S 保存</span>
      </div>
    </div>
  `;

  const titleInput = document.getElementById("editTitle") as HTMLInputElement;
  const tagsInput = document.getElementById("editTags") as HTMLInputElement;
  const wsInput = document.getElementById("editWorkspaces") as HTMLInputElement;
  const bindConvCheck = document.getElementById("bindCurrentConvCheck") as HTMLInputElement | null;
  const contentArea = document.getElementById("editContent") as HTMLTextAreaElement;

  const markDirty = () => {
    dirty = true;
  };
  titleInput.addEventListener("input", markDirty);
  tagsInput.addEventListener("input", markDirty);
  wsInput.addEventListener("input", markDirty);
  contentArea.addEventListener("input", markDirty);

  const doSave = async () => {
    const title = titleInput.value.trim();
    if (!title) {
      showToast("请先填写项目名称");
      titleInput.focus();
      return;
    }
    const tags = tagsInput.value
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const workspaces = wsInput.value
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const content = contentArea.value;

    const shouldBindConv = Boolean(bindConvCheck?.checked && activeContext.conversationId);

    await callAppTool("app_save_board", {
      id: board?.id,
      title,
      tags,
      pinned: board?.pinned ?? false,
      workspaces,
      content,
      bindConversationId: shouldBindConv ? activeContext.conversationId : undefined,
      bindConversationTitle: shouldBindConv ? activeContext.conversationTitle : undefined,
      conversationId: activeContext.conversationId,
      conversationTitle: activeContext.conversationTitle,
      workspace: activeContext.workspace,
    });
    isEditing = false;
    isCreating = false;
    dirty = false;
    pendingExternalSnapshot = null;
    syncBannerEl.classList.remove("visible");
    showToast("已保存并同步");
  };

  document.getElementById("saveEditBtn")?.addEventListener("click", () => void doSave());
  document.getElementById("cancelEditBtn")?.addEventListener("click", () => {
    isEditing = false;
    isCreating = false;
    dirty = false;
    if (pendingExternalSnapshot) {
      applySnapshot(pendingExternalSnapshot);
      pendingExternalSnapshot = null;
      syncBannerEl.classList.remove("visible");
    } else {
      renderAll();
    }
  });

  document.getElementById("deleteBtn")?.addEventListener("click", async () => {
    if (!board) return;
    if (!window.confirm(`确定删除项目公告「${board.title}」吗？对应的 Markdown 文件也会被删除。`)) {
      return;
    }
    await callAppTool("app_delete_board", {
      boardId: board.id,
      conversationId: activeContext.conversationId,
      conversationTitle: activeContext.conversationTitle,
      workspace: activeContext.workspace,
    });
    isEditing = false;
    isCreating = false;
    dirty = false;
    showToast("已删除");
  });

  const onKeyDown = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void doSave();
    }
  };
  titleInput.addEventListener("keydown", onKeyDown);
  tagsInput.addEventListener("keydown", onKeyDown);
  wsInput.addEventListener("keydown", onKeyDown);
  contentArea.addEventListener("keydown", onKeyDown);

  if (isCreating) {
    titleInput.focus();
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
