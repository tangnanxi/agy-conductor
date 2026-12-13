# agy-conductor

<p align="left">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="left">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white" alt="Node.js >= 20" />
  <img src="https://img.shields.io/badge/Protocol-MCP-111827" alt="MCP Protocol" />
  <img src="https://img.shields.io/badge/Architecture-Local--First-0f766e" alt="Local-First" />
  <img src="https://img.shields.io/badge/Clients-Antigravity%20%7C%20Codex%20%7C%20Claude%20Code%20%7C%20Cursor-2563eb" alt="Supported Clients" />
</p>

> **Single-Orchestrator Multi-Agent Engine**: Talk to one primary agent (Antigravity) to orchestrate Codex and other agent CLIs—backed by a shared, low-token local Markdown project memory and a mandatory review gate.

---

## Why `agy-conductor`?

If you use **Antigravity**, **Codex**, **Claude Code**, or **Cursor** together, you've probably hit these three friction points:

1. **Window-switching fatigue**: Constantly copy-pasting requirements, progress, and error logs between AI chat windows.
2. **Context bloat & cold starts**: Long chats get expensive and unfocused, while opening a fresh session forces you to re-explain the entire project.
3. **Siloed tribal knowledge**: Build, test, or deploy commands that worked in an old Codex session are invisible to Antigravity—so agents keep hitting the same pitfalls.

**`agy-conductor`** connects them with a lightweight **MCP App + 4-layer local Markdown memory + lifecycle hooks**:

```text
                You (single primary conversation)
                               │
                               ▼
              ┌─────────────────────────────────┐
              │    Antigravity (Orchestrator)   │ ← Plan, delegate, review diffs, sign off
              └────────────────┬────────────────┘
                               │ Shared local dir: ~/.project-boards/
           ┌───────────────────┼───────────────────┐
           ▼                   ▼                   ▼
   📌 Project Board     ⚡ CLI Delegation     🔁 Passive Flow Capture
  (4-layer *.md mem)   (codex exec workers)   (PostToolUse · 0 Token)
   • Hard facts         • Auto-reads .md       • Auto-saves working build/
   • Rules & redlines   • Git worktree isol.     test/deploy commands
   • Live progress      • Mandatory review     • Cross-CLI history lookup
   • Execution log        gate before merge      (Codex/Claude/Antigravity)
```

---

## Core Engineering Features

| Area | Design | Problem Solved |
|---|---|---|
| **Minimal MCP Surface** | Exposes only **3 core tools** by default (`open_project_board`, `delegate_to_codex`, `sync_context_progress`); set `AGY_FULL_MCP_TOOLS=1` to enable all 12 tools | Minimizes tool-schema overhead in the primary session's context window |
| **Anti-Confirmation-Bias (Blind Review)** | Read-only reviews and debugging (`sandbox: "read-only"`) default to `contextMode: "blind"`, injecting only objective hard facts | Prevents the orchestrator's assumptions from biasing worker reviews and root-cause analysis |
| **Async Queueing & Isolation** | Defaults to background `mode: "async"` with automatic **per-workspace serial queueing**; supports `serial: false` concurrency, `--worktree` isolation, and `--on-busy fork` | Eliminates file contention and state overwrites across concurrent agent sessions |
| **Automatic Session Memory** | `SessionStart` hook matches the active workspace and injects hard facts, constraints, progress, and the last 5 verified commands (≤ 1,500 chars, auto-redacted) | Zero-effort context recovery on every new session |
| **Zero-Token Passive Capture** | `PostToolUse` hook automatically denoises and records successful build/test/deploy commands into `.verified-flows.json` | Reuses verified commands across Antigravity, Codex, and Claude Code at zero token cost |
| **Full CLI & Observability** | Unified `agy-conductor` CLI for management, cross-CLI history search, and `stats` (latency & token usage over the last 200 completed runs) | Combines visual panel workflows with scriptable automation |

---

## Quick Start (3 Minutes)

### Prerequisites
- **Node.js >= 20**
- At least one supported client: **Antigravity**, **Codex Desktop / CLI**, **Claude Code**, or **Cursor**

### 1. Clone & Auto-Setup

```bash
git clone https://github.com/tangnanxi/agy-conductor.git
cd agy-conductor
npm install
npm run setup
```

`npm run setup` builds the project, detects your local `node` path, and installs MCP configs and capture hooks for detected clients. You can also target specific platforms:

```bash
node scripts/install.mjs --target antigravity,codex
```

### 2. Refresh or Restart Your Client
- **Antigravity**: Refresh MCP Servers or restart; open **`agy-conductor`** from the right-sidebar `+` menu.
- **Codex Desktop**: Restart and enable the plugin in your plugin list; invoke tools directly or via `$pinboard`.

### 3. Smoke Test

```bash
# List configured project boards
node dist/cli.mjs list

# Preview a Codex delegation without executing it
node dist/cli.mjs delegate --task "Inspect repository structure" --sandbox read-only --dry-run
```

---

## 4 Core Workflows

### 1. Orchestrator Planning + Codex Heavy Lifting + Mandatory Review Gate
To keep the primary conversation lean and low-token, the orchestrator focuses on requirement alignment, task breakdown, diff review, and concise reporting—while delegating repo-wide scans, refactors, unit tests, and deep audits to Codex CLI.

Simply tell Antigravity:
> "Have Codex refactor `src/auth` and add unit tests, then review the diff and verify the build."

**What happens under the hood:**
1. Antigravity calls `delegate_to_codex` to spawn a local `codex exec` worker in the background;
2. Codex reads project context directly from disk and streams full terminal logs to `~/.project-boards/.runs/` (**keeping the primary context window clean**);
3. Codex returns a concise summary plus `git diff --stat` and marks the run as **`⏳ Pending Review`**;
4. Antigravity reviews the diff and verifies the build/tests before reporting completion.

<details>
<summary>Advanced delegation controls (blind review / queueing / session resume & fork / reasoning effort)</summary>

- **Blind review**: `sandbox: "read-only"` defaults to `contextMode: "blind"`, passing only objective hard facts.
- **Async queueing & concurrency**: Defaults to `mode: "async"` (returns `runId` immediately) with per-workspace FIFO serial execution (`queued` + 1-based `queuePosition`). Pass `serial: false` (CLI `--parallel`) for concurrency, or `mode: "sync"` to wait inline.
- **Worker resume & fork**: `worker: "<name>"` + `resume: true` persists `session_id` per role to avoid re-scanning the repo; `--fork --session <UUID-or-thread>` forks from a target session. Resume defaults to `--on-busy block`; `--resume --on-busy fork` auto-forks when busy (pair with `--worktree` for parallel code edits).
- **Reasoning effort**: Tune speed vs. depth with `effort: "low" | "medium" | "high"`.

</details>

---

### 2. Four-Layer Shared Markdown Memory & One-Click Handoff
Each project or task channel maps to `~/.project-boards/<id>.md` with four isolated layers:

| Section | Contents | Update Policy |
|---|---|---|
| **`📌 Project Board`** | Objective hard facts: repo URLs, local paths, PIDs, domains, reference docs | In-place Upsert by key; unmentioned keys are never dropped |
| **`🧭 Rules & Redlines`** | Long-term engineering constraints, preferences, release redlines | In-place Upsert or explicit deprecation by `[topic]`; never overwritten by progress syncs |
| **`🚦 Live Progress`** | Goals, completed items, in-progress work, blockers, key decisions, next steps | Refreshed on each progress sync |
| **`⚙️ Execution Log`** | Automated Codex runs, deployments, and script execution history | Prepended in reverse chronological order (keeps latest 20 entries) |

- **Sync progress**: Tell the agent "sync current progress" or click **Sync Summary** in the panel;
- **Handoff to a fresh session**: Click **Copy Handoff** to send a one-line prompt + `.md` path to a new Antigravity or Codex session for instant context alignment.

---

### 3. Zero-Token Verified Flow Capture & Cross-CLI History Search
- **Passive capture**: `PostToolUse` hooks automatically capture working build, test, flash, and deploy commands (including commands that failed first and later succeeded) into `~/.project-boards/.verified-flows.json`.
- **Cross-CLI history fallback**: When encountering an unfamiliar or failing workflow, search the verified index first, then fall back to read-only search across recent local **Codex / Claude Code / Antigravity** sessions.

```bash
# Inspect captured build commands
node dist/cli.mjs flows --category build

# Search across Codex / Claude / Antigravity local session histories
node dist/cli.mjs history --query "test" --sources codex,claude,antigravity
```

---

### 4. Pluggable Cloud Doc Sync (Vendor-Agnostic)
Click **Sync to Cloud Doc** (or run `sync-cloud`) to publish the full board or a standalone topic (e.g., change summary / postmortem) and automatically archive its link under `### 📚 Reference Docs`:

- **Feishu / Lark**: Auto-detected when `lark-cli` is authenticated locally—zero-config sync to Feishu Docx.
- **Notion / Yuque / Internal Wiki**: Configure any CLI template in `~/.project-boards/.sync-providers.json` (supports `{{title}}`, `{{file}}`, `{{docId}}`, `{{docUrl}}`, `{{boardId}}`).

<details>
<summary>Custom cloud doc provider configuration example</summary>

```json
{
  "defaultProvider": "my-wiki",
  "providers": {
    "my-wiki": {
      "label": "Internal Wiki",
      "bin": "my-wiki-cli",
      "createCmd": "my-wiki-cli create --title {{title}} --file {{file}}",
      "updateCmd": "my-wiki-cli update --id {{docId}} --file {{file}}"
    }
  }
}
```

</details>

---

## CLI Cheat Sheet

Use `node dist/cli.mjs` after building (or `agy-conductor` / `pinboard` / `project-board` when installed globally):

```bash
# 1. Boards & handoff
agy-conductor list
agy-conductor path --board <id> --prompt
agy-conductor progress --board <id> --goal "Finish integration" --completed "API impl" --next "Regression tests" --prompt
agy-conductor link --board <id> --name "backend" --path "/path/to/backend" --git "https://github.com/org/backend"

# 2. Delegation, worker status & stats
agy-conductor delegate --board <id> --task "Audit and improve error handling" --worker audit --effort low --sandbox read-only --context-mode blind
agy-conductor delegate --board <id> --task "Continue adding unit tests" --worker audit --resume --mode async
agy-conductor workers --workspace /path/to/repo
agy-conductor stats [--board <id>] [--conversation <id>] [--worker <name>] [--workspace <dir>] [--days <n>] [--json]

# 3. Verified flows, history search & cloud sync
agy-conductor flows --workspace /path/to/repo
agy-conductor history --query "build" --sources codex,claude,antigravity
agy-conductor sync-cloud --board <id>
agy-conductor sync-cloud --mode topic --board <id> --title "Postmortem" --content-file ./notes.md
```

---

## MCP Tools Reference

### Default Surface (3 Core Tools)
| Tool | Description |
|---|---|
| `open_project_board` | Opens the visual project board panel |
| `delegate_to_codex` | Delegates tasks to local Codex CLI (`--worktree`, `blind`/`standard`/`full` context, log offloading, mandatory review gate) |
| `sync_context_progress` | Syncs progress with granular `upsertFacts`/`removeFacts` and `upsertConstraints`/`removeConstraints` |

<details>
<summary>Extended tools (requires <code>AGY_FULL_MCP_TOOLS=1</code>)</summary>

| Tool | Description |
|---|---|
| `search_agent_history` | Queries the verified flow index and searches across Codex / Claude / Antigravity session histories |
| `link_project_to_board` | Links multiple related local repo paths and Git URLs to a single board |
| `log_workflow_event` | Appends a concise entry to `⚙️ Execution Log` |
| `sync_to_cloud_doc` | Syncs the full board or a topic doc to Feishu Docx or a custom CLI provider |
| `list_project_boards` / `get_project_board` / `save_project_board` / `bind_project_board` / `delete_project_board` | Basic board management and session/workspace binding |

</details>

---

## Security & Build Artifacts

- **100% Local-First**: All boards and indexes live in `~/.project-boards/` (override via `--data-dir` or `PROJECT_BOARD_DATA_DIR`) with no third-party relay servers.
- **Automatic Redaction**: Passive flow capture drops commands containing sensitive keywords (`password`, `token`, `secret`, `Bearer`, etc.) and redacts absolute paths to `<path>`.
- **Single-File Build**: Running `npm run build` outputs three self-contained artifacts: `dist/server.mjs` (MCP Server), `dist/app.html` (MCP App UI), and `dist/cli.mjs` (CLI).
