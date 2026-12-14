import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { atomicJson } from "../plugin/hooks/flow-core.mjs";
import { workspaceKey } from "./verified-flows.js";
import type { AgentRunner, CodexContextMode, CodexEffort, CodexSandboxMode } from "./codex-delegate.js";
import { withRecordLock } from "./record-lock.js";
import { remainingQuotaPercent } from "./token-format.js";

export { formatBytes, formatTokenCount } from "./token-format.js";
export type { AgentRunner } from "./codex-delegate.js";

export interface TokenUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  totalTokens: number;
  source: "json_usage" | "log_total";
}

export interface CodexQuotaWindow {
  usedPercent: number;
  windowMinutes: number;
  resetsAt?: number;
}

export interface CodexQuotaDelta {
  beforeUsedPercent?: number;
  afterUsedPercent: number;
  deltaPercent?: number;
  windowMinutes: number;
  resetsAt?: number;
}

export interface TokenStatRecord {
  runner?: AgentRunner;
  runId: string;
  worker: string;
  boardId?: string;
  conversationId?: string;
  workspace: string;
  sandbox: CodexSandboxMode;
  contextMode: CodexContextMode;
  effort?: CodexEffort;
  ok: boolean;
  durationMs: number;
  recordedAt: string;
  usage?: TokenUsage;
  quota?: CodexQuotaDelta;
  rawLogBytes: number;
  summaryBytes: number;
}

// Rollouts can be large. Read blocks backwards and join only lines spanning blocks.
export function* reverseRolloutLines(fd: number): Generator<Buffer> {
  let position = fs.fstatSync(fd).size;
  const fragments: Buffer[] = [];
  while (position > 0) {
    const block = Buffer.allocUnsafe(Math.min(position, 64 * 1024));
    position -= block.length;
    if (fs.readSync(fd, block, 0, block.length, position) !== block.length) return;
    let end = block.length;
    for (let i = block.lastIndexOf(10); i >= 0; i = i > 0 ? block.lastIndexOf(10, i - 1) : -1) {
      const segment = block.subarray(i + 1, end);
      yield fragments.length ? Buffer.concat([segment, ...fragments.reverse()]) : segment;
      fragments.length = 0;
      end = i;
    }
    if (end) fragments.push(block.subarray(0, end));
  }
  if (fragments.length) yield Buffer.concat(fragments.reverse());
}

function latestQuotaInFile(file: string, since?: number): CodexQuotaWindow | undefined {
  const fd = fs.openSync(file, "r");
  try {
    for (const line of reverseRolloutLines(fd)) {
      if (!line.includes('"rate_limits"')) continue;
      let event;
      try { event = JSON.parse(line.toString("utf8")); } catch { continue; }
      if (event?.type !== "event_msg" || event.payload?.type !== "token_count") continue;
      if (since !== undefined && Date.parse(event.timestamp) < since) continue;
      const limits = event.payload.rate_limits;
      for (const window of [limits?.primary, limits?.secondary]) {
        if (!window) continue;
        const { used_percent, window_minutes, resets_at } = window;
        if (!Number.isFinite(used_percent) || used_percent < 0 || used_percent > 100 ||
            !Number.isFinite(window_minutes) || window_minutes <= 0) continue;
        if (resets_at != null && !Number.isFinite(resets_at)) continue;
        return { usedPercent: used_percent, windowMinutes: window_minutes,
          ...(resets_at != null && { resetsAt: resets_at }) };
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

export function* rolloutFiles(sessionsRoot: string, sessionId?: string): Generator<string> {
  const dirs = [sessionsRoot];
  while (dirs.length) {
    const dir = dirs.pop()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) dirs.push(file);
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      if (!sessionId || entry.name.includes(sessionId)) yield file;
    }
  }
}

export function readLatestCodexQuota(
  sessionsRoot = path.join(os.homedir(), ".codex", "sessions"), sessionId?: string, since?: number,
): CodexQuotaWindow | undefined {
  const candidates: { file: string; mtime: number; matches: boolean }[] = [];
  for (const file of rolloutFiles(sessionsRoot, since !== undefined ? sessionId : undefined)) {
    const matches = Boolean(sessionId && path.basename(file).includes(sessionId));
    try {
      const mtime = fs.statSync(file).mtimeMs;
      if (since === undefined || Math.ceil(mtime) >= since) candidates.push({ file, mtime, matches });
    } catch { /* The rollout may have been removed during traversal. */ }
  }
  candidates.sort((a, b) => Number(b.matches) - Number(a.matches) || b.mtime - a.mtime);
  for (const { file } of candidates.slice(0, 15)) {
    try {
      const quota = latestQuotaInFile(file, since);
      if (quota) return quota;
    } catch { /* Inaccessible rollouts have no reportable quota. */ }
  }
}

export function computeQuotaDelta(before?: CodexQuotaWindow, after?: CodexQuotaWindow): CodexQuotaDelta | undefined {
  if (!after) return undefined;
  const { usedPercent: afterUsedPercent, windowMinutes, resetsAt } = after;
  const quota: CodexQuotaDelta = { afterUsedPercent, windowMinutes, ...(resetsAt !== undefined && { resetsAt }) };
  if (before && before.windowMinutes === windowMinutes && before.usedPercent <= afterUsedPercent &&
      (before.resetsAt === undefined || resetsAt === undefined || before.resetsAt === resetsAt)) {
    quota.beforeUsedPercent = before.usedPercent;
    quota.deltaPercent = Math.round((afterUsedPercent - before.usedPercent) * 100) / 100;
  }
  return quota;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function parseClaudeTokenUsage(usage?: {
  input_tokens?: unknown; cache_read_input_tokens?: unknown; output_tokens?: unknown;
}): TokenUsage | undefined {
  const input = count(usage?.input_tokens);
  const output = count(usage?.output_tokens);
  if (input === undefined || output === undefined) return undefined;
  return {
    inputTokens: input, cachedInputTokens: count(usage?.cache_read_input_tokens),
    outputTokens: output, totalTokens: input + output, source: "json_usage",
  };
}

export function parseCodexTokenUsage(rawStdout: string, rawStderr: string): TokenUsage | undefined {
  let sum: TokenUsage | undefined;
  let logTotal: number | undefined;
  for (const stream of [rawStdout, rawStderr]) {
    for (const line of stream.split(/\r?\n/)) {
      if (!line.trimStart().startsWith("{")) continue;
      let usage;
      try { usage = JSON.parse(line)?.usage; } catch { continue; }
      if (!usage) continue;
      const input = count(usage.input_tokens);
      const cached = count(usage.cached_input_tokens);
      const output = count(usage.output_tokens);
      const explicit = count(usage.total_tokens);
      if (explicit === undefined && (input === undefined || output === undefined)) continue;
      sum ??= { source: "json_usage", totalTokens: 0 };
      sum.totalTokens += Math.max(explicit ?? 0, (input ?? 0) + (output ?? 0));
      if (input !== undefined) sum.inputTokens = (sum.inputTokens ?? 0) + input;
      if (cached !== undefined) sum.cachedInputTokens = (sum.cachedInputTokens ?? 0) + cached;
      if (output !== undefined) sum.outputTokens = (sum.outputTokens ?? 0) + output;
    }
    for (const match of stream.matchAll(/^[ \t]*tokens used[ \t]*\r?\n[ \t]*(\d{1,3}(?:,\d{3})+|\d+)[ \t]*\r?$/gim)) {
      logTotal = count(Number(match[1].replaceAll(",", ""))) ?? logTotal;
    }
  }
  return sum ?? (logTotal === undefined ? undefined : { totalTokens: logTotal, source: "log_total" });
}

function readRecords(file: string): TokenStatRecord[] {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

// User-supplied identifiers are equality filters. Their original text is unnecessary on disk.
export function tokenStatIdentifier(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function recordTokenStat(dataDir: string, record: TokenStatRecord): void {
  const file = path.join(dataDir, ".token-stats.json");
  const row: TokenStatRecord = {
    runner: record.runner ?? "codex",
    runId: record.runId, workspace: workspaceKey(record.workspace), worker: tokenStatIdentifier(record.worker),
    sandbox: record.sandbox, contextMode: record.contextMode, effort: record.effort,
    ok: record.ok, durationMs: record.durationMs, recordedAt: record.recordedAt,
    usage: record.usage, quota: record.quota, rawLogBytes: record.rawLogBytes, summaryBytes: record.summaryBytes,
    boardId: record.boardId && tokenStatIdentifier(record.boardId),
    conversationId: record.conversationId && tokenStatIdentifier(record.conversationId),
  };
  withRecordLock(file, () => {
    const rows = readRecords(file).filter(existing => existing.runId !== row.runId);
    rows.unshift(row);
    rows.sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
    atomicJson(file, rows.slice(0, 200));
  });
}

interface StatFilters {
  runner?: AgentRunner;
  conversationKey?: string;
  boardId?: string;
  conversationId?: string;
  worker?: string;
  workspace?: string;
  days?: number;
  includeLatestQuota?: boolean;
}

export function summarizeTokenStats(dataDir: string, filters: StatFilters = {}, includeLatestQuota = filters.includeLatestQuota ?? true) {
  const board = filters.boardId && tokenStatIdentifier(filters.boardId);
  const conversation = filters.conversationKey ?? (filters.conversationId && tokenStatIdentifier(filters.conversationId));
  const worker = filters.worker && tokenStatIdentifier(filters.worker);
  const workspace = filters.workspace && workspaceKey(filters.workspace);
  const since = filters.days === undefined ? undefined : Date.now() - filters.days * 86_400_000;
  const latest = includeLatestQuota && filters.runner !== "claude" ? readLatestCodexQuota() : undefined;
  const summary = {
    runCount: 0, okCount: 0, failedCount: 0, totalDurationMs: 0, measuredRuns: 0,
    inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0,
    rawLogBytes: 0, summaryBytes: 0,
    quotaDeltaPercent: 0, quotaMeasuredRuns: 0,
    latestQuota: latest && { ...latest, remainingPercent: remainingQuotaPercent(latest.usedPercent) },
  };
  for (const row of readRecords(path.join(dataDir, ".token-stats.json"))) {
    if ((filters.runner && (row.runner ?? "codex") !== filters.runner) ||
        (board && row.boardId !== board) || (conversation && row.conversationId !== conversation) ||
        (worker && row.worker !== worker) || (workspace && row.workspace !== workspace) ||
        (since !== undefined && Date.parse(row.recordedAt) < since)) continue;
    summary.runCount++;
    if (row.ok) summary.okCount++;
    else summary.failedCount++;
    summary.totalDurationMs += row.durationMs;
    summary.rawLogBytes += row.rawLogBytes;
    summary.summaryBytes += row.summaryBytes;
    if (row.quota?.deltaPercent !== undefined) {
      summary.quotaMeasuredRuns++;
      summary.quotaDeltaPercent += row.quota.deltaPercent;
    }
    if (row.usage) {
      summary.measuredRuns++;
      summary.inputTokens += row.usage.inputTokens ?? 0;
      summary.cachedInputTokens += row.usage.cachedInputTokens ?? 0;
      summary.outputTokens += row.usage.outputTokens ?? 0;
      summary.totalTokens += row.usage.totalTokens;
    }
  }
  summary.quotaDeltaPercent = Math.round(summary.quotaDeltaPercent * 100) / 100;
  return {
    ...summary,
    ...(summary.measuredRuns > 0 && { avgTokensPerRun: Math.round(summary.totalTokens / summary.measuredRuns) }),
    ...(summary.quotaMeasuredRuns > 0 && {
      avgQuotaDeltaPerRun: Number((summary.quotaDeltaPercent / summary.quotaMeasuredRuns).toFixed(2)),
    }),
  };
}
