import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, fork, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { BoardStorage, extractBoardContext, type Board } from "./storage.js";
import { withRecordLock } from "./record-lock.js";
import { listVerifiedFlows, safeCommand } from "./verified-flows.js";
import {
  computeQuotaDelta, parseClaudeTokenUsage, parseCodexTokenUsage, readLatestCodexQuota, recordTokenStat, tokenStatIdentifier,
  reverseRolloutLines, rolloutFiles, summarizeTokenStats, type CodexQuotaDelta, type TokenUsage,
} from "./token-stats.js";
import { formatCostGateHint } from "./token-format.js";

export type CodexContextMode = "blind" | "standard" | "full";
export type AgentRunner = "codex" | "claude";
export const runnerNames = { codex: "Codex", claude: "Claude" } as const;

export type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export type CodexEffort = "low" | "medium" | "high";
export type CodexRunMode = "sync" | "async";
export type CodexOnBusy = "block" | "fork";
export type CodexForkStrategy = "auto" | "native" | "distill";
export type CodexForkMode = "native" | "distill";
export type WorkerRunStatus = "queued" | "running" | "review_pending" | "failed" | "timed_out";

const WARM_CACHE_WINDOW_MS = 5 * 60_000;
const DISTILL_TOKEN_THRESHOLD = 50_000;
const DISTILL_MAX_CHARS = 2600;
const DISTILL_MAX_TURNS = 6;

export interface WorkerRunRecord {
  runner?: AgentRunner;
  runId: string;
  worker: string;
  sessionId?: string;
  boardId?: string;
  conversationKey?: string;
  workspace: string;
  sandbox: CodexSandboxMode;
  contextMode: CodexContextMode;
  effort?: CodexEffort;
  ephemeral?: boolean;
  useWorktree: boolean;
  status: WorkerRunStatus;
  pid?: number;
  startedAt: string;
  finishedAt?: string;
  exitCode?: number | null;
  durationMs?: number;
  usage?: TokenUsage;
  quota?: CodexQuotaDelta;
  rawLogBytes?: number;
  summaryBytes?: number;
  taskPreview: string;
  summary?: string;
  changedFiles?: string[];
  changedFileCount?: number;
  diffStat?: string;
  logPath: string;
  resumedFrom?: string;
  forkedFrom?: string;
  forkMode?: CodexForkMode;
  forkReason?: string;
}

export interface DelegateToCodexOptions {
  runner?: AgentRunner;
  task: string;
  workspace?: string;
  sandbox?: CodexSandboxMode;
  contextMode?: CodexContextMode;
  model?: string;
  useWorktree?: boolean;
  timeoutSec?: number;
  dryRun?: boolean;
  mode?: CodexRunMode;
  serial?: boolean;
  worker?: string;
  resume?: boolean;
  fork?: boolean;
  forkStrategy?: CodexForkStrategy;
  ephemeral?: boolean;
  onBusy?: CodexOnBusy;
  sessionId?: string;
  effort?: CodexEffort;
  onComplete?: (result: DelegateToCodexResult) => void;
  workflow?: { conversationId?: string; conversationTitle?: string };

}

export interface DelegateToCodexResult {
  runner?: AgentRunner;
  ok: boolean;
  reviewRequired: boolean;
  codexBin?: string;
  workspace: string;
  sandbox: CodexSandboxMode;
  contextMode: CodexContextMode;
  durationMs: number;
  usage?: TokenUsage;
  quota?: CodexQuotaDelta;
  rawLogBytes?: number;
  summaryBytes?: number;
  exitCode: number | null;
  summary: string;
  diffStat?: string;
  changedFiles?: string[];
  changedFileCount?: number;
  logPath?: string;
  dryRunCommand?: string;
  runId?: string;
  worker?: string;
  status?: WorkerRunStatus;
  sessionId?: string;
  pid?: number;
  async?: boolean;
  queuePosition?: number;
  forkedFrom?: string;
  forkMode?: CodexForkMode;
  forkReason?: string;
  ephemeral?: boolean;
  busyFallback?: "forked";
}

function getAugmentedEnv(): NodeJS.ProcessEnv {
  const extraPaths = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(os.homedir(), ".local", "bin"),
    path.join(os.homedir(), ".npm-global", "bin"),
  ];
  const current = process.env.PATH || "";
  const parts = current.split(path.delimiter).filter(Boolean);
  for (const p of extraPaths) {
    if (!parts.includes(p)) parts.push(p);
  }
  return { ...process.env, PATH: parts.join(path.delimiter) };
}

function findBinaryOnPath(name: AgentRunner, env: NodeJS.ProcessEnv): string | null {
  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    const out = execFileSync(cmd, [name], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    }).trim();
    const first = out.split(/\r?\n/)[0]?.trim();
    if (first && fs.existsSync(first)) return first;
  } catch {
    // not in PATH
  }
  return null;
}

export function findCodexBinary(): string | null {
  const override = process.env.CODEX_CLI_PATH?.trim();
  if (override && fs.existsSync(override)) return override;
  const found = findBinaryOnPath("codex", getAugmentedEnv());
  if (found) return found;
  const macBundled = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
  if (fs.existsSync(macBundled)) {
    return macBundled;
  }

  return null;
}

export function findClaudeBinary(): string | null {
  const override = process.env.CLAUDE_CLI_PATH?.trim();
  if (override && fs.existsSync(override)) return override;
  const found = findBinaryOnPath("claude", process.env);
  if (found) return found;
  const local = path.join(os.homedir(), ".local", "bin", "claude");
  return fs.existsSync(local) ? local : null;
}

function readRecords<T>(file: string): T[] {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function writeRecords(file: string, records: unknown[]): void {
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temp, JSON.stringify(records, null, 2), { mode: 0o600 });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}

function pending(row: WorkerRunRecord): boolean {
  return row.status === "running" || row.status === "queued";
}

function updateWorkers<T>(dataDir: string, update: (rows: WorkerRunRecord[], queue: WorkerJob[]) => T): T {
  const file = path.join(dataDir, ".workers.json");
  const queueFile = path.join(dataDir, ".worker-queue.json");
  return withRecordLock(file, () => {
    const rows = readRecords<WorkerRunRecord>(file);
    const before = JSON.stringify(rows);
    const saved = readRecords<WorkerJob>(queueFile);
    // A queued job is durable before its index entry. Replay interrupted admissions.
    const byId = new Map(rows.map(row => [row.runId, row]));
    const queue = saved.filter(job => {
      const row = byId.get(job.record.runId);
      if (row) return row.status === "queued";
      rows.unshift({ ...job.record });
      return true;
    });
    for (const row of rows) {
      if (row.status !== "running" || !row.pid) continue;
      try { process.kill(row.pid, 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
        Object.assign(row, {
          status: "failed",
          summary: "后台进程已退出，未留下完成记录",
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - Date.parse(row.startedAt),
        });
      }
    }
    const result = update(rows, queue);
    const savedIds = new Set(saved.map(job => job.record.runId));
    const added = queue.filter(job => !savedIds.has(job.record.runId));
    if (added.length) writeRecords(queueFile, saved.concat(added));
    if (before !== JSON.stringify(rows)) {
      writeRecords(file, rows.filter((row, index) => index < 40 || pending(row)));
    }
    // Remove promoted jobs only after their running PID (or launch failure) is durable.
    if (queue.length !== saved.length + added.length) writeRecords(queueFile, queue);
    return result;
  });
}

function saveWorker(dataDir: string, record: WorkerRunRecord): void {
  updateWorkers(dataDir, rows => {
    const index = rows.findIndex(row => row.runId === record.runId);
    if (index >= 0) rows[index] = record;
    else if (record.status === "running") rows.unshift(record);
  });
}

export function listWorkerRuns(dataDir: string, filters: {
  workspace?: string; boardId?: string; status?: WorkerRunStatus; limit?: number;
} = {}): WorkerRunRecord[] {
  const workspace = filters.workspace && path.resolve(filters.workspace);
  return updateWorkers(dataDir, (rows, queue) => {
    const workspaces = new Set(queue.map(job => path.resolve(job.record.workspace)));
    for (const target of workspaces) {
      if (!workspace || workspace === target) drainLocked(rows, queue, target);
    }
    return [...rows].sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .filter(row => (!workspace || path.resolve(row.workspace) === workspace) &&
      (!filters.boardId || row.boardId === filters.boardId) &&
      (!filters.status || row.status === filters.status))
    .slice(0, filters.limit ?? 40);
  });
}

export function getWorkerRun(dataDir: string, filters: { runId?: string; worker?: string }): WorkerRunRecord | undefined {
  if (!filters.runId && !filters.worker) return undefined;
  return listWorkerRuns(dataDir, { limit: Infinity }).find(row =>
    (!filters.runId || row.runId === filters.runId) && (!filters.worker || row.worker === filters.worker));
}

function buildCodexPrompt(
  dataDir: string, workspace: string, board: Board | null, task: string,
  contextMode: CodexContextMode, sandbox: CodexSandboxMode,
  extra: { incremental?: boolean; distilledContext?: string; distilledFrom?: string } = {},
): string {
  if (extra.incremental) {
    return [
      `# 续接/分叉任务增量说明`,
      `原会话已包含项目公告与历史上下文，此处省略重复正文以节省 Token。当前沙盒权限：${sandbox}；结果由主 Agent 审核验收后按项落盘。`,
      `# 本次委派任务`,
      task.trim(),
      `# 输出要求`,
      `最终回复请只输出 5~10 行精简结构化中文总结（结论与状态、改动文件与实现点、自测结果、需重点审核的点）。`,
    ].join("\n\n");
  }
  const sections: string[] = [
    `# 上下文模式与权限边界`,
    `当前上下文模式：${contextMode}（blind 仅客观硬事实；standard 硬事实、约定与进度；full 完整频道）。`,
    `当前沙盒权限：${sandbox}。频道上下文仅供只读参考，不得直接改写公告主体或调用工具更新频道；结果由主 Agent 审核验收后按项落盘。`,
    `不要自行读取完整频道文件或检索被当前模式剥离的记忆层。blind 模式请独立依据任务与代码形成结论，不推测主会话判断。`,
  ];
  if (board) {
    sections.push(
      `# 共享上下文频道：${board.title}`,
      extractBoardContext(board.content, contextMode).trim(),
      `---`
    );
  }
  if (contextMode !== "blind") {
    const flows = listVerifiedFlows(dataDir, { workspace, limit: 3 });
    if (flows.length) {
      sections.push("# 本项目已验证跑通命令（供参考）", flows.map(flow => `- ${flow.command}`).join("\n"));
    }
  }
  if (extra.distilledContext) {
    sections.push(
      `# 原会话精简前情（本地 0 Token 提炼自 ${extra.distilledFrom ?? "原会话"}）`,
      extra.distilledContext,
      `---`
    );
  }
  sections.push(
    `# 本次委派任务`,
    task.trim(),
    ``,
    `# 输出要求（务必遵守以节省主会话 Token）`,
    `请直接完成上述任务；如为只读 Review，请只输出代码分析结论，不要执行安全攻击 PoC。在你的**最终回复**中，请只输出 5~10 行精简结构化中文总结，交由主 Agent（Antigravity）审核验收：`,
    `- 结论与状态（待审核 / 部分完成 / 阻塞）`,
    `- 改动文件与关键实现点`,
    `- 自测/验证结果`,
    `- 遗留问题或需主 Agent 重点审核的点`
  );
  return sections.join("\n\n");
}

function collectGitDiffSummary(workspace: string) {
  try {
    const statusOut = execFileSync("git", ["-C", workspace, "status", "--short", "--untracked-files=all"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    }).trim();
    const changedFiles = statusOut
      ? statusOut
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
      : [];
    const diffStat = execFileSync("git", ["-C", workspace, "diff", "--stat"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    }).trim();
    return { changedFiles: changedFiles.slice(0, 30), changedFileCount: changedFiles.length, diffStat };
  } catch {
    return { changedFiles: [], changedFileCount: 0, diffStat: "" };
  }
}

function extractCompactSummary(lastMessage: string, rawStdout: string, rawStderr: string, maxChars: number, runner: AgentRunner): string {
  const primary = lastMessage.trim();
  if (primary) {
    return primary.length > maxChars ? `${primary.slice(0, maxChars)}\n…(已截断，完整内容见日志)` : primary;
  }
  const fallback = (rawStdout.trim() || rawStderr.trim() || `${runnerNames[runner]} 未输出摘要`).slice(-maxChars);
  return fallback;
}

interface WorkerJob {
  dataDir: string;
  record: WorkerRunRecord;
  codexBin: string;
  args: string[];
  lastMsgPath: string;
  prompt: string;
  timeoutMs: number;
  workflow?: DelegateToCodexOptions["workflow"];
  busyFallback?: "forked";
}

const validSessionId = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && !/^\s*-/u.test(value) &&
  !/[\/\\\x00-\x1f\x7f]/u.test(value);

type BusyOptions = { worker?: string; sessionsRoot?: string };
type BusyState = { busy: boolean; reason?: string };

function sessionBusy(rows: WorkerRunRecord[], sessionId: string, opts: BusyOptions, runner: AgentRunner = "codex"): BusyState {
  if (rows.some(row => (row.runner ?? "codex") === runner && pending(row) &&
      (row.sessionId === sessionId || (opts.worker && row.worker === opts.worker)))) {
    return { busy: true, reason: "已有 Worker 正在运行" };
  }
  if (runner !== "codex" || sessionId.length < 8 || /[\/\\]/u.test(sessionId)) return { busy: false };

  const root = codexSessionsRoot(opts.sessionsRoot);
  let latest: { file: string; mtime: number } | undefined;
  for (const file of rolloutFiles(root, sessionId)) {
    try {
      const mtime = fs.statSync(file).mtimeMs;
      if (!latest || mtime > latest.mtime) latest = { file, mtime };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (!latest) return { busy: false };
  const age = Date.now() - latest.mtime;
  if (age <= 15_000) return { busy: true, reason: "会话日志在最近 15 秒内有写入" };
  if (age > 600_000) return { busy: false };
  const fd = fs.openSync(latest.file, "r");
  try {
    for (const line of reverseRolloutLines(fd)) {
      let event;
      try { event = JSON.parse(line.toString("utf8")); } catch { continue; }
      const type = event?.type === "event_msg" ? event.payload?.type : event?.type;
      if (type === "turn_started" || type === "task_started") {
        return { busy: true, reason: "最近一轮任务仍在执行" };
      }
      if (["turn_completed", "turn_aborted", "task_complete"].includes(type)) break;
    }
  } finally { fs.closeSync(fd); }
  return { busy: false };
}

export function isCodexSessionBusy(dataDir: string, sessionId: string, opts: BusyOptions = {}): BusyState {
  return updateWorkers(dataDir, rows => sessionBusy(rows, sessionId, opts));
}

interface CodexSessionInfo {
  file: string;
  mtimeMs: number;
  ageMs: number;
  contextTokens?: number;
}

function codexSessionsRoot(override?: string): string {
  return override ?? (process.env.AGY_CODEX_SESSIONS_DIR?.trim() || path.join(os.homedir(), ".codex", "sessions"));
}

function findLatestRollout(sessionId: string, sessionsRoot?: string): { file: string; mtimeMs: number } | undefined {
  if (sessionId.length < 8 || /[\/\\]/u.test(sessionId)) return undefined;
  let latest: { file: string; mtimeMs: number } | undefined;
  for (const file of rolloutFiles(codexSessionsRoot(sessionsRoot), sessionId)) {
    try {
      const mtimeMs = fs.statSync(file).mtimeMs;
      if (!latest || mtimeMs > latest.mtimeMs) latest = { file, mtimeMs };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return latest;
}

export function inspectCodexSession(sessionId: string, sessionsRoot?: string): CodexSessionInfo | undefined {
  const latest = findLatestRollout(sessionId, sessionsRoot);
  if (!latest) return undefined;
  let contextTokens: number | undefined;
  const fd = fs.openSync(latest.file, "r");
  try {
    for (const line of reverseRolloutLines(fd)) {
      if (!line.includes('"token_count"')) continue;
      let event;
      try { event = JSON.parse(line.toString("utf8")); } catch { continue; }
      if (event?.type !== "event_msg" || event.payload?.type !== "token_count") continue;
      const last = event.payload.info?.last_token_usage?.input_tokens;
      const total = event.payload.info?.total_token_usage?.input_tokens;
      const value = typeof last === "number" && Number.isFinite(last) ? last
        : typeof total === "number" && Number.isFinite(total) ? total : undefined;
      if (value !== undefined) {
        contextTokens = value;
        break;
      }
    }
  } finally { fs.closeSync(fd); }
  return { ...latest, ageMs: Math.max(0, Date.now() - latest.mtimeMs), contextTokens };
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map(item => (item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string"
      ? (item as { text: string }).text : ""))
    .filter(Boolean)
    .join("\n")
    .trim();
}

function isBoilerplateUserMessage(text: string): boolean {
  return /^(?:<environment_context>|<permissions instructions>|<collaboration_mode>|<AGENTS\.md>|#\s*AGENTS\.md instructions)/i.test(text.trim());
}

export function distillCodexRollout(file: string, maxTurns = DISTILL_MAX_TURNS, maxChars = DISTILL_MAX_CHARS): string | undefined {
  const turns: Array<{ role: "user" | "assistant"; text: string }> = [];
  const touchedFiles = new Set<string>();
  const fd = fs.openSync(file, "r");
  try {
    for (const line of reverseRolloutLines(fd)) {
      if (turns.length >= maxTurns && touchedFiles.size >= 12) break;
      const raw = line.toString("utf8");
      if (!raw.trimStart().startsWith("{")) continue;
      let event;
      try { event = JSON.parse(raw); } catch { continue; }
      if (event?.type === "response_item" && event.payload?.type === "custom_tool_call" && event.payload.name === "apply_patch") {
        const input = typeof event.payload.input === "string" ? event.payload.input : "";
        for (const match of input.matchAll(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/gm)) {
          if (touchedFiles.size < 15) touchedFiles.add(match[1].trim());
        }
        continue;
      }
      if (turns.length >= maxTurns) continue;
      let role: "user" | "assistant" | undefined;
      let text = "";
      if (event?.type === "response_item" && event.payload?.type === "message" &&
          (event.payload.role === "user" || event.payload.role === "assistant")) {
        role = event.payload.role;
        text = extractMessageText(event.payload.content);
      } else if (event?.type === "event_msg" && (event.payload?.type === "user_message" || event.payload?.type === "agent_message")) {
        role = event.payload.type === "user_message" ? "user" : "assistant";
        text = typeof event.payload.message === "string" ? event.payload.message.trim() : "";
      }
      if (!role || !text || (role === "user" && isBoilerplateUserMessage(text))) continue;
      const limit = role === "user" ? 320 : 520;
      const compact = text.replace(/\s+/g, " ").trim();
      turns.push({ role, text: compact.length > limit ? `${compact.slice(0, limit)}…` : compact });
    }
  } finally { fs.closeSync(fd); }
  if (!turns.length && !touchedFiles.size) return undefined;
  const lines: string[] = [];
  if (touchedFiles.size) {
    lines.push(`- 涉及文件：${[...touchedFiles].slice(0, 12).join(", ")}`);
  }
  for (const turn of turns.reverse()) {
    lines.push(`- [${turn.role === "user" ? "用户" : "Codex"}] ${turn.text}`);
  }
  const joined = lines.join("\n");
  return joined.length > maxChars ? `${joined.slice(0, maxChars)}\n…(已截断)` : joined;
}

function resolveForkPlan(
  runner: AgentRunner, sessionId: string, strategy: CodexForkStrategy, sessionsRoot?: string,
): { mode: CodexForkMode; distilledContext?: string; reason?: string } {
  if (runner !== "codex" || strategy === "native") return { mode: "native" };
  const info = inspectCodexSession(sessionId, sessionsRoot);
  if (strategy === "distill") {
    const distilled = info ? distillCodexRollout(info.file) : undefined;
    if (distilled) {
      return { mode: "distill", distilledContext: distilled, reason: "已按 forkStrategy=distill 本地 0 Token 提炼原会话结论起新会话" };
    }
    return { mode: "native", reason: "未找到可提炼的原会话记录，已回退原生 fork" };
  }
  if (info && info.ageMs > WARM_CACHE_WINDOW_MS && (info.contextTokens ?? 0) >= DISTILL_TOKEN_THRESHOLD) {
    const distilled = distillCodexRollout(info.file);
    if (distilled) {
      const k = Math.round((info.contextTokens ?? 0) / 1000);
      const mins = Math.max(1, Math.round(info.ageMs / 60_000));
      return {
        mode: "distill",
        distilledContext: distilled,
        reason: `原会话上下文约 ${k}k tokens 且已冷却 ${mins} 分钟（冷缓存），已自动切换 distill 轻分叉起新会话省 Token`,
      };
    }
  }
  if (info && info.ageMs <= WARM_CACHE_WINDOW_MS) {
    return { mode: "native", reason: "原会话仍在 5 分钟热缓存期内，保持原生 fork 复用 Prompt Cache" };
  }
  return { mode: "native" };
}

function forkSummary(forkedFrom?: string, busyFallback?: "forked", forkReason?: string): string {
  if (!forkedFrom) return "";
  const base = busyFallback ? `因原会话「${forkedFrom}」正忙，已自动选择分叉。` : `分叉来源为「${forkedFrom}」。`;
  return forkReason ? `${base}${forkReason}。` : base;
}

function extractSessionId(stdout: string, stderr: string): string | undefined {
  for (const line of stdout.split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      const id = event?.thread_id ?? event?.session_id;
      if (validSessionId(id)) return id;
    } catch {
      // Older versions can emit plain text alongside JSON.
    }
  }
  return /^\s*session id:\s*([a-f0-9-]{36})\s*$/im.exec(stdout + "\n" + stderr)?.[1];
}

function jobFile(job: WorkerJob): string {
  return path.join(job.dataDir, ".runs", `.${job.record.runId}-job.json`);
}

function startDetached(job: WorkerJob, onComplete?: DelegateToCodexOptions["onComplete"]): void {
  const { record } = job;
  record.startedAt = new Date().toISOString();
  record.status = "running";
  const file = jobFile(job);
  fs.writeFileSync(file, JSON.stringify(job), { mode: 0o600 });
  try {
    const child = fork(fileURLToPath(new URL("./cli.mjs", import.meta.url)), ["__codex-worker", file], {
      detached: true, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    child.on("error", () => { /* Reconcile a dead PID on the next read. */ });
    if (!child.pid) throw new Error("无法启动后台 Worker。");
    record.pid = child.pid;
    if (onComplete) child.once("message", result => onComplete({ ...(result as DelegateToCodexResult), async: true }));
    child.channel?.unref();
    child.unref();
  } catch (error) {
    fs.rmSync(file, { force: true });
    throw error;
  }
}

export async function runDetachedWorker(file: string): Promise<DelegateToCodexResult | undefined> {
  const job: WorkerJob = JSON.parse(fs.readFileSync(file, "utf8"));
  // The parent can die between fork and commit. Only the committed owner may execute.
  const ownsRun = updateWorkers(job.dataDir, rows => rows.some(row =>
    row.runId === job.record.runId && row.status === "running" && row.pid === process.pid));
  if (!ownsRun) return;
  fs.rmSync(file, { force: true });
  job.record.pid = process.pid;
  const result = await runCodexWorker(job);
  notifyWorkerCompletion(result);
  return result;
}

function notifyWorkerCompletion(record: DelegateToCodexResult): void {
  if (process.platform !== "darwin" || process.env.AGY_NO_NOTIFY === "1") return;
  const worker = record.worker?.replace(/\s+/g, " ").slice(0, 80);
  const files = record.changedFileCount ?? record.changedFiles?.length ?? 0;
  const message = `${record.runner ?? "codex"}/${worker} · ${record.status} · ${Math.round(record.durationMs / 1000)}s · 改动 ${files} 个文件`;
  const script = "on run argv\ndisplay notification (item 1 of argv) with title (item 2 of argv) sound name \"Glass\"\nend run";
  try {
    const notification = spawn("osascript", ["-e", script, message, "agy-conductor"], { stdio: "ignore" });
    notification.on("error", () => {});
    notification.unref();
  } catch { /* Notifications are best effort. */ }
}

function drainLocked(rows: WorkerRunRecord[], queue: WorkerJob[], workspace: string): void {
  if (rows.some(row => row.status === "running" && path.resolve(row.workspace) === workspace)) return;
  for (;;) {
    const index = queue.findIndex(job => path.resolve(job.record.workspace) === workspace);
    if (index < 0) return;
    const [job] = queue.splice(index, 1);
    const row = rows.find(row => row.runId === job.record.runId)!;
    try {
      startDetached({ ...job, record: row });
      return;
    } catch (error) {
      Object.assign(row, { status: "failed", summary: String(error), finishedAt: new Date().toISOString() });
    }
  }
}

function drainWorkspaceQueue(dataDir: string, workspace: string): void {
  updateWorkers(dataDir, (rows, queue) => drainLocked(rows, queue, path.resolve(workspace)));
}

export async function runCodexWorker(job: WorkerJob): Promise<DelegateToCodexResult> {
  try { return await executeCodexWorker(job); }
  catch (error) {
    const { record } = job;
    const summary = String(error);
    const durationMs = Date.now() - Date.parse(record.startedAt);
    const failed = { ...record, status: "failed" as const, summary, durationMs, finishedAt: new Date().toISOString() };
    saveWorker(job.dataDir, failed);
    return { ...failed, ok: false, reviewRequired: false, exitCode: null };
  } finally {
    drainWorkspaceQueue(job.dataDir, job.record.workspace);
  }
}

async function executeCodexWorker(job: WorkerJob): Promise<DelegateToCodexResult> {
  const { dataDir, record, codexBin, args, lastMsgPath, prompt, timeoutMs } = job;
  const { runner = "codex", runId, worker, logPath, workspace, sandbox, contextMode, pid } = record;
  const name = runnerNames[runner];
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  let spawnError: string | undefined;
  const beforeQuota = runner === "codex" ? readLatestCodexQuota() : undefined;
  const quotaStart = Date.now();
  const child = spawn(codexBin, args, {
    cwd: workspace,
    env: getAugmentedEnv(),
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  child.stdin.on("error", () => { /* The child can exit before reading its prompt. */ });
  child.on("error", error => { spawnError = error.message; });
  let killTimer: NodeJS.Timeout | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGTERM");
    killTimer = setTimeout(() => child.kill("SIGKILL"), 5000);
  }, timeoutMs);
  const closed = new Promise<number | null>(resolve => child.once("close", resolve));
  child.stdin.end(prompt, "utf8");
  const exitCode = await closed;
  clearTimeout(timer);
  clearTimeout(killTimer);

  let lastMessage = "";
  let sessionId = record.sessionId;
  let usage: TokenUsage | undefined;
  let quota: CodexQuotaDelta | undefined;
  let resultError = false;
  if (runner === "claude") {
    try {
      const response = JSON.parse(stdout);
      if (validSessionId(response?.session_id)) sessionId = response.session_id;
      usage = parseClaudeTokenUsage(response?.usage);
      lastMessage = typeof response?.result === "string" ? response.result : "";
      resultError = response?.is_error === true || typeof response?.result !== "string";
    } catch {
      resultError = true;
    }
    if (resultError && !lastMessage) lastMessage = stderr.trim() || "Claude 未返回有效的 JSON 结果，请查看完整日志。";
  } else {
    try { lastMessage = fs.readFileSync(lastMsgPath, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") stderr += "\n" + String(error);
    } finally { fs.rmSync(lastMsgPath, { force: true }); }
    sessionId = extractSessionId(stdout, stderr) ?? sessionId;
    usage = parseCodexTokenUsage(stdout, stderr);
    quota = computeQuotaDelta(beforeQuota, readLatestCodexQuota(undefined, sessionId, quotaStart));
  }
  const ok = !timedOut && exitCode === 0 && !resultError;
  const status = timedOut ? "timed_out" : ok ? "review_pending" : "failed";
  const gitInfo = sandbox !== "read-only" ? collectGitDiffSummary(workspace) : { changedFiles: [], diffStat: "" };
  const durationMs = Date.now() - Date.parse(record.startedAt);
  const output = extractCompactSummary(lastMessage, runner === "codex" ? stdout : "", stderr, timedOut ? 800 : 2000, runner);
  const summary = forkSummary(record.forkedFrom, job.busyFallback) + (timedOut ? `${name} 执行超时（>${timeoutMs / 1000}s），已终止。部分输出：\n${output}`
    : spawnError ? `启动 ${name} CLI 失败：${spawnError}` : output);
  const logContent = [
    `=== agy-conductor ${name} Delegation (${runId}) ===`,
    `Time: ${record.startedAt}`,
    `Sandbox: ${sandbox}`,
    `ContextMode: ${contextMode}`,
    `Board: ${record.boardId ?? "none"}`,
    `ExitCode: ${exitCode}${timedOut ? " (TIMED OUT)" : ""}`,
    "", "--- TASK ---", prompt.split("\n\n# 本次委派任务\n\n").at(-1)!.split("\n\n# 输出要求")[0],
    "", "--- LAST MESSAGE ---", lastMessage || "(empty)",
    "", "--- STDOUT ---", stdout, "", "--- STDERR ---", stderr, spawnError ?? "",
  ].join("\n");
  fs.writeFileSync(logPath, logContent, { mode: 0o600 });
  const metrics = {
    quota, usage,
    rawLogBytes: Buffer.byteLength(logContent, "utf8"),
    summaryBytes: Buffer.byteLength(summary, "utf8"),
  };
  const finishedAt = new Date().toISOString();
  recordTokenStat(dataDir, {
    runner, runId, worker, boardId: record.boardId, conversationId: job.workflow?.conversationId,
    workspace, sandbox, contextMode, effort: record.effort, ok, durationMs, recordedAt: finishedAt, ...metrics,
  });
  saveWorker(dataDir, {
    ...record, status, exitCode, sessionId, summary, ...gitInfo, ...metrics, durationMs, finishedAt,
  });

  if (record.boardId && job.workflow) {
    const storage = new BoardStorage(dataDir);
    if (storage.getBoard(record.boardId)) {
      // Serialize completion entries across detached workers.
      updateWorkers(dataDir, () => storage.logWorkflowEvent({
        ...job.workflow,
        boardId: record.boardId,
        flow: `${name} 委派：${record.taskPreview}`,
        result: `${ok ? "⏳ 待审核" : "⚠️ 失败"} (${Math.round(durationMs / 1000)}s, contextMode: ${contextMode}) ${runId} ${safeCommand(summary.split("\n")[0])?.slice(0, 180) ?? ""}`,
        source: name,
      }));
    }
  }
  return {
    ok, reviewRequired: ok, runner, codexBin, workspace, sandbox, contextMode, durationMs,
    exitCode, summary, ...gitInfo, ...metrics, logPath, runId, worker, status, sessionId, pid,
    forkedFrom: record.forkedFrom, busyFallback: job.busyFallback,
  };
}

function buildRunnerArgs(record: WorkerRunRecord, model: string | undefined, lastMsgPath: string): string[] {
  const { sandbox, workspace, useWorktree, forkedFrom, forkMode, effort, ephemeral } = record;
  const nativeFork = Boolean(forkedFrom) && forkMode !== "distill";
  const sessionId = nativeFork ? forkedFrom : record.sessionId;
  if (record.runner === "claude") {
    const modes = { "read-only": "plan", "workspace-write": "acceptEdits", "danger-full-access": "bypassPermissions" };
    const args = ["-p", "--output-format", "json", "--permission-mode", modes[sandbox]];
    if (model) args.push("--model", model);
    if (effort) args.push("--effort", effort);
    if (sessionId) args.push("--resume", sessionId);
    if (nativeFork) args.push("--fork-session");
    return args;
  }
  const args = sessionId ? ["exec", nativeFork ? "fork" : "resume"] : ["exec", "-C", workspace, "-s", sandbox];
  args.push("--skip-git-repo-check", "--json", "-o", lastMsgPath);
  if (ephemeral && (!sessionId || nativeFork)) args.push("--ephemeral");
  if (sessionId) args.push("-c", `sandbox_mode=${sandbox}`);
  if (useWorktree && (!sessionId || nativeFork)) args.push("--worktree");
  if (model) args.push("-m", model);
  if (effort) args.push("-c", `model_reasoning_effort=${effort}`);
  if (sessionId) args.push(sessionId);
  args.push("-");
  return args;
}

export async function delegateToCodex(
  dataDir: string,
  board: Board | null,
  opts: DelegateToCodexOptions,
): Promise<DelegateToCodexResult> {
  const start = Date.now();
  const runner = opts.runner ?? "codex";
  const name = runnerNames[runner];
  const workspace = path.resolve(opts.workspace?.trim() || board?.workspaces?.[0] ||
    board?.projects?.find(project => project.localPath)?.localPath || process.cwd());
  const needsTarget = opts.resume || opts.fork;
  const history = needsTarget && opts.sessionId === undefined && !(opts.resume && opts.fork)
    ? readRecords<WorkerRunRecord>(path.join(dataDir, ".workers.json"))
        .filter(row => (row.runner ?? "codex") === runner && validSessionId(row.sessionId))
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt)) : [];
  const previous = history.find(row => opts.worker?.trim() && row.worker === opts.worker.trim())
    ?? history.find(row => row.workspace === workspace);
  const sessionId = opts.sessionId ?? previous?.sessionId;
  const sandbox = opts.sandbox ?? previous?.sandbox ?? "workspace-write";
  const contextMode = opts.contextMode ?? (sandbox === "read-only" ? "blind" : "standard");
  if (!["blind", "standard", "full"].includes(contextMode)) throw new Error("无效的 contextMode");
  const useWorktree = opts.useWorktree ?? previous?.useWorktree ?? false;
  const base = { runner, workspace, sandbox, contextMode, reviewRequired: false };
  const failure = (summary: string): DelegateToCodexResult => ({
    ...base, ok: false, status: "failed", durationMs: Date.now() - start, exitCode: null, summary,
  });
  if (opts.fork && opts.resume) return failure("fork 和 resume 不能同时启用。");
  if ((needsTarget || opts.sessionId !== undefined) && !validSessionId(sessionId)) {
    return failure(`未找到有效的 ${name} sessionId，请先启动会话或显式提供 sessionId。`);
  }
  if (runner === "claude" && useWorktree) return failure("Claude 派单请通过 workspace 指定已创建的独立工作树。");
  const codexBin = runner === "claude" ? findClaudeBinary() : findCodexBinary();
  if (!codexBin) return failure(`未找到 ${runner} CLI，请安装 ${name} CLI 或设置 ${runner.toUpperCase()}_CLI_PATH。`);

  const worker = opts.worker?.trim() || previous?.worker || path.basename(workspace) || "default";
  const oneOffReadOnly = runner === "codex" && sandbox === "read-only" && !opts.worker?.trim() && !opts.resume;
  const ephemeral = opts.ephemeral ?? oneOffReadOnly;
  const effectiveEffort = opts.effort ?? (oneOffReadOnly ? "low" : undefined);
  const forkStrategy: CodexForkStrategy = opts.forkStrategy ?? "auto";
  dataDir = path.resolve(dataDir);
  const runId = `${runner}-${randomUUID()}`;
  const runsDir = path.join(dataDir, ".runs");
  const logPath = path.join(runsDir, `${runId}.log`);
  const lastMsgPath = path.join(runsDir, `.${runId}-last.txt`);
  const record: WorkerRunRecord = {
    runner, runId, worker, boardId: board?.id, workspace, sandbox, contextMode,
    conversationKey: opts.workflow?.conversationId && tokenStatIdentifier(opts.workflow.conversationId),
    effort: effectiveEffort, ephemeral: runner === "codex" ? ephemeral : undefined, useWorktree, status: "running", startedAt: new Date(start).toISOString(),
    taskPreview: safeCommand(opts.task.split("\n")[0])?.slice(0, 80) || `${name} 任务`,
    logPath, pid: process.pid,
  };
  const asyncMode = opts.mode !== "sync";
  let job: WorkerJob | undefined;
  let queuePosition = 0;
  try {
    const result = updateWorkers(dataDir, (rows, queue): DelegateToCodexResult | undefined => {
      const busy = sessionId && !opts.fork
        ? sessionBusy(rows, sessionId, { worker: opts.worker?.trim() || previous?.worker }, runner) : undefined;
      if (busy?.busy && opts.onBusy !== "fork") {
        return failure(`目标会话正忙（${busy.reason}）。请等待完成，或改用 fork: true / onBusy: "fork"；并行写代码时请使用独立工作树。`);
      }
      const busyFallback = busy?.busy ? "forked" : undefined;
      let distilledContext: string | undefined;
      if ((opts.fork || busyFallback) && sessionId) {
        const plan = resolveForkPlan(runner, sessionId, forkStrategy);
        record.forkedFrom = sessionId;
        record.forkMode = plan.mode;
        record.forkReason = plan.reason;
        distilledContext = plan.distilledContext;
      } else {
        record.sessionId = sessionId;
        record.resumedFrom = previous?.runId ?? sessionId;
      }
      const { forkedFrom, forkMode, forkReason } = record;
      const incremental = Boolean((record.sessionId && !forkedFrom) || (forkedFrom && forkMode !== "distill"));
      const prompt = opts.dryRun ? "" : buildCodexPrompt(dataDir, workspace, board, opts.task, contextMode, sandbox, {
        incremental,
        distilledContext,
        distilledFrom: forkedFrom,
      });
      const args = buildRunnerArgs(record, opts.model?.trim(), lastMsgPath);
      if (opts.dryRun) {
        const costHint = formatCostGateHint(summarizeTokenStats(dataDir, { runner, includeLatestQuota: false }), name);
        return {
          ...base, ok: true, codexBin, worker, sessionId: record.sessionId, forkedFrom, forkMode, forkReason,
          ephemeral: record.ephemeral, busyFallback,
          durationMs: Date.now() - start, exitCode: 0,
          summary: forkSummary(forkedFrom, busyFallback, forkReason) + `[DryRun] 将在 ${workspace} 执行 ${name}（sandbox: ${sandbox}，contextMode: ${contextMode}）。\n${costHint}`,
          dryRunCommand: `"${codexBin}" ${args.map(arg => /\s/.test(arg) ? JSON.stringify(arg) : arg).join(" ")}`,
        };
      }
      fs.mkdirSync(runsDir, { recursive: true, mode: 0o700 });
      job = {
        dataDir, record, codexBin, args, lastMsgPath, busyFallback, prompt,
        timeoutMs: Math.max(30, Math.min(900, opts.timeoutSec ?? 300)) * 1000,
        workflow: opts.workflow,
      };
      if (asyncMode && opts.serial !== false) {
        // Give an older waiter priority even if its predecessor died or just finished.
        drainLocked(rows, queue, workspace);
        if (rows.some(row => row.status === "running" && path.resolve(row.workspace) === workspace)) {
          record.status = "queued";
          delete record.pid;
          queue.push(job);
          queuePosition = queue.filter(entry => path.resolve(entry.record.workspace) === workspace).length;
        }
      }
      if (asyncMode && record.status === "running") startDetached(job, opts.onComplete);
      rows.unshift(record);
    });
    if (result) return result;
    if (!job) throw new Error("Worker 未登记。");
    if (!asyncMode) {
      const completed = await runCodexWorker(job);
      notifyWorkerCompletion(completed);
      opts.onComplete?.(completed);
      return completed;
    }
    const { forkedFrom, forkMode, forkReason, pid, status } = record;
    if (status === "queued" && opts.onComplete) {
      // A different process will launch this worker, so its IPC channel belongs to that process.
      const notify = opts.onComplete;
      const timer = setInterval(() => {
        const row = getWorkerRun(dataDir, { runId });
        if (row && pending(row)) return;
        clearInterval(timer);
        if (row) notify({ ...row, codexBin, async: true, ok: row.status === "review_pending",
          reviewRequired: row.status === "review_pending", durationMs: row.durationMs ?? 0,
          exitCode: row.exitCode ?? null, summary: row.summary ?? "", busyFallback: job?.busyFallback });
      }, 500).unref();
    }
    return {
      ...base, ok: true, codexBin, runId, worker, status, sessionId: record.sessionId, forkedFrom, forkMode, forkReason,
      ephemeral: record.ephemeral, pid, async: true, queuePosition, durationMs: Date.now() - start, exitCode: null, logPath,
      summary: forkSummary(forkedFrom, job.busyFallback, forkReason) + (status === "queued"
        ? `已加入串行队列（排第 ${queuePosition} 位，前序完成后自动接力）。`
        : "已后台启动（不阻塞对话）。"),
    };
  } catch (error) {
    return failure(String(error));
  }
}
