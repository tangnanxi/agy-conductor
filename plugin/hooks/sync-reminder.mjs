#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { safeCommand, withRecordLock } from "./flow-core.mjs";

const TURN_THRESHOLD = Number(process.env.PROJECT_BOARD_REMIND_TURNS || 15);
const BOARDS_DIR = process.env.BOARDS_DIR || process.env.PROJECT_BOARD_DATA_DIR || path.join(os.homedir(), ".project-boards");
const STATE_DIR = process.env.PLUGIN_DATA || BOARDS_DIR;
const STATE_FILE = path.join(STATE_DIR, ".hook-state.json");
const ACTIVE_SESSION_FILE = path.join(BOARDS_DIR, ".active-session.json");
const SUGGESTIONS_FILE = path.join(BOARDS_DIR, ".session-suggestions.json");

function readStdin() {
  try {
    const raw = fs.readFileSync(0, "utf8").trim();
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function readJsonSafe(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (parsed && typeof parsed === "object") return parsed;
    }
  } catch {
    // ignore corrupt json
  }
  return fallback;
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
  const state = readJsonSafe(STATE_FILE, {});
  state.conversations ??= {};
  return state;
}

function saveState(state) {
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
      editedFiles: [],
      hadRecentError: false,
      updatedAt: Date.now(),
    };
  }
  const c = state.conversations[convId];
  if (!Array.isArray(c.editedFiles)) c.editedFiles = [];
  c.updatedAt = Date.now();
  return c;
}

function upsertSuggestion(convId, item) {
  if (!convId || convId === "default") return;
  const store = readJsonSafe(SUGGESTIONS_FILE, { conversations: {} });
  if (!store.conversations || typeof store.conversations !== "object") {
    store.conversations = {};
  }
  const list = Array.isArray(store.conversations[convId]) ? store.conversations[convId] : [];
  const idx = list.findIndex((s) => s.id === item.id);
  const nextItem = {
    ...item,
    updatedAt: Date.now(),
  };
  if (idx >= 0) {
    list[idx] = nextItem;
  } else {
    list.unshift(nextItem);
  }
  store.conversations[convId] = list.slice(0, 6);

  // Prune old conversations (> 60)
  const convEntries = Object.entries(store.conversations);
  if (convEntries.length > 60) {
    convEntries.sort((a, b) => {
      const aMax = Math.max(0, ...(a[1] || []).map((x) => x.updatedAt || 0));
      const bMax = Math.max(0, ...(b[1] || []).map((x) => x.updatedAt || 0));
      return bMax - aMax;
    });
    store.conversations = Object.fromEntries(convEntries.slice(0, 50));
  }
  writeJsonAtomic(SUGGESTIONS_FILE, store);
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

function pendingReviewReminder(state) {
  const rows = readJsonSafe(path.join(BOARDS_DIR, ".workers.json"), []);
  if (!Array.isArray(rows)) return;
  const notified = new Set(Array.isArray(state.notifiedRuns) ? state.notifiedRuns : []);
  const lines = [];
  for (const row of rows) {
    if (row?.status !== "review_pending" || typeof row.runId !== "string" || !row.runId || notified.has(row.runId)) continue;
    notified.add(row.runId);
    const worker = (safeCommand(row.worker) || "Worker").replace(/[`\r\n]/g, " ");
    const count = row.changedFileCount ?? row.changedFiles?.length ?? 0;
    lines.push(`- \`${worker}\` · \`${row.runId}\` · 改动 ${count} 个文件`);
  }
  if (!lines.length) return;
  state.notifiedRuns = [...notified].slice(-80);
  return ["> **Worker 待审核**，可查看 Diff 并验收改动。", ...lines].join("\n");
}

function isGitPushCommand(cmd) {
  if (!cmd || typeof cmd !== "string") return false;
  return /(?:^|[;&|]\s*|\n\s*)git(?:\s+-[A-Za-z]\s+\S+|\s+--\S+)*\s+push\b/i.test(cmd);
}

function isDeployOrReleaseCommand(cmd) {
  if (!cmd || typeof cmd !== "string") return false;
  return /\b(deploy|kubectl\s+(apply|rollout|set)|helm\s+(upgrade|install)|gh\s+release|docker\s+push|scp\s+)\b/i.test(
    cmd
  );
}

function isTestCommand(cmd) {
  if (!cmd || typeof cmd !== "string") return false;
  return /\b(pytest|vitest|jest|mocha|go\s+test|cargo\s+test|npm\s+test|pnpm\s+test|yarn\s+test)\b/i.test(cmd);
}

const payload = readStdin();
const eventName = payload.hookEventName || "";
const convId = payload.conversationId || "default";

recordActiveSession(payload);

function handleEvent() {
  const state = loadState();
  const conv = getConvState(state, convId);

  let output = {};

  if (eventName === "PostToolUse") {
    const toolName = String(payload.toolCall?.name || "");
    const hasError = Boolean(payload.error);

    if (toolName.includes("sync_context_progress") && !hasError) {
      conv.turnsSinceSync = 0;
      conv.pendingPush = null;
      saveState(state);
    } else if ((toolName === "edit_file" || toolName === "write_file") && !hasError) {
      const targetPath = String(payload.toolCall?.args?.Path || payload.toolCall?.args?.path || "");
      if (targetPath && !targetPath.includes("/.project-boards/") && !targetPath.includes("/scratch/")) {
        const base = path.basename(targetPath);
        if (base && !conv.editedFiles.includes(base)) {
          conv.editedFiles = [...conv.editedFiles, base].slice(-8);
        }
        if (conv.editedFiles.length >= 2) {
          const preview = conv.editedFiles.slice(-4).join("、");
          upsertSuggestion(convId, {
            id: "feature-changes",
            kind: "feature",
            title: "本次功能代码改动说明",
            docStyle: "改动说明 / 技术复盘",
            evidence: `已修改 ${conv.editedFiles.length} 个文件（${preview}）`,
          });
        }
        saveState(state);
      }
    } else if (toolName === "run_command") {
      const cmdLine = String(payload.toolCall?.args?.CommandLine || "");
      if (hasError) {
        conv.hadRecentError = true;
        saveState(state);
      } else {
        if (isGitPushCommand(cmdLine) || isDeployOrReleaseCommand(cmdLine)) {
          const isPush = isGitPushCommand(cmdLine);
          upsertSuggestion(convId, {
            id: "deploy-release",
            kind: "deploy",
            title: isPush ? "代码发布与推送记录" : "部署与发布流程",
            docStyle: "部署 / 发布 SOP",
            evidence: `执行了 ${cmdLine.trim().slice(0, 64)}`,
          });
          if (isPush) {
            conv.pendingPush = {
              command: cmdLine.trim().slice(0, 120),
              at: Date.now(),
            };
          }
          saveState(state);
        } else if (isTestCommand(cmdLine) || conv.hadRecentError) {
          if (isTestCommand(cmdLine)) {
            upsertSuggestion(convId, {
              id: "troubleshoot-verify",
              kind: "troubleshoot",
              title: "问题排查与测试验证记录",
              docStyle: "排查复盘 / 验证记录",
              evidence: `测试通过：${cmdLine.trim().slice(0, 60)}`,
            });
          }
          conv.hadRecentError = false;
          saveState(state);
        }
      }
    }
    output = {};
  } else if (eventName === "PostInvocation") {
    if (conv.pendingPush) {
      const pushInfo = conv.pendingPush;
      conv.pendingPush = null;
      saveState(state);
      output = makeUserMarkdownResult(
        `> 🚀 **检测到代码已 \`git push\`**（\`${pushInfo.command}\`）：建议顺手同步进度到 agy-conductor，或在右侧 **agy-conductor → ☁️ 同步云文档** 勾选「本次改动 / 发布流程」一键沉淀为专题云文档。`
      );
    }
  } else if (eventName === "PreInvocation") {
    const invocationNum = Number(payload.invocationNum || 0);
    if (invocationNum === 1) {
      conv.turnsSinceSync = (conv.turnsSinceSync || 0) + 1;
      const reminders = [];
      const pending = pendingReviewReminder(state);
      if (pending) reminders.push(pending);

      if (conv.turnsSinceSync > 0 && conv.turnsSinceSync % TURN_THRESHOLD === 0) {
        reminders.push(
          `> 💡 **本会话已连续推进 ${conv.turnsSinceSync} 轮未同步上下文**：建议点击右侧 **agy-conductor → ⚡ 同步进度** 落盘，或在 **☁️ 同步云文档** 中勾选需要沉淀的专题。`
        );
      }
      saveState(state);
      if (reminders.length) output = makeUserMarkdownResult(reminders.join("\n\n"));
    }
  }

  return output;
}

let result = {};
try {
  result = withRecordLock(STATE_FILE, handleEvent);
} catch {
  // A reminder must never block the host if plugin state is unavailable.
}
process.stdout.write(JSON.stringify(result) + "\n");
