import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

import { formatBytes, formatMeasuredTokens, formatQuotaSummary, type TokenStatsSummary } from "../token-format.js";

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
  tokenStats?: TokenStatsSummary;
  cloudProviders?: CloudProviderInfo[];
  cloudSuggestions?: CloudSuggestion[];
  providersConfigPath?: string;
  context?: ActiveContext;
}

const app = new App({ name: "agy-conductor", version: "1.3.0" }, {});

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
let pendingExternalSnapshot: Snapshot | null = null;
let canUpdateContext = false;
let canOpenLinks = false;
let canSendMessage = false;
let showSwitcher = false;
let showMoreMenu = false;
let showDetails = false;
let showQuickSync = false;
let showCloudSync = false;
let cloudSyncing = false;
let syncInFlight = false;
let autoSaveTimer: number | undefined;
let autoSaveStatus = "";

const sideNavEl = document.getElementById("sideNav")!;
const topbarEl = document.getElementById("topbar")!;
const switcherPopoverEl = document.getElementById("switcherPopover")!;
const contextBannerEl = document.getElementById("contextBanner")!;
const syncBannerEl = document.getElementById("syncBanner")!;
const applyExternalBtnEl = document.getElementById("applyExternalBtn")!;
const boardHeaderEl = document.getElementById("boardHeader")!;
const quickSyncDrawerEl = document.getElementById("quickSyncDrawer")!;
const boardBodyEl = document.getElementById("boardBody")!;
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
  return `请帮我总结当前对话并同步进度到 agy-conductor 频道「${board.title}」(boardId: "${board.id}")：\n1. 调用 sync_context_progress 更新当前目标、已完成、进行中、关键决策与下一步（如有新增项目路径/GitLab/参考文档一并沉淀到置顶公告）。\n2. 在回复中输出精简的中文阶段总结，并附带本地 .md 文件路径（${board.filePath}）与可直接转发给新会话的交接指令。`;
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
  return `请结合当前会话的实际过程与细节，只聚焦以下我勾选的主题，提炼成一篇结构清晰、可直接给团队阅读的 Markdown 文档：\n${topicLines}\n\n提炼完成后，请将正文保存为临时 Markdown 文件，通过 agy-conductor sync-cloud CLI（--mode topic --board ${JSON.stringify(board.id)} --provider ${JSON.stringify(provider)} --title <标题> --content-file <文件>，${targetHint}，已有文档用 --doc 指定），并把生成的云文档链接发给我。`;
}

function buildLocateCurrentConvPrompt(): string {
  return `请调用 project-board 的 open_project_board 工具，务必传入当前对话的 conversationId、简短的 conversationTitle 以及当前 workspace（如有），帮我定位本对话对应的项目公告。`;
}

function buildBindCurrentConvPrompt(board: Pick<BoardMeta, "id" | "title">): string {
  return `请将当前对话绑定到项目公告「${board.title}」(boardId: "${board.id}")：执行 agy-conductor bind --board ${JSON.stringify(board.id)} --conversation <当前会话ID> --title <简短会话标题> --workspace <当前工作区>（参数请按 shell 规则安全引用）。`;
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
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(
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
  return `${renderedHtml}<button class="copy-chip" data-copy="${escapeHtml(copyVal)}" title="复制">复制</button>`;
}

function renderKeyValueRow(rawLine: string): string | null {
  // Skip empty placeholder stubs like "项目PID:" or "预发: "
  if (/^[^:：]{1,20}[:：]\s*$/.test(rawLine)) {
    return "";
  }
  const match = rawLine.match(/^([^:：]{1,20})[:：]\s*(.+)$/);
  if (!match) return null;
  const key = match[1].trim();
  const val = match[2].trim();
  if (!val) return "";
  const mdLinkMatch = val.match(/^\[[^\]]+\]\((https?:\/\/[^\s)]+)\)$/);
  const copyVal = mdLinkMatch ? mdLinkMatch[1] : val.replace(/^`|`$/g, "");
  const copyBtn =
    val.length <= 300
      ? `<button class="copy-chip" data-copy="${escapeHtml(copyVal)}" title="复制">复制</button>`
      : "";
  return `<div class="kv-row"><span class="kv-key">${escapeHtml(key)}</span><span class="kv-val">${renderInlineMarkdown(
    val
  )}${copyBtn}</span></div>`;
}

function renderMarkdown(md: string): string {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inList = false;
  let inCode = false;
  let inConstraints = false;
  let inProjectsSub = false;
  let inProjectCard = false;
  let codeLines: string[] = [];

  const closeList = () => {
    if (inList) {
      out.push("</ul>");
      inList = false;
    }
  };

  const closeProjectCard = () => {
    if (inProjectCard) {
      out.push("</div>");
      inProjectCard = false;
    }
  };

  const closeProjectsSection = () => {
    closeProjectCard();
    if (inProjectsSub) {
      out.push("</div>");
      inProjectsSub = false;
    }
  };

  for (const rawLine of lines) {
    if (rawLine.trim().startsWith("```")) {
      closeList();
      closeProjectsSection();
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
      closeProjectCard();
      continue;
    }

    if (/^---+$/.test(trimmed) || /^\*\*\*+$/.test(trimmed)) {
      closeList();
      closeProjectsSection();
      out.push("<hr />");
      continue;
    }

    const heading = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      closeList();
      closeProjectsSection();
      const level = heading[1].length;
      const headingText = heading[2].trim();
      if (level <= 2) inConstraints = level === 2 && headingText === "🧭 约定与红线";
      out.push(`<h${level}>${renderInlineMarkdown(headingText)}</h${level}>`);
      if (level === 3 && headingText.includes("关联项目")) {
        inProjectsSub = true;
        out.push('<div class="project-cards">');
      }
      continue;
    }

    if (inProjectsSub) {
      const projHead = trimmed.match(/^\*\*([^*]+)\*\*(?:[（(](.+)[）)])?$/);
      if (projHead) {
        closeProjectCard();
        inProjectCard = true;
        const name = projHead[1].trim();
        const note = projHead[2]?.trim() || "";
        out.push(
          `<div class="project-card"><div class="project-card-head"><span class="project-card-name">${escapeHtml(
            name
          )}</span>${note ? `<span class="project-card-note">${escapeHtml(note)}</span>` : ""}</div>`
        );
        continue;
      }
      const kvHtml = renderKeyValueRow(trimmed);
      if (kvHtml !== null) {
        if (kvHtml) {
          if (!inProjectCard) {
            inProjectCard = true;
            out.push('<div class="project-card">');
          }
          out.push(kvHtml);
        }
        continue;
      }
    }

    if (trimmed.startsWith("> ")) {
      closeList();
      closeProjectsSection();
      out.push(`<blockquote>${renderInlineMarkdown(trimmed.slice(2))}</blockquote>`);
      continue;
    }

    const listMatch = rawLine.match(/^(\s*)[-*]\s+(.+)$/);
    if (listMatch) {
      closeProjectsSection();
      if (!inList) {
        out.push("<ul>");
        inList = true;
      }
      const indent = listMatch[1].length >= 2;
      let itemText = listMatch[2];
      let prefix = "";
      const topic = inConstraints ? itemText.match(/^\[([^\]]+)\]\s*(.*)$/) : null;
      if (topic) {
        out.push(`<li><strong>${escapeHtml(topic[1])}</strong> ${renderInlineMarkdown(topic[2])}</li>`);
        continue;
      }
      if (itemText.startsWith("[x] ") || itemText.startsWith("[X] ")) {
        prefix = "✓ ";
        itemText = itemText.slice(4);
      } else if (itemText.startsWith("[ ] ")) {
        prefix = "○ ";
        itemText = itemText.slice(4);
      }
      const style = indent ? ' style="margin-left:14px;list-style-type:circle"' : "";
      out.push(`<li${style}>${prefix}${maybeAppendCopyChip(itemText, renderInlineMarkdown(itemText))}</li>`);
      continue;
    }

    closeList();
    const kvHtml = renderKeyValueRow(trimmed);
    if (kvHtml !== null) {
      if (kvHtml) out.push(kvHtml);
      continue;
    }
    out.push(`<p>${maybeAppendCopyChip(trimmed, renderInlineMarkdown(trimmed))}</p>`);
  }

  closeList();
  closeProjectsSection();
  if (inCode) {
    out.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
  }
  return out.join("\n");
}

function getFilteredBoards(): BoardMeta[] {
  if (!searchQuery.trim()) return state.boards;
  const q = searchQuery.trim().toLowerCase();
  return state.boards.filter(
    (b) =>
      b.title.toLowerCase().includes(q) ||
      b.id.toLowerCase().includes(q) ||
      b.tags.some((t) => t.toLowerCase().includes(q)) ||
      b.conversations.some((c) => c.id.toLowerCase().includes(q) || (c.title || "").toLowerCase().includes(q)) ||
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

function renderSideNav() {
  const boards = getFilteredBoards();
  const listHtml =
    boards.length === 0
      ? `<div style="padding:18px 8px;text-align:center;color:var(--text-tertiary);font-size:12px">无匹配公告</div>`
      : boards
          .map((b) => {
            const isActive = !isCreating && state.activeBoard?.id === b.id;
            const isBoundHere = Boolean(
              canSendMessage && (boardMatchesCurrentConversation(b) || boardMatchesCurrentWorkspace(b))
            );
            const hasConv = b.conversations.length > 0;
            const convText = hasConv
              ? `💬 ${b.conversations.map(shortConvLabel).join("、")}`
              : b.workspaces.length > 0
              ? `📁 ${b.workspaces.map(shortWorkspaceName).join("、")} · 未关联会话`
              : "未关联会话";
            return `
              <button class="side-nav-item${isActive ? " active" : ""}" data-sidenav-board="${escapeHtml(b.id)}">
                <div class="side-nav-title">
                  ${isBoundHere ? `<span class="bound-dot active"></span>` : ""}
                  ${b.pinned ? "📌 " : ""}${escapeHtml(b.title)}
                </div>
                <div class="side-nav-conv${hasConv ? "" : " unbound"}" title="${escapeHtml(convText)}">${escapeHtml(
              convText
            )}</div>
              </button>`;
          })
          .join("");

  const activeSearch = document.activeElement?.id === "sideNavSearch";
  sideNavEl.innerHTML = `
    <div class="side-nav-header">
      <input id="sideNavSearch" class="switcher-search" placeholder="搜索公告或关联会话..." value="${escapeHtml(
        searchQuery
      )}" />
      <button id="sideNavNewBtn" class="tool-icon-btn" title="新建公告">＋</button>
    </div>
    <div class="side-nav-list">${listHtml}</div>
  `;

  const searchEl = document.getElementById("sideNavSearch") as HTMLInputElement | null;
  if (activeSearch && searchEl) {
    searchEl.focus();
    searchEl.setSelectionRange(searchEl.value.length, searchEl.value.length);
  }
  searchEl?.addEventListener("input", () => {
    searchQuery = searchEl.value;
    renderSideNav();
  });

  document.getElementById("sideNavNewBtn")?.addEventListener("click", startCreate);

  sideNavEl.querySelectorAll<HTMLButtonElement>("[data-sidenav-board]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.sidenavBoard || "";
      if (id) void selectBoard(id);
    });
  });
}

function renderTopbar() {
  if (isEditing || isCreating) {
    return;
  }

  const board = state.activeBoard;
  const isBoundHere = Boolean(board && (boardMatchesCurrentConversation(board) || boardMatchesCurrentWorkspace(board)));
  const titleText = board ? board.title : "agy-conductor";

  topbarEl.innerHTML = `
    <button id="switcherToggleBtn" class="board-switcher-btn" title="切换公告（共 ${state.boards.length} 篇）">
      <span class="bound-dot${isBoundHere ? " active" : ""}" title="${
    isBoundHere ? "已绑定当前对话/目录" : "未绑定当前对话"
  }"></span>
      <span class="board-switcher-title">${escapeHtml(titleText)}</span>
      <span class="board-switcher-caret">▾</span>
    </button>
    <div class="topbar-actions">
      <button id="topNewBtn" class="tool-icon-btn" title="新建公告">＋</button>
      ${
        board
          ? `<div class="more-menu-wrap">
              <button id="moreMenuBtn" class="tool-icon-btn" title="更多操作">···</button>
              <div id="moreMenu" class="more-menu${showMoreMenu ? " open" : ""}">
                <button id="openInEditorBtn" class="more-menu-item">在编辑器中打开 (.md)</button>
                <button id="menuCopyPathBtn" class="more-menu-item">复制本地 .md 路径</button>
                ${
                  !boardMatchesCurrentConversation(board) && (activeContext.conversationId || canSendMessage)
                    ? `<button id="menuBindConvBtn" class="more-menu-item">绑定当前对话到此公告</button>`
                    : ""
                }
                ${canSendMessage ? `<button id="startNewConvBtn" class="more-menu-item">基于此公告开新对话</button>` : ""}
                ${canUpdateContext ? `<button id="attachCtxBtn" class="more-menu-item">带入下一条对话上下文</button>` : ""}
                <div class="more-menu-divider"></div>
                <button id="pinBtn" class="more-menu-item">${board.pinned ? "取消置顶" : "置顶此公告"}</button>
                <button id="refreshBtn" class="more-menu-item">立即刷新</button>
                <div class="more-menu-divider"></div>
                <button id="menuDeleteBtn" class="more-menu-item danger">删除此公告</button>
              </div>
            </div>`
          : ""
      }
    </div>
  `;

  document.getElementById("switcherToggleBtn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    showMoreMenu = false;
    showSwitcher = !showSwitcher;
    renderSwitcherPopover();
  });

  document.getElementById("topNewBtn")?.addEventListener("click", startCreate);

  document.getElementById("moreMenuBtn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    showSwitcher = false;
    switcherPopoverEl.classList.remove("open");
    showMoreMenu = !showMoreMenu;
    document.getElementById("moreMenu")?.classList.toggle("open", showMoreMenu);
  });

  if (board) {
    document.getElementById("openInEditorBtn")?.addEventListener("click", () => {
      showMoreMenu = false;
      void openFileInNativeEditor(board.filePath);
    });

    document.getElementById("menuCopyPathBtn")?.addEventListener("click", () => {
      showMoreMenu = false;
      void copyText(board.filePath, "已复制本地 .md 路径");
    });

    document.getElementById("menuBindConvBtn")?.addEventListener("click", async () => {
      showMoreMenu = false;
      await triggerBindCurrentConv(board);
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
        // fallback
      }
      await copyText(handoffPrompt, "已复制交接指令，粘贴到新对话继续");
    });

    document.getElementById("attachCtxBtn")?.addEventListener("click", async () => {
      showMoreMenu = false;
      try {
        await app.updateModelContext({
          content: [{ type: "text", text: `【项目公告：${board.title}】\n${board.content}` }],
        });
        showToast("已附到下一条消息上下文");
      } catch {
        showToast("当前界面不支持附带上下文");
      }
    });

    document.getElementById("pinBtn")?.addEventListener("click", async () => {
      showMoreMenu = false;
      await callAppTool("app_toggle_pin", {
        boardId: board.id,
        conversationId: activeContext.conversationId,
        conversationTitle: activeContext.conversationTitle,
        workspace: activeContext.workspace,
      });
      showToast(board.pinned ? "已取消置顶" : "已置顶");
    });

    document.getElementById("refreshBtn")?.addEventListener("click", async () => {
      showMoreMenu = false;
      await syncNow(true);
      showToast("已刷新");
    });

    document.getElementById("menuDeleteBtn")?.addEventListener("click", async () => {
      showMoreMenu = false;
      if (!window.confirm(`确定删除「${board.title}」吗？对应的 .md 文件也会被删除。`)) return;
      await callAppTool("app_delete_board", {
        boardId: board.id,
        conversationId: activeContext.conversationId,
        conversationTitle: activeContext.conversationTitle,
        workspace: activeContext.workspace,
      });
      showToast("已删除");
    });
  }
}

function renderSwitcherPopover() {
  if (!showSwitcher || isEditing || isCreating) {
    switcherPopoverEl.classList.remove("open");
    switcherPopoverEl.innerHTML = "";
    return;
  }

  const boards = getFilteredBoards();
  const itemsHtml =
    boards.length === 0
      ? `<div style="padding:16px;text-align:center;color:var(--text-tertiary);font-size:12px">无匹配公告</div>`
      : boards
          .map((b) => {
            const isActive = state.activeBoard?.id === b.id;
            const isBound = boardMatchesCurrentConversation(b) || boardMatchesCurrentWorkspace(b);
            const subParts: string[] = [];
            if (b.conversations.length > 0) subParts.push(b.conversations.map(shortConvLabel).join(", "));
            if (b.workspaces.length > 0) subParts.push(b.workspaces.map(shortWorkspaceName).join(", "));
            if (subParts.length === 0) subParts.push(formatRelativeTime(b.updatedAt));
            return `
              <button class="switcher-item${isActive ? " active" : ""}" data-select-board="${escapeHtml(b.id)}">
                <span class="bound-dot${isBound ? " active" : ""}"></span>
                <div class="switcher-item-main">
                  <div class="switcher-item-title">${b.pinned ? "📌 " : ""}${escapeHtml(b.title)}</div>
                  <div class="switcher-item-sub">${escapeHtml(subParts.join(" · "))}</div>
                </div>
              </button>`;
          })
          .join("");

  switcherPopoverEl.classList.add("open");
  switcherPopoverEl.innerHTML = `
    <div class="switcher-search-wrap">
      <input id="switcherSearchInput" class="switcher-search" placeholder="搜索公告、对话或目录..." value="${escapeHtml(
        searchQuery
      )}" />
    </div>
    <div class="switcher-list">${itemsHtml}</div>
    <div class="switcher-footer">
      <span style="font-size:11px;color:var(--text-tertiary)">共 ${state.boards.length} 篇 · 本地实时同步</span>
      <button id="switcherNewBtn" class="link-btn">＋ 新建公告</button>
    </div>
  `;

  switcherPopoverEl.addEventListener("click", (e) => e.stopPropagation());

  const input = document.getElementById("switcherSearchInput") as HTMLInputElement;
  input?.focus();
  input?.setSelectionRange(input.value.length, input.value.length);
  input?.addEventListener("input", () => {
    searchQuery = input.value;
    renderSwitcherPopover();
  });

  switcherPopoverEl.querySelectorAll<HTMLButtonElement>("[data-select-board]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.selectBoard || "";
      showSwitcher = false;
      switcherPopoverEl.classList.remove("open");
      if (id) void selectBoard(id);
    });
  });

  document.getElementById("switcherNewBtn")?.addEventListener("click", () => {
    showSwitcher = false;
    switcherPopoverEl.classList.remove("open");
    startCreate();
  });
}

async function triggerBindCurrentConv(board: Board) {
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
        showToast("正在绑定当前对话…");
        return;
      }
    } catch {
      // fallback
    }
  }
  await copyText(buildBindCurrentConvPrompt(board), "已复制绑定指令，发给目标对话即可");
}

function renderContextBanner() {
  // Never show "current conversation" banner in global full-page view (!canSendMessage)
  if (!canSendMessage || isEditing || isCreating || !state.activeBoard) {
    contextBannerEl.classList.remove("visible");
    contextBannerEl.innerHTML = "";
    return;
  }

  const active = state.activeBoard;
  const hasCtx = Boolean(activeContext.conversationId || activeContext.workspace);
  const boundToConv = boardMatchesCurrentConversation(active);
  const boundToWs = boardMatchesCurrentWorkspace(active);

  // Already bound to current conversation -> ZERO extra banner! Green dot in topbar is enough.
  if (boundToConv || (boundToWs && !activeContext.conversationId)) {
    contextBannerEl.classList.remove("visible");
    contextBannerEl.innerHTML = "";
    return;
  }

  // Opened from "+" without conversationId
  if (!hasCtx) {
    if (!canSendMessage) {
      contextBannerEl.classList.remove("visible");
      contextBannerEl.innerHTML = "";
      return;
    }
    contextBannerEl.className = "context-banner visible";
    contextBannerEl.innerHTML = `
      <span class="context-banner-text">未识别当前对话</span>
      <div class="context-banner-actions">
        <button id="locateCurrentConvBtn" class="link-btn">定位本对话</button>
        <button id="bindUnidentifiedConvBtn" class="link-btn">绑定此公告</button>
      </div>
    `;
    document.getElementById("locateCurrentConvBtn")?.addEventListener("click", async () => {
      try {
        const res = await app.sendMessage({
          role: "user",
          content: [{ type: "text", text: buildLocateCurrentConvPrompt() }],
        });
        if (!res?.isError) {
          showToast("正在定位本对话公告…");
          return;
        }
      } catch {
        // fallback
      }
      await copyText(buildLocateCurrentConvPrompt(), "已复制定位指令");
    });
    document.getElementById("bindUnidentifiedConvBtn")?.addEventListener("click", () => {
      void triggerBindCurrentConv(active);
    });
    return;
  }

  const otherBoundBoard = activeContext.matchedBoardId
    ? state.boards.find((b) => b.id === activeContext.matchedBoardId && b.id !== active.id)
    : undefined;

  contextBannerEl.className = "context-banner visible";
  contextBannerEl.innerHTML = `
    <span class="context-banner-text">${
      otherBoundBoard ? `本对话已绑定「${escapeHtml(otherBoundBoard.title)}」` : "当前对话尚未绑定此公告"
    }</span>
    <div class="context-banner-actions">
      ${otherBoundBoard ? `<button id="jumpBoundBoardBtn" class="link-btn">切回本对话</button>` : ""}
      <button id="bindCurrentBtn" class="link-btn">绑定到此公告</button>
    </div>
  `;

  document.getElementById("jumpBoundBoardBtn")?.addEventListener("click", () => {
    if (otherBoundBoard) void selectBoard(otherBoundBoard.id);
  });
  document.getElementById("bindCurrentBtn")?.addEventListener("click", () => {
    void triggerBindCurrentConv(active);
  });
}

function renderHeaderAndBody() {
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
        <p style="margin-bottom:14px">还没有项目公告</p>
        <button id="emptyCreateBtn" class="icon-btn primary">＋ 创建第一篇公告</button>
      </div>`;
    document.getElementById("emptyCreateBtn")?.addEventListener("click", startCreate);
    return;
  }

  const wsLabel = board.workspaces.length > 0 ? shortWorkspaceName(board.workspaces[0]) : "";
  const stats = state.tokenStats;
  const statsLine = stats && [
    stats.runCount > 0 && `Codex ${stats.runCount} 次 · ${formatMeasuredTokens(stats)} · 日志 ${formatBytes(stats.rawLogBytes)} → ${formatBytes(stats.summaryBytes)}`,
    formatQuotaSummary(stats),
  ].filter(Boolean).join(" · ");
  const suggestionCount = (state.cloudSuggestions || []).length;

  const convChips = board.conversations
    .map((c) => {
      const isCurrent = Boolean(canSendMessage && activeContext.conversationId && c.id === activeContext.conversationId);
      const copyTarget = c.title?.trim() || c.id;
      return `<span class="chip${isCurrent ? " current" : ""}" title="点击复制会话名 (${escapeHtml(c.id)})">
        <span class="chip-text" data-copy-conv="${escapeHtml(copyTarget)}" style="cursor:pointer">💬 ${escapeHtml(
        shortConvLabel(c)
      )}${isCurrent ? " · 当前" : ""}</span>
        <button class="chip-btn" data-unbind-conv="${escapeHtml(c.id)}" title="解绑">×</button>
      </span>`;
    })
    .join("");

  const inlineBindBtn =
    canSendMessage && !boardMatchesCurrentConversation(board)
      ? `<button id="inlineBindConvBtn" class="link-btn" style="font-size:11.5px">+ 绑定当前会话</button>`
      : "";

  const wsChips = board.workspaces
    .map(
      (ws) => `<span class="chip" title="${escapeHtml(ws)}">
        <span class="chip-text">${escapeHtml(shortWorkspaceName(ws))}</span>
        <button class="chip-btn" data-unbind-ws="${escapeHtml(ws)}" title="解绑">×</button>
      </span>`
    )
    .join("");

  const tagChips = board.tags
    .map((t) => `<span class="chip">#${escapeHtml(t)}</span>`)
    .join("");

  boardHeaderEl.innerHTML = `
    <div class="conv-strip">
      <span class="conv-strip-label">关联会话:</span>
      ${convChips || `<span style="color:var(--text-tertiary);font-size:11.5px">未关联任何会话</span>`}
      ${inlineBindBtn}
    </div>

    <div class="meta-strip">
      <div class="meta-strip-left">
        <span>${escapeHtml(formatRelativeTime(board.updatedAt))}</span>
        ${wsLabel ? `<span class="meta-dot">·</span><span>${escapeHtml(wsLabel)}</span>` : ""}
        <span class="meta-dot">·</span>
        <button id="copyPathInlineBtn" class="meta-link" title="点击复制本地路径: ${escapeHtml(board.filePath)}">${escapeHtml(
    board.id
  )}.md</button>
        ${
          board.cloudDoc?.docUrl
            ? `<span class="meta-dot">·</span><button id="openCloudDocBtn" class="meta-link cloud" title="${escapeHtml(
                board.cloudDoc.docUrl
              )}">云文档 ↗</button>`
            : ""
        }
      </div>
      <button id="toggleDetailsBtn" class="meta-link" style="flex-shrink:0">${showDetails ? "收起 ▴" : "详情 ▾"}</button>
    </div>

    ${statsLine ? `<div class="meta-strip">${escapeHtml(statsLine)}</div>` : ""}

    <div id="detailsPanel" class="details-panel${showDetails ? " open" : ""}">
      <div class="details-row">
        <span class="details-label">目录</span>
        ${wsChips || `<span style="color:var(--text-tertiary)">未绑定</span>`}
      </div>
      <div class="details-row">
        <span class="details-label">标签</span>
        ${tagChips}
        <button id="addTagBtn" class="link-btn" style="font-size:11px">+ 添加</button>
      </div>
    </div>

    <div class="action-bar">
      <button id="syncProgressBtn" class="action-btn primary-soft" title="总结当前对话并同步进度到 .md">总结同步</button>
      <button id="cloudSyncBtn" class="action-btn" title="自主选择专题或整篇公告沉淀到云文档">
        <span>沉淀云文档</span>${suggestionCount > 0 ? `<span class="badge-count">${suggestionCount}</span>` : ""}
      </button>
      <button id="copyHandoffBtn" class="action-btn" title="复制带 .md 路径的交接提示词，直接发给新会话或 Codex">复制交接</button>
    </div>
  `;

  document.getElementById("inlineBindConvBtn")?.addEventListener("click", () => {
    void triggerBindCurrentConv(board);
  });

  document.getElementById("copyPathInlineBtn")?.addEventListener("click", () => {
    void copyText(board.filePath, "已复制本地 .md 路径");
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

  document.getElementById("toggleDetailsBtn")?.addEventListener("click", () => {
    showDetails = !showDetails;
    renderHeaderAndBody();
  });

  document.getElementById("addTagBtn")?.addEventListener("click", async () => {
    const raw = window.prompt("输入新标签（多个用逗号分隔）：");
    if (!raw || !raw.trim()) return;
    const added = raw
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (added.length === 0) return;
    await callAppTool("app_save_board", {
      id: board.id,
      title: board.title,
      tags: Array.from(new Set([...board.tags, ...added])),
      pinned: board.pinned,
      workspaces: board.workspaces,
      content: board.content,
      conversationId: activeContext.conversationId,
      conversationTitle: activeContext.conversationTitle,
      workspace: activeContext.workspace,
    });
    showToast("已添加标签");
  });

  boardHeaderEl.querySelectorAll<HTMLElement>("[data-copy-conv]").forEach((el) => {
    el.addEventListener("click", () => {
      const val = el.dataset.copyConv || "";
      if (val) void copyText(val, "已复制对话名");
    });
  });

  boardHeaderEl.querySelectorAll<HTMLButtonElement>("[data-unbind-conv]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await callAppTool("app_unbind_binding", {
        boardId: board.id,
        targetConversationId: btn.dataset.unbindConv || "",
        conversationId: activeContext.conversationId,
        conversationTitle: activeContext.conversationTitle,
        workspace: activeContext.workspace,
      });
      showToast("已解绑对话");
    });
  });

  boardHeaderEl.querySelectorAll<HTMLButtonElement>("[data-unbind-ws]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await callAppTool("app_unbind_binding", {
        boardId: board.id,
        targetWorkspace: btn.dataset.unbindWs || "",
        conversationId: activeContext.conversationId,
        conversationTitle: activeContext.conversationTitle,
        workspace: activeContext.workspace,
      });
      showToast("已解绑目录");
    });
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
          showToast("已触发当前 AI 总结并同步进度");
          return;
        }
      } catch {
        // fallback drawer
      }
    }
    showQuickSync = !showQuickSync;
    renderQuickSyncDrawer(board);
  });

  document.getElementById("cloudSyncBtn")?.addEventListener("click", () => {
    showCloudSync = !showCloudSync;
    if (showCloudSync) showQuickSync = false;
    renderQuickSyncDrawer(board);
  });

  document.getElementById("copyHandoffBtn")?.addEventListener("click", () => {
    void copyText(buildHandoffPrompt(board), "已复制交接指令，可直接发给新会话");
  });

  renderQuickSyncDrawer(board);

  boardBodyEl.innerHTML = `<div class="md-view">${renderMarkdown(board.content)}</div>`;

  boardBodyEl.querySelector(".md-view")?.addEventListener("click", (e) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest("a, button")) return;
    if (window.getSelection()?.toString()) return;
    isEditing = true;
    isCreating = false;
    dirty = false;
    showSwitcher = false;
    showMoreMenu = false;
    renderAll();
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
      <div class="drawer-header">
        <span>选择要沉淀到云文档的内容</span>
        <button id="csCancelBtn" class="link-btn" style="color:var(--text-tertiary)">关闭</button>
      </div>
      <div class="drawer-grid">
        <div class="topic-list">
          ${suggestionItemsHtml}
          <label class="topic-option">
            <input type="checkbox" id="csFullBoardCheck" ${suggestions.length === 0 ? "checked" : ""} />
            <div class="topic-option-body">
              <div class="topic-option-top">
                <span class="topic-title">完整项目公告与当前进度</span>
                <span class="topic-style-badge">直接同步 .md</span>
              </div>
            </div>
          </label>
        </div>
        <input id="csCustomTopic" class="text-input" placeholder="或输入自定义专题（如：排查 XX 报错复盘）" />
        <select id="csProvider" class="text-input">${optionsHtml}</select>
        <input id="csDocUrl" class="text-input" placeholder="可选：已有云文档链接/Token（留空自动新建）" value="${escapeHtml(
          suggestions.length === 0 ? board.cloudDoc?.docUrl || "" : ""
        )}" />
      </div>
      <div class="drawer-actions">
        <button id="csInitCfgBtn" class="link-btn" style="margin-right:auto;color:var(--text-secondary)">自定义 CLI 配置</button>
        <button id="csBindOnlyBtn" class="icon-btn">仅绑定链接</button>
        <button id="csRunBtn" class="icon-btn primary"${cloudSyncing ? " disabled" : ""}>${
          cloudSyncing ? "同步中…" : "生成并同步"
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
      await copyText(cfgPath, `已生成并复制路径：${cfgPath}`);
    });

    document.getElementById("csBindOnlyBtn")?.addEventListener("click", async () => {
      const provider = (document.getElementById("csProvider") as HTMLSelectElement).value;
      const docUrl = (document.getElementById("csDocUrl") as HTMLInputElement).value.trim();
      await callAppTool("app_bind_cloud_doc", {
        boardId: board.id,
        provider,
        docUrl: docUrl || undefined,
        clear: !docUrl,
        conversationId: activeContext.conversationId,
        conversationTitle: activeContext.conversationTitle,
        workspace: activeContext.workspace,
      });
      showCloudSync = false;
      renderQuickSyncDrawer(board);
      showToast(docUrl ? "已绑定云文档链接" : "已清除云文档绑定");
    });

    document.getElementById("csRunBtn")?.addEventListener("click", async () => {
      if (cloudSyncing) return;
      const provider = (document.getElementById("csProvider") as HTMLSelectElement).value;
      const docUrlOrId = (document.getElementById("csDocUrl") as HTMLInputElement).value.trim();
      const customTopic = (document.getElementById("csCustomTopic") as HTMLInputElement).value.trim();
      const fullBoardChecked = (document.getElementById("csFullBoardCheck") as HTMLInputElement).checked;

      const selectedTopics: Array<{ title: string; docStyle?: string; evidence?: string }> = [];
      quickSyncDrawerEl.querySelectorAll<HTMLInputElement>(".cs-topic-check:checked").forEach((cb) => {
        const item = suggestions[Number(cb.dataset.topicIdx)];
        if (item) selectedTopics.push({ title: item.title, docStyle: item.docStyle, evidence: item.evidence });
      });
      if (customTopic) selectedTopics.push({ title: customTopic, docStyle: "专题总结" });

      if (selectedTopics.length === 0 && !fullBoardChecked) {
        showToast("请至少选择一个主题");
        return;
      }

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
              showToast(`已触发 AI 提炼 ${selectedTopics.length} 个专题并同步`);
              return;
            }
          } catch {
            // fallback
          }
        }
        await copyText(prompt, "已复制专题生成指令，发给当前对话即可");
        return;
      }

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
          res.structuredContent as { cloudSyncResult?: { ok: boolean; message: string } } | undefined
        )?.cloudSyncResult;
        if (syncRes?.ok) {
          showCloudSync = false;
          showToast("已同步完整公告到云文档");
        } else {
          showToast(syncRes?.message || "云同步失败，请检查 CLI 状态");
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

  // Fallback quick-sync drawer (for global sidebar without active conversation)
  quickSyncDrawerEl.classList.add("visible");
  quickSyncDrawerEl.innerHTML = `
    <div class="drawer-header">
      <span>快速更新当前进度</span>
      <button id="qsCancelBtn" class="link-btn" style="color:var(--text-tertiary)">关闭</button>
    </div>
    <div class="drawer-grid">
      <input id="qsGoal" class="text-input" placeholder="当前目标（一句话）" />
      <input id="qsCompleted" class="text-input" placeholder="已完成（多项用 ; 分隔）" />
      <input id="qsNext" class="text-input" placeholder="下一步（多项用 ; 分隔）" />
    </div>
    <div class="drawer-actions">
      <button id="copyAiTriggerBtn" class="icon-btn">复制 AI 总结指令</button>
      <button id="qsSaveBtn" class="icon-btn primary">保存并复制交接</button>
    </div>
  `;

  document.getElementById("copyAiTriggerBtn")?.addEventListener("click", () => {
    void copyText(buildAiSyncTriggerPrompt(board), "已复制 AI 总结指令");
  });
  document.getElementById("qsCancelBtn")?.addEventListener("click", () => {
    showQuickSync = false;
    renderQuickSyncDrawer(board);
  });
  document.getElementById("qsSaveBtn")?.addEventListener("click", async () => {
    const goal = (document.getElementById("qsGoal") as HTMLInputElement).value.trim();
    const completedRaw = (document.getElementById("qsCompleted") as HTMLInputElement).value.trim();
    const nextRaw = (document.getElementById("qsNext") as HTMLInputElement).value.trim();
    if (!goal && !completedRaw && !nextRaw) {
      showToast("请至少填写一项");
      return;
    }
    const splitItems = (s: string) => s.split(/[;；]/).map((x) => x.trim()).filter(Boolean);
    await callAppTool("app_sync_progress", {
      boardId: board.id,
      goal: goal || undefined,
      completed: completedRaw ? splitItems(completedRaw) : undefined,
      nextSteps: nextRaw ? splitItems(nextRaw) : undefined,
      conversationId: activeContext.conversationId,
      conversationTitle: activeContext.conversationTitle,
      workspace: activeContext.workspace,
    });
    showQuickSync = false;
    renderQuickSyncDrawer(board);
    await copyText(buildHandoffPrompt(board), "已保存并复制交接指令");
  });
}

function renderEditor() {
  showQuickSync = false;
  showCloudSync = false;
  showSwitcher = false;
  showMoreMenu = false;
  switcherPopoverEl.classList.remove("open");
  quickSyncDrawerEl.classList.remove("visible");
  quickSyncDrawerEl.innerHTML = "";
  boardHeaderEl.innerHTML = "";
  boardHeaderEl.style.display = "none";

  const board = isCreating ? null : state.activeBoard;
  const initTitle =
    board?.title ||
    (isCreating && activeContext.conversationTitle ? activeContext.conversationTitle : "未命名公告");
  const initContent =
    board?.content ||
    `## 📌 项目公告\n${isCreating && activeContext.workspace ? `本机路径: \`${activeContext.workspace}\`\n` : ""}\n## 🧭 约定与红线\n\n## 🚦 当前任务进度\n- **当前目标**: \n`;

  topbarEl.innerHTML = `
    <input id="editTitle" class="inline-title-input" placeholder="输入标题..." value="${escapeHtml(initTitle)}" />
    <div class="topbar-actions">
      ${
        !isCreating && board
          ? `<button id="openEditorInIdeBtn" class="tool-icon-btn" title="在原生编辑器打开 .md">📄</button>`
          : ""
      }
      <button id="doneEditBtn" class="tool-icon-btn primary">完成</button>
    </div>
  `;

  boardBodyEl.innerHTML = `
    <div class="open-editor-wrap">
      <textarea id="editContent" class="open-editor" placeholder="直接自由输入或粘贴飞书群公告、链接、笔记...">${escapeHtml(
        initContent
      )}</textarea>
      <div class="open-editor-tip">
        <span id="autoSaveHint">${autoSaveStatus || "停顿 0.8s 自动保存"}</span>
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
    autoSaveStatus = `已自动保存 ${new Date().toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
    })}`;
    hintEl.textContent = autoSaveStatus;

    if (exitAfter) {
      isEditing = false;
      boardHeaderEl.style.display = "";
      renderAll();
    }
  };

  const scheduleAutoSave = () => {
    dirty = true;
    hintEl.textContent = "编辑中…";
    if (autoSaveTimer) window.clearTimeout(autoSaveTimer);
    autoSaveTimer = window.setTimeout(() => void persist(false), 800);
  };

  titleInput.addEventListener("input", scheduleAutoSave);
  contentArea.addEventListener("input", scheduleAutoSave);

  const handleBlurExit = () => {
    window.setTimeout(() => {
      const activeEl = document.activeElement;
      if (activeEl === titleInput || activeEl === contentArea) return;
      if (!isEditing && !isCreating) return;
      if (dirty || isCreating) {
        void persist(true);
      } else {
        isEditing = false;
        isCreating = false;
        boardHeaderEl.style.display = "";
        renderAll();
      }
    }, 120);
  };
  titleInput.addEventListener("blur", handleBlurExit);
  contentArea.addEventListener("blur", handleBlurExit);

  document.getElementById("doneEditBtn")?.addEventListener("click", () => {
    if (dirty || isCreating) {
      void persist(true);
    } else {
      isEditing = false;
      isCreating = false;
      boardHeaderEl.style.display = "";
      renderAll();
    }
  });

  document.getElementById("openEditorInIdeBtn")?.addEventListener("click", async () => {
    if (dirty) await persist(false);
    if (state.activeBoard?.filePath) await openFileInNativeEditor(state.activeBoard.filePath);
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
        boardHeaderEl.style.display = "";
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
  if (!isEditing && !isCreating) {
    boardHeaderEl.style.display = "";
  }
  renderSideNav();
  renderTopbar();
  renderSwitcherPopover();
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
  renderAll();
}

function startCreate() {
  isCreating = true;
  isEditing = true;
  dirty = false;
  showSwitcher = false;
  showMoreMenu = false;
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
  showDetails = false;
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
        tokenStats: sc.tokenStats,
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

document.addEventListener("click", () => {
  if (showMoreMenu) {
    showMoreMenu = false;
    document.getElementById("moreMenu")?.classList.remove("open");
  }
  if (showSwitcher) {
    showSwitcher = false;
    switcherPopoverEl.classList.remove("open");
  }
});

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
