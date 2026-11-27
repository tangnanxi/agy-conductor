import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

interface BoardMeta {
  id: string;
  title: string;
  tags: string[];
  pinned: boolean;
  updatedAt: string;
  filePath: string;
  preview: string;
}

interface Board extends BoardMeta {
  content: string;
}

interface Snapshot {
  dataDir: string;
  revision: string;
  boards: BoardMeta[];
  activeBoard: Board | null;
}

const app = new App({ name: "ProjectBoard", version: "1.0.0" }, {});

let state: Snapshot = {
  dataDir: "",
  revision: "",
  boards: [],
  activeBoard: null,
};

let isEditing = false;
let isCreating = false;
let dirty = false;
let searchQuery = "";
let activeTagFilter = "";
let pendingExternalSnapshot: Snapshot | null = null;
let canUpdateContext = false;
let canOpenLinks = false;
let syncInFlight = false;

const tabsListEl = document.getElementById("tabsList")!;
const searchInputEl = document.getElementById("searchInput") as HTMLInputElement;
const newBoardBtnEl = document.getElementById("newBoardBtn")!;
const syncBannerEl = document.getElementById("syncBanner")!;
const applyExternalBtnEl = document.getElementById("applyExternalBtn")!;
const boardHeaderEl = document.getElementById("boardHeader")!;
const boardBodyEl = document.getElementById("boardBody")!;
const syncStatusTextEl = document.getElementById("syncStatusText")!;
const dataDirTextEl = document.getElementById("dataDirText")!;
const toastEl = document.getElementById("toast")!;

let toastTimer: number | undefined;
function showToast(msg: string) {
  toastEl.textContent = msg;
  toastEl.classList.add("show");
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toastEl.classList.remove("show"), 2000);
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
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

function renderInlineMarkdown(text: string): string {
  // Handle inline code first
  const codeSegments: string[] = [];
  let work = text.replace(/`([^`]+)`/g, (_m, code) => {
    const idx = codeSegments.length;
    codeSegments.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // Handle markdown links [label](url)
  const linkSegments: string[] = [];
  work = work.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, url) => {
    const idx = linkSegments.length;
    linkSegments.push(
      `<a class="md-link" data-url="${escapeHtml(url)}" href="${escapeHtml(url)}">${escapeHtml(label)}</a>`
    );
    return `\u0000LINK${idx}\u0000`;
  });

  work = escapeHtml(work);

  // Auto-link bare URLs
  work = work.replace(/(https?:\/\/[^\s<]+)/g, (url) => {
    const clean = url.replace(/[),.;!?]+$/, "");
    const tail = url.slice(clean.length);
    return `<a class="md-link" data-url="${clean}" href="${clean}">${clean}</a>${tail}`;
  });

  // Bold
  work = work.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");

  // Restore links & inline code
  work = work.replace(/\u0000LINK(\d+)\u0000/g, (_m, idx) => linkSegments[Number(idx)] || "");
  work = work.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx) => codeSegments[Number(idx)] || "");

  return work;
}

function maybeAppendCopyChip(rawLine: string, renderedHtml: string): string {
  // Detect "Key: Value" or "Key：Value" pattern for one-click copy of PIDs, URLs, tokens, etc.
  const match = rawLine.match(/^([^:：]{1,24})[:：]\s*(.+)$/);
  if (!match) return renderedHtml;
  const val = match[2].trim();
  if (!val || val.length > 300) return renderedHtml;
  // Extract raw URL if markdown link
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

    const listMatch = trimmed.match(/^[-*]\s+(.+)$/);
    if (listMatch) {
      if (!inList) {
        out.push("<ul>");
        inList = true;
      }
      const itemText = listMatch[1];
      out.push(`<li>${maybeAppendCopyChip(itemText, renderInlineMarkdown(itemText))}</li>`);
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
    btn.className = `tab-item${isActive ? " active" : ""}`;
    btn.title = `${b.title}${b.tags.length ? ` (${b.tags.join(", ")})` : ""}`;
    btn.innerHTML = `${b.pinned ? '<span class="tab-pin">📌</span>' : ""}<span>${escapeHtml(b.title)}</span>`;
    btn.addEventListener("click", () => {
      if (isEditing && dirty && !window.confirm("当前修改尚未保存，确定切换项目吗？")) {
        return;
      }
      void selectBoard(b.id);
    });
    tabsListEl.appendChild(btn);
  }
}

function renderHeaderAndBody() {
  dataDirTextEl.textContent = state.dataDir ? `共享目录: ${state.dataDir}` : "";

  if (isCreating || (isEditing && state.activeBoard)) {
    renderEditor();
    return;
  }

  const board = state.activeBoard;
  if (!board) {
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

  boardHeaderEl.innerHTML = `
    <div class="board-title-group">
      <h1 class="board-title">${board.pinned ? "📌 " : ""}${escapeHtml(board.title)}</h1>
      <div class="board-meta">
        <span>最近修改: ${escapeHtml(formatRelativeTime(board.updatedAt))}</span>
        ${tagsHtml}
        ${activeTagFilter ? `<button id="clearTagBtn" class="tag-pill">清除筛选 ✕</button>` : ""}
      </div>
    </div>
    <div class="header-actions">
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
    await callAppTool("app_toggle_pin", { boardId: board.id });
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

  boardBodyEl.innerHTML = `<div class="md-view">${renderMarkdown(board.content)}</div>`;

  // Wire up links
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

  // Wire up one-click copy chips
  boardBodyEl.querySelectorAll<HTMLButtonElement>(".copy-chip").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const val = btn.dataset.copy || "";
      try {
        await navigator.clipboard.writeText(val);
        showToast("已复制");
      } catch {
        // Fallback copy
        const ta = document.createElement("textarea");
        ta.value = val;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
        showToast("已复制");
      }
    });
  });
}

function renderEditor() {
  const board = isCreating ? null : state.activeBoard;
  const initTitle = board?.title || "";
  const initTags = board?.tags.join(", ") || "";
  const initContent =
    board?.content ||
    `## 常用链接\n- Git 仓库: \n- 需求文档: \n- 技术方案: \n- UI 稿: \n\n## 环境与标识\n- PID: \n- 预发: \n- 线上: \n`;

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

  boardBodyEl.innerHTML = `
    <div class="edit-form">
      <div class="edit-row">
        <input id="editTitle" class="text-input" placeholder="项目名称，例如：卫力闹钟-开发群" value="${escapeHtml(initTitle)}" />
      </div>
      <div class="edit-row">
        <input id="editTags" class="text-input" placeholder="标签（用逗号分隔），例如：硬件, 闹钟, 开发" value="${escapeHtml(initTags)}" />
      </div>
      <textarea id="editContent" class="md-textarea" placeholder="输入 Markdown 公告内容，链接会自动可点击，Key: Value 行会自动提供复制按钮...">${escapeHtml(initContent)}</textarea>
      <div class="edit-hint">
        <span>支持 Markdown 标题、列表、代码块、引用及自动识别链接</span>
        <span>快捷键：⌘S / Ctrl+S 保存</span>
      </div>
    </div>
  `;

  const titleInput = document.getElementById("editTitle") as HTMLInputElement;
  const tagsInput = document.getElementById("editTags") as HTMLInputElement;
  const contentArea = document.getElementById("editContent") as HTMLTextAreaElement;

  const markDirty = () => {
    dirty = true;
  };
  titleInput.addEventListener("input", markDirty);
  tagsInput.addEventListener("input", markDirty);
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
    const content = contentArea.value;

    await callAppTool("app_save_board", {
      id: board?.id,
      title,
      tags,
      pinned: board?.pinned ?? false,
      content,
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
    await callAppTool("app_delete_board", { boardId: board.id });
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

function applySnapshot(next: Snapshot) {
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
  await callAppTool("app_get_board", { boardId });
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
      },
    });
    const sc = result.structuredContent as (Partial<Snapshot> & { changed?: boolean }) | undefined;
    if (sc && sc.changed && Array.isArray(sc.boards)) {
      const next: Snapshot = {
        dataDir: sc.dataDir || state.dataDir,
        revision: sc.revision || state.revision,
        boards: sc.boards,
        activeBoard: sc.activeBoard ?? null,
      };
      if (isEditing && dirty) {
        pendingExternalSnapshot = next;
        syncBannerEl.classList.add("visible");
      } else {
        applySnapshot(next);
      }
    }
  } catch {
    // Ignore transient sync errors when view is closing
  } finally {
    syncInFlight = false;
  }
}

// Wire static controls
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

// Register MCP App handlers BEFORE connect()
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

  // If opened directly without initial tool result, fetch state
  if (!state.revision) {
    await syncNow(true);
  }

  // Cross-client live sync: refresh on focus + lightweight 2.5s revision polling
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
