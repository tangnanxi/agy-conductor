import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, fork, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { BoardStorage, extractBoardContext, type Board } from "./storage.js";
import { listVerifiedFlows, safeCommand } from "./verified-flows.js";
import {
  computeQuotaDelta, parseCodexTokenUsage, readLatestCodexQuota, recordTokenStat, tokenStatIdentifier,
  reverseRolloutLines, rolloutFiles, type CodexQuotaDelta, type TokenUsage,
} from "./token-stats.js";

export type CodexContextMode = "blind" | "standard" | "full";

export type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export type CodexEffort = "low" | "medium" | "high";
export type CodexRunMode = "sync" | "async";
export type CodexOnBusy = "block" | "fork";
export type WorkerRunStatus = "running" | "review_pending" | "failed" | "timed_out";

export interface WorkerRunRecord {
  runId: string;
  worker: string;
  sessionId?: string;
  boardId?: string;
  conversationKey?: string;
  workspace: string;
  sandbox: CodexSandboxMode;
  contextMode: CodexContextMode;
  effort?: CodexEffort;
  useWorktree: boolean;
  status: WorkerRunStatus;
  pid?: number;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  usage?: TokenUsage;
  quota?: CodexQuotaDelta;
  rawLogBytes?: number;
  summaryBytes?: number;
  taskPreview: string;
  summary?: string;
  changedFiles?: string[];
  diffStat?: string;
  logPath: string;
  resumedFrom?: string;
  forkedFrom?: string;
}

export interface DelegateToCodexOptions {
  task: string;
  workspace?: string;
  sandbox?: CodexSandboxMode;
  contextMode?: CodexContextMode;
  model?: string;
  useWorktree?: boolean;
  timeoutSec?: number;
  dryRun?: boolean;
  mode?: CodexRunMode;
  worker?: string;
  resume?: boolean;
  fork?: boolean;
  onBusy?: CodexOnBusy;
  sessionId?: string;
  effort?: CodexEffort;
  onComplete?: (result: DelegateToCodexResult) => void;
  workflow?: { conversationId?: string; conversationTitle?: string };

}

export interface DelegateToCodexResult {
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
  logPath?: string;
  dryRunCommand?: string;
  runId?: string;
  worker?: string;
  status?: WorkerRunStatus;
  sessionId?: string;
  pid?: number;
  async?: boolean;
  forkedFrom?: string;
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

export function findCodexBinary(): string | null {
  // 1. Explicit env override
  const envBin = process.env.CODEX_CLI_PATH?.trim();
  if (envBin && fs.existsSync(envBin)) {
    return envBin;
  }

  // 2. PATH lookup
  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    const out = execFileSync(cmd, ["codex"], {
      env: getAugmentedEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    }).trim();
    const first = out.split(/\r?\n/)[0]?.trim();
    if (first && fs.existsSync(first)) return first;
  } catch {
    // not in PATH
  }

  // 3. macOS ChatGPT Desktop bundled Codex CLI
  const macBundled = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
  if (fs.existsSync(macBundled)) {
    return macBundled;
  }

  return null;
}

function updateWorkers<T>(dataDir: string, update: (rows: WorkerRunRecord[]) => T): T {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, ".workers.json");
  const lock = file + ".lock";
  const deadline = Date.now() + 2000;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 30_000) fs.rmdirSync(lock);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (Date.now() >= deadline) throw new Error("Worker 记录繁忙，请重试");
      Atomics.wait(pause, 0, 0, 20);
    }
  }
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    let raw = "[]";
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const rows: WorkerRunRecord[] = JSON.parse(raw);
    const before = JSON.stringify(rows);
    for (const row of rows) {
      if (row.status !== "running" || !row.pid) continue;
      try {
        process.kill(row.pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
        Object.assign(row, {
          status: "failed",
          summary: "后台进程已退出，未留下完成记录",
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - Date.parse(row.startedAt),
        });
      }
    }
    const result = update(rows);
    if (before !== JSON.stringify(rows)) {
      fs.writeFileSync(temp, JSON.stringify(rows.slice(0, 40), null, 2), { mode: 0o600 });
      fs.renameSync(temp, file);
    }
    return result;
  } finally {
    fs.rmSync(temp, { force: true });
    fs.rmdirSync(lock);
  }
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
  return updateWorkers(dataDir, rows => rows
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .filter(row => (!workspace || row.workspace === workspace) &&
      (!filters.boardId || row.boardId === filters.boardId) &&
      (!filters.status || row.status === filters.status))
    .slice(0, filters.limit ?? 40));
}

export function getWorkerRun(dataDir: string, filters: { runId?: string; worker?: string }): WorkerRunRecord | undefined {
  if (!filters.runId && !filters.worker) return undefined;
  return listWorkerRuns(dataDir).find(row =>
    (!filters.runId || row.runId === filters.runId) && (!filters.worker || row.worker === filters.worker));
}

function buildCodexPrompt(
  dataDir: string, workspace: string, board: Board | null, task: string,
  contextMode: CodexContextMode, sandbox: CodexSandboxMode,
): string {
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

function collectGitDiffSummary(workspace: string): { changedFiles: string[]; diffStat: string } {
  try {
    const statusOut = execFileSync("git", ["-C", workspace, "status", "--short"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    }).trim();
    const changedFiles = statusOut
      ? statusOut
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(0, 30)
      : [];
    const diffStat = execFileSync("git", ["-C", workspace, "diff", "--stat"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    }).trim();
    return { changedFiles, diffStat };
  } catch {
    return { changedFiles: [], diffStat: "" };
  }
}

function extractCompactSummary(lastMessage: string, rawStdout: string, rawStderr: string, maxChars = 2000): string {
  const primary = lastMessage.trim();
  if (primary) {
    return primary.length > maxChars ? `${primary.slice(0, maxChars)}\n…(已截断，完整内容见日志)` : primary;
  }
  const fallback = (rawStdout.trim() || rawStderr.trim() || "Codex 未输出摘要").slice(-maxChars);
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

function sessionBusy(rows: WorkerRunRecord[], sessionId: string, opts: BusyOptions): BusyState {
  if (rows.some(row => row.status === "running" &&
      (row.sessionId === sessionId || (opts.worker && row.worker === opts.worker)))) {
    return { busy: true, reason: "已有 Worker 正在运行" };
  }
  if (sessionId.length < 8 || /[\/\\]/u.test(sessionId)) return { busy: false };

  const root = opts.sessionsRoot ?? path.join(os.homedir(), ".codex", "sessions");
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

function forkSummary(forkedFrom?: string, busyFallback?: "forked"): string {
  if (!forkedFrom) return "";
  return busyFallback ? `因原会话「${forkedFrom}」正忙，已自动选择分叉。` : `分叉来源为「${forkedFrom}」。`;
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

export async function runCodexWorker(job: WorkerJob): Promise<DelegateToCodexResult> {
  const { dataDir, record, codexBin, args, lastMsgPath, prompt, timeoutMs } = job;
  const { runId, worker, logPath, workspace, sandbox, contextMode, pid } = record;
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  let spawnError: string | undefined;
  const beforeQuota = readLatestCodexQuota();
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
  try { lastMessage = fs.readFileSync(lastMsgPath, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") stderr += "\n" + String(error);
  } finally {
    fs.rmSync(lastMsgPath, { force: true });
  }

  const sessionId = extractSessionId(stdout, stderr) ?? record.sessionId;
  const afterQuota = readLatestCodexQuota(undefined, sessionId, quotaStart);
  const ok = !timedOut && exitCode === 0;
  const status = timedOut ? "timed_out" : ok ? "review_pending" : "failed";
  const gitInfo = sandbox !== "read-only" ? collectGitDiffSummary(workspace) : { changedFiles: [], diffStat: "" };
  const durationMs = Date.now() - Date.parse(record.startedAt);
  const output = extractCompactSummary(lastMessage, stdout, stderr, timedOut ? 800 : 2000);
  const summary = forkSummary(record.forkedFrom, job.busyFallback) + (timedOut ? `Codex 执行超时（>${timeoutMs / 1000}s），已终止。部分输出：\n${output}`
    : spawnError ? `启动 Codex CLI 失败：${spawnError}` : output);
  const logContent = [
    `=== agy-conductor Codex Delegation (${runId}) ===`,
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
    quota: computeQuotaDelta(beforeQuota, afterQuota),
    usage: parseCodexTokenUsage(stdout, stderr),
    rawLogBytes: Buffer.byteLength(logContent, "utf8"),
    summaryBytes: Buffer.byteLength(summary, "utf8"),
  };
  const finishedAt = new Date().toISOString();
  recordTokenStat(dataDir, {
    runId, worker, boardId: record.boardId, conversationId: job.workflow?.conversationId,
    workspace, sandbox, contextMode, effort: record.effort, ok, durationMs, recordedAt: finishedAt, ...metrics,
  });
  saveWorker(dataDir, {
    ...record, status, sessionId, summary, ...gitInfo, ...metrics, durationMs, finishedAt,
  });

  if (record.boardId && job.workflow) {
    const storage = new BoardStorage(dataDir);
    if (storage.getBoard(record.boardId)) {
      // Serialize completion entries across detached workers.
      updateWorkers(dataDir, () => storage.logWorkflowEvent({
        ...job.workflow,
        boardId: record.boardId,
        flow: `Codex 委派：${record.taskPreview}`,
        result: `${ok ? "⏳ 待审核" : "⚠️ 失败"} (${Math.round(durationMs / 1000)}s, contextMode: ${contextMode}) ${runId} ${safeCommand(summary.split("\n")[0])?.slice(0, 180) ?? ""}`,
        source: "Codex",
      }));
    }
  }
  return {
    ok, reviewRequired: ok, codexBin, workspace, sandbox, contextMode, durationMs,
    exitCode, summary, ...gitInfo, ...metrics, logPath, runId, worker, status, sessionId, pid,
    forkedFrom: record.forkedFrom, busyFallback: job.busyFallback,
  };
}

export async function delegateToCodex(
  dataDir: string,
  board: Board | null,
  opts: DelegateToCodexOptions,
): Promise<DelegateToCodexResult> {
  const start = Date.now();
  const workspace = path.resolve(opts.workspace?.trim() || board?.workspaces?.[0] ||
    board?.projects?.find(project => project.localPath)?.localPath || process.cwd());
  const needsTarget = opts.resume || opts.fork;
  const history = needsTarget && opts.sessionId === undefined && !(opts.resume && opts.fork)
    ? listWorkerRuns(dataDir).filter(row => validSessionId(row.sessionId)) : [];
  const previous = history.find(row => opts.worker?.trim() && row.worker === opts.worker.trim())
    ?? history.find(row => row.workspace === workspace);
  const sessionId = opts.sessionId ?? previous?.sessionId;
  const sandbox = opts.sandbox ?? previous?.sandbox ?? "workspace-write";
  const contextMode = opts.contextMode ?? (sandbox === "read-only" ? "blind" : "standard");
  if (!["blind", "standard", "full"].includes(contextMode)) throw new Error("无效的 contextMode");
  const useWorktree = opts.useWorktree ?? previous?.useWorktree ?? false;
  const base = { workspace, sandbox, contextMode, reviewRequired: false };
  const failure = (summary: string): DelegateToCodexResult => ({
    ...base, ok: false, status: "failed", durationMs: Date.now() - start, exitCode: null, summary,
  });
  if (opts.fork && opts.resume) return failure("fork 和 resume 不能同时启用。");
  if ((needsTarget || opts.sessionId !== undefined) && !validSessionId(sessionId)) {
    return failure("未找到有效的 Codex sessionId，请先启动会话或显式提供 sessionId。");
  }
  const codexBin = findCodexBinary();
  if (!codexBin) return failure("未找到 codex CLI，请安装 Codex CLI 或设置 CODEX_CLI_PATH。");

  const worker = opts.worker?.trim() || previous?.worker || path.basename(workspace) || "default";
  dataDir = path.resolve(dataDir);
  const runId = `codex-${randomUUID()}`;
  const runsDir = path.join(dataDir, ".runs");
  const logPath = path.join(runsDir, `${runId}.log`);
  const lastMsgPath = path.join(runsDir, `.${runId}-last.txt`);
  const record: WorkerRunRecord = {
    runId, worker, boardId: board?.id, workspace, sandbox, contextMode,
    conversationKey: opts.workflow?.conversationId && tokenStatIdentifier(opts.workflow.conversationId),
    effort: opts.effort, useWorktree, status: "running", startedAt: new Date(start).toISOString(),
    taskPreview: safeCommand(opts.task.split("\n")[0])?.slice(0, 80) || "Codex 任务",
    logPath, pid: process.pid,
  };
  // Decide and reserve under the same lock so simultaneous resumes cannot both pass.
  const decision = updateWorkers(dataDir, rows => {
    const busy = opts.resume && sessionId ? sessionBusy(rows, sessionId, { worker: opts.worker?.trim() || previous?.worker }) : undefined;
    if (busy?.busy && opts.onBusy !== "fork") return { blocked: busy.reason };
    const busyFallback = busy?.busy ? "forked" as const : undefined;
    if (opts.fork || busyFallback) record.forkedFrom = sessionId;
    else {
      record.sessionId = sessionId;
      record.resumedFrom = previous?.runId ?? sessionId;
    }
    if (!opts.dryRun) rows.unshift(record);
    return { busyFallback };
  });
  if (decision.blocked) {
    return failure(`目标会话正忙（${decision.blocked}）。请等待完成，或改用 fork: true / onBusy: "fork"；并行写代码时配合 useWorktree: true。`);
  }
  const { forkedFrom } = record;
  const { busyFallback } = decision;
  const args = sessionId ? ["exec", forkedFrom ? "fork" : "resume"] : ["exec", "-C", workspace, "-s", sandbox];
  args.push("--skip-git-repo-check", "--json", "-o", lastMsgPath);
  if (sessionId) args.push("-c", `sandbox_mode=${sandbox}`);
  if (useWorktree && (!sessionId || forkedFrom)) args.push("--worktree");
  if (opts.model?.trim()) args.push("-m", opts.model.trim());
  if (opts.effort) args.push("-c", `model_reasoning_effort=${opts.effort}`);
  if (sessionId) args.push(sessionId);
  args.push("-");

  if (opts.dryRun) {
    return {
      ...base, ok: true, codexBin, worker, sessionId: record.sessionId, forkedFrom, busyFallback,
      durationMs: Date.now() - start, exitCode: 0,
      summary: forkSummary(forkedFrom, busyFallback) + `[DryRun] 将在 ${workspace} 执行 Codex（sandbox: ${sandbox}，contextMode: ${contextMode}）。`,
      dryRunCommand: `"${codexBin}" ${args.map(arg => /\s/.test(arg) ? JSON.stringify(arg) : arg).join(" ")}`,
    };
  }

  try {
    fs.mkdirSync(runsDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(lastMsgPath, "", { mode: 0o600 });
    const job: WorkerJob = {
      dataDir, record, codexBin, args, lastMsgPath, busyFallback,
      prompt: buildCodexPrompt(dataDir, workspace, board, opts.task, contextMode, sandbox),
      timeoutMs: Math.max(30, Math.min(900, opts.timeoutSec ?? 300)) * 1000,
      workflow: opts.workflow,
    };
    if (opts.mode !== "async") {
      const result = await runCodexWorker(job);
      opts.onComplete?.(result);
      return result;
    }

    const log = fs.openSync(logPath, "wx", 0o600);
    let child;
    try {
      child = fork(fileURLToPath(new URL("./cli.mjs", import.meta.url)), ["__codex-worker"], {
        detached: true,
        execArgv: [],
        stdio: ["ignore", "ignore", log, "ipc"],
      });
    } finally {
      fs.closeSync(log);
    }
    child.on("error", () => { /* A dead worker is reconciled on the next read. */ });
    if (!child.pid) throw new Error("无法启动后台 Worker。");
    record.pid = child.pid;
    try {
      saveWorker(dataDir, record);
      if (opts.onComplete) {
        child.once("message", result => opts.onComplete?.({ ...(result as DelegateToCodexResult), async: true }));
      }
      await new Promise<void>((resolve, reject) => {
        child.send(job, error => error ? reject(error) : resolve());
      });
    } catch (error) {
      child.kill();
      throw error;
    }
    child.channel?.unref();
    child.unref();
    return {
      ...base, ok: true, codexBin, runId, worker, status: "running", sessionId: record.sessionId, forkedFrom, busyFallback, pid: record.pid,
      async: true, durationMs: Date.now() - start, exitCode: null, logPath,
      summary: forkSummary(forkedFrom, busyFallback) + `已启动后台 Worker「${worker}」，runId: ${runId}。`,
    };
  } catch (error) {
    const summary = forkSummary(forkedFrom, busyFallback) + String(error);
    saveWorker(dataDir, { ...record, status: "failed", summary, finishedAt: new Date().toISOString() });
    fs.rmSync(lastMsgPath, { force: true });
    return { ...failure(summary), forkedFrom, busyFallback };
  }
}
