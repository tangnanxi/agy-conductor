#!/usr/bin/env node
/**
 * agy-conductor Multi-Platform Installer (inspired by cc-use-exp)
 *
 * Single source of truth -> per-platform adapter generation -> target installation:
 *   - antigravity: ~/.gemini/config/plugins/project-board/
 *   - codex:       .agents/plugins/marketplace.json + codex-plugin/ + ~/.agents/skills/pinboard/ + ~/.codex/config.toml
 *   - claude:      ~/.claude/commands/pinboard.md
 *   - cursor:      ~/.cursor/skills/pinboard/SKILL.md
 *
 * Usage:
 *   node scripts/install.mjs [--target all|antigravity|codex|claude|cursor] [--data-dir ~/.project-boards] [--dry-run]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const HOME = os.homedir();

function parseArgs(argv) {
  const out = { target: "all", dataDir: path.join(HOME, ".project-boards"), dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") out.dryRun = true;
    else if (a.startsWith("--target=")) out.target = a.slice("--target=".length);
    else if (a === "--target" && argv[i + 1]) out.target = argv[++i];
    else if (a.startsWith("--data-dir=")) out.dataDir = a.slice("--data-dir=".length);
    else if (a === "--data-dir" && argv[i + 1]) out.dataDir = argv[++i];
  }
  if (out.dataDir.startsWith("~/")) {
    out.dataDir = path.join(HOME, out.dataDir.slice(2));
  }
  out.dataDir = path.resolve(out.dataDir);
  return out;
}

const opts = parseArgs(process.argv.slice(2));
const NODE_BIN = process.execPath; // Absolute node path so GUI apps (Codex/Antigravity) never fail on nvm/PATH
const SERVER_ENTRY = path.join(REPO_ROOT, "dist", "server.mjs");

if (!fs.existsSync(SERVER_ENTRY)) {
  console.error(`Error: ${SERVER_ENTRY} not found. Run "npm run build" first.`);
  process.exit(1);
}

const targets =
  opts.target === "all"
    ? ["antigravity", "codex", "claude", "cursor"]
    : opts.target
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);

function writeFileSafe(filePath, content) {
  if (opts.dryRun) {
    console.log(`[dry-run] write ${filePath}`);
    return;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
  console.log(`✓ wrote ${filePath}`);
}

function copyFileSafe(src, dst) {
  if (!fs.existsSync(src)) return;
  if (opts.dryRun) {
    console.log(`[dry-run] copy ${src} -> ${dst}`);
    return;
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  console.log(`✓ copied ${dst}`);
}

// Merge event arrays recursively; preserve unrelated hooks and reject malformed files.
function mergeHooks(file, incoming) {
  const existing = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  function merge(a, b) {
    if (Array.isArray(b)) { const out = Array.isArray(a) ? [...a] : []; for (const item of b) if (!out.some(x => JSON.stringify(x) === JSON.stringify(item))) out.push(item); return out; }
    if (b && typeof b === "object") { const out = {...a}; for (const [k,v] of Object.entries(b)) out[k] = merge(out[k], v); return out; }
    return a === undefined ? b : a;
  }
  writeFileSafe(file, JSON.stringify(merge(existing, incoming), null, 2) + "\n");
}
function installCapture(dir) {
  for (const name of ["capture-flow.mjs", "flow-core.mjs"]) copyFileSafe(path.join(REPO_ROOT, "plugin", "hooks", name), path.join(dir, "hooks", name));
  mergeHooks(path.join(dir, "hooks.json"), {hooks: {PostToolUse: [{matcher: "Bash|bash|exec_command|shell|shell_command|run_command", hooks: [{type: "command", command: "node ./hooks/capture-flow.mjs", timeout: 2}]}]}});
}

const canonicalSkillPath = path.join(REPO_ROOT, "plugin", "skills", "project-board", "SKILL.md");
const sopSkillPath = path.join(REPO_ROOT, "plugin", "skills", "sop-doc-verify", "SKILL.md");
const codexSkillPath = path.join(REPO_ROOT, "codex-plugin", "skills", "pinboard", "SKILL.md");
const logoPath = path.join(REPO_ROOT, "codex-plugin", "assets", "logo.svg");

// 1. Antigravity
if (targets.includes("antigravity")) {
  console.log("\n=== Installing for Antigravity ===");
  const agyDir = path.join(HOME, ".gemini", "config", "plugins", "project-board");
  writeFileSafe(
    path.join(agyDir, "plugin.json"),
    JSON.stringify(
      {
        name: "project-board",
        displayName: "agy-conductor",
        description:
          "agy-conductor: Orchestrate Codex and other Agent CLIs from Antigravity with shared Markdown project boards (.md handoff, pluggable cloud doc sync).",
        version: "1.3.0",
        logo: "assets/logo.svg",
        suggestedPrompts: [
          "打开 agy-conductor 项目公告板",
          "总结当前对话并同步进度到 agy-conductor",
          "让 Codex 去完成当前任务并自动回写 agy-conductor",
        ],
      },
      null,
      2
    ) + "\n"
  );
  writeFileSafe(
    path.join(agyDir, "mcp_config.json"),
    JSON.stringify(
      {
        mcpServers: {
          "project-board": {
            command: NODE_BIN,
            args: [SERVER_ENTRY, "--data-dir", opts.dataDir],
          },
        },
      },
      null,
      2
    ) + "\n"
  );
  mergeHooks(path.join(agyDir, "hooks.json"), JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "plugin", "hooks.json"), "utf8")));
  installCapture(agyDir);
  copyFileSafe(
    path.join(REPO_ROOT, "plugin", "hooks", "sync-reminder.mjs"),
    path.join(agyDir, "hooks", "sync-reminder.mjs")
  );
  copyFileSafe(path.join(REPO_ROOT, "plugin", "hooks", "session-context.mjs"), path.join(agyDir, "hooks", "session-context.mjs"));
  copyFileSafe(canonicalSkillPath, path.join(agyDir, "skills", "project-board", "SKILL.md"));
  copyFileSafe(sopSkillPath, path.join(agyDir, "skills", "sop-doc-verify", "SKILL.md"));
  copyFileSafe(logoPath, path.join(agyDir, "assets", "logo.svg"));
}

// 2. Codex / ChatGPT Work
if (targets.includes("codex")) {
  console.log("\n=== Installing for Codex / ChatGPT Work ===");
  installCapture(path.join(REPO_ROOT, "codex-plugin"));
  writeFileSafe(
    path.join(REPO_ROOT, "codex-plugin", ".mcp.json"),
    JSON.stringify(
      {
        mcpServers: {
          pinboard: {
            command: NODE_BIN,
            args: [SERVER_ENTRY, "--data-dir", opts.dataDir],
          },
        },
      },
      null,
      2
    ) + "\n"
  );
  copyFileSafe(codexSkillPath, path.join(HOME, ".agents", "skills", "pinboard", "SKILL.md"));

  const codexCfgPath = path.join(HOME, ".codex", "config.toml");
  if (fs.existsSync(codexCfgPath)) {
    const raw = fs.readFileSync(codexCfgPath, "utf8");
    let next = raw;
    if (!raw.includes("[marketplaces.pinboard]")) {
      next += `\n[marketplaces.pinboard]\nsource_type = "local"\nsource = ${JSON.stringify(REPO_ROOT)}\n`;
    }
    if (!raw.includes('[plugins."pinboard@pinboard"]')) {
      next += `\n[plugins."pinboard@pinboard"]\nenabled = true\n`;
    }
    if (next !== raw) {
      writeFileSafe(codexCfgPath, next);
    } else {
      console.log(`✓ ${codexCfgPath} already has agy-conductor marketplace & plugin configured`);
    }
  } else {
    console.log(`ℹ ${codexCfgPath} not found (skipping Codex config.toml update)`);
  }
}

// 3. Claude Code
if (targets.includes("claude")) {
  console.log("\n=== Installing for Claude Code ===");
  const claudeCmd = `---
description: Open, sync, or delegate tasks using agy-conductor shared context (.md)
---

Use the agy-conductor MCP tools (or \`${NODE_BIN} ${path.join(REPO_ROOT, "dist", "cli.mjs")}\`) to handle the user's request against \`${opts.dataDir}\`:

User request: $ARGUMENTS

- To sync progress & get handoff \`.md\` path: call \`sync_context_progress\` (or \`cli.mjs progress --prompt\`).
- To link a project: run \`agy-conductor link --board <id> --name <name> --path <path>\`.
- To delegate heavy coding to Codex: call \`delegate_to_codex\`.
- To sync to cloud doc: run \`agy-conductor sync-cloud --board <id>\`.
`;
  writeFileSafe(path.join(HOME, ".claude", "commands", "pinboard.md"), claudeCmd);
  console.log(
    `ℹ To register MCP in Claude Code, run:\n  claude mcp add pinboard -- ${NODE_BIN} ${SERVER_ENTRY} --data-dir ${opts.dataDir}`
  );
}

// 4. Cursor
if (targets.includes("cursor")) {
  console.log("\n=== Installing for Cursor ===");
  copyFileSafe(codexSkillPath, path.join(HOME, ".cursor", "skills", "pinboard", "SKILL.md"));
}

console.log(`\nDone! Shared agy-conductor data directory: ${opts.dataDir}`);
