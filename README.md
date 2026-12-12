# antigravity-conductor

**English** | [简体中文](./README.zh-CN.md)

> **Talk to one primary agent (Antigravity) to orchestrate Codex and other agent CLIs—backed by a shared, low-token local Markdown project memory and a mandatory review gate.**

If you use **Antigravity**, **Codex**, **Claude Code**, or **Cursor** together, you've probably hit these three friction points:
1. **Window-switching fatigue**: Constantly copy-pasting requirements, progress, and error logs between AI chat windows.
2. **Context bloat & cold starts**: Long chats get expensive and unfocused, while opening a fresh session forces you to re-explain the entire project.
3. **Siloed tribal knowledge**: Build, test, or deploy commands that worked in an old Codex session are invisible to Antigravity—so agents keep hitting the same pitfalls.

**`antigravity-conductor`** connects them with a lightweight **MCP App + local Markdown memory layer + lifecycle hooks**:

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

## Core Design

- **Minimal MCP Surface (Low Token Overhead)**: By default, only **3 MCP tools** are exposed to the model: `open_project_board` (UI panel entry), `delegate_to_codex` (`blind`/`standard`/`full` context modes + mandatory orchestrator review), and `sync_context_progress` (granular upsert for facts, constraints, and progress). App-only tools remain available to the UI panel. Set `AGY_FULL_MCP_TOOLS=1` to expose all 12 tools.
- **Automatic Session Memory (`SessionStart` Hook)**: On session start, Antigravity matches the active workspace to its project board and injects hard facts, engineering constraints, current progress, and the last 5 verified commands (capped at 1,500 chars; paths and secrets filtered; silent no-op if unmatched).
- **Zero-Token Passive Capture (`PostToolUse` Hook)**: Successful build, test, and deploy commands—including commands that failed first and then succeeded—are automatically denoised and stored in `~/.project-boards/.verified-flows.json` (keyed by workspace hash) for cross-session reuse across Antigravity, Codex, and Claude Code.
- **Full-Featured CLI**: Everything outside the 3 core MCP tools is accessible via `antigravity-conductor` (aliases: `agy-conductor`, `pinboard`, `project-board`; or `node <repo>/dist/cli.mjs` before global install) with shell-safe arguments and zero secret persistence.

---

## Quick Start (3 Minutes)

### Prerequisites
- **Node.js >= 20**
- At least one supported client: **Antigravity**, **Codex Desktop / CLI**, **Claude Code**, or **Cursor**

### 1. Clone & Auto-Setup

```bash
git clone https://github.com/tangnanxi/antigravity-conductor.git
cd antigravity-conductor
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

### 1. Orchestrate Codex from Antigravity with a Mandatory Review Gate
To keep your main conversation lean, the primary agent focuses on requirements, task decomposition, diff review, and concise reporting—while delegating heavy coding, repo-wide scans, refactors, test generation, and deep audits to Codex CLI.

Simply ask Antigravity:

> *"Have Codex refactor `src/auth` and add unit tests, then review the diff and verify the build before reporting back."*

What happens under the hood:
1. Antigravity calls `delegate_to_codex`, spawning local `codex exec` in the background.
2. Codex reads project context directly from disk and writes full terminal logs to `~/.project-boards/.runs/` (**zero main-session token pollution**).
3. Codex returns a concise summary + `git diff --stat` and marks the run **`⏳ Pending Review`**.
4. Antigravity inspects the diff and runs build/test checks before signing off.

**Built-in Guardrails & Power Features:**
- **Blind Review & Large-Diff Offloading**: Read-only code reviews and bug hunts (`sandbox: "read-only"`) default to `contextMode: "blind"`, passing only objective hard facts so the sub-agent won't echo the main session's assumptions. When a delegation modifies >=6 files, `delegate_to_codex` automatically recommends offloading the diff review to a `read-only` + `blind` Codex reviewer worker so the primary agent only reads the concise risk report and key snippets.
- **Async Queueing & Parallelism**: `mode: "async"` is the default (returns `runId` immediately; serializes per workspace with `queued` / `queuePosition`). Pass `serial: false` (`--parallel`) for concurrency, or `mode: "sync"` to block until completion.
- **Session Persistence & Forking**: Use `worker: "<name>"` + `resume: true` to reuse a worker's `session_id` without re-scanning the repo. Use `--fork --session <UUID|name>` to branch a session; default `--on-busy block` prevents collisions, while `--resume --on-busy fork` auto-forks busy workers (pair with `--worktree` for parallel edits).
- **Effort Control**: Tune speed vs. depth with `effort: "low" | "medium" | "high"`.

---

### 2. Shared 4-Layer Project Board & One-Click Session Handoff
Each project/task channel lives in `~/.project-boards/<id>.md` with four structured layers:

| Section | Contents | Update Semantics |
|---|---|---|
| **`📌 Project Board`** | Repo URLs, local paths, PIDs, domains, reference docs (**objective hard facts**) | Key-based upsert; unmentioned keys are never dropped |
| **`🧭 Rules & Redlines`** | Long-term engineering constraints, preferences, release gates (e.g., `- [Release] Never push directly from local`) | Topic-based `[Topic]` upsert or explicit deprecation; never overwritten by progress syncs |
| **`🚦 Current Progress`** | Goal, completed, in-progress, blockers, key decisions, next steps | Refreshed per milestone |
| **`⚙️ Automation Log`** | Codex delegations, deployments, script runs | Reverse-chronological append (retains latest 20 entries) |

- **Sync progress**: Tell the agent *"sync current progress"* or click **Summarize & Sync** in the sidebar panel.
- **Clean handoff**: Click **Copy Handoff** to get a one-line prompt + `.md` path that brings any fresh Antigravity or Codex session up to speed instantly.

---

### 3. Passive Command Memory & Cross-CLI History Search
- **Zero-effort capture**: `PostToolUse` hooks automatically record working build, test, flash, and deploy commands into `~/.project-boards/.verified-flows.json`.
- **Cross-CLI fallback**: When a command fails or a workflow is unfamiliar, `antigravity-conductor history` searches your local verified index and read-only session histories across **Codex, Claude Code, and Antigravity**.

```bash
# View captured verified commands
node dist/cli.mjs flows --category build

# Search past sessions across Codex, Claude Code, and Antigravity
node dist/cli.mjs history --query "test" --sources codex,claude,antigravity
```

---

### 4. Pluggable Cloud Doc Sync
Click **Sync to Cloud Doc** in the panel (or run `sync-cloud`) to publish a full board or a focused topic (e.g., change summary / postmortem) and auto-archive the link under `### 📚 Reference Docs`:
- **Feishu / Lark**: Auto-detected with zero config when `lark-cli` is logged in.
- **Any other platform (Notion, Yuque, internal Wiki, etc.)**: Configure a CLI template in `~/.project-boards/.sync-providers.json` using `{{title}}`, `{{file}}`, `{{docId}}`, `{{docUrl}}`, and `{{boardId}}`:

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

---

## CLI Cheat Sheet

Run via `node dist/cli.mjs` (or `antigravity-conductor` / `agy-conductor` / `pinboard` / `project-board` when installed globally):

```bash
# List all project boards
antigravity-conductor list

# Get board .md path and a ready-to-paste handoff prompt
antigravity-conductor path --board <id> --prompt

# Delegate to local Codex (async & workspace-serial by default)
antigravity-conductor delegate --board <id> --task "Audit and improve error handling" --worker audit --effort low --sandbox read-only --context-mode blind
antigravity-conductor delegate --board <id> --task "Add unit tests for the module above" --worker audit --resume --mode async

# Inspect background / historical worker status and summaries
antigravity-conductor workers --workspace /path/to/repo

# Summarize recent completed delegations (up to 200; aggregates token usage when available)
antigravity-conductor stats [--board <id>] [--conversation <id>] [--worker <name>] [--workspace <dir>] [--days <n>] [--json]

# Explicitly sync progress
antigravity-conductor progress --board <id> --goal "Finish integration" --completed "API endpoints" --next "Regression tests" --prompt

# Link multiple local repos / Git URLs to one board
antigravity-conductor link --board <id> --name "backend" --path "/path/to/backend" --git "https://github.com/org/backend"

# Query verified flows & cross-CLI history
antigravity-conductor flows --workspace /path/to/repo
antigravity-conductor history --query "build" --sources codex,claude,antigravity

# Sync board or a specific topic to cloud docs
antigravity-conductor sync-cloud --board <id>
antigravity-conductor sync-cloud --mode topic --board <id> --title "Postmortem" --content-file ./notes.md
```

---

## MCP Tools Reference

### Default Core Tools (Always Exposed)
| Tool | Purpose |
|---|---|
| `open_project_board` | Open the interactive Project Board MCP App panel |
| `delegate_to_codex` | Delegate tasks to local Codex CLI (`--worktree`, `blind`/`standard`/`full` context, log offloading, mandatory review gate) |
| `sync_context_progress` | Sync task progress with granular `upsertFacts`/`removeFacts` and `upsertConstraints`/`removeConstraints` |

### Extended Tools (Enable via `AGY_FULL_MCP_TOOLS=1`)
| Tool | Purpose |
|---|---|
| `search_agent_history` | Query verified flows and search past Codex / Claude / Antigravity sessions |
| `link_project_to_board` | Attach multiple local paths and Git repos to a single board |
| `log_workflow_event` | Append a concise entry to `⚙️ Automation Log` |
| `sync_to_cloud_doc` | Publish the board or a topic to Feishu Docx / custom cloud doc CLI |
| `list_project_boards` / `get_project_board` / `save_project_board` / `bind_project_board` / `delete_project_board` | Board CRUD and conversation/workspace binding |

---

## Storage, Privacy & Build

- **100% Local-First**: All boards and indexes live in `~/.project-boards/` (override with `--data-dir` or `PROJECT_BOARD_DATA_DIR`). No third-party relay server.
- **Automatic Redaction**: Passive capture drops commands containing sensitive keywords (`password`, `token`, `secret`, `Bearer`, etc.) and redacts absolute paths to `<path>`.
- **Build Artifacts**: `npm run build` outputs three standalone bundles: `dist/server.mjs` (MCP Server), `dist/app.html` (MCP App UI), and `dist/cli.mjs` (CLI).
