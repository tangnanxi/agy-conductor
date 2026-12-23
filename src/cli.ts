import fs from "node:fs";
import { searchAgentHistory } from "./agent-history.js";
import { listVerifiedFlows, type FlowCategory, type FlowSource } from "./verified-flows.js";
import { BoardStorage, buildHandoffPrompt, resolveDataDir } from "./storage.js";
import { listCloudProviders, makeCloudDocBinding, syncBoardToCloud } from "./cloud-sync.js";
import {
  delegateToCodex, getWorkerRun, listWorkerRuns, runDetachedWorker,
  type AgentRunner, type CodexContextMode, type CodexEffort, type CodexForkStrategy, type CodexOnBusy, type CodexRunMode, type CodexSandboxMode,
} from "./codex-delegate.js";

import { summarizeTokenStats, formatBytes } from "./token-stats.js";
import { formatCostGateHint, formatMeasuredTokens, formatQuotaSummary } from "./token-format.js";

function parseArgs(argv: string[]) {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function getStr(flags: Record<string, string | boolean>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = flags[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

function getList(flags: Record<string, string | boolean>, ...keys: string[]): string[] | undefined {
  const raw = getStr(flags, ...keys);
  if (!raw) return undefined;
  return raw
    .split(/[;；\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function printHelp() {
  console.log(`agy-conductor CLI - Agent CLI 编排器与跨 AI 共享项目公告板
兼容命令别名: project-board / pinboard

用法:
  agy-conductor flows|history [--workspace <path>] [--query <text>] [--sources codex,claude,antigravity] [--category <category>] [--limit <n>]
  agy-conductor list [--data-dir <dir>]
  agy-conductor get|delete --board <id>
  agy-conductor save --input <JSON文件>
  agy-conductor bind --board <id> [--conversation <id>] [--title <会话标题>] [--workspace <path>]
  agy-conductor path [--board <id>] [--workspace <path>] [--prompt]
  agy-conductor log --flow <流程名> --result <结果> [--board <id>] [--workspace <path>] [--source <来源>] [--project <项目>]
  agy-conductor progress [--board <id>] [--workspace <path>] [--goal <目标>] [--summary <摘要>] [--completed "a;b"] [--in-progress "c"] [--blockers "d"] [--decisions "e"] [--next "f"] [--note <公告补充>] [--source <来源>]
  agy-conductor link --board <id> --name <项目名> [--path <本机路径>] [--git <GitLab链接>] [--notes <说明>]
  agy-conductor sync-cloud [--board <id>] [--provider <lark-doc|custom>] [--doc <已有云文档URL或token>] [--mode topic --title <标题> --content-file <Markdown文件>]
  agy-conductor providers [--data-dir <dir>]
  agy-conductor delegate --task <任务指令> [--board <id>] [--workspace <目录>] [--sandbox read-only|workspace-write] [--context-mode blind|standard|full] [--model <模型>] [--worktree] [--dry-run]
    [--runner codex|claude] [--mode sync|async] [--parallel] [--worker <名称>] [--resume | --fork] [--fork-strategy auto|native|distill] [--ephemeral | --no-ephemeral] [--session <ID或线程名>] [--on-busy block|fork] [--effort low|medium|high]
    默认使用 Codex，异步返回，同一工作区按提交顺序执行。--parallel 允许并发，--mode sync 等待完成。
  agy-conductor stats [--board <id>] [--conversation <id>] [--worker <name>] [--workspace <dir>] [--days <n>] [--json] [--data-dir <dir>]
  agy-conductor workers [--run <ID>] [--worker <名称>] [--workspace <目录>]
`);
}

const { positionals, flags } = parseArgs(process.argv.slice(2));
const cmd = positionals[0];

if (cmd === "__codex-worker" && process.send) {
  const result = await runDetachedWorker(positionals[1]);
  if (result && process.connected) await new Promise<void>(resolve => process.send!(result, () => resolve()));
  if (process.connected) process.disconnect?.();
  process.exit(0);
} else if (!cmd || cmd === "help" || flags.help) {
  printHelp();
  process.exit(0);
}

const dataDir = resolveDataDir(getStr(flags, "data-dir"));
const storage = new BoardStorage(dataDir);

if (cmd === "flows" || cmd === "history") {
  const options = {workspace: getStr(flags, "workspace"), query: getStr(flags, "query"), category: getStr(flags, "category") as FlowCategory | undefined, limit: Number(getStr(flags, "limit")) || undefined, sources: getStr(flags, "sources")?.split(/[,;]/).map(s => s.trim()) as FlowSource[] | undefined};
  const rows = cmd === "history" ? searchAgentHistory(dataDir, options) : listVerifiedFlows(dataDir, options).filter(r => !options.sources || options.sources.includes(r.source));
  console.log(JSON.stringify(rows, null, 2));
} else if (cmd === "get" || cmd === "delete" || cmd === "bind") {
  const id = getStr(flags, "board", "id");
  if (!id || !storage.getBoard(id)) throw new Error("未找到指定频道");
  if (cmd === "get") console.log(JSON.stringify(storage.getBoard(id), null, 2));
  else if (cmd === "delete") console.log(JSON.stringify({ deleted: storage.deleteBoard(id) }));
  else {
    const conversation = getStr(flags, "conversation");
    const workspace = getStr(flags, "workspace");
    if (!conversation && !workspace) throw new Error("需要 --conversation 或 --workspace");
    if (conversation) storage.bindConversation(id, { id: conversation, title: getStr(flags, "title") });
    if (workspace) storage.bindWorkspace(id, workspace);
    console.log(JSON.stringify(storage.getBoard(id)));
  }
} else if (cmd === "save") {
  const input = getStr(flags, "input");
  if (!input) throw new Error("需要 --input JSON文件");
  const data = JSON.parse(fs.readFileSync(input, "utf8"));
  if (typeof data.title !== "string" || typeof data.content !== "string") throw new Error("需要 title 与 content");
  console.log(storage.saveBoard(data).filePath);
} else if (cmd === "list") {
  const boards = storage.listBoards();
  if (boards.length === 0) {
    console.log("暂无频道。");
  } else {
    for (const b of boards) {
      console.log(`${b.pinned ? "[置顶] " : ""}${b.title} (id: ${b.id}) -> ${b.filePath}`);
    }
  }
} else if (cmd === "path") {
  const boardId = getStr(flags, "board", "id");
  const workspace = getStr(flags, "workspace", "cwd") || (boardId ? undefined : process.cwd());
  const resolved = storage.resolveBoard({ boardId, workspace });
  if (!resolved.board) {
    console.error("未找到匹配的上下文频道。");
    process.exit(1);
  }
  if (flags.prompt) {
    console.log(buildHandoffPrompt(resolved.board));
  } else {
    console.log(resolved.board.filePath);
  }
} else if (cmd === "log") {
  const flow = getStr(flags, "flow");
  const result = getStr(flags, "result");
  if (!flow || !result) {
    console.error("缺少必填参数：--flow 与 --result");
    process.exit(1);
  }
  const boardId = getStr(flags, "board", "id");
  const workspace = getStr(flags, "workspace", "cwd") || (boardId ? undefined : process.cwd());
  const saved = storage.logWorkflowEvent({
    boardId,
    title: getStr(flags, "title"),
    workspace,
    flow,
    result,
    source: getStr(flags, "source") || "CLI",
    project: getStr(flags, "project"),
  });
  console.log(saved.filePath);
} else if (cmd === "progress") {
  const boardId = getStr(flags, "board", "id");
  const workspace = getStr(flags, "workspace", "cwd") || (boardId ? undefined : process.cwd());
  const saved = storage.syncProgress({
    boardId,
    title: getStr(flags, "title"),
    workspace,
    source: getStr(flags, "source") || "CLI",
    goal: getStr(flags, "goal"),
    summary: getStr(flags, "summary"),
    completed: getList(flags, "completed"),
    inProgress: getList(flags, "in-progress", "inProgress"),
    blockers: getList(flags, "blockers"),
    decisions: getList(flags, "decisions"),
    nextSteps: getList(flags, "next", "nextSteps"),
    announcementNote: getStr(flags, "note", "announcementNote"),
  });
  if (flags.prompt) {
    console.log(buildHandoffPrompt(saved));
  } else {
    console.log(saved.filePath);
  }
} else if (cmd === "link") {
  const boardId = getStr(flags, "board", "id");
  const name = getStr(flags, "name");
  if (!boardId || !name) {
    console.error("缺少必填参数：--board 与 --name");
    process.exit(1);
  }
  const updated = storage.linkProject(boardId, {
    name,
    localPath: getStr(flags, "path", "localPath"),
    gitUrl: getStr(flags, "git", "gitUrl"),
    notes: getStr(flags, "notes"),
  });
  if (!updated) {
    console.error(`未找到匹配「${boardId}」的频道。`);
    process.exit(1);
  }
  console.log(updated.filePath);
} else if (cmd === "providers") {
  const providers = listCloudProviders(storage.dataDir);
  for (const p of providers) {
    console.log(`${p.available ? "[可用]" : "[未安装]"} ${p.id} (${p.label}) - ${p.hint || ""}`);
  }
} else if (cmd === "sync-cloud") {
  const boardId = getStr(flags, "board", "id");
  const workspace = getStr(flags, "workspace", "cwd") || (boardId ? undefined : process.cwd());
  const resolved = storage.resolveBoard({ boardId, workspace });
  if (!resolved.board) {
    console.error("未找到匹配的上下文频道。");
    process.exit(1);
  }
  const res = syncBoardToCloud(storage.dataDir, resolved.board, {
    provider: getStr(flags, "provider"),
    docUrlOrId: getStr(flags, "doc", "url"),
    mode: getStr(flags, "mode") === "topic" ? "topic" : "board",
    customTitle: getStr(flags, "title"),
    customContent: getStr(flags, "content-file") ? fs.readFileSync(getStr(flags, "content-file")!, "utf8") : undefined,
  });
  if (!res.ok) {
    console.error(res.message);
    process.exit(1);
  }
  if (getStr(flags, "mode") === "topic") {
    if (res.docUrl) storage.addDoc(resolved.board.id, { title: getStr(flags, "title") || "专题总结", url: res.docUrl, notes: "专题云文档" });
  } else storage.setCloudDoc(resolved.board.id, makeCloudDocBinding(res, resolved.board.cloudDoc));
  console.log(res.docUrl || res.message);
} else if (cmd === "stats") {
  for (const key of ["board", "conversation", "worker", "workspace", "days"]) {
    if (flags[key] !== undefined && !getStr(flags, key)) throw new Error(`--${key} 需要参数`);
  }
  const days = flags.days === undefined ? undefined : Number(getStr(flags, "days"));
  if (days !== undefined && (!Number.isFinite(days) || days <= 0)) throw new Error("--days 需要正数");
  const stats = summarizeTokenStats(dataDir, {
    boardId: getStr(flags, "board"), conversationId: getStr(flags, "conversation"),
    worker: getStr(flags, "worker"), workspace: getStr(flags, "workspace"), days,
  });
  if (flags.json) console.log(JSON.stringify(stats, null, 2));
  else {
    console.log(`Codex 派单 ${stats.runCount} 次（成功 ${stats.okCount}，失败 ${stats.failedCount}），耗时 ${stats.totalDurationMs} ms`);
    console.log(`${formatMeasuredTokens(stats)} · 日志 ${formatBytes(stats.rawLogBytes)} → ${formatBytes(stats.summaryBytes)}`);
    const quota = formatQuotaSummary(stats);
    const resetsAt = stats.latestQuota?.resetsAt;
    const reset = resetsAt === undefined ? "" : ` · 重置时间 ${new Date(resetsAt * 1000).toLocaleString("zh-CN", { timeZoneName: "short" })}`;
    console.log([stats.quotaMeasuredRuns ? "" : "额度累计消耗暂无实测", quota].filter(Boolean).join(" · ") + reset);
    console.log(formatCostGateHint(stats));
  }
} else if (cmd === "workers") {
  const runId = getStr(flags, "run");
  const worker = getStr(flags, "worker");
  const workspace = getStr(flags, "workspace");
  if (runId) {
    const row = workspace
      ? listWorkerRuns(dataDir, { workspace, limit: Infinity }).find(run => run.runId === runId && (!worker || run.worker === worker))
      : getWorkerRun(dataDir, { runId, worker });
    if (!row) {
      console.error("未找到匹配的 Worker 运行记录");
      process.exit(1);
    }
    console.log(JSON.stringify(row, null, 2));
  } else {
    const rows = listWorkerRuns(dataDir, { workspace }).filter(row => !worker || row.worker === worker);
    console.log(JSON.stringify(rows, null, 2));
  }
} else if (cmd === "delegate") {
  const task = getStr(flags, "task");
  if (!task) {
    console.error("缺少必填参数：--task");
    process.exit(1);
  }
  const boardId = getStr(flags, "board", "id");
  const workspace = getStr(flags, "workspace", "cwd");
  const resolved = storage.resolveBoard({ boardId, workspace });
  const target =
    resolved.matchedBy === "boardId" || resolved.matchedBy === "workspace" ? resolved.board : null;
  const sandbox = getStr(flags, "sandbox");
  const contextMode = getStr(flags, "context-mode", "contextMode");
  if ((flags["context-mode"] !== undefined || flags.contextMode !== undefined) &&
      (!contextMode || !["blind", "standard", "full"].includes(contextMode))) {
    console.error("--context-mode 必须为 blind、standard 或 full");
    process.exit(1);
  }
  const mode = getStr(flags, "mode");
  const runner = getStr(flags, "runner");
  const onBusy = getStr(flags, "on-busy");
  const forkStrategy = getStr(flags, "fork-strategy");
  const effort = getStr(flags, "effort");
  const sessionId = getStr(flags, "session");
  for (const [flag, value, choices] of [
    ["runner", runner, ["codex", "claude"]],
    ["on-busy", onBusy, ["block", "fork"]],
    ["fork-strategy", forkStrategy, ["auto", "native", "distill"]],
    ["mode", mode, ["sync", "async"]],
    ["effort", effort, ["low", "medium", "high"]],
    ["sandbox", sandbox, ["read-only", "workspace-write", "danger-full-access"]],
  ] as const) {
    if (flags[flag] !== undefined && !choices.some(choice => choice === value)) {
      console.error(`--${flag} 必须为 ${choices.join("、")}`);
      process.exit(1);
    }
  }
  if (flags.session !== undefined && !sessionId) {
    console.error("--session 需要有效的会话 ID");
    process.exit(1);
  }
  const res = await delegateToCodex(storage.dataDir, target, {
    task,
    runner: runner as AgentRunner | undefined,
    workspace,
    sandbox: sandbox as CodexSandboxMode | undefined,
    contextMode: contextMode as CodexContextMode | undefined,
    model: getStr(flags, "model"),
    useWorktree: flags.worktree === undefined ? undefined : Boolean(flags.worktree),
    dryRun: Boolean(flags["dry-run"] || flags.dryRun),
    mode: (mode ?? "async") as CodexRunMode,
    serial: !flags.parallel,
    worker: getStr(flags, "worker"),
    resume: Boolean(flags.resume),
    fork: Boolean(flags.fork),
    forkStrategy: forkStrategy as CodexForkStrategy | undefined,
    ephemeral: flags["no-ephemeral"] ? false : flags.ephemeral ? true : undefined,
    onBusy: onBusy as CodexOnBusy | undefined,
    sessionId,
    effort: effort as CodexEffort | undefined,
    workflow: target ? {} : undefined,
  });
  if (!res.ok) {
    console.error(res.summary);
    process.exitCode = 1;
  }
  console.log(`contextMode: ${res.contextMode}`);
  if (res.ok) console.log(res.summary);
  if (res.async) console.log(`查询进度：agy-conductor workers --run ${res.runId}`);
  if (res.sessionId) console.log(`SESSION: ${res.sessionId}`);
  if (res.dryRunCommand) console.log(res.dryRunCommand);
  if (res.logPath) console.log(`LOG: ${res.logPath}`);
} else {
  console.error(`未知命令: ${cmd}`);
  printHelp();
  process.exit(1);
}
