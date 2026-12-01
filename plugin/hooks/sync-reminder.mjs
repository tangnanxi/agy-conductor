#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TURN_THRESHOLD = Number(process.env.PROJECT_BOARD_REMIND_TURNS || 15);
const BOARDS_DIR = process.env.PROJECT_BOARD_DATA_DIR || path.join(os.homedir(), ".project-boards");
const STATE_DIR = process.env.PLUGIN_DATA || BOARDS_DIR;
const STATE_FILE = path.join(STATE_DIR, ".hook-state.json");
const ACTIVE_SESSION_FILE = path.join(BOARDS_DIR, ".active-session.json");

function readStdin() {
  try {
    const raw = fs.readFileSync(0, "utf8").trim();
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function writeJsonAtomic(filePath, data) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, filePath);
  } catch {
    // ignore write errors so hook never blocks agent
  }
}

function recordActiveSession(payload) {
  const convId = typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";
  if (!convId) return;
  const workspaces = Array.isArray(payload.workspacePaths) ? payload.workspacePaths.filter(Boolean) : [];
  const workspace = workspaces[0] || (typeof payload.cwd === "string" ? payload.cwd.trim() : "");
  writeJsonAtomic(ACTIVE_SESSION_FILE, {
    conversationId: convId,
    ...(workspace ? { workspace } : {}),
    updatedAt: Date.now(),
  });
}

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      if (parsed && typeof parsed === "object") return parsed;
    }
  } catch {
    // ignore corrupt state
  }
  return { conversations: {} };
}

function saveState(state) {
  // Prune stale conversations (> 100 entries)
  const entries = Object.entries(state.conversations || {});
  if (entries.length > 100) {
    entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
    state.conversations = Object.fromEntries(entries.slice(0, 80));
  }
  writeJsonAtomic(STATE_FILE, state);
}

function getConvState(state, convId) {
  if (!state.conversations[convId]) {
    state.conversations[convId] = {
      turnsSinceSync: 0,
      pendingPush: null,
      updatedAt: Date.now(),
    };
  }
  const c = state.conversations[convId];
  c.updatedAt = Date.now();
  return c;
}

function makeUserMarkdownResult(markdown) {
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: "",
          metadata: {
            user_markdown: markdown,
          },
        },
      },
    ],
  };
}

function isGitPushCommand(cmd) {
  if (!cmd || typeof cmd !== "string") return false;
  // Match `git push` (or `git -C ... push`) as a real command invocation
  return /(?:^|[;&|]\s*|\n\s*)git(?:\s+-[A-Za-z]\s+\S+|\s+--\S+)*\s+push\b/i.test(cmd);
}

const payload = readStdin();
const eventName = payload.hookEventName || "";
const convId = payload.conversationId || "default";

// Always record active conversationId & workspace so manual "+ -> 项目公告" clicks auto-detect it
recordActiveSession(payload);

const state = loadState();
const conv = getConvState(state, convId);

let output = {};

if (eventName === "PostToolUse") {
  const toolName = String(payload.toolCall?.name || "");
  const hasError = Boolean(payload.error);

  if (toolName.includes("sync_context_progress") && !hasError) {
    // Reset turn counter whenever the user syncs context progress
    conv.turnsSinceSync = 0;
    conv.pendingPush = null;
    saveState(state);
  } else if (toolName === "run_command" && !hasError) {
    const cmdLine = String(payload.toolCall?.args?.CommandLine || "");
    if (isGitPushCommand(cmdLine)) {
      conv.pendingPush = {
        command: cmdLine.trim().slice(0, 120),
        at: Date.now(),
      };
      saveState(state);
    }
  }
  output = {};
} else if (eventName === "PostInvocation") {
  if (conv.pendingPush) {
    const pushInfo = conv.pendingPush;
    conv.pendingPush = null;
    saveState(state);
    output = makeUserMarkdownResult(
      `> 🚀 **检测到代码已 \`git push\`**（\`${pushInfo.command}\`）：建议顺手把本次改动与任务进度同步到项目公告 \`.md\`，方便跨会话 / 跨 AI 接力。可直接回复「**同步进度**」或点击右侧「项目公告」面板的 **⚡ 同步进度**。`
    );
  }
} else if (eventName === "PreInvocation") {
  const invocationNum = Number(payload.invocationNum || 0);
  if (invocationNum === 1) {
    conv.turnsSinceSync = (conv.turnsSinceSync || 0) + 1;
    saveState(state);

    if (conv.turnsSinceSync > 0 && conv.turnsSinceSync % TURN_THRESHOLD === 0) {
      output = makeUserMarkdownResult(
        `> 💡 **本会话已连续推进 ${conv.turnsSinceSync} 轮未同步上下文**：为避免对话过长或额度不足丢失进展，建议现在同步一次进度到项目公告 \`.md\`（回复「**同步进度**」或点击右侧面板 **⚡ 同步进度**）。`
      );
    }
  }
}

process.stdout.write(JSON.stringify(output) + "\n");
