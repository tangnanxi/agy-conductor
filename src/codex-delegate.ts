import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { extractBoardContext, type Board } from "./storage.js";

export type CodexContextMode = "blind" | "standard" | "full";

export type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export interface DelegateToCodexOptions {
  task: string;
  workspace?: string;
  sandbox?: CodexSandboxMode;
  contextMode?: CodexContextMode;
  model?: string;
  useWorktree?: boolean;
  timeoutSec?: number;
  dryRun?: boolean;
}

export interface DelegateToCodexResult {
  ok: boolean;
  reviewRequired: boolean;
  codexBin?: string;
  workspace: string;
  sandbox: CodexSandboxMode;
  contextMode: CodexContextMode;
  durationMs: number;
  exitCode: number | null;
  summary: string;
  diffStat?: string;
  changedFiles?: string[];
  logPath?: string;
  dryRunCommand?: string;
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

function pruneOldRuns(runsDir: string, keep = 30): void {
  try {
    const files = fs
      .readdirSync(runsDir)
      .filter((f) => f.endsWith(".log"))
      .map((f) => {
        const full = path.join(runsDir, f);
        return { full, mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const stale of files.slice(keep)) {
      fs.unlinkSync(stale.full);
    }
  } catch {
    // ignore cleanup errors
  }
}

function buildCodexPrompt(board: Board | null, task: string, contextMode: CodexContextMode, sandbox: CodexSandboxMode): string {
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

export async function delegateToCodex(
  dataDir: string,
  board: Board | null,
  opts: DelegateToCodexOptions
): Promise<DelegateToCodexResult> {
  const start = Date.now();
  const sandbox: CodexSandboxMode = opts.sandbox || "workspace-write";
  const contextMode: CodexContextMode = opts.contextMode ?? (sandbox === "read-only" ? "blind" : "standard");
  if (!["blind", "standard", "full"].includes(contextMode)) throw new Error("无效的 contextMode");
  const workspace =
    opts.workspace?.trim() ||
    board?.workspaces?.[0] ||
    board?.projects?.find((p) => p.localPath)?.localPath ||
    process.cwd();

  const codexBin = findCodexBinary();
  if (!codexBin) {
    return {
      ok: false,
      reviewRequired: false,
      workspace,
      sandbox,
      contextMode,
      durationMs: Date.now() - start,
      exitCode: null,
      summary:
        "未在本机找到 codex CLI。请安装 Codex CLI（或 ChatGPT 桌面端），或设置环境变量 CODEX_CLI_PATH 指向 codex 可执行文件。",
    };
  }

  const runsDir = path.join(dataDir, ".runs");
  fs.mkdirSync(runsDir, { recursive: true });
  const runId = `codex-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const logPath = path.join(runsDir, `${runId}.log`);
  const lastMsgPath = path.join(os.tmpdir(), `${runId}-last.txt`);

  const args: string[] = [
    "exec",
    "-C",
    workspace,
    "-s",
    sandbox,
    "--skip-git-repo-check",
    "-o",
    lastMsgPath,
  ];
  if (opts.useWorktree) {
    args.push("--worktree");
  }
  if (opts.model?.trim()) {
    args.push("-m", opts.model.trim());
  }
  args.push("-"); // read prompt from stdin to avoid argv length/escaping limits

  const prompt = buildCodexPrompt(board, opts.task, contextMode, sandbox);

  if (opts.dryRun) {
    return {
      ok: true,
      reviewRequired: false,
      codexBin,
      workspace,
      sandbox,
      contextMode,
      durationMs: Date.now() - start,
      exitCode: 0,
      summary: `[DryRun] 已就绪：将使用 ${codexBin} 在目录 ${workspace}（sandbox: ${sandbox}, contextMode: ${contextMode}${
        opts.useWorktree ? ", worktree 隔离" : ""
      }）执行任务，并带入${board ? `频道「${board.title}」的 .md 上下文` : "无频道上下文"}。`,
      dryRunCommand: `"${codexBin}" ${args.join(" ")}`,
    };
  }

  const timeoutMs = Math.max(30, Math.min(900, opts.timeoutSec ?? 300)) * 1000;

  return new Promise<DelegateToCodexResult>((resolve) => {
    const child = spawn(codexBin, args, {
      cwd: workspace,
      env: getAugmentedEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000);
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        reviewRequired: false,
        codexBin,
        workspace,
        sandbox,
        contextMode,
        durationMs: Date.now() - start,
        exitCode: null,
        summary: `启动 Codex CLI 失败：${err.message}`,
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);

      let lastMessage = "";
      try {
        if (fs.existsSync(lastMsgPath)) {
          lastMessage = fs.readFileSync(lastMsgPath, "utf8");
          fs.unlinkSync(lastMsgPath);
        }
      } catch {
        // ignore
      }

      const fullLog = [
        `=== agy-conductor Codex Delegation (${runId}) ===`,
        `Time: ${new Date().toISOString()}`,
        `Workspace: ${workspace}`,
        `Sandbox: ${sandbox}`,
        `ContextMode: ${contextMode}`,
        `Board: ${board ? `${board.title} (${board.id})` : "none"}`,
        `ExitCode: ${code}${timedOut ? " (TIMED OUT)" : ""}`,
        ``,
        `--- TASK ---`,
        opts.task,
        ``,
        `--- LAST MESSAGE ---`,
        lastMessage || "(empty)",
        ``,
        `--- STDOUT ---`,
        stdout,
        ``,
        `--- STDERR ---`,
        stderr,
      ].join("\n");

      try {
        fs.writeFileSync(logPath, fullLog, "utf8");
        pruneOldRuns(runsDir, 30);
      } catch {
        // ignore log write failure
      }

      const ok = !timedOut && code === 0;
      const gitInfo = sandbox !== "read-only" ? collectGitDiffSummary(workspace) : { changedFiles: [], diffStat: "" };
      const summary = timedOut
        ? `Codex 执行超时（>${Math.round(timeoutMs / 1000)}s），已终止。部分输出：\n${extractCompactSummary(
            lastMessage,
            stdout,
            stderr,
            800
          )}`
        : extractCompactSummary(lastMessage, stdout, stderr, 2000);

      resolve({
        ok,
        reviewRequired: ok,
        codexBin,
        workspace,
        sandbox,
        contextMode,
        durationMs: Date.now() - start,
        exitCode: code,
        summary,
        ...(gitInfo.changedFiles.length > 0 ? { changedFiles: gitInfo.changedFiles } : {}),
        ...(gitInfo.diffStat ? { diffStat: gitInfo.diffStat } : {}),
        logPath,
      });
    });

    child.stdin.write(prompt, "utf8");
    child.stdin.end();
  });
}
