import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const CLI_ENTRY = path.join(REPO_ROOT, "dist", "cli.mjs");
const SERVER_ENTRY = path.join(REPO_ROOT, "dist", "server.mjs");
const REMINDER_HOOK = path.join(REPO_ROOT, "plugin", "hooks", "sync-reminder.mjs");
const ESBUILD_BIN = path.join(REPO_ROOT, "node_modules", ".bin", "esbuild");

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function bundleModule(relSrc, outFile) {
  execFileSync(ESBUILD_BIN, [path.join(REPO_ROOT, relSrc), "--bundle", "--platform=node", "--format=esm", `--outfile=${outFile}`], {
    stdio: "pipe",
  });
}

test("1. storage: four-layer memory, item-level upsert/remove, and contextMode slicing", async () => {
  const dir = mkTmp("agy-test-storage-");
  const modPath = path.join(dir, "storage.mjs");
  try {
    bundleModule("src/storage.ts", modPath);
    const { BoardStorage, extractBoardContext } = await import(modPath);
    const storage = new BoardStorage(dir);
    const legacy = `---\nid: demo\ntitle: Demo\n---\n\n## 📌 项目公告\n仓库: https://old.example/repo\n域名：https://old.example.com\n保留项: keep\n\n## 🚦 当前任务进度\n- **当前目标**: 旧目标\n\n## ⚙️ 自动化流程记录\n- [2026-12-01] [Hook] build -> ok\n`;
    fs.writeFileSync(path.join(dir, "demo.md"), legacy, "utf8");

    const updated = storage.syncProgress({
      boardId: "demo",
      goal: "新目标",
      upsertFacts: { 仓库: "https://new.example/repo", 版本: "v1.4" },
      removeFacts: ["域名"],
      upsertConstraints: [
        { topic: "发布", rule: "走服务器" },
        { topic: "审核", rule: "主 Agent 必须审核" },
      ],
    });
    assert.match(updated.content, /仓库: https:\/\/new\.example\/repo/);
    assert.doesNotMatch(updated.content, /old\.example/);
    assert.match(updated.content, /保留项: keep/);
    assert.match(updated.content, /## 🧭 约定与红线/);
    assert.match(updated.content, /- \[发布\] 走服务器/);

    const updated2 = storage.syncProgress({
      boardId: "demo",
      goal: "新目标2",
      upsertConstraints: [{ topic: "发布", rule: "严格 Route 1" }],
      removeConstraints: ["审核"],
    });
    assert.match(updated2.content, /- \[发布\] 严格 Route 1/);
    assert.doesNotMatch(updated2.content, /主 Agent 必须审核/);

    const blind = extractBoardContext(updated2.content, "blind");
    assert.match(blind, /## 📌 项目公告/);
    assert.doesNotMatch(blind, /## 🧭 约定与红线/);
    assert.doesNotMatch(blind, /## 🚦 当前任务进度/);

    const standard = extractBoardContext(updated2.content, "standard");
    assert.match(standard, /## 🧭 约定与红线/);
    assert.match(standard, /## 🚦 当前任务进度/);
    assert.doesNotMatch(standard, /## ⚙️ 自动化流程记录/);

    const full = extractBoardContext(updated2.content, "full");
    assert.match(full, /## ⚙️ 自动化流程记录/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("2. delegate: default async non-blocking dispatch and strict per-workspace FIFO serial queue", () => {
  const dir = mkTmp("agy-test-fifo-");
  const fakeCodex = path.join(dir, "fake-codex.sh");
  const traceFile = path.join(dir, "trace.log");
  fs.writeFileSync(
    fakeCodex,
    `#!/bin/sh
OUT=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then OUT="$2"; shift 2; continue; fi
  shift
done
echo "START" >> "${traceFile}"
sleep 0.25
echo "END" >> "${traceFile}"
[ -n "$OUT" ] && echo "done ok" > "$OUT"
echo '{"type":"thread.started","thread_id":"019a0000-0000-7000-8000-000000000001"}'
echo '{"type":"turn.completed","usage":{"input_tokens":120,"cached_input_tokens":40,"output_tokens":30}}'
`,
    { mode: 0o755 }
  );

  try {
    const env = { ...process.env, CODEX_CLI_PATH: fakeCodex, AGY_NO_NOTIFY: "1" };
    const t0 = Date.now();
    const r1 = execFileSync("node", [CLI_ENTRY, "delegate", "--data-dir", dir, "--workspace", dir, "--task", "t1", "--worker", "w1"], { env, encoding: "utf8" });
    const r2 = execFileSync("node", [CLI_ENTRY, "delegate", "--data-dir", dir, "--workspace", dir, "--task", "t2", "--worker", "w2"], { env, encoding: "utf8" });
    assert.ok(Date.now() - t0 < 2000);
    assert.match(r1, /running|后台/);
    assert.match(r2, /queued|队列/);

    const deadline = Date.now() + 8000;
    let rows = [];
    while (Date.now() < deadline) {
      rows = JSON.parse(execFileSync("node", [CLI_ENTRY, "workers", "--data-dir", dir, "--workspace", dir], { env, encoding: "utf8" }));
      if (rows.length === 2 && rows.every((r) => r.status === "review_pending")) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120);
    }
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r.status === "review_pending"));
    assert.deepEqual(fs.readFileSync(traceFile, "utf8").trim().split("\n"), ["START", "END", "START", "END"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("3. delegate: fork by thread name and busy-session collision guard", () => {
  const dir = mkTmp("agy-test-fork-");
  const fakeHome = mkTmp("agy-test-home-");
  try {
    const env = { ...process.env, HOME: fakeHome, AGY_NO_NOTIFY: "1" };
    const forkOut = execFileSync(
      "node",
      [CLI_ENTRY, "delegate", "--data-dir", dir, "--workspace", REPO_ROOT, "--task", "audit", "--fork", "--session", "demo-thread", "--sandbox", "read-only", "--dry-run"],
      { env, encoding: "utf8" }
    );
    assert.match(forkOut, /exec fork/);
    assert.match(forkOut, /demo-thread/);

    const sid = "019a1111-2222-7333-8444-555566667777";
    const sessDir = path.join(fakeHome, ".codex", "sessions", "2026", "12", "14");
    fs.mkdirSync(sessDir, { recursive: true });
    fs.writeFileSync(path.join(sessDir, `rollout-2026-12-14-${sid}.jsonl`), JSON.stringify({ type: "event_msg", payload: { type: "turn_started" } }) + "\n");

    const blocked = spawnSync("node", [CLI_ENTRY, "delegate", "--data-dir", dir, "--workspace", REPO_ROOT, "--task", "resume", "--resume", "--session", sid, "--dry-run"], { env, encoding: "utf8" });
    assert.notEqual(blocked.status, 0);

    const fallback = execFileSync("node", [CLI_ENTRY, "delegate", "--data-dir", dir, "--workspace", REPO_ROOT, "--task", "resume", "--resume", "--session", sid, "--on-busy", "fork", "--dry-run"], { env, encoding: "utf8" });
    assert.match(fallback, /exec fork/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("4. delegate: claude runner dry-run and real JSON usage/session parsing without Codex quota", () => {
  const dir = mkTmp("agy-test-claude-");
  const fakeClaude = path.join(dir, "fake-claude.sh");
  fs.writeFileSync(
    fakeClaude,
    `#!/bin/sh
echo '{"type":"result","subtype":"success","session_id":"claude-sess-99","result":"claude done ok","usage":{"input_tokens":500,"cache_read_input_tokens":300,"output_tokens":80}}'
`,
    { mode: 0o755 }
  );
  try {
    const env = { ...process.env, CLAUDE_CLI_PATH: fakeClaude, AGY_NO_NOTIFY: "1" };
    const dry = execFileSync(
      "node",
      [CLI_ENTRY, "delegate", "--data-dir", dir, "--workspace", dir, "--runner", "claude", "--sandbox", "read-only", "--effort", "low", "--task", "inspect", "--dry-run"],
      { env, encoding: "utf8" }
    );
    assert.match(dry, /--output-format json/);
    assert.match(dry, /--permission-mode plan/);
    assert.match(dry, /--effort low/);

    execFileSync(
      "node",
      [CLI_ENTRY, "delegate", "--data-dir", dir, "--workspace", dir, "--runner", "claude", "--mode", "sync", "--sandbox", "read-only", "--task", "inspect"],
      { env, encoding: "utf8" }
    );
    const workers = JSON.parse(execFileSync("node", [CLI_ENTRY, "workers", "--data-dir", dir, "--workspace", dir], { env, encoding: "utf8" }));
    assert.equal(workers.length, 1);
    assert.equal(workers[0].runner, "claude");
    assert.equal(workers[0].sessionId, "claude-sess-99");
    assert.equal(workers[0].usage.inputTokens, 500);
    assert.equal(workers[0].usage.cachedInputTokens, 300);
    assert.equal(workers[0].usage.outputTokens, 80);
    assert.equal(workers[0].quota, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("5. token-stats: quota delta window guard and measured run averages", async () => {
  const dir = mkTmp("agy-test-stats-");
  const modPath = path.join(dir, "token-stats.mjs");
  try {
    bundleModule("src/token-stats.ts", modPath);
    const { computeQuotaDelta, recordTokenStat, summarizeTokenStats } = await import(modPath);
    const same = computeQuotaDelta({ usedPercent: 14, windowMinutes: 10080, resetsAt: 1000 }, { usedPercent: 14.5, windowMinutes: 10080, resetsAt: 1000 });
    assert.equal(same.deltaPercent, 0.5);
    const crossed = computeQuotaDelta({ usedPercent: 98, windowMinutes: 10080, resetsAt: 1000 }, { usedPercent: 1, windowMinutes: 10080, resetsAt: 2000 });
    assert.equal(crossed.deltaPercent, undefined);

    recordTokenStat(dir, {
      runId: "r1", worker: "w1", boardId: "b1", workspace: dir, sandbox: "read-only", contextMode: "blind",
      ok: true, durationMs: 1000, recordedAt: new Date().toISOString(),
      usage: { source: "json_usage", inputTokens: 1000, cachedInputTokens: 600, outputTokens: 200, totalTokens: 1200 },
      quota: same, rawLogBytes: 10000, summaryBytes: 500,
    });
    const summary = summarizeTokenStats(dir, { boardId: "b1", includeLatestQuota: false });
    assert.equal(summary.avgTokensPerRun, 1200);
    assert.equal(summary.avgQuotaDeltaPerRun, 0.5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("6. MCP server: strictly 3 default model tools and 12 with AGY_FULL_MCP_TOOLS=1", () => {
  const dir = mkTmp("agy-test-mcp-");
  try {
    const listModelTools = (envExtra) => {
      const initMsg = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
      const listMsg = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      const res = spawnSync("node", [SERVER_ENTRY, "--data-dir", dir], {
        input: initMsg + "\n" + listMsg + "\n",
        env: { ...process.env, ...envExtra },
        encoding: "utf8",
        timeout: 5000,
      });
      const resp = res.stdout.trim().split("\n").map((l) => JSON.parse(l)).find((m) => m.id === 2);
      return resp.result.tools
        .filter((t) => !Array.isArray(t._meta?.ui?.visibility) || t._meta.ui.visibility.includes("model"))
        .map((t) => t.name);
    };
    assert.deepEqual(listModelTools({}).sort(), ["delegate_to_codex", "open_project_board", "sync_context_progress"]);
    assert.equal(listModelTools({ AGY_FULL_MCP_TOOLS: "1" }).length, 12);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("7. sync-reminder hook: notifies once for review_pending worker without duplicate spam", () => {
  const dir = mkTmp("agy-test-hook-");
  try {
    fs.writeFileSync(
      path.join(dir, ".workers.json"),
      JSON.stringify([{
        runId: "run-review-1",
        worker: "audit",
        runner: "codex",
        workspace: dir,
        sandbox: "workspace-write",
        contextMode: "standard",
        useWorktree: false,
        status: "review_pending",
        startedAt: new Date().toISOString(),
        taskPreview: "test",
        changedFiles: ["M a.ts", "M b.ts"],
        logPath: path.join(dir, ".runs", "run-review-1.log"),
      }])
    );
    const payload = JSON.stringify({ hookEventName: "PreInvocation", conversationId: "conv-1", invocationNum: 1 });
    const env = { ...process.env, PROJECT_BOARD_DATA_DIR: dir, PLUGIN_DATA: dir };

    const first = JSON.parse(execFileSync("node", [REMINDER_HOOK], { input: payload, env, encoding: "utf8" }));
    assert.ok(first.injectSteps?.length === 1);
    assert.match(first.injectSteps[0].systemMessage.metadata.user_markdown, /run-review-1|audit/);

    const second = JSON.parse(execFileSync("node", [REMINDER_HOOK], { input: payload, env, encoding: "utf8" }));
    assert.deepEqual(second, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeRollout(root, sid, { inputTokens, ageMs }) {
  const dir = path.join(root, "2026", "12", "14");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-12-14T10-00-00-${sid}.jsonl`);
  const rows = [
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "请修复登录超时问题" }] } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "已定位到 auth.ts 的重试逻辑并修复" }] } },
    { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: inputTokens }, total_token_usage: { input_tokens: inputTokens } } } },
  ];
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const when = new Date(Date.now() - ageMs);
  fs.utimesSync(file, when, when);
}

function dryRunFork(dir, sessionsRoot, extraArgs) {
  const env = { ...process.env, AGY_CODEX_SESSIONS_DIR: sessionsRoot, AGY_NO_NOTIFY: "1" };
  return execFileSync("node", [CLI_ENTRY, "delegate", "--data-dir", dir, "--workspace", dir, "--task", "next", "--fork", "--session", SID_FORK, "--dry-run", ...extraArgs], { env, encoding: "utf8" });
}

const SID_FORK = "019a2222-3333-7444-8555-666677778888";

test("8. fork strategy auto: cold + large context switches to distill (new session, no exec fork)", () => {
  const dir = mkTmp("agy-test-distill-");
  const root = mkTmp("agy-test-sessions-");
  try {
    makeRollout(root, SID_FORK, { inputTokens: 80_000, ageMs: 10 * 60_000 });
    const out = dryRunFork(dir, root, []);
    assert.doesNotMatch(out, /exec fork/);
    assert.match(out, /exec -C/);
    assert.match(out, /distill/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("9. fork strategy auto: warm cache keeps native exec fork", () => {
  const dir = mkTmp("agy-test-warm-");
  const root = mkTmp("agy-test-sessions-");
  try {
    makeRollout(root, SID_FORK, { inputTokens: 80_000, ageMs: 5_000 });
    const out = dryRunFork(dir, root, []);
    assert.match(out, /exec fork/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("10. fork strategy native/distill override auto heuristics", () => {
  const dir = mkTmp("agy-test-override-");
  const root = mkTmp("agy-test-sessions-");
  try {
    makeRollout(root, SID_FORK, { inputTokens: 80_000, ageMs: 10 * 60_000 });
    assert.match(dryRunFork(dir, root, ["--fork-strategy", "native"]), /exec fork/);
    makeRollout(root, SID_FORK, { inputTokens: 1_000, ageMs: 5_000 });
    const forced = dryRunFork(dir, root, ["--fork-strategy", "distill"]);
    assert.doesNotMatch(forced, /exec fork/);
    assert.match(forced, /exec -C/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("11. one-off read-only delegation defaults to ephemeral + low effort; --no-ephemeral opts out", () => {
  const dir = mkTmp("agy-test-ephemeral-");
  try {
    const env = { ...process.env, AGY_NO_NOTIFY: "1" };
    const base = [CLI_ENTRY, "delegate", "--data-dir", dir, "--workspace", dir, "--sandbox", "read-only", "--task", "review", "--dry-run"];
    const on = execFileSync("node", base, { env, encoding: "utf8" });
    assert.match(on, /--ephemeral/);
    assert.match(on, /model_reasoning_effort=low/);
    const off = execFileSync("node", [...base, "--no-ephemeral"], { env, encoding: "utf8" });
    assert.doesNotMatch(off, /--ephemeral/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
